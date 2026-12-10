/**
 * Attempt-13 picker source: GET /api/model against the resolved OpenCode
 * service (no ACP probe session). Fake HTTP server with request counters;
 * settlement, auth, location, mapping, cache/TTL/stale semantics,
 * discovery + override resolution, pin precedence, settings round-trip.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";

const env = process.env as Record<string, string | undefined>;
const saved = {
	data: env.LH_DATA_DIR, root: env.LH_ACP_SESSION_ROOT, driver: env.LH_TEACH_DRIVER,
	xdgConfig: env.XDG_CONFIG_HOME, home: env.HOME, pinn: env.LH_ACP_MODEL,
};

const MUSE = "opencode/muse-ember-1.1-free";
const PICKLE = "opencode/big-pickle";
const PW = "testpw-13";

interface FakeApi {
	baseUrl: string;
	modelRequests: number;
	defaultRequests: number;
	authSeen: string | null;
	locationSeen: string | null;
	setRows: (rows: unknown[]) => void;
	setStatus: (n: number) => void;
	setDelayMs: (n: number) => void;
	/** Emulate the live service's location-scoped snapshot: when true, a
	 *  request WITH a location param answers an empty (unsettled) list. */
	setLocationSensitive: (b: boolean) => void;
	close: () => Promise<void>;
}

async function startFakeApi(t: TestContext): Promise<FakeApi> {
	let rows: unknown[] = [];
	let status = 200;
	let delayMs = 0;
	let locationSensitive = false;
	const api: FakeApi = {
		baseUrl: "", modelRequests: 0, defaultRequests: 0, authSeen: null, locationSeen: null,
		setRows: (r) => { rows = r; },
		setStatus: (n) => { status = n; },
		setDelayMs: (n) => { delayMs = n; },
		setLocationSensitive: (b) => { locationSensitive = b; },
		close: async () => {},
	};
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (url.pathname === "/api/model/default") {
			api.defaultRequests++;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ id: "muse-ember-1.1-free", providerID: "opencode" }));
			return;
		}
		if (url.pathname !== "/api/model") { res.writeHead(404); res.end("{}"); return; }
		api.modelRequests++;
		api.authSeen = req.headers.authorization ?? null;
		api.locationSeen = url.searchParams.get("location[directory]");
		const effectiveRows = locationSensitive && api.locationSeen !== null ? [] : rows;
		const respond = () => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify({ location: { directory: api.locationSeen }, data: effectiveRows })); };
		if (delayMs > 0) setTimeout(respond, delayMs); else respond();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	api.baseUrl = "http://127.0.0.1:" + port;
	api.close = async () => new Promise<void>((resolve) => server.close(() => resolve()));
	t.after(async () => { await api.close(); });
	return api;
}

function row(id: string, providerID: string, extra: Record<string, unknown> = {}) {
	return {
		id, modelID: id, providerID, name: id, type: "chat", status: "active", enabled: true,
		cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
		limit: { context: 1048576, output: 65536 },
		capabilities: { input: ["text", "image"] },
		...extra,
	};
}

function setupEnv(t: TestContext, opts: { registryPort?: number } = {}) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-acp-models-api-"));
	const lhData = path.join(tmp, "lh-data");
	fs.mkdirSync(lhData, { recursive: true });
	const xdgConfig = path.join(tmp, "xdg-config");
	fs.mkdirSync(path.join(xdgConfig, "opencode"), { recursive: true });
	if (opts.registryPort) fs.writeFileSync(path.join(xdgConfig, "opencode", "service.json"), JSON.stringify({ port: opts.registryPort, password: PW }));
	env.LH_DATA_DIR = lhData;
	env.LH_ACP_SESSION_ROOT = path.join(tmp, "sessions");
	env.XDG_CONFIG_HOME = xdgConfig;
	delete env.LH_ACP_MODEL;
	t.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
	return { tmp, lhData, xdgConfig };
}

function restoreEnv(key: string, value: string | undefined) {
	if (value === undefined) delete env[key]; else env[key] = value;
}

beforeEach(() => { env.LH_TEACH_DRIVER = "acp"; });

afterEach(() => {
	restoreEnv("LH_DATA_DIR", saved.data); restoreEnv("LH_ACP_SESSION_ROOT", saved.root);
	restoreEnv("LH_TEACH_DRIVER", saved.driver); restoreEnv("XDG_CONFIG_HOME", saved.xdgConfig);
	restoreEnv("HOME", saved.home); restoreEnv("LH_ACP_MODEL", saved.pinn);
});

describe("picker source = GET /api/model", () => {
	it("maps settled snapshot: join keys, filters, limits, modalities, default", async (t) => {
		const api = await startFakeApi(t);
		setupEnv(t);
		const { settingsStore } = await import("../src/store/settings.ts");
		const { refreshOpenCodeAcpModels, resetOpenCodeAcpModelsCache } = await import("../src/agent/acp/models.ts");
		settingsStore.writeSettings({ version: 1, opencodeAcp: { enabled: true, http: { baseUrl: api.baseUrl } } });
		api.setRows([
			row("muse-ember-1.1-free", "opencode"),
			row("muse-ember-1.1-free", "opencode-go"),
			row("old-model", "opencode", { status: "deprecated" }),
			row("off-model", "opencode", { enabled: false }),
			row("embed", "opencode", { type: "embedding" }),
			row("text-only", "openai", { capabilities: { input: ["text"] }, limit: { context: 200000, output: 8192 } }),
		]);
		resetOpenCodeAcpModelsCache();
		const surface = await refreshOpenCodeAcpModels({ http: { baseUrl: api.baseUrl, password: PW } });
		assert.equal(surface.available, true);
		assert.deepEqual(surface.models.map((m) => m.id), [MUSE, "opencode-go/muse-ember-1.1-free", "openai/text-only"]);
		const muse = surface.models[0];
		assert.equal(muse?.providerId, "opencode");
		assert.equal(muse?.contextWindow, 1048576);
		assert.equal(muse?.image, true);
		assert.equal(surface.models[2]?.image, false);
		assert.equal(surface.defaultModel, MUSE);
		assert.equal(api.authSeen, "Basic " + Buffer.from("opencode:" + PW).toString("base64"));
		assert.equal(api.locationSeen, null, "no invented scratch location by default (attempt 18), got " + api.locationSeen);
	});

	it("cache: second peek/catalog within TTL does not re-request", async (t) => {
		const api = await startFakeApi(t);
		setupEnv(t);
		const { settingsStore } = await import("../src/store/settings.ts");
		const { peekOpenCodeAcpModels, refreshOpenCodeAcpModels, resetOpenCodeAcpModelsCache } = await import("../src/agent/acp/models.ts");
		const { modelCatalog } = await import("../src/server/model-catalog.ts");
		settingsStore.writeSettings({ version: 1, opencodeAcp: { enabled: true, http: { baseUrl: api.baseUrl } } });
		api.setRows([row("muse-ember-1.1-free", "opencode")]);
		resetOpenCodeAcpModelsCache();
		await refreshOpenCodeAcpModels({ http: { baseUrl: api.baseUrl, password: PW } });
		const after = api.modelRequests;
		const peeked = peekOpenCodeAcpModels(true, { http: { baseUrl: api.baseUrl, password: PW } });
		assert.equal(peeked.available, true);
		const catalog = modelCatalog();
		assert.equal(api.modelRequests, after, "no re-request within TTL");
		const entry = catalog.teachingDriverModels?.models.find((m) => m.id === MUSE);
		assert.equal(entry?.provider, "opencode");
		assert.equal(entry?.cost, null, "cost deliberately null (Unpriced)");
		assert.deepEqual(entry?.input, ["text", "image"]);
		assert.equal(entry?.contextWindow, 1048576);
	});

	it("settlement: empty snapshot is unavailable, then recovers", async (t) => {
		const api = await startFakeApi(t);
		setupEnv(t);
		const { settingsStore } = await import("../src/store/settings.ts");
		const { refreshOpenCodeAcpModels, resetOpenCodeAcpModelsCache } = await import("../src/agent/acp/models.ts");
		settingsStore.writeSettings({ version: 1, opencodeAcp: { enabled: true, http: { baseUrl: api.baseUrl } } });
		api.setRows([]);
		resetOpenCodeAcpModelsCache();
		const first = await refreshOpenCodeAcpModels({ http: { baseUrl: api.baseUrl, password: PW } });
		assert.equal(first.available, false);
		api.setRows([row("muse-ember-1.1-free", "opencode")]);
		resetOpenCodeAcpModelsCache();
		const second = await refreshOpenCodeAcpModels({ http: { baseUrl: api.baseUrl, password: PW } });
		assert.equal(second.available, true);
	});

	it("failed re-fetch retains last-good as stale", async (t) => {
		const api = await startFakeApi(t);
		setupEnv(t);
		const { settingsStore } = await import("../src/store/settings.ts");
		const { peekOpenCodeAcpModels, refreshOpenCodeAcpModels, resetOpenCodeAcpModelsCache } = await import("../src/agent/acp/models.ts");
		settingsStore.writeSettings({ version: 1, opencodeAcp: { enabled: true, http: { baseUrl: api.baseUrl } } });
		api.setRows([row("muse-ember-1.1-free", "opencode")]);
		resetOpenCodeAcpModelsCache();
		const ok = await refreshOpenCodeAcpModels({ http: { baseUrl: api.baseUrl, password: PW } });
		assert.equal(ok.available, true);
		api.setStatus(503);
		const after = await refreshOpenCodeAcpModels({ http: { baseUrl: api.baseUrl, password: PW } });
		assert.equal(after.available, true, "last-good retained");
		assert.equal(after.stale, true);
		assert.deepEqual(after.models.map((m) => m.id), [MUSE]);
		const peeked = peekOpenCodeAcpModels(true, { http: { baseUrl: api.baseUrl, password: PW } });
		assert.equal(peeked.stale, true);
	});

	it("reset mid-flight: exactly one newer request, later kicks join it", async (t) => {
		const api = await startFakeApi(t);
		setupEnv(t);
		const { settingsStore } = await import("../src/store/settings.ts");
		const { refreshOpenCodeAcpModels, resetOpenCodeAcpModelsCache } = await import("../src/agent/acp/models.ts");
		settingsStore.writeSettings({ version: 1, opencodeAcp: { enabled: true, http: { baseUrl: api.baseUrl } } });
		api.setRows([row("muse-ember-1.1-free", "opencode")]);
		api.setDelayMs(600);
		resetOpenCodeAcpModelsCache();
		const a = refreshOpenCodeAcpModels({ http: { baseUrl: api.baseUrl, password: PW } });
		for (let i = 0; i < 40 && api.modelRequests < 1; i++) await new Promise((r) => setTimeout(r, 25));
		assert.equal(api.modelRequests, 1);
		resetOpenCodeAcpModelsCache();
		const b = refreshOpenCodeAcpModels({ http: { baseUrl: api.baseUrl, password: PW } });
		await a;
		const c = refreshOpenCodeAcpModels({ http: { baseUrl: api.baseUrl, password: PW } });
		assert.equal(c, b, "third kick joins the in-flight newer fetch");
		const surface = await b;
		assert.equal(surface.available, true);
		assert.equal(api.modelRequests, 2, "no duplicate request from the wiped dedupe slot");
	});

	it("discovery: registry service.json resolves when no override set", async (t) => {
		const api = await startFakeApi(t);
		const port = Number(new URL(api.baseUrl).port);
		setupEnv(t, { registryPort: port });
		const { settingsStore } = await import("../src/store/settings.ts");
		const { refreshOpenCodeAcpModels, resetOpenCodeAcpModelsCache } = await import("../src/agent/acp/models.ts");
		settingsStore.writeSettings({ version: 1, opencodeAcp: { enabled: true } });
		api.setRows([row("muse-ember-1.1-free", "opencode")]);
		resetOpenCodeAcpModelsCache();
		const surface = await refreshOpenCodeAcpModels();
		assert.equal(surface.available, true);
		assert.equal(api.authSeen, "Basic " + Buffer.from("opencode:" + PW).toString("base64"));
	});

	it("none: no override and no registry -> unavailable, zero requests", async (t) => {
		const api = await startFakeApi(t);
		setupEnv(t);
		const { settingsStore } = await import("../src/store/settings.ts");
		const { refreshOpenCodeAcpModels, resetOpenCodeAcpModelsCache } = await import("../src/agent/acp/models.ts");
		settingsStore.writeSettings({ version: 1, opencodeAcp: { enabled: true } });
		resetOpenCodeAcpModelsCache();
		const surface = await refreshOpenCodeAcpModels();
		assert.equal(surface.available, false);
		assert.equal(api.modelRequests, 0);
	});
});

describe("pin resolution precedence env > settings > default (unchanged)", () => {
	it("env wins over the persisted UI pin; clearing both yields default", async (t) => {
		setupEnv(t);
		const { settingsStore } = await import("../src/store/settings.ts");
		const { acpEffectivePin } = await import("../src/server/teaching-driver-capability.ts");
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

describe("opencodeAcp settings body + round-trip (incl http override)", () => {
	it("parses enabled+model+http (trimmed), password null clears, bad shapes rejected", async () => {
		const { parseOpenCodeAcpSettingsBody } = await import("../src/server/settings-body.ts");
		assert.deepEqual(parseOpenCodeAcpSettingsBody({ enabled: true, model: "  " + MUSE + " ", http: { baseUrl: " http://127.0.0.1:4096 ", password: PW, username: "opencode" } }), { ok: true, settings: { enabled: true, model: MUSE, http: { baseUrl: "http://127.0.0.1:4096", password: PW, username: "opencode" } } });
		assert.equal(parseOpenCodeAcpSettingsBody({ http: { password: 42 } }).ok, false);
		assert.equal(parseOpenCodeAcpSettingsBody({ http: { timeoutMs: 5 } }).ok, false);
		const cleared = parseOpenCodeAcpSettingsBody({ http: { password: null } });
		assert.deepEqual(cleared.ok && cleared.settings.http, { password: null });
	});

	it("persisted pin + http override survive a store write/read round-trip", async (t) => {
		setupEnv(t);
		const { settingsStore } = await import("../src/store/settings.ts");
		const previous = settingsStore.readSettings();
		try {
			settingsStore.writeSettings({ version: 1, opencodeAcp: { enabled: true, model: MUSE, http: { baseUrl: "http://127.0.0.1:4096", password: PW } as never } });
			const read = settingsStore.readSettings();
			assert.equal(read?.opencodeAcp?.model, MUSE);
			assert.equal(read?.opencodeAcp?.services?.[0]?.baseUrl, "http://127.0.0.1:4096");
			const { authStore } = await import("../src/store/auth.ts");
			assert.equal(authStore.authVars()["OPENCODE_ACP_SERVICE_PASSWORD_LEGACY_OVERRIDE"], PW, "direct-store password migrated to auth store (per-id key, attempt-16 move)");
			assert.equal(authStore.authVars()["OPENCODE_ACP_SERVICE_PASSWORD"], undefined, "legacy key consumed by the move");
			assert.equal((read?.opencodeAcp?.http as { password?: string } | undefined)?.password, undefined);
		} finally {
			if (previous) settingsStore.writeSettings(previous); else settingsStore.writeSettings({ version: 1 });
		}
	});
});


describe("location semantics (attempt 18)", () => {
	it("default: no location param is sent and no scratch dir is created", async (t) => {
		const api = await startFakeApi(t);
		const { tmp } = setupEnv(t);
		const { refreshOpenCodeAcpModels, resetOpenCodeAcpModelsCache } = await import("../src/agent/acp/models.ts");
		api.setRows([row("muse-ember-1.1-free", "opencode")]);
		resetOpenCodeAcpModelsCache();
		await refreshOpenCodeAcpModels({ http: { baseUrl: api.baseUrl, password: PW } });
		assert.equal(api.locationSeen, null, "no location[directory] param by default, got " + api.locationSeen);
		assert.equal(fs.existsSync(path.join(tmp, "sessions", "model-location")), false, "scratch location dir never created");
	});

	it("explicit locationDirectory is sent as the location param", async (t) => {
		const api = await startFakeApi(t);
		const { tmp } = setupEnv(t);
		const { refreshOpenCodeAcpModels, resetOpenCodeAcpModelsCache } = await import("../src/agent/acp/models.ts");
		const loc = path.join(tmp, "sessions", "declared-loc");
		fs.mkdirSync(loc, { recursive: true });
		api.setRows([row("muse-ember-1.1-free", "opencode")]);
		resetOpenCodeAcpModelsCache();
		await refreshOpenCodeAcpModels({ services: [{ id: "svc-loc", name: "Loc", baseUrl: api.baseUrl, locationDirectory: loc }], activeServiceId: "svc-loc" });
		assert.equal(api.locationSeen, loc, "configured location is sent verbatim");
	});

	it("regression shape: a service that only answers the default location still yields models", async (t) => {
		const api = await startFakeApi(t);
		setupEnv(t);
		const { refreshOpenCodeAcpModels, resetOpenCodeAcpModelsCache } = await import("../src/agent/acp/models.ts");
		// The live desktop service answers location-scoped snapshots: a pinned
		// directory it has not settled returns an EMPTY list. Emulate that shape.
		api.setRows([row("muse-ember-1.1-free", "opencode")]);
		api.setLocationSensitive(true);
		resetOpenCodeAcpModelsCache();
		const surface = await refreshOpenCodeAcpModels({ http: { baseUrl: api.baseUrl, password: PW } });
		assert.equal(surface.available, true, "default request is not location-scoped, so it sees the settled list");
		assert.deepEqual(surface.models.map((m) => m.id), [MUSE]);
	});
});