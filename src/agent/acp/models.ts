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
}

const SUCCESS_TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 10_000;
const ADVERTISE_WAIT_MS = 5_000;

interface CacheEntry extends OpenCodeAcpModelSurface {
	at: number;
}

let cache: CacheEntry | undefined;
let inflight: Promise<OpenCodeAcpModelSurface> | undefined;
let generation = 0;

const EMPTY: OpenCodeAcpModelSurface = { models: [], available: false };

function fresh(entry: CacheEntry | undefined): boolean {
	if (!entry) return false;
	return Date.now() - entry.at < (entry.available ? SUCCESS_TTL_MS : FAILURE_TTL_MS);
}

/** Synchronous last-good surface for the catalog route. When enabled and
 *  stale/absent, kicks exactly one background probe and serves the
 *  last-good (or empty/unavailable) meanwhile — catalog stays fast. */
export function peekOpenCodeAcpModels(enabled: boolean): OpenCodeAcpModelSurface {
	if (!enabled) return EMPTY;
	if (!fresh(cache)) void refreshOpenCodeAcpModels();
	return cache ?? EMPTY;
}

/** Explicit probe (deduped while in flight). Resolves the surface; never
 *  rejects — failures cache as unavailable. */
export function refreshOpenCodeAcpModels(): Promise<OpenCodeAcpModelSurface> {
	const gen = generation;
	inflight ??= probe().then((surface) => {
		if (gen === generation) cache = { ...surface, at: Date.now() };
		return surface;
	}).catch(() => {
		if (gen === generation) cache = { ...EMPTY, at: Date.now() };
		return EMPTY;
	}).finally(() => { inflight = undefined; });
	return inflight;
}

/** Drop the cache (binary recheck / tests). An in-flight probe from the
 *  previous generation still settles but its result is not retained
 *  beyond the normal TTL path — callers re-probe on next peek. */
export function resetOpenCodeAcpModelsCache(): void {
	generation++;
	cache = undefined;
	inflight = undefined;
}

async function probe(): Promise<OpenCodeAcpModelSurface> {
	const installation = await getOpenCodeInstallation();
	if (!installation.binary || installation.status.state !== "meets-minimum") return EMPTY;
	fs.mkdirSync(sessionRoot(), { recursive: true });
	const dir = fs.mkdtempSync(path.join(sessionRoot(), "model-probe-"));
	let client: AcpClient | undefined;
	try {
		fs.mkdirSync(path.join(dir, "config"), { recursive: true, mode: 0o700 });
		// Mirror a teaching session's agent: advertisement differs by agent
		// (the default agent does not advertise every teaching model).
		fs.mkdirSync(path.join(dir, ".opencode", "agents"), { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(dir, ".opencode", "agents", "lh-teacher.md"), RESTRICTED_AGENT_MD, { mode: 0o600 });
		client = new AcpClient({
			command: installation.binary,
			cwd: dir,
			env: { OPENCODE_CONFIG_DIR: path.join(dir, "config") },
		});
		await client.initialize(PROBE_TIMEOUT_MS);
		const created = await client.newSession({ cwd: dir, mcpServers: [] }, PROBE_TIMEOUT_MS);
		const sessionId = String(created.sessionId ?? "");
		if (!sessionId) return EMPTY;
		await client.setConfigOption(sessionId, "mode", "lh-teacher", PROBE_TIMEOUT_MS).catch(() => {});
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
		try { client?.close(true); } catch { /* already gone */ }
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
	}
}
