import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { OpenCodeAcpInstallationStatus, openCodeAcpStatusLabel } from "../components/settings/opencode-acp-status.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { installModalDom } from "./modal-dom.ts";
import type { OpenCodeAcpStatus } from "../src/core/contracts/opencode-acp.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
	CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
installModalDom(dom);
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
	await act(async () => root!.render(<InteractionLayersProvider><OpenCodeAcpInstallationStatus /></InteractionLayersProvider>));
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
	assert.match(document.body.textContent ?? "", /Sign in once in your terminal: opencode auth login\. LearnHarness starts opencode acp for each teaching turn\./);
	assert.match(document.body.textContent ?? "", /Choose the teaching model in the composer chip; to pin it, set LH_ACP_MODEL \(otherwise the default applies\)\./);
	assert.match(document.body.textContent ?? "", /Requires OpenCode v2\.4\.6\+\. Override with LH_TEACH_DRIVER=pi\./);
	const panelText = document.body.textContent ?? "";
	assert.equal((panelText.match(/v2\.4\.6\+/g) ?? []).length, 1, "version floor stated exactly once");
	assert.equal((panelText.match(/LH_TEACH_DRIVER=pi/g) ?? []).length, 1, "env override stated exactly once");
	assert.ok(!/not authentication, model access, or quota/.test(document.body.textContent ?? ""), "standing caveat paragraph deleted (attempt 19)");
	assert.ok(!/OpenCode controls billing/.test(document.body.textContent ?? ""), "billing caveat deleted (attempt 19)");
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

test("toggle save preserves services, active selection, and model siblings", async () => {
	const svc = { id: "svc-remote", name: "Remote box", baseUrl: "http://127.0.0.1:2222" };
	const fx = fixture(async () => Response.json(status("meets-minimum", "2.4.6")), true, false, {
		version: 1,
		opencodeAcp: { enabled: true, model: "opencode/muse-ember-1.1-free", services: [svc], activeServiceId: "svc-remote" },
	});
	await mount();
	await act(async () => toggle().click());
	const body = fx.putBodies[fx.putBodies.length - 1]!;
	assert.equal(body.enabled, false);
	assert.equal(body.model, "opencode/muse-ember-1.1-free");
	assert.deepEqual(body.services, [svc]);
	assert.equal(body.activeServiceId, "svc-remote");
});

test("service dropdown pick switches activeServiceId and preserves siblings", async () => {
	const svcA = { id: "svc-a", name: "Alpha", baseUrl: "http://127.0.0.1:3001" };
	const svcB = { id: "svc-b", name: "Beta", baseUrl: "http://127.0.0.1:3002" };
	const fx = fixture(async () => Response.json(status("meets-minimum", "2.4.6")), true, false, {
		version: 1,
		opencodeAcp: { enabled: true, model: "opencode/muse-ember-1.1-free", services: [svcA, svcB], activeServiceId: null },
	});
	await mount();
	const dd = document.querySelector<HTMLButtonElement>('[data-testid="opencode-acp-service-dropdown"]')!;
	assert.match(dd.textContent ?? "", /auto-discovered/, "null active shows the discovered label");
	await act(async () => dd.click());
	assert.ok(document.querySelector('[data-testid="opencode-service-pick-discovered"]'), "discovered option listed");
	assert.ok(document.querySelector('[data-testid="opencode-service-pick-svc-a"]'), "service A listed");
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-service-pick-svc-b"]')!.click());
	const body = fx.putBodies[fx.putBodies.length - 1]!;
	assert.equal(body.activeServiceId, "svc-b");
	assert.equal(body.enabled, true);
	assert.equal(body.model, "opencode/muse-ember-1.1-free");
	assert.equal(body.services, undefined, "absent services = route preserves the list (route suite proves persistence)");
});

test("manage modal add saves a named service; blank password omitted (write-only)", async () => {
	const fx = fixture(async () => Response.json(status("meets-minimum", "2.4.6")), true, false, {
		version: 1,
		opencodeAcp: { enabled: true, services: [], activeServiceId: null },
	});
	await mount();
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-acp-manage"]')!.click());
	assert.ok(document.querySelector('[data-testid="opencode-service-row-discovered"]'), "discovered row present");
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-services-add"]')!.click());
	const name = document.querySelector<HTMLInputElement>('[data-testid="opencode-service-name"]')!;
	const base = document.querySelector<HTMLInputElement>('[data-testid="opencode-service-base-url"]')!;
	const pw = document.querySelector<HTMLInputElement>('[data-testid="opencode-service-password"]')!;
	assert.equal(pw.value, "", "password never rendered back");
	await act(async () => { setInputValue(name, "Isolated test"); });
	await act(async () => { setInputValue(base, "http://127.0.0.1:4097"); });
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-service-save"]')!.click());
	const body = fx.putBodies[fx.putBodies.length - 1]!;
	assert.equal(body.enabled, true);
	assert.equal(body.activeServiceId, null);
	const saved = (body.services as Array<Record<string, unknown>>)[0]!;
	assert.equal(saved.name, "Isolated test");
	assert.equal(saved.baseUrl, "http://127.0.0.1:4097");
	assert.equal(typeof saved.id, "string");
	assert.ok(!("password" in saved), "blank password omitted");
	assert.ok(!("passwordSet" in saved), "echo flag stripped before write");
});

test("manage modal remove drops the service and clears a dangling active id", async () => {
	const svc = { id: "svc-gone", name: "Gone", baseUrl: "http://127.0.0.1:3333" };
	const fx = fixture(async () => Response.json(status("meets-minimum", "2.4.6")), true, false, {
		version: 1,
		opencodeAcp: { enabled: true, services: [svc], activeServiceId: "svc-gone" },
	});
	await mount();
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-acp-manage"]')!.click());
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-service-remove-svc-gone"]')!.click());
	const body = fx.putBodies[fx.putBodies.length - 1]!;
	assert.deepEqual(body.services, []);
	assert.equal(body.activeServiceId, null);
});

test("discovered row in the modal is read-only: edit shows no save affordance", async () => {
	fixture(async () => Response.json(status("meets-minimum", "2.4.6")), true, false, {
		version: 1,
		opencodeAcp: { enabled: true, services: [], activeServiceId: null },
	});
	await mount();
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-acp-manage"]')!.click());
	assert.ok(!document.querySelector('[data-testid="opencode-service-remove-discovered"]'), "no remove for discovered");
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-service-edit-discovered"]')!.click());
	const name = document.querySelector<HTMLInputElement>('[data-testid="opencode-service-name"]')!;
	assert.ok(name.readOnly === true || name.getAttribute("readonly") !== null, "name field read-only for discovered");
	assert.ok(!document.querySelector('[data-testid="opencode-service-save"]'), "no save for discovered");
});

test("test connection saves first, then reports the probed service from status", async () => {
	const svc = { id: "svc-probe", name: "Probe", baseUrl: "http://127.0.0.1:4444" };
	const fx = fixture(async () => Response.json({ ...status("meets-minimum", "2.4.6"), services: [{ id: "svc-probe", name: "Probe", host: "127.0.0.1:4444", modelsAvailable: true, modelsCount: 7 }] }), true, false, {
		version: 1,
		opencodeAcp: { enabled: true, services: [svc], activeServiceId: null },
	});
	await mount();
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-acp-manage"]')!.click());
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-service-edit-svc-probe"]')!.click());
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-service-test"]')!.click());
	assert.ok(fx.putBodies.length >= 1, "draft saved before probing");
	assert.match(document.querySelector('[data-testid="opencode-service-test-result"]')?.textContent ?? "", /Connected · 7 models/);
});

test("a16: test connection aborts on save failure — no probe, error surfaced (never false Connected)", async () => {
	const svc = { id: "svc-probe", name: "Probe", baseUrl: "http://127.0.0.1:4444" };
	const fx = fixture(async () => Response.json({ ...status("meets-minimum", "2.4.6"), services: [{ id: "svc-probe", name: "Probe", host: "127.0.0.1:4444", modelsAvailable: true, modelsCount: 7 }] }), true, true, {
		version: 1,
		opencodeAcp: { enabled: true, services: [svc], activeServiceId: null },
	});
	await mount();
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-acp-manage"]')!.click());
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-service-edit-svc-probe"]')!.click());
	const probesBefore = fx.calls.filter((c) => c === "GET /api/opencode-acp").length;
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-service-test"]')!.click());
	assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /Could not save/, "save failure surfaced as error");
	assert.ok(!document.querySelector('[data-testid="opencode-service-test-result"]'), "no Connected result on failed save");
	assert.equal(fx.calls.filter((c) => c === "GET /api/opencode-acp").length, probesBefore, "no status probe after the failed save");
});

test("a19: below-floor version renders the inline unsupported-version error", async () => {
	fixture(async () => Response.json({ ...status("update-required", "2.0.0"), capability: "acp" }), true);
	await mount();
	assert.equal(document.querySelector('[data-testid="opencode-acp-inline-error"]')?.textContent, "Unsupported OpenCode version 2.0.0 — v2.4.6+ required.");
});

test("a19: unreachable active service renders the inline host error", async () => {
	fixture(async () => Response.json({
		...status("meets-minimum", "2.4.6"), capability: "acp",
		services: [{ id: "svc-x", name: "X", host: "127.0.0.1:4999", modelsAvailable: false, error: "unreachable" }],
	}), true, false, { version: 1, opencodeAcp: { enabled: true, services: [{ id: "svc-x", name: "X", baseUrl: "http://127.0.0.1:4999" }], activeServiceId: "svc-x" } });
	await mount();
	assert.equal(document.querySelector('[data-testid="opencode-acp-inline-error"]')?.textContent, "Cannot reach OpenCode service at 127.0.0.1:4999.");
});

test("a19: auth/empty failure renders the sign-in hint, not a generic error", async () => {
	fixture(async () => Response.json({
		...status("meets-minimum", "2.4.6"), capability: "acp",
		services: [{ id: "svc-x", name: "X", host: "127.0.0.1:4999", modelsAvailable: false, error: "auth" }],
	}), true, false, { version: 1, opencodeAcp: { enabled: true, services: [{ id: "svc-x", name: "X", baseUrl: "http://127.0.0.1:4999" }], activeServiceId: "svc-x" } });
	await mount();
	assert.equal(document.querySelector('[data-testid="opencode-acp-inline-error"]')?.textContent, "Not signed in to OpenCode? Run `opencode auth login`.");
});

test("a19: healthy service renders no inline error", async () => {
	fixture(async () => Response.json({
		...status("meets-minimum", "2.4.6"), capability: "acp",
		services: [{ id: "svc-x", name: "X", host: "127.0.0.1:4999", modelsAvailable: true, modelsCount: 34 }],
	}), true, false, { version: 1, opencodeAcp: { enabled: true, services: [{ id: "svc-x", name: "X", baseUrl: "http://127.0.0.1:4999" }], activeServiceId: "svc-x" } });
	await mount();
	assert.equal(document.querySelector('[data-testid="opencode-acp-inline-error"]'), null);
});

test("a19: test connection maps an unreachable probe into the modal error banner", async () => {
	const svc = { id: "svc-probe", name: "Probe", baseUrl: "http://127.0.0.1:4999" };
	fixture(async () => Response.json({
		...status("meets-minimum", "2.4.6"), capability: "acp",
		services: [{ id: "svc-probe", name: "Probe", host: "127.0.0.1:4999", modelsAvailable: false, error: "unreachable" }],
	}), true, false, { version: 1, opencodeAcp: { enabled: true, services: [svc], activeServiceId: null } });
	await mount();
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-acp-manage"]')!.click());
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-service-edit-svc-probe"]')!.click());
	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="opencode-service-test"]')!.click());
	assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /Cannot reach OpenCode service at 127\.0\.0\.1:4999\./);
	assert.ok(!document.querySelector('[data-testid="opencode-service-test-result"]'), "no Connected result on a failed probe");
});