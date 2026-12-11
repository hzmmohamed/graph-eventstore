# PR50: Shared pending-chain builder and isPending

**PR title:** `refactor(stores): shared pending-chain builder and isPending (T19, second half)`  
**Branch:** `pr/50-pending-chains`  
**Todos:** T19 (second half)  
**Depends on:** [PR44](PR44-shared-replication.md)  
**Wave:** 8 · **Size:** M (1 d)  
**Unblocks:** [PR56](PR56-reader-writer-derived.md), [PR73](PR73-replicas-1.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

The pending-chain algorithm each store wrote separately moves to one `buildPendingChains(rows, options)`, and one `isPending(meta)` predicate replaces the copies.

## Context: what exists today

- Pending-chain code in PG:1912-2036, SQ:1084-1216, Mem:516-638 (verify); `src/PendingChains.ts` (83 lines). PR44 added `src/Replication.ts`. After PR31 Postgres pending members work only with `trackPending: true`.

### Builds on

- **PR44** (T19 (first half)): Shared replicateFromRemote and checkReplicated (Postgres gains it).

## Todos covered

**This PR's part:** `buildPendingChains` and `isPending`; the stores call them; conformance cases for `getPendingChains` (structure and order).

### T19. Replication and pending chains as shared functions

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** T16, T18 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 2:** Lands as two PRs (shared `replicateFromRemote` and `checkReplicated`; then the pending-chain builder). Three stores (KV00).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T19. Replication and pending chains as shared functions (track A)

- **Goal:** one `replicateFromRemote`, one replicated-insert check, one pending-chain builder; fix `B21`.
- **Files:** new `Replication.ts` (`replicateFromRemote(inbox, eventId)` over a port `{ has, insertReplicated }`
  and `Fetcher`; `checkReplicated(registry, event, parents)`), `PendingChains.ts` (gains
  `buildPendingChains(rows, options)`), the four stores, conformance cases.
- **In scope:** the stores' `replicateFromRemote` (Mem:803-878, KV:1678-1748, SQ:1219-1302) become one call;
  Postgres gets it too instead of `Effect.die`. `checkReplicated` re-hashes the event, checks its own tag is
  registered, checks parents exist and have declared tags, derives the closure; all four stores call it, in the
  same order (parents before the "already held" shortcut). The pending-chain algorithm (PG:1912-2036,
  SQ:1084-1216, Mem:516-638, KV:1456-1546) moves to `buildPendingChains`; the key-value store's component budget
  becomes an option. One predicate `isPending(meta)` replaces the six written copies.
- **Out of scope:** `scope` on stores other than the key-value store (stays unsupported until T28 gives it a
  type).
- **Depends on:** T16, T18. **Blocks:** T28.
- **Done when:** the sync tests pass unchanged on memory; new conformance cases run `replicateFromRemote` and
  `getPendingChains` (structure and order) on all four stores; a replicated event whose content does not hash to
  its id is refused by `insertReplicatedEvent` on every store.
- **Size:** L. **Risk:** medium.

## Decisions that bind it

- **DR-15** — The key-value store leaves the build in 0.1 (KV00) and is rebuilt in 0.2. Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them. No compatibility is kept. (`docs/decisions/README.md` DR-15 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

The part above. The key-value store's component budget becomes an option of `buildPendingChains` (for 0.2's rebuild).

**Out (later todos; do not start them):**

Redesigning sync (DR-15).

## Done when

- New conformance cases for `getPendingChains` pass on the three stores (Postgres with `trackPending: true`).
- Sync tests pass unchanged. Postgres 16/17 and SQLite pass (paste summaries).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/PendingChains.ts`, the three store files, conformance cases.

## Risks and defaults

- None beyond keeping behaviour identical (DR-15).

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
