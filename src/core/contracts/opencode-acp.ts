/** Installation/version plus resolved-service surface. Never an authentication, quota, or billing verdict; never credentials (host:port only). */
export interface OpenCodeAcpStatus {
	/** Effective driver after env overrides (route payloads). */
	capability?: "acp" | "pi";
	state: "not-found" | "meets-minimum" | "update-required" | "version-unchecked";
	version: string | null;
	minimumVersion: string;
	/** Which OpenCode service the picker/transport resolves to. */
	source?: "override" | "discovered" | "none";
	/** Resolved service host:port (no credentials, no path). */
	baseUrlHost?: string;
	/** Whether an advertised model set is currently available from the resolved service. */
	modelsAvailable?: boolean;
	/** Active configured service id, or null = auto-discovered default. */
	activeServiceId?: string | null;
	serviceCount?: number;
	/** Per-service summary (no credentials). modelsAvailable present only when probed (enabled path). */
	services?: Array<{ id: string; name: string; host: string; passwordSet?: boolean; modelsAvailable?: boolean; modelsCount?: number; error?: "auth" | "unreachable" | "http" | "empty" | "timeout" }>;
	/** Discovered desktop service summary when a registry entry resolves. */
	discovered?: { host: string; modelsAvailable?: boolean; modelsCount?: number; error?: "auth" | "unreachable" | "http" | "empty" | "timeout" };
}

/** Minimum verified OpenCode version for the ACP teaching driver (session
 *  configOptions, async config_option_update, _session/steering, pose MCP
 *  bridge exercised end to end). Below the floor the driver fails closed. */
export const OPENCODE_ACP_MINIMUM_VERSION = "2.4.6";
