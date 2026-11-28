import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";

import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { EVENTS, TOOLS } from "../src/agent/external-loop/contract.ts";
import {
	closeExternalSession,
	harnessRegistry,
	type ExternalHarnessConfig,
} from "../src/server/external-loop/acp-session.ts";
import {
	closeExternalLoopBridge,
	runExternalTeachingTurn,
	startExternalTeachingTurn,
} from "../src/server/external-loop/external-turn.ts";
import { stores } from "../src/server/stores.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { QuestionAnswerData } from "../src/core/question-core.ts";

const HARNESS_ID = "fake-vertical";
const fakeHarness = path.join(import.meta.dirname, "fixtures", "external-loop", "fake-harness.mjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-external-vertical-"));
const logPath = path.join(root, "harness.ndjson");
const baseUser = { id: "base_1", role: "user", content: "Teach me addition", timestamp: 1 } as unknown as LhMessage;

const harnessConfig: ExternalHarnessConfig = {
	id: HARNESS_ID,
	command: process.execPath,
	args: [fakeHarness],
	extraEnv: { LH_FAKE_HARNESS_LOG: logPath },
	identity: { api: "openai-completions", provider: "fake", model: "fake/harness", modelId: "fake/harness" },
	instructionChannel: "promptText",
};

const previous = {
	harness: process.env.LH_TEACH_HARNESS,
	sessionRoot: process.env.LH_EXTERNAL_SESSION_ROOT,
	timeout: process.env.LH_EXTERNAL_TURN_TIMEOUT_MS,
};

before(() => {
	harnessRegistry[HARNESS_ID] = harnessConfig;
	process.env.LH_TEACH_HARNESS = HARNESS_ID;
	process.env.LH_EXTERNAL_SESSION_ROOT = path.join(root, "sessions");
	process.env.LH_EXTERNAL_TURN_TIMEOUT_MS = "20000";
});

after(async () => {
	await closeExternalLoopBridge();
	delete harnessRegistry[HARNESS_ID];
	if (previous.harness === undefined) delete process.env.LH_TEACH_HARNESS;
	else process.env.LH_TEACH_HARNESS = previous.harness;
	if (previous.sessionRoot === undefined) delete process.env.LH_EXTERNAL_SESSION_ROOT;
	else process.env.LH_EXTERNAL_SESSION_ROOT = previous.sessionRoot;
	if (previous.timeout === undefined) delete process.env.LH_EXTERNAL_TURN_TIMEOUT_MS;
	else process.env.LH_EXTERNAL_TURN_TIMEOUT_MS = previous.timeout;
	if (!process.env.LH_EXTERNAL_TEST_KEEP) fs.rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
	if (fs.existsSync(logPath)) fs.writeFileSync(logPath, "");
});

function logEntries(): Array<Record<string, any>> {
	if (!fs.existsSync(logPath)) return [];
	return fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function waitForFile(predicate: (entries: Array<Record<string, any>>) => boolean, timeoutMs = 15000): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		if (predicate(logEntries())) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("timed out waiting for fake harness log: " + JSON.stringify(logEntries()));
}

interface Settled {
	messages: AgentMessage[];
	aborted: boolean;
}

function runTurn(chatId: string, input: Parameters<typeof runExternalTeachingTurn>[0]["input"]): Promise<Settled> {
	return new Promise((resolve) => {
		runExternalTeachingTurn({
			chatId,
			input,
			record: { messages: [baseUser], kind: "teach" },
			history: "## Prior session history\nTeach me addition\n\n## Plan dependency tree\naddition",
			onFinish: (messages, aborted) => resolve({ messages, aborted }),
		});
	});
}

describe("external loop vertical slice (real ACP + MCP processes)", () => {
	it("cold path: creates a session, injects history, auto-subscribes, and settles a graded turn", { timeout: 30_000 }, async (t) => {
		const chatId = "vertical-cold";
		t.after(() => { closeExternalSession(chatId); void closeExternalLoopBridge(chatId); });
		const settled = await runTurn(chatId, { type: "text", text: "Teach me addition" });
		await waitForFile((entries) => entries.some((e) => e.kind === "turn-complete"));

		const entries = logEntries();
		const events = entries.filter((e) => e.kind === "event");
		assert.equal(events[0]?.event, EVENTS.turnRequest, "the wake uses MCP events, not ACP steering");
		assert.equal(events[0]?.payload?.coldStart, true, "the first turn is a cold start");
		assert.ok(
			JSON.stringify(events[0]?.payload?.recent ?? []).includes("Teach me addition"),
			"the turn request carries recent model-visible messages",
		);

		const listed = entries.find((e) => e.kind === "events-list");
		assert.deepEqual(listed?.events?.sort(), Object.values(EVENTS).sort(), "the harness discovers every event type on connect");
		assert.ok(entries.some((e) => e.kind === "subscribed"), "the harness auto-subscribes on connect");

		const prompt = entries.find((e) => e.kind === "acp-prompt");
		assert.match(prompt?.text ?? "", /Teach me addition/, "cold path injects the LH-owned transcript");
		assert.match(prompt?.text ?? "", /Plan dependency tree/);

		const tools = entries.filter((e) => e.kind === "tool-result").map((e) => e.name);
		assert.deepEqual(tools, [TOOLS.poseQuestion, TOOLS.recordTurn, TOOLS.reportUsage, TOOLS.turnComplete]);
		assert.equal(settled.aborted, false);
		assert.ok(settled.messages.length > 0, "the harness-recorded messages reach the LH record");
	});

	it("warm path: reuses the session and does not replay history", { timeout: 30_000 }, async (t) => {
		const chatId = "vertical-warm";
		t.after(() => { closeExternalSession(chatId); void closeExternalLoopBridge(chatId); });
		await runTurn(chatId, { type: "text", text: "First question" });
		await waitForFile((entries) => entries.some((e) => e.kind === "turn-complete"));
		fs.writeFileSync(logPath, "");

		const second = await runTurn(chatId, { type: "text", text: "Second question" });
		await waitForFile((entries) => entries.some((e) => e.kind === "turn-complete"));

		const events = logEntries().filter((e) => e.kind === "event");
		assert.equal(
			events[0]?.payload?.coldStart,
			false,
			`the cached session is reused; log: ${JSON.stringify(logEntries().map((e) => e.kind))}`,
		);
		assert.equal(logEntries().filter((e) => e.kind === "acp-prompt").length, 0, "no context replay on the warm path");
		assert.equal(second.aborted, false);
	});

	it("answer path: wakes with learner_answer and settles with the same turn id", { timeout: 30_000 }, async (t) => {
		const chatId = "vertical-answer";
		t.after(() => { closeExternalSession(chatId); void closeExternalLoopBridge(chatId); });
		await runTurn(chatId, { type: "text", text: "Start teaching" });
		await waitForFile((entries) => entries.some((e) => e.kind === "turn-complete"));
		fs.writeFileSync(logPath, "");

		const answer = {
			kind: "quiz",
			questionText: "What is 2 + 2?",
			answers: [{ index: 1, label: "four" }],
			correct: true,
		} as unknown as QuestionAnswerData;
		await runTurn(chatId, { type: "answer", toolCallId: "external-pose-1", answer });
		await waitForFile((entries) => entries.some((e) => e.kind === "turn-complete"));

		const events = logEntries().filter((e) => e.kind === "event");
		assert.equal(events[0]?.event, EVENTS.learnerAnswer, "learner answers wake the harness on their own event");
		assert.match(events[0]?.payload?.answer ?? "", /four/);
	});

	it("the full handler persists the harness record without duplicating the write-ahead prefix", { timeout: 30_000 }, async (t) => {
		let messages: LhMessage[] = [baseUser];
		const store = {
			getChat: () => ({ id: "settle", messages, tree: null, kind: "teach" }) as unknown as ReturnType<import("../src/core/ports.ts").ChatStore["getChat"]>,
			saveMessages: (_id: string, next: LhMessage[]) => { messages = [...next]; },
			appendTurnUsage: () => {},
		} as unknown as import("../src/core/ports.ts").ChatStore;
		const original = stores.chatStore;
		stores.chatStore = store;
		t.after(() => { stores.chatStore = original; closeExternalSession("settle"); });
		fs.writeFileSync(logPath, "");

		const record = store.getChat("settle")!;
		const response = await startExternalTeachingTurn("settle", { type: "text", text: "Finish the lesson" }, record);
		assert.equal(response.status, 200);
		await waitForFile((entries) => entries.some((e) => e.kind === "turn-complete"));

		const roles = messages.map((message) => message.role);
		assert.equal(roles.filter((role) => role === "user").length, 2, "the prior user message and the new input each persist once");
		assert.equal(
			roles.filter((role) => role === "assistant").length,
			2,
			`the harness answer and its posed quiz are in the LH record; roles: ${JSON.stringify(roles)}`,
		);
	});
});
