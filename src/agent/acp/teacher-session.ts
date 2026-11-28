import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AcpClient, type AcpPromptBlock, type AcpUpdate } from "./acp-client.ts";
import { createPoseBridge, type PoseBridge, type PoseCall } from "./pose-bridge.ts";
import { composeAgentsMd, RESTRICTED_AGENT_MD } from "./instructions.ts";

interface SessionGlobal {
	__lhAcpBridge?: Promise<PoseBridge>;
	__lhAcpByChat?: Map<string, AcpTeacherSession>;
	__lhAcpBySessionId?: Map<string, AcpTeacherSession>;
}

const globals = () => globalThis as typeof globalThis & SessionGlobal;

function sessionRoot(): string {
	return process.env.LH_ACP_SESSION_ROOT ?? path.join(os.tmpdir(), "learnharness-acp");
}

function bridge(): Promise<PoseBridge> {
	const g = globals();
	return (g.__lhAcpBridge ??= createPoseBridge());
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

	constructor(chatId: string, history: string) {
		this.chatId = chatId;
		this.history = history;
	}

	async start(opts: StartOptions): Promise<void> {
		if (this.started) return;
		const safeId = this.chatId.replace(/[^a-zA-Z0-9_-]/g, "_");
		const base = path.join(sessionRoot(), safeId);
		this.cwd = path.join(base, "workspace");
		this.configDir = path.join(base, "config");
		fs.mkdirSync(this.cwd, { recursive: true });
		fs.mkdirSync(path.join(this.cwd, ".opencode", "agents"), { recursive: true });
		fs.mkdirSync(this.configDir, { recursive: true });
		fs.writeFileSync(path.join(this.cwd, "AGENTS.md"), composeAgentsMd({
			history: this.history,
			step: opts.firstStep,
			enabledSegmentKeys: opts.enabledSegmentKeys,
		}));
		fs.writeFileSync(path.join(this.cwd, ".opencode", "agents", "lh-teacher.md"), RESTRICTED_AGENT_MD);

		const poseBridge = await bridge();
		poseBridge.setPoseHandler(dispatchPose);
		this.client = new AcpClient({
			cwd: this.cwd,
			env: { OPENCODE_CONFIG_DIR: this.configDir },
			onStderr: opts.onStderr,
		});
		this.client.onUpdate((update, sessionId) => this.updateHandler(update, sessionId));
		await this.client.initialize();
		const created = await this.client.newSession({
			cwd: this.cwd,
			mcpServers: [poseBridge.mcpServer],
		});
		this.sessionId = String(created.sessionId ?? "");
		if (!this.sessionId) throw new Error("opencode acp session/new returned no sessionId");
		await this.client.setConfigOption(this.sessionId, "mode", "lh-teacher");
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

	/** Rewrite the root AGENTS.md with the new step so the instruction update
	 * lands before the next model request (D2). */
	updateStep(step: string): void {
		if (!this.cwd) return;
		fs.writeFileSync(path.join(this.cwd, "AGENTS.md"), composeAgentsMd({ history: this.history, step }));
	}

	async prompt(blocks: AcpPromptBlock[]): Promise<Record<string, unknown>> {
		if (!this.client || !this.sessionId) throw new Error("ACP session not started");
		this.busy = true;
		try {
			return await this.client.prompt(this.sessionId, blocks);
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
		return this.client.steer(this.sessionId, blocks);
	}

	cancel(): void {
		if (this.client && this.sessionId) this.client.cancel(this.sessionId);
	}

	close(): void {
		this.client?.close();
		this.client = undefined;
		if (this.sessionId) globals().__lhAcpBySessionId?.delete(this.sessionId);
		globals().__lhAcpByChat?.delete(this.chatId);
	}
}

export function getSession(chatId: string, history: string): AcpTeacherSession {
	const g = globals();
	const map = (g.__lhAcpByChat ??= new Map());
	const existing = map.get(chatId);
	if (existing) return existing;
	const fresh = new AcpTeacherSession(chatId, history);
	map.set(chatId, fresh);
	return fresh;
}
