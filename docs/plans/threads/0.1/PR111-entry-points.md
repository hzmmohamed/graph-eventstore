# PR111: Entry points: the root for model authors, `graph-eventstore/store` for the contract

**PR title:** `refactor!: the root entry holds what a model author uses; the store contract moves to graph-eventstore/store (AE10)`  
**Branch:** `pr/111-entry-points`  
**Todos:** AE10  
**Depends on:** [PR107](PR107-command-record.md), [PR108](PR108-model-from-lists.md), [PR109](PR109-commands-run-ids.md), [PR110](PR110-vocabulary-renames.md)  
**Wave:** 28 · **Size:** M+ (1½ d)  
**Unblocks:** [PR112](PR112-example-docs-rewrite.md), [PR98](PR98-getting-started.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

It is one of the API ergonomics batch (PR100–PR112), which carries out the owner's decisions of 2026-12-12 on the study [`docs/architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) (decisions DR-65 to DR-73, [`docs/decisions/2026-12-api-ergonomics.md`](../../../decisions/2026-12-api-ergonomics.md)). Read the study's sections named below before changing anything; its sketch layer ([`docs/architecture/api-ergonomics/`](../../../architecture/api-ergonomics/README.md)) implements each proposal over today's API and is the reference for the types.

## Goal

Autocomplete on `graph-eventstore` and its reference page show what a model is written and run with (about 40 names), and the store contract has its own entry point, `graph-eventstore/store`, that the store packages and code that appends or reads directly import.

## Context: what exists today

- The root entry exports 181 names (`api/graph-eventstore.api.md`; the budget in `api/budget.json` is 182). A model author uses about twenty; the rest are the store contract (`EventStoreReader`, `Position`, `RangeRead`, `Prunable`, `DraftEventChain`, filters as data, hashing, store errors), plumbing (`isInputSlot`, `backlinkTagMismatch`, `takeWithinBudget`, `resolveLocalOnlyTags`, `windowContains`) and type helpers (`UnwrapBacklinkTarget`, `RequiredBacklinkKeys`). Study §5.5 has the proposed split.
- Entry points today: `.` (`src/index.ts`), `./memory`, `./internal` (74 names), set in `packages/graph-eventstore/package.json` `exports` and checked by `scripts/api-report.ts`, `scripts/dist-smoke.ts`, `scripts/pack-smoke.ts` and the budget.
- The docs site's reference is generated per entry point from the API reports (`scripts/docs-site.ts reference`).
- By the time this PR starts, PR101–PR110 have changed every model-author name; this PR moves names, it renames nothing.

### Builds on

- **PR107** (AE06): `Command.record(tag, …)`: commands derived from a fact.
- **PR108** (AE07): `Model.make` from lists, the Api exposing by value, and `underMerge`.
- **PR109** (AE08): `Commands.run`, and a result's `ids`, `all` and `appended`.
- **PR110** (AE09): Vocabulary: path agreements (`agree`), `_tag: "Requirement"`, `Memory.layer` and its siblings.

## Todos covered

### AE10. Entry points: the root for model authors, `graph-eventstore/store` for the contract; the API report budget lowered to match (P10)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** AE06–AE09; DR-71 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §5.5
- **Owner decisions (2026-12-12):** DR-71, DR-72 (`docs/decisions/2026-12-api-ergonomics.md`)

**Detailed body:**

From `docs/architecture/api-ergonomics.md` §8 (copied; if the file has changed since, the file wins):

| Id | Todo | Depends on | Size |
|---|---|---|---|
| AE10 | Entry points: the root for model authors, `graph-eventstore/store` for the contract; the API report budget lowered to match (P10) | AE02–AE09 | M |

The design is the study's §5.5: read it there (the before and after code, what each field means, what is required and what is optional, and the cost). This brief's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-71** — The root entry point holds what a model author uses (about 40 names); the store contract moves to `graph-eventstore/store`. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-71 (decided 2026-12-12))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. (`docs/decisions/README.md` DR-15)
- **DR-72** — The batch AE02–AE11 lands before the getting-started guide and the template (PR98, PR99); AE01 first. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-72 (decided 2026-12-12))
- **The batch's rename rule** (owner, 2026-12-12): every public name this PR renames or removes is changed everywhere in the same PR: every package (`packages/*/src`, their tests and type tests), `examples/company` (including the demo's `Day.ts`, `Requests.ts`, `Story.ts`, `Checks.ts`), `examples/side-by-side`, the testing package's library model, the docs site (`docs-site/`, its demo under `docs-site/.vitepress/theme/demo/`), the package READMEs, `api/*.api.md` and `api/errors.md`. No alias, deprecation shim or second spelling is kept (DR-15, DR-68). The demo on GitHub Pages (`docs-site/demo.md`, built by `pnpm docs:build`) keeps working: the day runs to the same outcomes.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `graph-eventstore` (root): `Registry`, `Model`, `Command`, `Commands`, `Query`, `Queries`, `Requirement`, `Rule`, `Filter`, `Fold`, `Id`, `Actor`, the `EventStore` service, `RequirementFailed` and the other errors a caller handles, and the types they need (`EventId`, `StoredEvent`, `CommandSuccess`, `AnswerOf`, `InputOf`, `ErrorsOf`, …): about 40 names. Write the list in the PR body with one line per name saying who uses it.
- `graph-eventstore/store`: the store contract, for store packages and code that appends or reads directly (`EventStoreReader`, `EventStoreWriter`, `Position`, capabilities, `DraftEventChain`, filters as data, hashing, store errors, migrations, pending chains): about 110 names. Anything neither a model author nor a store needs goes to `graph-eventstore/internal` or is unexported.
- `graph-eventstore/memory` and `graph-eventstore/internal` stay. The store packages, the Api, testing and Alchemy packages import from `/store` where they used the root for contract names.
- `package.json` `exports` (ESM and CJS), the API report per entry point, `api/budget.json` lowered to the new counts (root about 40), `dist-smoke`, `pack-smoke`, the docs site's reference pages, and `docs/architecture/module-restructure.html` if it lists entry points.

**Out (later todos; do not start them):**

Renaming anything (done by PR101–PR110); new names.

## Done when

- `api/graph-eventstore.api.md` shows the root at or under the lowered budget and a `./store` section; `pnpm api-report:check`, `pnpm dist-smoke` and `pnpm pack-smoke` pass; a scratch install imports `graph-eventstore/store` in ESM and CJS.
- The example, the side-by-side and the demo import only from the root (and `/memory`); the docs site's reference has one page per entry point.
- The rename rule above holds: no old spelling left in packages, examples, the demo, the docs site or the API reports; the demo's day runs to the same outcomes; `docs/plans/2026-12-11-rebuild-plan.md` gains a "Done in PR111" line under AE10.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- `pnpm plan-graph`, `pnpm import-cycles`
- `pnpm api-report` (regenerate and commit the reports; `pnpm api-report:check` must pass), `pnpm error-catalogue:check`, and a changeset for every package whose report changed
- `pnpm docs:build` (the docs site with the demo, as `pages.yml` deploys it to GitHub Pages) and `pnpm docs:examples`
- `pnpm --filter ./examples/company test` and `pnpm --filter ./examples/side-by-side test` (the demo's day, its story and `Verify.model`; both are in `pnpm test`, named here because they must not be skipped)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore/src/index.ts`, a new `src/store.ts`, `src/internal/`, `packages/graph-eventstore/package.json`, the build config (`tsdown`/`tsup` entries), `packages/graph-eventstore-{postgres,sqlite,api,testing,alchemy}/src/` imports, `scripts/{api-report,dist-smoke,pack-smoke,docs-site}.ts`, `api/`, `docs-site/`.

## Risks and defaults

- **A name both audiences use** (`EventStore`, `EventId`, `StoredEvent`): default in the root only; `/store` re-exports nothing from the root (one home per name).
- **CJS output** must gain the new entry; `pack-smoke` catches a missing one.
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
