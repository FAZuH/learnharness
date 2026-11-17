import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import { AcpClient, type AcpAgentCapabilities } from "../src/agent/acp/acp-client.ts";
import { harnessRegistry, type HarnessConfig } from "../src/agent/acp/harness-config.ts";
import {
	BRIDGE_NAME,
	POSE_CALLBACK_PATH,
	POSE_CALLBACK_TOKEN_ENV,
	POSE_CALLBACK_URL_ENV,
	createPoseBridge,
	createStdioPoseBridge,
	type PoseCall,
	type PoseQuestion,
	type PoseTransportBridge,
	type StdioMcpServerConfig,
} from "../src/agent/acp/pose-bridge.ts";
import { AcpTeacherSession, mcpTransport, takePosePending } from "../src/agent/acp/teacher-session.ts";

const POSE_ARGS = {
	question: "Which color is warmer?",
	options: [{ label: "Red", value: "red" }, { label: "Blue", value: "blue" }],
	correctAnswer: "red",
	explanation: "Red has a longer wavelength.",
};

interface Wire {
	id?: number;
	method?: string;
	result?: unknown;
}

function fakeAcpAgent(initResult: Record<string, unknown>) {
	const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(): boolean; send(): boolean };
	child.stdin = new PassThrough();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.stdin.on("error", () => {});
	child.stdout.on("error", () => {});
	child.kill = () => true;
	child.send = () => true;
	const wire: Wire[] = [];
	child.stdin.on("data", (chunk: Buffer) => {
		for (const line of chunk.toString().split("\n")) {
			if (!line) continue;
			try { wire.push(JSON.parse(line) as Wire); } catch { /* partial */ }
		}
	});
	const client = new AcpClient({ cwd: "/tmp", spawn: (() => child) as unknown as typeof spawn });
	const respond = (id: number, result: Record<string, unknown>) => {
		child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
	};
	const start = async () => {
		const init = client.initialize();
		respond(wire.find((w) => w.method === "initialize")!.id!, initResult);
		await init;
	};
	return { client, child, wire, respond, start };
}

describe("AcpClient advertises HTTP MCP from the initialize result", () => {
	it("supports HTTP MCP when agentCapabilities.mcpCapabilities.http is true", async () => {
		const { client, start } = fakeAcpAgent({
			protocolVersion: 1,
			agentCapabilities: { mcpCapabilities: { http: true, sse: false } },
		});
		await start();
		assert.equal(client.capabilities().supportsHttpMcp(), true);
		client.close();
	});

	it("does not support HTTP MCP when the field is absent", async () => {
		const { client, start } = fakeAcpAgent({ protocolVersion: 1, agentCapabilities: {} });
		await start();
		assert.equal(client.capabilities().supportsHttpMcp(), false);
		client.close();
	});

	it("does not support HTTP MCP when the field is false", async () => {
		const { client, start } = fakeAcpAgent({
			protocolVersion: 1,
			agentCapabilities: { mcpCapabilities: { http: false } },
		});
		await start();
		assert.equal(client.capabilities().supportsHttpMcp(), false);
		client.close();
	});
});

function callbackFrom(server: StdioMcpServerConfig): { url: string; token: string } {
	const url = server.env.find((e) => e.name === POSE_CALLBACK_URL_ENV)?.value;
	const token = server.env.find((e) => e.name === POSE_CALLBACK_TOKEN_ENV)?.value;
	assert.ok(url, "callback URL is passed in the stdio env");
	assert.ok(token, "bearer token is passed in the stdio env");
	return { url, token };
}

function postPose(url: string, token: string | undefined, payload: unknown): Promise<Response> {
	return fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(token === undefined ? {} : { authorization: token }),
		},
		body: JSON.stringify(payload),
	});
}

function requestPose(url: string, token: string | undefined, method: string): Promise<Response> {
	return fetch(url, {
		method,
		headers: token === undefined ? {} : { authorization: token },
	});
}

describe("stdio pose bridge exposes an authenticated loopback pose callback", () => {
	it("returns a spec-conformant stdio mcpServer config with no type, no URL, and an inline fetch script", async (t) => {
		const bridge = await createStdioPoseBridge();
		t.after(() => bridge.close());
		const server = bridge.mcpServer;

		assert.equal("type" in server, false, "ACP v1 stdio variant has no type field");
		assert.equal(server.name, BRIDGE_NAME);
		assert.equal(server.command, process.execPath);
		assert.deepEqual(server.args.slice(0, 2), ["--input-type=module", "-e"], "runs an inline ESM script");
		const script = server.args[2]!;
		assert.ok(script.includes("fetch("), "inline script POSTs the pose over HTTP");
		assert.ok(script.includes(POSE_CALLBACK_URL_ENV), "script reads the callback URL from env");
		assert.ok(script.includes(POSE_CALLBACK_TOKEN_ENV), "script reads the bearer token from env");
		assert.equal(script.includes("process.send"), false, "no IPC to a LearnHarness-spawned child");
		assert.equal("url" in server, false, "stdio config has no HTTP url");
		assert.equal("headers" in server, false, "stdio config has no bearer headers");

		const { url, token } = callbackFrom(server);
		assert.ok(url.startsWith("http://127.0.0.1:"), "callback is loopback-only");
		assert.ok(url.endsWith(POSE_CALLBACK_PATH));
		assert.match(token, /^Bearer /);
	});

	it("relays a callback pose to the parent handler, stores it pending, and returns the ack", async (t) => {
		const config: HarnessConfig = { ...harnessRegistry.opencode!, correlationMetaKey: "io.test/sessionId" };
		const bridge = await createStdioPoseBridge({ config });
		t.after(() => bridge.close());
		const seen: PoseCall[] = [];
		bridge.setPoseHandler((call) => seen.push(call));
		const { url, token } = callbackFrom(bridge.mcpServer);

		const res = await postPose(url, token, {
			args: POSE_ARGS,
			meta: { "io.test/sessionId": "ses_stdio_7", progressToken: 99 },
		});
		assert.equal(res.status, 200);
		const ack = (await res.json()) as { toolCallId: string; text: string };

		assert.equal(seen.length, 1);
		assert.equal(seen[0]!.sessionId, "ses_stdio_7", "correlation uses the configured _meta key");
		assert.equal(seen[0]!.progressToken, 99);
		assert.deepEqual(seen[0]!.pose, POSE_ARGS);
		const toolCallId = seen[0]!.toolCallId;
		assert.match(toolCallId, /^acp-pose-/);
		assert.equal(ack.toolCallId, toolCallId);
		assert.deepEqual(bridge.getPending(toolCallId), POSE_ARGS);
		assert.deepEqual(JSON.parse(ack.text), {
			ok: true,
			toolCallId,
			note: "question posed; awaiting learner answer",
		});
	});

	it("rejects poses without the fresh bearer token", async (t) => {
		const bridge = await createStdioPoseBridge();
		t.after(() => bridge.close());
		const { url } = callbackFrom(bridge.mcpServer);
		let fired = 0;
		bridge.setPoseHandler(() => { fired++; });

		const absent = await postPose(url, undefined, { args: POSE_ARGS, meta: {} });
		const wrong = await postPose(url, "Bearer wrong", { args: POSE_ARGS, meta: {} });
		assert.equal(absent.status, 401);
		assert.equal(wrong.status, 401);
		assert.equal(fired, 0, "unauthorized poses never reach the handler");
	});

	it("returns 405 for a non-POST callback request", async (t) => {
		const bridge = await createStdioPoseBridge();
		t.after(() => bridge.close());
		let fired = 0;
		bridge.setPoseHandler(() => { fired++; });
		const { url, token } = callbackFrom(bridge.mcpServer);

		assert.equal((await requestPose(url, token, "GET")).status, 405);
		assert.equal(fired, 0, "wrong-method requests never reach the handler");
	});

	it("rejects a payload whose args are not a valid pose question", async (t) => {
		const bridge = await createStdioPoseBridge();
		t.after(() => bridge.close());
		let fired = 0;
		bridge.setPoseHandler(() => { fired++; });
		const { url, token } = callbackFrom(bridge.mcpServer);

		assert.equal((await postPose(url, token, { args: { question: 42 }, meta: {} })).status, 400);
		assert.equal(fired, 0, "malformed args never reach the handler");
	});

	it("rejects a JSON body that is not an object", async (t) => {
		const bridge = await createStdioPoseBridge();
		t.after(() => bridge.close());
		let fired = 0;
		bridge.setPoseHandler(() => { fired++; });
		const { url, token } = callbackFrom(bridge.mcpServer);

		assert.equal((await postPose(url, token, 42)).status, 400);
		assert.equal(fired, 0, "a non-object payload never reaches the handler");
	});

	it("consumes a pending pose once", async (t) => {
		const bridge = await createStdioPoseBridge();
		t.after(() => bridge.close());
		let toolCallId = "";
		bridge.setPoseHandler((call) => { toolCallId = call.toolCallId; });
		const { url, token } = callbackFrom(bridge.mcpServer);
		await postPose(url, token, { args: POSE_ARGS, meta: {} });

		assert.deepEqual(bridge.takePending(toolCallId), POSE_ARGS);
		assert.equal(bridge.takePending(toolCallId), undefined, "second consume finds nothing");
	});

	it("closes the callback listener on close and is idempotent", async () => {
		const bridge = await createStdioPoseBridge();
		const { url, token } = callbackFrom(bridge.mcpServer);
		assert.equal((await postPose(url, token, { args: POSE_ARGS, meta: {} })).status, 200, "listener is live before close");
		await bridge.close();
		await bridge.close();
		await assert.rejects(() => fetch(url, { method: "POST", headers: { authorization: token } }), "listener is gone after close");
	});
});

describe("HTTP pose bridge is unchanged", () => {
	it("still returns a type:http config with a bearer header", async (t) => {
		const bridge = await createPoseBridge();
		t.after(() => bridge.close());
		assert.equal(bridge.mcpServer.type, "http");
		assert.match(bridge.mcpServer.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
		assert.equal(bridge.mcpServer.headers[0]!.name, "Authorization");
		assert.match(bridge.mcpServer.headers[0]!.value, /^Bearer /);
	});
});

function capabilities(http: boolean): AcpAgentCapabilities {
	return {
		protocolVersion: 1,
		agentCapabilities: http ? { mcpCapabilities: { http: true } } : {},
		hasConfigOptions: false,
		supportsMethod: () => false,
		supportsSystemPrompt: () => false,
		supportsHttpMcp: () => http,
	};
}

interface StubBridge extends PoseTransportBridge {
	readonly closes: number;
	put(id: string, pose: PoseQuestion): void;
}

function stubBridge(server: PoseTransportBridge["mcpServer"]): StubBridge {
	const pending = new Map<string, PoseQuestion>();
	const state = { closes: 0 };
	return {
		mcpServer: server,
		setPoseHandler: () => {},
		getPending: (id) => pending.get(id),
		takePending: (id) => { const pose = pending.get(id); if (pose) pending.delete(id); return pose; },
		close: async () => { state.closes++; },
		get closes() { return state.closes; },
		put: (id, pose) => { pending.set(id, pose); },
	};
}

function fakeAcpClient(capsView: AcpAgentCapabilities, events: string[], failNewSession = false) {
	const newSessionCalls: Array<{ mcpServers: unknown[] }> = [];
	const client = {
		onUpdate: () => {},
		initialize: async () => { events.push("initialize"); return {}; },
		capabilities: () => capsView,
		newSession: async (opts: { mcpServers: unknown[] }) => {
			events.push("newSession");
			newSessionCalls.push(opts);
			if (failNewSession) throw new Error("session/new failed");
			return { sessionId: "ses_wire_1" };
		},
		setConfigOption: async () => ({}),
		prompt: async () => ({}),
		steer: async () => ({}),
		cancel: () => {},
		close: () => {},
	} as unknown as AcpClient;
	return { client, newSessionCalls };
}

describe("mcp transport selection", () => {
	it("selects HTTP when the agent advertises mcpCapabilities.http and config allows it", () => {
		assert.equal(mcpTransport(harnessRegistry.opencode!, capabilities(true)), "http");
	});

	it("selects stdio when the agent advertises no HTTP MCP", () => {
		assert.equal(mcpTransport(harnessRegistry.opencode!, capabilities(false)), "stdio");
	});

	it("selects stdio when config disallows HTTP even if advertised", () => {
		const harness: HarnessConfig = { ...harnessRegistry.opencode!, allowHttpMcp: false };
		assert.equal(mcpTransport(harness, capabilities(true)), "stdio");
	});
});

describe("teacher-session transport-aware bridge wiring", () => {
	it("creates the HTTP bridge and passes it to session/new for a full-cap agent", async (t) => {
		const events: string[] = [];
		const { client, newSessionCalls } = fakeAcpClient(capabilities(true), events);
		let seenTransport = "";
		const httpServer = (await (async () => {
			const b = await createPoseBridge();
			t.after(() => b.close());
			return b.mcpServer;
		})());
		const session = new AcpTeacherSession(
			"chat_http_wire",
			"history",
			() => client,
			async (transport) => { seenTransport = transport; events.push("bridge"); return stubBridge(httpServer); },
		);
		t.after(() => session.close());
		await session.start({ chatId: "chat_http_wire", history: "history", firstStep: "step" });

		assert.equal(seenTransport, "http");
		assert.equal((newSessionCalls[0]!.mcpServers[0] as { type: string }).type, "http");
		assert.deepEqual(events, ["initialize", "bridge", "newSession"], "initialize precedes bridge creation");
	});

	it("creates a stdio bridge for a zero-cap agent and closes its callback on session close", async (t) => {
		const events: string[] = [];
		const { client, newSessionCalls } = fakeAcpClient(capabilities(false), events);
		let seenTransport = "";
		let server!: StdioMcpServerConfig;
		let session: AcpTeacherSession | undefined;
		t.after(() => session?.close());
		session = new AcpTeacherSession(
			"chat_stdio_wire",
			"history",
			() => client,
			async (transport) => {
				seenTransport = transport;
				events.push("bridge");
				const bridge = await createStdioPoseBridge();
				server = bridge.mcpServer;
				return bridge;
			},
		);
		await session.start({ chatId: "chat_stdio_wire", history: "history", firstStep: "step" });

		assert.equal(seenTransport, "stdio");
		const handed = newSessionCalls[0]!.mcpServers[0] as StdioMcpServerConfig;
		assert.equal("type" in handed, false);
		assert.equal(handed.command, process.execPath);
		assert.deepEqual(events, ["initialize", "bridge", "newSession"]);
		const { url, token } = callbackFrom(server);
		assert.equal((await postPose(url, token, { args: POSE_ARGS, meta: {} })).status, 200, "callback is live before session close");
		session.close(true);
		await assert.rejects(() => fetch(url, { method: "POST", headers: { authorization: token } }), "callback closed on session close");
	});

	it("closes the bridge when start fails after bridge creation", async (t) => {
		const events: string[] = [];
		const { client } = fakeAcpClient(capabilities(false), events, true);
		const bridge = stubBridge({ name: "x", command: "x", args: [], env: [] });
		const session = new AcpTeacherSession(
			"chat_failed_start",
			"history",
			() => client,
			async () => bridge,
		);
		t.after(() => session.close());
		await assert.rejects(() => session.start({ chatId: "chat_failed_start", history: "history", firstStep: "step" }), /session\/new failed/);
		assert.equal(bridge.closes, 1, "failed start closes the bridge so no listener leaks");
	});

	it("takePosePending finds a pending pose across per-session bridges", async (t) => {
		const a = stubBridge({ name: "a", command: "x", args: [], env: [] });
		const b = stubBridge({ name: "b", command: "x", args: [], env: [] });
		const makeSession = (id: string, bridge: PoseTransportBridge) => {
			const { client } = fakeAcpClient(capabilities(false), [], false);
			const session = new AcpTeacherSession(id, "history", () => client, async () => bridge);
			return session;
		};
		const sa = makeSession("chat_pending_a", a);
		const sb = makeSession("chat_pending_b", b);
		t.after(() => { sa.close(); sb.close(); });
		await sa.start({ chatId: "chat_pending_a", history: "history", firstStep: "step" });
		await sb.start({ chatId: "chat_pending_b", history: "history", firstStep: "step" });

		a.put("acp-pose-target", POSE_ARGS);
		assert.deepEqual(await takePosePending("acp-pose-target"), POSE_ARGS);
		assert.equal(await takePosePending("acp-pose-target"), undefined, "consumed once");
	});
});
