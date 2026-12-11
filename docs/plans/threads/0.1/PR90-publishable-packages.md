# PR90: Publishable packages (core, -postgres, -sqlite, -api, -testing, -alchemy, json-logic-effect)

**PR title:** `build: publishable packages — core, -postgres, -sqlite, -api, -testing, -alchemy, json-logic-effect (T47)`  
**Branch:** `pr/90-publishable-packages`  
**Todos:** T47  
**Depends on:** [PR51](PR51-predicate-semantics.md), [PR58](PR58-api-clients.md), [PR84](PR84-store-packages.md), [PR86](PR86-testing-package.md), [PR87](PR87-alchemy-skeleton.md)  
**Wave:** 23 · **Size:** M (1 d)  
**Unblocks:** [PR93](PR93-release-workflow.md), [PR98](PR98-getting-started.md), [PR99](PR99-create-template.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

`npm publish --dry-run` succeeds for every public package with correct `exports`, peers and metadata, and a scratch project installs the packed tarballs and runs the example with no cast.

## Context: what exists today

- Packages: `graph-eventstore`, `graph-eventstore-postgres`, `-sqlite` (PR84), `-api` (PR55/58), `-testing` (PR86), `-alchemy` (PR87), `json-logic-effect` (private today). PR51 finished `json-logic-effect`'s semantics. DR-12: MIT, copyright Hazem Fahmi.
- The core's peer `effect: ^4.0.0` is wider than tested.

### Builds on

- **PR51** (T25 (second half)): One predicate semantics in three engines, with the table test.
- **PR58** (U01 (second half)): Typed clients (HTTP, in-process) and request-context middleware.
- **PR84** (T44a (second half)): Workspace packages -postgres and -sqlite; layout picture.
- **PR86** (T46): The testing package (laws move from src/laws/).
- **PR87** (L04): Alchemy package skeleton (., ./Cloudflare, ./Testing), import lint, weekly canary.

## Todos covered

### T47. Publishable packages

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T25, T44a, T46, U01, L04; DR-12 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Also (Effect 4.2.1 note):** The peer range `effect: ^4.0.0` is wider than what is tested and than the pinned `@effect/sql-pg` 4.2.1 allows. Set it to the tested floor (`^4.2.1`; `sql.batch` in E02 needs 4.2.0)
- **Also (Alchemy amendment):** Publish `graph-eventstore-alchemy` with a tested peer range; set the core's `effect` range to `^4.2.1` (Alchemy beta.88 needs `~4.2.0`)
- **Review round 2:** Publishes core, `-postgres`, `-sqlite`, `-api`, `-testing`, `-alchemy` and `json-logic-effect` (whose packaging moved here from T25).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T47. Publishable packages

- **Goal:** `npm publish --dry-run` succeeds for every public package.
- **Files:** every `package.json` (remove `private`; real `repository`, `homepage`, `bugs` in place of `OWNER`;
  `prepack` builds; `files`; `exports` with correct `types` for both formats; peer and optional peer
  dependencies), `tsconfig.json` (drop `emitDecoratorMetadata`, `experimentalDecorators`), a script that
  type-checks `examples/` with `examples.tsconfig.json`, `tsx` as a dev dependency or a different run instruction
  in the example, `LICENSE` holder confirmed by the owner, a CI workflow (typecheck, tests without Postgres, tests
  with a Postgres service, the import-cycle and root-reach checks, the type benchmark as a non-blocking job).
- **Depends on:** T25, T44, T45, T46.
- **Done when:** the dry run lists `dist` for each package; a scratch project installs the packed tarballs of core
  and the memory store and runs the example with no cast.
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-12** — MIT licence, copyright held by Hazem Fahmi personally; npm names reserved by the owner from their account (owner action OA-2). (`docs/decisions/README.md` DR-12 (decided))
- **DR-11** — 0.x semantics, changesets, npm provenance, supported runtimes, peer ranges as written in `release.md`. (`docs/decisions/README.md` DR-11 (decided 2026-12-11); `docs/architecture/release.md`)
- **DR-16** — `alchemy` (and `@alchemy.run/domain` for DOC02) is a dev dependency of the Alchemy integration package and the example; a peer of the Alchemy package only. (`docs/decisions/README.md` DR-16 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The body with the notes: peer `effect: ^4.2.1` (Alchemy beta.88 needs `~4.2.0`; state the tested range); `-alchemy` published with a tested peer range; `json-logic-effect`'s packaging (moved here from T25: remove `private`, add the `require` condition, list the dependency once in the core); `prepack` builds; `files`; `exports` with `types` for both formats; drop `emitDecoratorMetadata` and `experimentalDecorators`; type-check `examples/` in CI; `LICENSE` with the holder of DR-12 in every package.

**Out (later todos; do not start them):**

Publishing (REL03, PR93); package names on npm (REL02, owner).

## Done when

- The dry run lists `dist` for each package (paste the file lists).
- A scratch project installs the packed tarballs of core and the memory store and runs the example with no cast (script committed under `scripts/`).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check (PR05): regenerate the reports and commit the diff
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

every `package.json`, `tsconfig.json`s, `LICENSE` files, `scripts/pack-smoke.ts`, CI workflow.

## Risks and defaults

- npm names are reserved by the owner (OA-2) before publishing, not before a dry run; nothing here needs npm credentials.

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
