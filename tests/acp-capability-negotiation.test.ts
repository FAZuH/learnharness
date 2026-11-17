import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import { AcpClient, type AcpPromptBlock } from "../src/agent/acp/acp-client.ts";
import { optionalCallPlan } from "../src/agent/acp/teacher-session.ts";
import { resolveHarness } from "../src/agent/acp/harness-config.ts";

interface Wire {
	id?: number;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: { code?: number; message?: string };
}

const ZERO_CAP = {
	protocolVersion: 1,
	agentCapabilities: {
		configOptions: [],
		methods: [],
	},
};

const FULL_CAP = {
	protocolVersion: 1,
	agentCapabilities: {
		configOptions: [{ id: "mode", type: "select" }],
		methods: ["_session/steering"],
		mcpCapabilities: { http: true, sse: false },
	},
};

function fakeAgent(initializeResult: Record<string, unknown>) {
	const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(): boolean };
	child.stdin = new PassThrough();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.stdin.on("error", () => {});
	child.kill = () => true;
	const wire: Wire[] = [];
	child.stdin.on("data", (chunk: Buffer) => {
		for (const line of chunk.toString().split("\n")) {
			if (!line) continue;
			try { wire.push(JSON.parse(line) as Wire); }
			catch { /* partial write */ }
		}
	});
	const spawnFn = (() => child) as unknown as typeof spawn;
	const client = new AcpClient({ cwd: "/tmp", spawn: spawnFn });
	const respond = (id: number, result: Record<string, unknown>) => {
		child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
	};
	const sendServerRequest = (id: number, method: string, params: Record<string, unknown>) => {
		child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
	};
	const autoRespond = (method: string) => {
		child.stdin.on("data", (chunk: Buffer) => {
			for (const line of chunk.toString().split("\n")) {
				try {
					const msg = JSON.parse(line) as Wire;
					if (msg.method === method && msg.id !== undefined) respond(msg.id, { ok: true });
				} catch { /* partial write */ }
			}
		});
	};
	const start = async () => {
		const init = client.initialize();
		const id = wire.find((w) => w.method === "initialize")!.id!;
		respond(id, initializeResult);
		await init;
	};
	return { client, wire, respond, sendServerRequest, autoRespond, start };
}

describe("AcpClient capability negotiation at initialize", () => {
	it("stores the initialize result and exposes a typed capability view", async () => {
		const { client, wire, start } = fakeAgent(FULL_CAP);
		await start();
		const caps = client.capabilities();
		assert.equal(caps.protocolVersion, 1);
		assert.equal(caps.hasConfigOptions, true);
		assert.equal(caps.supportsMethod("_session/steering"), true);
		assert.deepEqual(caps.agentCapabilities, FULL_CAP.agentCapabilities);
		assert.equal(wire.find((w) => w.method === "initialize")?.params?.protocolVersion, 1);
		client.close();
	});

	it("reports no optional capabilities when the agent advertises none", async () => {
		const { client, start } = fakeAgent(ZERO_CAP);
		await start();
		const caps = client.capabilities();
		assert.equal(caps.protocolVersion, 1);
		assert.equal(caps.hasConfigOptions, false);
		assert.equal(caps.supportsMethod("_session/steering"), false);
		client.close();
	});

	it("reads configOptions advertised under the initialize result _meta", async () => {
		const { client, start } = fakeAgent({
			protocolVersion: 1,
			agentCapabilities: {},
			_meta: { configOptions: [] },
		});
		await start();
		assert.equal(client.capabilities().hasConfigOptions, false, "explicit _meta.configOptions is read");
		client.close();
	});

	it("keeps the initialize request shape unchanged", async () => {
		const { client, wire, start } = fakeAgent(ZERO_CAP);
		await start();
		const request = wire.find((w) => w.method === "initialize")!;
		assert.deepEqual(Object.keys(request.params ?? {}).sort(), ["clientCapabilities", "clientInfo", "protocolVersion"]);
		client.close();
	});
});

describe("AcpClient session/new uses only standard params", () => {
	it("omits the nonstandard autoloadCommands field", async () => {
		const { client, wire, respond } = fakeAgent(ZERO_CAP);
		const newSession = client.newSession({ cwd: "/tmp", mcpServers: [] });
		const id = wire.find((w) => w.method === "session/new")!.id!;
		respond(id, { sessionId: "ses_1" });
		await newSession;
		const params = wire.find((w) => w.method === "session/new")?.params;
		assert.deepEqual(Object.keys(params ?? {}).sort(), ["cwd", "mcpServers"]);
		assert.equal("autoloadCommands" in (params ?? {}), false);
		client.close();
	});
});

describe("AcpClient gates optional calls on advertised capabilities", () => {
	it("does not send set_config_option when config options are not advertised", async () => {
		const { client, wire, autoRespond, start } = fakeAgent(ZERO_CAP);
		await start();
		autoRespond("session/set_config_option");
		await client.setConfigOption("ses_1", "mode", "lh-teacher");
		assert.equal(wire.some((w) => w.method === "session/set_config_option"), false);
		client.close();
	});

	it("sends set_config_option with exact params when config options are advertised", async () => {
		const { client, wire, respond, start } = fakeAgent(FULL_CAP);
		await start();
		const call = client.setConfigOption("ses_1", "mode", "lh-teacher");
		respond(wire.find((w) => w.method === "session/set_config_option")!.id!, { ok: true });
		await call;
		const sent = wire.find((w) => w.method === "session/set_config_option");
		assert.deepEqual(sent?.params, { sessionId: "ses_1", configId: "mode", value: "lh-teacher" });
		client.close();
	});

	it("does not send steering when the custom method is not advertised", async () => {
		const { client, wire, autoRespond, start } = fakeAgent(ZERO_CAP);
		await start();
		autoRespond("_session/steering");
		const blocks: AcpPromptBlock[] = [{ type: "text", text: "answer" }];
		await client.steer("ses_1", blocks, "_session/steering");
		assert.equal(wire.some((w) => w.method === "_session/steering"), false);
		client.close();
	});

	it("sends steering with the configured method when it is advertised", async () => {
		const { client, wire, respond, start } = fakeAgent(FULL_CAP);
		await start();
		const blocks: AcpPromptBlock[] = [{ type: "text", text: "answer" }];
		const call = client.steer("ses_1", blocks, "_session/steering");
		respond(wire.find((w) => w.method === "_session/steering")!.id!, { ok: true });
		await call;
		const sent = wire.find((w) => w.method === "_session/steering");
		assert.deepEqual(sent?.params, { sessionId: "ses_1", prompt: blocks });
		client.close();
	});
});

describe("AcpClient answers server requests generically", () => {
	it("selects an offered standard allow_once permission option", () => {
		const { client, wire, sendServerRequest } = fakeAgent(ZERO_CAP);
		sendServerRequest(7, "session/request_permission", {
			options: [
				{ optionId: "no", name: "Deny", kind: "reject_once" },
				{ optionId: "yes", name: "Allow", kind: "allow_once" },
			],
		});
		const answer = wire.find((w) => w.id === 7);
		assert.deepEqual(answer?.result, { outcome: { outcome: "selected", optionId: "yes" } });
		client.close();
	});

	it("declines elicitation/create", () => {
		const { client, wire, sendServerRequest } = fakeAgent(ZERO_CAP);
		sendServerRequest(8, "elicitation/create", { message: "give input" });
		const answer = wire.find((w) => w.id === 8);
		assert.deepEqual(answer?.result, { action: "decline" });
		client.close();
	});

	it("returns a JSON-RPC method-not-found error for an unknown method", () => {
		const { client, wire, sendServerRequest } = fakeAgent(ZERO_CAP);
		sendServerRequest(9, "session/mystery", {});
		const answer = wire.find((w) => w.id === 9);
		assert.equal(answer?.error?.code, -32601);
		assert.match(answer?.error?.message ?? "", /session\/mystery/);
		assert.equal("result" in (answer ?? {}), false);
		client.close();
	});
});

describe("teacher-session optional-call plan", () => {
	it("enables both optional calls for the opencode harness with full capabilities", async () => {
		const { client, start } = fakeAgent(FULL_CAP);
		await start();
		const plan = optionalCallPlan(resolveHarness(), client.capabilities());
		assert.deepEqual(plan.configOption, { id: "mode", value: "lh-teacher" });
		assert.equal(plan.steeringMethod, "_session/steering");
		client.close();
	});

	it("disables both optional calls for a zero-capability agent", async () => {
		const { client, start } = fakeAgent(ZERO_CAP);
		await start();
		const plan = optionalCallPlan(resolveHarness(), client.capabilities());
		assert.equal(plan.configOption, undefined);
		assert.equal(plan.steeringMethod, undefined);
		client.close();
	});

	it("disables steering when the harness config supplies no steering method", async () => {
		const { client, start } = fakeAgent(FULL_CAP);
		await start();
		const harness = { ...resolveHarness(), steeringMethod: undefined };
		const plan = optionalCallPlan(harness, client.capabilities());
		assert.deepEqual(plan.configOption, { id: "mode", value: "lh-teacher" });
		assert.equal(plan.steeringMethod, undefined);
		client.close();
	});
});
