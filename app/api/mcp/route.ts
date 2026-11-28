/**
 * /api/mcp: external MCP server configuration (secrets never leave raw).
 *
 *   GET → 200 the redacted view: connection fields plus MCP_MASK for every
 *         env/header value, with each server's health and cached tool count.
 *   PUT → 200 the same view after validating, atomically writing, and
 *         reloading the manager. 400 on malformed JSON or an invalid entry.
 */

import { McpConfigError, mcpManager, readMcpConfig, redactedConfig, sanitizeMcpError, writeMcpConfig, type McpConfig } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function view(configError?: string) {
	let config: McpConfig;
	try {
		config = readMcpConfig();
	} catch (error) {
		if (!(error instanceof McpConfigError)) throw error;
		return redactedConfig({ version: 1, mcpServers: {} }, {}, sanitizeMcpError(error.message));
	}
	return redactedConfig(config, mcpManager.status(), configError ?? mcpManager.configError);
}

export async function GET() {
	let configError: string | undefined;
	try {
		await mcpManager.warm();
	} catch (error) {
		if (!(error instanceof McpConfigError)) throw error;
		configError = sanitizeMcpError(error.message);
	}
	return Response.json(view(configError));
}

export async function PUT(request: Request) {
	const body: unknown = await request.json().catch(() => undefined);
	const renames = body && typeof body === "object" && !Array.isArray(body)
		? (body as Record<string, unknown>).renames as Record<string, string> | undefined
		: undefined;
	if (body === undefined) return Response.json({ error: "body must be JSON" }, { status: 400 });
	try {
		writeMcpConfig(body, renames);
	} catch (error) {
		if (error instanceof McpConfigError) return Response.json({ error: sanitizeMcpError(error.message) }, { status: 400 });
		throw error;
	}
	await mcpManager.reload();
	return Response.json(view());
}
