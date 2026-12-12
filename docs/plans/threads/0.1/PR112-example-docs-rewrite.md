# PR112: The example, the side-by-side, the docs site and the README in the new shape

**PR title:** `docs: the company example, the side-by-side, the docs site and the README read in the new shape (AE11)`  
**Branch:** `pr/112-example-docs-rewrite`  
**Todos:** AE11  
**Depends on:** [PR111](PR111-entry-points.md)  
**Wave:** 29 · **Size:** M (1 d)  
**Unblocks:** [PR98](PR98-getting-started.md), [PR99](PR99-create-template.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

It is one of the API ergonomics batch (PR100–PR112), which carries out the owner's decisions of 2026-12-12 on the study [`docs/architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) (decisions DR-65 to DR-73, [`docs/decisions/2026-12-api-ergonomics.md`](../../../decisions/2026-12-api-ergonomics.md)). Read the study's sections named below before changing anything; its sketch layer ([`docs/architecture/api-ergonomics/`](../../../architecture/api-ergonomics/README.md)) implements each proposal over today's API and is the reference for the types.

## Goal

Everything a first-time reader meets before the getting-started guide reads in the batch's final shape, as a whole and not only name by name: the company example matches the study's rewritten `Company.ts`, the side-by-side and the docs site's prose follow, and the study's sketch layer is retired now that the library has the shape.

## Context: what exists today

- PR101–PR111 changed every name and moved every definition, each in its own PR, so the code compiles and the demo runs. What they did not do is read the result as a whole: comments that describe the old chain, prose in `docs-site/*.md` and READMEs that explains a step that no longer exists, the example's layout (the study's `docs/architecture/api-ergonomics/Company.ts` is 359 lines against 433, about 60 of them comments).
- `docs/architecture/api-ergonomics/` (the sketch layer: `sketch.ts`, `Company.ts`, `Checks.ts`, `zoom.ts`, `probes.ts`, `infer.ts`, `day.test.ts`, `zoom.test.ts`, `bench/`, `check.sh`) imports the library's pre-batch API and no longer type-checks; PR100–PR110 ported its probes into the library's type tests.
- `docs/architecture/target-api.md`, `docs-site/{index,first-principles,demo,side-by-side,sync}.md`, `packages/*/README.md`, `README.md`, `examples/company/README.md`, `examples/side-by-side/README.md`.

### Builds on

- **PR111** (AE10): Entry points: the root for model authors, `graph-eventstore/store` for the contract.

## Todos covered

### AE11. Rewrite `examples/company`, `examples/side-by-side`, the docs site and the README in the new shape; the demo's command names (`Day.ts`)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** AE10 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §1–§3, §6, §7
- **Owner decisions (2026-12-12):** DR-65, DR-67, DR-68, DR-70, DR-71, DR-72 (`docs/decisions/2026-12-api-ergonomics.md`)

**Detailed body:**

From `docs/architecture/api-ergonomics.md` §8 (copied; if the file has changed since, the file wins):

| Id | Todo | Depends on | Size |
|---|---|---|---|
| AE11 | Rewrite `examples/company`, `examples/side-by-side`, the docs site and the README in the new shape; the demo's command names (`Day.ts`) | AE02–AE08 | M |

The design is the study's §1–§3, §6, §7: read it there (the before and after code, what each field means, what is required and what is optional, and the cost). This brief's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-65** — The registry is one literal grouped by domain: `Registry.define({ Org: { DepotOpened: { … } } })`. No `.add` chain and no `.seal()`; evolution (`revisePayload`, `addBacklink`, `deprecate`) and path agreements are methods on its result; a backlink cycle is refused when `define` runs. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-65 (decided 2026-12-12))
- **DR-67** — `Command.record(tag, { offline, description?, requires? })`: named by the event's tag, input = payload fields + required backlinks in one flat record, under `/commands` and an ordinary MCP tool; the registry refuses a tag whose payload field and backlink share a name. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-67 (decided 2026-12-12))
- **DR-68** — One definition object, `Command.make(name, { description, offline, input, requires, emits, handle })`, replaces the builder chain before 0.1; no second way. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-68 (decided 2026-12-12))
- **DR-70** — Renames in 0.1: `underMerge: "holds" | "needsCoordination"` for `merge: "required" | "coordinated"`; `agree` for `commutes` (and the commutativity names as path agreements, `PathAgreementViolated`); `events:` for `registry:` in `Model.make`; `Memory.layer`, `Postgres.layer`, `Sqlite.layer`. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-70 (decided 2026-12-12))
- **DR-71** — The root entry point holds what a model author uses (about 40 names); the store contract moves to `graph-eventstore/store`. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-71 (decided 2026-12-12))
- **DR-72** — The batch AE02–AE11 lands before the getting-started guide and the template (PR98, PR99); AE01 first. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-72 (decided 2026-12-12))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. (`docs/decisions/README.md` DR-15)
- **The batch's rename rule** (owner, 2026-12-12): every public name this PR renames or removes is changed everywhere in the same PR: every package (`packages/*/src`, their tests and type tests), `examples/company` (including the demo's `Day.ts`, `Requests.ts`, `Story.ts`, `Checks.ts`), `examples/side-by-side`, the testing package's library model, the docs site (`docs-site/`, its demo under `docs-site/.vitepress/theme/demo/`), the package READMEs, `api/*.api.md` and `api/errors.md`. No alias, deprecation shim or second spelling is kept (DR-15, DR-68). The demo on GitHub Pages (`docs-site/demo.md`, built by `pnpm docs:build`) keeps working: the day runs to the same outcomes.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `examples/company/src/Company.ts` laid out as the study's rewritten `Company.ts` (by domain; commands, queries, requirements, rules, model, Api), without its `was:` comments; `Checks.ts`'s setup as commands (as the study's `Checks.ts`); `Day.ts` narration and the demo page's text follow.
- `examples/side-by-side/graph-eventstore/Library.ts` and `docs-site/side-by-side.md` in the new shape; the Alchemy side unchanged.
- The docs site's prose and snippets (`docs-site/*.md`), every package README, the root README and `docs/architecture/target-api.md` (marking what the batch built) read in the new shape; `pnpm docs:examples` type-checks every snippet.
- The sketch layer is retired: `docs/architecture/api-ergonomics/README.md` says it was the study's sketch against `37365a9` and that the library now holds the shape (with the commit where PR111 merged), and the code files are deleted (git keeps them). The study's status line says the batch landed, with this PR's number.
- The vocabulary file gains the words the batch introduced (`oneFactPer`, path agreement as `agree`, `underMerge`, "record" for a derived command) if any are missing.

**Out (later todos; do not start them):**

The getting-started guide and the template (PR98, PR99), which start from this shape; any API change (a gap found here goes in the PR body for a follow-up, not in the diff).

## Done when

- `grep -rn "\.add(\"\|withInput\|namedIds\|commutes\|InMemoryStoreLayer\|registry:" docs-site README.md packages/*/README.md examples` finds nothing that is the old API (list any intended hits in the PR body).
- `examples/company/src/Company.ts` line count reported against 433 (before) and the study's 359; the demo's day runs to the same outcomes; `pnpm docs:build` and `pnpm docs:examples` pass.
- The rename rule above holds: no old spelling left in packages, examples, the demo, the docs site or the API reports; the demo's day runs to the same outcomes; `docs/plans/2026-12-11-rebuild-plan.md` gains a "Done in PR112" line under AE11.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- `pnpm plan-graph`, `pnpm import-cycles`
- `pnpm api-report` (regenerate and commit the reports; `pnpm api-report:check` must pass), `pnpm error-catalogue:check`, and a changeset for every package whose report changed
- `pnpm docs:build` (the docs site with the demo, as `pages.yml` deploys it to GitHub Pages) and `pnpm docs:examples`
- `pnpm --filter ./examples/company test` and `pnpm --filter ./examples/side-by-side test` (the demo's day, its story and `Verify.model`; both are in `pnpm test`, named here because they must not be skipped)

## Files likely touched

`examples/company/`, `examples/side-by-side/`, `docs-site/`, `README.md`, `packages/*/README.md`, `docs/architecture/target-api.md`, `docs/architecture/api-ergonomics.md` (status line), `docs/architecture/api-ergonomics/` (retired), `docs/decisions/2026-12-domains-and-vocabulary.md`.

## Risks and defaults

- **A prose page that teaches a step the guide (PR98) will own**: default keep it short and link forward to where the guide will be; PR98 replaces it.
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
