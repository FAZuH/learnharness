import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";

import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { AcpEventAdapter } from "../src/server/acp/event-adapter.ts";
import { acpTurnDriver, piTurnDriver, shouldUseAcpDriver } from "../src/server/turn-driver.ts";
import type { TurnWireEvent } from "../src/server/pi/ui-stream.ts";
import { settlePersistTurn } from "../src/server/turn-service.ts";
import { createPoseBridge, POSE_TOOL, type PoseBridge, type PoseCall } from "../src/agent/acp/pose-bridge.ts";
import { AcpTeacherSession } from "../src/agent/acp/teacher-session.ts";
import type { AcpPromptBlock, AcpUpdate } from "../src/agent/acp/acp-client.ts";
import { buildHistoryBlock } from "../src/agent/acp/instructions.ts";
import { asAgentMessages, danglingQuestionOf, questionCallsOf } from "../src/core/native-messages.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { PlanTree } from "../src/core/contracts/plan.ts";
import type { ChatStore } from "../src/core/ports.ts";

function capture() {
	const events: TurnWireEvent[] = [];
	let terminated = 0;
	const adapter = new AcpEventAdapter({
		send: (e) => events.push(e),
		onTerminate: () => { terminated += 1; },
	});
	return { events, adapter, terminated: () => terminated };
}

const pose: PoseCall = {
	sessionId: "ses_1",
	toolCallId: "acp-pose-test-1",
	pose: {
		question: "What is 2+2?",
		options: [{ label: "3" }, { label: "4", value: "four" }],
		correctAnswer: "four",
		explanation: "Two plus two is four.",
		optionFeedback: [{ value: "four", right: "Two plus two is four." }],
		type: "check",
		nodeId: "arithmetic",
	},
};

describe("AcpEventAdapter (ACP -> unchanged-UI wire)", () => {
	it("accumulates incremental message chunks into full snapshots", () => {
		const { events, adapter } = capture();
		adapter.pushUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" }, messageId: "m1" });
		adapter.pushUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" }, messageId: "m1" });
		const updates = events.filter((e) => e.type === "message_update");
		assert.equal(updates.length, 1, "second chunk emits one update");
		const message = (updates[0] as { message: { content: Array<{ type: string; text?: string }> } }).message;
		assert.equal(message.content.map((c) => c.text).join(""), "Hello", "snapshot holds all accumulated text, not the delta");
	});

	it("pose emits a quiz tool call with a durable id and terminates exactly once", () => {
		const { events, adapter, terminated } = capture();
		adapter.pushUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me check." }, messageId: "m1" });
		adapter.onPose(pose);
		adapter.onPose(pose);
		assert.equal(terminated(), 1, "duplicate poses cannot terminate twice");
		const ends = events.filter((e) => e.type === "tool_execution_end");
		assert.equal(ends.length, 1);
		const end = ends[0] as { toolName: string; toolCallId: string; isError: boolean };
		assert.equal(end.toolName, "quiz");
		assert.equal(end.toolCallId, pose.toolCallId, "the synthetic quiz carries the bridge's toolCallId");
		assert.equal(end.isError, false, "clean end mounts the dock");
	});

	it("finalMessages leaves a real answerable dangling question for inputAppends", () => {
		const { adapter } = capture();
		adapter.onPose(pose);
		// persistTurn filters the in-memory "question posed" placeholder; the
		// durable record holds only the assistant call, as inputAppends sees it.
		const messages = (adapter.finalMessages() as unknown as LhMessage[]).filter(
			(m) => !(m.role === "toolResult" && !m.isError && m.details == null),
		);
		const calls = questionCallsOf(messages);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.status, "answerable");
		assert.equal(danglingQuestionOf(messages)?.toolCallId, calls[0]?.toolCallId);
		const args = calls[0]?.input as {
			options: Array<{ label: string; value: string }>;
			correctAnswer: string;
			explanation: string;
			optionFeedback: Array<{ value: string; right?: string }>;
		};
		assert.deepEqual(args.options, [{ label: "3", value: "3" }, { label: "4", value: "four" }]);
		assert.equal(args.correctAnswer, "four");
		assert.equal(args.explanation, "Two plus two is four.");
		assert.deepEqual(args.optionFeedback, [{ value: "four", right: "Two plus two is four." }]);
	});

	it("maps prompt usage into the money-channel shape", () => {
		const { adapter } = capture();
		adapter.finishFromPrompt({
			stopReason: "end_turn",
			usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 30, thoughtTokens: 5, totalTokens: 120 },
		});
		const usage = adapter.usageSnapshot();
		assert.equal(usage.input, 100);
		assert.equal(usage.output, 20);
		assert.equal(usage.cacheRead, 30);
		assert.equal(usage.reasoning, 5);
	});

	it("records usage_update as the latest step usage", () => {
		const { adapter } = capture();
		adapter.pushUpdate({ sessionUpdate: "usage_update", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedReadTokens: 3, thoughtTokens: 2 } });
		const usage = adapter.usageSnapshot();
		assert.equal(usage.input, 10);
		assert.equal(usage.output, 5);
		assert.equal(usage.totalTokens, 15);
	});

	it("does not fabricate an assistant when a prompt resolves with no content", () => {
		const { events, adapter } = capture();
		adapter.finishFromPrompt({ stopReason: "end_turn" });
		assert.deepEqual(adapter.finalMessages(), [], "an empty turn is not a successful reply");
		assert.equal(events.filter((e) => e.type === "message_start" || e.type === "message_update").length, 0);
	});
});

describe("buildHistoryBlock", () => {
	it("includes the learner transcript and the plan tree", () => {
		const messages = [
			{ id: "u1", role: "user", content: "I think the answer is four", timestamp: 1 },
			{ id: "a1", role: "assistant", content: [{ type: "text", text: "Let us check." }], stopReason: "stop", timestamp: 2 },
		] as unknown as LhMessage[];
		const tree = {
			nodes: [{ id: "arithmetic", title: "Arithmetic", summary: "addition", status: "pending", edgeIds: [] }],
			edges: [],
		} as unknown as PlanTree;
		const block = buildHistoryBlock({ messages, tree });
		assert.match(block, /I think the answer is four/);
		assert.match(block, /Arithmetic/);
		assert.match(block, /Prior session history/);
	});
});

const baseUser = { id: "base_1", role: "user", content: "teach me", timestamp: 1 } as unknown as LhMessage;

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => { resolve = r; });
	return { promise, resolve };
}

function fakeChatStore(seed: readonly LhMessage[]): { store: ChatStore; messages(): LhMessage[] } {
	let messages: LhMessage[] = [...seed];
	const store = {
		getChat: () => ({ id: "chat1", messages, tree: null }) as unknown as ReturnType<ChatStore["getChat"]>,
		saveMessages: (_id: string, next: LhMessage[]) => { messages = [...next]; },
	} as unknown as ChatStore;
	return { store, messages: () => messages };
}

function fakeAcpSession(): AcpTeacherSession {
	let update: ((update: AcpUpdate, sessionId: string) => void) | undefined;
	return {
		chatId: "chat1",
		onUpdate: (handler: (update: AcpUpdate, sessionId: string) => void) => { update = handler; },
		setPoseHandler: () => {},
		setBridgeTools: () => {},
		setBridgeHandler: () => {},
		isStarted: () => true,
		start: async () => {},
		updateStep: () => {},
		prompt: async () => {
			update?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello from the teacher." } }, "ses_1");
			return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 } };
		},
		cancel: () => {},
	} as unknown as AcpTeacherSession;
}

describe("TurnDriver settle contract (base-count trap)", () => {
	it("ACP adapter settles with full state so base-count persist lands only the new turn messages", async () => {
		const { store, messages } = fakeChatStore([baseUser]);
		const settled = deferred<AgentMessage[]>();
		acpTurnDriver({
			session: fakeAcpSession(),
			baseMessages: asAgentMessages([baseUser]),
			history: "",
			step: "teach the next step",
			promptBlocks: [{ type: "text", text: "hello" }],
			onFinish: (full) => settled.resolve(full),
		}).run();
		const fullState = await settled.promise;

		assert.equal(fullState.length, 2, "write-ahead prefix + the turn's new assistant message");
		const stamped = settlePersistTurn(store, "chat1", { fullState, baseCount: 1, isAborted: false });
		assert.equal(stamped.length, 1, "only the new message persists");
		assert.equal(messages().length, 2, "the write-ahead user message is not duplicated");
	});

	it("a driver emitting only new messages with the shared base count persists nothing (the base=0 trap)", () => {
		const { store, messages } = fakeChatStore([baseUser]);
		const onlyNew = [{ id: "", role: "assistant", content: [{ type: "text", text: "hi" }] }] as unknown as AgentMessage[];
		const stamped = settlePersistTurn(store, "chat1", { fullState: onlyNew, baseCount: 1, isAborted: false });
		assert.equal(stamped.length, 0, "slicing a new-only payload by a nonzero base lands nothing");
		assert.equal(messages().length, 1, "the record is unchanged — the silent failure the adapter prevents");
	});

});

describe("runAcpTurn error and pose semantics", () => {
	let quiet: typeof console.error;
	beforeEach(() => { quiet = console.error; console.error = () => {}; });
	afterEach(() => { console.error = quiet; });

	const runWith = (session: AcpTeacherSession, onFinish: (full: AgentMessage[], isAborted: boolean) => void) => acpTurnDriver({
		session,
		baseMessages: [],
		history: "",
		step: "teach",
		promptBlocks: [{ type: "text", text: "hello" }],
		onFinish,
		onError: () => "An error occurred.",
	}).run();

	it("settles with no assistant when the session fails before any content", async () => {
		const session = {
			...fakeAcpSession(),
			isStarted: () => false,
			start: async () => { throw new Error("start failed"); },
		} as unknown as AcpTeacherSession;
		const settled = deferred<AgentMessage[]>();
		let aborted: boolean | undefined;
		runWith(session, (full, isAborted) => { aborted = isAborted; settled.resolve(full); });
		assert.deepEqual(await settled.promise, [], "a failed turn adds no phantom message");
		assert.equal(aborted, false);
	});

	it("settles even when synchronous turn setup throws", async () => {
		const session = {
			...fakeAcpSession(),
			onUpdate: () => { throw new Error("setup failed"); },
		} as unknown as AcpTeacherSession;
		const settled = deferred<AgentMessage[]>();
		runWith(session, (full) => settled.resolve(full));
		assert.deepEqual(await settled.promise, [], "setup errors are caught, not left as unhandled rejections");
	});
});

describe("shouldUseAcpDriver", () => {
	const env = process.env as Record<string, string | undefined>;
	let prevNodeEnv: string | undefined;
	let prevDriver: string | undefined;
	beforeEach(() => {
		prevNodeEnv = env.NODE_ENV;
		prevDriver = env.LH_TEACH_DRIVER;
		env.NODE_ENV = "production";
		env.LH_TEACH_DRIVER = "acp";
	});
	afterEach(() => {
		if (prevNodeEnv === undefined) delete env.NODE_ENV;
		else env.NODE_ENV = prevNodeEnv;
		if (prevDriver === undefined) delete env.LH_TEACH_DRIVER;
		else env.LH_TEACH_DRIVER = prevDriver;
	});

	it("selects ACP for teaching text and answer inputs", () => {
		assert.equal(shouldUseAcpDriver({ kind: "teach", inputType: "text", hasBuildAgent: false }), true);
		assert.equal(shouldUseAcpDriver({ kind: "teach", inputType: "answer", hasBuildAgent: false }), true);
	});

	it("keeps pi selectable via LH_TEACH_DRIVER=pi", () => {
		process.env.LH_TEACH_DRIVER = "pi";
		assert.equal(shouldUseAcpDriver({ kind: "teach", inputType: "text", hasBuildAgent: false }), false);
	});

	it("keeps pi for practice, injected agents, and non-teaching inputs", () => {
		assert.equal(shouldUseAcpDriver({ kind: "practice", inputType: "text", hasBuildAgent: false }), false);
		assert.equal(shouldUseAcpDriver({ kind: "teach", inputType: "text", hasBuildAgent: true }), false);
		assert.equal(shouldUseAcpDriver({ kind: "teach", inputType: "steers", hasBuildAgent: false }), false);
	});

	it("keeps pi under test", () => {
		env.NODE_ENV = "test";
		assert.equal(shouldUseAcpDriver({ kind: "teach", inputType: "text", hasBuildAgent: false }), false);
	});
});


	it("does not report all-zero usage for a posed turn", async () => {
		let resolvePrompt!: (value: Record<string, unknown>) => void;
		const usages: number[] = [];
		const poseFn = (call: { sessionId: string; toolCallId: string; pose: never }) => { (session as { _pose?: (c: never) => void })._pose?.(call as never); };
		const session = {
			chatId: "chat1",
			onUpdate: () => {},
			setPoseHandler: (fn: (call: never) => void) => { (session as { _pose?: (c: never) => void })._pose = fn; },
			setBridgeTools: () => {},
			setBridgeHandler: () => {},
			isStarted: () => true,
			needsRestart: async () => false,
			updateStep: () => {},
			prompt: async () => new Promise<Record<string, unknown>>((resolve) => { resolvePrompt = resolve; }),
			cancel: () => {},
		};
		const handle = acpTurnDriver({
			session: session as unknown as AcpTeacherSession,
			baseMessages: [],
			history: "",
			step: "teach",
			promptBlocks: [{ type: "text", text: "hi" }],
			onFinish: () => {},
			onUsage: (u) => { usages.push(u.input + u.output); },
		}).run();
		const reader = handle.subscribe().getReader();
		setImmediate(() => poseFn(pose as never));
		for (;;) { const { done } = await reader.read(); if (done) break; }
		resolvePrompt({ stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0 } });
		assert.deepEqual(usages, [], "all-zero snapshots are never reported as usage");
	});

// ── Option 2: non-blocking pose + steering/next-prompt answer ────────────────
// The MCP-to-ACP elicitation bridge is unavailable on OpenCode 2.4.6, so the
// pose tool never blocks and the learner answer is never the tool result.

const gradedPose = {
	question: "Which color is warmer?",
	options: [{ label: "Red", value: "red" }, { label: "Blue", value: "blue" }],
	correctAnswer: "red",
	explanation: "Red has a longer wavelength.",
	optionFeedback: [{ value: "red", right: "Yes, red." }, { value: "blue", wrong: "Blue is cooler." }],
	type: "check",
	nodeId: "color",
};

async function connectPoseClient(bridge: PoseBridge): Promise<Client> {
	const server = bridge.mcpServer;
	const transport = new StreamableHTTPClientTransport(new URL(server.url), {
		requestInit: { headers: { Authorization: server.headers[0]!.value } },
	});
	const client = new Client({ name: "pose-test", version: "0" });
	await client.connect(transport);
	return client;
}

async function bridgeAndClient(t: TestContext): Promise<{ bridge: PoseBridge; client: Client }> {
	const bridge = await createPoseBridge();
	t.after(() => bridge.close());
	const client = await connectPoseClient(bridge);
	t.after(() => client.close());
	return { bridge, client };
}

async function callPose(client: Client, pose: Record<string, unknown>, sessionId = "ses_1"): Promise<{ ok: boolean; toolCallId: string; note: string }> {
	const result = await client.callTool({
		name: POSE_TOOL,
		arguments: pose,
		_meta: { "ai.opencode/sessionID": sessionId },
	});
	const text = (result.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")?.text ?? "{}";
	return JSON.parse(text) as { ok: boolean; toolCallId: string; note: string };
}

describe("pose bridge (non-blocking, graded)", () => {
	it("returns an ack immediately and stores the full graded payload by toolCallId", async (t) => {
		const { bridge, client } = await bridgeAndClient(t);
		const seen: PoseCall[] = [];
		bridge.setPoseHandler((call) => { seen.push(call); });

		const started = Date.now();
		const ack = await callPose(client, gradedPose);
		assert.ok(Date.now() - started < 1000, "ack returns without waiting for an answer or elicitation");
		assert.equal(ack.ok, true);
		assert.match(ack.toolCallId, /^acp-pose-/);
		assert.match(ack.note, /awaiting learner answer/);

		assert.equal(seen.length, 1, "the pose is routed to its session once");
		assert.equal(seen[0]!.toolCallId, ack.toolCallId);
		assert.equal(seen[0]!.sessionId, "ses_1");
		assert.deepEqual(seen[0]?.pose, gradedPose, "graded metadata survives in the routed payload");
	});


	it("rejects poses with invalid payloads or no session identity", async (t) => {
		const { bridge, client } = await bridgeAndClient(t);
		bridge.setPoseHandler(() => {});
		const invalid = await client.callTool({ name: POSE_TOOL, arguments: { question: "Q?" }, _meta: { "ai.opencode/sessionID": "ses_1" } });
		assert.equal(invalid.isError, true);
		const noSession = await client.callTool({ name: POSE_TOOL, arguments: gradedPose });
		assert.equal(noSession.isError, true);
		const text = (noSession.content as Array<{ text?: string }>)[0]?.text ?? "";
		assert.ok(text.includes("sessionID"), text);
	});

	it("reports poses the handler cannot route instead of acking ok", async (t) => {
		const { bridge, client } = await bridgeAndClient(t);
		bridge.setPoseHandler(() => false);
		const ack = await callPose(client, gradedPose);
		assert.equal(ack.ok, false);
	});

	it("serves a second sequential MCP client after the first disconnects", async (t) => {
		const bridge = await createPoseBridge();
		t.after(() => bridge.close());
		bridge.setPoseHandler(() => {});
		const first = await connectPoseClient(bridge);
		const ack1 = await callPose(first, gradedPose);
		assert.equal(ack1.ok, true);
		await first.close();
		const second = await connectPoseClient(bridge);
		t.after(() => second.close());
		const ack2 = await callPose(second, gradedPose);
		assert.equal(ack2.ok, true, "second sequential ACP child must connect and pose");
	});

});

function sessionWithFakeClient(): {
	session: AcpTeacherSession;
	calls: Array<{ method: string; blocks: AcpPromptBlock[] }>;
	finishPrompt(): void;
} {
	const session = new AcpTeacherSession("chat1", "");
	const calls: Array<{ method: string; blocks: AcpPromptBlock[] }> = [];
	let resolvePrompt!: (value: Record<string, unknown>) => void;
	const client = {
		prompt: (_sessionId: string, blocks: AcpPromptBlock[]) => {
			calls.push({ method: "prompt", blocks });
			return new Promise<Record<string, unknown>>((resolve) => { resolvePrompt = resolve; });
		},
		steer: (_sessionId: string, blocks: AcpPromptBlock[]) => {
			calls.push({ method: "steer", blocks });
			return Promise.resolve({ ok: true });
		},
	};
	Object.assign(session, { client, sessionId: "ses_1" });
	return { session, calls, finishPrompt: () => resolvePrompt({ stopReason: "end_turn" }) };
}

describe("AcpTeacherSession.deliverAnswer", () => {
	const answer: AcpPromptBlock[] = [{ type: "text", text: "The learner picked red." }];

	it("steers a running turn with the learner answer", async () => {
		const { session, calls, finishPrompt } = sessionWithFakeClient();
		const running = session.prompt([{ type: "text", text: "start" }]);
		await session.deliverAnswer(answer);
		assert.equal(calls.at(-1)?.method, "steer", "busy session gets _session/steering");
		assert.deepEqual(calls.at(-1)?.blocks, answer);
		finishPrompt();
		await running;
	});

	it("opens the next prompt when the session is idle", async () => {
		const { session, calls, finishPrompt } = sessionWithFakeClient();
		const next = session.deliverAnswer(answer);
		assert.equal(calls.at(-1)?.method, "prompt", "idle session gets the next session/prompt");
		assert.deepEqual(calls.at(-1)?.blocks, answer);
		finishPrompt();
		await next;
	});
});

describe("cancel at pose", () => {
	it("cancels the ACP turn at pose so the model cannot answer its own question", async () => {
		let poseHandler: (call: PoseCall) => void = () => {};
		let resolvePrompt!: (value: Record<string, unknown>) => void;
		const promptResult = new Promise<Record<string, unknown>>((resolve) => { resolvePrompt = resolve; });
		let cancels = 0;
		const session = {
			chatId: "chat1",
			onUpdate: () => {},
			setPoseHandler: (handler: (call: PoseCall) => void) => { poseHandler = handler; },
			setBridgeTools: () => {},
			setBridgeHandler: () => {},
			isStarted: () => true,
			start: async () => {},
			updateStep: () => {},
			prompt: async () => {
				poseHandler(pose);
				return promptResult;
			},
			cancel: () => { cancels += 1; resolvePrompt({ stopReason: "cancelled" }); },
		} as unknown as AcpTeacherSession;
		const settled = deferred<AgentMessage[]>();
		let aborted: boolean | undefined;
		acpTurnDriver({
			session,
			baseMessages: asAgentMessages([baseUser]),
			history: "",
			step: "teach",
			promptBlocks: [{ type: "text", text: "hello" }],
			onFinish: (full, isAborted) => { aborted = isAborted; settled.resolve(full); },
		}).run();

		const fullState = await settled.promise;
		assert.equal(cancels, 1, "cancel fired once at the pose");
		assert.equal(aborted, false, "a pose ends the turn normally, not as an abort");
		const quiz = fullState
			.flatMap((message) => (message as { content?: Array<{ name?: string; arguments?: { question?: string } }> }).content ?? [])
			.find((block) => block.name === "quiz");
		assert.equal(quiz?.arguments?.question, pose.pose.question, "the posed question is emitted before the turn ends");
	});
});
