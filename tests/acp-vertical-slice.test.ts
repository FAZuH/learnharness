import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AcpEventAdapter } from "../src/server/acp/event-adapter.ts";
import type { TurnWireEvent } from "../src/server/pi/ui-stream.ts";
import type { PoseCall } from "../src/agent/acp/pose-bridge.ts";
import { buildHistoryBlock } from "../src/agent/acp/instructions.ts";
import { danglingQuestionOf, questionCallsOf } from "../src/core/native-messages.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { PlanTree } from "../src/core/contracts/plan.ts";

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
	pose: {
		question: "What is 2+2?",
		options: [{ label: "3" }, { label: "4", value: "four" }],
		correctAnswer: "four",
		explanation: "Two plus two is four.",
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
		assert.match(end.toolCallId, /^acp-pose-/);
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
		const args = calls[0]?.input as { options: Array<{ label: string; value: string }>; correctAnswer: string };
		assert.deepEqual(args.options, [{ label: "3", value: "3" }, { label: "4", value: "four" }]);
		assert.equal(args.correctAnswer, "four");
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
