import esbuild from "esbuild";
import process from "process";
import { copyFileSync, existsSync, mkdirSync, rmSync, watchFile, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { delimiter, join } from "node:path";

const banner = `/*
This file is generated. The source is at https://github.com/ReyArlena/obsidian-dockersync
*/
`;

const prod = process.argv[2] === "production";

// Test vaults that get a copy of every build, from DOCKERSYNC_DEV_VAULTS in the environment or in a
// .env file here. Each vault keeps its own plugin folder that way, with its own settings. The empty
// .hotreload file makes the Hot Reload plugin load the new build.
try {
	process.loadEnvFile();
} catch {
	// No .env file.
}
const devVaults = (process.env.DOCKERSYNC_DEV_VAULTS ?? "").split(delimiter).filter(Boolean);
const shipped = ["main.js", "manifest.json", "styles.css"];

function copyToVaults() {
	for (const vault of devVaults) {
		const folder = join(vault, ".obsidian", "plugins", "dockersync");
		mkdirSync(folder, { recursive: true });
		for (const file of shipped) {
			// Removed first: a link left from an older setup would be written through.
			rmSync(join(folder, file), { force: true });
			copyFileSync(file, join(folder, file));
		}
		if (!existsSync(join(folder, ".hotreload"))) writeFileSync(join(folder, ".hotreload"), "");
	}
	if (devVaults.length > 0) console.log(`copied to ${devVaults.length} test vault(s)`);
}

const copyAfterBuild = {
	name: "copy-to-vaults",
	setup(build) {
		build.onEnd((result) => {
			if (result.errors.length === 0) copyToVaults();
		});
	},
};

const context = await esbuild.context({
	banner: { js: banner },
	entryPoints: ["src/main.ts"],
	bundle: true,
	external: [
		"obsidian",
		"electron",
		"@codemirror/autocomplete",
		"@codemirror/collab",
		"@codemirror/commands",
		"@codemirror/language",
		"@codemirror/lint",
		"@codemirror/search",
		"@codemirror/state",
		"@codemirror/view",
		"@lezer/common",
		"@lezer/highlight",
		"@lezer/lr",
		...builtinModules,
	],
	format: "cjs",
	target: "es2020",
	logLevel: "info",
	sourcemap: prod ? false : "inline",
	treeShaking: true,
	outfile: "main.js",
	minify: prod,
	plugins: [copyAfterBuild],
});

if (prod) {
	await context.rebuild();
	process.exit(0);
} else {
	await context.watch();
	// esbuild only watches what main.js is built from.
	if (devVaults.length > 0) {
		for (const file of ["manifest.json", "styles.css"]) watchFile(file, { interval: 500 }, copyToVaults);
	}
}
