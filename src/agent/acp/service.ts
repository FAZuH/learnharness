/**
 * OpenCode service resolution (attempt 13): ONE source deciding which
 * running OpenCode service LearnHarness talks to for the model list
 * (and, on WS-capable builds, ACP transport). Order:
 *   1. Advanced override in settings (opencodeAcp.http) — always wins.
 *   2. Discovery: the CLI service registry
 *      <configHome>/opencode/service.json {port, password} as written
 *      by `opencode serve --service` (desktop). Host is loopback by
 *      construction of that registry; no hardcoded port without it.
 *   3. None — fail closed (picker unavailable; teaching falls back to
 *      the stdio binary spawn, see NOTES.md).
 * LearnHarness NEVER spawns `opencode serve` (owner decision).
 * The password is a credential: never logged, never echoed in status,
 * catalog, or error surfaces (host:port only there).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sessionRoot } from "./teacher-session.ts";

export interface OpenCodeAcpHttpSettings {
	baseUrl?: string;
	password?: string;
	username?: string;
	locationDirectory?: string;
	timeoutMs?: number;
}

export interface ResolvedOpenCodeService {
	baseUrl: string;
	username: string;
	password?: string;
	source: "override" | "discovered";
	locationDirectory?: string;
	timeoutMs?: number;
}

function configHome(): string {
	const xdg = process.env.XDG_CONFIG_HOME?.trim();
	return xdg ? xdg : path.join(os.homedir(), ".config");
}

/** Discovery fixture/registry path (also the unit-test seam). */
export function openCodeServiceRegistryPath(): string {
	return path.join(configHome(), "opencode", "service.json");
}

interface ServiceRegistry { port?: unknown; password?: unknown; }

export function discoverOpenCodeService(): { port: number; password?: string } | undefined {
	try {
		const raw = JSON.parse(fs.readFileSync(openCodeServiceRegistryPath(), "utf8")) as ServiceRegistry;
		if (typeof raw.port !== "number" || !Number.isInteger(raw.port) || raw.port <= 0 || raw.port > 65535) return undefined;
		return { port: raw.port, ...(typeof raw.password === "string" && raw.password ? { password: raw.password } : {}) };
	} catch {
		return undefined;
	}
}

function normalizeBaseUrl(raw: string): string | undefined {
	try {
		const url = new URL(raw.trim());
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		return url.origin;
	} catch {
		return undefined;
	}
}

/** True when loc is the session root or inside it (containment for the override location directory). */
export function openCodeAcpLocationContained(loc: string): boolean {
	const root = path.resolve(sessionRoot());
	const resolved = path.resolve(loc);
	return resolved === root || resolved.startsWith(root + path.sep);
}

export interface ResolveOpenCodeServiceInput {
	http?: OpenCodeAcpHttpSettings;
	services?: Array<{ id: string; name: string; baseUrl: string; username?: string; locationDirectory?: string; timeoutMs?: number }>; 
	activeServiceId?: string | null;
}

export interface OpenCodeServicePasswords {
	legacy?: string;
	byId?: (id: string) => string | undefined;
}

const LEGACY_OVERRIDE_ID = "legacy-override";

export function resolveOpenCodeService(input?: ResolveOpenCodeServiceInput, passwords?: OpenCodeServicePasswords): ResolvedOpenCodeService | undefined {
	const active = input?.activeServiceId ? input.services?.find((svc) => svc.id === input.activeServiceId) : undefined;
	if (active) {
		const baseUrl = normalizeBaseUrl(active.baseUrl);
		if (baseUrl) {
			const password = passwords?.byId?.(active.id) ?? (active.id === LEGACY_OVERRIDE_ID ? passwords?.legacy : undefined);
			return {
				baseUrl,
				source: "override",
				username: active.username?.trim() || "opencode",
				...(password ? { password } : {}),
				...(active.locationDirectory?.trim() && openCodeAcpLocationContained(active.locationDirectory.trim()) ? { locationDirectory: active.locationDirectory.trim() } : {}),
				...(typeof active.timeoutMs === "number" ? { timeoutMs: active.timeoutMs } : {}),
			};
		}
	}
	const baseUrl = input?.http?.baseUrl ? normalizeBaseUrl(input.http.baseUrl) : undefined;
	const legacyHttp = baseUrl ? input!.http! : undefined;
	if (baseUrl) {
		const http = legacyHttp!;
		return {
			baseUrl,
			source: "override",
			username: http.username?.trim() || "opencode",
			...((http.password ?? passwords?.legacy) ? { password: (http.password ?? passwords?.legacy) as string } : {}),
			...(http.locationDirectory?.trim() && openCodeAcpLocationContained(http.locationDirectory.trim()) ? { locationDirectory: http.locationDirectory.trim() } : {}),
			...(typeof http.timeoutMs === "number" ? { timeoutMs: http.timeoutMs } : {}),
		};
	}
	const discovered = discoverOpenCodeService();
	if (!discovered) return undefined;
	return {
		baseUrl: "http://127.0.0.1:" + discovered.port,
		source: "discovered",
		username: "opencode",
		...(discovered.password ? { password: discovered.password } : {}),
	};
}
/** Host:port only — safe for status/catalog surfaces (never credentials). */
export function serviceHostLabel(service: ResolvedOpenCodeService): string {
	try { return new URL(service.baseUrl).host; } catch { return service.baseUrl; }
}

