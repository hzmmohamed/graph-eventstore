import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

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
		],
	},
	test: {
		globals: true,
		environment: "node",
		include: ["./src/test/*.test.ts", "./src/test/projector/*.test.ts"],
		exclude: ["./src/test/*.test.types.ts", "./src/test/projector/*.test.types.ts"],
	},
})
