"use client";

/**
 * OpenCode services manager modal (attempt 15, prototype v05): list of
 * named services + the auto-discovered desktop pseudo-entry, radio-
 * active selection, per-row Edit/Remove, and a selected-service editor.
 * Discovered entry semantics: activeServiceId null = use discovery;
 * the discovered row is selectable (sets active to null) but never
 * editable-removable (Edit reveals read-only fields). Passwords are
 * write-only: blank keeps the saved credential, it is never shown.
 * Test connection = save the draft, then probe via the status route.
 */
import { useCallback, useEffect, useState } from "react";
import type { OpenCodeAcpStatus, OpenCodeAcpServiceStored } from "@/src/core";
import { Button } from "@/components/ui/button";
import { ConnectionDialog, ConnectionFooter } from "./connection-controls";

export interface OpenCodeServiceDraft {
	id: string;
	name: string;
	baseUrl: string;
	username: string;
	password: string;
	locationDirectory: string;
	timeoutSeconds: string;
}

export const OPENCODE_DISCOVERED_ID = "__discovered__";

function hostOf(baseUrl: string): string {
	try { return new URL(baseUrl).host; } catch { return baseUrl; }
}

const inputClass = "mt-1 h-7 w-full rounded-sm border border-border bg-background px-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50";

export function OpenCodeServicesModal({
	open, onClose, services, activeServiceId, status, disabled,
	onSelectActive, onSaveService, onRemoveService, onTestConnection,
}: {
	open: boolean;
	onClose: () => void;
	services: OpenCodeAcpServiceStored[];
	activeServiceId: string | null;
	status: OpenCodeAcpStatus | null;
	disabled: boolean;
	onSelectActive: (id: string | null) => Promise<void>;
	onSaveService: (draft: OpenCodeServiceDraft) => Promise<void>;
	onRemoveService: (id: string) => Promise<void>;
	onTestConnection: (draft: OpenCodeServiceDraft) => Promise<string>;
}) {
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [draft, setDraft] = useState<OpenCodeServiceDraft | null>(null);
	const [testResult, setTestResult] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const discovered = status?.discovered;
	const effectiveSelected = selectedId ?? activeServiceId ?? OPENCODE_DISCOVERED_ID;
	const isDiscoveredSelected = effectiveSelected === OPENCODE_DISCOVERED_ID;

	const openEditor = useCallback((id: string | null, isNew: boolean, svc?: OpenCodeAcpServiceStored, discoveredHost?: string) => {
		setSelectedId(id);
		setTestResult(null);
		setError(null);
		if (isNew) {
			setDraft({ id: typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : "svc-" + Date.now(), name: "", baseUrl: "", username: "", password: "", locationDirectory: "", timeoutSeconds: "" });
		} else if (svc) {
			setDraft({ id: svc.id, name: svc.name, baseUrl: svc.baseUrl, username: svc.username ?? "", password: "", locationDirectory: svc.locationDirectory ?? "", timeoutSeconds: svc.timeoutMs ? String(Math.round(svc.timeoutMs / 1000)) : "" });
		} else {
			setDraft({ id: OPENCODE_DISCOVERED_ID, name: "Desktop — this machine (auto-discovered)", baseUrl: discoveredHost ? "http://" + discoveredHost : "", username: "opencode", password: "", locationDirectory: "", timeoutSeconds: "" });
		}
	}, []);

	useEffect(() => { if (open) { setSelectedId(null); setDraft(null); setTestResult(null); setError(null); } }, [open]);

	if (!open) return null;

	const run = async (fn: () => Promise<void>) => {
		setBusy(true); setError(null);
		try { await fn(); } catch { setError("Could not save OpenCode services."); } finally { setBusy(false); }
	};

	const statusOf = (id: string) => status?.services?.find((s) => s.id === id);
	const draftSvc = draft && !draftIsDiscovered(draft) ? services.find((s) => s.id === draft.id) : undefined;

	return (
		<ConnectionDialog onClose={() => { setDraft(null); onClose(); return "closed"; }} busy={busy} label="OpenCode services" testid="opencode-services-modal" backdropTestid="opencode-services-backdrop">
			<div className="flex items-start justify-between gap-4">
				<div>
					<h3 className="text-base font-semibold text-foreground">OpenCode services</h3>
					<p className="mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">Choose which OpenCode instance supplies the model list. One service is active at a time; switching takes effect on the next request. Teaching turns run through the local <code>opencode acp</code> binary today.</p>
				</div>
				<Button type="button" size="xs" variant="outline" disabled={disabled || busy} onClick={() => openEditor(null, true)} data-testid="opencode-services-add">Add service</Button>
			</div>
			{error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
			<div className="mt-4 space-y-2">
				<p className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Services</p>
				<div className={"flex items-center gap-3 rounded-md border px-3 py-2.5 " + (isDiscoveredSelected ? "border-primary bg-primary/10" : "border-border")} data-testid="opencode-service-row-discovered">
					<button type="button" aria-label="Use auto-discovered service" aria-pressed={isDiscoveredSelected} disabled={disabled || busy} onClick={() => void run(async () => { await onSelectActive(null); setSelectedId(OPENCODE_DISCOVERED_ID); })} className="flex flex-1 items-center gap-3 text-left">
						<span aria-hidden className={"h-3.5 w-3.5 shrink-0 rounded-full border-2 " + (isDiscoveredSelected ? "border-primary bg-primary" : "border-muted-foreground/50")} />
						<span className="min-w-0">
							<span className="flex flex-wrap items-baseline gap-x-2 text-[13px] font-medium text-foreground">Desktop — this machine (auto-discovered)
								{discovered && <span className={discovered.modelsAvailable ? "text-[11px] text-success" : "text-[11px] text-destructive"}>{discovered.modelsAvailable ? "Connected · " + (discovered.modelsCount ?? 0) + " models" : "Unreachable"}</span>}
								{isDiscoveredSelected && <span className="text-[11px] font-bold tracking-wide text-primary">ACTIVE</span>}
							</span>
							<span className="block truncate text-xs text-muted-foreground">{discovered?.host ?? "No service registry found on this machine"}</span>
						</span>
					</button>
					<span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">Auto-discovered</span>
					<button type="button" className="shrink-0 text-xs text-muted-foreground hover:text-foreground" onClick={() => openEditor(OPENCODE_DISCOVERED_ID, false, undefined, discovered?.host)} data-testid="opencode-service-edit-discovered">Edit</button>
				</div>
				{services.map((svc) => {
					const st = statusOf(svc.id);
					const isActive = effectiveSelected === svc.id;
					return (
						<div key={svc.id} className={"flex items-center gap-3 rounded-md border px-3 py-2.5 " + (isActive ? "border-primary bg-primary/10" : "border-border")} data-testid={"opencode-service-row-" + svc.id}>
							<button type="button" aria-label={"Use " + svc.name} aria-pressed={isActive} disabled={disabled || busy} onClick={() => void run(async () => { await onSelectActive(svc.id); setSelectedId(svc.id); })} className="flex flex-1 items-center gap-3 text-left">
								<span aria-hidden className={"h-3.5 w-3.5 shrink-0 rounded-full border-2 " + (isActive ? "border-primary bg-primary" : "border-muted-foreground/50")} />
								<span className="min-w-0">
									<span className="flex flex-wrap items-baseline gap-x-2 text-[13px] font-medium text-foreground">{svc.name}
										{st && st.modelsAvailable !== undefined && <span className={st.modelsAvailable ? "text-[11px] text-success" : "text-[11px] text-destructive"}>{st.modelsAvailable ? "Connected · " + (st.modelsCount ?? 0) + " models" : "Unreachable"}</span>}
										{isActive && <span className="text-[11px] font-bold tracking-wide text-primary">ACTIVE</span>}
									</span>
									<span className="block truncate text-xs text-muted-foreground">{hostOf(svc.baseUrl)}</span>
								</span>
							</button>
							<button type="button" className="shrink-0 text-xs text-muted-foreground hover:text-foreground" onClick={() => openEditor(svc.id, false, svc)} data-testid={"opencode-service-edit-" + svc.id}>Edit</button>
							<button type="button" className="shrink-0 text-xs text-destructive hover:text-destructive/80" disabled={disabled || busy} onClick={() => void run(async () => { await onRemoveService(svc.id); if (draft?.id === svc.id) setDraft(null); })} data-testid={"opencode-service-remove-" + svc.id}>Remove</button>
						</div>
					);
				})}
			</div>
			{draft && (
				<div className="mt-4 rounded-md border border-border bg-background/60 p-3" data-testid="opencode-service-editor">
					<p className="text-xs font-medium text-foreground">{draft.id === OPENCODE_DISCOVERED_ID ? "Selected service — Desktop (auto-discovered, read-only)" : "Selected service"}</p>
					<div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
						<label className="block text-xs text-muted-foreground">Name<input data-testid="opencode-service-name" type="text" readOnly={draftIsDiscovered(draft)} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className={inputClass} /></label>
						<label className="block text-xs text-muted-foreground">Base URL<input data-testid="opencode-service-base-url" type="text" readOnly={draftIsDiscovered(draft)} value={draft.baseUrl} onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })} placeholder="http://127.0.0.1:4096" className={inputClass} /></label>
						<label className="block text-xs text-muted-foreground">Username<input data-testid="opencode-service-username" type="text" readOnly={draftIsDiscovered(draft)} value={draft.username} onChange={(e) => setDraft({ ...draft, username: e.target.value })} placeholder="opencode" className={inputClass} /></label>
						<label className="block text-xs text-muted-foreground">Password<span className="flex items-center gap-2"><input data-testid="opencode-service-password" type="password" readOnly={draftIsDiscovered(draft)} value={draft.password} onChange={(e) => setDraft({ ...draft, password: e.target.value })} placeholder={draftSvc?.passwordSet ? "Saved — blank keeps it" : "Service password"} autoComplete="off" className={inputClass + " flex-1"} />{draftSvc?.passwordSet && <span className="shrink-0 rounded-full border border-success px-2 py-0.5 text-[10px] uppercase tracking-wide text-success">Saved</span>}</span></label>
						<label className="block text-xs text-muted-foreground">Location directory<input data-testid="opencode-service-location" type="text" readOnly={draftIsDiscovered(draft)} value={draft.locationDirectory} onChange={(e) => setDraft({ ...draft, locationDirectory: e.target.value })} placeholder="Leave blank for the LearnHarness default" className={inputClass} /></label>
						<label className="block text-xs text-muted-foreground">Timeout (seconds)<input data-testid="opencode-service-timeout" type="text" readOnly={draftIsDiscovered(draft)} value={draft.timeoutSeconds} onChange={(e) => setDraft({ ...draft, timeoutSeconds: e.target.value })} placeholder="10" className={inputClass} /></label>
					</div>
					<p className="mt-2 text-[11px] text-muted-foreground">{draft.id === OPENCODE_DISCOVERED_ID ? "Auto-discovered services are detected on this machine; they cannot be edited or removed here. To point Desktop at a different port, add a custom service." : "Blank password keeps the saved credential. Test connection saves first, then probes this service."}</p>
					{testResult && <p className="mt-1 text-xs" data-testid="opencode-service-test-result">{testResult}</p>}
					{!draftIsDiscovered(draft) && (
						<div className="mt-3 flex flex-wrap gap-2">
							<Button type="button" size="xs" variant="outline" disabled={disabled || busy || !draft.name.trim() || !draft.baseUrl.trim()} onClick={() => void run(async () => { await onSaveService(draft); setDraft({ ...draft, password: "" }); })} data-testid="opencode-service-save">Save service</Button>
							<Button type="button" size="xs" variant="ghost" className="text-muted-foreground" disabled={disabled || busy || !draft.name.trim() || !draft.baseUrl.trim()} onClick={() => void run(async () => { const r = await onTestConnection(draft); setTestResult(r); setDraft({ ...draft, password: "" }); })} data-testid="opencode-service-test">Test connection</Button>
						</div>
					)}
				</div>
			)}
			<ConnectionFooter leading={<span className="text-[11px] text-muted-foreground">Esc to close</span>} testid="opencode-services-footer">
				<Button type="button" size="xs" variant="outline" onClick={() => { setDraft(null); onClose(); }} data-testid="opencode-services-close">Close</Button>
			</ConnectionFooter>
		</ConnectionDialog>
	);
}

function draftIsDiscovered(draft: OpenCodeServiceDraft): boolean {
	return draft.id === OPENCODE_DISCOVERED_ID;
}

