/**
 * Configured teaching driver. Opt-in only: the ACP driver runs when the
 * opencodeAcp setting is enabled or LH_TEACH_DRIVER=acp; LH_TEACH_DRIVER=pi
 * always wins over the setting. Unset everywhere means pi — ACP is never the
 * silent default (a missing/broken opencode must not hijack teaching turns).
 * Kept as a leaf so the model catalog can read it without importing
 * turn-driver.ts (which pulls in child_process via the ACP client).
 * Per-turn resolution also depends on NODE_ENV and test injection; this is
 * the configured default the composer mirrors.
 */
import { settingsStore } from "../store/settings.ts";

/** Env model pin for ACP sessions (LH_ACP_MODEL). Unset = no env pin. */
export function acpModelPin(): string | undefined {
	const pin = process.env.LH_ACP_MODEL?.trim();
	return pin ? pin : undefined;
}

export function teachingDriverCapability(): "acp" | "pi" {
	const env = process.env.LH_TEACH_DRIVER;
	if (env === "acp") return "acp";
	if (env === "pi") return "pi";
	return settingsStore.readSettings()?.opencodeAcp?.enabled === true ? "acp" : "pi";
}

/** Effective ACP model pin + where it came from. Precedence: LH_ACP_MODEL
 *  env > persisted UI pin (settings opencodeAcp.model) > OpenCode default
 *  (no pin). The env pin always wins so a deployment can force the model
 *  over a user's saved picker choice; the UI labels that state. */
export function acpEffectivePin(): { source: "env" | "settings" | "default"; pin?: string } {
	const env = acpModelPin();
	if (env) return { source: "env", pin: env };
	const saved = settingsStore.readSettings()?.opencodeAcp?.model?.trim();
	if (saved) return { source: "settings", pin: saved };
	return { source: "default" };
}
