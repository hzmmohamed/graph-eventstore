# Type-cost benchmark (T04, R05)

`gen.mjs` writes one fixture: the synthetic shipping company of
[`docs/architecture/target-api.md`](../../../../docs/architecture/target-api.md) (Identity, HR, Assets, Shipping,
Cases, then Fleet, Depots, Billing, Customs, Routing…) scaled to N tags in D domains with RouteLab's counts (6% of
tags in a root domain, 80% of events with an `actor` backlink to it, 2.1 backlinks a tag, a quarter of the rest
crossing domains, one union in ten, 3–8 payload fields of ten kinds, a revision on one tag in 50, commutativity rules
on about 17% of tags, three commands per four tags with a lineage precondition on one in five; RouteLab's registry
itself stays out, DR-17), in one of three definition styles (`chained`: today's `.add`; `literal`:
`defineEvents({...})`; `classes`: a class per event, prototypes in `styles.ts`) and two forms (`one` registry, or
`modules` per domain with per-tag imports, `compose.ts` from
[`type-cost-harness.md`](../../../../docs/architecture/composable-registries/type-cost-harness.md)), optionally with a
feature file that uses one target-API type per command of the last domain (`shapes.ts`: a 5-tag filter leaf, a
two-hop relation leg, a depth-4 `PathRef`, horizon-aware ghosts, a fold kit, a curried fold, `Model.kit` against free
functions), a domain graph with cycles resolved by seam modules, the parametrised module of composable-registries
§3.3, or the type-safety probes. `run.mjs` (`pnpm bench:types` at the root, after `pnpm build`) generates every
fixture under `out/` (ignored by git), checks each scope with `tsgo --extendedDiagnostics --singleThreaded` three
times, keeps the median, and rewrites `results.json` and the tables of [`RESULTS.md`](RESULTS.md) between its
markers; `--quick` makes one run at 100 and 300 events. A full run takes about twenty minutes on 20 cores.
