# PR40: Postgres filter compiler (one WHERE builder, windows in conflicts)

**PR title:** `feat(postgres): one filter compiler — one WHERE builder for reads, counts and conflicts; windows in conflicts (T23, Postgres half)`  
**Branch:** `pr/40-pg-filter-compiler`  
**Todos:** T23 (Postgres half)  
**Depends on:** [PR12](PR12-pg-query-once.md), [PR32](PR32-sqlite-fixes.md), [PR33](PR33-filter-combinators.md)  
**Wave:** 6 · **Size:** M+ (1½ d)  
**Unblocks:** [PR45](PR45-json-logic-operators.md), [PR57](PR57-store-laws-2.md), [PR65](PR65-positions-contract-memory.md), [PR82](PR82-split-store-files.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Postgres `queryStream`, `queryCount` and the conflict check build their WHERE clause from one `compileFilter(expr, bounds)`, rendering `or`/`and` and each leaf (tag, window, ids, predicate, lineage, role paths on stored backlink paths). Fixes the Postgres half of B2 and B4.

## Context: what exists today

- PG builders near 341-391 and 1125-1404, `checkConflicts` near 1230-1290 (`sql\`true\`` near 1268 for an empty context), the batched `captureContext` near 3330-3414, `subscribe`'s matcher near 3177 (matches on the decoded payload today). Verify lines; PR12 removed the double execution.
- PR33 introduced the filter expression and marked Postgres cases `it.fails` naming this half.

### Builds on

- **PR12** (T05): Postgres: run every query once.
- **PR32** (T09): SQLite: delivery, counter sequence, cache, bound parameters, insert chunking.
- **PR33** (T22): Filter combinators, role paths, reference matcher; signatures in the three stores.

## Todos covered

**This PR's part:** The Postgres half: new `src/PostgresFilterSql.ts`; the three callers use it; conflict checks honour windows; an append validated against a context with no pinned filter does not conflict; `introspectSchema` cached per tag; `subscribe` matches on the stored payload; lineage leaves with a role path match on stored backlink paths (B-10).

### T23. One SQL filter compiler per SQL store, following the rule

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** T22, T05, T09 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Lineage leaves match on stored backlink paths when they name a role path; SQLite gains `backlink_paths` (B-10).
- **Review round 2:** Lands as two PRs, one per SQL store (Postgres; SQLite with `backlink_paths` as a numbered migration).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T23. One SQL filter compiler per SQL store, following the rule (track B)

- **Goal:** `queryStream`, `queryCount` and the conflict check of each SQL store build their WHERE clause from one
  function; fix the SQL half of `B2` and of `B4`.
- **Files:** PG (the builders near 341-391 and 1125-1404, `checkConflicts` near 1230-1290, the batched
  `captureContext` near 3330-3414, `subscribe`'s matcher near 3177); SQ (462-663, 740-813, 495-556, 2004-2012);
  new `PostgresFilterSql.ts` and `SqliteFilterSql.ts` beside them.
- **In scope:** `compileFilter(expr, bounds)` renders the combinator tree (`or` → `OR`, `and` → `AND`) where each
  leaf is that filter's tag, window, ids, predicate and lineage; used by all three callers. Conflict checks honour windows. An append
  validated against a context with no pinned filter does not conflict (today `sql\`true\``, PG near 1268; `1=1`
  in SQ). `introspectSchema` results are cached per tag (today computed per filter per query). `subscribe`
  matches on the stored payload in both SQL stores (Postgres today matches on the decoded one).
- **Out of scope:** JSONLogic operators (T25).
- **Depends on:** T22; T05 and T09 merged first (same regions).
- **Done when:** the `it.fails` markers for `B2` and `B4` are gone on Postgres and SQLite; a differential test
  appends random events and compares `queryStream`, `queryCount` and `filterMatcher` over the memory store for
  random filter lists.
- **Size:** L. **Risk:** high (query plans change on Postgres: compare `EXPLAIN` for the three most common shapes
  — one filter with lineage, many filters same tag, payload predicate with an expression index — before and
  after, and put the plans in the pull request).

## Decisions that bind it

- **Contract rule 3** — There is no implicit meaning for a list of filters: filters combine only through explicit combinators, each leaf evaluated on its own (tag, window, ids, predicate, lineage). `Filter.tag("A", "B")` means any of the tags with the same narrowing. (`docs/decisions/2026-12-contract-rules.md` §3 (DR-B))
- **DR-06** — Role paths in lineage: `tracesTo(x, { via })`, path-free lineage written `anyRole`; a leaf names a path when its target is reachable by more than one; conflict keys are `(tag, role path, anchor)`. (`docs/decisions/README.md` DR-06 (decided))
- **DR-01** — `Filter.not` does not ship in the first cut. Absence is a query answer (`Fold.count` is 0). (`docs/decisions/README.md` DR-01 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The part above, a differential test (random events and random filter expressions: `queryStream`, `queryCount` and `filterMatcher` over the memory store agree), and `EXPLAIN` plans before and after for the three common shapes (one filter with lineage, many filters same tag, payload predicate with an expression index) pasted in the PR body.

**Out (later todos; do not start them):**

SQLite (PR41); JSONLogic operators (T25).

## Done when

- The Postgres `it.fails` markers for `B2`, `B4` and those naming this half are gone.
- The differential test passes at a stated run count on Postgres 16 and 17 (paste summaries).
- The three `EXPLAIN` plans are in the PR body with a sentence on any regression.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

new `src/PostgresFilterSql.ts`, `src/GraphEventStoreClientPostgres.ts`, a differential test, conformance cases.

## Risks and defaults

- A plan regression on lineage queries: if the new SQL loses an index, keep the old shape for the single-leaf case and say so.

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
