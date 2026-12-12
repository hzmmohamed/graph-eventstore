# PR105: `Command.make(name, { … })`: a command as one definition object

**PR title:** `feat(command): Command.make(name, { description, offline, input, requires, emits, handle }); Id.existing (AE05, first half)`  
**Branch:** `pr/105-command-definition`  
**Todos:** AE05 (first half)  
**Depends on:** [PR104](PR104-query-requirement-make.md)  
**Wave:** 25 · **Size:** L (2 d)  
**Unblocks:** [PR106](PR106-command-chain-removed.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

It is one of the API ergonomics batch (PR100–PR112), which carries out the owner's decisions of 2026-12-12 on the study [`docs/architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) (decisions DR-65 to DR-73, [`docs/decisions/2026-12-api-ergonomics.md`](../../../decisions/2026-12-api-ergonomics.md)). Read the study's sections named below before changing anything; its sketch layer ([`docs/architecture/api-ergonomics/`](../../../architecture/api-ergonomics/README.md)) implements each proposal over today's API and is the reference for the types.

## Goal

A command is one object whose fields read as a sentence, over the existing execution pipeline:

```ts
export const AssignPackage = Command.make("AssignPackage", {
	description: "Assigns a package to a courier; refused if it is assigned already.",
	offline: false,
	input: { package: Id.existing("PackageRegistered"), courier: Id.existing("CourierOnboarded") },
	requires: (input) => [PackageIsUnassigned.for({ pkg: input.package })],
	emits: ["PackageAssigned"],
	handle: (input, chain) => chain.add("assignment", { tag: "PackageAssigned", payload: {}, backlinks: { package: input.package, courier: input.courier } }),
})
```

This PR adds it and moves the example, the demo and the docs onto it; PR106 removes the builder chain.

## Context: what exists today

- `packages/graph-eventstore/src/CommandBuilder.ts` (1,486 lines, ten type parameters, a type state and a run-time order check at `:583`): `Command.make(name, { offline })` then `.withInput`, `.emits`, `.require`, `.query`, `.queryById`, `.uses`, `.handler`/`.handlerEffect`, `.build()`. The handler's argument is `{ payload, filterResults }` (`:410`–`:416`); `reply` has a conditional return type (`HandlerOutput`, `:449`); the definition type is `CommandDefinition` (`:172`), which the model, the Api, `Verify` and `Story` consume.
- `eventIdSchema(registry, tag)` (`src/StoreSchemas.ts:40`) decodes an id the store must hold; `Id(tag)` in the query kit (`src/Query.ts:112`) is a typed id that looks nothing up.
- `api-ergonomics/sketch.ts` builds today's `CommandDefinition` from the object (the stand-in-input read of `requires` included); `api-ergonomics/infer.ts` shows why `requires` is a function of the input (DR-69); `api-ergonomics/probes.ts` lists the mistakes that must not compile.

### Builds on

- **PR104** (AE04): `Query.make` with a description and plain params; `Requirement.make(name, { over, holds, otherwise })`.

## Todos covered

**This PR's part: `Command.make` with every field, `Id.existing`, and the example, demo and docs moved onto it. PR106 removes the chain and moves every remaining test.**

### AE05. `Command.make(name, { … })` over the existing pipeline; `Id.existing`; remove the builder chain from the public surface (P3)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** AE02, AE04; DR-68, DR-69 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §1.2, §1.3, §5.2, §6 rows 3, 4, 13
- **Owner decisions (2026-12-12):** DR-68, DR-69, DR-72 (`docs/decisions/2026-12-api-ergonomics.md`)

**Detailed body:**

From `docs/architecture/api-ergonomics.md` §8 (copied; if the file has changed since, the file wins):

| Id | Todo | Depends on | Size |
|---|---|---|---|
| AE05 | `Command.make(name, { … })` over the existing pipeline; `Id.existing`; remove the builder chain from the public surface (P3) | AE04 | L |

The design is the study's §1.2, §1.3, §5.2, §6 rows 3, 4, 13: read it there (the before and after code, what each field means, what is required and what is optional, and the cost). This brief's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-68** — One definition object, `Command.make(name, { description, offline, input, requires, emits, handle })`, replaces the builder chain before 0.1; no second way. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-68 (decided 2026-12-12))
- **DR-69** — Requirements are bound by `requires: (input) => [R.for({ … })]`; the library reads the list once with a stand-in input and refuses at run time a list that differs from it. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-69 (decided 2026-12-12))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. (`docs/decisions/README.md` DR-15)
- **DR-72** — The batch AE02–AE11 lands before the getting-started guide and the template (PR98, PR99); AE01 first. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-72 (decided 2026-12-12))
- **The batch's rename rule** (owner, 2026-12-12): every public name this PR renames or removes is changed everywhere in the same PR: every package (`packages/*/src`, their tests and type tests), `examples/company` (including the demo's `Day.ts`, `Requests.ts`, `Story.ts`, `Checks.ts`), `examples/side-by-side`, the testing package's library model, the docs site (`docs-site/`, its demo under `docs-site/.vitepress/theme/demo/`), the package READMEs, `api/*.api.md` and `api/errors.md`. No alias, deprecation shim or second spelling is kept (DR-15, DR-68). The demo on GitHub Pages (`docs-site/demo.md`, built by `pnpm docs:build`) keeps working: the day runs to the same outcomes.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `Command.make(name, def)`: **required** `description`, `offline`, `input` (plain fields; the library makes the struct), `emits`, `handle`; **optional** `requires` (default none), `reads` (today's `.query`/`.queryById`), `reply`, `retryOnConflict`, `limits`. Leaving a required one out does not compile.
- `handle(input, chain)` returns the chain or an Effect of it; a service it reads joins the command's requirements (what `.uses` declares today). Appending a tag outside `emits` does not compile; the command's refusals stay in its type.
- `requires: (input) => [R.for({ … })]` (DR-69): the library calls it once at definition with a stand-in input to read the requirement names; at run time a list whose names differ from that is refused with a defect naming the command. Documented on the field.
- `Id(tag)` and `Id.existing(tag)` both from the kit (`Model.kit(events)`); `Id.existing` decodes only if the store holds an event of that tag (today's `eventIdSchema`).
- The definition produces today's `CommandDefinition` value (same pipeline: decode, capture a context, check requirements, run the handler, append, retry); the model, Api, `Verify` and `Story` are untouched.
- Moved onto it in this PR: `examples/company` (every command), `examples/side-by-side`, the testing package's library model, docs-site snippets and READMEs. The bench's object-form style moves from PR100's sketch copy to the library.

**Out (later todos; do not start them):**

Removing the chain and `eventIdSchema` from the public surface, and the remaining tests (PR106); `Command.record` (PR107); `{ answers }` in `handle` (AE12, after 0.1); `Commands.run` (PR109).

## Done when

- Type tests (ported from `api-ergonomics/probes.ts`): a missing required field, a tag outside `emits`, a requirement parameter of the wrong tag and a misspelt input field do not compile; `InputOf` and `ErrorsOf` on the example are as before.
- A test that `requires` returning different names for two inputs is refused at run time.
- The demo's day gives the same twelve event ids, the same refusal and the same answers (`examples/company/test/day.test.ts`); `Verify.model` passes on the example.
- The rename rule above holds: no old spelling left in packages, examples, the demo, the docs site or the API reports; the demo's day runs to the same outcomes; `docs/plans/2026-12-11-rebuild-plan.md` gains a "Done in PR105" line under AE05.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- `pnpm plan-graph`, `pnpm import-cycles`
- `pnpm api-report` (regenerate and commit the reports; `pnpm api-report:check` must pass), `pnpm error-catalogue:check`, and a changeset for every package whose report changed
- `pnpm docs:build` (the docs site with the demo, as `pages.yml` deploys it to GitHub Pages) and `pnpm docs:examples`
- `pnpm --filter ./examples/company test` and `pnpm --filter ./examples/side-by-side test` (the demo's day, its story and `Verify.model`; both are in `pnpm test`, named here because they must not be skipped)

## Files likely touched

`packages/graph-eventstore/src/CommandBuilder.ts` (or a new `src/Command.ts` beside it), `src/Model.ts` (the kit's `Id`), `src/StoreSchemas.ts`, `src/index.ts`, type tests, `examples/company/src/`, `examples/side-by-side/`, the testing package's library model, docs-site, READMEs, `api/`, the bench.

## Risks and defaults

- **Splitting `CommandBuilder.ts`** into definition and pipeline is an internal refactor the study does not need (§5.2). Default: add the object form as a new module that builds today's definition; do not move the pipeline in this PR.
- **`reply`'s conditional type** must survive the object form; default keep `HandlerOutput` as it is.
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
