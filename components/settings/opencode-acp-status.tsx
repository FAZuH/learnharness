"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { OPENCODE_ACP_MINIMUM_VERSION, type OpenCodeAcpStatus, type UserSettings } from "@/src/core";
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

export function OpenCodeAcpInstallationStatus() {
	const [enabled, setEnabled] = useState(false);
	const [model, setModel] = useState<string | undefined>(undefined);
	const [httpBaseUrl, setHttpBaseUrl] = useState("");
	const [httpUsername, setHttpUsername] = useState("");
	const [httpLocation, setHttpLocation] = useState("");
	const [httpPassword, setHttpPassword] = useState("");
	const [httpPasswordSet, setHttpPasswordSet] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<OpenCodeAcpStatus | null>(null);
	const [capability, setCapability] = useState<"acp" | "pi" | null>(null);
	const [busy, setBusy] = useState(false);
	const request = useRef<AbortController | null>(null);
	const settingsRead = useRef<AbortController | null>(null);
	const settingsWrite = useRef<AbortController | null>(null);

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
				setHttpBaseUrl(body.settings?.opencodeAcp?.http?.baseUrl ?? "");
				setHttpUsername(body.settings?.opencodeAcp?.http?.username ?? "");
				setHttpLocation(body.settings?.opencodeAcp?.http?.locationDirectory ?? "");
				setHttpPasswordSet((body.settings?.opencodeAcp?.http as { passwordSet?: boolean } | undefined)?.passwordSet === true);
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
				body: JSON.stringify({ enabled: next, ...(model ? { model } : {}), http: { ...(httpBaseUrl.trim() ? { baseUrl: httpBaseUrl.trim() } : {}), ...(httpUsername.trim() ? { username: httpUsername.trim() } : {}), ...(httpLocation.trim() ? { locationDirectory: httpLocation.trim() } : {}) } }), signal: controller.signal });
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (typeof body.settings?.opencodeAcp?.enabled !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(body.settings.opencodeAcp.enabled);
				setModel(body.settings.opencodeAcp.model);
				notifySettingsSaved("opencodeAcp");
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not save OpenCode settings.");
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

	const saveHttp = async (clear: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const http = clear
				? null
				: {
					...(httpBaseUrl.trim() ? { baseUrl: httpBaseUrl.trim() } : {}),
					...(httpUsername.trim() ? { username: httpUsername.trim() } : {}),
					...(httpLocation.trim() ? { locationDirectory: httpLocation.trim() } : {}),
					...(httpPassword ? { password: httpPassword } : {}),
				};
			const response = await fetch("/api/settings/opencodeAcp", { method: "PUT", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled, ...(model ? { model } : {}), http }), signal: controller.signal });
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (!controller.signal.aborted) {
				setHttpPassword("");
				setHttpPasswordSet((body.settings?.opencodeAcp?.http as { passwordSet?: boolean } | undefined)?.passwordSet === true);
				if (clear) { setHttpBaseUrl(""); setHttpUsername(""); setHttpLocation(""); }
				notifySettingsSaved("opencodeAcp");
				void refresh(true);
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not save OpenCode backend settings.");
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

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
			<p className="text-xs leading-relaxed text-muted-foreground"><strong className="font-medium">Install OpenCode and sign in in your terminal (<code>opencode auth login</code> or <code>opencode acp --login</code>).</strong> LearnHarness starts it per teaching turn—no background process required. The model list above comes from the resolved OpenCode service below; teaching turns themselves run through the local `opencode acp` binary. (When a WS-capable OpenCode build ships, turns will use that same service.) Pick the teaching model from the composer model chip, or leave it OpenCode-managed; LH_ACP_MODEL pins it for every session.</p>
			<p className="text-xs leading-relaxed text-muted-foreground">Checks installation/version only—not authentication, model access, or quota. OpenCode controls billing. Requires v{OPENCODE_ACP_MINIMUM_VERSION}+. The LH_TEACH_DRIVER=pi environment variable, when set, overrides this toggle.</p>
			<div className="space-y-2 rounded-sm border border-border/60 p-3" data-testid="opencode-acp-advanced">
				<p className="text-xs font-medium text-foreground">OpenCode backend (advanced)</p>
				<p className="text-xs leading-relaxed text-muted-foreground">Point LearnHarness at a specific OpenCode service (its model list; teaching turns still run through the local binary today). Leave blank to auto-discover the running desktop service. The password is write-only: blank keeps the saved one, and it is never shown back.</p>
				<label className="block text-xs text-muted-foreground">Base URL<input data-testid="opencode-acp-http-base-url" type="text" value={httpBaseUrl} onChange={(e) => setHttpBaseUrl(e.target.value)} placeholder="http://127.0.0.1:4096" className="mt-1 h-7 w-full rounded-sm border border-border bg-background px-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50" /></label>
				<label className="block text-xs text-muted-foreground">Username<input data-testid="opencode-acp-http-username" type="text" value={httpUsername} onChange={(e) => setHttpUsername(e.target.value)} placeholder="opencode" className="mt-1 h-7 w-full rounded-sm border border-border bg-background px-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50" /></label>
				<label className="block text-xs text-muted-foreground">Password<input data-testid="opencode-acp-http-password" type="password" value={httpPassword} onChange={(e) => setHttpPassword(e.target.value)} placeholder={httpPasswordSet ? "Saved — blank keeps it" : "Service password"} autoComplete="off" className="mt-1 h-7 w-full rounded-sm border border-border bg-background px-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50" /></label>
				<label className="block text-xs text-muted-foreground">Location directory (optional)<input data-testid="opencode-acp-http-location" type="text" value={httpLocation} onChange={(e) => setHttpLocation(e.target.value)} placeholder="Leave blank for the LearnHarness default" className="mt-1 h-7 w-full rounded-sm border border-border bg-background px-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50" /></label>
				<div className="flex flex-wrap gap-2">
					<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={saving} onClick={() => void saveHttp(false)} data-testid="opencode-acp-http-save">Save backend</Button>
					<Button type="button" size="xs" variant="ghost" className="cursor-pointer text-muted-foreground disabled:cursor-not-allowed" disabled={saving} onClick={() => void saveHttp(true)} data-testid="opencode-acp-http-clear">Clear override (auto-discover)</Button>
				</div>
			</div>
			<p className="text-xs leading-relaxed text-muted-foreground">Verify AI claims independently—they may be inaccurate, incomplete, misleading, or outdated.</p>
		</>}
	</div>;
}
