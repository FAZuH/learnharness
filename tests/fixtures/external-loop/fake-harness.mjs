#!/usr/bin/env node
// A minimal external ACP harness for conformance and e2e runs. It accepts ACP
// over stdio, connects to the LearnHarness MCP bridge advertised in session/new,
// auto-subscribes to every discovered event, and reports one graded quiz turn.

import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

const EVENTS_LIST_SCHEMA = z.object({ events: z.array(z.union([z.string(), z.object({ name: z.string() })])) });
const EVENTS_SUBSCRIBE_SCHEMA = z.object({});

const logPath = process.env.LH_FAKE_HARNESS_LOG;
const log = (entry) => {
	if (!logPath) return;
	fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
};
const reply = (id, result) => ({ jsonrpc: "2.0", id, result });

let mcp;
let sessionId = "";

function eventName(params) {
	return params?.name ?? params?.event ?? "";
}

async function connectMcp(servers) {
	log({ kind: "mcp-connecting", servers });
	const server = Array.isArray(servers) ? servers[0] : undefined;
	if (!server?.url) throw new Error("session/new did not supply an HTTP MCP server");
	const headers = Object.fromEntries((server.headers ?? []).map(({ name, value }) => [name, value]));
	const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } });
	mcp = new Client({ name: "lh-fake-harness", version: "1.0.0" }, { capabilities: {} });
	mcp.fallbackNotificationHandler = async (notification) => {
		if (notification.method === "notifications/events/event") {
			await onEvent(eventName(notification.params), notification.params?.data ?? {});
		}
	};
	await mcp.connect(transport);
	log({ kind: "mcp-connected" });

	let names = [];
	try {
		const listed = await mcp.request({ method: "events/list", params: {} }, EVENTS_LIST_SCHEMA);
		const raw = listed?.events ?? [];
		names = raw.map((entry) => (typeof entry === "string" ? entry : entry?.name)).filter(Boolean);
		log({ kind: "events-list", events: names });
	} catch (error) {
		log({ kind: "events-list-error", error: String(error) });
	}
	for (const event of names) {
		try {
			await mcp.request({ method: "events/subscribe", params: { name: event } }, EVENTS_SUBSCRIBE_SCHEMA);
		} catch {
			// A harness that treats subscription as implicit on connect still works.
		}
	}
	log({ kind: "subscribed", events: names });
}

async function call(name, args) {
	const result = await mcp.callTool({ name, arguments: args });
	log({ kind: "tool-result", name, result: result.content?.[0]?.text ?? result });
	return result;
}

async function onEvent(event, payload) {
	log({ kind: "event", event, payload });
	if (event !== "lh.turn_request" && event !== "lh.learner_answer") return;
	const ref = { chatId: payload.chatId, turnId: payload.turnId };
	try {
		const pose = await call("pose_question", {
			...ref,
			question: "What is 2 + 2?",
			options: [{ label: "3" }, { label: "4", value: "four" }],
			correctAnswer: "four",
			explanation: "Two plus two is four.",
			optionFeedback: [{ value: "four", right: "Correct." }],
			type: "check",
			nodeId: "arithmetic",
		});
		const toolCallId = JSON.parse(pose.content?.[0]?.text ?? "{}")?.toolCallId;
		const messages = [
			{ role: "assistant", content: "Let us check the arithmetic." },
			{
				role: "toolResult",
				content: "What is 2 + 2?",
				toolCallId: toolCallId ?? "fake-pose",
				toolName: "quiz",
			},
		];
		if (event === "lh.learner_answer") {
			messages.push({ role: "user", content: `Learner answered: ${payload.answer ?? ""}` });
		}
		await call("record_turn", { ...ref, messages });
		await call("report_usage", { ...ref, tokens: 120, cost: 0.01 });
		await call("turn_complete", { ...ref });
		log({ kind: "turn-complete", event, ...ref });
	} catch (error) {
		log({ kind: "event-error", event, error: String(error) });
	}
}

process.stdin.setEncoding("utf8");
let buffer = "";
let chain = Promise.resolve();
process.stdin.on("data", (chunk) => {
	chain = chain.then(async () => {
		buffer += chunk;
		let index;
		while ((index = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, index).trim();
			buffer = buffer.slice(index + 1);
			if (!line) continue;
			let message;
			try { message = JSON.parse(line); } catch { continue; }
			log({ kind: "acp-request", method: message.method, params: message.params });
			if (message.method === "initialize") {
				process.stdout.write(`${JSON.stringify(reply(message.id, {
					protocolVersion: 1,
					agentCapabilities: { configOptions: [], methods: [] },
				}))}\n`);
			} else if (message.method === "session/new") {
				sessionId = `ses_fake_${Date.now()}`;
				try { await connectMcp(message.params?.mcpServers); }
				catch (error) { log({ kind: "mcp-connect-error", error: String(error) }); }
				process.stdout.write(`${JSON.stringify(reply(message.id, { sessionId }))}\n`);
			} else if (message.method === "session/prompt") {
				log({ kind: "acp-prompt", text: (message.params?.prompt ?? []).map((b) => b.text ?? "").join("") });
				process.stdout.write(`${JSON.stringify(reply(message.id, { stopReason: "end_turn" }))}\n`);
			} else if (message.method === "session/set_config_option") {
				process.stdout.write(`${JSON.stringify(reply(message.id, {}))}\n`);
			} else if (message.method === "session/cancel") {
				log({ kind: "acp-cancel" });
			} else if (message.id !== undefined) {
				process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } })}\n`);
			}
		}
	}).catch((error) => log({ kind: "handler-error", error: String(error) }));
});
