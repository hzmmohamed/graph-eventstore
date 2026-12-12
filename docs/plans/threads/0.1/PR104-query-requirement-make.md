# PR104: `Query.make` with a description and plain params; `Requirement.make(name, { over, holds, otherwise })`

**PR title:** `feat(query,requirement): Query.make with description and plain params; Requirement.make(name, { over, holds, otherwise }) and .for(params) (AE04)`  
**Branch:** `pr/104-query-requirement-make`  
**Todos:** AE04  
**Depends on:** [PR103](PR103-fluent-filters.md)  
**Wave:** 24 · **Size:** M+ (1½ d)  
**Unblocks:** [PR105](PR105-command-definition.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

It is one of the API ergonomics batch (PR100–PR112), which carries out the owner's decisions of 2026-12-12 on the study [`docs/architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) (decisions DR-65 to DR-73, [`docs/decisions/2026-12-api-ergonomics.md`](../../../decisions/2026-12-api-ergonomics.md)). Read the study's sections named below before changing anything; its sketch layer ([`docs/architecture/api-ergonomics/`](../../../architecture/api-ergonomics/README.md)) implements each proposal over today's API and is the reference for the types.

## Goal

A query says what it is in a field, and a requirement is named once and says how it refuses:

```ts
Query.make("Scans", { description: "A package's scans, in order.", params: { pkg: Id("PackageRegistered") }, sources, fold, bound })
Requirement.make("PackageIsUnassigned", { over: CurrentAssignment, holds: (a) => a.length === 0, otherwise: refuse("PackageAlreadyAssigned", "This package is already assigned to a courier.") })
PackageIsUnassigned.for({ pkg })   // a bound requirement, for a command's `requires` (PR105)
```

## Context: what exists today

- `packages/graph-eventstore/src/Query.ts` (171 lines): `Query.make(name, { params: S.Struct(…).annotate({ description }), sources, fold, bound })`; the description is a schema annotation read by `packages/graph-eventstore-api/src/Http.ts:26` and `Ai.ts:10`. `Id(tag)` is in the query kit (`Query.ts:112`).
- `src/Requirement.ts` (218 lines): `Requirement.make({ name, description, errorTypeName, defaultMessage }, { over, holds })` (`:195`–`:210`), and `Requirement.Builder` (`.input().filters().validate()`) for requirements not over a query. `src/CommandRegistry.ts:25`, `:84`, `:97`, `:129` hold the description types.
- The command builder binds a requirement with `.require(key, R, (input) => params)` (`src/CommandBuilder.ts`); that stays until PR105.
- Study §1.3 and §1.4 have the before and after; `api-ergonomics/sketch.ts` implements both over today's values.

### Builds on

- **PR103** (AE03): Filters as a sentence: `.tracesTo(id, { via })` with a checked path.

## Todos covered

### AE04. `Query.make` with `description` and plain `params`; `Requirement.make(name, { over, holds, otherwise })` and `.for(params)` (P4, P5)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** AE03; DR-69 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §1.3, §1.4, §6 row 13
- **Owner decisions (2026-12-12):** DR-69, DR-72 (`docs/decisions/2026-12-api-ergonomics.md`)

**Detailed body:**

From `docs/architecture/api-ergonomics.md` §8 (copied; if the file has changed since, the file wins):

| Id | Todo | Depends on | Size |
|---|---|---|---|
| AE04 | `Query.make` with `description` and plain `params`; `Requirement.make(name, { over, holds, otherwise })` and `.for(params)` (P4, P5) | AE03 | M |

The design is the study's §1.3, §1.4, §6 row 13: read it there (the before and after code, what each field means, what is required and what is optional, and the cost). This brief's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-69** — Requirements are bound by `requires: (input) => [R.for({ … })]`; the library reads the list once with a stand-in input and refuses at run time a list that differs from it. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-69 (decided 2026-12-12))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. (`docs/decisions/README.md` DR-15)
- **DR-72** — The batch AE02–AE11 lands before the getting-started guide and the template (PR98, PR99); AE01 first. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-72 (decided 2026-12-12))
- **The batch's rename rule** (owner, 2026-12-12): every public name this PR renames or removes is changed everywhere in the same PR: every package (`packages/*/src`, their tests and type tests), `examples/company` (including the demo's `Day.ts`, `Requests.ts`, `Story.ts`, `Checks.ts`), `examples/side-by-side`, the testing package's library model, the docs site (`docs-site/`, its demo under `docs-site/.vitepress/theme/demo/`), the package READMEs, `api/*.api.md` and `api/errors.md`. No alias, deprecation shim or second spelling is kept (DR-15, DR-68). The demo on GitHub Pages (`docs-site/demo.md`, built by `pnpm docs:build`) keeps working: the day runs to the same outcomes.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `Query.make(name, { description, params, sources, fold, bound? })`: **required** `description`, `params` (plain fields; `{}` for none; the library makes the struct), `sources`, `fold`; **optional** `bound` (`Model.make` warns without it, as today). The Api reads the description from the field (OpenAPI operation, MCP tool).
- `Requirement.make(name, { over, holds, otherwise, description? })` with `refuse(errorName, message)` (the error name stays a literal in the type, so it reaches the command's error union); `description` defaults to the name. The four-string form is removed.
- `.for(params)` on a requirement: a bound requirement value carrying the requirement and its parameters, typed by the requirement's query params (a parameter of the wrong tag does not compile). Today's `.require(key, R, map)` accepts the new requirement values until PR105 replaces it.
- `Requirement.Builder` stays for requirements not over a query.
- Every query and requirement in packages, tests, the testing package's library model, examples, the demo and the docs is rewritten.

**Out (later todos; do not start them):**

`Command.make`'s `requires` (PR105); `_tag: "Requirement"` on the description and its "LAYER" doc comments (PR110).

## Done when

- A query without `description` and a requirement without `otherwise` do not compile (type tests); the OpenAPI document and the MCP toolkit carry the descriptions from the field (the existing Api tests, updated).
- `ErrorsOf<…, "AssignPackage">` in the example is still `"PackageAlreadyAssigned"`.
- The rename rule above holds: no old spelling left in packages, examples, the demo, the docs site or the API reports; the demo's day runs to the same outcomes; `docs/plans/2026-12-11-rebuild-plan.md` gains a "Done in PR104" line under AE04.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- `pnpm plan-graph`, `pnpm import-cycles`
- `pnpm api-report` (regenerate and commit the reports; `pnpm api-report:check` must pass), `pnpm error-catalogue:check`, and a changeset for every package whose report changed
- `pnpm docs:build` (the docs site with the demo, as `pages.yml` deploys it to GitHub Pages) and `pnpm docs:examples`
- `pnpm --filter ./examples/company test` and `pnpm --filter ./examples/side-by-side test` (the demo's day, its story and `Verify.model`; both are in `pnpm test`, named here because they must not be skipped)

## Files likely touched

`packages/graph-eventstore/src/{Query,Requirement,CommandRegistry,Model}.ts`, `packages/graph-eventstore-api/src/{Http,Ai}.ts`, tests, `examples/company/src/Company.ts`, the testing package's library model, `examples/side-by-side`, docs-site, READMEs, `api/`.

## Risks and defaults

- **Where `refuse` lives:** default a named export of the `Requirement` namespace (`Requirement.refuse`) and on the kit.
- **Params given as a schema** (a non-struct param): default accept a `Schema` as well as plain fields, documented as the escape hatch.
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
