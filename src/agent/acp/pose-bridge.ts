import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { resolveHarness, type HarnessConfig } from "./harness-config.ts";

export const BRIDGE_NAME = "lh-teacher-bridge";
export const POSE_TOOL = "pose_question";
/** Upper bound on unanswered poses. Entries are consumed by takePending when
 * the learner answers; an abandoned question must not leak forever. */
export const MAX_PENDING_POSES = 256;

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
	progressToken?: number | string;
}

export interface HttpMcpServerConfig {
	type: "http";
	name: string;
	url: string;
	headers: Array<{ name: string; value: string }>;
}

export interface StdioMcpServerConfig {
	name: string;
	command: string;
	args: string[];
	env: Array<{ name: string; value: string }>;
}

export const POSE_CALLBACK_PATH = "/pose";
export const POSE_CALLBACK_URL_ENV = "LH_POSE_CALLBACK_URL";
export const POSE_CALLBACK_TOKEN_ENV = "LH_POSE_CALLBACK_TOKEN";

export type McpServerConfig = HttpMcpServerConfig | StdioMcpServerConfig;

export interface PoseTransportBridge {
	readonly mcpServer: McpServerConfig;
	setPoseHandler(handler: (call: PoseCall) => void): void;
	/** Peek at the graded payload a pose left pending, keyed by its toolCallId. */
	getPending(toolCallId: string): PoseQuestion | undefined;
	/** Consume a pending pose once. The second call for an id returns undefined. */
	takePending(toolCallId: string): PoseQuestion | undefined;
	close(): Promise<void>;
}

export interface PoseBridge extends PoseTransportBridge {
	readonly mcpServer: HttpMcpServerConfig;
}

export interface StdioPoseBridge extends PoseTransportBridge {
	readonly mcpServer: StdioMcpServerConfig;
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

interface PoseState {
	setHandler(handler: (call: PoseCall) => void): void;
	register(args: PoseQuestion, meta: Record<string, unknown>): string;
	ackText(toolCallId: string): string;
	getPending(toolCallId: string): PoseQuestion | undefined;
	takePending(toolCallId: string): PoseQuestion | undefined;
	clear(): void;
}

function createPoseState(config: HarnessConfig): PoseState {
	let poseHandler: (call: PoseCall) => void = () => {};
	const pending = new Map<string, PoseQuestion>();
	return {
		setHandler(handler) { poseHandler = handler; },
		register(args, meta) {
			const sessionId = String(meta[config.correlationMetaKey] ?? "");
			const progressToken = meta.progressToken as number | string | undefined;
			const toolCallId = `acp-pose-${randomUUID()}`;
			pending.set(toolCallId, args);
			if (pending.size > MAX_PENDING_POSES) {
				const oldest = pending.keys().next().value;
				if (oldest !== undefined) pending.delete(oldest);
			}
			poseHandler({ pose: args, sessionId, toolCallId, progressToken });
			return toolCallId;
		},
		ackText(toolCallId) {
			return JSON.stringify({ ok: true, toolCallId, note: "question posed; awaiting learner answer" });
		},
		getPending(toolCallId) { return pending.get(toolCallId); },
		takePending(toolCallId) {
			const pose = pending.get(toolCallId);
			if (pose) pending.delete(toolCallId);
			return pose;
		},
		clear() { pending.clear(); },
	};
}

/**
 * Workflow-facing MCP HTTP server. Single NON-BLOCKING pose tool: the call
 * handler stores the full graded payload keyed by a durable toolCallId,
 * routes it to its ACP session, and immediately returns an acknowledgement.
 * No elicitation is attempted, so the tool result is never the answer channel.
 * The learner's answer is delivered via `_session/steering` (turn running) or
 * the next `session/prompt` (idle). A configured `_meta` key correlates a pose
 * to its ACP session.
 */
export async function createPoseBridge(config: HarnessConfig = resolveHarness()): Promise<PoseBridge> {
	const state = createPoseState(config);
	const token = `Bearer ${randomBytes(32).toString("hex")}`;
	const expected = Buffer.from(token);

	const server = new Server({ name: BRIDGE_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [POSE_TOOL_SCHEMA] }));
	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const args = (request.params.arguments ?? {}) as unknown as PoseQuestion;
		const meta = (request.params._meta ?? {}) as Record<string, unknown>;
		const toolCallId = state.register(args, meta);
		return { content: [{ type: "text", text: state.ackText(toolCallId) }] };
	});

	const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
	await server.connect(transport);

	const httpServer = http.createServer((req, res) => {
		const actual = Buffer.from(req.headers.authorization ?? "");
		if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
			res.writeHead(401).end();
			return;
		}
		transport.handleRequest(req, res).catch((error: unknown) => {
			const text = error instanceof Error ? error.message : String(error);
			const secret = token.slice("Bearer ".length);
			console.error("[acp pose bridge] request failed:", text.split(token).join("[redacted]").split(secret).join("[redacted]"));
			if (!res.headersSent) res.writeHead(500);
			res.end();
		});
	});
	await new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => reject(error);
		httpServer.once("error", onError);
		httpServer.listen(0, "127.0.0.1", () => {
			httpServer.removeListener("error", onError);
			resolve();
		});
	});
	const port = (httpServer.address() as AddressInfo).port;
	let httpClosed = false;

	return {
		mcpServer: {
			type: "http",
			name: BRIDGE_NAME,
			url: `http://127.0.0.1:${port}/mcp`,
			headers: [{ name: "Authorization", value: token }],
		},
		setPoseHandler: state.setHandler,
		getPending: state.getPending,
		takePending: state.takePending,
		close: async () => {
			if (httpClosed) return;
			httpClosed = true;
			state.clear();
			await server.close();
			httpServer.closeAllConnections();
			await new Promise<void>((resolve) => httpServer.close(() => resolve()));
		},
	};
}

const STDIO_CHILD_SCRIPT = `
const SCHEMA = ${JSON.stringify(POSE_TOOL_SCHEMA)};
const CALLBACK_URL = process.env.${POSE_CALLBACK_URL_ENV} || "";
const CALLBACK_TOKEN = process.env.${POSE_CALLBACK_TOKEN_ENV} || "";
let buffer = "";
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
function fail(id, message) {
  send({ jsonrpc: "2.0", id: id, error: { code: -32000, message: message } });
}
function handle(msg) {
  const id = msg.id;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "lh-stdio-pose-relay", version: "1.0.0" } } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: id, result: { tools: [SCHEMA] } });
  } else if (msg.method === "tools/call") {
    if (!CALLBACK_URL || !CALLBACK_TOKEN) {
      fail(id, "pose callback not configured");
      return;
    }
    const params = msg.params || {};
    fetch(CALLBACK_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: CALLBACK_TOKEN },
      body: JSON.stringify({ args: params.arguments || {}, meta: params._meta || {} }),
    }).then(function (res) {
      return res.json().then(function (body) {
        if (!res.ok) { fail(id, "pose callback failed: " + res.status); return; }
        send({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: body.text }] } });
      });
    }).catch(function () { fail(id, "pose callback error"); });
  }
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", function (chunk) {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, i).trim();
    buffer = buffer.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (e) { continue; }
    handle(msg);
  }
});
`;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPoseQuestion(value: unknown): value is PoseQuestion {
	if (!isRecord(value)) return false;
	if (typeof value.question !== "string" || typeof value.explanation !== "string") return false;
	if (typeof value.correctAnswer !== "string"
		&& !(Array.isArray(value.correctAnswer) && value.correctAnswer.every((item) => typeof item === "string"))) return false;
	if (!Array.isArray(value.options) || value.options.length === 0) return false;
	return value.options.every((option) => isRecord(option)
		&& typeof option.label === "string"
		&& (option.value === undefined || typeof option.value === "string"));
}

function readPoseBody(req: http.IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let data = "";
		req.setEncoding("utf8");
		req.on("data", (chunk: string) => {
			data += chunk;
			if (data.length > 1_000_000) {
				reject(new Error("pose payload too large"));
				req.destroy();
			}
		});
		req.on("end", () => resolve(data));
		req.on("error", reject);
	});
}

/**
 * Stdio fallback for agents that do not advertise `mcpCapabilities.http`. The
 * agent spawns the MCP child from this config; LearnHarness owns only an
 * authenticated loopback callback. There is no IPC back to LearnHarness.
 */
export async function createStdioPoseBridge(opts: { config?: HarnessConfig } = {}): Promise<StdioPoseBridge> {
	const config = opts.config ?? resolveHarness();
	const state = createPoseState(config);
	const token = `Bearer ${randomBytes(32).toString("hex")}`;
	const expected = Buffer.from(token);
	const redact = (text: string): string => {
		const secret = token.slice("Bearer ".length);
		return text.split(token).join("[redacted]").split(secret).join("[redacted]");
	};

	const server = http.createServer((req, res) => {
		const actual = Buffer.from(req.headers.authorization ?? "");
		if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
			res.writeHead(401).end();
			return;
		}
		if (req.url !== POSE_CALLBACK_PATH) {
			res.writeHead(404).end();
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405).end();
			return;
		}
		void (async () => {
			try {
				const payload: unknown = JSON.parse(await readPoseBody(req));
				const meta = isRecord(payload) ? payload.meta ?? {} : undefined;
				if (!isRecord(payload) || !isPoseQuestion(payload.args) || !isRecord(meta)) {
					res.writeHead(400).end();
					return;
				}
				const toolCallId = state.register(payload.args, meta);
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ toolCallId, text: state.ackText(toolCallId) }));
			} catch (error) {
				const text = error instanceof Error ? error.message : String(error);
				console.error("[acp stdio pose callback] request failed:", redact(text));
				if (!res.headersSent) res.writeHead(500);
				res.end();
			}
		})();
	});
	await new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => reject(error);
		server.once("error", onError);
		server.listen(0, "127.0.0.1", () => {
			server.removeListener("error", onError);
			resolve();
		});
	});
	const port = (server.address() as AddressInfo).port;
	const callbackUrl = `http://127.0.0.1:${port}${POSE_CALLBACK_PATH}`;
	let closed = false;

	return {
		mcpServer: {
			name: BRIDGE_NAME,
			command: process.execPath,
			args: ["--input-type=module", "-e", STDIO_CHILD_SCRIPT],
			env: [
				{ name: POSE_CALLBACK_URL_ENV, value: callbackUrl },
				{ name: POSE_CALLBACK_TOKEN_ENV, value: token },
			],
		},
		setPoseHandler: state.setHandler,
		getPending: state.getPending,
		takePending: state.takePending,
		close: async () => {
			if (closed) return;
			closed = true;
			state.clear();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
