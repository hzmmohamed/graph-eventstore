import { execFileSync } from "node:child_process"
const sizes = process.argv.slice(2).map(Number)
const tsgo = process.env.TSGO ?? new URL("../../../../node_modules/.bin/tsgo", import.meta.url).pathname
const measure = (n, name) => {
	const runs = [1, 2, 3].map(() => {
		let text
		try {
			text = execFileSync(tsgo, ["--noEmit", "--extendedDiagnostics", "--singleThreaded", "-p", new URL(`./out${n}/tsconfig.${name}.json`, import.meta.url).pathname], { encoding: "utf8" })
		} catch (error) {
			return { failed: String(error.stdout).split("\n").filter((l) => l.includes("error")).slice(0, 3).join(" | ") }
		}
		const num = (label) => Number(new RegExp(`${label}:\\s+([\\d.]+)`).exec(text)?.[1])
		return { inst: num("Instantiations"), check: num("Check time"), mem: num("Memory used") }
	})
	if (runs.some((r) => r.failed)) return runs.find((r) => r.failed)
	runs.sort((a, b) => a.check - b.check)
	return runs[1]
}
for (const n of sizes) {
	execFileSync("node", [new URL("./gen.mjs", import.meta.url).pathname, String(n)])
	for (const name of ["floor", "today-events", "next-events", "today-model", "mixed-model", "written-model", "next-model"]) {
		const r = measure(n, name)
		console.log(n, name.padEnd(14), r.failed ? `FAILED ${r.failed}` : `${(r.inst / 1000).toFixed(0)}k inst  ${r.check.toFixed(2)}s check  ${Math.round(r.mem / 1024)}MB`)
	}
}
