import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, afterEach, before, describe, it } from "node:test";

import { AcpClient, type AcpAgentCapabilities, type AcpPromptBlock } from "../src/agent/acp/acp-client.ts";
import { harnessRegistry, type HarnessConfig } from "../src/agent/acp/harness-config.ts";
import {
	instructionMode,
	instructionPromptBlocks,
	sessionSystemPrompt,
} from "../src/agent/acp/instruction-channel.ts";
import { CURRENT_STEP_HEADING } from "../src/agent/acp/instructions.ts";
import { AcpTeacherSession, closeAllAcpSessions, type AcpClientFactory } from "../src/agent/acp/teacher-session.ts";

const FILE_ID = "chan-file";
const SYS_ID = "chan-system";
const TEXT_ID = "chan-text";

let fileHarness: HarnessConfig;
let sysHarness: HarnessConfig;
let textHarness: HarnessConfig;

function baseHarness(id: string, instructionChannel: HarnessConfig["instructionChannel"]): HarnessConfig {
	return {
		id,
		command: "fake-teacher",
		args: ["acp"],
		extraEnv: {},
		correlationMetaKey: "io.learnharness/sessionId",
		poseToolAddress: 'tools["quiz"].ask',
		identity: { api: "x", provider: "x", model: "x", modelId: "x" },
		instructionChannel,
		supportsUsage: false,
	};
}

function caps(advertisesSystemPrompt: boolean): AcpAgentCapabilities {
	return {
		protocolVersion: 1,
		agentCapabilities: advertisesSystemPrompt ? { sessionCapabilities: { systemPrompt: {} } } : {},
		hasConfigOptions: false,
		supportsMethod: () => false,
		supportsSystemPrompt: () => advertisesSystemPrompt,
		supportsHttpMcp: () => false,
	};
}

before(() => {
	fileHarness = baseHarness(FILE_ID, "file");
	sysHarness = baseHarness(SYS_ID, "systemPrompt");
	textHarness = baseHarness(TEXT_ID, "promptText");
	harnessRegistry[FILE_ID] = fileHarness;
	harnessRegistry[SYS_ID] = sysHarness;
	harnessRegistry[TEXT_ID] = textHarness;
});

after(async () => {
	delete harnessRegistry[FILE_ID];
	delete harnessRegistry[SYS_ID];
	delete harnessRegistry[TEXT_ID];
	const g = globalThis as typeof globalThis & { __lhAcpBridge?: Promise<{ close(): Promise<void> }> };
	const bridge = g.__lhAcpBridge;
	if (bridge) {
		g.__lhAcpBridge = undefined;
		await (await bridge).close();
	}
});

interface RecordedCall {
	method: string;
	params?: Record<string, unknown>;
}

function fakeTeacherClient(advertisesSystemPrompt: boolean): AcpClient & { calls: RecordedCall[] } {
	const calls: RecordedCall[] = [];
	const client = {
		calls,
		onUpdate() {},
		initialize: async () => ({}),
		capabilities: () => caps(advertisesSystemPrompt),
		newSession: async (params: Record<string, unknown>) => {
			calls.push({ method: "session/new", params });
			return { sessionId: "ses_fake" };
		},
		setConfigOption: async () => ({}),
		prompt: async (_sessionId: string, blocks: AcpPromptBlock[]) => {
			calls.push({ method: "session/prompt", params: { prompt: blocks } });
			return { stopReason: "end_turn" };
		},
		steer: async () => ({}),
		cancel() {},
		close() {},
	} as unknown as AcpClient & { calls: RecordedCall[] };
	return client;
}

const tmpDirs: string[] = [];
const prevRoot = process.env.LH_ACP_SESSION_ROOT;
const prevHarness = process.env.LH_TEACH_HARNESS;

afterEach(() => {
	closeAllAcpSessions();
	for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	if (prevRoot === undefined) delete process.env.LH_ACP_SESSION_ROOT;
	else process.env.LH_ACP_SESSION_ROOT = prevRoot;
	if (prevHarness === undefined) delete process.env.LH_TEACH_HARNESS;
	else process.env.LH_TEACH_HARNESS = prevHarness;
});

async function startChannel(opts: {
	harnessId: string;
	advertisesSystemPrompt: boolean;
	firstStep: string;
}): Promise<{ session: AcpTeacherSession; client: AcpClient & { calls: RecordedCall[] }; cwd: string }> {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chan-"));
	tmpDirs.push(tmp);
	process.env.LH_ACP_SESSION_ROOT = tmp;
	process.env.LH_TEACH_HARNESS = opts.harnessId;
	const client = fakeTeacherClient(opts.advertisesSystemPrompt);
	const session = new AcpTeacherSession("chat-chan", "prior turns", (() => client) as AcpClientFactory);
	await session.start({ chatId: "chat-chan", history: "prior turns", firstStep: opts.firstStep });
	return { session, client, cwd: path.join(tmp, "chat-chan", "workspace") };
}

function newSessionParams(client: AcpClient & { calls: RecordedCall[] }): Record<string, unknown> {
	return client.calls.find((call) => call.method === "session/new")?.params ?? {};
}

function promptBlocks(client: AcpClient & { calls: RecordedCall[] }, nth = 0): AcpPromptBlock[] {
	const prompts = client.calls.filter((call) => call.method === "session/prompt");
	return (prompts[nth]?.params?.prompt ?? []) as AcpPromptBlock[];
}

interface Wire {
	id?: number;
	method?: string;
	params?: Record<string, unknown>;
}

function fakeAgent() {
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
	const client = new AcpClient({ cwd: "/tmp", spawn: (() => child) as unknown as typeof spawn });
	const respond = (id: number, result: Record<string, unknown>) => {
		child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
	};
	return { client, wire, respond };
}

describe("instruction channel selection", () => {
	it("selects the file channel from config without needing capabilities", () => {
		assert.equal(instructionMode(fileHarness, caps(false)), "file");
	});

	it("selects systemPrompt when configured and the agent advertises it", () => {
		assert.equal(instructionMode(sysHarness, caps(true)), "systemPrompt");
	});

	it("falls back to promptText when systemPrompt is configured but not advertised", () => {
		assert.equal(instructionMode(sysHarness, caps(false)), "promptText");
	});

	it("selects promptText from config", () => {
		assert.equal(instructionMode(textHarness, caps(true)), "promptText");
	});
});

describe("session/new systemPrompt payload", () => {
	it("wraps the composed text in an append-mode standard system prompt", () => {
		assert.deepEqual(sessionSystemPrompt("teach this"), {
			mode: "append",
			content: [{ type: "text", text: "teach this" }],
		});
	});
});

describe("session/new systemPrompt wire field", () => {
	it("sends the standard systemPrompt field when the caller supplies one", async () => {
		const { client, wire, respond } = fakeAgent();
		const call = client.newSession({
			cwd: "/tmp",
			mcpServers: [],
			systemPrompt: sessionSystemPrompt("composed teacher text"),
		});
		respond(wire.find((w) => w.method === "session/new")!.id!, { sessionId: "ses_1" });
		await call;
		const params = wire.find((w) => w.method === "session/new")?.params;
		assert.deepEqual(params?.systemPrompt, {
			mode: "append",
			content: [{ type: "text", text: "composed teacher text" }],
		});
		client.close();
	});

	it("omits the field when no systemPrompt is supplied", async () => {
		const { client, wire, respond } = fakeAgent();
		const call = client.newSession({ cwd: "/tmp", mcpServers: [] });
		respond(wire.find((w) => w.method === "session/new")!.id!, { sessionId: "ses_1" });
		await call;
		const params = wire.find((w) => w.method === "session/new")?.params;
		assert.equal("systemPrompt" in (params ?? {}), false);
		client.close();
	});
});

describe("systemPrompt capability detection from initialize", () => {
	async function detect(agentCapabilities: Record<string, unknown>): Promise<boolean> {
		const { client, wire, respond } = fakeAgent();
		const init = client.initialize();
		respond(wire.find((w) => w.method === "initialize")!.id!, { protocolVersion: 1, agentCapabilities });
		await init;
		const supported = client.capabilities().supportsSystemPrompt();
		client.close();
		return supported;
	}

	it("reports support when sessionCapabilities.systemPrompt is advertised", async () => {
		assert.equal(await detect({ sessionCapabilities: { systemPrompt: {} } }), true);
	});

	it("reports no support when the capability is absent", async () => {
		assert.equal(await detect({ sessionCapabilities: {} }), false);
	});

	it("reports no support when the capability is null", async () => {
		assert.equal(await detect({ sessionCapabilities: { systemPrompt: null } }), false);
	});
});

describe("prompt block prefixing", () => {
	const blocks: AcpPromptBlock[] = [{ type: "text", text: "learner answer" }];

	it("sends blocks unchanged in file mode", () => {
		assert.deepEqual(instructionPromptBlocks({
			mode: "file", history: "H", step: "S", poseToolAddress: "tool", blocks,
		}), blocks);
	});

	it("prepends only the current step in systemPrompt mode", () => {
		const sent = instructionPromptBlocks({
			mode: "systemPrompt", history: "H", step: "Step 7", poseToolAddress: "tool", blocks,
		});
		assert.equal(sent.length, 2);
		assert.equal((sent[0] as { text: string }).text, `${CURRENT_STEP_HEADING}\nStep 7`);
		assert.deepEqual(sent[1], blocks[0]);
	});

	it("prepends the composed instruction text in promptText mode", () => {
		const sent = instructionPromptBlocks({
			mode: "promptText", history: "prior turns", step: "Step 3", poseToolAddress: "tool", blocks,
		});
		assert.equal(sent.length, 2);
		const text = (sent[0] as { text: string }).text;
		assert.match(text, /prior turns/);
		assert.match(text, /Step 3/);
		assert.match(text, /tool/);
		assert.deepEqual(sent[1], blocks[0]);
	});

	it("refreshes the current step on every turn", () => {
		const first = instructionPromptBlocks({
			mode: "systemPrompt", history: "H", step: "old step", poseToolAddress: "tool", blocks,
		});
		const second = instructionPromptBlocks({
			mode: "systemPrompt", history: "H", step: "new step", poseToolAddress: "tool", blocks,
		});
		assert.match((first[0] as { text: string }).text, /old step/);
		assert.match((second[0] as { text: string }).text, /new step/);
		assert.doesNotMatch((second[0] as { text: string }).text, /old step/);
	});
});

describe("teacher-session instruction channel wiring", () => {
	it("writes the harness files only for the file channel", async () => {
		const { cwd } = await startChannel({ harnessId: FILE_ID, advertisesSystemPrompt: false, firstStep: "S" });
		assert.ok(fs.existsSync(path.join(cwd, "AGENTS.md")), "file channel writes AGENTS.md");
		assert.ok(fs.existsSync(path.join(cwd, ".opencode", "agents", "lh-teacher.md")), "file channel writes the agent file");
	});

	it("does not write harness files for the systemPrompt channel", async () => {
		const { cwd } = await startChannel({ harnessId: SYS_ID, advertisesSystemPrompt: true, firstStep: "S" });
		assert.equal(fs.existsSync(path.join(cwd, "AGENTS.md")), false);
		assert.equal(fs.existsSync(path.join(cwd, ".opencode", "agents", "lh-teacher.md")), false);
	});

	it("does not write harness files for the promptText channel", async () => {
		const { cwd } = await startChannel({ harnessId: TEXT_ID, advertisesSystemPrompt: false, firstStep: "S" });
		assert.equal(fs.existsSync(path.join(cwd, "AGENTS.md")), false);
		assert.equal(fs.existsSync(path.join(cwd, ".opencode", "agents", "lh-teacher.md")), false);
	});

	it("puts the composed text on session/new only for the advertised systemPrompt channel", async () => {
		const sys = await startChannel({ harnessId: SYS_ID, advertisesSystemPrompt: true, firstStep: "S1" });
		const prompt = newSessionParams(sys.client).systemPrompt as { mode: string; content: Array<{ text: string }> };
		assert.equal(prompt.mode, "append");
		assert.match(prompt.content[0]!.text, /S1/);

		const file = await startChannel({ harnessId: FILE_ID, advertisesSystemPrompt: true, firstStep: "S1" });
		assert.equal("systemPrompt" in newSessionParams(file.client), false);

		const text = await startChannel({ harnessId: TEXT_ID, advertisesSystemPrompt: true, firstStep: "S1" });
		assert.equal("systemPrompt" in newSessionParams(text.client), false);
	});

	it("omits the session/new systemPrompt when the capability is not advertised", async () => {
		const { client } = await startChannel({ harnessId: SYS_ID, advertisesSystemPrompt: false, firstStep: "S1" });
		assert.equal("systemPrompt" in newSessionParams(client), false);
	});

	it("sends plain blocks on prompt in file mode", async () => {
		const { session, client } = await startChannel({ harnessId: FILE_ID, advertisesSystemPrompt: false, firstStep: "S1" });
		await session.prompt([{ type: "text", text: "answer" }]);
		assert.deepEqual(promptBlocks(client), [{ type: "text", text: "answer" }]);
	});

	it("refreshes the current step on each turn in systemPrompt mode", async () => {
		const { session, client } = await startChannel({ harnessId: SYS_ID, advertisesSystemPrompt: true, firstStep: "step one" });
		await session.prompt([{ type: "text", text: "a1" }]);
		assert.match((promptBlocks(client)[0] as { text: string }).text, /step one/);
		session.updateStep("prior turns", "step two");
		await session.prompt([{ type: "text", text: "a2" }]);
		const latest = (promptBlocks(client, 1)[0] as { text: string }).text;
		assert.match(latest, /step two/);
		assert.doesNotMatch(latest, /step one/);
	});

	it("prepends the full composed text each turn in promptText mode", async () => {
		const { session, client } = await startChannel({ harnessId: TEXT_ID, advertisesSystemPrompt: false, firstStep: "step one" });
		await session.prompt([{ type: "text", text: "a1" }]);
		assert.match((promptBlocks(client)[0] as { text: string }).text, /prior turns/);
		session.updateStep("newer turns", "step two");
		await session.prompt([{ type: "text", text: "a2" }]);
		const latest = (promptBlocks(client, 1)[0] as { text: string }).text;
		assert.match(latest, /newer turns/);
		assert.match(latest, /step two/);
	});
});
