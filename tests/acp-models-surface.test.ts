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

function fakeOpencode(t: TestContext, opts: { failStart?: boolean } = {}) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-acp-models-"));
	const bin = path.join(tmp, "bin");
	fs.mkdirSync(bin, { recursive: true });
	const countFile = path.join(tmp, "spawns");
	const script = [
		"#!/usr/bin/env node",
		"const fs = require('fs');",
		"if (process.argv.includes('--version')) { process.stdout.write('opencode v2.4.6' + String.fromCharCode(10)); process.exit(0); }",
		"fs.appendFileSync(" + JSON.stringify(countFile) + ", 'x' + String.fromCharCode(10));",
		...(opts.failStart ? ["process.exit(3);"] : []),
		"let buf = '';",
		"process.stdin.on('data', (d) => {",
		"  buf += d; let i;",
		"  while ((i = buf.indexOf(String.fromCharCode(10))) >= 0) {",
		"    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue;",
		"    let m; try { m = JSON.parse(line); } catch { continue; } if (m.id === undefined) continue;",
		"    let result = {};",
		"    if (m.method === 'session/new') {",
		"      result = { sessionId: 'ses_probe', configOptions: [{ id: 'mode', currentValue: 'build', options: [{ value: 'build' }] }] };",
		"      setTimeout(() => { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_probe', update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', currentValue: 'opencode/big-pickle', options: [{ value: 'opencode/muse-ember-1.1-free', name: 'Muse Ember' }, { value: 'opencode/big-pickle' }] }] } } }) + String.fromCharCode(10)); }, 120);",
		"    }",
		"    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + String.fromCharCode(10));",
		"  }",
		"});",
		"process.stdin.on('end', () => process.exit(0));",
	].join(String.fromCharCode(10));
	const binPath = path.join(bin, "opencode");
	fs.writeFileSync(binPath, script, { mode: 0o755 });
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
	return { tmp, spawns };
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
