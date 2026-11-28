import fs from "node:fs";
import path from "node:path";
import { writeMcpConfig } from "../../../src/server/mcp/config.ts";
import { mcpManager } from "../../../src/server/mcp/manager.ts";
import { installMcpShutdown } from "../../../src/server/mcp/shutdown.ts";

const dataDir = process.env.LH_DATA_DIR!;
const logPath = path.join(dataDir, "shutdown-echo.jsonl");
writeMcpConfig({
	version: 1,
	mcpServers: {
		shutdown: {
			command: process.execPath,
			args: [path.join(import.meta.dirname, "echo-server.mjs")],
			env: { MCP_ECHO_LOG: logPath },
			enabled: true,
		},
	},
});
await mcpManager.warm();
installMcpShutdown(() => mcpManager.closeAll());
fs.writeFileSync(path.join(dataDir, "ready"), "ready");
setInterval(() => {}, 1000);
