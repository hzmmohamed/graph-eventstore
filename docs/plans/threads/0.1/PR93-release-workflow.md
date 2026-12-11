# PR93: Release workflow with provenance and licence check

> **Owner actions this PR needs:** OA-2 (the npm names of `release.md` §4, including `create-graph-eventstore`, reserved from the owner's account; that is todo REL02) and OA-3 (npm trusted publishing for this repository, or a token). Check both before starting (`npm view <name>` for each name; the trusted-publisher setting is visible only to the owner). If either is missing, build and test everything in dry-run mode, open the PR, and end with `Needs you: OA-2/OA-3 …` naming what is missing. Do not ask for an npm token in chat; if a token is the chosen route, request it with T3's `request_secret` tool and store it with `gh secret set`.

**PR title:** `ci: release workflow with changesets, provenance and a licence check (REL03)`  
**Branch:** `pr/93-release-workflow`  
**Todos:** REL03  
**Depends on:** [PR11](PR11-release-policy.md), [PR90](PR90-publishable-packages.md)  
**Wave:** 24 · **Size:** M (1 d)  
**Unblocks:** nothing in 0.1

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

A release workflow publishes the packages from CI with changesets and npm provenance, and a licence check fails on a dependency with an incompatible licence.

## Context: what exists today

- PR11's release policy and changeset check; PR90's publishable packages. `docs/architecture/release.md` §2 (copied below).

### Builds on

- **PR11** (REL01): Release policy; changeset check wired to the API report.
- **PR90** (T47): Publishable packages (core, -postgres, -sqlite, -api, -testing, -alchemy, json-logic-effect).

## Todos covered

### REL03. Release workflow in CI with changesets, provenance and a licence check

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T47, REL01, REL02 · **detail** [`architecture/release.md`](../../../architecture/release.md) §2
- **Review round 2:** Also needs owner action OA-3 (trusted publishing).

**Detailed body:**

From `docs/architecture/release.md`, §1, §2 (copied; if the file has changed since, the file wins):

#### 1. Releases

| Milestone | Content (owner decision, `2026-12-review-round-1.md` item 3) | Packages published |
|---|---|---|
| **0.1** the case, on one machine | the store contract on memory, SQLite and Postgres; queries without materialisation; `Verify` with rules under merge; generated RPC, HTTP and MCP surfaces; docs with a side-by-side against Alchemy's domain package; one deploy target, a Cloudflare Worker serving the generated API over Neon Postgres, through Alchemy (round-2 decision 3; AWS is a later target) | `graph-eventstore` (core, the memory store, `Actor`), `-postgres`, `-sqlite`, `-api`, `-testing`, `-alchemy`, `json-logic-effect` |
| **0.2** sync and phones | the key-value store (rebuilt on the 0.1 contract); sync with a written, versioned protocol; admission, authoring classes and quarantine; registry skew; the actor value, the authentication port and a bearer-token adapter (DR-27); client atoms | `-kv`, `-sync`, `-auth-oidc`, `-atom` |
| **0.3** materialisation and serverless | fold caches, materialisation policies, projectors as queries, the drain, reactions, backups, one object-host path | `-projection`, `-projection-postgres`, `-projection-postgraphile`, `-projection-hosting`, `-do` |
| **0.4** identity, access and personal data | identity facts, credentials, devices and sign-in; relations, permissions and the policy (`Access`, exported by the core); personal fields and erasure; the Yielded adapter | `-identity`, `-auth-yielded` |
| later | placement, storage classes, blobs, domain modules, on evidence | as built |

**Before 0.1 there are no compatibility shims.** The library has no consumer it owes compatibility: RouteLab
keeps its own copy of the package until its migration milestone (round-2 decision 1). Todos that said "keep an
alias for one release" (T17, T20, T29, T43) drop the alias. Today's key-value store leaves the build in 0.1 and
today's sync and projector code stays unpublished until 0.2 and 0.3 replace it (DR-15).

**Where `Actor` and `Access` live** (finding R2A-20). Both are exported by the core package: `Actor` from 0.1 (a
service whose value the application declares until I02, DR-29), `Access`, `Relation` and `Permission` from 0.4.
`-identity` holds identity facts, credentials, devices and sign-in, and depends on the core, never the reverse.

**1.0** when the query API and the sync protocol have been stable for one minor release. RouteLab's migration
milestone starts once the APIs have settled, and its findings may still change 1.x.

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

## Decisions that bind it

- **DR-11** — 0.x semantics, changesets, npm provenance, supported runtimes, peer ranges as written in `release.md`. (`docs/decisions/README.md` DR-11 (decided 2026-12-11); `docs/architecture/release.md`)
- **DR-12** — MIT licence, copyright held by Hazem Fahmi personally; npm names reserved by the owner from their account (owner action OA-2). (`docs/decisions/README.md` DR-12 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`.github/workflows/release.yml` on `main`: `changesets/action` opening a version PR and publishing with `--provenance` through npm trusted publishing (OA-3); a licence check over production dependencies (a script over `pnpm licenses list --json` with an allow-list: MIT, ISC, BSD-2/3, Apache-2.0); a dry-run mode for the PR's own test.

**Out (later todos; do not start them):**

Publishing a release (the owner merges the version PR when ready).

## Done when

- The workflow runs in dry-run mode on the PR (no publish) and shows what would be published.
- The licence check passes and fails on a scratch dependency with a disallowed licence.
- If OA-2 and OA-3 are done, one `workflow_dispatch` dry run against npm confirms the trusted publisher is accepted (paste it); if not, say so in the status line.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check (PR05): regenerate the reports and commit the diff
- the import-cycle check (PR06)
- a changeset whenever an API report changed (the check from PR11 fails otherwise)

## Files likely touched

`.github/workflows/release.yml`, `scripts/licence-check.ts`, `.changeset/config.json` (packages public).

## Risks and defaults

- `effect-wide-event`'s licence (DR-31, 0.3) may fail the check: if it is not on the allow-list, list it as a known exception with a link to DR-31 rather than blocking.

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
