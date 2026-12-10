/**
 * Advertised-model surfacing for the ACP teaching picker.
 *
 * Source of truth: a brief throwaway ACP probe session (initialize ->
 * session/new at a scratch cwd under the ACP session root -> read the
 * model configOption, waiting for the async advertisement like the pin
 * path does). No teaching turn, no pose bridge, no transcript state.
 *
 * Cache: process-lifetime, last-good served synchronously to the model
 * catalog (which must stay fast); a stale/absent cache triggers ONE
 * deduped background probe. Success TTL 5m, failure TTL 30s (a broken
 * binary must not turn every catalog request into a spawn). Explicit
 * invalidation on the settings-panel recheck seam (binary refresh).
 * Fail-soft: any probe failure caches available=false with no models;
 * the pi catalog and teaching turns (OpenCode default) are unaffected.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AcpClient } from "./acp-client.ts";
import { getOpenCodeInstallation } from "./binary.ts";
import { RESTRICTED_AGENT_MD } from "./instructions.ts";
import { sessionRoot } from "./teacher-session.ts";

export interface AdvertisedOpenCodeModel {
	id: string;
	name?: string;
}

export interface OpenCodeAcpModelSurface {
	models: AdvertisedOpenCodeModel[];
	available: boolean;
	defaultModel?: string;
	/** True when serving last-good past its TTL or after a failed re-probe. */
	stale?: boolean;
	/** True while the first probe is in flight and nothing is cached yet. */
	pending?: boolean;
}

const SUCCESS_TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 10_000;
const ADVERTISE_WAIT_MS = 5_000;

interface CacheEntry extends OpenCodeAcpModelSurface {
	at: number;
	/** Last failed re-probe time (last-good retained); suppresses re-kick briefly. */
	failAt?: number;
}

let cache: CacheEntry | undefined;
let inflight: Promise<OpenCodeAcpModelSurface> | undefined;
let generation = 0;

// Best-effort probe cleanup if the host process exits mid-probe: sync
// close + scratch removal (the normal path already does both in finally).
const activeProbeDirs = new Set<string>();
const activeProbeClients = new Set<AcpClient>();
let exitHookRegistered = false;
function trackProbe(client: AcpClient | undefined, dir: string): void {
	if (client) activeProbeClients.add(client);
	activeProbeDirs.add(dir);
	if (!exitHookRegistered) {
		exitHookRegistered = true;
		process.once("exit", () => {
			for (const c of activeProbeClients) { try { c.close(true); } catch { /* gone */ } }
			for (const d of activeProbeDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
		});
	}
}
function untrackProbe(client: AcpClient | undefined, dir: string): void {
	if (client) activeProbeClients.delete(client);
	activeProbeDirs.delete(dir);
}

const EMPTY: OpenCodeAcpModelSurface = { models: [], available: false };

function fresh(entry: CacheEntry | undefined): boolean {
	if (!entry) return false;
	return Date.now() - entry.at < (entry.available ? SUCCESS_TTL_MS : FAILURE_TTL_MS);
}

/** Synchronous last-good surface for the catalog route. When enabled and
 *  stale/absent, kicks exactly one background probe and serves the
 *  last-good meanwhile — catalog stays fast. A failed re-probe never
 *  overwrites last-good: it is served marked stale. First-ever peek
 *  (nothing cached, probe in flight) reports pending, distinct from a
 *  settled-unavailable probe. */
export function peekOpenCodeAcpModels(enabled: boolean): OpenCodeAcpModelSurface {
	if (!enabled) return EMPTY;
	if (!cache) {
		void refreshOpenCodeAcpModels();
		return inflight ? { ...EMPTY, pending: true } : EMPTY;
	}
	const stale = !fresh(cache) || (cache.failAt !== undefined && cache.failAt > cache.at);
	if (!fresh(cache) && !(cache.failAt !== undefined && Date.now() - cache.failAt < FAILURE_TTL_MS)) void refreshOpenCodeAcpModels();
	return stale ? { ...cache, stale: true } : cache;
}

/** Explicit probe (deduped while in flight). Resolves the surface; never
 *  rejects. A failed probe retains any last-good surface (marked stale)
 *  instead of overwriting it with unavailable. The dedupe slot is
 *  generation-tokened: a settling older probe never clears a newer
 *  probe's slot (reset mid-flight must not cause duplicate spawns). */
export function refreshOpenCodeAcpModels(): Promise<OpenCodeAcpModelSurface> {
	if (inflight) return inflight;
	const gen = generation;
	const p: Promise<OpenCodeAcpModelSurface> = probe().then((surface) => {
		if (gen !== generation) return surface;
		if (surface.available) { cache = { ...surface, at: Date.now() }; return surface; }
		if (cache?.available) { cache = { ...cache, failAt: Date.now() }; return { ...cache, stale: true }; }
		cache = { ...EMPTY, at: Date.now() };
		return EMPTY;
	}).catch(() => {
		if (gen === generation) {
			if (cache?.available) { cache = { ...cache, failAt: Date.now() }; return { ...cache, stale: true }; }
			cache = { ...EMPTY, at: Date.now() };
		}
		return EMPTY;
	}).finally(() => { if (inflight === p) inflight = undefined; });
	inflight = p;
	return p;
}

/** Drop the cache (binary recheck / tests). An in-flight probe from the
 *  previous generation still settles but its result is not retained
 *  beyond the normal TTL path — callers re-probe on next peek. */
export function resetOpenCodeAcpModelsCache(): void {
	generation++;
	cache = undefined;
	inflight = undefined;
}

/** Seed the probe data home with the server's own OpenCode auth (0600,
 *  throwaway, deleted with the probe root). Measured live: without auth
 *  the advertised set is degraded (muse-ember missing unauthenticated),
 *  while teaching sessions run with the server env's full data home —
 *  the probe mirrors that auth boundary without ever writing the
 *  server's DB. Nothing is logged; absence is fine (fail-soft). */
function seedProbeAuth(dir: string): void {
	// Single resolution rule mirroring opencode itself: XDG_DATA_HOME
	// (unset/blank included) else ~/.local/share — then /opencode/<file>.
	// Never double the opencode segment (the unset-XDG default path).
	const xdg = process.env.XDG_DATA_HOME?.trim();
	const serverData = xdg ? xdg : path.join(os.homedir(), ".local", "share");
	for (const name of ["auth.json", "account.json"]) {
		const src = path.join(serverData, "opencode", name);
		try {
			fs.mkdirSync(path.join(dir, "data", "opencode"), { recursive: true, mode: 0o700 });
			fs.copyFileSync(src, path.join(dir, "data", "opencode", name));
			fs.chmodSync(path.join(dir, "data", "opencode", name), 0o600);
		} catch { /* no auth to seed — advertisement proceeds unauthenticated */ }
	}
}
async function probe(): Promise<OpenCodeAcpModelSurface> {
	const installation = await getOpenCodeInstallation();
	if (!installation.binary || installation.status.state !== "meets-minimum") return EMPTY;
	fs.mkdirSync(sessionRoot(), { recursive: true });
	const dir = fs.mkdtempSync(path.join(sessionRoot(), "model-probe-"));
	let client: AcpClient | undefined;
	try {
		for (const sub of ["config", "data", "state", "cache"]) fs.mkdirSync(path.join(dir, sub), { recursive: true, mode: 0o700 });
		// Mirror a teaching session's agent: advertisement differs by agent
		// (the default agent does not advertise every teaching model).
		fs.mkdirSync(path.join(dir, ".opencode", "agents"), { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(dir, ".opencode", "agents", "lh-teacher.md"), RESTRICTED_AGENT_MD, { mode: 0o600 });
		seedProbeAuth(dir);
		trackProbe(undefined, dir);
		client = new AcpClient({
			command: installation.binary,
			cwd: dir,
			// Full DB isolation: the probe writes a session row wherever the
			// data home points — never the user's live OpenCode DB. Extras
			// spread after the allowlist in acpChildEnv and win. No auth is
			// seeded 0600 from the server data home (see seedProbeAuth).
			env: {
				OPENCODE_CONFIG_DIR: path.join(dir, "config"),
				XDG_CONFIG_HOME: path.join(dir, "config"),
				XDG_DATA_HOME: path.join(dir, "data"),
				XDG_STATE_HOME: path.join(dir, "state"),
				XDG_CACHE_HOME: path.join(dir, "cache"),
			},
		});
		trackProbe(client, dir);
		await client.initialize(PROBE_TIMEOUT_MS);
		const created = await client.newSession({ cwd: dir, mcpServers: [] }, PROBE_TIMEOUT_MS);
		const sessionId = String(created.sessionId ?? "");
		if (!sessionId) return EMPTY;
		// Mode-set failure = probe failure: without the lh-teacher agent the
		// advertised set is the default agent's (incomplete) — never
		// serve it as available. Throws into the fail-soft catch below.
		await client.setConfigOption(sessionId, "mode", "lh-teacher", PROBE_TIMEOUT_MS);
		const option = await client.waitForConfigOption(
			sessionId,
			"model",
			(o) => Array.isArray(o.options) && o.options.length > 0,
			ADVERTISE_WAIT_MS,
	);
		if (!option?.options?.length) return EMPTY;
		const models: AdvertisedOpenCodeModel[] = [];
		for (const o of option.options) {
			if (typeof o.value !== "string" || !o.value) continue;
			models.push({ id: o.value, ...(typeof o.name === "string" && o.name ? { name: o.name } : {}) });
		}
		if (!models.length) return EMPTY;
		return {
			models,
			available: true,
			...(typeof option.currentValue === "string" && option.currentValue ? { defaultModel: option.currentValue } : {}),
		};
	} catch {
		return EMPTY;
	} finally {
		untrackProbe(client, dir);
		try { client?.close(true); } catch { /* already gone */ }
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
	}
}
