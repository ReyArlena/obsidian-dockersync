// Random edits, renames and deletions on several devices that sync at random
// moments. Whatever happens, the devices must end up with the same files, and
// no line that was written may be lost unless its file was deleted.

import { expect, test } from "bun:test";

import { Device, World } from "./support/devices";

/** A small seeded random number generator, so a failing run can be repeated. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const NAMES = ["a.md", "b.md", "c.md", "Folder/a.md", "Folder/d.md", "data.bin"];
/** Names that clash where the file system ignores case. */
const CASE_NAMES = ["a.md", "A.md", "b.md", "B.md", "Folder/a.md", "Folder/A.md", "c.md"];

interface Run {
	world: World;
	names: string[];
	next: () => number;
	/** Every line ever written. */
	written: Set<string>;
	/** Lines that were in a file when someone deleted it. */
	atRisk: Set<string>;
	steps: string[];
}

function pick<T>(run: Run, items: T[]): T {
	return items[Math.floor(run.next() * items.length)]!;
}

function linesOf(text: string): string[] {
	return text.split("\n").filter((line) => line.length > 0);
}

async function step(run: Run, counter: { value: number }): Promise<void> {
	const device = pick(run, run.world.devices);
	const paths = [...device.fs.files.keys()];
	const roll = run.next();
	const token = (): string => {
		const line = `line ${counter.value++}`;
		run.written.add(line);
		return line;
	};

	if (roll < 0.3) {
		run.steps.push(`${device.name} syncs`);
		await device.syncClean({ allowMassDelete: true });
	} else if (roll < 0.45 || paths.length === 0) {
		const path = pick(run, run.names);
		if (await device.fs.stat(path)) return;
		run.steps.push(`${device.name} creates ${path}`);
		device.fs.put(path, `${token()}\n`);
	} else if (roll < 0.75) {
		const path = pick(run, paths);
		const lines = linesOf(device.fs.text(path)!);
		lines.splice(Math.floor(run.next() * (lines.length + 1)), 0, token());
		run.steps.push(`${device.name} edits ${path}`);
		device.fs.put(path, lines.join("\n") + "\n");
	} else if (roll < 0.87) {
		const from = pick(run, paths);
		const to = pick(run, run.names);
		// Free, or the same file under a name that differs only in case.
		const caseOnly = device.fs.ignoreCase && from !== to && from.toLowerCase() === to.toLowerCase();
		if ((await device.fs.stat(to)) && !caseOnly) return;
		run.steps.push(`${device.name} renames ${from} to ${to}`);
		device.fs.move(from, to);
		// Half of the renames are reported, as when Obsidian is open.
		if (run.next() < 0.5) device.engine.noteRename(from, to);
	} else if (roll < 0.97) {
		const path = pick(run, paths);
		run.steps.push(`${device.name} deletes ${path}`);
		for (const line of linesOf(device.fs.text(path)!)) run.atRisk.add(line);
		device.fs.delete(path);
	} else {
		run.steps.push(`${device.name} restarts`);
		await device.restart();
	}
}

async function fuzz(seed: number, devices: number, steps: number, ignoringCase = 0): Promise<void> {
	const world = new World();
	for (let i = 0; i < devices; i++) {
		const device = await world.device(`Device ${i + 1}`);
		device.fs.ignoreCase = i < ignoringCase;
	}
	const names = ignoringCase > 0 ? CASE_NAMES : NAMES;
	const run: Run = { world, names, next: random(seed), written: new Set(), atRisk: new Set(), steps: [] };
	const counter = { value: 1 };

	try {
		for (let i = 0; i < steps; i++) await step(run, counter);
		await world.settle();

		const [first, ...others] = world.devices as [Device, ...Device[]];
		const expected = first.fs.snapshot();
		for (const other of others) expect(other.fs.snapshot()).toEqual(expected);

		const present = new Set(Object.values(expected).flatMap(linesOf));
		const lost = [...run.written].filter((line) => !present.has(line) && !run.atRisk.has(line));
		expect(lost).toEqual([]);

		// Nothing is left to do, and a restart changes nothing either.
		for (const device of world.devices) {
			await device.restart();
			expect(await device.syncClean()).toMatchObject({ pulled: 0, pushed: 0 });
		}
	} catch (error) {
		console.error(`seed ${seed} failed after:\n  ${run.steps.join("\n  ")}`);
		throw error;
	}
}

test("two devices always converge", async () => {
	for (let seed = 1; seed <= 300; seed++) await fuzz(seed, 2, 30);
}, 120_000);

test("three devices always converge", async () => {
	for (let seed = 1001; seed <= 1200; seed++) await fuzz(seed, 3, 50);
}, 120_000);

test("devices converge when some of their file systems ignore case", async () => {
	for (let seed = 2001; seed <= 2150; seed++) await fuzz(seed, 2, 30, 1);
	for (let seed = 2201; seed <= 2300; seed++) await fuzz(seed, 2, 30, 2);
	for (let seed = 2401; seed <= 2500; seed++) await fuzz(seed, 3, 50, 2);
}, 120_000);
