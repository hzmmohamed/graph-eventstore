import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"
import type { Reporter } from "vitest/node"

// Without GES_PG_URL the Postgres suites skip (src/test/postgresFixtures.ts in graph-eventstore-postgres);
// this reporter lists the files that skipped, after the summary.
const skippedFiles: Reporter = {
	onTestRunEnd(testModules) {
		const skipped = testModules.filter((m) => m.state() === "skipped")
		if (skipped.length === 0) return
		const reason = process.env["GES_PG_URL"] ? "" : " (GES_PG_URL is not set)"
		console.log(`\n Skipped files${reason}:`)
		for (const m of skipped) console.log(`   ↓ ${m.relativeModuleId}`)
	},
}

// The tests load the core and graph-eventstore-testing (the conformance suite, the differential test, the laws)
// from their source, like the core's test fixtures they import by relative path (`../graph-eventstore/src/test/`):
// one copy of every core module, so a class or a service tag is the same object in the store and the test.
export default defineConfig({
	resolve: {
		// The core's test files import these from its own node_modules, where pnpm may link another peer
		// variant (one vitest runner per run, one effect).
		dedupe: ["vitest", "@effect/vitest", "effect"],
		alias: [
			{ find: /^graph-eventstore$/, replacement: fileURLToPath(new URL("../graph-eventstore/src/index.ts", import.meta.url)) },
			{ find: /^graph-eventstore\/internal$/, replacement: fileURLToPath(new URL("../graph-eventstore/src/internal/index.ts", import.meta.url)) },
			{ find: /^graph-eventstore\/memory$/, replacement: fileURLToPath(new URL("../graph-eventstore/src/memory.ts", import.meta.url)) },
			{ find: /^graph-eventstore-testing$/, replacement: fileURLToPath(new URL("../graph-eventstore-testing/src/index.ts", import.meta.url)) },
			{ find: /^graph-eventstore-testing\/laws$/, replacement: fileURLToPath(new URL("../graph-eventstore-testing/src/laws/index.ts", import.meta.url)) },
			{ find: /^graph-eventstore-sqlite$/, replacement: fileURLToPath(new URL("../graph-eventstore-sqlite/src/index.ts", import.meta.url)) },
		],
	},
	test: {
		globals: true,
		environment: "node",
		include: ["./src/test/*.test.ts", "./src/test/projector/*.test.ts"],
		exclude: ["./src/test/*.test.types.ts", "./src/test/projector/*.test.types.ts"],
		fileParallelism: false,
		reporters: ["default", skippedFiles],
	},
})
