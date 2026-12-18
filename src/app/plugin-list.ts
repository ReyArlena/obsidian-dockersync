// Which community plugins each device of the vault has. Every device keeps
// a list of its own as one small file, synced like a settings file. No two
// devices write the same file, so the lists never conflict, and a plugin
// that is removed everywhere is in no list any more.
//
// The plugins themselves are not synced: a device installs what it wants
// from the community directory.

import { CONFIG_PREFIX, LISTS_FOLDER } from "./config-files";

export interface ListedPlugin {
	id: string;
	name: string;
	version: string;
	/** Switched on, on that device. */
	enabled: boolean;
	desktopOnly: boolean;
}

export interface DeviceList {
	/** The device's number on the server. */
	device: number;
	/** The device's name, as it was when the list was written. */
	name: string;
	plugins: ListedPlugin[];
}

/** One plugin, with where it is installed. */
export interface PluginRow {
	id: string;
	name: string;
	/** As it is on this device, or null if it is not installed here. */
	here: ListedPlugin | null;
	/** As it is on the other devices that have it, by device name. */
	elsewhere: { device: string; plugin: ListedPlugin }[];
	/** The highest version any device has. */
	newest: string;
	desktopOnly: boolean;
}

/** The synced path of a device's list. */
export function listPath(ownPluginId: string, device: number): string {
	return `${CONFIG_PREFIX}plugins/${ownPluginId}/${LISTS_FOLDER}/${device}.json`;
}

/** The device a list file belongs to, from the file's name. */
export function deviceOfList(fileName: string): number | null {
	const match = /^(\d+)\.json$/.exec(fileName);
	return match ? Number(match[1]) : null;
}

/** The text of a list file. The same plugins always give the same text. */
export function writeList(list: DeviceList): string {
	const plugins = [...list.plugins]
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.map(({ id, name, version, enabled, desktopOnly }) => ({ id, name, version, enabled, desktopOnly }));
	return `${JSON.stringify({ device: list.device, name: list.name, plugins }, null, "\t")}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads a list file. Null if it is not one, entries that make no sense are left out. */
export function readList(text: string): DeviceList | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (!isRecord(value) || typeof value.device !== "number" || typeof value.name !== "string" || !Array.isArray(value.plugins)) return null;
	const plugins: ListedPlugin[] = [];
	for (const item of value.plugins as unknown[]) {
		if (!isRecord(item) || typeof item.id !== "string" || item.id === "" || typeof item.version !== "string") continue;
		plugins.push({
			id: item.id,
			name: typeof item.name === "string" && item.name !== "" ? item.name : item.id,
			version: item.version,
			enabled: item.enabled === true,
			desktopOnly: item.desktopOnly === true,
		});
	}
	return { device: value.device, name: value.name, plugins };
}

/** Compares version numbers like 1.10.2 part by part. Parts that are not numbers are compared as text. */
export function compareVersions(a: string, b: string): number {
	const left = a.split(/[.+-]/);
	const right = b.split(/[.+-]/);
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		const x = left[i] ?? "0";
		const y = right[i] ?? "0";
		if (x === y) continue;
		const numbers = /^\d+$/.test(x) && /^\d+$/.test(y);
		if (numbers) return Number(x) < Number(y) ? -1 : 1;
		return x < y ? -1 : 1;
	}
	return 0;
}

/** Every plugin any device has, by name, with where it is installed. */
export function pluginRows(here: ListedPlugin[], others: DeviceList[]): PluginRow[] {
	const rows = new Map<string, PluginRow>();
	const row = (plugin: ListedPlugin): PluginRow => {
		let found = rows.get(plugin.id);
		if (!found) {
			found = { id: plugin.id, name: plugin.name, here: null, elsewhere: [], newest: plugin.version, desktopOnly: plugin.desktopOnly };
			rows.set(plugin.id, found);
		}
		if (compareVersions(plugin.version, found.newest) > 0) {
			found.newest = plugin.version;
			found.desktopOnly = plugin.desktopOnly;
		}
		return found;
	};
	for (const plugin of here) row(plugin).here = plugin;
	for (const list of [...others].sort((a, b) => a.name.localeCompare(b.name) || a.device - b.device)) {
		for (const plugin of list.plugins) row(plugin).elsewhere.push({ device: list.name, plugin });
	}
	return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || (a.id < b.id ? -1 : 1));
}

/** Whether the devices that have the plugin have different versions of it. */
export function versionsDiffer(row: PluginRow): boolean {
	const versions = new Set(row.elsewhere.map((entry) => entry.plugin.version));
	if (row.here) versions.add(row.here.version);
	return versions.size > 1;
}
