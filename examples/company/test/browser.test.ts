// Does the demo's runtime work in a browser? The day (`src/Day.ts`) on the memory store and `Verify.model`
// (`src/Checks.ts`), bundled by Vite for the browser, run in a sandbox holding only what a browser tab has: no
// `process`, `require`, `Buffer` or Node built-in. A Node built-in in the bundle fails the build or the run.
import { createContext, runInContext } from "node:vm"
import { webcrypto } from "node:crypto"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { build } from "vite"
import { expect, it } from "vitest"

const entry = join(dirname(fileURLToPath(import.meta.url)), "browser", "entry.ts")

it("the day and Verify run from a browser bundle, without Node", async () => {
	const warnings: Array<string> = []
	const output = await build({
		configFile: false,
		logLevel: "silent",
		build: {
			write: false,
			minify: false,
			lib: { entry, formats: ["iife"], name: "demo", fileName: "demo" },
			rollupOptions: { onwarn: (warning) => void warnings.push(warning.message) },
		},
		resolve: { conditions: ["browser", "module", "import", "default"] },
	})
	const chunks = (Array.isArray(output) ? output : [output]).flatMap((o) => ("output" in o ? o.output : []))
	const code = chunks.flatMap((chunk) => (chunk.type === "chunk" ? [chunk.code] : [])).join("\n")
	// Vite stubs a Node built-in with an empty module. Two lazy `import("node:fs/promises")` reach the bundle, and
	// neither runs here: Verify's rule lock file (`lock:`, not used) and the domain map's baseline
	// (`DomainMap.expect`). Any other use of a built-in, or an eager one, fails.
	const lines = code.split("\n")
	const stubs = lines.flatMap((line, i) =>
		line.includes("// __vite-browser-external") ? [/var (\w+) =/.exec(lines[i + 1] ?? "")?.[1] ?? "?"] : []
	)
	const stubbed = lines.filter((line) => stubs.some((stub) => line.includes(`${stub}()`)))
	expect(stubbed).toHaveLength(2)
	for (const line of stubbed) expect(line).toMatch(/const fs = (await|yield\* promise\(\(\) =>) Promise\.resolve\(\)\.then/)
	expect(warnings.filter((w) => !/externalized for browser compatibility/.test(w) && /node:/.test(w))).toEqual([])

	const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("no report after 60 s")), 60_000)
		// What a browser tab offers the bundle; nothing Node-only.
		const browser = {
			console,
			setTimeout,
			clearTimeout,
			setInterval,
			clearInterval,
			queueMicrotask,
			structuredClone,
			TextEncoder,
			TextDecoder,
			URL,
			URLSearchParams,
			AbortController,
			AbortSignal,
			Event,
			EventTarget,
			performance,
			crypto: webcrypto,
			report: (value: Record<string, unknown>) => {
				clearTimeout(timer)
				resolve(value)
			},
		}
		// A tab's global object is also `window` and `self`.
		const context = createContext(browser)
		Object.assign(context, { window: context, self: context })
		runInContext(code, context, { filename: "demo.iife.js" })
	})

	expect(result).toEqual({ appended: 12, holds: true, brokenUnderMerge: ["OneOpenCasePerScan"] })
}, 120_000)
