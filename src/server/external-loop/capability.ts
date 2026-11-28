/**
 * Configured default teaching driver. Kept free of child_process so the model
 * catalog can read it without importing the turn driver. Per-turn resolution
 * also depends on NODE_ENV and test injection; this is the configured default
 * the composer mirrors.
 */
export function teachingDriverCapability(): "external" | "pi" {
	return process.env.LH_TEACH_DRIVER === "external" ? "external" : "pi";
}
