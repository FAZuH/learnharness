/**
 * Phase 3 — model resolution / composer setup gate.
 *
 * OpenCode owns the model on ACP teaching turns, so the LH model/key setup
 * gate must not block them. These pin the pure client decision and the label
 * that replaces "Set up your models" for those sends. pi teaching sends and
 * every practice/non-teaching send keep the gate.
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { OpenCodeModelLabel, skipModelSetupGate } from "../components/setup-cta.tsx";
import type { ModelCatalogResponse } from "../src/core/index.ts";

function catalog(teachingDriver: "acp" | "pi" | undefined): ModelCatalogResponse {
	return {
		models: [],
		defaults: null,
		rolePins: { researcher: null, demoBuilder: null, visualMaker: null, extractor: null, auditor: null, sideQuestion: null },
		slots: { strong: null, cheap: null, vision: null },
		providers: [],
		...(teachingDriver ? { teachingDriver } : {}),
	};
}

describe("skipModelSetupGate — the composer pre-send gate's ACP teaching exception", () => {
	it("ACP teaching sends skip the LH model/key gate", () => {
		assert.equal(skipModelSetupGate(catalog("acp"), true), true);
	});

	it("pi teaching sends keep the gate", () => {
		assert.equal(skipModelSetupGate(catalog("pi"), true), false);
	});

	it("practice sends keep the gate even on ACP", () => {
		assert.equal(skipModelSetupGate(catalog("acp"), false), false);
	});

	it("an unloaded or older catalog keeps the gate (safe default)", () => {
		assert.equal(skipModelSetupGate(undefined, true), false);
		assert.equal(skipModelSetupGate(catalog(undefined), true), false);
	});
});

describe("OpenCodeModelLabel — the composer's model-source label", () => {
	it("names OpenCode as the model owner and carries no setup CTA", () => {
		const html = renderToStaticMarkup(<OpenCodeModelLabel />);
		assert.match(html, /data-testid="opencode-model-label"/);
		assert.match(html, /OpenCode/);
		assert.doesNotMatch(html, /Set up your models/);
	});
});
