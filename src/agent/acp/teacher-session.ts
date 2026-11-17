import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AcpClient, type AcpAgentCapabilities, type AcpPromptBlock, type AcpUpdate } from "./acp-client.ts";
import { createPoseBridge, createStdioPoseBridge, type PoseCall, type PoseQuestion, type PoseTransportBridge } from "./pose-bridge.ts";
import { composeAgentsMd, RESTRICTED_AGENT_MD } from "./instructions.ts";
import { instructionMode, instructionPromptBlocks, sessionSystemPrompt, type InstructionMode } from "./instruction-channel.ts";
import { resolveHarness, type HarnessConfig, type HarnessConfigOption } from "./harness-config.ts";

export function optionalCallPlan(harness: HarnessConfig, caps: AcpAgentCapabilities): {
	configOption: HarnessConfigOption | undefined;
	steeringMethod: string | undefined;
} {
	const configOption = caps.hasConfigOptions ? harness.configOption : undefined;
	const steeringMethod = harness.steeringMethod && caps.supportsMethod(harness.steeringMethod)
		? harness.steeringMethod
		: undefined;
	return { configOption, steeringMethod };
}

export type AcpClientFactory = (opts: ConstructorParameters<typeof AcpClient>[0]) => AcpClient;
export type PoseBridgeFactory = (transport: "http" | "stdio", harness: HarnessConfig) => Promise<PoseTransportBridge>;

export function mcpTransport(harness: HarnessConfig, caps: AcpAgentCapabilities): "http" | "stdio" {
	if (harness.allowHttpMcp === false) return "stdio";
	return caps.supportsHttpMcp() ? "http" : "stdio";
}

const defaultBridgeFactory: PoseBridgeFactory = (transport, harness) => transport === "http"
	? createPoseBridge(harness)
	: createStdioPoseBridge({ config: harness });

interface SessionGlobal {
	__lhAcpBridges?: Set<PoseTransportBridge>;
	__lhAcpByChat?: Map<string, AcpTeacherSession>;
	__lhAcpBySessionId?: Map<string, AcpTeacherSession>;
	__lhAcpExitHook?: boolean;
}

const globals = () => globalThis as typeof globalThis & SessionGlobal;

/** Release one chat's cached ACP process and session. Idempotent. */
export function closeAcpSession(chatId: string): void {
	globals().__lhAcpByChat?.get(chatId)?.close();
}

/** Release all cached ACP processes. `process.once("exit")` cannot await, so
 *  each child is killed synchronously rather than through the grace timer. */
export function closeAllAcpSessions(): void {
	const g = globals();
	for (const session of [...(g.__lhAcpByChat?.values() ?? [])]) session.close(true);
	for (const bridge of [...(g.__lhAcpBridges ?? [])]) {
		void bridge.close().catch((error: unknown) => {
			console.error("[acp session] bridge close failed:", error instanceof Error ? error.name : "unknown error");
		});
	}
	g.__lhAcpBridges?.clear();
	g.__lhAcpByChat?.clear();
	g.__lhAcpBySessionId?.clear();
}

function ensureExitHook(): void {
	const g = globals();
	if (g.__lhAcpExitHook) return;
	g.__lhAcpExitHook = true;
	process.once("exit", closeAllAcpSessions);
}

function sessionRoot(): string {
	return process.env.LH_ACP_SESSION_ROOT ?? path.join(os.tmpdir(), "learnharness-acp");
}

/** Consume the graded payload a pose left pending, keyed by toolCallId.
 *  Bridges are per-session; a toolCallId is unique, so only one holds it. */
export async function takePosePending(toolCallId: string): Promise<PoseQuestion | undefined> {
	for (const bridge of globals().__lhAcpBridges ?? []) {
		const pose = bridge.takePending(toolCallId);
		if (pose) return pose;
	}
	return undefined;
}

/** Route a bridge pose to the ACP session it belongs to. */
function dispatchPose(call: PoseCall): void {
	const session = globals().__lhAcpBySessionId?.get(call.sessionId);
	session?.deliverPose(call);
}

export interface StartOptions {
	chatId: string;
	history: string;
	firstStep: string;
	enabledSegmentKeys?: Record<string, boolean>;
	onStderr?: (line: string) => void;
}

/**
 * One cached `opencode acp` process + session per LearnHarness teaching chat.
 * The durable LH record stays authoritative; this session is a cache and may
 * be discarded at any time (history is re-injected on the next start).
 */
export class AcpTeacherSession {
	readonly chatId: string;
	private cwd = "";
	private configDir = "";
	private client?: AcpClient;
	private sessionId = "";
	private started = false;
	private busy = false;
	private updateHandler: (update: AcpUpdate, sessionId: string) => void = () => {};
	private history: string;
	private step = "";
	private poseToolAddress = "";
	private mode: InstructionMode = "file";
	private steerMethod?: string;
	private bridge?: PoseTransportBridge;
	private readonly clientFactory: AcpClientFactory;
	private readonly bridgeFactory: PoseBridgeFactory;

	constructor(
		chatId: string,
		history: string,
		clientFactory: AcpClientFactory = (opts) => new AcpClient(opts),
		bridgeFactory: PoseBridgeFactory = defaultBridgeFactory,
	) {
		this.chatId = chatId;
		this.history = history;
		this.clientFactory = clientFactory;
		this.bridgeFactory = bridgeFactory;
	}

	async start(opts: StartOptions): Promise<void> {
		if (this.started) return;
		try {
			await this.startSession(opts);
		} catch (error) {
			this.close();
			throw error;
		}
	}

	private async startSession(opts: StartOptions): Promise<void> {
		const harness = resolveHarness();
		const safeId = this.chatId.replace(/[^a-zA-Z0-9_-]/g, "_");
		const base = path.join(sessionRoot(), safeId);
		this.cwd = path.join(base, "workspace");
		this.configDir = path.join(base, "config");
		fs.mkdirSync(this.cwd, { recursive: true });
		fs.mkdirSync(this.configDir, { recursive: true });
		const composeOpts = {
			history: this.history,
			step: opts.firstStep,
			enabledSegmentKeys: opts.enabledSegmentKeys,
			poseToolAddress: harness.poseToolAddress,
		};
		if (harness.instructionChannel === "file") {
			fs.mkdirSync(path.join(this.cwd, ".opencode", "agents"), { recursive: true });
			fs.writeFileSync(path.join(this.cwd, "AGENTS.md"), composeAgentsMd(composeOpts));
			fs.writeFileSync(path.join(this.cwd, ".opencode", "agents", "lh-teacher.md"), RESTRICTED_AGENT_MD);
		}

		const childEnv: Record<string, string | undefined> = { ...harness.extraEnv };
		if (harness.configDirEnv) childEnv[harness.configDirEnv.name] = this.configDir;
		this.client = this.clientFactory({
			cwd: this.cwd,
			command: harness.command,
			args: [...harness.args],
			env: childEnv,
			onStderr: opts.onStderr,
		});
		this.client.onUpdate((update, sessionId) => this.updateHandler(update, sessionId));
		await this.client.initialize();
		const caps = this.client.capabilities();
		this.mode = instructionMode(harness, caps);
		this.step = opts.firstStep;
		this.poseToolAddress = harness.poseToolAddress;
		const plan = optionalCallPlan(harness, caps);
		this.steerMethod = plan.steeringMethod;

		const poseBridge = await this.bridgeFactory(mcpTransport(harness, caps), harness);
		this.bridge = poseBridge;
		poseBridge.setPoseHandler(dispatchPose);
		(globals().__lhAcpBridges ??= new Set()).add(poseBridge);

		const newSessionOpts: { cwd: string; mcpServers: unknown[]; systemPrompt?: ReturnType<typeof sessionSystemPrompt> } = {
			cwd: this.cwd,
			mcpServers: [poseBridge.mcpServer],
		};
		if (this.mode === "systemPrompt") {
			newSessionOpts.systemPrompt = sessionSystemPrompt(composeAgentsMd(composeOpts));
		}
		const created = await this.client.newSession(newSessionOpts);
		this.sessionId = String(created.sessionId ?? "");
		if (!this.sessionId) throw new Error(`${harness.id} acp session/new returned no sessionId`);
		if (plan.configOption) {
			await this.client.setConfigOption(this.sessionId, plan.configOption.id, plan.configOption.value);
		}
		(globals().__lhAcpBySessionId ??= new Map()).set(this.sessionId, this);
		this.started = true;
	}

	private activePose?: (call: PoseCall) => void;

	deliverPose(call: PoseCall): void {
		this.activePose?.(call);
	}

	setPoseHandler(handler: (call: PoseCall) => void): void {
		this.activePose = handler;
	}

	onUpdate(handler: (update: AcpUpdate, sessionId: string) => void): void {
		this.updateHandler = handler;
	}

	/** Rewrite the root AGENTS.md with the refreshed compacted prefix and the
	 * new step so the instruction update lands before the next model request
	 * (D2). The LH record stays authoritative; this file is its cache. */
	updateStep(history: string, step: string): void {
		if (!this.cwd) return;
		this.history = history;
		this.step = step;
		if (this.mode === "file") {
			fs.writeFileSync(path.join(this.cwd, "AGENTS.md"), composeAgentsMd({ history, step }));
		}
	}

	async prompt(blocks: AcpPromptBlock[]): Promise<Record<string, unknown>> {
		if (!this.client || !this.sessionId) throw new Error("ACP session not started");
		this.busy = true;
		try {
			return await this.client.prompt(this.sessionId, instructionPromptBlocks({
				mode: this.mode,
				history: this.history,
				step: this.step,
				poseToolAddress: this.poseToolAddress,
				blocks,
			}));
		} finally {
			this.busy = false;
		}
	}

	isBusy(): boolean {
		return this.busy;
	}

	isStarted(): boolean {
		return this.started;
	}

	async steer(blocks: AcpPromptBlock[]): Promise<Record<string, unknown>> {
		if (!this.client || !this.sessionId) throw new Error("ACP session not started");
		if (!this.steerMethod) return this.prompt(blocks);
		return this.client.steer(this.sessionId, blocks, this.steerMethod);
	}

	/** Deliver the learner's answer to the running turn via `_session/steering`,
	 * or open the next `session/prompt` when the session is idle. The answer is
	 * never the MCP tool result. */
	async deliverAnswer(blocks: AcpPromptBlock[]): Promise<Record<string, unknown>> {
		return this.isBusy() ? this.steer(blocks) : this.prompt(blocks);
	}

	cancel(): void {
		if (this.client && this.sessionId) this.client.cancel(this.sessionId);
	}

	close(immediate = false): void {
		this.client?.close(immediate);
		this.client = undefined;
		if (this.bridge) {
			globals().__lhAcpBridges?.delete(this.bridge);
			void this.bridge.close().catch((error: unknown) => {
				console.error("[acp session] bridge close failed:", error instanceof Error ? error.name : "unknown error");
			});
			this.bridge = undefined;
		}
		if (this.sessionId) globals().__lhAcpBySessionId?.delete(this.sessionId);
		globals().__lhAcpByChat?.delete(this.chatId);
		this.sessionId = "";
		this.started = false;
		this.busy = false;
	}
}

export function getSession(chatId: string, history: string): AcpTeacherSession {
	const g = globals();
	ensureExitHook();
	const map = (g.__lhAcpByChat ??= new Map());
	const existing = map.get(chatId);
	if (existing) return existing;
	const fresh = new AcpTeacherSession(chatId, history);
	map.set(chatId, fresh);
	return fresh;
}
