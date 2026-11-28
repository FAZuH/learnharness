"use client";

import { cn } from "@/lib/utils";
import { McpSection } from "./mcp-section";
import { PluginsSection } from "./plugins-section";

export type ExtensionsTab = "mcps" | "plugins" | "skills";

const TABS: { id: ExtensionsTab; label: string; disabled?: boolean }[] = [
	{ id: "mcps", label: "MCPs" },
	{ id: "plugins", label: "Plugins" },
	{ id: "skills", label: "Skills", disabled: true },
];

export function ExtensionsSettingsPage({
	tab,
	onTabChange,
	pluginOrigin,
	onPluginOriginChange,
	onOpenPlugin,
}: {
	tab: ExtensionsTab;
	onTabChange: (tab: ExtensionsTab) => void;
	pluginOrigin: "core" | "community";
	onPluginOriginChange: (origin: "core" | "community") => void;
	onOpenPlugin: (pluginId: string) => void;
}) {
	return <div data-testid="section-extensions">
		<div role="tablist" aria-label="Extension types" className="flex gap-1 border-b border-border px-6 pt-4">
			{TABS.map(item => <button
				key={item.id}
				type="button"
				role="tab"
				aria-selected={tab === item.id}
				aria-disabled={item.disabled}
				disabled={item.disabled}
				data-testid={`extensions-tab-${item.id}`}
				onClick={item.disabled ? undefined : () => onTabChange(item.id)}
				className={cn(
					"-mb-px border-b-2 px-3 py-2 font-ui text-sm transition-colors",
					item.disabled && "cursor-not-allowed opacity-50",
					tab === item.id
						? "border-foreground text-foreground"
						: "border-transparent text-muted-foreground hover:text-foreground",
				)}
			>{item.label}</button>)}
		</div>
		<div role="tabpanel" aria-label={TABS.find(item => item.id === tab)?.label}>
			{tab === "skills" && <p data-testid="skills-placeholder" className="px-6 pt-2 text-xs text-muted-foreground">Skills are not available yet.</p>}
			{tab === "mcps" && <McpSection />}
			{tab === "plugins" && <>
				<div role="group" aria-label="Plugin origin" className="flex gap-2 px-6 pt-4">
					{(["core", "community"] as const).map(origin => <button
						key={origin}
						type="button"
						data-testid={`extensions-plugins-origin-${origin}`}
						aria-pressed={pluginOrigin === origin}
						onClick={() => onPluginOriginChange(origin)}
						className={cn(
							"rounded-sm border px-2 py-1 font-ui text-xs transition-colors",
							pluginOrigin === origin
								? "border-foreground text-foreground"
								: "border-border text-muted-foreground hover:text-foreground",
						)}
					>{origin === "core" ? "Core" : "Community"}</button>)}
				</div>
				<PluginsSection origin={pluginOrigin} onOpenSettings={onOpenPlugin} />
			</>}
		</div>
	</div>;
}
