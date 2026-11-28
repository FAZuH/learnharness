/**
 * MCP CONFIG STORE: validation, redaction and masked round-trips at the
 * filesystem seam. Runs under an isolated LH_DATA_DIR (the seam is set before
 * any config-loading import, so every app-module import is dynamic).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-mcp-config-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { MCP_MASK, parseMcpConfig, readMcpConfig, redactedConfig, writeMcpConfig } = await import("../src/server/mcp/config.ts");

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("MCP config store", () => {
	it("returns an empty v1 config when mcp.json is absent", () => {
		assert.deepEqual(readMcpConfig(), { version: 1, mcpServers: {} });
	});

	it("rejects a server whose command is not a string, naming the server", () => {
		assert.throws(
			() => parseMcpConfig({ version: 1, mcpServers: { broken: { command: 42 } } }),
			(error: unknown) => error instanceof Error && /broken/.test(error.message),
		);
	});

	it("rejects a server with neither command nor url", () => {
		assert.throws(
			() => parseMcpConfig({ version: 1, mcpServers: { noway: { args: ["x"] } } }),
			(error: unknown) => error instanceof Error && /noway/.test(error.message),
		);
	});

	it("rejects a server name that tool names cannot be built from", () => {
		assert.throws(
			() => parseMcpConfig({ version: 1, mcpServers: { "not a name": { command: "node" } } }),
			(error: unknown) => error instanceof Error && /not a name/.test(error.message),
		);
	});

	it("rejects a non-object mcpServers map", () => {
		assert.throws(
			() => parseMcpConfig({ version: 1, mcpServers: [] }),
			(error: unknown) => error instanceof Error,
		);
	});

	it("writes a valid config atomically and reads it back", () => {
		const config = { version: 1 as const, mcpServers: { echo: { command: "node", args: ["server.mjs"], enabled: true, timeout: 12 } } };
		const written = writeMcpConfig(config);
		assert.equal(written.mcpServers.echo?.timeout, 12);
		assert.deepEqual(readMcpConfig(), config);
		const leftovers = fs.readdirSync(TMP_DATA).filter(name => name.startsWith("mcp.json.tmp-"));
		assert.deepEqual(leftovers, [], "no temp file survives a successful write");
	});

	it("redacts every env and header value but keeps connection fields", () => {
		writeMcpConfig({
			version: 1,
			mcpServers: {
				remote: {
					url: "https://example.test/mcp",
					headers: { Authorization: "Bearer super-secret-token" },
					description: "Remote tools",
				},
			},
		});
		const view = redactedConfig(readMcpConfig(), {});
		const remote = view.mcpServers.remote!;
		assert.equal(remote.headers.Authorization, MCP_MASK);
		assert.equal(remote.hasSecrets, true);
		assert.equal(remote.url, "https://example.test/mcp");
		assert.equal(remote.type, "http");
		assert.equal(JSON.stringify(view).includes("super-secret-token"), false);
	});

	it("a masked PUT keeps the stored secret while a real value replaces it", () => {
		writeMcpConfig({
			version: 1,
			mcpServers: { local: { command: "node", env: { API_TOKEN: "secret-one", PLAIN: "keep" } } },
		});
		const roundTrip = redactedConfig(readMcpConfig(), {});
		const local = roundTrip.mcpServers.local!;
		assert.equal(local.env.API_TOKEN, MCP_MASK);
		writeMcpConfig(roundTrip);
		assert.equal((readMcpConfig().mcpServers.local as { env?: Record<string, string> })?.env?.API_TOKEN, "secret-one");

		writeMcpConfig({ version: 1, mcpServers: { local: { command: "node", env: { API_TOKEN: "secret-two" } } } });
		assert.equal((readMcpConfig().mcpServers.local as { env?: Record<string, string> })?.env?.API_TOKEN, "secret-two");
	});

	it("a masked PUT of a value with no stored secret fails instead of executing a placeholder", () => {
		assert.throws(
			() => writeMcpConfig({ version: 1, mcpServers: { fresh: { command: "node", env: { TOKEN: MCP_MASK } } } }),
			(error: unknown) => error instanceof Error && /fresh/.test(error.message),
		);
	});

	it("a rename carries the stored secret to the new name and drops the old one", () => {
		writeMcpConfig({ version: 1, mcpServers: { old: { command: "node", env: { TOKEN: "real-secret" } } } });
		const view = redactedConfig(readMcpConfig(), {});
		const renamed = { ...view.mcpServers.old, name: "renamed" };
		writeMcpConfig({ version: 1, mcpServers: { renamed } }, { renamed: "old" });
		const disk = readMcpConfig();
		assert.equal(disk.mcpServers.old, undefined, "the old name is gone");
		assert.equal((disk.mcpServers.renamed as { env?: Record<string, string> })?.env?.TOKEN, "real-secret");
		const after = redactedConfig(disk, {});
		assert.equal(after.mcpServers.renamed?.env.TOKEN, MCP_MASK, "the new name still masks the secret");
		assert.equal(JSON.stringify(after).includes("real-secret"), false);
	});

	it("scrubs a configured secret out of an error before the view reaches the UI", () => {
		writeMcpConfig({
			version: 1,
			mcpServers: { remote: { url: "https://example.test/mcp", headers: { Authorization: "echo-me-secret" } } },
		});
		const view = redactedConfig(readMcpConfig(), {
			remote: { state: "degraded", toolCount: 0, error: "upstream said echo-me-secret" },
		});
		assert.equal(JSON.stringify(view).includes("echo-me-secret"), false);
		assert.match(view.mcpServers.remote!.error!, /\[redacted\]/);
	});

	it("includes the resolved config path so the UI can name the file", () => {
		assert.equal(redactedConfig(readMcpConfig(), {}).configPath, path.join(TMP_DATA, "mcp.json"));
	});

	it("a crafted renames map cannot copy a secret between unrelated servers", () => {
		writeMcpConfig({ version: 1, mcpServers: {
			alpha: { command: "node", env: { TOKEN: "alpha-secret" } },
			beta: { command: "node", env: { TOKEN: "beta-secret" } },
		} });
		writeMcpConfig(redactedConfig(readMcpConfig(), {}), { beta: "alpha" });
		const disk = readMcpConfig();
		assert.equal((disk.mcpServers.alpha as { env?: Record<string, string> })?.env?.TOKEN, "alpha-secret");
		assert.equal((disk.mcpServers.beta as { env?: Record<string, string> })?.env?.TOKEN, "beta-secret", "beta keeps its own secret");
	});

	it("a rename from a name that does not exist cannot mint a secret", () => {
		writeMcpConfig({ version: 1, mcpServers: { alpha: { command: "node", env: { TOKEN: "alpha-secret" } } } });
		const alpha = redactedConfig(readMcpConfig(), {}).mcpServers.alpha!;
		assert.throws(
			() => writeMcpConfig({ version: 1, mcpServers: { gamma: { ...alpha, name: "gamma" } } }, { gamma: "missing" }),
			(error: unknown) => error instanceof Error && /gamma/.test(error.message),
		);
	});
});
