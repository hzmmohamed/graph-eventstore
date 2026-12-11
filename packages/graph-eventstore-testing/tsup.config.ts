import { defineConfig, type Options } from "tsup"

// `graph-eventstore`, `effect`, `vitest`, `@effect/vitest` and `fast-check` stay external: the suite runs on
// the application's own copy of the core (one class per error and service tag). tsconfig.build.json resolves
// `graph-eventstore` to the core's built types. Splitting shares the modules `.` and `./laws` both use.
export default defineConfig((options: Options) => ({
	entry: { index: "./src/index.ts", "laws/index": "./src/laws/index.ts" },
	tsconfig: "tsconfig.build.json",
	clean: true,
	dts: true,
	splitting: true,
	treeshake: true,
	sourcemap: true,
	format: ["cjs", "esm"],
	...options,
}))
