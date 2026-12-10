import { defineConfig } from "vitest/config"

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		include: ["./src/test/*.test.ts", "./src/test/projector/*.test.ts"],
		exclude: ["./src/test/*.test.types.ts", "./src/test/projector/*.test.types.ts"],
		fileParallelism: false,
	},
})
