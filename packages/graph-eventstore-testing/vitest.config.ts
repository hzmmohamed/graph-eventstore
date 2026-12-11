import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

// The tests load the core from its source, as the store packages' tests do: one copy of every core module,
// so a class or a service tag is the same object in the suite, the store and the test. The modules the core's
// entries do not export reach the suite through `src/internal/coreSource.ts`, by relative path.
export default defineConfig({
	resolve: {
		dedupe: ["vitest", "@effect/vitest", "effect"],
		alias: [
			{ find: /^graph-eventstore$/, replacement: fileURLToPath(new URL("../graph-eventstore/src/index.ts", import.meta.url)) },
			{ find: /^graph-eventstore\/internal$/, replacement: fileURLToPath(new URL("../graph-eventstore/src/internal/index.ts", import.meta.url)) },
			{ find: /^graph-eventstore\/memory$/, replacement: fileURLToPath(new URL("../graph-eventstore/src/memory.ts", import.meta.url)) },
		],
	},
	test: {
		globals: true,
		environment: "node",
		include: ["./src/test/*.test.ts", "./src/laws/*.test.ts"],
		fileParallelism: false,
	},
})
