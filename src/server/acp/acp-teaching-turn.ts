import type { Usage } from "@earendil-works/pi-ai";

import { ChatInputError, inputAppends, type TurnInput } from "../../core/input-events.ts";
import { compactAnswerForModel } from "../../core/question-core.ts";
import { asAgentMessages, danglingQuestionOf } from "../../core/native-messages.ts";
import type { CallUsage } from "../../core/contracts.ts";
import { buildHistoryBlock } from "../../agent/acp/instructions.ts";
import { closeAcpSession, getSession, takePosePending } from "../../agent/acp/teacher-session.ts";
import { beginTurn, endTurn } from "../turn-liveness.ts";
import { registerTurn, rememberTurnFailure, unregisterTurn } from "../turn-runs.ts";
import { stores } from "../stores.ts";
import { settlePersistTurn, TurnPersistenceError } from "../turn-service.ts";
import { acpTurnDriver } from "../turn-driver.ts";
import { configuredHarness } from "../teaching-driver-capability.ts";

type TeachingInput = Extract<TurnInput, { type: "text" | "answer" }>;

/**
 * One teaching turn over the server-owned native record, run on OpenCode ACP.
 * Write-ahead append, liveness, usage and settle are the SAME composition as
 * a pi turn; only the TurnDriver differs. The LH record stays authoritative
 * and the ACP session is a cache keyed by chatId. Provider/model/key gates
 * are intentionally absent: OpenCode owns the model and billing here.
 */
export async function runAcpTeachingTurn(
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
	if (input.type === "answer") {
		try {
			await takePosePending(input.toolCallId);
		} catch (error) {
			console.error(`[chat ${chatId}] pose pending cleanup failed:`, error instanceof Error ? error.message : "unknown error");
		}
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

	const history = buildHistoryBlock({ ...record, messages: merged });
	const session = getSession(chatId, history);
	const step = input.type === "answer"
		? `The learner answered your last question. Their answer (graded tool result):\n${JSON.stringify(
				(appends[0] as { details?: unknown })?.details
					? compactAnswerForModel((appends[0] as { details: Parameters<typeof compactAnswerForModel>[0] }).details)
					: {},
			)}\n\nGrade it against the answer you committed, then continue the lesson. Pose the next question with pose_question when a check is due.`
		: `New learner message: ${JSON.stringify(input.text || "(empty)")}.\nTeach the next reasoning step. Pose a question with pose_question when a check is due.`;

	const promptBlocks = input.type === "answer"
		? [{ type: "text", text: "The learner answered your question. Continue the lesson." }]
		: [{ type: "text", text: input.text || "(continue)" }];

	const turnUsageId = crypto.randomUUID();
	const steps: CallUsage[] = [];
	try {
		const modelId = configuredHarness().identity.modelId;
		const handle = acpTurnDriver({
			session,
			baseMessages: asAgentMessages(merged),
			history,
			startOpts: { chatId, history, firstStep: step },
			step,
			promptBlocks,
			deliver: (blocks) => session.deliverAnswer(blocks),
			onError: (error) => {
				console.error(`[chat ${chatId}] ACP turn error:`, error);
				return "An error occurred.";
			},
			onSettleError: (error) => error instanceof TurnPersistenceError ? error.message : "An error occurred.",
			onSettleFailure: (error, reportedErrorText) => {
				rememberTurnFailure(chatId, reportedErrorText ?? "Failed to settle the turn");
				release();
			},
			onUsage: (usage: Usage) => {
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
