# PR108: `Model.make` from lists, the Api exposing by value, and `underMerge`

**PR title:** `feat(model)!: Model.make({ events, commands: [...], queries, rules }), Api.make exposing by value, underMerge (AE07)`  
**Branch:** `pr/108-model-from-lists`  
**Todos:** AE07  
**Depends on:** [PR106](PR106-command-chain-removed.md)  
**Wave:** 27 · **Size:** M (1 d)  
**Unblocks:** [PR111](PR111-entry-points.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

It is one of the API ergonomics batch (PR100–PR112), which carries out the owner's decisions of 2026-12-12 on the study [`docs/architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) (decisions DR-65 to DR-73, [`docs/decisions/2026-12-api-ergonomics.md`](../../../decisions/2026-12-api-ergonomics.md)). Read the study's sections named below before changing anything; its sketch layer ([`docs/architecture/api-ergonomics/`](../../../architecture/api-ergonomics/README.md)) implements each proposal over today's API and is the reference for the types.

## Goal

A model lists its parts once and an Api exposes them by value; a rule says how it fares under merge in the report's words:

```ts
export const Company = Model.make("Company", { events, commands, queries, rules })
export const CompanyApi = Api.make(Company, { expose: { commands, queries } })
Rule.always("OneAssignmentPerPackage", { over, forEach, holds, underMerge: "needsCoordination" })
```

## Context: what exists today

- `packages/graph-eventstore/src/Model.ts:269` `Model.make(name, { registry, commands: CommandRegistry, queries, rules })`; `src/CommandRegistry.ts:227` `new CommandRegistry(registry).add(…)`; reaching a command is `Company.commands.commands.OpenDepot` (`CommandRegistry.ts:232`). The example lists each command three times (definition, `.add`, `commandNames`) and each query twice (study §1.5, `Company.ts:391`).
- `packages/graph-eventstore-api/src/Api.ts`: `Api.make(model, { expose: { commands: [...names], queries: [...names] } })` (DR-10: nothing exposed by default).
- `src/Rule.ts:45` `type Merge = "required" | "coordinated"`, read by `packages/graph-eventstore-testing/src/laws/Replicas.ts` (`:739`–`:744`) and printed by `Verify` as "holds under merge" / "needs coordination" (`src/test/__snapshots__/Verify.test.ts.snap`).
- The Alchemy package's manifest and gate read the model (`Deployment.manifest`, `Graph.gate`).

### Builds on

- **PR106** (AE05 (second half)): The command builder chain leaves the public surface.

## Todos covered

### AE07. `Model.make({ events, commands: [...], queries, rules })`; `Api.make` exposing by value; `underMerge` (P7, P9)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** AE05; DR-70 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §1.5, §1.6
- **Owner decisions (2026-12-12):** DR-70, DR-72 (`docs/decisions/2026-12-api-ergonomics.md`)

**Detailed body:**

From `docs/architecture/api-ergonomics.md` §8 (copied; if the file has changed since, the file wins):

| Id | Todo | Depends on | Size |
|---|---|---|---|
| AE07 | `Model.make({ events, commands: [...], queries, rules })`; `Api.make` exposing by value; `underMerge` (P7, P9) | AE05 | S |

The design is the study's §1.5, §1.6: read it there (the before and after code, what each field means, what is required and what is optional, and the cost). This brief's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-70** — Renames in 0.1: `underMerge: "holds" | "needsCoordination"` for `merge: "required" | "coordinated"`; `agree` for `commutes` (and the commutativity names as path agreements, `PathAgreementViolated`); `events:` for `registry:` in `Model.make`; `Memory.layer`, `Postgres.layer`, `Sqlite.layer`. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-70 (decided 2026-12-12))
- **DR-10** — Nothing is exposed by default; status codes come from the error catalogue. (`docs/decisions/README.md` DR-10)
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. (`docs/decisions/README.md` DR-15)
- **DR-72** — The batch AE02–AE11 lands before the getting-started guide and the template (PR98, PR99); AE01 first. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-72 (decided 2026-12-12))
- **The batch's rename rule** (owner, 2026-12-12): every public name this PR renames or removes is changed everywhere in the same PR: every package (`packages/*/src`, their tests and type tests), `examples/company` (including the demo's `Day.ts`, `Requests.ts`, `Story.ts`, `Checks.ts`), `examples/side-by-side`, the testing package's library model, the docs site (`docs-site/`, its demo under `docs-site/.vitepress/theme/demo/`), the package READMEs, `api/*.api.md` and `api/errors.md`. No alias, deprecation shim or second spelling is kept (DR-15, DR-68). The demo on GitHub Pages (`docs-site/demo.md`, built by `pnpm docs:build`) keeps working: the day runs to the same outcomes.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `Model.make(name, { events, commands, queries, rules })`: `events` replaces `registry`; `commands` is a list of definitions, from which the model builds its command registry (a flat mapped type over the list, so `InputOf<typeof Company.commands, "AssignPackage">` works as today); a duplicate command name is a `ModelInvalid` problem at `Model.make`, like duplicate queries and rules today.
- `CommandRegistry` (the class and `.add`) leaves the public surface; the model's commands are reached as `Company.commands.AssignPackage` (one level).
- `Api.make(model, { expose: { commands, queries } })` takes the definitions themselves (by value), still naming everything exposed (DR-10).
- `Rule`'s `merge: "required" | "coordinated"` becomes `underMerge: "holds" | "needsCoordination"`; the laws, `Verify`'s report, the rule lock (`Lock`, PR94) and the gate follow; the report's words stay.
- Every model, Api, rule and lock file in packages, tests, examples, the side-by-side, the demo and the docs is rewritten; `commandNames`/`queryNames` lists in the example go.

**Out (later todos; do not start them):**

`Commands.run` and the result rename (PR109); `Verify`'s named budgets and separate checks (AE14, after 0.1).

## Done when

- Tests: a duplicate command name in the list is a `ModelInvalid` problem; `InputOf`, `ErrorsOf` and `AnswerOf` on the example as before; the Api built by value exposes the same routes and tools as before (the existing Api tests).
- `Verify` snapshots show the same classification; a lock file written before this PR is rewritten by the PR with `underMerge` (say how the lock's format changed, if it did).
- The rename rule above holds: no old spelling left in packages, examples, the demo, the docs site or the API reports; the demo's day runs to the same outcomes; `docs/plans/2026-12-11-rebuild-plan.md` gains a "Done in PR108" line under AE07.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- `pnpm plan-graph`, `pnpm import-cycles`
- `pnpm api-report` (regenerate and commit the reports; `pnpm api-report:check` must pass), `pnpm error-catalogue:check`, and a changeset for every package whose report changed
- `pnpm docs:build` (the docs site with the demo, as `pages.yml` deploys it to GitHub Pages) and `pnpm docs:examples`
- `pnpm --filter ./examples/company test` and `pnpm --filter ./examples/side-by-side test` (the demo's day, its story and `Verify.model`; both are in `pnpm test`, named here because they must not be skipped)

## Files likely touched

`packages/graph-eventstore/src/{Model,CommandRegistry,Rule,index}.ts`, `packages/graph-eventstore-api/src/Api.ts`, `packages/graph-eventstore-testing/src/{laws/Replicas.ts,Verify.ts,Lock*}`, `packages/graph-eventstore-alchemy/src/`, tests and snapshots, `examples/`, docs-site, READMEs, `api/`.

## Risks and defaults

- **The rule lock's file format** names the merge field: default rename it in the format and bump nothing else (0.1 is unreleased); say so in the changeset.
- **`Model.make`'s type** over a list must stay cheap: report PR100's bench row for the list-built model before and after.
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
