import { defineConfig, type Options } from "tsup"

// `graph-eventstore` stays external: the store loads the core's own modules (one class per error and
// service tag whichever package imports it). tsconfig.build.json resolves it to the core's built types.
export default defineConfig((options: Options) => ({
	entry: ["./src/index.ts"],
	tsconfig: "tsconfig.build.json",
	clean: true,
	dts: true,
	splitting: false,
	sourcemap: true,
	format: ["cjs", "esm"],
	...options,
}))
