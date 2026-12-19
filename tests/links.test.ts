import { describe, expect, test } from "bun:test";

import { inLink, LinkIndex, linkName, LinkSource } from "../src/app/links";

/** A vault whose links are whatever the test says they are. */
class FakeVault implements LinkSource {
	readonly links = new Set<string>();
	paths: string[] = [];
	/** How often each path was looked at. */
	readonly looked = new Map<string, number>();

	isLink = (path: string): Promise<boolean> => {
		this.looked.set(path, (this.looked.get(path) ?? 0) + 1);
		return Promise.resolve(this.links.has(path));
	};

	exists = (path: string): Promise<boolean> => Promise.resolve(this.paths.includes(path));

	files = (): string[] => this.paths;

	folders = (): string[] => {
		const folders = new Set<string>();
		for (const path of this.paths) {
			const parts = path.split("/");
			for (let depth = 1; depth < parts.length; depth++) folders.add(parts.slice(0, depth).join("/"));
		}
		return [...folders];
	};

	looks(): number {
		let total = 0;
		for (const count of this.looked.values()) total += count;
		return total;
	}
}

function vault(paths: string[], links: string[] = []): { vault: FakeVault; index: LinkIndex } {
	const fake = new FakeVault();
	fake.paths = paths;
	for (const link of links) fake.links.add(link);
	return { vault: fake, index: new LinkIndex(fake) };
}

describe("finding links", () => {
	test("a linked folder skips everything in it, a linked file only itself", async () => {
		const { index } = vault(["Notes/a.md", "Linked/b.md", "Linked/deep/c.md", "file.md", "other.md"], ["Linked", "file.md"]);
		await index.refresh();
		expect(index.known).toEqual(["Linked/", "file.md"]);
		expect(index.skipped("Linked/b.md")).toBe(true);
		expect(index.skipped("Linked/deep/c.md")).toBe(true);
		expect(index.skipped("file.md")).toBe(true);
		expect(index.skipped("Notes/a.md")).toBe(false);
		expect(index.skipped("other.md")).toBe(false);
		// A folder whose name only starts the same is another folder.
		expect(index.skipped("Linked notes/a.md")).toBe(false);
	});

	test("nothing below a linked folder is looked at", async () => {
		const { vault: fake, index } = vault(["Linked/deep/c.md", "Linked/d.md"], ["Linked", "Linked/deep", "Linked/d.md"]);
		await index.refresh();
		expect(index.known).toEqual(["Linked/"]);
		expect([...fake.looked.keys()]).toEqual(["Linked"]);
	});

	test("without a way to look there are no links", async () => {
		const index = new LinkIndex(null);
		await index.refresh();
		await index.recheck();
		expect(index.available).toBe(false);
		expect(await index.check("Linked/a.md")).toBe(false);
		expect(await index.probe("Linked", "folder")).toBe(false);
		expect(index.skipped("Linked/a.md")).toBe(false);
	});
});

describe("links that come and go", () => {
	test("a folder swapped for a link is found before the next sync", async () => {
		const { vault: fake, index } = vault(["Notes/a.md", "Notes/b.md"]);
		await index.refresh();
		expect(index.takeChanges()).toEqual({ found: [], freed: [] });

		fake.links.add("Notes");
		index.touched();
		await index.recheck();
		expect(index.skipped("Notes/a.md")).toBe(true);
		expect(index.takeChanges()).toEqual({ found: ["Notes/"], freed: [] });
		// Told once.
		expect(index.takeChanges()).toEqual({ found: [], freed: [] });
	});

	test("the folders are not looked through again while nothing was created or removed", async () => {
		const { vault: fake, index } = vault(["Notes/a.md", "Other/b.md"], ["Other"]);
		await index.refresh();
		const before = fake.looks();
		await index.recheck();
		// Only the link that is known is looked at again.
		expect(fake.looks() - before).toBe(1);
	});

	test("a swap that was not noticed is found when the path is asked about", async () => {
		const { vault: fake, index } = vault(["Notes/deep/a.md"]);
		await index.refresh();
		fake.links.add("Notes/deep");
		await index.recheck();
		expect(index.skipped("Notes/deep/a.md")).toBe(false);

		expect(await index.check("Notes/deep/a.md")).toBe(true);
		expect(index.skipped("Notes/deep/a.md")).toBe(true);
		expect(index.takeChanges()).toEqual({ found: ["Notes/deep/"], freed: [] });
	});

	test("a file swapped for a link is found when it is asked about", async () => {
		const { vault: fake, index } = vault(["Notes/a.md"]);
		await index.refresh();
		fake.links.add("Notes/a.md");
		expect(await index.check("Notes/a.md")).toBe(true);
		expect(index.takeChanges()).toEqual({ found: ["Notes/a.md"], freed: [] });
	});

	test("a link swapped back for a folder is synced again", async () => {
		const { vault: fake, index } = vault(["Linked/a.md", "file.md"], ["Linked", "file.md"]);
		await index.refresh();
		index.takeChanges();

		fake.links.clear();
		await index.recheck();
		expect(index.skipped("Linked/a.md")).toBe(false);
		expect(index.skipped("file.md")).toBe(false);
		expect(index.takeChanges()).toEqual({ found: [], freed: ["Linked/", "file.md"] });
	});

	test("asking about a path forgets a link above it that is gone", async () => {
		const { vault: fake, index } = vault(["Linked/a.md"], ["Linked"]);
		await index.refresh();
		index.takeChanges();
		fake.links.clear();
		expect(await index.check("Linked/a.md")).toBe(false);
		expect(index.skipped("Linked/a.md")).toBe(false);
		expect(index.takeChanges()).toEqual({ found: [], freed: ["Linked/"] });
	});

	test("a link that came and went between two looks did neither", async () => {
		const { vault: fake, index } = vault(["Notes/a.md"]);
		await index.refresh();
		fake.links.add("Notes");
		await index.check("Notes/a.md");
		fake.links.clear();
		await index.check("Notes/a.md");
		expect(index.takeChanges()).toEqual({ found: [], freed: [] });
	});

	test("a folder linked above a known link takes it in", async () => {
		const { vault: fake, index } = vault(["Outer/inner/a.md", "Outer/file.md"], ["Outer/inner", "Outer/file.md"]);
		await index.refresh();
		index.takeChanges();
		fake.links.add("Outer");
		index.touched();
		await index.recheck();
		expect(index.known).toEqual(["Outer/"]);
		// What was in the smaller links is not synced again: it is in the larger one now.
		expect(index.takeChanges()).toEqual({ found: ["Outer/"], freed: [] });
	});
});

describe("links from the last time the app was open", () => {
	test("what came and went while the app was closed is told at the first look", async () => {
		const { index } = vault(["Old/a.md", "New/b.md", "Same/c.md"], ["New", "Same"]);
		index.seed(["Old/", "Same/", "gone.md"]);
		expect(index.skipped("Old/a.md")).toBe(true);
		await index.refresh();
		expect(index.known).toEqual(["New/", "Same/"]);
		expect(index.takeChanges()).toEqual({ found: ["New/"], freed: ["Old/", "gone.md"] });
	});
});

describe("the settings folder", () => {
	test("a link in it is found by looking at it, and stays known", async () => {
		const { vault: fake, index } = vault(["Notes/a.md"], [".obsidian/plugins/mine"]);
		expect(await index.probe(".obsidian/plugins/mine", "folder")).toBe(true);
		expect(await index.probe(".obsidian/plugins/mine/data.json", "file")).toBe(true);
		expect(await index.probe(".obsidian/plugins/other", "folder")).toBe(false);
		// Obsidian does not list the settings folder, so a look at the notes leaves it alone.
		await index.refresh();
		expect(index.known).toEqual([".obsidian/plugins/mine/"]);

		fake.links.clear();
		await index.recheck();
		expect(index.known).toEqual([]);
	});

	test("a link that points at a file now is no longer taken for a folder", async () => {
		const { index } = vault([], [".obsidian/snippets/x.css"]);
		await index.probe(".obsidian/snippets/x.css", "folder");
		await index.probe(".obsidian/snippets/x.css", "file");
		expect(index.known).toEqual([".obsidian/snippets/x.css"]);
	});
});

describe("names", () => {
	test("a folder is shown without its slash, and holds what is below it", () => {
		expect(linkName("Linked/")).toBe("Linked");
		expect(linkName("file.md")).toBe("file.md");
		expect(inLink("Linked/", "Linked/deep/a.md")).toBe(true);
		expect(inLink("Linked/", "Linked notes/a.md")).toBe(false);
		expect(inLink("file.md", "file.md")).toBe(true);
		expect(inLink("file.md", "file.md.bak")).toBe(false);
	});
});
