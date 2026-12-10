import { defineConfig } from "tsup"

export default defineConfig({
	entry: ["src/index.ts"],
	format: ["esm", "cjs"],
	dts: {
		compilerOptions: {
			incremental: false,
		},
	},
	splitting: false,
	clean: true,
	sourcemap: true,
	tsconfig: "tsconfig.json",
})
