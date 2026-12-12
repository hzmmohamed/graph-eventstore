# PR103: Filters as a sentence: `.tracesTo(id, { via })` with a checked path

**PR title:** `feat(filter): fluent leaves — .tracesTo(id, { via }) with typed paths, .only, .where; the leaf's lineage field (AE03)`  
**Branch:** `pr/103-fluent-filters`  
**Todos:** AE03  
**Depends on:** [PR100](PR100-type-bench-repaired.md)  
**Wave:** 23 · **Size:** M+ (1½ d)  
**Unblocks:** [PR104](PR104-query-requirement-make.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

It is one of the API ergonomics batch (PR100–PR112), which carries out the owner's decisions of 2026-12-12 on the study [`docs/architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) (decisions DR-65 to DR-73, [`docs/decisions/2026-12-api-ergonomics.md`](../../../decisions/2026-12-api-ergonomics.md)). Read the study's sections named below before changing anything; its sketch layer ([`docs/architecture/api-ergonomics/`](../../../architecture/api-ergonomics/README.md)) implements each proposal over today's API and is the reference for the types.

## Goal

`Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })` replaces `Filter.tag("PackageScanned", { tracesTo: { PackageRegistered: { ids: [pkg], via: "assignment.package" } } })`: the ancestor's tag comes from the id's type, and `via` is typed as the paths that lead from the leaf's tag to it, so a misspelt path does not compile.

## Context: what exists today

- `packages/graph-eventstore/src/Filter.ts` (`tag`, `or`, `and`), `src/FilterLeaves.ts`, `src/LineageEventFilter.ts` (the leaf's `tracesTo` field, `:92`; `via` is a plain `string` and a wrong path throws when the filter is built, `:167`–`:174`), `src/FilterMatch.ts` (the reference matcher), `src/CommutativityPath.ts` (`PathBuilder`, depth 6, the model for a `PathsTo` type).
- The SQL compilers read the leaf as data: `packages/graph-eventstore-postgres/src/` and `packages/graph-eventstore-sqlite/src/` filter compilers (PR40, PR41).
- `examples/company/src/Company.ts` has eleven lineage filters (study §1.4). The study's sketch wraps the leaf (`api-ergonomics/sketch.ts`) because **a method named `tracesTo` on today's leaf shadowed its data field and the filter silently matched every event of the tag** (the day's second assignment was refused); `api-ergonomics/day.test.ts` caught it.

### Builds on

- **PR100** (AE01): Type-cost benchmark repaired, with the study's command and model shapes.

## Todos covered

### AE03. Fluent leaves: `.tracesTo(id, { via })` with `PathsTo`, `.only`, `.where`; rename the leaf's data field; a test that a narrowed leaf still narrows (P5)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** AE01; DR-06 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §1.4
- **Owner decisions (2026-12-12):** DR-72 (`docs/decisions/2026-12-api-ergonomics.md`)

**Detailed body:**

From `docs/architecture/api-ergonomics.md` §8 (copied; if the file has changed since, the file wins):

| Id | Todo | Depends on | Size |
|---|---|---|---|
| AE03 | Fluent leaves: `.tracesTo(id, { via })` with `PathsTo`, `.only`, `.where`; rename the leaf's data field; a test that a narrowed leaf still narrows (P5) | — | M |

The design is the study's §1.4: read it there (the before and after code, what each field means, what is required and what is optional, and the cost). This brief's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-06** — Role paths in lineage: `tracesTo(x, { via })`, path-free lineage written `anyRole`; a leaf names a path when its target is reachable by more than one. (`docs/decisions/README.md` DR-06)
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. (`docs/decisions/README.md` DR-15)
- **DR-72** — The batch AE02–AE11 lands before the getting-started guide and the template (PR98, PR99); AE01 first. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-72 (decided 2026-12-12))
- **The batch's rename rule** (owner, 2026-12-12): every public name this PR renames or removes is changed everywhere in the same PR: every package (`packages/*/src`, their tests and type tests), `examples/company` (including the demo's `Day.ts`, `Requests.ts`, `Story.ts`, `Checks.ts`), `examples/side-by-side`, the testing package's library model, the docs site (`docs-site/`, its demo under `docs-site/.vitepress/theme/demo/`), the package READMEs, `api/*.api.md` and `api/errors.md`. No alias, deprecation shim or second spelling is kept (DR-15, DR-68). The demo on GitHub Pages (`docs-site/demo.md`, built by `pnpm docs:build`) keeps working: the day runs to the same outcomes.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- Methods on a leaf: `.tracesTo(id, { via })` (one id or a list), `.tracesTo(id, { anyRole: "Tag" })` for path-free lineage (DR-06), `.only(id, …)` (was `{ ids: [...] }`), `.where({ field: value })` for payload equality (compiles to today's JSON Logic `==`); the JSON Logic form stays for anything else (`.where(expr)` or today's `payload` option, one of them, documented).
- `PathsTo<Reg, FromTag, ToTag>`: the role paths from a tag to an ancestor tag, depth 6 like `PathBuilder`; `via` is typed by it; a path to another tag, or a misspelt one, does not compile (type tests, ported from `api-ergonomics/probes.ts`).
- The leaf's data field `tracesTo` is renamed `lineage` (so the method cannot shadow it); the SQL compilers, the reference matcher, the footprint and every reader of the field follow.
- `Filter.tag`'s options-object form for `tracesTo` and `ids` is removed from the public signature (the data form stays as the store contract's data); every filter in packages, tests, examples, the demo and the docs is rewritten.
- A test in the library that a narrowed leaf still narrows (the regression the sketch found): a `.tracesTo` filter over two packages returns only the first package's events, on every store (conformance case).

**Out (later todos; do not start them):**

`Query.make`'s `description` and plain params (PR104); the bench's fluent-filter style moves from PR100's sketch copy to the library here (delete that part of the copy) — that is in scope; nothing else in the bench.

## Done when

- Type tests for `via` (a correct path compiles; a misspelt one and a path to another tag do not); the narrowing regression test passes on memory, SQLite and Postgres.
- `grep -rn "tracesTo: {" packages examples docs-site` finds no options-object filter outside the store contract's data tests.
- The rename rule above holds: no old spelling left in packages, examples, the demo, the docs site or the API reports; the demo's day runs to the same outcomes; `docs/plans/2026-12-11-rebuild-plan.md` gains a "Done in PR103" line under AE03.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- `pnpm plan-graph`, `pnpm import-cycles`
- `pnpm api-report` (regenerate and commit the reports; `pnpm api-report:check` must pass), `pnpm error-catalogue:check`, and a changeset for every package whose report changed
- `pnpm docs:build` (the docs site with the demo, as `pages.yml` deploys it to GitHub Pages) and `pnpm docs:examples`
- `pnpm --filter ./examples/company test` and `pnpm --filter ./examples/side-by-side test` (the demo's day, its story and `Verify.model`; both are in `pnpm test`, named here because they must not be skipped)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore/src/{Filter,FilterLeaves,LineageEventFilter,FilterMatch,CommutativityPath,Footprint}.ts`, the Postgres and SQLite filter compilers, conformance cases in the testing package, `examples/company/src/Company.ts`, docs-site snippets, READMEs, `api/`, the bench.

## Risks and defaults

- **Type cost of `PathsTo`** (one recursive type; the bench measured a depth-4 path at 1.01–1.10× a command file). Default: depth 6; report PR100's bench rows before and after in the PR body.
- **A leaf with several targets** (an `and` of lineages): `.tracesTo(a, …).tracesTo(b, …)` composes as today's record of targets.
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
