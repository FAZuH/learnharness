import { mcpManager } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Reconnect from mcp.json after a manual edit. */
export async function POST() {
	return Response.json(await mcpManager.reload());
}
