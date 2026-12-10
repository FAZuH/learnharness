"use client";

/**
 * The ACP-teaching model control (attempt-9 picker): the stats-bar chip
 * counterpart of ModelControl for composers whose teaching turns run on
 * the OpenCode ACP driver. Shows the effective OpenCode pin (or
 * OpenCode's advertised default) instead of the Pi model + thinking
 * pills; clicking opens the SAME ModelMenuList machine fed with the
 * OpenCode-advertised models from the catalog surface
 * (teachingDriverModels). A pick persists server-side as the settings
 * opencodeAcp.model pin (PUT replace-whole section, enabled preserved)
 * and notifies — the next teaching turn pins it (fingerprint restart).
 * Env-forced (LH_ACP_MODEL set): the chip is disabled with an env note —
 * the deployment pin always wins and cannot be overridden here.
 * Pi mode / practice / side surfaces keep ModelControl untouched.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ModelCatalogEntry, UserSettings } from "@/src/core";
import { prettyModel } from "@/components/usage-format";
import { ModelMenuList } from "@/components/settings/model-menu";
import { MenuShell } from "@/components/menu-shell";
import { ModelPickerPill } from "@/components/model-picker-pill";
import { Hint } from "@/components/ui/hint";
import { useInteractionLayers } from "@/components/interaction-layers";
import { useModelCatalog } from "@/components/model-catalog";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";

export function OpenCodeModelControl({ onModelChange }: { onModelChange?: (model: string | undefined) => void }) {
	const { catalog, refresh } = useModelCatalog();
	const [open, setOpen] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [section, setSection] = useState<{ enabled: boolean; model?: string } | undefined>(undefined);
	const sectionReadSeq = useRef(0);
	const containerRef = useRef<HTMLDivElement>(null);
	const interactions = useInteractionLayers();

	const surface = catalog?.teachingDriverModels;
	const envForced = surface?.pinSource === "env";
	const pin = surface?.pin;
	const shown = pin ?? surface?.defaultModel;

	const readSection = useCallback(() => {
		const seq = ++sectionReadSeq.current;
		fetch("/api/settings", { cache: "no-store" })
			.then((r) => r.json() as Promise<{ settings: UserSettings | null }>)
			.then((body) => { if (sectionReadSeq.current === seq) setSection({ enabled: body.settings?.opencodeAcp?.enabled === true, model: body.settings?.opencodeAcp?.model }); })
			.catch(() => { /* chip stays display-only until a read lands */ });
	}, []);

	useEffect(() => { readSection(); }, [readSection]);
	useSettingsSaved((name) => { if (name === "opencodeAcp") readSection(); });

	// Report the effective OpenCode model identity like ModelControl does
	// for the stats bar's context join (unknown to the Pi catalog => the
	// bar stays usage-only, never a guessed limit).
	useEffect(() => {
		onModelChange?.(shown ? `opencode:${shown}` : undefined);
	}, [shown, onModelChange]);

	// Same outside-click discipline as ModelControl: any pointerdown
	// outside the open menu (or Esc via MenuShell) closes it.
	useEffect(() => {
		if (!open) return;
		const onPointerDown = (e: PointerEvent) => {
			const popup = interactions.getTopLayer();
			if (popup?.kind !== "popup" || !containerRef.current?.contains(popup.anchorRef?.current ?? null) || !interactions.isElementEligible(popup.rootRef.current)) return;
			const t = e.target as Element;
			if (t instanceof Element && t.closest("[data-lh-menu]")) return;
			if (containerRef.current && !containerRef.current.contains(t)) setOpen(false);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [open, interactions]);

	const savePin = useCallback(async (model: string | undefined) => {
		setError(null);
		if (!section) { setError("Could not load settings — try again."); return; }
		// Sequence-bump on write (only once a section exists — bumping on
		// the error path would strand the in-flight initial read): any
		// read issued before this PUT that lands after the PUT response
		// must not overwrite the write.
		const seq = ++sectionReadSeq.current;
		try {
			const res = await fetch("/api/settings/opencodeAcp", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: section.enabled, ...(model ? { model } : {}) }),
			});
			if (!res.ok) {
				const body = (await res.json().catch(() => ({}))) as { error?: string };
				setError(body.error ?? `settings rejected (${res.status})`);
				return;
			}
			const stored = ((await res.json().catch(() => null)) as { settings?: UserSettings } | null)?.settings?.opencodeAcp;
			if (sectionReadSeq.current === seq) setSection({ enabled: stored?.enabled === true, model: stored?.model });
			setOpen(false);
			notifySettingsSaved("opencodeAcp");
		} catch {
			setError("Could not reach the server — try again.");
		}
	}, [section]);

	const pick = (entry: ModelCatalogEntry) => { void savePin(entry.id); };

	const label = shown ? prettyModel(shown) : surface?.available ? "OpenCode default" : "OpenCode";
	const suffix = envForced ? " · env" : pin ? "" : shown ? " · default" : "";

	return (
		<div ref={containerRef} className="relative flex items-center gap-1.5" data-testid="opencode-model-control">
			<Hint
				label={envForced ? `Pinned by LH_ACP_MODEL${pin ? `: ${pin}` : ""} — the env pin overrides the picker` : shown ? `OpenCode: ${shown}` : "OpenCode model"}
				action="open-model-picker"
				side="bottom"
			>
				<ModelPickerPill
					data-testid="opencode-model-chip"
					disabled={envForced}
					onClick={() => { if (envForced) return; setOpen((o) => !o); setError(null); refresh(); }}
					aria-expanded={open}
				>{label}{suffix}</ModelPickerPill>
			</Hint>
			{open && (
				<MenuShell
					anchorRef={containerRef}
					testid="opencode-model-menu" onClose={() => { setOpen(false); return "closed"; }}
					preferredSide="up"
					menuClass="flex w-[22rem] flex-col rounded-xl border bg-card p-2 text-xs shadow-xl"
				>
					{error && <div className="mb-1.5 text-destructive">{error}</div>}
					<ModelMenuList
						models={surface?.models}
						// Highlight needs BOTH coordinates of the tier-qualified join key:
						// provider is the pin's first segment (rows span providers).
						effectiveId={pin ?? surface?.defaultModel}
						effectiveProvider={(pin ?? surface?.defaultModel)?.split("/")[0]}
						onPick={pick}
						footer={surface?.pending
							? "Loading OpenCode models…"
							: surface?.available
								? "Pin applies to ACP teaching turns"
								: pin
									? "OpenCode models unavailable — pinned turns fail closed if the pin is not advertised"
									: "OpenCode models unavailable — teaching runs on OpenCode's default selection"}
					/>
					{surface?.pinSource === "settings" && (
						<button
							type="button"
							data-testid="opencode-model-clear-pin"
							className="mt-2 cursor-pointer text-left text-muted-foreground transition-colors hover:text-foreground"
							onClick={() => void savePin(undefined)}
						>Use OpenCode default (clear pin)</button>
					)}
				</MenuShell>
			)}
		</div>
	);
}
