import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { harnessRegistry, resolveHarness } from "../src/agent/acp/harness-config.ts";

const env = process.env as Record<string, string | undefined>;
const prevHarness = env.LH_TEACH_HARNESS;

afterEach(() => {
	if (prevHarness === undefined) delete env.LH_TEACH_HARNESS;
	else env.LH_TEACH_HARNESS = prevHarness;
});

describe("resolveHarness — the harness registry seam", () => {
	it("defaults to opencode with today's hardcoded behavior", () => {
		delete env.LH_TEACH_HARNESS;
		assert.deepEqual(resolveHarness(), {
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
		});
	});

	it("resolves the harness named by LH_TEACH_HARNESS from the registry", () => {
		env.LH_TEACH_HARNESS = "opencode";
		assert.equal(resolveHarness(), harnessRegistry["opencode"]);
	});

	it("throws and lists valid ids when LH_TEACH_HARNESS names an unknown harness", () => {
		env.LH_TEACH_HARNESS = "bogus-harness";
		assert.throws(() => resolveHarness(), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /bogus-harness/);
			assert.match(error.message, /opencode/);
			return true;
		});
	});
});
