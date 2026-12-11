import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BRIDGE_TOOL_NAMES, createPoseBridge } from "../src/agent/acp/pose-bridge.ts";
import { permissionOutcomeFor } from "../src/agent/acp/acp-client.ts";
import { composeAgentsMd } from "../src/agent/acp/instructions.ts";
import { composeInstructions } from "../src/agent/teacher-agent.ts";
import { AcpEventAdapter } from "../src/server/acp/event-adapter.ts";
import type { BridgeToolCall } from "../src/agent/acp/pose-bridge.ts";
import type { TurnWireEvent } from "../src/server/pi/ui-stream.ts";
import { planBlocksFor } from "../src/core/plan-blocks.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const once = [{ optionId: "once", kind: "allow_once" }, { optionId: "always", kind: "allow_always" }];
const perm = (toolCall: Record<string, unknown>, options: unknown[] = once) => permissionOutcomeFor({ toolCall, options } as never) as { outcome: { outcome: string; optionId?: string } };

describe("bridge tool inventory", () => {
	it("advertises exactly the shipped set: pose_question, web_search, web_fetch, plan_init", () => {
		assert.deepEqual([...BRIDGE_TOOL_NAMES], ["pose_question", "web_search", "web_fetch", "plan_init"]);
	});
});

describe("permission allowlist", () => {
	it("allows once for a declared namespaced bridge id", () => {
		for (const name of BRIDGE_TOOL_NAMES) {
			assert.equal(perm({ title: "lh-teacher-bridge/" + name, kind: "other" }).outcome.optionId, "once", name);
		}
	});
	it("rejects native web tools even when titled like the bridge-adjacent names", () => {
		assert.equal(perm({ title: "webfetch", kind: "fetch" }).outcome.outcome, "rejected");
		assert.equal(perm({ title: "websearch", kind: "websearch" }).outcome.outcome, "rejected");
	});
	it("rejects an undeclared namespaced id (no blanket bridge allow)", () => {
		assert.equal(perm({ title: "lh-teacher-bridge/rm_rf", kind: "other" }).outcome.outcome, "rejected");
	});
	it("rejects when no single-use allow option is advertised", () => {
		assert.equal(perm({ title: "lh-teacher-bridge/web_search", kind: "other" }, [{ optionId: "always", kind: "allow_always" }]).outcome.outcome, "rejected");
	});
	it("kind guard applies to declared ids too (M1): execute/edit rejected, MCP-ish kinds allowed", () => {
		assert.equal(perm({ title: "lh-teacher-bridge/web_fetch", kind: "execute" }).outcome.outcome, "rejected");
		assert.equal(perm({ title: "lh-teacher-bridge/web_fetch", kind: "fetch" }).outcome.optionId, "once");
		assert.equal(perm({ title: "lh-teacher-bridge:web_search", kind: "websearch" }).outcome.optionId, "once");
		assert.equal(perm({ title: "lh-teacher-bridge/plan_init", kind: "edit" }).outcome.outcome, "rejected");
		assert.equal(perm({ title: "lh-teacher-bridge/plan_init", kind: "other" }).outcome.optionId, "once");
		assert.equal(perm({ title: "lh-teacher-bridge/pose_question", kind: "execute" }).outcome.outcome, "rejected");
	});	it("a declared identity decides alone (no pose rescue): plan_init title + pose rawName + odd kind is rejected", () => {
		assert.equal(perm({ title: "lh-teacher-bridge/plan_init", rawInput: { tool: "pose_question" }, kind: "mcp" }).outcome.outcome, "rejected");
	});
	it("keeps the structured pose pattern for bare pose titles", () => {
		assert.equal(perm({ title: "pose_question", kind: "other" }).outcome.optionId, "once");
		assert.equal(perm({ title: "pose_question", kind: "execute" }).outcome.outcome, "rejected", "kind guard still applies to bare ids");
	});
});

describe("ACP instructions honesty", () => {
	it("excludes job/demo/image/file-doctrine segments and states the real tool inventory", () => {
		const md = composeAgentsMd({ history: "h", step: "s" });
		assert.match(md, /## Tools in this session/);
		assert.match(md, /pose_question \(ask the learner\), web_search, web_fetch and plan_init/);
		// Excluded segment source texts are gone (their headings are distinctive).
		for (const heading of ["## Background research", "## Interactive demos", "## The learner's own images", "## Learner files"]) {
			assert.ok(!md.includes(heading), "excluded segment absent: " + heading);
		}
		// The retained "dispatch research" clause is rewritten for ACP only.
		assert.ok(!md.includes("dispatch research"), "no unbridged research dispatch in the ACP prompt");
		assert.match(md, /verify the specific claim with web_search or web_fetch/);
		// Pi composition is unchanged (no exclusions or rewrites on the default path).
		assert.match(composeInstructions("teacher"), /## Background research/);
		assert.match(composeInstructions("teacher"), /dispatch research to check it/);
	});
});

describe("bridge HTTP tool calls", () => {
	it("rejects a non-pose call with no ACP session meta before any execution", async () => {
		const bridge = await createPoseBridge();
		try {
			let executed = 0;
			bridge.setToolDefinitions([{ name: "web_search", description: "d", inputSchema: { type: "object" } }]);
			bridge.setToolHandler(() => { executed++; return { content: [{ type: "text", text: "ok" }] }; });
			const res = await fetch(bridge.mcpServer.url, {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: bridge.mcpServer.headers[0]!.value },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "web_search", arguments: { query: "x" } } }),
			});
			const body = await res.text();
			assert.equal(executed, 0, "never executes without a session correlation");
			assert.match(body, /sessionID/i);
		} finally {
			await bridge.close();
		}
	});

	it("strips details from the MCP wire result while the in-process carrier keeps it (B1)", async () => {
		const bridge = await createPoseBridge();
		const delivered = { content: [{ type: "text" as const, text: "plan saved" }], details: { ok: true, tree: { nodes: [], edges: [] } } };
		try {
			bridge.setToolDefinitions([{ name: "plan_init", description: "d", inputSchema: { type: "object" } }]);
			bridge.setToolHandler(() => delivered);
			const res = await fetch(bridge.mcpServer.url, {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: bridge.mcpServer.headers[0]!.value },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "plan_init", arguments: { mermaid: "graph TD a[A]" }, _meta: { "ai.opencode/sessionID": "s1" } } }),
			});
			const body = await res.text();
			assert.ok(!body.includes("details"), "wire payload must not carry details");
			assert.match(body, /plan saved/);
			assert.deepEqual(delivered.details, { ok: true, tree: { nodes: [], edges: [] } }, "in-process carrier untouched");
		} finally {
			await bridge.close();
		}
	});
});

describe("event adapter bridge projection", () => {
	it("records a toolResult for a non-pose bridge call and keeps it in final state", () => {
		const events: TurnWireEvent[] = [];
		const adapter = new AcpEventAdapter({ send: (e) => events.push(e), onTerminate: () => {} });
		const call: BridgeToolCall = { tool: "web_search", args: { query: "x" }, sessionId: "s1", toolCallId: "tc1" };
		adapter.onBridgeTool(call, { content: [{ type: "text", text: "[{title:r}]" }] });
		assert.ok(events.some((e) => e.type === "tool_execution_end"));
		const final = adapter.finalMessages() as Array<{ role: string; toolCallId?: string }>;
		assert.equal(final[0]?.role, "assistant");
		assert.equal(final[1]?.role, "toolResult");
		assert.equal(final[1]?.toolCallId, "tc1");
	});
});

describe("plan_init details over ACP (B1)", () => {
	it("carries details so the plan block is emitted", () => {
		const tree = { nodes: [{ id: "a", title: "A", status: "pending", edgeIds: [] }], edges: [] };
		const adapter = new AcpEventAdapter({ send: () => {}, onTerminate: () => {} });
		adapter.onBridgeTool({ tool: "plan_init", args: { mermaid: "graph TD a[A]" }, sessionId: "s", toolCallId: "tc-plan" },
			{ content: [{ type: "text", text: "plan saved" }], details: { ok: true, tree } });
		const final = adapter.finalMessages() as never as LhMessage[];
		const tr = final.find((m) => (m as { role?: string }).role === "toolResult") as { details?: unknown; toolName?: string };
		assert.equal(tr?.toolName, "plan_init");
		assert.deepEqual(tr?.details, { ok: true, tree });
		const blocks = planBlocksFor([], final, tree as never, final);
		assert.equal(blocks.length, 1, "a plan block is emitted from the ACP tool result");
	});
});