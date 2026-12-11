// Runs the type-cost benchmark: generates every fixture (gen.mjs), checks each scope with
// `tsgo --extendedDiagnostics --singleThreaded` three times, keeps the median, and writes results.json and
// the generated tables of RESULTS.md (between the `results:begin` and `results:end` markers).
//
//   node bench/types/run.mjs            # everything (about 20 minutes on 20 cores)
//   node bench/types/run.mjs --quick    # one run per case, 100 and 300 events only (a smoke test)
//   node bench/types/run.mjs --render   # rewrite RESULTS.md's tables from results.json
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { cpus, totalmem } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { generate } from "./gen.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = join(HERE, "../..")
const OUT = join(HERE, "out")
const TSGO = join(PKG, "../../node_modules/.bin/tsgo")
const QUICK = process.argv.includes("--quick")
const RUNS = QUICK ? 1 : 3
const SIZES = QUICK ? [[100, 5], [300, 10]] : [[100, 5], [300, 10], [600, 10]]
const STYLES = ["chained", "literal", "classes"]
const FORMS = ["one", "modules"]
const FLAGS = ["--ignoreConfig", "--strict", "--skipLibCheck", "--module", "NodeNext", "--moduleResolution", "NodeNext",
	"--target", "ES2022", "--lib", "ES2022,DOM,DOM.Iterable", "--types", "node", "--moduleDetection", "force",
	"--singleThreaded", "--extendedDiagnostics"]

const tsgo = (files, extra = ["--noEmit"]) => {
	let text
	let ok = true
	try {
		text = execFileSync(TSGO, [...FLAGS, ...extra, ...files], { cwd: PKG, encoding: "utf8", maxBuffer: 1 << 26 })
	} catch (e) {
		text = String(e.stdout)
		ok = false
	}
	const num = (k) => Number((text.match(new RegExp(`^${k}:\\s+([\\d.]+)`, "m")) ?? [])[1])
	const errors = text.split("\n").filter((l) => l.includes("error TS"))
	return { ok, errors, check: num("Check time"), emit: num("Emit time"), total: num("Total time"),
		inst: num("Instantiations"), types: num("Types"), mem: Math.round(num("Memory used") / 1024) }
}
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const measure = (files, extra) => {
	const runs = Array.from({ length: RUNS }, () => tsgo(files, extra))
	const r = runs[0]
	if (!r.ok) console.error(`  ! ${files.join(" ")}: ${r.errors.length} errors\n    ${r.errors.slice(0, 3).join("\n    ")}`)
	return { ...r, check: median(runs.map((x) => x.check)), emit: median(runs.map((x) => x.emit)), total: median(runs.map((x) => x.total)), mem: median(runs.map((x) => x.mem)) }
}
const fixture = (style, form, N, D, features = []) => {
	const name = `${style}-${form}-${N}${features.length ? "-" + features.join("+") : ""}`
	const dir = join(OUT, name)
	const info = generate({ style, form, N, D, out: dir, features })
	const f = (x) => join("bench/types/out", name, x)
	return { name, dir, info, f, last: info.lastDomain }
}

const RENDER = process.argv.includes("--render")
let results
if (RENDER) results = JSON.parse(readFileSync(join(HERE, "results.json"), "utf8"))
else {
results = { machine: `${cpus()[0].model}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB`, tsgo: execFileSync(TSGO, ["--version"], { encoding: "utf8" }).trim(), runs: RUNS, styles: [], features: [], emit: [], extras: [], probes: [] }
rmSync(OUT, { recursive: true, force: true })
mkdirSync(OUT, { recursive: true })
const t0 = Date.now()
const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${s}`)

// 0. The floor: a file that only imports the library and effect.
writeFileSync(join(OUT, "floor.ts"), `import { EventRegistry } from "../../../src/EventRegistry.js"\nimport { CommandRegistry } from "../../../src/CommandRegistry.js"\nexport const r = new CommandRegistry(new EventRegistry())\n`)
results.floor = measure(["bench/types/out/floor.ts"])
log(`floor ${results.floor.check}s`)

// 1. Probes: the prototypes reject what they should (each `@ts-expect-error` must be used) and accept the rest.
for (const style of STYLES)
	for (const form of FORMS) {
		const fx = fixture(style, form, 100, 5, ["probe"])
		const r = tsgo([fx.f("probe.ts")])
		results.probes.push({ style, form, ok: r.ok, errors: r.errors })
		log(`probe ${style}/${form}: ${r.ok ? "ok" : r.errors.join("; ")}`)
	}

// 2. Styles × forms × sizes: whole program, last domain only, events only (and modules without the merge).
for (const [N, D] of SIZES)
	for (const style of STYLES)
		for (const form of FORMS) {
			const fx = fixture(style, form, N, D)
			const eventsLast = form === "one" ? "events.ts" : `events${fx.last}.ts`
			const row = { style, form, N, D, info: fx.info }
			row.whole = measure([fx.f("all.ts"), fx.f("consumer.ts")])
			row.domain = measure([fx.f(`commands${fx.last}.ts`)])
			row.events = measure([fx.f("events.ts")])
			row.eventsLast = form === "one" ? row.events : measure([fx.f(eventsLast)])
			if (form === "modules") row.modulesOnly = measure([fx.f("modulesonly.ts")])
			results.styles.push(row)
			log(`${style}/${form}/${N}: whole ${row.whole.check}s, domain ${row.domain.check}s`)
		}

// 3. Features and API shapes at 300 events: the last domain's command file with and without one use per command.
const FEATURES = ["leaf5", "relation", "pathref", "ghosts", "foldkit", "curried", "kit", "free", "store"]
for (const style of STYLES)
	for (const form of FORMS) {
		const base = results.styles.find((r) => r.style === style && r.form === form && r.N === 300)
		for (const feature of FEATURES) {
			const fx = fixture(style, form, 300, 10, [feature])
			const uses = readFileSync(join(fx.dir, "feature.ts"), "utf8").split("\n").filter((l) => l.startsWith("export const")).length
			const m = measure([fx.f(`commands${fx.last}.ts`), fx.f("feature.ts")])
			results.features.push({ style, form, feature, uses, m, base: base.domain, eventsLast: base.eventsLast })
			log(`feature ${style}/${form}/${feature}: ${m.check}s (${uses} uses)`)
		}
		// Revisions: the same model without them.
		const fx = fixture(style, form, 300, 10, ["norev"])
		results.extras.push({ what: "norev", style, form, whole: measure([fx.f("all.ts"), fx.f("consumer.ts")]), domain: measure([fx.f(`commands${fx.last}.ts`)]), base })
	}

// 4. Declaration emit at 300 events: one module's events file and the merged registry (one registry: events.ts).
const DTS = join(OUT, "dts")
for (const style of STYLES)
	for (const form of FORMS) {
		const fx = fixture(style, form, 300, 10)
		const targets = form === "one" ? [["registry", "events.ts"]] : [["one module", `events${fx.last}.ts`], ["merged", "events.ts"]]
		// The class style's registry type points at its classes: their declarations are the comparable size.
		if (style === "classes") targets.push(form === "one" ? ["classes", "classes.ts"] : ["one module's classes", `classes${fx.last}.ts`])
		for (const [what, file] of targets) {
			rmSync(DTS, { recursive: true, force: true })
			const m = measure([fx.f(file)], ["--declaration", "--emitDeclarationOnly", "--outDir", DTS])
			let bytes = 0
			try {
				bytes = statSync(join(DTS, "bench/types/out", fx.name, file.replace(/\.ts$/, ".d.ts"))).size
			} catch {
				bytes = NaN
			}
			results.emit.push({ style, form, what, m, bytes })
			log(`emit ${style}/${form}/${what}: ${m.emit}s, ${bytes} bytes`)
		}
	}

// 5. A domain graph with cycles, resolved by seam modules; the parametrised module of §3.3.
for (const style of STYLES)
	for (const form of FORMS) {
		const base = results.styles.find((r) => r.style === style && r.form === form && r.N === 300)
		const fx = fixture(style, form, 300, 10, ["seam"])
		results.extras.push({ what: "seam", style, form, whole: measure([fx.f("all.ts"), fx.f("consumer.ts")]), events: measure([fx.f("events.ts")]), base })
		log(`seam ${style}/${form}`)
	}
{
	const base = results.styles.find((r) => r.style === "chained" && r.form === "modules" && r.N === 300)
	const fx = fixture("chained", "modules", 300, 10, ["param"])
	results.extras.push({ what: "param", style: "chained", form: "modules", whole: measure([fx.f("all.ts"), fx.f("consumer.ts")]), events: measure([fx.f("events.ts")]), comments: measure([fx.f("comments.ts")]), sketch: tsgo([fx.f("sketch.ts")]), base })
	log("param")
}
rmSync(DTS, { recursive: true, force: true })
writeFileSync(join(HERE, "results.json"), JSON.stringify(results, null, "\t") + "\n")
log("wrote results.json")

}
// ---- RESULTS.md tables ---------------------------------------------------------------------------------
const s = (x) => (Number.isFinite(x) ? x.toFixed(2) : "—")
const k = (x) => (Number.isFinite(x) ? Math.round(x / 1000).toLocaleString("en-US") + "k" : "—")
const ratio = (a, b) => (b > 0 ? (a / b).toFixed(2) + "×" : "—")
const md = []
const RUNS_ = results.runs
const flag = (m) => (m.ok ? "" : ` (**${m.errors.map((e) => e.match(/error (TS\d+)/)?.[1]).join(", ")}**)`)
md.push(`Machine: ${results.machine}. \`tsgo\` ${results.tsgo}. Median of ${RUNS_} single-threaded run${RUNS_ > 1 ? "s" : ""}. Floor (a file importing only the library and \`effect\`): ${s(results.floor.check)} s check, ${k(results.floor.inst)} instantiations, ${results.floor.mem} MB.`, "")
md.push("### Probes", "", "| Style | Form | Expected errors raised, nothing else |", "|---|---|---|")
for (const p of results.probes) md.push(`| ${p.style} | ${p.form} | ${p.ok ? "yes" : "**no**: " + p.errors.slice(0, 2).join("; ").replace(/\|/g, "\\|")} |`)
md.push("", "### Styles and forms", "", "Check time in seconds; instantiations in thousands; memory in MB. *Whole* is every command file plus one filter on the merged registry; *domain* is the last domain's command file and what it imports; *events* is the registry alone (for modules, with the merge).", "")
md.push("| Style | Form | Events | Whole (s) | Whole inst. | Whole MB | Domain (s) | Domain inst. | Domain MB | Events (s) | Events inst. |", "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
for (const r of results.styles) md.push(`| ${r.style} | ${r.form} | ${r.N} | ${s(r.whole.check)}${flag(r.whole)} | ${k(r.whole.inst)} | ${r.whole.mem} | ${s(r.domain.check)}${flag(r.domain)} | ${k(r.domain.inst)} | ${r.domain.mem} | ${s(r.events.check)}${flag(r.events)} | ${k(r.events.inst)} |`)
md.push("", "The merge step alone (modules): events with the merge against every module without it.", "", "| Style | Events | Modules only (s) | With merge (s) | Merge (s) | Merge inst. |", "|---|---:|---:|---:|---:|---:|")
for (const r of results.styles.filter((x) => x.form === "modules")) md.push(`| ${r.style} | ${r.N} | ${s(r.modulesOnly.check)} | ${s(r.events.check)} | ${s(r.events.check - r.modulesOnly.check)} | ${k(r.events.inst - r.modulesOnly.inst)} |`)
md.push("", "### Features and API shapes (300 events, last domain)", "", "One use per command of the last domain, in a file typed like its commands. *Cost* is what the command file adds over its events (check time and instantiations); the budget is under 2× the baseline per command file: the command file with the feature costs under twice the command file without it (ratio below 2.00×, judged on instantiations, which do not vary between runs).", "")
md.push("| Style | Form | Feature | Uses | Check (s) | Inst. | Cost ratio, time | Cost ratio, inst. | Within budget |", "|---|---|---|---:|---:|---:|---:|---:|---|")
for (const f of results.features) {
	const ct = (f.m.check - f.eventsLast.check) / (f.base.check - f.eventsLast.check)
	const ci = (f.m.inst - f.eventsLast.inst) / (f.base.inst - f.eventsLast.inst)
	md.push(`| ${f.style} | ${f.form} | ${f.feature} | ${f.uses} | ${s(f.m.check)} | ${k(f.m.inst)} | ${ct.toFixed(2)}× | ${ci.toFixed(2)}× | ${f.m.ok ? (ci < 2 ? "yes" : "**no**") : "**does not compile**"} |`)
}
md.push("", "Baselines (the command file alone): " + results.styles.filter((r) => r.N === 300).map((r) => `${r.style}/${r.form} ${s(r.domain.check)} s, ${k(r.domain.inst)}`).join("; ") + ".", "")
md.push("### Revisions, cycles, the parametrised module", "", "| What | Style | Form | Whole (s) | Whole inst. | Against the 300-event baseline |", "|---|---|---|---:|---:|---|")
for (const x of results.extras) md.push(`| ${x.what} | ${x.style} | ${x.form} | ${s(x.whole.check)} | ${k(x.whole.inst)} | ${ratio(x.whole.check, x.base.whole.check)} time, ${ratio(x.whole.inst, x.base.whole.inst)} inst.${x.whole.ok ? "" : "; **errors**: " + x.whole.errors.slice(0, 1).join("").replace(/\|/g, "\\|")}${x.comments ? `; \`comments.ts\` (fallback) alone ${s(x.comments.check)} s, ${x.comments.ok ? "compiles" : "**errors**"}; the §3.3 sketch: ${x.sketch.ok ? "compiles" : x.sketch.errors.map((e) => e.match(/error (TS\d+)/)?.[1]).join(", ")}` : ""} |`)
md.push("", "### Declaration emit (300 events)", "", "| Style | Form | File | Emit (s) | `.d.ts` size (KB) |", "|---|---|---|---:|---:|")
for (const e of results.emit) md.push(`| ${e.style} | ${e.form} | ${e.what} | ${s(e.m.emit)} | ${Number.isFinite(e.bytes) ? Math.round(e.bytes / 1024) : "—"}${e.m.ok ? "" : " (errors)"} |`)
const RES = join(HERE, "RESULTS.md")
const doc = readFileSync(RES, "utf8")
const [head, rest] = doc.split("<!-- results:begin -->")
const tail = rest.split("<!-- results:end -->")[1]
writeFileSync(RES, `${head}<!-- results:begin -->\n${md.join("\n")}\n<!-- results:end -->${tail}`)
console.log("wrote RESULTS.md")
