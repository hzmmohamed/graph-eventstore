# PR100: Type-cost benchmark repaired, with the study's command and model shapes

**PR title:** `bench(types): fixtures compile again; the object-form command, Command.record, the list-built model and the fluent filter as styles (AE01)`  
**Branch:** `pr/100-type-bench-repaired`  
**Todos:** AE01  
**Depends on:** [PR10](PR10-type-cost-bench.md), [PR83](PR83-typed-store.md)  
**Wave:** 22 · **Size:** S (1 d)  
**Unblocks:** [PR101](PR101-registry-define.md), [PR103](PR103-fluent-filters.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

It is one of the API ergonomics batch (PR100–PR112), which carries out the owner's decisions of 2026-12-12 on the study [`docs/architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) (decisions DR-65 to DR-73, [`docs/decisions/2026-12-api-ergonomics.md`](../../../decisions/2026-12-api-ergonomics.md)). Read the study's sections named below before changing anything; its sketch layer ([`docs/architecture/api-ergonomics/`](../../../architecture/api-ergonomics/README.md)) implements each proposal over today's API and is the reference for the types.

## Goal

`pnpm bench:types` measures programs that compile again, fails on a fixture that does not, and measures the shapes the batch is about to build, so the batch is checked against the realistic model before and after it lands. This is the first PR of the API ergonomics batch (DR-72).

## Context: what exists today

- `packages/graph-eventstore/bench/types/` (PR10, T04/R05): `gen.mjs` writes a synthetic shipping company in three definition styles (`chained` `.add`, `literal`, `classes`) and two forms (`one`, `modules`); `run.mjs` checks each with `tsgo --extendedDiagnostics --singleThreaded` and rewrites `results.json` and `RESULTS.md`; `--quick` is CI's non-blocking `type benchmark` job (`.github/workflows/ci.yml`).
- **It measures programs with type errors** (study §5.7): at `37365a9` `compose.ts` imports `CommutesOption`, which `src/EventRegistry.ts` no longer exports; the generated command files call `chain.addWithRef`, which is gone; a `LineageEventFilter` is no longer assignable where the generated code passes it. `RESULTS.md` notes this for T30's rerun ("on `main` the generated command files no longer compile"). The tool still prints timings, so nothing fails.
- The study's own comparison (`docs/architecture/api-ergonomics/bench/gen.mjs`, `run.mjs`; `check.sh bench`) measured the proposed shapes on a simpler synthetic model through a thin layer (`api-ergonomics/sketch.ts`); its table is study §5.6. Those numbers are the target this bench should reproduce on the realistic model once the shapes exist in the library.

### Builds on

- **PR10** (T04, R05): Type-cost benchmark on a scaled synthetic model, with composition and the API-shape candidates.
- **PR83** (T30): A store typed by its registry once.

## Todos covered

### AE01. Repair `bench/types` (emit today's API; fail on a fixture that does not compile); add the object-form command, `Command.record`, the list-built model and the fluent filter as styles (P14)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** T04, T30 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §5.6, §5.7
- **Owner decisions (2026-12-12):** DR-72 (`docs/decisions/2026-12-api-ergonomics.md`)

**Detailed body:**

From `docs/architecture/api-ergonomics.md` §8 (copied; if the file has changed since, the file wins):

| Id | Todo | Depends on | Size |
|---|---|---|---|
| AE01 | Repair `bench/types` (emit today's API; fail on a fixture that does not compile); add the object-form command, `Command.record`, the list-built model and the fluent filter as styles (P14) | — | S |

From study §5.7 (copied):

> `pnpm bench:types` (PR10's bench) could not be used for this comparison. […] the fixtures it measures no longer compile, in all six style and form combinations […]. The timings it prints are therefore of programs with type errors, and should not be compared with the recorded ones. P14: make the generator emit today's API (and fail the run on a fixture that does not compile), then add the command and model shapes of this study as styles, so the table above is reproduced on the realistic model before P1 and P3 are built.

## Decisions that bind it

- **DR-72** — The batch AE02–AE11 lands before the getting-started guide and the template (PR98, PR99); AE01 first. (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-72 (decided 2026-12-12))
- **DR-03** — The typed-store form is `EventStore.for(registry)`. (`docs/decisions/README.md` DR-03)
- **The batch's rename rule** (owner, 2026-12-12): every public name this PR renames or removes is changed everywhere in the same PR: every package (`packages/*/src`, their tests and type tests), `examples/company` (including the demo's `Day.ts`, `Requests.ts`, `Story.ts`, `Checks.ts`), `examples/side-by-side`, the testing package's library model, the docs site (`docs-site/`, its demo under `docs-site/.vitepress/theme/demo/`), the package READMEs, `api/*.api.md` and `api/errors.md`. No alias, deprecation shim or second spelling is kept (DR-15, DR-68). The demo on GitHub Pages (`docs-site/demo.md`, built by `pnpm docs:build`) keeps working: the day runs to the same outcomes.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `gen.mjs` emits today's public API for every style and form (path agreements as today's `commutes`/`.addRules`, chains with today's `chain.add`, filters typed as today); `compose.ts` imports only what the core exports.
- `run.mjs` runs `tsgo --noEmit` on each fixture first and **fails** (non-zero exit, the fixture and the first errors printed) when one does not compile; timings are recorded only for fixtures that compile. CI's quick job runs it, still non-blocking for timings but failing on a fixture that does not compile.
- New command and model **styles**, generated against the sketch layer's types until the library has them: the object-form command (`Command.make(name, { … })`), `Command.record`, the list-built model (`Model.make({ events, commands: [...] })`) and the fluent filter (`Filter.tag(…).tracesTo(id, { via })`). Until AE02–AE07 land, these styles import the shapes from a copy of the needed part of `docs/architecture/api-ergonomics/sketch.ts` placed under `bench/types/` (bench-only, not published); each later PR of the batch switches its style to the library and deletes its part of the copy.
- `RESULTS.md` regenerated with a full run (or `--quick` plus a note, if a full run does not fit): today's styles on compiling fixtures, and the new styles; the study's §5.6 slope compared in a short paragraph.

**Out (later todos; do not start them):**

Any change to the library's public API (AE02 onward); the study's own bench under `docs/architecture/api-ergonomics/bench/` (left as the study's record).

## Done when

- `node packages/graph-eventstore/bench/types/run.mjs --quick` exits 0 with every fixture compiling; a scratch edit that breaks one fixture makes it exit non-zero naming the fixture (say in the PR body that you tried it).
- `RESULTS.md` and `results.json` regenerated, with the new styles in the tables and the comparison with study §5.6.
- The rename rule above holds: no old spelling left in packages, examples, the demo, the docs site or the API reports; the demo's day runs to the same outcomes; `docs/plans/2026-12-11-rebuild-plan.md` gains a "Done in PR100" line under AE01.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- `pnpm plan-graph`, `pnpm import-cycles`
- `pnpm api-report` (regenerate and commit the reports; `pnpm api-report:check` must pass), `pnpm error-catalogue:check`, and a changeset for every package whose report changed
- `pnpm docs:build` (the docs site with the demo, as `pages.yml` deploys it to GitHub Pages) and `pnpm docs:examples`
- `pnpm --filter ./examples/company test` and `pnpm --filter ./examples/side-by-side test` (the demo's day, its story and `Verify.model`; both are in `pnpm test`, named here because they must not be skipped)

## Files likely touched

`packages/graph-eventstore/bench/types/` (`gen.mjs`, `run.mjs`, `compose.ts`, `styles.ts`, `shapes.ts`, `RESULTS.md`, `results.json`, `README.md`), `.github/workflows/ci.yml` (the quick job's failure mode only).

## Risks and defaults

- **A full run takes about twenty minutes on 20 cores.** Default: run it once at the end; if the machine is smaller, run `--quick` and the 600-event row of the styles that matter (chained, literal, the new styles), and say so in `RESULTS.md`.
- **The sketch copy drifts from the library.** It is bench-only and each later PR of the batch deletes its part; say in `README.md` which part each AE todo removes.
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
