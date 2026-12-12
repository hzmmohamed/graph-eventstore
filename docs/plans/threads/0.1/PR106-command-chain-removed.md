# PR106: The command builder chain leaves the public surface

**PR title:** `refactor(command)!: Command.make(name, { … }) is the only way to write a command; the builder chain and eventIdSchema removed (AE05, second half)`  
**Branch:** `pr/106-command-chain-removed`  
**Todos:** AE05 (second half)  
**Depends on:** [PR102](PR102-registry-chain-removed.md), [PR105](PR105-command-definition.md)  
**Wave:** 26 · **Size:** M+ (1½ d)  
**Unblocks:** [PR107](PR107-command-record.md), [PR108](PR108-model-from-lists.md), [PR109](PR109-commands-run-ids.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

It is one of the API ergonomics batch (PR100–PR112), which carries out the owner's decisions of 2026-12-12 on the study [`docs/architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) (decisions DR-65 to DR-73, [`docs/decisions/2026-12-api-ergonomics.md`](../../../decisions/2026-12-api-ergonomics.md)). Read the study's sections named below before changing anything; its sketch layer ([`docs/architecture/api-ergonomics/`](../../../architecture/api-ergonomics/README.md)) implements each proposal over today's API and is the reference for the types.

## Goal

One way to write a command (DR-68): `withInput`, `emits`, `require`, `query`, `queryById`, `uses`, `handler`, `handlerEffect` and `build` leave the public surface, `eventIdSchema` gives way to `Id.existing`, and every remaining command in tests, fixtures, laws and benches is an object.

## Context: what exists today

- After PR105 the object form exists and the example, demo and docs use it. The chain is still used across packages' tests (`grep -rln "\.withInput(\|\.handler(\|\.build()" packages`), the testing package's laws and stories, `packages/graph-eventstore-api` tests, the Alchemy package's tests and the runtime bench.
- After PR102 every registry in those files is already a `define`, so this migration touches only commands.

### Builds on

- **PR102** (AE02 (second half)): The registry chain, `.seal()` and the identity lint leave the public surface.
- **PR105** (AE05 (first half)): `Command.make(name, { … })`: a command as one definition object.

## Todos covered

**This PR's part: the removal and the migration of what is left (PR105 added the object form).**

### AE05. `Command.make(name, { … })` over the existing pipeline; `Id.existing`; remove the builder chain from the public surface (P3)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** AE02, AE04; DR-68, DR-69 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §1.2, §5.2
- **Owner decisions (2026-12-12):** DR-68, DR-72 (`docs/decisions/2026-12-api-ergonomics.md`)

**Detailed body:**

From `docs/architecture/api-ergonomics.md` §8 (copied; if the file has changed since, the file wins):

| Id | Todo | Depends on | Size |
|---|---|---|---|
| AE05 | `Command.make(name, { … })` over the existing pipeline; `Id.existing`; remove the builder chain from the public surface (P3) | AE04 | L |

The design is the study's §1.2, §5.2: read it there (the before and after code, what each field means, what is required and what is optional, and the cost). This brief's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-68** — One definition object, `Command.make(name, { description, offline, input, requires, emits, handle })`, replaces the builder chain before 0.1; no second way. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-68 (decided 2026-12-12))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. (`docs/decisions/README.md` DR-15)
- **DR-72** — The batch AE02–AE11 lands before the getting-started guide and the template (PR98, PR99); AE01 first. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-72 (decided 2026-12-12))
- **The batch's rename rule** (owner, 2026-12-12): every public name this PR renames or removes is changed everywhere in the same PR: every package (`packages/*/src`, their tests and type tests), `examples/company` (including the demo's `Day.ts`, `Requests.ts`, `Story.ts`, `Checks.ts`), `examples/side-by-side`, the testing package's library model, the docs site (`docs-site/`, its demo under `docs-site/.vitepress/theme/demo/`), the package READMEs, `api/*.api.md` and `api/errors.md`. No alias, deprecation shim or second spelling is kept (DR-15, DR-68). The demo on GitHub Pages (`docs-site/demo.md`, built by `pnpm docs:build`) keeps working: the day runs to the same outcomes.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `CommandBuilder` and its chain methods are no longer exported from any public entry point (the pipeline stays internal); `eventIdSchema` is removed from the root (`Id.existing` replaces it; `liveEventNodeSchema` follows PR111's entry-point cut).
- Every remaining command is rewritten as an object: tests, type tests, conformance fixtures, the testing package's laws (`src/laws/`), `Verify` and `Story` tests and snapshots, the Api and Alchemy packages' tests, `bench/runtime/`.
- `R04`'s cross-registry `.require` becomes a requirement from another kit in `requires`; its test kept.

**Out (later todos; do not start them):**

`Command.record` (PR107); the command registry built from a list (PR108).

## Done when

- `grep -rn "\.withInput(\|\.handlerEffect(\|eventIdSchema" packages examples docs-site` is empty; `api/graph-eventstore.api.md` lists no builder method.
- Every package's test count is unchanged (say the counts); `Verify` snapshots unchanged except where a definition's text appears.
- The rename rule above holds: no old spelling left in packages, examples, the demo, the docs site or the API reports; the demo's day runs to the same outcomes; `docs/plans/2026-12-11-rebuild-plan.md` gains a "Done in PR106" line under AE05.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- `pnpm plan-graph`, `pnpm import-cycles`
- `pnpm api-report` (regenerate and commit the reports; `pnpm api-report:check` must pass), `pnpm error-catalogue:check`, and a changeset for every package whose report changed
- `pnpm docs:build` (the docs site with the demo, as `pages.yml` deploys it to GitHub Pages) and `pnpm docs:examples`
- `pnpm --filter ./examples/company test` and `pnpm --filter ./examples/side-by-side test` (the demo's day, its story and `Verify.model`; both are in `pnpm test`, named here because they must not be skipped)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore/src/{CommandBuilder,index,StoreSchemas}.ts`, every test with a command, `packages/graph-eventstore-testing/src/`, `packages/graph-eventstore-api/src/test/`, `packages/graph-eventstore-alchemy/src/test/`, `packages/graph-eventstore/bench/runtime/`, `api/`.

## Risks and defaults

- **Snapshots that print a command's definition** (`Verify` reports): regenerate only where the text changed, and say which in the PR body.
- **Type cost:** run `pnpm bench:types --quick` (PR100) before and after, and paste the rows for the styles this PR touches in the PR body; a slower row is a finding to report, not a reason to stop.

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
