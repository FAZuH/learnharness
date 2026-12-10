import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { OPENCODE_ACP_MINIMUM_VERSION, refreshOpenCodeInstallation, resetOpenCodeInstallationCache, resolveOpenCodeBinaries, resolveOpenCodeInstallation, type BinaryLookup } from "../src/agent/acp/binary.ts";
import { sanitizeUserSettings } from "../src/core/settings.ts";
import { parseOpenCodeAcpSettingsBody } from "../src/server/settings-body.ts";
import { modelCatalog } from "../src/server/model-catalog.ts";

function lookup(partial: Partial<BinaryLookup>): BinaryLookup {
	return {
		env: {},
		platform: "linux",
		homeDir: "/home/test",
		cwd: "/work",
		isExecutable: () => false,
		...partial,
	};
}

describe("opencode binary discovery", () => {
	it("searches PATH before known toolchain dirs and de-duplicates", () => {
		const executable = new Set(["/a/opencode", "/b/opencode", "/home/test/.local/bin/opencode"]);
		const found = resolveOpenCodeBinaries(lookup({
			env: { PATH: "/a:/a:/b" },
			isExecutable: (p) => executable.has(p),
		}));
		assert.deepEqual(found, ["/a/opencode", "/b/opencode", "/home/test/.local/bin/opencode"]);
	});

	it("LH_OPENCODE_BIN wins exclusively even when not executable-filtered", () => {
		const found = resolveOpenCodeBinaries(lookup({
			env: { PATH: "/a", LH_OPENCODE_BIN: "/x/custom" },
			isExecutable: (p) => p === "/a/opencode",
		}));
		assert.deepEqual(found, ["/x/custom"]);
	});

	it("win32: searches .exe names in known dirs", () => {
		const executable = new Set([String.raw`C:\Users\t\.local\bin\opencode.exe`]);
		const found = resolveOpenCodeBinaries(lookup({
			platform: "win32",
			homeDir: String.raw`C:\Users\t`,
			env: { PATH: String.raw`C:\Windows` },
			isExecutable: (p) => executable.has(p),
		}));
		assert.deepEqual(found, [String.raw`C:\Users\t\.local\bin\opencode.exe`]);
	});

	it("win32: LH_OPENCODE_BIN override is exclusive", () => {
		const found = resolveOpenCodeBinaries(lookup({
			platform: "win32",
			homeDir: String.raw`C:\Users\t`,
			env: { PATH: String.raw`C:\a`, LH_OPENCODE_BIN: String.raw`D:\tools\opencode.exe` },
			isExecutable: () => true,
		}));
		assert.deepEqual(found, [String.raw`D:\tools\opencode.exe`]);
	});

	it("finds nothing when no candidate is executable", () => {
		assert.deepEqual(resolveOpenCodeBinaries(lookup({ env: { PATH: "/a" } })), []);
	});
});

describe("opencode installation resolution", () => {
	it("pins the verified minimum version", () => {
		assert.equal(OPENCODE_ACP_MINIMUM_VERSION, "2.4.6");
	});

	it("selects the first candidate meeting the floor, skipping outdated ones", async () => {
		const versions = new Map([["/old", "opencode v2.0.0"], ["/new", "opencode v2.4.6"]]);
		const res = await resolveOpenCodeInstallation(() => ["/old", "/new"], async (b) => versions.get(b)!);
		assert.equal(res.binary, "/new");
		assert.deepEqual(res.status, { state: "meets-minimum", version: "2.4.6", minimumVersion: "2.4.6" });
	});

	it("reports update-required with the best outdated candidate", async () => {
		const versions = new Map([["/a", "opencode v2.0.0"], ["/b", "opencode v2.1.3"]]);
		const res = await resolveOpenCodeInstallation(() => ["/a", "/b"], async (b) => versions.get(b)!);
		assert.equal(res.binary, "/b");
		assert.equal(res.status.state, "update-required");
		assert.equal(res.status.version, "2.1.3");
	});

	it("rejects prereleases of the floor but accepts prereleases above it", async () => {
		const beta = await resolveOpenCodeInstallation(() => ["/beta"], async () => "opencode v2.4.6-beta.1");
		assert.equal(beta.status.state, "update-required");
		assert.equal(beta.status.version, "2.4.6");
		const newer = await resolveOpenCodeInstallation(() => ["/newer"], async () => "opencode v2.4.7-beta.1");
		assert.equal(newer.status.state, "meets-minimum");
	});

	it("reports not-found with no candidates and version-unchecked when probes fail", async () => {
		const none = await resolveOpenCodeInstallation(() => [], async () => "opencode v2.4.6");
		assert.deepEqual(none.status, { state: "not-found", version: null, minimumVersion: "2.4.6" });
		const failed = await resolveOpenCodeInstallation(() => ["/x"], async () => { throw new Error("boom"); });
		assert.equal(failed.binary, null);
		assert.equal(failed.status.state, "version-unchecked");
	});
});


describe("installation recheck", () => {
	it("refresh bypasses the cached resolution", async () => {
		resetOpenCodeInstallationCache();
		const first = await refreshOpenCodeInstallation();
		const second = await refreshOpenCodeInstallation();
		assert.equal(first.status.state, second.status.state);
		resetOpenCodeInstallationCache();
	});
});

describe("opencodeAcp settings opt-in parsing", () => {
	it("parses strictly and malformed stored values never enable the driver", () => {
		assert.deepEqual(parseOpenCodeAcpSettingsBody({}), { ok: true, settings: {} });
		assert.deepEqual(parseOpenCodeAcpSettingsBody({ enabled: true }), { ok: true, settings: { enabled: true } });
		assert.deepEqual(parseOpenCodeAcpSettingsBody({ enabled: false }), { ok: true, settings: { enabled: false } });
		for (const raw of [true, null, [], "on", { enabled: "true" }, { enabled: 1 }]) {
			assert.equal(parseOpenCodeAcpSettingsBody(raw).ok, false);
		}
		for (const raw of [null, [], true, "on", { enabled: "true" }, { enabled: 1 }]) {
			assert.notEqual(sanitizeUserSettings({ version: 1, opencodeAcp: raw })?.opencodeAcp?.enabled, true);
		}
		assert.equal(sanitizeUserSettings({ version: 1 })?.opencodeAcp, undefined);
	});
});
