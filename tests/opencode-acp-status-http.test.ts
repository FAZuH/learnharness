import assert from "node:assert/strict";
import { test } from "node:test";
import { openCodeAcpInstallationResponse as respond } from "../src/server/opencode-acp.ts";
const openCodeAcpInstallationResponse: typeof respond = (request, inspect) => respond(request, inspect, () => true);

function request(headers: Record<string, string> = {}) {
	return new Request("http://localhost:3000/api/opencode-acp", { headers: { "x-learnharness-opencode-acp": "1", ...headers } });
}
const status = { state: "not-found" as const, version: null, minimumVersion: "2.4.6" };

for (const headers of [
	{ origin: "https://attacker.invalid" },
	{ "sec-fetch-site": "cross-site" },
	{ origin: "http://localhost:3000", "sec-fetch-site": "cross-site" },
	{ origin: "null" },
	{ "x-learnharness-opencode-acp": "" },
] as Record<string, string>[]) test(`unsafe status request ${JSON.stringify(headers)} never invokes the probe`, async () => {
	let probes = 0;
	const response = await openCodeAcpInstallationResponse(request(headers), async () => { probes++; return status; });
	assert.equal(response.status, 403); assert.equal(probes, 0);
	assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("disabled opt-in never starts even a version probe", async () => {
	let probes = 0;
	const response = await respond(request(), async () => { probes++; return status; }, () => false);
	assert.equal(response.status, 403); assert.equal(probes, 0);
});

test("old-version stub reports meetsMinimum false via update-required", async () => {
	const response = await openCodeAcpInstallationResponse(request(), async () => probesOld());
	assert.equal(response.status, 200);
	const body = await response.json() as { state: string; version: string | null; minimumVersion: string };
	assert.equal(body.state, "update-required");
	assert.equal(body.version, "2.0.0");
	assert.equal(body.minimumVersion, "2.4.6");
});
async function probesOld() { return { state: "update-required" as const, version: "2.0.0", minimumVersion: "2.4.6" }; }


test("capability mirrors the effective driver in both success and disabled payloads", async () => {
	const ok = await respond(request(), async () => status, () => true, () => "acp");
	assert.equal(ok.status, 200);
	assert.equal(((await ok.json()) as { capability?: string }).capability, "acp");
	const off = await respond(request(), async () => status, () => false, () => "pi");
	assert.equal(off.status, 403);
	assert.equal(((await off.json()) as { capability?: string }).capability, "pi");
});

test("explicit recheck header forwards refresh to the probe", async () => {
	let seenRefresh: boolean | undefined;
	const response = await openCodeAcpInstallationResponse(
		new Request("http://localhost:3000/api/opencode-acp", { headers: { "x-learnharness-opencode-acp": "1", "x-learnharness-opencode-acp-recheck": "1" } }),
		async (refresh) => { seenRefresh = refresh; return status; },
		() => true, () => "acp",
	);
	assert.equal(response.status, 200);
	assert.equal(seenRefresh, true);
});

test("plain status GET does not refresh the cached probe", async () => {
	let seenRefresh: boolean | undefined;
	const response = await openCodeAcpInstallationResponse(request(), async (refresh) => { seenRefresh = refresh; return status; });
	assert.equal(response.status, 200);
	assert.equal(seenRefresh, false);
});
for (const headers of [{}, { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" }] as Record<string, string>[]) test(`legitimate Providers GET ${JSON.stringify(headers)} is supported`, async () => {
	let probes = 0;
	const response = await openCodeAcpInstallationResponse(request(headers), async () => { probes++; return status; });
	assert.equal(response.status, 200); assert.equal(probes, 1);
	assert.equal(response.headers.get("cache-control"), "no-store");
	const body = await response.json() as { state: string; capability: string; source: string; modelsAvailable: boolean };
	assert.equal(body.state, status.state);
	assert.equal(body.capability, "pi");
	assert.ok(["override", "discovered", "none"].includes(body.source), "service source surfaced");
	assert.equal(body.modelsAvailable, false);
});

test("recheck probes models only after the binary refresh resolves", async () => {
	const order: string[] = [];
	const response = await respond(
		new Request("http://localhost:3000/api/opencode-acp", { headers: { "x-learnharness-opencode-acp": "1", "x-learnharness-opencode-acp-recheck": "1" } }),
		async () => { order.push("inspect"); return status; },
		() => true, () => "acp",
		() => { order.push("models"); },
	);
	assert.equal(response.status, 200);
	assert.deepEqual(order, ["inspect", "models"]);
});

test("disabled recheck spawns no model probe and never inspects", async () => {
	let probes = 0;
	const response = await respond(
		new Request("http://localhost:3000/api/opencode-acp", { headers: { "x-learnharness-opencode-acp": "1", "x-learnharness-opencode-acp-recheck": "1" } }),
		async () => { probes++; return status; },
		() => false, () => "pi",
		() => { probes++; },
	);
	assert.equal(response.status, 403);
	assert.equal(probes, 0);
});

test("plain GET does not re-probe models", async () => {
	let models = 0;
	const response = await respond(request(), async () => status, () => true, () => "acp", () => { models++; });
	assert.equal(response.status, 200);
	assert.equal(models, 0);
});
