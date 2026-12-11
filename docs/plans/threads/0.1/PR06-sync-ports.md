# PR06: Sync ports leave the store files; import-cycle check in CI

**PR title:** `refactor: sync ports leave the store files; import-cycle check in CI (T16)`  
**Branch:** `pr/06-sync-ports`  
**Todos:** T16  
**Depends on:** [PR01](PR01-repo-readiness.md)  
**Wave:** 2 · **Size:** S (½ d)  
**Unblocks:** [PR44](PR44-shared-replication.md), [PR80](PR80-root-entry-core-only.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Break the 15-module type cycle between the store contract and sync, so no store entry point loads the sync client. Pure moves and import rewrites, plus a script in CI that keeps the cycle from coming back.

## Context: what exists today

- `src/SyncClient.ts` (685 lines) defines `Fetcher` and `RemoteEventFetcher`; `src/SyncProtocol.ts` defines `FetchEventResponse`; `src/GraphEventStoreClient.ts` (GESC, 1,332 lines) defines `ParkedEvent`, `ScopeSelector`, `ScopeProgressRequest`, `ScopeProgress`, `ScopeProgressResult`, `LocalTagStats`, `ReplicationResult`; the stores import `Fetcher` from the sync files. `index.ts` re-exports `RemoteEventFetcher`.
- The cycle is described in `docs/architecture/module-map/README.md` ("Cycles").
- After PR03 there are three stores (memory, SQLite, Postgres); if PR03 has not merged, the KV store also imports these and must be updated.

### Builds on

- **PR01** (RD01): Repo readiness: CI (Node 22/24, Postgres 16/17 service), lint fix, toolchain pins, compose.yaml, changesets init, plan-graph check, PR template.

## Todos covered

### T16. Sync ports leave the files the stores import (break the type cycle)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T16. Sync ports leave the files the stores import

- **Goal:** break the 15-module type cycle (module-map README, "Cycles"); stop every store entry point from
  loading the sync client.
- **Files:** new `SyncPorts.ts`; `SyncClient.ts` (remove `Fetcher`, `RemoteEventFetcher`), `SyncProtocol.ts`
  (remove `FetchEventResponse` and its schema), GESC (imports; move `ParkedEvent`, `ScopeSelector`,
  `ScopeProgressRequest`, `ScopeProgress`, `ScopeProgressResult`, `LocalTagStats`, `ReplicationResult` out to
  `SyncPorts.ts`), the four stores (import `Fetcher` from `SyncPorts.ts`), `index.ts` (same export names).
- **In scope:** pure moves and import rewrites. `SyncPorts.ts` imports only `effect`, `EventHash.ts` and
  `LineageEventFilter.ts`.
- **Out of scope:** changing any signature.
- **Depends on:** nothing in wave 1 strictly; easier after T12–T14.
- **Done when:** a script over the import graph (add it as `scripts/import-cycles.ts`, run in CI) reports no cycle
  that includes GESC and a `Sync*` file; `memory.ts` no longer reaches `SyncClient.ts`, `PushScheduler.ts` or
  `ReplicationStream.ts` by value imports; all tests pass unchanged.
- **Size:** S. **Risk:** low.

## Decisions that bind it

- **DR-15** — The key-value store leaves the build in 0.1 (KV00) and is rebuilt in 0.2. Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them. No compatibility is kept. (`docs/decisions/README.md` DR-15 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

As the body: new `src/SyncPorts.ts` importing only `effect`, `EventHash.ts` and `LineageEventFilter.ts`; the types above move there; stores import from it; `index.ts` keeps the same export names. Add `scripts/import-cycles.ts` (walk value and type imports under `src/`, report cycles; fail on a cycle containing GESC and a `Sync*` file, and on `memory.ts` reaching `SyncClient.ts`, `PushScheduler.ts` or `ReplicationStream.ts` by value import), a root script and a CI step.

**Out (later todos; do not start them):**

Changing any signature; redesigning sync (DR-15; 0.2).

## Done when

- The import-cycle script reports no cycle through GESC and a `Sync*` file and runs in CI.
- `memory.ts` no longer reaches the three sync files by value imports.
- All tests pass unchanged; the API report (PR05) shows the same export names (regenerate it if the source file column changed).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/SyncPorts.ts` (new), `src/SyncClient.ts`, `src/SyncProtocol.ts`, `src/GraphEventStoreClient.ts`, the three store files, `src/index.ts`, `scripts/import-cycles.ts`, root `package.json`, CI workflow.

## Risks and defaults

- A type that moves may be referenced by docs in `packages/graph-eventstore/docs/concepts`; update the path in prose only if it names the file.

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
