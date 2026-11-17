import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";

import { stores } from "../src/server/stores.ts";
import { endTurn, isTurnRunning } from "../src/server/turn-liveness.ts";
import { runningTurn } from "../src/server/turn-runs.ts";
import { runAcpTeachingTurn } from "../src/server/acp/acp-teaching-turn.ts";

interface AcpGlobals {
	__lhAcpByChat?: Map<string, unknown>;
}
const g = globalThis as typeof globalThis & AcpGlobals;

const prevHarness = process.env.LH_TEACH_HARNESS;
const prevRoot = process.env.LH_ACP_SESSION_ROOT;
const createdChats: string[] = [];
const touchedChats: string[] = [];
const tmpDirs: string[] = [];

beforeEach(() => {
	g.__lhAcpByChat = new Map();
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-acp-teach-cleanup-"));
	tmpDirs.push(tmp);
	process.env.LH_ACP_SESSION_ROOT = tmp;
	process.env.LH_TEACH_HARNESS = "bogus-harness-for-cleanup";
});

afterEach(() => {
	for (const id of touchedChats.splice(0)) endTurn(id);
	for (const id of createdChats.splice(0)) stores.chatStore.deleteChat(id);
	for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	if (prevHarness === undefined) delete process.env.LH_TEACH_HARNESS;
	else process.env.LH_TEACH_HARNESS = prevHarness;
	if (prevRoot === undefined) delete process.env.LH_ACP_SESSION_ROOT;
	else process.env.LH_ACP_SESSION_ROOT = prevRoot;
});

describe("runAcpTeachingTurn cleanup when harness resolution fails mid-turn", () => {
	it("releases liveness, the running-turn registry and the cached session", async (t: TestContext) => {
		const chat = stores.chatStore.createChat("Test: unknown teach harness");
		createdChats.push(chat.id);
		touchedChats.push(chat.id);

		const res = await runAcpTeachingTurn(chat.id, { type: "text", text: "teach me" }, chat);

		assert.equal(res.status, 500, "unknown harness is reported as a failed turn, not a thrown rejection");
		assert.equal(isTurnRunning(chat.id), false, "no turn stays live");
		assert.equal(runningTurn(chat.id), undefined, "no handle stays registered");
		assert.equal(g.__lhAcpByChat?.has(chat.id), false, "the cached ACP session is released");
	});
});
