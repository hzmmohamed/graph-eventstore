# PR56: Reader and writer derived from one instance

**PR title:** `refactor(stores): reader and writer derived from one instance (T20)`  
**Branch:** `pr/56-reader-writer-derived`  
**Todos:** T20  
**Depends on:** [PR50](PR50-pending-chains.md)  
**Wave:** 9 · **Size:** M (1 d)  
**Unblocks:** [PR60](PR60-memory-store-strict.md), [PR75](PR75-store-core-capabilities.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Fix B9: the reader and writer services are `Pick`s of the store service, and each store builds one instance and exposes three services from it, so a reader view hears what the writer appended.

## Context: what exists today

- GESC: `EventStoreReader`, `EventStoreWriter`, `projectLayer`; layers `InMemoryReaderLayer`/`InMemoryWriterLayer` (`GraphEventStoreClientMemory.ts`, `memory.ts`), `SqliteReaderLayerWith`/`SqliteWriterLayerWith`/`SqliteStoreLayer`/`SqliteStoreLayerWith`, `PostgresReaderLayer`/`PostgresWriterLayer`. PR24 pinned `B9`.

### Builds on

- **PR50** (T19 (second half)): Shared pending-chain builder and isPending.

## Todos covered

### T20. Reader and writer are derived; no second store instance

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T19 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** No aliases kept before 0.1 (C-05).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T20. Reader and writer are derived; no second store instance (track A)

- **Goal:** fix `B9`; remove the hand-copied service types.
- **Files:** GESC (`EventStoreReader`, `EventStoreWriter`, `projectLayer`; new `readerOf`, `writerOf`), the layer
  sections of the four stores, `memory.ts`, `sqlite.ts`, `kv.ts`, `postgres.ts`, conformance cases.
- **In scope:** the reader's and writer's shapes are `Pick`s of `EventStore`'s; `getPendingChains` has one
  signature. Each store builds one instance and exposes three services from it. Delete `InMemoryReaderLayer`,
  `InMemoryWriterLayer`, `SqliteReaderLayerWith`, `SqliteWriterLayerWith`, `KVReaderLayer`, `KVWriterLayer` as
  separate-instance layers (keep the names as aliases of the one layer for one release); delete `SqliteStoreLayer`
  (same body as `SqliteStoreLayerWith`). `PostgresReaderLayer` and `PostgresWriterLayer` keep separate instances
  (they share the database) and get a test.
- **Depends on:** T19 (same layer sections). 
- **Done when:** the `it.fails` marker for `B9` is gone; GESC is about 250 lines shorter; a type test asserts
  `EventStoreReader`'s members equal the pick.
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-15** — The key-value store leaves the build in 0.1 (KV00) and is rebuilt in 0.2. Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them. No compatibility is kept. (`docs/decisions/README.md` DR-15 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

The body without the aliases (round 1, C-05: none kept): delete the separate-instance layers and `SqliteStoreLayer`; add `readerOf`/`writerOf`; Postgres reader and writer keep separate instances (they share the database) with a test.

**Out (later todos; do not start them):**

Core plus capabilities (T28).

## Done when

- The `it.fails` marker for `B9` is gone; a type test asserts `EventStoreReader`'s members equal the pick; GESC is shorter (line count in the PR body).
- Postgres 16/17 and SQLite pass (paste summaries). API report and changeset (removed layer names and replacements) updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

GESC, the three store files' layer sections, `memory.ts`, `sqlite.ts`, `postgres.ts`, conformance cases, callers in tests and sync.

## Risks and defaults

- None beyond updating callers.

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
