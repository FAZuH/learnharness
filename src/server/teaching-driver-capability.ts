/**
 * Configured default teaching driver. Kept as a leaf so the model catalog can
 * read it without importing turn-driver.ts (which pulls in child_process via
 * the ACP client). Per-turn resolution also depends on NODE_ENV and test
 * injection; this is the configured default the composer mirrors.
 */
export function teachingDriverCapability(): "acp" | "pi" {
	return process.env.LH_TEACH_DRIVER === "pi" ? "pi" : "acp";
}
