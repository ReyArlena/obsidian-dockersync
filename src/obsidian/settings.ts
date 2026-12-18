/** What is kept in the plugin's data.json. Nothing in it is secret. */
export interface Settings {
	serverUrl: string;
	user: string;
	vaultId: string;
	vaultLabel: string;
	/** Not synced, one entry per line. */
	excludes: string;
	syncSymlinkedFolders: boolean;
	syncSymlinkedFiles: boolean;
	/** Keep a connection open so changes from other devices arrive at once. */
	liveUpdates: boolean;
	/** Minutes between syncs when nothing asks for one. */
	syncInterval: number;
	/** Largest file that is synced, in MiB. */
	maxFileMb: number;
	paused: boolean;
	debugLog: boolean;
	/** Which parts of Obsidian's own settings folder are synced on this device. */
	syncCoreSettings: boolean;
	syncAppearance: boolean;
	syncPluginSettings: boolean;
	/** Whether this device shares which community plugins it has, and shows what the others have. */
	syncPluginList: boolean;
	/** Name of the property a shared note's link is written to. Empty to leave notes alone. */
	shareProperty: string;
}

export const DEFAULT_SETTINGS: Settings = {
	serverUrl: "",
	user: "",
	vaultId: "",
	vaultLabel: "",
	excludes: "",
	syncSymlinkedFolders: false,
	syncSymlinkedFiles: false,
	liveUpdates: true,
	syncInterval: 5,
	maxFileMb: 200,
	paused: false,
	debugLog: false,
	syncCoreSettings: false,
	syncAppearance: false,
	syncPluginSettings: false,
	syncPluginList: false,
	shareProperty: "share",
};

/** Never synced, whatever the exclude list says. */
export const FIXED_EXCLUDES = [".git/", ".trash/", ".DS_Store", "Thumbs.db", "desktop.ini"];

export function readSettings(saved: unknown): Settings {
	const settings = { ...DEFAULT_SETTINGS };
	if (typeof saved !== "object" || saved === null) return settings;
	const values = saved as Record<string, unknown>;
	for (const key of Object.keys(settings) as (keyof Settings)[]) {
		if (typeof values[key] === typeof settings[key]) (settings as Record<string, unknown>)[key] = values[key];
	}
	settings.syncInterval = Math.min(Math.max(Math.round(settings.syncInterval), 1), 24 * 60);
	settings.maxFileMb = Math.min(Math.max(Math.round(settings.maxFileMb), 1), 10_000);
	return settings;
}
