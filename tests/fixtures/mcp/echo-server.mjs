import fs from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const logPath = process.env.MCP_ECHO_LOG;
const record = (entry) => {
	if (logPath) fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
};

record({ event: "connect", pid: process.pid, at: Date.now() });

const server = new Server({ name: "lh-echo-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
	tools: [
		{
			name: "echo",
			description: "Echo the given text",
			inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
		},
		{
			name: "fail",
			description: "Always report a tool error",
			inputSchema: { type: "object", properties: {} },
		},
	],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
	const { name, arguments: args } = request.params;
	record({ tool: name, args, at: Date.now() });
	if (name === "echo") return { content: [{ type: "text", text: `echo:${args?.text ?? ""}` }] };
	if (name === "fail") return { content: [{ type: "text", text: "fixture failure" }], isError: true };
	return { content: [{ type: "text", text: `unknown:${name}` }], isError: true };
});

await server.connect(new StdioServerTransport());
