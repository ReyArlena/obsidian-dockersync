import { expect, test } from "bun:test";

import { previewFirstSync } from "../src/app/preview";
import { VaultKeys } from "../src/crypto/format";
import { pair } from "./support/devices";
import { MemoryFs } from "./support/memory";

test("the first sync is described before anything is changed", async () => {
	const { world, a } = await pair({
		"same.md": "same on both\n",
		"differs.md": "server version\n",
		"only server.md": "one\n",
		"Private/secret.md": "not for this device\n",
		"empty here.md": "has text on the server\n",
		"empty there.md": "",
	});
	world.server.pageSize = 2;
	const keys = await VaultKeys.from(new Uint8Array(32).map((_, i) => i * 3 + 1));

	const fs = new MemoryFs(world.clock);
	fs.put("same.md", "same on both\n");
	fs.put("Differs.md", "device version\n");
	fs.put("only device.md", "two\n");
	fs.put("empty here.md", "");
	fs.put("empty there.md", "has text on the device\n");
	fs.put(".trash/old.md", "skipped\n");
	const before = fs.snapshot();
	const uploads = world.server.uploads;

	const excluded = (path: string): boolean => path.startsWith("Private/") || path.startsWith(".trash/");
	const preview = await previewFirstSync(fs, world.server.remote(9), keys, excluded);
	// Upload: the new note and the one that is empty on the server.
	// Download: the note only the server has and the one that is empty here.
	expect(preview).toEqual({ upload: 2, download: 2, same: 1, conflicts: ["Differs.md"] });

	// Looking changes nothing.
	expect(fs.snapshot()).toEqual(before);
	expect(world.server.uploads).toBe(uploads);
	expect(a.fs.text("differs.md")).toBe("server version\n");
});
