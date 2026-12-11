import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

const src = (path: string) => fileURLToPath(new URL(path, import.meta.url))

// The Worker's Postgres test (L05a) runs the conformance suite of `graph-eventstore-testing`, as the store packages
// do: the core, the Postgres store and the suite load from source, one
// copy of every module, so a class or a service tag is the same object in the store and the test. Without
// GES_PG_URL that suite skips.
export default defineConfig({
	resolve: {
		// The core's test files import these from its own node_modules, where pnpm may link another peer variant.
		dedupe: ["vitest", "@effect/vitest", "effect"],
		alias: [
			{ find: /^graph-eventstore$/, replacement: src("../graph-eventstore/src/index.ts") },
			{ find: /^graph-eventstore\/internal$/, replacement: src("../graph-eventstore/src/internal/index.ts") },
			{ find: /^graph-eventstore\/memory$/, replacement: src("../graph-eventstore/src/memory.ts") },
			{ find: /^graph-eventstore-postgres$/, replacement: src("../graph-eventstore-postgres/src/index.ts") },
			{ find: /^graph-eventstore-testing$/, replacement: src("../graph-eventstore-testing/src/index.ts") },
		],
	},
	test: {
		environment: "node",
		include: ["./src/test/*.test.ts"],
		fileParallelism: false,
	},
})
