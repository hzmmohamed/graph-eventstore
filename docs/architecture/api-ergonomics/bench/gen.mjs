// A small type-cost comparison of today's shapes and the proposed ones, on one synthetic model: N events in
// domains of 10, 2 backlinks an event (to earlier events), 3 payload fields; one query and one requirement per
// four events; 3 commands per 4 events, half of them plain facts, one in four with a requirement.
// Not the repository's benchmark (bench/types): simpler payloads, no revisions, no path agreements.
import { mkdirSync, writeFileSync } from "node:fs"
const N = Number(process.argv[2] ?? 100)
const out = new URL(`./out${N}/`, import.meta.url)
mkdirSync(out, { recursive: true })
const tag = (i) => `Event${String(i).padStart(3, "0")}Happened`
const domainOf = (i) => `Domain${Math.floor(i / 10)}`
const links = (i) => (i === 0 ? [] : i === 1 ? [["a", 0]] : [["a", i - 1], ["b", Math.floor(i / 2)]])
const fields = `{ name: S.String, count: S.Int, note: S.String }`
const idx = [...Array(N).keys()]
const hasQuery = (i) => i % 4 === 1
const kind = (i) => (i % 4 === 3 ? "none" : i % 4 === 1 ? "decide" : i % 2 === 0 ? "fact" : "write")

// ---------------------------------------------------------------- today
const todayEvents = `import { Schema as S } from "effect"
import { EventRegistry } from "graph-eventstore"
export const registry = new EventRegistry()
${idx.map((i) => `	.add("${tag(i)}", { identity: { key: ["name"] }, domain: "${domainOf(i)}", payload: S.Struct(${fields}), backlinks: { ${links(i).map(([k, j]) => `${k}: "${tag(j)}"`).join(", ")} } })`).join("\n")}
	.seal()
`
const todayModel = `import { Schema as S } from "effect"
import { CommandRegistry, eventIdSchema, Model } from "graph-eventstore"
import { registry } from "./today-events.ts"
const { Command, Requirement, Query, Filter, Id } = Model.kit(registry)
${idx.filter(hasQuery).map((i) => `export const Q${i} = Query.make("Q${i}", {
	params: S.Struct({ a: Id("${tag(i - 1)}") }).annotate({ description: "Q${i}." }),
	sources: ({ a }) => Filter.tag("${tag(i)}", { tracesTo: { ${tag(i - 1)}: { ids: [a], via: "a" } } }),
	fold: (f) => f.list((event) => ({ id: event.id, name: event.payload.name })),
	bound: { events: 100 },
})
export const R${i} = Requirement.make(
	{ name: "R${i}", description: "R${i}.", errorTypeName: "E${i}", defaultMessage: "No." },
	{ over: Q${i}, holds: (list) => list.length === 0 }
)`).join("\n")}
${idx.filter((i) => kind(i) !== "none").map((i) => {
	const ls = links(i)
	const input = `S.Struct({ name: S.String, count: S.Int, note: S.String${ls.map(([k, j]) => `, ${k}: eventIdSchema(registry, "${tag(j)}")`).join("")} }).annotate({ description: "C${i}." })`
	const req = kind(i) === "decide" ? `\n	.require("r", R${i}, (input) => ({ a: input.a }))` : ""
	return `export const C${i} = Command.make("C${i}", { offline: true })
	.withInput(${input})
	.emits(["${tag(i)}"])${req}
	.handler(({ payload }, chain) =>
		chain.add("e", { tag: "${tag(i)}", payload: { name: payload.name, count: payload.count, note: payload.note }, backlinks: { ${ls.map(([k]) => `${k}: payload.${k}`).join(", ")} } })
	)
	.build()`
}).join("\n")}
export const commands = new CommandRegistry(registry)
${idx.filter((i) => kind(i) !== "none").map((i) => `	.add(C${i})`).join("\n")}
export const model = Model.make("M", { registry, commands, queries: [${idx.filter(hasQuery).map((i) => `Q${i}`).join(", ")}] })
`
// ---------------------------------------------------------------- proposed
const domains = [...new Set(idx.map(domainOf))]
const nextEvents = `import { Schema as S } from "effect"
import { define } from "../../sketch.ts"
export const events = define({
${domains.map((d) => `	${d}: {
${idx.filter((i) => domainOf(i) === d).map((i) => `		${tag(i)}: { payload: ${fields}, ${links(i).length > 0 ? `backlinks: { ${links(i).map(([k, j]) => `${k}: "${tag(j)}"`).join(", ")} }, ` : ""}oneFactPer: ["name"] },`).join("\n")}
	},`).join("\n")}
})
`
const nextModelOf = (written) => `import { Schema as S } from "effect"
import { Model, refuse } from "../../sketch.ts"
import { events } from "./next-events.ts"
const { Command, Requirement, Query, Filter, Id } = Model.kit(events)
${idx.filter(hasQuery).map((i) => `export const Q${i} = Query.make("Q${i}", {
	description: "Q${i}.",
	params: { a: Id("${tag(i - 1)}") },
	sources: ({ a }) => Filter.tag("${tag(i)}").tracesTo(a, { via: "a" }),
	fold: (f) => f.list((event) => ({ id: event.id, name: event.payload.name })),
	bound: { events: 100 },
})
export const R${i} = Requirement.make("R${i}", { over: Q${i}, holds: (list) => list.length === 0, otherwise: refuse("E${i}", "No.") })`).join("\n")}
${idx.filter((i) => kind(i) !== "none").map((i) => {
	const ls = links(i)
	if (kind(i) === "fact" && !written) return `export const C${i} = Command.record("${tag(i)}", { offline: true })`
	const req = kind(i) === "decide" ? `\n	requires: (input) => [R${i}.for({ a: input.a })],` : ""
	return `export const C${i} = Command.make("C${i}", {
	description: "C${i}.",
	offline: true,
	input: { name: S.String, count: S.Int, note: S.String${ls.map(([k, j]) => `, ${k}: Id.existing("${tag(j)}")`).join("")} },${req}
	emits: ["${tag(i)}"],
	handle: (input, chain) =>
		chain.add("e", { tag: "${tag(i)}", payload: { name: input.name, count: input.count, note: input.note }, backlinks: { ${ls.map(([k]) => `${k}: input.${k}`).join(", ")} } }),
})`
}).join("\n")}
export const model = Model.make("M", {
	events,
	commands: [${idx.filter((i) => kind(i) !== "none").map((i) => `C${i}`).join(", ")}],
	queries: [${idx.filter(hasQuery).map((i) => `Q${i}`).join(", ")}],
})
`
const nextModel = nextModelOf(false)
// Every command written out (no derived commands): the object form against the builder, like for like.
const writtenModel = nextModelOf(true)
// The proposed command and query shapes over today's chained registry: what the shapes cost without `define`.
const mixedModel = nextModel.replace('import { events } from "./next-events.ts"', 'import { registry as events } from "./today-events.ts"')
for (const [name, text] of [["today-events", todayEvents], ["today-model", todayModel], ["next-events", nextEvents], ["next-model", nextModel], ["mixed-model", mixedModel], ["written-model", writtenModel]])
	writeFileSync(new URL(`${name}.ts`, out), text)
for (const name of ["today-events", "today-model", "next-events", "next-model", "mixed-model", "written-model", "floor"])
	writeFileSync(new URL(`tsconfig.${name}.json`, out), JSON.stringify({ extends: "../../../tsconfig.json", include: [`./${name}.ts`] }))
writeFileSync(new URL("floor.ts", out), `import { Schema as S } from "effect"\nimport { Model } from "graph-eventstore"\nimport { define } from "../../sketch.ts"\nexport const x = [S.String, Model.kit, define]\n`)
