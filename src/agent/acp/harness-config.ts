export interface HarnessIdentity {
	api: string;
	provider: string;
	model: string;
	modelId: string;
}

export interface HarnessConfigOption {
	id: string;
	value: string;
}

export interface HarnessConfig {
	readonly id: string;
	readonly command: string;
	readonly args: readonly string[];
	readonly extraEnv: Record<string, string | undefined>;
	readonly correlationMetaKey: string;
	readonly poseToolAddress: string;
	readonly identity: HarnessIdentity;
	readonly instructionChannel: "systemPrompt" | "file" | "promptText";
	readonly configOption?: HarnessConfigOption;
	readonly steeringMethod?: string;
	readonly supportsUsage: boolean;
	/** Env var carrying the per-session config dir. Harnesses without it get no such env var. */
	readonly configDirEnv?: { name: string };
	/** Set false to force the stdio MCP bridge even when the agent advertises HTTP. */
	readonly allowHttpMcp?: boolean;
}

const DEFAULT_HARNESS_ID = "opencode";

export const harnessRegistry: Record<string, HarnessConfig> = {
	opencode: {
		id: "opencode",
		command: "opencode",
		args: ["acp"],
		extraEnv: {},
		correlationMetaKey: "ai.opencode/sessionID",
		poseToolAddress: 'tools["lh-teacher-bridge"].pose_question',
		identity: {
			api: "openai-completions",
			provider: "opencode",
			model: "opencode/acp",
			modelId: "opencode/acp",
		},
		instructionChannel: "file",
		configOption: { id: "mode", value: "lh-teacher" },
		steeringMethod: "_session/steering",
		supportsUsage: true,
		configDirEnv: { name: "OPENCODE_CONFIG_DIR" },
	},
};

export function resolveHarness(): HarnessConfig {
	const id = process.env.LH_TEACH_HARNESS || DEFAULT_HARNESS_ID;
	const config = harnessRegistry[id];
	if (!config) {
		throw new Error(`Unknown teaching harness id "${id}". Valid ids: ${Object.keys(harnessRegistry).join(", ")}`);
	}
	return config;
}
