import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

// graph-eventstore-testing is read from its source, and it loads the core from source too (as the store
// packages' tests do). So the examples load the core from source as well: one copy of every core module, so a
// service tag is the same object in the model, the store and `Verify`. `tsconfig.json`'s `paths` say the same.
const core = (path: string) => fileURLToPath(new URL(`../../packages/graph-eventstore/src/${path}`, import.meta.url))

export default defineConfig({
	resolve: {
		dedupe: ["vitest", "@effect/vitest", "effect"],
		alias: [
			{ find: /^graph-eventstore$/, replacement: core("index.ts") },
			{ find: /^graph-eventstore\/internal$/, replacement: core("internal/index.ts") },
			{ find: /^graph-eventstore\/memory$/, replacement: core("memory.ts") },
		],
	},
	test: {
		environment: "node",
		include: ["./alchemy/*.test.ts", "./graph-eventstore/*.test.ts"],
	},
})
