# PR86: The testing package (laws move from src/laws/)

**PR title:** `build: the testing package — conformance, differential test and laws move out of the core (T46)`  
**Branch:** `pr/86-testing-package`  
**Todos:** T46  
**Depends on:** [PR24](PR24-conformance-cases.md), [PR84](PR84-store-packages.md)  
**Wave:** 22 · **Size:** M (1 d)  
**Unblocks:** [PR88](PR88-verify-model.md), [PR90](PR90-publishable-packages.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

`graph-eventstore-testing` holds the conformance suite (as a function of a store Layer), the differential test, the library fixture and the laws from `src/laws/`, so a new store can prove itself and users get the fixture.

## Context: what exists today

- `src/test/conformance/` (PR19, PR24), `src/laws/` (V01–V07 work), the store packages (PR84). V08's `Verify`, `Story` and the lock will live here (R2C-11).

### Builds on

- **PR24** (T03 (second half)): Conformance: new cases pinned with bug ids (B1–B4, B8–B10, B20, order, idempotence).
- **PR84** (T44a (second half)): Workspace packages -postgres and -sqlite; layout picture.

## Todos covered

### T46. The testing package

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T03, T28, T44a · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** Generate random payloads with `Arbitrary.schema` from each event's schema
- **Also (Effect 4.2.1 note):** Same `Arbitrary` note as T18
- **Also (Alchemy amendment):** The testing package exports the conformance suite as a function of a store Layer, callable inside a Worker (C12) and from `GraphTest.conformance`

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T46. The testing package

- **Goal:** a fifth store can prove itself; users get the fixture and the differential test.
- **Files:** `packages/graph-eventstore-testing/`: `conformance/` (from `src/test/conformance/`), `differential.ts`
  (random chains appended to the memory store and to a store under test, results compared as sets and as
  parent-before-child orders), `libraryRegistry.ts`; each store package's tests import it.
- **Depends on:** T03, T28, T44.
- **Done when:** a README shows the ten lines needed to run the suite against a new store layer; the four stores
  pass it with skips derived only from their capability types.
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-15** — The key-value store leaves the build in 0.1 (KV00) and is rebuilt in 0.2. Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them. No compatibility is kept. (`docs/decisions/README.md` DR-15 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

The body plus: laws move from the core's `src/laws/` (round-2 note); the conformance suite is callable inside a Worker and from `GraphTest.conformance` (Alchemy amendment: no Node-only imports in the suite's entry); payloads from `Arbitrary.schema`.

**Out (later todos; do not start them):**

`Verify.model` (PR88); `GraphTest` (L14, later).

## Done when

- The README shows the ten lines needed to run the suite against a new store layer; the three stores pass it from their packages with skips derived only from their capability types.
- `src/laws/` no longer exists in the core. API report for the new package; changeset.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`packages/graph-eventstore-testing/`, the store packages' tests, core `src/test/conformance/` and `src/laws/` (moved).

## Risks and defaults

- `fast-check`/`effect` versions: peer on `effect`, dependency on `fast-check` if the laws use it.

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
