> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-11-read-model-portability.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Read-model portability: what could leave Postgres + pg_trickle

**Status:** research report, 2026-10-11. Read-only survey of the code and the local dev database. Nothing is decided. Feeds roadmap W2 (query registry), W4 (scoped projections), W7 (deployment profiles) in `docs/architecture/roadmap.md`, and the Cloudflare discussion in `2026-10-11-deploy-targets-cloudflare-aws-alchemy.md`.

**Question.** For each read model: could it run as (level 1) a TypeScript incremental fold writing to plain managed Postgres (RDS/Aurora/Neon: PostGIS yes, pg_trickle no), or (level 2) a fold kept inside a per-shard SQLite database (Durable Object / libSQL), with cross-project analytics exported to R2/Parquet and queried by DuckDB?

## Lead

31 read models are live: 15 enabled imperative projectors and 16 deployed pg_trickle projections. A 16th imperative projector (`stop_heatmap`) is compiled but disabled, because the pg_trickle projection owns that schema (`apps/projectors-runner/src/index.ts:137-166`).

| Measure | Count | Which |
|---|---|---|
| Per-event incremental (LWW / append / counter) | **18** | most imperative projectors, plus users_devices, location_history, field_usage, network_confidence, network_history, stop_heatmap |
| Bounded recompute of a key on change | **12** | stop_sequences (direction), coverage_targets (project/module/day/direction), dispatch (target refresh), onboard/frequency surveys (survey), headway (direction/pattern), onboard OD (direction/pattern + network calibration), dispatch_warnings (FR-day-project), sampling_target_progress (project-route blocks), counting_results (window), field_ops (FR episode), admin_areas (entity × geo load) |
| Whole-scope recompute | **1** | platform_stats (platform-wide FULL golds) |
| Project-cone local | **11** | read only events in one project's cone plus its ancestors |
| Need the **network-model cone** | **13** | the network model is shared by every project that surveys it, so it is *not* in any one project's cone |
| Need **GPS pings** (user cone, no project backlink) | **4** | onboard_surveys, frequency_surveys, location_history, field_ops |
| Truly global | **3** | users_devices, platform_stats, admin_areas (global Overture reference polygons) |
| **Real PostGIS dependency** | **5** | network_model (MVT tiles), stop_heatmap (MVT tiles), stop_sequences (geography linear referencing), admin_areas and platform_stats (point-in-polygon / union over Overture) |
| Light geometry (haversine/centroid/length; turf-replaceable) | 4 | onboard_surveys, onboard_od_analytics, dispatch_warnings, field_ops |
| PostGIS conversion only, or none | 22 | |

**Headlines**

- **Level 1 (managed PG + TS folds).** All 31 fit. The 15 imperative projectors already *are* TS folds. Managed Postgres keeps PostGIS, LISTEN/NOTIFY and advisory locks; it loses only pg_trickle. The pg_trickle ones need rewriting as TS folds:
  - 9 are easy.
  - 4 have TS reference math already: headway, onboard OD, sampling-target progress through `coverage-solver`, and dispatch_warnings through `@routelab/dispatch-feasibility`.
  - 2 are best left as scheduled SQL recomputes on PostGIS: admin_areas and platform_stats.
- **Level 2 (per-shard SQLite).** **22 of 31 port cleanly**, once the shard is the *network-model cone* rather than the project cone. Two of the 22 (onboard_surveys, frequency_surveys) also need GPS pings placed in the shard.
  - **7 are partial:**
    - Tiles to replace: network_model, stop_heatmap.
    - Geometry to port to turf: stop_sequences.
    - `pg_trgm` to replace: identification_processing.
    - Ping-bound: location_history, field_ops.
    - Overture polygons: admin_areas.
  - **2 are global:** users_devices and platform_stats.
- **The shard unit is the network model.** `NetworkSurveyProjectCreated` backlinks `networkModelCreation`, and terminals, routes, stop areas, schematic maps and transit patterns hang off `NetworkModelCreated`. A project's cone plus its ancestors does not contain its network. Traffic-count and census projects have no network model; for them the project cone is the shard.
- **GPS pings have no project backlink.** `UserLocationCaptured` backlinks only `userLogin` (`packages/events/src/events.ts:3509`). Any project shard that needs traces has to *choose* which pings belong to it (see §4).
- **Operational finding (local).** `pgtrickle.pgt_refresh_history` is **837 MB, 1.03 M rows in 12 days** (2026-09-29 → 2026-10-11), about 70 MB/day, against 4 MB of events. That is 77% of the 1.09 GB dev database. Its growth is driven by the number of stream tables × their schedules, not by data volume, so production probably grows at a similar rate. I found no retention setting in the repo (**unverified**).

## 1. Shard boundary: project cone vs network-model cone

Measured locally, by `flat_ids ? <creation id>`:

| Cone | Events | Bytes (row) |
|---|---|---|
| Org `bciqg4ef…` | 384 | 0.95 MB |
| Network model `bciqcskf…` (contains project `bciqcdqq…`) | 380 | 0.94 MB |
| Project `bciqcdqq…` | 320 | 0.83 MB |
| Not in any project cone | 2,457 | 1.75 MB (2,341 of them `UserLocationCaptured`) |

The 60 events in the network cone but outside the project are the network itself:
- terminals, routes, stop areas and stop locations, operators, vehicle types;
- 21 `SchematicMapDraftSaved`;
- the transit pattern;
- the `NetworkSurveyProjectCreated` events.

**Option A — shard = project cone + ancestors (the roadmap's wording).**
- Serves directly (11): questionnaire, traffic_count_planning, coverage_targets, identification_observations, onboard_survey_validations, frequency_survey_validations, survey_forms, project_memberships (email lookup aside), counting_results, field_usage (per-project rows), stop_heatmap.
- Everything that names a route, terminal or stop area needs the network-model cone copied into every project shard of that network, and kept in sync.
- That copying is safe, because ids are content-addressed (roadmap decision 2026-10-10). But it costs N copies, and a network act would fan out to N shards.
- Pooled analytics (headway per direction, OD per direction, network confidence) then need a cross-shard merge, because surveys from *several* projects feed one network's estimates. HeadwayAnalytics and OnboardOD key on `(route_id, towards_terminal_id, pattern_id)`, not on the project.

**Option B — shard = network-model cone (with its projects); TC/census projects shard by project cone.**
- Serves everything Option A serves.
- Adds 13 more: network_model, dispatch, transit_patterns, stop_sequences, identification_processing, display_aliases (alias scopes are network-model or project ancestors, `display-aliases/scopes.ts`), schematic_maps, dispatch_warnings, headway_analytics, onboard_od_analytics, sampling_target_progress, network_confidence, network_history.
- Costs:
  - The shard grows with every project on the network.
  - Authorization must still filter by project inside the shard.
  - Archiving a project means snapshotting its network into the shard (NetworkModelProjector already does this, `snapshotRoutes`).
- **Recommended.** It matches how the domain shares the network ("Patterns belong to the NETWORK MODEL — shared across all projects observing that network", `TransitPatternsProjector.ts`). It also matches DisplayAliases' scope rule.

Either way, these stay global: the user/device dimension (users_devices, `project_memberships.accounts` email back-fill), the `network_model.projects` registry listing, `questionnaire.org_schema_presets` (public presets cross orgs), and platform_stats.

## 2. The table

Legend:
- **Scope:** P = project cone; N = network-model cone; U = needs user GPS pings; G = global.
- **Incr.:** E = per-event; B = bounded recompute (key named); W = whole scope.
- **PostGIS:** — none; conv = conversion only (`ST_GeomFromGeoJSON`, `ST_MakePoint`, `ST_SetSRID`, `ST_MakeLine` for storage); light = haversine/centroid/length that turf replaces; **real** = tiles, linear referencing, point-in-polygon.
- **L1** = fits managed PG + TS fold; **L2** = fits per-shard SQLite with the fold in-shard (assuming Option B).
- **Size:** local dev rows / total relation size (the dev DB is tiny; see §5).

Imperative projectors are labelled "imp" in the Kind column; pg_trickle projections are labelled "trickle". Imperative projectors all use `ON CONFLICT`, PostGraphile smart tags (`@foreignKey`, `@omit`, `@name`), per-schema `search_path`, a `projection_checkpoints` epoch fence, a session advisory-lock lease (`ProjectorLease.ts`), and LISTEN/NOTIFY wake-ups through the event store. Those common features are not repeated per row.

| Read model | Kind | Scope | Incr. | PostGIS | Other PG features | RYW / analytics | Size (local) | L1 | L2 | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| network_model | imp | N (+ global `projects` registry) | E; B on project archive (bulk snapshot copy) | **real**: `ST_AsMVT`, `ST_AsMVTGeom`, `ST_TileEnvelope`, `ST_Transform(…,3857)`, `ST_CurveToLine`, geography GiST; conv `ST_GeomFromGeoJSON`, `ST_Multi` | 13 views, `DISTINCT ON`, `CROSS JOIN LATERAL`, MVT tile functions served by Martin | RYW (first consistency schema) | 41 rows / 1.0 MB | yes | partial: tables yes, tiles no | Tile functions `project_snapshot_{stops,terminals,routes,route_directions}` need replacing (§3) |
| dispatch | imp | N (schedulings P; terminal/route replicas N) | B: `refreshTargets` re-derives rows by scheduling/route/terminal | conv/light: `ST_Centroid` once per terminal | `UPDATE … FROM` with a CTE, LATERAL, jsonb | RYW (critical) | 34 / 344 kB | yes | yes | Compute the centroid in JS |
| transit_patterns | imp | N | E (LWW) | — | `day_of_week[]` enum array | analytics officially; used in 12 dashboard files | 2 / 128 kB | yes | yes | Imperative only to avoid IMMEDIATE IVM triggers on `public.events` |
| questionnaire | imp | P (org presets: G) | E; replaces each zone's quota rows as a block | conv + GiST on zones | jsonb XLSForm, `text[]` | RYW | 1 / 312 kB | yes | yes | Public presets are cross-org |
| project_memberships | imp | P (+ G `accounts` email replica) | E | — | `@foreignKey` → `auth.user` (FDW) | RYW (critical) | 51 / 240 kB | yes | yes, except email back-fill | `UserAccountCreated` back-fills invitations across every project |
| stop_sequences | imp | N | B per direction `(route_id, towards_terminal_id)`; dirty set, 5 s debounce, `recompute_stop_sequences` | **real**: `ST_DWithin`(geography, 20 m), `ST_LineLocatePoint`, `ST_LineInterpolatePoint`, `ST_ClosestPoint`, `ST_Intersection`, `ST_Intersects`, `ST_DumpPoints`, `ST_Distance`/`ST_Length` geography, `ST_MakeValid` | `WITH RECURSIVE` absorption walk, `DISTINCT ON`, `ROW_NUMBER`, plpgsql, `unnest(a,b)` | RYW (background priority) | 13 / 584 kB | yes | partial: needs a turf port | The hardest geometry |
| traffic_count_planning | imp | P (TC project) | E | conv + GiST | jsonb columns, `DISTINCT ON` | RYW | 1 / 352 kB | yes | yes | |
| coverage_targets | imp | P | B per (project, module, day, direction): TS `coverage-solver` re-solves, then delete + reinsert | — | enum, `IS NOT DISTINCT FROM`, 3 views | RYW (critical) | 1 / 128 kB | yes | yes | Solver is already TS |
| identification_observations | imp | P | E (append) | conv + GiST | enum | RYW | 1 / 112 kB | yes | yes | Context resolved by walking backlinks in the event store |
| identification_processing | imp | N (observations P, `od_pair_routes` N) | E; matching happens at read time in views | — | **`pg_trgm` `similarity()`** self-join, LATERAL, `regexp_replace` | analytics officially; used in the dashboard | 5 / 248 kB | yes | partial: trigram needs FTS5 or JS | |
| onboard_survey_validations | imp | P | E (LWW) | — | enum | RYW (critical) | 4 / 112 kB | yes | yes | |
| frequency_survey_validations | imp | P | E (LWW) | — | enum | RYW (critical) | 4 / 112 kB | yes | yes | |
| display_aliases | imp | N or P (scope per kind) + G `scopes` registry | E, read-modify-write (shortest free prefix) | — | generated column, partial index, `LIKE` prefix | used like RYW; not in consistency list | 49 / 152 kB | yes | yes | Order-dependent but deterministic for a fixed sequence |
| schematic_maps | imp | N | E (LWW drafts, append versions) | — | jsonb | RYW | 4 / 240 kB | yes | yes | |
| survey_forms | imp | P | E | — | enum, jsonb | RYW | 1 / 104 kB | yes | yes | |
| *stop_heatmap (imp, disabled)* | imp | P | E (counter, not replay-idempotent) | real (MVT) | | — | — | — | — | Not enabled |
| onboard_surveys | trickle | U + P (+ N terminals) | B per survey: ROW_NUMBER sequence + `ST_MakeLine` trace | light/real-ish: `ST_MakeLine`, `ST_Extent`, `ST_Length(::geography)` | `DISTINCT ON`, LATERAL, `jsonb_each_text`/`jsonb_object_agg`, plpgsql `ob_decode_polyline`; owns `survey_latest_verdicts` (read by 5 projections) | analytics (10 s) | 22 / 232 kB (+3.2 MB `_int`) | yes | yes, if pings are placed (§4) | GPS bound by joining the FR's pings to the survey time window |
| dispatch_warnings | trickle | N (per FR-day-project) | B per (FR, day, project) | light: `ST_Centroid`, `ST_DistanceSphere` | `DISTINCT ON`, islands | analytics, but invalidated after dispatch acts (near-RYW) | 42 / 112 kB (+1.1 MB `_int`) | yes (TS twin in `@routelab/dispatch-feasibility`) | yes | |
| frequency_surveys | trickle | U + P | B per survey (LAG headways, ROW_NUMBER median) | conv (`ST_MakeLine`) | `DISTINCT ON`, `jsonb_each` amendments | analytics (10 s) | 48 / 200 kB (+3.3 MB `_int`) | yes | yes, if pings placed | |
| headway_analytics | trickle | N (pooled across projects per direction/pattern) | B per (route, towards, pattern): KDE O(n×288), gamma fit | — | windows, `DISTINCT ON`, `generate_series`, plpgsql gamma functions | analytics (30 s) | 630 / 656 kB | yes (TS math in `headway-analytics/math.ts`) | yes | Silverman IQR means any new arrival refits its key |
| onboard_od_analytics | trickle | N | B per (route, towards, pattern) IPF; per-network p95 calibration | light: `ST_Distance(::geography)` nearest stop | plpgsql IPF (`od_fit_matrix`), arrays, windows | analytics (300 s) | 21 / 224 kB | yes (TS math in `onboard-od/math.ts`) | yes | |
| stop_heatmap | trickle | P | E (counter per ~100 m cell) | **real**: `ST_SnapToGrid` (replaceable by rounding) + MVT `stop_density`: `ST_AsMVT`, `ST_AsMVTGeom`, `ST_TileEnvelope`, `ST_Transform` | Martin function | analytics | 18 / 64 kB | yes | partial: tiles no | Aggregation trivial; tiles need replacing |
| location_history | trickle | U (pings G by user) → P via FR designations | E (append pings; LWW latest fix); presence computed at read time | conv | LATERAL … LIMIT 1, `AT TIME ZONE`, `now()` view, STABLE functions `fr_trails_at`, `fr_day_bounds`, `fr_status_at` | live ops (not RYW; staleness matters) | 2,369 / 2.4 MB | yes | partial (§4) | Largest table class by far |
| users_devices | trickle | **G** (user × device) | E | — | enum, `DISTINCT ON` | analytics/admin | 120 / 336 kB | yes | no (global) | |
| sampling_target_progress | trickle | N (project + network routes) | B per project-route blocks (gaps and islands) | — | LEAD/LAG, range self-join, `DISTINCT ON`, `jsonb_array_elements_text WITH ORDINALITY` | analytics; read by observer find-assignments and the dashboard progress page | 8 / 176 kB (+840 kB `_int`) | yes (reuse `coverage-solver`) | yes | Largest pg_trickle file (1,375 lines). Possible `latest_removal` keying bug (**unverified**) |
| field_usage | trickle | P rows, org monthly rollup | E (± counters) | — | `md5` ids, `DISTINCT ON` | analytics (usage page) | 23 / 96 kB | yes | yes (rollup in a global export) | |
| traffic_count_results | trickle | P (TC project) | B per window: 15-min `date_bin` buckets, running SUM | — | `generate_series`, LATERAL, jsonb `?` | analytics (30 s) | 0 / 80 kB | yes | yes | |
| field_ops | trickle | U × P (pings vs FR assignments) | B per FR episode (LAG flips) | light: `ST_Centroid`, `ST_DistanceSphere` (750 m) | LAG | **spike**: no reader in dashboard or observer | 14 / 32 kB | yes | partial (§4) | Throwaway `spike_` objects |
| platform_stats | trickle | **G** (all orgs/projects + `geo.*`) | W (FULL@300 s golds) + DIFFERENTIAL counters | **real**: `ST_Union`, `ST_Multi`, `ST_Length(::geography)`, plus city derivation over `geo.areas`/`geo.divisions` | `date_bin`; owns `geo.*` DDL | analytics; Grafana/exporter only | 56 / 464 kB (+752 kB `_int`) | yes (scheduled SQL) | no | DuckDB over Parquet is a natural home |
| admin_areas | trickle | P/N entities × **G** Overture polygons | B per entity; full refresh after each geo load | **real**: `ST_Contains`, `ST_Intersects`, `ST_PointOnSurface`, `ST_Union`, `ST_Area`, `ST_MakeEnvelope` | 25 FULL golds; reads `platform_stats.project_places` | analytics, used in many dashboard views | 21,031 / 28.6 MB (+8.9 MB `_int`) | yes (keep SQL on PostGIS) | partial: per-city polygon extract in shard + TS point-in-polygon | The only sizeable projection locally; `project_areas` is 9,398 rows / 25 MB of polygons |
| network_confidence | trickle | N | E (max seen/reported per entity; REJECTED retracts) | — | jsonb `@>`, `now()` views | analytics (60 s) | 10 / 56 kB | yes | yes | |
| network_history | trickle | N | E (append log) | — | `DISTINCT ON`, `auth.user` foreign keys | analytics, but the dashboard polls every 3 s after an act (near-RYW) | 35 / 208 kB | yes | yes | Best candidate for a client-side fold |

### Read-time view layers (no owner projector; created by projectors-runner)
- **`network_workspace`** (`network-workspace-views.ts`)
  - Views: `direction_stages`, `route_observation_evidence`, `area_routes`, `area_readiness`, `changes`, `sightings`.
  - Joins imperative schemas (network_model, stop_sequences, identification_*, validations) with pg_trickle ones (onboard_surveys, headway_analytics, admin_areas, network_history).
  - Uses `ST_Centroid`, `lag()`/`sum() OVER`, LATERAL and FULL JOIN.
  - In a shard this becomes query-time code over the in-shard folds. It is N-scoped.
- **`survey_states`** (`survey-states-views.ts`)
  - Views: `scheduling_windows`, `onboard_survey_states`, `frequency_survey_states`, `scheduled_survey_outcomes`.
  - They depend on `now()` (grace periods, project timezone), so they must stay read-time. They port as query functions.

### Other server-side read paths
- **Martin** (`martin-config.yml`, `maplibre/martin`)
  - Function auto-discovery is limited to `network_model` and `stop_heatmap`. Table auto-publish is on for all schemas (`from_schemas: []`).
  - The dashboard layer `onboard-surveys-layer.tsx` requests `onboard_surveys_gps_traces`, which nothing defines (**unverified**: probably dead).
  - Real PostGIS (MVT).
- **gql-api PostGraphile v5**
  - graphile-postgis and `plugins/postgis.ts`: `ST_Centroid` field and a bbox aggregate using `ST_Extent`/`ST_Transform`.
  - Read-your-writes waits use `LISTEN projection_checkpoint_advanced` plus `projection_checkpoints` (`src/consistency.ts`).
  - `deadlock-retry.ts` exists for pg_trickle group-refresh deadlocks.
- **auth (better-auth)**
  - Global tables, 67 rows locally. They become events under roadmap W6.
- **schematic** (gql-api `src/write/schematic/store.ts`)
  - Content-addressed `artifacts` and `layouts`, 298 rows / 792 kB.
  - `network-reader.ts` reads network_model and stop_sequences with `ST_PointOnSurface` and `ST_AsGeoJSON` (conversion only).
  - N-scoped.
- **geo** (geo-loader, Overture)
  - Global reference data, 22 MB locally. Used by admin_areas and platform_stats.
- **event-sync-server**
  - Lineage reads use `flat_ids @> '[…]'::jsonb` (GIN `idx_lineage`).
  - Appends serialize on `pg_advisory_xact_lock`; live delivery uses a `pg_notify` trigger.
  - Store-level, not a read model. The SQLite store already mirrors it.
- **xprem**
  - Its own database; no projection read path in this repo (**unverified**).
- **billing**
  - `makeBillingProjector`, `billing-surface.ts`: not inspected (**unverified**).

## 3. PostGIS replacement list

| Real dependency | Used by | Replacement |
|---|---|---|
| MVT tile functions (`ST_AsMVT`, `ST_AsMVTGeom`, `ST_TileEnvelope`, `ST_Transform`) | network_model `project_snapshot_*`, stop_heatmap `stop_density` | **Small data, so drop server tiles.** Serve GeoJSON from the shard and let MapLibre tile it client-side (`geojson-vt` is built in). A project network is hundreds to low thousands of features. For large layers, generate **PMTiles** per network (tippecanoe or `@mapbox/vtpbf` + `geojson-vt` in a Worker) on archive/publish and store them in R2. The heatmap becomes a MapLibre `heatmap` layer over cell points. |
| Linear referencing + geography buffers (`ST_DWithin` 20 m, `ST_LineLocatePoint`, `ST_LineInterpolatePoint`, `ST_ClosestPoint`, `ST_Intersection`, `ST_Length`) | stop_sequences | **turf**: `@turf/nearest-point-on-line` (gives `location` along the line), `@turf/line-slice-along`, `@turf/along`, `@turf/length`, `@turf/point-to-line-distance`. **flatbush** indexes the candidate stop areas by bbox, then an exact geodesic check. `ST_MakeValid` becomes `@turf/clean-coords` (polygons need care). The 16-hop recursive absorption walk is plain TS. Needs a conformance test against the SQL `desired_stop_sequences`. |
| Point-in-polygon / intersection with Overture (`ST_Contains`, `ST_Intersects`, `ST_PointOnSurface`, `ST_Union`, `ST_Area`) | admin_areas, platform_stats | Keep it **off the shard**. Either keep both on PostGIS/DuckDB-spatial as analytics, or export a per-city polygon extract (PMTiles or FlatGeobuf in R2) and run `@turf/boolean-point-in-polygon` + flatbush in-shard for entity → area lookups. `ST_Union` city derivation stays in DuckDB-spatial. |
| Geodesic distance / line length (`ST_Distance(::geography)`, `ST_DistanceSphere`, `ST_Length(::geography)`, `ST_Extent`, `ST_Centroid`) | onboard_surveys, onboard_od_analytics, dispatch_warnings, field_ops, dispatch | `@turf/distance` / haversine (`ob_haversine_m` already exists), `@turf/length`, `@turf/bbox`, `@turf/centroid`. Nearest stop is already a cross-join + `DISTINCT ON`; in TS use flatbush `around` (geokdbush). |
| Trigram similarity (`pg_trgm`, not PostGIS) | identification_processing | SQLite FTS5 trigram tokenizer, or a JS trigram score over the small unresolved-name set. |

## 4. GPS pings: `UserLocationCaptured` has no project backlink

Pings hang off `UserLoggedInOnDevice` / `UserLoggedInOnUnknownDevice`. Today the projections bind them to work by time window:
- `ob_gps_points` and the frequency equivalent join the FR's pings to `[started_at, end]`;
- location_history goes through `fr_project_designations`;
- field_ops joins pings to the FR's live assignments.

Options for a sharded profile:

1. **Time-window join through survey intervals (status quo semantics).**
   - How: the shard asks a user-keyed ping store for `(user, [t0, t1])` and folds only the slice it needs.
   - Pros: no event change.
   - Cons: a cross-shard read on every trace fold, and late-synced pings must re-trigger the owning survey's fold. This is the reference-after-survey ordering issue already noted in memory.
2. **A new backlink.**
   - How: pings carry an optional `surveyStart` / `assignment` backlink while a survey is active, so they fall into the project cone and the DAG routes them.
   - Pros: matches roadmap principle 5 ("anything the DAG can't see, the architecture can't see").
   - Cons: pings outside surveys (commute, idle presence) still have no project, and the mobile app must know the active survey when it emits a ping, which it does.
3. **Pings outside shards, in object storage.**
   - How: write pings as per-user-day Parquet/columnar files in R2. Each shard keeps only conflated facts: latest fix per FR, plus a simplified trace (polyline6) per survey once it closes.
   - Pros: keeps the shard small.
   - Cons: presence/trails views must read R2 or a hot cache.

Option 2 for survey-bound pings combined with option 3 for everything else is the combination that keeps the 10 GB ceiling out of reach (§5). This is a recommendation, not a decision.

## 5. Sizes and the ~10 GB per-shard limit

**Local dev data is far too small to size from.**
- 2,778 events in a 4 MB events table (2.2 MB heap + 1.3 MB indexes).
- The whole database is 1.09 GB, of which 837 MB is `pgtrickle.pgt_refresh_history` and 60 MB is `pgt_scheduler_jobs`.
- The largest projection is admin_areas (28.6 MB, mostly Overture polygons copied per project).
- No production data was read. Every figure below is an **estimate**.

**Per-event sizes (measured locally).**

| Kind | Row size | Note |
|---|---|---|
| Project-cone events | avg **2.6 KB**, max ~3.1 KB | `VehicleDeparted` 2.9 KB, `PassengersBoardedAtStop` 3.1 KB. `flat_ids` and `backlink_paths` grow with DAG depth, so deep survey events carry their whole ancestry |
| `UserLocationCaptured` | avg **0.7 KB** | |
| `location_history.location_pings` projection | ~**1.0 KB/row** | including indexes |
| Events table on disk | ~1.5 KB/row | vs ~0.93 KB average logical row: about **1.6× overhead** for indexes and TOAST |

**Ping volume.** `2026-09-26-subscription-conflation-design.md` gives ~100 pings/min for 50 FRs, ~1.8 M pings/month.

| Estimate (50 FRs) | Per month | 3-month campaign | 6-month campaign |
|---|---|---|---|
| Ping events (0.7 KB × 1.6) | ~2.0 GB | ~6 GB | ~12 GB |
| + `location_pings` projection (1 KB/row) | ~1.8 GB | ~5.4 GB | ~11 GB |
| Survey/dispatch events (assume 200 events/FR-day × 2.6 KB × 1.6, 26 days) | ~1.1 GB | ~3.3 GB | ~6.5 GB |
| **Shard total if pings live in it** | **~4.9 GB** | **~15 GB** | **~30 GB** |
| **Shard total, pings outside (§4 option 3)** | ~1.1 GB (+ folds) | ~3.3 GB | ~6.5 GB |

**Verdict.**
- The ~10 GB limit **is at risk** for any 50-FR network shard that stores raw pings: it is crossed within about 2 months.
- Without pings, a single campaign fits. A long-lived network model accumulating several projects' surveys would still approach the limit after a year or so.
- Mitigations:
  - keep raw pings out (§4);
  - store ancestry as a closure table rather than repeating `flat_ids`/`backlink_paths` JSON in every row;
  - conflate presence;
  - archive closed projects' survey events to R2 Parquet, keeping folded results in-shard.
- The 200 events/FR-day survey figure is a guess. Measure it in production (read-only) before acting.

## 6. Stays Postgres-only (or leaves the shard for DuckDB)

- **platform_stats.** Platform-wide by definition; owns the `geo` DDL; Grafana/exporter-only. Move it to DuckDB over Parquet exports, or keep it on Postgres.
- **admin_areas (Overture side).** Global reference polygons plus `ST_Contains`/`ST_Union`, refreshed after each geo load. In a shard, keep only entity → area results or a per-city extract.
- **users_devices** and the account/email dimension of project_memberships. Keyed by user across projects and orgs; belongs with auth (W6).
- **The event store's own mechanics.** `pg_advisory_xact_lock` appends, the `pg_notify` trigger, the GIN `flat_ids` lineage index, projector leases. These belong to the store implementation, not to a read model; SQLite needs its own equivalents, which the observer store already has.
- **Martin over Postgres.** Only for as long as tiles are server-rendered; the target is client tiling or PMTiles (§3).
- **The cross-network rollups** of field_usage (org billing month) and pooled analytics across networks. Export to Parquet, DuckDB.

## 7. Suggested default warm policy

- **ALWAYS_WARM:** active read-your-writes; dashboard writes and re-reads in one interaction.
- **WARM_ON_ACTIVITY:** fold debounced after writes in scope, kept for a TTL (e.g. 30 min after the last write or read).
- **LAZY:** fold on first read, cache the result keyed by `(query, scope, frontier)`.

| Read model | Policy | Why |
|---|---|---|
| network_model | ALWAYS_WARM | RYW backbone; every network screen reads it |
| dispatch | ALWAYS_WARM | RYW, critical |
| coverage_targets | ALWAYS_WARM | RYW, interactive planner |
| project_memberships | ALWAYS_WARM | RYW, access checks |
| onboard_survey_validations, frequency_survey_validations | ALWAYS_WARM | reviewer clicks, then re-reads |
| display_aliases | ALWAYS_WARM | every screen shows aliases; tiny |
| schematic_maps | WARM_ON_ACTIVITY | RYW only while the editor is open |
| survey_forms | WARM_ON_ACTIVITY | RYW on the forms page; rarely written |
| questionnaire | WARM_ON_ACTIVITY | RYW in census projects only |
| traffic_count_planning | WARM_ON_ACTIVITY | RYW in TC projects only |
| identification_observations | WARM_ON_ACTIVITY | RYW while identification runs |
| identification_processing | WARM_ON_ACTIVITY | review queue; follows observations |
| stop_sequences | WARM_ON_ACTIVITY | B per direction, already debounced 5 s |
| transit_patterns | WARM_ON_ACTIVITY | small; read with dispatch and headway |
| dispatch_warnings | WARM_ON_ACTIVITY | invalidated after dispatch acts; B per FR-day |
| network_history | WARM_ON_ACTIVITY | polled right after acts; append-only |
| network_confidence | WARM_ON_ACTIVITY | depends on survey verdicts |
| location_history (latest fix / presence) | WARM_ON_ACTIVITY | warm only on field days with active FRs; trails are LAZY |
| onboard_surveys, frequency_surveys | WARM_ON_ACTIVITY | B per survey, triggered by sync and verdicts |
| sampling_target_progress | WARM_ON_ACTIVITY | observer find-assignments reads it during fieldwork |
| traffic_count_results | WARM_ON_ACTIVITY | during counting days |
| headway_analytics | LAZY | expensive per key; read on analysis pages |
| onboard_od_analytics | LAZY | IPF per key; analysis pages |
| stop_heatmap | LAZY | overview map only |
| admin_areas | LAZY | refresh on geo load or entity change |
| field_usage | LAZY | usage page, monthly |
| users_devices | LAZY | researcher admin pages |
| platform_stats | LAZY (or scheduled export) | Grafana only |
| field_ops | LAZY (spike, no reader) | decide after the attention-stream design lands |

## 8. Unverified / open

- Production volumes: events per FR-day, ping rate, number of projects per network model. I measured only the local dev DB.
- Whether pg_trickle has a retention setting for `pgt_refresh_history`, and its production size.
- Whether the Martin `onboard_surveys_gps_traces` layer is dead.
- How `field_ops` and `platform_stats` are read: neither schema is in gql-api's exposed schemas.
- Whether the `latest_removal` keying in sampling_target_progress is a bug.
- xprem and billing read paths were not inspected.
- The current Cloudflare Durable Object SQLite per-object storage limit. This report uses the ~10 GB figure from the brief.

## Sources

- **Code:** `apps/projectors-runner/src/*Projector.ts`, `index.ts`, `network-workspace-views.ts`, `survey-states-views.ts`, `coverage-solver/`, `headway-analytics/math.ts`, `onboard-od/math.ts`, `display-aliases/scopes.ts`; `packages/pg-trickle-projector/src/projections/*.ts`; `packages/graph-eventstore/src/{ProjectorLease,PostgresLiveDelivery,GraphEventStoreClientPostgres,RelationalProjector}.ts`; `packages/events/src/events.ts`; `apps/gql-api/{schemas.ts,plugins/*,src/consistency.ts,src/write/schematic/*}`; `martin-config.yml`.
- **Local DB:** `docker exec routelab-monorepo-db-primary-1 psql` with read-only SELECTs over `pg_class`, `pgtrickle.pgt_stream_tables` and `pgtrickle.pgt_refresh_history`; exact COUNTs on projection tables; event cones via `flat_ids ? <creation id>`.
- **Docs:** `docs/architecture/roadmap.md`, `2026-10-11-deploy-targets-cloudflare-aws-alchemy.md`, `2026-08-19-read-fabric-sync-engines.md`, `2026-09-26-subscription-conflation-design.md`.
