/** Shared wire contract for the external-harness teaching loop. Both the MCP
 * server (agent side) and the turn driver (server side) import this module. */

export const BRIDGE_NAME = "lh-external-loop";

export const EVENTS = {
	turnRequest: "lh.turn_request",
	learnerAnswer: "lh.learner_answer",
	cancel: "lh.cancel",
} as const;

export const TOOLS = {
	poseQuestion: "pose_question",
	recordTurn: "record_turn",
	reportUsage: "report_usage",
	turnComplete: "turn_complete",
	getHistory: "get_history",
} as const;

/** Correlation fields carried by every event and tool call. */
export interface TurnRef {
	readonly chatId: string;
	readonly turnId: string;
}

export interface TurnRequestPayload extends TurnRef {
	/** Compact teaching state projected from the authoritative LH record. */
	readonly teachingState: string;
	/** Recent model-visible turns, newest last. */
	readonly recent: readonly TeachingMessage[];
	/** Full history is available through get_history when the harness needs it. */
	readonly historyCursor?: string;
	/** Pedagogy and tool contract for this turn. */
	readonly instructions: string;
	/** True when a new ACP session had to be created (cold path). */
	readonly coldStart: boolean;
}

export interface LearnerAnswerPayload extends TurnRef {
	readonly answer: string;
	readonly poseToolCallId?: string;
}

export interface CancelPayload extends TurnRef {
	readonly reason?: string;
}

export interface TeachingMessage {
	readonly role: "user" | "assistant" | "toolResult";
	readonly content: string;
	readonly toolCallId?: string;
	readonly toolName?: string;
	readonly isError?: boolean;
}

export interface PoseQuestion {
	readonly question: string;
	readonly options: ReadonlyArray<{ readonly label: string; readonly value?: string }>;
	readonly correctAnswer: string | readonly string[];
	readonly explanation: string;
	readonly optionFeedback?: ReadonlyArray<{
		readonly value: string;
		readonly wrong?: string;
		readonly right?: string;
	}>;
	readonly type?: "predict" | "check";
	readonly nodeId?: string;
	readonly details?: string;
}

export interface RecordTurnInput extends TurnRef {
	/** Full final model-visible message state for this turn. */
	readonly messages: readonly TeachingMessage[];
}

export interface ReportUsageInput extends TurnRef {
	readonly tokens?: number;
	readonly cost?: number;
}

export interface TurnCompleteInput extends TurnRef {
	readonly cancelled?: boolean;
	readonly reason?: string;
}

/** OpenCode injects this _meta key; other harnesses may omit it. Correlation
 * always uses the chatId/turnId fields above. */
export const OPENCODE_SESSION_META = "ai.opencode/sessionID";

/** Handlers the server-side turn driver installs on the MCP bridge. */
export interface ToolHandlers {
	poseQuestion(input: PoseQuestion, ref: TurnRef, meta: Record<string, unknown>): string;
	recordTurn(input: RecordTurnInput): void;
	reportUsage(input: ReportUsageInput): void;
	turnComplete(input: TurnCompleteInput): void;
	getHistory(input: { chatId: string; cursor?: string }): {
		messages: TeachingMessage[];
		next?: string;
	};
}

/** The MCP server exposed by LearnHarness to the external harness. */
export interface ExternalLoopBridge {
	readonly mcpServer: {
		readonly type: "http";
		readonly name: string;
		readonly url: string;
		readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
	};
	/** Send a draft-extension event notification to every subscribed client. */
	emit(event: string, payload: unknown): void;
	setHandlers(handlers: ToolHandlers): void;
	close(): Promise<void>;
}

export function isTurnRef(value: unknown): value is TurnRef {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return typeof record.chatId === "string" && typeof record.turnId === "string";
}
