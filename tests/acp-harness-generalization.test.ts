import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { harnessRegistry, type HarnessConfig } from "../src/agent/acp/harness-config.ts";
import { composeAgentsMd } from "../src/agent/acp/instructions.ts";
import { createPoseBridge, POSE_TOOL, type PoseBridge, type PoseCall } from "../src/agent/acp/pose-bridge.ts";
import { AcpEventAdapter } from "../src/server/acp/event-adapter.ts";
import type { TurnWireEvent } from "../src/server/pi/ui-stream.ts";

const GENERIC_ID = "generic-test-harness";
let generic: HarnessConfig;

before(() => {
	generic = {
		id: GENERIC_ID,
		command: "fake-teacher-agent",
		args: ["serve", "--acp"],
		extraEnv: { FAKE_AGENT_TOKEN: "phantom" },
		correlationMetaKey: "io.learnharness/sessionId",
		poseToolAddress: 'tools["quiz-bridge"].ask_learner',
		identity: {
			api: "anthropic-messages",
			provider: "generic-harness",
			model: "generic/teaching-model",
			modelId: "generic/teaching-model-v2",
		},
		instructionChannel: "systemPrompt",
		supportsUsage: false,
	};
	harnessRegistry[GENERIC_ID] = generic;
});

after(() => {
	delete harnessRegistry[GENERIC_ID];
});

function capture(): { events: TurnWireEvent[]; adapter: AcpEventAdapter } {
	const events: TurnWireEvent[] = [];
	const adapter = new AcpEventAdapter({
		send: (event) => events.push(event),
		onTerminate: () => {},
	}, generic);
	return { events, adapter };
}

function asRecord(value: unknown): Record<string, unknown> {
	return value as Record<string, unknown>;
}

describe("harness generalization at the wire/identity seams", () => {
	it("renders the configured tool address in the pose contract", () => {
		const md = composeAgentsMd({
			history: "prior session",
			step: "Explain angular momentum next.",
			poseToolAddress: generic.poseToolAddress,
		});
		assert.ok(md.includes(generic.poseToolAddress), "the contract names the configured address");
		assert.doesNotMatch(md, /lh-teacher-bridge/, "no OpenCode bridge literal survives");
	});

	it("correlates a pose with the configured _meta key", async (t) => {
		const bridge: PoseBridge = await createPoseBridge(generic);
		t.after(() => bridge.close());
		const seen: PoseCall[] = [];
		bridge.setPoseHandler((call) => seen.push(call));

		const server = bridge.mcpServer;
		const transport = new StreamableHTTPClientTransport(new URL(server.url), {
			requestInit: { headers: { Authorization: server.headers[0]!.value } },
		});
		const client = new Client({ name: "generic-pose-test", version: "0" });
		t.after(() => client.close());
		await client.connect(transport);

		await client.callTool({
			name: POSE_TOOL,
			arguments: { question: "q", options: [{ label: "a" }, { label: "b" }], correctAnswer: "a", explanation: "e" },
			_meta: { [generic.correlationMetaKey]: "ses_generic_7" },
		});

		assert.equal(seen.length, 1);
		assert.equal(seen[0]!.sessionId, "ses_generic_7", "correlation reads the configured key, not ai.opencode/sessionID");
	});

	it("stamps the configured identity on the virtual envelope", () => {
		const { events, adapter } = capture();
		adapter.pushUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
		const started = asRecord(asRecord(events[0]).message);
		assert.equal(started.api, generic.identity.api);
		assert.equal(started.provider, generic.identity.provider);
		assert.equal(started.model, generic.identity.model);

		const final = asRecord(adapter.finalMessages()[0]);
		assert.equal(final.api, generic.identity.api);
		assert.equal(final.provider, generic.identity.provider);
		assert.equal(final.model, generic.identity.model);
	});

	it("leaves usage at zero when the harness does not advertise usage support", () => {
		const { adapter } = capture();
		adapter.finishFromPrompt({
			stopReason: "end_turn",
			usage: { inputTokens: 123, outputTokens: 45, cachedReadTokens: 6, thoughtTokens: 7, totalTokens: 181 },
		});
		const usage = adapter.usageSnapshot();
		assert.equal(usage.input, 0);
		assert.equal(usage.output, 0);
		assert.equal(usage.cacheRead, 0);
		assert.equal(usage.totalTokens, 0);
	});

	it("still parses usage when the harness advertises usage support", () => {
		const events: TurnWireEvent[] = [];
		const adapter = new AcpEventAdapter({
			send: (event) => events.push(event),
			onTerminate: () => {},
		}, { ...generic, supportsUsage: true });
		adapter.finishFromPrompt({ stopReason: "end_turn", usage: { inputTokens: 9, outputTokens: 4 } });
		assert.equal(adapter.usageSnapshot().input, 9);
		assert.equal(adapter.usageSnapshot().output, 4);
	});
});
