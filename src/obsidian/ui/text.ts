// How the state of sync is put into words and icons, in one place for the
// status bar, the ribbon and the status panel.

import type DockerSyncPlugin from "../../main";

export interface Summary {
	icon: string;
	/** A few words for the status bar. */
	short: string;
	/** A sentence for tooltips and the status panel. */
	long: string;
	/** Something needs the person's attention. */
	attention: boolean;
}

export function ago(time: number | null, now = Date.now()): string {
	if (time === null) return "never";
	const seconds = Math.max(0, Math.round((now - time) / 1000));
	if (seconds < 10) return "just now";
	if (seconds < 60) return `${seconds} seconds ago`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
	const days = Math.round(hours / 24);
	return days === 1 ? "yesterday" : `${days} days ago`;
}

export function count(amount: number, one: string, many: string): string {
	return amount === 1 ? `1 ${one}` : `${amount} ${many}`;
}

/** How long the server asks to wait before trying again, as people say it: "40 seconds", "16 minutes". */
export function waitText(seconds: number | null): string {
	if (seconds === null) return "a while";
	if (seconds < 60) return count(Math.max(1, Math.ceil(seconds)), "second", "seconds");
	return count(Math.ceil(seconds / 60), "minute", "minutes");
}

export function bytes(amount: number): string {
	if (amount < 1024) return `${amount} B`;
	const units = ["KiB", "MiB", "GiB", "TiB"];
	let value = amount / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function summarise(plugin: DockerSyncPlugin): Summary {
	const status = plugin.status;
	if (plugin.starting) return { icon: "refresh-cw", short: "Starting", long: "Sync is starting.", attention: false };
	if (!status) {
		if (plugin.problem) {
			return { icon: "alert-triangle", short: "Sync error", long: `Sync could not start: ${plugin.problem}`, attention: true };
		}
		if (plugin.configured) return { icon: "cloud-off", short: "Sync off", long: "Sync is not running.", attention: false };
		return { icon: "cloud-off", short: "Sync not set up", long: "This device is not set up for syncing yet.", attention: false };
	}

	switch (status.state) {
		case "syncing": {
			const progress = status.progress;
			if (progress && progress.phase !== "scanning" && progress.total > 1) {
				const verb = progress.phase === "pulling" ? "Downloading" : "Uploading";
				const text = `${verb} ${Math.min(progress.done + 1, progress.total)} of ${progress.total}`;
				return { icon: "refresh-cw", short: text, long: `${text}.`, attention: false };
			}
			return { icon: "refresh-cw", short: "Syncing", long: "Syncing.", attention: false };
		}
		case "offline":
			return {
				icon: "cloud-off",
				short: "Offline",
				long: "The server cannot be reached. Changes are kept and sync when it is back.",
				attention: false,
			};
		case "error":
			return { icon: "alert-triangle", short: "Sync error", long: status.lastError ?? "Something went wrong.", attention: true };
		case "signed-out":
			return {
				icon: "log-out",
				short: "Signed out",
				long: "This device was signed out on the server. Set it up again to keep syncing.",
				attention: true,
			};
		case "paused":
			return { icon: "pause", short: "Sync paused", long: "Syncing is paused on this device.", attention: false };
		case "idle":
			break;
	}

	if (status.heldDeletes > 0) {
		const text = `${count(status.heldDeletes, "deletion", "deletions")} waiting`;
		return { icon: "alert-triangle", short: text, long: `${text} for your confirmation.`, attention: true };
	}
	if (status.conflicts > 0) {
		const text = count(status.conflicts, "conflict", "conflicts");
		const wait = status.conflicts === 1 ? "waits" : "wait";
		return { icon: "git-compare", short: text, long: `Synced. ${text} ${wait} for your decision.`, attention: true };
	}
	if (status.lastSync === null) return { icon: "cloud", short: "Waiting to sync", long: "Waiting for the first sync.", attention: false };
	return { icon: "check", short: "Synced", long: `Synced ${ago(status.lastSync)}.`, attention: false };
}
