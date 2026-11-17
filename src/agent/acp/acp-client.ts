import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface AcpTextBlock {
	type: "text";
	text: string;
}

export type AcpPromptBlock = AcpTextBlock | Record<string, unknown>;

export interface AcpSystemPrompt {
	mode: "append" | "override" | (string & {});
	content: AcpTextBlock[];
}

export interface AcpUpdate {
	sessionUpdate: string;
	[key: string]: unknown;
}

export interface AcpAgentCapabilities {
	readonly protocolVersion: number;
	readonly agentCapabilities: Record<string, unknown>;
	readonly hasConfigOptions: boolean;
	supportsMethod(method: string): boolean;
	supportsSystemPrompt(): boolean;
	supportsHttpMcp(): boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: {};
}

function advertisedMethods(result: Record<string, unknown>, caps: Record<string, unknown>): ReadonlySet<string> | undefined {
	const raw = result.methods ?? caps.methods ?? asRecord(caps._meta).methods ?? asRecord(result._meta).methods;
	if (!Array.isArray(raw)) return undefined;
	return new Set(raw.filter((method): method is string => typeof method === "string"));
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
 * The only inherited env vars. OpenCode owns model auth, so LH provider keys
 * and tokens must never reach the child. Caller-supplied `extra` is explicit
 * (teacher-session passes OPENCODE_CONFIG_DIR).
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
 * Minimal raw-NDJSON ACP client for `opencode acp`. No SDK dependency: the
 * protocol is newline-delimited JSON-RPC 2.0 over stdio. The client owns the
 * child process and the correlation of responses, notifications, and
 * server-initiated requests. One instance drives one opencode process; a
 * process may host many ACP sessions (session/new).
 */
export class AcpClient {
	private readonly proc: ChildProcessWithoutNullStreams;
	private buffer = "";
	private nextId = 1;
	private readonly pending = new Map<number, { resolve(v: Record<string, unknown>): void; reject(e: Error): void }>();
	private updateHandler: (update: AcpUpdate, sessionId: string) => void = () => {};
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
				console.error("[acp client] server-request handler failed:", error instanceof Error ? error.name : "unknown error");
			});
			return;
		}
		if ("method" in msg) {
			const note = msg as RpcNotification;
			if (note.method === "session/update") {
				const params = note.params ?? {};
				const update = (params.update ?? {}) as AcpUpdate;
				this.updateHandler(update, String(params.sessionId ?? ""));
			}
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

	onUpdate(handler: (update: AcpUpdate, sessionId: string) => void): void {
		this.updateHandler = handler;
	}

	initialize(): Promise<Record<string, unknown>> {
		return this.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: CLIENT_CAPABILITIES,
			clientInfo: { name: "learnharness-acp", version: "0.1.0" },
		}).then((result) => {
			this.initResult = result;
			return result;
		});
	}

	capabilities(): AcpAgentCapabilities {
		const result = asRecord(this.initResult);
		const agentCapabilities = asRecord(result.agentCapabilities);
		const methods = advertisedMethods(result, agentCapabilities);
		return {
			protocolVersion: typeof result.protocolVersion === "number" ? result.protocolVersion : 0,
			agentCapabilities,
			hasConfigOptions: configOptionsAdvertised(result, agentCapabilities),
			supportsMethod: (method) => methods === undefined ? true : methods.has(method),
			supportsSystemPrompt: () => {
				const advertised = asRecord(agentCapabilities.sessionCapabilities).systemPrompt;
				return advertised !== null && typeof advertised === "object" && !Array.isArray(advertised);
			},
			supportsHttpMcp: () => asRecord(agentCapabilities.mcpCapabilities).http === true,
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

	steer(sessionId: string, blocks: AcpPromptBlock[], method = "_session/steering"): Promise<Record<string, unknown>> {
		if (!this.capabilities().supportsMethod(method)) return Promise.resolve({});
		return this.request(method, { sessionId, prompt: blocks });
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
