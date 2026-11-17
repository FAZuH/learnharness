import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { AcpClient, type AcpAgentCapabilities, type AcpPromptBlock } from "../src/agent/acp/acp-client.ts";
import { harnessRegistry, type HarnessConfig } from "../src/agent/acp/harness-config.ts";
import { createPoseBridge, POSE_TOOL, type PoseBridge, type PoseCall } from "../src/agent/acp/pose-bridge.ts";
import { AcpTeacherSession, type AcpClientFactory, type PoseBridgeFactory } from "../src/agent/acp/teacher-session.ts";
import { AcpEventAdapter } from "../src/server/acp/event-adapter.ts";
import type { TurnWireEvent } from "../src/server/pi/ui-stream.ts";
import {
	ZERO_CAP, FULL_CAP, createFakeAgent, scriptedResponder, loadFixture, replayResponder, fakeSpawn,
	type AgentResponder, type FakeAgent, type Wire, type ScriptedReply,
} from "./helpers/acp-fake-agent.ts";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "acp", "recorded-acp.ndjson");
const STEERING = "_session/steering";
const PERMISSION_OPTIONS = [{ optionId: "deny", kind: "reject_once" }, { optionId: "allow", kind: "allow_once" }];
const POSE_TEXT = "POSE_MARKER_7F3A";
const ANSWER_TEXT = "ANSWER_MARKER_9C2B";
const POSE_HARNESS_ID = "conformance-pose-route";

const HARNESS: HarnessConfig = {
	id: "recorded-acp",
	command: "fixture-agent",
	args: [],
	extraEnv: {},
	correlationMetaKey: "io.learnharness/sessionId",
	poseToolAddress: 'tools["lh-bridge"].pose_question',
	identity: { api: "conformance", provider: "recorded-acp", model: "recorded/model", modelId: "recorded/model" },
	instructionChannel: "systemPrompt",
	steeringMethod: STEERING,
	supportsUsage: true,
};

const POSE: PoseCall = {
	sessionId: "ses_conformance",
	toolCallId: "acp-pose-conformance-1",
	pose: {
		question: "Which color is warmer?",
		options: [{ label: "Red", value: "red" }, { label: "Blue", value: "blue" }],
		correctAnswer: "red",
		explanation: "Red has a longer wavelength.",
	},
};

interface RecordSig { role: string; blockTypes: string[]; text: string; stopReason?: string }

function signature(messages: Array<Record<string, unknown>>): RecordSig[] {
	return messages.map((message) => {
		const blocks = ((message.content as Array<{ type?: string; text?: string }>) ?? []);
		return {
			role: String(message.role),
			blockTypes: [...new Set(blocks.map((c) => String(c.type)))],
			text: blocks.filter((c) => c.type === "text").map((c) => c.text ?? "").join(""),
			stopReason: message.stopReason === undefined ? undefined : String(message.stopReason),
		};
	});
}

function chunkTexts(sent: Wire[]): string[] {
	return sent
		.filter((m) => m.method === "session/update")
		.map((m) => m.params?.update as { sessionUpdate?: string; content?: { text?: string } } | undefined)
		.filter((u) => u?.sessionUpdate === "agent_message_chunk")
		.map((u) => u!.content?.text ?? "");
}

interface Trace {
	wire: Wire[];
	caps: AcpAgentCapabilities;
	initResult: Record<string, unknown>;
	sessionId: string;
	records: RecordSig[][];
	poseChunks: string[];
	answerChunks: string[];
	answerSnapshots: string[];
	answerFinalText: string;
	answerAssistantCount: number;
	promptResults: Array<Record<string, unknown>>;
	answerFor(id: number): Wire | undefined;
}

async function drive(responder: AgentResponder): Promise<Trace> {
	const agent: FakeAgent = createFakeAgent(responder);
	const client = new AcpClient({ cwd: "/tmp", spawn: fakeSpawn(agent) });
	const wire = agent.wire;
	let activeAdapter: AcpEventAdapter | undefined;
	client.onUpdate((update) => {
		if (update.sessionUpdate === "agent_message_chunk") activeAdapter?.pushUpdate(update);
	});
	try {
		const initResult = await client.initialize();
		const caps = client.capabilities();
		const created = await client.newSession({ cwd: "/tmp", mcpServers: [] });
		const sessionId = String(created.sessionId);

		await client.setConfigOption(sessionId, "mode", "lh-teacher");

		agent.emit({ jsonrpc: "2.0", id: 9001, method: "session/request_permission", params: { options: PERMISSION_OPTIONS } });
		agent.emit({ jsonrpc: "2.0", id: 9002, method: "elicitation/create", params: { message: "input" } });
		agent.emit({ jsonrpc: "2.0", id: 9003, method: "x/conformance-unknown", params: {} });

		const poseAdapter = new AcpEventAdapter({ send: () => {}, onTerminate: () => {} }, HARNESS);
		activeAdapter = poseAdapter;
		const poseSentFrom = agent.sent.length;
		const poseResult = await client.prompt(sessionId, [{ type: "text", text: "POSE question" }]);
		poseAdapter.onPose(POSE);
		const poseRecords = signature(poseAdapter.finalMessages() as unknown as Array<Record<string, unknown>>);
		const poseChunks = chunkTexts(agent.sent.slice(poseSentFrom));

		const answerEvents: TurnWireEvent[] = [];
		const answerAdapter = new AcpEventAdapter({ send: (e) => answerEvents.push(e), onTerminate: () => {} }, HARNESS);
		activeAdapter = answerAdapter;
		const answerSentFrom = agent.sent.length;
		const answerResult = await client.prompt(sessionId, [{ type: "text", text: "ANSWER" }]);
		answerAdapter.finishFromPrompt(answerResult);
		const answerFinal = signature(answerAdapter.finalMessages() as unknown as Array<Record<string, unknown>>);
		const answerChunks = chunkTexts(agent.sent.slice(answerSentFrom));
		const answerSnapshots = (answerEvents.filter((e) => e.type === "message_update") as Array<{ message: { content: Array<{ type?: string; text?: string }> } }>)
			.map((e) => e.message.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join(""));

		await client.steer(sessionId, [{ type: "text", text: "answer via steer" }], STEERING);
		client.cancel(sessionId);

		return {
			wire,
			caps,
			initResult,
			sessionId,
			records: [poseRecords, answerFinal],
			poseChunks,
			answerChunks,
			answerSnapshots,
			answerFinalText: answerFinal.map((s) => s.text).join(""),
			answerAssistantCount: answerFinal.length,
			promptResults: [poseResult, answerResult],
			answerFor: (id) => wire.find((m) => m.id === id),
		};
	} finally {
		client.close(true);
		agent.close();
	}
}

function scriptedReply(
	splits: { pose: string[]; answer: string[] },
	withUsage: boolean,
	finish: Record<string, unknown> = {},
): (promptText: string) => ScriptedReply {
	return (promptText) => {
		const chunks = promptText.includes("POSE") ? splits.pose : splits.answer;
		const result: Record<string, unknown> = { stopReason: "end_turn", ...finish };
		if (withUsage) result.usage = { inputTokens: 10, outputTokens: 3, totalTokens: 13 };
		return { chunks, result };
	};
}

const fixtureSteps = loadFixture(FIXTURE);
const setups: Array<{ id: string; makeResponder: () => AgentResponder }> = [
	{
		id: "zero-cap",
		makeResponder: () => scriptedResponder(ZERO_CAP, "ses_zero", scriptedReply({
			pose: ["POSE_", "MARKER_", "7F3A"],
			answer: ["ANSWER_", "MARKER_", "9C2B"],
		}, false)),
	},
	{
		id: "full-cap",
		makeResponder: () => scriptedResponder(FULL_CAP, "ses_full", scriptedReply({
			pose: ["POSE_MARKER", "_7F3A"],
			answer: ["ANSWER_MARKER", "_9C2B"],
		}, true, { _meta: { finish: "full-cap" } })),
	},
	{ id: "recorded-acp", makeResponder: () => replayResponder(fixtureSteps) },
];

function traces(): Promise<Array<{ id: string; trace: Trace }>> {
	return Promise.all(setups.map(async (setup) => ({ id: setup.id, trace: await drive(setup.makeResponder()) })));
}

describe("ACP harness conformance (standard ACP only, no OpenCode in the test path)", () => {
	it("1. initialize carries protocolVersion 1 and client capabilities; the result is retained", { timeout: 20_000 }, async () => {
		for (const { trace } of await traces()) {
			const init = trace.wire.find((m) => m.method === "initialize")!;
			assert.equal(init.params?.protocolVersion, 1);
			assert.ok(init.params?.clientCapabilities, "client capabilities are advertised");
			assert.equal(trace.caps.protocolVersion, 1);
			assert.deepEqual(trace.caps.agentCapabilities, trace.initResult.agentCapabilities);
		}
	});

	it("2. session/new sends only standard params and reads sessionId from the result", { timeout: 20_000 }, async () => {
		for (const { trace } of await traces()) {
			const newSession = trace.wire.find((m) => m.method === "session/new")!;
			assert.deepEqual(Object.keys(newSession.params ?? {}).sort(), ["cwd", "mcpServers"]);
			assert.equal("autoloadCommands" in (newSession.params ?? {}), false);
			assert.ok(trace.sessionId, "sessionId comes from session/new");
			for (const prompt of trace.wire.filter((m) => m.method === "session/prompt")) {
				assert.equal(prompt.params?.sessionId, trace.sessionId);
			}
		}
	});

	it("3. the bridged MCP pose tool correlates by an LH-owned _meta key", { timeout: 20_000 }, async (t) => {
		const bridge = await createPoseBridge(HARNESS);
		t.after(() => bridge.close());
		const seen: PoseCall[] = [];
		bridge.setPoseHandler((call) => seen.push(call));
		const server = bridge.mcpServer;
		const transport = new StreamableHTTPClientTransport(new URL(server.url), {
			requestInit: { headers: { Authorization: server.headers[0]!.value } },
		});
		const client = new Client({ name: "conformance-pose", version: "0" });
		t.after(() => client.close());
		await client.connect(transport);
		await client.callTool({
			name: POSE_TOOL,
			arguments: { question: POSE.pose.question, options: POSE.pose.options, correctAnswer: POSE.pose.correctAnswer, explanation: POSE.pose.explanation },
			_meta: { [HARNESS.correlationMetaKey]: POSE.sessionId },
		});
		assert.equal(seen.length, 1);
		assert.equal(seen[0]!.sessionId, POSE.sessionId);
	});

	it("3b. a pose routes to the real session/new id via the configured correlation key", { timeout: 20_000 }, async () => {
		const realSessionId = "sess_acp_generated_42";
		const agent = createFakeAgent(scriptedResponder(ZERO_CAP, realSessionId, () => ({ chunks: [], result: {} })));
		const clientFactory: AcpClientFactory = (opts) => new AcpClient({ ...opts, spawn: fakeSpawn(agent) });
		let bridge: PoseBridge | undefined;
		const bridgeFactory: PoseBridgeFactory = async (_transport, harness) => {
			bridge = await createPoseBridge(harness);
			return bridge;
		};

		const sessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-m2-pose-"));
		const prevHarness = process.env.LH_TEACH_HARNESS;
		const prevRoot = process.env.LH_ACP_SESSION_ROOT;
		const prevEntry = harnessRegistry[POSE_HARNESS_ID];
		harnessRegistry[POSE_HARNESS_ID] = { ...HARNESS, id: POSE_HARNESS_ID };
		process.env.LH_TEACH_HARNESS = POSE_HARNESS_ID;
		process.env.LH_ACP_SESSION_ROOT = sessionRoot;

		const session = new AcpTeacherSession("chat-m2-pose", "history", clientFactory, bridgeFactory);
		let routed: PoseCall | undefined;
		let client: Client | undefined;
		try {
			await session.start({ chatId: "chat-m2-pose", history: "history", firstStep: "step" });
			const bySessionId = (globalThis as typeof globalThis & { __lhAcpBySessionId?: Map<string, AcpTeacherSession> }).__lhAcpBySessionId;
			assert.ok(bySessionId?.has(realSessionId), "start registered the session under the session/new id");
			session.setPoseHandler((call) => { routed = call; });

			const server = bridge!.mcpServer;
			const transport = new StreamableHTTPClientTransport(new URL(server.url), {
				requestInit: { headers: { Authorization: server.headers[0]!.value } },
			});
			client = new Client({ name: "conformance-pose-route", version: "0" });
			await client.connect(transport);
			await client.callTool({
				name: POSE_TOOL,
				arguments: { question: POSE.pose.question, options: POSE.pose.options, correctAnswer: POSE.pose.correctAnswer, explanation: POSE.pose.explanation },
				_meta: { [HARNESS.correlationMetaKey]: realSessionId },
			});

			assert.ok(routed, "the pose reached the session registered under the session/new id");
			assert.equal(routed!.sessionId, realSessionId, "routing used the real session/new id, not a hardcoded value");
			assert.deepEqual(routed!.pose, POSE.pose, "the graded payload was delivered intact");
		} finally {
			await client?.close().catch(() => {});
			session.close(true);
			await bridge?.close().catch(() => {});
			agent.close();
			if (prevHarness === undefined) delete process.env.LH_TEACH_HARNESS;
			else process.env.LH_TEACH_HARNESS = prevHarness;
			if (prevRoot === undefined) delete process.env.LH_ACP_SESSION_ROOT;
			else process.env.LH_ACP_SESSION_ROOT = prevRoot;
			if (prevEntry === undefined) delete harnessRegistry[POSE_HARNESS_ID];
			else harnessRegistry[POSE_HARNESS_ID] = prevEntry;
			fs.rmSync(sessionRoot, { recursive: true, force: true });
		}
	});

	it("4. chunks accumulate into one ordered assistant snapshot; contentless turns emit no assistant", { timeout: 20_000 }, async () => {
		for (const { trace } of await traces()) {
			assert.ok(trace.answerChunks.length >= 2, "the fake emitted multiple agent_message_chunk updates");
			assert.equal(
				trace.answerFinalText,
				trace.answerChunks.join(""),
				"the single assistant's text is the ordered concatenation of the fake's chunks",
			);
			assert.equal(trace.answerAssistantCount, 1, "the final record holds exactly one assistant");
			assert.equal(trace.answerSnapshots.at(-1), trace.answerChunks.join(""), "the last snapshot holds the full text");
			for (const result of trace.promptResults) {
				assert.ok(["end_turn", "cancelled", "refusal", "max_tokens", "tool_use"].includes(String(result.stopReason)));
			}
		}

		const events: TurnWireEvent[] = [];
		const empty = new AcpEventAdapter({ send: (e) => events.push(e), onTerminate: () => {} }, HARNESS);
		empty.finishFromPrompt({ stopReason: "end_turn" });
		assert.deepEqual(empty.finalMessages(), [], "a contentless turn yields no assistant message");
		assert.equal(
			events.some((e) => e.type === "message_start" || e.type === "turn_end" || e.type === "agent_end"),
			false,
			"a contentless turn emits no assistant wire events",
		);
	});

	it("5. the answer turn uses plain session/prompt; steering only when advertised", { timeout: 20_000 }, async () => {
		for (const { trace } of await traces()) {
			assert.equal(trace.wire.filter((m) => m.method === "session/prompt").length, 2);
			assert.equal(trace.wire.some((m) => m.method === STEERING), trace.caps.supportsMethod(STEERING));
		}
	});

	it("6. abort/pose termination send session/cancel without constraining assistant messages", { timeout: 20_000 }, async () => {
		for (const { trace } of await traces()) {
			const cancel = trace.wire.find((m) => m.method === "session/cancel");
			assert.ok(cancel, "session/cancel is sent");
			assert.equal(cancel!.params?.sessionId, trace.sessionId);
		}
	});

	it("7. permission, elicitation and unknown methods are handled generically", { timeout: 20_000 }, async () => {
		for (const { trace } of await traces()) {
			const permission = trace.answerFor(9001)!;
			assert.equal((permission.result as { outcome?: { outcome?: string } } | undefined)?.outcome?.outcome, "selected");
			const optionId = (permission.result as { outcome: { optionId: string } }).outcome.optionId;
			assert.ok(PERMISSION_OPTIONS.some((o) => o.optionId === optionId), "the answer is drawn from the offered options");

			const elicitation = trace.answerFor(9002)!;
			assert.deepEqual(elicitation.result, { action: "decline" });

			const unknown = trace.answerFor(9003)!;
			assert.equal(unknown.error?.code, -32601);
			assert.equal("result" in unknown, false);
		}
	});

	it("8. wire responses differ but all three normalize to equivalent final records", { timeout: 20_000 }, async () => {
		const all = await traces();
		for (const { trace } of all) {
			assert.equal(trace.wire.some((m) => m.method === "session/set_config_option"), trace.caps.hasConfigOptions);
			assert.equal(trace.wire.some((m) => m.method === STEERING), trace.caps.supportsMethod(STEERING));
		}
		assert.equal(
			new Set(all.map((x) => x.trace.answerChunks.join("|"))).size,
			3,
			"the three backends split the same answer into different chunks",
		);
		assert.equal(
			new Set(all.map((x) => JSON.stringify(x.trace.promptResults[1]))).size,
			3,
			"the three backends finish with different raw result shapes",
		);
		const [baseline, ...rest] = all.map((x) => x.trace.records);
		for (const records of rest) {
			assert.deepEqual(records, baseline, "final LH records stay equivalent despite different raw responses");
		}
		assert.equal(baseline![1]![0]!.text, ANSWER_TEXT, "the normalized answer text is the shared marker");
	});
});
