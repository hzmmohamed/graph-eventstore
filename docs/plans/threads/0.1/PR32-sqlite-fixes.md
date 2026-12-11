# PR32: SQLite: delivery, counter sequence, cache, bound parameters, insert chunking

**PR title:** `fix(sqlite): delivery after commit, counter sequence numbers, cache, bound parameters, insert chunking (T09)`  
**Branch:** `pr/32-sqlite-fixes`  
**Todos:** T09  
**Depends on:** [PR17](PR17-layout-version-migrations.md), [PR24](PR24-conformance-cases.md)  
**Wave:** 5 · **Size:** M+ (1½ d)  
**Unblocks:** [PR40](PR40-pg-filter-compiler.md), [PR41](PR41-sqlite-filter-compiler.md), [PR63](PR63-sqlite-decodes.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Fix B8, B11, B22 and SQLite's half of B6: subscribers hear only rows actually inserted and only after commit; sequence numbers come from a counter so a deleted number is never reused; deletes invalidate the cache; every id and tag is a bound parameter; append is one chunked insert.

## Context: what exists today

- `src/GraphEventStoreClientSqlite.ts` (SQ, 2,348 lines): `append` near 1798, `insertReplicatedEvent` near 1006-1009, `MAX + 1` near 874, interpolations at 485, 637, 933, 990-992, 1054, 1230, index names 364-380, `subscribeToLatestSequence` 2163-2177, the live path 1979-1987, failed lookups cached near 240. Verify every line.
- PR24 pinned `B8` and the delete/resume cases as `it.fails` on SQLite; PR17's runner exists for the index rename migration.

### Builds on

- **PR17** (MG01): Layout version per store and one migration runner.
- **PR24** (T03 (second half)): Conformance: new cases pinned with bug ids (B1–B4, B8–B10, B20, order, idempotence).

## Todos covered

### T09. SQLite: delivery, sequence numbers, cache, parameters

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** MG01, T03 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Its sequence-number and delivery fixes are needed for the SQLite store published in 0.1, whatever C04 later rewrites (C-05 considered and kept).
- **Also (second-pass scope note):** SQLite append as one bound `sql.insert(rows)`, chunked by bound-parameter count (make the chunk size an option; a Durable Object allows 100)
- **Also (Effect 4.2.1 note):** If `Migrator` is taken, a baseline migration may be numbered `0`: the skip of id `0` was fixed in 4.1.6
- **Review round 2:** Depends on T03, which creates the `it.fails` markers for `B8` its done-when turns green (R2C-11).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T09. SQLite: delivery, sequence numbers, cache, parameters

- **Goal:** fix `B8`, `B11`, `B22`, and SQLite's half of `B6`.
- **Files:** SQ only, plus cases in the conformance suite.
- **In scope:** publish to subscribers only for rows actually inserted, and after the transaction commits
  (`append` near 1798; `insertReplicatedEvent` near 1006-1009). Allocate sequence numbers from a counter in
  `<table>_schema_meta` so a deleted number is never reused (today `MAX + 1`, near 874). `deleteEvents`
  invalidates the event cache; lookups that fail are not cached. Bind ids and tags as parameters everywhere they
  are interpolated (485, 637, 933, 990-992, 1054, 1230). Prefix index names with the table name (364-380), with a
  migration. Subscribe before reading the head in `subscribeToLatestSequence` (2163-2177). In the live path,
  filter by tag before decoding and migrating (1979-1987). One span prefix, `graph_eventstore.sqlite.*`.
- **Out of scope:** payload decoding (T24); layers (T21).
- **Done when:** the `it.fails` markers for `B8` and the new cases "delete the head, append, resume from a saved
  cursor delivers the new event" and "getById after delete fails with `EventNotFoundError`" pass on SQLite.
- **Size:** M. **Risk:** medium.

## Decisions that bind it

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The body and its notes: SQLite append as one bound `sql.insert(rows)` chunked by bound-parameter count (chunk size an option, default fitting SQLite's limit; a Durable Object allows 100); index rename as a numbered migration; one span prefix `graph_eventstore.sqlite.*`.

**Out (later todos; do not start them):**

Payload decoding (T24, PR63); layers; the filter compiler (PR41).

## Done when

- The `it.fails` markers for `B8` and the cases "delete the head, append, resume from a saved cursor delivers the new event" and "getById after delete fails with `EventNotFoundError`" are removed and pass on SQLite.
- A test shows a lookup that failed is retried (not cached).
- SQLite tests pass; Postgres suite unaffected (paste summaries). API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/GraphEventStoreClientSqlite.ts`, the migrations module, conformance case files, `src/test/SqliteGraphEventStore.test.ts`.

## Risks and defaults

- Publishing after commit: if the store's transaction API makes "after commit" awkward, collect rows in the transaction and publish in an `Effect.ensuring` after it succeeds; never inside.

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
