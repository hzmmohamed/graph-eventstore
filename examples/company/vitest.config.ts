import { defineConfig } from "vitest/config"

export default defineConfig({
	test: {
		environment: "node",
		include: ["./test/*.test.ts"],
		// One `alchemy dev` at a time: it binds the Worker's port.
		fileParallelism: false,
	},
})
