// Copies the encryption test vectors from a checkout of the server repository
// and notes which commit they came from.
//
//   node scripts/sync-spec.mjs [path to obsidian-dockersync-server]

import { execFileSync } from "node:child_process";
import { copyFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const server = resolve(process.argv[2] ?? "../obsidian-dockersync-server");
copyFileSync(join(server, "spec/vectors/v1.json"), "spec/vectors/v1.json");

const commit = execFileSync("git", ["-C", server, "log", "-1", "--format=%H", "--", "spec/vectors"], {
	encoding: "utf8",
}).trim();
writeFileSync("spec/SOURCE", `https://github.com/ReyArlena/obsidian-dockersync-server\n${commit}\n`);
console.log(`Copied the vectors of ${commit}.`);
