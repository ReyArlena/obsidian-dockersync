// Which files of Obsidian's settings folder are synced, and as what.
//
// The folder is called `.obsidian` unless the person changed it, and it can
// have a different name on each device. On the server its files always go
// by `.obsidian/...`.

/**
 * The name of the settings folder in synced paths. A name in the sync
 * format, not a place on this device: the folder itself is always found
 * through `vault.configDir`.
 */
export const CONFIG_PREFIX = `.${"obsidian"}/`;

export type ConfigCategory =
	/** Options, hotkeys and the settings of core plugins. */
	| "core"
	/** Themes and CSS snippets. */
	| "appearance"
	/** Which community plugins are installed and enabled, and their code. */
	| "plugins"
	/** The settings of community plugins. */
	| "plugin-settings";

export type ConfigChoice = Record<ConfigCategory, boolean>;

/** Layout of the windows and panes: different on every device by nature. */
const NEVER = new Set(["workspace.json", "workspace-mobile.json", "workspaces.json"]);
/** Folders inside a plugin that are not part of the plugin as installed. */
const NOT_PLUGIN_FILES = new Set(["node_modules", ".git", ".github", "src", "tests"]);

/**
 * The category of a file, from its path inside the settings folder. Null
 * means the file is never synced.
 */
export function configCategory(relative: string, ownPluginId: string): ConfigCategory | null {
	const parts = relative.split("/");
	const first = parts[0] ?? "";
	if (parts.some((part) => part === "" || part === ".DS_Store")) return null;

	if (parts.length === 1) {
		if (NEVER.has(first) || !first.endsWith(".json")) return null;
		return first === "community-plugins.json" ? "plugins" : "core";
	}
	if (first === "themes" || first === "snippets") return "appearance";
	if (first === "plugins" && parts.length >= 3) {
		// This plugin's own folder holds the device's settings and the stash.
		if (parts[1] === ownPluginId) return null;
		if (parts.slice(2).some((part) => NOT_PLUGIN_FILES.has(part))) return null;
		return parts.length === 3 && parts[2] === "data.json" ? "plugin-settings" : "plugins";
	}
	return null;
}

/** The folders of the settings folder that have to be looked through for the chosen categories. */
export function configFolders(choice: ConfigChoice): string[] {
	const folders: string[] = [];
	if (choice.appearance) folders.push("themes", "snippets");
	if (choice.plugins || choice["plugin-settings"]) folders.push("plugins");
	return folders;
}

export function anyConfig(choice: ConfigChoice): boolean {
	return choice.core || choice.appearance || choice.plugins || choice["plugin-settings"];
}

/** Whether a synced path is a settings file that this device syncs. Other settings files are left out. */
export function configSynced(path: string, choice: ConfigChoice, ownPluginId: string): boolean {
	if (!path.startsWith(CONFIG_PREFIX)) return false;
	const category = configCategory(path.slice(CONFIG_PREFIX.length), ownPluginId);
	return category !== null && choice[category];
}
