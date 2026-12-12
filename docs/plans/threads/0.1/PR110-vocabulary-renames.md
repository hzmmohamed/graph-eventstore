# PR110: Vocabulary: path agreements (`agree`), `_tag: "Requirement"`, `Memory.layer` and its siblings

**PR title:** `refactor!: path agreements (agree, PathAgreementViolated), _tag "Requirement", Memory.layer / Postgres.layer / Sqlite.layer (AE09)`  
**Branch:** `pr/110-vocabulary-renames`  
**Todos:** AE09  
**Depends on:** [PR102](PR102-registry-chain-removed.md)  
**Wave:** 25 · **Size:** M (1 d)  
**Unblocks:** [PR111](PR111-entry-points.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

It is one of the API ergonomics batch (PR100–PR112), which carries out the owner's decisions of 2026-12-12 on the study [`docs/architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) (decisions DR-65 to DR-73, [`docs/decisions/2026-12-api-ergonomics.md`](../../../decisions/2026-12-api-ergonomics.md)). Read the study's sections named below before changing anything; its sketch layer ([`docs/architecture/api-ergonomics/`](../../../architecture/api-ergonomics/README.md)) implements each proposal over today's API and is the reference for the types.

## Goal

The public names say what the vocabulary says: a path agreement is written `agree: (path, same) => [same(path.assignment.courier, path.shift.courier)]` (or `.agree(tag, …)` on a defined registry) and refused with `PathAgreementViolated`; a requirement's description is tagged `"Requirement"`; stores are made by `Memory.layer`, `Postgres.layer` and `Sqlite.layer`.

## Context: what exists today

- "Commutativity" is in eight public names: `commutes`, `addRules`, `CommutativityRule`, `TypedCommutativityRule`, `AnyTypedCommutativityRule`, `PathBuilder`/`PathStep` (`src/CommutativityPath.ts`), `CommutativityViolationError` (`src/StoreErrors.ts`, in `api/errors.md`), `CommutativityReader` (`src/AppendChecks.ts`); `src/EventRegistry.ts:378`, `:744`. The vocabulary (`docs/decisions/2026-12-domains-and-vocabulary.md`) retired the word for "path agreement", and "rule" now means a verified statement (`Rule.always`).
- A requirement's description has `_tag: "Global"`, and its two interfaces are documented as "LAYER 1" and "LAYER 2" (`src/CommandRegistry.ts:84`, `:97`, `:129`).
- Stores: `InMemoryStoreLayer(registry)` (`src/EventStoreMemory.ts:1099`, exported from `graph-eventstore/memory`), `PostgresStoreLayer(…)` (`packages/graph-eventstore-postgres/src/index.ts`), `SqliteStoreLayerWith(…)` (`packages/graph-eventstore-sqlite/src/Layers.ts:16`); `docs/architecture/target-api.md` §5 has `Memory.layer`, `Postgres.layer`, `Sqlite.layer`. The Alchemy package's Worker layer and the error catalogue's wire mappings name some of these.

### Builds on

- **PR102** (AE02 (second half)): The registry chain, `.seal()` and the identity lint leave the public surface.

## Todos covered

### AE09. Vocabulary: `agree` and `PathAgreementViolated` for the commutativity names; `_tag: "Requirement"`; `Memory.layer`, `Postgres.layer`, `Sqlite.layer` (table 6 rows 5, 6, 10)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** AE02; DR-70 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §6 rows 5, 6, 10
- **Owner decisions (2026-12-12):** DR-70, DR-72 (`docs/decisions/2026-12-api-ergonomics.md`)

**Detailed body:**

From `docs/architecture/api-ergonomics.md` §8 (copied; if the file has changed since, the file wins):

| Id | Todo | Depends on | Size |
|---|---|---|---|
| AE09 | Vocabulary: `agree` and `PathAgreementViolated` for the commutativity names; `_tag: "Requirement"`; `Memory.layer`, `Postgres.layer`, `Sqlite.layer` (table 6 rows 5, 6, 10) | AE02 | S |

The design is the study's §6 rows 5, 6, 10: read it there (the before and after code, what each field means, what is required and what is optional, and the cost). This brief's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-70** — Renames in 0.1: `underMerge: "holds" | "needsCoordination"` for `merge: "required" | "coordinated"`; `agree` for `commutes` (and the commutativity names as path agreements, `PathAgreementViolated`); `events:` for `registry:` in `Model.make`; `Memory.layer`, `Postgres.layer`, `Sqlite.layer`. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-70 (decided 2026-12-12))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. (`docs/decisions/README.md` DR-15)
- **DR-72** — The batch AE02–AE11 lands before the getting-started guide and the template (PR98, PR99); AE01 first. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-72 (decided 2026-12-12))
- **The batch's rename rule** (owner, 2026-12-12): every public name this PR renames or removes is changed everywhere in the same PR: every package (`packages/*/src`, their tests and type tests), `examples/company` (including the demo's `Day.ts`, `Requests.ts`, `Story.ts`, `Checks.ts`), `examples/side-by-side`, the testing package's library model, the docs site (`docs-site/`, its demo under `docs-site/.vitepress/theme/demo/`), the package READMEs, `api/*.api.md` and `api/errors.md`. No alias, deprecation shim or second spelling is kept (DR-15, DR-68). The demo on GitHub Pages (`docs-site/demo.md`, built by `pnpm docs:build`) keeps working: the day runs to the same outcomes.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- Path agreements: the per-event option `agree: (path, same) => […]` in `Registry.define`'s literal, and `.agree(tag, …)` on its result (was `commutes`, `.addRules`); the types become `PathAgreement`, `TypedPathAgreement`, …; the error becomes `PathAgreementViolated` (its catalogue entry, wire mapping and `api/errors.md` row renamed; the HTTP status unchanged); `CommutativityReader` and the internal names follow where they are exported.
- `_tag: "Requirement"` on a requirement's description; the "LAYER 1/2" doc comments rewritten in the vocabulary.
- `Memory.layer(events, options?)` from `graph-eventstore/memory`, `Postgres.layer(…)` from `graph-eventstore-postgres`, `Sqlite.layer(…)` from `graph-eventstore-sqlite` (namespaces; options unchanged); the Alchemy package's layers and docs follow.
- Every use in packages, tests, examples, the demo (its store layer), the docs site, READMEs, `docs/spec/`, `docs/architecture/target-api.md` and the API reports.

**Out (later todos; do not start them):**

Anything else in the error catalogue; the root entry point cut (PR111).

## Done when

- `grep -rni "commut" packages/*/src examples docs-site api` finds only the changelog and historical docs (list any left in the PR body); `grep -rn "InMemoryStoreLayer\|PostgresStoreLayer\|SqliteStoreLayerWith" packages examples docs-site api` is empty.
- `pnpm error-catalogue:check` passes with `PathAgreementViolated`; the path-agreement tests pass unchanged in count.
- The rename rule above holds: no old spelling left in packages, examples, the demo, the docs site or the API reports; the demo's day runs to the same outcomes; `docs/plans/2026-12-11-rebuild-plan.md` gains a "Done in PR110" line under AE09.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- `pnpm plan-graph`, `pnpm import-cycles`
- `pnpm api-report` (regenerate and commit the reports; `pnpm api-report:check` must pass), `pnpm error-catalogue:check`, and a changeset for every package whose report changed
- `pnpm docs:build` (the docs site with the demo, as `pages.yml` deploys it to GitHub Pages) and `pnpm docs:examples`
- `pnpm --filter ./examples/company test` and `pnpm --filter ./examples/side-by-side test` (the demo's day, its story and `Verify.model`; both are in `pnpm test`, named here because they must not be skipped)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore/src/{CommutativityPath,EventRegistry,Registry,StoreErrors,AppendChecks,CommandRegistry,Requirement,EventStoreMemory,memory,ErrorCatalogue}.ts`, `packages/graph-eventstore-postgres/src/index.ts`, `packages/graph-eventstore-sqlite/src/{index,Layers}.ts`, `packages/graph-eventstore-alchemy/src/`, tests, examples, docs-site, `docs/spec/`, `docs/architecture/target-api.md`, `api/`.

## Risks and defaults

- **File names** (`CommutativityPath.ts`): default rename to `PathAgreement.ts` in this PR, since nothing outside imports the path.
- **`Postgres.layer`'s options** today differ between the Node and Worker layers (PR89): default keep both behind one namespace (`Postgres.layer`, `Postgres.workerLayer` if two are needed) and say which in the PR body.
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
