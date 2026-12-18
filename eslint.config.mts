import obsidianmd from "eslint-plugin-obsidianmd";
import globals from "globals";
import { defineConfig, globalIgnores } from "eslint/config";

export default defineConfig(
	{
		languageOptions: {
			globals: { ...globals.browser },
			parserOptions: {
				projectService: { allowDefaultProject: ["eslint.config.mts", "manifest.json"] },
				tsconfigRootDir: import.meta.dirname,
				extraFileExtensions: [".json"],
			},
		},
	},
	...obsidianmd.configs.recommended,
	{
		// Tests run in Bun, not in Obsidian. Bun's typings give `expect().rejects` no
		// promise to wait for, but the check only runs if it is awaited.
		files: ["tests/**"],
		rules: { "no-restricted-globals": "off", "obsidianmd/prefer-window-timers": "off", "@typescript-eslint/await-thenable": "off" },
	},
	globalIgnores(["node_modules", "main.js", "esbuild.config.mjs", "version-bump.mjs", "scripts", "versions.json", "spec"]),
);
