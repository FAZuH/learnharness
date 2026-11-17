import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";

import { closeAcpSession, closeAllAcpSessions, getSession } from "../src/agent/acp/teacher-session.ts";
import { deleteChatSession } from "../src/server/chats.ts";
import { stores } from "../src/server/stores.ts";

interface AcpGlobals {
	__lhAcpByChat?: Map<string, unknown>;
	__lhAcpBySessionId?: Map<string, unknown>;
}
const g = globalThis as typeof globalThis & AcpGlobals;

describe("AcpTeacherSession cache lifecycle", () => {
	beforeEach(() => {
		g.__lhAcpByChat = new Map();
		g.__lhAcpBySessionId = new Map();
	});
	afterEach(() => { closeAllAcpSessions(); });

	it("reuses one session per chat and evicts it when closed", () => {
		const first = getSession("chat-a", "");
		assert.equal(getSession("chat-a", ""), first, "the cache is keyed by chatId");
		closeAcpSession("chat-a");
		const next = getSession("chat-a", "");
		assert.notEqual(next, first, "a closed session is not reused");
		assert.equal(g.__lhAcpByChat?.size, 1);
	});

	it("closeAllAcpSessions releases every cached session and index", () => {
		getSession("chat-a", "");
		getSession("chat-b", "");
		assert.equal(g.__lhAcpByChat?.size, 2);
		closeAllAcpSessions();
		assert.equal(g.__lhAcpByChat?.size, 0);
		assert.equal(g.__lhAcpBySessionId?.size, 0);
	});

	it("close removes the session-id index entry and resets state", () => {
		const session = getSession("chat-c", "");
		Object.assign(session, { sessionId: "ses_c", started: true, client: undefined });
		(g.__lhAcpBySessionId ??= new Map()).set("ses_c", session);
		session.close();
		assert.equal(g.__lhAcpBySessionId?.has("ses_c"), false);
		assert.equal(session.isStarted(), false);
	});

	it("evicts a session whose start fails before the child is spawned", async (t: TestContext) => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-acp-start-fail-"));
		t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
		const blocker = path.join(tmp, "not-a-directory");
		fs.writeFileSync(blocker, "x");
		const prev = process.env.LH_ACP_SESSION_ROOT;
		process.env.LH_ACP_SESSION_ROOT = blocker;
		try {
			const session = getSession("chat-fail", "");
			await assert.rejects(session.start({ chatId: "chat-fail", history: "", firstStep: "teach" }));
			assert.equal(g.__lhAcpByChat?.has("chat-fail"), false, "a failed start leaves no cached session");
		} finally {
			if (prev === undefined) delete process.env.LH_ACP_SESSION_ROOT;
			else process.env.LH_ACP_SESSION_ROOT = prev;
		}
	});

	it("deleting a chat releases its cached ACP session", async () => {
		const chat = stores.chatStore.createChat("Test: ACP lifecycle");
		const session = getSession(chat.id, "");
		(g.__lhAcpByChat as Map<string, unknown>).set(chat.id, session);
		try {
			const outcome = await deleteChatSession(chat.id, "preserve-graph");
			assert.equal(outcome.ok, true);
			assert.equal(g.__lhAcpByChat?.has(chat.id), false, "the deleted chat's process is gone");
		} finally {
			stores.chatStore.deleteChat(chat.id);
			closeAcpSession(chat.id);
		}
	});
});
