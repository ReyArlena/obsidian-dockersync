import { expect, test } from "bun:test";

import { compareVersions, deviceOfList, listPath, pluginRows, readList, versionsDiffer, writeList } from "../src/app/plugin-list";
import { configCategory } from "../src/app/config-files";

const plugin = (id: string, version: string, enabled = true, desktopOnly = false) => ({ id, name: id.toUpperCase(), version, enabled, desktopOnly });

test("a device's list is a settings file of its own", () => {
	const path = listPath("dockersync", 7);
	expect(path).toBe(".obsidian/plugins/dockersync/devices/7.json");
	expect(configCategory(path.slice(".obsidian/".length), "dockersync")).toBe("plugin-list");
	expect(deviceOfList("7.json")).toBe(7);
	expect(deviceOfList("notes.json")).toBeNull();
	expect(deviceOfList("7.json.bak")).toBeNull();
});

test("a list reads back as it was written, in a fixed order", () => {
	const list = { device: 3, name: "Laptop", plugins: [plugin("templater", "2.9.1"), plugin("dataview", "0.5.68", false)] };
	const text = writeList(list);
	expect(readList(text)).toEqual({ ...list, plugins: [list.plugins[1]!, list.plugins[0]!] });
	expect(writeList({ ...list, plugins: [...list.plugins].reverse() })).toBe(text);
});

test("what is not a list is not read as one", () => {
	expect(readList("not json")).toBeNull();
	expect(readList("[]")).toBeNull();
	expect(readList('{"device":"3","name":"x","plugins":[]}')).toBeNull();
	// Entries that make no sense are left out, the rest is kept.
	expect(readList('{"device":3,"name":"x","plugins":[{"id":"a","version":"1"},{"id":""},7,{"id":"b"}]}')).toEqual({
		device: 3,
		name: "x",
		plugins: [{ id: "a", name: "a", version: "1", enabled: false, desktopOnly: false }],
	});
});

test("versions are compared by their numbers", () => {
	expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
	expect(compareVersions("0.5.68", "0.5.68")).toBe(0);
	expect(compareVersions("2.0", "2.0.1")).toBe(-1);
	expect(compareVersions("1.0.0-beta", "1.0.0")).toBe(1);
});

test("the lists of all devices become one row for each plugin", () => {
	const here = [plugin("dataview", "0.5.68"), plugin("templater", "2.9.1")];
	const others = [
		{ device: 2, name: "Phone", plugins: [plugin("dataview", "0.5.68", false), plugin("kanban", "2.0.51")] },
		{ device: 1, name: "Laptop", plugins: [plugin("kanban", "2.0.50", true, true), plugin("templater", "2.8.0")] },
	];
	const rows = pluginRows(here, others);
	expect(rows.map((row) => row.id)).toEqual(["dataview", "kanban", "templater"]);

	const [dataview, kanban, templater] = rows;
	expect(dataview).toMatchObject({ here: here[0], newest: "0.5.68" });
	expect(dataview!.elsewhere).toEqual([{ device: "Phone", plugin: others[0]!.plugins[0]! }]);
	expect(versionsDiffer(dataview!)).toBe(false);

	// Not installed here: the other devices are named, and the newest version counts.
	expect(kanban).toMatchObject({ here: null, newest: "2.0.51", desktopOnly: false });
	expect(kanban!.elsewhere.map((entry) => entry.device)).toEqual(["Laptop", "Phone"]);
	expect(versionsDiffer(kanban!)).toBe(true);

	expect(templater).toMatchObject({ newest: "2.9.1" });
	expect(versionsDiffer(templater!)).toBe(true);
});

test("a plugin that no device has any more is in no row", () => {
	expect(pluginRows([], [{ device: 2, name: "Phone", plugins: [] }])).toEqual([]);
});
