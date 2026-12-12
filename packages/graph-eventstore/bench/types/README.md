# Type-cost benchmark (T04, R05)

`gen.mjs` writes one fixture: the synthetic shipping company of
[`docs/architecture/target-api.md`](../../../../docs/architecture/target-api.md) (Identity, HR, Assets, Shipping,
Cases, then Fleet, Depots, Billing, Customs, Routing…) scaled to N tags in D domains with RouteLab's counts (6% of
tags in a root domain, 80% of events with an `actor` backlink to it, 2.1 backlinks a tag, a quarter of the rest
crossing domains, one union in ten, 3–8 payload fields of ten kinds, commutativity rules on about 17% of tags,
three commands per four tags, one in five deciding (a requirement over a query) and the rest recording a plain fact; RouteLab's registry
itself stays out, DR-17), in one of three definition styles (`chained`: today's `.add`; `literal`: the library's
`Registry.define({...})` (AE02), every tag with its `oneFactPer` — `"content"` with its `actor` backlink, else
`"occurrence"` — and its revisions and rules as methods on the result, its `modules` form a prototype in `styles.ts`;
`classes`: a class per event, prototypes in `styles.ts`) and two forms (`one` registry, or
`modules` per domain with per-tag imports, `compose.ts` from
[`type-cost-harness.md`](../../../../docs/architecture/composable-registries/type-cost-harness.md)), optionally with a
feature file that uses one target-API type per command of the last domain (`shapes.ts`: a 5-tag filter leaf, a
two-hop relation leg, a depth-4 `PathRef`, horizon-aware ghosts, a fold kit, a curried fold, `Model.kit` against free
functions), a domain graph with cycles resolved by seam modules, the parametrised module of composable-registries
§3.3, a revision on one tag in 50 (`rev`), or the type-safety probes. `run.mjs` (`pnpm bench:types` at the root, after `pnpm build`) generates
every fixture under `out/` (ignored by git), checks that it compiles (`tsgo --noEmit`), then checks each scope with
`tsgo --extendedDiagnostics --singleThreaded` three times, keeps the median, and rewrites `results.json` and the
tables of [`RESULTS.md`](RESULTS.md) between its markers; `--quick` makes one run at 100 and 300 events. A full run
takes about forty minutes on a 12th Gen i7-12700H (`tsgo` runs single-threaded; the quick one about eight).

## Every fixture compiles (AE01)

The generated files are written in today's public API, as `examples/company` writes it: `Model.kit(registry)`,
queries with `Filter.tag(tag).tracesTo(id, { via })`, requirements over queries, commands from `Command.make(…)…build()`
with `chain.add`, a command registry and `Model.make` per domain; `compose.ts` and `styles.ts` import only names
the core exports. Before timing a fixture, `run.mjs` checks it with `tsgo --noEmit`; one that does not compile is
not timed, and the run ends by naming every such fixture with its first errors and exits 1 without writing
`results.json` or `RESULTS.md` (the partial results go to `out/results.partial.json`). CI's `type benchmark` job runs
`--quick` and fails on that; the timings themselves never fail it. Two things are expected not to compile and are
recorded instead of gated: the §3.3 sketch of the parametrised module (`param`), and the whole program of the
`rev` fixture (on a registry with a revised payload no requirement over a query compiles today; `RESULTS.md`).

## Command and model styles

Beside today's builder (`builder`), the command files can be written in the shapes of
[`api-ergonomics.md`](../../../../docs/architecture/api-ergonomics.md) (`gen.mjs … cmd=<style>`), over the chained
and literal registries in both forms:

| Style | Commands | Filters | Model |
|---|---|---|---|
| `builder` | `Command.make(name, { offline })….build()` | `Filter.tag(tag).tracesTo(id, { via })` | `new CommandRegistry(reg).add(…)`, `Model.make({ registry, commands })` |
| `fluent` | builder | as today (the same program as `builder` since PR103) | as today |
| `list` | builder | as today | `Model.make(name, { events, commands: [...], queries })` |
| `object` | `Command.make(name, { description, offline, input, requires, emits, handle })` | fluent | from lists |
| `record` | as `object`, each plain fact `Command.record(tag, { offline })` | fluent | from lists |

Until the library has these shapes, the styles take them from [`ergonomics.ts`](ergonomics.ts), a bench-only copy
of the part of the study's sketch (`docs/architecture/api-ergonomics/sketch.ts`) they need. It is not published and
nothing outside this directory imports it. Each PR of the batch switches its style to the library and deletes its
part of the copy:

| Todo (PR) | What it removes from `ergonomics.ts` | Style switched to the library |
|---|---|---|
| AE03 (PR103), done | P3: `PathsTo`, `Leaf`, `Source`, the kit's `Filter` | `fluent` (every style's filters are the library's) |
| AE04 (PR104), done | P4: `Refusal`, `refuse`, `Requirement`, `Required`; the kit's `Query` and `Requirement` (`Answers` stays, over the library's bound requirement, until AE05 gives the handler its answers) | the queries and requirements of every style |
| AE05 (PR105) | P2: the object form of `Command.make`, `Id.existing` | `object` |
| AE06 (PR107) | P5: `Command.record`, `FactInput`, `FactInputEncoded` | `record` |
| AE07 (PR108) | P6: `Model.make` from lists | `list` |

When the last of them lands the file goes, and `builder` becomes whatever today's API is then.
