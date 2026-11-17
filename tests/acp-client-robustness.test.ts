import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import { AcpClient } from "../src/agent/acp/acp-client.ts";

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

	it("answers a server request with an allow outcome even when options are missing", () => {
		const { client, child, requests } = harness();
		child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: { options: null } })}\n`);
		const answer = requests.find((r) => r.id === 99 && r.result !== undefined);
		assert.equal(answer?.id, 99);
		assert.deepEqual(answer?.result, { outcome: { outcome: "selected", optionId: "allow_once" } });
		client.close();
	});
});
