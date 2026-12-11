import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"
import type { Reporter } from "vitest/node"

// Without GES_PG_URL the Postgres suites skip (src/test/harness.ts); this reporter lists the files that skipped,
// after the summary.
const skippedFiles: Reporter = {
	onTestRunEnd(testModules) {
		const skipped = testModules.filter((m) => m.state() === "skipped")
		if (skipped.length === 0) return
		const reason = process.env["GES_PG_URL"] ? "" : " (GES_PG_URL is not set)"
		console.log(`\n Skipped files${reason}:`)
		for (const m of skipped) console.log(`   ↓ ${m.relativeModuleId}`)
	},
}

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url))

// The tests load the core, the Postgres store and graph-eventstore-testing from their source: one copy of every
// module, so an error class or a service tag is the same object in the package and the test.
export default defineConfig({
	resolve: {
		dedupe: ["vitest", "@effect/vitest", "effect"],
		alias: [
			{ find: /^graph-eventstore$/, replacement: source("../graph-eventstore/src/index.ts") },
			{ find: /^graph-eventstore\/internal$/, replacement: source("../graph-eventstore/src/internal/index.ts") },
			{ find: /^graph-eventstore\/memory$/, replacement: source("../graph-eventstore/src/memory.ts") },
			{ find: /^graph-eventstore-api$/, replacement: source("../graph-eventstore-api/src/index.ts") },
			{ find: /^graph-eventstore-postgres$/, replacement: source("../graph-eventstore-postgres/src/index.ts") },
			{ find: /^graph-eventstore-testing$/, replacement: source("../graph-eventstore-testing/src/index.ts") },
			{ find: /^graph-eventstore-testing\/laws$/, replacement: source("../graph-eventstore-testing/src/laws/index.ts") },
		],
	},
	test: {
		environment: "node",
		include: ["./src/test/*.test.ts"],
		fileParallelism: false,
		reporters: ["default", skippedFiles],
	},
})
