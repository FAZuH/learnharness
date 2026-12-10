import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { runPiTurn, type PiTurnHandle, type PiTurnSpec } from "./pi/ui-stream.ts";
import { runAcpTurn, type AcpTurnSpec } from "./acp/acp-turn.ts";
import { teachingDriverCapability } from "./teaching-driver-capability.ts";

export { teachingDriverCapability } from "./teaching-driver-capability.ts";

/**
 * The seam between turn composition and a turn runner. Both adapters hand
 * `onFinish` the FULL final state: the write-ahead prefix plus this turn's new
 * output. The composition root slices past the base count it captured at turn
 * start, so a driver cannot emit only-new messages and silently persist
 * nothing — the ACP adapter prepends the prefix itself.
 */
export interface TurnDriver {
	run(): PiTurnHandle;
}

/** `runPiTurn` already hands onFinish the agent's full final state. */
export type PiAdapterSpec = PiTurnSpec;

export interface AcpAdapterSpec extends AcpTurnSpec {
	/** Write-ahead messages already durable at turn start. */
	readonly baseMessages: readonly AgentMessage[];
}

export function piTurnDriver(spec: PiAdapterSpec): TurnDriver {
	return { run: () => runPiTurn(spec) };
}

export function acpTurnDriver(spec: AcpAdapterSpec): TurnDriver {
	const { baseMessages, onFinish } = spec;
	const normalized: AcpTurnSpec = {
		...spec,
		onFinish: (newMessages, isAborted) => onFinish([...baseMessages, ...newMessages], isAborted),
	};
	return { run: () => runAcpTurn(normalized) };
}

/**
 * ACP runs only when explicitly opted in (setting or LH_TEACH_DRIVER=acp);
 * pi is the default. Test injection, practice, and non-teaching inputs stay
 * on pi regardless — the injected agent factory is the pi-only test seam and
 * practice has no ACP teacher session.
 */
export function shouldUseAcpDriver(args: {
	kind?: string;
	inputType: string;
	hasBuildAgent: boolean;
}): boolean {
	return process.env.NODE_ENV !== "test"
		&& !args.hasBuildAgent
		&& args.kind !== "practice"
		&& teachingDriverCapability() === "acp"
		&& (args.inputType === "text" || args.inputType === "answer");
}
