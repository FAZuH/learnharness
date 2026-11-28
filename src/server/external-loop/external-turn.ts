import type { ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { ChatInputError, inputAppends, type TurnInput } from "../../core/input-events.ts";
import { compactAnswerForModel } from "../../core/question-core.ts";
import { planTreeToText, serializeForSummary } from "../../core/compaction.ts";
import { asAgentMessages, type LhMessage } from "../../core/native-messages.ts";
import type { CallUsage, PlanTree } from "../../core/contracts.ts";
import type {
	CancelPayload,
	ExternalLoopBridge,
	LearnerAnswerPayload,
	TeachingMessage,
	TurnRequestPayload,
} from "../../agent/external-loop/contract.ts";
import { BRIDGE_NAME, EVENTS, TOOLS } from "../../agent/external-loop/contract.ts";
import { createExternalLoopBridge } from "../../agent/external-loop/bridge.ts";
import { composeExternalInstructions } from "../../agent/external-loop/instructions.ts";
import { projectTeachingState } from "../../agent/external-loop/teaching-state.ts";
import { beginTurn, endTurn } from "../turn-liveness.ts";
import { registerTurn, rememberTurnFailure, unregisterTurn } from "../turn-runs.ts";
import { stores } from "../stores.ts";
import { settlePersistTurn, TurnPersistenceError } from "../turn-service.ts";
import type { PiTurnHandle, PiTurnSubscriber, TurnWireEvent } from "../pi/ui-stream.ts";
import type { TurnDriver } from "../turn-driver.ts";
import { ensureExternalSession, resolveHarness, type ExternalAcpSession } from "./acp-session.ts";
import { ExternalViewAdapter } from "./view-adapter.ts";

type TeachingInput = Extract<TurnInput, { type: "text" | "answer" }>;

const HISTORY_PAGE_SIZE = 50;
const DEFAULT_TURN_TIMEOUT_MS = 15 * 60_000;
const POSE_TOOL_ADDRESS = `tools["${BRIDGE_NAME}"].${TOOLS.poseQuestion}`;

interface ActiveTurn {
	readonly turnId: string;
	readonly view: ExternalViewAdapter;
	complete(cancelled: boolean, reason?: string): void;
}

/** Next dev compiles each route as its own module instance (see
 *  turn-liveness.ts): the bridge and the live turns must span them, or a
 *  second instance opens a second MCP server the first instance's sessions
 *  never see. */
interface ExternalTurnGlobal {
	__lhExternalBridges?: Map<string, Promise<ExternalLoopBridge>>;
	__lhExternalActiveTurns?: Map<string, ActiveTurn>;
}

const globals = () => globalThis as typeof globalThis & ExternalTurnGlobal;

function bridges(): Map<string, Promise<ExternalLoopBridge>> {
	return (globals().__lhExternalBridges ??= new Map());
}

function activeTurns(): Map<string, ActiveTurn> {
	return (globals().__lhExternalActiveTurns ??= new Map());
}

function turnTimeoutMs(): number {
	const raw = Number(process.env.LH_EXTERNAL_TURN_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TURN_TIMEOUT_MS;
}

function textOf(message: LhMessage): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			const text = (part as { text?: unknown } | null)?.text;
			return typeof text === "string" ? text : "";
		})
		.join("");
}

function teachingMessageOf(message: LhMessage): TeachingMessage | null {
	const role = (message as { role?: string }).role;
	if (role === "user" || role === "assistant") {
		const content = textOf(message).trim();
		return content ? { role, content } : null;
	}
	if (role === "toolResult") {
		const result = message as ToolResultMessage;
		return {
			role: "toolResult",
			content: textOf(message),
			toolCallId: result.toolCallId,
			toolName: result.toolName,
			isError: result.isError,
		};
	}
	return null;
}

function historyBlock(record: { messages: readonly LhMessage[]; tree?: PlanTree }): string {
	const transcript = serializeForSummary(record.messages).trim();
	const tree = planTreeToText(record.tree, record.messages);
	return [
		"## Prior session history (compacted by the workflow)",
		transcript.length > 0 ? transcript : "(no prior turns)",
		"",
		"## Plan dependency tree",
		tree ?? "No plan tree exists in this session.",
	].join("\n");
}

/** Cursor paging before a record id: the turn_request's historyCursor is the
 *  oldest message it already included, so the first page ends just before it. */
function historyPage(chatId: string, cursor?: string): { messages: TeachingMessage[]; next?: string } {
	const all = stores.chatStore.getChat(chatId)?.messages ?? [];
	const found = cursor === undefined ? -1 : all.findIndex((message) => message.id === cursor);
	const stop = cursor === undefined || found < 0 ? all.length : found;
	const start = Math.max(0, stop - HISTORY_PAGE_SIZE);
	const messages: TeachingMessage[] = [];
	for (const message of all.slice(start, stop)) {
		const projected = teachingMessageOf(message);
		if (projected) messages.push(projected);
	}
	const oldest = all[start];
	return start > 0 && oldest ? { messages, next: oldest.id } : { messages };
}

/** Route a tool call to the turn it names. One bridge serves every chat, so
 *  correlation is always by chatId + turnId, never install order. */
function turnFor(ref: { chatId: string; turnId: string }): ActiveTurn | undefined {
	const active = activeTurns().get(ref.chatId);
	return active && active.turnId === ref.turnId ? active : undefined;
}

function installHandlers(bridge: ExternalLoopBridge): void {
	bridge.setHandlers({
		poseQuestion(pose, ref) {
			const active = turnFor(ref);
			if (!active) return JSON.stringify({ ok: false, turnId: ref.turnId, error: "no active turn" });
			const toolCallId = `external-pose-${crypto.randomUUID()}`;
			active.view.onPose(pose, toolCallId);
			return JSON.stringify({ ok: true, turnId: ref.turnId, toolCallId, note: "question posed; awaiting learner answer" });
		},
		recordTurn(input) {
			turnFor(input)?.view.pushMessages(input.messages);
		},
		reportUsage(input) {
			turnFor(input)?.view.reportUsage(input);
		},
		turnComplete(input) {
			turnFor(input)?.complete(input.cancelled === true, input.reason);
		},
		getHistory(input) {
			return historyPage(input.chatId, input.cursor);
		},
	});
}

/** One MCP server per chat. A single process-wide bridge would wake every
 * connected harness for every turn, so two chats could answer each other. */
async function externalBridge(chatId: string): Promise<ExternalLoopBridge> {
	const map = bridges();
	let bridge = map.get(chatId);
	if (!bridge) {
		bridge = createExternalLoopBridge()
			.then((created) => { installHandlers(created); return created; })
			.catch((error: unknown) => {
				map.delete(chatId);
				throw error;
			});
		map.set(chatId, bridge);
	}
	return bridge;
}

/** Release one chat's bridge, or every bridge on graceful shutdown. */
export async function closeExternalLoopBridge(chatId?: string): Promise<void> {
	const map = bridges();
	const ids = chatId === undefined ? [...map.keys()] : [chatId];
	for (const id of ids) {
		const bridge = map.get(id);
		map.delete(id);
		if (!bridge) continue;
		try { await (await bridge).close(); }
		catch (error) { console.error("[external turn] bridge close failed:", error); }
	}
	globals().__lhExternalActiveTurns?.clear();
}

export interface ExternalTurnSpec {
	readonly chatId: string;
	readonly input: TeachingInput;
	/** The write-ahead record: authoritative history plus this turn's appends. */
	readonly record: { readonly messages: readonly LhMessage[]; readonly tree?: PlanTree; readonly kind?: string };
	/** Compacted prior context, injected only on the cold path (D3). */
	readonly history: string;
	onFinish(messages: AgentMessage[], isAborted: boolean): void;
	onUsage?(usage: Usage): void;
	onError?(error: unknown): string;
	onSettleError?(error: unknown): string;
	onSettleFailure?(error: unknown, reportedErrorText?: string): void;
}

/**
 * One teaching turn driven by the external harness (D10): LearnHarness writes
 * ahead, wakes the harness through an MCP event, and waits for `turn_complete`.
 * The ACP session only provides `session/new` at the LH-chosen cwd and the
 * cold-path context injection (D1/D3); it never kicks the turn (D6).
 */
export function runExternalTeachingTurn(spec: ExternalTurnSpec): PiTurnHandle {
	const { chatId, input, record, history, onFinish, onUsage, onError, onSettleError, onSettleFailure } = spec;
	const log: TurnWireEvent[] = [];
	const subscribers = new Set<PiTurnSubscriber>();
	let settled = false;
	let sawAbort = false;
	let reportedErrorText: string | undefined;
	let view: ExternalViewAdapter | undefined;
	let bridge: ExternalLoopBridge | undefined;
	let session: ExternalAcpSession | undefined;
	const turnId = crypto.randomUUID();
	let resolveTurn: () => void = () => {};
	const completed = new Promise<void>((resolve) => { resolveTurn = resolve; });
	let completeTurn: (cancelled?: boolean, reason?: string) => void = () => {};

	const send = (event: TurnWireEvent) => {
		if (settled) return;
		log.push(event);
		for (const sub of subscribers) sub.push(event);
	};

	const timer = setTimeout(() => {
		reportedErrorText = onError?.(new Error("The external harness did not complete the turn.")) ?? "An error occurred.";
		send({ type: "error", errorText: reportedErrorText });
		completeTurn();
	}, turnTimeoutMs());
	timer.unref?.();
	completeTurn = (cancelled = false, reason) => {
		if (cancelled) sawAbort = true;
		if (reason !== undefined) reportedErrorText ??= reason;
		resolveTurn();
	};

	const closeAll = () => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		const active = activeTurns().get(chatId);
		if (active?.turnId === turnId) activeTurns().delete(chatId);
		for (const sub of subscribers) sub.done();
		subscribers.clear();
	};

	const settle = () => {
		if (settled) return;
		try {
			view?.finish();
			onFinish(view?.finalMessages() ?? [], sawAbort);
		} catch (error) {
			console.error("[external turn] settlement failed:", error);
			try { onSettleFailure?.(error, reportedErrorText); }
			catch (cleanupError) { console.error("[external turn] settlement cleanup failed:", cleanupError); }
			if (reportedErrorText === undefined) {
				reportedErrorText = onSettleError?.(error) ?? "An error occurred.";
				send({ type: "error", errorText: reportedErrorText });
			}
		} finally {
			closeAll();
		}
	};

	const fail = (error: unknown) => {
		if (settled) return;
		console.error("[external turn] turn failed:", error);
		reportedErrorText = onError?.(error) ?? "An error occurred.";
		send({ type: "error", errorText: reportedErrorText });
		settle();
	};

	void (async () => {
		try {
			send({ type: "agent_start" });
			view = new ExternalViewAdapter({ send }, resolveHarness().identity);
			bridge = await externalBridge(chatId);
			const instructions = composeExternalInstructions({ poseToolAddress: POSE_TOOL_ADDRESS });
			const opened = await ensureExternalSession({ chatId, history, instructions, mcpServer: bridge.mcpServer });
			session = opened.session;

			if (sawAbort) {
				settle();
				return;
			}

			activeTurns().set(chatId, {
				turnId,
				view,
				complete: (cancelled, reason) => completeTurn(cancelled, reason),
			});

			if (input.type === "answer") {
				const payload: LearnerAnswerPayload = {
					chatId,
					turnId,
					answer: JSON.stringify(compactAnswerForModel(input.answer)),
					poseToolCallId: input.toolCallId,
				};
				bridge.emit(EVENTS.learnerAnswer, payload);
			} else {
				const projection = projectTeachingState(record.messages);
				const payload: TurnRequestPayload = {
					chatId,
					turnId,
					teachingState: projection.teachingState,
					recent: projection.recent,
					...(projection.historyCursor === undefined ? {} : { historyCursor: projection.historyCursor }),
					instructions,
					coldStart: opened.coldStart,
				};
				bridge.emit(EVENTS.turnRequest, payload);
			}

			await completed;
			if (!sawAbort && view) onUsage?.(view.usageSnapshot());
			settle();
		} catch (error) {
			fail(error);
		}
	})();

	return {
		subscribe() {
			let sub: PiTurnSubscriber | undefined;
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					const encoder = new TextEncoder();
					let closed = false;
					sub = {
						push(event) {
							if (closed) return;
							try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)); }
							catch { closed = true; }
						},
						done() {
							if (closed) return;
							closed = true;
							try {
								controller.enqueue(encoder.encode("data: [DONE]\n\n"));
								controller.close();
							} catch { /* already cancelled */ }
						},
					};
					subscribers.add(sub);
					for (const event of log) sub.push(event);
					if (settled) sub.done();
				},
				cancel() {
					if (sub) subscribers.delete(sub);
				},
			});
			return stream;
		},
		abort() {
			if (settled) return;
			sawAbort = true;
			if (bridge) {
				const payload: CancelPayload = { chatId, turnId, reason: "aborted" };
				bridge.emit(EVENTS.cancel, payload);
			}
			session?.cancel();
			completeTurn(true);
		},
	};
}

export interface ExternalAdapterSpec extends ExternalTurnSpec {
	/** Write-ahead messages already durable at turn start. */
	readonly baseMessages: readonly AgentMessage[];
}

export function externalTurnDriver(spec: ExternalAdapterSpec): TurnDriver {
	const { baseMessages, onFinish } = spec;
	const normalized: ExternalTurnSpec = {
		...spec,
		onFinish: (messages, isAborted) => onFinish([...baseMessages, ...messages], isAborted),
	};
	return { name: "external", run: () => runExternalTeachingTurn(normalized) };
}

/**
 * One teaching turn over the server-owned record, driven by the external
 * harness. Write-ahead append, liveness, usage and settle are the SAME
 * composition as a pi turn; only the TurnDriver differs. The LH record stays
 * authoritative and the harness session is a cache keyed by chatId. Provider,
 * model and key gates are intentionally absent: the harness owns the model and
 * billing here.
 */
export async function startExternalTeachingTurn(
	chatId: string,
	input: TeachingInput,
	record: NonNullable<ReturnType<typeof stores.chatStore.getChat>>,
): Promise<Response> {
	let appends;
	try {
		appends = inputAppends(record, input);
	} catch (err) {
		if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
		throw err;
	}
	if (!beginTurn(chatId)) {
		return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
	}
	let turnClaimed = true;
	const release = () => {
		endTurn(chatId);
		unregisterTurn(chatId);
	};
	const merged = [...record.messages, ...appends];
	try {
		stores.chatStore.saveMessages(chatId, merged);
	} catch (err) {
		console.error(`[chat ${chatId}] external write-ahead persist failed:`, err);
		release();
		return new Response("Your input could not be saved. Please try again.", { status: 500 });
	}

	const turnUsageId = crypto.randomUUID();
	const steps: CallUsage[] = [];
	try {
		const modelId = resolveHarness().identity.modelId;
		const handle = externalTurnDriver({
			chatId,
			input,
			record: { ...record, messages: merged },
			history: historyBlock({ ...record, messages: merged }),
			baseMessages: asAgentMessages(merged),
			onError: (error) => {
				console.error(`[chat ${chatId}] external turn error:`, error);
				return "An error occurred.";
			},
			onSettleError: (error) => error instanceof TurnPersistenceError ? error.message : "An error occurred.",
			onSettleFailure: (error, reportedErrorText) => {
				rememberTurnFailure(chatId, reportedErrorText ?? "Failed to settle the turn");
				release();
			},
			onUsage: (usage) => {
				steps.push({
					inputTokens: usage.input,
					outputTokens: usage.output,
					cacheReadTokens: usage.cacheRead,
					cacheWriteTokens: usage.cacheWrite,
					cacheWrite1hTokens: usage.cacheWrite1h ?? 0,
					reasoningTokens: usage.reasoning ?? 0,
				});
			},
			onFinish: (fullState, isAborted) => {
				const stamped = settlePersistTurn(stores.chatStore, chatId, {
					fullState,
					baseCount: merged.length,
					isAborted,
				});
				const response = stamped.find((m) => (m as { role?: string }).role === "assistant");
				if (response && steps.length > 0) {
					stores.chatStore.appendTurnUsage(chatId, {
						id: turnUsageId,
						messageId: response.id,
						at: new Date().toISOString(),
						model: modelId,
						steps,
					});
				}
				release();
			},
		}).run();
		registerTurn(chatId, handle);
		turnClaimed = false;
		return Response.json({ ok: true });
	} catch (err) {
		console.error(`[chat ${chatId}] external turn failed to start:`, err);
		if (turnClaimed) release();
		return Response.json({ error: "Failed to start the turn" }, { status: 500 });
	}
}
