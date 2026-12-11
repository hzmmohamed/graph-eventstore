# PR21: Error catalogue, generated, with wire mappings

**PR title:** `feat(errors): the error catalogue, generated, with wire mappings (ER01)`  
**Branch:** `pr/21-error-catalogue`  
**Todos:** ER01  
**Depends on:** [PR05](PR05-api-report.md)  
**Wave:** 3 · **Size:** S (½ d)  
**Unblocks:** [PR55](PR55-api-rpc-group.md), [PR61](PR61-http-openapi.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Every error the library can return is in one generated catalogue with its tag, meaning and wire mapping (HTTP status, RPC/MCP form), so the surfaces (U01, U02) map refusals from data, not by hand.

## Context: what exists today

- `docs/architecture/operations.md` §3 is the design (DR-14 accepted it). PR05's API report lists exported error classes in its own section; build the catalogue from the same walk.
- Errors today are spread over the store files, `CommandBuilder.ts`, `DomainPrecondition.ts`, `EventRegistry.ts`, sync and projector files.

### Builds on

- **PR05** (T49): API report per package and its CI check.

## Todos covered

### ER01. The error catalogue, generated, with wire mappings

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** T49; DR-14 · **detail** [`architecture/operations.md`](../../../architecture/operations.md) §3

**Detailed body:**

From `docs/architecture/operations.md`, §3 (copied; if the file has changed since, the file wins):

#### 3. Errors

One catalogue, generated from the error classes and checked in as `api/errors.md` (ER01), with a row per error
tag:

| Column | Meaning |
|---|---|
| layer | definition, append, read, command, query, sync, projection, surface |
| expected / defect | an expected error is part of the API (typed, documented); a defect is a bug |
| retryable | whether repeating the same request can succeed (`ConflictRetryExhausted`: yes; `MissingCausalParent`: no) |
| public | whether it is stable API; renaming or removing a public tag is a breaking change |
| HTTP status, MCP result, sync verdict | the wire mapping the surfaces derive (decision register DR-10) |

The mapping defaults: a requirement's refusal → 409 with the error's tagged JSON; `Forbidden` → 403;
`NotFound` (including masked targets) → 404; a decode failure of the input → 400; `ConflictRetryExhausted`
(the one public name for a conflict that outlived the command's retries; it wraps the last `OptimisticLockError`,
which stays internal) → 409 with `retryable: true`; `QueryBoundExceeded` → 422; storage and transport failures → 503 with
`retryable: true`; defects → 500 with no detail. T49's API report includes the catalogue, so a new public error
is a visible change.

**One name per error.** Admission refusals have their own tags, never authorization's: `AuthoringClassRefused`,
`AuthorMismatch`, `PathAgreementFailed`, `PayloadNotCanonical`, `SidecarMissing`, `SidecarMismatch`,
`ParentUnavailable`; a quarantined event is a sync verdict (`Quarantined { reason }`), not an error.

## Decisions that bind it

- **DR-14** — The error catalogue's shape in `operations.md` §3 is accepted. (`docs/decisions/README.md` DR-14 (decided 2026-12-11))
- **DR-10** — Nothing is exposed by default; HTTP status codes come from the error catalogue (`docs/architecture/operations.md` §3). (`docs/decisions/README.md` DR-10 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

Per `operations.md` §3: a catalogue declaration (each error's tag, category, HTTP status, retryable flag, short meaning) as data in the core, a generator writing `docs/errors.md` (or `api/errors.md`) from it, and a check that every exported error class appears in the catalogue (fails in CI otherwise).

**Out (later todos; do not start them):**

Using it in HTTP/RPC/MCP (U01, U02); renaming errors (later todos rename and update the catalogue).

## Done when

- The generated catalogue is checked in and regenerates with no diff; adding an exported error without a catalogue entry fails the check (show it).
- A test reads the status of three known errors (e.g. `OptimisticLockError`, a requirement refusal, `EventNotFoundError`) from the catalogue.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check (PR05): regenerate the reports and commit the diff
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

new `src/ErrorCatalogue.ts`, `scripts/error-catalogue.ts`, the generated doc, CI workflow, `api/graph-eventstore.api.md`.

## Risks and defaults

- Legacy sync and projector errors stay in the source tree but leave the published entries later (DR-15, T43): include them, marked "legacy (not exported after T43)", so the check does not fail now and later.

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
