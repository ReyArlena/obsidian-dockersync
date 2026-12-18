import { expect, test } from "bun:test";

import { configCategory, configFolders, configSynced, settingsOwner } from "../src/app/config-files";

test("settings files are sorted into categories", () => {
	const category = (path: string) => configCategory(path, "dockersync");
	expect(category("app.json")).toBe("core");
	expect(category("appearance.json")).toBe("core");
	expect(category("hotkeys.json")).toBe("core");
	expect(category("core-plugins.json")).toBe("core");
	expect(category("daily-notes.json")).toBe("core");
	expect(category("themes/Minimal/theme.css")).toBe("appearance");
	expect(category("themes/Minimal/manifest.json")).toBe("appearance");
	expect(category("snippets/wide.css")).toBe("appearance");
	expect(category("plugins/dataview/data.json")).toBe("plugin-settings");
	expect(category("plugins/dockersync/devices/3.json")).toBe("plugin-list");
});

test("community plugins themselves are never synced", () => {
	const category = (path: string) => configCategory(path, "dockersync");
	expect(category("plugins/dataview/main.js")).toBeNull();
	expect(category("plugins/dataview/manifest.json")).toBeNull();
	expect(category("plugins/dataview/styles.css")).toBeNull();
	expect(category("plugins/some-plugin/assets/data.json")).toBeNull();
	// Which of them are switched on is for each device to decide.
	expect(category("community-plugins.json")).toBeNull();
	expect(settingsOwner("plugins/dataview/data.json")).toBe("dataview");
	expect(settingsOwner("plugins/dataview/main.js")).toBeNull();
	expect(settingsOwner("app.json")).toBeNull();
});

test("what is never synced", () => {
	const category = (path: string) => configCategory(path, "dockersync");
	// The layout of windows and panes.
	expect(category("workspace.json")).toBeNull();
	expect(category("workspace-mobile.json")).toBeNull();
	// This plugin's own settings and stash.
	expect(category("plugins/dockersync/data.json")).toBeNull();
	expect(category("plugins/dockersync/main.js")).toBeNull();
	expect(category("plugins/dockersync/stash/1 note.md")).toBeNull();
	expect(category("plugins/dockersync/devices/deeper/3.json")).toBeNull();
	// Anything unknown.
	expect(category("cache")).toBeNull();
	expect(category("plugins/stray-file.txt")).toBeNull();
	expect(category("icons/custom.svg")).toBeNull();
	expect(category("snippets/.DS_Store")).toBeNull();
});

test("only the chosen categories are synced on a device", () => {
	const choice = { core: true, appearance: false, "plugin-settings": true, "plugin-list": false };
	const synced = (path: string) => configSynced(path, choice, "dockersync");
	expect(synced(".obsidian/app.json")).toBe(true);
	expect(synced(".obsidian/plugins/dataview/data.json")).toBe(true);
	expect(synced(".obsidian/plugins/dataview/main.js")).toBe(false);
	expect(synced(".obsidian/plugins/dockersync/devices/3.json")).toBe(false);
	expect(synced(".obsidian/snippets/wide.css")).toBe(false);
	expect(synced(".obsidian/workspace.json")).toBe(false);
	expect(synced("Notes/app.json")).toBe(false);
	expect(configFolders(choice, "dockersync")).toEqual(["plugins"]);
	expect(configFolders({ core: true, appearance: false, "plugin-settings": false, "plugin-list": false }, "dockersync")).toEqual([]);
	// The lists alone are found without going through the folder of every plugin.
	expect(configFolders({ core: false, appearance: true, "plugin-settings": false, "plugin-list": true }, "dockersync")).toEqual([
		"themes",
		"snippets",
		"plugins/dockersync/devices",
	]);
	expect(configFolders({ core: false, appearance: false, "plugin-settings": true, "plugin-list": true }, "dockersync")).toEqual(["plugins"]);
});
