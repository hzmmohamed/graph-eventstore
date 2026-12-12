# PR107: `Command.record(tag, …)`: commands derived from a fact

**PR title:** `feat(command): Command.record(tag, { offline }) — a command derived from a fact, named by its tag (AE06)`  
**Branch:** `pr/107-command-record`  
**Todos:** AE06  
**Depends on:** [PR106](PR106-command-chain-removed.md)  
**Wave:** 27 · **Size:** M (1 d)  
**Unblocks:** [PR111](PR111-entry-points.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

It is one of the API ergonomics batch (PR100–PR112), which carries out the owner's decisions of 2026-12-12 on the study [`docs/architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) (decisions DR-65 to DR-73, [`docs/decisions/2026-12-api-ergonomics.md`](../../../decisions/2026-12-api-ergonomics.md)). Read the study's sections named below before changing anything; its sketch layer ([`docs/architecture/api-ergonomics/`](../../../architecture/api-ergonomics/README.md)) implements each proposal over today's API and is the reference for the types.

## Goal

A command that only records a fact is one line, named by the event's tag: `export const CourierOnboarded = Command.record("CourierOnboarded", { offline: true })` takes `{ name, depot }` and appends one `CourierOnboarded`. Four of the example's eight commands become this, and the demo's names follow (`OnboardCourier` → `CourierOnboarded`).

## Context: what exists today

- `examples/company/src/Company.ts` has four commands that copy their input into one event: `OpenDepot`, `OnboardCourier`, `RegisterPackage`, `StartShift` (study §3; `Company.ts:234`, `:240`, `:252`, `:279` at `37365a9`). The demo names them: `examples/company/src/Day.ts`, `Requests.ts`, `Story.ts`, and the demo's Vue components under `docs-site/.vitepress/theme/demo/`.
- After PR106 a command is `Command.make(name, { … })` producing `CommandDefinition`; the Api (`packages/graph-eventstore-api/src/{Rpc,Http,Ai}.ts`) makes the RPC procedure, the `POST /commands/<name>` route, the OpenAPI operation and the MCP tool from the definition.
- PR101 added the registry's refusal of a tag whose payload field and backlink share a name, which makes the derived input unambiguous.
- `api-ergonomics/sketch.ts` (`record`, `FactInput`) and `day.test.ts` (the derived command in the OpenAPI document and the toolkit) are the sketch.

### Builds on

- **PR106** (AE05 (second half)): The command builder chain leaves the public surface.

## Todos covered

### AE06. `Command.record(tag, { offline, description?, requires? })` (P2)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** AE05; DR-67 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §3
- **Owner decisions (2026-12-12):** DR-67, DR-72 (`docs/decisions/2026-12-api-ergonomics.md`)

**Detailed body:**

From `docs/architecture/api-ergonomics.md` §8 (copied; if the file has changed since, the file wins):

| Id | Todo | Depends on | Size |
|---|---|---|---|
| AE06 | `Command.record(tag, { offline, description?, requires? })` (P2) | AE05 | M |

The design is the study's §3: read it there (the before and after code, what each field means, what is required and what is optional, and the cost). This brief's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-67** — `Command.record(tag, { offline, description?, requires? })`: named by the event's tag, input = payload fields + required backlinks in one flat record, under `/commands` and an ordinary MCP tool; the registry refuses a tag whose payload field and backlink share a name. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-67 (decided 2026-12-12))
- **DR-10** — Nothing is exposed by default; status codes come from the error catalogue. (`docs/decisions/README.md` DR-10)
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. (`docs/decisions/README.md` DR-15)
- **DR-72** — The batch AE02–AE11 lands before the getting-started guide and the template (PR98, PR99); AE01 first. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-72 (decided 2026-12-12))
- **The batch's rename rule** (owner, 2026-12-12): every public name this PR renames or removes is changed everywhere in the same PR: every package (`packages/*/src`, their tests and type tests), `examples/company` (including the demo's `Day.ts`, `Requests.ts`, `Story.ts`, `Checks.ts`), `examples/side-by-side`, the testing package's library model, the docs site (`docs-site/`, its demo under `docs-site/.vitepress/theme/demo/`), the package READMEs, `api/*.api.md` and `api/errors.md`. No alias, deprecation shim or second spelling is kept (DR-15, DR-68). The demo on GitHub Pages (`docs-site/demo.md`, built by `pnpm docs:build`) keeps working: the day runs to the same outcomes.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `Command.record(tag, { offline, description?, requires? })` returning a `CommandDefinition` named by the tag. Input: the event's payload fields plus its backlinks, flat; a required backlink is `Id.existing` of its tag, a union backlink takes an id of any member tag, an optional backlink is an optional field. The appended event is named by the tag in camel case (`ids.courierOnboarded` once PR109 lands; `namedIds.courierOnboarded` before).
- `description` defaults to "Records " + the event's description (or the tag when the event has none).
- `requires: (input) => [R.for({ … })]` over its own input (study §3, "Upgrading it when rules appear", step 1).
- In the Api: an ordinary command — the RPC procedure, `POST /commands/<Tag>`, the OpenAPI operation and the MCP tool all under the tag (DR-67: no separate group for facts). Test it as `day.test.ts` does.
- The example's four plain commands become records; `Day.ts`, `Requests.ts`, `Story.ts`, the demo components, the docs-site demo page and the README use the new names. The bench's `Command.record` style moves to the library.

**Out (later todos; do not start them):**

Renaming any other command; `Model.make` from a list (PR108); the result rename (PR109).

## Done when

- Tests: the derived input of a tag with a payload, a required, a union and an optional backlink; a record with `requires` refuses; the OpenAPI document and the MCP toolkit list the record under its tag with the derived description.
- The demo's day runs with the new names to the same event ids and outcomes; `pnpm docs:build` builds the demo.
- The rename rule above holds: no old spelling left in packages, examples, the demo, the docs site or the API reports; the demo's day runs to the same outcomes; `docs/plans/2026-12-11-rebuild-plan.md` gains a "Done in PR107" line under AE06.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- `pnpm plan-graph`, `pnpm import-cycles`
- `pnpm api-report` (regenerate and commit the reports; `pnpm api-report:check` must pass), `pnpm error-catalogue:check`, and a changeset for every package whose report changed
- `pnpm docs:build` (the docs site with the demo, as `pages.yml` deploys it to GitHub Pages) and `pnpm docs:examples`
- `pnpm --filter ./examples/company test` and `pnpm --filter ./examples/side-by-side test` (the demo's day, its story and `Verify.model`; both are in `pnpm test`, named here because they must not be skipped)

## Files likely touched

`packages/graph-eventstore/src/` (the command module), `packages/graph-eventstore-api/src/test/`, `examples/company/src/{Company,Day,Requests,Story}.ts`, `examples/company/test/`, `docs-site/.vitepress/theme/demo/`, `docs-site/demo.md`, READMEs, `api/`, the bench.

## Risks and defaults

- **A tag whose event has no description:** default "Records a <Tag>." with the tag split into words.
- **The demo's stored ids** do not depend on command names (ids hash the events), so they stay; if a snapshot includes a command name, update it and say so.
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
