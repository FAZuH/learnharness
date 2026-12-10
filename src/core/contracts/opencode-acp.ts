/** Installation/version only. Never an authentication, quota, or billing verdict. */
export interface OpenCodeAcpStatus {
	/** Effective driver after env overrides (route payloads). */
	capability?: "acp" | "pi";
	state: "not-found" | "meets-minimum" | "update-required" | "version-unchecked";
	version: string | null;
	minimumVersion: string;
}

/** Minimum verified OpenCode version for the ACP teaching driver (session
 *  configOptions, async config_option_update, _session/steering, pose MCP
 *  bridge exercised end to end). Below the floor the driver fails closed. */
export const OPENCODE_ACP_MINIMUM_VERSION = "2.4.6";
