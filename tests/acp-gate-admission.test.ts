/**
 * Phase 3 — the ACP teaching turn must not run the LH provider-key / model
 * config 503 gates, while every pi turn keeps them.
 *
 * The gate check is a dispatch-ordering seam: handleChatInput branches to the
 * ACP runner BEFORE the BYOK gates. An injected runner makes that branch
 * observable without spawning `opencode acp`.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { handleChatInput } from "../src/server/chat-handler.ts";
import { settingsStore } from "../src/store/settings.ts";
import { closeAcpSession, getSession } from "../src/agent/acp/teacher-session.ts";
import { teachingDriverCapability } from "../src/server/turn-driver.ts";
import { stores } from "../src/server/stores.ts";
import type { runAcpTeachingTurn } from "../src/server/acp/acp-teaching-turn.ts";

const createdChats: string[] = [];
const env = process.env as Record<string, string | undefined>;
let prevNodeEnv: string | undefined;
let prevDriver: string | undefined;
let prevTogetherKey: string | undefined;

beforeEach(() => {
	prevNodeEnv = env.NODE_ENV;
	prevDriver = env.LH_TEACH_DRIVER;
	prevTogetherKey = env.TOGETHER_API_KEY;
	env.NODE_ENV = "production";
	delete env.LH_TEACH_DRIVER;
	delete env.TOGETHER_API_KEY;
});

afterEach(() => {
	for (const id of createdChats.splice(0)) stores.chatStore.deleteChat(id);
	if (prevNodeEnv === undefined) delete env.NODE_ENV; else env.NODE_ENV = prevNodeEnv;
	if (prevDriver === undefined) delete env.LH_TEACH_DRIVER; else env.LH_TEACH_DRIVER = prevDriver;
	if (prevTogetherKey === undefined) delete env.TOGETHER_API_KEY; else env.TOGETHER_API_KEY = prevTogetherKey;
});

function freshChat(title: string): string {
	const chat = stores.chatStore.createChat(title);
	createdChats.push(chat.id);
	return chat.id;
}

describe("teachingDriverCapability — the opt-in flag the composer reads", () => {
	it("defaults to pi when nothing opts in", () => {
		assert.equal(teachingDriverCapability(), "pi");
	});

	it("reports acp when LH_TEACH_DRIVER=acp", () => {
		env.LH_TEACH_DRIVER = "acp";
		assert.equal(teachingDriverCapability(), "acp");
	});

	it("reports pi when LH_TEACH_DRIVER=pi", () => {
		env.LH_TEACH_DRIVER = "pi";
		assert.equal(teachingDriverCapability(), "pi");
	});

	it("reports acp when the opencodeAcp setting enables it, unless LH_TEACH_DRIVER=pi", () => {
		const previous = settingsStore.readSettings();
		try {
			settingsStore.writeSettings({ version: 1, opencodeAcp: { enabled: true } });
			assert.equal(teachingDriverCapability(), "acp");
			env.LH_TEACH_DRIVER = "pi";
			assert.equal(teachingDriverCapability(), "pi", "explicit env pi wins over the setting");
		} finally {
			if (previous) settingsStore.writeSettings(previous);
			else settingsStore.writeSettings({ version: 1 });
		}
	});
});

function countingRunner(counter: { dispatched: number }): typeof runAcpTeachingTurn {
	return async () => {
		counter.dispatched += 1;
		return Response.json({ ok: true });
	};
}
describe("handleChatInput turn-gate ordering", () => {
	it("an ACP teaching turn with no LH keys is admitted before the gates", async () => {
		env.LH_TEACH_DRIVER = "acp";
		const chatId = freshChat("Test: ACP no keys");
		const counter = { dispatched: 0 };
		const fakeRunner = countingRunner(counter);

		const res = await handleChatInput(
			chatId,
			{ type: "text", text: "teach me the chain rule", images: [] },
			undefined,
			undefined,
			fakeRunner,
		);

		assert.equal(counter.dispatched, 1, "the ACP runner owns this turn");
		assert.equal(res.status, 200, "no LH model/key gate refused the keyless teaching turn");
		assert.deepEqual(await res.json(), { ok: true });
	});


	it("a pi-routed input evicts a kept ACP session", async () => {
		const chatId = freshChat("Test: pi evicts ACP");
		const session = getSession(chatId, "");
		Object.assign(session, { sessionId: "ses_pi", started: true });
		const counter = { dispatched: 0 };
		const fakeRunner = countingRunner(counter);
		try {
			await handleChatInput(chatId, { type: "text", text: "teach me", images: [] }, undefined, undefined, fakeRunner);
			assert.equal(counter.dispatched, 0, "turn routed to pi (no ACP opt-in)");
			assert.equal(session.isStarted(), false, "kept ACP session invalidated");
			const cache = (globalThis as { __lhAcpByChat?: Map<string, unknown> }).__lhAcpByChat;
			assert.equal(cache?.has(chatId), false);
		} finally {
			closeAcpSession(chatId);
		}
	});
	it("a pi teaching turn with no LH key is still refused by the key gate", async () => {
		env.LH_TEACH_DRIVER = "pi";
		const chatId = freshChat("Test: pi no key");
		stores.chatStore.saveSettings(chatId, { model: { provider: "together", id: "no-such-model" } });
		const counter = { dispatched: 0 };
		const fakeRunner = countingRunner(counter);

		const res = await handleChatInput(
			chatId,
			{ type: "text", text: "teach me the chain rule", images: [] },
			undefined,
			undefined,
			fakeRunner,
		);

		assert.equal(counter.dispatched, 0, "the ACP runner never sees a pi turn");
		assert.equal(res.status, 503, "the key-presence gate still refuses the keyless pi turn");
		const body = (await res.json()) as { code: string; provider: string };
		assert.equal(body.code, "provider_key_missing");
		assert.equal(body.provider, "together");
	});
});
