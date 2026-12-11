# PR97: Confirm the driver by measurement (DR-19), deploy the 0.1 stack once to Cloudflare and Neon, smoke-test over HTTP and MCP, destroy

> **Owner action this PR needs: OA-4.** The Cloudflare account id and API token and the Neon API key come from the owner through T3's `request_secret` tool (never chat), go straight into GitHub secrets with `gh secret set`, and are used only by the deploy workflow. Request them as the first step; if the owner does not provide them, finish everything else (workflow, smoke test, measurement script), open the PR and end with `Needs you: OA-4 credentials`.

**PR title:** `ci: the 0.1 deploy — one Worker over Neon, deployed once, smoke-tested over HTTP and MCP, destroyed (DEP01)`  
**Branch:** `pr/97-deploy-smoke`  
**Todos:** DEP01  
**Depends on:** [PR92](PR92-serve-worker.md), [PR96](PR96-store-schema-gate.md)  
**Wave:** 27 · **Size:** M (1 d)  
**Unblocks:** [PR98](PR98-getting-started.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Prove the 0.1 path end to end on real infrastructure, once: measure round trips per command for Hyperdrive and Neon's serverless driver against a Neon branch (confirming DR-19), then a `workflow_dispatch` workflow deploys the 0.1 stack with `alchemy deploy` to the owner's Cloudflare and Neon accounts, smoke-tests a command and a query through the generated HTTP client and an MCP client, and always runs `alchemy destroy`.

## Context: what exists today

- PR89 (Worker Postgres Layer over Hyperdrive), PR92 (`serve`), PR96 (`StoreSchema`, `gate`) and the example `examples/company/`. DR-18: owner's personal Cloudflare and Neon accounts, credentials into GitHub secrets via a secret prompt. DR-19: Hyperdrive is decided; this PR records the evidence.

### Builds on

- **PR92** (L13): serve: one fetch for HTTP, RPC and MCP on a Worker.
- **PR96** (L07): Graph.StoreSchema and Graph.gate (lock, domain lint, evolution).

## Todos covered

### DEP01. The 0.1 deploy: one Cloudflare Worker over Neon, deployed once, smoke-tested over HTTP and MCP, destroyed

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** L05a, L07, L13; DR-18, DR-19 (OA-4) · **detail** [`architecture/alchemy-integration.md`](../../../architecture/alchemy-integration.md) §3.4 and DEP01
- **Review round 2:** New (R2C-06; owner, round-2 item 3). Its first step **confirms DR-19** (decided 2026-12-11: Hyperdrive) by recording round trips per command for Hyperdrive and Neon's serverless driver against a Neon branch. Then a `workflow_dispatch` workflow deploys the 0.1 stack with `alchemy deploy` to the owner's Cloudflare and Neon accounts (credentials from GitHub secrets, DR-18), smoke-tests a command and a query through the generated HTTP client and an MCP client, and runs `alchemy destroy` always, even on failure.
- **Done when (0.1):** the workflow's log, linked from the PR, shows deploy, both smoke paths green and destroy; the accounts hold nothing afterwards; DR-19 is recorded as confirmed by measurement.

**Detailed body:**

From `docs/architecture/alchemy-integration.md` (copied):

#### DEP01. The 0.1 deploy: one Worker over Neon, deployed once, smoke-tested, destroyed (review round 2)

- **Goal:** prove the 0.1 path end to end on real infrastructure, once (owner, round-2 decision 3).
- **Files:** `examples/company/alchemy.run.ts` (section 3.4's 0.1 stack), `examples/company/smoke.test.ts`, a
  `workflow_dispatch` CI workflow `deploy-smoke.yml`.
- **In scope:** first, **decide the Workers ↔ Postgres driver** (DR-19: Hyperdrive or Neon's serverless driver),
  recording round trips per command for both against a Neon branch; then `alchemy deploy` from CI with the
  owner's Cloudflare and Neon credentials from GitHub secrets (DR-18, owner action OA-4); the smoke test runs a
  command and a query through the generated HTTP client and through an MCP client; `alchemy destroy` in the same
  workflow, always, even on failure.
- **Out of scope:** AWS (L05b, L06); units; materialisation; a standing environment.
- **Depends on:** L05a, L07, L13; DR-18, DR-19; OA-4.
- **Done when:** the workflow's log, linked from the PR, shows deploy, both smoke paths green, and destroy; the
  accounts hold nothing afterwards.
- **Size:** M. **Risk:** medium (first real deploy; credentials).

## Decisions that bind it

- **DR-18** — The 0.1 deploy runs on the owner's personal Cloudflare and Neon accounts; credentials come from the owner through a secret prompt into GitHub secrets, never into the repository or a chat. (`docs/decisions/README.md` DR-18 (decided))
- **DR-19** — Hyperdrive: `@effect/sql-pg` runs unchanged over the Workers TCP socket; Neon's driver would need a shim under `SqlClient`. DEP01 records round trips for both as evidence. (`docs/decisions/README.md` DR-19 (decided 2026-12-11))
- **DR-16** — `alchemy` (and `@alchemy.run/domain` for DOC02) is a dev dependency of the Alchemy integration package and the example; a peer of the Alchemy package only. (`docs/decisions/README.md` DR-16 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

1. **Credentials (OA-4):** request each value with T3's `request_secret` tool (`delivery: "file"`): the Cloudflare account id, a Cloudflare API token (scopes: Workers Scripts edit, Hyperdrive edit, Account settings read), and the Neon API key (and project id if the stack needs one). Store each with `gh secret set <NAME> < "$file"` (names: `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `NEON_API_KEY`). Never echo them, never write them to the repository, the PR or chat.
2. **Measure:** against a Neon branch created for the run, record round trips per command (append, a query, a command with a requirement) for Hyperdrive and for Neon's serverless driver (the latter in a throwaway script only, not in the library); put the table in the PR body and in `docs/decisions/README.md`'s DR-19 row ("confirmed by measurement, PR97").
3. **Workflow** `.github/workflows/deploy-smoke.yml` (`workflow_dispatch`): `alchemy deploy` of `examples/company/alchemy.run.ts` (the 0.1 stack of `alchemy-integration.md` §3.4), `examples/company/smoke.test.ts` running a command and a query through the generated HTTP client and through an MCP client, `alchemy destroy` in an `if: always()` step, and a final check that the accounts hold nothing from the stack (list Workers, Hyperdrive configs and Neon branches by the stack's name prefix).
4. **Run it once** from the PR branch (`gh workflow run deploy-smoke.yml --ref pr/97-deploy-smoke`), link the run in the PR body.

**Out (later todos; do not start them):**

AWS (L05b, L06); units; materialisation; a standing environment.

## Done when

- The workflow's log, linked from the PR, shows deploy, both smoke paths green and destroy; the post-destroy check shows nothing left in either account.
- DR-19 is recorded as confirmed with the round-trip table.
- Repository checks green as usual.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check (PR05): regenerate the reports and commit the diff
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`examples/company/alchemy.run.ts`, `examples/company/smoke.test.ts`, `.github/workflows/deploy-smoke.yml`, `docs/decisions/README.md`, `docs/plans/2026-12-11-rebuild-plan.md` (DEP01 done).

## Risks and defaults

- **If the measurement favours Neon's driver by a wide margin**, keep Hyperdrive (decided), record the numbers and add a one-line note to DR-19 for the owner; do not switch drivers in this PR.
- **If destroy fails**, re-run it and, failing that, delete the leftovers by name with the provider CLIs/APIs, then report exactly what was left and removed.
- A `workflow_dispatch` workflow must exist on the default branch to be dispatched by name in some setups; if `gh workflow run` refuses on the PR branch, trigger it with `on: push` limited to this branch for the one run, then switch back to `workflow_dispatch` before finishing.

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
