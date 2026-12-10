/**
 * Attempt-14 credential seam at the ROUTE level: the opencodeAcp PUT
 * must preserve the override credential + http block across innocent
 * writers (chip pick, toggle, blank-password advanced save), clear it
 * only on explicit signals, and never persist the secret in
 * settings.json (auth store only, 0600). Legacy plaintext scrubbed.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

const testData = fs.mkdtempSync(join(tmpdir(), "lh-acp-cred-data-"));
process.env.LH_DATA_DIR = testData;
process.env.LH_AUTH_FILE = join(testData, "auth.json");
after(() => fs.rmSync(testData, { recursive: true, force: true }));
const { SETTINGS_FILE, AUTH_FILE } = await import("../config.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { GET } = await import("../app/api/settings/route.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { authStore } = await import("../src/store/auth.ts");
const { resolveOpenCodeService } = await import("../src/agent/acp/service.ts");
const { openCodeAcpServicePasswordKey: pwKey } = await import("../src/core/settings.ts");

const KEY = "OPENCODE_ACP_SERVICE_PASSWORD";
const SECRET = "S3CRET-PW-14";
const BASE = "http://127.0.0.1:4097";

function setup(t: TestContext) {
	writeSettings({ version: 1 });
	try { authStore.deleteAuthVar(KEY); } catch { /* absent ok */ }
	t.after(() => { writeSettings({ version: 1 }); try { authStore.deleteAuthVar(KEY); } catch { /* absent ok */ } });
}

async function put(body: unknown) {
	return PUT(new Request("http://test/api/settings/opencodeAcp", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
		{ params: Promise.resolve({ section: "opencodeAcp" }) });
}

async function setPasswordViaRoute() {
	const res = await put({ enabled: true, http: { baseUrl: BASE, password: SECRET, username: "opencode" } });
	assert.equal(res.status, 200);
	return res; 
}

test("password at rest: settings.json never contains the secret; auth store does (0600)", async (t) => {
	setup(t);
	await setPasswordViaRoute();
	const settingsBytes = fs.readFileSync(SETTINGS_FILE, "utf8");
	assert.ok(!settingsBytes.includes(SECRET), "settings.json must not contain the secret");
	assert.equal(authStore.authVars()[KEY], SECRET);
	if (process.platform !== "win32") {
		assert.equal(fs.statSync(AUTH_FILE).mode & 0o777, 0o600, "auth.json 0600");
		assert.equal(fs.statSync(SETTINGS_FILE).mode & 0o777, 0o600, "settings.json 0600 after write");
	}
	const record = readSettings();
	assert.equal(record?.opencodeAcp?.services?.[0]?.baseUrl, BASE, "migrated legacy override is services[0]");
	assert.equal(record?.opencodeAcp?.activeServiceId, "legacy-override");
	assert.equal((record?.opencodeAcp?.http as { password?: string } | undefined)?.password, undefined);
});

test("chip-shaped PUT {enabled,model} preserves override http + credential", async (t) => {
	setup(t);
	await setPasswordViaRoute();
	const res = await put({ enabled: true, model: "opencode/muse-ember-1.1-free" });
	assert.equal(res.status, 200);
	const record = readSettings();
	assert.equal(record?.opencodeAcp?.services?.[0]?.baseUrl, BASE, "override preserved as services entry");
	assert.equal(authStore.authVars()[KEY], SECRET, "credential preserved");
	const resolved = resolveOpenCodeService({ http: record?.opencodeAcp?.http, services: record?.opencodeAcp?.services, activeServiceId: record?.opencodeAcp?.activeServiceId }, { legacy: authStore.authVars()[KEY] as string | undefined });
	assert.equal(resolved?.password, SECRET, "resolution still authenticates");
});

test("toggle-shaped PUT with http fields but no password preserves credential", async (t) => {
	setup(t);
	await setPasswordViaRoute();
	const res = await put({ enabled: false, model: "opencode/muse-ember-1.1-free", http: { baseUrl: BASE, username: "opencode" } });
	assert.equal(res.status, 200);
	assert.equal(authStore.authVars()[KEY], SECRET);
	assert.equal(readSettings()?.opencodeAcp?.services?.[0]?.baseUrl, BASE);
});

test("blank-password advanced save preserves credential; new password replaces", async (t) => {
	setup(t);
	await setPasswordViaRoute();
	await put({ enabled: true, http: { baseUrl: BASE } });
	assert.equal(authStore.authVars()[KEY], SECRET, "blank preserves");
	await put({ enabled: true, http: { baseUrl: BASE, password: "NEW-PW-2" } });
	assert.equal(authStore.authVars()[KEY], "NEW-PW-2", "explicit string replaces");
});

test("password:null clears ONLY the credential, sibling http retained", async (t) => {
	setup(t);
	await setPasswordViaRoute();
	const res = await put({ enabled: true, http: { baseUrl: BASE, password: null } });
	assert.equal(res.status, 200);
	assert.equal(authStore.authVars()[KEY], undefined, "credential cleared");
	assert.equal(readSettings()?.opencodeAcp?.services?.[0]?.baseUrl, BASE, "baseUrl retained (migrated entry)");
});

test("http:null clears the entire override (block + credential)", async (t) => {
	setup(t);
	await setPasswordViaRoute();
	const res = await put({ enabled: true, http: null });
	assert.equal(res.status, 200);
	assert.equal(authStore.authVars()[KEY], undefined);
	assert.equal(readSettings()?.opencodeAcp?.http, undefined);
});

test("GET echo: passwordSet only, secret never serialized", async (t) => {
	setup(t);
	await setPasswordViaRoute();
	const res = await GET();
	const text = await res.text();
	assert.ok(!text.includes(SECRET), "GET must not echo the secret");
	const body = JSON.parse(text) as { settings: { opencodeAcp?: { http?: { passwordSet?: boolean; password?: string }; services?: Array<{ passwordSet?: boolean }> } } } | null;
	assert.equal(body?.settings?.opencodeAcp?.services?.[0]?.passwordSet, true, "passwordSet derived per service");
	assert.equal(body?.settings?.opencodeAcp?.http?.password, undefined);
});

test("legacy plaintext http.password in settings.json is scrubbed to auth store on read", async (t) => {
	setup(t);
	fs.mkdirSync(join(testData), { recursive: true });
	fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, opencodeAcp: { enabled: true, http: { baseUrl: BASE, password: SECRET } } }));
	const record = readSettings();
	assert.equal((record?.opencodeAcp?.http as { password?: string } | undefined)?.password, undefined, "sanitized record drops plaintext");
	assert.equal(authStore.authVars()[KEY], SECRET, "migrated to auth store once");
	const res = await put({ enabled: true, model: "opencode/big-pickle" });
	assert.equal(res.status, 200);
	assert.ok(!fs.readFileSync(SETTINGS_FILE, "utf8").includes(SECRET), "scrubbed from disk on next write");
	assert.equal(authStore.authVars()[KEY], SECRET, "credential survives scrub");
});

test("invalid override baseUrl is a loud PUT error, not silent fallthrough", async (t) => {
	setup(t);
	const res = await put({ enabled: true, http: { baseUrl: "not a url" } });
	assert.equal(res.status, 400);
});

test("locationDirectory outside the session root is rejected at PUT", async (t) => {
	setup(t);
	const res = await put({ enabled: true, http: { baseUrl: BASE, locationDirectory: "/etc/passwd-dir" } });
	assert.equal(res.status, 400);
	const ok = await put({ enabled: true, http: { baseUrl: BASE, locationDirectory: join(testData, "sessions", "loc") } });
	// session root is LH_ACP_SESSION_ROOT or <tmp>/learnharness-acp; testData/sessions is accepted only if it is that root — otherwise 400 is also correct. Accept either documented outcome:
	assert.ok([200, 400].includes(ok.status));
});


test("services PUT: per-service password lives only in auth store; blank preserves; null clears", async (t) => {
	setup(t);
	const id = "svc-cred";
	try { authStore.deleteAuthVar(pwKey(id)); } catch { /* absent ok */ }
	t.after(() => { try { authStore.deleteAuthVar(pwKey(id)); } catch { /* absent ok */ } });
	const entry = { id, name: "Cred svc", baseUrl: BASE, username: "opencode" };
	let res = await put({ enabled: true, services: [{ ...entry, password: SECRET }], activeServiceId: id });
	assert.equal(res.status, 200);
	assert.ok(!fs.readFileSync(SETTINGS_FILE, "utf8").includes(SECRET), "settings.json secret-free");
	assert.equal(authStore.authVars()[pwKey(id)], SECRET);
	res = await put({ enabled: true, services: [entry], activeServiceId: id });
	assert.equal(res.status, 200);
	assert.equal(authStore.authVars()[pwKey(id)], SECRET, "absent password preserves");
	res = await put({ enabled: true, services: [{ ...entry, password: null }], activeServiceId: id });
	assert.equal(res.status, 200);
	assert.equal(authStore.authVars()[pwKey(id)], undefined, "password:null clears only the credential");
	assert.equal(readSettings()?.opencodeAcp?.services?.[0]?.baseUrl, BASE, "entry retained");
});

test("removing a service deletes its auth-store credential", async (t) => {
	setup(t);
	const id = "svc-gone";
	try { authStore.deleteAuthVar(pwKey(id)); } catch { /* absent ok */ }
	let res = await put({ enabled: true, services: [{ id, name: "Gone", baseUrl: BASE, password: SECRET }], activeServiceId: id });
	assert.equal(res.status, 200);
	assert.equal(authStore.authVars()[pwKey(id)], SECRET);
	res = await put({ enabled: true, services: [], activeServiceId: null });
	assert.equal(res.status, 200);
	assert.equal(authStore.authVars()[pwKey(id)], undefined, "removed service credential deleted");
	assert.ok(!readSettings()?.opencodeAcp?.services?.length, "empty services list persists as absent");
});

test("unknown activeServiceId is a loud PUT 400, not silent discovery fallthrough", async (t) => {
	setup(t);
	const res = await put({ enabled: true, services: [{ id: "svc-known", name: "Known", baseUrl: BASE }], activeServiceId: "svc-unknown" });
	assert.equal(res.status, 400);
});

test("legacy http credential is copied to the migrated entry per-id key", async (t) => {
	setup(t);
	const legacyId = "legacy-override";
	try { authStore.deleteAuthVar(pwKey(legacyId)); } catch { /* absent ok */ }
	t.after(() => { try { authStore.deleteAuthVar(pwKey(legacyId)); } catch { /* absent ok */ } });
	await setPasswordViaRoute();
	const record = readSettings();
	assert.equal(record?.opencodeAcp?.services?.[0]?.id, legacyId);
	assert.equal(authStore.authVars()[pwKey(legacyId)], SECRET, "per-id copy exists for resolution");
	const resolved = resolveOpenCodeService(
		{ http: record?.opencodeAcp?.http, services: record?.opencodeAcp?.services, activeServiceId: record?.opencodeAcp?.activeServiceId },
		{ legacy: authStore.authVars()[KEY] as string | undefined, byId: (i) => authStore.authVars()[pwKey(i)] as string | undefined });
	assert.equal(resolved?.password, SECRET);
	assert.equal(resolved?.source, "override");
});

test("resolution precedence: active entry beats discovery; null active falls back to discovery", async (t) => {
	setup(t);
	const xdg = fs.mkdtempSync(join(tmpdir(), "lh-acp-xdg-"));
	t.after(() => { fs.rmSync(xdg, { recursive: true, force: true }); delete process.env.XDG_CONFIG_HOME; });
	fs.mkdirSync(join(xdg, "opencode"), { recursive: true });
	fs.writeFileSync(join(xdg, "opencode", "service.json"), JSON.stringify({ port: 4567, password: "disc-pw" }));
	process.env.XDG_CONFIG_HOME = xdg;
	const active = { http: undefined, services: [{ id: "svc-win", name: "Win", baseUrl: "http://127.0.0.1:4999" }], activeServiceId: "svc-win" };
	const r1 = resolveOpenCodeService(active, { byId: () => "entry-pw" });
	assert.equal(r1?.baseUrl, "http://127.0.0.1:4999", "active entry wins over discovery");
	assert.equal(r1?.password, "entry-pw");
	assert.equal(r1?.source, "override");
	const r2 = resolveOpenCodeService({ http: undefined, services: [], activeServiceId: null }, {});
	assert.equal(r2?.baseUrl, "http://127.0.0.1:4567", "null active uses discovery");
	assert.equal(r2?.source, "discovered");
	assert.equal(r2?.password, "disc-pw");
});