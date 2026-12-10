/** Attempt-9 picker surfacing tests: advertised models via cached probe; pin precedence env>settings>default; settings round-trip. Fake binary advertises async. */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";

const env = process.env as Record<string, string | undefined>;
const saved = {
	data: env.LH_DATA_DIR, root: env.LH_ACP_SESSION_ROOT, bin: env.LH_OPENCODE_BIN,
	pinn: env.LH_ACP_MODEL, driver: env.LH_TEACH_DRIVER,
	xdgData: env.XDG_DATA_HOME, xdgConfig: env.XDG_CONFIG_HOME, xdgState: env.XDG_STATE_HOME, xdgCache: env.XDG_CACHE_HOME, ocd: env.OPENCODE_CONFIG_DIR,
};

import { peekOpenCodeAcpModels, refreshOpenCodeAcpModels, resetOpenCodeAcpModelsCache } from "../src/agent/acp/models.ts";
import { resetOpenCodeInstallationCache } from "../src/agent/acp/binary.ts";
import { acpEffectivePin } from "../src/server/teaching-driver-capability.ts";
import { parseOpenCodeAcpSettingsBody } from "../src/server/settings-body.ts";
import { settingsStore } from "../src/store/settings.ts";

const MUSE = "opencode/muse-ember-1.1-free";
const PICKLE = "opencode/big-pickle";

function fakeOpencode(t: TestContext, opts: { failStart?: boolean; slowNewMs?: number; rejectMode?: boolean } = {}) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-acp-models-"));
	const bin = path.join(tmp, "bin");
	fs.mkdirSync(bin, { recursive: true });
	const countFile = path.join(tmp, "spawns");
	const reqFile = path.join(tmp, "requests");
	const envFile = path.join(tmp, "spawn-env.json");
	const script = [
		"#!/usr/bin/env node",
		"const fs = require('fs');",
		"if (process.argv.includes('--version')) { process.stdout.write('opencode v2.4.6' + String.fromCharCode(10)); process.exit(0); }",
		"fs.appendFileSync(" + JSON.stringify(countFile) + ", 'x' + String.fromCharCode(10));",
		"fs.writeFileSync(" + JSON.stringify(envFile) + ", JSON.stringify({ XDG_DATA_HOME: process.env.XDG_DATA_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR, auth: (() => { try { return fs.readFileSync(require('path').join(process.env.XDG_DATA_HOME || '', 'opencode', 'auth.json'), 'utf8'); } catch { return null; } })() }));",
		...(opts.failStart ? ["process.exit(3);"] : []),
		"let buf = '';",
		"process.stdin.on('data', (d) => {",
		"  buf += d; let i;",
		"  while ((i = buf.indexOf(String.fromCharCode(10))) >= 0) {",
		"    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue;",
		"    let m; try { m = JSON.parse(line); } catch { continue; } fs.appendFileSync(" + JSON.stringify(reqFile) + ", JSON.stringify(m) + String.fromCharCode(10)); if (m.id === undefined) continue;",
		"    let result = {};",
		"    if (m.method === 'session/new') {",
		"      result = { sessionId: 'ses_probe', configOptions: [{ id: 'mode', currentValue: 'build', options: [{ value: 'build' }] }] };",
		"      setTimeout(() => { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_probe', update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', currentValue: 'opencode/big-pickle', options: [{ value: 'opencode/muse-ember-1.1-free', name: 'Muse Ember' }, { value: 'opencode/big-pickle' }] }] } } }) + String.fromCharCode(10)); }, 120 + SLOWMS);",
		"    }",
		"    const respond = (res) => process.stdout.write(JSON.stringify(res) + String.fromCharCode(10));",
		"    if ('__REJECT__' === 'on' && m.method === 'session/set_config_option' && m.params && m.params.configId === 'mode') { respond({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'mode rejected' } }); continue; }",
		"    const payload = { jsonrpc: '2.0', id: m.id, result };",
		"    const slowMs = SLOWMS;",
		"    if (m.method === 'session/new' && slowMs > 0) setTimeout(() => respond(payload), slowMs); else respond(payload);",
		"  }",
		"});",
		"process.stdin.on('end', () => process.exit(0));",
	].join(String.fromCharCode(10));
	const finalScript = script.split("__REJECT__").join(opts.rejectMode ? "on" : "off").split("SLOWMS").join(String(opts.slowNewMs ?? 0));
	const binPath = path.join(bin, "opencode");
	fs.writeFileSync(binPath, finalScript, { mode: 0o755 });
	const iso = path.join(tmp, "iso");
	for (const d of ["data", "config", "state", "cache"]) fs.mkdirSync(path.join(iso, d), { recursive: true });
	env.LH_DATA_DIR = path.join(tmp, "lh-data");
	env.LH_ACP_SESSION_ROOT = path.join(tmp, "sessions");
	env.LH_OPENCODE_BIN = binPath;
	env.XDG_DATA_HOME = path.join(iso, "data");
	env.XDG_CONFIG_HOME = path.join(iso, "config");
	env.XDG_STATE_HOME = path.join(iso, "state");
	env.XDG_CACHE_HOME = path.join(iso, "cache");
	env.OPENCODE_CONFIG_DIR = path.join(iso, "config");
	delete env.LH_ACP_MODEL;
	resetOpenCodeInstallationCache();
	resetOpenCodeAcpModelsCache();
	t.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
	const spawns = () => fs.existsSync(countFile) ? fs.readFileSync(countFile, "utf8").trim().split(String.fromCharCode(10)).filter(Boolean).length : 0;
	const requests = () => fs.existsSync(reqFile) ? fs.readFileSync(reqFile, "utf8").trim().split(String.fromCharCode(10)).filter(Boolean).map((l) => JSON.parse(l)) : [];
	const spawnEnv = () => fs.existsSync(envFile) ? JSON.parse(fs.readFileSync(envFile, "utf8")) : null;
	return { tmp, spawns, requests, spawnEnv };
}

function restoreEnv(key: string, value: string | undefined) {
	if (value === undefined) delete env[key]; else env[key] = value;
}

beforeEach(() => { env.LH_TEACH_DRIVER = "acp"; });

afterEach(() => {
	restoreEnv("LH_DATA_DIR", saved.data); restoreEnv("LH_ACP_SESSION_ROOT", saved.root);
	restoreEnv("LH_OPENCODE_BIN", saved.bin); restoreEnv("LH_ACP_MODEL", saved.pinn);
	restoreEnv("LH_TEACH_DRIVER", saved.driver);
	restoreEnv("XDG_DATA_HOME", saved.xdgData); restoreEnv("XDG_CONFIG_HOME", saved.xdgConfig);
	restoreEnv("XDG_STATE_HOME", saved.xdgState); restoreEnv("XDG_CACHE_HOME", saved.xdgCache);
	restoreEnv("OPENCODE_CONFIG_DIR", saved.ocd);
	resetOpenCodeInstallationCache();
	resetOpenCodeAcpModelsCache();
});

describe("advertised-model surfacing (probe + cache)", () => {
	it("async advertisement reaches the surface with the advertised default", async (t) => {
		const { spawns } = fakeOpencode(t);
		const surface = await refreshOpenCodeAcpModels();
		assert.equal(surface.available, true);
		assert.deepEqual(surface.models.map((m) => m.id), [MUSE, PICKLE]);
		assert.equal(surface.models[0]?.name, "Muse Ember");
		assert.equal(surface.defaultModel, PICKLE);
		assert.ok(spawns() >= 1);
	});

	it("fresh cache serves the catalog without respawning the probe", async (t) => {
		const { spawns } = fakeOpencode(t);
		const { modelCatalog } = await import("../src/server/model-catalog.ts");
		await refreshOpenCodeAcpModels();
		const afterProbe = spawns();
		const peeked = peekOpenCodeAcpModels(true);
		assert.equal(peeked.available, true);
		const catalog = modelCatalog();
		assert.equal(spawns(), afterProbe, "catalog + peek within TTL must not respawn");
		assert.equal(catalog.teachingDriver, "acp");
		assert.equal(catalog.teachingDriverModels?.available, true);
		assert.equal(catalog.teachingDriverModels?.defaultModel, PICKLE);
		assert.equal(catalog.teachingDriverModels?.pinSource, "default");
		const muse = catalog.teachingDriverModels?.models.find((m) => m.id === MUSE);
		assert.ok(muse, "muse advertised in catalog entries");
		assert.equal(muse?.provider, "opencode");
		assert.equal(muse?.cost, null, "OpenCode billing: cost null, never fake $0");
		assert.equal(muse?.name, "Muse Ember");
	});

	it("probe failure is fail-soft and cached (no spawn per peek)", async (t) => {
		const { spawns } = fakeOpencode(t, { failStart: true });
		const surface = await refreshOpenCodeAcpModels();
		assert.equal(surface.available, false);
		assert.deepEqual(surface.models, []);
		const afterFail = spawns();
		assert.ok(afterFail >= 1);
		const again = peekOpenCodeAcpModels(true);
		assert.equal(again.available, false);
		assert.equal(spawns(), afterFail, "failure TTL suppresses respawn");
	});

	it("disabled driver never probes", async (t) => {
		const { spawns } = fakeOpencode(t);
		const peeked = peekOpenCodeAcpModels(false);
		assert.equal(peeked.available, false);
		assert.equal(spawns(), 0);
	});
});

describe("pin resolution precedence env > settings > default", () => {
	it("env wins over the persisted UI pin; clearing both yields default", async (t) => {
		fakeOpencode(t);
		const previous = settingsStore.readSettings();
		try {
			settingsStore.writeSettings({ version: 1, opencodeAcp: { enabled: true, model: MUSE } });
			assert.deepEqual(acpEffectivePin(), { source: "settings", pin: MUSE });
			env.LH_ACP_MODEL = PICKLE;
			assert.deepEqual(acpEffectivePin(), { source: "env", pin: PICKLE });
			delete env.LH_ACP_MODEL;
			settingsStore.writeSettings({ version: 1, opencodeAcp: { enabled: true } });
			assert.deepEqual(acpEffectivePin(), { source: "default" });
		} finally {
			if (previous) settingsStore.writeSettings(previous); else settingsStore.writeSettings({ version: 1 });
		}
	});
});

describe("opencodeAcp settings body + round-trip", () => {
	it("parses enabled+model (trimmed), omitting model clears, bad shapes rejected", () => {
		assert.deepEqual(parseOpenCodeAcpSettingsBody({ enabled: true, model: "  " + MUSE + " " }), { ok: true, settings: { enabled: true, model: MUSE } });
		assert.deepEqual(parseOpenCodeAcpSettingsBody({ enabled: false }), { ok: true, settings: { enabled: false } });
		assert.equal(parseOpenCodeAcpSettingsBody({ enabled: true, model: 42 }).ok, false);
		assert.equal(parseOpenCodeAcpSettingsBody({ enabled: true, model: "" }).ok, false);
		assert.equal(parseOpenCodeAcpSettingsBody({ enabled: "yes" }).ok, false);
	});

	it("persisted pin survives a store write/read round-trip", async (t) => {
		fakeOpencode(t);
		const previous = settingsStore.readSettings();
		try {
			settingsStore.writeSettings({ version: 1, opencodeAcp: { enabled: true, model: MUSE } });
			assert.equal(settingsStore.readSettings()?.opencodeAcp?.model, MUSE);
			assert.equal(settingsStore.readSettings()?.opencodeAcp?.enabled, true);
		} finally {
			if (previous) settingsStore.writeSettings(previous); else settingsStore.writeSettings({ version: 1 });
		}
	});
});

describe("attempt-10 probe hardening", () => {
	it("reset mid-flight does not break dedupe: exactly one newer spawn, later kicks join it", async (t) => {
		const { spawns } = fakeOpencode(t, { slowNewMs: 600 });
		const a = refreshOpenCodeAcpModels();
		for (let i = 0; i < 40 && spawns() < 1; i++) await new Promise((r) => setTimeout(r, 25));
		assert.equal(spawns(), 1);
		resetOpenCodeAcpModelsCache();
		const b = refreshOpenCodeAcpModels();
		await a; // old probe settles; its finally must not clear the newer slot
		const c = refreshOpenCodeAcpModels();
		assert.equal(c, b, "third kick joins the in-flight newer probe");
		const surface = await b;
		assert.equal(surface.available, true);
		assert.equal(spawns(), 2, "no duplicate spawn from the wiped dedupe slot");
	});

	it("probe spawn env is fully isolated under the session root and the root is removed", async (t) => {
		const { tmp, spawnEnv } = fakeOpencode(t);
		const serverAuth = path.join(tmp, "iso", "data", "opencode");
		fs.mkdirSync(serverAuth, { recursive: true });
		fs.writeFileSync(path.join(serverAuth, "auth.json"), "SENTINEL-AUTH");
		const surface = await refreshOpenCodeAcpModels();
		assert.equal(surface.available, true);
		const seen = spawnEnv() as Record<string, string | undefined>;
		assert.ok(seen, "env captured");
		const root = path.join(tmp, "sessions");
		for (const key of ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
			assert.ok(seen[key]?.startsWith(root), key + " isolated under session root, got " + seen[key]);
		}
		assert.equal(seen.OPENCODE_CONFIG_DIR, seen.XDG_CONFIG_HOME);
		assert.equal(seen.auth, "SENTINEL-AUTH", "probe sees server auth (0600 throwaway copy)");
		const leftovers = fs.readdirSync(root).filter((n) => n.startsWith("model-probe-"));
		assert.deepEqual(leftovers, [], "probe root removed after probe");
	});

	it("mode-set rejection fails the probe soft (never available) and the call was attempted", async (t) => {
		const { requests } = fakeOpencode(t, { rejectMode: true });
		const surface = await refreshOpenCodeAcpModels();
		assert.equal(surface.available, false);
		assert.deepEqual(surface.models, []);
		const modeCalls = requests().filter((r) => r.method === "session/set_config_option" && r.params?.configId === "mode" && r.params?.value === "lh-teacher");
		assert.equal(modeCalls.length, 1, "mode set attempted exactly once");
	});

	it("failed re-probe retains last-good as stale instead of overwriting with unavailable", async (t) => {
		const { tmp } = fakeOpencode(t);
		const ok = await refreshOpenCodeAcpModels();
		assert.equal(ok.available, true);
		// Break the binary: discovery now resolves a stub that exits immediately.
		const badBin = path.join(tmp, "bad-opencode");
		fs.writeFileSync(badBin, "#!/usr/bin/env node\nprocess.exit(3);\n", { mode: 0o755 });
		env.LH_OPENCODE_BIN = badBin;
		resetOpenCodeInstallationCache();
		const after = await refreshOpenCodeAcpModels();
		assert.equal(after.available, true, "last-good retained");
		assert.deepEqual(after.models.map((m) => m.id), [MUSE, PICKLE]);
		assert.equal(after.stale, true);
		const peeked = peekOpenCodeAcpModels(true);
		assert.equal(peeked.available, true);
		assert.equal(peeked.stale, true);
	});
});

describe("attempt-11 auth-seed resolution", () => {
	it("XDG unset: seeds from ~/.local/share/opencode (single-segment rule)", async (t) => {
		const { tmp, spawnEnv } = fakeOpencode(t);
		const home = path.join(tmp, "home");
		const authDir = path.join(home, ".local", "share", "opencode");
		fs.mkdirSync(authDir, { recursive: true });
		fs.writeFileSync(path.join(authDir, "auth.json"), "HOME-AUTH");
		fs.writeFileSync(path.join(authDir, "account.json"), "HOME-ACCOUNT");
		const prevHome = env.HOME;
		env.HOME = home;
		delete env.XDG_DATA_HOME;
		try {
			const surface = await refreshOpenCodeAcpModels();
			assert.equal(surface.available, true);
			const seen = spawnEnv() as Record<string, unknown>;
			assert.equal(seen.auth, "HOME-AUTH", "seeded from HOME fallback data home");
		} finally {
			if (prevHome === undefined) delete env.HOME; else env.HOME = prevHome;
		}
	});

	it("no auth anywhere: probe still runs isolated and soft", async (t) => {
		const { tmp, spawnEnv } = fakeOpencode(t);
		const home = path.join(tmp, "empty-home");
		fs.mkdirSync(home, { recursive: true });
		const prevHome = env.HOME;
		env.HOME = home;
		delete env.XDG_DATA_HOME;
		try {
			const surface = await refreshOpenCodeAcpModels();
			assert.equal(surface.available, true, "fake advertises regardless; seed absence is soft");
			const seen = spawnEnv() as Record<string, unknown>;
			assert.equal(seen.auth, null);
		} finally {
			if (prevHome === undefined) delete env.HOME; else env.HOME = prevHome;
		}
	});
});
