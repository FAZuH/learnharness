import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import { AcpClient } from "../src/agent/acp/acp-client.ts";

function spawnSpy() {
	const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(): boolean };
	child.stdin = new PassThrough();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.stdin.on("error", () => {});
	child.kill = () => true;
	const calls: Array<{ command: string; args: string[]; env: Record<string, string | undefined> }> = [];
	const spawnFn = ((command: string, args: string[], spawnOpts: { env: Record<string, string | undefined> }) => {
		calls.push({ command, args, env: spawnOpts.env });
		return child;
	}) as unknown as typeof spawn;
	return { calls, spawnFn };
}

describe("AcpClient spawn configuration", () => {
	it("spawns the injected command, args and env instead of hardcoded values", () => {
		const { calls, spawnFn } = spawnSpy();
		const client = new AcpClient({
			cwd: "/tmp",
			command: "fake-harness",
			args: ["acp", "--stdio"],
			env: { LH_FAKE_TOKEN: "tok" },
			spawn: spawnFn,
		});
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.command, "fake-harness");
		assert.deepEqual(calls[0]?.args, ["acp", "--stdio"]);
		assert.equal(calls[0]?.env?.LH_FAKE_TOKEN, "tok");
		client.close();
	});

	it("keeps opencode with the acp subcommand when no spawn config is injected", () => {
		const { calls, spawnFn } = spawnSpy();
		const client = new AcpClient({ cwd: "/tmp", spawn: spawnFn });
		assert.equal(calls[0]?.command, "opencode");
		assert.deepEqual(calls[0]?.args, ["acp"]);
		client.close();
	});

	it("uses injected args with the default command when only args are supplied", () => {
		const { calls, spawnFn } = spawnSpy();
		const client = new AcpClient({ cwd: "/tmp", args: ["acp", "--custom"], spawn: spawnFn });
		assert.equal(calls[0]?.command, "opencode");
		assert.deepEqual(calls[0]?.args, ["acp", "--custom"]);
		client.close();
	});
});
