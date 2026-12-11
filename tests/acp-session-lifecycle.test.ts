import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";

import { ACP_SESSION_IDLE_TTL_MS, ACP_SESSION_MAX, AcpUnavailableError, AcpTeacherSession, closeAcpSession, closeAllAcpSessions, getSession } from "../src/agent/acp/teacher-session.ts";
import { resetOpenCodeInstallationCache } from "../src/agent/acp/binary.ts";
import { deleteChatSession } from "../src/server/chats.ts";
import { acpTurnDriver } from "../src/server/turn-driver.ts";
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
	function setupFakeOpencode(t: TestContext, opts: { dieMidResponse?: boolean; spawnGrandchild?: boolean; wedgeStart?: boolean; wedgeSecondSpawn?: boolean } = {}) {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-acp-fake-"));
		const bin = path.join(tmp, "bin");
		fs.mkdirSync(bin);
		const pidFile = path.join(tmp, "fake.pid");
		const countFile = path.join(tmp, "spawns");
		const setcallsFile = path.join(tmp, "setcalls");
		const promptCountFile = path.join(tmp, "prompts");
		const grandchildFile = path.join(tmp, "grandchild.pid");
		const readyFile = grandchildFile + ".ready";
		const stubbornPidFile = grandchildFile + ".stubborn";
		const stubbornScriptFile = path.join(bin, "stubborn");
		const script = [
			"#!/usr/bin/env node",
			'const fs = require("fs");',
			"if (process.argv.includes('--version')) { process.stdout.write('opencode v2.4.6' + String.fromCharCode(10)); process.exit(0); }",
			"fs.writeFileSync(" + JSON.stringify(pidFile) + ", String(process.pid));",
			"fs.appendFileSync(" + JSON.stringify(countFile) + ", 'x' + String.fromCharCode(10));",
			"const spawnNo = fs.readFileSync(" + JSON.stringify(countFile) + ", 'utf8').trim().split(String.fromCharCode(10)).filter(Boolean).length;",

			...(opts.spawnGrandchild ? ["const gc = require('child_process').spawn('sleep', ['60'], { stdio: 'ignore' });", "fs.writeFileSync(" + JSON.stringify(grandchildFile) + ", String(gc.pid));"] : []),
			...(opts.spawnGrandchild ? ["const gc2 = require('child_process').spawn(process.execPath, [" + JSON.stringify(stubbornScriptFile) + ", " + JSON.stringify(readyFile) + "], { stdio: 'ignore' });"] : []),
			...(opts.spawnGrandchild ? ["fs.writeFileSync(" + JSON.stringify(stubbornPidFile) + ", String(gc2.pid));"] : []),
			"let buf = '';",
			"const wedged = " + (opts.wedgeStart ? "true" : "false") + (opts.wedgeSecondSpawn ? " || spawnNo >= 2" : "") + ";",
			"const emitChunk = (text) => { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_fake', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }) + String.fromCharCode(10)); };",
			"process.stdin.on('data', (d) => {",
			"  buf += d;",
			"  let i;",
			"  while ((i = buf.indexOf(String.fromCharCode(10))) >= 0) {",
			"    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);",
			"    if (!line) continue;",
			"    let m; try { m = JSON.parse(line); } catch { continue; }",
			"    if (m.id === undefined) continue;",
			"    let result = {};",
			"    if (m.method === 'session/new') {",
			"      result = { sessionId: 'ses_fake', configOptions: [{ id: 'model', currentValue: 'opencode/big-pickle', options: [{ value: 'opencode/big-pickle' }] }] };",
			"      setTimeout(() => { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_fake', update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', currentValue: 'opencode/big-pickle', options: [{ value: 'opencode/big-pickle' }, { value: 'opencode/muse-ember-1.1-free' }] }] } } }) + String.fromCharCode(10)); }, 300);",
			"    }",
			"    else if (m.method === 'session/set_config_option') { fs.appendFileSync(" + JSON.stringify(setcallsFile) + ", JSON.stringify({ configId: m.params && m.params.configId, value: m.params && m.params.value }) + String.fromCharCode(10)); result = { configOptions: [] }; }",
			"    else if (m.method === 'session/prompt') { fs.appendFileSync(" + JSON.stringify(promptCountFile) + ", 'x' + String.fromCharCode(10)); const n = fs.readFileSync(" + JSON.stringify(promptCountFile) + ", 'utf8').trim().split(String.fromCharCode(10)).filter(Boolean).length; if (" + (opts.dieMidResponse ? "n === 1" : "false") + ") { emitChunk('Hello '); setTimeout(() => process.exit(1), 30); return; } else { emitChunk('Hello again'); result = { stopReason: 'end_turn' }; } }",
			"    if (!wedged) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + String.fromCharCode(10));",
			"  }",
			"});",
			"",
		].join(String.fromCharCode(10));
		fs.writeFileSync(path.join(bin, "stubborn"), "const readyPath = process.argv[2];\nprocess.on('SIGTERM', () => {});\nrequire('fs').writeFileSync(readyPath, 'ready');\nsetInterval(() => {}, 1000);");
		fs.writeFileSync(path.join(bin, "opencode"), script, { mode: 0o755 });
		const prevPath = process.env.PATH;
		const prevRoot = process.env.LH_ACP_SESSION_ROOT;
		process.env.PATH = bin + ":" + (prevPath ?? "");
		// Isolation: the fake is a real process spawn; never let it inherit
		// the live OpenCode data home (writes stray sessions into the client).
		const prevData = process.env.XDG_DATA_HOME;
		const prevConfig = process.env.XDG_CONFIG_HOME;
		const prevStateX = process.env.XDG_STATE_HOME;
		const prevCache = process.env.XDG_CACHE_HOME;
		const prevConfigDir = process.env.OPENCODE_CONFIG_DIR;
		const isoRoot = path.join(tmp, "iso");
		fs.mkdirSync(path.join(isoRoot, "data"), { recursive: true });
		fs.mkdirSync(path.join(isoRoot, "config"), { recursive: true });
		fs.mkdirSync(path.join(isoRoot, "state"), { recursive: true });
		fs.mkdirSync(path.join(isoRoot, "cache"), { recursive: true });
		process.env.XDG_DATA_HOME = path.join(isoRoot, "data");
		process.env.XDG_CONFIG_HOME = path.join(isoRoot, "config");
		process.env.XDG_STATE_HOME = path.join(isoRoot, "state");
		process.env.XDG_CACHE_HOME = path.join(isoRoot, "cache");
		process.env.OPENCODE_CONFIG_DIR = path.join(isoRoot, "config");
		process.env.LH_ACP_SESSION_ROOT = path.join(tmp, "sessions");
		resetOpenCodeInstallationCache();
		t.after(async () => {
			if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
			if (prevRoot === undefined) delete process.env.LH_ACP_SESSION_ROOT; else process.env.LH_ACP_SESSION_ROOT = prevRoot;
			try { process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* already gone */ }
						if (prevData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prevData;
			if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevConfig;
			if (prevStateX === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prevStateX;
			if (prevCache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = prevCache;
			if (prevConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR; else process.env.OPENCODE_CONFIG_DIR = prevConfigDir;
const bridgeGlobal = globalThis as { __lhAcpBridge?: Promise<{ close(): Promise<void> }> };
			await bridgeGlobal.__lhAcpBridge?.then((b) => b.close()).catch(() => { /* already gone */ });
			delete bridgeGlobal.__lhAcpBridge;
			resetOpenCodeInstallationCache();
			fs.rmSync(tmp, { recursive: true, force: true });
		});
		return { tmp, pidFile, countFile, setcallsFile, promptCountFile, grandchildFile };
	}

	it("pins the session model once the async catalog update advertises it", { timeout: 30000 }, async (t: TestContext) => {
		const { setcallsFile } = setupFakeOpencode(t);
		const session = getSession("chat-pin", "");
		await session.start({ chatId: "chat-pin", history: "", firstStep: "teach", modelId: "opencode/muse-ember-1.1-free" });
		assert.equal(session.isStarted(), true);
		const calls = fs.readFileSync(setcallsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { configId?: string; value?: string });
		assert.ok(calls.some((c) => c.configId === "model" && c.value === "opencode/muse-ember-1.1-free"), "model pin applied after async advertisement");
	});

	it("fails closed when the model pin is never advertised", { timeout: 30000 }, async (t: TestContext) => {
		setupFakeOpencode(t);
		const session = getSession("chat-pin-missing", "");
		await assert.rejects(
			session.start({ chatId: "chat-pin-missing", history: "", firstStep: "teach", modelId: "opencode/nope-free" }),
			(error: unknown) => error instanceof AcpUnavailableError && /not advertised/.test(error.message),
		);
	});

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


	it("respawns after the child dies while idle instead of hanging the next turn", { timeout: 30000 }, async (t: TestContext) => {
		const { pidFile, countFile } = setupFakeOpencode(t);
		const session = getSession("chat-respawn", "");
		const opts = { chatId: "chat-respawn", history: "", firstStep: "teach" };
		await session.start(opts);
		assert.equal(session.isStarted(), true);
		await session.prompt([{ type: "text", text: "hi" }]);
		process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
		for (let i = 0; i < 100 && session.isStarted(); i++) await new Promise((r) => setTimeout(r, 50));
		assert.equal(session.isStarted(), false, "idle child death clears started state");
		await session.start(opts);
		assert.equal(fs.readFileSync(countFile, "utf8").trim().split("\n").length, 2, "next start respawns the child");
		const again = await session.prompt([{ type: "text", text: "again" }]);
		assert.equal(again.stopReason, "end_turn");
	});



	it("fails closed when opted-in ACP has no qualifying binary", { timeout: 15000 }, async (t: TestContext) => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-acp-unavail-"));
		const prevRoot = process.env.LH_ACP_SESSION_ROOT;
		const prevBin = process.env.LH_OPENCODE_BIN;
		process.env.LH_ACP_SESSION_ROOT = path.join(tmp, "sessions");
		process.env.LH_OPENCODE_BIN = path.join(tmp, "nope", "opencode");
		resetOpenCodeInstallationCache();
		t.after(() => {
			if (prevRoot === undefined) delete process.env.LH_ACP_SESSION_ROOT; else process.env.LH_ACP_SESSION_ROOT = prevRoot;
			if (prevBin === undefined) delete process.env.LH_OPENCODE_BIN; else process.env.LH_OPENCODE_BIN = prevBin;
			resetOpenCodeInstallationCache();
			fs.rmSync(tmp, { recursive: true, force: true });
		});
		const session = getSession("chat-unavail", "");
		await assert.rejects(
			session.start({ chatId: "chat-unavail", history: "", firstStep: "teach" }),
			(error: unknown) => error instanceof AcpUnavailableError && /OpenCode ACP is enabled but no opencode >=/.test(error.message),
		);
		assert.equal(session.isStarted(), false);
	});

	it("writes the transcript cache owner-only and deletes it on close", (t: TestContext) => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-acp-mode-"));
		t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
		const base = path.join(tmp, "chat-mode");
		const ws = path.join(base, "workspace");
		fs.mkdirSync(ws, { recursive: true });
		const session = getSession("chat-mode", "");
		Object.assign(session, { cwd: ws, base });
		session.updateStep("history", "teach");
		assert.equal(fs.statSync(path.join(ws, "AGENTS.md")).mode & 0o777, 0o600);
		session.close();
		assert.equal(fs.existsSync(base), false, "close removes the transcript cache");
	});

	it("deleting a chat removes its ACP transcript files", async (t: TestContext) => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-acp-delete-"));
		const prevRoot = process.env.LH_ACP_SESSION_ROOT;
		process.env.LH_ACP_SESSION_ROOT = path.join(tmp, "sessions");
		t.after(() => {
			if (prevRoot === undefined) delete process.env.LH_ACP_SESSION_ROOT; else process.env.LH_ACP_SESSION_ROOT = prevRoot;
			fs.rmSync(tmp, { recursive: true, force: true });
		});
		const chat = stores.chatStore.createChat("Test: ACP transcript cleanup");
		const session = getSession(chat.id, "");
		const base = path.join(process.env.LH_ACP_SESSION_ROOT, chat.id);
		const ws = path.join(base, "workspace");
		fs.mkdirSync(ws, { recursive: true });
		fs.writeFileSync(path.join(ws, "AGENTS.md"), "transcript");
		Object.assign(session, { cwd: ws, base });
		try {
			const outcome = await deleteChatSession(chat.id, "preserve-graph");
			assert.equal(outcome.ok, true);
			assert.equal(fs.existsSync(base), false, "chat deletion removes the transcript cache");
			const cache = (globalThis as { __lhAcpByChat?: Map<string, unknown> }).__lhAcpByChat;
			assert.equal(cache?.has(chat.id), false, "the deleted chat's process is gone");
		} finally {
			stores.chatStore.deleteChat(chat.id);
			closeAcpSession(chat.id);
		}
	});


	it("bounds the session cache and evicts the least-recently-used idle session", () => {
		const ids = Array.from({ length: ACP_SESSION_MAX + 1 }, (_, i) => "chat-bound-" + i);
		for (const id of ids) getSession(id, "");
		assert.equal(g.__lhAcpByChat?.size, ACP_SESSION_MAX);
		assert.equal(g.__lhAcpByChat?.has(ids[0]!), false, "oldest idle session evicted");
		assert.equal(g.__lhAcpByChat?.has(ids[ACP_SESSION_MAX]!), true);
	});

	it("never evicts a busy session for cache bounds", () => {
		const busy = getSession("chat-busy-0", "");
		Object.assign(busy, { busy: true });
		for (let i = 1; i <= ACP_SESSION_MAX; i++) getSession("chat-busy-" + i, "");
		assert.equal(g.__lhAcpByChat?.has("chat-busy-0"), true, "busy session kept");
		assert.equal(g.__lhAcpByChat?.has("chat-busy-1"), false, "oldest idle session evicted instead");
	});

	it("sweeps sessions idle past the TTL on cache access", () => {
		const stale = getSession("chat-stale", "");
		Object.assign(stale, { lastUsedAt: Date.now() - ACP_SESSION_IDLE_TTL_MS - 1000 });
		getSession("chat-fresh", "");
		assert.equal(g.__lhAcpByChat?.has("chat-stale"), false);
	});

	it("cold-restarts a kept session at the acp-turn seam when the fingerprint changes", { timeout: 30000 }, async (t: TestContext) => {
		const { countFile } = setupFakeOpencode(t);
		const spawns = () => fs.readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length;
		const session = getSession("chat-fingerprint", "");
		async function driveTurn(modelId: string): Promise<void> {
			const handle = acpTurnDriver({
				session,
				baseMessages: [],
				history: "",
				step: "teach",
				promptBlocks: [{ type: "text", text: "hi" }],
				startOpts: { chatId: "chat-fingerprint", history: "", firstStep: "teach", modelId },
				onFinish: () => {},
			}).run();
			const reader = handle.subscribe().getReader();
			for (;;) { const { done } = await reader.read(); if (done) break; }
		}
		await driveTurn("opencode/muse-ember-1.1-free");
		assert.equal(spawns(), 1);
		await driveTurn("opencode/muse-ember-1.1-free");
		assert.equal(spawns(), 1, "same fingerprint reuses the kept session");
		await driveTurn("opencode/big-pickle");
		assert.equal(spawns(), 2, "changed pin cold-restarts at the prod seam");
	});

	it("continues with a prompt when steering reports promptRequired", async () => {
		const session = getSession("chat-steer", "");
		let prompts = 0;
		const fakeClient = {
			close: () => {},
			steer: async () => ({ promptRequired: true }),
			prompt: async () => { prompts += 1; return { stopReason: "end_turn" }; },
		};
		Object.assign(session, { client: fakeClient, sessionId: "ses_s", started: true, busy: true });
		const result = await session.deliverAnswer([{ type: "text", text: "answer" }]);
		assert.equal((result as { stopReason?: string }).stopReason, "end_turn");
		assert.equal(prompts, 1);
	});

	it("returns the steering ack when no prompt is required", async () => {
		const session = getSession("chat-steer-ack", "");
		let prompts = 0;
		const fakeClient = {
			close: () => {},
			steer: async () => ({ acknowledged: true }),
			prompt: async () => { prompts += 1; return { stopReason: "end_turn" }; },
		};
		Object.assign(session, { client: fakeClient, sessionId: "ses_s", started: true, busy: true });
		const result = await session.deliverAnswer([{ type: "text", text: "answer" }]);
		assert.equal((result as { acknowledged?: boolean }).acknowledged, true);
		assert.equal(prompts, 0);
	});


	it("cold-replays once on a fresh adapter when the child dies mid-response", { timeout: 30000 }, async (t: TestContext) => {
		const { countFile } = setupFakeOpencode(t, { dieMidResponse: true });
		const session = getSession("chat-replay", "");
		let finished: Array<{ content?: unknown }> = [];
		const handle = acpTurnDriver({
			session,
			baseMessages: [],
			history: "",
			step: "teach",
			promptBlocks: [{ type: "text", text: "hi" }],
			startOpts: { chatId: "chat-replay", history: "", firstStep: "teach" },
			onFinish: (messages) => { finished = messages as Array<{ content?: unknown }>; },
		}).run();
		const reader = handle.subscribe().getReader();
		for (;;) { const { done } = await reader.read(); if (done) break; }
		const text = finished
			.flatMap((m) => (Array.isArray(m.content) ? (m.content as Array<{ type?: string; text?: string }>) : []))
			.filter((c) => c.type === "text")
			.map((c) => c.text ?? "")
			.join("");
		assert.equal(text, "Hello again", "partial pre-death chunk must not duplicate into the persisted record");
		assert.equal(fs.readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length, 2, "one cold replay respawn");
	});

	it("fails loudly when the pose bridge is unreachable", { timeout: 30000 }, async (t: TestContext) => {
		setupFakeOpencode(t);
		const session = getSession("chat-bridge-down", "");
		await session.start({ chatId: "chat-bridge-down", history: "", firstStep: "teach" });
		const bridgeGlobal = globalThis as { __lhAcpBridge?: Promise<{ close(): Promise<void> }> };
		await (await bridgeGlobal.__lhAcpBridge!).close();
		await assert.rejects(session.prompt([{ type: "text", text: "hi" }]), /bridge unreachable/);
	});

	it("kills the child process group on close", { timeout: 30000, skip: process.platform === "win32" }, async (t: TestContext) => {
		const { grandchildFile } = setupFakeOpencode(t, { spawnGrandchild: true });
		const session = getSession("chat-group", "");
		await session.start({ chatId: "chat-group", history: "", firstStep: "teach" });
		const gcPid = Number(fs.readFileSync(grandchildFile, "utf8"));
		assert.ok(gcPid > 0, "grandchild pid recorded");
		process.kill(gcPid, 0);
		session.close(true);
		for (let i = 0; i < 60; i++) {
			try { process.kill(gcPid, 0); } catch { break; }
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.throws(() => process.kill(gcPid, 0), /ESRCH/, "grandchild died with the group");
	});


	it("bounds the start sequence when the child never responds", { timeout: 20000 }, async (t: TestContext) => {
		setupFakeOpencode(t, { wedgeStart: true });
		const prev = process.env.LH_ACP_START_TIMEOUT_MS;
		process.env.LH_ACP_START_TIMEOUT_MS = "400";
		t.after(() => {
			if (prev === undefined) delete process.env.LH_ACP_START_TIMEOUT_MS; else process.env.LH_ACP_START_TIMEOUT_MS = prev;
		});
		const session = getSession("chat-wedge", "");
		const startedAt = Date.now();
		await assert.rejects(session.start({ chatId: "chat-wedge", history: "", firstStep: "teach" }), /timed out/);
		assert.ok(Date.now() - startedAt < 10_000, "start settles at the deadline instead of hanging");
	});


	it("failed restart leaves no half-started session in the cache", { timeout: 40000 }, async (t: TestContext) => {
		const { countFile } = setupFakeOpencode(t, { dieMidResponse: true, wedgeSecondSpawn: true });
		const prev = process.env.LH_ACP_START_TIMEOUT_MS;
		process.env.LH_ACP_START_TIMEOUT_MS = "600";
		t.after(() => {
			if (prev === undefined) delete process.env.LH_ACP_START_TIMEOUT_MS; else process.env.LH_ACP_START_TIMEOUT_MS = prev;
		});
		const session = getSession("chat-restart-fail", "");
		const handle = acpTurnDriver({
			session,
			baseMessages: [],
			history: "",
			step: "teach",
			promptBlocks: [{ type: "text", text: "hi" }],
			startOpts: { chatId: "chat-restart-fail", history: "", firstStep: "teach" },
			onFinish: () => {},
			onError: () => "restart failed",
		}).run();
		const reader = handle.subscribe().getReader();
		for (;;) { const { done } = await reader.read(); if (done) break; }
		const cache = (globalThis as { __lhAcpByChat?: Map<string, unknown> }).__lhAcpByChat;
		assert.equal(cache?.has("chat-restart-fail"), false, "failed restart evicts the session");
		assert.equal(session.isStarted(), false);
		assert.equal(fs.readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length, 2, "replay attempted exactly one respawn");
	});

	it("abort during start settles without prompting", { timeout: 20000 }, async () => {
		let prompts = 0;
		let resolveStart!: () => void;
		const fakeSession = {
			chatId: "chat-abort-start",
			onUpdate: () => {},
			setPoseHandler: () => {},
			setBridgeTools: () => {},
			setBridgeHandler: () => {},
			isStarted: () => false,
			needsRestart: async () => false,
			start: () => new Promise<void>((resolve) => { resolveStart = resolve; }),
			updateStep: () => {},
			prompt: async () => { prompts += 1; return { stopReason: "end_turn" }; },
			cancel: () => {},
		} as unknown as AcpTeacherSession;
		let finishedAborted: boolean | undefined;
		const handle = acpTurnDriver({
			session: fakeSession,
			baseMessages: [],
			history: "",
			step: "teach",
			promptBlocks: [{ type: "text", text: "hi" }],
			onFinish: (_messages, isAborted) => { finishedAborted = isAborted; },
		}).run();
		handle.abort();
		resolveStart();
		const reader = handle.subscribe().getReader();
		for (;;) { const { done } = await reader.read(); if (done) break; }
		assert.equal(prompts, 0, "prompt never delivered after abort during start");
		assert.equal(finishedAborted, true);
	});


	it("SIGKILLs a SIGTERM-ignoring grandchild after grace (ready-gated)", { timeout: 30000, skip: process.platform === "win32" }, async (t: TestContext) => {
		const { grandchildFile } = setupFakeOpencode(t, { spawnGrandchild: true });
		const session = getSession("chat-sigkill", "");
		await session.start({ chatId: "chat-sigkill", history: "", firstStep: "teach" });
		// Ready-gate: only close once the grandchild's SIGTERM-ignore handler
		// is installed, so a pre-fix leader-gated escalation cannot pass by
		// killing it before its handler exists.
		for (let i = 0; i < 100 && !fs.existsSync(grandchildFile + ".ready"); i++) await new Promise((r) => setTimeout(r, 50));
		assert.ok(fs.existsSync(grandchildFile + ".ready"), "grandchild ready file written");
		const stubbornPid = Number(fs.readFileSync(grandchildFile + ".stubborn", "utf8"));
		assert.ok(stubbornPid > 0);
		process.kill(stubbornPid, 0);
		session.close(true);
		for (let i = 0; i < 80; i++) {
			try { process.kill(stubbornPid, 0); } catch { break; }
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.throws(() => process.kill(stubbornPid, 0), /ESRCH/, "SIGTERM-ignoring grandchild SIGKILLed after grace");
	});

});
