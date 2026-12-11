import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { BRIDGE_NAME, BRIDGE_TOOL_NAMES } from "./pose-bridge.ts";

export interface AcpTextBlock {
	type: "text";
	text: string;
}

export type AcpPromptBlock = AcpTextBlock | Record<string, unknown>;

export interface AcpUpdate {
	sessionUpdate: string;
	[key: string]: unknown;
}

export interface AcpConfigOption {
	id?: string;
	currentValue?: unknown;
	options?: Array<{ value?: unknown; [key: string]: unknown }>;
	[key: string]: unknown;
}


/** Default bound for initialize/session-new/set_config_option. The start
 *  sequence must never hang a turn claim on a wedged-but-live child; the
 *  prompt deadline (teacher-session) is separate and much longer. */
export const ACP_START_TIMEOUT_MS = 30_000;

/** JSON-RPC error from the ACP agent, preserving the wire code/message
 *  instead of flattening to an opaque string. */
export class AcpRpcError extends Error {
	readonly code?: string | number;

	constructor(raw: unknown) {
		const rec = (raw && typeof raw === "object" ? raw : {}) as { code?: unknown; message?: unknown };
		super(typeof rec.message === "string" ? rec.message : JSON.stringify(raw));
		this.name = "AcpRpcError";
		this.code = typeof rec.code === "string" || typeof rec.code === "number" ? rec.code : undefined;
	}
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
	private readonly command: string;
	private exitHandler: ((error: Error) => void) | undefined;
	private buffer = "";
	private nextId = 1;
	private readonly configOptionsBySession = new Map<string, AcpConfigOption[]>();
	private readonly pending = new Map<number, { resolve(v: Record<string, unknown>): void; reject(e: Error): void; timer?: NodeJS.Timeout }>();
	private updateHandler: (update: AcpUpdate, sessionId: string) => void = () => {};
	private closed = false;
	private exited = false;

	constructor(opts: {
		cwd: string;
		env?: Record<string, string | undefined>;

		command?: string;
		spawn?: typeof spawn;
	}) {
		const spawnFn = opts.spawn ?? spawn;
		this.command = opts.command ?? "opencode";
		this.proc = spawnFn(this.command, ["acp"], {
			cwd: opts.cwd,
			env: acpChildEnv(opts.env) as NodeJS.ProcessEnv,
			stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
			// Own process group so close/reap can kill the tree, not just the agent.
			detached: process.platform !== "win32",
		});
		this.proc.stdout.on("data", (chunk) => this.onData(chunk));
		// Drain child stderr silently: no production consumer exists, and an
		// undrained pipe would block the child once its buffer fills.
		this.proc.stderr.resume();
		this.proc.on("error", (error) => this.handleExit(error));
		this.proc.on("exit", () => this.handleExit());
	}

	private handleExit(reason?: Error): void {
		if (this.exited) return;
		this.exited = true;
		this.closed = true;
		const err = (reason as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
			? new Error(`failed to spawn "${this.command}" (ENOENT): install OpenCode or set LH_TEACH_DRIVER=pi`)
			: reason ?? new Error("opencode acp process exited");
		for (const p of this.pending.values()) p.reject(err);
		this.pending.clear();
		try {
			this.exitHandler?.(err);
		} catch (error) {
			console.error("[acp client] exit handler failed:", error instanceof Error ? error.name : "unknown error");
		}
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
				if (msg.error) p.reject(new AcpRpcError(msg.error));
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
				// config_option_update arrives async after session/new (the
				// advertised catalog refreshes); retain it like session/new's.
				const options = (update as { configOptions?: AcpConfigOption[] }).configOptions;
				if (Array.isArray(options)) this.storeConfigOptions(String(params.sessionId ?? ""), options);
				this.updateHandler(update, String(params.sessionId ?? ""));
			}
		}
	}

	private async answerServerRequest(msg: RpcNotification & { id: number }): Promise<void> {
		let result: Record<string, unknown> = {};
		try {
			if (msg.method === "session/request_permission") {
				result = this.permissionOutcome(msg.params);
			} else if (msg.method === "elicitation/create") {
				result = { action: "decline" };
			}
			this.sendRaw({ jsonrpc: "2.0", id: msg.id, result });
		} catch {
			result = { action: "decline" };
			this.sendRaw({ jsonrpc: "2.0", id: msg.id, result });
		}
	}

	/**
	 * Only DECLARED bridge tools are auto-allowed (pose_question, web_search,
	 * web_fetch, plan_init; the restricted agent definition already denies
	 * shell/edit/subagent/native web/skills). Identity comes from structured
	 * fields only (title / rawInput tool name) — never free-form rawInput
	 * text, which a foreign tool could spoof by mentioning a bridge tool in a
	 * command. Accepted shapes: `lh-teacher-bridge/<tool>` and
	 * `lh-teacher-bridge:<tool>` for a declared tool, plus the legacy pose
	 * forms `pose_question`, `<prefix>/pose_question`,
	 * `<prefix>:pose_question` (bare pose forms keep the native-kind guard).
	 * Declared ids get a per-tool kind policy: execute/edit-style kinds are
	 * rejected, MCP-ish read kinds pass for the web tools, and plan_init
	 * (which writes) accepts only a neutral kind. OpenCode advertises option
	 * ids once/always/reject. Only `once` is selected; without it the request
	 * is rejected (never persisted allow). */
	private permissionOutcome(params: RpcNotification["params"]): Record<string, unknown> {
		return permissionOutcomeFor(params);
	}
	private sendRaw(obj: unknown): void {
		if (this.closed) return;
		try {
			this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
		} catch (error) {
			this.handleExit(error instanceof Error ? error : new Error("acp stdin write failed"));
		}
	}

	private request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
		if (this.exited) return Promise.reject(new Error("opencode acp process exited"));
		if (this.closed) return Promise.reject(new Error("opencode acp client closed"));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const settleResolve = (value: Record<string, unknown>) => { clearTimeout(entry.timer); resolve(value); };
			const settleReject = (error: Error) => { clearTimeout(entry.timer); reject(error); };
			const entry: { resolve(v: Record<string, unknown>): void; reject(e: Error): void; timer?: NodeJS.Timeout } = { resolve: settleResolve, reject: settleReject };
			if (timeoutMs !== undefined) {
				entry.timer = setTimeout(() => {
					this.pending.delete(id);
					if (method === "session/prompt" || method === "_session/steering") this.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: params.sessionId } });
					reject(new Error(`opencode acp ${method} timed out after ${timeoutMs}ms`));
				}, timeoutMs);
				entry.timer.unref?.();
			}
			this.pending.set(id, entry);
			this.sendRaw({ jsonrpc: "2.0", id, method, params });
		});
	}

	onUpdate(handler: (update: AcpUpdate, sessionId: string) => void): void {
		this.updateHandler = handler;
	}

	/** Notified once when the child exits on its own (or fails to spawn), so
	 *  the owner can forget the dead process instead of reusing it. */
	onExit(handler: (error: Error) => void): void {
		this.exitHandler = handler;
	}

	initialize(timeoutMs?: number): Promise<Record<string, unknown>> {
		return this.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: CLIENT_CAPABILITIES,
			clientInfo: { name: "learnharness-acp", version: "0.1.0" },
		}, timeoutMs);
	}


	private storeConfigOptions(sessionId: string, options: AcpConfigOption[]): void {
		if (sessionId) this.configOptionsBySession.set(sessionId, options);
	}

	/** Latest retained configOptions for a session (session/new + async updates). */
	configOptions(sessionId: string): AcpConfigOption[] {
		return this.configOptionsBySession.get(sessionId) ?? [];
	}

	/** Poll retained options until one satisfies matches (async catalog
	 *  updates land after session/new) or the deadline passes. */
	async waitForConfigOption(
		sessionId: string,
		configId: string,
		matches: (option: AcpConfigOption) => boolean,
		timeoutMs = 3_000,
		pollMs = 25,
	): Promise<AcpConfigOption | undefined> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const option = this.configOptions(sessionId).find((o) => o.id === configId);
			if (option && matches(option)) return option;
			if (Date.now() >= deadline) return undefined;
			await new Promise((resolve) => setTimeout(resolve, pollMs));
		}
	}

	newSession(opts: { cwd: string; mcpServers: unknown[] }, timeoutMs?: number): Promise<Record<string, unknown>> {
		return this.request("session/new", {
			cwd: opts.cwd,
			mcpServers: opts.mcpServers,
			autoloadCommands: false,
		}, timeoutMs).then((result) => {
			const options = result.configOptions as AcpConfigOption[] | undefined;
			if (Array.isArray(options)) this.storeConfigOptions(String(result.sessionId ?? ""), options);
			return result;
		});
	}

	setConfigOption(sessionId: string, configId: string, value: string, timeoutMs?: number): Promise<Record<string, unknown>> {
		return this.request("session/set_config_option", { sessionId, configId, value }, timeoutMs).then((result) => {
			const options = result.configOptions as AcpConfigOption[] | undefined;
			if (Array.isArray(options)) this.storeConfigOptions(sessionId, options);
			return result;
		});
	}

	prompt(sessionId: string, blocks: AcpPromptBlock[], timeoutMs?: number): Promise<Record<string, unknown>> {
		return this.request("session/prompt", { sessionId, prompt: blocks }, timeoutMs);
	}

	steer(sessionId: string, blocks: AcpPromptBlock[], timeoutMs?: number): Promise<Record<string, unknown>> {
		return this.request("_session/steering", { sessionId, prompt: blocks }, timeoutMs);
	}

	cancel(sessionId: string): void {
		this.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
	}

	/** Signal the child's whole process group (detached spawn); falls back
	 *  to the child alone when the group is already gone. */
	private killChild(signal: NodeJS.Signals): void {
		const pid = this.proc.pid;
		if (pid && process.platform !== "win32") {
			try { process.kill(-pid, signal); return; } catch { /* group gone; fall through */ }
		}
		try { this.proc.kill(signal); } catch { /* already gone */ }
	}

	/** True while any member of the child's process group is alive. The
	 *  leader obeying SIGTERM must not spare a SIGTERM-ignoring descendant,
	 *  so escalation gates on the group, not the leader alone. */
	private groupAlive(): boolean {
		const pid = this.proc.pid;
		if (!pid) return false;
		if (process.platform !== "win32") {
			try { process.kill(-pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
		}
		return this.proc.exitCode === null && this.proc.signalCode === null;
	}

	/** `immediate` skips the grace timer for process-exit cleanup, where a
	 *  deferred kill would never run. Limitation: on the process-exit hook the
	 *  SIGKILL escalation timer cannot fire (event loop is closing); stdin EOF
	 *  plus the synchronous group SIGTERM are the mitigation there. Normal
	 *  close paths get the full SIGTERM->grace->SIGKILL escalation. */
	close(immediate = false): void {
		if (this.closed) return;
		this.closed = true;
		const err = new Error("opencode acp client closed");
		for (const p of this.pending.values()) p.reject(err);
		this.pending.clear();
		try { this.proc.stdin.end(); } catch { /* already gone */ }
		if (immediate) {
			this.killChild("SIGTERM");
			// Escalate so a SIGTERM-ignoring child/group cannot outlive close.
			setTimeout(() => { if (this.groupAlive()) this.killChild("SIGKILL"); }, 300).unref();
			return;
		}
		setTimeout(() => {
			this.killChild("SIGTERM");
			setTimeout(() => { if (this.groupAlive()) this.killChild("SIGKILL"); }, 300).unref();
		}, 300).unref();
	}
}

/** Pure permission decision for one session/request_permission (exported for
 *  tests). Declared bridge ids are the only auto-allowed tools. */
export function permissionOutcomeFor(params: RpcNotification["params"]): Record<string, unknown> {
	const toolCall = (params?.toolCall ?? {}) as { title?: unknown; kind?: unknown; rawInput?: unknown };
	const kind = typeof toolCall.kind === "string" ? toolCall.kind : "";
	const deniedKinds = new Set(["execute", "shell", "read", "edit", "delete", "move", "fetch", "webfetch", "websearch", "search"]);
	const raw = (toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : {}) as Record<string, unknown>;
	const rawName = [raw.tool, raw.name, raw.toolName].find((v): v is string => typeof v === "string");
	const title = typeof toolCall.title === "string" ? toolCall.title : "";
	const isPoseId = (id: string) => id === "pose_question" || id.endsWith("/pose_question") || id.endsWith(":pose_question");
	const declaredBridgeId = (id: string) => {
		const prefix = id.startsWith(BRIDGE_NAME + "/") ? BRIDGE_NAME + "/" : id.startsWith(BRIDGE_NAME + ":") ? BRIDGE_NAME + ":" : undefined;
		if (!prefix) return false;
		return (BRIDGE_TOOL_NAMES as readonly string[]).includes(id.slice(prefix.length));
	};
	const identities = [title, rawName ?? ""];
	const bridgeToolOf = (id: string): string | undefined => {
		const prefix = id.startsWith(BRIDGE_NAME + "/") ? BRIDGE_NAME + "/" : id.startsWith(BRIDGE_NAME + ":") ? BRIDGE_NAME + ":" : undefined;
		if (!prefix) return undefined;
		const tool = id.slice(prefix.length);
		return (BRIDGE_TOOL_NAMES as readonly string[]).includes(tool) ? tool : undefined;
	};
	// Kind guard per bridge tool: a declared id is not a blank cheque. Pose keeps
	// the original "anything but a native dangerous kind" rule; the read-only web
	// tools accept the MCP-ish labels; plan_init writes to the record, so only a
	// neutral kind may pass. A native-looking execute/edit kind on a declared id
	// is rejected.
	const bridgeKinds: Record<string, "legacy" | Set<string>> = {
		pose_question: "legacy",
		web_search: new Set(["", "other", "websearch", "search", "fetch"]),
		web_fetch: new Set(["", "other", "fetch", "webfetch", "read"]),
		plan_init: new Set(["", "other"]),
	};
	const declaredTool = identities.map(bridgeToolOf).find((v): v is string => v !== undefined);
	const declaredAllowed = declaredTool !== undefined && (bridgeKinds[declaredTool] === "legacy" ? !deniedKinds.has(kind) : bridgeKinds[declaredTool]!.has(kind));
	const barePoseAllowed = !deniedKinds.has(kind) && identities.some(isPoseId);
	const isBridge = declaredAllowed || barePoseAllowed;
	if (!isBridge) return { outcome: { outcome: "rejected" } };
	const options = ((params?.options ?? []) as Array<{ optionId?: string; kind?: string }>);
	// Once-only: select only an advertised single-use allow. Anything else
	// (always, allow_always, no options) is rejected rather than silently
	// persisted as a standing permission.
	const once = options.find((o) => o.optionId === "once");
	if (!once) return { outcome: { outcome: "rejected" } };
	return { outcome: { outcome: "selected", optionId: once.optionId } };
}
