import type { AssistantMessage, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

import type { LhMessage } from "../../core/native-messages.ts";
import type { AcpUpdate } from "../../agent/acp/acp-client.ts";
import type { BridgeToolCall, BridgeToolResult, PoseCall, PoseQuestion } from "../../agent/acp/pose-bridge.ts";
import type { TurnWireEvent } from "../pi/ui-stream.ts";

const emptyUsage = (): Usage => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

type Content = AssistantMessage["content"][number];

/** Virtual model id stamped on ACP assistant messages and usage rows. */
export const ACP_VIRTUAL_MODEL = "opencode/acp";

export interface AcpAdapterHooks {
	send(event: TurnWireEvent): void;
	onTerminate(): void;
}

function quizArguments(pose: PoseQuestion): Record<string, unknown> {
	const options = (pose.options ?? []).map((o) => {
		if (typeof o === "string") return { label: o, value: o };
		return { label: o.label, value: o.value?.trim() || o.label };
	});
	const correctAnswer = Array.isArray(pose.correctAnswer)
		? pose.correctAnswer
		: String(pose.correctAnswer).split(",").map((v) => v.trim()).filter(Boolean);
	return {
		type: pose.type === "predict" ? "predict" : "check",
		nodeId: pose.nodeId || "lesson-topic",
		question: pose.question,
		options,
		explanation: pose.explanation ?? "",
		correctAnswer: Array.isArray(pose.correctAnswer) ? correctAnswer : correctAnswer[0] ?? "",
		...(pose.optionFeedback?.length ? { optionFeedback: pose.optionFeedback } : {}),
		...(pose.details ? { details: pose.details } : {}),
	};
}

/**
 * Adapts one ACP turn into the pi `TurnWireEvent` dialect the unchanged UI
 * consumes. ACP message chunks are incremental deltas; we accumulate into a
 * single FULL assistant snapshot and emit that on every message_update (the
 * view replaces by slot, never delta-assembles). The one tool call we project
 * is the synthetic quiz emitted when pose_question fires; ACP's own tool
 * traffic (Code Mode `execute`) is intentionally not shown.
 */
export class AcpEventAdapter {
	private readonly hooks: AcpAdapterHooks;
	private content: Content[] = [];
	private started = false;
	private ended = false;
	private posed = false;
	private poseToolCallId?: string;
	private bridgeResults: ToolResultMessage[] = [];
	private usage: Usage = emptyUsage();

	constructor(hooks: AcpAdapterHooks) {
		this.hooks = hooks;
	}

	/** The ACP wire omits the pi/LH envelope fields (api, provider, model,
	 * usage, stopReason). Stamp the virtual OpenCode owner so the unchanged
	 * dock can render every streamed snapshot. */
	/** Single source for the virtual-envelope assistant message (streamed
	 *  snapshots and the persisted final message differ only in stopReason). */
	private assistantEnvelope(stopReason: string) {
		return {
			role: "assistant",
			content: [...this.content],
			api: "openai-completions",
			provider: "opencode",
			model: ACP_VIRTUAL_MODEL,
			usage: this.usage,
			stopReason,
			timestamp: Date.now(),
		};
	}
	private snapshot(): LhMessage {
		return this.assistantEnvelope(this.posed ? "toolUse" : "pending") as unknown as LhMessage;
	}

	private emitMessage(kind: "message_start" | "message_update" | "message_end"): void {
		this.hooks.send({ type: kind, message: this.snapshot() as unknown as AgentMessage } as TurnWireEvent);
	}

	pushUpdate(update: AcpUpdate): void {
		if (this.ended) return;
		const kind = update.sessionUpdate;
		// Latest usage wins (single-step recording only; no compaction logic
		// is derived from it here — LH-side compaction stays authoritative).
		if (kind === "usage_update") {
			this.captureUsage(((update as { usage?: Record<string, unknown> }).usage ?? update) as Record<string, unknown>);
			return;
		}
		let block: Content | undefined;
		if (kind === "agent_thought_chunk" || kind === "thinking_message_chunk") {
			const text = (update.content as { text?: string } | undefined)?.text ?? "";
			if (text) block = { type: "thinking", thinking: text } as Content;
		} else if (kind === "agent_message_chunk") {
			const text = (update.content as { text?: string } | undefined)?.text ?? "";
			if (text) block = { type: "text", text } as Content;
		}
		if (!block) return;
		this.content.push(block);
		if (!this.started) {
			this.started = true;
			this.emitMessage("message_start");
		} else {
			this.emitMessage("message_update");
		}
	}

	/** A pose_question call from the MCP bridge. Emits a synthetic quiz tool
	 * call under the bridge's toolCallId (the answer later keys on it) and
	 * terminates the LH turn so the dock mounts instead of letting the model
	 * answer itself. */
	onPose(call: PoseCall): void {
		if (this.ended) return;
		this.posed = true;
		this.poseToolCallId = call.toolCallId;
		const args = quizArguments(call.pose);
		this.content.push({ type: "toolCall", id: this.poseToolCallId, name: "quiz", arguments: args } as Content);

		if (!this.started) {
			this.started = true;
			this.emitMessage("message_start");
		}
		this.emitMessage("message_update");
		this.emitMessage("message_end");

		const placeholder: ToolResultMessage = {
			role: "toolResult",
			toolCallId: this.poseToolCallId,
			toolName: "quiz",
			content: [{ type: "text", text: "Question posed — awaiting learner answer" }],
			details: null,
			isError: false,
			timestamp: Date.now(),
		};
		this.hooks.send({
			type: "tool_execution_end",
			toolCallId: this.poseToolCallId,
			toolName: "quiz",
			result: placeholder,
			isError: false,
		} as TurnWireEvent);
		// Same virtual-envelope cast as snapshot(): the dock reads these fields
		// on turn_end too, and ACP never sends them.
		this.hooks.send({ type: "turn_end", message: this.snapshot() as unknown as AgentMessage, toolResults: [...this.bridgeResults, placeholder] } as TurnWireEvent);
		this.hooks.send({ type: "agent_end", messages: this.finalMessages() });
		this.ended = true;
		this.hooks.onTerminate();
	}

	/** A non-pose bridge tool call (web_search/web_fetch/plan_init). Surfaces
	 *  the call in the streamed snapshot and records its result so the settled
	 *  turn keeps the pi shape: assistant toolCall + matching toolResult. */
	onBridgeTool(call: BridgeToolCall, result: BridgeToolResult): void {
		if (this.ended) return;
		const text = result.content.map((c) => c.text).join("\n");
		this.content.push({ type: "toolCall", id: call.toolCallId, name: call.tool, arguments: call.args } as Content);
		if (!this.started) {
			this.started = true;
			this.emitMessage("message_start");
		} else {
			this.emitMessage("message_update");
		}
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.toolCallId,
			toolName: call.tool,
			content: [{ type: "text", text }],
			details: (result.details ?? null) as ToolResultMessage["details"],
			isError: result.isError === true,
			timestamp: Date.now(),
		};
		this.bridgeResults.push(toolResult);
		this.hooks.send({ type: "tool_execution_end", toolCallId: call.toolCallId, toolName: call.tool, result: toolResult, isError: result.isError === true } as TurnWireEvent);
	}

	/** A normal (non-pose) prompt completion. A steering ack or an error can
	 * resolve the prompt with no streamed content; that is not a reply and must
	 * never become a fabricated "(no response)" assistant. */
	finishFromPrompt(result: Record<string, unknown>): void {
		this.captureUsage(result.usage as Record<string, unknown> | undefined);
		if (this.ended) return;
		if (!this.started) {
			this.ended = true;
			return;
		}
		this.emitMessage("message_update");
		this.emitMessage("message_end");
		this.hooks.send({ type: "turn_end", message: this.snapshot() as unknown as AgentMessage, toolResults: this.bridgeResults } as TurnWireEvent);
		this.hooks.send({ type: "agent_end", messages: this.finalMessages() });
		this.ended = true;
	}

	captureUsage(raw: Record<string, unknown> | undefined): void {
		if (!raw) return;
		const n = (key: string) => Number(raw[key] ?? 0) || 0;
		this.usage = {
			input: n("inputTokens"),
			output: n("outputTokens"),
			cacheRead: n("cachedReadTokens"),
			cacheWrite: 0,
			reasoning: n("thoughtTokens"),
			totalTokens: n("totalTokens"),
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
	}

	usageSnapshot(): Usage {
		return this.usage;
	}


	/** Full state for the base-count settle. No emitted content means no
	 * assistant: a failed or empty turn must not add a phantom message.
	 * The cast supplies the pi/LH envelope the ACP wire never carries. */
	finalMessages(): AgentMessage[] {
		if (!this.started) return [];
		const assistant = this.assistantEnvelope("stop") as unknown as AgentMessage;
		if (!this.posed) return [assistant, ...this.bridgeResults];
		const placeholder: ToolResultMessage = {
			role: "toolResult",
			toolCallId: this.poseToolCallId!,
			toolName: "quiz",
			content: [{ type: "text", text: "Question posed — awaiting learner answer" }],
			details: null,
			isError: false,
			timestamp: Date.now(),
		};
		return [assistant, ...this.bridgeResults, placeholder as unknown as AgentMessage];
	}
}
