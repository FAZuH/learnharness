/**
 * Process-global MCP connection manager. One lazy client per enabled server,
 * bounded connects, cached tools, capped retry backoff. A broken server is
 * marked degraded and never blocks a chat turn: warm() catches every failure.
 */

import { McpClient, StdioTransport, StreamableHttpTransport, type Tool } from "@earendil-works/pi-mcp";
import packageJson from "../../../package.json";
import { entryRecord, McpConfigError, readMcpConfig, sanitizeMcpError, type McpConfig, type McpServerEntry, type McpStatusMap, type McpToolSource, type McpServerState } from "./config.ts";

const CONNECT_TIMEOUT_MS = 8000;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_BACKOFF_MS = 30000;

// Electron's Node runs stdio servers with its own binary; `node` is not on the
// AppImage's PATH, so substitute process.execPath and run it as plain Node.
function stdioCommand(command: string, env: Record<string, string> | undefined): { command: string; env: Record<string, string> | undefined } {
	if (process.versions.electron && (command === "node" || /\/node$/.test(command))) {
		return { command: process.execPath, env: { ...env, ELECTRON_RUN_AS_NODE: "1" } };
	}
	return { command, env };
}

interface Connection {
	key: string;
	config: McpServerEntry;
	client: McpClient;
	tools: Tool[];
	state: McpServerState;
	error?: string;
	failures: number;
	nextRetryAt: number;
	closing: boolean;
	/** True once this client has been attempted; a closed client is never reused. */
	attempted: boolean;
	/** Disposers for the onClose/onError listeners attached to conn.client. */
	disposers: (() => void)[];
	/** Shared promise for an in-flight connect, so parallel callers cannot double-connect. */
	inFlight?: Promise<void>;
}

class McpManager {
	private readonly connections = new Map<string, Connection>();
	/** Last malformed-config message, surfaced through GET /api/mcp instead of a 500. */
	configError?: string;
	/** Shared shutdown task; concurrent closeAll callers wait for the same close. */
	private closingAll?: Promise<void>;

	/** Reconcile against a new config: drop removed/disabled/changed servers,
	 *  leave unchanged connections alive. */
	reconfigure(config: McpConfig): void {
		for (const [name, conn] of [...this.connections]) {
			const entry = config.mcpServers[name];
			const key = entry ? configKey(entry) : "";
			if (!entry || entry.enabled === false || key !== conn.key) {
				this.drop(name, conn);
			}
		}
		for (const [name, entry] of Object.entries(config.mcpServers)) {
			if (entry.enabled === false) continue;
			const existing = this.connections.get(name);
			if (!existing) this.connections.set(name, this.blank(name, entry));
		}
	}

	private blank(name: string, entry: McpServerEntry): Connection {
		return {
			key: configKey(entry), config: entry, client: this.newClient(), tools: [],
			state: "idle", failures: 0, nextRetryAt: 0, closing: false,
			attempted: false, disposers: [],
		};
	}

	private newClient(): McpClient {
		return new McpClient({ name: "LearnHarness", version: packageJson.version, requestTimeoutMs: CONNECT_TIMEOUT_MS });
	}

	private detach(conn: Connection): void {
		for (const off of conn.disposers) off();
		conn.disposers = [];
	}

	private drop(name: string, conn: Connection): void {
		this.connections.delete(name);
		conn.closing = true;
		this.detach(conn);
		void conn.client.close().catch(() => {});
	}

	/** Malformed config degrades to an empty set; the message reaches the UI
	 *  through configError, never as a 500 from GET /api/mcp. */
	private readConfig(): McpConfig {
		try {
			const config = readMcpConfig();
			this.configError = undefined;
			return config;
		} catch (error) {
			if (!(error instanceof McpConfigError)) throw error;
			this.configError = sanitizeMcpError(error.message);
			return { version: 1, mcpServers: {} };
		}
	}

	/** Connect all enabled servers that need it. Bounded per server; failures
	 *  are recorded, never thrown at the caller. */
	async warm(): Promise<void> {
		this.reconfigure(this.readConfig());
		const now = Date.now();
		const due = [...this.connections].filter(([, conn]) =>
			!conn.inFlight && conn.state !== "connected" && conn.nextRetryAt <= now);
		await Promise.all(due.map(([name]) => this.beginConnect(name)));
	}

	/** One connect per server at a time. Concurrent callers share the promise. */
	private beginConnect(name: string): Promise<void> {
		const conn = this.connections.get(name);
		if (!conn) return Promise.resolve();
		if (conn.inFlight) return conn.inFlight;
		const task = this.connect(name, conn).catch(error => this.degrade(name, error, conn));
		conn.inFlight = task;
		const clear = () => { if (conn.inFlight === task) conn.inFlight = undefined; };
		void task.then(clear, clear);
		return task;
	}

	private async connect(name: string, conn: Connection): Promise<void> {
		const entry = conn.config;
		const raw = entryRecord(entry);
		const timeoutMs = typeof entry.timeout === "number" && entry.timeout > 0 ? entry.timeout * 1000 : DEFAULT_TIMEOUT_MS;
		const command = raw.command as string | undefined;
		const headers = raw.headers as Record<string, string> | undefined;
		const transport = command !== undefined
			? (() => {
				const shimmed = stdioCommand(command, raw.env as Record<string, string> | undefined);
				return new StdioTransport({
					command: shimmed.command,
					args: raw.args as string[] | undefined,
					cwd: raw.cwd as string | undefined,
					env: shimmed.env,
					stderr: "pipe",
				});
			})()
			: new StreamableHttpTransport({ url: raw.url as string, headers });
		this.detach(conn);
		if (conn.attempted) {
			void conn.client.close().catch(() => {});
			conn.client = this.newClient();
		}
		conn.attempted = true;
		const client = conn.client;
		conn.state = "connecting";
		conn.error = undefined;
		const live = () => !conn.closing && this.connections.get(name) === conn;
		conn.disposers = [
			client.onClose(() => { if (live()) this.degrade(name, new Error("Connection closed"), conn); }),
			client.onError(error => { if (live()) this.degrade(name, error, conn); }),
		];
		try {
			await client.connect(transport);
			if (!live()) { this.detach(conn); await client.close(); return; }
			conn.tools = await client.listTools({ timeoutMs });
			conn.state = "connected";
			conn.error = undefined;
			conn.failures = 0;
			conn.nextRetryAt = 0;
		} catch (error) {
			conn.closing = true;
			this.detach(conn);
			void client.close().catch(() => {});
			if (this.connections.get(name) === conn) {
				conn.client = this.newClient();
				conn.attempted = false;
				conn.closing = false;
			}
			throw error;
		}
	}

	private degrade(name: string, error: unknown, expected?: Connection): void {
		const conn = this.connections.get(name);
		if (!conn || conn.closing || (expected && conn !== expected)) return;
		conn.state = "degraded";
		conn.error = sanitizeMcpError(error instanceof Error ? error.message : String(error), conn.config);
		conn.tools = [];
		conn.failures++;
		conn.nextRetryAt = Date.now() + Math.min(1000 * 2 ** Math.min(conn.failures, 10), MAX_BACKOFF_MS);
	}

	status(): McpStatusMap {
		const map: McpStatusMap = {};
		for (const [name, conn] of this.connections) {
			map[name] = {
				state: conn.state,
				toolCount: conn.tools.length,
				...(conn.error ? { error: conn.error } : {}),
			};
		}
		for (const name of Object.keys(this.readConfig().mcpServers)) {
			map[name] ??= { state: "disabled", toolCount: 0 };
		}
		return map;
	}

	healthySources(): McpToolSource[] {
		const sources: McpToolSource[] = [];
		for (const [name, conn] of this.connections) {
			if (conn.state !== "connected") continue;
			const timeoutMs = typeof conn.config.timeout === "number" && conn.config.timeout > 0 ? conn.config.timeout * 1000 : DEFAULT_TIMEOUT_MS;
			sources.push({
				serverName: name,
				description: conn.config.description,
				client: conn.client,
				tools: conn.tools,
				timeoutMs,
				config: conn.config,
			});
		}
		return sources;
	}

	async reload(): Promise<McpStatusMap> {
		await this.warm();
		return this.status();
	}

	async closeAll(): Promise<void> {
		if (this.closingAll) return this.closingAll;
		const task = this.closeConnections().finally(() => { this.closingAll = undefined; });
		this.closingAll = task;
		return task;
	}

	private async closeConnections(): Promise<void> {
		const all = [...this.connections];
		this.connections.clear();
		await Promise.all(all.map(([, conn]) => {
			conn.closing = true;
			this.detach(conn);
			return conn.client.close().catch(() => {});
		}));
	}
}

function configKey(entry: McpServerEntry): string {
	return JSON.stringify(entry);
}

interface McpGlobal { __lhMcp?: McpManager }
const globalHolder = globalThis as typeof globalThis & McpGlobal;
export const mcpManager: McpManager = globalHolder.__lhMcp ??= new McpManager();
