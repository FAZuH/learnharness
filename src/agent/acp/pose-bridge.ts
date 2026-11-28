import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export const BRIDGE_NAME = "lh-teacher-bridge";
export const POSE_TOOL = "pose_question";

/** The full graded-quiz authoring payload the teacher supplies when it poses
 * a question. Mirrors the LH quiz input contract (core/question-core.ts) so
 * the synthetic tool call the adapter emits renders in the unchanged dock. */
export interface PoseQuestion {
	question: string;
	options: Array<{ label: string; value?: string }>;
	correctAnswer: string | string[];
	explanation: string;
	type?: "predict" | "check";
	nodeId?: string;
	details?: string;
}

export interface PoseCall {
	pose: PoseQuestion;
	sessionId: string;
	progressToken?: number | string;
}

export interface PoseBridge {
	mcpServer: {
		type: "http";
		name: string;
		url: string;
		headers: Array<{ name: string; value: string }>;
	};
	setPoseHandler(handler: (call: PoseCall) => void): void;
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
			type: { type: "string", enum: ["predict", "check"], description: "Question role in the teaching cycle." },
			nodeId: { type: "string", description: "Plan node this question is about." },
			details: { type: "string", description: "Optional context shown under the question." },
		},
		required: ["question", "options", "correctAnswer", "explanation"],
	},
};

/**
 * Workflow-facing MCP HTTP server. Generalizes the createToolBridge pattern
 * (claude-code/tool-bridge.ts) to a single, NON-BLOCKING pose tool: the call
 * handler records the pose and immediately returns an acknowledgement. The
 * learner's answer is delivered later as the next ACP prompt, never as the
 * tool result. `_meta["ai.opencode/sessionID"]` correlates a pose to its ACP
 * session.
 */
export async function createPoseBridge(): Promise<PoseBridge> {
	const token = `Bearer ${randomBytes(32).toString("hex")}`;
	const expected = Buffer.from(token);
	let poseHandler: (call: PoseCall) => void = () => {};

	const server = new Server({ name: BRIDGE_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [POSE_TOOL_SCHEMA] }));
	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const args = (request.params.arguments ?? {}) as unknown as PoseQuestion;
		const meta = (request.params._meta ?? {}) as Record<string, unknown>;
		const sessionId = String(meta["ai.opencode/sessionID"] ?? "");
		const progressToken = meta.progressToken as number | string | undefined;
		poseHandler({ pose: args, sessionId, progressToken });
		return {
			content: [{ type: "text", text: JSON.stringify({ ok: true, note: "question posed; awaiting learner answer" }) }],
		};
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
			console.error("[acp pose bridge] request failed:", error);
			if (!res.headersSent) res.writeHead(500);
			res.end();
		});
	});
	await new Promise<void>((resolve, reject) => {
		httpServer.once("error", reject);
		httpServer.listen(0, "127.0.0.1", resolve);
	});
	const port = (httpServer.address() as AddressInfo).port;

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
		close: async () => {
			await server.close();
			httpServer.closeAllConnections();
			await new Promise<void>((resolve) => httpServer.close(() => resolve()));
		},
	};
}
