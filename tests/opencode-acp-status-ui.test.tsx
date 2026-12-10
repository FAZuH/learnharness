import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { OpenCodeAcpInstallationStatus, openCodeAcpStatusLabel } from "../components/settings/opencode-acp-status.tsx";
import type { OpenCodeAcpStatus } from "../src/core/contracts/opencode-acp.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
	CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
const originalFetch = globalThis.fetch;
let root: Root | undefined, host: HTMLDivElement | undefined;
const status = (state: OpenCodeAcpStatus["state"], version: string | null = null): OpenCodeAcpStatus => ({ state, version, minimumVersion: "2.4.6" });
const button = () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-acp-check-again"]')!;
const toggle = () => document.querySelector<HTMLButtonElement>('[role="switch"]')!;
const label = () => document.querySelector('[role="status"]')?.textContent;
function fixture(probe: (init?: RequestInit) => Promise<Response>, enabled = true, failSave = false, settingsOverride?: Record<string, unknown>) {
	const calls: string[] = [];
	const putBodiesRef: { current: Array<Record<string, unknown>> } = { current: [] };
	const recheckHeaders: Array<string | null> = [];
	let on = enabled;
	globalThis.fetch = (async (url, init) => {
		calls.push(`${init?.method ?? "GET"} ${url}`);
		if (url === "/api/settings") return Response.json({ settings: settingsOverride ?? { version: 1, opencodeAcp: { enabled: on } } });
		if (url === "/api/settings/opencodeAcp") {
			assert.equal(init?.method, "PUT"); assert.equal(new Headers(init.headers).get("Content-Type"), "application/json");
			if (failSave) return new Response(null, { status: 500 });
			const parsedBody = JSON.parse(String(init.body)) as Record<string, unknown>; putBodiesRef.current.push(parsedBody); on = parsedBody.enabled as boolean;
			return Response.json({ settings: { version: 1, opencodeAcp: { enabled: on } } });
		}
		assert.equal(url, "/api/opencode-acp");
		assert.equal(init?.cache, "no-store");
		assert.equal(new Headers(init?.headers).get("x-learnharness-opencode-acp"), "1");
		if (String(url) === "/api/opencode-acp") recheckHeaders.push(new Headers(init?.headers).get("x-learnharness-opencode-acp-recheck"));
		return probe(init);
	}) as typeof fetch;
	return { calls, recheckHeaders, putBodies: putBodiesRef.current };
}
async function mount() {
	host = document.createElement("div"); document.body.append(host); root = createRoot(host);
	await act(async () => root!.render(<OpenCodeAcpInstallationStatus />));
}
afterEach(async () => {
	await act(async () => root?.unmount()); host?.remove(); root = undefined; host = undefined;
	globalThis.fetch = originalFetch;
});

test("initial render is collapsed and off, with no setup prose or version probe action", () => {
	const html = renderToStaticMarkup(<OpenCodeAcpInstallationStatus />);
	assert.match(html, /OpenCode \(ACP\)/); assert.match(html, /aria-checked="false"/);
	assert.equal((html.match(/<button/g) ?? []).length, 1);
	assert(!html.includes("Check again"));
});

test("off by default; enabling persists before probing and reveals the version/action row", async () => {
	const { calls, recheckHeaders } = fixture(async () => Response.json(status("not-found")), false);
	await mount();
	assert.equal(toggle().getAttribute("aria-checked"), "false"); assert(!button());
	assert.deepEqual(calls, ["GET /api/settings", "GET /api/opencode-acp"]);
	await act(async () => toggle().click());
	assert.equal(toggle().getAttribute("aria-checked"), "true"); assert.equal(label(), "Not found");
	const putAt = calls.indexOf("PUT /api/settings/opencodeAcp");
	assert.ok(putAt >= 0 && calls.indexOf("GET /api/opencode-acp", putAt) > putAt);
	assert.match(document.body.textContent ?? "", /no background process required/);
	assert.match(document.body.textContent ?? "", /not authentication, model access, or quota/);
	assert.match(document.body.textContent ?? "", /OpenCode controls billing/);
	assert.match(document.body.textContent ?? "", /Verify AI claims independently—they may be inaccurate, incomplete, misleading, or outdated\./);
	await act(async () => toggle().click());
	assert.equal(toggle().getAttribute("aria-checked"), "false"); assert(!button()); assert.equal(label(), undefined);
	assert.ok(calls.filter((call) => call === "GET /api/opencode-acp").length >= 2, "mount + enable fetches");
});


test("env-acp with toggle off shows the on-via-env label", async () => {
	const { recheckHeaders: _rh } = fixture(async () => Response.json({ ...status("meets-minimum", "2.4.6"), capability: "acp" }), false);
	await mount();
	assert.equal(toggle().getAttribute("aria-checked"), "false");
	assert.match(document.body.textContent ?? "", /on via LH_TEACH_DRIVER=acp/);
});

test("env-pi with toggle on parses the 403 capability and shows the off-via-env label", async () => {
	const { recheckHeaders: _rh2 } = fixture(async () => Response.json({ error: "OpenCode ACP is disabled.", capability: "pi" }, { status: 403 }), true);
	await mount();
	assert.match(document.body.textContent ?? "", /off via LH_TEACH_DRIVER=pi/);
});

test("check again sends the recheck header; plain loads do not", async () => {
	const { recheckHeaders } = fixture(async () => Response.json({ ...status("not-found"), capability: "acp" }));
	await mount();
	const plain = recheckHeaders.filter((h) => h === null).length;
	await act(async () => button().click());
	assert.ok(recheckHeaders.includes("1"), "explicit recheck carries the bypass header");
	assert.ok(plain >= 1, "mount/enable loads stay cached (no header)");
});

for (const [value, text] of [
	[status("not-found"), "Not found"],
	[status("meets-minimum", "2.4.6"), "Version 2.4.6 · meets minimum"],
	[status("update-required", "2.0.0"), "Version 2.0.0 · update required"],
	[status("version-unchecked"), "Version could not be checked"],
] as const) test(`installation display: ${text}`, () => assert.equal(openCodeAcpStatusLabel(value), text));

test("failed opt-in save stays collapsed/off and never probes", async () => {
	const { calls, recheckHeaders } = fixture(async () => assert.fail("must not probe"), false, true);
	await mount(); await act(async () => toggle().click());
	assert.equal(toggle().getAttribute("aria-checked"), "false"); assert(!button());
	assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /Could not save/);
	assert.equal(toggle().getAttribute("aria-checked"), "false");
});

function setInputValue(el: HTMLInputElement, value: string) {
	el.focus();
	Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
	el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	// linkedom + React value-tracking: also invoke the handler directly
	// (deterministic; same value, idempotent).
	const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps"));
	const props = propsKey ? (el as unknown as Record<string, { onChange?: (e: unknown) => void }>)[propsKey] : undefined;
	props?.onChange?.({ target: el, currentTarget: el });
}

test("advanced save preserves enabled+model; password write-only (blank omitted, set sent)", async () => {
	const fx = fixture(async () => Response.json(status("meets-minimum", "2.4.6")), true, false, {
		version: 1,
		opencodeAcp: { enabled: true, model: "opencode/muse-ember-1.1-free", http: { baseUrl: "http://127.0.0.1:1111", passwordSet: true } },
	});
	await mount();
	const pw = document.querySelector<HTMLInputElement>('[data-testid="opencode-acp-http-password"]')!;
	assert.equal(pw.value, "", "password never rendered back");
	assert.match(pw.placeholder, /Saved/);
	const base = document.querySelector<HTMLInputElement>('[data-testid="opencode-acp-http-base-url"]')!;
	assert.equal(base.value, "http://127.0.0.1:1111");
	await act(async () => { setInputValue(base, "http://127.0.0.1:2222"); });
	const saveBtn = document.querySelector<HTMLButtonElement>('[data-testid="opencode-acp-http-save"]')!;
	await act(async () => saveBtn.click());
	assert.deepEqual(fx.putBodies[fx.putBodies.length - 1]!, { enabled: true, model: "opencode/muse-ember-1.1-free", http: { baseUrl: "http://127.0.0.1:2222" } }, "blank password omitted, siblings preserved");
	await act(async () => { setInputValue(pw, "s3cret"); });
	await act(async () => saveBtn.click());
	assert.equal((fx.putBodies[fx.putBodies.length - 1]!.http as Record<string, unknown>).password, "s3cret");
});

test("toggle save preserves the http override sibling", async () => {
	const fx = fixture(async () => Response.json(status("meets-minimum", "2.4.6")), true, false, {
		version: 1,
		opencodeAcp: { enabled: true, model: "opencode/muse-ember-1.1-free", http: { baseUrl: "http://127.0.0.1:1111" } },
	});
	await mount();
	await act(async () => toggle().click());
	const body = fx.putBodies[fx.putBodies.length - 1]!;
	assert.equal(body.enabled, false);
	assert.equal(body.model, "opencode/muse-ember-1.1-free");
	assert.deepEqual(body.http, { baseUrl: "http://127.0.0.1:1111" });
});

