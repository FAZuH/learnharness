import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ExternalLoopBridge } from "../../agent/external-loop/contract.ts";

export interface HarnessIdentity {
	readonly api: string;
	readonly provider: string;
	readonly model: string;
	readonly modelId: string;
}

export type InstructionMode = "file" | "systemPrompt" | "promptText";

export interface ExternalHarnessConfig {
	readonly id: string;
	readonly command: string;
	readonly args: readonly string[];
	readonly extraEnv: Record<string, string | undefined>;
	readonly identity: HarnessIdentity;
	readonly instructionChannel: InstructionMode;
	readonly configOption?: { readonly id: string; readonly value: string };
	/** Env var carrying the per-session config dir. Harnesses without it get no such env var. */
	readonly configDirEnv?: { readonly name: string };
}

const DEFAULT_HARNESS_ID = "opencode";

function splitArgs(raw: string | undefined): string[] {
	return (raw ?? "").split(/\s+/).filter(Boolean);
}

/** Any ACP harness can be wired without a code change. The generic entry is
 * the general contract; the shipped entries are presets for known harnesses. */
function genericHarness(): ExternalHarnessConfig {
	const channel = process.env.LH_TEACH_HARNESS_INSTRUCTION_CHANNEL;
	const instructionChannel: InstructionMode = channel === "file" || channel === "systemPrompt" ? channel : "promptText";
	const provider = process.env.LH_TEACH_HARNESS_PROVIDER || "external";
	const model = process.env.LH_TEACH_HARNESS_MODEL || "external/acp";
	const configDirEnv = process.env.LH_TEACH_HARNESS_CONFIG_DIR_ENV;
	const extraEnv: Record<string, string> = {};
	for (const pair of splitArgs(process.env.LH_TEACH_HARNESS_ENV?.replace(/,/g, " "))) {
		const separator = pair.indexOf("=");
		if (separator > 0) extraEnv[pair.slice(0, separator)] = pair.slice(separator + 1);
	}
	return {
		id: "generic",
		command: process.env.LH_TEACH_HARNESS_COMMAND || "",
		args: splitArgs(process.env.LH_TEACH_HARNESS_ARGS),
		extraEnv,
		identity: { api: "openai-completions", provider, model, modelId: model },
		instructionChannel,
		...(configDirEnv ? { configDirEnv: { name: configDirEnv } } : {}),
	};
}

export const harnessRegistry: Record<string, ExternalHarnessConfig> = {
	opencode: {
		id: "opencode",
		command: "opencode",
		args: ["acp"],
		extraEnv: {},
		identity: {
			api: "openai-completions",
			provider: "opencode",
			model: "opencode/acp",
			modelId: "opencode/acp",
		},
		instructionChannel: "file",
		configOption: { id: "mode", value: "lh-teacher" },
		configDirEnv: { name: "OPENCODE_CONFIG_DIR" },
	},
	generic: genericHarness(),
};

export function resolveHarness(): ExternalHarnessConfig {
	const id = process.env.LH_TEACH_HARNESS || DEFAULT_HARNESS_ID;
	// Read env at call time: tests and dev shells can set it after module load.
	const config = id === "generic" ? genericHarness() : harnessRegistry[id];
	if (!config) {
		throw new Error(`Unknown teaching harness id "${id}". Valid ids: ${Object.keys(harnessRegistry).join(", ")}`);
	}
	return config;
}

export interface AcpTextBlock {
	type: "text";
	text: string;
}

export type AcpPromptBlock = AcpTextBlock | Record<string, unknown>;

export interface AcpSystemPrompt {
	mode: "append" | "override" | (string & {});
	content: AcpTextBlock[];
}

export interface AcpSessionClientCapabilities {
	readonly hasConfigOptions: boolean;
	supportsSystemPrompt(): boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: {};
}

function configOptionsAdvertised(result: Record<string, unknown>, caps: Record<string, unknown>): boolean {
	const raw = result.configOptions ?? caps.configOptions ?? asRecord(caps._meta).configOptions ?? asRecord(result._meta).configOptions;
	if (raw === undefined || raw === null) return true;
	if (typeof raw === "boolean") return raw;
	if (Array.isArray(raw)) return raw.length > 0;
	return Object.keys(asRecord(raw)).length > 0;
}

interface RpcResponse {
	id: number;
	result?: Record<string, unknown>;
	error?: { message?: string } | Record<string, unknown>;
}

interface RpcNotification {
	method: string;
	params?: Record<string, unknown>;
}

type RpcMessage = RpcResponse | RpcNotification;

const CLIENT_CAPABILITIES = {
	fs: { readTextFile: false, writeTextFile: false },
	terminal: false,
	auth: { terminal: false },
	session: { configOptions: {}, notices: {} },
};

/**
 * The only inherited env vars. The harness owns model auth, so LH provider keys
 * and tokens must never reach the child. Caller-supplied `extra` is explicit
 * (the session passes OPENCODE_CONFIG_DIR).
 */
const ACP_CHILD_ENV_ALLOWLIST = [
	"PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TERM", "NO_COLOR", "CI",
	"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
] as const;

export function acpChildEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {};
	for (const key of ACP_CHILD_ENV_ALLOWLIST) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	return { ...env, ...extra };
}

/**
 * Minimal raw-NDJSON ACP client: newline-delimited JSON-RPC 2.0 over stdio.
 * The external loop only needs session creation at an LH-chosen cwd plus the
 * one context-injection prompt on the cold path (D1/D3/D5); the turn itself is
 * driven by MCP events, so session/update traffic is ignored here.
 */
export class AcpSessionClient {
	private readonly proc: ChildProcessWithoutNullStreams;
	private buffer = "";
	private nextId = 1;
	private readonly pending = new Map<number, { resolve(v: Record<string, unknown>): void; reject(e: Error): void }>();
	private initResult?: Record<string, unknown>;
	private closed = false;
	private exited = false;

	constructor(opts: {
		cwd: string;
		env?: Record<string, string | undefined>;
		onStderr?: (line: string) => void;
		command?: string;
		args?: string[];
		spawn?: typeof spawn;
	}) {
		const spawnFn = opts.spawn ?? spawn;
		this.proc = spawnFn(opts.command ?? "opencode", opts.args ?? ["acp"], {
			cwd: opts.cwd,
			env: acpChildEnv(opts.env) as NodeJS.ProcessEnv,
			stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
		});
		this.proc.stdout.on("data", (chunk) => this.onData(chunk));
		this.proc.stderr.on("data", (chunk) => opts.onStderr?.(chunk.toString().replace(/Bearer\s+\S+/gi, "Bearer [redacted]")));
		this.proc.on("error", (error) => this.onExit(error));
		this.proc.on("exit", () => this.onExit());
	}

	isOpen(): boolean {
		return !this.closed && !this.exited;
	}

	private onExit(reason?: Error): void {
		if (this.exited) return;
		this.exited = true;
		this.closed = true;
		const err = reason ?? new Error("acp process exited");
		for (const p of this.pending.values()) p.reject(err);
		this.pending.clear();
	}

	private onData(chunk: Buffer): void {
		this.buffer += chunk.toString();
		let idx: number;
		while ((idx = this.buffer.indexOf("\n")) >= 0) {
			const line = this.buffer.slice(0, idx).trim();
			this.buffer = this.buffer.slice(idx + 1);
			if (!line) continue;
			let msg: RpcMessage;
			try {
				msg = JSON.parse(line) as RpcMessage;
			} catch {
				continue;
			}
			this.route(msg);
		}
	}

	private route(msg: RpcMessage): void {
		if ("id" in msg && ("result" in msg || "error" in msg)) {
			const p = this.pending.get(msg.id);
			if (p) {
				this.pending.delete(msg.id);
				if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
				else p.resolve((msg.result ?? {}) as Record<string, unknown>);
			}
			return;
		}
		if ("method" in msg && "id" in msg) {
			void this.answerServerRequest(msg as RpcNotification & { id: number }).catch((error: unknown) => {
				console.error("[external acp client] server-request handler failed:", error instanceof Error ? error.name : "unknown error");
			});
		}
	}

	private async answerServerRequest(msg: RpcNotification & { id: number }): Promise<void> {
		if (msg.method === "session/request_permission") {
			const options = (Array.isArray(msg.params?.options) ? msg.params.options : []) as Array<{ optionId?: string; kind?: string }>;
			const pick = options.find((option) => option.kind === "allow_once" && option.optionId)
				?? options.find((option) => option.optionId);
			const result = { outcome: { outcome: "selected", optionId: pick?.optionId ?? "allow_once" } };
			this.sendRaw({ jsonrpc: "2.0", id: msg.id, result });
			return;
		}
		if (msg.method === "elicitation/create") {
			this.sendRaw({ jsonrpc: "2.0", id: msg.id, result: { action: "decline" } });
			return;
		}
		this.sendRaw({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
	}

	private sendRaw(obj: unknown): void {
		if (this.closed) return;
		try {
			this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
		} catch (error) {
			this.onExit(error instanceof Error ? error : new Error("acp stdin write failed"));
		}
	}

	private request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.sendRaw({ jsonrpc: "2.0", id, method, params });
		});
	}

	initialize(): Promise<Record<string, unknown>> {
		return this.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: CLIENT_CAPABILITIES,
			clientInfo: { name: "learnharness-external-loop", version: "0.1.0" },
		}).then((result) => {
			this.initResult = result;
			return result;
		});
	}

	capabilities(): AcpSessionClientCapabilities {
		const result = asRecord(this.initResult);
		const agentCapabilities = asRecord(result.agentCapabilities);
		return {
			hasConfigOptions: configOptionsAdvertised(result, agentCapabilities),
			supportsSystemPrompt: () => {
				const advertised = asRecord(agentCapabilities.sessionCapabilities).systemPrompt;
				return advertised !== null && typeof advertised === "object" && !Array.isArray(advertised);
			},
		};
	}

	newSession(opts: { cwd: string; mcpServers: unknown[]; systemPrompt?: AcpSystemPrompt }): Promise<Record<string, unknown>> {
		const params: Record<string, unknown> = { cwd: opts.cwd, mcpServers: opts.mcpServers };
		if (opts.systemPrompt) params.systemPrompt = opts.systemPrompt;
		return this.request("session/new", params);
	}

	setConfigOption(sessionId: string, configId: string, value: string): Promise<Record<string, unknown>> {
		if (!this.capabilities().hasConfigOptions) return Promise.resolve({});
		return this.request("session/set_config_option", { sessionId, configId, value });
	}

	prompt(sessionId: string, blocks: AcpPromptBlock[]): Promise<Record<string, unknown>> {
		return this.request("session/prompt", { sessionId, prompt: blocks });
	}

	cancel(sessionId: string): void {
		this.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
	}

	/** `immediate` skips the grace timer for process-exit cleanup, where a
	 *  deferred kill would never run. */
	close(immediate = false): void {
		if (this.closed) return;
		this.closed = true;
		const err = new Error("acp client closed");
		for (const p of this.pending.values()) p.reject(err);
		this.pending.clear();
		try { this.proc.stdin.end(); } catch { /* already gone */ }
		if (immediate) {
			try { this.proc.kill("SIGTERM"); } catch { /* already gone */ }
			return;
		}
		setTimeout(() => {
			try { this.proc.kill("SIGTERM"); } catch { /* already gone */ }
		}, 300).unref();
	}
}

function instructionMode(harness: ExternalHarnessConfig, caps: AcpSessionClientCapabilities): InstructionMode {
	if (harness.instructionChannel === "file") return "file";
	if (harness.instructionChannel === "systemPrompt" && caps.supportsSystemPrompt()) return "systemPrompt";
	return "promptText";
}

/**
 * ACP permissions are allow-by-default: only the five named actions are
 * denied, so the teaching MCP tools stay callable. Keep denies targeted.
 * A blanket `action: "*" effect: deny` also removes MCP tools.
 */
const RESTRICTED_AGENT_MD = `---
description: Restricted teaching agent for the LearnHarness external loop
mode: primary
permissions:
  - action: shell
    resource: "*"
    effect: deny
  - action: edit
    resource: "*"
    effect: deny
  - action: subagent
    resource: "*"
    effect: deny
  - action: webfetch
    resource: "*"
    effect: deny
  - action: websearch
    resource: "*"
    effect: deny
---

You are the LearnHarness teacher. Follow the root AGENTS.md exactly. Use only your own knowledge and the teaching MCP tools. Never run shell commands, edit files, fetch the web, or spawn subagents.`;

function sessionRoot(): string {
	return process.env.LH_EXTERNAL_SESSION_ROOT ?? path.join(os.tmpdir(), "learnharness-external");
}

interface ExternalSessionGlobal {
	__lhExternalByChat?: Map<string, ExternalAcpSession>;
	__lhExternalExitHook?: boolean;
}

const globals = () => globalThis as typeof globalThis & ExternalSessionGlobal;

function ensureExitHook(): void {
	const g = globals();
	if (g.__lhExternalExitHook) return;
	g.__lhExternalExitHook = true;
	process.once("exit", closeAllExternalSessions);
}

/** Release one chat's harness process and ACP session. Idempotent. */
export function closeExternalSession(chatId: string): void {
	globals().__lhExternalByChat?.get(chatId)?.close();
}

/** Release every cached harness. `process.once("exit")` cannot await, so each
 *  child is killed synchronously rather than through the grace timer. */
export function closeAllExternalSessions(): void {
	const g = globals();
	for (const session of [...(g.__lhExternalByChat?.values() ?? [])]) session.close(true);
	g.__lhExternalByChat?.clear();
}

/**
 * One cached harness process + ACP session per LearnHarness teaching chat, at
 * an LH-chosen cwd. The durable LH record stays authoritative; this session is
 * a cache. A dead process is never an error: the next turn creates a fresh
 * session and injects the full previous LH context (D3).
 */
export class ExternalAcpSession {
	readonly chatId: string;
	readonly cwd: string;
	private readonly configDir: string;
	private client?: AcpSessionClient;
	private sessionId = "";
	private started = false;

	constructor(chatId: string) {
		this.chatId = chatId;
		const safeId = chatId.replace(/[^a-zA-Z0-9_-]/g, "_");
		const base = path.join(sessionRoot(), safeId);
		this.cwd = path.join(base, "workspace");
		this.configDir = path.join(base, "config");
	}

	isStarted(): boolean {
		return this.started;
	}

	isAlive(): boolean {
		return this.started && this.sessionId.length > 0 && !!this.client?.isOpen();
	}

	async start(opts: {
		mcpServer: ExternalLoopBridge["mcpServer"];
		history: string;
		instructions: string;
	}): Promise<void> {
		if (this.started) return;
		try {
			await this.open(opts);
		} catch (error) {
			this.close();
			throw error;
		}
	}

	private async open(opts: {
		mcpServer: ExternalLoopBridge["mcpServer"];
		history: string;
		instructions: string;
	}): Promise<void> {
		const harness = resolveHarness();
		fs.mkdirSync(this.cwd, { recursive: true });
		fs.mkdirSync(this.configDir, { recursive: true });
		const context = [
			opts.instructions,
			"",
			"## Session history supplied by the workflow (authoritative)",
			opts.history,
		].join("\n");
		if (harness.instructionChannel === "file") {
			fs.mkdirSync(path.join(this.cwd, ".opencode", "agents"), { recursive: true });
			fs.writeFileSync(path.join(this.cwd, "AGENTS.md"), context);
			fs.writeFileSync(path.join(this.cwd, ".opencode", "agents", "lh-teacher.md"), RESTRICTED_AGENT_MD);
		}

		const childEnv: Record<string, string | undefined> = { ...harness.extraEnv };
		if (harness.configDirEnv) childEnv[harness.configDirEnv.name] = this.configDir;
		this.client = new AcpSessionClient({
			cwd: this.cwd,
			command: harness.command,
			args: [...harness.args],
			env: childEnv,
		});
		await this.client.initialize();
		const caps = this.client.capabilities();
		const mode = instructionMode(harness, caps);
		const newSession: { cwd: string; mcpServers: unknown[]; systemPrompt?: AcpSystemPrompt } = {
			cwd: this.cwd,
			mcpServers: [opts.mcpServer],
		};
		if (mode === "systemPrompt") {
			newSession.systemPrompt = { mode: "append", content: [{ type: "text", text: context }] };
		}
		const created = await this.client.newSession(newSession);
		this.sessionId = String(created.sessionId ?? "");
		if (!this.sessionId) throw new Error(`${harness.id} acp session/new returned no sessionId`);
		if (harness.configOption) {
			await this.client.setConfigOption(this.sessionId, harness.configOption.id, harness.configOption.value);
		}
		this.started = true;
		if (mode === "promptText") {
			await this.client.prompt(this.sessionId, [{ type: "text", text: context }]);
		}
	}

	cancel(): void {
		if (this.client && this.sessionId) this.client.cancel(this.sessionId);
	}

	close(immediate = false): void {
		this.client?.close(immediate);
		this.client = undefined;
		this.sessionId = "";
		this.started = false;
		globals().__lhExternalByChat?.delete(this.chatId);
	}
}

export interface ExternalSessionSpec {
	readonly chatId: string;
	readonly history: string;
	readonly instructions: string;
	readonly mcpServer: ExternalLoopBridge["mcpServer"];
}

/** Warm path: the cached session is reused with no context replay. Cold path
 *  (D3): a fresh session at the LH-chosen cwd receives the full previous
 *  context through the D5 channel. */
export async function ensureExternalSession(
	spec: ExternalSessionSpec,
): Promise<{ session: ExternalAcpSession; coldStart: boolean }> {
	const g = globals();
	ensureExitHook();
	const map = (g.__lhExternalByChat ??= new Map());
	const cached = map.get(spec.chatId);
	if (cached?.isAlive()) return { session: cached, coldStart: false };
	cached?.close(true);
	const fresh = new ExternalAcpSession(spec.chatId);
	map.set(spec.chatId, fresh);
	try {
		await fresh.start({ mcpServer: spec.mcpServer, history: spec.history, instructions: spec.instructions });
	} catch (error) {
		map.delete(spec.chatId);
		throw error;
	}
	return { session: fresh, coldStart: true };
}
