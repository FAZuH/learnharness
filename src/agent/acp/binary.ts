import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { tmpdir } from "node:os";

import { externalCliEnv } from "../../core/auth-env.ts";
import { OPENCODE_ACP_MINIMUM_VERSION, type OpenCodeAcpStatus } from "../../core/contracts/opencode-acp.ts";

export { OPENCODE_ACP_MINIMUM_VERSION, type OpenCodeAcpStatus };

/**
 * Minimum verified OpenCode version for the ACP teaching driver. 2.4.6 is
 * the version exercised end to end (session configOptions, async
 * config_option_update, _session/steering, pose MCP bridge); lower versions
 * are untested, so the driver fails closed below this floor instead of
 * degrading silently mid-turn.
 */



export type BinaryLookup = {
	env: Record<string, string | undefined>;
	platform: NodeJS.Platform;
	homeDir: string;
	cwd?: string;
	isExecutable: (path: string) => boolean;
};

type SearchSpec = {
	paths: path.PlatformPath;
	names: string[];
	knownDirs: string[];
};

function windowsInstallRoot(root: string | undefined, fallback: string): string {
	return root && path.win32.isAbsolute(root) && path.win32.parse(root).root.length > 1 ? root : fallback;
}

function getWindowsSearchSpec(env: BinaryLookup["env"], homeDir: string): SearchSpec {
	const paths = path.win32;
	const localAppData = windowsInstallRoot(env.LOCALAPPDATA, paths.join(homeDir, "AppData", "Local"));
	const scoop = windowsInstallRoot(env.SCOOP, paths.join(homeDir, "scoop"));
	const appData = env.APPDATA ?? paths.join(homeDir, "AppData", "Roaming");
	const npmPrefix = env.npm_config_prefix ?? paths.join(appData, "npm");
	return {
		paths,
		names: ["opencode.exe"],
		knownDirs: [
			paths.join(homeDir, ".local", "bin"),
			paths.join(homeDir, ".opencode", "bin"),
			paths.join(localAppData, "Microsoft", "WinGet", "Links"),
			paths.join(scoop, "shims"),
			npmPrefix,
		],
	};
}

function getPosixSearchSpec(env: BinaryLookup["env"], homeDir: string): SearchSpec {
	const paths = path.posix;
	const npmBin = env.npm_config_prefix
		? paths.join(env.npm_config_prefix, "bin")
		: paths.join(homeDir, ".npm-global", "bin");
	return {
		paths,
		names: ["opencode"],
		knownDirs: [
			paths.join(homeDir, ".local", "bin"),
			paths.join(homeDir, ".opencode", "bin"),
			npmBin,
			"/opt/homebrew/bin",
			"/usr/local/bin",
			...(env.USER ? [paths.join("/etc/profiles/per-user", env.USER, "bin")] : []),
			paths.join(homeDir, ".nix-profile", "bin"),
			"/run/current-system/sw/bin",
		],
	};
}

function* iterateOpenCodeBinaries({ env, platform, homeDir, cwd = process.cwd(), isExecutable }: BinaryLookup): IterableIterator<string> {
	// Explicit override wins exclusively, so a wrong LH_OPENCODE_BIN fails
	// closed with a visible unavailable status instead of silently finding
	// some other binary.
	const override = env.LH_OPENCODE_BIN;
	const spec = platform === "win32" ? getWindowsSearchSpec(env, homeDir) : getPosixSearchSpec(env, homeDir);
	const { paths, names } = spec;
	if (override) {
		for (const name of names) yield paths.resolve(cwd, override);
		return;
	}
	const searchPath = env.PATH ?? (platform === "win32" ? env.Path : undefined) ?? "";
	const pathDirs = searchPath.split(paths.delimiter).filter(Boolean);
	const seen = new Set<string>();

	for (const name of names) {
		for (const dir of [...pathDirs, ...spec.knownDirs]) {
			const candidate = paths.resolve(cwd, dir, name);
			const key = platform === "win32" ? candidate.toLowerCase() : candidate;
			if (seen.has(key) || !isExecutable(candidate)) continue;
			seen.add(key);
			yield candidate;
		}
	}
}

export function resolveOpenCodeBinaries(lookup: BinaryLookup): string[] {
	return [...iterateOpenCodeBinaries(lookup)];
}

export function resolveOpenCodeBinary(lookup: BinaryLookup): string | null {
	for (const candidate of iterateOpenCodeBinaries(lookup)) return candidate;
	return null;
}

function isExecutableFile(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile() && (fs.accessSync(filePath, fs.constants.X_OK), true);
	} catch {
		return false;
	}
}

function getLookup(): BinaryLookup {
	return {
		env: process.env,
		platform: process.platform,
		homeDir: os.homedir(),
		isExecutable: isExecutableFile,
	};
}

export function getOpenCodeBinaryCandidates(): IterableIterator<string> {
	return iterateOpenCodeBinaries(getLookup());
}


export type ReadOpenCodeVersion = (binary: string) => Promise<string>;

/** No shell; probe only (--version), time-boxed and SIGKILLed on overrun. */
export const readOpenCodeVersion: ReadOpenCodeVersion = (binary) => new Promise((resolve, reject) => {
	execFile(binary, ["--version"], {
		cwd: tmpdir(), env: externalCliEnv(), windowsHide: true,
		timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4_096,
	}, (error, stdout) => error ? reject(error) : resolve(stdout));
});

const minimumParts = OPENCODE_ACP_MINIMUM_VERSION.split(".").map(Number);

function compareVersionParts(left: number[], right: number[]): number {
	const differing = left.findIndex((part, index) => part !== right[index]);
	return differing === -1 ? 0 : left[differing]! - right[differing]!;
}

export interface OpenCodeInstallationResolution {
	binary: string | null;
	status: OpenCodeAcpStatus;
}

export type FindOpenCodeBinaries = () => string | Iterable<string> | null;

/** Explicit recheck path (settings panel): bypasses the process cache. */
export async function refreshOpenCodeInstallation(): Promise<OpenCodeInstallationResolution> {
	installationCache = resolveOpenCodeInstallation();
	return installationCache;
}

export async function resolveOpenCodeInstallation(
	findBinaries: FindOpenCodeBinaries = getOpenCodeBinaryCandidates,
	readVersion: ReadOpenCodeVersion = readOpenCodeVersion,
	signal?: AbortSignal,
): Promise<OpenCodeInstallationResolution> {
	const found = findBinaries();
	const candidates = typeof found === "string" ? [found] : found ?? [];
	const seen = new Set<string>();
	let bestOutdated: { binary: string; status: OpenCodeAcpStatus; parts: number[] } | undefined;
	for (const binary of signal?.aborted ? [] : candidates) {
		if (signal?.aborted) break;
		if (!binary || seen.has(binary)) continue;
		seen.add(binary);
		let output: string;
		try {
			output = await readVersion(binary);
		} catch {
			if (signal?.aborted) break;
			continue;
		}
		if (signal?.aborted) break;
		const match = /v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(output.trim());
		if (!match) continue;
		const parts = match.slice(1, 4).map(Number);
		const prerelease = match[4];
		if (!parts.every(Number.isSafeInteger)) continue;
		const version = parts.join(".");
		// Semver: a prerelease of the floor release is below it (2.4.6-beta < 2.4.6);
		if (compareVersionParts(parts, minimumParts) > 0 || (compareVersionParts(parts, minimumParts) === 0 && !prerelease)) {
			return { binary, status: { state: "meets-minimum", version, minimumVersion: OPENCODE_ACP_MINIMUM_VERSION } };
		}
		if (!bestOutdated || compareVersionParts(parts, bestOutdated.parts) > 0) {
			bestOutdated = { binary, status: { state: "update-required", version, minimumVersion: OPENCODE_ACP_MINIMUM_VERSION }, parts };
		}
	}
	if (bestOutdated) return { binary: bestOutdated.binary, status: bestOutdated.status };
	const state = seen.size || signal?.aborted ? "version-unchecked" : "not-found";
	return { binary: null, status: { state, version: null, minimumVersion: OPENCODE_ACP_MINIMUM_VERSION } };
}

let installationCache: Promise<OpenCodeInstallationResolution> | undefined;

/** Process-lifetime resolution cache: discovery probing every chat start is
 *  wasteful, and a server restart naturally re-probes after installs. */
export function getOpenCodeInstallation(): Promise<OpenCodeInstallationResolution> {
	return (installationCache ??= resolveOpenCodeInstallation());
}

export function resetOpenCodeInstallationCache(): void {
	installationCache = undefined;
}
