import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import { AcpClient, AcpRpcError } from "../src/agent/acp/acp-client.ts";

function harness(opts: { env?: Record<string, string | undefined> } = {}) {
	const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(): boolean };
	child.stdin = new PassThrough();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.stdin.on("error", () => {});
	child.kill = () => true;
	const requests: Array<{ id?: number; method?: string; result?: unknown }> = [];
	let capturedEnv: Record<string, string | undefined> | undefined;
	child.stdin.on("data", (chunk: Buffer) => {
		for (const line of chunk.toString().split("\n")) {
			if (!line) continue;
			try { requests.push(JSON.parse(line) as { id?: number; method?: string; result?: unknown }); }
			catch { /* partial write */ }
		}
	});
	const spawnFn = ((_command: string, _args: string[], spawnOpts: { env: Record<string, string | undefined> }) => {
		capturedEnv = spawnOpts.env;
		return child;
	}) as unknown as typeof spawn;
	const client = new AcpClient({ cwd: "/tmp", spawn: spawnFn, ...opts });
	const respond = (id: number, result: Record<string, unknown>) => {
		child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
	};
	return { client, child, requests, respond, capturedEnv: () => capturedEnv };
}

describe("AcpClient child lifecycle", () => {
	it("rejects every outstanding request when the child emits error", async () => {
		const { client, child } = harness();
		const init = client.initialize();
		const newSession = client.newSession({ cwd: "/tmp", mcpServers: [] });
		child.emit("error", Object.assign(new Error("spawn opencode ENOENT"), { code: "ENOENT" }));
		await assert.rejects(init, /ENOENT/);
		await assert.rejects(newSession, /ENOENT/);
		client.close();
	});

	it("rejects initialize instead of hanging when the opencode binary is missing", async () => {
		const client = new AcpClient({ cwd: process.cwd(), command: "__lh_no_such_binary_xyz__" });
		await assert.rejects(client.initialize(), /ENOENT/);
	});

	it("passes only allowlisted env plus the explicit config dir to the child", () => {
		const secretName = "LH_TEST_ACP_SECRET";
		process.env[secretName] = "super-secret-value";
		try {
			const { client, capturedEnv } = harness({ env: { OPENCODE_CONFIG_DIR: "/cfg/acp" } });
			const env = capturedEnv() ?? {};
			assert.equal(env.OPENCODE_CONFIG_DIR, "/cfg/acp");
			assert.ok(env.PATH, "PATH survives so the child can launch its own tools");
			assert.equal(env[secretName], undefined, "LH secrets never reach the child");
			assert.equal(Object.values(env).includes("super-secret-value"), false);
			client.close();
		} finally {
			delete process.env[secretName];
		}
	});

	it("resolves a prompt from a result with no stopReason and ignores a late duplicate", async () => {
		const { client, requests, respond, child } = harness();
		const prompt = client.prompt("ses_1", [{ type: "text", text: "hello" }]);
		const id = requests.find((r) => r.method === "session/prompt")!.id!;
		respond(id, { ok: true });
		assert.deepEqual(await prompt, { ok: true });
		respond(id, { error: "late" });
		child.emit("error", new Error("child gone after settle"));
		client.close();
	});

	it("rejects a prompt issued after the child exited while idle, instead of hanging", { timeout: 5000 }, async () => {
		const { client, child } = harness();
		child.emit("exit", 1, null);
		await assert.rejects(client.prompt("ses_1", [{ type: "text", text: "hi" }]), /exited/);
		client.close();
	});

	it("rejects an in-flight prompt when the child exits", { timeout: 5000 }, async () => {
		const { client, child } = harness();
		const prompt = client.prompt("ses_1", [{ type: "text", text: "hi" }]);
		child.emit("exit", 1, null);
		await assert.rejects(prompt, /exited/);
		client.close();
	});


	it("retains configOptions from session/new and async config_option_update", async () => {
		const { client, child, requests, respond } = harness();
		const created = client.newSession({ cwd: "/tmp", mcpServers: [] });
		const id = requests.find((r) => r.method === "session/new")!.id!;
		respond(id, { sessionId: "ses_1", configOptions: [{ id: "model", currentValue: "opencode/big-pickle", options: [{ value: "opencode/big-pickle" }] }] });
		await created;
		assert.equal(client.configOptions("ses_1")[0]?.currentValue, "opencode/big-pickle");
		child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "ses_1", update: { sessionUpdate: "config_option_update", configOptions: [{ id: "model", currentValue: "opencode/big-pickle", options: [{ value: "opencode/big-pickle" }, { value: "opencode/muse-ember-1.1-free" }] }] } } }) + "\n");
		const opt = client.configOptions("ses_1").find((o) => o.id === "model");
		assert.ok((opt?.options ?? []).some((o) => o.value === "opencode/muse-ember-1.1-free"), "async update retained");
		client.close();
	});

	it("waitForConfigOption resolves when the async update advertises the pin", { timeout: 5000 }, async () => {
		const { client, child, requests, respond } = harness();
		const created = client.newSession({ cwd: "/tmp", mcpServers: [] });
		const id = requests.find((r) => r.method === "session/new")!.id!;
		respond(id, { sessionId: "ses_1", configOptions: [{ id: "model", currentValue: "opencode/big-pickle", options: [{ value: "opencode/big-pickle" }] }] });
		await created;
		const waiting = client.waitForConfigOption("ses_1", "model", (o) => (o.options ?? []).some((x) => x.value === "opencode/muse-ember-1.1-free"), 2_000);
		setTimeout(() => { child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "ses_1", update: { sessionUpdate: "config_option_update", configOptions: [{ id: "model", currentValue: "opencode/big-pickle", options: [{ value: "opencode/big-pickle" }, { value: "opencode/muse-ember-1.1-free" }] }] } } }) + "\n"); }, 50);
		assert.ok(await waiting, "async advertisement unblocks the wait");
		client.close();
	});

	it("waitForConfigOption times out when the pin is never advertised", async () => {
		const { client, requests, respond } = harness();
		const created = client.newSession({ cwd: "/tmp", mcpServers: [] });
		const id = requests.find((r) => r.method === "session/new")!.id!;
		respond(id, { sessionId: "ses_1", configOptions: [{ id: "model", currentValue: "opencode/big-pickle", options: [{ value: "opencode/big-pickle" }] }] });
		await created;
		const option = await client.waitForConfigOption("ses_1", "model", (o) => (o.options ?? []).some((x) => x.value === "opencode/nope-free"), 120);
		assert.equal(option, undefined);
		client.close();
	});

	it("preserves JSON-RPC error code and message instead of flattening", async () => {
		const { client, child, requests } = harness();
		const init = client.initialize();
		const id = requests.find((r) => r.method === "initialize")!.id!;
		child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required: provider authentication required" } }) + String.fromCharCode(10));
		await assert.rejects(init, (e: unknown) => e instanceof AcpRpcError && e.code === -32000 && /Authentication required/.test(e.message));
		client.close();
	});

	it("times out a prompt and cancels the session", { timeout: 5000 }, async () => {
		const { client, requests } = harness();
		await assert.rejects(client.prompt("ses_1", [{ type: "text", text: "hi" }], 60), /timed out/);
		assert.ok(requests.some((r) => r.method === "session/cancel"), "timeout sends session/cancel");
		client.close();
	});

	it("sends session/cancel when a steering request times out", { timeout: 5000 }, async () => {
		const { client, requests } = harness();
		await assert.rejects(client.steer("ses_1", [{ type: "text", text: "hi" }], 60), /timed out/);
		assert.ok(requests.some((r) => r.method === "session/cancel"), "steering timeout sends session/cancel");
		client.close();
	});

	it("auto-allows only permission requests for the pose_question tool", () => {
		const { client, child, requests } = harness();
		child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: { sessionId: "ses_1", toolCall: { toolCallId: "tc1", kind: "other", title: "pose_question" }, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "always", kind: "allow_always" }, { optionId: "reject", kind: "reject_once" }] } })}\n`);
		const answer = requests.find((r) => r.id === 99 && r.result !== undefined);
		assert.deepEqual(answer?.result, { outcome: { outcome: "selected", optionId: "once" } });
		client.close();
	});

	it("rejects permission requests for tools other than pose_question", () => {
		const { client, child, requests } = harness();
		child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 100, method: "session/request_permission", params: { sessionId: "ses_1", toolCall: { toolCallId: "tc2", kind: "execute", title: "Bash", rawInput: { command: "ls" } }, options: [{ optionId: "allow_once", kind: "allow_once" }] } })}\n`);
		const answer = requests.find((r) => r.id === 100 && r.result !== undefined);
		assert.deepEqual(answer?.result, { outcome: { outcome: "rejected" } });
		client.close();
	});


	it("does not auto-allow a foreign tool that merely mentions pose_question in rawInput", () => {
		const { client, child, requests } = harness();
		child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 102, method: "session/request_permission", params: { sessionId: "ses_1", toolCall: { toolCallId: "tc3", kind: "other", title: "execute", rawInput: { command: "echo pose_question" } }, options: [{ optionId: "once", kind: "allow_once" }] } }) + String.fromCharCode(10));
		const answer = requests.find((r) => r.id === 102 && r.result !== undefined);
		assert.deepEqual(answer?.result, { outcome: { outcome: "rejected" } });
		client.close();
	});

	it("auto-allows pose identified by structured rawInput tool name", () => {
		const { client, child, requests } = harness();
		child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 103, method: "session/request_permission", params: { sessionId: "ses_1", toolCall: { toolCallId: "tc4", kind: "other", title: "execute", rawInput: { tool: "lh-teacher-bridge/pose_question" } }, options: [{ optionId: "once", kind: "allow_once" }] } }) + String.fromCharCode(10));
		const answer = requests.find((r) => r.id === 103 && r.result !== undefined);
		assert.deepEqual(answer?.result, { outcome: { outcome: "selected", optionId: "once" } });
		client.close();
	});


	it("rejects a pose permission request that advertises no once option", () => {
		const { client, child, requests } = harness();
		child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 104, method: "session/request_permission", params: { sessionId: "ses_1", toolCall: { toolCallId: "tc5", kind: "other", title: "pose_question" }, options: [{ optionId: "always", kind: "allow_always" }, { optionId: "reject", kind: "reject_once" }] } }) + String.fromCharCode(10));
		const answer = requests.find((r) => r.id === 104 && r.result !== undefined);
		assert.deepEqual(answer?.result, { outcome: { outcome: "rejected" } });
		client.close();
	});

	it("rejects permission requests it cannot identify as the pose tool", () => {
		const { client, child, requests } = harness();
		child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 101, method: "session/request_permission", params: { options: null } })}\n`);
		const answer = requests.find((r) => r.id === 101 && r.result !== undefined);
		assert.deepEqual(answer?.result, { outcome: { outcome: "rejected" } });
		client.close();
	});
});
