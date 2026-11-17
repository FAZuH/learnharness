import { resolveHarness, type HarnessConfig } from "../agent/acp/harness-config.ts";

/**
 * Configured default teaching driver. Kept free of child_process so the model
 * catalog can read it without importing turn-driver.ts; the harness registry it
 * reads is a zero-import leaf too. Per-turn resolution also depends on NODE_ENV
 * and test injection; this is the configured default the composer mirrors.
 */
export function teachingDriverCapability(): "acp" | "pi" {
	return process.env.LH_TEACH_DRIVER === "pi" ? "pi" : "acp";
}

export function configuredHarness(): HarnessConfig {
	return resolveHarness();
}
