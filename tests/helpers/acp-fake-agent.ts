import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { PassThrough } from "node:stream";

export interface Wire {
	jsonrpc?: string;
	id?: number;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: { code?: number; message?: string };
}

export const ZERO_CAP = {
	protocolVersion: 1,
	agentCapabilities: { configOptions: [], methods: [] },
};

export const FULL_CAP = {
	protocolVersion: 1,
	agentCapabilities: {
		configOptions: [{ id: "mode", type: "select" }],
		methods: ["_session/steering"],
		mcpCapabilities: { http: true, sse: false },
	},
};

export type AgentResponder = (request: Wire) => Wire[];

export interface FakeAgent {
	child: EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(): boolean };
	wire: Wire[];
	/** Every message the fake wrote to stdout, in order. Lets a test capture
	 * exactly what the fake emitted, independent of what the adapter produced. */
	sent: Wire[];
	emit(message: Wire): void;
	close(): void;
}

const response = (id: number, result: unknown): Wire => ({ jsonrpc: "2.0", id, result });
const update = (sessionId: string, sessionUpdate: string, text: string): Wire => ({
	jsonrpc: "2.0",
	method: "session/update",
	params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } },
});

export function createFakeAgent(responder: AgentResponder): FakeAgent {
	const child = new EventEmitter() as FakeAgent["child"];
	child.stdin = new PassThrough();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.stdin.on("error", () => {});
	child.kill = () => true;
	const wire: Wire[] = [];
	const sent: Wire[] = [];
	const emit = (message: Wire): void => {
		sent.push(message);
		child.stdout.write(`${JSON.stringify(message)}\n`);
	};
	child.stdin.on("data", (chunk: Buffer) => {
		for (const line of chunk.toString().split("\n")) {
			if (!line) continue;
			let request: Wire;
			try { request = JSON.parse(line) as Wire; } catch { continue; }
			wire.push(request);
			for (const message of responder(request)) emit(message);
		}
	});
	return {
		child,
		wire,
		sent,
		emit,
		close() { child.stdout.end(); },
	};
}

export function programmaticResponder(
	initResult: Record<string, unknown>,
	opts: { sessionId: string; promptText: string; withUsage?: boolean } = { sessionId: "ses_fake", promptText: "conformance text" },
): AgentResponder {
	const { sessionId, promptText, withUsage = false } = opts;
	return (request) => {
		if (request.method === "initialize") return [response(request.id!, initResult)];
		if (request.method === "session/new") return [response(request.id!, { sessionId })];
		if (request.method === "session/prompt") {
			const result: Record<string, unknown> = { stopReason: "end_turn" };
			if (withUsage) result.usage = { inputTokens: 10, outputTokens: 3, totalTokens: 13 };
			return [
				update(sessionId, "agent_message_chunk", promptText),
				response(request.id!, result),
			];
		}
		if (request.method === "session/set_config_option") return [response(request.id!, { ok: true })];
		if (request.method && request.method.startsWith("_session/")) return [response(request.id!, { outcome: "injected" })];
		return [];
	};
}

export interface ScriptedReply {
	/** One agent_message_chunk update per entry, emitted in this order. */
	chunks: string[];
	result: Record<string, unknown>;
}

/** Responder whose per-turn chunks and finish result are scripted by the test.
 *  Lets backends share a final answer text while differing in chunk splits and
 *  finish shape. */
export function scriptedResponder(
	initResult: Record<string, unknown>,
	sessionId: string,
	replyFor: (promptText: string) => ScriptedReply,
): AgentResponder {
	return (request) => {
		if (request.method === "initialize") return [response(request.id!, initResult)];
		if (request.method === "session/new") return [response(request.id!, { sessionId })];
		if (request.method === "session/prompt") {
			const promptText = ((request.params?.prompt as Array<{ text?: string }>) ?? [])
				.map((block) => block.text ?? "").join("");
			const reply = replyFor(promptText);
			return [
				...reply.chunks.map((chunk) => update(sessionId, "agent_message_chunk", chunk)),
				response(request.id!, reply.result),
			];
		}
		if (request.method === "session/set_config_option") return [response(request.id!, { ok: true })];
		if (request.method && request.method.startsWith("_session/")) return [response(request.id!, { outcome: "injected" })];
		return [];
	};
}

interface FixtureStep { agent: Wire[] }

export function loadFixture(fixturePath: string): Map<string, FixtureStep> {
	const lines = fs.readFileSync(fixturePath, "utf8").split("\n").filter(Boolean);
	const entries = lines.map((line) => JSON.parse(line) as { dir: "send" | "recv"; msg: Wire });
	const steps = new Map<string, FixtureStep>();
	const occurrences = new Map<string, number>();
	let current: FixtureStep | undefined;
	for (const entry of entries) {
		if (entry.dir === "send" && entry.msg.method) {
			const method = entry.msg.method;
			const n = (occurrences.get(method) ?? 0) + 1;
			occurrences.set(method, n);
			current = { agent: [] };
			steps.set(`${method}#${n}`, current);
		} else if (entry.dir === "recv" && current) {
			current.agent.push(entry.msg);
		}
	}
	return steps;
}

export function replayResponder(steps: Map<string, FixtureStep>): AgentResponder {
	const occurrences = new Map<string, number>();
	return (request) => {
		if (!request.method) return [];
		const n = (occurrences.get(request.method) ?? 0) + 1;
		occurrences.set(request.method, n);
		const step = steps.get(`${request.method}#${n}`);
		if (!step) {
			if (request.method === "session/set_config_option") return [response(request.id!, { ok: true })];
			if (request.method.startsWith("_session/")) return [response(request.id!, { outcome: "injected" })];
			return [];
		}
		return step.agent.map((message) => {
			const isResponse = message.id !== undefined && ("result" in message || "error" in message);
			if (isResponse) return { ...message, id: request.id };
			const isServerRequest = message.method !== undefined && message.id !== undefined;
			if (isServerRequest) return { ...message, id: 100_000 + message.id! };
			return { ...message };
		});
	};
}

export const fakeSpawn = (agent: FakeAgent) => (() => agent.child) as unknown as typeof spawn;
