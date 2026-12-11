# PR89: The Postgres store as a Layer in a Cloudflare Worker (Hyperdrive path)

**PR title:** `feat(alchemy): the Postgres store as a Layer in a Cloudflare Worker over Hyperdrive (L05a)`  
**Branch:** `pr/89-worker-postgres-layer`  
**Todos:** L05a  
**Depends on:** [PR12](PR12-pg-query-once.md), [PR23](PR23-pg-event-cache-resolver.md), [PR29](PR29-pg-per-table-names.md), [PR31](PR31-pg-sync-table-opt-in.md), [PR87](PR87-alchemy-skeleton.md)  
**Wave:** 23 · **Size:** M (1 d)  
**Unblocks:** [PR92](PR92-serve-worker.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

The Postgres store runs inside a Cloudflare Worker as an Effect Layer over Hyperdrive (so `@effect/sql-pg` runs unchanged over the Workers TCP socket), with `live: false` and `migrate: false` enforced, wired by Alchemy bindings so no environment variable is written by hand.

## Context: what exists today

- PR87's `packages/graph-eventstore-alchemy` with `./Cloudflare` stubs; the Postgres store package (PR84) with T05–T08's fixes (PR12, PR13, PR23, PR29, PR31). `alchemy-integration.md` §3.4 shows the Cloudflare stack; DR-19 chose Hyperdrive.

### Builds on

- **PR12** (T05): Postgres: run every query once.
- **PR23** (T08 (second half), E01): Postgres: event cache as SqlResolver; batched migration side table; bounded cache.
- **PR29** (T06): Postgres: per-table object names, payload indexes option, migration.
- **PR31** (T07): Postgres: sync side table opt-in.
- **PR87** (L04): Alchemy package skeleton (., ./Cloudflare, ./Testing), import lint, weekly canary.

## Todos covered

### L05a. The Postgres store as a Layer in a Cloudflare Worker (Neon)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** L04, T05–T08; DR-19 · **detail** [`architecture/alchemy-integration.md`](../../../architecture/alchemy-integration.md) (L05)
- **Review round 1:** Split from L05 (wake half is L05b).
- **Review round 2:** Retargeted by the owner (round-2 item 3): the 0.1 host is a Cloudflare Worker over Neon. Builds the path DR-19 decides (Hyperdrive, so `@effect/sql-pg` runs unchanged); DEP01 confirms it by measurement. The AWS store Layer moves to L05b (0.3). No RouteLab source is needed (R2C-28).
- **Done when (0.1):** under `alchemy dev`, the Worker appends and queries through the Layer against a local Postgres, and the Postgres contract tests pass through it; no environment variable is written by hand.

**Detailed body:**

From `docs/architecture/alchemy-integration.md` (copied):

#### L05. AWS: the Postgres store and the wake as Layers

- **Goal:** `GraphAws.postgres(db, …)` and `GraphAws.wake(model)` as in section 3.2.
- **Files:** `packages/graph-eventstore-alchemy/src/Aws.ts`, `examples/aws/`. Pattern source:
  `RL:infra/stack/src/serverless/{ProjectorWake,sync-server}.ts`, `RL:apps/event-sync-server/src/aws-runtime.ts`.
- **In scope:** `RDS.Connect` by secret and by IAM token; `SQL.PostgresLayer`; `live: false`, `migrate: false`
  enforced in types; queues and dead-letter queues per wake class with stable logical ids; `QueueSink`.
- **Out of scope:** the drain (L06); schema (L07).
- **Split in the plan:** **L05a** (milestone 0.1, retargeted by round-2 decision 3: the Postgres store as a Layer
  in a Cloudflare Worker, over Hyperdrive or Neon's serverless driver per DR-19, `live: false`, `migrate: false`;
  done when under `alchemy dev` the Worker appends and queries through the Layer against a local Postgres and the
  Postgres contract tests pass through it) and **L05b** (milestone 0.3: the AWS half, `RDS.Connect`,
  `SQL.PostgresLayer` on a function, and the wake's queues and dead-letter queues per wake class, `QueueSink`;
  depends on L03).
- **Depends on:** L03, L04, T05–T08. **Takes over** the first half of C19.
- **Done when:** in `alchemy dev`, a function appends through the Layer and a message appears on the emulated
  queue; no environment variable is written by hand in the example.
- **Size:** M. **Risk:** medium.

## Decisions that bind it

- **DR-19** — Hyperdrive: `@effect/sql-pg` runs unchanged over the Workers TCP socket; Neon's driver would need a shim under `SqlClient`. DEP01 records round trips for both as evidence. (`docs/decisions/README.md` DR-19 (decided 2026-12-11))
- **DR-16** — `alchemy` (and `@alchemy.run/domain` for DOC02) is a dev dependency of the Alchemy integration package and the example; a peer of the Alchemy package only. (`docs/decisions/README.md` DR-16 (decided))
- **DR-09** — The deployment boundary: ports and a manifest, never Alchemy in the core, as written in `docs/architecture/alchemy-integration.md` §4.1. (`docs/decisions/README.md` DR-09 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`GraphCloudflare.postgres(...)` (name per §3.4) in `src/Cloudflare.ts`: a Layer building the Postgres store from a Hyperdrive binding, `live: false`, `migrate: false` in its type; an example Worker in `examples/company/` (the shipping model) appending and querying; a test under `alchemy dev` against a local Postgres (`compose.yaml`) running the Postgres contract tests through the Layer.

**Out (later todos; do not start them):**

The AWS Layer (L05b, 0.3); `serve` (PR92); deploying (PR97).

## Done when

- Under `alchemy dev`, the Worker appends and queries through the Layer against a local Postgres, and the Postgres contract tests pass through it (paste the run); no environment variable is written by hand.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`packages/graph-eventstore-alchemy/src/Cloudflare.ts`, `examples/company/` (Worker, stack), tests.

## Risks and defaults

- `alchemy dev` may need `wrangler`/Miniflare: DR-34 (installing Cloudflare's test tooling) is still only recommended. Default: use what `alchemy dev` itself brings; if it needs `wrangler` as a separate dev dependency, install it pinned and dev-only in the example (state it), since DR-16 covers the example's Alchemy tooling; if that seems beyond DR-16, ask with the question tool citing DR-34.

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
