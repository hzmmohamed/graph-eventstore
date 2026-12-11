# PR42: Query, Fold (kit form) and the one-shot reference engine

**PR title:** `feat(queries): Query and Fold (kit form) and the one-shot reference engine (Q02)`  
**Branch:** `pr/42-query-fold-engine`  
**Todos:** Q02  
**Depends on:** [PR02](PR02-decision-notes.md), [PR33](PR33-filter-combinators.md)  
**Wave:** 6 · **Size:** M+ (1½ d)  
**Unblocks:** [PR46](PR46-requirements-are-queries.md), [PR47](PR47-query-registry.md), [PR54](PR54-order-independence.md), [PR68](PR68-rules-1.md), [PR70](PR70-read-your-writes.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Queries become the one read concept: a `Query` has a name, parameters, sources (a filter expression from the parameters) and a fold; `Model.kit`-style definitions are typed by the registry; a one-shot reference engine runs a query against any store and returns an answer with a frontier (the store head as a `Sequenced` value until positions land).

## Context: what exists today

- `docs/architecture/queries.md` §1–3 is the design (copied below); §4's positions are not yet implemented, so the frontier is `Sequenced` (DR-07).
- PR33 delivered the filter expression and role paths; `queryStream` is today's read (T28 renames it to `query` later, PR77).
- PR09 introduced the `Sequenced` stand-in type: reuse it.

### Builds on

- **PR02** (Q01, PD01, L01): Decision notes: deployment-boundary note (L01), the signatures T27 changes (Q01), designs marked accepted (PD01).
- **PR33** (T22): Filter combinators, role paths, reference matcher; signatures in the three stores.

## Todos covered

### Q02. `Query` and `Fold`, and the reference engine (one-shot)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** Q01, T22; DR-07 · **detail** [`architecture/queries.md`](../../../architecture/queries.md) §1–3
- **Review round 2:** `Query.make` is reached from the registry's kit; the fold takes a kit typed by the sources (`fold: (f) => f.reduce(…)`, R2B-10). Until T27a, `Answer.frontier` carries the store head as a `Sequenced` value (DR-07). `Fold.rows` (the intent algebra, T36a) is out of scope. Written on `queryStream`; T28 renames the call.

**Detailed body:**

From `docs/architecture/queries.md`, §1, §2, §3 (copied; if the file has changed since, the file wins):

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

#### 2. An answer

```ts
interface Answer<A> {
  readonly value: A
  readonly frontier: Frontier          // what the answer includes (section 4); until positions land (T27a), the
                                       // store head as a `Sequenced` value, replaced by a position in T27a
  readonly pendingLocal?: number       // on a device: how many of the folded events are not yet acknowledged by the hub
}
```

Provenance (the ids folded) is available as `Queries.explain`, not on every answer.

#### 3. Running

| Call | Meaning |
|---|---|
| `Queries.run(q, params)` | Fold the sources as of the store's current head |
| `Queries.run(q, params, { after: token })` | The answer includes every event the token names (read-your-writes) |
| `Queries.run(q, params, { upTo: frontier })` | The answer as of a frontier (used by `Verify` and by reproducible reports) |
| `Queries.watch(q, params)` | A stream of answers; one subscription per `(query, params)` however many watchers. Milestone 0.2 (U03), with its first consumers; 0.1 ships `run` only |

The reference engine (Q02) folds `store.query(sources)` in process; it is the oracle every faster path (fold
caches, SQL accelerators) is tested against.

## Decisions that bind it

- **DR-07** — The query design is accepted and settles positions. Until positions land (T27a), `Answer.frontier` and the commit token carry the store head as a `Sequenced` value. (`docs/decisions/README.md` DR-07 (decided 2026-12-11); `docs/architecture/queries.md`)
- **Contract rule 3** — There is no implicit meaning for a list of filters: filters combine only through explicit combinators, each leaf evaluated on its own (tag, window, ids, predicate, lineage). `Filter.tag("A", "B")` means any of the tags with the same narrowing. (`docs/decisions/2026-12-contract-rules.md` §3 (DR-B))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`queries.md` §1–3 within the round-2 note: `Query.make` reached from a registry kit (`queryKit(registry)` or `registry.query`; MD01 assembles `Model.kit` later), the fold takes a kit typed by the sources' events (`fold: (f) => f.reduce(…)`), `Answer` with `value` and `frontier`; the engine reads the sources with `queryStream` and folds. Written on `queryStream`.

**Out (later todos; do not start them):**

`Fold.rows` (the intent algebra, T36a, 0.3); requirements as queries (Q04); the query registry (Q05); read-your-writes (Q03); live queries (U03, 0.2).

## Done when

- The worked example of `queries.md` §12 (or the `OpenLoans` query of §1) runs against the memory, SQLite and Postgres stores with equal answers.
- A type test: a fold over sources `Filter.tag("BookLoaned", "BookReturned")` sees only those events' payload types.
- Postgres 16/17 and SQLite pass (paste summaries). API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

new `src/Query.ts`, `src/Fold.ts`, `src/QueryEngine.ts` (or one `Query.ts`), tests, `src/index.ts`.

## Risks and defaults

- Bench the fold-kit type against PR10's numbers; if it is over budget, use the fallback `RESULTS.md` names and say so.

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
