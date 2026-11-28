/**
 * Bounded signal shutdown for MCP connections. Electron sends SIGTERM to the
 * Next child and SIGKILL three seconds later, so cleanup must finish and exit
 * before that window closes.
 */

const SHUTDOWN_TIMEOUT_MS = 2000;

const EXIT_CODES: Partial<Record<NodeJS.Signals, number>> = {
	SIGINT: 130,
	SIGTERM: 143,
	SIGHUP: 129,
};

/** Install termination handlers that close MCP children, then exit with the
 *  signal's conventional status. A timeout bounds a hung close(). */
export function installMcpShutdown(closeAll: () => Promise<void>): void {
	let shuttingDown = false;
	const handle = (signal: NodeJS.Signals) => {
		if (shuttingDown) return;
		shuttingDown = true;
		const exit = () => process.exit(EXIT_CODES[signal] ?? 1);
		const timer = setTimeout(exit, SHUTDOWN_TIMEOUT_MS);
		timer.unref();
		void Promise.resolve()
			.then(closeAll)
			.catch(() => {})
			.then(() => { clearTimeout(timer); exit(); });
	};
	for (const signal of Object.keys(EXIT_CODES) as NodeJS.Signals[]) {
		process.once(signal, () => handle(signal));
	}
}
