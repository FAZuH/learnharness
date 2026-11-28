/**
 * MCP server definitions: <LH_DATA_DIR>/mcp.json, a versioned
 * `{ version: 1, mcpServers: { name: config } }` record. The file may contain
 * secrets (env vars, HTTP headers), so it is written 0600 and NEVER returned
 * raw by an API: redactedConfig() masks every secret value.
 */

import fs from "node:fs";
import path from "node:path";
import { validateMcpServerConfig, type CallToolResult, type McpServerConfig, type Tool } from "@earendil-works/pi-mcp";
import { MCP_CONFIG_FILE } from "../../../config.ts";
import { writeFileAtomicSync } from "../../store/atomic-write.ts";

/** Placeholder returned for secrets; a PUT with this value keeps the stored secret. */
export const MCP_MASK = "MCP_MASKED";

export type McpServerEntry = McpServerConfig;
export interface McpConfig {
	version: 1;
	mcpServers: Record<string, McpServerEntry>;
}

export type McpServerState = "idle" | "connecting" | "connected" | "degraded" | "disabled";
export interface McpServerStatus {
	state: McpServerState;
	toolCount: number;
	error?: string;
}
export type McpStatusMap = Record<string, McpServerStatus>;

/** The slice of McpClient the tool bridge needs. A seam tests can fake. */
export interface McpClientLike {
	callTool(name: string, args?: Record<string, unknown>, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<CallToolResult>;
}
/** One connected server's tools, ready to wrap for a turn. */
export interface McpToolSource {
	serverName: string;
	description?: string;
	client: McpClientLike;
	tools: readonly Tool[];
	timeoutMs: number;
	/** Stored entry, used to scrub secrets echoed back in tool-call errors. */
	config?: McpServerEntry;
}

export interface McpRedactedServer {
	name: string;
	type: "stdio" | "http";
	description?: string;
	enabled: boolean;
	timeout?: number;
	command?: string;
	args?: string[];
	cwd?: string;
	url?: string;
	env: Record<string, string>;
	headers: Record<string, string>;
	hasSecrets: boolean;
	toolCount: number;
	state: McpServerState;
	error?: string;
}
export interface McpRedactedView {
	version: 1;
	/** Absolute path to the file this view was read from, for UI copy. */
	configPath: string;
	/** Set when mcp.json exists but cannot be parsed; mcpServers is then empty. */
	error?: string;
	mcpServers: Record<string, McpRedactedServer>;
}

export class McpConfigError extends Error {}

const PERSISTED_FIELDS = ["type", "command", "args", "env", "cwd", "url", "headers", "oauth", "description", "enabled", "timeout"] as const;
const SECRET_BEARERS = ["env", "headers"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Union-safe field access: stdio and HTTP entries share a base, but their
 *  connection fields are intentionally disjoint. */
export function entryRecord(entry: McpServerEntry): Record<string, unknown> {
	return entry as unknown as Record<string, unknown>;
}

/** Serialize only known config fields (the redacted view adds UI-only fields). */
function persistEntry(entry: McpServerEntry): Record<string, unknown> {
	const source = entryRecord(entry);
	const clean: Record<string, unknown> = {};
	for (const field of PERSISTED_FIELDS) {
		if (source[field] !== undefined) clean[field] = source[field];
	}
	return clean;
}

/** Validate the whole record. A single bad entry rejects the file: no command
 *  from an unvalidated config can ever reach a transport. */
export function parseMcpConfig(raw: unknown): McpConfig {
	if (!isRecord(raw)) throw new McpConfigError("mcp.json must be a JSON object");
	if (raw.version !== 1) throw new McpConfigError(`mcp.json version must be 1 (got ${String(raw.version)})`);
	if (!isRecord(raw.mcpServers)) throw new McpConfigError("mcpServers must be an object");
	const servers: Record<string, McpServerEntry> = {};
	for (const [name, entry] of Object.entries(raw.mcpServers)) {
		const result = validateMcpServerConfig(name, entry);
		if (result.kind === "invalid") throw new McpConfigError(`server "${name}": ${result.error}`);
		servers[name] = result.config as McpServerEntry;
	}
	return { version: 1, mcpServers: servers };
}

/** Raw config for server use, secrets intact. Absent file = first boot. */
export function readMcpConfig(): McpConfig {
	let raw: string;
	try {
		raw = fs.readFileSync(MCP_CONFIG_FILE, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, mcpServers: {} };
		throw new McpConfigError(`could not read mcp.json: ${(error as Error).message}`);
	}
	try {
		return parseMcpConfig(JSON.parse(raw));
	} catch (error) {
		if (error instanceof McpConfigError) throw error;
		throw new McpConfigError(`mcp.json is not valid JSON: ${(error as Error).message}`);
	}
}

/** A remote server can echo a configured secret in an error body. Scrub every
 *  stored secret value before an error is stored or returned to the UI. */
export function sanitizeMcpError(message: string, entry?: McpServerEntry): string {
	let safe = message;
	if (entry) {
		const source = entryRecord(entry);
		for (const field of SECRET_BEARERS) {
			const bearer = source[field] as Record<string, string> | undefined;
			if (!bearer) continue;
			for (const value of Object.values(bearer)) {
				if (value && value !== MCP_MASK) safe = safe.split(value).join("[redacted]");
			}
		}
		const oauth = source.oauth as Record<string, unknown> | undefined;
		if (oauth && typeof oauth.clientSecret === "string" && oauth.clientSecret) {
			safe = safe.split(oauth.clientSecret).join("[redacted]");
		}
	}
	return safe.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 2048);
}

/** Map of new server name to its previous name, so a rename carries secrets. */
export type McpRenames = Record<string, string>;

/** Replace the whole config. Masked env/header values keep their stored value;
 *  a masked value with nothing stored is rejected rather than executed. A rename
 *  reads the stored value from the old name so a secret-bearing server survives. */
export function writeMcpConfig(raw: unknown, renames?: McpRenames): McpConfig {
	const next = parseMcpConfig(raw);
	const existing = (() => { try { return readMcpConfig(); } catch { return { version: 1 as const, mcpServers: {} }; } })();
	const validRenames: McpRenames = {};
	for (const [name, previous] of Object.entries(renames ?? {})) {
		if (typeof previous !== "string" || !previous) continue;
		if (!Object.hasOwn(next.mcpServers, name)) continue;
		if (!Object.hasOwn(existing.mcpServers, previous)) continue;
		if (Object.hasOwn(next.mcpServers, previous)) continue;
		validRenames[name] = previous;
	}
	for (const [name, entry] of Object.entries(next.mcpServers)) {
		for (const field of SECRET_BEARERS) {
			const secrets = (entry as unknown as Record<string, Record<string, string> | undefined>)[field];
			if (!secrets) continue;
			for (const [key, value] of Object.entries(secrets)) {
				if (value !== MCP_MASK) continue;
				const previous = validRenames[name] ?? name;
				const stored = (existing.mcpServers[previous] as unknown as Record<string, Record<string, string> | undefined> | undefined)?.[field]?.[key];
				if (stored === undefined) throw new McpConfigError(`server "${name}": masked ${field}.${key} has no stored value`);
				secrets[key] = stored;
			}
		}
	}
	const serialized = Object.fromEntries(Object.entries(next.mcpServers).map(([name, entry]) => [name, persistEntry(entry)]));
	fs.mkdirSync(path.dirname(MCP_CONFIG_FILE), { recursive: true });
	writeFileAtomicSync(MCP_CONFIG_FILE, JSON.stringify({ version: 1, mcpServers: serialized }, null, "\t"), { mode: 0o600, allowInPlaceFallback: true });
	return next;
}

/** Safe view for GET /api/mcp. Secret values become MCP_MASK; connection
 *  details (command/args/url) stay so the settings form can edit them. */
export function redactedConfig(config: McpConfig, status: McpStatusMap, configError?: string): McpRedactedView {
	const servers: Record<string, McpRedactedServer> = {};
	for (const [name, entry] of Object.entries(config.mcpServers)) {
		const source = entryRecord(entry);
		const env = (source.env ?? {}) as Record<string, string>;
		const headers = (source.headers ?? {}) as Record<string, string>;
		const state = status[name];
		servers[name] = {
			name,
			type: source.url === undefined ? "stdio" : "http",
			description: entry.description,
			enabled: entry.enabled !== false,
			timeout: entry.timeout,
			command: typeof source.command === "string" ? source.command : undefined,
			args: Array.isArray(source.args) ? [...(source.args as string[])] : undefined,
			cwd: typeof source.cwd === "string" ? source.cwd : undefined,
			url: typeof source.url === "string" ? source.url : undefined,
			env: Object.fromEntries(Object.keys(env).map(key => [key, MCP_MASK])),
			headers: Object.fromEntries(Object.keys(headers).map(key => [key, MCP_MASK])),
			hasSecrets: Object.keys(env).length > 0 || Object.keys(headers).length > 0,
			toolCount: state?.toolCount ?? 0,
			state: state?.state ?? "idle",
			error: state?.error ? sanitizeMcpError(state.error, entry) : undefined,
		};
	}
	return {
		version: 1,
		configPath: MCP_CONFIG_FILE,
		...(configError ? { error: sanitizeMcpError(configError) } : {}),
		mcpServers: servers,
	};
}
