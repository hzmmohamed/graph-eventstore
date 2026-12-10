import { defineConfig, type Options } from "tsup"

export default defineConfig((options: Options) => ({
	entry: [
		"./src/index.ts",
		"./src/memory.ts",
		"./src/sqlite.ts",
		"./src/postgres.ts",
		"./src/kv.ts",
		"./src/display-alias.ts",
		"./src/projector.ts",
		"./src/projector/testing.ts",
	],
	clean: true,
	dts: true,
	splitting: false,
	sourcemap: true,
	format: ["cjs", "esm"],
	...options,
}))
