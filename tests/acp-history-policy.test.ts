import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";

import {
	RESTRICTED_AGENT_MD,
	buildHistoryBlock,
	composeAgentsMd,
} from "../src/agent/acp/instructions.ts";
import { AcpTeacherSession } from "../src/agent/acp/teacher-session.ts";
import { acpHistoryMessages, answerPromptText } from "../src/server/acp/acp-teaching-turn.ts";
import { acpTurnDriver } from "../src/server/turn-driver.ts";
import { asAgentMessages } from "../src/core/native-messages.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { PlanTree } from "../src/core/contracts/plan.ts";

function permissionPairs(md: string): Array<{ action: string; effect: string }> {
	const frontmatter = md.split("---")[1] ?? "";
	return [...frontmatter.matchAll(/- action:\s*(\S+)[^\n]*\n\s*resource:[^\n]*\n\s*effect:\s*(\S+)/g)]
		.map((m) => ({ action: m[1]!, effect: m[2]! }));
}

describe("RESTRICTED_AGENT_MD tool policy", () => {
	it("denies exactly the named actions, skill LAST (last match wins), never a blanket wildcard", () => {
		assert.deepEqual(permissionPairs(RESTRICTED_AGENT_MD), [
			{ action: "shell", effect: "deny" },
			{ action: "edit", effect: "deny" },
			{ action: "subagent", effect: "deny" },
			{ action: "webfetch", effect: "deny" },
			{ action: "websearch", effect: "deny" },
			{ action: "skill", effect: "deny" },
		]);
	});

	it("body names the bridged tools and no longer claims pose_question is the only tool", () => {
		assert.ok(!/Use only your own knowledge/.test(RESTRICTED_AGENT_MD));
		assert.match(RESTRICTED_AGENT_MD, /lh-teacher-bridge tools \(pose_question, web_search, web_fetch, plan_init\)/);
		assert.match(RESTRICTED_AGENT_MD, /Never run shell commands/);
	});
});

const firstTurn = [
	{ id: "u1", role: "user", content: "Why does a bicycle stay upright?", timestamp: 1 },
] as unknown as LhMessage[];
const tree = {
	nodes: [{ id: "gyro", title: "Gyroscopes", summary: "precession", status: "pending", edgeIds: [] }],
	edges: [],
} as unknown as PlanTree;

describe("per-turn AGENTS.md history projection", () => {
	it("holds the compacted transcript, the plan tree, and the current step", () => {
		const history = buildHistoryBlock({ messages: firstTurn, tree });
		const md = composeAgentsMd({ history, step: "Explain angular momentum next." });
		assert.match(md, /Why does a bicycle stay upright\?/, "compacted transcript is projected");
		assert.match(md, /Gyroscopes/, "plan tree is projected");
		assert.match(md, /Explain angular momentum next\./, "current step is projected");
	});
});

describe("AcpTeacherSession.updateStep rewrite", () => {
	it("rewrites AGENTS.md with a refreshed compacted prefix and the new step", (t: TestContext) => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-acp-phase4-"));
		t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

		const session = new AcpTeacherSession("chat1", buildHistoryBlock({ messages: firstTurn }));
		Object.assign(session, { cwd: tmp });
		fs.writeFileSync(path.join(tmp, "AGENTS.md"), composeAgentsMd({
			history: buildHistoryBlock({ messages: firstTurn }),
			step: "old step",
		}));

		const nextTurn = [
			...firstTurn,
			{ id: "a1", role: "assistant", content: [{ type: "text", text: "new detail about torque" }], stopReason: "stop", timestamp: 2 },
		] as unknown as LhMessage[];
		session.updateStep(buildHistoryBlock({ messages: nextTurn, tree }), "new step: grade the answer");

		const md = fs.readFileSync(path.join(tmp, "AGENTS.md"), "utf8");
		assert.match(md, /new detail about torque/, "refreshed compacted prefix is on disk");
		assert.match(md, /Gyroscopes/, "refreshed plan tree is on disk");
		assert.match(md, /new step: grade the answer/, "new current step is on disk");
		assert.doesNotMatch(md, /old step/, "previous step was replaced");
	});
});

describe("runAcpTurn per-turn refresh", () => {
	it("feeds the fresh compacted prefix and step to an already-started session", async () => {
		const seen: Array<{ history: string; step: string }> = [];
		let resolvePrompt!: (value: Record<string, unknown>) => void;
		const session = {
			chatId: "chat1",
			onUpdate: () => {},
			setPoseHandler: () => {},
			setBridgeTools: () => {},
			setBridgeHandler: () => {},
			isStarted: () => true,
			updateStep: (history: string, step: string) => { seen.push({ history, step }); },
			prompt: () => new Promise<Record<string, unknown>>((resolve) => { resolvePrompt = resolve; }),
			cancel: () => {},
		} as unknown as AcpTeacherSession;

		acpTurnDriver({
			session,
			baseMessages: asAgentMessages([]),
			history: "FRESH PREFIX",
			step: "CURRENT STEP",
			promptBlocks: [{ type: "text", text: "continue" }],
			onFinish: () => {},
		}).run();

		await new Promise((r) => setImmediate(r));
		assert.deepEqual(seen, [{ history: "FRESH PREFIX", step: "CURRENT STEP" }]);
		resolvePrompt({ stopReason: "end_turn" });
	});
});

function msg(id: string, role: string): LhMessage {
	return { id, role, content: [] } as unknown as LhMessage;
}

describe("ACP history projection (side questions + answer-in-prompt)", () => {
	it("places side entries before appends for text input and after for answers", () => {
		const record = [msg("r1", "user")];
		const appends = [msg("a1", "user")];
		const side = [msg("s1", "custom")];
		assert.deepEqual(acpHistoryMessages(record, appends, "text", side).map((m) => m.id), ["r1", "s1", "a1"]);
		assert.deepEqual(acpHistoryMessages(record, appends, "answer", side).map((m) => m.id), ["r1", "a1", "s1"]);
	});

	it("carries the graded answer in prompt text", () => {
		const appends = [{ id: "t1", role: "toolResult", details: { kind: "quiz", correct: true, answers: [{ index: 1, label: "Blue" }] } } as unknown as LhMessage];
		const text = answerPromptText(appends);
		assert.ok(text.includes("\"correct\":true"), text);
		assert.ok(text.includes("Blue"), text);
		assert.equal(answerPromptText([]), "{}");
	});

	it("composes plugin instruction contributions into AGENTS.md", () => {
		const md = composeAgentsMd({ history: "h", step: "s", pluginInstructions: ["PLUGIN-CONTRIBUTION-TEXT"] });
		assert.ok(md.includes("PLUGIN-CONTRIBUTION-TEXT"));
		assert.ok(!composeAgentsMd({ history: "h", step: "s" }).includes("PLUGIN-CONTRIBUTION-TEXT"));
	});
});
