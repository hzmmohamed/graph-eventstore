# PR39: "Requirement" everywhere (Requirement.ts, RequirementFailed)

**PR title:** `refactor(commands): "requirement" everywhere — Requirement.ts, RequirementFailed, Requirement.make (T35, second half)`  
**Branch:** `pr/39-requirement-renames`  
**Todos:** T35 (second half)  
**Depends on:** [PR36](PR36-typed-command-registry.md)  
**Wave:** 6 · **Size:** S (½ d)  
**Unblocks:** [PR46](PR46-requirements-are-queries.md), [PR47](PR47-query-registry.md), [PR49](PR49-footprint.md), [PR52](PR52-model-make-kit.md), [PR55](PR55-api-rpc-group.md), [PR64](PR64-command-explorer-1.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Rename every "precondition" and "invariant" identifier, comment and README line to "requirement", as the vocabulary decision says: `DomainPrecondition.ts` → `Requirement.ts`, `PreconditionViolationError` → `RequirementFailed`, `definePrecondition` → `Requirement.make`.

## Context: what exists today

- After PR36 the command registry is immutable and typed. `src/DomainPrecondition.ts` (182 lines), `PreconditionViolated`, `PreconditionViolationError`, `PreconditionErrorInfo` exported from `index.ts`; the rule kind is `Rule.always` (A-27), so `invariant` has no exception.

### Builds on

- **PR36** (T35 (first half), R04): Immutable, typed, registry-bound command registry; `.require` across registries.

## Todos covered

**This PR's part:** T35's renames and the deletions of `PreconditionViolationError.description`/`.context`.

### T35. An immutable, typed command registry; "requirement" everywhere

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** T34, T04 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Renames to **requirement**, not precondition (A-04): `DomainPrecondition.ts` → `Requirement.ts`, `PreconditionViolationError` → `RequirementFailed`, `definePrecondition` → `Requirement.make`. The rule kind is `Rule.always`, so the `grep -ri invariant` check has no exception (A-27).
- **Also (second-pass scope note):** `.read` and `.require` only (`.queryById` as sugar with the same semantics), plus `.uses(Tag)` for services (T33); three failure names; `version` optional
- **Review round 2:** Commands are defined from the registry they are typed by (`Model.kit(registry).Command.make`, or `registry.command`), never as free functions (R2B-10). Lands as two PRs: the immutable typed registry with R04; then the "requirement" renames.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T35. An immutable, typed command registry

- **Goal:** the command registry can be used to derive a typed client later.
- **Files:** `CmdRegistry.ts` → `CommandRegistry.ts`; `DomainPrecondition.ts` → `Requirement.ts` (review round 1,
  A-04: "requirement", decided, not "precondition");
  `CommandBuilder.ts`; `index.ts`; tests; `README.md`.
- **In scope:** `commands.add(definition)` returns a registry whose type records the command's name, input,
  errors, emitted tags and reply; no `MutableHashMap`, no throw on duplicate at run time (a duplicate name is a
  type error and a construction error). Delete `materializeStreamContext`, `PreconditionsBinder`,
  `PreconditionDescription.bindToCommand`, `CommandExecutionError`, `CommandMetadata.deprecated`,
  `PreconditionViolationError.description`/`.context`, the unread `reg` fields. "Requirement" replaces both
  "invariant" and "precondition" in every identifier, comment and README line (`PreconditionViolationError` →
  `RequirementFailed`, `definePrecondition` → `Requirement.make`).
- **Depends on:** T34; T04 for the cost of the accumulated type.
- **Done when:** a type test extracts `InputOf<typeof commands, "LoanBook">` and `ErrorsOf<…>`; `grep -riE
  "invariant|precondition" src README.md` finds nothing (the rule kind is `Rule.always`).
- **Size:** L. **Risk:** medium.

## Decisions that bind it

- **DR-C** — `group` → `domain`; modules hide nothing; acyclic module graph; command invariants are "requirements". One vocabulary for the whole library. (`docs/decisions/2026-12-domains-and-vocabulary.md` (DR-C, DR-I))
- **DR-15** — The key-value store leaves the build in 0.1 (KV00) and is rebuilt in 0.2. Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them. No compatibility is kept. (`docs/decisions/README.md` DR-15 (decided))

## Scope

**In:**

The part above across `src`, tests, examples, `README.md`, `src/AGENTS.md`, package docs, the error catalogue (PR21) and the API report. No aliases (DR-15).

**Out (later todos; do not start them):**

Any behaviour change.

## Done when

- `grep -riE "invariant|precondition" packages/graph-eventstore/src packages/graph-eventstore/README.md` finds nothing.
- Tests pass; API report and catalogue regenerated; the changeset lists every old name with its replacement.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/DomainPrecondition.ts` → `src/Requirement.ts`, `src/CommandBuilder.ts`, `src/CommandRegistry.ts`, `src/index.ts`, tests, `examples/`, `README.md`, `src/AGENTS.md`, `docs/`.

## Risks and defaults

- `packages/graph-eventstore/docs/history/` is a historical record: leave its prose, or the grep can exclude `docs/history`; say which.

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
