/**
 * GET /api/mcp must survive a hand-edited malformed file so the settings page
 * can display the error. Runs under an isolated LH_DATA_DIR.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-mcp-route-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { GET } = await import("../app/api/mcp/route.ts");

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

it("a malformed mcp.json returns a safe 200 error view instead of a 500", async () => {
	fs.writeFileSync(path.join(TMP_DATA, "mcp.json"), "{ not json");
	const response = await GET();
	assert.equal(response.status, 200);
	const body = await response.json() as { error?: string; mcpServers: Record<string, unknown>; configPath?: string };
	assert.match(body.error ?? "", /mcp\.json/);
	assert.deepEqual(body.mcpServers, {});
	assert.equal(JSON.stringify(body).includes("{ not json"), false, "the raw body is not echoed");
	assert.equal(body.configPath, path.join(TMP_DATA, "mcp.json"));
});
