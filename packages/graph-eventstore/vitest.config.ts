import { defineConfig } from "vitest/config"
import type { Reporter } from "vitest/node"

// Without GES_PG_URL the Postgres suites skip (src/test/postgresFixtures.ts);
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

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		include: ["./src/test/*.test.ts", "./src/test/projector/*.test.ts", "./src/laws/*.test.ts", "./test-vectors/*.test.ts"],
		exclude: ["./src/test/*.test.types.ts", "./src/test/projector/*.test.types.ts"],
		fileParallelism: false,
		reporters: ["default", skippedFiles],
	},
})
