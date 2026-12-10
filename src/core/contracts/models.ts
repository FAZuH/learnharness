/**
 * Model-catalog contracts (model-control wave, 2026-09-12) — the client-safe
 * shapes of GET /api/models and PUT /api/chats/[id]/settings responses.
 * Pure types; the server projection lives in src/server/model-catalog.ts
 * (which OWNS these shapes — the contract is defined here only so client
 * components never import from the server band).
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { BackgroundModelRole, ModelSlotName, ModelSlot } from "../settings.ts";

/** One picker row: everything the UI shows about a model, projected from
 *  pi-ai's catalog. Costs are USD per 1M tokens (the same catalog, the same
 *  units as Pi's server-side pricing calculator). */
export interface ModelCatalogEntry {
	id: string;
	name: string;
	provider: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	/** Thinking levels accepted by this model, as reported by the host catalog. */
	supportedLevels: ThinkingLevel[];
	/** Null when LearnHarness cannot estimate prices for this connection. */
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
	/** Null for native CLI aliases whose effective limits are session-specific. */
	contextWindow: number | null;
	maxTokens: number | null;
}

/** Conversation default resolved from the strong slot, used for new sessions
 * and as fallback for sessions without their own choices. An omitted thinking
 * level is selected from the host's supported-level preference at engine build. */
export interface CatalogDefaults {
	model: { provider: string; id: string };
	thinkingLevel?: ThinkingLevel;
}

/** Resolved model choice per background role: role override, then its assigned
 * tier slot. Null means no model is configured and work requiring that role
 * is unavailable; there is no implicit factory model fallback. */
export type RolePins = Record<
	BackgroundModelRole,
	{ model: { provider: string; id: string }; thinkingLevel?: ThinkingLevel } | null
>;

/** Resolved model choice for each slot tier. Null means that tier has no model;
 * configured entries include optional thinking and cache-retention preferences. */
export type SlotPins = Record<ModelSlotName, (ModelSlot & { model: { provider: string; id: string } }) | null>;

/** GET /api/models response. */
export interface ModelCatalogResponse {
	models: ModelCatalogEntry[];
	/** Strong-slot conversation default, or null when no default model is
	 * configured. A session's explicit model choice resolves separately. */
	defaults: CatalogDefaults | null;
	/** Resolved background-role models, using the same resolution as execution.
	 * Each unconfigured role is null. */
	rolePins: RolePins;
	/** Resolved strong/cheap/vision slot choices, null for each unset tier.
	 * Per-role overrides are represented in rolePins, not in these slot values. */
	slots: SlotPins;
	/** Provider/connection rows with availability flags, including disconnected
	 * providers where exposed by the host. This is not a guarantee that each
	 * provider has currently selectable models; inspect models and keyPresent. */
	providers: CatalogProvider[];
	/** The configured teaching driver (opt-in via setting/env; pi unless ACP is enabled). ACP teaching runs on OpenCode,
	 * which owns model and billing, so the composer drops LH model/key setup
	 * gates for those sends. Optional: a payload without it keeps the gate. */
	teachingDriver?: "acp" | "pi";
	/** ACP-only: OpenCode-advertised teaching models + pin state for the picker. Absent unless the configured driver is ACP. */
	teachingDriverModels?: TeachingDriverModels;
}

/** OpenCode-advertised models for ACP teaching + the effective pin state.
 *  Present only when the configured teaching driver is ACP; absent keeps
 *  pi surfaces untouched. Entries reuse ModelCatalogEntry (provider
 *  "opencode", cost null — OpenCode owns billing; the picker reads
 *  "Unpriced", never a fake $0). available=false means the probe could
 *  not obtain an advertised set (no binary, spawn failure, or no model
 *  option) — the pi catalog is unaffected. Unpinned turns then run on
 *  OpenCode's default; a PINNED turn fails closed at session start
 *  (the pin is validated against the session's own advertisement). */
export interface TeachingDriverModels {
	models: ModelCatalogEntry[];
	available: boolean;
	/** OpenCode's own current selection (the no-pin default), when reported. */
	defaultModel?: string;
	/** Where the effective pin comes from: LH_ACP_MODEL env > settings UI pin > none. */
	pinSource: "env" | "settings" | "default";
	/** The effective pin (advertised provider/model id), when pinSource is not "default". */
	pin?: string;
	/** True when serving a last-good set past its TTL or after a failed re-probe. */
	stale?: boolean;
	/** True while the first probe is in flight and nothing is cached yet (distinct from settled-unavailable). */
	pending?: boolean;
}
export type ModelCatalogRefreshOutcome = "updated" | "unchanged" | "no-providers";

/** POST /api/models response. */
export interface ModelCatalogRefreshResponse {
	outcome: ModelCatalogRefreshOutcome;
	catalog: ModelCatalogResponse;
}

/** One row of the providers surface. */
export interface CatalogProvider {
	id: string;
	/** Credential environment-variable name; empty for subscription/native CLI routes. */
	envVar: string;
	/** Host credential/connection availability flag, not a remote health check.
	 * Custom keyless connections can be available without an API key. */
	keyPresent: boolean;
}