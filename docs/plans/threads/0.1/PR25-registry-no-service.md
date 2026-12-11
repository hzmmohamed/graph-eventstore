# PR25: Registry stops importing a service

**PR title:** `refactor(registry): the registry stops importing a service (T17)`  
**Branch:** `pr/25-registry-no-service`  
**Todos:** T17  
**Depends on:** [PR15](PR15-registry-domain-fingerprint.md)  
**Wave:** 4 · **Size:** M (1 d)  
**Unblocks:** [PR35](PR35-append-plan.md), [PR80](PR80-root-entry-core-only.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

`EventRegistry.ts` becomes pure definitions: the two store-backed schemas (`eventId`, `liveEventNode`) move to free functions in `StoreSchemas.ts`, the commutativity path builder moves to `CommutativityPath.ts`, and `Commutativity.ts` is renamed `AppendChecks.ts`. Fixes B25.

## Context: what exists today

- After PR08 and PR15, `src/EventRegistry.ts` refuses bad definitions, seals, and uses `domain`. It still has `registry.eventId`/`registry.liveEventNode` (requiring `EventStoreReader` from GESC) and the path builder (today near 300-570).
- `src/Commutativity.ts` (328 lines) also holds `enforceBacklinkTags`, `backlinkPathEntry`, `presentBacklinks`.

### Builds on

- **PR15** (T11 (second half)): Registry: group → domain, `Registry.fingerprint`, un-exports.

## Todos covered

### T17. The registry stops importing a service

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T11 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** No deprecated delegate for `registry.eventId` before 0.1 (C-05): RouteLab's checkpoint A lists the replacement.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T17. The registry stops importing a service

- **Goal:** `EventRegistry.ts` is pure definitions; fix `B25`.
- **Files:** `EventRegistry.ts`; new `StoreSchemas.ts` (functions `eventIdSchema(registry, tag)` and
  `liveEventNodeSchema(registry, tag)`, requiring `EventStoreReader`); new `CommutativityPath.ts` (the path
  builder and its types, today `EventRegistry.ts:300-570`); `index.ts`; a new test `src/test/StoreSchemas.test.ts`.
- **In scope:** the two store-backed schemas keep working as free functions; `registry.eventId` and
  `registry.liveEventNode` stay for one release as deprecated one-line delegates (RouteLab calls `eventId`). In
  the new functions: a missing id is "not found"; a storage failure or defect propagates as a failure and is never
  reported as "does not exist"; the tag mismatch error is not re-wrapped. `Commutativity.ts` is renamed
  `AppendChecks.ts` (it also holds `enforceBacklinkTags`, `backlinkPathEntry`, `presentBacklinks`).
- **Out of scope:** the definition style; ghosts (T29).
- **Depends on:** T11 (same file). **Parallel with:** tracks A and B.
- **Done when:** `EventRegistry.ts` has no value import of GESC; tests cover existing id, missing id, wrong tag,
  and a store that fails (the decode fails with the storage error, not `false`).
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-15** — The key-value store leaves the build in 0.1 (KV00) and is rebuilt in 0.2. Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them. No compatibility is kept. (`docs/decisions/README.md` DR-15 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

The body, without the deprecated delegates: round 1 (C-05) says no deprecated delegate for `registry.eventId` before 0.1 — remove `registry.eventId` and `registry.liveEventNode` and update every caller. Missing id is "not found"; a storage failure propagates as a failure; the tag mismatch error is not re-wrapped.

**Out (later todos; do not start them):**

The definition style; ghosts (T29).

## Done when

- `EventRegistry.ts` has no value import of GESC (check with the import-cycle script from PR06).
- Tests in `src/test/StoreSchemas.test.ts` cover existing id, missing id, wrong tag, and a store that fails (the decode fails with the storage error, not `false`).
- API report and changeset (listing the removed methods and their replacements) updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/EventRegistry.ts`, new `src/StoreSchemas.ts`, new `src/CommutativityPath.ts`, `src/Commutativity.ts` → `src/AppendChecks.ts`, `src/index.ts`, callers, new test.

## Risks and defaults

- RouteLab calls `eventId`; it keeps its own copy until its migration milestone (DR-13 withdrawn, round-2 decision 1), so no alias is kept here.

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
