/** Attempt-9 picker UI: the OpenCode model chip + menu in ACP teaching.
 *  Chip shows pin/default/env state; picking persists the settings pin
 *  and notifies; env-forced disables the pick (no dead clicks). */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { OpenCodeModelControl } from "../components/opencode-model-control.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { notifySettingsSaved, onSettingsSaved } from "../components/settings-signal.ts";
import type { ModelCatalogEntry } from "../src/core/index.ts";
import type { TeachingDriverModels } from "../src/core/contracts/models.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
	CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
if (!globalThis.requestAnimationFrame) globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0)) as unknown as typeof requestAnimationFrame;
if (!globalThis.cancelAnimationFrame) globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as unknown as typeof cancelAnimationFrame;
const originalFetch = globalThis.fetch;
let root: Root | undefined, host: HTMLDivElement | undefined;

const MUSE = "opencode/muse-ember-1.1-free";
const PICKLE = "opencode/big-pickle";
const entry = (id: string, name?: string, provider = "opencode"): ModelCatalogEntry => ({
	id, name: name ?? id, provider, reasoning: false, input: ["text"],
	supportedLevels: [], cost: null, contextWindow: null, maxTokens: null,
});

interface Fixture { puts: Array<Record<string, unknown>>; saved: string[]; pinState: () => string | undefined; resolveSettingsGet: (i: number, body?: { enabled: boolean; model?: string }) => void; }

function fixture(opts: { pinSource: "env" | "settings" | "default"; initialPin?: string; deferredSettings?: boolean }): Fixture {
	const puts: Array<Record<string, unknown>> = [];
	const saved: string[] = [];
	let pinState = opts.initialPin;
	const pendingGets: Array<{ resolve: (r: Response) => void }> = [];
	const envPin = opts.pinSource === "env" ? (opts.initialPin ?? MUSE) : undefined;
	const surface = (): TeachingDriverModels => ({
		models: [entry(MUSE, "Muse Ember"), entry(PICKLE), entry("opencode-go/muse-ember-1.1-free", "Muse Ember Go", "opencode-go")],
		available: true,
		defaultModel: PICKLE,
		pinSource: envPin ? "env" : pinState ? "settings" : "default",
		...((envPin ?? pinState) ? { pin: envPin ?? pinState } : {}),
	});
	globalThis.fetch = (async (url, init) => {
		const u = String(url);
		if (u === "/api/models") return Response.json({
			models: [], defaults: null,
			rolePins: { researcher: null, demoBuilder: null, visualMaker: null, extractor: null, auditor: null, sideQuestion: null },
			slots: { strong: null, cheap: null, vision: null }, providers: [], teachingDriver: "acp",
			teachingDriverModels: surface(),
		});
		if (u === "/api/settings") { if (opts.deferredSettings) return new Promise<Response>((resolve) => pendingGets.push({ resolve })); return Response.json({ settings: { version: 1, opencodeAcp: { enabled: true, ...(pinState ? { model: pinState } : {}) } } }); }
		if (u === "/api/settings/opencodeAcp") {
			assert.equal(init?.method, "PUT");
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			puts.push(body);
			pinState = typeof body.model === "string" ? body.model : undefined;
			return Response.json({ settings: { version: 1, opencodeAcp: body } });
		}
		throw new Error("unexpected fetch " + u);
	}) as typeof fetch;
	const off = onSettingsSaved((section) => saved.push(section));
	afterEach(() => off());
	const resolveSettingsGet = (i: number, body?: { enabled: boolean; model?: string }) => { const g = pendingGets[i]; assert.ok(g, "settings GET #" + i + " pending"); g.resolve(Response.json({ settings: { version: 1, opencodeAcp: body ?? { enabled: true, ...(pinState ? { model: pinState } : {}) } } })); };
	return { puts, saved, pinState: () => pinState, resolveSettingsGet };
}

const chip = () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-model-chip"]')!;
async function mount() {
	host = document.createElement("div"); document.body.append(host); root = createRoot(host);
	await act(async () => root!.render(<InteractionLayersProvider><OpenCodeModelControl /></InteractionLayersProvider>));
}
afterEach(async () => {
	await act(async () => root?.unmount()); host?.remove(); root = undefined; host = undefined;
	globalThis.fetch = originalFetch;
	document.body.innerHTML = "";
});

test("settings pin: chip shows the pin; picking another model persists + notifies", async () => {
	const fx = fixture({ pinSource: "settings", initialPin: MUSE });
	await mount();
	assert.equal(chip().disabled, false);
	assert.match(chip().textContent ?? "", /muse-ember-1\.1-free/);
	await act(async () => chip().click());
	const row = document.querySelector<HTMLButtonElement>('[data-testid="model-option-opencode_big-pickle"]');
	assert.ok(row, "advertised opencode entries listed");
	await act(async () => row!.click());
	assert.deepEqual(fx.puts, [{ enabled: true, model: PICKLE }]);
	assert.ok(fx.saved.includes("opencodeAcp"), "settings-saved notified");
	await act(async () => {});
	assert.match(chip().textContent ?? "", /big-pickle/, "chip updates without reload");
});

test("no pin: chip shows the OpenCode default", async () => {
	fixture({ pinSource: "default" });
	await mount();
	assert.match(chip().textContent ?? "", /big-pickle/);
	assert.match(chip().textContent ?? "", /default/);
});

test("env pin: chip disabled with env note; click opens nothing", async () => {
	const fx = fixture({ pinSource: "env", initialPin: MUSE });
	await mount();
	assert.equal(chip().disabled, true);
	assert.match(chip().textContent ?? "", /env/);
	await act(async () => chip().click());
	assert.equal(document.querySelector('[data-testid="opencode-model-menu"]'), null);
	assert.deepEqual(fx.puts, []);
});

test("clear pin: settings-pin menu offers OpenCode default and clears the pin", async () => {
	const fx = fixture({ pinSource: "settings", initialPin: MUSE });
	await mount();
	await act(async () => chip().click());
	const clear = document.querySelector<HTMLButtonElement>('[data-testid="opencode-model-clear-pin"]');
	assert.ok(clear, "clear-pin affordance present");
	await act(async () => clear!.click());
	assert.deepEqual(fx.puts, [{ enabled: true }]);
	assert.equal(fx.pinState(), undefined);
});

test("wedge: pick before initial read lands does not strand the section (attempt-12 fix)", async () => {
	const fx = fixture({ pinSource: "settings", initialPin: MUSE, deferredSettings: true });
	await mount(); // settings GET#0 (seq 1) in flight, section undefined
	await act(async () => chip().click());
	const row = document.querySelector<HTMLButtonElement>('[data-testid="model-option-opencode_big-pickle"]');
	assert.ok(row, "menu entries present");
	await act(async () => row!.click()); // savePin with no section yet -> error path
	assert.deepEqual(fx.puts, [], "no PUT while section unloaded");
	await act(async () => fx.resolveSettingsGet(0, { enabled: true, model: MUSE }));
	await act(async () => row!.click()); // retry after read lands: must work without remount
	assert.deepEqual(fx.puts, [{ enabled: true, model: PICKLE }]);
});

test("held current-seq read landing after PUT does not regress chip state", async () => {
	const fx = fixture({ pinSource: "settings", initialPin: MUSE, deferredSettings: true });
	await mount();
	await act(async () => fx.resolveSettingsGet(0, { enabled: true, model: MUSE }));
	await act(async () => notifySettingsSaved("opencodeAcp")); // GET#1 (seq 2) held in flight
	await act(async () => chip().click());
	const row = document.querySelector<HTMLButtonElement>('[data-testid="model-option-opencode_big-pickle"]');
	assert.ok(row);
	await act(async () => row!.click()); // PUT#1 {enabled:true, model:PICKLE}
	assert.deepEqual(fx.puts, [{ enabled: true, model: PICKLE }]);
	await act(async () => fx.resolveSettingsGet(1, { enabled: false, model: MUSE })); // stale held read lands after PUT
	await act(async () => chip().click());
	const row2 = document.querySelector<HTMLButtonElement>('[data-testid="model-option-' + MUSE.replace(/[^a-z0-9-]/gi, "_") + '"]');
	assert.ok(row2, "menu reopens");
	await act(async () => row2!.click());
	assert.deepEqual(fx.puts[1], { enabled: true, model: MUSE }, "no regression to stale enabled/model");
});

test("pin row highlights across providers; subtitle has no doubled prefix", async () => {
	const fx = fixture({ pinSource: "settings", initialPin: "opencode-go/muse-ember-1.1-free" });
	assert.ok(fx);
	await mount();
	await act(async () => chip().click());
	const goRow = document.querySelector<HTMLButtonElement>('[data-testid="model-option-opencode-go_muse-ember-1_1-free"]');
	assert.ok(goRow, "opencode-go muse row present");
	assert.match(goRow!.className, /bg-muted\/60/, "current pin row highlighted by provider+id");
	assert.ok((goRow!.textContent ?? "").includes("opencode-go · muse-ember-1.1-free"), "subtitle strips duplicated provider prefix: " + goRow!.textContent);
	assert.ok(!(goRow!.textContent ?? "").includes("opencode-go · opencode-go/"), "no doubled prefix");
});

