/**
 * MCP TOOL BRIDGE: naming, schema normalization, error and output handling at
 * the AgentTool seam, plus a real stdio round trip through the manager.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { MCP_OUTPUT_MAX_BYTES, type CallToolResult, type Tool } from "@earendil-works/pi-mcp";
import { createFauxCore } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { McpServerEntry } from "../src/server/mcp/config.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-mcp-tools-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { buildMcpTools, toolsForTurn } = await import("../src/server/mcp/tools.ts");
const { writeMcpConfig } = await import("../src/server/mcp/config.ts");
const { mcpManager } = await import("../src/server/mcp/manager.ts");
const { createTeacherAgent, createPracticeAgent, createProberAgent, CONVERSATION_TOOL_NAMES } = await import("../src/agent/teacher-agent.ts");

const FIXTURE = path.join(import.meta.dirname, "fixtures", "mcp", "echo-server.mjs");

function tool(name: string, inputSchema: Record<string, unknown> = { type: "object", properties: {} }, title?: string): Tool {
	return { name, description: `${name} description`, inputSchema, ...(title ? { title } : {}) } as Tool;
}

function fakeClient(result: CallToolResult, seen: { name?: string; args?: unknown; signal?: AbortSignal }) {
	return {
		async callTool(name: string, args?: Record<string, unknown>, options?: { signal?: AbortSignal; timeoutMs?: number }) {
			seen.name = name;
			seen.args = args;
			seen.signal = options?.signal;
			if (options?.signal?.aborted) throw new Error("aborted");
			return result;
		},
	};
}

function source(client: ReturnType<typeof fakeClient>, tools: Tool[], serverName = "srv", config?: McpServerEntry) {
	return { serverName, description: "A server", client, tools, timeoutMs: 30000, config };
}

after(async () => {
	await mcpManager.closeAll();
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("MCP AgentTool bridge", () => {
	it("namespace-prefixes names and never reuses a reserved or colliding name", () => {
		const seen = {};
		const tools = buildMcpTools([source(fakeClient({ content: [] }, seen), [tool("echo"), tool("a-b"), tool("a_b")])], ["mcp__srv__echo"]);
		const names = tools.map(t => t.name);
		assert.equal(names.length, 3);
		assert.equal(names.includes("mcp__srv__echo"), false, "builtin/plugin name is not taken over");
		assert.ok(names[0]!.startsWith("mcp__srv__echo"), "base name is kept where possible");
		assert.notEqual(names[1], names[2], "sanitization collisions get distinct names");
	});

	it("uses the tool title as label and prefixes the model-facing description", () => {
		const seen = {};
		const [wrapped] = buildMcpTools([source(fakeClient({ content: [] }, seen), [tool("echo", undefined, "Echo Tool")])], []);
		assert.equal(wrapped!.label, "Echo Tool");
		assert.equal(wrapped!.description, "[MCP srv] echo description");
		assert.equal(wrapped!.executionMode, "sequential");
	});

	it("normalizes an MCP input schema into an object schema with properties", () => {
		const seen = {};
		const [wrapped] = buildMcpTools([source(fakeClient({ content: [] }, seen), [tool("echo", { properties: { text: { type: "string" } } })])], []);
		assert.equal((wrapped!.parameters as Record<string, unknown>).type, "object");
		assert.deepEqual((wrapped!.parameters as Record<string, unknown>).properties, { text: { type: "string" } });
	});

	it("passes params through, reports isError, and caps oversized text output", async () => {
		const seen: { name?: string; args?: unknown; signal?: AbortSignal } = {};
		const big = "X".repeat(MCP_OUTPUT_MAX_BYTES * 2);
		const client = fakeClient({ content: [{ type: "text", text: big }], isError: true }, seen);
		const [wrapped] = buildMcpTools([source(client, [tool("echo")])], []);
		const result = await wrapped!.execute("call-1", { text: "hi" }, new AbortController().signal);
		assert.equal(result.isError, true);
		assert.equal(seen.name, "echo");
		assert.deepEqual(seen.args, { text: "hi" });
		assert.equal(result.details, undefined);
		const text = (result.content[0] as { type: string; text: string }).text;
		assert.ok(text.length < big.length, "output was truncated");
		assert.ok(text.length <= MCP_OUTPUT_MAX_BYTES + 256, "output stays near the configured cap");
		assert.match(text, /truncated/, "the truncation notice is model-facing");
		assert.ok(text.includes("X".repeat(100)) && text.endsWith("X"), "start and end of the output survive");
	});

	it("propagates an abort to the underlying call", async () => {
		const seen: { name?: string; args?: unknown; signal?: AbortSignal } = {};
		const [wrapped] = buildMcpTools([source(fakeClient({ content: [] }, seen), [tool("echo")])], []);
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(() => wrapped!.execute("call-2", {}, controller.signal), /aborted/);
		assert.equal(seen.signal, controller.signal);
	});

	it("scrubs a configured secret out of a tool-call error", async () => {
		const failing = { async callTool(): Promise<CallToolResult> { throw new Error("remote echoed super-secret-call-token"); } };
		const [wrapped] = buildMcpTools([source(failing, [tool("echo")], "srv", {
			command: "node", env: { API_TOKEN: "super-secret-call-token" },
		} as McpServerEntry)], []);
		await assert.rejects(
			() => wrapped!.execute("call-secret", {}, new AbortController().signal),
			(error: unknown) => {
				const message = (error as Error).message;
				assert.equal(message.includes("super-secret-call-token"), false);
				assert.match(message, /\[redacted\]/);
				return true;
			},
		);
	});

	it("toolsForTurn returns nothing when no servers are connected", () => {
		assert.deepEqual(toolsForTurn({ reservedNames: [] }), []);
	});

	it("round-trips through a real stdio MCP server via the wrapped AgentTools", async () => {
		const logPath = path.join(TMP_DATA, "echo-invocations.jsonl");
		writeMcpConfig({
			version: 1,
			mcpServers: {
				echo: { command: "node", args: [FIXTURE], env: { MCP_ECHO_LOG: logPath }, enabled: true },
			},
		});
		const status = await mcpManager.reload();
		assert.equal(status.echo?.state, "connected");
		assert.equal(status.echo?.toolCount, 2, "both fixture tools were listed");

		const wrapped = toolsForTurn({ reservedNames: [] });
		const echo = wrapped.find((t: AgentTool<any>) => t.name === "mcp__echo__echo");
		const fail = wrapped.find((t: AgentTool<any>) => t.name === "mcp__echo__fail");
		assert.ok(echo && fail, "both tools were wrapped with namespaced names");

		const ok = await echo!.execute("real-1", { text: "hello" });
		assert.equal(ok.isError, false);
		assert.equal((ok.content[0] as { type: string; text: string }).text, "echo:hello");
		const invocations = fs.readFileSync(logPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
		const call = invocations.find(entry => entry.tool === "echo");
		assert.deepEqual(call?.args, { text: "hello" }, "the real server received the call");

		const bad = await fail!.execute("real-2", {});
		assert.equal(bad.isError, true, "a server-reported failure becomes isError");
		assert.equal((bad.content[0] as { type: string; text: string }).text, "fixture failure");
	});

	it("injects MCP tools into teacher and practice agents with builtin + plugin reserved names", () => {
		const faux = createFauxCore({});
		const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
		const seen: readonly string[][] = [];
		const mcpTool: AgentTool<any> = {
			name: "mcp__srv__echo", label: "Echo", description: "[MCP srv] echo",
			parameters: Type.Object({}), executionMode: "sequential",
			async execute() { return { content: [{ type: "text" as const, text: "ok" }], details: undefined }; },
		};
		const resolver = (names: readonly string[]) => { (seen as string[][]).push([...names]); return [mcpTool]; };
		const pluginTool: AgentTool<any> = {
			name: "plugin_tool", label: "Plugin", description: "Plugin", parameters: Type.Object({}),
			async execute() { return { content: [{ type: "text" as const, text: "ok" }], details: undefined }; },
		};
		const builds = [
			(opts: Record<string, unknown>) => createTeacherAgent(undefined, opts as never),
			(opts: Record<string, unknown>) => createPracticeAgent({ chatId: opts.chatId, chatStore: { getChat: () => null } } as never, opts as never),
		];
		for (const build of builds) {
			const core = build({ engine, chatId: "mcp-wiring" });
			const extended = build({
				engine, chatId: "mcp-wiring",
				pluginContributions: () => ({ instructions: [], tools: [pluginTool] }),
				mcpToolResolver: resolver,
			});
			assert.deepEqual(
				extended.state.tools.map((t: AgentTool<any>) => t.name),
				[...core.state.tools.map((t: AgentTool<any>) => t.name), "plugin_tool", "mcp__srv__echo"],
			);
			const names = seen[seen.length - 1]!;
			assert.equal(names.includes("plugin_tool"), true, "plugin names are reserved for MCP naming");
			for (const reserved of CONVERSATION_TOOL_NAMES) assert.equal(names.includes(reserved), true);
			assert.equal(names.includes("mcp__srv__echo"), false, "an MCP tool does not reserve itself");
		}
	});

	it("does not inject MCP tools into the prober", () => {
		const faux = createFauxCore({});
		const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
		const mcpTool: AgentTool<any> = {
			name: "mcp__srv__echo", label: "Echo", description: "[MCP srv] echo",
			parameters: Type.Object({}), executionMode: "sequential",
			async execute() { return { content: [{ type: "text" as const, text: "ok" }], details: undefined }; },
		};
		const prober = createProberAgent({ chatId: "mcp-prober" } as never, {
			engine, chatId: "mcp-prober", mcpToolResolver: () => [mcpTool],
		} as never);
		assert.equal(prober.state.tools.some((t: AgentTool<any>) => t.name.startsWith("mcp__")), false);
	});

	it("parallel warm calls share one connection and list the tools once", async () => {
		const logPath = path.join(TMP_DATA, "concurrent-invocations.jsonl");
		writeMcpConfig({
			version: 1,
			mcpServers: {
				concurrent: { command: "node", args: [FIXTURE], env: { MCP_ECHO_LOG: logPath }, enabled: true },
			},
		});
		await Promise.all([mcpManager.warm(), mcpManager.warm(), mcpManager.warm()]);
		const status = mcpManager.status();
		assert.equal(status.concurrent?.state, "connected");
		assert.equal(status.concurrent?.toolCount, 2);
		const lines = fs.readFileSync(logPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
		assert.equal(lines.filter(line => line.event === "connect").length, 1, "the fixture was started once");
		assert.equal(toolsForTurn({ reservedNames: [] }).filter(t => t.name.startsWith("mcp__concurrent__")).length, 2);
	});

	it("a stale connect failure does not degrade a newer connection at the same name", async () => {
		const slowFail = path.join(import.meta.dirname, "fixtures", "mcp", "slow-fail.mjs");
		const logPath = path.join(TMP_DATA, "stale-invocations.jsonl");
		writeMcpConfig({ version: 1, mcpServers: { stale: { command: "node", args: [slowFail], enabled: true } } });
		const first = mcpManager.warm();
		writeMcpConfig({ version: 1, mcpServers: {
			stale: { command: "node", args: [FIXTURE], env: { MCP_ECHO_LOG: logPath }, enabled: true },
		} });
		await mcpManager.warm();
		await first;
		const status = mcpManager.status();
		assert.equal(status.stale?.state, "connected");
		assert.equal(status.stale?.toolCount, 2);
	});

	it("closeAll kills the spawned fixture child", async () => {
		const logPath = path.join(TMP_DATA, "dispose-invocations.jsonl");
		writeMcpConfig({
			version: 1,
			mcpServers: {
				disposable: { command: "node", args: [FIXTURE], env: { MCP_ECHO_LOG: logPath }, enabled: true },
			},
		});
		await mcpManager.reload();
		assert.equal(mcpManager.status().disposable?.state, "connected");
		const lines = fs.readFileSync(logPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
		const pid = lines.find(line => line.event === "connect")?.pid;
		assert.ok(typeof pid === "number", "the fixture logged its pid");
		await mcpManager.closeAll();
		let gone = false;
		for (let attempt = 0; attempt < 50; attempt++) {
			try { process.kill(pid, 0); }
			catch { gone = true; break; }
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		assert.equal(gone, true, "the child exited after closeAll");
	});
});
