# PR01: Repo readiness: CI (Node 22/24, Postgres 16/17 service), lint fix, toolchain pins, compose.yaml, changesets init, plan-graph check, PR template

**PR title:** `ci: repository readiness — CI, lint fix, toolchain pins, compose.yaml, changesets, plan-graph check (RD01)`  
**Branch:** `pr/01-repo-readiness`  
**Todos:** RD01  
**Depends on:** nothing  
**Wave:** 1 · **Size:** M (1 d)  
**Unblocks:** [PR03](PR03-kv-out-of-build.md), [PR04](PR04-self-contained-tests.md), [PR05](PR05-api-report.md), [PR06](PR06-sync-ports.md), [PR07](PR07-chains-fixes.md), [PR08](PR08-registry-refusals-seal.md), [PR09](PR09-command-returns-ids.md), [PR10](PR10-type-cost-bench.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Give every later thread a way to prove its work green. Today the repository has no CI, `pnpm lint` fails before it lints anything, the toolchain is not pinned and there is no documented Postgres. This PR adds a GitHub Actions workflow, fixes lint, pins Node and pnpm, adds a `compose.yaml` with Postgres 16 and 17, initialises changesets, writes the plan-graph check and adds a pull-request template.

## Context: what exists today

- Root `package.json`: `"packageManager": "pnpm@12.16.0"`, scripts `build`/`test`/`typecheck` as `pnpm -r …` and `lint` as `oxlint .`; dev dependencies `oxlint ^1.60.0`, `typescript ^5.9.3`, `@typescript/native-preview` (tsgo). No `engines`, no `.nvmrc`, no `.github/`, no `.changeset/`, no `scripts/`, no `compose.yaml`.
- `packages/graph-eventstore/.oxlintrc.json` and `packages/json-logic-effect/.oxlintrc.json` both contain only `{"extends": ["../oxlint-config/base.json"]}`, and that file does not exist (a leftover from the monorepo the library was copied out of). Check the root for an `.oxlintrc.json` too.
- `pnpm test` in `packages/graph-eventstore` without a database: 6 of 56 files fail with ECONNREFUSED on 5432 (they expect `localhost:5432/routelab`, user `postgres`, password `password`); `PROJECTOR_IT=1` enables the `*.pg.test.ts` projector suites. T02 (PR04) makes this self-contained with `GES_PG_URL`; until then the Postgres CI job is advisory.
- pnpm 12.16.0 exists (it is what the owner's machine runs); Node on the owner's machine is 24.15.
- The plan's index tables are in `docs/plans/2026-12-11-rebuild-plan.md` (one `### Index` per milestone, columns Id / Goal / Depends on / Size) and the PR table is in its "0.1 PR sequence" section (PR / What / Todos / Depends on / Group / Blocking decisions / Size). Thread briefs live in `docs/plans/threads/0.1/` (one file per PR row plus `README.md`).
- OA-5 (the plan merged to `main`) is done: `main` holds the whole design.

## Todos covered

### RD01. Repository readiness: CI, lint, toolchain pins, Postgres for threads, changesets, the plan-graph check

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** — (OA-5: `plan/integration` merged to `main`) · **detail** this plan, "0.1 PR sequence"
- **Review round 2:** New (R2C-01, R2C-02, R2C-07, R2C-08, R2C-09, R2C-24). A GitHub Actions workflow on Node 22 and 24: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, plus a job with a Postgres 16 and 17 service that sets `GES_PG_URL` (advisory until T02 lands, then required). Fix `pnpm lint` (both `.oxlintrc.json` extend a missing `../oxlint-config/base.json`: inline the rules). Pin the toolchain: `engines` and `.nvmrc` (Node 22), one `packageManager` pnpm version that exists and matches CI's corepack. `compose.yaml` with Postgres 16 and 17 for threads. `.changeset/` initialised. `scripts/plan-graph.ts` (parse this plan's index tables, expand ranges, check dangling ids, cycles, milestone order and table order) run in CI. A pull-request template asking for the plan upkeep line. Branch protection is owner action OA-1.
- **Done when (0.1):** CI is green on `main` with every job above; the plan-graph check fails on a dangling id in a scratch edit.

**Detailed body:**

_None: the plan entry above is the whole body (its "Review round 2" line lists every item)._

## Decisions that bind it

- **DR-11** — 0.x semantics, changesets, npm provenance, supported runtimes, peer ranges as written in `release.md`. (`docs/decisions/README.md` DR-11 (decided 2026-12-11); `docs/architecture/release.md`)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

- `.github/workflows/ci.yml`: on push to `main` and on pull requests; matrix Node 22 and 24; `corepack enable`, `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`. A second job with Postgres 16 and 17 services that sets `GES_PG_URL` (and, until PR04 lands, the old `localhost:5432/routelab` database and `PROJECTOR_IT=1`) and runs the suite; mark it `continue-on-error: true` with a comment "required from PR04 (T02)".
- A `plan-graph` job running `scripts/plan-graph.ts`.
- Fix lint: inline the rules both `.oxlintrc.json` files expected (or a root `.oxlintrc.json` the packages extend). Keep the rules conservative; if enabling a rule surfaces many existing violations, leave it off and say so in the PR body.
- Toolchain: root `engines` (`node: ">=22.18"`, `pnpm: "12.16.0"` or the exact version you pin), `.nvmrc` with `22`, and the `packageManager` field matching what corepack installs in CI.
- `compose.yaml` at the root with two services, Postgres 16 on port 5416 and Postgres 17 on port 5417 (user `postgres`, password `password`, database `ges`), and a short "Running the Postgres suite" section in the root `README.md` giving the two `GES_PG_URL` values.
- `.changeset/` initialised (`@changesets/cli` as a root dev dependency, `config.json` with `baseBranch: "main"`, `access: "public"`, the private packages ignored until T47). No changeset check yet: REL01 (PR11) wires it to the API report.
- `scripts/plan-graph.ts`: parse every milestone's index table and the 0.1 PR table; expand ranges (`T32–T35`, `T05–T08`); ignore `DR-…`/`OA-…` and the done todo `T01`; fail on a dangling id, a cycle, a todo whose dependency sits in a later milestone, a table out of dependency order, a 0.1 todo not covered by a PR row (except the gate REL02), a PR row whose group is not 1 + the max group of its dependencies, and a PR row without a file in `docs/plans/threads/0.1/`. Print the 0.1 critical path. Run it with `node` (Node ≥ 22.18 strips types) or `tsx`; add a root script `plan-graph`.
- `.github/pull_request_template.md`: todo ids, the thread file, checks run (with the Postgres summary line for SQL PRs), "plan updated: yes / not needed", "changeset: yes / not needed".

**Out (later todos; do not start them):**

- Branch protection (owner action OA-1, after this PR is green; say so in the PR body).
- Making `pnpm test` self-contained (T02, PR04), the API report (PR05), the import-cycle check (PR06), the changeset check (PR11).
- Any source change beyond what lint needs to pass (if lint needs code changes, prefer turning the rule off).

## Done when

- CI is green on the PR with every job above (the Postgres job may be red-but-advisory; say which tests fail and why).
- The plan-graph check passes on `main`'s plan and fails on a scratch edit that adds a dangling id (show both runs in the PR body).
- `pnpm lint` exits 0 at the root.
- `docker compose up -d` starts both databases and the README's two `GES_PG_URL` values connect (`psql` or a one-line node check).

**Commands:**

This PR creates the checks. At the root: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test` (no database: the six Postgres files fail as today, which the advisory job records), the plan-graph script, and `docker compose up -d` with a connection check on both ports. Paste each result in the PR body.

## Files likely touched

`.github/workflows/ci.yml`, `.github/pull_request_template.md`, root `package.json`, `.nvmrc`, `compose.yaml`, `.changeset/config.json`, `.changeset/README.md`, `scripts/plan-graph.ts`, both `.oxlintrc.json`, `pnpm-lock.yaml`, root `README.md`.

## Risks and defaults

- **pnpm version:** keep 12.16.0 (installed here, exists on npm). If corepack cannot fetch it in CI, use `pnpm/action-setup` with the same version.
- **Node ≥ 22.18** is needed for `node script.ts`; if a CI image has an older 22, use `tsx` instead.
- **New dev dependency:** `@changesets/cli` (and `tsx` if used). Installing these is in scope; name them in the PR body.
- **Lint rules:** the missing base config is unknown; pick oxlint's defaults plus `correctness`, and leave stricter categories off.
- The plan-graph parser must tolerate the table's prose cells (e.g. `— (OA-5: …)`, `T22 and T27a for their laws`): treat any id-shaped token as a dependency and ignore `DR-`/`OA-` ids.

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
