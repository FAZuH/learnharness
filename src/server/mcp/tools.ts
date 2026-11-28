/**
 * MCP → AgentTool bridge. One wrapper per tool of every connected server;
 * the manager owns transport and health, this module owns the model-facing
 * shape (name, schema, content, error flag).
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createMcpToolName, limitMcpContent, normalizeMcpInputSchema, toLlmContent } from "@earendil-works/pi-mcp";
import { sanitizeMcpError, type McpToolSource } from "./config.ts";
import { mcpManager } from "./manager.ts";

/** Wrap connected MCP tools. `reservedNames` holds builtin + plugin names;
 *  generated names never displace one, and sanitization collisions get a
 *  hash suffix from pi-mcp's naming helper. */
export function buildMcpTools(sources: readonly McpToolSource[], reservedNames: readonly string[]): AgentTool<any>[] {
	const taken = new Set(reservedNames);
	const tools: AgentTool<any>[] = [];
	for (const source of sources) {
		for (const remote of source.tools) {
			const name = createMcpToolName(source.serverName, remote.name, candidate => taken.has(candidate));
			taken.add(name);
			const client = source.client;
			const remoteName = remote.name;
			const timeoutMs = source.timeoutMs;
			const config = source.config;
			tools.push({
				name,
				label: remote.title ?? remote.name,
				description: `[MCP ${source.serverName}] ${remote.description ?? remote.name}`,
				parameters: normalizeMcpInputSchema(remote.inputSchema),
				executionMode: "sequential",
				async execute(_toolCallId, params, signal) {
					let result;
					try {
						result = await client.callTool(remoteName, params as Record<string, unknown>, { signal, timeoutMs });
					} catch (error) {
						throw new Error(sanitizeMcpError(error instanceof Error ? error.message : String(error), config));
					}
					const limited = await limitMcpContent(toLlmContent(result));
					return { content: limited.content, details: undefined, isError: result.isError === true };
				},
			});
		}
	}
	return tools;
}

/** Synchronous per-turn snapshot: the chat handler warms the manager first,
 *  then this reads the cached, healthy tools with the turn's reserved names. */
export function toolsForTurn({ reservedNames }: { reservedNames: readonly string[] }): AgentTool<any>[] {
	return buildMcpTools(mcpManager.healthySources(), reservedNames);
}
