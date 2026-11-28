import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { it } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ExtensionsSettingsPage } from "../components/settings/extensions-settings-page.tsx";

it("Skills is a disabled placeholder tab with no panel", async () => {
	const dom = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
	const keys = ["window", "self", "document", "HTMLElement", "Element", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
	const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, {
		window: dom.window, self: dom.window, document: dom.document,
		HTMLElement: dom.window.HTMLElement, Element: dom.window.Element,
		fetch: async () => Response.json({ version: 1, mcpServers: {} }),
		IS_REACT_ACT_ENVIRONMENT: true,
	});
	try {
		const root = createRoot(document.querySelector("#root")!);
		const changes: string[] = [];
		const render = async (tab: "mcps" | "plugins" | "skills") => {
			await act(async () => {
				root.render(<ExtensionsSettingsPage tab={tab} onTabChange={value => changes.push(value)}
					pluginOrigin="community" onPluginOriginChange={() => {}} onOpenPlugin={() => {}} />);
			});
		};
		await render("mcps");
		const skills = document.querySelector('[data-testid="extensions-tab-skills"]')!;
		assert.equal(skills.getAttribute("disabled"), "");
		assert.equal(skills.getAttribute("aria-disabled"), "true");
		await act(async () => { skills.dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
		assert.deepEqual(changes, [], "clicking the disabled tab does not switch tabs");
		assert.equal(document.querySelector('[data-testid="skills-placeholder"]'), null, "no Skills copy on MCPs");
		await render("plugins");
		assert.equal(document.querySelector('[data-testid="skills-placeholder"]'), null, "no Skills copy on Plugins");
		await render("skills");
		assert.match(document.querySelector('[data-testid="skills-placeholder"]')?.textContent ?? "", /not available yet/);
		assert.equal(document.querySelector('[data-testid="section-skills"]'), null, "no skills panel renders");
		await act(async () => { root.unmount(); });
	} finally {
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete (globalThis as Record<string, unknown>)[key];
		}
	}
});
