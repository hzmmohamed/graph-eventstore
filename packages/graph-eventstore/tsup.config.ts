import { defineConfig, type Options } from "tsup"

export default defineConfig((options: Options) => ({
	entry: [
		"./src/index.ts",
		"./src/memory.ts",
		// The store kit of graph-eventstore-postgres and -sqlite (T44a); not public API.
		"./src/internal/index.ts",
	],
	clean: true,
	dts: true,
	// One copy of each shared module across the entry points, in both formats,
	// so a class (an error, a service tag) is the same object whichever entry
	// it is imported from (T43). `treeshake` hands the CommonJS chunks to
	// rollup: tsup's own CJS splitting runs sucrase, which rewrites `??` around a
	// `yield*` into an arrow function (a syntax error in a generator).
	splitting: true,
	treeshake: true,
	sourcemap: true,
	format: ["cjs", "esm"],
	...options,
}))
