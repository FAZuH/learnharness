import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export const BRIDGE_NAME = "lh-teacher-bridge";
export const POSE_TOOL = "pose_question";

/** Every tool the bridge may advertise. The permission allowlist
 *  and ListTools both key on this set; anything else stays rejected. */
export const BRIDGE_TOOL_NAMES = [POSE_TOOL, "web_search", "web_fetch", "plan_init"] as const;
export type BridgeToolName = (typeof BRIDGE_TOOL_NAMES)[number];

/** Pre-authored feedback for one option, keyed by that option's exact value. */
export interface PoseOptionFeedback {
	value: string;
	wrong?: string;
	right?: string;
}

/** The full graded-quiz authoring payload the teacher supplies when it poses
 * a question. Mirrors the LH quiz input contract (core/question-core.ts) so
 * the synthetic tool call the adapter emits renders in the unchanged dock. */
export interface PoseQuestion {
	question: string;
	options: Array<{ label: string; value?: string }>;
	correctAnswer: string | string[];
	explanation: string;
	optionFeedback?: PoseOptionFeedback[];
	type?: "predict" | "check";
	nodeId?: string;
	details?: string;
}

export interface PoseCall {
	pose: PoseQuestion;
	sessionId: string;
	toolCallId: string;
}

export interface BridgeToolCall {
	tool: BridgeToolName;
	args: Record<string, unknown>;
	sessionId: string;
	toolCallId: string;
}

/** MCP tool result shape (text content only). */
export interface BridgeToolResult {
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
	/** Structured result for the LH adapter: plan_init's {ok, tree} drives the
	 *  learner-facing plan block. The bridge strips it before the MCP wire
	 *  return, so the model-facing tool result carries text only. */
	details?: unknown;
	[key: string]: unknown;
}

/** One advertised bridge tool (schema supplied by the server layer that owns
 *  the real tool, so the agent layer never imports server code). */
export interface BridgeToolDefinition {
	name: BridgeToolName;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface PoseBridge {
	mcpServer: {
		type: "http";
		name: string;
		url: string;
		headers: Array<{ name: string; value: string }>;
	};
	/** Return false to report the pose unrouted (no live ACP session). */
	setPoseHandler(handler: (call: PoseCall) => boolean | void): void;
	/** Advertised non-pose tools (server layer supplies them before start). */
	setToolDefinitions(definitions: BridgeToolDefinition[]): void;
	/** Executes a non-pose bridge tool; routing already checked the session. */
	setToolHandler(handler: (call: BridgeToolCall) => Promise<BridgeToolResult> | BridgeToolResult): void;
	/** True while the bridge HTTP server answers (any HTTP response counts). */
	reachable(): Promise<boolean>;
	close(): Promise<void>;
}

const POSE_TOOL_SCHEMA = {
	name: POSE_TOOL,
	description:
		"Pose ONE graded multiple-choice question to the learner, then end your turn. " +
		"The learner answers in the app and the answer is delivered back to you on the next turn. " +
		"Do not answer the question yourself.",
	inputSchema: {
		type: "object",
		properties: {
			question: { type: "string", description: "The question text to show the learner." },
			options: {
				type: "array",
				minItems: 2,
				description: "Answer options, each a bare claim with a stable value.",
				items: {
					type: "object",
					properties: {
						label: { type: "string" },
						value: { type: "string" },
					},
					required: ["label"],
				},
			},
			correctAnswer: {
				type: "string",
				description: "The value of the correct option (or a comma-separated list for multi-select).",
			},
			explanation: { type: "string", description: "Explanation revealed after the learner answers." },
			optionFeedback: {
				type: "array",
				description: "Optional pre-authored feedback, one entry per option keyed by that option's value.",
				items: {
					type: "object",
					properties: {
						value: { type: "string" },
						wrong: { type: "string" },
						right: { type: "string" },
					},
					required: ["value"],
				},
			},
			type: { type: "string", enum: ["predict", "check"], description: "Question role in the teaching cycle." },
			nodeId: { type: "string", description: "Plan node this question is about." },
			details: { type: "string", description: "Optional context shown under the question." },
		},
		required: ["question", "options", "correctAnswer", "explanation"],
	},
};

/**
 * Workflow-facing MCP HTTP server. Single NON-BLOCKING pose tool: the call
 * handler stores the full graded payload keyed by a durable toolCallId,
 * routes it to its ACP session, and immediately returns an acknowledgement.
 * No elicitation is attempted, so the tool result is never the answer channel.
 * The learner's answer is delivered via `_session/steering` (turn running) or
 * the next `session/prompt` (idle). `_meta["ai.opencode/sessionID"]` correlates
 * a pose to its ACP session.
 */

/** Structural validation before a pose is stored/routed: an invalid or
 *  unidentifiable pose must fail loudly, never ack ok:true into the void. */
function poseValidationError(args: PoseQuestion, sessionId: string): string | undefined {
	if (!sessionId) return "pose_question requires ai.opencode/sessionID meta identifying the ACP session";
	if (!args || typeof args.question !== "string" || !args.question) return "pose_question requires a question";
	if (!Array.isArray(args.options) || args.options.length < 2 || args.options.some((o) => !o || typeof o.label !== "string" || !o.label)) return "pose_question requires 2+ labelled options";
	if (args.correctAnswer === undefined || args.correctAnswer === null || args.correctAnswer === "") return "pose_question requires correctAnswer";
	if (typeof args.explanation !== "string" || !args.explanation) return "pose_question requires an explanation";
	if (args.type !== "predict" && args.type !== "check") return "pose_question requires type predict|check";
	if (typeof args.nodeId !== "string" || !args.nodeId) return "pose_question requires nodeId";
	return undefined;
}
export async function createPoseBridge(): Promise<PoseBridge> {
	const token = `Bearer ${randomBytes(32).toString("hex")}`;
	const expected = Buffer.from(token);
	let poseHandler: (call: PoseCall) => boolean | void = () => {};
	let toolDefinitions: BridgeToolDefinition[] = [];
	let toolHandler: (call: BridgeToolCall) => Promise<BridgeToolResult> | BridgeToolResult = () => ({ content: [{ type: "text", text: "no bridge tool handler is registered" }], isError: true });

	// Stateless per-request pairs: one Server/transport pair serves exactly
	// one MCP client session, so sequential ACP children (new chats, respawns)
	// failed reconnect with "Server already initialized". Pose calls are
	// client->server only (ack, never elicitation), so no persistent
	// server->client channel is needed.
	const makeServer = () => {
	const server = new Server({ name: BRIDGE_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [POSE_TOOL_SCHEMA, ...toolDefinitions] }));
	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const name = String(request.params.name ?? "");
		const args = (request.params.arguments ?? {}) as unknown as PoseQuestion;
		const meta = (request.params._meta ?? {}) as Record<string, unknown>;
		const sessionId = String(meta["ai.opencode/sessionID"] ?? "");
		const errorResult = (error: string) => ({
			content: [{ type: "text", text: JSON.stringify({ ok: false, error }) }],
			isError: true as const,
		});
		if (name !== POSE_TOOL) {
			if (!(BRIDGE_TOOL_NAMES as readonly string[]).includes(name)) {
				return errorResult(`unknown bridge tool "${name}"`);
			}
			if (!sessionId) return errorResult(`${name} requires ai.opencode/sessionID meta identifying the ACP session`);
			// Internal deadline only: it returns a tool error to the model, it does
			// not cancel the handler. serverExecute settles first (30s guard), so a
			// late result is discarded rather than double-written; plan_init's
			// parse+save is synchronous and web reads are read-only.
			const deadline = 60_000;
			try {
				const result = await Promise.race([
					Promise.resolve(toolHandler({ tool: name as BridgeToolName, args: args as unknown as Record<string, unknown>, sessionId, toolCallId: `acp-tool-${randomUUID()}` })),
					new Promise<BridgeToolResult>((resolve) => setTimeout(() => resolve({ content: [{ type: "text", text: JSON.stringify({ ok: false, error: `${name} timed out after ${deadline}ms` }) }], isError: true }), deadline)),
				]);
				// Wire hygiene: `details` is the in-process carrier for the LH adapter
				// (already consumed by the executor), not model-facing content. Strip
				// it on a copy so the transport never serializes it; the handler's
				// object is never mutated.
				const { details: _details, ...wireResult } = result;
				return wireResult;
			} catch (error) {
				return errorResult(`${name} failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		const validationError = poseValidationError(args, sessionId);
		if (validationError) {
			console.error("[acp pose bridge] rejected pose:", validationError);
			return errorResult(validationError);
		}
		const toolCallId = `acp-pose-${randomUUID()}`;
		if (poseHandler({ pose: args, sessionId, toolCallId }) === false) {
			console.error("[acp pose bridge] unrouted pose for session:", sessionId);
			return errorResult("no ACP session is routed for this pose");
		}
		return {
			content: [{ type: "text", text: JSON.stringify({
				ok: true,
				toolCallId,
				note: "question posed; awaiting learner answer",
			}) }],
		};
	});
	return server;
	};

	const httpServer = http.createServer((req, res) => {
		const actual = Buffer.from(req.headers.authorization ?? "");
		if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
			res.writeHead(401).end();
			return;
		}
		const server = makeServer();
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
		res.on("close", () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
		server.connect(transport)
			.then(() => transport.handleRequest(req, res))
			.catch((error: unknown) => {
				const text = error instanceof Error ? error.message : String(error);
				const secret = token.slice("Bearer ".length);
				console.error("[acp pose bridge] request failed:", text.split(token).join("[redacted]").split(secret).join("[redacted]"));
				if (!res.headersSent) res.writeHead(500);
				res.end();
			});
	});
	await new Promise<void>((resolve, reject) => {
		httpServer.once("error", reject);
		httpServer.listen(0, "127.0.0.1", resolve);
	});
	const port = (httpServer.address() as AddressInfo).port;
	let closed = false;

	return {
		mcpServer: {
			type: "http",
			name: BRIDGE_NAME,
			url: `http://127.0.0.1:${port}/mcp`,
			headers: [{ name: "Authorization", value: token }],
		},
		setPoseHandler(handler) {
			poseHandler = handler;
		},
		setToolDefinitions(definitions) {
			toolDefinitions = definitions;
		},
		setToolHandler(handler) {
			toolHandler = handler;
		},
		reachable: async () => {
			if (closed) return false;
			try {
				await fetch(`http://127.0.0.1:${port}/mcp`, { headers: { Authorization: token }, signal: AbortSignal.timeout(2_000) });
				return true;
			} catch {
				return false;
			}
		},
		close: async () => {
			closed = true;
			httpServer.closeAllConnections();
			await new Promise<void>((resolve) => httpServer.close(() => resolve()));
		},
	};
}
