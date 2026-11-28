import type { AssistantMessage, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

import type { PoseQuestion, ReportUsageInput, TeachingMessage } from "../../agent/external-loop/contract.ts";
import type { TurnWireEvent } from "../pi/ui-stream.ts";
import type { HarnessIdentity } from "./acp-session.ts";

const emptyUsage = (): Usage => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

type Content = AssistantMessage["content"][number];

export interface ExternalViewHooks {
	send(event: TurnWireEvent): void;
}

function quizArguments(pose: PoseQuestion): Record<string, unknown> {
	const options = pose.options.map((o) => ({ label: o.label, value: o.value?.trim() || o.label }));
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
 * Adapts one external turn into the pi `TurnWireEvent` dialect the unchanged
 * UI consumes. The harness reports finished messages, never deltas, so each
 * assistant message is emitted as a complete snapshot. Only the quiz the
 * teacher poses is projected; the harness's own tool traffic stays out of the
 * LH view. The LH record owns the user turn and the question's result, so
 * recorded user and tool-result messages never enter the persisted state.
 */
export class ExternalViewAdapter {
	private readonly hooks: ExternalViewHooks;
	private readonly identity: HarnessIdentity;
	private readonly texts: string[] = [];
	private posed?: { toolCallId: string; pose: PoseQuestion };
	private usage: Usage = emptyUsage();
	private ended = false;

	constructor(hooks: ExternalViewHooks, identity: HarnessIdentity) {
		this.hooks = hooks;
		this.identity = identity;
	}

	/** The turn's final assistant messages from `record_turn`. */
	pushMessages(messages: readonly TeachingMessage[]): void {
		if (this.ended) return;
		for (const message of messages) {
			if (message.role !== "assistant") continue;
			const text = message.content.trim();
			if (!text) continue;
			this.texts.push(text);
			const assistant = this.assistant(text);
			this.emitMessage("message_start", assistant);
			this.emitMessage("message_update", assistant);
			this.emitMessage("message_end", assistant);
		}
	}

	/** A pose_question call. Emits the synthetic quiz tool call under the
	 *  LH-minted toolCallId (the learner's answer later keys on it) so the
	 *  question dock mounts while the harness finishes its turn. */
	onPose(pose: PoseQuestion, toolCallId: string): void {
		if (this.ended || this.posed) return;
		this.posed = { toolCallId, pose };
		const assistant = this.posedAssistant();
		this.emitMessage("message_start", assistant);
		this.emitMessage("message_update", assistant);
		this.emitMessage("message_end", assistant);
		const placeholder = this.placeholder();
		this.hooks.send({
			type: "tool_execution_end",
			toolCallId,
			toolName: "quiz",
			result: placeholder,
			isError: false,
		} as TurnWireEvent);
	}

	reportUsage(input: ReportUsageInput): void {
		const tokens = input.tokens ?? 0;
		const cost = input.cost ?? 0;
		this.usage = {
			...emptyUsage(),
			input: 0,
			output: tokens,
			totalTokens: tokens,
			cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
		};
	}

	usageSnapshot(): Usage {
		return this.usage;
	}

	/** Terminal view events. The persisted state is read through finalMessages. */
	finish(): void {
		if (this.ended) return;
		this.ended = true;
		const messages = this.finalMessages();
		const last = [...messages].reverse().find((message) => (message as { role?: string }).role === "assistant");
		if (last) {
			this.hooks.send({
				type: "turn_end",
				message: last,
				toolResults: this.posed ? [this.placeholder()] : [],
			} as TurnWireEvent);
		}
		this.hooks.send({ type: "agent_end", messages } as TurnWireEvent);
	}

	/** Full turn state for the base-count settle. No reported content means no
	 *  assistant: a failed or empty turn must not add a phantom message. */
	finalMessages(): AgentMessage[] {
		const messages: AgentMessage[] = this.texts.map((text) => this.assistant(text));
		if (this.posed) messages.push(this.posedAssistant(), this.placeholder() as unknown as AgentMessage);
		return messages;
	}

	private emitMessage(kind: "message_start" | "message_update" | "message_end", message: AgentMessage): void {
		this.hooks.send({ type: kind, message } as TurnWireEvent);
	}

	/**
	 * The harness omits the pi/LH envelope fields (api, provider, model, usage,
	 * stopReason). Stamp the configured harness owner so the unchanged dock can
	 * render every snapshot.
	 */
	private assistant(text: string): AgentMessage {
		return {
			role: "assistant",
			content: [{ type: "text", text }],
			api: this.identity.api,
			provider: this.identity.provider,
			model: this.identity.model,
			usage: this.usage,
			stopReason: "stop",
			timestamp: Date.now(),
		} as unknown as AgentMessage;
	}

	private posedAssistant(): AgentMessage {
		const toolCallId = this.posed!.toolCallId;
		const content: Content[] = [{
			type: "toolCall",
			id: toolCallId,
			name: "quiz",
			arguments: quizArguments(this.posed!.pose),
		} as Content];
		return {
			role: "assistant",
			content,
			api: this.identity.api,
			provider: this.identity.provider,
			model: this.identity.model,
			usage: this.usage,
			stopReason: "toolUse",
			timestamp: Date.now(),
		} as unknown as AgentMessage;
	}

	private placeholder(): ToolResultMessage {
		return {
			role: "toolResult",
			toolCallId: this.posed!.toolCallId,
			toolName: "quiz",
			content: [{ type: "text", text: "Question posed — awaiting learner answer" }],
			details: null,
			isError: false,
			timestamp: Date.now(),
		};
	}
}
