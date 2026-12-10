/**
 * PUT /api/settings/[section] — section-scoped record writes
 * (settings-storage wave, 2026-09-19). One PUT replaces ONE section
 * replace-whole (absent fields = absent overrides — the house settings
 * discipline, same as the per-chat and defaults routes); sections are
 * independent, so partial writes can never clobber each other.
 *
 *   section ∈ general | chat | agent | appearance | graph | compaction | models | dictation
 *   Body: the complete desired section object. Parse + validate strictly
 *   (server/settings-body.ts): a bad shape/type is a 400 carrying the
 *   supported list where one exists. The chat and models sections
 *   additionally pass the catalog gate (validateChatSettings /
 *   validateModelsSettings — unknown provider/model = 400, except unchanged
 *   model-slot selections may remain saved while unavailable). Thinking
 *   levels never reject a write (owner, interlude 2026-09-22): a pinned
 *   level CLAMPS to the named model's nearest supported level and the
 *   clamped value is stored — model swaps just work, same as the
 *   defaults route. The agent section additionally validates prompt
 *   switches — under the orphan-heal contract (interlude 2026-09-26): an
 *   ON switch with its override file present is valid as-is; an ON whose
 *   file is gone (deleted outside the app, a disk wipe, or a record from
 *   before the delete-clears-switch fix) is an ORPHAN and is healed to
 *   OFF (the key drops) inside the same write — never a 400. Invariant:
 *   a user can never get stuck unable to write settings, and switch
 *   state never contradicts file reality for long (the delete route
 *   clears the switch by construction; this is the backstop).
 *
 * The static siblings (defaults, prompts) take precedence over this
 * dynamic segment — Next resolves static routes first, so "prompts" never
 * lands here.
 */

import { isBuiltinThemeId, type AgentSettings, type AppearanceSettings, type ChatSettings, type DictationSettings, type ModelsSettings } from "@/src/core";
import { OPENCODE_ACP_LEGACY_SERVICE_ID, OPENCODE_ACP_SERVICE_PASSWORD_KEY, openCodeAcpServicePasswordKey } from "@/src/core";
import {
	SETTINGS_SECTIONS,
	allSegmentPaths,
	clampChatLevel,
	clampModelsLevels,
	clearCustomSttKey,
	effectiveSettings,
	fileAccessConfigurationError,
	promptOverrides,
	readSettingsRecord,
	refreshWorkerRequestAdmission,
	themeStore,
	validateChatSettings,
	validateModelsSettings,
	writeSettingsRecord,
	redactOpenCodeAcpPassword,
	authStore,
	openCodeAcpLocationContained,
	invalidateOpenCodeAcpModels,
	type SettingsBodyResult,
} from "@/src/server";

export const dynamic = "force-dynamic";

/** One parser, result type erased to the common envelope. */
type AnySectionParser = (body: unknown) => SettingsBodyResult<unknown>;

export async function PUT(request: Request, ctx: { params: Promise<{ section: string }> }) {
	const { section } = await ctx.params;
	const parser = (SETTINGS_SECTIONS as Record<string, AnySectionParser>)[section];
	if (!parser) {
		return Response.json(
			{ error: `unknown settings section "${section}"`, supported: Object.keys(SETTINGS_SECTIONS) },
			{ status: 404 },
		);
	}
	const body = await request.json().catch(() => null);
	const parsed = parser(body);
	if (!parsed.ok) {
		return Response.json({ error: parsed.error }, { status: 400 });
	}
	// Compare against the same record that this whole-section write replaces.
	const record = readSettingsRecord() ?? { version: 1 };
	let agentHealed: AgentSettings | undefined;

	// Section-specific cross-validation (against the catalog / the prompt
	// store) — the parsers only see shapes.
	if (section === "chat") {
		const verdict = validateChatSettings(parsed.settings as ChatSettings);
		if (!verdict.ok) {
			return Response.json({ error: verdict.error, supported: verdict.supported }, { status: 400 });
		}
	}
	// New/replaced slot models pass the catalog gate. Unchanged saved model
	// references may survive disconnect, including thinking-preference edits,
	// so each unavailable slot can be repaired independently of the others.
	if (section === "models") {
		const verdict = validateModelsSettings(parsed.settings as ModelsSettings, record.models);
		if (!verdict.ok) {
			return Response.json({ error: verdict.error, supported: verdict.supported }, { status: 400 });
		}
	}
	// A newly selected theme must exist. A saved theme whose file vanished
	// already renders as Default: heal that unchanged reference on write,
	// rather than trapping unrelated font/size/ligature edits behind a 400.
	if (section === "appearance") {
		const appearance = parsed.settings as AppearanceSettings;
		const theme = appearance.theme;
		if (theme !== undefined && !isBuiltinThemeId(theme) && themeStore.readTheme(theme) === null) {
			if (theme !== record.appearance?.theme) {
				return Response.json({ error: `unknown theme "${theme}"` }, { status: 400 });
			}
			appearance.theme = "default";
		}
	}
	if (section === "agent") {
		// Orphan-heal (contract fix, interlude 2026-09-26): an ON switch
		// whose override file is gone (or whose segment left the source
		// tree) is healed to OFF (key dropped) inside this write — never a
		// 400. The old 400 trapped users: the record's own orphaned ON was
		// mirrored back by every write while the disabled toggle couldn't
		// reach the OFF escape hatch. An ON with a real file stays valid.
		const agent = parsed.settings as AgentSettings;
		const segments = new Set(allSegmentPaths());
		const orphans: string[] = [];
		for (const [path, on] of Object.entries(agent.prompts ?? {})) {
			if (on && (!segments.has(path) || promptOverrides.readOverride(path) === null)) orphans.push(path);
		}
		if (orphans.length > 0) {
			const prompts = { ...(agent.prompts ?? {}) };
			for (const path of orphans) delete prompts[path];
			agentHealed = { ...agent, prompts };
			console.info(`[settings] healed orphaned prompt switch(es) to off: ${orphans.join(", ")}`);
		}
	}

	// opencodeAcp credential/services merge (attempts 14-16): the section
	// is replace-whole EXCEPT credentials, which innocent writers must
	// not wipe. services absent -> stored list+active preserved (chip
	// pick); services present -> list replaces, per-service password
	// string sets its auth key / null clears only that credential /
	// absent preserves it, removed ids delete their auth keys (removing
	// legacy-override also deletes the legacy key); activeServiceId
	// present must name a listed service or be null.
	// Legacy http: pre-migration it is stored as-is (attempt 14). AFTER
	// migration the legacy-override entry in services[] is canonical, so
	// legacy http writes deterministically TARGET that entry (fields +
	// credential) instead of being silently ignored (attempt 16, option
	// 1b); http:null removes the migrated entry and both credential
	// keys. Mixed services+http writes are a loud 400. ALL validation
	// runs before ANY auth-store mutation (attempt 16 atomicity):
	// credential ops are planned, then applied only after every check
	// passes, so a rejected PUT leaves the auth store byte-identical.
	if (section === "opencodeAcp") {
		const parsedSection = parsed.settings as { enabled?: boolean; model?: string; http?: { baseUrl?: string; password?: string | null; username?: string; locationDirectory?: string; timeoutMs?: number } | null; services?: Array<{ id: string; name: string; baseUrl: string; username?: string; locationDirectory?: string; timeoutMs?: number; password?: string | null }>; activeServiceId?: string | null };
		const stored = record.opencodeAcp;
		let servicesOut = stored?.services;
		let activeOut = stored?.activeServiceId;
		let httpOut = stored?.http;
		const credOps: Array<{ key: string; value?: string }> = [];
		const planSet = (key: string, value: string) => { credOps.push({ key, value }); };
		const planDelete = (key: string) => { credOps.push({ key }); };
		try {
			const hasServices = parsedSection.services !== undefined;
			const hasHttp = parsedSection.http !== undefined;
			if (hasServices && hasHttp) {
				return Response.json({ error: "send services[] or the legacy http override, not both (the migrated legacy-override entry lives in services[])" }, { status: 400 });
			}
			if (hasServices) {
				for (const svc of parsedSection.services!) {
					if (svc.locationDirectory && !openCodeAcpLocationContained(svc.locationDirectory)) {
						return Response.json({ error: "service locationDirectory must be inside the LearnHarness ACP session root" }, { status: 400 });
					}
				}
				const incomingIds = new Set(parsedSection.services!.map((svc) => svc.id));
				for (const old of stored?.services ?? []) {
					if (!incomingIds.has(old.id)) {
						planDelete(openCodeAcpServicePasswordKey(old.id));
						if (old.id === OPENCODE_ACP_LEGACY_SERVICE_ID) planDelete(OPENCODE_ACP_SERVICE_PASSWORD_KEY);
					}
				}
				for (const svc of parsedSection.services!) {
					if (typeof svc.password === "string" && svc.password) planSet(openCodeAcpServicePasswordKey(svc.id), svc.password);
					else if (svc.password === null) {
						planDelete(openCodeAcpServicePasswordKey(svc.id));
						if (svc.id === OPENCODE_ACP_LEGACY_SERVICE_ID) planDelete(OPENCODE_ACP_SERVICE_PASSWORD_KEY);
					}
				}
				servicesOut = parsedSection.services!.map(({ password: _pw, ...rest }) => rest);
				httpOut = undefined;
			}
			if (parsedSection.activeServiceId !== undefined) {
				activeOut = parsedSection.activeServiceId;
				if (activeOut !== null && !(servicesOut ?? []).some((svc) => svc.id === activeOut)) {
					return Response.json({ error: "activeServiceId must name a configured service or be null" }, { status: 400 });
				}
			} else if (activeOut && !(servicesOut ?? []).some((svc) => svc.id === activeOut)) {
				activeOut = null;
			}
			if (!hasServices && hasHttp) {
				const legacyIdx = (servicesOut ?? []).findIndex((svc) => svc.id === OPENCODE_ACP_LEGACY_SERVICE_ID);
				if (parsedSection.http === null) {
					planDelete(OPENCODE_ACP_SERVICE_PASSWORD_KEY);
					planDelete(openCodeAcpServicePasswordKey(OPENCODE_ACP_LEGACY_SERVICE_ID));
					if (legacyIdx >= 0) {
						servicesOut = (servicesOut ?? []).filter((svc) => svc.id !== OPENCODE_ACP_LEGACY_SERVICE_ID);
						if (activeOut === OPENCODE_ACP_LEGACY_SERVICE_ID) activeOut = null;
					}
					httpOut = undefined;
				} else {
					const p = parsedSection.http!;
					if (p.locationDirectory && !openCodeAcpLocationContained(p.locationDirectory)) {
						return Response.json({ error: "http.locationDirectory must be inside the LearnHarness ACP session root" }, { status: 400 });
					}
					if (legacyIdx >= 0) {
						const entry = { ...(servicesOut ?? [])[legacyIdx]! };
						if (p.baseUrl !== undefined) entry.baseUrl = p.baseUrl;
						if (p.username !== undefined) entry.username = p.username;
						if (p.locationDirectory !== undefined) entry.locationDirectory = p.locationDirectory;
						if (p.timeoutMs !== undefined) entry.timeoutMs = p.timeoutMs;
						servicesOut = (servicesOut ?? []).map((svc, i) => (i === legacyIdx ? entry : svc));
						if (typeof p.password === "string" && p.password) {
							planSet(openCodeAcpServicePasswordKey(OPENCODE_ACP_LEGACY_SERVICE_ID), p.password);
							planDelete(OPENCODE_ACP_SERVICE_PASSWORD_KEY);
						} else if (p.password === null) {
							planDelete(openCodeAcpServicePasswordKey(OPENCODE_ACP_LEGACY_SERVICE_ID));
							planDelete(OPENCODE_ACP_SERVICE_PASSWORD_KEY);
						}
						httpOut = undefined;
					} else {
						if (typeof p.password === "string" && p.password) planSet(OPENCODE_ACP_SERVICE_PASSWORD_KEY, p.password);
						else if (p.password === null) planDelete(OPENCODE_ACP_SERVICE_PASSWORD_KEY);
						const { password: _pw, ...rest } = p;
						httpOut = Object.keys(rest).length ? rest : undefined;
					}
				}
			}
			// Apply credential ops only now: every validation above passed.
			for (const op of credOps) {
				if (op.value === undefined) authStore.deleteAuthVar(op.key);
				else authStore.setAuthVar(op.key, op.value);
			}
		} catch {
			return Response.json({ error: "Unable to store the OpenCode backend credential." }, { status: 500 });
		}
		parsed.settings = { ...parsedSection, services: servicesOut, activeServiceId: activeOut, http: httpOut };
	}

	// Clamp-on-write (owner ruling, interlude 2026-09-22): a model swap
	// with a pinned thinking level NEVER errors — the pin clamps to the
	// new model's nearest supported level (pi's nearest-clamp, the same
	// translation piEngineForSpec applies at runtime) and the clamped
	// value is what lands in the record. The chat section's bare levels
	// clamp against the record's resolved strong slot (the chain's
	// fallback); the models section's slots each carry their own model.
	// The agent section lands HEALED when orphaned prompt switches were
	// found above (the healed copy) — after every write the record and
	// file reality agree.
	const sectionOut =
		section === "chat"
			? clampChatLevel(parsed.settings as ChatSettings, effectiveSettings().models.strong)
			: section === "models"
				? clampModelsLevels(parsed.settings as ModelsSettings)
				: section === "agent" && agentHealed
					? agentHealed
					: parsed.settings;

	// Read-modify-write ONE section of the record; everything else rides
	// along untouched (other sections, unknown keys — sanitize preserves).
	const next = { ...record, [section]: sectionOut };
	if (section === "dictation" && (record.dictation?.customBaseUrl ?? "") !== ((sectionOut as DictationSettings).customBaseUrl ?? "")) {
		try {
			// Rebinding must not retain a usable credential even if a later
			// settings write fails or the old URL is subsequently restored.
			clearCustomSttKey();
		} catch {
			return Response.json({ error: "Unable to clear the previous custom transcription credential." }, { status: 500 });
		}
	}
	const stored = writeSettingsRecord(next);
	if (section === "opencodeAcp") {
		const before = JSON.stringify([record.opencodeAcp?.services ?? null, record.opencodeAcp?.activeServiceId ?? null, record.opencodeAcp?.http ?? null]);
		const after = JSON.stringify([stored.opencodeAcp?.services ?? null, stored.opencodeAcp?.activeServiceId ?? null, stored.opencodeAcp?.http ?? null]);
		if (before !== after) invalidateOpenCodeAcpModels();
	}
	// Only a successful durable write changes admission. Increasing the
	// limit immediately drains queued requests; decreasing never cancels active work.
	refreshWorkerRequestAdmission();
	const fileAccessError = fileAccessConfigurationError();
	return Response.json({ settings: redactOpenCodeAcpPassword(stored, authStore.authVars()[OPENCODE_ACP_SERVICE_PASSWORD_KEY] !== undefined, (id) => authStore.authVars()[openCodeAcpServicePasswordKey(id)] !== undefined), ...(fileAccessError ? { fileAccessError } : {}) });
}
