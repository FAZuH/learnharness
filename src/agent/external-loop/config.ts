import { BRIDGE_NAME } from "./contract.ts";

export interface ExternalLoopConfig {
	readonly name: string;
	readonly version: string;
	readonly host: "127.0.0.1";
	/** 0 asks the OS for an ephemeral port. */
	readonly port: number;
	readonly tokenBytes: number;
	readonly shutdownMs: number;
	/** Delay before replaying events queued before the harness connected. */
	readonly replayDelayMs: number;
	/** Upper bound on queued pre-connect events; the oldest is dropped. */
	readonly pendingLimit: number;
}

const DEFAULT_PORT = 0;
const DEFAULT_TOKEN_BYTES = 32;
const DEFAULT_SHUTDOWN_MS = 5_000;
const DEFAULT_REPLAY_DELAY_MS = 100;
const DEFAULT_PENDING_LIMIT = 32;

function readInteger(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
	const raw = env[key];
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number.parseInt(raw, 10);
	return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function resolveExternalLoopConfig(env: NodeJS.ProcessEnv = process.env): ExternalLoopConfig {
	return {
		name: BRIDGE_NAME,
		version: "1.0.0",
		host: "127.0.0.1",
		port: readInteger(env, "LH_EXTERNAL_LOOP_PORT", DEFAULT_PORT),
		tokenBytes: DEFAULT_TOKEN_BYTES,
		shutdownMs: readInteger(env, "LH_EXTERNAL_LOOP_SHUTDOWN_MS", DEFAULT_SHUTDOWN_MS),
		replayDelayMs: readInteger(env, "LH_EXTERNAL_LOOP_REPLAY_DELAY_MS", DEFAULT_REPLAY_DELAY_MS),
		pendingLimit: readInteger(env, "LH_EXTERNAL_LOOP_PENDING_LIMIT", DEFAULT_PENDING_LIMIT),
	};
}
