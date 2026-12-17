import { expect, test } from "bun:test";

import { configCategory, configFolders, configSynced } from "../src/app/config-files";

test("settings files are sorted into categories", () => {
	const category = (path: string) => configCategory(path, "dockersync");
	expect(category("app.json")).toBe("core");
	expect(category("appearance.json")).toBe("core");
	expect(category("hotkeys.json")).toBe("core");
	expect(category("core-plugins.json")).toBe("core");
	expect(category("daily-notes.json")).toBe("core");
	expect(category("community-plugins.json")).toBe("plugins");
	expect(category("themes/Minimal/theme.css")).toBe("appearance");
	expect(category("themes/Minimal/manifest.json")).toBe("appearance");
	expect(category("snippets/wide.css")).toBe("appearance");
	expect(category("plugins/dataview/main.js")).toBe("plugins");
	expect(category("plugins/dataview/manifest.json")).toBe("plugins");
	expect(category("plugins/dataview/styles.css")).toBe("plugins");
	expect(category("plugins/dataview/data.json")).toBe("plugin-settings");
	expect(category("plugins/some-plugin/assets/data.json")).toBe("plugins");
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
	// A plugin under development.
	expect(category("plugins/my-plugin/node_modules/x/index.js")).toBeNull();
	expect(category("plugins/my-plugin/.git/HEAD")).toBeNull();
	expect(category("plugins/my-plugin/src/main.ts")).toBeNull();
	// Anything unknown.
	expect(category("cache")).toBeNull();
	expect(category("plugins/stray-file.txt")).toBeNull();
	expect(category("icons/custom.svg")).toBeNull();
	expect(category("snippets/.DS_Store")).toBeNull();
});

test("only the chosen categories are synced on a device", () => {
	const choice = { core: true, appearance: false, plugins: false, "plugin-settings": true };
	const synced = (path: string) => configSynced(path, choice, "dockersync");
	expect(synced(".obsidian/app.json")).toBe(true);
	expect(synced(".obsidian/plugins/dataview/data.json")).toBe(true);
	expect(synced(".obsidian/plugins/dataview/main.js")).toBe(false);
	expect(synced(".obsidian/snippets/wide.css")).toBe(false);
	expect(synced(".obsidian/workspace.json")).toBe(false);
	expect(synced("Notes/app.json")).toBe(false);
	expect(configFolders(choice)).toEqual(["plugins"]);
	expect(configFolders({ core: true, appearance: false, plugins: false, "plugin-settings": false })).toEqual([]);
	expect(configFolders({ core: false, appearance: true, plugins: true, "plugin-settings": false })).toEqual([
		"themes",
		"snippets",
		"plugins",
	]);
});
