# PR10: Type-cost benchmark on a scaled synthetic model, with composition and the API-shape candidates

**PR title:** `bench(types): type-cost benchmark on a scaled synthetic model, with composition and API-shape candidates (T04, R05)`  
**Branch:** `pr/10-type-cost-bench`  
**Todos:** T04, R05  
**Depends on:** [PR01](PR01-repo-readiness.md)  
**Wave:** 2 · **Size:** M+ (1½ d)  
**Unblocks:** [PR36](PR36-typed-command-registry.md), [PR83](PR83-typed-store.md), [PR100](PR100-type-bench-repaired.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Measure what the registry's type features cost the compiler at a realistic size, before the typed command registry (T35) and the typed store (T30) depend on them, and measure composition (R05) and the shapes that decide the API's form. Output: `RESULTS.md` with numbers and a recommendation per feature.

## Context: what exists today

- No `bench/` folder exists. `pnpm typecheck` runs `tsgo --noEmit --checkers 2` (TypeScript Go, `@typescript/native-preview`).
- `docs/architecture/composable-registries/type-cost-harness.md` describes a harness; read it first. `docs/architecture/target-api.md` holds the synthetic shipping-company model (HR, asset management, couriers, packages) to scale up.
- RouteLab's registry stays out (DR-17): scale the synthetic model to about 260 tags with a generator.
- DR-03 (the typed-store form `EventStore.for(registry)`) is already decided; this benchmark is its evidence.

### Builds on

- **PR01** (RD01): Repo readiness: CI (Node 22/24, Postgres 16/17 service), lint fix, toolchain pins, compose.yaml, changesets init, plan-graph check, PR template.

## Todos covered

### T04. Type-cost benchmark for the registry, at realistic size and with the rebuild's type features

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Extended (B-16): realistic payloads from a generator that scales the synthetic shipping-company model to RouteLab's size (about 260 tags; RouteLab's registry stays out of the repository, DR-17), revisions, a 5-tag leaf, a two-hop relation leg, a `Path` of depth 4; a budget (under 2× baseline per command file) and a fallback per feature. Done with R05 in the same folder.
- **Review round 2:** Also measures the shapes that decide the API's form (R2B-10): a fold kit (`fold: (f) => f.reduce(…)`) against the curried `Query.make(…).fold(…)`, definitions from `Model.kit(registry)`, and a `PathRef` type for requirement parameters. R05 lands in the same PR.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T04. Type-cost benchmark for the registry

- **Goal:** numbers to choose the event-definition style, before the typed command registry (T35) and the typed
  store (T30) depend on it.
- **Files:** new `packages/graph-eventstore/bench/types/` with a generator script and three generated fixtures of
  300 events with realistic backlink depth: chained `.add` (today), one object literal (`defineEvents({...})`
  prototype), a class per event (prototype); a script that runs `tsgo --extendedDiagnostics` on each and writes
  `bench/types/RESULTS.md`.
- **Out of scope:** changing `EventRegistry.ts`. The prototypes live in the bench folder only.
- **Depends on:** nothing. **Parallel with:** everything.
- **Done when:** `RESULTS.md` reports check time, instantiation count and memory for 100, 300 and 600 events per
  style, plus one lineage-filter and one commutativity declaration per style, and names a recommendation.
- **Size:** M. **Risk:** low.

### R05. Composition in the type-cost benchmark

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T04 · **detail** [`architecture/composable-registries.md`](../../../architecture/composable-registries.md)
- **Review round 2:** Same PR as T04 (one PR per row of the 0.1 PR sequence).

**Detailed body:**

From `docs/architecture/composable-registries.md` (copied):

#### R05. Composition in the type-cost benchmark

- **Goal:** T04's choice of definition style is made with its module story measured.
- **Read first:** [`composable-registries/type-cost-harness.md`](../../../architecture/composable-registries/type-cost-harness.md); T04.
- **Files:** `bench/types/` (T04's folder): add `compose.ts` and the generator from the harness document as the
  `composition` fixture; extend `RESULTS.md`.
- **In scope:** for each definition style T04 measures (chained, object literal, class per event): whole-program
  and one-domain check time at 100, 300 and 600 events as one registry and as modules with per-tag imports, with
  realistic payloads (a generator scaling the synthetic shipping model to RouteLab's size; RouteLab's registry stays out of the repository, DR-17) and revisions, not one three-field struct (finding B-16);
  the features the target API adds: a multi-tag leaf over 5 tags with its common narrowing, a relation with a
  two-hop leg, a `Path` of depth 4, horizon-aware ghosts; a budget (under 2× the baseline per command file) and,
  for each feature that exceeds it, the fallback (runtime-checked instead of typed); the
  merge step alone; declaration emit size and time for one module and for the merged registry; one commutativity
  rule and one lineage filter across an import; the parametrised module of section 3.3; a domain graph with a
  cycle resolved by a seam module.
- **Out of scope:** changing `EventRegistry.ts`.
- **Depends on:** T04 (same folder; can be done in the same pull request).
- **Done when:** `RESULTS.md` has the table per style and says which style R06 should be built on.
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-03** — The typed-store form is `EventStore.for(registry)`, chosen against T04's numbers. (`docs/decisions/README.md` DR-03 (decided 2026-12-11))
- **DR-17** — RouteLab's domain stays out of this repository: tests use the synthetic shipping-company model (`docs/architecture/target-api.md`); any canary against RouteLab runs in RouteLab's repository. (`docs/decisions/README.md` DR-17 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The T04 body as amended by the plan (realistic payloads from a generator scaling the shipping-company model to ~260 tags; revisions; a 5-tag leaf; a two-hop relation leg; a `Path` of depth 4; a budget of under 2× baseline per command file and a fallback per feature), R05's composition measurements, and the round-2 API-shape candidates: a fold kit (`fold: (f) => f.reduce(…)`) against curried `Query.make(…).fold(…)`, definitions from `Model.kit(registry)` (prototype types only, in the bench folder), and a `PathRef` type for requirement parameters. `tsgo --extendedDiagnostics` per fixture; `RESULTS.md` reports check time, instantiation count and memory at 100, 300 and 600 events per style.

**Out (later todos; do not start them):**

Changing `EventRegistry.ts` or any `src/` file; prototypes live in `bench/types/` only. CI runs it at most as a non-blocking job.

## Done when

- `bench/types/RESULTS.md` has the table and a recommendation per feature, including a line confirming or questioning DR-03's `EventStore.for(registry)`.
- The generator and the run script are committed and documented in one paragraph; the fixtures are generated, not hand-written (commit them only if small; otherwise generate in the script).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`packages/graph-eventstore/bench/types/` (generator, fixtures or their generator, run script, `RESULTS.md`), optionally a root script `bench:types`.

## Risks and defaults

- Machine noise: run each case three times and report the median; say what machine.
- If a prototype shape will not type-check at all at 600 tags, that is a result: record it with the error.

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
