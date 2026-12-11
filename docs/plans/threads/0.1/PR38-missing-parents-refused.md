# PR38: Missing parents refused on every store; Postgres append batched

**PR title:** `fix(stores): missing parents refused on every store; Postgres append batched (T18, second half)`  
**Branch:** `pr/38-missing-parents-refused`  
**Todos:** T18 (second half)  
**Depends on:** [PR35](PR35-append-plan.md)  
**Wave:** 6 · **Size:** M (1 d)  
**Unblocks:** [PR44](PR44-shared-replication.md), [PR53](PR53-store-laws-1.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Every store refuses an append whose external parent is neither in the chain nor stored, with `MissingCausalParent` (contract rule 1, B1); and the Postgres append sends the insert and the `MAX(sequence_number)` read as one `sql.batch`.

## Context: what exists today

- After PR35, `planAppend` in `src/AppendPlan.ts` reads external parents in one call and the three stores use it. PR24 pinned `B1` as `it.fails` where a store accepts a missing parent.
- PG `append` (the insert near 2876 and the `MAX(sequence_number)` read near 2915, the advisory lock); after PR31 the pending-row insert is off by default.

### Builds on

- **PR35** (T18 (first half)): One append plan shared by the three stores, no behaviour change (property test).

## Todos covered

**This PR's part:** The refusal in `planAppend` for all three stores, and the Effect 4.2.1 note: insert plus `MAX(sequence_number)` as one `sql.batch`, the advisory lock with the first read, the pending-row insert as a CTE of the insert when `trackPending` is on.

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

The part above. The changelog states that data written with a missing parent is now refused on re-append (intended).

**Out (later todos; do not start them):**

Replication (T19); the conflict check.

## Done when

- The `it.fails` markers for `B1` are gone on all three stores.
- A counting `SqlClient` test shows the Postgres append's round trips before and after (fewer after).
- Append benchmark (PR18) within budget. Postgres 16/17 and SQLite pass (paste summaries). API report (new error) and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/AppendPlan.ts`, `src/GraphEventStoreClientPostgres.ts`, the conformance case files, error catalogue entry for `MissingCausalParent`.

## Risks and defaults

- Sync code that appends children before parents must park them outside append (rule 1); if a sync test relied on the old leniency, mark it `it.fails` with T19's id and list it, do not weaken the rule.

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
