import { defineConfig, type Options } from "tsup"

// `alchemy`, `effect` and `graph-eventstore` are peers, so tsup leaves them external.
export default defineConfig((options: Options) => ({
	entry: ["./src/index.ts", "./src/Cloudflare.ts", "./src/Testing.ts"],
	tsconfig: "tsconfig.build.json",
	clean: true,
	dts: true,
	splitting: false,
	sourcemap: true,
	format: ["cjs", "esm"],
	...options,
}))
