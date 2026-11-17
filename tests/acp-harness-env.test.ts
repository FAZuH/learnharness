import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";

import { AcpClient, type AcpAgentCapabilities } from "../src/agent/acp/acp-client.ts";
import { harnessRegistry, type HarnessConfig } from "../src/agent/acp/harness-config.ts";
import type { PoseTransportBridge } from "../src/agent/acp/pose-bridge.ts";
import { AcpTeacherSession, closeAllAcpSessions } from "../src/agent/acp/teacher-session.ts";

const WITH_DIR = "env-with-dir";
const WITHOUT_DIR = "env-without-dir";

const caps: AcpAgentCapabilities = {
	protocolVersion: 1,
	agentCapabilities: {},
	hasConfigOptions: false,
	supportsMethod: () => false,
	supportsSystemPrompt: () => false,
	supportsHttpMcp: () => false,
};

function harness(id: string, configDirEnv?: { name: string }): HarnessConfig {
	return {
		id,
		command: "fake-teacher",
		args: ["acp"],
		extraEnv: { FAKE_TOKEN: "phantom" },
		correlationMetaKey: "io.learnharness/sessionId",
		poseToolAddress: 'tools["quiz"].ask',
		identity: { api: "x", provider: "x", model: "x", modelId: "x" },
		instructionChannel: "systemPrompt",
		supportsUsage: false,
		...(configDirEnv ? { configDirEnv } : {}),
	};
}

before(() => {
	harnessRegistry[WITH_DIR] = harness(WITH_DIR, { name: "FAKE_CONFIG_DIR" });
	harnessRegistry[WITHOUT_DIR] = harness(WITHOUT_DIR);
});

after(() => {
	delete harnessRegistry[WITH_DIR];
	delete harnessRegistry[WITHOUT_DIR];
});

const prevHarness = process.env.LH_TEACH_HARNESS;
const prevRoot = process.env.LH_ACP_SESSION_ROOT;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-acp-harness-env-"));

after(() => fs.rmSync(root, { recursive: true, force: true }));

afterEach(() => {
	closeAllAcpSessions();
	if (prevHarness === undefined) delete process.env.LH_TEACH_HARNESS;
	else process.env.LH_TEACH_HARNESS = prevHarness;
	if (prevRoot === undefined) delete process.env.LH_ACP_SESSION_ROOT;
	else process.env.LH_ACP_SESSION_ROOT = prevRoot;
});

async function childEnvFor(harnessId: string): Promise<Record<string, string | undefined>> {
	process.env.LH_TEACH_HARNESS = harnessId;
	process.env.LH_ACP_SESSION_ROOT = root;
	let captured: Record<string, string | undefined> = {};
	const client = {
		onUpdate() {},
		initialize: async () => ({}),
		capabilities: () => caps,
		newSession: async () => ({ sessionId: "ses_env" }),
		setConfigOption: async () => ({}),
		prompt: async () => ({}),
		steer: async () => ({}),
		cancel() {},
		close() {},
	} as unknown as AcpClient;
	const bridge: PoseTransportBridge = {
		mcpServer: { name: "stub", command: "stub", args: [], env: [] },
		setPoseHandler() {},
		getPending: () => undefined,
		takePending: () => undefined,
		close: async () => {},
	};
	const session = new AcpTeacherSession(
		`chat-${harnessId}`,
		"history",
		(opts) => { captured = opts.env ?? {}; return client; },
		async () => bridge,
	);
	await session.start({ chatId: `chat-${harnessId}`, history: "history", firstStep: "step" });
	return captured;
}

describe("teacher-session config-dir env is harness-driven", () => {
	it("injects the declared env var name pointing at the session config dir", async () => {
		const env = await childEnvFor(WITH_DIR);
		assert.equal(env.FAKE_CONFIG_DIR, path.join(root, `chat-${WITH_DIR}`, "config"));
		assert.equal(env.OPENCODE_CONFIG_DIR, undefined, "no hardcoded OpenCode var for other harnesses");
		assert.equal(env.FAKE_TOKEN, "phantom");
	});

	it("injects no config-dir env var for a harness that declares none", async () => {
		const env = await childEnvFor(WITHOUT_DIR);
		assert.equal(env.OPENCODE_CONFIG_DIR, undefined);
		assert.equal(env.FAKE_CONFIG_DIR, undefined);
		assert.equal(env.FAKE_TOKEN, "phantom", "explicit extraEnv is still passed through");
	});
});
