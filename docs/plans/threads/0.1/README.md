# Milestone 0.1: thread briefs

One file per pull request of milestone 0.1 (the "0.1 PR sequence" of [`../../2026-12-11-rebuild-plan.md`](../../2026-12-11-rebuild-plan.md)). Each file is the whole brief for one top-level agent thread: the goal, what exists today, the todos it covers with their bodies copied in, the decisions that bind it, scope, acceptance criteria and commands, files, risks with defaults, and the same working rules. A thread needs nothing but its file and the repository.

**112 PRs in 31 waves**, about 121 agent-days in total. Every 0.1 todo is covered by exactly one PR row (split todos by several rows, each naming its half) except **REL02**, which is owner action OA-2. Every owner decision the milestone needs was decided on 2026-12-11, and those of the API ergonomics batch on 2026-12-12; the owner actions still open are listed below.

**The API ergonomics batch (PR100–PR112)** was added on 2026-12-12 from the owner's decisions on [`docs/architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) (DR-65 to DR-73, [`docs/decisions/2026-12-api-ergonomics.md`](../../../decisions/2026-12-api-ergonomics.md)). PR100 (the type-cost benchmark repaired, AE01) comes first; PR98 and PR99 now wait for the batch's last PRs (PR111, PR112) so the guide and the template teach the shape that stays (DR-72). Every PR of the batch renames each public name everywhere in the same PR (packages, examples, the demo, the docs site, the API reports) and keeps the demo on GitHub Pages working. AE12–AE14 come after 0.1 and are todos in the plan, not PRs here.

## How to launch

1. Launch each PR as its own top-level thread in `~/work/oss/graph-eventstore`, with a prompt that names its file (for example: "Carry out `docs/plans/threads/0.1/PR03-kv-out-of-build.md`.") and states the merge rule for that run (the files deliberately say nothing about merging).
2. A PR may start as soon as **every PR it depends on has merged into `main`**. The waves below are the earliest round in which each PR can start; do not wait for a whole wave to finish. Launch all PRs of wave 1 at once, then, each time a PR merges, launch every PR whose dependencies are now all merged.
3. PRs of one wave run in parallel. Those touching the same store file (for example PR12, PR13 and PR17 on the Postgres store) will need a rebase on each other; the files tell threads to rebase before finishing.
4. Before launching, check the owner box at the top of a file: **PR93** needs OA-2 and OA-3 done; **PR97** asks the owner for OA-4's credentials itself through T3's `request_secret` tool. After **PR01** is green, the owner sets branch protection (OA-1).
5. Each thread ends with a status line, the PR URL, the head SHA and the state of its checks; its PR sets its own row of the progress table below. Parallel PRs edit neighbouring rows, so a PR opened earlier may conflict on that table after another merges: rebase it and keep both rows; that is the only conflict the table causes.

## Owner actions

| Id | What | Before |
|---|---|---|
| OA-1 | Branch protection on `main`: PRs only, required checks from PR01's CI, linear history | the first PR after PR01 |
| OA-2 (REL02) | Reserve the npm names of `release.md` §4, including `create-graph-eventstore` | PR93 |
| OA-3 | npm trusted publishing for this repository (or a token) | PR93 |
| OA-4 | Cloudflare account id and API token, Neon API key, given through PR97's secret prompt into GitHub secrets | PR97 |
| OA-5 | The plan merged to `main` | done |

## Waves

| Wave | PRs |
|---|---|
| 1 | [PR01](PR01-repo-readiness.md), [PR02](PR02-decision-notes.md) |
| 2 | [PR03](PR03-kv-out-of-build.md), [PR04](PR04-self-contained-tests.md), [PR05](PR05-api-report.md), [PR06](PR06-sync-ports.md), [PR07](PR07-chains-fixes.md), [PR08](PR08-registry-refusals-seal.md), [PR09](PR09-command-returns-ids.md), [PR10](PR10-type-cost-bench.md) |
| 3 | [PR11](PR11-release-policy.md), [PR12](PR12-pg-query-once.md), [PR13](PR13-pg-small-defects.md), [PR14](PR14-chains-api.md), [PR15](PR15-registry-domain-fingerprint.md), [PR16](PR16-event-id-vectors.md), [PR17](PR17-layout-version-migrations.md), [PR18](PR18-benchmarks.md), [PR19](PR19-conformance-harness.md), [PR20](PR20-request-context-actor.md), [PR21](PR21-error-catalogue.md), [PR22](PR22-docs-site.md) |
| 4 | [PR23](PR23-pg-event-cache-resolver.md), [PR24](PR24-conformance-cases.md), [PR25](PR25-registry-no-service.md), [PR26](PR26-domain-map-lint.md), [PR27](PR27-command-execution.md), [PR28](PR28-canonical-form-v1.md), [PR29](PR29-pg-per-table-names.md) |
| 5 | [PR30](PR30-guide-registry-by-domain.md), [PR31](PR31-pg-sync-table-opt-in.md), [PR32](PR32-sqlite-fixes.md), [PR33](PR33-filter-combinators.md), [PR34](PR34-identity-modes.md), [PR35](PR35-append-plan.md), [PR36](PR36-typed-command-registry.md), [PR37](PR37-history-generator-plan.md) |
| 6 | [PR38](PR38-missing-parents-refused.md), [PR39](PR39-requirement-renames.md), [PR40](PR40-pg-filter-compiler.md), [PR41](PR41-sqlite-filter-compiler.md), [PR42](PR42-query-fold-engine.md), [PR43](PR43-history-generator-realise.md) |
| 7 | [PR44](PR44-shared-replication.md), [PR45](PR45-json-logic-operators.md), [PR46](PR46-requirements-are-queries.md), [PR47](PR47-query-registry.md), [PR48](PR48-linear-extensions.md), [PR49](PR49-footprint.md) |
| 8 | [PR50](PR50-pending-chains.md), [PR51](PR51-predicate-semantics.md), [PR52](PR52-model-make-kit.md), [PR53](PR53-store-laws-1.md), [PR54](PR54-order-independence.md), [PR55](PR55-api-rpc-group.md) |
| 9 | [PR56](PR56-reader-writer-derived.md), [PR57](PR57-store-laws-2.md), [PR58](PR58-api-clients.md), [PR59](PR59-deployment-manifest.md) |
| 10 | [PR60](PR60-memory-store-strict.md), [PR61](PR61-http-openapi.md), [PR62](PR62-mcp-tools.md) |
| 11 | [PR63](PR63-sqlite-decodes.md), [PR64](PR64-command-explorer-1.md) |
| 12 | [PR65](PR65-positions-contract-memory.md), [PR66](PR66-command-explorer-2.md) |
| 13 | [PR67](PR67-positions-callers.md), [PR68](PR68-rules-1.md) |
| 14 | [PR69](PR69-positions-postgres.md), [PR70](PR70-read-your-writes.md), [PR71](PR71-rules-2.md) |
| 15 | [PR72](PR72-positions-sqlite.md), [PR73](PR73-replicas-1.md) |
| 16 | [PR74](PR74-store-laws-3.md), [PR75](PR75-store-core-capabilities.md), [PR76](PR76-rules-under-merge.md) |
| 17 | [PR77](PR77-store-read-shape.md) |
| 18 | [PR78](PR78-sync-ports-moved.md) |
| 19 | [PR79](PR79-plain-stored-event.md), [PR80](PR80-root-entry-core-only.md) |
| 20 | [PR81](PR81-ghosts-opt-in.md), [PR82](PR82-split-store-files.md) |
| 21 | [PR83](PR83-typed-store.md), [PR84](PR84-store-packages.md) |
| 22 | [PR85](PR85-leftover-sweep.md), [PR86](PR86-testing-package.md), [PR87](PR87-alchemy-skeleton.md), [PR100](PR100-type-bench-repaired.md) |
| 23 | [PR88](PR88-verify-model.md), [PR89](PR89-worker-postgres-layer.md), [PR90](PR90-publishable-packages.md), [PR101](PR101-registry-define.md), [PR103](PR103-fluent-filters.md) |
| 24 | [PR91](PR91-shrinking-stories.md), [PR92](PR92-serve-worker.md), [PR93](PR93-release-workflow.md), [PR102](PR102-registry-chain-removed.md), [PR104](PR104-query-requirement-make.md) |
| 25 | [PR94](PR94-rule-lock.md), [PR95](PR95-side-by-side.md), [PR105](PR105-command-definition.md), [PR110](PR110-vocabulary-renames.md) |
| 26 | [PR96](PR96-store-schema-gate.md), [PR106](PR106-command-chain-removed.md) |
| 27 | [PR97](PR97-deploy-smoke.md), [PR107](PR107-command-record.md), [PR108](PR108-model-from-lists.md), [PR109](PR109-commands-run-ids.md) |
| 28 | [PR111](PR111-entry-points.md) |
| 29 | [PR112](PR112-example-docs-rewrite.md) |
| 30 | [PR98](PR98-getting-started.md) |
| 31 | [PR99](PR99-create-template.md) |

## Critical path

31 PRs, about 39.5 agent-days end to end, not counting review and rebase waits:

PR01 → PR03 → PR19 → PR24 → PR35 → PR38 → PR44 → PR50 → PR56 → PR60 → PR63 → PR65 → PR67 → PR69 → PR72 → PR75 → PR77 → PR78 → PR79 → PR81 → PR83 → PR100 → PR103 → PR104 → PR105 → PR106 → PR109 → PR111 → PR112 → PR98 → PR99

**What remains from 2026-12-12** (PR01–PR92 and PR94–PR96 merged): PR100 → PR103 → PR104 → PR105 → PR106 → PR109 → PR111 → PR112 → PR98 → PR99, about 13.5 agent-days. **Ready now:** PR100 (and PR93 and PR97, which wait on owner actions). Off that path, PR101 → PR102 (the registry) and PR110 (renames) run beside PR103–PR105; PR107 and PR108 beside PR109. PR93 and PR97 run beside the whole batch; PR98 needs PR97 as well.

PR03 and PR04 tie at the second step (both ½ d, both before PR19). The store track (T18 → T19 → T20 → T21 → T24 → T27 → T28 → T29) is strictly sequential; everything off the path has slack, so keep the path's PRs moving first.

## PRs

| PR | File | Todos | Depends on | Wave | Size |
|---|---|---|---|---|---|
| PR01 | [PR01-repo-readiness.md](PR01-repo-readiness.md) | RD01 | — | 1 | M (1 d) |
| PR02 | [PR02-decision-notes.md](PR02-decision-notes.md) | Q01, PD01, L01 | — | 1 | S (½ d) |
| PR03 | [PR03-kv-out-of-build.md](PR03-kv-out-of-build.md) | KV00 | PR01 | 2 | S (½ d) |
| PR04 | [PR04-self-contained-tests.md](PR04-self-contained-tests.md) | T02 | PR01 | 2 | S (½ d) |
| PR05 | [PR05-api-report.md](PR05-api-report.md) | T49 | PR01 | 2 | S (½ d) |
| PR06 | [PR06-sync-ports.md](PR06-sync-ports.md) | T16 | PR01 | 2 | S (½ d) |
| PR07 | [PR07-chains-fixes.md](PR07-chains-fixes.md) | T10 (first half) | PR01 | 2 | M (1 d) |
| PR08 | [PR08-registry-refusals-seal.md](PR08-registry-refusals-seal.md) | T11 (first half) | PR01 | 2 | M (1 d) |
| PR09 | [PR09-command-returns-ids.md](PR09-command-returns-ids.md) | T32 | PR01 | 2 | M (1 d) |
| PR10 | [PR10-type-cost-bench.md](PR10-type-cost-bench.md) | T04, R05 | PR01 | 2 | M+ (1½ d) |
| PR11 | [PR11-release-policy.md](PR11-release-policy.md) | REL01 | PR05 | 3 | S (½ d) |
| PR12 | [PR12-pg-query-once.md](PR12-pg-query-once.md) | T05 | PR04 | 3 | S (½ d) |
| PR13 | [PR13-pg-small-defects.md](PR13-pg-small-defects.md) | T08 (first half) | PR04 | 3 | M (1 d) |
| PR14 | [PR14-chains-api.md](PR14-chains-api.md) | T10 (second half) | PR07 | 3 | S (½ d) |
| PR15 | [PR15-registry-domain-fingerprint.md](PR15-registry-domain-fingerprint.md) | T11 (second half) | PR08 | 3 | S (½ d) |
| PR16 | [PR16-event-id-vectors.md](PR16-event-id-vectors.md) | ID01 | PR04 | 3 | S (½ d) |
| PR17 | [PR17-layout-version-migrations.md](PR17-layout-version-migrations.md) | MG01 | PR04 | 3 | M (1 d) |
| PR18 | [PR18-benchmarks.md](PR18-benchmarks.md) | PF01 | PR04 | 3 | M (1 d) |
| PR19 | [PR19-conformance-harness.md](PR19-conformance-harness.md) | T03 (first half) | PR03, PR04 | 3 | M+ (1½ d) |
| PR20 | [PR20-request-context-actor.md](PR20-request-context-actor.md) | T33 | PR09 | 3 | M (1 d) |
| PR21 | [PR21-error-catalogue.md](PR21-error-catalogue.md) | ER01 | PR05 | 3 | S (½ d) |
| PR22 | [PR22-docs-site.md](PR22-docs-site.md) | DOC01 | PR05 | 3 | M (1 d) |
| PR23 | [PR23-pg-event-cache-resolver.md](PR23-pg-event-cache-resolver.md) | T08 (second half), E01 | PR13 | 4 | M (1 d) |
| PR24 | [PR24-conformance-cases.md](PR24-conformance-cases.md) | T03 (second half) | PR19 | 4 | M (1 d) |
| PR25 | [PR25-registry-no-service.md](PR25-registry-no-service.md) | T17 | PR15 | 4 | M (1 d) |
| PR26 | [PR26-domain-map-lint.md](PR26-domain-map-lint.md) | R01, R02 | PR15 | 4 | M (1 d) |
| PR27 | [PR27-command-execution.md](PR27-command-execution.md) | T34 | PR20 | 4 | M (1 d) |
| PR28 | [PR28-canonical-form-v1.md](PR28-canonical-form-v1.md) | ID02 | PR16 | 4 | M (1 d) |
| PR29 | [PR29-pg-per-table-names.md](PR29-pg-per-table-names.md) | T06 | PR17 | 4 | M (1 d) |
| PR30 | [PR30-guide-registry-by-domain.md](PR30-guide-registry-by-domain.md) | R03 | PR26 | 5 | S (½ d) |
| PR31 | [PR31-pg-sync-table-opt-in.md](PR31-pg-sync-table-opt-in.md) | T07 | PR17, PR29 | 5 | M (1 d) |
| PR32 | [PR32-sqlite-fixes.md](PR32-sqlite-fixes.md) | T09 | PR17, PR24 | 5 | M+ (1½ d) |
| PR33 | [PR33-filter-combinators.md](PR33-filter-combinators.md) | T22 | PR24 | 5 | M+ (1½ d) |
| PR34 | [PR34-identity-modes.md](PR34-identity-modes.md) | ID03 | PR08, PR15, PR28 | 5 | S (½ d) |
| PR35 | [PR35-append-plan.md](PR35-append-plan.md) | T18 (first half) | PR03, PR07, PR14, PR18, PR24, PR25 | 5 | L (2 d) |
| PR36 | [PR36-typed-command-registry.md](PR36-typed-command-registry.md) | T35 (first half), R04 | PR10, PR27 | 5 | M+ (1½ d) |
| PR37 | [PR37-history-generator-plan.md](PR37-history-generator-plan.md) | V01 (first half) | PR08, PR15, PR24 | 5 | M (1 d) |
| PR38 | [PR38-missing-parents-refused.md](PR38-missing-parents-refused.md) | T18 (second half) | PR35 | 6 | M (1 d) |
| PR39 | [PR39-requirement-renames.md](PR39-requirement-renames.md) | T35 (second half) | PR36 | 6 | S (½ d) |
| PR40 | [PR40-pg-filter-compiler.md](PR40-pg-filter-compiler.md) | T23 (Postgres half) | PR12, PR32, PR33 | 6 | M+ (1½ d) |
| PR41 | [PR41-sqlite-filter-compiler.md](PR41-sqlite-filter-compiler.md) | T23 (SQLite half) | PR12, PR17, PR32, PR33 | 6 | M+ (1½ d) |
| PR42 | [PR42-query-fold-engine.md](PR42-query-fold-engine.md) | Q02 | PR02, PR33 | 6 | M+ (1½ d) |
| PR43 | [PR43-history-generator-realise.md](PR43-history-generator-realise.md) | V01 (second half) | PR37 | 6 | M (1 d) |
| PR44 | [PR44-shared-replication.md](PR44-shared-replication.md) | T19 (first half) | PR06, PR38 | 7 | M+ (1½ d) |
| PR45 | [PR45-json-logic-operators.md](PR45-json-logic-operators.md) | T25 (first half) | PR40, PR41 | 7 | M (1 d) |
| PR46 | [PR46-requirements-are-queries.md](PR46-requirements-are-queries.md) | Q04 | PR39, PR42 | 7 | M (1 d) |
| PR47 | [PR47-query-registry.md](PR47-query-registry.md) | Q05 | PR36, PR39, PR42 | 7 | M (1 d) |
| PR48 | [PR48-linear-extensions.md](PR48-linear-extensions.md) | V02 | PR43 | 7 | M (1 d) |
| PR49 | [PR49-footprint.md](PR49-footprint.md) | P03 | PR36, PR39, PR43 | 7 | M (1 d) |
| PR50 | [PR50-pending-chains.md](PR50-pending-chains.md) | T19 (second half) | PR44 | 8 | M (1 d) |
| PR51 | [PR51-predicate-semantics.md](PR51-predicate-semantics.md) | T25 (second half) | PR45 | 8 | M (1 d) |
| PR52 | [PR52-model-make-kit.md](PR52-model-make-kit.md) | MD01 | PR36, PR39, PR47 | 8 | M (1 d) |
| PR53 | [PR53-store-laws-1.md](PR53-store-laws-1.md) | V03 (part 1) | PR38, PR48 | 8 | M (1 d) |
| PR54 | [PR54-order-independence.md](PR54-order-independence.md) | V04 | PR42, PR48 | 8 | M (1 d) |
| PR55 | [PR55-api-rpc-group.md](PR55-api-rpc-group.md) | U01 (first half) | PR21, PR36, PR39, PR47 | 8 | M+ (1½ d) |
| PR56 | [PR56-reader-writer-derived.md](PR56-reader-writer-derived.md) | T20 | PR50 | 9 | M (1 d) |
| PR57 | [PR57-store-laws-2.md](PR57-store-laws-2.md) | V03 (part 2) | PR40, PR41, PR53 | 9 | M (1 d) |
| PR58 | [PR58-api-clients.md](PR58-api-clients.md) | U01 (second half) | PR20, PR55 | 9 | M (1 d) |
| PR59 | [PR59-deployment-manifest.md](PR59-deployment-manifest.md) | L02 | PR02, PR17, PR29, PR52 | 9 | M (1 d) |
| PR60 | [PR60-memory-store-strict.md](PR60-memory-store-strict.md) | T21 | PR56 | 10 | M (1 d) |
| PR61 | [PR61-http-openapi.md](PR61-http-openapi.md) | U02 (first half) | PR21, PR58 | 10 | M (1 d) |
| PR62 | [PR62-mcp-tools.md](PR62-mcp-tools.md) | U02 (second half) | PR58 | 10 | M (1 d) |
| PR63 | [PR63-sqlite-decodes.md](PR63-sqlite-decodes.md) | T24 | PR32, PR60 | 11 | M (1 d) |
| PR64 | [PR64-command-explorer-1.md](PR64-command-explorer-1.md) | V05 (first half) | PR09, PR27, PR36, PR39, PR60 | 11 | M+ (1½ d) |
| PR65 | [PR65-positions-contract-memory.md](PR65-positions-contract-memory.md) | T27a (first half) | PR02, PR40, PR41, PR60, PR63 | 12 | M+ (1½ d) |
| PR66 | [PR66-command-explorer-2.md](PR66-command-explorer-2.md) | V05 (second half) | PR64 | 12 | M (1 d) |
| PR67 | [PR67-positions-callers.md](PR67-positions-callers.md) | T27a (second half) | PR65 | 13 | M (1 d) |
| PR68 | [PR68-rules-1.md](PR68-rules-1.md) | V06 (first half) | PR42, PR49, PR52, PR66 | 13 | M+ (1½ d) |
| PR69 | [PR69-positions-postgres.md](PR69-positions-postgres.md) | T27b | PR67 | 14 | M (1 d) |
| PR70 | [PR70-read-your-writes.md](PR70-read-your-writes.md) | Q03 | PR09, PR42, PR67 | 14 | S (½ d) |
| PR71 | [PR71-rules-2.md](PR71-rules-2.md) | V06 (second half) | PR68 | 14 | M (1 d) |
| PR72 | [PR72-positions-sqlite.md](PR72-positions-sqlite.md) | T27c | PR67, PR69 | 15 | M (1 d) |
| PR73 | [PR73-replicas-1.md](PR73-replicas-1.md) | V07 (first half) | PR50, PR71 | 15 | M+ (1½ d) |
| PR74 | [PR74-store-laws-3.md](PR74-store-laws-3.md) | V03 (part 3) | PR57, PR72 | 16 | M (1 d) |
| PR75 | [PR75-store-core-capabilities.md](PR75-store-core-capabilities.md) | T28 (part 1) | PR56, PR72 | 16 | L (2 d) |
| PR76 | [PR76-rules-under-merge.md](PR76-rules-under-merge.md) | V07 (second half) | PR73 | 16 | M (1 d) |
| PR77 | [PR77-store-read-shape.md](PR77-store-read-shape.md) | T28 (part 2) | PR75 | 17 | M+ (1½ d) |
| PR78 | [PR78-sync-ports-moved.md](PR78-sync-ports-moved.md) | T28 (part 3) | PR77 | 18 | M (1 d) |
| PR79 | [PR79-plain-stored-event.md](PR79-plain-stored-event.md) | T29 (first half) | PR78 | 19 | M+ (1½ d) |
| PR80 | [PR80-root-entry-core-only.md](PR80-root-entry-core-only.md) | T43 | PR06, PR25, PR78 | 19 | M (1 d) |
| PR81 | [PR81-ghosts-opt-in.md](PR81-ghosts-opt-in.md) | T29 (second half) | PR79 | 20 | M (1 d) |
| PR82 | [PR82-split-store-files.md](PR82-split-store-files.md) | T44a (first half) | PR40, PR41, PR78, PR80 | 20 | M (1 d) |
| PR83 | [PR83-typed-store.md](PR83-typed-store.md) | T30 | PR10, PR81 | 21 | L (2 d) |
| PR84 | [PR84-store-packages.md](PR84-store-packages.md) | T44a (second half) | PR80, PR82 | 21 | M+ (1½ d) |
| PR85 | [PR85-leftover-sweep.md](PR85-leftover-sweep.md) | T48a | PR84 | 22 | S (½ d) |
| PR86 | [PR86-testing-package.md](PR86-testing-package.md) | T46 | PR24, PR84 | 22 | M (1 d) |
| PR87 | [PR87-alchemy-skeleton.md](PR87-alchemy-skeleton.md) | L04 | PR02, PR84 | 22 | S (½ d) |
| PR88 | [PR88-verify-model.md](PR88-verify-model.md) | V08 (first half) | PR52, PR54, PR74, PR76, PR86 | 23 | M+ (1½ d) |
| PR89 | [PR89-worker-postgres-layer.md](PR89-worker-postgres-layer.md) | L05a | PR12, PR23, PR29, PR31, PR87 | 23 | M (1 d) |
| PR90 | [PR90-publishable-packages.md](PR90-publishable-packages.md) | T47 | PR51, PR58, PR84, PR86, PR87 | 23 | M (1 d) |
| PR91 | [PR91-shrinking-stories.md](PR91-shrinking-stories.md) | V08 (second half) | PR88 | 24 | M (1 d) |
| PR92 | [PR92-serve-worker.md](PR92-serve-worker.md) | L13 | PR20, PR61, PR62, PR89 | 24 | M (1 d) |
| PR93 | [PR93-release-workflow.md](PR93-release-workflow.md) | REL03 | PR11, PR90 | 24 | M (1 d) |
| PR94 | [PR94-rule-lock.md](PR94-rule-lock.md) | V09 | PR91 | 25 | S (½ d) |
| PR95 | [PR95-side-by-side.md](PR95-side-by-side.md) | DOC02 | PR61, PR62, PR91 | 25 | M+ (1½ d) |
| PR96 | [PR96-store-schema-gate.md](PR96-store-schema-gate.md) | L07 | PR26, PR59, PR87, PR94 | 26 | M+ (1½ d) |
| PR97 | [PR97-deploy-smoke.md](PR97-deploy-smoke.md) | DEP01 | PR92, PR96 | 27 | M (1 d) |
| PR100 | [PR100-type-bench-repaired.md](PR100-type-bench-repaired.md) | AE01 | PR10, PR83 | 22 | S (1 d) |
| PR101 | [PR101-registry-define.md](PR101-registry-define.md) | AE02 (first half) | PR100 | 23 | L (2 d) |
| PR103 | [PR103-fluent-filters.md](PR103-fluent-filters.md) | AE03 | PR100 | 23 | M+ (1½ d) |
| PR102 | [PR102-registry-chain-removed.md](PR102-registry-chain-removed.md) | AE02 (second half) | PR101 | 24 | M+ (1½ d) |
| PR104 | [PR104-query-requirement-make.md](PR104-query-requirement-make.md) | AE04 | PR103 | 24 | M+ (1½ d) |
| PR105 | [PR105-command-definition.md](PR105-command-definition.md) | AE05 (first half) | PR104 | 25 | L (2 d) |
| PR110 | [PR110-vocabulary-renames.md](PR110-vocabulary-renames.md) | AE09 | PR102 | 25 | M (1 d) |
| PR106 | [PR106-command-chain-removed.md](PR106-command-chain-removed.md) | AE05 (second half) | PR102, PR105 | 26 | M+ (1½ d) |
| PR107 | [PR107-command-record.md](PR107-command-record.md) | AE06 | PR106 | 27 | M (1 d) |
| PR108 | [PR108-model-from-lists.md](PR108-model-from-lists.md) | AE07 | PR106 | 27 | M (1 d) |
| PR109 | [PR109-commands-run-ids.md](PR109-commands-run-ids.md) | AE08 | PR106 | 27 | M+ (1½ d) |
| PR111 | [PR111-entry-points.md](PR111-entry-points.md) | AE10 | PR107, PR108, PR109, PR110 | 28 | M+ (1½ d) |
| PR112 | [PR112-example-docs-rewrite.md](PR112-example-docs-rewrite.md) | AE11 | PR111 | 29 | M (1 d) |
| PR98 | [PR98-getting-started.md](PR98-getting-started.md) | DOC03 (first half) | PR22, PR61, PR90, PR91, PR97, PR111, PR112 | 30 | M (1 d) |
| PR99 | [PR99-create-template.md](PR99-create-template.md) | DOC03 (second half) | PR90, PR98, PR112 | 31 | M (1 d) |

## Progress

Status is one of `not started`, `in progress`, `PR open`, `merged`. Each thread sets its own row to `merged` with its PR link and thread in its own PR, so the row reaches `main` exactly when it becomes true. A launcher that wants `in progress` or `PR open` visible on `main` sets them in a small docs commit; otherwise they live in the thread list and on GitHub.

| PR | Status | PR link | Thread |
|---|---|---|---|
| PR01 | merged | [#15](https://github.com/hzmmohamed/graph-eventstore/pull/15) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR02 | merged | [#14](https://github.com/hzmmohamed/graph-eventstore/pull/14) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR03 | merged | [#17](https://github.com/hzmmohamed/graph-eventstore/pull/17) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR04 | merged | [#18](https://github.com/hzmmohamed/graph-eventstore/pull/18) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR05 | merged | [#16](https://github.com/hzmmohamed/graph-eventstore/pull/16) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR06 | merged | [#19](https://github.com/hzmmohamed/graph-eventstore/pull/19) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR07 | merged | [#20](https://github.com/hzmmohamed/graph-eventstore/pull/20) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR08 | merged | [#21](https://github.com/hzmmohamed/graph-eventstore/pull/21) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR09 | merged | [#30](https://github.com/hzmmohamed/graph-eventstore/pull/30) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR10 | merged | [#23](https://github.com/hzmmohamed/graph-eventstore/pull/23) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR11 | merged | [#74](https://github.com/hzmmohamed/graph-eventstore/pull/74) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR12 | merged | [#28](https://github.com/hzmmohamed/graph-eventstore/pull/28) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR13 | merged | [#54](https://github.com/hzmmohamed/graph-eventstore/pull/54) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR14 | merged | [#26](https://github.com/hzmmohamed/graph-eventstore/pull/26) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR15 | merged | [#27](https://github.com/hzmmohamed/graph-eventstore/pull/27) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR16 | merged | [#65](https://github.com/hzmmohamed/graph-eventstore/pull/65) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR17 | merged | [#24](https://github.com/hzmmohamed/graph-eventstore/pull/24) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR18 | merged | [#29](https://github.com/hzmmohamed/graph-eventstore/pull/29) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR19 | merged | [#22](https://github.com/hzmmohamed/graph-eventstore/pull/22) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR20 | merged | [#35](https://github.com/hzmmohamed/graph-eventstore/pull/35) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR21 | merged | [#47](https://github.com/hzmmohamed/graph-eventstore/pull/47) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR22 | merged | [#67](https://github.com/hzmmohamed/graph-eventstore/pull/67) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR23 | merged | [#59](https://github.com/hzmmohamed/graph-eventstore/pull/59) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR24 | merged | [#25](https://github.com/hzmmohamed/graph-eventstore/pull/25) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR25 | merged | [#33](https://github.com/hzmmohamed/graph-eventstore/pull/33) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR26 | merged | [#58](https://github.com/hzmmohamed/graph-eventstore/pull/58) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR27 | merged | [#39](https://github.com/hzmmohamed/graph-eventstore/pull/39) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR28 | merged | [#70](https://github.com/hzmmohamed/graph-eventstore/pull/70) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR29 | merged | [#53](https://github.com/hzmmohamed/graph-eventstore/pull/53) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR30 | merged | [#80](https://github.com/hzmmohamed/graph-eventstore/pull/80) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR31 | merged | [#60](https://github.com/hzmmohamed/graph-eventstore/pull/60) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR32 | merged | [#31](https://github.com/hzmmohamed/graph-eventstore/pull/31) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR33 | merged | [#32](https://github.com/hzmmohamed/graph-eventstore/pull/32) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR34 | merged | [#78](https://github.com/hzmmohamed/graph-eventstore/pull/78) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR35 | merged | [#36](https://github.com/hzmmohamed/graph-eventstore/pull/36) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR36 | merged | [#41](https://github.com/hzmmohamed/graph-eventstore/pull/41) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR37 | merged | [#34](https://github.com/hzmmohamed/graph-eventstore/pull/34) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR38 | merged | [#49](https://github.com/hzmmohamed/graph-eventstore/pull/49) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR39 | merged | [#43](https://github.com/hzmmohamed/graph-eventstore/pull/43) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR40 | merged | [#40](https://github.com/hzmmohamed/graph-eventstore/pull/40) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR41 | merged | [#42](https://github.com/hzmmohamed/graph-eventstore/pull/42) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR42 | merged | [#44](https://github.com/hzmmohamed/graph-eventstore/pull/44) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR43 | merged | [#37](https://github.com/hzmmohamed/graph-eventstore/pull/37) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR44 | merged | [#61](https://github.com/hzmmohamed/graph-eventstore/pull/61) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR45 | merged | [#57](https://github.com/hzmmohamed/graph-eventstore/pull/57) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR46 | merged | [#76](https://github.com/hzmmohamed/graph-eventstore/pull/76) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR47 | merged | [#46](https://github.com/hzmmohamed/graph-eventstore/pull/46) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR48 | merged | [#38](https://github.com/hzmmohamed/graph-eventstore/pull/38) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR49 | merged | [#45](https://github.com/hzmmohamed/graph-eventstore/pull/45) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR50 | merged | [#64](https://github.com/hzmmohamed/graph-eventstore/pull/64) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR51 | merged | [#66](https://github.com/hzmmohamed/graph-eventstore/pull/66) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR52 | merged | [#48](https://github.com/hzmmohamed/graph-eventstore/pull/48) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR53 | merged | [#63](https://github.com/hzmmohamed/graph-eventstore/pull/63) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR54 | merged | [#51](https://github.com/hzmmohamed/graph-eventstore/pull/51) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR55 | merged | [#50](https://github.com/hzmmohamed/graph-eventstore/pull/50) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR56 | merged | [#68](https://github.com/hzmmohamed/graph-eventstore/pull/68) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR57 | merged | [#81](https://github.com/hzmmohamed/graph-eventstore/pull/81) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR58 | merged | [#52](https://github.com/hzmmohamed/graph-eventstore/pull/52) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR59 | merged | [#62](https://github.com/hzmmohamed/graph-eventstore/pull/62) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR60 | merged | [#69](https://github.com/hzmmohamed/graph-eventstore/pull/69) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR61 | merged | [#55](https://github.com/hzmmohamed/graph-eventstore/pull/55) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR62 | merged | [#56](https://github.com/hzmmohamed/graph-eventstore/pull/56) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR63 | merged | [#71](https://github.com/hzmmohamed/graph-eventstore/pull/71) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR64 | merged | [#72](https://github.com/hzmmohamed/graph-eventstore/pull/72) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR65 | merged | [#84](https://github.com/hzmmohamed/graph-eventstore/pull/84) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR66 | merged | [#75](https://github.com/hzmmohamed/graph-eventstore/pull/75) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR67 | merged | [#85](https://github.com/hzmmohamed/graph-eventstore/pull/85) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR68 | merged | [#77](https://github.com/hzmmohamed/graph-eventstore/pull/77) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR69 | merged | [#87](https://github.com/hzmmohamed/graph-eventstore/pull/87) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR70 | merged | [#86](https://github.com/hzmmohamed/graph-eventstore/pull/86) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR71 | merged | [#79](https://github.com/hzmmohamed/graph-eventstore/pull/79) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR72 | merged | [#88](https://github.com/hzmmohamed/graph-eventstore/pull/88) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR73 | merged | [#82](https://github.com/hzmmohamed/graph-eventstore/pull/82) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR74 | merged | [#89](https://github.com/hzmmohamed/graph-eventstore/pull/89) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR75 | merged | [#90](https://github.com/hzmmohamed/graph-eventstore/pull/90) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR76 | merged | [#83](https://github.com/hzmmohamed/graph-eventstore/pull/83) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR77 | merged | [#91](https://github.com/hzmmohamed/graph-eventstore/pull/91) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR78 | merged | [#92](https://github.com/hzmmohamed/graph-eventstore/pull/92) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR79 | merged | [#94](https://github.com/hzmmohamed/graph-eventstore/pull/94) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR80 | merged | [#93](https://github.com/hzmmohamed/graph-eventstore/pull/93) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR81 | merged | [#95](https://github.com/hzmmohamed/graph-eventstore/pull/95) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR82 | merged | [#96](https://github.com/hzmmohamed/graph-eventstore/pull/96) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR83 | merged | [#97](https://github.com/hzmmohamed/graph-eventstore/pull/97) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR84 | merged | [#98](https://github.com/hzmmohamed/graph-eventstore/pull/98) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR85 | merged | [#101](https://github.com/hzmmohamed/graph-eventstore/pull/101) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR86 | merged | [#102](https://github.com/hzmmohamed/graph-eventstore/pull/102) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR87 | merged | [#100](https://github.com/hzmmohamed/graph-eventstore/pull/100) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR88 | merged | [#103](https://github.com/hzmmohamed/graph-eventstore/pull/103) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR89 | merged | [#104](https://github.com/hzmmohamed/graph-eventstore/pull/104) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR90 | merged | [#106](https://github.com/hzmmohamed/graph-eventstore/pull/106) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR91 | merged | [#105](https://github.com/hzmmohamed/graph-eventstore/pull/105) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR92 | merged | [#111](https://github.com/hzmmohamed/graph-eventstore/pull/111) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR93 | not started | | |
| PR94 | merged | [#107](https://github.com/hzmmohamed/graph-eventstore/pull/107) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR95 | merged | [#108](https://github.com/hzmmohamed/graph-eventstore/pull/108) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR96 | merged | [#110](https://github.com/hzmmohamed/graph-eventstore/pull/110) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR97 | not started | | |
| PR98 | not started | | |
| PR99 | not started | | |
| PR100 | merged | [#119](https://github.com/hzmmohamed/graph-eventstore/pull/119) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR101 | merged | [#120](https://github.com/hzmmohamed/graph-eventstore/pull/120) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR102 | merged | [#123](https://github.com/hzmmohamed/graph-eventstore/pull/123) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR103 | merged | [#121](https://github.com/hzmmohamed/graph-eventstore/pull/121) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR104 | merged | [#122](https://github.com/hzmmohamed/graph-eventstore/pull/122) | delegated by T3 thread 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR105 | not started | | |
| PR106 | not started | | |
| PR107 | not started | | |
| PR108 | not started | | |
| PR109 | not started | | |
| PR110 | not started | | |
| PR111 | not started | | |
| PR112 | not started | | |
