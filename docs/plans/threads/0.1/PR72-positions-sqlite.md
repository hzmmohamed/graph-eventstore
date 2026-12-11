# PR72: Positions in the SQLite store; old positional arguments removed

**PR title:** `feat(sqlite): positions in the SQLite store; old positional arguments removed (T27c)`  
**Branch:** `pr/72-positions-sqlite`  
**Todos:** T27c  
**Depends on:** [PR67](PR67-positions-callers.md), [PR69](PR69-positions-postgres.md)  
**Wave:** 15 · **Size:** M (1 d)  
**Unblocks:** [PR74](PR74-store-laws-3.md), [PR75](PR75-store-core-capabilities.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

The SQLite store issues and accepts positions, and with all three stores done, the old sequence-number arguments are removed from the contract.

## Context: what exists today

- PR65, PR67, PR69 are merged; SQLite cases are `it.fails` naming T27c; the contract still has the old positional arguments alongside positions.

### Builds on

- **PR67** (T27a (second half)): Positions: callers (commands, contexts, in-memory projector, sync cursors, projector reads).
- **PR69** (T27b): Positions in the Postgres store.

## Todos covered

### T27c. Positions in the SQLite store

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T27a, T27b · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md) (T27)

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T27. Positions in the contract and in all four stores

- **Goal:** implement T26; commands run on the key-value store.
- **Files:** `Cursor.ts` → `Position.ts`; `FineGrainedContext.ts` → `ReadContext.ts`; GESC; the read and
  conflict-check paths of the four stores; `ContextReads.ts`; `CommandBuilder.ts` (only where it reads
  `atSequence` and `lastSequenceNumber`); `InMemoryProjector.ts`; `SyncServer.ts` (cursors); `projector/*` call
  sites of `queryStream(filters, max, from)`; conformance suite.
- **In scope:** as designed. Sequence-number overloads stay available on stores that provide `Sequenced`
  (introduced as a type here, moved in T28). The key-value store implements `captureContext` and the conflict
  check; `KVGraphEventStore.test.ts`'s cases that pin the die are replaced.
- **Depends on:** T26, T21, T23, T24. **Blocks:** T28.
- **Done when:** `advisoryReadContract` and the conflict cases run on all four stores with no capability skip;
  `CommandBuilder.test.ts` runs on the key-value store.
- **Size:** XL. **Risk:** high. Split by store if needed: contract plus memory first, then one pull request per
  store, with the old positional arguments kept until the last one lands.

## Decisions that bind it

- **Contract rule 2** — Reads and contexts take an opaque `Position`; sequence numbers become the `Sequenced` capability. (`docs/decisions/2026-12-contract-rules.md` §2)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

SQLite positions (counter-based sequence numbers from PR32 inside an opaque value with an instance id in the layout record), then remove the old arguments from GESC and every store and caller. Sequence numbers stay reachable only through the `Sequenced` view (moved to a capability in T28).

**Out (later todos; do not start them):**

Capabilities as Layers (T28).

## Done when

- No `it.fails` names T27a/b/c; `advisoryReadContract` and the conflict cases pass on three stores with no capability skip; `CommandBuilder.test.ts` runs on every store it applies to.
- `grep` finds no old positional read signature in GESC. Postgres 16/17 and SQLite pass (paste summaries). API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/GraphEventStoreClientSqlite.ts`, `src/SqliteFilterSql.ts`, GESC, the other stores (signature removal), callers, tests.

## Risks and defaults

- None beyond the body.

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
