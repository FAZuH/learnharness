"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { OPENCODE_ACP_MINIMUM_VERSION, type OpenCodeAcpStatus, type UserSettings, type OpenCodeAcpServiceStored } from "@/src/core";
import { MenuShell } from "@/components/menu-shell";
import { OpenCodeServicesModal, type OpenCodeServiceDraft } from "./opencode-services";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";

export function openCodeAcpStatusLabel(status: OpenCodeAcpStatus | null): string {
	switch (status?.state) {
		case "not-found": return "Not found";
		case "meets-minimum": return `Version ${status.version} · meets minimum`;
		case "update-required": return `Version ${status.version} · update required`;
		default: return "Version could not be checked";
	}
}

export function openCodeAcpServiceLabel(status: OpenCodeAcpStatus | null): string {
	if (!status || status.source === undefined) return "";
	const host = status.baseUrlHost ? ` · ${status.baseUrlHost}` : "";
	const models = status.modelsAvailable ? " · models available" : " · models unavailable";
	return status.source === "override" ? `Service: your override${host}${models}` : status.source === "discovered" ? `Service: discovered desktop${host}${models}` : `Service: none found — teaching uses the local binary${models}`;
}

const AUTH_HINT = "Not signed in to OpenCode? Run `opencode auth login`.";

/** Test-connection failure copy: mapped from the status probe's reason. */
function connectErrorText(hit?: { host?: string; error?: "auth" | "unreachable" | "http" | "empty" | "timeout" }): string {
	const host = hit?.host ?? "the configured address";
	switch (hit?.error) {
		case "unreachable": return `Cannot reach OpenCode service at ${host}.`;
		case "auth":
		case "empty": return AUTH_HINT;
		case "timeout": return `OpenCode service timed out at ${host}.`;
		default: return `OpenCode service error: ${hit?.error ?? "unavailable"}.`;
	}
}

/** Inline error copy (attempt 19): problems surface only when a service is
 *  actually used/tested, replacing the old standing caveat paragraph. */
export function openCodeAcpInlineError(status: OpenCodeAcpStatus | null, activeServiceId: string | null): string | undefined {
	if (!status) return undefined;
	if (status.state === "update-required") return `Unsupported OpenCode version ${status.version ?? "unknown"} \u2014 v${OPENCODE_ACP_MINIMUM_VERSION}+ required.`;
	const entry = activeServiceId ? status.services?.find((svc) => svc.id === activeServiceId) : status.discovered;
	if (!entry || entry.modelsAvailable !== false) return undefined;
	switch (entry.error) {
		case "unreachable": return `Cannot reach OpenCode service at ${entry.host}.`;
		case "auth":
		case "empty": return AUTH_HINT;
		case "timeout": return `OpenCode service timed out at ${entry.host}.`;
		default: return `OpenCode service error: ${entry.error ?? "unavailable"}.`;
	}
}

export function OpenCodeAcpInstallationStatus() {
	const [enabled, setEnabled] = useState(false);
	const [model, setModel] = useState<string | undefined>(undefined);
	const [services, setServices] = useState<OpenCodeAcpServiceStored[]>([]);
	const [activeServiceId, setActiveServiceId] = useState<string | null>(null);
	const [manageOpen, setManageOpen] = useState(false);
	const [dropdownOpen, setDropdownOpen] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<OpenCodeAcpStatus | null>(null);
	const [capability, setCapability] = useState<"acp" | "pi" | null>(null);
	const [busy, setBusy] = useState(false);
	const request = useRef<AbortController | null>(null);
	const settingsRead = useRef<AbortController | null>(null);
	const settingsWrite = useRef<AbortController | null>(null);
	const dropdownRef = useRef<HTMLDivElement>(null);

	const read = useCallback(async () => {
		settingsRead.current?.abort();
		const controller = new AbortController();
		settingsRead.current = controller;
		setLoaded(false);
		try {
			const response = await fetch("/api/settings", { cache: "no-store", signal: controller.signal });
			if (!response.ok) throw new Error("settings unavailable");
			const body = await response.json() as { settings: UserSettings | null };
			if (!controller.signal.aborted) {
				setEnabled(body.settings?.opencodeAcp?.enabled === true);
				setModel(body.settings?.opencodeAcp?.model);
				setServices(body.settings?.opencodeAcp?.services ?? []);
				setActiveServiceId(body.settings?.opencodeAcp?.activeServiceId ?? null);
				setLoaded(true);
				setError(null);
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not load OpenCode settings.");
		}
	}, []);
	useEffect(() => {
		void read();
		return () => { settingsRead.current?.abort(); settingsWrite.current?.abort(); };
	}, [read]);
	useSettingsSaved((section) => { if (section === "opencodeAcp") void read(); });

	const save = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/settings/opencodeAcp", { method: "PUT", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: next, ...(model ? { model } : {}), services, activeServiceId }), signal: controller.signal });
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (typeof body.settings?.opencodeAcp?.enabled !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(body.settings.opencodeAcp.enabled);
				setModel(body.settings.opencodeAcp.model);
				if (body.settings.opencodeAcp.services) setServices(body.settings.opencodeAcp.services);
				if (body.settings.opencodeAcp.activeServiceId !== undefined) setActiveServiceId(body.settings.opencodeAcp.activeServiceId);
				notifySettingsSaved("opencodeAcp");
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not save OpenCode settings.");
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

	const putSection = useCallback(async (partial: Record<string, unknown>): Promise<UserSettings["opencodeAcp"] | undefined> => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/settings/opencodeAcp", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(partial), signal: controller.signal });
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			const section = body.settings?.opencodeAcp;
			if (!controller.signal.aborted && section) {
				setEnabled(section.enabled === true);
				setModel(section.model);
				if (section.services) setServices(section.services);
				if (section.activeServiceId !== undefined) setActiveServiceId(section.activeServiceId);
				notifySettingsSaved("opencodeAcp");
			}
			return section;
		} catch {
			if (!controller.signal.aborted) setError("Could not save OpenCode settings.");
			return undefined;
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	}, []);

	const selectActive = useCallback(async (id: string | null) => {
		const section = await putSection({ enabled, ...(model ? { model } : {}), activeServiceId: id });
		if (!section) throw new Error("settings write failed");
		void refresh(true);
	}, [enabled, model, putSection]);

	const saveService = useCallback(async (draft: OpenCodeServiceDraft) => {
		const entry = {
			id: draft.id, name: draft.name.trim(), baseUrl: draft.baseUrl.trim(),
			...(draft.username.trim() ? { username: draft.username.trim() } : {}),
			...(draft.locationDirectory.trim() ? { locationDirectory: draft.locationDirectory.trim() } : {}),
			...(draft.timeoutSeconds.trim() && Number.isFinite(Number(draft.timeoutSeconds)) ? { timeoutMs: Math.round(Number(draft.timeoutSeconds) * 1000) } : {}),
			...(draft.password ? { password: draft.password } : {}),
		};
		const exists = services.some((s) => s.id === draft.id);
		const nextServices = exists ? services.map((s) => (s.id === draft.id ? entry : stripPasswordSet(s))) : [...services.map(stripPasswordSet), entry];
		const section = await putSection({ enabled, ...(model ? { model } : {}), services: nextServices, activeServiceId });
		if (!section) throw new Error("settings write failed");
		void refresh(true);
	}, [enabled, model, services, activeServiceId, putSection]);

	const removeService = useCallback(async (id: string) => {
		const nextServices = services.filter((s) => s.id !== id).map(stripPasswordSet);
		const section = await putSection({ enabled, ...(model ? { model } : {}), services: nextServices, activeServiceId: activeServiceId === id ? null : activeServiceId });
		if (!section) throw new Error("settings write failed");
		void refresh(true);
	}, [enabled, model, services, activeServiceId, putSection]);

	const testConnection = useCallback(async (draft: OpenCodeServiceDraft): Promise<string> => {
		await saveService(draft);
		const fresh = await fetch("/api/opencode-acp", { cache: "no-store", headers: { "x-learnharness-opencode-acp": "1" } }).then((r) => r.json().catch(() => null)) as OpenCodeAcpStatus | null;
		if (fresh) setStatus(fresh);
		const hit = fresh?.services?.find((s) => s.id === draft.id);
		if (!hit?.modelsAvailable) throw new Error(connectErrorText(hit));
		return "Connected \u00b7 " + (hit.modelsCount ?? 0) + " models";
	}, [saveService]);

	// Capability is fetched in every toggle state (env-forced labels need it
	// even when off); the version probe still only shows when enabled.
	// The cache-bypassing recheck header goes out ONLY on the explicit
	// Check again action — plain loads use the server-side cached probe.
	const refresh = useCallback(async (bypassCache = false) => {
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setBusy(true);
		try {
			const headers: Record<string, string> = { "x-learnharness-opencode-acp": "1" };
			if (bypassCache) headers["x-learnharness-opencode-acp-recheck"] = "1";
			const response = await fetch("/api/opencode-acp", { cache: "no-store", signal: controller.signal, headers });
			const value = await response.json().catch(() => null) as (OpenCodeAcpStatus & { capability?: "acp" | "pi" }) | null;
			if (!controller.signal.aborted && (value?.capability === "acp" || value?.capability === "pi")) setCapability(value.capability);
			if (!response.ok) throw new Error("status unavailable");
			if (!value || !["not-found", "meets-minimum", "update-required", "version-unchecked"].includes(value.state)
				|| value.minimumVersion !== OPENCODE_ACP_MINIMUM_VERSION
				|| (value.version !== null && (typeof value.version !== "string" || !/^\d+\.\d+\.\d+$/.test(value.version)))) throw new Error("invalid status");
			if (!controller.signal.aborted) setStatus(value);
		} catch {
			if (!controller.signal.aborted) setStatus(null);
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	}, []);
	useEffect(() => {
		void refresh();
		return () => request.current?.abort();
	}, [refresh]);
	useEffect(() => {
		if (enabled) void refresh();
		else { setStatus(null); setBusy(false); }
	}, [enabled, refresh]);

	const inlineError = openCodeAcpInlineError(status, activeServiceId);
	const activeEntry = activeServiceId ? services.find((s) => s.id === activeServiceId) : undefined;
	const discoveredLabel = status?.discovered ? "Desktop \u2014 " + status.discovered.host : "Desktop \u2014 this machine (auto-discovered)";
	const selectedLabel = activeEntry ? activeEntry.name + " \u2014 " + hostOf(activeEntry.baseUrl) : discoveredLabel;

	return <div className="space-y-2" data-testid="opencode-acp-installation">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">OpenCode (ACP)</span>
			<Toggle label="OpenCode (ACP)" checked={enabled} disabled={!loaded || saving} onChange={(next) => void save(next)} />
			{loaded && capability === "acp" && !enabled && <span className="text-xs text-muted-foreground">on via LH_TEACH_DRIVER=acp</span>}
			{loaded && capability === "pi" && enabled && <span className="text-xs text-muted-foreground">off via LH_TEACH_DRIVER=pi</span>}
		</div>
		{error && <p role="alert" className="text-xs text-error">{error}</p>}
		{enabled && <>
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground">{busy ? "Checking…" : openCodeAcpStatusLabel(status)}</span>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={busy} onClick={() => void refresh(true)} data-testid="opencode-acp-check-again">Check again</Button>
			</div>
			<p className="text-xs text-muted-foreground" data-testid="opencode-acp-service-status">{openCodeAcpServiceLabel(status)}</p>
			{inlineError && <p role="alert" className="text-xs text-error" data-testid="opencode-acp-inline-error">{inlineError}</p>}
			<p className="text-xs leading-relaxed text-muted-foreground">Sign in once in your terminal: <code>opencode auth login</code>. LearnHarness starts <code>opencode acp</code> for each teaching turn.</p>
			<p className="text-xs leading-relaxed text-muted-foreground">Choose the teaching model in the composer chip; to pin it, set <code>LH_ACP_MODEL</code> (otherwise the default applies).</p>
			<p className="text-xs leading-relaxed text-muted-foreground">Requires OpenCode v{OPENCODE_ACP_MINIMUM_VERSION}+. Override with <code>LH_TEACH_DRIVER=pi</code>.</p>
			<div className="flex flex-wrap items-center gap-3">
				<div ref={dropdownRef} className="relative">
					<Button type="button" size="sm" variant="outline" className="cursor-pointer" disabled={!loaded || saving} aria-expanded={dropdownOpen} onClick={() => setDropdownOpen((o) => !o)} data-testid="opencode-acp-service-dropdown">{selectedLabel} ▾</Button>
					{dropdownOpen && (
						<MenuShell anchorRef={dropdownRef} testid="opencode-service-menu" onClose={() => { setDropdownOpen(false); return "closed"; }} preferredSide="down" menuClass="flex w-72 flex-col rounded-xl border bg-card p-2 text-xs shadow-xl">
							<button type="button" className="rounded px-2 py-1.5 text-left hover:bg-muted" onClick={() => { setDropdownOpen(false); void selectActive(null).catch(() => { /* surfaced via panel error state */ }); }} data-testid="opencode-service-pick-discovered">{discoveredLabel}</button>
							{services.map((svc) => (
								<button key={svc.id} type="button" className="rounded px-2 py-1.5 text-left hover:bg-muted" onClick={() => { setDropdownOpen(false); void selectActive(svc.id).catch(() => { /* surfaced via panel error state */ }); }} data-testid={"opencode-service-pick-" + svc.id}>{svc.name} — {hostOf(svc.baseUrl)}</button>
							))}
						</MenuShell>
					)}
				</div>
				<button type="button" className="text-xs text-primary hover:underline" onClick={() => { setManageOpen(true); void refresh(true); }} data-testid="opencode-acp-manage">Manage…</button>
			</div>
			<p className="text-xs leading-relaxed text-muted-foreground">Verify AI claims independently—they may be inaccurate, incomplete, misleading, or outdated.</p>
		</>}
		<OpenCodeServicesModal open={manageOpen} onClose={() => setManageOpen(false)} services={services} activeServiceId={activeServiceId} status={status} disabled={!loaded || saving} onSelectActive={selectActive} onSaveService={saveService} onRemoveService={removeService} onTestConnection={testConnection} />
	</div>;
}


function hostOf(baseUrl: string): string {
	try { return new URL(baseUrl).host; } catch { return baseUrl; }
}

function stripPasswordSet(svc: OpenCodeAcpServiceStored): Record<string, unknown> {
	const { passwordSet: _ps, ...rest } = svc as OpenCodeAcpServiceStored & { passwordSet?: boolean };
	return rest;
}
