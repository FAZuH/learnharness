import type { Usage } from "@earendil-works/pi-ai";

import { ChatInputError, inputAppends, type TurnInput } from "../../core/input-events.ts";
import { compactAnswerForModel } from "../../core/question-core.ts";
import { asAgentMessages, danglingQuestionOf, hasUnresolvedQuestion, type LhMessage } from "../../core/native-messages.ts";
import { sideConversationEntries } from "../../core/side-chat.ts";
import type { CallUsage } from "../../core/contracts.ts";
import { buildHistoryBlock } from "../../agent/acp/instructions.ts";
import { AcpUnavailableError, closeAcpSession, getSession } from "../../agent/acp/teacher-session.ts";
import { acpEffectivePin } from "../teaching-driver-capability.ts";
import { AcpRpcError } from "../../agent/acp/acp-client.ts";
import type { BridgeToolCall, BridgeToolName, BridgeToolResult } from "../../agent/acp/pose-bridge.ts";
import { createWebTools } from "../../agent/tools/web.ts";
import { planTools } from "../../agent/tools/plan.ts";
import { searchProvider } from "../search.ts";
import { beginTurn, endTurn } from "../turn-liveness.ts";
import { registerTurn, rememberTurnFailure, unregisterTurn } from "../turn-runs.ts";
import { effectiveSettings, stores } from "../stores.ts";
import { getPluginAgentContributions } from "../plugins.ts";
import { sideChats, type SideChatService } from "../side-chat.ts";
import { settlePersistTurn, TurnPersistenceError } from "../turn-service.ts";
import { acpTurnDriver } from "../turn-driver.ts";
import { ACP_VIRTUAL_MODEL } from "./event-adapter.ts";

type TeachingInput = Extract<TurnInput, { type: "text" | "answer" }>;

/**
 * One teaching turn over the server-owned native record, run on OpenCode ACP.
 * Write-ahead append, liveness, usage and settle are shared with the pi
 * composition; only the TurnDriver differs. The LH record stays authoritative
 * and the ACP session is a cache keyed by chatId. Provider/model/key gates
 * are intentionally absent: OpenCode owns the model and billing here.
 * ACP v1 limitations (opt-in): graph extraction, compaction, prober phase
 * and image inputs do NOT run on this path (text-only prompt blocks, full
 * transcript history projection); plugin tools are not bridged (instruction
 * text only). See NOTES.md.
 */
/** Model-visible history for ACP: side-question delivery entries join the
 *  history projection (never the persisted record), mirroring pi ordering. */
export function acpHistoryMessages(
	recordMessages: readonly LhMessage[],
	appends: readonly LhMessage[],
	inputType: string,
	sideEntries: readonly LhMessage[],
): LhMessage[] {
	return inputType === "answer"
		? [...recordMessages, ...appends, ...sideEntries]
		: [...recordMessages, ...sideEntries, ...appends];
}

/** The graded answer carried IN the prompt text, not only in AGENTS.md:
 *  a kept session must see it even if OpenCode caches instructions. */
export function answerPromptText(appends: readonly LhMessage[]): string {
	const details = (appends[0] as { details?: unknown } | undefined)?.details;
	return JSON.stringify(
		details ? compactAnswerForModel(details as Parameters<typeof compactAnswerForModel>[0]) : {},
	);
}
export async function runAcpTeachingTurn(
	chatId: string,
	input: TeachingInput,
	record: NonNullable<ReturnType<typeof stores.chatStore.getChat>>,
	sideContext: Pick<SideChatService, "snapshot"> = sideChats,
): Promise<Response> {
	let appends;
	try {
		appends = inputAppends(record, input);
	} catch (err) {
		if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
		throw err;
	}
	// Side-question delivery entries + plugin contributions + prompt switches
	// mirror the pi composition seams (instructions level only; plugin tools
	// are not bridged under ACP, and pose_question is always-on so tool
	// toggles do not filter the bridge). Resolved before beginTurn like pi.
	const afterInput = [...record.messages, ...appends];
	const sideEntries = hasUnresolvedQuestion(afterInput)
		? []
		: sideConversationEntries({ messages: record.messages, sideChats: sideContext.snapshot(chatId) }, afterInput);
	let pluginInstructions: string[] = [];
	try {
		const factory = await getPluginAgentContributions();
		const contributions = factory({ chatId, agent: "teacher" }, ["pose_question"]);
		pluginInstructions = [...contributions.instructions];
		if (contributions.tools.length) console.error(`[chat ${chatId}] ACP: ${contributions.tools.length} plugin tool(s) are not bridged under the ACP driver`);
	} catch (error) {
		console.error("[plugins] Agent contributions unavailable:", error);
	}
	const enabledSegmentKeys = effectiveSettings().agent?.prompts;
	if (!beginTurn(chatId)) {
		return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
	}
	let turnClaimed = true;
	let keepSession = false;
	const release = () => {
		endTurn(chatId);
		unregisterTurn(chatId);
		// A pose leaves a question the learner will answer on this session
		// (steering or next prompt). Otherwise the cache has no consumer:
		// release it at turn end so it cannot live for the server's lifetime.
		if (!keepSession) closeAcpSession(chatId);
	};
	const merged = [...record.messages, ...appends];
	try {
		stores.chatStore.saveMessages(chatId, merged);
	} catch (err) {
		console.error(`[chat ${chatId}] ACP write-ahead persist failed:`, err);
		release();
		return new Response("Your input could not be saved. Please try again.", { status: 500 });
	}

	const history = buildHistoryBlock({ ...record, messages: acpHistoryMessages(record.messages, appends, input.type, sideEntries) });
	const session = getSession(chatId, history);
	const step = input.type === "answer"
		? `The learner answered your last question. Their answer (graded tool result):\n${JSON.stringify(
				(appends[0] as { details?: unknown })?.details
					? compactAnswerForModel((appends[0] as { details: Parameters<typeof compactAnswerForModel>[0] }).details)
					: {},
			)}\n\nGrade it against the answer you committed, then continue the lesson. Pose the next question with pose_question when a check is due.`
		: `New learner message: ${JSON.stringify(input.text || "(empty)")}.\nTeach the next reasoning step. Pose a question with pose_question when a check is due.`;

	const promptBlocks = input.type === "answer"
		? [{ type: "text", text: "The learner answered your question (graded): " + answerPromptText(appends) + ". Grade it against the answer you committed, then continue the lesson." }]
		: [{ type: "text", text: input.text || "(continue)" }];

	// Bridge tool set: the SAME LH implementations the pi teacher
	// gets for web + plan, advertised over the per-session MCP bridge. Native
	// OpenCode web stays denied; only these declared ids are permitted.
	const bridgeToolSet = { ...createWebTools(searchProvider), ...planTools({ chatId, chatStore: stores.chatStore }) };
	const bridgeTools = Object.values(bridgeToolSet).map((tool) => ({
		name: tool.name as BridgeToolName,
		description: tool.description ?? "",
		inputSchema: tool.parameters as unknown as Record<string, unknown>,
	}));
	const executeBridgeTool = async (call: BridgeToolCall): Promise<BridgeToolResult> => {
		const tool = bridgeToolSet[call.tool as keyof typeof bridgeToolSet];
		if (!tool) return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: `unknown bridge tool ${call.tool}` }) }], isError: true };
		try {
			const result = await tool.execute(call.toolCallId, call.args as never);
			const text = result.content.map((c) => (c.type === "text" ? c.text : "")).filter(Boolean).join("\n");
			return { content: [{ type: "text", text: text || JSON.stringify(result.details ?? null) }], ...(result.details !== undefined ? { details: result.details } : {}) };
		} catch (error) {
			return { content: [{ type: "text", text: `${call.tool} failed: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
		}
	};

	const turnUsageId = crypto.randomUUID();
	const steps: CallUsage[] = [];
	const modelId = ACP_VIRTUAL_MODEL;
	try {
		const handle = acpTurnDriver({
			session,
			baseMessages: asAgentMessages(merged),
			history,
			startOpts: { chatId, history, firstStep: step, modelId: acpEffectivePin().pin, enabledSegmentKeys, pluginInstructions },
			step,
			enabledSegmentKeys,
			pluginInstructions,
			promptBlocks,
			bridgeTools,
			executeBridgeTool,
			deliver: (blocks) => session.deliverAnswer(blocks),
			onError: (error) => {
				console.error(`[chat ${chatId}] ACP turn error:`, error);
				const message = error instanceof Error ? error.message : "";
				if (error instanceof AcpUnavailableError || message.includes("ENOENT")) return message;
				if (error instanceof AcpRpcError) return error.code !== undefined ? `${message} (code ${error.code})` : message;
				return "An error occurred.";
			},
			onSettleError: (error) => error instanceof TurnPersistenceError ? error.message : "An error occurred.",
			onSettleFailure: (error, reportedErrorText) => {
				rememberTurnFailure(chatId, reportedErrorText ?? "Failed to settle the turn");
				release();
			},
			onUsage: (usage: Usage) => {
				// Never persist a phantom all-zero step (posed turns snapshot
				// usage before the prompt result lands).
				if (!(usage.input > 0 || usage.output > 0 || (usage.totalTokens ?? 0) > 0)) return;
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
				// The adapter hands FULL state; the write-ahead prefix is
				// already durable, so slice past its count. A driver emitting
				// only new messages would persist nothing here.
				const stamped = settlePersistTurn(stores.chatStore, chatId, {
					fullState,
					baseCount: merged.length,
					isAborted,
				});
				keepSession = danglingQuestionOf(stamped) !== null;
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
		console.error(`[chat ${chatId}] ACP turn failed to start:`, err);
		if (turnClaimed) release();
		return Response.json({ error: "Failed to start the turn" }, { status: 500 });
	}
}
