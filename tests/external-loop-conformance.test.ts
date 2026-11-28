import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

import { createExternalLoopBridge } from "../src/agent/external-loop/bridge.ts";
import { resolveExternalLoopConfig } from "../src/agent/external-loop/config.ts";
import { EVENTS, TOOLS, isTurnRef, type ToolHandlers } from "../src/agent/external-loop/contract.ts";
import { EVENTS_EXTENSION, NOTIFICATION_METHODS, eventNotification } from "../src/agent/external-loop/events.ts";

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => { resolve = r; });
	return { promise, resolve };
}

async function setup(t: { after(fn: () => void | Promise<void>): void }) {
	const bridge = await createExternalLoopBridge({ ...resolveExternalLoopConfig({} as NodeJS.ProcessEnv), port: 0 });
	t.after(() => bridge.close());
	const server = bridge.mcpServer;
	const client = new Client({ name: "conformance", version: "1.0.0" }, { capabilities: {} });
	const transport = new StreamableHTTPClientTransport(new URL(server.url), {
		requestInit: { headers: { Authorization: server.headers[0]!.value } },
	});
	await client.connect(transport);
	// The HTTP transport opens its notification stream after initialize.
	await new Promise((resolve) => setTimeout(resolve, 200));
	t.after(() => client.close());
	return { bridge, client };
}

const ref = { chatId: "chat-1", turnId: "turn-1" };

function recordingHandlers() {
	const calls: Array<{ name: string; value: unknown; meta: Record<string, unknown> }> = [];
	const handlers: ToolHandlers = {
		poseQuestion(pose, turnRef, meta) {
			calls.push({ name: "pose", value: pose, meta });
			return JSON.stringify({ ok: true, toolCallId: "pose-1" });
		},
		recordTurn(input) { calls.push({ name: "recordTurn", value: input, meta: {} }); },
		reportUsage(input) { calls.push({ name: "reportUsage", value: input, meta: {} }); },
		turnComplete(input) { calls.push({ name: "turnComplete", value: input, meta: {} }); },
		getHistory(input) {
			calls.push({ name: "getHistory", value: input, meta: {} });
			return { messages: [{ role: "user", content: "earlier" }] };
		},
	};
	return { handlers, calls };
}

describe("external loop wire contract", () => {
	it("advertises the three events and five tools over MCP", async (t) => {
		const { client } = await setup(t);
		const listed = await client.listTools();
		for (const name of Object.values(TOOLS)) {
			assert.ok(listed.tools.some((tool) => tool.name === name), `tool ${name} is advertised`);
		}
		const events = await client.request(
			{ method: "events/list", params: {} },
			z.object({ events: z.array(z.object({ name: z.string() })) }),
		);
		const names = (events.events ?? []).map((entry) => typeof entry === "string" ? entry : entry?.name);
		for (const name of Object.values(EVENTS)) {
			assert.ok(names.includes(name), `event ${name} is advertised`);
		}
	});

	it("routes every tool call with chatId/turnId correlation", async (t) => {
		const { bridge, client } = await setup(t);
		const { handlers, calls } = recordingHandlers();
		bridge.setHandlers(handlers);

		const pose = await client.callTool({
			name: TOOLS.poseQuestion,
			arguments: {
				...ref,
				question: "What is 2+2?",
				options: [{ label: "3" }, { label: "4", value: "four" }],
				correctAnswer: "four",
				explanation: "Two plus two is four.",
			},
		});
		assert.equal(pose.isError, undefined);
		await client.callTool({ name: TOOLS.recordTurn, arguments: { ...ref, messages: [{ role: "assistant", content: "hello" }] } });
		await client.callTool({ name: TOOLS.reportUsage, arguments: { ...ref, tokens: 12, cost: 0.01 } });
		await client.callTool({ name: TOOLS.turnComplete, arguments: { ...ref } });
		await client.callTool({ name: TOOLS.getHistory, arguments: { chatId: ref.chatId } });

		assert.deepEqual(calls.map((call) => call.name), ["pose", "recordTurn", "reportUsage", "turnComplete", "getHistory"]);
		const poseCall = calls[0]!;
		assert.deepEqual((poseCall.value as { question: string }).question, "What is 2+2?");
		assert.equal((calls[1]!.value as { turnId?: string }).turnId, ref.turnId);
	});

	it("rejects tool calls without a turn reference", async (t) => {
		const { bridge, client } = await setup(t);
		bridge.setHandlers(recordingHandlers().handlers);
		const result = await client.callTool({
			name: TOOLS.turnComplete,
			arguments: { chatId: "only-chat" },
		});
		assert.equal(result.isError, true);
	});

	it("delivers emitted events as draft notifications with name and data", async (t) => {
		const { bridge, client } = await setup(t);
		const got = deferred<{ method?: string; params?: Record<string, unknown> }>();
		client.fallbackNotificationHandler = async (notification) => { got.resolve(notification); };

		bridge.emit(EVENTS.turnRequest, { ...ref, teachingState: "state", recent: [] });
		const notification = await got.promise;
		assert.equal(notification.method, NOTIFICATION_METHODS.event);
		assert.equal(notification.params?.name, EVENTS.turnRequest);
		assert.equal((notification.params?.data as { chatId?: string })?.chatId, ref.chatId);
		assert.equal(EVENTS_EXTENSION, "io.modelcontextprotocol/events");
	});

	it("buffers a wake event emitted before the harness connects", async (t) => {
		const bridge = await createExternalLoopBridge({ ...resolveExternalLoopConfig({} as NodeJS.ProcessEnv), port: 0 });
		t.after(() => bridge.close());
		bridge.emit(EVENTS.turnRequest, { ...ref, teachingState: "cold", recent: [] });

		const client = new Client({ name: "late-client", version: "1.0.0" }, { capabilities: {} });
		const got = deferred<Record<string, unknown> | undefined>();
		client.fallbackNotificationHandler = async (notification) => { got.resolve(notification.params); };
		const server = bridge.mcpServer;
		const transport = new StreamableHTTPClientTransport(new URL(server.url), {
			requestInit: { headers: { Authorization: server.headers[0]!.value } },
		});
		await client.connect(transport);
		t.after(() => client.close());

		const params = await got.promise;
		assert.equal(params?.name, EVENTS.turnRequest);
		assert.equal((params?.data as { chatId?: string })?.chatId, ref.chatId);
	});
});

describe("turn references and notification shapes", () => {
	it("validates correlation fields strictly", () => {
		assert.equal(isTurnRef(ref), true);
		assert.equal(isTurnRef({ chatId: "c" }), false);
		assert.equal(isTurnRef({ chatId: 1, turnId: "t" }), false);
		assert.equal(isTurnRef(null), false);
	});

	it("builds a draft event notification with an id, name and data", () => {
		const note = eventNotification(EVENTS.cancel, ref, { subscriptionId: "sub-1" });
		assert.equal(note.method, NOTIFICATION_METHODS.event);
		assert.equal(note.params.name, EVENTS.cancel);
		assert.deepEqual(note.params.data, ref);
		assert.equal(typeof note.params.eventId, "string");
		assert.equal((note.params._meta as Record<string, unknown>)?.["io.modelcontextprotocol/subscriptionId"], "sub-1");
	});
});
