import type { AgentMessage } from "@earendil-works/pi-agent-core";

import type { TeachingMessage } from "./contract.ts";

export const RECENT_LIMIT = 12;
export const GRADED_LIMIT = 8;

const MAX_MESSAGE_CHARS = 4_000;
const MAX_QUESTION_CHARS = 300;

export interface TeachingStateProjection {
	readonly teachingState: string;
	readonly recent: TeachingMessage[];
	readonly historyCursor?: string;
}

interface GradedAnswer {
	readonly nodeId?: string;
	readonly toolName: string;
	readonly question: string;
	readonly correct: boolean;
	readonly confidence?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function clip(value: string, limit: number): string {
	const collapsed = value.replace(/\s+/g, " ").trim();
	return collapsed.length > limit ? `${collapsed.slice(0, limit)}…[truncated]` : collapsed;
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			const record = asRecord(block);
			if (!record) return "";
			if (record.type === "text" && typeof record.text === "string") return record.text;
			if (record.type === "image") return "[image]";
			if (record.type === "thinking" && typeof record.thinking === "string") return record.thinking;
			if (record.type === "toolCall" && typeof record.name === "string") {
				return `[tool_call ${record.name} ${JSON.stringify(record.arguments ?? {})}]`;
			}
			return "";
		})
		.filter((part) => part.length > 0)
		.join("\n");
}

function messageId(message: AgentMessage): string | undefined {
	const id = (message as { id?: unknown }).id;
	return typeof id === "string" ? id : undefined;
}

function teachingMessageOf(message: AgentMessage): TeachingMessage | undefined {
	if (message.role === "user") {
		return { role: "user", content: clip(contentText(message.content), MAX_MESSAGE_CHARS) };
	}
	if (message.role === "assistant") {
		return { role: "assistant", content: clip(contentText(message.content), MAX_MESSAGE_CHARS) };
	}
	if (message.role === "toolResult") {
		return {
			role: "toolResult",
			content: clip(contentText(message.content), MAX_MESSAGE_CHARS),
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			isError: message.isError,
		};
	}
	return undefined;
}

function collectGradedAnswers(messages: readonly AgentMessage[]): GradedAnswer[] {
	const callContext = new Map<string, { nodeId?: string; question?: string }>();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			const args = asRecord(block.arguments);
			const nodeId = args?.nodeId;
			const question = args?.question;
			callContext.set(block.id, {
				...(typeof nodeId === "string" && nodeId.length > 0 ? { nodeId } : {}),
				...(typeof question === "string" && question.length > 0 ? { question } : {}),
			});
		}
	}

	const graded: GradedAnswer[] = [];
	for (const message of messages) {
		if (message.role !== "toolResult") continue;
		const details = asRecord(message.details);
		if (!details || typeof details.correct !== "boolean") continue;
		const call = callContext.get(message.toolCallId);
		const questionText = typeof details.questionText === "string" ? details.questionText : call?.question;
		const nodeId = call?.nodeId;
		const confidence = typeof details.confidence === "number" ? details.confidence : undefined;
		graded.push({
			...(nodeId === undefined ? {} : { nodeId }),
			toolName: message.toolName,
			question: clip(questionText ?? "(question not recorded)", MAX_QUESTION_CHARS),
			correct: details.correct,
			...(confidence === undefined ? {} : { confidence }),
		});
	}
	return graded;
}

function renderGradedAnswers(graded: readonly GradedAnswer[]): string[] {
	if (graded.length === 0) return ["Graded answers: none yet"];
	const lines = ["Graded answers (newest last):"];
	for (const answer of graded.slice(-GRADED_LIMIT)) {
		const node = answer.nodeId === undefined ? "" : `[${answer.nodeId}] `;
		const confidence = answer.confidence === undefined ? "" : ` (confidence ${answer.confidence}%)`;
		const verdict = answer.correct ? "correct" : "incorrect";
		lines.push(`- ${node}${answer.toolName}: ${verdict}${confidence} — "${answer.question}"`);
	}
	return lines;
}

function renderMastery(graded: readonly GradedAnswer[]): string {
	if (graded.length === 0) return "Mastery: no graded answers";
	const correct = graded.filter((answer) => answer.correct).length;
	const percent = Math.round((correct / graded.length) * 100);
	return `Mastery: ${correct}/${graded.length} correct (${percent}%)`;
}

export function projectTeachingState(messages: readonly AgentMessage[]): TeachingStateProjection {
	const graded = collectGradedAnswers(messages);
	const nodeId = graded.reduce<string | undefined>(
		(latest, answer) => answer.nodeId ?? latest,
		undefined,
	);

	const teachingState = [
		`Plan node: ${nodeId ?? "unknown"}`,
		...renderGradedAnswers(graded),
		renderMastery(graded),
	].join("\n");

	const visible: Array<{ index: number; message: TeachingMessage }> = [];
	messages.forEach((message, index) => {
		const teaching = teachingMessageOf(message);
		if (teaching) visible.push({ index, message: teaching });
	});

	const window = visible.slice(-RECENT_LIMIT);
	const recent = window.map((entry) => entry.message);
	const hasEarlier = visible.length > window.length;
	const firstId = window.length > 0 ? messageId(messages[window[0]!.index]!) : undefined;

	return {
		teachingState,
		recent,
		...(hasEarlier && firstId !== undefined ? { historyCursor: firstId } : {}),
	};
}
