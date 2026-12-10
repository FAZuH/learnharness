import { getOpenCodeInstallation, refreshOpenCodeInstallation } from "../agent/acp/binary.ts";
import { OPENCODE_ACP_MINIMUM_VERSION, type OpenCodeAcpStatus } from "../core/contracts/opencode-acp.ts";
import { initAuthEnv } from "./keys.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";
import { teachingDriverCapability } from "./teaching-driver-capability.ts";
import { peekOpenCodeAcpModels, refreshOpenCodeAcpModels, resetOpenCodeAcpModelsCache } from "../agent/acp/models.ts";
import { resolveOpenCodeService, serviceHostLabel, openCodeAcpLocationContained } from "../agent/acp/service.ts";
export { openCodeAcpLocationContained };
import { authStore } from "../store/auth.ts";
import { OPENCODE_ACP_SERVICE_PASSWORD_KEY } from "../core/settings.ts";
import { settingsStore } from "../store/settings.ts";

/** The Settings status seam: initialize provenance before any child env is copied. */
export async function openCodeAcpInstallationStatus(refresh = false): Promise<OpenCodeAcpStatus> {
	initAuthEnv();
	const { status } = refresh ? await refreshOpenCodeInstallation() : await getOpenCodeInstallation();
	return status;
}

/** Effective capability the panel must mirror: acp only when the driver
 *  will actually run. env-pi beats the setting; env-acp ends the debate. */
export function openCodeAcpCapability(): "acp" | "pi" {
	return teachingDriverCapability();
}

/** Same-origin browser intent, not user authentication. No CORS grants.
 *  A public/shared server still requires its own access-control boundary.
 *  Installation/version only; never reads auth status or makes a model request. */
export async function openCodeAcpInstallationResponse(
	request: Request,
	inspect = openCodeAcpInstallationStatus,
	enabled = () => teachingDriverCapability() === "acp",
	capability = openCodeAcpCapability,
	afterRefresh: () => void = () => { resetOpenCodeAcpModelsCache(); void refreshOpenCodeAcpModels({ ...settingsStore.readSettings()?.opencodeAcp?.http, password: authStore.authVars()[OPENCODE_ACP_SERVICE_PASSWORD_KEY] as string | undefined }); },
): Promise<Response> {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
	if (request.method !== "GET" || !origin
		|| request.headers.get("x-learnharness-opencode-acp") !== "1"
		|| request.headers.get("sec-fetch-site") === "cross-site"
		|| (supplied !== null && supplied !== origin)) {
		return Response.json({ error: "OpenCode checks require a same-origin LearnHarness request." }, { status: 403, headers });
	}
	const refresh = request.headers.get("x-learnharness-opencode-acp-recheck") === "1";
	const effective = capability();
	const svcHttp = settingsStore.readSettings()?.opencodeAcp?.http;
	const svcPassword = authStore.authVars()[OPENCODE_ACP_SERVICE_PASSWORD_KEY] as string | undefined;
	const resolved = resolveOpenCodeService(svcHttp, svcPassword);
	const serviceFields = {
		source: (resolved?.source ?? "none") as "override" | "discovered" | "none",
		...(resolved ? { baseUrlHost: serviceHostLabel(resolved) } : {}),
		modelsAvailable: effective === "acp" ? peekOpenCodeAcpModels(true, { ...svcHttp, password: svcPassword }).available : false,
	};
	if (!enabled()) return Response.json({ error: "OpenCode ACP is disabled.", capability: effective, ...serviceFields }, { status: 403, headers });
	const status = await inspect(refresh);
	// Only after the binary refresh resolves: reset + re-probe advertised
	// models so the probe reads the NEW installation resolution.
	if (refresh) afterRefresh();
	return Response.json({ ...status, capability: effective, ...serviceFields }, { headers });
}

export { OPENCODE_ACP_MINIMUM_VERSION };
