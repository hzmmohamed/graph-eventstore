# PR35: One append plan shared by the three stores, no behaviour change (property test)

**PR title:** `refactor(stores): one append plan shared by the three stores, no behaviour change (T18, first half)`  
**Branch:** `pr/35-append-plan`  
**Todos:** T18 (first half)  
**Depends on:** [PR03](PR03-kv-out-of-build.md), [PR07](PR07-chains-fixes.md), [PR14](PR14-chains-api.md), [PR18](PR18-benchmarks.md), [PR24](PR24-conformance-cases.md), [PR25](PR25-registry-no-service.md)  
**Wave:** 5 · **Size:** L (2 d)  
**Unblocks:** [PR38](PR38-missing-parents-refused.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

The nine steps every store's `append` repeats (deprecated-tag refusal, resolve and hash, parent read, closures, backlink-tag checks, migrations, commutativity) exist once in `planAppend`, and the three stores call it. No behaviour changes: a property test proves the old and new paths give identical ids and closures. Refusing missing parents and batching the Postgres append are the second half (PR38).

## Context: what exists today

- `append` in memory (roughly 940-1181 of `GraphEventStoreClientMemory.ts`), SQLite (1424-1707), Postgres (2517-2843); verify. After PR25 `Commutativity.ts` is `AppendChecks.ts` (with `enforceBacklinkTags`); Postgres and SQLite have inline copies of the tag check.
- After PR14 the chain API is final; after PR18 the benchmarks give a baseline for append.
- `src/test/golden-hashes.test.ts` pins ids. Effect's `Arbitrary` (`effect/Arbitrary`) generates payloads from schemas.

### Builds on

- **PR03** (KV00): The key-value store leaves the build.
- **PR07** (T10 (first half)): Chains: fixes for B23 and B29, typed decode failures, deletions.
- **PR14** (T10 (second half)): Chains: one add, one concat (`concatAllIndexed`), un-exports, README.
- **PR18** (PF01): Benchmarks: append, query, start-up, bundle on three stores.
- **PR24** (T03 (second half)): Conformance: new cases pinned with bug ids (B1–B4, B8–B10, B20, order, idempotence).
- **PR25** (T17): Registry stops importing a service.

## Todos covered

**This PR's part:** The body's `ChainResolution.ts` and `AppendPlan.ts` and the stores calling them, without the `MissingCausalParent` refusal (PR38) and without the Postgres `sql.batch` (PR38). The plan returns `{ events, namedIds }`; each store keeps its transaction, conflict check, write and notification.

### T18. One chain resolver and one append plan; missing parents refused everywhere

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** T01, T03, T10, T17, PF01, KV00 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** PF01 runs before it, so the rewrite is measured.
- **Also (second-pass scope note):** Generate random payloads with `Arbitrary.schema` from each event's schema
- **Also (Effect 4.2.1 note):** In the Postgres `append`, send the insert and the `MAX(sequence_number)` read as one `sql.batch` (PG:2876, 2915), and the advisory lock with the first read. The pending-row insert depends on `RETURNING`; after T07 it is off by default, and when on it becomes a CTE of the insert. The property test uses `Arbitrary.checkEffect`, which hung on non-blank string filters before 4.2.1
- **Review round 2:** Lands as two PRs: one append plan shared by the three stores with no behaviour change (a property test); then missing parents refused everywhere and the Postgres `sql.batch` append. The 4.2.1 note belongs to the second. Its body's "four stores" are three (KV00).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T18. One chain resolver and one append plan (track A)

- **Goal:** the nine steps every store's `append` repeats exist once; fix `B1`.
- **Read first:** analysis 3.6; module-map `03` (memory and KV `append`), `04`, `05`.
- **Files:** new `ChainResolution.ts` (`resolveChain(registry, chain, now)`), new `AppendPlan.ts`
  (`planAppend(registry, chain, now, parents)` where `parents` is `(ids) => Effect<Map<id, { tag, flatIds }>>`);
  the `append` of Mem (roughly 940-1181), KV (1775-1962), SQ (1424-1707), PG (2517-2843); `AppendChecks.ts`;
  conformance cases.
- **In scope:** `planAppend` does: refuse deprecated tags; resolve and hash; read external parents in one call;
  **fail with `MissingCausalParent` for a parent that is neither in the chain nor stored** (decision 1 of T01);
  derive ancestor closures and `backlink_paths` in one pass without `indexOf` in the loop; check backlink tags
  with `enforceBacklinkTags` (Postgres and SQLite drop their inline copies); derive pending backlink migrations;
  check commutativity. It returns `{ events, namedIds }`. Each store keeps: its transaction, its conflict check,
  its write, its notification.
- **Out of scope:** the conflict check (T21, T23); positions (T27).
- **Depends on:** T01, T03, T10, T17 (for the `AppendChecks` name). **Blocks:** T19, T20.
- **Done when:** the `it.fails` marker for `B1` is gone on all four stores; golden hash tests are unchanged
  (`src/test/golden-hashes.test.ts`); each store file loses its copy of the resolution, closure and tag-check
  code; a property test appends random chains to the memory store through `planAppend` and through the old path
  (kept in the test only) and gets identical ids and closures.
- **Size:** L. **Risk:** high (the write path of every store; RouteLab data written with a missing parent exists
  in production and will now be refused on re-append, which is intended; note it in the changelog).

## Decisions that bind it

- **Contract rule 1** — An `append` whose backlink points at an event that is neither stored nor earlier in the same chain fails with one error, `MissingCausalParent`, naming the event and the backlink. Sync code that receives children before parents parks them outside the store's append; it does not weaken the rule. (`docs/decisions/2026-12-contract-rules.md` §1)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The part above, plus the property test: random chains (payloads from `Arbitrary.schema` of each event's schema) appended to the memory store through `planAppend` and through the old path (kept in the test only) give identical ids and closures. Run the PR18 append benchmark before and after and paste both.

**Out (later todos; do not start them):**

Refusing missing parents (PR38); the conflict check (T21, T23); positions.

## Done when

- Each store file loses its copy of resolution, closure and tag-check code (line counts before/after in the PR body).
- Golden hash tests unchanged; the property test passes at a stated number of runs.
- The append benchmark is within budget. Postgres 16/17 and SQLite suites pass (paste summaries).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

new `src/ChainResolution.ts`, `src/AppendPlan.ts`, `src/AppendChecks.ts`, the three store files, a new property test.

## Risks and defaults

- Sized L (2 d), a pure refactor. Keep behaviour identical even where it is wrong (missing parents accepted today on some stores): the property test is the guard.
- `Arbitrary.checkEffect` hung on non-blank string filters before 4.2.1; we are on 4.2.1.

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
