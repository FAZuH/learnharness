import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { runPiTurn, type PiTurnHandle, type PiTurnSpec } from "./pi/ui-stream.ts";
import { teachingDriverCapability } from "./external-loop/capability.ts";

export { teachingDriverCapability } from "./external-loop/capability.ts";
export { externalTurnDriver } from "./external-loop/external-turn.ts";

/**
 * The seam between turn composition and a turn runner. Both adapters hand
 * `onFinish` the FULL final state: the write-ahead prefix plus this turn's new
 * output. The composition root slices past the base count it captured at turn
 * start, so a driver cannot emit only-new messages and silently persist
 * nothing — the external adapter prepends the prefix itself.
 */
export interface TurnDriver {
	readonly name: "pi" | "external";
	run(): PiTurnHandle;
}

/** `runPiTurn` already hands onFinish the agent's full final state. */
export interface PiAdapterSpec extends PiTurnSpec {
	readonly baseMessages?: readonly AgentMessage[];
}

export function piTurnDriver(spec: PiAdapterSpec): TurnDriver {
	return { name: "pi", run: () => runPiTurn(spec) };
}

/**
 * The external harness is opt-in (D8); pi stays the default teaching driver.
 * Test injection, practice, and non-teaching inputs stay on pi regardless —
 * the injected agent factory is the pi-only test seam and practice has no
 * teaching harness session (D10).
 */
export function shouldUseExternalDriver(args: {
	kind?: string;
	inputType: string;
	hasBuildAgent: boolean;
}): boolean {
	return process.env.NODE_ENV !== "test"
		&& !args.hasBuildAgent
		&& args.kind !== "practice"
		&& teachingDriverCapability() === "external"
		&& (args.inputType === "text" || args.inputType === "answer");
}
