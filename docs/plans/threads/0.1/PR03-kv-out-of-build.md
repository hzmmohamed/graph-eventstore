# PR03: The key-value store leaves the build

**PR title:** `refactor: the key-value store leaves the build until 0.2 (KV00)`  
**Branch:** `pr/03-kv-out-of-build`  
**Todos:** KV00  
**Depends on:** [PR01](PR01-repo-readiness.md)  
**Wave:** 2 · **Size:** S (½ d)  
**Unblocks:** [PR19](PR19-conformance-harness.md), [PR35](PR35-append-plan.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Remove the key-value store from the package so the 0.1 store work changes three stores, not four. The code stays in git history for T31 (0.2) to rebuild on the 0.1 contract.

## Context: what exists today

- Files to delete: `src/GraphEventStoreClientKV.ts` (2,264 lines), `src/kv.ts`, `src/KVStoreMetrics.ts`, `src/ListenableKeyValueStore.ts`, `src/ListenableKeyValueStoreMemory.ts`, and the tests `src/test/KVGraphEventStore.test.ts`, `src/test/KVStoreMetrics.test.ts`, `src/test/ListenableKeyValueStore.test.ts`.
- `package.json` `exports["./kv"]` and `tsup.config.ts`'s `./src/kv.ts` entry.
- Keep `src/PendingChains.ts`: sync uses it. `CursorToken` in `src/Cursor.ts` has a `kv` kind used by the KV store; check its other users (`grep -rn CursorToken src`) before touching it — leave it if anything else reads it.
- Grep for other importers: `grep -rln "GraphEventStoreClientKV\|ListenableKeyValueStore\|KVStoreMetrics" src examples docs/concepts` (sync files and `index.ts` may import types).

### Builds on

- **PR01** (RD01): Repo readiness: CI (Node 22/24, Postgres 16/17 service), lint fix, toolchain pins, compose.yaml, changesets init, plan-graph check, PR template.

## Todos covered

### KV00. The key-value store leaves the build until 0.2 rebuilds it

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** RD01 · **detail** decision register DR-15
- **Review round 2:** New (R2C-04, DR-15). Delete `GraphEventStoreClientKV.ts`, `kv.ts`, `KVStoreMetrics.ts`, `ListenableKeyValueStore*.ts` and `KVGraphEventStore.test.ts`, and the `./kv` entry; keep `PendingChains.ts` (sync uses it). Git history keeps the code for T31. From here "every store" in 0.1 means memory, SQLite and Postgres.
- **Done when (0.1):** the package builds and tests with no key-value store; no 0.1 todo body's "four stores" applies to it.

**Detailed body:**

_None: the plan entry above is the whole body (with DR-15 in the decision register)._

## Decisions that bind it

- **DR-15** — The key-value store leaves the build in 0.1 (KV00) and is rebuilt in 0.2. Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them. No compatibility is kept. (`docs/decisions/README.md` DR-15 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- Delete the files above and the `./kv` entry; fix every import that referenced them (types used by sync move nowhere new: if sync needs a KV type, inline the smallest type it uses next to its user and say so).
- Update the package `README.md` where it lists the stores, and `CHANGELOG.md`/a changeset note if `.changeset/` exists ("the key-value store is removed until 0.2").
- In the plan, note under KV00 that it is done.

**Out (later todos; do not start them):**

- Rewriting anything for the 0.1 contract; touching `PendingChains.ts` beyond imports; T31 (0.2).

## Done when

- The package builds, type-checks and tests with no key-value store; `grep -rn "GraphEventStoreClientKV\|kv.js" packages/graph-eventstore/src` finds nothing.
- `dist/` has no `kv.*` after `pnpm build`.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

the deleted files, `src/index.ts`, `package.json`, `tsup.config.ts`, `README.md`, possibly `src/Cursor.ts` and sync files (imports only).

## Risks and defaults

- A test outside the KV files may use the KV store as a second store (e.g. `DistributedSync.test.ts`). Default: switch it to the memory store if the case is store-neutral; if it is KV-specific, delete the case and list it in the PR body for T31.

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
