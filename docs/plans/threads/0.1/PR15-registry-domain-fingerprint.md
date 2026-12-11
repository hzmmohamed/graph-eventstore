# PR15: Registry: group → domain, `Registry.fingerprint`, un-exports

**PR title:** `refactor(registry): group → domain, Registry.fingerprint, un-exports (T11, second half)`  
**Branch:** `pr/15-registry-domain-fingerprint`  
**Todos:** T11 (second half)  
**Depends on:** [PR08](PR08-registry-refusals-seal.md)  
**Wave:** 3 · **Size:** S (½ d)  
**Unblocks:** [PR25](PR25-registry-no-service.md), [PR26](PR26-domain-map-lint.md), [PR34](PR34-identity-modes.md), [PR37](PR37-history-generator-plan.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Rename the registry's `group` to `domain` (an optional label), delete `defineGroups`' typing, un-export the helper types, and add `Registry.fingerprint`, an order-independent hash over the tags that the manifest (L02) and evolution checks consume.

## Context: what exists today

- After PR08: `src/EventRegistry.ts` refuses bad definitions and seals for real. `defineGroups` and `group:` on `.add` are used by `examples/library-loans.ts` and tests; `group` is read by docs and maybe projector code (`grep -rn "group" src --include=*.ts | grep -v test`).
- `docs/architecture/interface-redundancy.md` §3 lists the helper types to un-export.

### Builds on

- **PR08** (T11 (first half)): Registry: refusals, real seal, deletions.

## Todos covered

**This PR's part:** The round-2 note's second PR: `group` → `domain` (optional label), delete `defineGroups`' typing and `grade`, un-export the redundancy §3 helper types, define `Registry.fingerprint` (order-independent over tags: a stable hash of each tag's name, current payload revision, backlinks and deprecation, combined so two registration orders give one value).

### T11. Registry: refuse bad definitions, real `seal`, `group` → `domain`, delete what nothing reads

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Renames `group` to `domain` (vocabulary decision 1); the per-tag options slot of `target-api.md` §1 is the target shape.
- **Review round 2:** `group` is renamed `domain` (an optional label); delete `defineGroups`' typing and `grade`; un-export the helper types listed in redundancy section 3. Defines `Registry.fingerprint` (order-independent over tags; R06 extends it over modules), which L02 and EV02 consume (R2A-25). Lands as two PRs: refusals, real `seal` and deletions; then the rename and un-exports.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T11. Registry: refuse bad definitions, real `seal`, delete what nothing reads

- **Goal:** fix `B24`; remove dead weight from `EventRegistry.ts` before it is split (T17).
- **Read first:** module-map `01`, section `EventRegistry.ts`; analysis 3.1.
- **Files:** `EventRegistry.ts`, `src/test/registry-evolution.test.ts`, `index.ts` (exports).
- **In scope:** `add` throws on a duplicate tag; `addBacklink` throws when the target is the tag itself or a tag
  registered later; `seal()` freezes the registry's maps and the sealed object no longer has `add`,
  `revisePayload`, `addBacklink`, `deprecate`, `defineGroups` at run time. Delete: `HistoryGrade` and
  `GroupMetadata.grade`; `GetFlattenedTransitive`, `GetFlattenedTransitiveAsTuple`, `GetNestedTransitive`,
  `CausalNode`, `RegistryEventUnion`, `BacklinkTargetTags`; the commented-out blocks near lines 10-26 and
  229-244; `schemaGraph` and `findNodeIndexByTag`, replacing `tagsReaching`'s use of them with an adjacency map.
  Replace the span attribute computed with `tag.replace(/Created_v\d+/, "")` by the tag, and the span name
  `CommandRegistry.validateEventId` by `EventRegistry.eventId`.
- **Out of scope:** moving `eventId`/`liveEventNode` (T17); the definition style (T04).
- **Done when:** tests for the three refusals and for a sealed registry; `grep` finds none of the deleted names
  in `src` or `examples`.
- **Size:** M. **Risk:** medium (RouteLab may use `HistoryGrade` in `defineGroups`; the changelog must say so).

## Decisions that bind it

- **DR-C** — `group` → `domain`; modules hide nothing; acyclic module graph; command invariants are "requirements". One vocabulary for the whole library. (`docs/decisions/2026-12-domains-and-vocabulary.md` (DR-C, DR-I))

- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The part above; update the example, tests and docs that say "group".

**Out (later todos; do not start them):**

Moving store-backed schemas out (T17, PR25); the domain map (R01, PR26); fingerprints over modules (R06, later).

## Done when

- A test: two registries with the same tags added in different orders have equal fingerprints; changing a payload, a backlink or a deprecation changes it.
- `grep -rn "defineGroups\|group:" packages/graph-eventstore/src packages/graph-eventstore/examples` finds no registry use.
- API report and changeset (listing the rename) updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/EventRegistry.ts`, `src/index.ts`, `examples/library-loans.ts`, tests that call `defineGroups`, `README.md`, `api/graph-eventstore.api.md`.

## Risks and defaults

- Hash: use the existing `hashCanonical` from `EventHash.ts` over a sorted canonical description; document exactly what is included in the doc comment, because L02 snapshots it.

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
