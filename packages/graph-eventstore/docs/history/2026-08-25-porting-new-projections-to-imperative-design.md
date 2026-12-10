> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-25-porting-new-projections-to-imperative-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Porting new projections back to the imperative RelationalProjector

**Date:** 2026-08-25
**Status:** done — executed at the time; pg_trickle later re-merged in (2026-08-31)

## Context

The full migration to pg_trickle is **deferred**. The pg_trickle projections
will **not be deployed** for now. The projection work developed this session
(the new traffic-count counting model + the onboard stop heatmap) and one fix
(the ProjectMemberships split) must therefore run on the **imperative
`RelationalProjector`** API in the already-live `apps/projectors-runner`.

This is **not a rollback**: the 13 existing pg_trickle projections that have
imperative twins are untouched — their twins already run. We port only the
*new* work + the one fix.

**Hard constraint:** the FE GraphQL queries stay **byte-identical**. The
imperative projectors must reproduce the exact GraphQL type / column / relation
names the FE already queries. Schema *names* may change (gql-api introspects
whatever schema the projector owns).

## Scope

Three deliverables:

1. **`TrafficCountPlanningProjector`** (rewrite the dead segment-model
   projector) — ONE imperative projector, ONE schema (`traffic_count_planning`),
   consolidating the four counting pg_trickle projections
   (CountingLocations, CountingSchemes, CountingSchemeAssignments,
   CountingSurveys) into one table set.
2. **`StopHeatmapProjector`** — new imperative projector, schema `stop_heatmap`,
   onboard-stop density grid + Martin MVT tile function.
3. **`ProjectMembershipsProjector` split** — port the members/invitations
   two-table split to the imperative twin.

## The core translation: declarative → incremental

pg_trickle golds are **declarative** — a gold is a SQL query over event silvers
plus cross-gold joins; cross-entity context comes from joins. Imperative
projectors are **incremental** — each event fires a handler doing
INSERT/UPDATE/DELETE, and cross-entity context comes from **backlink-walking**
(`event.backlinks.x.narrow(...).fetch`).

Every declarative construct maps to an imperative one:

| pg_trickle (declarative) | imperative (incremental) |
|---|---|
| `DISTINCT ON` latest-writer | UPSERT with an `occurred_at` guard (only overwrite if newer) |
| `LEFT JOIN removals … WHERE IS NULL` | removal handler sets `removed_at` / DELETEs |
| `UNION ALL` of N event types | N separate `.handle()` blocks, each INSERTs with its literal discriminator |
| cross-gold JOIN for context (e.g. assignment→scheme→project) | backlink-walk in the handler |
| array explosion (`jsonb_array_elements`) | DELETE-then-INSERT loop over the payload array |
| `GROUP BY ST_SnapToGrid` aggregate | per-event `UPSERT … density = density + 1` on the snapped cell |

## Deliverable 1 — TrafficCountPlanningProjector

One projector, schema `traffic_count_planning`. Tables reproduce the 4
projections' golds and their exact GraphQL relation names (`assignments`,
`schemeSlots`, `locationFlows`, `trafficCountSurveys`, `postStaffing`,
`categories`). Since everything is now one schema, the FE's cross-schema FK
relations become same-schema relations (easier for Postgraphile), but the
GraphQL field names are preserved.

### Tables

| Table | Source events | Context resolution / notes |
|---|---|---|
| `locations` | LocationCreated / PresetAssigned / Removed | `project_id` from `projectCreation` backlink; preset latest-writer; Removed → DELETE (cascade flows) |
| `location_flows` | 3× `*FlowRequired` + 3× `*FlowRequirementDropped` | `location_id` from `countingLocationCreation`; `kind` literal per handler; Dropped → DELETE by requirement id; `geometry` GEOMETRY(LineString,4326) |
| `categories` | CategoryCreated / MetadataUpdated / Retired | latest-writer description/icon; Retired → DELETE |
| `schemes` | SchemeCreated / Revised / Archived | latest-writer name/tolerance; Archived → DELETE |
| `scheme_slots` | SchemeCreated / Revised (slots array) | DELETE-then-INSERT slot rows on the effective (latest slots-bearing) event |
| `scheme_slot_categories` | same | explode `slot.categoryIds` |
| `assignments` | AssignedToLocation / DayGroupSet / Removed | `project_id` via `scheme` backlink walk; day_group latest-writer; Removed → DELETE |
| `surveys` (GraphQL `trafficCountSurvey`) | SurveyScheduled / Cancelled | Cancelled → DELETE |
| `posts` (GraphQL `trafficCountPost`) | PostDefined / PostRemoved | Removed → DELETE |
| `post_staffing` | FRAssignedToPost | latest-writer per (survey, post) UPSERT; FR → authSystemId via designation→user walk |

### Notable handlers

- **location_flows**: one `.handle()` per requirement event (OVERTURE_UNI /
  OVERTURE_BI / MANUAL) INSERTing with the fixed `kind`; three `*Dropped`
  handlers DELETE by the requirement's own id.
- **scheme_slots**: SchemeCreated/Revised carrying `slots` → DELETE all slots
  for the scheme, then loop the array INSERTing one row per element (index =
  ordinal). A Revised *omitting* slots leaves them untouched.
- **assignments.project_id**: `event.backlinks.scheme.fetch →
  .backlinks.projectCreation.id`.
- **post_staffing**: UPSERT keyed (survey, post) guarded by `occurred_at` (newer
  wins — reassignment); FR resolved by
  `fieldResearcherDesignation → userAccountCreation → authSystemId`
  (the auth.user FK target, never the event id — see
  feedback_auth_user_fk_authsystemid).

### Smart-tag relations (GraphQL parity)

Same-schema `@foreignKey` + `@fieldName`/`@foreignFieldName` reproducing the FE
relations: `assignment → scheme` (schemeSlots reachable),
`assignment → location` (locationFlows), `assignment → trafficCountSurveys`,
`survey/post → staffing`, `scheme_slot_categories → category`. `@primaryKey` on
every table (composite where the pg_trickle gold used one).

## Deliverable 2 — StopHeatmapProjector

New projector, schema `stop_heatmap`.

- **`stop_density_cells`**: `id` (`project_id:snapLon:snapLat`), `project_id`,
  `grid_cell GEOMETRY(Point,4326)`, `density int`. GIST index on grid_cell.
- **Handler**: on `VehicleStoppedEnRoute`, snap location to grid (`ST_SnapToGrid
  0.001`), resolve `project_id` by the same backlink walk OnboardODAnalytics
  uses (stop → … → survey → project), and
  `UPSERT … SET density = density + 1` on the (project, cell) row. All recorded
  stops count (any validation status) — no decrement handler.
- **MVT tile function** in `.setup()` (imperative equivalent of `.rawSql`):
  `CREATE FUNCTION stop_density(z,x,y,query_params) RETURNS bytea` with
  `ST_AsMVT` + TileJSON `COMMENT`, copied from the NetworkModel terminals/stops
  functions.

## Deliverable 3 — ProjectMembershipsProjector split

Split the conflated `project_memberships` table into two:

- **`project_memberships`** — account-backed members. PK `(project_id,
  invitee_id)`, `invitee_id` NOT NULL, `removed_at` timestamp (drop the status
  enum). Designation UPSERTs (clears `removed_at`); removal resolves the union
  backlink (designation|plan) → (project, user) key and sets `removed_at`.
- **`project_invitations`** — planned email-only FRs. PK `(project_id, email)`,
  `email` NOT NULL, `removed_at`, `matched_user_id`/`has_account`.
  Bidirectional email match: `FieldResearcherPlannedOnProject` looks up an
  existing account by email; `UserAccountCreated` back-fills matching
  invitations (imperative has no declarative LEFT JOIN — two handlers keep it
  current).

## gql-api + Martin wiring

- **gql-api schema list** (`apps/gql-api/index.ts`): remove the four undeployed
  pg_trickle schemas (`traffic_count_locations/schemes/scheme_assignments/
  surveys`); add `traffic_count_planning` + `stop_heatmap`. ProjectMemberships
  schema name unchanged.
- **martin-config.yml** `functions.from_schemas`: add `stop_heatmap` (already
  present for the pg_trickle version — verify) for the heatmap MVT. Counting
  location geometry stays GeoJSON-over-Postgraphile (matches current FE), no
  tile function needed there.
- Regenerate `schema.graphql` by restarting the gql-api dev server (never
  `export-schema` — see reference_gqlapi_schema_regen), then FE codegen; verify
  every counting/heatmap/membership FE query resolves.

## Verification

Build `projectors-runner`; run against the event store; confirm each FE query
returns. No projector unit-test suite (repo convention: build, user verifies —
feedback_build_dont_verify).

## Out of scope

- Deploying pg_trickle (deferred).
- The 13 existing imperative twins (untouched).
- Requirements materialization / conflict detection (already deferred in the
  counting model design).
