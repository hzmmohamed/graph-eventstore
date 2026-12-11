# PR11: Release policy; changeset check wired to the API report

**PR title:** `docs(release): release policy; changeset check wired to the API report (REL01)`  
**Branch:** `pr/11-release-policy`  
**Todos:** REL01  
**Depends on:** [PR05](PR05-api-report.md)  
**Wave:** 3 · **Size:** S (½ d)  
**Unblocks:** [PR93](PR93-release-workflow.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Write the release policy (versions, changesets, provenance, runtimes, peers) where users and threads find it, and make CI fail when a PR changes an API report without a changeset.

## Context: what exists today

- `docs/architecture/release.md` §2–3 hold the policy DR-11 accepted. `.changeset/` was initialised by PR01; `api/*.api.md` and the check came with PR05.

### Builds on

- **PR05** (T49): API report per package and its CI check.

## Todos covered

### REL01. Release policy: versions, changesets, provenance, runtimes, peers

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** T49; DR-11 · **detail** [`architecture/release.md`](../../../architecture/release.md) §2–3
- **Review round 2:** The changeset-per-API-change check is wired to T49's report here, right after T49, not at REL03 (R2C-09).

**Detailed body:**

From `docs/architecture/release.md`, §2, §3 (copied; if the file has changed since, the file wins):

#### 2. Versioning policy (REL01)

- **0.x:** a breaking change bumps the minor (0.1 → 0.2); a patch never breaks. After 1.0, semver.
- **What is API:** every export in the API report (T49), the error catalogue's public tags, the id format
  (`spec/event-id.md`, never changed within a format version), the sync protocol (versioned on its own, with the
  support window of `evolution.md` §3), store layouts (versioned on their own, migrated forward only).
- **Changesets** record every user-visible change; the changelog is generated from them. A pull request that
  changes an API report without a changeset fails CI.
- **Deprecation:** after 0.1, a removed export is deprecated for one minor first, with the replacement named in
  the deprecation message and the changelog.
- **Peer ranges:** `effect` and `@effect/*` as peers at the tested floor (`^4.2.1` today), widened only when a
  CI job tests the new minor; Effect 4 moves fortnightly, so a weekly job runs the suite against the latest Effect
  and opens an issue on failure. `alchemy` is a peer of the Alchemy package only, pinned to a beta range with a
  canary (L04), and a dev dependency of that package and the example (DR-16).
- **Provenance:** published from CI with npm provenance; tags signed.
- **Licences:** a CI check of the dependency tree's licences against an allowlist (MIT, Apache-2.0, ISC, BSD);
  `effect-wide-event` is the known question (DR-31).

#### 3. Supported runtimes (REL01)

| Runtime | Packages | Tested by |
|---|---|---|
| Node 22 and 24 | all | CI matrix |
| Bun (latest) | core, memory, sqlite, api, testing | CI job |
| Hermes (React Native) | core, memory, kv, sync device | smoke job under the Hermes CLI (0.2) |
| workerd | core, memory, sqlite (DO), api, sync hub | C12 (0.3) |
| Deno | core, memory | best effort, not in CI |
| Postgres 16 and 17 | postgres, projection-postgres | CI service matrix |

## Decisions that bind it

- **DR-11** — 0.x semantics, changesets, npm provenance, supported runtimes, peer ranges as written in `release.md`. (`docs/decisions/README.md` DR-11 (decided 2026-12-11); `docs/architecture/release.md`)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

- A `RELEASING.md` (or a section of the root README) stating §2–3 as policy, not design.
- A CI step: if `git diff origin/main --name-only` includes `api/*.api.md` and no new `.changeset/*.md`, fail with a message naming the changed report. A label or an empty changeset (`changeset --empty`) lets a PR say "no release note needed".
- The pull-request template gains the changeset line if PR01 did not add it.

**Out (later todos; do not start them):**

Publishing (REL03, PR93); package names (REL02, owner).

## Done when

- A scratch PR changing a report without a changeset fails the check; adding one passes (show both).
- The policy document matches `release.md` §2–3 (no new decisions).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check (PR05): regenerate the reports and commit the diff
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`RELEASING.md` (new), `.github/workflows/ci.yml`, `scripts/changeset-check.ts` (or inline), `.github/pull_request_template.md`.

## Risks and defaults

- On `main` pushes (not PRs) the check must not run, or must compare with the previous commit.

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
