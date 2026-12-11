# PR59: Deployment.manifest(model), 0.1 fields

**PR title:** `feat(deploy): Deployment.manifest(model) with the 0.1 fields (L02)`  
**Branch:** `pr/59-deployment-manifest`  
**Todos:** L02  
**Depends on:** [PR02](PR02-decision-notes.md), [PR17](PR17-layout-version-migrations.md), [PR29](PR29-pg-per-table-names.md), [PR52](PR52-model-make-kit.md)  
**Wave:** 9 · **Size:** M (1 d)  
**Unblocks:** [PR96](PR96-store-schema-gate.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Pure data describing what a model needs deployed, with stable hashes: in 0.1 the registry fingerprint, the store DDL hash and layout version, and the query fingerprints. Projector and class fields come with 0.3 todos.

## Context: what exists today

- PR15's `Registry.fingerprint`; PR17's layout version; PR29's per-table object list and DDL hash as data; PR52's `Model`. The decision note `docs/decisions/2026-12-deployment-boundary.md` (PR02) states the boundary.
- The L02 body names `projector/Freshness.ts` and `projector/Catalog.ts`: those fields are 0.3's.

### Builds on

- **PR02** (Q01, PD01, L01): Decision notes: deployment-boundary note (L01), the signatures T27 changes (Q01), designs marked accepted (PD01).
- **PR17** (MG01): Layout version per store and one migration runner.
- **PR29** (T06): Postgres: per-table object names, payload indexes option, migration.
- **PR52** (MD01): Model.make and Model.kit.

## Todos covered

### L02. `Deployment.manifest(model)`

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** L01, Q05, MD01; DR-09 · **detail** [`architecture/alchemy-integration.md`](../../../architecture/alchemy-integration.md)
- **Review round 1:** In 0.1 the manifest carries the registry fingerprint, the store DDL hash and layout version, and query fingerprints; projector and class fields are added by 0.3 todos, once T39 makes options plain values.
- **Review round 2:** Its input is a `Model` (MD01). The body's T39 dependency and its wake-class, schedule and projector fields are 0.3's.
- **Done when (0.1):** `Deployment.manifest(model)` returns one schema with the registry fingerprint, the store DDL hash and layout version, and the query fingerprints; a snapshot test on the shipping model.

**Detailed body:**

From `docs/architecture/alchemy-integration.md` (copied):

#### L02. `Deployment.manifest(model)`

- **Goal:** pure data describing what a model needs deployed, with stable hashes.
- **Files:** new `src/Deployment.ts`, `src/test/Deployment.test.ts`; reads `DdlHash.ts`, `EventRegistry.ts`,
  `projector/Freshness.ts`, `projector/Catalog.ts`; later the storage-class `Layout` (SC03) and the access
  declaration hash (A07).
- **In scope:** registry fingerprint (order-independent); store DDL hash and layout version; wake classes and
  schedules from `.freshness()`; materialised projectors with version and target DDL hash; a `Schema` for the
  manifest so it serialises; `Deployment.diff(a, b)` naming what a deploy would do.
- **Out of scope:** classes, units and access until SC04, P16 and A07 exist (their fields are added by those
  todos); any provisioning.
- **Depends on:** T39 (options as values). Parallel with everything else.
- **Done when:** the library fixture's manifest is snapshot-tested; adding a projector, bumping a version and
  changing a column each change exactly one field; two module orders give one fingerprint.
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-09** — The deployment boundary: ports and a manifest, never Alchemy in the core, as written in `docs/architecture/alchemy-integration.md` §4.1. (`docs/decisions/README.md` DR-09 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`src/Deployment.ts` with `Deployment.manifest(model)` returning a value of a `Schema` (so it serialises): registry fingerprint, store DDL hash and layout version, query fingerprints (a stable hash of each query's name, params schema and sources shape); `Deployment.diff(a, b)` naming what changed.

**Out (later todos; do not start them):**

Wake classes, schedules, projector fields (0.3, after T39); provisioning.

## Done when

- A snapshot test on the shipping model (`target-api.md`'s synthetic model; generate it or reuse PR10's generator at small size): `Deployment.manifest(model)` returns one schema with the 0.1 fields.
- Two module orders give one fingerprint; changing a query's sources changes only its fingerprint (tests).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

new `src/Deployment.ts`, its test.

## Risks and defaults

- Query fingerprint: hash a canonical description, not function source text (functions are opaque); for sources computed from params, probe with PR49's approach or hash the declared tags and roles; say which.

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
