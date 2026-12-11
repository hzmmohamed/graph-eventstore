# PR36: Immutable, typed, registry-bound command registry; `.require` across registries

**PR title:** `feat(commands): immutable, typed, registry-bound command registry; .require across registries (T35 first half, R04)`  
**Branch:** `pr/36-typed-command-registry`  
**Todos:** T35 (first half), R04  
**Depends on:** [PR10](PR10-type-cost-bench.md), [PR27](PR27-command-execution.md)  
**Wave:** 5 · **Size:** M+ (1½ d)  
**Unblocks:** [PR39](PR39-requirement-renames.md), [PR47](PR47-query-registry.md), [PR49](PR49-footprint.md), [PR52](PR52-model-make-kit.md), [PR55](PR55-api-rpc-group.md), [PR64](PR64-command-explorer-1.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

The command registry becomes an immutable value whose type records every command's name, input, errors, emitted tags and reply, built from the event registry it is typed by; and `.require` accepts a requirement defined against another registry (R04).

## Context: what exists today

- `src/CmdRegistry.ts` (250 lines) uses a `MutableHashMap` and throws on duplicates; `src/CommandBuilder.ts` has the two `require` overloads above line 411 and the loosely typed implementation at 411-435 (comment at 399-410 explains why); `CombinedContext` at `CmdRegistry.ts:163-171`. Verify lines.
- After PR27 execution reports all violations and supports `retryOnConflict`. After PR10 `bench/types/RESULTS.md` has the cost numbers for the accumulated type.

### Builds on

- **PR10** (T04, R05): Type-cost benchmark on a scaled synthetic model, with composition and the API-shape candidates.
- **PR27** (T34): Command execution: all violations, reads in context, retryOnConflict.

## Todos covered

**This PR's part:** T35's first PR: the immutable typed registry, defined from the event registry (`registry.command` or a kit's `Command.make`, never free functions; R2B-10), with the deletions the body lists that belong to the registry (`materializeStreamContext`, `PreconditionsBinder`, `PreconditionDescription.bindToCommand`, `CommandExecutionError`, `CommandMetadata.deprecated`, the unread `reg` fields), plus R04. The renames to "requirement" are PR39.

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

### R04. `.require` accepts a requirement of another registry

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** T35 · **detail** [`architecture/composable-registries.md`](../../../architecture/composable-registries.md)
- **Review round 1:** Fold into T32–T35 if in flight.
- **Review round 2:** Lands in the same PR as T35's first half.

**Detailed body:**

From `docs/architecture/composable-registries.md` (copied):

#### R04. `.require` accepts a requirement of another registry

- **Goal:** a rule defined by the domain that owns the tags can be used by a command of another domain.
- **Read first:** this document, section 3.2 (the refused case); module-map `02`, sections `CommandBuilder.ts`,
  `DomainPrecondition.ts`, `CmdRegistry.ts`.
- **Files:** `src/CommandBuilder.ts` (the two `require` overloads above line 411 and the implementation at
  411-435), `src/CmdRegistry.ts` (`BoundPrecondition`, `AnyBoundPrecondition`, `CombinedContext:163-171`),
  `src/test/CommandBuilder.test.ts`.
- **In scope:** `require` takes `PreconditionDescription<I, AnyRegistry, F>`; the materialised context it adds to
  the handler is typed by the *precondition's* registry, not the command's; a type test with two registries that
  share one tag by reference and differ otherwise.
- **Out of scope:** checking that the precondition's tags exist in the store's registry at run time (R07 does it
  at merge).
- **Depends on:** nothing hard; fold into T32–T35 if they are in flight (same lines).
- **Done when:** the refused case in the harness document's shipping example compiles as a test in the
  repository; no existing test changes.
- **Size:** S. **Risk:** medium (the overloads are delicate; the comment at `CommandBuilder.ts:399-410` explains
  why the implementation is typed loosely).

## Decisions that bind it

- **DR-C** — `group` → `domain`; modules hide nothing; acyclic module graph; command invariants are "requirements". One vocabulary for the whole library. (`docs/decisions/2026-12-domains-and-vocabulary.md` (DR-C, DR-I))

- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The part above: `commands.add(definition)` returns a new registry; a duplicate name is a type error and a construction error; type helpers `InputOf<typeof commands, "LoanBook">`, `ErrorsOf<…>`, `EmitsOf`, `ReplyOf`. R04: `require` takes a requirement of any registry; the context it adds is typed by the requirement's registry; a type test with two registries sharing one tag.

**Out (later todos; do not start them):**

The renames `DomainPrecondition.ts` → `Requirement.ts`, `PreconditionViolationError` → `RequirementFailed`, `definePrecondition` → `Requirement.make` (PR39); `Model.kit` (MD01, PR52 assembles it).

## Done when

- Type tests: `InputOf` and `ErrorsOf` extract the right types; a duplicate name does not compile; R04's two-registry case compiles; no existing test changes meaning.
- `pnpm typecheck` time before and after reported (against PR10's budget). API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/CmdRegistry.ts` (→ `src/CommandRegistry.ts`), `src/CommandBuilder.ts`, `src/index.ts`, `src/test/CommandBuilder.test.ts`, a type-test file, `examples/`.

## Risks and defaults

- If the accumulated type exceeds PR10's budget, use the fallback `RESULTS.md` names for that feature and say so.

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
