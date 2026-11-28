import { installMcpShutdown } from "./src/server/mcp/shutdown.ts";

/** Plugins use the documented per-server initialization hook. A plugin failure
 * must not prevent access to existing learning data or teaching/practice. */
export async function register() {
	if (process.env.NEXT_RUNTIME === "nodejs") {
		const { initializeModelCatalog } = await import("./src/server/remote-model-catalog.ts");
		initializeModelCatalog();
		const { initializePlugins } = await import("./src/server/plugins.ts");
		try { await initializePlugins(); }
		catch (error) { console.error("[plugins] Initialization failed; plugin management will report the error:", error); }
		await registerMcpCleanup();
	}
}

interface CleanupGlobal { __lhMcpCleanupRegistered?: boolean }

/** pi-mcp's exit backstop only covers stdio; HTTP agents need the signal path. */
async function registerMcpCleanup() {
	const holder = globalThis as typeof globalThis & CleanupGlobal;
	if (holder.__lhMcpCleanupRegistered) return;
	holder.__lhMcpCleanupRegistered = true;
	const { mcpManager } = await import("./src/server/mcp/manager.ts");
	installMcpShutdown(() => mcpManager.closeAll());
}
