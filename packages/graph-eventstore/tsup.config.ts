import { defineConfig, type Options } from "tsup"

export default defineConfig((options: Options) => ({
	entry: [
		"./src/index.ts",
		"./src/memory.ts",
		"./src/sqlite.ts",
		"./src/postgres.ts",
	],
	clean: true,
	dts: true,
	// One copy of each shared module across the entry points, in both formats,
	// so a class (an error, a service tag) is the same object whichever entry
	// it is imported from (T43).
	splitting: true,
	sourcemap: true,
	format: ["cjs", "esm"],
	...options,
}))
