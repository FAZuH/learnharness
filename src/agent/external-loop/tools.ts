import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import {
	isTurnRef,
	TOOLS,
	type PoseQuestion,
	type TeachingMessage,
	type ToolHandlers,
	type TurnRef,
} from "./contract.ts";

export type ToolTextContent = {
	readonly type: "text";
	readonly text: string;
};

export type ToolCallResult = {
	readonly content: ToolTextContent[];
	readonly isError?: boolean;
};

const TURN_FIELDS = {
	chatId: { type: "string", description: "Chat this call belongs to, from the turn_request event." },
	turnId: { type: "string", description: "Turn this call belongs to, from the turn_request event." },
} as const;

const TEACHING_MESSAGE_SCHEMA = {
	type: "object",
	properties: {
		role: { type: "string", enum: ["user", "assistant", "toolResult"] },
		content: { type: "string" },
		toolCallId: { type: "string" },
		toolName: { type: "string" },
		isError: { type: "boolean" },
	},
	required: ["role", "content"],
} as const;

export const TOOL_SCHEMAS: readonly Tool[] = [
	{
		name: TOOLS.poseQuestion,
		description:
			"Pose ONE graded multiple-choice question to the learner, then end your turn. " +
			"The learner answers in the app and the answer arrives with the next turn_request. " +
			"Do not answer the question yourself.",
		inputSchema: {
			type: "object",
			properties: {
				...TURN_FIELDS,
				question: { type: "string", description: "The question text shown to the learner." },
				options: {
					type: "array",
					minItems: 2,
					description: "Answer options, each a bare claim with a stable value.",
					items: {
						type: "object",
						properties: { label: { type: "string" }, value: { type: "string" } },
						required: ["label"],
					},
				},
				correctAnswer: {
					description: "The option value of the correct answer, or an array of values for multi-select.",
					anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
				},
				explanation: { type: "string", description: "Explanation revealed after the learner answers." },
				optionFeedback: {
					type: "array",
					description: "Optional pre-authored feedback per option, keyed by the option value.",
					items: {
						type: "object",
						properties: { value: { type: "string" }, wrong: { type: "string" }, right: { type: "string" } },
						required: ["value"],
					},
				},
				type: { type: "string", enum: ["predict", "check"], description: "Question role in the teaching cycle." },
				nodeId: { type: "string", description: "Plan node this question is about." },
				details: { type: "string", description: "Optional context shown under the question." },
			},
			required: [...Object.keys(TURN_FIELDS), "question", "options", "correctAnswer", "explanation"],
		},
	},
	{
		name: TOOLS.recordTurn,
		description: "Record the full final model-visible message list for this turn.",
		inputSchema: {
			type: "object",
			properties: {
				...TURN_FIELDS,
				messages: { type: "array", items: TEACHING_MESSAGE_SCHEMA },
			},
			required: [...Object.keys(TURN_FIELDS), "messages"],
		},
	},
	{
		name: TOOLS.reportUsage,
		description: "Report token and cost usage for this turn.",
		inputSchema: {
			type: "object",
			properties: {
				...TURN_FIELDS,
				tokens: { type: "number", description: "Total tokens used by the turn." },
				cost: { type: "number", description: "Total cost of the turn in USD." },
			},
			required: [...Object.keys(TURN_FIELDS)],
		},
	},
	{
		name: TOOLS.turnComplete,
		description: "Close the turn once every other report for it has been sent.",
		inputSchema: {
			type: "object",
			properties: {
				...TURN_FIELDS,
				cancelled: { type: "boolean", description: "True when the turn ended without finishing." },
				reason: { type: "string", description: "Why the turn ended early." },
			},
			required: [...Object.keys(TURN_FIELDS)],
		},
	},
	{
		name: TOOLS.getHistory,
		description: "Read earlier chat context that the turn_request did not include.",
		inputSchema: {
			type: "object",
			properties: {
				chatId: { type: "string", description: "Chat to read." },
				cursor: { type: "string", description: "Cursor from an earlier get_history result or turn_request." },
			},
			required: ["chatId"],
		},
	},
];

function text(value: string): ToolCallResult {
	return { content: [{ type: "text", text: value }] };
}

function failure(message: string): ToolCallResult {
	return { content: [{ type: "text", text: message }], isError: true };
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function requireString(source: Record<string, unknown>, key: string): string {
	const value = source[key];
	if (typeof value !== "string" || value.length === 0) throw new Error(`${key} must be a non-empty string`);
	return value;
}

function optionalString(source: Record<string, unknown>, key: string): string | undefined {
	const value = source[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error(`${key} must be a string`);
	return value;
}

function optionalNumber(source: Record<string, unknown>, key: string): number | undefined {
	const value = source[key];
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${key} must be a number`);
	return value;
}

function optionalBoolean(source: Record<string, unknown>, key: string): boolean | undefined {
	const value = source[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
	return value;
}

function requireTurnRef(args: Record<string, unknown>): TurnRef {
	if (!isTurnRef(args)) throw new Error("chatId and turnId must be non-empty strings");
	return { chatId: args.chatId, turnId: args.turnId };
}

function readPoseQuestion(args: Record<string, unknown>): PoseQuestion {
	const question = requireString(args, "question");
	const explanation = requireString(args, "explanation");
	const rawOptions = args.options;
	if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
		throw new Error("options must be a non-empty array");
	}
	const options = rawOptions.map((item, index) => {
		const option = asRecord(item);
		if (!option) throw new Error(`options[${index}] must be an object`);
		const value = optionalString(option, "value");
		return {
			label: requireString(option, "label"),
			...(value === undefined ? {} : { value }),
		};
	});

	const correct = args.correctAnswer;
	let correctAnswer: string | string[];
	if (typeof correct === "string") correctAnswer = correct;
	else if (Array.isArray(correct) && correct.every((entry) => typeof entry === "string")) correctAnswer = correct as string[];
	else throw new Error("correctAnswer must be a string or an array of strings");

	const questionType = optionalString(args, "type");
	if (questionType !== undefined && questionType !== "predict" && questionType !== "check") {
		throw new Error('type must be "predict" or "check"');
	}

	const rawFeedback = args.optionFeedback;
	let optionFeedback: PoseQuestion["optionFeedback"];
	if (rawFeedback !== undefined) {
		if (!Array.isArray(rawFeedback)) throw new Error("optionFeedback must be an array");
		optionFeedback = rawFeedback.map((item, index) => {
			const feedback = asRecord(item);
			if (!feedback) throw new Error(`optionFeedback[${index}] must be an object`);
			const wrong = optionalString(feedback, "wrong");
			const right = optionalString(feedback, "right");
			return {
				value: requireString(feedback, "value"),
				...(wrong === undefined ? {} : { wrong }),
				...(right === undefined ? {} : { right }),
			};
		});
	}

	const nodeId = optionalString(args, "nodeId");
	const details = optionalString(args, "details");

	return {
		question,
		options,
		correctAnswer,
		explanation,
		...(optionFeedback === undefined ? {} : { optionFeedback }),
		...(questionType === undefined ? {} : { type: questionType }),
		...(nodeId === undefined ? {} : { nodeId }),
		...(details === undefined ? {} : { details }),
	};
}

function readTeachingMessages(value: unknown): TeachingMessage[] {
	if (!Array.isArray(value)) throw new Error("messages must be an array");
	return value.map((item, index) => {
		const message = asRecord(item);
		if (!message) throw new Error(`messages[${index}] must be an object`);
		const role = message.role;
		if (role !== "user" && role !== "assistant" && role !== "toolResult") {
			throw new Error(`messages[${index}].role must be user, assistant or toolResult`);
		}
		const toolCallId = optionalString(message, "toolCallId");
		const toolName = optionalString(message, "toolName");
		const isError = optionalBoolean(message, "isError");
		return {
			role,
			content: requireString(message, "content"),
			...(toolCallId === undefined ? {} : { toolCallId }),
			...(toolName === undefined ? {} : { toolName }),
			...(isError === undefined ? {} : { isError }),
		};
	});
}

export function callTool(
	handlers: ToolHandlers | undefined,
	name: string,
	rawArgs: unknown,
	meta: Record<string, unknown>,
): ToolCallResult {
	if (!handlers) return failure("external loop bridge has no tool handlers installed");
	const args = asRecord(rawArgs) ?? {};
	try {
		switch (name) {
			case TOOLS.poseQuestion: {
				const ref = requireTurnRef(args);
				return text(handlers.poseQuestion(readPoseQuestion(args), ref, meta));
			}
			case TOOLS.recordTurn: {
				const ref = requireTurnRef(args);
				handlers.recordTurn({ ...ref, messages: readTeachingMessages(args.messages) });
				return text(JSON.stringify({ ok: true, turnId: ref.turnId }));
			}
			case TOOLS.reportUsage: {
				const ref = requireTurnRef(args);
				const tokens = optionalNumber(args, "tokens");
				const cost = optionalNumber(args, "cost");
				handlers.reportUsage({
					...ref,
					...(tokens === undefined ? {} : { tokens }),
					...(cost === undefined ? {} : { cost }),
				});
				return text(JSON.stringify({ ok: true, turnId: ref.turnId }));
			}
			case TOOLS.turnComplete: {
				const ref = requireTurnRef(args);
				const cancelled = optionalBoolean(args, "cancelled");
				const reason = optionalString(args, "reason");
				handlers.turnComplete({
					...ref,
					...(cancelled === undefined ? {} : { cancelled }),
					...(reason === undefined ? {} : { reason }),
				});
				return text(JSON.stringify({ ok: true, turnId: ref.turnId }));
			}
			case TOOLS.getHistory: {
				const chatId = requireString(args, "chatId");
				const cursor = optionalString(args, "cursor");
				return text(JSON.stringify(handlers.getHistory(cursor === undefined ? { chatId } : { chatId, cursor })));
			}
			default:
				return failure(`unknown tool "${name}"`);
		}
	} catch (error) {
		return failure(`${name}: ${errorText(error)}`);
	}
}
