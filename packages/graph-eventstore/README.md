# graph-eventstore

Entity-less event sourcing over a graph event store, built with
[Effect-TS](https://effect.website). No aggregates, no streams-per-entity: a
single append-only log of content-addressed events, related to each other by
typed backlinks instead of being partitioned into per-entity streams.

Extracted from [RouteLab](https://github.com/transportforcairo/routelab-oss) — a transit-data
platform that has run production write and sync traffic on this engine since
2026 — and prepared here as a standalone package.

> **Status: beta, not yet published.** This README documents the package as
> it exists in RouteLab's monorepo today. See [Status](#status) before
> depending on it.

## Why not aggregates?

Traditional event sourcing partitions events into one stream per aggregate
(entity), because stream-based stores version-check a stream before
appending to it, and because a decade of DDD tutorials said that's where
consistency boundaries live. In practice this means every project starts
with a round of "what are our aggregates?" design sessions, and those
boundaries — once events are written against them — are expensive to change.

This library drops the partition. Every event lives in **one** stream.
Relationships between events are **backlinks**: a typed reference from a new
event to the event(s) that caused or scoped it. An entity's identity is
simply the id of the event that created it — there is no separate aggregate
id to invent and keep in sync.

```
Global event stream:
  BookAdded          { title: "Seeing Like a State" }
  MemberRegistered   { name: "Mary" }
  BookLoaned         { } ← backlinks: { book: BookAdded#1, member: MemberRegistered#1 }
  BookReturned       { } ← backlinks: { loan: BookLoaned#1 }
```

Backlinks compose into a DAG (directed acyclic graph) that gives you, for
free:

- **Causal history** — which events caused or enabled which other events.
- **Lineage queries** — "every `BookLoaned` that traces back to this book"
  (`LineageEventFilter`, `tracesTo`), without a join table.
- **Lifecycle enforcement** — a `BookReturned` can only reference a real
  `BookLoaned`; the DAG itself guarantees the parent exists.

Business rules that are _not_ about event relationships — uniqueness,
cardinality limits, "this book has no open loan" — are enforced separately,
as **requirements**: declarative, payload-based checks a command runs before
it emits. This split (DAG enforces relationships, requirements enforce payload
rules) is the library's one opinionated idea; everything else follows from
it.

## 5-minute example

A small library-loans domain. Full runnable version in
[`examples/library-loans.ts`](./examples/library-loans.ts), with its registry
and commands split one file per domain under [`examples/library/`](./examples/library/)
— run it with:

```sh
pnpm install
pnpm exec tsx examples/library-loans.ts
```

**1. Define events and their backlinks** with `EventRegistry`:

```ts
import { EventRegistry } from "graph-eventstore"
import { Schema as S } from "effect"

const registry = new EventRegistry()
	.add("BookAdded", {
		domain: "Catalog",
		payload: S.Struct({ title: S.String, isbn: S.String }),
		backlinks: {},
	})
	.add("MemberRegistered", {
		domain: "Catalog",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})
	.add("BookLoaned", {
		domain: "Lending",
		payload: S.Struct({}),
		backlinks: { book: "BookAdded", member: "MemberRegistered" },
	})
```

`EventRegistry` is immutable and chainable — each `.add()` returns a new,
more-typed registry. Backlinks can be a single tag, an array of tags
(a union — "this event's parent is either an `A` or a `B`"), or `opt(...)`
for an optional backlink. The registry also tracks **revisions**
(`.revisePayload()`, `.addBacklink()`, `.deprecate()`), so changing an event
never means editing its old definition in place.

**2. Append a sequence of related events** with `DraftEventChain`, naming
nodes so later ones can reference them without juggling ids by hand:

```ts
import { DraftEventChain } from "graph-eventstore"
import { EventStore } from "graph-eventstore"
import { InMemoryStoreLayer } from "graph-eventstore/memory"
import { Effect } from "effect"

const seed = DraftEventChain.create(registry)
	.add("book", {
		tag: "BookAdded",
		payload: { title: "Seeing Like a State", isbn: "978-0300078152" },
		backlinks: {},
	})
	.add("mary", {
		tag: "MemberRegistered",
		payload: { name: "Mary" },
		backlinks: {},
	})

const program = Effect.gen(function* () {
	const store = yield* EventStore
	const { namedIds } = yield* store.append(seed)
	// namedIds.book, namedIds.mary — typed EventIdBrands
})

Effect.runPromise(program.pipe(Effect.provide(InMemoryStoreLayer(registry))))
```

`DraftEventChain` is the composable builder for multi-event appends:
`add(name, event)` adds a named node, `add(event)` an anonymous one. Nodes
can reference earlier named nodes (`ctx.refs`), declare input slots a caller
must fill (`ctx.input`), or take an id directly. Chains `compose()` into each
other and `concat([a, b])` together (`concat(chains, { names: "indexed" })`
for a batch built at runtime, each chain's names becoming `"<index>:<name>"`),
and the whole thing type-checks — `store.append` only accepts a chain with no
unfilled slots.

**3. Query by lineage** instead of joining tables:

```ts
import { makeLineageEventFilter } from "graph-eventstore"
import { Stream } from "effect"

const filter = makeLineageEventFilter(registry, "BookLoaned", {
	tracesTo: { BookAdded: [namedIds.book] },
})

const loans = yield * store.query(filter).pipe(Effect.flatMap(Stream.runCollect))
```

This returns every `BookLoaned` event whose backlinks trace back (directly
or transitively) to that one `BookAdded` event — no `loans` table, no
`book_id` foreign key, just a walk over the DAG. `LineageEventFilter` also
supports JSON-Logic payload predicates, compiled to SQL where the backing
store supports it.

### Filters

A read, a count, a subscription and each entry of a command's context take one
**filter expression**: a leaf (`makeLineageEventFilter`) or an explicit
combination of expressions. There is no implicit meaning for a list of filters.

```ts
import { Filter, makeLineageEventFilter } from "graph-eventstore"

// Any of the parts, each evaluated on its own.
const activity = Filter.or(
	makeLineageEventFilter(registry, "BookLoaned", { tracesTo: { BookAdded: [book] } }),
	makeLineageEventFilter(registry, "BookReturned", {
		payload: { "==": [{ var: "condition" }, "damaged"] },
	})
)

// Every part at once.
const longLoansOfBook = Filter.and(
	makeLineageEventFilter(registry, "BookLoaned", { tracesTo: { BookAdded: [book] } }),
	makeLineageEventFilter(registry, "BookLoaned", { payload: { ">": [{ var: "days" }, 14] } })
)

// Several tags with the same narrowing: exactly an `or` of one leaf per tag.
const history = Filter.tag(registry, ["BookLoaned", "BookReturned"], {
	tracesTo: { BookAdded: [book] },
})
```

- **Each leaf on its own.** A leaf matches on its own tag, `occurredAt` window,
  `ids`, payload predicate and `tracesTo` lineage. Lineage is never pooled
  across leaves: `Filter.or(leaf tracing to n1, leaf tracing to n2)` reads
  both lineages' events. Within one leaf, several ids under one `tracesTo` key
  mean "all of them".
- **Role paths.** `tracesTo: { Account: { ids: [a], via: "courier" } }`
  matches events that reach `a` through the `courier` backlink (dot-separate
  the keys for a longer path, `"shift.courier"`). When the ancestor's tag is
  reachable from the leaf's tag by more than one backlink path, the leaf must
  name one with `via` or say `{ ids: [a], anyRole: true }`;
  `makeLineageEventFilter` refuses a bare list there. Until the SQL filter
  compilers land, SQLite and Postgres match a role path as `anyRole` (a
  superset).
- **No `not`.** Absence is an answer (`count` is 0), not a filter.
- **A predicate that throws fails the read**; it is never taken as "no match".
- `filterMatcher(expr)` is the reference semantics every store follows.

## Domains

Each tag may carry a `domain` label (`.add("BookLoaned", { domain: "Lending", ... })`);
it is documentation, never read at run time. `DomainMap.domainMap(registry, { commands })`
derives each domain's tags, the foreign tags it links (imports) and its tags linked from
outside (surface), the edges between domains with the backlinks behind them, any cycles
(with the links to move to break each) and the domains each command emits into; it
renders as Mermaid (`toMermaid`), Graphviz (`toDot`) or Markdown (`toMarkdown`).
`DomainLint.checkDomainMap(map, baseline, rules)` compares the map with a checked-in
baseline file (`DomainLint.baselineOf(map)`), so a new cross-domain link, a stale entry
or a new cycle fails with the exact line to add or remove, and optional rules such as
`{ deny: ["Lending", "Catalog"] }` hold regardless; `DomainLint.expectDomainMap(registry,
{ baselinePath })` does it from a test and rewrites the file when
`GES_UPDATE_DOMAIN_BASELINE=1`. The library example's map, as `toMermaid` renders it:

```mermaid
flowchart LR
  d0["Catalog"]
  d1["Lending"]
  d1 -->|2| d0
```

To split a large registry and its command files one file per domain with
today's API (the chain continued across files, seam events in the linking
domain's file, one `CommandRegistry`, the map picking the order), see the guide
[One file per domain](./docs/guides/registry-by-domain.md).

## The three stores

One `EventStore` service, three
interchangeable backends. The memory store is a subpath of this package; the
SQLite and Postgres stores are packages of their own, each with its driver as
a peer dependency, so you only pull in the driver you need:

| Store        | Import                      | Use it for                                                                                                                           |
| ------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **Memory**   | `graph-eventstore/memory`   | Tests, examples, anything that doesn't need to survive a process restart.                                                            |
| **SQLite**   | `graph-eventstore-sqlite`   | A single-process server or an embedded/offline-capable app that wants a real file on disk without running Postgres.                  |
| **Postgres** | `graph-eventstore-postgres` | Production: a server backing multiple clients, `LISTEN`/`NOTIFY` push subscriptions, full lineage-filter-to-SQL compilation.         |

Swapping stores is a layer swap — the rest of your code (registry, commands,
chains, queries) is store-agnostic, and the same `EventRegistry` and
`EventStore` service type work against all three.

The key-value store (`graph-eventstore/kv`) is removed until 0.2, which rebuilds
it on the 0.1 store contract.

> **Note:** the Postgres store's live subscription uses PostgreSQL
> `LISTEN`/`NOTIFY`. If you put PgBouncer in front of it, use session mode
> (or skip PgBouncer) for the event-store connection — transaction mode
> returns connections to the pool between transactions and silently drops
> the `LISTEN` registration.

## Commands and requirements (`CommandRegistry`)

A `CommandRegistry` wraps an `EventRegistry` and gives you declarative
commands: an input schema, named `.require(...)` requirements (reusable,
each its own lineage-filtered read), and a handler that
builds a `DraftEventChain`.

```ts
import { CommandRegistry, Requirement, type ErrorsOf, type InputOf } from "graph-eventstore"

const cmdRegistry = new CommandRegistry(registry)

const BookIsAvailable = Requirement.make(cmdRegistry, {
		name: "Book is available",
		description: "The book has no open loan.",
		errorTypeName: "BookAlreadyLoaned",
		defaultMessage: "This book is already on loan.",
	})
	.input(S.Struct({ book: S.String }))
	.filters(({ book }) => ({ loans: openLoansForBook(book) }))
	.validate((_input, context) =>
		Effect.gen(function* () {
			const rows = yield* Stream.runCollect(context.loans)
			return rows.length === 0 // true passes, false (or a Requirement.Refused) rejects
		})
	)

const loanBookCmd = cmdRegistry
	.defineCommand("LoanBook", { version: "1.0.0" })
	.withInput(S.Struct({ book: S.String, member: S.String }))
	.emits(["BookLoaned"])
	.require("available", BookIsAvailable, (p) => ({ book: p.book }))
	.handler(({ payload }, chain) =>
		chain.add("loan", {
			tag: "BookLoaned",
			payload: {},
			backlinks: { book: payload.book, member: payload.member },
		})
	)
	.build()

// The command registry is an immutable value: `add` returns a new one whose
// type records the command by name. A name already added does not compile.
const commands = cmdRegistry.add(loanBookCmd)
type LoanInput = InputOf<typeof commands, "LoanBook"> // { readonly book: string; readonly member: string }
type LoanErrors = ErrorsOf<typeof commands, "LoanBook"> // "BookAlreadyLoaned"
// EmitsOf<…> is "BookLoaned"; ReplyOf<…> is the `.reply(schema)` type, `undefined` here.
```

A command may `.require` a requirement defined against another registry
(a rule one domain owns over its own tags): it runs over the one store, and
its context in the handler is typed by the requirement's registry.

A requirement's filtered reads are **deduplicated and memoized** within one
command execution: two requirements (or a requirement and a `.query()`)
that read the same lineage filter read it once, not twice. Requirements only
ever see the command's **payload** plus whatever their filters pull from the
store — this is the rule of thumb for the whole library: _if it's about
event relationships, the DAG enforces it; if it's about payload contents,
a requirement enforces it._ A backlink guarantees its parent event exists,
scoped and ordered correctly — it says nothing about that parent's current
state (not retracted, not superseded), which is what requirements like
`BookIsAvailable` check.

Note two things that surprise people the first time: a command's error
outcome is a value (`Result`'s `Failure`/`Success`), not an `Effect` failure
— `yield* cmd.execute(...)` resolves successfully either way, and you check
`result._tag`. And two calls to the same command with **identical** payload,
backlinks and timestamp produce the **same event id** (content-addressed) —
that's a feature (two devices recording the same fact converge on one
event), not a duplicate-submission bug, so a demo meant to show a rejected
_second_ attempt needs that attempt to actually differ (see the Tom/Mary
example in `examples/library-loans.ts`).

## Limits and status

- **Beta, RouteLab-internal today.** This code has run production write and
  sync traffic inside RouteLab since 2026, but it has not shipped a single
  npm release, has no independent semver history, and its test suite today
  runs inside RouteLab's monorepo (some integration tests need a real
  Postgres; most do not).
- **A real dependency is not yet on npm.** `LineageEventFilter`'s
  JSON-Logic-to-SQL compilation (used by the Postgres and SQLite stores) is
  implemented in a sibling package, `json-logic-effect`, currently a
  workspace-only package inside RouteLab's monorepo. This needs to ship to
  npm (or be vendored) before `graph-eventstore` can be installed outside
  that monorepo.
- **`effect-wide-event`'s licence should be reconfirmed** before a real
  release — its npm listing shows no licence field, though its README states
  MIT. Only the unpublished projector code depends on it; no published entry
  point loads it.
- **Peer dependency on `effect`** is pinned to the major version this
  package was built against (`^4.0.0`); Effect 4 is a recent major and its
  own API still moves (for instance, a command's error channel is
  represented as a `Result` value rather than an `Effect` failure — see
  above).
- **Not exported at all in 0.1:** the projector builders (relational,
  in-memory and declarative), projector leases and setup, the
  replication/sync protocol and its ports (`SyncServer`, `SyncClient`,
  `SyncQueue`, `SyncInbox`, `SyncStatus`, `Replicator`, `ReplicationStream`,
  `PushScheduler`, …) and `DisplayAlias` (DR-15). They stay in the source
  tree, compiled and tested, but no entry point exports them: the root
  (`graph-eventstore`) exports the core and `./memory` the memory store;
  `graph-eventstore-sqlite` and `graph-eventstore-postgres` are the SQL
  stores. The `./internal` entry is the store packages' kit, not public API.
  Sync is rebuilt in 0.2, projections in 0.3.
- **The package name used in this README** (`graph-eventstore`, unscoped
  imports) matches the workspace package as it exists in RouteLab's
  monorepo today. The actual published name (likely `@routelab/graph-
eventstore` or an unscoped name on npm, once RouteLab's npm org exists)
  is not yet decided — see the open-source inventory plan for context.

## Credits

Built by the [RouteLab](https://github.com/transportforcairo/routelab-oss) / Transport for Cairo
team.

### Origins: Ralf Westphal's articles

The central ideas of this library come from Ralf Westphal's writing, where the
RouteLab team first encountered them: event sourcing without aggregates or
entities, one event stream, per-command consistency, and events scoped by the
events they reference. The library is an implementation of those ideas (with
its own additions: content-addressed ids, typed backlinks, a transitive lineage
index). Read these first:

- [True Agility Requires Event Sourcing](https://ralfwestphal.substack.com/p/true-agility-requires-event-sourcing): why aggregates and a single model block incremental development, and why events don't.
- [Command Context Consistency](https://ralfwestphal.substack.com/p/command-context-consistency): each command defines the slice of history it must be consistent with, instead of an aggregate boundary. This is the model behind the command registry and its requirements.
- [Slice me nice](https://ralfwestphal.substack.com/p/slice-me-nice): features as command and query slices that share only the event stream.
- [Scoping Events](https://ralfwestphal.substack.com/p/scoping-events): hierarchical chains of events instead of domain models. Events reference the events that scope them, which became this library's backlinks and its event DAG.

[`docs/concepts/01-event-sourcing-distilled.md`](./docs/concepts/01-event-sourcing-distilled.md)
is a distillation of the four articles with notes on where this library differs.

## License

MIT — see [LICENSE](./LICENSE).
