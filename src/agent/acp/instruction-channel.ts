import type { AcpAgentCapabilities, AcpPromptBlock, AcpSystemPrompt } from "./acp-client.ts";
import type { HarnessConfig } from "./harness-config.ts";
import { composeAgentsMd, CURRENT_STEP_HEADING } from "./instructions.ts";

export type InstructionMode = "file" | "systemPrompt" | "promptText";

export function instructionMode(harness: HarnessConfig, caps: AcpAgentCapabilities): InstructionMode {
	if (harness.instructionChannel === "file") return "file";
	if (harness.instructionChannel === "systemPrompt" && caps.supportsSystemPrompt()) return "systemPrompt";
	return "promptText";
}

export function sessionSystemPrompt(text: string): AcpSystemPrompt {
	return { mode: "append", content: [{ type: "text", text }] };
}

export function instructionPromptBlocks(opts: {
	mode: InstructionMode;
	history: string;
	step: string;
	poseToolAddress: string;
	blocks: AcpPromptBlock[];
}): AcpPromptBlock[] {
	if (opts.mode === "file") return opts.blocks;
	if (opts.mode === "systemPrompt") {
		return [{ type: "text", text: `${CURRENT_STEP_HEADING}\n${opts.step.trim()}` }, ...opts.blocks];
	}
	return [
		{ type: "text", text: composeAgentsMd({ history: opts.history, step: opts.step, poseToolAddress: opts.poseToolAddress }) },
		...opts.blocks,
	];
}
