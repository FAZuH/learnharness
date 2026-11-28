"use client";

import { useCallback, useEffect, useState } from "react";
import { Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { SettingsRow, SettingsSection, ThinSelect, Toggle } from "./controls";

interface McpServerView {
	name: string;
	type: "stdio" | "http";
	description?: string;
	enabled: boolean;
	timeout?: number;
	command?: string;
	args?: string[];
	cwd?: string;
	url?: string;
	env: Record<string, string>;
	headers: Record<string, string>;
	hasSecrets: boolean;
	toolCount: number;
	state: string;
	error?: string;
}
interface McpView {
	version: number;
	configPath?: string;
	error?: string;
	renames?: Record<string, string>;
	mcpServers: Record<string, McpServerView>;
}
interface Draft {
	name: string;
	type: "stdio" | "http";
	description: string;
	enabled: boolean;
	command: string;
	args: string;
	cwd: string;
	url: string;
	env: string;
	headers: string;
	timeout: string;
}

const EMPTY_DRAFT: Draft = {
	name: "", type: "stdio", description: "", enabled: true,
	command: "", args: "", cwd: "", url: "", env: "", headers: "", timeout: "",
};

function formatPairs(values: Record<string, string>, separator: string): string {
	return Object.entries(values).map(([key, value]) => `${key}${separator}${value}`).join("\n");
}

function parsePairs(text: string, separator: string): Record<string, string> {
	const pairs: Record<string, string> = {};
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const at = trimmed.indexOf(separator);
		if (at <= 0) continue;
		pairs[trimmed.slice(0, at).trim()] = trimmed.slice(at + separator.length).trim();
	}
	return pairs;
}

function draftFrom(server: McpServerView): Draft {
	return {
		name: server.name,
		type: server.type,
		description: server.description ?? "",
		enabled: server.enabled,
		command: server.command ?? "",
		args: (server.args ?? []).join(", "),
		cwd: server.cwd ?? "",
		url: server.url ?? "",
		env: formatPairs(server.env, "="),
		headers: formatPairs(server.headers, ": "),
		timeout: server.timeout === undefined ? "" : String(server.timeout),
	};
}

function entryFrom(draft: Draft): Record<string, unknown> {
	const entry: Record<string, unknown> = {
		enabled: draft.enabled,
		type: draft.type,
	};
	if (draft.description.trim()) entry.description = draft.description.trim();
	if (draft.timeout.trim() && Number.isFinite(Number(draft.timeout))) entry.timeout = Number(draft.timeout);
	const args = draft.args.split(",").map(item => item.trim()).filter(Boolean);
	if (draft.type === "stdio") {
		entry.command = draft.command.trim();
		if (args.length) entry.args = args;
		if (draft.cwd.trim()) entry.cwd = draft.cwd.trim();
		const env = parsePairs(draft.env, "=");
		if (Object.keys(env).length) entry.env = env;
	} else {
		entry.url = draft.url.trim();
		const headers = parsePairs(draft.headers, ":");
		if (Object.keys(headers).length) entry.headers = headers;
	}
	return entry;
}

function statusLabel(server: McpServerView): string {
	const parts = [server.type, `${server.toolCount} tool${server.toolCount === 1 ? "" : "s"}`, server.state];
	if (server.error) parts.push(server.error);
	return parts.join(" · ");
}

export function McpSection() {
	const [view, setView] = useState<McpView | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [editing, setEditing] = useState<Draft | null>(null);
	const [originalName, setOriginalName] = useState<string | null>(null);

	const load = useCallback(async () => {
		setBusy(true);
		try {
			const response = await fetch("/api/mcp");
			if (!response.ok) throw new Error(`status ${response.status}`);
			setView(await response.json() as McpView);
			setError(null);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not load MCP servers");
		} finally {
			setBusy(false);
		}
	}, []);
	useEffect(() => { void load(); }, [load]);

	const put = async (next: McpView): Promise<boolean> => {
		setBusy(true);
		try {
			const response = await fetch("/api/mcp", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(next),
			});
			const body = await response.json() as McpView & { error?: string };
			if (!response.ok) throw new Error(body.error ?? `status ${response.status}`);
			setView(body);
			return true;
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not save MCP servers");
			return false;
		} finally {
			setBusy(false);
		}
	};

	const reload = async () => {
		setBusy(true);
		try {
			await fetch("/api/mcp/reload", { method: "POST" });
		} finally {
			await load();
		}
	};

	const startEdit = (server: McpServerView) => {
		setOriginalName(server.name);
		setEditing(draftFrom(server));
	};

	const startAdd = () => {
		setOriginalName(null);
		setEditing({ ...EMPTY_DRAFT });
	};

	const save = async () => {
		if (!view || !editing) return;
		const servers = { ...view.mcpServers };
		const renamed = originalName !== null && originalName !== editing.name;
		if (renamed) delete servers[originalName];
		servers[editing.name] = entryFrom(editing) as unknown as McpServerView;
		const renames = renamed ? { [editing.name]: originalName } : undefined;
		if (await put({ ...view, ...(renames ? { renames } : {}), mcpServers: servers })) setEditing(null);
	};

	const remove = async (name: string) => {
		if (!view) return;
		const servers = { ...view.mcpServers };
		delete servers[name];
		await put({ ...view, mcpServers: servers });
	};

	const toggle = async (server: McpServerView) => {
		if (!view) return;
		await put({ ...view, mcpServers: { ...view.mcpServers, [server.name]: { ...server, enabled: !server.enabled } } });
	};

	const servers = view ? Object.values(view.mcpServers) : [];
	return <SettingsSection title="MCP servers" testid="section-mcp">
		<p className="font-prose text-sm text-muted-foreground">
			Only add MCP servers you trust. stdio servers run local commands with your user permissions and are not sandboxed.
		</p>
		<div data-testid="mcp-directory" className="border-t border-border/60 pt-3">
			<p className="text-xs text-muted-foreground">
				Configuration lives in <code className="break-all">{view?.configPath ?? "mcp.json in the app data directory"}</code>. Edit that file directly, then reload.
			</p>
			<Button variant="outline" size="sm" className="mt-2" onClick={() => void reload()} disabled={busy} data-testid="mcp-reload">
				<RefreshCw aria-hidden="true" /> Reload from mcp.json
			</Button>
		</div>
		{(view?.error || error) && <p role="alert" className="break-words text-xs text-destructive">{view?.error ?? error}</p>}
		{busy && view === null ? <p role="status" className="text-xs text-muted-foreground">Loading MCP servers…</p>
			: servers.length === 0 ? <p className="text-xs text-muted-foreground">No MCP servers configured.</p>
				: servers.map(server => <div key={server.name} className="border-t border-border/60 pt-3" data-testid={`mcp-${server.name}`}>
					<SettingsRow label={server.name} hint={statusLabel(server)}>
						<div className="flex shrink-0 items-center gap-2">
							<button type="button" aria-label={`Edit ${server.name}`} title={`Edit ${server.name}`}
								className="flex size-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
								onClick={() => startEdit(server)}><Pencil className="size-3.5" aria-hidden="true" /></button>
							<button type="button" aria-label={`Remove ${server.name}`} title={`Remove ${server.name}`}
								className="flex size-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-destructive"
								onClick={() => void remove(server.name)}><Trash2 className="size-3.5" aria-hidden="true" /></button>
							<Toggle label={`Enable ${server.name}`} checked={server.enabled} disabled={busy} onChange={() => void toggle(server)} />
						</div>
					</SettingsRow>
					{server.description && <p className="mt-1 font-prose text-sm text-muted-foreground">{server.description}</p>}
					{server.hasSecrets && <p className="mt-1 text-xs text-muted-foreground">Secrets are stored in mcp.json and shown masked here.</p>}
					{server.error && <p role="alert" className="mt-2 break-words text-xs text-destructive">{server.error}</p>}
				</div>)}
		{!editing && <Button variant="outline" size="sm" className="w-fit" onClick={startAdd} data-testid="mcp-add">
			<Plus aria-hidden="true" /> Add MCP server
		</Button>}
		{editing && <div data-testid="mcp-form" className="space-y-2 border-t border-border/60 pt-3">
			<label className="block text-xs text-muted-foreground">Name
				<Input className="mt-1" value={editing.name} onChange={e => setEditing({ ...editing, name: e.target.value })} data-testid="mcp-name" />
			</label>
			<div className="flex items-center gap-2">
				<span className="text-xs text-muted-foreground">Type</span>
				<ThinSelect value={editing.type} ariaLabel="MCP server type" testid="mcp-type"
					onChange={next => setEditing({ ...editing, type: next as Draft["type"] })}>
					<option value="stdio">stdio</option>
					<option value="http">http</option>
				</ThinSelect>
			</div>
			<label className="block text-xs text-muted-foreground">Description
				<Input className="mt-1" value={editing.description} onChange={e => setEditing({ ...editing, description: e.target.value })} data-testid="mcp-description" />
			</label>
			{editing.type === "stdio" ? <>
				<label className="block text-xs text-muted-foreground">Command
					<Input className="mt-1" value={editing.command} onChange={e => setEditing({ ...editing, command: e.target.value })} data-testid="mcp-command" placeholder="node" />
				</label>
				<label className="block text-xs text-muted-foreground">Arguments (comma separated)
					<Input className="mt-1" value={editing.args} onChange={e => setEditing({ ...editing, args: e.target.value })} data-testid="mcp-args" />
				</label>
				<label className="block text-xs text-muted-foreground">Working directory (optional)
					<Input className="mt-1" value={editing.cwd} onChange={e => setEditing({ ...editing, cwd: e.target.value })} data-testid="mcp-cwd" />
				</label>
				<label className="block text-xs text-muted-foreground">Environment (KEY=value, one per line)
					<Textarea className="mt-1" value={editing.env} onChange={e => setEditing({ ...editing, env: e.target.value })} data-testid="mcp-env" rows={3} />
				</label>
			</> : <>
				<label className="block text-xs text-muted-foreground">URL
					<Input className="mt-1" value={editing.url} onChange={e => setEditing({ ...editing, url: e.target.value })} data-testid="mcp-url" placeholder="https://example.com/mcp" />
				</label>
				<label className="block text-xs text-muted-foreground">Headers (Name: value, one per line)
					<Textarea className="mt-1" value={editing.headers} onChange={e => setEditing({ ...editing, headers: e.target.value })} data-testid="mcp-headers" rows={3} />
				</label>
			</>}
			<label className="block text-xs text-muted-foreground">Timeout in seconds (optional)
				<Input className="mt-1" value={editing.timeout} onChange={e => setEditing({ ...editing, timeout: e.target.value })} data-testid="mcp-timeout" inputMode="numeric" />
			</label>
			<div className="flex gap-2">
				<Button size="sm" onClick={() => void save()} disabled={busy || !editing.name.trim()} data-testid="mcp-save">Save</Button>
				<Button variant="outline" size="sm" onClick={() => setEditing(null)} data-testid="mcp-cancel">Cancel</Button>
			</div>
		</div>}
	</SettingsSection>;
}
