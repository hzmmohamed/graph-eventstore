# PR63: SQLite decodes; one undecodable-row report on every store

**PR title:** `fix(sqlite): SQLite decodes; one undecodable-row report on every store (T24)`  
**Branch:** `pr/63-sqlite-decodes`  
**Todos:** T24  
**Depends on:** [PR32](PR32-sqlite-fixes.md), [PR60](PR60-memory-store-strict.md)  
**Wave:** 11 · **Size:** M (1 d)  
**Unblocks:** [PR65](PR65-positions-contract-memory.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Fix B10 and the rest of B20: SQLite decodes payloads with the registry schema so `revisePayload` upcasts run; on every store a row with an unknown tag is skipped and reported as `UNKNOWN_TAG`, a newer revision as `NEWER_REVISION`, and a payload that does not decode as `PAYLOAD` (or `StoredPayloadUndecodable` without the callback).

## Context: what exists today

- SQ: `toLiveEventNode` near 2305-2348, `EntrySql` near 77 (verify). `src/GraphNode.ts:180-191` and `src/LiveEventNodeBuilder.ts:14-21` document the SQLite exception. `Cursor.ts` and GESC comments say `onUndecodable` is Postgres-only. `src/test/revise-payload.test.ts`. PR32 and PR60 are merged; the key-value store is gone (its half of the body does not apply).

### Builds on

- **PR32** (T09): SQLite: delivery, counter sequence, cache, bound parameters, insert chunking.
- **PR60** (T21): Memory store strict and simple inside.

## Todos covered

### T24. SQLite decodes; every store reports undecodable rows the same way

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T01, T09, T21 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Also reports `NEWER_REVISION` alongside `UNKNOWN_TAG` (`evolution.md` §2 rule 2).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T24. SQLite decodes; every store reports undecodable rows the same way (track B)

- **Goal:** fix `B10` and the rest of `B20`.
- **Files:** SQ (`toLiveEventNode` near 2305-2348, `EntrySql` near 77, every read path); KV (`getById` and the
  pending reads call the undecodable hook; `onUndecodable` honoured); `GraphNode.ts:180-191` and
  `LiveEventNodeBuilder.ts:14-21` (remove the documented SQLite exception); `Cursor.ts` and GESC comments
  ("Postgres only" removed from `onUndecodable`); `src/test/revise-payload.test.ts` (run on all four stores).
- **In scope:** SQLite decodes with the registry schema, so `revisePayload` upcasts run; a row whose tag is not in
  the registry is skipped on reads (as Postgres does) and reported to `onUndecodable` as `UNKNOWN_TAG`; a row
  whose payload does not decode is reported as `PAYLOAD` or, without the callback, fails with
  `StoredPayloadUndecodable`. Same on the key-value store.
- **Depends on:** T01 (decision 4), T09, T21.
- **Done when:** the `it.fails` markers for `B10` and `B20` are gone everywhere; `revise-payload.test.ts` passes
  on four stores.
- **Size:** M. **Risk:** medium (a consumer that read raw payloads from SQLite breaks; none is known).

## Decisions that bind it

- **Contract rule 4** — SQLite decodes payloads like the other stores. (`docs/decisions/2026-12-contract-rules.md` §4)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The body for memory, SQLite and Postgres, plus round 1: report `NEWER_REVISION` alongside `UNKNOWN_TAG` (`evolution.md` §2 rule 2).

**Out (later todos; do not start them):**

The key-value store (0.2).

## Done when

- The `it.fails` markers for `B10` and `B20` are gone everywhere; `revise-payload.test.ts` passes on the three stores.
- Postgres 16/17 and SQLite pass (paste summaries). API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/GraphEventStoreClientSqlite.ts`, `src/GraphNode.ts`, `src/LiveEventNodeBuilder.ts`, `src/Cursor.ts`, GESC comments, `src/test/revise-payload.test.ts`, conformance cases.

## Risks and defaults

- A consumer reading raw SQLite payloads breaks; none is known (body).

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
