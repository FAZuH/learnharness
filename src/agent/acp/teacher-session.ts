import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ACP_START_TIMEOUT_MS, AcpClient, type AcpPromptBlock, type AcpUpdate } from "./acp-client.ts";
import { getOpenCodeInstallation, OPENCODE_ACP_MINIMUM_VERSION } from "./binary.ts";
import { createPoseBridge, type BridgeToolCall, type BridgeToolDefinition, type BridgeToolResult, type PoseBridge, type PoseCall } from "./pose-bridge.ts";
import { composeAgentsMd, RESTRICTED_AGENT_MD } from "./instructions.ts";

interface SessionGlobal {
	__lhAcpBridge?: Promise<PoseBridge>;
	__lhAcpByChat?: Map<string, AcpTeacherSession>;
	__lhAcpBySessionId?: Map<string, AcpTeacherSession>;
	__lhAcpExitHook?: boolean;
}

const globals = () => globalThis as typeof globalThis & SessionGlobal;

/** Session-cache bounds (precedents: 4-session / 10-minute idle caps in
 *  external ACP harnesses). Busy sessions are never evicted; the cache may
 *  exceed the bound only while every kept session is busy. */
/** Default per-prompt deadline; LH_ACP_PROMPT_TIMEOUT_MS overrides (>0). */
export const ACP_PROMPT_TIMEOUT_MS = 600_000;

export const ACP_SESSION_MAX = 4;
export const ACP_SESSION_IDLE_TTL_MS = 10 * 60 * 1000;

/** Release one chat's cached ACP process and session. Idempotent. */
export function closeAcpSession(chatId: string): void {
	globals().__lhAcpByChat?.get(chatId)?.close();
}

/** Release all cached ACP processes. `process.once("exit")` cannot await, so
 *  each child is killed synchronously rather than through the grace timer. */
export function closeAllAcpSessions(): void {
	const g = globals();
	for (const session of [...(g.__lhAcpByChat?.values() ?? [])]) session.close(true);
	g.__lhAcpByChat?.clear();
	g.__lhAcpBySessionId?.clear();
}

function ensureExitHook(): void {
	const g = globals();
	if (g.__lhAcpExitHook) return;
	g.__lhAcpExitHook = true;
	process.once("exit", closeAllAcpSessions);
}

/** Parse a positive millisecond env override, else the default. */
function envTimeoutMs(name: string, fallback: number): number {
	const raw = Number(process.env[name]);
	return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

export function sessionRoot(): string {
	return process.env.LH_ACP_SESSION_ROOT ?? path.join(os.tmpdir(), "learnharness-acp");
}

/** Transcript cache files hold the full chat history: owner-only, enforced
 *  even when rewriting a file that already exists with wider permissions. */
function writePrivate(file: string, content: string): void {
	fs.writeFileSync(file, content, { mode: 0o600 });
	fs.chmodSync(file, 0o600);
}

/** Remove a released session's transcript cache. close() kills the child
 *  first; this is the rm half of release. */
function removeSessionFiles(base: string): void {
	try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* already gone */ }
}

function bridge(): Promise<PoseBridge> {
	const g = globals();
	return (g.__lhAcpBridge ??= createPoseBridge());
}


/** Route a bridge pose to the ACP session it belongs to. False = unrouted. */
function dispatchPose(call: PoseCall): boolean {
	const session = globals().__lhAcpBySessionId?.get(call.sessionId);
	if (!session) return false;
	session.deliverPose(call);
	return true;
}

/** Route a non-pose bridge tool call by its ACP session id. The session's
 *  handler (bound by the server-side turn) owns execution; an unknown
 *  session or unbound handler is a tool error, never an execution. */
async function dispatchBridgeTool(call: BridgeToolCall): Promise<BridgeToolResult> {
	const session = globals().__lhAcpBySessionId?.get(call.sessionId);
	const result = await session?.deliverBridgeCall(call);
	return result ?? { content: [{ type: "text", text: JSON.stringify({ ok: false, error: `no ACP session is routed for ${call.tool}` }) }], isError: true };
}

/** Opted-in ACP driver cannot run: no qualifying opencode binary. Surfaced
 *  verbatim on the turn so the learner sees the remedy, never a silent
 *  fallback to another driver. */
export class AcpUnavailableError extends Error {}

/** The pose bridge stopped answering before a prompt: fail the turn loudly
 *  instead of letting the model emit a textual tool call nobody receives. */
export class BridgeUnreachableError extends Error {}

export function isReplayablePromptError(error: unknown): boolean {
	// Bridge-unreachable is deliberately NOT replayable: respawning reuses
	// the same process-global bridge, so a replay would just fail again.
	if (error instanceof BridgeUnreachableError) return false;
	const message = error instanceof Error ? error.message : "";
	return /process exited|client closed|not started/i.test(message);
}

export interface StartOptions {
	chatId: string;
	history: string;
	firstStep: string;
	enabledSegmentKeys?: Record<string, boolean>;
	pluginInstructions?: readonly string[];
	/** Pin this session's model config option to an advertised value. */
	modelId?: string;
}

/**
 * One cached `opencode acp` process + session per LearnHarness teaching chat.
 * The durable LH record stays authoritative; this session is a cache and may
 * be discarded at any time (history is re-injected on the next start).
 */
export class AcpTeacherSession {
	readonly chatId: string;
	private base = "";
	private cwd = "";
	private configDir = "";
	private client?: AcpClient;
	private sessionId = "";
	private started = false;
	private busy = false;
	private fingerprint = "";
	private lastUsedAt = Date.now();
	private updateHandler: (update: AcpUpdate, sessionId: string) => void = () => {};
	private history: string;

	constructor(chatId: string, history: string) {
		this.chatId = chatId;
		this.history = history;
	}

	private touch(): void {
		this.lastUsedAt = Date.now();
	}

	/** Cache-eviction authority (bounds/TTL sweeps read this). */
	lastActivityAt(): number {
		return this.lastUsedAt;
	}

	/** Configuration fingerprint (binary/version, model pin, agent definition,
	 *  session root). A change cold-restarts the session instead of leaving a
	 *  kept process serving stale configuration. History is NOT included: it
	 *  refreshes per turn via updateStep by design. */
	private async fingerprintFor(opts: StartOptions): Promise<string> {
		const installation = await getOpenCodeInstallation();
		return createHash("sha256")
			.update(JSON.stringify({
				binary: installation.binary,
				version: installation.status.version,
				pin: opts.modelId ?? "",
				agent: RESTRICTED_AGENT_MD,
				root: sessionRoot(),
			}))
			.digest("hex");
	}

	/** Prod reuse check (consulted by acp-turn before every prompt): a kept
	 *  session whose configuration fingerprint changed must cold-restart
	 *  instead of prompting stale config. Busy sessions never restart here. */
	async needsRestart(opts: StartOptions): Promise<boolean> {
		if (!this.started || this.busy) return false;
		return (await this.fingerprintFor(opts)) !== this.fingerprint;
	}

	async start(opts: StartOptions): Promise<void> {
		const fingerprint = await this.fingerprintFor(opts);
		if (this.started && this.busy) return;
		if (this.started && fingerprint === this.fingerprint) return;
		if (this.started) this.close();
		try {
			this.fingerprint = fingerprint;
			await this.startSession(opts);
			this.touch();
		} catch (error) {
			this.close();
			throw error;
		}
	}

	private async startSession(opts: StartOptions): Promise<void> {
		const safeId = this.chatId.replace(/[^a-zA-Z0-9_-]/g, "_");
		const base = path.join(sessionRoot(), safeId);
		this.base = base;
		this.cwd = path.join(base, "workspace");
		this.configDir = path.join(base, "config");
		fs.mkdirSync(this.cwd, { recursive: true, mode: 0o700 });
		fs.mkdirSync(path.join(this.cwd, ".opencode", "agents"), { recursive: true, mode: 0o700 });
		fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
		writePrivate(path.join(this.cwd, "AGENTS.md"), composeAgentsMd({
			history: this.history,
			step: opts.firstStep,
			enabledSegmentKeys: opts.enabledSegmentKeys,
			pluginInstructions: opts.pluginInstructions,
		}));
		writePrivate(path.join(this.cwd, ".opencode", "agents", "lh-teacher.md"), RESTRICTED_AGENT_MD);

		const installation = await getOpenCodeInstallation();
		if (!installation.binary || installation.status.state !== "meets-minimum") {
			throw new AcpUnavailableError(
				`OpenCode ACP is enabled but no opencode >= ${OPENCODE_ACP_MINIMUM_VERSION} binary was found (${installation.status.state}). Install OpenCode or disable the ACP driver (LH_TEACH_DRIVER=pi).`,
			);
		}
		const poseBridge = await bridge();
		poseBridge.setPoseHandler(dispatchPose);
		poseBridge.setToolDefinitions(this.bridgeTools);
		poseBridge.setToolHandler(dispatchBridgeTool);
		this.client = new AcpClient({
			command: installation.binary,
			cwd: this.cwd,
			// Defense in depth for skill discovery: the HOME compat roots
			// (~/.claude/skills) are outside OPENCODE_CONFIG_DIR, so the
			// restricted agent's skill deny rule is the primary lock and this
			// env flag empties the .claude compatibility list as well.
			env: { OPENCODE_CONFIG_DIR: this.configDir, OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1" },
		});
		this.watchClient(this.client);
		this.client.onUpdate((update, sessionId) => this.updateHandler(update, sessionId));
		await this.client.initialize(this.startTimeoutMs());
		const created = await this.client.newSession({
			cwd: this.cwd,
			mcpServers: [poseBridge.mcpServer],
		}, this.startTimeoutMs());
		this.sessionId = String(created.sessionId ?? "");
		if (!this.sessionId) throw new Error("opencode acp session/new returned no sessionId");
		await this.client.setConfigOption(this.sessionId, "mode", "lh-teacher", this.startTimeoutMs());
		const pin = opts.modelId;
		if (pin) {
			// The advertised catalog can arrive async (config_option_update
			// after session/new); wait for the pin to be advertised instead
			// of racing it with an immediate set_config_option.
			const advertised = (option: { options?: Array<{ value?: unknown }> }) =>
				(option.options ?? []).some((o) => o.value === pin);
			const option = await this.client.waitForConfigOption(this.sessionId, "model", advertised);
			if (!option) {
				throw new AcpUnavailableError(
					"OpenCode ACP model pin \"" + pin + "\" is not advertised by this session. Advertise it in OpenCode config, correct the pin in Settings, or unset LH_ACP_MODEL.",
				);
			}
			if (option.currentValue !== pin) await this.client.setConfigOption(this.sessionId, "model", pin, this.startTimeoutMs());
		}
		(globals().__lhAcpBySessionId ??= new Map()).set(this.sessionId, this);
		this.started = true;
	}

	/** Forget a child that died on its own so the next turn respawns via
	 *  start() instead of prompting a dead process. Files stay: startSession
	 *  rewrites them from the authoritative record. */
	private watchClient(client: AcpClient): void {
		client.onExit(() => {
			if (this.client !== client) return;
			if (this.sessionId) globals().__lhAcpBySessionId?.delete(this.sessionId);
			this.client = undefined;
			this.sessionId = "";
			this.started = false;
			this.busy = false;
		});
	}

	private activePose?: (call: PoseCall) => void;
	private activeBridge?: (call: BridgeToolCall) => Promise<BridgeToolResult> | BridgeToolResult;
	private bridgeTools: BridgeToolDefinition[] = [];

	deliverPose(call: PoseCall): void {
		this.activePose?.(call);
	}

	setPoseHandler(handler: (call: PoseCall) => void): void {
		this.activePose = handler;
	}

	deliverBridgeCall(call: BridgeToolCall): Promise<BridgeToolResult> | BridgeToolResult | undefined {
		return this.activeBridge?.(call);
	}

	setBridgeHandler(handler: (call: BridgeToolCall) => Promise<BridgeToolResult> | BridgeToolResult): void {
		this.activeBridge = handler;
	}

	setBridgeTools(definitions: BridgeToolDefinition[]): void {
		this.bridgeTools = definitions;
	}

	onUpdate(handler: (update: AcpUpdate, sessionId: string) => void): void {
		this.updateHandler = handler;
	}

	/** Rewrite the root AGENTS.md with the refreshed compacted prefix and the
	 * new step so the instruction update lands before the next model request
	 * (D2). The LH record stays authoritative; this file is its cache. */
	updateStep(history: string, step: string, enabledSegmentKeys?: Record<string, boolean>, pluginInstructions?: readonly string[]): void {
		if (!this.cwd) return;
		this.history = history;
		this.touch();
		writePrivate(path.join(this.cwd, "AGENTS.md"), composeAgentsMd({ history, step, enabledSegmentKeys, pluginInstructions }));
	}

	private startTimeoutMs(): number {
		return envTimeoutMs("LH_ACP_START_TIMEOUT_MS", ACP_START_TIMEOUT_MS);
	}

	private promptTimeoutMs(): number {
		return envTimeoutMs("LH_ACP_PROMPT_TIMEOUT_MS", ACP_PROMPT_TIMEOUT_MS);
	}

	private async promptOnce(blocks: AcpPromptBlock[]): Promise<Record<string, unknown>> {
		if (!this.client || !this.sessionId) throw new Error("ACP session not started");
		// Peek only: never create the bridge for a prompt (startSession owns
		// creation); a missing bridge means this session never started via
		// startSession and the client call will fail on its own terms.
		const existingBridge = globals().__lhAcpBridge;
		if (existingBridge && !(await (await existingBridge).reachable())) {
			throw new BridgeUnreachableError("OpenCode ACP bridge unreachable: the pose_question tool server is not responding");
		}
		return this.client.prompt(this.sessionId, blocks, this.promptTimeoutMs());
	}

	/** Single prompt attempt (bridge check + deadline). Cold replay lives at
	 *  the acp-turn seam, which owns the event adapter: replaying here would
	 *  re-prompt into the same adapter and duplicate pre-failure chunks. */
	async prompt(blocks: AcpPromptBlock[]): Promise<Record<string, unknown>> {
		if (!this.client || !this.sessionId) throw new Error("ACP session not started");
		this.busy = true;
		this.touch();
		try {
			return await this.promptOnce(blocks);
		} finally {
			this.busy = false;
		}
	}

	/** Force a cold restart through the start() path (fingerprint update,
	 *  catch-close-eviction on failure) so a wedged replay start cannot leak
	 *  a live-but-unregistered child. Used by acp-turn's one same-turn replay. */
	async restart(opts: StartOptions): Promise<void> {
		this.close();
		(globals().__lhAcpByChat ??= new Map()).set(this.chatId, this);
		await this.start(opts);
	}

	isBusy(): boolean {
		return this.busy;
	}

	isStarted(): boolean {
		return this.started;
	}

	async steer(blocks: AcpPromptBlock[]): Promise<Record<string, unknown>> {
		if (!this.client || !this.sessionId) throw new Error("ACP session not started");
		return this.client.steer(this.sessionId, blocks, this.promptTimeoutMs());
	}

	/** Deliver the learner's answer to the running turn via `_session/steering`,
	 * or open the next `session/prompt` when the session is idle. The answer is
	 * never the MCP tool result. A steering ack with promptRequired means the
	 * running prompt did not consume the answer as its reply: continue with a
	 * real prompt instead of settling the turn on the ack alone. */
	async deliverAnswer(blocks: AcpPromptBlock[]): Promise<Record<string, unknown>> {
		if (!this.isBusy()) return this.prompt(blocks);
		const ack = await this.steer(blocks);
		if ((ack as { promptRequired?: unknown }).promptRequired === true) return this.prompt(blocks);
		return ack;
	}

	cancel(): void {
		if (this.client && this.sessionId) this.client.cancel(this.sessionId);
	}

	close(immediate = false): void {
		this.client?.close(immediate);
		this.client = undefined;
		if (this.sessionId) globals().__lhAcpBySessionId?.delete(this.sessionId);
		globals().__lhAcpByChat?.delete(this.chatId);
		this.sessionId = "";
		this.started = false;
		this.busy = false;
		if (this.base) {
			removeSessionFiles(this.base);
			this.base = "";
			this.cwd = "";
			this.configDir = "";
		}
	}
}

function sweepIdleSessions(now = Date.now()): void {
	const map = globals().__lhAcpByChat;
	if (!map) return;
	for (const session of [...map.values()]) {
		if (!session.isBusy() && now - session.lastActivityAt() > ACP_SESSION_IDLE_TTL_MS) session.close();
	}
}

function evictLruSession(): void {
	const map = globals().__lhAcpByChat;
	if (!map) return;
	let oldest: AcpTeacherSession | undefined;
	for (const session of map.values()) {
		if (session.isBusy()) continue;
		if (!oldest || session.lastActivityAt() < oldest.lastActivityAt()) oldest = session;
	}
	oldest?.close();
}

export function getSession(chatId: string, history: string): AcpTeacherSession {
	const g = globals();
	ensureExitHook();
	sweepIdleSessions();
	const map = (g.__lhAcpByChat ??= new Map());
	const existing = map.get(chatId);
	if (existing) {
		existing.touch();
		return existing;
	}
	while (map.size >= ACP_SESSION_MAX) {
		const before = map.size;
		evictLruSession();
		if (map.size === before) break;
	}
	const fresh = new AcpTeacherSession(chatId, history);
	map.set(chatId, fresh);
	return fresh;
}
