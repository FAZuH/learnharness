import { getOpenCodeInstallation, refreshOpenCodeInstallation } from "../agent/acp/binary.ts";
import { OPENCODE_ACP_MINIMUM_VERSION, type OpenCodeAcpStatus } from "../core/contracts/opencode-acp.ts";
import { initAuthEnv } from "./keys.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";
import { teachingDriverCapability } from "./teaching-driver-capability.ts";
import { peekOpenCodeAcpModels, probeOpenCodeServiceModels, refreshOpenCodeAcpModels, resetOpenCodeAcpModelsCache } from "../agent/acp/models.ts";
import { resolveOpenCodeService, serviceHostLabel, openCodeAcpLocationContained, discoverOpenCodeService } from "../agent/acp/service.ts";
export { openCodeAcpLocationContained };
import { authStore } from "../store/auth.ts";
import { OPENCODE_ACP_SERVICE_PASSWORD_KEY, openCodeAcpServicePasswordKey } from "../core/settings.ts";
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
	afterRefresh: () => void = () => { resetOpenCodeAcpModelsCache(); const section = settingsStore.readSettings()?.opencodeAcp; void refreshOpenCodeAcpModels({ http: section?.http, services: section?.services, activeServiceId: section?.activeServiceId }, { legacy: authStore.authVars()[OPENCODE_ACP_SERVICE_PASSWORD_KEY] as string | undefined, byId: (id) => authStore.authVars()[openCodeAcpServicePasswordKey(id)] as string | undefined }); },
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
	const resolved = resolveOpenCodeService({ http: svcHttp, services: settingsStore.readSettings()?.opencodeAcp?.services, activeServiceId: settingsStore.readSettings()?.opencodeAcp?.activeServiceId }, { legacy: svcPassword, byId: (id) => authStore.authVars()[openCodeAcpServicePasswordKey(id)] as string | undefined });
	const svcSection = settingsStore.readSettings()?.opencodeAcp;
	const svcPasswords = { legacy: svcPassword, byId: (id: string) => authStore.authVars()[openCodeAcpServicePasswordKey(id)] as string | undefined };
	const servicesSummary = (svcSection?.services ?? []).map((svc) => ({
		id: svc.id,
		name: svc.name,
		host: serviceHostLabel(resolveOpenCodeService({ services: [svc], activeServiceId: svc.id }, svcPasswords) ?? { baseUrl: svc.baseUrl, source: "override", username: "opencode" }),
		passwordSet: svcPasswords.byId(svc.id) !== undefined || (svc.id === "legacy-override" && svcPasswords.legacy !== undefined),
	}));
	const discoveredReg = discoverOpenCodeService();

	const serviceFields = {
		source: (resolved?.source ?? "none") as "override" | "discovered" | "none",
		...(resolved ? { baseUrlHost: serviceHostLabel(resolved) } : {}),
		modelsAvailable: effective === "acp" ? peekOpenCodeAcpModels(true, { http: svcHttp, services: svcSection?.services, activeServiceId: svcSection?.activeServiceId }, svcPasswords).available : false,
		activeServiceId: svcSection?.activeServiceId ?? null,
		serviceCount: servicesSummary.length,
		services: servicesSummary,
		...(discoveredReg ? { discovered: { host: "127.0.0.1:" + discoveredReg.port } } : {}),
	};
	if (!enabled()) return Response.json({ error: "OpenCode ACP is disabled.", capability: effective, ...serviceFields }, { status: 403, headers });
	const status = await inspect(refresh);
	// Only after the binary refresh resolves: reset + re-probe advertised
	// models so the probe reads the NEW installation resolution.
	if (refresh) afterRefresh();
	const probedServices = await Promise.all(servicesSummary.map(async (svc) => {
		const entry = svcSection?.services?.find((candidate) => candidate.id === svc.id);
		if (!entry) return svc;
		const health = await probeOpenCodeServiceModels({ services: [entry], activeServiceId: entry.id }, svcPasswords);
		return { ...svc, modelsAvailable: health.available, modelsCount: health.count, ...(health.reason ? { error: health.reason } : {}) };
	}));
	let probedDiscovered: { host: string; modelsAvailable: boolean; modelsCount: number; error?: "auth" | "unreachable" | "http" | "empty" | "timeout" } | undefined;
	if (discoveredReg) {
		const dh = await probeOpenCodeServiceModels({}, undefined);
		probedDiscovered = { host: "127.0.0.1:" + discoveredReg.port, modelsAvailable: dh.available, modelsCount: dh.count, ...(dh.reason ? { error: dh.reason } : {}) };
	}
	return Response.json({ ...status, capability: effective, ...serviceFields, services: probedServices, ...(probedDiscovered ? { discovered: probedDiscovered } : {}) }, { headers });
}

export { OPENCODE_ACP_MINIMUM_VERSION };

/** Switch invalidation (attempt 15): drop the models cache and re-fetch
 *  through the NEW resolution immediately (called by the settings route
 *  after an opencodeAcp write that changed services/active/http). */
export function invalidateOpenCodeAcpModels(): void {
	resetOpenCodeAcpModelsCache();
	const section = settingsStore.readSettings()?.opencodeAcp;
	void refreshOpenCodeAcpModels({ http: section?.http, services: section?.services, activeServiceId: section?.activeServiceId }, { legacy: authStore.authVars()[OPENCODE_ACP_SERVICE_PASSWORD_KEY] as string | undefined, byId: (id) => authStore.authVars()[openCodeAcpServicePasswordKey(id)] as string | undefined });
}

