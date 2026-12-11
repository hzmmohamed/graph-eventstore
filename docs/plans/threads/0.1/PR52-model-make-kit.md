# PR52: Model.make and Model.kit

**PR title:** `feat(model): Model.make and Model.kit (MD01)`  
**Branch:** `pr/52-model-make-kit`  
**Todos:** MD01  
**Depends on:** [PR36](PR36-typed-command-registry.md), [PR39](PR39-requirement-renames.md), [PR47](PR47-query-registry.md)  
**Wave:** 8 · **Size:** M (1 d)  
**Unblocks:** [PR59](PR59-deployment-manifest.md), [PR68](PR68-rules-1.md), [PR88](PR88-verify-model.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

`Model.kit(registry)` returns `Query`, `Command`, `Requirement`, `Filter` and `Id` bound to that registry, assembling the registry-bound halves Q02 and T35 built; `Model.make(name, { registry, commands, queries, rules? })` validates the model at construction. V08, L02, L07 and DOC03 take a model.

## Context: what exists today

- After PR36/PR39: commands are defined from the registry and requirements renamed; after PR47 the query registry exists; PR42 has the query kit. `docs/architecture/target-api.md` §2–3, §7 and `queries.md` §1, §6 are the design (copied below).

### Builds on

- **PR36** (T35 (first half), R04): Immutable, typed, registry-bound command registry; `.require` across registries.
- **PR39** (T35 (second half)): "Requirement" everywhere (Requirement.ts, RequirementFailed).
- **PR47** (Q05): Typed query registry.

## Todos covered

### MD01. `Model.make` and `Model.kit`

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** Q05, T35 · **detail** [`architecture/target-api.md`](../../../architecture/target-api.md) §2–3, §7; [`architecture/queries.md`](../../../architecture/queries.md) §1, §6
- **Review round 2:** New (R2C-10, R2B-10). `Model.kit(registry)` returns `Query`, `Command`, `Requirement`, `Filter` and `Id` bound to that registry (Q02 and T35 build their registry-bound halves; this assembles them). `Model.make(name, { registry, commands, queries, rules? })` validates at construction: every command's and query's tags are in the registry, every exposed query has a bound or a policy (`queries.md` §6, a warning), a query selecting a tag the model marks as a horizon-only copy warns (`BeyondHorizon`). V06 adds the `rules` field's static check; V08, L02, L07 and DOC03 take a model.
- **Done when (0.1):** a type test shows a query defined from one domain's kit cannot name another domain's tag; `Model.make` refuses a command whose emitted tag is not in the registry; the warnings are snapshot-tested.

**Detailed body:**

From `docs/architecture/target-api.md`, §2, §3, §7 (copied; if the file has changed since, the file wins):

#### 2. Filters: explicit combinators

A filter is an expression, never an implicit list. Each leaf is evaluated on its own; reads, counts,
subscriptions and conflict checks all evaluate the same expression (contract rule 3). Several tags passed to one
`Filter.tag(...)` mean any of them (owner, 2026-12-11), so the common case needs no `Filter.or`; the narrowing
methods (`tracesTo`, `window`, `where`) then apply to every listed tag.

Definitions come from a kit typed by the registry they belong to (finding R2B-10): free `Filter.tag(…)`,
`Query.make(…)` or `Command.make(…)` would need one global registry, which contradicts the per-domain type cost
above. A domain's kit sees its own and imported tags.

```ts
import { Model } from "graph-eventstore"
const assetsFilter = Model.kit(assets).Filter
const { Filter } = Model.kit(cases)            // cases imports PackageRegistered and PackageScanned

// A lineage leaf names the backlink path it follows (`via`), so an account that appears in an event as its
// actor does not match a leaf about the courier (queries.md §1, decision register DR-06).
const returnsOf = (issue: Id<"DeviceIssued">) =>
  assetsFilter.tag("DeviceReturned").tracesTo(issue, { via: "issue" })

// Several tags in one leaf: any of them, all narrowed the same way.
const activityOnPackage = (pkg: Id<"PackageRegistered">) =>
  Filter.tag("PackageScanned", "CaseOpened", "CaseResolved").tracesTo(pkg, { anyRole: true })

// Filter.or is for leaves that differ in more than their tag.
const activityWorthReviewing = (pkg: Id<"PackageRegistered">) =>
  Filter.or(
    Filter.tag("PackageScanned", "CaseOpened").tracesTo(pkg, { anyRole: true }),
    Filter.tag("CaseResolved").tracesTo(pkg, { anyRole: true }).where((p) => p.outcome !== "DUPLICATE"),
  )
```

#### 3. Queries: sources and a fold

The query is the one read concept (design: [`queries.md`](../../../architecture/queries.md)). It declares its sources (filters
computed from its parameters) and a fold. From that one definition come the one-shot answer, the live answer, the
consistency token, the footprint a requirement pins, the replication set a device or unit needs, and, as a policy
(milestone 0.3), a materialised projection.

```ts
import { Model, Materialize } from "graph-eventstore"
const assetsKit = Model.kit(assets)
const casesKit = Model.kit(cases)
const shippingKit = Model.kit(shipping)

// The fold receives a kit typed by the sources' events, so `e` below is the union of the three tags, not
// `unknown`: a fold written as `Fold.reduce(init, (s, e) => …)` loses the event type (checked with tsgo and
// tsc 5.9). T04 measures this form against the curried `Query.make(name, { params, sources }).fold(…)`.
export const DeviceHolder = assetsKit.Query.make("DeviceHolder", {
  params: S.Struct({ issue: assetsKit.Id("DeviceIssued") }),
  sources: ({ issue }) => returnsOf(issue),
  fold: (f) => f.exists(),                      // true once any source event exists
})

export const PackageTimeline = casesKit.Query.make("PackageTimeline", {
  params: S.Struct({ pkg: casesKit.Id("PackageRegistered") }),
  sources: ({ pkg }) => activityOnPackage(pkg),
  fold: (f) => f.reduce(Timeline.empty, (timeline, event) =>
    Match.value(event).pipe(
      Match.tag("PackageScanned", (e) => Timeline.scanned(timeline, e)),
      Match.tag("CaseOpened", (e) => Timeline.opened(timeline, e)),
      Match.tag("CaseResolved", (e) => Timeline.resolved(timeline, e)),
      Match.exhaustive,
    )),
  materialize: Materialize.warmOnActivity({ debounce: "2 seconds", ttl: "1 hour" }),   // 0.3
})

export const CourierTrack = shippingKit.Query.make("CourierTrack", {
  params: S.Struct({ shift: shippingKit.Id("ShiftStarted"), from: S.DateTimeUtc, to: S.DateTimeUtc }),
  sources: ({ shift, from, to }) =>
    shippingKit.Filter.tag("CourierLocationCaptured").tracesTo(shift, { via: "shift" }).window({ from, to }),
  fold: (f) => f.list((e) => e.payload.gps),
  // No materialisation: the storage class's anchor+time index answers it directly (storage-classes §6).
  materialize: Materialize.lazy(),
})

// A projector is a query kept warm (0.3); a SQL table is an accelerator, conformance-tested against the fold.
export const OpenCasesByRegion = casesKit.Query.make("OpenCasesByRegion", {
  params: S.Struct({ region: S.String }),
  sources: () => casesKit.Filter.tag("CaseOpened", "CaseResolved"),
  fold: (f) => OpenCases.fold(f),
  materialize: Materialize.alwaysWarm(),
}).pipe(Query.accelerate(Postgres.table("open_cases_by_region", OpenCases.intents)))
```

#### 7. Rules and verification over the DAG

Rules state what must stay true; `Verify` generates legal histories from the registry and the commands (orders
of the backlink DAG, stale snapshots, replicas that merge), checks small sizes exhaustively and samples beyond,
and reports per rule whether it holds under merge or needs coordination.

```ts
import { Rule, Model } from "graph-eventstore"

export const ScansUseTheCouriersDevice = Rule.always("ScansUseTheCouriersDevice", {
  over: PackageTimeline, forEach: "PackageRegistered",
  holds: (timeline) => Timeline.everyScanByAssignedCourier(timeline),
  merge: "required",                 // must survive offline scans
})

export const AResolvedCaseStaysResolved = Rule.stable("AResolvedCaseStaysResolved", {
  over: OpenCasesByRegion, forEach: "CaseOpened",
  holds: ({ before, after }) => !before.resolved || after.resolved,
  merge: "required",
})

export const Company = Model.make("Company", {
  registry, commands,
  queries: [DeviceHolder, PackageTimeline, CourierTrack, OpenCasesByRegion],
  rules: [ScansUseTheCouriersDevice, AResolvedCaseStaysResolved],
})
```

```ts
// Company.verify.test.ts
import * as Verify from "graph-eventstore-testing/Verify"

it.effect("the company keeps its rules", () =>
  Verify.model(Company, {
    commands: { depth: 3, roots: 2, staleness: 1 },
    replicas: { count: 2 },
    orders: { exhaustiveUpTo: 8, sample: 200 },
    walks: { count: 200, length: 12, seed: 1 },
    stores: [Memory.layerTest, Sqlite.layerTest, Kv.layerTest],   // store conformance in the same run
    lock: "./Company.lock.json",
  }))

// Laws that need no user rules, and ship first:
it.effect("folds are order-independent", () => Verify.orderIndependent(PackageTimeline, { registry }))
it.effect("replicas converge",           () => Verify.converges({ registry, stores: [Memory.layerTest, Kv.layerTest] }))
it.effect("every store keeps the contract", () => Verify.contract(Postgres.layerTest, { registry }))
it.effect("registry v2 reads v1 history", () => Verify.evolves({ from: registryV1, to: registry }))
```

A static check runs before any of this: a command that can break a rule but pins no requirement over the rule's
sources is reported at `Model.make` (MD01 builds `Model.make` and `Model.kit` in 0.1; V06 adds the rules check).

From `docs/architecture/queries.md`, §1, §6 (copied; if the file has changed since, the file wins):

#### 1. What a query is

A query is the one read concept. It has a name, parameters, **sources** (a filter expression computed from the
parameters) and a **fold**:

```ts
const { Query, Filter, Id } = Model.kit(library)   // definitions are typed by the registry they hang off

export const OpenLoans = Query.make("OpenLoans", {
  params: S.Struct({ book: Id("BookAdded") }),
  sources: ({ book }) => Filter.tag("BookLoaned", "BookReturned").tracesTo(book, { via: "book" }),
  fold: (f) => f.reduce(Loans.empty, Loans.apply),   // f is a fold kit typed by the sources' events
  result: Loans.Schema,
  bound: { events: 10_000 },              // optional: refuse or warn beyond it (section 6)
  freshness: Freshness.INTERACTIVE,      // optional: the latency requirement (section 7)
})
```

**Why the fold takes a kit** (finding R2B-10, checked with `tsgo` and `tsc` 5.9). Written as
`fold: Fold.reduce(init, (s, e) => …)`, the lambda's `e` infers as `unknown`: TypeScript does not carry the event
type from `sources` into a context-sensitive lambda nested in a separate generic call. `fold: (f) => f.reduce(…)`
with `f: FoldKit<Event<T>>` checks on both compilers, and so does `Match.exhaustive` inside it. The curried form
`Query.make(name, { params, sources }).fold(…)` is the alternative T04 measures. Likewise `Query`, `Command`,
`Filter` and `Id` come from the registry they are typed by (`Model.kit(registry)` or `registry.query(…)`), never
as free functions that would need one global registry.

From that one definition the library derives: the one-shot answer, the live answer, the requirement a command
pins (section 5), the selection a device or replica syncs, and, later, a materialised table as a policy.

**Folds** (`Fold.*`), each with a deterministic order over the sources:

| Fold | Answer | Order-independent by construction |
|---|---|---|
| `exists()` | `boolean` | yes |
| `count()` | `number` | yes |
| `list(f)` | `ReadonlyArray<A>` in `(occurredAt, id)` order | yes (the order is part of the answer) |
| `reduce(init, step)` | `S` folded in `(occurredAt, id)` order | no: checked by `Verify.orderIndependent` (V04) |
| `rows(handlers)` | a `ModelTable` built through the intent algebra | yes, when the creating-event rule holds (T36a, finding B-09) |

`(occurredAt, id)` is a total order every store can produce, so a `reduce` gives the same answer everywhere even
when it is not order-independent; what V04 checks is that it does not depend on *arrival* order.

**A fold's answer does not depend on who holds keys.** Personal values reach a fold only as opaque `Personal<A>`
(`personal-data.md` §4), so an answer is the same on the hub and on a phone without the key, and before and after
erasure. **On a copy**, a query whose leaf can select a tag the copy holds only as stubs fails with
`BeyondHorizon` (warned at `Model.make`), never with a silent empty or partial answer (contract rule 1′).

**Role paths.** A `tracesTo` leaf names the backlink path it follows (`{ via: "book" }`); path-free lineage is
`anyRole`. With actor backlinks on every act (identity decision 4), path-free lineage matches events where the
person appears in another role (finding B-10). A leaf must name a path when its target tag is reachable from the
leaf's tag by more than one backlink path; the stores match on the stored backlink paths, which Postgres, the
key-value store and memory already keep (SQLite gains them in T23). Decision register DR-06.

#### 6. Bounds

A query may declare `bound: { events }`. Beyond it `run` fails with `QueryBoundExceeded` unless the query has a
materialisation policy (0.3), and `Model.make` warns about an exposed query with neither a bound nor a policy.
This is how "never wait on catch-up" stays honest: a cold fold over a million events is refused, not slow.

## Decisions that bind it

- **DR-07** — The query design is accepted and settles positions. Until positions land (T27a), `Answer.frontier` and the commit token carry the store head as a `Sequenced` value. (`docs/decisions/README.md` DR-07 (decided 2026-12-11); `docs/architecture/queries.md`)
- **DR-C** — `group` → `domain`; modules hide nothing; acyclic module graph; command invariants are "requirements". One vocabulary for the whole library. (`docs/decisions/2026-12-domains-and-vocabulary.md` (DR-C, DR-I))

- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The plan entry: `Model.kit(registry)`; `Model.make` checks every command's and query's tags are in the registry (refusal), every exposed query has a bound or a policy (`queries.md` §6, a warning), a query selecting a tag the model marks as a horizon-only copy warns (`BeyondHorizon`). The `rules` field is accepted and stored; V06 adds its static check.

**Out (later todos; do not start them):**

Rules' static checks (V06); manifests (L02).

## Done when

- A type test shows a query defined from one domain's kit cannot name another domain's tag.
- `Model.make` refuses a command whose emitted tag is not in the registry (test).
- The warnings are snapshot-tested. API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

new `src/Model.ts`, tests, `src/index.ts`, `examples/`.

## Risks and defaults

- "Domain's kit": a kit over a sub-registry; if sub-registries do not exist yet (modules are R06, later), a kit over a registry restricted by `domain` label is enough for the type test — say which.

## Working rules

These are the same in every thread file of milestone 0.1.

1. **Start.** `cd ~/work/oss/graph-eventstore && git fetch origin`, then work on the branch named at the top of this file, created from the latest `origin/main` (in a worktree of its own if the checkout is shared: `git worktree add -b <branch> ../graph-eventstore-<branch-suffix> origin/main`). Read this file, the plan's "For every todo" block (`docs/plans/2026-12-11-rebuild-plan.md`) and the files named under Context before changing anything. Line numbers quoted here are from 2026-12-10/11: verify them.
2. **Commit as you go**, in focused commits, staging paths explicitly. Never `--no-verify`. Follow your harness's commit-attribution rule.
3. **Keep the diff to this PR.** Change only what the todos above name. A behaviour change comes with a test that fails before it. A defect found outside scope goes in the PR body (and, if it is a store divergence, in `docs/architecture/module-analysis.md` §2 with a new bug id), not in the diff.
4. **Plan upkeep.** If this PR finishes, splits or adds a todo, update `docs/plans/2026-12-11-rebuild-plan.md` in the same PR (the plan-graph check from PR01 enforces it). A stored-structure change adds a numbered migration (after MG01); an API-report change adds a changeset (after REL01).
5. **Owner decisions.** Every decision this PR needs is quoted above and decided, unless a box at the top says otherwise. Where this file gives a default, take it and record it in the PR body. Only if you meet a choice that is genuinely the owner's and not covered here, ask with the question tool, citing this PR's row and the `DR-…` id; never decide an owner decision alone.
6. **Installs.** Do not install or download anything this file does not name; when you do install what it names, say so in the PR body.
7. **Finish.** `git fetch origin && git rebase origin/main`; run every command under "Done when" again and get them green; push (`--force-with-lease` after a rebase of a pushed branch).
8. **Progress row.** In `docs/plans/threads/0.1/README.md`, set this PR's row in the progress table to `merged`, with the PR link and this thread's link or id (the row reaches `main` only when the PR merges, so it is true there). If that table conflicts on rebase, keep every other row as on `origin/main` and only your row as yours.
9. **Open the PR** with `gh pr create --base main --title "<the PR title above>"`; the body names the todo ids, links this file (`docs/plans/threads/0.1/<this file>`), lists the checks run with their summary lines (the Postgres 16 and 17 lines for a SQL PR), every default taken from "Risks and defaults", and anything left undone.
10. **Report.** Your last message starts with one status line (`Done.`, `Needs you: <the one thing>.` or `Stopped: <why>.`), then the PR URL, the head SHA and the state of its checks.
