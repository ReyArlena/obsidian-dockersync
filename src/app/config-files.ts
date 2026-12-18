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
	/** The settings of community plugins. */
	| "plugin-settings"
	/** Which community plugins each device has: one file per device, kept by this plugin. */
	| "plugin-list";

export type ConfigChoice = Record<ConfigCategory, boolean>;

/**
 * Never synced. The layout of windows and panes is different on every
 * device by nature, and which community plugins are switched on is for each
 * device to decide.
 */
const NEVER = new Set(["workspace.json", "workspace-mobile.json", "workspaces.json", "community-plugins.json"]);

/** The folder inside this plugin's own folder that holds the plugin lists of the devices. */
export const LISTS_FOLDER = "devices";

/**
 * The category of a file, from its path inside the settings folder. Null
 * means the file is never synced.
 *
 * Community plugins themselves are never synced: a device installs them
 * from the community directory.
 */
export function configCategory(relative: string, ownPluginId: string): ConfigCategory | null {
	const parts = relative.split("/");
	const first = parts[0] ?? "";
	if (parts.some((part) => part === "" || part === ".DS_Store")) return null;

	if (parts.length === 1) {
		if (NEVER.has(first) || !first.endsWith(".json")) return null;
		return "core";
	}
	if (first === "themes" || first === "snippets") return "appearance";
	if (first !== "plugins") return null;
	if (parts[1] === ownPluginId) {
		// The rest of this plugin's folder holds the device's settings and the stash.
		return parts.length === 4 && parts[2] === LISTS_FOLDER ? "plugin-list" : null;
	}
	return parts.length === 3 && parts[2] === "data.json" ? "plugin-settings" : null;
}

/**
 * The folder of the plugin a settings file belongs to, for a path inside
 * the settings folder. Null for every other file.
 */
export function settingsOwner(relative: string): string | null {
	const parts = relative.split("/");
	return parts.length === 3 && parts[0] === "plugins" && parts[2] === "data.json" ? (parts[1] ?? null) : null;
}

/** The folders of the settings folder that have to be looked through for the chosen categories. */
export function configFolders(choice: ConfigChoice, ownPluginId: string): string[] {
	const folders: string[] = [];
	if (choice.appearance) folders.push("themes", "snippets");
	if (choice["plugin-settings"]) folders.push("plugins");
	// The lists alone are in one small folder: no need to go through every plugin's.
	else if (choice["plugin-list"]) folders.push(`plugins/${ownPluginId}/${LISTS_FOLDER}`);
	return folders;
}

export function anyConfig(choice: ConfigChoice): boolean {
	return choice.core || choice.appearance || choice["plugin-settings"] || choice["plugin-list"];
}

/** The category of a synced path, or null if it is not a settings file that can be synced. */
export function categoryOf(path: string, ownPluginId: string): ConfigCategory | null {
	return path.startsWith(CONFIG_PREFIX) ? configCategory(path.slice(CONFIG_PREFIX.length), ownPluginId) : null;
}

/** Whether a synced path is a settings file that this device syncs. Other settings files are left out. */
export function configSynced(path: string, choice: ConfigChoice, ownPluginId: string): boolean {
	const category = categoryOf(path, ownPluginId);
	return category !== null && choice[category];
}
