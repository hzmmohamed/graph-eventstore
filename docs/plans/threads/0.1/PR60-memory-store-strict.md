# PR60: Memory store strict and simple inside

**PR title:** `refactor(memory): the memory store is strict and simple inside (T21)`  
**Branch:** `pr/60-memory-store-strict`  
**Todos:** T21  
**Depends on:** [PR56](PR56-reader-writer-derived.md)  
**Wave:** 10 · **Size:** M (1 d)  
**Unblocks:** [PR63](PR63-sqlite-decodes.md), [PR64](PR64-command-explorer-1.md), [PR65](PR65-positions-contract-memory.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Make the reference store the strictest: the conflict check runs inside the write transaction and honours windows; a context with no pinned filter never conflicts; the internal graph becomes a map by id, an array in sequence order and a per-tag index; undecodable payloads are reported per contract. Fixes B3 and memory's part of B4 and B20.

## Context: what exists today

- `src/GraphEventStoreClientMemory.ts` (about 1,500 lines before the earlier refactors): conflict read near 1060 and write near 1192 (verify), a `Graph` structure whose edges are written and never read. PR24 pinned `B3`, `B20` on memory. PR56 derived reader and writer from one instance.

### Builds on

- **PR56** (T20): Reader and writer derived from one instance.

## Todos covered

### T21. Memory store: strict, and simple inside

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T18, T20 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** The fix for `B3` is to call `checkConflicts` on the state read inside the existing `Effect.tx`; no new primitive
- **Review round 2:** Three stores in 0.1 (KV00).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T21. Memory store: strict, and simple inside (track A)

- **Goal:** fix `B3` and memory's part of `B4` and `B20`; make the reference store the strictest.
- **Files:** Mem only, plus conformance cases.
- **In scope:** the conflict check runs inside the write transaction (today the read is near 1060 and the write
  near 1192); it honours `occurredAt` windows; a context with no pinned filter never conflicts (the SQL
  stores follow in T23). Replace the `Graph` structure with a map by id, an array in
  sequence order and a per-tag index (edges are written and never read). A stored payload that does not decode is
  `StoredPayloadUndecodable`, and `onUndecodable` is honoured on `queryStream` and `subscribe`. `localStats`
  stays as is.
- **Depends on:** T18, T20 (same file).
- **Done when:** the `it.fails` markers for `B3` and `B20` are gone on memory; a test runs 50 concurrent appends
  validated against one context with a pinned filter they all match: exactly one succeeds.
- **Size:** M. **Risk:** medium.

## Decisions that bind it

- **Contract rule 1** — An `append` whose backlink points at an event that is neither stored nor earlier in the same chain fails with one error, `MissingCausalParent`, naming the event and the backlink. Sync code that receives children before parents parks them outside the store's append; it does not weaken the rule. (`docs/decisions/2026-12-contract-rules.md` §1)
- **Contract rule 3** — There is no implicit meaning for a list of filters: filters combine only through explicit combinators, each leaf evaluated on its own (tag, window, ids, predicate, lineage). `Filter.tag("A", "B")` means any of the tags with the same narrowing. (`docs/decisions/2026-12-contract-rules.md` §3 (DR-B))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The body and the scope note: the fix for `B3` is to call `checkConflicts` on the state read inside the existing `Effect.tx`; no new primitive. `localStats` stays as is.

**Out (later todos; do not start them):**

Positions (T27a).

## Done when

- The `it.fails` markers for `B3` and `B20` are gone on memory.
- A test runs 50 concurrent appends validated against one context with a pinned filter they all match: exactly one succeeds.
- Memory and conformance tests pass.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/GraphEventStoreClientMemory.ts`, conformance cases.

## Risks and defaults

- None beyond the body.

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
