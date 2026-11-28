import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface AcpTextBlock {
	type: "text";
	text: string;
}

export type AcpPromptBlock = AcpTextBlock | Record<string, unknown>;

export interface AcpUpdate {
	sessionUpdate: string;
	[key: string]: unknown;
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
	private promptResolvers = new Map<number, { resolve(v: Record<string, unknown>): void; reject(e: Error): void }>();
	private closed = false;

	constructor(opts: { cwd: string; env?: Record<string, string | undefined>; onStderr?: (line: string) => void }) {
		this.proc = spawn("opencode", ["acp"], {
			cwd: opts.cwd,
			env: { ...process.env, ...(opts.env ?? {}) },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc.stdout.on("data", (chunk) => this.onData(chunk));
		this.proc.stderr.on("data", (chunk) => opts.onStderr?.(chunk.toString()));
		this.proc.on("exit", () => this.onExit());
	}

	private onExit(): void {
		this.closed = true;
		const err = new Error("opencode acp process exited");
		for (const p of this.pending.values()) p.reject(err);
		for (const p of this.promptResolvers.values()) p.reject(err);
		this.pending.clear();
		this.promptResolvers.clear();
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
			if (msg.result && "stopReason" in msg.result) {
				const resolver = this.promptResolvers.get(msg.id);
				if (resolver) {
					this.promptResolvers.delete(msg.id);
					resolver.resolve(msg.result as Record<string, unknown>);
				}
			}
			return;
		}
		if ("method" in msg && "id" in msg) {
			void this.answerServerRequest(msg as RpcNotification & { id: number });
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
		let result: Record<string, unknown> = {};
		try {
			if (msg.method === "session/request_permission") {
				const options = ((msg.params?.options ?? []) as Array<{ optionId?: string; kind?: string }>);
				const pick = options.find((o) => o.optionId === "allow_once") ?? options.find((o) => o.kind === "allow_once") ?? options[0];
				result = { outcome: { outcome: "selected", optionId: pick?.optionId ?? "allow_once" } };
			} else if (msg.method === "elicitation/create") {
				result = { action: "decline" };
		}
		} catch {
			result = { action: "decline" };
		}
		this.sendRaw({ jsonrpc: "2.0", id: msg.id, result });
	}

	private sendRaw(obj: unknown): void {
		if (this.closed) return;
		this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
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
		});
	}

	newSession(opts: { cwd: string; mcpServers: unknown[] }): Promise<Record<string, unknown>> {
		return this.request("session/new", {
			cwd: opts.cwd,
			mcpServers: opts.mcpServers,
			autoloadCommands: false,
		});
	}

	setConfigOption(sessionId: string, configId: string, value: string): Promise<Record<string, unknown>> {
		return this.request("session/set_config_option", { sessionId, configId, value });
	}

	prompt(sessionId: string, blocks: AcpPromptBlock[]): Promise<Record<string, unknown>> {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.promptResolvers.set(id, { resolve, reject });
			this.pending.set(id, { resolve: (v) => { if (!("stopReason" in v)) resolve(v); }, reject });
			this.sendRaw({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId, prompt: blocks } });
		});
	}

	steer(sessionId: string, blocks: AcpPromptBlock[]): Promise<Record<string, unknown>> {
		return this.request("_session/steering", { sessionId, prompt: blocks });
	}

	cancel(sessionId: string): void {
		this.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		try { this.proc.stdin.end(); } catch { /* already gone */ }
		setTimeout(() => {
			try { this.proc.kill("SIGTERM"); } catch { /* already gone */ }
		}, 300).unref();
	}
}
