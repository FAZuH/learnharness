// Records one scripted OpenCode ACP exchange as neutral NDJSON.
// Usage: node scripts/record-acp-fixture.mjs [outPath]
// Requires `opencode acp` on PATH. Never imported by tests. Re-run to refresh.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const outPath = process.argv[2] ?? "tests/fixtures/acp/recorded-acp.ndjson";
const timeoutMs = 90_000;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-acp-record-"));
const configDir = path.join(scratch, "config");
const cwd = path.join(scratch, "workspace");
fs.mkdirSync(configDir, { recursive: true });
fs.mkdirSync(cwd, { recursive: true });

fs.writeFileSync(path.join(cwd, "AGENTS.md"), [
	"You are a teaching harness.",
	"Reply to every user message with exactly one line and nothing else.",
	'If the message contains "POSE", reply exactly: POSE_MARKER_7F3A',
	'If the message contains "ANSWER", reply exactly: ANSWER_MARKER_9C2B',
	"Do not use tools. Do not add explanations, prefixes, or punctuation.",
	"",
].join("\n"));

const exchange = [];
const child = spawn("opencode", ["acp"], {
	cwd,
	env: { ...process.env, OPENCODE_CONFIG_DIR: configDir },
	stdio: ["pipe", "pipe", "pipe"],
});
child.stderr.on("data", () => {});

let buffer = "";
const waiters = new Map();
let nextWaitId = 1;

function record(dir, msg) {
	exchange.push({ dir, msg });
}

function onLine(text) {
	let msg;
	try { msg = JSON.parse(text); } catch { return; }
	record("recv", msg);
	const isResponse = msg.id !== undefined && ("result" in msg || "error" in msg);
	if (isResponse) {
		const waiter = waiters.get(msg.id);
		if (waiter) { waiters.delete(msg.id); waiter(msg); }
		return;
	}
	if (msg.method && msg.id !== undefined) {
		const { id, method, params = {} } = msg;
		let result;
		if (method === "session/request_permission") {
			const options = Array.isArray(params.options) ? params.options : [];
			const pick = options.find((o) => o.kind === "allow_once") ?? options[0];
			result = { outcome: { outcome: "selected", optionId: pick?.optionId ?? "allow_once" } };
		} else if (method === "elicitation/create") {
			result = { action: "decline" };
		} else {
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } })}\n`);
			return;
		}
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
	}
}

child.stdout.on("data", (chunk) => {
	buffer += chunk.toString();
	let idx;
	while ((idx = buffer.indexOf("\n")) >= 0) {
		const line = buffer.slice(0, idx).trim();
		buffer = buffer.slice(idx + 1);
		if (line) onLine(line);
	}
});

function send(method, params) {
	const id = nextWaitId++;
	const msg = { jsonrpc: "2.0", id, method, params };
	record("send", msg);
	child.stdin.write(`${JSON.stringify(msg)}\n`);
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`timeout waiting for ${method}`)); }, timeoutMs);
		waiters.set(id, (response) => { clearTimeout(timer); resolve(response); });
	});
}

function notify(method, params) {
	const msg = { jsonrpc: "2.0", method, params };
	record("send", msg);
	child.stdin.write(`${JSON.stringify(msg)}\n`);
}

async function main() {
	const init = await send("initialize", {
		protocolVersion: 1,
		clientCapabilities: {
			fs: { readTextFile: false, writeTextFile: false },
			terminal: false,
			auth: { terminal: false },
			session: { configOptions: {}, notices: {} },
		},
		clientInfo: { name: "lh-fixture-recorder", version: "0.1.0" },
	});
	if (init.error) throw new Error(`initialize failed: ${JSON.stringify(init.error)}`);

	const created = await send("session/new", { cwd, mcpServers: [] });
	const sessionId = created.result?.sessionId;
	if (!sessionId) throw new Error(`session/new returned no sessionId: ${JSON.stringify(created)}`);

	const pose = await send("session/prompt", { sessionId, prompt: [{ type: "text", text: "POSE: pick the best option." }] });
	if (pose.error) throw new Error(`pose prompt failed: ${JSON.stringify(pose.error)}`);

	const answer = await send("session/prompt", { sessionId, prompt: [{ type: "text", text: "ANSWER: my selection is red." }] });
	if (answer.error) throw new Error(`answer prompt failed: ${JSON.stringify(answer.error)}`);

	notify("session/cancel", { sessionId });
	await new Promise((r) => setTimeout(r, 300));
}

const hardTimer = setTimeout(() => { console.error("recorder hard timeout"); process.exit(1); }, timeoutMs + 10_000);
main()
	.then(() => {
		clearTimeout(hardTimer);
		fs.mkdirSync(path.dirname(outPath), { recursive: true });
		fs.writeFileSync(outPath, exchange.map((e) => JSON.stringify(e)).join("\n") + "\n");
		const text = exchange.filter((e) => e.dir === "recv").map((e) => JSON.stringify(e.msg)).join(" ");
		const poseSeen = text.includes("POSE_MARKER_7F3A");
		const answerSeen = text.includes("ANSWER_MARKER_9C2B");
		console.log(`wrote ${exchange.length} NDJSON lines to ${outPath}`);
		console.log(`pose marker: ${poseSeen}; answer marker: ${answerSeen}`);
		if (!poseSeen || !answerSeen) console.error("WARNING: controlled markers missing; re-run to refresh the fixture.");
		child.stdin.end();
		setTimeout(() => child.kill("SIGTERM"), 300).unref();
	})
	.catch((error) => {
		clearTimeout(hardTimer);
		console.error(error);
		child.stdin.end();
		child.kill("SIGTERM");
		process.exitCode = 1;
	});
