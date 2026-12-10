# Type-cost harness for composable registries

**Date:** 2026-12-11. Companion to [`../composable-registries.md`](../composable-registries.md), section 4. The
harness lived in a scratch directory outside the repository and is reproduced here in full so it can be rebuilt (it
is 250 lines). Nothing in `packages/` was changed. If T04 (the type-cost benchmark in
[`../../plans/2026-12-10-rebuild-todos.md`](../../plans/2026-12-10-rebuild-todos.md)) is built, these two files
belong in its `bench/types/` folder as the "composition" fixture.

## What it does

`gen.mjs <variant> <N> <D> <outDir>` writes a synthetic domain of `N` events in `D` domains, plus commands, and
`tsgo` checks it. The events import the library's real `EventRegistry`, `CommandRegistry` and
`makeLineageEventFilter` from source (commit `49de27f`), so the types measured are today's types.

**Shape of the synthetic domain**, set from RouteLab's registry (section 8 of the main document):

- Domain 0 is a small root domain (6% of the tags), like `Identity`. 80% of the events in the other domains carry
  `actor: "D0E0"` (RouteLab: 255 of 324 events link `UserAccountCreated`).
- Each event has one or two more backlinks (2.1 a tag on average, as RouteLab). A quarter of them point at one of the
  first six tags of an earlier domain (RouteLab: 95 of 383 backlinks that are not to `Identity` cross a group); the
  rest point at one of the previous four tags of the same domain. One in ten same-domain backlinks is a union of two.
- Domains depend only on earlier domains, so the domain graph is acyclic. RouteLab's is not (section 8).
- Three commands for every four events (RouteLab: 243 for 324). Each has an input schema, `.emits([tag])` and a
  handler that adds the event to the chain with typed backlinks. One command in five also has a precondition with a
  lineage filter (`tracesTo` its parent) and a `validate` that reads the payloads.
- Payloads are one three-field struct. No `commutes`, `revisePayload`, `addBacklink` or `deprecate`, and no
  projectors: the cost of those is on top, for every variant.

**Variants.**

| Variant | Events | Commands typed by |
|---|---|---|
| `mono` | One file, one `.add` chain (today) | The whole registry |
| `layered` | One file per domain, each continuing the previous domain's chain (possible today) | The whole registry |
| `mono-flat` | `mono`, then the registry type flattened into one object type (a flattening `seal()`) | The flattened registry |
| `mono-views` | `mono` | A `Pick` of the registry: the domain's tags and the foreign tags it links |
| `modules-whole` | A registry per domain, seeded with every event of the domains it links; then `merge` | The domain's registry |
| `modules-pick` | A registry per domain, seeded with a `Pick` of the tags it links; `merge` intersects them, overlaps included | The domain's registry |
| `modules-pick-own` | As `modules-pick`, but `merge` takes `Omit<events, imported>` of each | The domain's registry |
| `modules-typed` | `EventModule<Groups, Own, Imports>` per domain (below); `mergeModules` intersects the `Own` parts only | `module.registry` (own and imported tags) |

Two scopes are checked: the whole program (`all.ts`, which imports every command file, and `consumer.ts`, which
builds one filter on the merged registry), and the last domain only (`commands<D-1>.ts`, which pulls in what it
imports: every event in `mono`, the imported modules' event files otherwise).

**Command line** (median of three runs; single-threaded so the numbers are comparable):

```sh
tsgo --strict --noEmit --skipLibCheck --module NodeNext --moduleResolution NodeNext --target ES2022 \
  --lib ES2022,DOM,DOM.Iterable --types node --moduleDetection force --singleThreaded --extendedDiagnostics <files>
```

`tsgo` is `7.0.0-dev.20260707.2` (the repository's own). Machine: 20 cores, 30 GB. The library's source and
`effect` are part of every run: a file that only imports them checks in 0.34 s (94,676 types, 432,255
instantiations, 193 MB). Subtract that to get the cost of the domain itself.

## Results

| Variant | Events | Domains | Scope | Check time (s) | Instantiations | Types | Memory (MB) |
|---|---:|---:|---|---:|---:|---:|---:|
| `mono` | 100 | 5 | whole program | 0.671 | 1,248,219 | 128,203 | 228 |
| `mono` | 100 | 5 | last domain only | 0.492 | 748,914 | 118,095 | 216 |
| `layered` | 100 | 5 | whole program | 0.659 | 1,248,219 | 128,202 | 228 |
| `layered` | 100 | 5 | last domain only | 0.492 | 748,914 | 118,094 | 217 |
| `mono-views` | 100 | 5 | whole program | 0.646 | 1,272,696 | 138,640 | 235 |
| `mono-views` | 100 | 5 | last domain only | 0.487 | 776,819 | 127,025 | 222 |
| `modules-whole` | 100 | 5 | whole program | 0.644 | 1,117,057 | 138,948 | 235 |
| `modules-whole` | 100 | 5 | last domain only | 0.516 | 810,741 | 128,060 | 223 |
| `modules-typed` | 100 | 5 | whole program | 0.590 | 1,088,956 | 137,688 | 233 |
| `modules-typed` | 100 | 5 | last domain only | 0.474 | 792,748 | 126,016 | 221 |
| `mono` | 300 | 10 | whole program | 2.847 | 6,444,639 | 194,961 | 302 |
| `mono` | 300 | 10 | last domain only | 1.221 | 1,729,668 | 160,900 | 260 |
| `layered` | 300 | 10 | whole program | 2.808 | 6,444,639 | 194,960 | 303 |
| `layered` | 300 | 10 | last domain only | 1.175 | 1,729,668 | 160,899 | 261 |
| `mono-flat` | 300 | 10 | whole program | 4.789 | 6,516,283 | 204,855 | 309 |
| `mono-flat` | 300 | 10 | last domain only | 1.376 | 1,795,600 | 170,794 | 267 |
| `mono-views` | 300 | 10 | whole program | 2.278 | 6,124,177 | 206,113 | 310 |
| `mono-views` | 300 | 10 | last domain only | 1.053 | 1,681,693 | 167,097 | 262 |
| `modules-whole` | 300 | 10 | whole program | 2.381 | 4,394,464 | 208,469 | 316 |
| `modules-whole` | 300 | 10 | last domain only | 1.233 | 1,851,666 | 170,965 | 268 |
| `modules-pick` | 300 | 10 | whole program | 4.944 | 4,161,207 | 204,705 | 307 |
| `modules-pick` | 300 | 10 | last domain only | 1.133 | 1,839,089 | 165,712 | 257 |
| `modules-pick-own` | 300 | 10 | whole program | 2.721 | 4,203,874 | 204,776 | 304 |
| `modules-pick-own` | 300 | 10 | last domain only | 1.133 | 1,839,089 | 165,712 | 257 |
| `modules-typed` | 300 | 10 | whole program | 1.478 | 3,829,726 | 203,707 | 305 |
| `modules-typed` | 300 | 10 | last domain only | 0.761 | 1,679,755 | 164,580 | 255 |
| `mono` | 600 | 10 | whole program | 11.348 | 22,981,403 | 296,329 | 428 |
| `mono` | 600 | 10 | last domain only | 4.502 | 4,888,128 | 229,414 | 342 |
| `mono-views` | 600 | 10 | whole program | 8.218 | 21,373,417 | 307,678 | 437 |
| `mono-views` | 600 | 10 | last domain only | 3.640 | 4,626,047 | 231,751 | 340 |
| `modules-whole` | 600 | 10 | whole program | 9.071 | 14,772,062 | 312,522 | 448 |
| `modules-whole` | 600 | 10 | last domain only | 4.378 | 5,145,503 | 239,511 | 353 |
| `modules-typed` | 600 | 10 | whole program | 4.393 | 13,607,765 | 304,823 | 416 |
| `modules-typed` | 600 | 10 | last domain only | 1.709 | 4,858,484 | 228,627 | 314 |
| `mono` | 600 | 20 | whole program | 11.653 | 23,376,556 | 297,155 | 430 |
| `mono` | 600 | 20 | last domain only | 4.210 | 4,037,004 | 225,948 | 338 |
| `modules-typed` | 600 | 20 | whole program | 3.485 | 10,226,672 | 306,196 | 418 |
| `modules-typed` | 600 | 20 | last domain only | 1.274 | 3,370,530 | 223,888 | 309 |

Splits measured separately at 300 and 600 events, 10 domains (check time, seconds):

| What | `mono` | `modules-typed` |
|---|---:|---:|
| Events only, 100 events | 0.37 | 0.39 |
| Events only, 300 events (with the merge, for modules) | 0.81 | 0.61 |
| Events only, 600 events (with the merge, for modules) | 2.91 | 1.16 |
| Whole program, 300 events | 2.85 | 1.48 |
| Whole program, 600 events | 11.35 | 4.39 |
| Commands only (difference), 300 events, 225 commands | 2.04 (9.1 ms each) | 0.87 (3.9 ms each) |
| Commands only (difference), 600 events, 450 commands | 8.44 (18.8 ms each) | 3.23 (7.2 ms each) |

The merge step, 300 events, found by checking `events.ts` (every module and the merge) against checking the last
module's event file alone: `modules-typed` 0.61 s against 0.57 s, so about 0.05 s; `modules-pick-own` 1.61 s against
0.82 s, about 0.8 s; `modules-pick` 3.88 s against 0.82 s, about 3.0 s. `modules-whole` checks every event and the
merge in 0.84 s, against 0.82 s for the `mono` chain: its merge intersects members that are the same types, and costs
nothing measurable.

Cross-check with `tsc` 5.9 (same flags, one run), 300 events, whole program: `mono` 8.50 s, 6,414,967
instantiations, 542 MB; `modules-typed` 4.27 s, 3,799,859 instantiations, 835 MB. The ratio holds; `tsc` uses more
memory for the modular form.

Real project for scale: RouteLab's `packages/commands` (243 commands, 114 preconditions, against the 324-event
registry read from its 742 KB declaration file) checks in 7.5 s single-threaded with the same `tsgo`: 11,521,360
instantiations, 500 MB.

**Type safety of the prototype was checked**, not assumed. In `modules-typed` at 300 events, a probe file got the
seven errors expected and no others: a tag that does not exist; a tag of another module that is not imported (as a
type, in `.emits`, and as a backlink target in `.add`); an unknown tag on the merged registry; a wrong backlink key
in a chain; a `tracesTo` key outside the lineage. A second probe compiled without error: a command built against a
module's registry is accepted by `new CommandRegistry(mergedRegistry).registerCommand(...)`, and a
`LineageEventFilter` of a module's registry is assignable to a filter of the merged one.

## Limits of these numbers

- One synthetic shape, one seed. The slope matters more than any single figure.
- No commutativity paths, revisions or projectors. RouteLab has 51 tags with `commutes`, 5 with migrations and 7
  deprecated; those costs are not here.
- The backlink depth is whatever the generator produced (not measured); RouteLab's deepest chain is 16.
- A development build of `tsgo`. `tsc` 5.9 was run once as a cross-check only.
- The modular variants need an acyclic domain graph. Where a real domain graph has cycles, the modules are the
  strongly connected components until events are moved (section 8 of the main document).

## `compose.ts`: the prototypes

Everything here is built on today's public `EventRegistry` class. The run-time halves are minimal (the types are what
is measured). `EventModule`, `use`, `defineModule` and `mergeModules` are the shape the main document recommends.

```ts
// Prototype composition helpers over today's EventRegistry (types are the point; runtime is minimal).
import { Graph } from "effect"
import { EventRegistry, backlinkTargets } from "graph-eventstore/src/EventRegistry.js"
import type { GroupMetadata } from "graph-eventstore/src/EventRegistry.js"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyReg = EventRegistry<any, any>
export type EventsOf<R> = R extends EventRegistry<any, infer E> ? E : never
export type GroupsOf<R> = R extends EventRegistry<infer G, any> ? G : never
type U2I<U> = (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void ? I : never
type Flatten<T> = { [K in keyof T]: T[K] } & {}
type OrEmpty<T> = [T] extends [never] ? {} : unknown extends T ? {} : T
type EventsC = EventRegistry extends EventRegistry<any, infer E> ? E : never
type Cast<T, C> = T extends C ? T : C

const rebuild = (groups: Record<string, GroupMetadata>, events: Record<string, any>): AnyReg => {
	const tx = Graph.beginMutation(Graph.directed<string, string>())
	const index = new Map<string, Graph.NodeIndex>()
	Object.keys(events).forEach((tag) => index.set(tag, Graph.addNode(tx, tag)))
	Object.entries(events).forEach(([tag, def]) =>
		Object.entries(def.backlinks as Record<string, unknown>).forEach(([key, target]) =>
			backlinkTargets(target).forEach((t) => {
				const to = index.get(t)
				if (to !== undefined) Graph.addEdge(tx, index.get(tag)!, to, key)
			})
		)
	)
	return new EventRegistry(groups, events, Graph.endMutation(tx))
}

/** Import surface: only the named tags of another module. */
export const pick = <R extends AnyReg, const K extends keyof EventsOf<R> & string>(
	r: R,
	tags: readonly K[]
): EventRegistry<{}, Pick<EventsOf<R>, K>> =>
	rebuild({}, Object.fromEntries(tags.map((t) => [t, r.events[t]]))) as any

/** A module: its own groups, seeded with what it imports. */
export const moduleOf = <const G extends Record<string, GroupMetadata>, const Imports extends readonly AnyReg[]>(
	groups: G,
	...imports: Imports
): EventRegistry<G, Cast<OrEmpty<U2I<EventsOf<Imports[number]>>>, EventsC>> =>
	rebuild(groups, Object.assign({}, ...imports.map((i) => i.events))) as any

/** Merge modules: an intersection of their event maps. */
export const merge = <const Rs extends readonly AnyReg[]>(
	...rs: Rs
): EventRegistry<Cast<U2I<GroupsOf<Rs[number]>>, Record<string, GroupMetadata>>, Cast<U2I<EventsOf<Rs[number]>>, EventsC>> =>
	rebuild(Object.assign({}, ...rs.map((r) => r.groups)), Object.assign({}, ...rs.map((r) => r.events))) as any

/** Merge modules into one flat object type (a mapped type over the intersection). */
export const mergeFlat = <const Rs extends readonly AnyReg[]>(
	...rs: Rs
): EventRegistry<Cast<Flatten<U2I<GroupsOf<Rs[number]>>>, Record<string, GroupMetadata>>, Cast<Flatten<U2I<EventsOf<Rs[number]>>>, EventsC>> =>
	rebuild(Object.assign({}, ...rs.map((r) => r.groups)), Object.assign({}, ...rs.map((r) => r.events))) as any

/** Flatten one registry's type (what a flattening `seal()` would return). */
export const flat = <R extends AnyReg>(r: R): EventRegistry<Cast<Flatten<GroupsOf<R>>, Record<string, GroupMetadata>>, Cast<Flatten<EventsOf<R>>, EventsC>> => r as any

/** A typed view of one registry: only the named tags (annotation-only registries, narrow consumer types). */
export const view = pick

/** A module's own events: what it registered, without what it imported (stands in for a `Module<Own, Imports>` type). */
export const own = <R extends AnyReg, const K extends keyof EventsOf<R> & string>(
	r: R,
	imported: readonly K[]
): EventRegistry<GroupsOf<R>, Cast<Omit<EventsOf<R>, K>, EventsC>> => r as any

// ---------------------------------------------------------------------------
// The recommended shape: a module tracks what it owns apart from what it imports.
// ---------------------------------------------------------------------------
import type { Schema } from "effect"
import type { CommutesOption, OptionalBacklink } from "graph-eventstore/src/EventRegistry.js"

type Visible<Own, Imports> = keyof (Own & Imports) & string

export class EventModule<
	G extends Record<string, GroupMetadata>,
	Own extends EventsC,
	Imports extends EventsC,
> {
	constructor(
		/** What this module's commands, chains and filters are typed by: own and imported tags. */
		readonly registry: EventRegistry<G, Cast<Own & Imports, EventsC>>
	) {}

	add<
		Tag extends string,
		Payload extends Schema.Struct<Schema.Struct.Fields>,
		Links extends Record<
			string,
			Visible<Own, Imports> | readonly Visible<Own, Imports>[] | OptionalBacklink<Visible<Own, Imports>>
		>,
		GroupName extends keyof G & string,
	>(
		tag: Tag,
		options: {
			group?: GroupName
			description?: string
			payload: Payload
			backlinks: Links & Record<string, string | readonly string[]>
			// Kept for parity with `EventRegistry.add`, so the comparison is fair.
			commutes?: CommutesOption<
				Own & Imports & {
					[K in Tag]: { tag: Tag; payload: Payload; backlinks: Links; group: GroupName; description: string }
				},
				Tag
			>
		}
	): EventModule<
		G,
		Own & {
			[K in Tag]: {
				tag: Tag
				payload: Payload
				currentPayload: Payload
				backlinks: Links
				group: GroupName
				description: string
			}
		},
		Imports
	> {
		return new EventModule((this.registry as AnyReg).add(tag, options as any) as any)
	}
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyModule = EventModule<any, any, any>
export type OwnOf<M> = M extends EventModule<any, infer Own, any> ? Own : never
export type ModuleGroups<M> = M extends EventModule<infer G, any, any> ? G : never

/** Import surface of a module: the named tags it owns. */
export const use = <M extends AnyModule, const K extends keyof OwnOf<M> & string>(
	m: M,
	tags: readonly K[]
): EventRegistry<{}, Cast<Pick<OwnOf<M>, K>, EventsC>> =>
	rebuild({}, Object.fromEntries(tags.map((t) => [t, m.registry.events[t]]))) as any

export const defineModule = <const G extends Record<string, GroupMetadata>, const Imports extends readonly AnyReg[]>(
	groups: G,
	...imports: Imports
): EventModule<G, {}, Cast<OrEmpty<U2I<EventsOf<Imports[number]>>>, EventsC>> =>
	new EventModule(rebuild(groups, Object.assign({}, ...imports.map((i) => i.events))) as any)

/** The whole: every module's own events. Keys are disjoint, so this is one flat intersection. */
export const mergeModules = <const Ms extends readonly AnyModule[]>(
	...ms: Ms
): EventRegistry<
	Cast<U2I<ModuleGroups<Ms[number]>>, Record<string, GroupMetadata>>,
	Cast<U2I<OwnOf<Ms[number]>>, EventsC>
> =>
	rebuild(
		Object.assign({}, ...ms.map((m) => m.registry.groups)),
		Object.assign({}, ...ms.map((m) => m.registry.events))
	) as any
```

## `gen.mjs`: the generator

```js
// node gen.mjs <variant> <N> <D> <outDir>
// variants: mono | layered | modules-pick | modules-whole | mono-views | mono-flat
import { mkdirSync, writeFileSync, rmSync } from "node:fs"
const [variant, Ns, Ds, out] = process.argv.slice(2)
const N = +Ns, D = +Ds
const LIB = "graph-eventstore/src"
let seed = 42; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
const choice = (a) => a[Math.floor(rnd() * a.length)]
// ---- model: domain 0 is the identity-like root (6%), the rest share the remainder
const n0 = Math.max(3, Math.round(N * 0.06)); const per = Math.floor((N - n0) / (D - 1))
const sizes = [n0, ...Array.from({ length: D - 1 }, (_, i) => (i === D - 2 ? N - n0 - per * (D - 2) : per))]
const doms = sizes.map((size, d) => ({ d, name: `Dom${d}`, events: [], imports: new Map() /* dom -> Set(tag) */ }))
const EXPORTS = 6 // each domain exposes its first few tags to later domains (RouteLab: 0-8 per group)
for (const dom of doms) for (let i = 0; i < sizes[dom.d]; i++) {
	const tag = `D${dom.d}E${i}`; const links = {}
	const imp = (fd, t) => { if (!dom.imports.has(fd)) dom.imports.set(fd, new Set()); dom.imports.get(fd).add(t) }
	if (dom.d > 0 && rnd() < 0.8) { links.actor = "D0E0"; imp(0, "D0E0") }           // RouteLab: 255 of 324 link the user
	const k = i === 0 ? (dom.d > 1 ? 1 : 0) : rnd() < 0.35 ? 2 : 1                      // avg ~2.1 backlinks per event
	for (let j = 0; j < k; j++) {
		const cross = dom.d > 1 && (i === 0 || rnd() < 0.25)                              // RouteLab: 95 of 383 non-identity links cross
		if (cross) { const fd = 1 + Math.floor(rnd() * (dom.d - 1)); const t = `D${fd}E${Math.floor(rnd() * Math.min(EXPORTS, sizes[fd]))}`; links[`x${j}`] = t; imp(fd, t) }
		else if (i > 0) { const a = `D${dom.d}E${Math.max(0, i - 1 - Math.floor(rnd() * 4))}`
			if (rnd() < 0.1 && i > 3) { const b = `D${dom.d}E${Math.floor(rnd() * i)}`; links[`p${j}`] = a === b ? a : [a, b] } else links[`p${j}`] = a }
	}
	dom.events.push({ tag, links, group: dom.name })
}
// ---- emitters
const lit = (v) => Array.isArray(v) ? `[${v.map((x) => JSON.stringify(x)).join(", ")}]` : JSON.stringify(v)
const addCall = (e) => `\t.add("${e.tag}", {\n\t\tgroup: "${e.group}",\n\t\tpayload: S.Struct({ name: S.String, n: S.Number, note: S.optional(S.String) }),\n\t\tbacklinks: { ${Object.entries(e.links).map(([k, v]) => `${k}: ${lit(v)}`).join(", ")} },\n\t})`
const groupsLit = (ds) => `{ ${ds.map((x) => `${x.name}: { label: "${x.name}", description: "domain ${x.d}" }`).join(", ")} }`
const first = (v) => Array.isArray(v) ? v[0] : v
const commandsFile = (dom, regImport, regName) => {
	const lines = [`import { Effect, Schema as S, Stream } from "effect"`, `import { CommandRegistry } from "${LIB}/CmdRegistry.js"`, `import type { EventIdBrand } from "${LIB}/GraphNode.js"`, `import { makeLineageEventFilter } from "${LIB}/LineageEventFilter.js"`, regImport, ``, `export const cmd${dom.d} = new CommandRegistry(${regName})`, ``]
	const names = []
	dom.events.forEach((e, i) => {
		if (i % 4 === 3) return                                                              // ~0.75 commands per event (RouteLab: 243 / 324)
		const keys = Object.keys(e.links); let req = ""
		if (i % 5 === 1 && keys.length > 0) {                                               // a lineage precondition on every fifth
			const k = keys[0], parent = first(e.links[k])
			lines.push(`const pre${dom.d}_${i} = cmd${dom.d}\n\t.definePrecondition({ name: "unique ${e.tag}", description: "no other ${e.tag} under the same parent", errorTypeName: "Duplicate${e.tag}", defaultMessage: "exists" })\n\t.input(S.Struct({ parent: S.String, name: S.String }))\n\t.filters(({ parent }) => ({ siblings: makeLineageEventFilter(${regName}, "${e.tag}", { tracesTo: { ${parent}: [parent as EventIdBrand<"${parent}">] } }) }))\n\t.validate((input, context) => Effect.map(Stream.runCollect(context.siblings), (rows) => rows.every((row) => row.payload.name !== input.name)))`)
			req = `\n\t.require("unique", pre${dom.d}_${i}, (p) => ({ parent: p.${k}, name: p.name }))`
		}
		lines.push(`export const c${dom.d}_${i} = cmd${dom.d}\n\t.defineCommand("Do${e.tag}", { version: "1.0.0" })\n\t.withInput(S.Struct({ name: S.String, ${keys.map((k) => `${k}: S.String`).join(", ")} }))\n\t.emits(["${e.tag}"])${req}\n\t.handler(({ payload }, chain) =>\n\t\tchain.addWithRef("made", { tag: "${e.tag}", payload: { name: payload.name, n: 1 }, backlinks: { ${keys.map((k) => `${k}: payload.${k} as EventIdBrand<"${first(e.links[k])}">`).join(", ")} } })\n\t)\n\t.build()`)
		names.push(`c${dom.d}_${i}`)
	})
	lines.push(`export const commands${dom.d} = [${names.join(", ")}]`)
	return lines.join("\n") + "\n"
}
const HEAD = `import { Schema as S } from "effect"\nimport { EventRegistry } from "${LIB}/EventRegistry.js"\n`
rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true })
const w = (f, s) => writeFileSync(`${out}/${f}`, s)
const allCommands = () => w("all.ts", doms.map((x) => `import { commands${x.d} } from "./commands${x.d}.js"`).join("\n") + `\nexport const all = [${doms.map((x) => `...commands${x.d}`).join(", ")}].map((c) => c.name)\n`)
if (variant === "mono" || variant === "mono-flat" || variant === "mono-views") {
	const tail = variant === "mono-flat" ? `\nimport { flat } from "../compose.js"\nexport const registry = flat(chained)\n` : `\nexport const registry = chained\n`
	w("events.ts", HEAD + `\nconst chained = new EventRegistry()\n\t.defineGroups(${groupsLit(doms)})\n${doms.flatMap((x) => x.events).map(addCall).join("\n")}\n` + tail)
	for (const dom of doms) {
		if (variant === "mono-views") {
			const tags = [...dom.events.map((e) => e.tag), ...[...dom.imports.values()].flatMap((s) => [...s])]
			w(`view${dom.d}.ts`, `import { registry } from "./events.js"\nimport { view } from "../compose.js"\nexport const view${dom.d} = view(registry, [${tags.map((t) => `"${t}"`).join(", ")}])\n`)
			w(`commands${dom.d}.ts`, commandsFile(dom, `import { view${dom.d} } from "./view${dom.d}.js"`, `view${dom.d}`))
		} else w(`commands${dom.d}.ts`, commandsFile(dom, `import { registry } from "./events.js"`, "registry"))
	}
	allCommands()
} else if (variant === "layered") {
	doms.forEach((dom) => w(`events${dom.d}.ts`, (dom.d === 0 ? HEAD + `\nexport const r0 = new EventRegistry()\n\t.defineGroups(${groupsLit(doms)})\n` : `import { Schema as S } from "effect"\nimport { r${dom.d - 1} } from "./events${dom.d - 1}.js"\n\nexport const r${dom.d} = r${dom.d - 1}\n`) + dom.events.map(addCall).join("\n") + "\n"))
	w("events.ts", `import { r${D - 1} } from "./events${D - 1}.js"\nexport const registry = r${D - 1}\n`)
	for (const dom of doms) w(`commands${dom.d}.ts`, commandsFile(dom, `import { registry } from "./events.js"`, "registry"))
	allCommands()
} else if (variant === "modules-pick" || variant === "modules-whole" || variant === "modules-pick-flat" || variant === "modules-pick-own") {
	doms.forEach((dom) => {
		const deps = [...dom.imports.keys()].sort()
		const importArgs = deps.map((fd) => variant === "modules-whole" ? `m${fd}` : `pick(m${fd}, [${[...dom.imports.get(fd)].map((t) => `"${t}"`).join(", ")}])`)
		w(`events${dom.d}.ts`, `import { Schema as S } from "effect"\nimport { moduleOf, pick } from "../compose.js"\n${deps.map((fd) => `import { m${fd} } from "./events${fd}.js"`).join("\n")}\n\nexport const m${dom.d} = moduleOf(${[groupsLit([dom]), ...importArgs].join(", ")})\n${dom.events.map(addCall).join("\n")}\n`)
		w(`commands${dom.d}.ts`, commandsFile(dom, `import { m${dom.d} } from "./events${dom.d}.js"`, `m${dom.d}`))
	})
	const fn = variant === "modules-pick-flat" ? "mergeFlat" : "merge"
	const arg = (x) => variant === "modules-pick-own" ? `own(m${x.d}, [${[...x.imports.values()].flatMap((s) => [...s]).map((t) => `"${t}"`).join(", ")}])` : `m${x.d}`
	w("events.ts", `import { ${fn}, own } from "../compose.js"\n${doms.map((x) => `import { m${x.d} } from "./events${x.d}.js"`).join("\n")}\nexport const registry = ${fn}(${doms.map(arg).join(", ")})\n`)
	allCommands()
	// a consumer of the merged registry, so the merge is not dead weight
	w("consumer.ts", `import { registry } from "./events.js"\nimport { makeLineageEventFilter } from "${LIB}/LineageEventFilter.js"\nexport const f = makeLineageEventFilter(registry, "${doms[D - 1].events.at(-1).tag}", {})\n`)
} else if (variant === "modules-typed") {
	doms.forEach((dom) => {
		const deps = [...dom.imports.keys()].sort()
		const importArgs = deps.map((fd) => `use(m${fd}, [${[...dom.imports.get(fd)].map((t) => `"${t}"`).join(", ")}])`)
		w(`events${dom.d}.ts`, `import { Schema as S } from "effect"\nimport { defineModule, use } from "../compose.js"\n${deps.map((fd) => `import { m${fd} } from "./events${fd}.js"`).join("\n")}\n\nexport const m${dom.d} = defineModule(${[groupsLit([dom]), ...importArgs].join(", ")})\n${dom.events.map(addCall).join("\n")}\nexport const reg${dom.d} = m${dom.d}.registry\n`)
		w(`commands${dom.d}.ts`, commandsFile(dom, `import { reg${dom.d} } from "./events${dom.d}.js"`, `reg${dom.d}`))
	})
	w("events.ts", `import { mergeModules } from "../compose.js"\n${doms.map((x) => `import { m${x.d} } from "./events${x.d}.js"`).join("\n")}\nexport const registry = mergeModules(${doms.map((x) => `m${x.d}`).join(", ")})\n`)
	allCommands()
	w("consumer.ts", `import { registry } from "./events.js"\nimport { makeLineageEventFilter } from "${LIB}/LineageEventFilter.js"\nexport const f = makeLineageEventFilter(registry, "${doms[D - 1].events.at(-1).tag}", {})\n`)
} else throw new Error("variant?")
if (variant.startsWith("mono") || variant === "layered") w("consumer.ts", `import { registry } from "./events.js"\nimport { makeLineageEventFilter } from "${LIB}/LineageEventFilter.js"\nexport const f = makeLineageEventFilter(registry, "${doms[D - 1].events.at(-1).tag}", {})\n`)
const crossAll = doms.flatMap((x) => x.events).flatMap((e) => Object.entries(e.links)).length
console.error(JSON.stringify({ variant, N, D, sizes, backlinks: crossAll, importsPerDomain: doms.map((x) => [...x.imports.values()].reduce((a, s) => a + s.size, 0)) }))
```

## The shipping example, as checked

Two files, checked with the same command line. They are the source of the examples and of the table in section 3.2
of the main document.

`today.ts` on today's API. `tsgo` reports exactly one error, the intended one: the rule in `wrong` compares paths
that end on different tags (TS2345).

```ts
// The shipping example on today's API: one registry, domains as groups.
import { Effect, Schema as S, Stream } from "effect"
import { CommandRegistry } from "graph-eventstore/src/CmdRegistry.js"
import { EventRegistry } from "graph-eventstore/src/EventRegistry.js"
import type { EventIdBrand } from "graph-eventstore/src/GraphNode.js"
import { makeLineageEventFilter } from "graph-eventstore/src/LineageEventFilter.js"

export const registry = new EventRegistry()
	.defineGroups({
		HR: { label: "HR", description: "People and their employment" },
		Assets: { label: "Assets", description: "Devices and who holds them" },
		Shipping: { label: "Shipping", description: "Packages on their way" },
		Cases: { label: "Cases", description: "Customer service and compliance" },
	})
	.add("PersonHired", { group: "HR", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("CourierOnboarded", { group: "HR", payload: S.Struct({}), backlinks: { person: "PersonHired" } })
	.add("DeviceRegistered", { group: "Assets", payload: S.Struct({ serial: S.String }), backlinks: {} })
	.add("DeviceIssued", { group: "Assets", payload: S.Struct({}), backlinks: { device: "DeviceRegistered", holder: "PersonHired" } })
	.add("DeviceReturned", { group: "Assets", payload: S.Struct({}), backlinks: { issue: "DeviceIssued" } })
	.add("PackageRegistered", { group: "Shipping", payload: S.Struct({ code: S.String }), backlinks: {} })
	.add("PackageAssigned", { group: "Shipping", payload: S.Struct({}), backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" } })
	.add("PackageScanned", {
		group: "Shipping",
		payload: S.Struct({ at: S.String }),
		backlinks: { assignment: "PackageAssigned", deviceIssue: "DeviceIssued" },
		// The device must have been issued to the person who is the assigned courier.
		commutes: (path, rule) => [rule(path.assignment.courier.person, path.deviceIssue.holder)],
	})
	.add("CaseOpened", { group: "Cases", payload: S.Struct({ reason: S.String }), backlinks: { about: ["PackageRegistered", "PackageScanned"] } })
	.add("CaseResolved", { group: "Cases", payload: S.Struct({}), backlinks: { case: "CaseOpened" } })

// expect error: the two paths end on different tags
export const wrong = registry.add("BadScan", {
	group: "Shipping",
	payload: S.Struct({}),
	backlinks: { assignment: "PackageAssigned", deviceIssue: "DeviceIssued" },
	commutes: (path, rule) => [rule(path.assignment.courier, path.deviceIssue.holder)],
})

const commands = new CommandRegistry(registry)
// State, not structure: the device has not been returned. A precondition over an Assets tag, used by a Shipping command.
export const DeviceStillHeld = commands
	.definePrecondition({ name: "Device still held", description: "The issue has no return.", errorTypeName: "DeviceReturned", defaultMessage: "This device was returned." })
	.input(S.Struct({ issue: S.String }))
	.filters(({ issue }) => ({ returns: makeLineageEventFilter(registry, "DeviceReturned", { tracesTo: { DeviceIssued: [issue as EventIdBrand<"DeviceIssued">] } }) }))
	.validate((_input, context) => Effect.map(Stream.runCollect(context.returns), (rows) => rows.length === 0))

export const scan = commands
	.defineCommand("ScanPackage", { version: "1.0.0" })
	.withInput(S.Struct({ assignment: S.String, deviceIssue: S.String, at: S.String }))
	.emits(["PackageScanned"])
	.require("held", DeviceStillHeld, (p) => ({ issue: p.deviceIssue }))
	.handler(({ payload }, chain) =>
		chain.addWithRef("scan", { tag: "PackageScanned", payload: { at: payload.at }, backlinks: { assignment: payload.assignment as EventIdBrand<"PackageAssigned">, deviceIssue: payload.deviceIssue as EventIdBrand<"DeviceIssued"> } })
	)
	.build()
```

`modules.ts` on the prototypes above. As printed it compiles with no error. Two variations were also run:

- With Shipping importing only `use(assets, ["DeviceIssued"])`, the line `notVisible` is a type error
  (`"DeviceReturned"` is not a visible tag), and `cut` still compiles: `PersonHired` is one hop past the imported
  `CourierOnboarded`, so it is a valid lineage key.
- With the precondition defined on `assets.registry` (`DeviceStillHeld`) passed to the Shipping command's
  `.require`, `tsgo` reports TS2769, no overload matches: the precondition's registry is not the command's.

```ts
// The same example as modules (prototype types from compose.ts).
import { Effect, Schema as S, Stream } from "effect"
import { CommandRegistry } from "graph-eventstore/src/CmdRegistry.js"
import type { EventIdBrand } from "graph-eventstore/src/GraphNode.js"
import { makeLineageEventFilter } from "graph-eventstore/src/LineageEventFilter.js"
import { defineModule, mergeModules, use } from "../compose.js"

// hr.ts
export const hr = defineModule({ HR: { label: "HR", description: "People and their employment" } })
	.add("PersonHired", { group: "HR", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("CourierOnboarded", { group: "HR", payload: S.Struct({}), backlinks: { person: "PersonHired" } })

// assets.ts
export const assets = defineModule({ Assets: { label: "Assets", description: "Devices and who holds them" } }, use(hr, ["PersonHired"]))
	.add("DeviceRegistered", { group: "Assets", payload: S.Struct({ serial: S.String }), backlinks: {} })
	.add("DeviceIssued", { group: "Assets", payload: S.Struct({}), backlinks: { device: "DeviceRegistered", holder: "PersonHired" } })
	.add("DeviceReturned", { group: "Assets", payload: S.Struct({}), backlinks: { issue: "DeviceIssued" } })

// A rule Assets owns and offers to others: typed by Assets' own registry.
const assetCommands = new CommandRegistry(assets.registry)
export const DeviceStillHeld = assetCommands
	.definePrecondition({ name: "Device still held", description: "The issue has no return.", errorTypeName: "DeviceReturned", defaultMessage: "This device was returned." })
	.input(S.Struct({ issue: S.String }))
	.filters(({ issue }) => ({ returns: makeLineageEventFilter(assets.registry, "DeviceReturned", { tracesTo: { DeviceIssued: [issue as EventIdBrand<"DeviceIssued">] } }) }))
	.validate((_input, context) => Effect.map(Stream.runCollect(context.returns), (rows) => rows.length === 0))

// shipping.ts — imports two tags; PersonHired is NOT imported
export const shipping = defineModule({ Shipping: { label: "Shipping", description: "Packages on their way" } }, use(hr, ["CourierOnboarded"]), use(assets, ["DeviceIssued", "DeviceReturned"]))
	.add("PackageRegistered", { group: "Shipping", payload: S.Struct({ code: S.String }), backlinks: {} })
	.add("PackageAssigned", { group: "Shipping", payload: S.Struct({}), backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" } })
	.add("PackageScanned", {
		group: "Shipping",
		payload: S.Struct({ at: S.String }),
		backlinks: { assignment: "PackageAssigned", deviceIssue: "DeviceIssued" },
		commutes: (path, rule) => [rule(path.assignment.courier.person, path.deviceIssue.holder)],
	})

// compiles here; a type error when DeviceReturned is not imported (first variation above)
export const notVisible = shipping.add("X", { group: "Shipping", payload: S.Struct({}), backlinks: { r: "DeviceReturned" } })
// compiles: PersonHired is one hop past the imported CourierOnboarded
export const cut = makeLineageEventFilter(shipping.registry, "PackageScanned", { tracesTo: { PersonHired: [] } })
// ok: an imported tag is in the lineage
export const within = makeLineageEventFilter(shipping.registry, "PackageScanned", { tracesTo: { CourierOnboarded: [] } })

const shippingCommands = new CommandRegistry(shipping.registry)
export const scan = shippingCommands
	.defineCommand("ScanPackage", { version: "1.0.0" })
	.withInput(S.Struct({ assignment: S.String, deviceIssue: S.String, at: S.String }))
	.emits(["PackageScanned"])

	.handler(({ payload }, chain) =>
		chain.addWithRef("scan", { tag: "PackageScanned", payload: { at: payload.at }, backlinks: { assignment: payload.assignment as EventIdBrand<"PackageAssigned">, deviceIssue: payload.deviceIssue as EventIdBrand<"DeviceIssued"> } })
	)
	.build()

export const cases = defineModule({ Cases: { label: "Cases", description: "Customer service and compliance" } }, use(shipping, ["PackageRegistered", "PackageScanned"]))
	.add("CaseOpened", { group: "Cases", payload: S.Struct({ reason: S.String }), backlinks: { about: ["PackageRegistered", "PackageScanned"] } })
	.add("CaseResolved", { group: "Cases", payload: S.Struct({}), backlinks: { case: "CaseOpened" } })

export const company = mergeModules(hr, assets, shipping, cases)
// ok on the whole: the full lineage is typed
export const whole = makeLineageEventFilter(company, "PackageScanned", { tracesTo: { PersonHired: [] } })
const all = new CommandRegistry(company)
export const registered = all.registerCommand(scan)
// Shipping defines the rule itself, over an Assets tag it now imports.
export const DeviceStillHeld2 = shippingCommands
	.definePrecondition({ name: "Device still held", description: "The issue has no return.", errorTypeName: "DeviceReturned", defaultMessage: "This device was returned." })
	.input(S.Struct({ issue: S.String }))
	.filters(({ issue }) => ({ returns: makeLineageEventFilter(shipping.registry, "DeviceReturned", { tracesTo: { DeviceIssued: [issue as EventIdBrand<"DeviceIssued">] } }) }))
	.validate((_input, context) => Effect.map(Stream.runCollect(context.returns), (rows) => rows.length === 0))
export const scan2 = shippingCommands
	.defineCommand("ScanPackage2", { version: "1.0.0" })
	.withInput(S.Struct({ assignment: S.String, deviceIssue: S.String, at: S.String }))
	.emits(["PackageScanned"])
	.require("held", DeviceStillHeld2, (p) => ({ issue: p.deviceIssue }))
	.handler(({ payload }, chain) =>
		chain.addWithRef("scan", { tag: "PackageScanned", payload: { at: payload.at }, backlinks: { assignment: payload.assignment as EventIdBrand<"PackageAssigned">, deviceIssue: payload.deviceIssue as EventIdBrand<"DeviceIssued"> } })
	)
	.build()
// compiles: PackageAssigned is one hop past the imported PackageScanned
export const cut2 = makeLineageEventFilter(cases.registry, "CaseResolved", { tracesTo: { PackageAssigned: [] } })
```
