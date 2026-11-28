/**
 * Signal-driven shutdown: the same handler instrumentation.ts installs must
 * close MCP children and exit with the signal's status before Electron's
 * three-second SIGKILL. Runs under an isolated LH_DATA_DIR.
 */

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-mcp-shutdown-"));
after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

it("SIGTERM closes the fixture child and exits 143 promptly", async () => {
	const script = path.join(import.meta.dirname, "fixtures", "mcp", "shutdown-child.ts");
	let child: ChildProcess | undefined;
	try {
		child = spawn(process.execPath, ["--import", "tsx", script], {
			env: { ...process.env, LH_DATA_DIR: TMP_DATA },
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stdout!.resume();
		let stderr = "";
		child.stderr!.on("data", chunk => { stderr += String(chunk); });
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`child not ready: ${stderr}`)), 15000);
			const poll = setInterval(() => {
				if (fs.existsSync(path.join(TMP_DATA, "ready"))) {
					clearInterval(poll); clearTimeout(timer); resolve();
				}
			}, 50);
			child!.once("exit", code => {
				clearInterval(poll); clearTimeout(timer);
				reject(new Error(`child exited before ready: ${code} ${stderr}`));
			});
		});
		const lines = fs.readFileSync(path.join(TMP_DATA, "shutdown-echo.jsonl"), "utf8")
			.trim().split("\n").map(line => JSON.parse(line));
		const fixturePid = lines.find(line => line.event === "connect")?.pid;
		assert.ok(typeof fixturePid === "number", "the fixture logged its pid");

		const started = Date.now();
		child.kill("SIGTERM");
		const code = await new Promise<number | null>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("child did not exit promptly")), 4000);
			child!.once("exit", exitCode => { clearTimeout(timer); resolve(exitCode); });
		});
		const elapsed = Date.now() - started;
		assert.equal(code, 143, "the signal-derived exit code is reported");
		assert.ok(elapsed < 3000, `exited in ${elapsed}ms, under Electron's 3s SIGKILL`);

		let gone = false;
		for (let attempt = 0; attempt < 50; attempt++) {
			try { process.kill(fixturePid, 0); }
			catch { gone = true; break; }
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		assert.equal(gone, true, "the fixture child exited with the server");
	} finally {
		if (child && child.exitCode === null) child.kill("SIGKILL");
	}
});
