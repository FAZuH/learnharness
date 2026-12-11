import type { Usage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

import type { AcpPromptBlock } from "../../agent/acp/acp-client.ts";
import type { BridgeToolCall, BridgeToolDefinition, BridgeToolResult } from "../../agent/acp/pose-bridge.ts";
import { isReplayablePromptError, type AcpTeacherSession, type StartOptions } from "../../agent/acp/teacher-session.ts";
import { AcpEventAdapter } from "./event-adapter.ts";
import type { PiTurnHandle, PiTurnSubscriber, TurnWireEvent } from "../pi/ui-stream.ts";

export interface AcpTurnSpec {
	session: AcpTeacherSession;
	startOpts?: StartOptions;
	/** Fresh compacted prefix for THIS turn, from the authoritative LH record. */
	history: string;
	step: string;
	enabledSegmentKeys?: Record<string, boolean>;
	pluginInstructions?: readonly string[];
	promptBlocks: AcpPromptBlock[];
	/** Non-pose bridge tools advertised this session (server layer owns them). */
	bridgeTools?: BridgeToolDefinition[];
	/** Executes one non-pose bridge call; the adapter surfaces the outcome. */
	executeBridgeTool?(call: BridgeToolCall): Promise<BridgeToolResult>;
	/** How the prompt reaches the ACP session. Defaults to a fresh prompt;
	 * answer turns supply `session.deliverAnswer` to steer a running turn. */
	deliver?(blocks: AcpPromptBlock[]): Promise<Record<string, unknown>>;
	onFinish(messages: AgentMessage[], isAborted: boolean): void;
	onUsage?(usage: Usage): void;
	onError?(error: unknown): string;
	onSettleError?(error: unknown): string;
	onSettleFailure?(error: unknown, reportedErrorText?: string): void;
}

/**
 * Runs one teaching turn against an ACP session and exposes the SAME
 * PiTurnHandle interface as runPiTurn, so the unchanged SSE transport
 * (piTurnResponse), running-turn registry, and client consume it verbatim.
 */
export function runAcpTurn(spec: AcpTurnSpec): PiTurnHandle {
	const { session, onFinish, onUsage, onError, onSettleError, onSettleFailure } = spec;
	const log: TurnWireEvent[] = [];
	const subscribers = new Set<PiTurnSubscriber>();
	let settled = false;
	let sawAbort = false;
	let reportedErrorText: string | undefined;

	const send = (event: TurnWireEvent) => {
		if (settled) return;
		log.push(event);
		for (const sub of subscribers) sub.push(event);
	};

	const closeAll = () => {
		if (settled) return;
		settled = true;
		// No tool may execute against a settled turn: the bridge handler resets
		// to a fixed idle error until the next turn binds a fresh adapter.
		session.setBridgeHandler(() => ({ content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: "the teaching turn is no longer running" }) }], isError: true }));
		for (const sub of subscribers) sub.done();
		subscribers.clear();
	};

	let adapter: AcpEventAdapter | undefined;
	const settle = () => {
		if (settled) return;
		try {
			onFinish(adapter?.finalMessages() ?? [], sawAbort);
		} catch (error) {
			console.error("[acp turn] settlement failed:", error);
			try { onSettleFailure?.(error, reportedErrorText); }
			catch (cleanupError) { console.error("[acp turn] settlement cleanup failed:", cleanupError); }
			if (reportedErrorText === undefined) {
				reportedErrorText = onSettleError?.(error) ?? "An error occurred.";
				send({ type: "error", errorText: reportedErrorText });
			}
		} finally {
			closeAll();
		}
	};

	void (async () => {
		try {
			send({ type: "agent_start" });
			const makeAdapter = () => new AcpEventAdapter({
				send,
				onTerminate: () => {
					// A pose is a normal end-of-turn, not an abort: stop the
					// harness at the question so the model cannot answer itself,
					// and leave the session idle for the learner's answer.
					session.cancel();
					const posedAdapter = adapter;
					if (onUsage && !sawAbort && posedAdapter) { try { const u = posedAdapter.usageSnapshot(); if (u.input > 0 || u.output > 0 || (u.totalTokens ?? 0) > 0) onUsage(u); } catch { /* usage is bookkeeping */ } }
					settle();
				},
			});
			adapter = makeAdapter();
			const bindAdapter = () => {
				session.onUpdate((update) => adapter?.pushUpdate(update));
				session.setPoseHandler((call) => adapter?.onPose(call));
				session.setBridgeTools(spec.bridgeTools ?? []);
				session.setBridgeHandler(async (call) => {
					const result = await spec.executeBridgeTool?.(call) ?? { content: [{ type: "text", text: JSON.stringify({ ok: false, error: `no executor for ${call.tool}` }) }], isError: true };
					adapter?.onBridgeTool(call, result);
					return result;
				});
			};
			bindAdapter();
			const startOpts = spec.startOpts ?? {
				chatId: session.chatId,
				history: spec.history,
				firstStep: spec.step,
			};
			if (!session.isStarted() || await session.needsRestart?.(startOpts)) await session.start(startOpts);
			else session.updateStep(spec.history, spec.step, spec.enabledSegmentKeys, spec.pluginInstructions);
			// Abort pressed during the (bounded) start: session.cancel() was a
			// no-op (no sessionId yet), so settle aborted instead of prompting.
			if (sawAbort) { settle(); return; }
			const deliver = spec.deliver ?? ((blocks: AcpPromptBlock[]) => session.prompt(blocks));
			let result: Record<string, unknown>;
			try {
				result = await deliver(spec.promptBlocks);
			} catch (error) {
				// One same-turn cold replay on transport/bridge failure, on a FRESH
				// adapter: chunks streamed before the failure belong to the dead
				// attempt and must not duplicate into the persisted record.
				if (settled || sawAbort || !isReplayablePromptError(error)) throw error;
				adapter = makeAdapter();
				bindAdapter();
				await session.restart(startOpts);
				if (sawAbort) { settle(); return; }
				result = await deliver(spec.promptBlocks);
			}
			adapter.finishFromPrompt(result);
			if (onUsage && !sawAbort) { const u = adapter.usageSnapshot(); if (u.input > 0 || u.output > 0 || (u.totalTokens ?? 0) > 0) onUsage(u); }
			settle();
		} catch (error) {
			if (settled) {
				console.error("[acp turn] error after turn settled:", error instanceof Error ? error.message : "unknown error");
				return;
			}
			if (sawAbort) {
				console.error("[acp turn] error after abort:", error instanceof Error ? error.message : "unknown error");
				settle();
				return;
			}
			console.error("[acp turn] prompt failed:", error);
			reportedErrorText = onError?.(error) ?? "An error occurred.";
			send({ type: "error", errorText: reportedErrorText });
			settle();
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
			session.cancel();
		},
	};
}
