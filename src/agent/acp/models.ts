/**
 * Advertised-model surfacing for the ACP teaching picker.
 *
 * Source of truth (attempt 13): GET /api/model against the resolved
 * OpenCode service (service.ts: advanced override > discovery). No ACP
 * probe session, no spawned process, no DB writes anywhere — a plain
 * authenticated read with a stable LH-owned location directory
 * (location matters: a wrong directory returns an empty set). Entries
 * are tier-qualified join keys providerID/id, filtered to enabled,
 * non-deprecated chat models. Cost is deliberately null ("Unpriced"):
 * OpenCode owns billing and its catalog pricing is not LH's pi pricing
 * — showing $ figures from it would mislead (see NOTES.md).
 * Pin-time validation against the live ACP session advertisement
 * remains the authority (teacher-session fail-closed).
 *
 * Cache contract unchanged from the probe era: process-lifetime,
 * last-good served synchronously to the model catalog; stale/absent
 * triggers ONE deduped background fetch. Success TTL 5m, failure 30s;
 * a failed re-fetch retains last-good marked stale. Explicit
 * invalidation on the settings-panel recheck seam. Fail-soft: any
 * failure (incl. no resolved service) caches available=false; the pi
 * catalog is unaffected.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveOpenCodeService, type ResolveOpenCodeServiceInput, type OpenCodeServicePasswords } from "./service.ts";

export interface AdvertisedOpenCodeModel {
	/** Tier-qualified join key: providerID + "/" + id. */
	id: string;
	name?: string;
	providerId: string;
	contextWindow?: number | null;
	maxTokens?: number | null;
	image?: boolean;
}

export interface OpenCodeAcpModelSurface {
	models: AdvertisedOpenCodeModel[];
	available: boolean;
	defaultModel?: string;
	/** Why the surface is unavailable (attempt 19: inline error copy). */
	reason?: "auth" | "unreachable" | "http" | "empty" | "timeout";
	/** True when serving last-good past its TTL or after a failed re-fetch. */
	stale?: boolean;
	/** True while the first fetch is in flight and nothing is cached yet. */
	pending?: boolean;
}

const SUCCESS_TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 10_000;

interface CacheEntry extends OpenCodeAcpModelSurface {
	at: number;
	/** Last failed re-fetch time (last-good retained); suppresses re-kick briefly. */
	failAt?: number;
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
 *  stale/absent, kicks exactly one background fetch and serves the
 *  last-good meanwhile — catalog stays fast. A failed re-fetch never
 *  overwrites last-good: it is served marked stale. First-ever peek
 *  (nothing cached, fetch in flight) reports pending, distinct from a
 *  settled-unavailable fetch. */
export function peekOpenCodeAcpModels(enabled: boolean, input?: ResolveOpenCodeServiceInput, passwords?: OpenCodeServicePasswords): OpenCodeAcpModelSurface {
	if (!enabled) return EMPTY;
	if (!cache) {
		void refreshOpenCodeAcpModels(input, passwords);
		return inflight ? { ...EMPTY, pending: true } : EMPTY;
	}
	const stale = !fresh(cache) || (cache.failAt !== undefined && cache.failAt > cache.at);
	if (!fresh(cache) && !(cache.failAt !== undefined && Date.now() - cache.failAt < FAILURE_TTL_MS)) void refreshOpenCodeAcpModels(input, passwords);
	return stale ? { ...cache, stale: true } : cache;
}

/** Explicit fetch (deduped while in flight). Resolves the surface;
 *  never rejects. A failed fetch retains any last-good surface
 *  (marked stale) instead of overwriting it with unavailable. The
 *  dedupe slot is generation-tokened: a settling older fetch never
 *  clears a newer fetch's slot. */
export function refreshOpenCodeAcpModels(input?: ResolveOpenCodeServiceInput, passwords?: OpenCodeServicePasswords): Promise<OpenCodeAcpModelSurface> {
	if (inflight) return inflight;
	const gen = generation;
	const p: Promise<OpenCodeAcpModelSurface> = fetchSurface(input, passwords).then((surface) => {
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

/** Drop the cache (recheck / tests). An in-flight fetch from the
 *  previous generation still settles but its result is not retained. */
export function resetOpenCodeAcpModelsCache(): void {
	generation++;
	cache = undefined;
	inflight = undefined;
}

interface ApiModelRow {
	id?: unknown;
	modelID?: unknown;
	providerID?: unknown;
	name?: unknown;
	type?: unknown;
	status?: unknown;
	enabled?: unknown;
	cost?: unknown;
	limit?: { context?: unknown; output?: unknown } | null;
	capabilities?: { input?: unknown } | null;
}

function toAdvertised(row: ApiModelRow): AdvertisedOpenCodeModel | undefined {
	const id = typeof row.id === "string" ? row.id : typeof row.modelID === "string" ? row.modelID : undefined;
	const providerId = typeof row.providerID === "string" ? row.providerID : undefined;
	if (!id || !providerId) return undefined;
	if (row.enabled === false) return undefined;
	if (row.status === "deprecated") return undefined;
	if (typeof row.type === "string" && row.type !== "chat") return undefined;
	const input = Array.isArray(row.capabilities?.input) ? row.capabilities.input : [];
	return {
		id: providerId + "/" + id,
		...(typeof row.name === "string" && row.name ? { name: row.name } : {}),
		providerId,
		contextWindow: typeof row.limit?.context === "number" ? row.limit.context : null,
		maxTokens: typeof row.limit?.output === "number" ? row.limit.output : null,
		image: input.includes("image"),
	};
}

function parseDefaultModel(body: unknown): string | undefined {
	const candidates: unknown[] = [body, (body as { data?: unknown })?.data, (body as { default?: unknown })?.default, (body as { model?: unknown })?.model];
	for (const c of candidates) {
		if (c === null || typeof c !== "object") continue;
		const row = c as ApiModelRow & { providerId?: unknown };
		const id = typeof row.id === "string" ? row.id : typeof row.modelID === "string" ? row.modelID : undefined;
		const providerId = typeof row.providerID === "string" ? row.providerID : typeof row.providerId === "string" ? row.providerId : undefined;
		if (id && providerId) return providerId + "/" + id;
		if (id && !id.includes("/")) return id;
	}
	return undefined;
}

/** One-shot per-service health probe for the status summary (no cache):
 *  resolves the given entry as active and fetches its model list with a
 *  short cap. Fail-soft {available:false,count:0} on any error/timeout. */
export async function probeOpenCodeServiceModels(input: ResolveOpenCodeServiceInput, passwords?: OpenCodeServicePasswords, timeoutMs = 2500): Promise<{ available: boolean; count: number; reason?: OpenCodeAcpModelSurface["reason"] }> {
	try {
		const surface = await Promise.race([
			fetchSurface(input, passwords),
			new Promise<OpenCodeAcpModelSurface>((resolve) => setTimeout(() => resolve({ ...EMPTY, reason: "timeout" }), timeoutMs)),
		]);
		return { available: surface.available, count: surface.available ? surface.models.length : 0, ...(surface.reason ? { reason: surface.reason } : {}) };
	} catch {
		return { available: false, count: 0, reason: "unreachable" };
	}
}
async function fetchSurface(input?: ResolveOpenCodeServiceInput, passwords?: OpenCodeServicePasswords): Promise<OpenCodeAcpModelSurface> {
	const resolved = resolveOpenCodeService(input, passwords);
	if (!resolved) return EMPTY;
	// Attempt 18: no explicit location => send NO location param. The server
	// default is the user's real service instance; an invented scratch dir is a
	// location-scoped snapshot that answers EMPTY until it settles (live bug:
	// status probe 34 models, catalog 0). A configured location is honored
	// (contained per the attempt-14 policy) and only then created.
	const location = resolved.locationDirectory;
	if (location) { try { fs.mkdirSync(location, { recursive: true }); } catch { /* location may be a declared existing dir */ } }
	const timeoutMs = resolved.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const headers: Record<string, string> = { Accept: "application/json" };
	if (resolved.password) headers.Authorization = "Basic " + Buffer.from(resolved.username + ":" + resolved.password).toString("base64");
	const withLocation = (suffix: string) => {
		const url = new URL(resolved.baseUrl + suffix);
		if (location) url.searchParams.set("location[directory]", location);
		return url.toString();
	};
	try {
		const res = await fetch(withLocation("/api/model"), { headers, signal: AbortSignal.timeout(timeoutMs) });
		if (!res.ok) return { ...EMPTY, reason: res.status === 401 || res.status === 403 ? "auth" : "http" };
		const body = await res.json().catch(() => null) as { data?: ApiModelRow[] } | null;
		const rows = Array.isArray(body?.data) ? body.data : [];
		const models = rows.map(toAdvertised).filter((m): m is AdvertisedOpenCodeModel => m !== undefined);
		if (!models.length) return { ...EMPTY, reason: "empty" };
		let defaultModel: string | undefined;
		try {
			const dres = await fetch(withLocation("/api/model/default"), { headers, signal: AbortSignal.timeout(timeoutMs) });
			if (dres.ok) defaultModel = parseDefaultModel(await dres.json().catch(() => null));
		} catch { /* default is enrichment only */ }
		return { models, available: true, ...(defaultModel ? { defaultModel } : {}) };
	} catch (e) {
		const name = (e as { name?: string })?.name;
		return { ...EMPTY, reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "unreachable" };
	}
}

