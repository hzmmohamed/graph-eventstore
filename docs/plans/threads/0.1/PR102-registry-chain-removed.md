# PR102: The registry chain, `.seal()` and the identity lint leave the public surface

**PR title:** `refactor(registry)!: Registry.define is the only way to write a registry; .add, .seal() and the identity lint removed (AE02, second half)`  
**Branch:** `pr/102-registry-chain-removed`  
**Todos:** AE02 (second half)  
**Depends on:** [PR101](PR101-registry-define.md)  
**Wave:** 24 · **Size:** M+ (1½ d)  
**Unblocks:** [PR106](PR106-command-chain-removed.md), [PR110](PR110-vocabulary-renames.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

It is one of the API ergonomics batch (PR100–PR112), which carries out the owner's decisions of 2026-12-12 on the study [`docs/architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) (decisions DR-65 to DR-73, [`docs/decisions/2026-12-api-ergonomics.md`](../../../decisions/2026-12-api-ergonomics.md)). Read the study's sections named below before changing anything; its sketch layer ([`docs/architecture/api-ergonomics/`](../../../architecture/api-ergonomics/README.md)) implements each proposal over today's API and is the reference for the types.

## Goal

One way to write a registry (DR-65): `new EventRegistry().add(…)`, `.seal()`, the optional `identity` option and the `seal()` identity lint leave the public surface, and every remaining test, fixture, conformance suite and benchmark is written with `Registry.define`.

## Context: what exists today

- After PR101, `Registry.define` exists and the example, the demo, the side-by-side, the testing package's library model and the docs use it. The chain is still used by about fifty test and fixture files across packages (for example `packages/graph-eventstore/src/test/fixtures.ts`, `modelFixtures.ts`, `registryEvolutionFixtures.ts`, `layoutContract.ts`, the Postgres and SQLite store tests, `bench/runtime/fixture.ts`, `src/projector/testing.ts`, `test-dist/legacy-imports.ts`); `grep -rln "new EventRegistry" packages examples` lists them.
- `src/EventRegistry.ts`: the identity lint (`:245`, `:255`, `:831`) and `.seal()`; `src/index.ts` exports `EventRegistry`, `IdentityMode` and helpers (`backlinkTagMismatch`, `isOptionalBacklink`, …).
- `docs/decisions/2026-12-review-round-2.md`/ID03 introduced the lint; DR-66 replaces it with the type of `oneFactPer`.

### Builds on

- **PR101** (AE02 (first half)): `Registry.define`: the registry as one literal grouped by domain.

## Todos covered

**This PR's part: the removal and the migration of what is left (PR101 added `Registry.define`).**

### AE02. `Registry.define`: the literal grouped by domain, `oneFactPer` required and typed, the name-clash refusal, `optional(tag)`; evolution methods on its result; remove `.seal()` and the identity lint (P1, P6; table 6 rows 7–9)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** AE01; DR-65, DR-66 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §2.3, §2.4, §5.1
- **Owner decisions (2026-12-12):** DR-65, DR-66, DR-72 (`docs/decisions/2026-12-api-ergonomics.md`)

**Detailed body:**

From `docs/architecture/api-ergonomics.md` §8 (copied; if the file has changed since, the file wins):

| Id | Todo | Depends on | Size |
|---|---|---|---|
| AE02 | `Registry.define`: the literal grouped by domain, `oneFactPer` required and typed, the name-clash refusal, `optional(tag)`; evolution methods on its result; remove `.seal()` and the identity lint (P1, P6; table 6 rows 7–9) | AE01's numbers | L |

The design is the study's §2.3, §2.4, §5.1: read it there (the before and after code, what each field means, what is required and what is optional, and the cost). This brief's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-65** — The registry is one literal grouped by domain: `Registry.define({ Org: { DepotOpened: { … } } })`. No `.add` chain and no `.seal()`; evolution (`revisePayload`, `addBacklink`, `deprecate`) and path agreements are methods on its result; a backlink cycle is refused when `define` runs. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-65 (decided 2026-12-12))
- **DR-66** — The identity slot is `oneFactPer`, required on every tag: `[...keys]`, `"occurrence"`, `"content"` (only with an `actor` backlink), `"content-per-run"`; its keys are checked in the type, so the `seal()` identity lint goes. "Identity mode" stays the spec's term. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-66 (decided 2026-12-12))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. (`docs/decisions/README.md` DR-15)
- **DR-72** — The batch AE02–AE11 lands before the getting-started guide and the template (PR98, PR99); AE01 first. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-72 (decided 2026-12-12))
- **The batch's rename rule** (owner, 2026-12-12): every public name this PR renames or removes is changed everywhere in the same PR: every package (`packages/*/src`, their tests and type tests), `examples/company` (including the demo's `Day.ts`, `Requests.ts`, `Story.ts`, `Checks.ts`), `examples/side-by-side`, the testing package's library model, the docs site (`docs-site/`, its demo under `docs-site/.vitepress/theme/demo/`), the package READMEs, `api/*.api.md` and `api/errors.md`. No alias, deprecation shim or second spelling is kept (DR-15, DR-68). The demo on GitHub Pages (`docs-site/demo.md`, built by `pnpm docs:build`) keeps working: the day runs to the same outcomes.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `EventRegistry` (the class, `.add`, `.seal()`) is no longer exported from any public entry point; `define` builds the registry through an internal constructor. If tests of the evolution machinery need the class, they import it from `graph-eventstore/internal` (it is not a second way for model authors).
- The `identity` option and the `seal()` identity lint are deleted (their cases live on as `oneFactPer` type tests from PR101); `IdentityMode` stays as the type of the mode if a store needs it, otherwise it is unexported.
- Every remaining use of the chain is rewritten with `define`: tests, fixtures, conformance suites, store packages' tests, the runtime bench fixture, `test-dist/`. Mechanical: a script over `registry.events` (study §2.3, "scriptable") is fine; show it or summarise it in the PR body.
- `ID03`'s note in the plan (the `seal()` lint) gets a line saying DR-66 replaced the lint.

**Out (later todos; do not start them):**

`commutes`/`addRules` renames (PR110); anything in `Command`, `Query`, `Requirement` (PR103 onward).

## Done when

- `grep -rn "new EventRegistry\|\.seal()" packages examples docs-site --include=*.ts --include=*.md --include=*.vue` finds nothing outside `src/internal`-only tests (list any in the PR body).
- `api/graph-eventstore.api.md` no longer lists `EventRegistry` in the root entry; the fingerprint test of PR101 still passes; every store's suite passes unchanged in count (say the counts).
- The rename rule above holds: no old spelling left in packages, examples, the demo, the docs site or the API reports; the demo's day runs to the same outcomes; `docs/plans/2026-12-11-rebuild-plan.md` gains a "Done in PR102" line under AE02.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- `pnpm plan-graph`, `pnpm import-cycles`
- `pnpm api-report` (regenerate and commit the reports; `pnpm api-report:check` must pass), `pnpm error-catalogue:check`, and a changeset for every package whose report changed
- `pnpm docs:build` (the docs site with the demo, as `pages.yml` deploys it to GitHub Pages) and `pnpm docs:examples`
- `pnpm --filter ./examples/company test` and `pnpm --filter ./examples/side-by-side test` (the demo's day, its story and `Verify.model`; both are in `pnpm test`, named here because they must not be skipped)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore/src/EventRegistry.ts`, `src/index.ts`, `src/internal/`, every test and fixture listed by the grep above, `packages/graph-eventstore-{postgres,sqlite,testing,api,alchemy}/src/test/`, `packages/graph-eventstore/bench/`, `test-dist/`, `api/`.

## Risks and defaults

- **Tests that build registries dynamically** (generated tags, loops): `define` takes a literal; default: build the domains object in code and call `define` on it with a widened type in that test only.
- **Size:** many files, mechanical. Default: one commit per package, scripted where possible.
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
