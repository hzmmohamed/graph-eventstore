# PR80: Published root entry exports the core only; legacy code unexported (DR-15)

**PR title:** `refactor(entries): the published root entry exports the core only; legacy code unexported (T43)`  
**Branch:** `pr/80-root-entry-core-only`  
**Todos:** T43  
**Depends on:** [PR06](PR06-sync-ports.md), [PR25](PR25-registry-no-service.md), [PR78](PR78-sync-ports-moved.md)  
**Wave:** 19 · **Size:** M (1 d)  
**Unblocks:** [PR82](PR82-split-store-files.md), [PR84](PR84-store-packages.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

`import "graph-eventstore"` exports only the core and the memory store and loads no SQL driver, parser, RPC or `effect-wide-event`. Sync, the replicator, push scheduler, leases and the relational and in-memory projectors stay in the source tree, compiled and tested, but no published entry exports them (DR-15).

## Context: what exists today

- `src/index.ts` re-exports sync, replicator, leases, projector setup, `RelationalProjector`, `DisplayAlias` and more; `package.json` `exports` has `./display-alias`, `./projector`, `./projector/testing`; `tsup.config.ts` lists the entries; `splitting: false`.
- PR06 broke the sync type cycle and added `scripts/import-cycles.ts`; PR25 made the registry pure; PR78 moved sync members to ports.

### Builds on

- **PR06** (T16): Sync ports leave the store files; import-cycle check in CI.
- **PR25** (T17): Registry stops importing a service.
- **PR78** (T28 (part 3)): Sync members moved to ports (SyncQueue, SyncInbox, SyncStatus), no redesign.

## Todos covered

### T43. The root entry exports the core only

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T16, T17, T28 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** No compatibility re-exports before 0.1; the moved-export list goes to RouteLab's checkpoint D. The projection entries wait for 0.3 (T45).
- **Also (second-pass scope note):** Namespaces only from the projection packages; no symbol exported from two entry points; an `export` that reaches no entry point is removed or marked `@internal`
- **Review round 2:** DR-15: sync, the replicator, push scheduler, leases and the relational and in-memory projectors stay in the source tree, compiled and tested, but no published entry point exports them; `./projector`, `./projector/testing` and `./display-alias` leave `exports`. No compatibility re-exports.
- **Done when (0.1):** the published root entry exports only the core and the memory store; an import of a sync or projector symbol from any published entry fails to compile; the legacy code still compiles and its tests pass.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T43. The root entry exports the core only

- **Goal:** `import "graph-eventstore"` loads no SQL driver, no parser, no RPC, no `effect-wide-event`.
- **Files:** `index.ts`; new entry files `sync.ts`, `projection.ts` (intents, combiner, `ModelTable`),
  `projection-postgres.ts` (everything else under `projector/` plus leases and setup), `delivery.ts` (`Feed`,
  `Consumer`, `BatchPermits`, `TieredSemaphore`, `Freshness`); `tsup.config.ts`; `package.json` `exports`; delete
  `display-alias.ts` and its export; move `RelationalProjector.ts` and `projector/QueueProducer.ts` behind a
  `legacy.ts` entry marked deprecated; a compatibility note listing every moved export.
- **In scope:** turn `splitting` on for the ESM build so shared classes exist once; add the import-graph script
  check "root reaches none of: `@effect/sql-pg`, `pg`, `pgsql-parser`, `effect-wide-event`, `effect/rpc`".
- **Depends on:** T16, T17, T28, T37–T40.
- **Done when:** the check passes in CI; a smoke test imports every `exports` path from `dist` in both module
  formats and asserts `OptimisticLockError` from the root is the same class the memory store throws.
- **Size:** M. **Risk:** medium (the breaking change RouteLab feels most; ship the note).

## Decisions that bind it

- **DR-15** — The key-value store leaves the build in 0.1 (KV00) and is rebuilt in 0.2. Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them. No compatibility is kept. (`docs/decisions/README.md` DR-15 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

The plan's T43 entry (it narrows the body): no `sync.ts`/`projection*.ts`/`delivery.ts`/`legacy.ts` published entries in 0.1 — `./projector`, `./projector/testing` and `./display-alias` leave `exports`; no compatibility re-exports; the import-graph check "root reaches none of `@effect/sql-pg`, `pg`, `pgsql-parser`, `effect-wide-event`, `effect/rpc`"; ESM `splitting` on so shared classes exist once; no symbol exported from two entry points; an `export` reaching no entry is removed or marked `@internal`. The moved-export list goes in the changeset (RouteLab's checkpoint D reads it).

**Out (later todos; do not start them):**

Projection packages (T45, 0.3); store packages (T44a).

## Done when

- The published root entry exports only the core and the memory store (API report shows it); an import of a sync or projector symbol from any published entry fails to compile (type test against the built `dist` or the `exports` map).
- The legacy code still compiles and its tests pass.
- A smoke test imports every `exports` path from `dist` in both module formats and asserts `OptimisticLockError` from the root is the class the memory store throws.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/index.ts`, `src/memory.ts`, `tsup.config.ts`, `package.json`, `scripts/import-cycles.ts` (reach check), a smoke test, `api/graph-eventstore.api.md`.

## Risks and defaults

- Legacy tests importing from `../index.js` must import from source modules directly.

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
