# PR101: `Registry.define`: the registry as one literal grouped by domain

**PR title:** `feat(registry): Registry.define — one literal grouped by domain, oneFactPer required and typed (AE02, first half)`  
**Branch:** `pr/101-registry-define`  
**Todos:** AE02 (first half)  
**Depends on:** [PR100](PR100-type-bench-repaired.md)  
**Wave:** 23 · **Size:** L (2 d)  
**Unblocks:** [PR102](PR102-registry-chain-removed.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

It is one of the API ergonomics batch (PR100–PR112), which carries out the owner's decisions of 2026-12-12 on the study [`docs/architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) (decisions DR-65 to DR-73, [`docs/decisions/2026-12-api-ergonomics.md`](../../../decisions/2026-12-api-ergonomics.md)). Read the study's sections named below before changing anything; its sketch layer ([`docs/architecture/api-ergonomics/`](../../../architecture/api-ergonomics/README.md)) implements each proposal over today's API and is the reference for the types.

## Goal

A model's events are written as one literal grouped by domain, with what makes two recordings one fact (`oneFactPer`) required and checked in the type: `Registry.define({ Org: { DepotOpened: { payload: { name: S.String, city: S.String }, oneFactPer: ["name"] } }, … })`. `define` returns today's sealed registry type, so stores, chains, filters and kits take it unchanged. This PR adds `define` and moves every model a reader sees (the example, the demo, the side-by-side, the testing package's library model, the docs) onto it; PR102 removes the chain.

## Context: what exists today

- `packages/graph-eventstore/src/EventRegistry.ts` (984 lines): `new EventRegistry().add(tag, { payload, backlinks, identity?, domain?, description?, actorBacklinks?, commutes? })` grows an intersection type one `.add` at a time; `.seal()` runs the identity lint (`:245`, `:255`, `:831`: a tag that keeps `"content"` and names no actor backlink throws) and returns `SealedEventRegistry`; `.revisePayload`, `.addBacklink` (`:637`), `.addRules` and `.deprecate` evolve it. `identity` is optional in the type and required in practice; `backlinks: {}` and `payload: S.Struct({})` are required when empty (study §2.1).
- `packages/graph-eventstore/src/Registry.ts`: `Registry.describe`, `fingerprint`, `evolution` (PR96). The fingerprint is what proves `define` builds the same registry.
- `examples/company/src/Company.ts:23` is the chain for eight events in three domains; `docs/architecture/api-ergonomics/Company.ts` is the same model written with `define` (the sketch's `define` is in `api-ergonomics/sketch.ts`; its mistakes that must not compile are in `api-ergonomics/probes.ts`; `api-ergonomics/day.test.ts` checks the fingerprint is today's).
- The testing package's library model: `packages/graph-eventstore-testing/src/library/` (one file per domain) and `libraryRegistry.ts`; `examples/side-by-side/graph-eventstore/Library.ts`.
- `docs/spec/event-id.md` §5 defines identity modes (DR-04, DR-05).

### Builds on

- **PR100** (AE01): Type-cost benchmark repaired, with the study's command and model shapes.

## Todos covered

**This PR's part: `Registry.define` with everything it checks, evolution on its result, and every model a reader sees moved onto it. PR102 removes `.add`, `.seal()`, the `identity` option and the lint, and moves the remaining tests and fixtures.**

### AE02. `Registry.define`: the literal grouped by domain, `oneFactPer` required and typed, the name-clash refusal, `optional(tag)`; evolution methods on its result; remove `.seal()` and the identity lint (P1, P6; table 6 rows 7–9)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** AE01; DR-65, DR-66 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §2 (all), §5.1, §6 rows 7–9
- **Owner decisions (2026-12-12):** DR-65, DR-66, DR-67, DR-72 (`docs/decisions/2026-12-api-ergonomics.md`)

**Detailed body:**

From `docs/architecture/api-ergonomics.md` §8 (copied; if the file has changed since, the file wins):

| Id | Todo | Depends on | Size |
|---|---|---|---|
| AE02 | `Registry.define`: the literal grouped by domain, `oneFactPer` required and typed, the name-clash refusal, `optional(tag)`; evolution methods on its result; remove `.seal()` and the identity lint (P1, P6; table 6 rows 7–9) | AE01's numbers | L |

The design is the study's §2 (all), §5.1, §6 rows 7–9: read it there (the before and after code, what each field means, what is required and what is optional, and the cost). This brief's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-65** — The registry is one literal grouped by domain: `Registry.define({ Org: { DepotOpened: { … } } })`. No `.add` chain and no `.seal()`; evolution (`revisePayload`, `addBacklink`, `deprecate`) and path agreements are methods on its result; a backlink cycle is refused when `define` runs. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-65 (decided 2026-12-12))
- **DR-66** — The identity slot is `oneFactPer`, required on every tag: `[...keys]`, `"occurrence"`, `"content"` (only with an `actor` backlink), `"content-per-run"`; its keys are checked in the type, so the `seal()` identity lint goes. "Identity mode" stays the spec's term. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-66 (decided 2026-12-12))
- **DR-67** — `Command.record(tag, { offline, description?, requires? })`: named by the event's tag, input = payload fields + required backlinks in one flat record, under `/commands` and an ordinary MCP tool; the registry refuses a tag whose payload field and backlink share a name. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-67 (decided 2026-12-12))
- **DR-05** — Identity mode per tag, one slot with `"content" | "content-per-run" | "occurrence" | keys`; `content` only with an actor backlink. DR-66 renames the slot and makes it required; the modes and their meaning are unchanged. (`docs/decisions/README.md` DR-05; `docs/spec/event-id.md` §5)
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. (`docs/decisions/README.md` DR-15)
- **DR-72** — The batch AE02–AE11 lands before the getting-started guide and the template (PR98, PR99); AE01 first. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-72 (decided 2026-12-12))
- **The batch's rename rule** (owner, 2026-12-12): every public name this PR renames or removes is changed everywhere in the same PR: every package (`packages/*/src`, their tests and type tests), `examples/company` (including the demo's `Day.ts`, `Requests.ts`, `Story.ts`, `Checks.ts`), `examples/side-by-side`, the testing package's library model, the docs site (`docs-site/`, its demo under `docs-site/.vitepress/theme/demo/`), the package READMEs, `api/*.api.md` and `api/errors.md`. No alias, deprecation shim or second spelling is kept (DR-15, DR-68). The demo on GitHub Pages (`docs-site/demo.md`, built by `pnpm docs:build`) keeps working: the day runs to the same outcomes.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `Registry.define(domains)` in `src/Registry.ts` (or a new `src/RegistryDefine.ts` re-exported by the `Registry` namespace): per event **required** `payload` (plain fields, `{}` for none; the library makes the struct) and `oneFactPer`; **optional** `backlinks` (default none), `actor` (the backlink key naming the actor; replaces `actorBacklinks`), `description` (default: the tag), `revision` handling as today's `.add` has it.
- **Checked in the type** (study §2.3; port the matching cases of `api-ergonomics/probes.ts` into a type test): a backlink names a tag of some domain; `actor` names one of the event's own backlinks; a `oneFactPer` key names one of its own payload fields or backlinks; `"content"` needs an `actor`; a tag defined in two domains does not compile.
- **Checked when `define` runs:** a backlink cycle is refused, naming the cycle; a tag whose payload field and backlink share a name is refused (DR-67; study §3, §6 row 9).
- `optional("Tag")` for an optional backlink; a union backlink is a list of tags (as today).
- Evolution on the result, typed by the finished registry: `define({ … }).revisePayload(…)`, `.addBacklink(…)`, `.deprecate(…)`, and today's path agreements (`.addRules`; AE09 renames them to `.agree`). The result is a `SealedEventRegistry`; there is no `.seal()` to call.
- `oneFactPer` maps onto today's identity modes (`["k", …]` → `{ key: [...] }`; `"occurrence"`, `"content"`, `"content-per-run"` unchanged); the stored ids do not move. One sentence in `docs/spec/event-id.md` §5 and in `docs/architecture/target-api.md` §1 names the slot; the spec's term stays "identity mode".
- Moved onto `define` in this PR: `examples/company/src/Company.ts` (the registry block, as the study's `Company.ts` has it), `examples/side-by-side/graph-eventstore/Library.ts`, the testing package's library model (`src/library/`, `libraryRegistry.ts`), the README and docs-site snippets, and the bench's `literal` style (PR100's sketch copy for the registry deleted).

**Out (later todos; do not start them):**

Removing `new EventRegistry()`, `.add`, `.seal()`, `identity:` and the lint (PR102); renaming `commutes`/`addRules` (PR110); domain modules (`Domain.define`, R06, later).

## Done when

- A test builds the example's registry with `define` and with today's chain and asserts the same `Registry.fingerprint`; the demo's day (`examples/company/test/day.test.ts`) gives the same event ids as before.
- Type tests: each mistake listed under scope fails to compile (`// @ts-expect-error` with the reason); a cycle and a name clash are refused at `define` with a message naming them.
- Every model listed under scope uses `define`; `grep -rn "new EventRegistry" examples docs-site packages/*/README.md packages/graph-eventstore-testing/src/library` is empty.
- `pnpm bench:types --quick` compiles every fixture; the 600-event registry row reported in the PR body beside study §5.6.
- The rename rule above holds: no old spelling left in packages, examples, the demo, the docs site or the API reports; the demo's day runs to the same outcomes; `docs/plans/2026-12-11-rebuild-plan.md` gains a "Done in PR101" line under AE02.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- `pnpm plan-graph`, `pnpm import-cycles`
- `pnpm api-report` (regenerate and commit the reports; `pnpm api-report:check` must pass), `pnpm error-catalogue:check`, and a changeset for every package whose report changed
- `pnpm docs:build` (the docs site with the demo, as `pages.yml` deploys it to GitHub Pages) and `pnpm docs:examples`
- `pnpm --filter ./examples/company test` and `pnpm --filter ./examples/side-by-side test` (the demo's day, its story and `Verify.model`; both are in `pnpm test`, named here because they must not be skipped)

## Files likely touched

`packages/graph-eventstore/src/Registry.ts` (or a new `RegistryDefine.ts`), `src/EventRegistry.ts` (an internal constructor `define` can call), `src/index.ts`, type tests under `src/test/`, `examples/company/src/Company.ts`, `examples/side-by-side/graph-eventstore/Library.ts`, `packages/graph-eventstore-testing/src/library/`, `docs/spec/event-id.md`, `docs/architecture/target-api.md`, `docs-site/`, READMEs, `api/graph-eventstore.api.md`, the bench.

## Risks and defaults

- **A domain block in its own file** (the testing package's library is split per domain): inference must still see the whole literal to check cross-domain backlinks. Default: a domain file exports its block `as const` and `define({ Books: books, Members: members })` checks them together; if that loses a check, keep one literal file and say so.
- **Evolution typed by the finished registry** may need a second generic step; the sketch's `define` shows one way. Default: methods on the returned value, as today's sealed registry has them.
- **`Model.kit` and `Id`** take the registry unchanged; if a type breaks, fix it in the kit, not by widening `define`'s result.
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
