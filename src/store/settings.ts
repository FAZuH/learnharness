/**
 * Server-side persistence for THE user settings record (settings-storage
 * wave, 2026-09-19): data/settings.json (config.SETTINGS_FILE), under the
 * LH_DATA_DIR seam — read-modify-write, NOT a ledger. Non-secret product
 * preferences only; secrets stay in auth.json / .env.local.
 *
 * This adapter OWNS the lazy migrations:
 *  1. schema-version bumps (CURRENT_SETTINGS_VERSION) slot in here — the
 *     chain is empty today (v1 is the first shape); pure additions never
 *     bump, so an up-to-date file is always a no-op pass-through.
 *    (The legacy default-settings.json fold died with the chat section —
 *     per-session models, owner 2026-09-28.)
 *
 * Everything off disk is sanitized (core/settings.ts) before it reaches a
 * caller; everything written was already validated by the routes
 * (settings-body.ts) and is sanitized here again — the file can never hold
 * a value that would silently shift a knob.
 */

import fs from "node:fs";
import path from "node:path";
import { SETTINGS_FILE } from "../../config.ts";
import {
	sanitizeUserSettings,
	type UserSettings,
} from "../core/settings.ts";
import type { SettingsStore } from "../core/ports.ts";
import { isDictationEngineId } from "../core/dictation.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import { authStore } from "./auth.ts";
import { OPENCODE_ACP_SERVICE_PASSWORD_KEY, OPENCODE_ACP_LEGACY_SERVICE_ID, openCodeAcpServicePasswordKey } from "../core/settings.ts";
import { parseFileAccessSettings, type FileAccessSettingsResult } from "../core/file-access.ts";

const FILE_ACCESS_ERROR = "File-access configuration cannot be read reliably. Learner-file access is blocked. Repair File access in Settings → Agent → Tools.";

/** Separate strict view: the ordinary settings API keeps its historical
 * null/default behavior, but source access must distinguish absent prefs
 * from existing corrupt/unreadable settings. Never expose raw JSON/errors. */
function fileAccessFromRecord(raw: unknown): FileAccessSettingsResult {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: FILE_ACCESS_ERROR };
	const agent = (raw as Record<string, unknown>).agent;
	if (agent === undefined) return { ok: true, settings: { restricted: false, folders: [] } };
	if (!agent || typeof agent !== "object" || Array.isArray(agent)) return { ok: false, error: FILE_ACCESS_ERROR };
	const value = (agent as Record<string, unknown>).fileAccess;
	if (value === undefined) return { ok: true, settings: { restricted: false, folders: [] } };
	const parsed = parseFileAccessSettings(value);
	if (!parsed.ok || parsed.settings.folders.some((folder) => folder !== "~" && !folder.startsWith("~/") && !path.isAbsolute(folder))) {
		return { ok: false, error: FILE_ACCESS_ERROR };
	}
	return parsed;
}

/** ENOENT from a dangling settings/ancestor symlink is NOT first boot.
 * Find the nearest existing entry and verify its directory is usable. */
function settingsAreAbsent(): boolean {
	let candidate = SETTINGS_FILE;
	for (;;) {
		try { fs.lstatSync(/* turbopackIgnore: true */ candidate); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
			const parent = path.dirname(candidate);
			if (parent === candidate) return false;
			candidate = parent;
			continue;
		}
		if (candidate === SETTINGS_FILE) return false;
		try {
			if (!fs.statSync(/* turbopackIgnore: true */ candidate).isDirectory()) return false;
			fs.accessSync(/* turbopackIgnore: true */ candidate, fs.constants.R_OK | fs.constants.X_OK);
			return true;
		} catch { return false; }
	}
}

export function readFileAccessSettings(): FileAccessSettingsResult {
	let raw: string;
	try { raw = fs.readFileSync(SETTINGS_FILE, "utf-8"); }
	catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" && settingsAreAbsent()
			? { ok: true, settings: { restricted: false, folders: [] } }
			: { ok: false, error: FILE_ACCESS_ERROR };
	}
	try { return fileAccessFromRecord(JSON.parse(raw)); }
	catch { return { ok: false, error: FILE_ACCESS_ERROR }; }
}

/** Validate the unsanitized routing choice: a genuinely absent engine is
 * eligible for the legacy Deepgram default; a malformed explicit choice
 * must never be silently converted to that default. */
function dictationRoutingValid(raw: unknown): boolean {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const dictation = (raw as Record<string, unknown>).dictation;
	if (dictation === undefined) return true;
	if (!dictation || typeof dictation !== "object" || Array.isArray(dictation)) return false;
	const engine = (dictation as Record<string, unknown>).engine;
	return engine === undefined || isDictationEngineId(engine);
}

/** One disk snapshot. Keep the ordinary settings API's sanitized defaults,
 * but report whether the raw engine choice can safely determine audio routing. */
/** Legacy attempt-13 plaintext http.password extraction (attempt-14
 *  migration): returns the secret if present and strips it from the raw
 *  record in place so sanitized reads/writes never carry it again. */
function extractLegacyAcpPassword(record: unknown): string | undefined {
	if (record === null || typeof record !== "object") return undefined;
	const http = (record as { opencodeAcp?: { http?: Record<string, unknown> } }).opencodeAcp?.http;
	if (!http || typeof http.password !== "string" || !http.password) return undefined;
	const pw = http.password;
	delete http.password;
	return pw;
}

function migrateLegacyAcpPassword(record: unknown): void {
	try {
		const legacy = extractLegacyAcpPassword(record);
		// Attempt-16 MOVE semantics: the migrated legacy-override entry owns
		// the credential under its per-id key. Once a source credential is
		// consumed into per-id, the legacy key is DELETED so a later explicit
		// clear of per-id can never resurrect from a stale copy. The copy
		// runs only when the sanitizer will actually produce the entry:
		// services[] carries it, or no services[] and a legacy http baseUrl
		// (which synthesizes it). A services[] without the entry drops http,
		// so its credential simply lands on the legacy key (attempt-14).
		const section = (record as { opencodeAcp?: { http?: { baseUrl?: unknown }; services?: Array<{ id?: unknown }> } })?.opencodeAcp;
		const servicesPresent = Array.isArray(section?.services);
		const hasLegacyEntry = servicesPresent
			? section?.services?.some((svc) => svc.id === OPENCODE_ACP_LEGACY_SERVICE_ID)
			: typeof section?.http?.baseUrl === "string" && !!section.http.baseUrl.trim();
		if (hasLegacyEntry) {
			const perId = openCodeAcpServicePasswordKey(OPENCODE_ACP_LEGACY_SERVICE_ID);
			const source = legacy ?? (authStore.authVars()[OPENCODE_ACP_SERVICE_PASSWORD_KEY] as string | undefined);
			if (source) {
				if (!authStore.authVars()[perId]) authStore.setAuthVar(perId, source);
				authStore.deleteAuthVar(OPENCODE_ACP_SERVICE_PASSWORD_KEY);
			}
		} else if (legacy && !authStore.authVars()[OPENCODE_ACP_SERVICE_PASSWORD_KEY]) {
			authStore.setAuthVar(OPENCODE_ACP_SERVICE_PASSWORD_KEY, legacy);
		}
	} catch { /* fail-soft: sanitizer still strips the field from the record */ }
}
export function readSettingsSnapshot(): { settings: UserSettings | null; dictationRoutingValid: boolean } {
	let raw: string;
	try {
		raw = fs.readFileSync(SETTINGS_FILE, "utf-8");
	} catch (error) {
		return { settings: null, dictationRoutingValid: (error as NodeJS.ErrnoException).code === "ENOENT" && settingsAreAbsent() };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { settings: null, dictationRoutingValid: false };
	}
	migrateLegacyAcpPassword(parsed);
	const record = sanitizeUserSettings(parsed);
	if (!record) return { settings: null, dictationRoutingValid: false };
	if (!fileAccessFromRecord(parsed).ok) {
		// Unrelated section writes carry this safe placeholder, not a dropped
		// malformed policy that would silently restore unrestricted reads.
		record.agent = { ...record.agent, fileAccess: { restricted: true, folders: [] } };
	}
	// Version chain (empty today): a future v2 migration slots in here —
	// `if (record.version > CURRENT_SETTINGS_VERSION) …`. Unknown NEWER
	// versions pass through untouched (the sanitizer preserved unknowns).
	return { settings: record, dictationRoutingValid: dictationRoutingValid(parsed) };
}

/** The persisted record, retaining its historical null/default semantics. */
export function readSettings(): UserSettings | null {
	return readSettingsSnapshot().settings;
}

/** Persist the record (sanitized). Returns what was written. */
export function writeSettings(raw: unknown): UserSettings {
	const legacy = extractLegacyAcpPassword(raw);
	if (legacy) { try { authStore.setAuthVar(OPENCODE_ACP_SERVICE_PASSWORD_KEY, legacy); } catch { /* sanitizer still strips it */ } }
	const settings = sanitizeUserSettings(raw);
	if (!settings) throw new Error("settings record must be a JSON object");
	if (!readFileAccessSettings().ok && settings.agent?.fileAccess === undefined) {
		// A whole-file corruption cannot be carried by readSettings (null).
		// Saving another preference repairs it into a BLOCKED policy unless
		// the write explicitly supplies a valid file-access preference.
		settings.agent = { ...settings.agent, fileAccess: { restricted: true, folders: [] } };
	}
	fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
	writeFileAtomicSync(SETTINGS_FILE, JSON.stringify(settings, null, "\t"), { allowInPlaceFallback: true, mode: 0o600 });
	return settings;
}

/** The typed adapter (core/ports.ts SettingsStore), for the composition root. */
export const settingsStore: SettingsStore = {
	readSettings,
	writeSettings,
};
