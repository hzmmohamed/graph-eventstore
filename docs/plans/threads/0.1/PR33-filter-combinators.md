# PR33: Filter combinators, role paths, reference matcher; signatures in the three stores

**PR title:** `feat(filters): filter combinators, role paths and the reference matcher; signatures in the three stores (T22)`  
**Branch:** `pr/33-filter-combinators`  
**Todos:** T22  
**Depends on:** [PR24](PR24-conformance-cases.md)  
**Wave:** 5 · **Size:** M+ (1½ d)  
**Unblocks:** [PR40](PR40-pg-filter-compiler.md), [PR41](PR41-sqlite-filter-compiler.md), [PR42](PR42-query-fold-engine.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Replace the implicit list of filters with an explicit filter expression (leaves plus `or` and `and`), add role paths (`tracesTo(x, { via })`, path-free written `anyRole`), and make `filterMatcher(expr)` the reference semantics. Every read, count, subscription and context signature on the three stores takes the expression. The SQL stores evaluate an `or` through today's builder until their compilers land (PR40, PR41).

## Context: what exists today

- `src/FilterMatch.ts` (97 lines) pools lineage across filters at 64-80 and turns a throwing predicate into "no match" at 23-27. `src/LineageEventFilter.ts` (200 lines) defines the filter and the unused `GetLineageUnion`. `src/test/FilterMatch.test.ts`.
- GESC signatures take `ReadonlyArray<filter>`; the three stores implement them; callers in `CommandBuilder.ts`, `ContextReads.ts`, projectors, sync.
- PR24 pinned `B2` multi-filter cases as `it.fails`.

### Builds on

- **PR24** (T03 (second half)): Conformance: new cases pinned with bug ids (B1–B4, B8–B10, B20, order, idempotence).

## Todos covered

### T22. Filter combinators, role paths and their reference matcher

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T01, T03; DR-01, DR-06 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Adds role paths: `tracesTo(x, { via })`, path-free written `anyRole` (B-10, DR-06). `not` does not ship (DR-01).
- **Review round 2:** Sized M (R2C-25). Changes the filter type in every read, count, subscription and context signature on memory, SQLite and Postgres and their callers; until T23's two halves land, the SQL stores compile an `or` by evaluating leaves through today's builder, and cases they cannot yet answer are `it.fails` with T23's id (the parts rule, "For every todo").

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T22. Filter combinators and their reference matcher (track B)

- **Goal:** the semantics of `B2`, decided in T01 (decision 3), implemented where it is defined.
- **Files:** `FilterMatch.ts`, `LineageEventFilter.ts` (doc of the rule; delete the unused `GetLineageUnion`),
  `src/test/FilterMatch.test.ts`, Mem and KV call sites if they pre-pool lineage, `README.md` (the filters
  section).
- **In scope (rule 3 of `docs/decisions/2026-12-contract-rules.md`: explicit combinators, no implicit list):** a
  filter expression type (leaf filters plus `or` and `and`; decide and document whether `not` ships now) replaces
  `ReadonlyArray<filter>` in reads, counts, subscriptions and contexts; `filterMatcher(expr)` is the reference
  semantics; each leaf is matched on its own tag, window, ids, predicate and `tracesTo`. Remove the pooling at
  `FilterMatch.ts:64-80`. Callers that passed a list migrate to `or(...)` explicitly.
  Within one filter, several ids under one `tracesTo` key keep meaning "all of them" (state it in the doc).
  A predicate that throws during evaluation is a failure, not "no match" (`FilterMatch.ts:23-27`).
- **Out of scope:** the SQL stores (T23); the operator set (T25).
- **Depends on:** T01, T03. **Blocks:** T23.
- **Done when:** `FilterMatch.test.ts` has a table of cases including two filters with different `tracesTo`
  (union) and two filters with different predicates; the memory and key-value stores pass the multi-filter
  conformance cases.
- **Size:** S. **Risk:** medium (a read-semantics change; RouteLab call sites that relied on pooling must be found
  with a grep for multi-filter `queryStream` calls and listed in the pull request).

## Decisions that bind it

- **Contract rule 3** — There is no implicit meaning for a list of filters: filters combine only through explicit combinators, each leaf evaluated on its own (tag, window, ids, predicate, lineage). `Filter.tag("A", "B")` means any of the tags with the same narrowing. (`docs/decisions/2026-12-contract-rules.md` §3 (DR-B))
- **DR-01** — `Filter.not` does not ship in the first cut. Absence is a query answer (`Fold.count` is 0). (`docs/decisions/README.md` DR-01 (decided 2026-12-11))
- **DR-06** — Role paths in lineage: `tracesTo(x, { via })`, path-free lineage written `anyRole`; a leaf names a path when its target is reachable by more than one; conflict keys are `(tag, role path, anchor)`. (`docs/decisions/README.md` DR-06 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The body as amended: `not` does not ship (DR-01); role paths (`tracesTo(x, { via })`, `anyRole`; a leaf names a path when its target is reachable by more than one; DR-06); `Filter.tag("A", "B")` means any of the tags with the same narrowing (DR-B). The parts rule: Postgres and SQLite compile an `or` by evaluating each leaf through today's builder (or by matching in memory after a coarse SQL read) so everything compiles, and cases they cannot yet answer are `it.fails` with `T23` and the half (PR40 Postgres, PR41 SQLite). The memory store passes the multi-filter cases. Callers that passed a list migrate to `or(...)` explicitly; list them in the PR body.

**Out (later todos; do not start them):**

The SQL compilers (PR40, PR41); the operator set (T25); stored backlink paths (PR40/PR41 compile role paths).

## Done when

- `FilterMatch.test.ts` has a table including two filters with different `tracesTo` (union), two with different predicates, `and` of two leaves, a role-path leaf, `anyRole`, and a throwing predicate (a failure).
- The memory store passes the multi-filter conformance cases (their `B2` markers removed on memory); SQL stores carry `it.fails` naming T23's halves where needed.
- Postgres 16/17 and SQLite suites pass (paste summaries). API report and changeset (with the list-to-`or` migration) updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/FilterMatch.ts`, `src/LineageEventFilter.ts`, GESC, the three store files (signatures), `src/CommandBuilder.ts`, `src/ContextReads.ts`, projector and sync callers (signatures only), `src/test/FilterMatch.test.ts`, conformance cases, `README.md` (filters section).

## Risks and defaults

- Sized M+; the signature change is wide. Do it mechanically: introduce the expression type, convert each signature, then callers; keep behaviour on the SQL stores as today except where the new type forces it.
- Within one filter, several ids under one `tracesTo` key keep meaning "all of them" (state it in the doc comment).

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
