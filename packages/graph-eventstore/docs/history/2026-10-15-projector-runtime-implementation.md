> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-15-projector-runtime-implementation.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Projector runtime: declarative API, intents, logical shards, one feed, pg_trickle replaced — implementation plan

**Date:** 2026-10-15
**Status:** in progress. **The fast track (next section, 2026-10-15) supersedes phase 3; its wave 1 (the onboard surveys hub) is done on dev and checked against the events, waves 2–5 and the production release runbook are planned there, and both phase 0 ports are switched on there (`DECLARED_PROJECTORS=demand_periods,coverage_targets`, Tiltfile).** Q1 and P0.1–P0.12 are done (2026-10-15; status line under each task; P0.12 is the owner's decision (a) on unreadable events and P0.11's approved follow-ups). Both ports are registered behind `DECLARED_PROJECTORS`, old by default; the phase 0 exit (a day live on dev) waits for that switch. Phase 1 is not built.
**Design:** [2026-10-15-sharded-projectors-and-projector-api-findings.md](2026-10-15-sharded-projectors-and-projector-api-findings.md) (the findings doc; cited as F§n). This plan turns its phases into tasks and integrates the pg_trickle replacement as phase 3.
**Inputs:**
- the owner's decisions of 2026-10-15 (§1);
- the code: `packages/graph-eventstore/src/{RelationalProjector,ProjectorSetup,ProjectorLease,PostgresLiveDelivery,GraphEventStoreClientPostgres}.ts`, `apps/projectors-runner/src/index.ts` and the 15 enabled projectors (+ `StopHeatmapProjector`, compiled but disabled);
- [2026-10-15-read-model-query-performance.md](2026-10-15-read-model-query-performance.md) (lost indexes; the deploy fixes; what is deferred to the direction rewrite);
- [2026-10-14-event-design-migration.md](2026-10-14-event-design-migration.md) §3.4 and the slice 6 / 6b notes (the `directions` table, `directionEnds`, `scope_directions`, network endings, snapshots demoted in slice 10);
- [2026-09-27-projector-runner-liveness-followup.md](2026-09-27-projector-runner-liveness-followup.md) (Part 1 landed; Parts 2–4 partly open);
- [2026-10-15-atom-graphql-engine-implementation.md](2026-10-15-atom-graphql-engine-implementation.md) §6 (house style for tasks) and its "Owner decisions" (the event → tables write map, `pgsql-parser`).

Facts about dev below were read from `routelab-monorepo-db-primary-1`, database `routelab`, read-only: 61,666 events; `idx_lineage` 7,104 kB; roots `OrganizationCreated` 2, `NetworkModelCreated` 3, `NetworkSurveyProjectCreated` 3, `TrafficCountProjectCreated` 1, `CensusSurveyProjectCreated` 1; 21 pg_trickle projections deployed over 20 schemas (the CLAUDE.md count of 16 is stale).

---

## Fast track: pg_trickle replaced now (owner, 2026-10-15) — supersedes phase 3

**Status (2026-10-15):** wave 1 (the onboard surveys hub), wave 2A (frequency surveys) wave 2B (traffic count results), wave 3A (C5, the liveness rule, and dispatch warnings), wave 3B (location history, field ops, users devices, field usage), wave 4A (network history, activity), wave 4B (network confidence, sampling target progress) wave 5A (headway analytics, demand profile, admin areas) and wave 5B (onboard OD, stop activity, typical day, stop heatmap, platform stats, questionnaire progress) are done on dev: built, tested, compared with the events (below). **pg_trickle deploys nothing on dev** (`analyticsProjections` is empty); what is left is the release (runbook and code removal below). This section **supersedes phase 3** (§4, "Phase 3 — Replacing pg_trickle, projection by projection") and its five-wave oracle approach: there is no `_next` schema beside the stream tables, no conformance driver (P3.0), and no EXCEPT ALL gate against pg_trickle's output. Phases 1 and 2 stay planned, but nothing in the fast track waits for them.

**Why (the owner).** pg_trickle is not reliable in production. On dev, one jsonb column froze the DIFFERENTIAL atomic group: it fails as a unit, so every member goes stale with it. Since 16:30 it has failed on `network_confidence_int.nc_identified_route_sightings` ("INSERT has more expressions than target columns"). At 20:35 on 2026-10-15, 20 of the 21 deployed projections had members with `consecutive_errors > 0`, and `stop_heatmap` was stale behind them. Errors are missing from `pgt_refresh_history`. Stale rows survived a reseed: `location_history.location_pings` has duplicate event ids, so its unique index now fails every refresh. Its bookkeeping is 1.6 GB for a 5.5 MB event store. Production hit the same atomic-group freeze on 2026-09-29 (`OnboardODAnalytics.ts:184-188`). pg_trickle failures are no longer diagnosed or repaired. A projection broken on dev is listed as broken until its wave replaces it.

**How the fast track differs from phase 3.**
- **Each analytics projection becomes a theme-focused declared projector** (`Projector.for(registry)`, the phase 0 API) that writes **plain tables**. Where the figure is cheap at read time, it becomes a **plain view or SQL function** over projector tables instead.
  - No pg_trickle-shaped intermediates, no DIFFERENTIAL structure, no fuss about incrementality.
  - A projector records each event as an insert-once fact row, keyed by the event id. It then **recomputes the whole scope the event touches** with a `restate`: a survey, a session, a network or a day.
  - The recompute reads only the projector's own schema, so arrival order and replays give the same rows.
- **Verification is against the events, not pg_trickle.** On dev, after the runner's replay, recompute counts and a few rows field by field with SQL from `public.events`, and check them against the semantics in the projection's source. pg_trickle's output on dev is stale, so it is not the reference.
- **One production release.** The whole fast track is built and verified on dev, then shipped to production in one release (the runbook below). There is no per-wave production cutover, and pg_trickle is never half-alive in production.

### Rules for every port

1. **Theme-focused, one aspect** (data architecture audit).
   - **Idempotent and order-insensitive.** Facts are insert-once rows keyed by their event. Derived rows are recomputed per scope.
   - **Reference events may arrive after the facts they qualify** (a stop area documented after the surveys, a capacity corrected later), so a reference event recomputes its scope too.
   - **Backlinked parents always come first** (the DAG), so a handler may look them up (`ctx.lookup.event`).
2. **No cross-schema query inside a projector.**
   - Composition across projectors' schemas is a **runner view** (read time, like `survey_states`).
   - The runner creates these views after the projectors' setups (`ensure*Views`, which waits for its sources) and drops them before anything that replaces what they read.
3. **Same exposed names**: same schema, relation and column names, same types (typmods included) and same smart tags, so the GraphQL types and the dashboard documents do not change.
   - When a gold is split into facts and shapes, it is exposed as a view with the gold's columns, in the gold's order.
   - After every port, check:
     - the `apps/gql-api/schema.graphql` diff (regenerated by the gql-api dev server after `tilt trigger gql-api`);
     - dashboard `codegen`;
     - `check:graphql`;
     - `read-models`.
   - Also check the readers outside GraphQL: Martin tile functions, `infra/pg-trickle-monitoring/postgres_exporter/queries.yml`, `apps/geo-loader`.
4. **The audit's consolidations, as the owner decided them:**
   - **C1, facts and shapes:** one scalar facts table per survey, with geometry and JSON in a shapes table.
   - **C2, one located-pings table:** `located_pings.pings`, with the survey windows, each survey's readings and its trace (`LocatedPingsProjector`). Frequency, identification and questionnaire windows join `survey_windows` with their `survey_kind`.
   - **C3:** trace figures come from the readings, and are NULL when there are none (never 0 for "not computed").
   - **C5, one liveness rule** ("still in the network"), from `packages/commands/src/lineage.ts`:
     - Export its `networkEntities` table (kind → documented tag, link, ending tags) and a pure per-event fold.
     - Projectors keep their own endings tables, derived by the shared rule.
     - The runner gains a `@routelab/commands` dependency, or the rule moves to `@routelab/events`.
     - This is wave 3's first task.
     - Follow-up: the four imperative copies (`network_model`, `stop_sequences`, `identification_processing`, `coverage_targets`).
   - **C6:** a network's time zone is the one set on the network model (`NetworkModelCreated`), the only zone a user chooses. Every time-of-day bin, day and period uses it, never the zone of the earliest-surveyed project. Each projector keeps it as a one-row-per-network reference table.
   - **C8:** a stop made in a stop area that was discontinued later still counts at that area, because it happened there. This applies wherever stops are counted: stop matches (done in wave 1, tested), stop activity, typical day and stop heatmap.
     - **Follow-up:** `StopSequencesProjector` retires discontinued areas (`stop_areas_geom`); align it.
   - C4 (bronze owner) and C7 (terminal refs) lapse with the pg_trickle intermediates.
   - **The audit's recommendations, every one placed** (`2026-10-15-projector-data-architecture-audit.md`):
     - R2 = C1, R3 = C2, R5 = C5: as above. R4 lapses with pg_trickle (no atomic group). R8 (fix dev) was 8667f37a6; no further pg_trickle fixes (owner).
     - **R1, parity:** each new projector gets a parity check against `public.events` (the per-wave "compare on dev" SQL becomes a kept check), run by the console's declared `.check()` (projector console D3, `2026-10-15-projector-dashboard-ux-sre-audit.md`) and as release verification.
     - **R6, dead code:** goes with the release — the whole `pg-trickle-projector` package (undeployed ports, `Counting*.ts`), plus the runner's `.old.ts` projectors and the disabled `StopHeatmapProjector`, the `knownExternalTables` stale entry, the orphan `projection_setup` / `projection_checkpoints` tables (e.g. `transit_patterns`), and the golds no one reads (verify against `schema.graphql` first).
     - **R7, vocabulary, at the column level, in the release:** `dispatch_warnings.trip_*` → `commute_*`; `routes.vehicle_id` → `vehicle_type_id`; `agencies` → operators; the `onboard_surveys_with_validation` view gets a name that says what it is; status enum members nothing produces are dropped. Each rename lists its GraphQL and dashboard documents.
   - **Projector and schema renames (owner, 2026-10-15), in the release** (it replays every projector anyway): `transit_patterns` → **`demand_periods`** (the leftover `transit_patterns` checkpoint table is dropped), `coverage_targets` → **`sampling_targets`** (projector id, schema, GraphQL types, dashboard documents, console and Grafana labels, `CONSISTENCY_SCHEMAS`). Ports keep these names from the start where they touch them.
5a. **The open data section must be fast (owner, 2026-10-15; showcased on phones at a conference).** Every projector that feeds the `publication` views or the open data API (`apps/projectors-runner/src/publication-views.ts`; `apps/gql-api/src/public/open-data-route.ts`, `edition.ts`) — network model, network confidence, stop activity, headway, OD and any other source of a published figure — declares indexes for every filter, join and sort those views and endpoints use (network scope first: `network_model_id` / publication id, then the entity id), and the port's report includes `EXPLAIN (ANALYZE, BUFFERS)` of each public read with no sequential scan on a large table. Precompute per-network aggregates the index and edition pages show (counts, extents, summaries) in the projector rather than at read time. Index specs: `2026-10-15-open-data-performance.md`.
5. **Read-your-writes** where the UI writes and then reads: add the schema to gql-api `CONSISTENCY_SCHEMAS`. Wave 1 added `onboard_surveys`, for the kept path.
6. **House style:**
   - Match, not switch;
   - no for/while;
   - no `new Date()`;
   - no `as never` error casts.
   - Tests use `@effect/vitest` with the `PROJECTOR_IT=1` harness, for the facts and the rules that have logic in them.

### Machinery: what the fast track needs, and what it doesn't

**Phase 0 is enough:**
- the builder;
- intents (`insert`, `upsert`, `restate`, `raw`);
- the batch runtime;
- the declared setup with its catalog diff;
- `.version(n)` replay;
- the unreadable-event log;
- the SQL test harness.

Wave 1 added, in the runner only:
- **Declared-only projectors** (`declaredOnly` in `index.ts`): projectors with no old version, always on the declared runtime.
- **A restate that runs SQL itself and returns no intents.** A recompute is a few `DELETE … / INSERT … SELECT` statements over the projector's own tables, run in the batch's transaction after the batch's facts (`onboard-surveys-sql.ts`).
- **Runner views over two projectors** (`onboard-survey-views.ts`), on the `ensure*Views` pattern.
- **A non-fatal pg_trickle deploy** during the transition: a failing deploy is logged, and the imperative side starts anyway.

**Still to build, small:**
- ~~the C5 liveness export (wave 3, 0.5 d)~~ done in wave 3A (below);
- a runner `POST /api/projectors/<id>/restate-all` endpoint for inputs that are not events (the `geo` load), which replaces `refreshAfterGeoLoad` (wave 5, 0.5 d);
- moving the `geo` schema DDL out of the `platform_stats` declaration (it owns `geo.divisions`, `geo.division_names` and the rest today) into `apps/geo-loader` or the platform_stats projector's `.escape` (wave 5).

**Not needed:**
- shards, lanes, the contribution log, `undo`, `ctx.pending`, the shared feed (phases 1–2).
- Production holds about 1,318 events and dev 4,220. Wave 1's two projectors replayed dev from 0 in under a second each.
- Build lanes only if a measured replay blocks live projection, for example when pings pass about 10⁶.

**Two follow-ups would help:**
- a builder option to name an own-schema relation that the projector does not declare (a runner view) as a smart-tag FK target. Today the tag rides in the comment text (`withSurveyFk`);
- `Rows` types for the new projectors (`.rows<…>()`). Their handlers use the untyped constructors.

### Wave 1 (done): the onboard surveys hub

- **`OnboardSurveysProjector`** (schema `onboard_surveys`):
  - **Facts:** `survey_facts`.
  - **Shapes:** `survey_shapes`.
  - **Exposed tables:** `onboard_survey_stops`, `onboard_survey_stop_matches`, `onboard_survey_count_corrections`.
  - **Internal fact tables**, one per event family: departures, endings, stops and tallies, verdicts, kept paths, vehicle forms, seats, stop areas and stopping locations.
  - **Recomputes** (`onboard-surveys-sql.ts`): per survey, per network (stop areas → every stop's match) and per vehicle type (seats).
  - **The kept path** follows the validations projector's `restatePathKept` rule. It is the latest of the match and its corrections, under the **standing** verdict when that verdict is an acceptance. It is void on retraction and under a later standing rejection. `match_kept_at` is the first match's time (= `path_kept_at`).
- **`LocatedPingsProjector`** (schema `located_pings`): `pings`, `survey_windows`, `window_ends`, `survey_readings`, `survey_traces` (C2, C3).
- **Runner views** (`onboard-survey-views.ts`): `onboard_surveys_with_validation` (the gold's columns, in order, with its smart tags), `onboard_survey_readings`, `onboard_survey_trackpoints`. `survey_states`, `network_workspace` and `publication` read them as before. `survey_states.onboard_survey_states` takes `scheduling_id` from `survey_facts`.
- **GraphQL:** the `schema.graphql` diff is one new column description (`totalTrackpoints`). `check:graphql` passes (401 dashboard and 21 observer documents).
- **Read-your-writes:** the details dialog (`getOnboardDetailsById` → `onboard-details-map.tsx`) and the onboard page (`onboardSurveyDetail` → `kept-path.tsx`, `trip-map.tsx`) read `matchedGeom` from `onboard_surveys`, which is a consistency schema. Accepting with a path, keeping a path and correcting one refresh both reads (`READ_KEYS`, `REFRESH_KEYS`).
- **Tests** (`test/OnboardSurveys.pg.test.ts`, 6):
  - status;
  - the trip's figures and the load along the trip;
  - the verdict and the kept path, including a later rejection;
  - stop matches: late areas, discontinued (C8), absorbed, retracted, replay;
  - the readings window in either order;
  - the trace from the readings (null with none);
  - the trackpoints from departure.
- **Dev comparison** (SQL from `public.events` against the runner views, `EXCEPT` both ways): 4 surveys on each side, 0 rows differing on status, departure, end, abort, stops, boarded, alighted, standing verdict, kept-at, trackpoints, and first and last reading. Other counts:
  - pings: 3,264 against 3,264 `UserLocationCaptured`;
  - readings: 790 (751 trackpoints);
  - stops: 18 against 18 `VehicleStoppedEnRoute`;
  - kept path: `path_kept_at` and `match_kept_at` agree.
  - Dev has no stop areas, so stop matches are covered by the test only.
- **The bridge (dev only, never ships):** `packages/pg-trickle-projector/src/projections/OnboardSurveys.ts` keeps, unexposed in `onboard_surveys_int`, what the unported projections read by bare name: `onboard_surveys_with_validation`, `onboard_survey_stops`, `onboard_survey_stop_matches`, `ob_trace_lines`, `ob_trace_stats`, `ob_stop_area_shapes`, `survey_verdicts` and `survey_latest_verdicts`. It goes in wave 5.

### Wave 2A (done): frequency surveys

- **`FrequencySurveysProjector`** (schema `frequency_surveys`). A survey is one direction observed in a session (its `FrequencyObservationStartedForDirection`).
  - **Facts:** `session_facts`: status, direction, the departure terminal (`terminal_id`), the session (`scheduling_id`) and assignment, the frozen duration, the departures and headways, the passengers, the standing verdict, and the arrival at the terminal (`arrival_id`, `arrived_at`, `arrival_accuracy_m`).
  - **Shapes:** `session_shapes.arrival_fix` (the `ArrivedAtTerminal` fix).
  - **Exposed tables:** `vehicles` (recomputed per survey) and `passenger_events` (one insert-once fact per passenger event). The plan's `vehicle_facts` became the exposed `vehicles` table itself, as wave 1's exposed stop tables: it reads one schema, so it needs no runner view.
  - **Internal fact tables:** completions, abortions, queue entries, boarding starts, departures, departure corrections, vehicle-form answers and updates, verdicts, verdict retractions, terminal arrivals.
  - **Recomputes** (`frequency-surveys-sql.ts`): per survey (its vehicles, then its facts), and per assignment for an arrival (every survey of the assignment).
  - **Rules kept from pg_trickle:**
    - one departure per vehicle (the latest across restarted boardings), as amended by corrections (per field, answers per question);
    - headways in departure order (mean, the numeric median of the middle one or two, min, max);
    - completion and abort: the first of each, ABORTED over COMPLETED;
    - `assignment_id` exposes the session, as the gold named it.
  - **Rules changed:**
    - the standing verdict follows `surveyVerdicts.ts` (latest; an acceptance wins a tie; retracted verdicts do not stand);
    - when one boarding carries two departures, the vehicle row takes the latest (pg_trickle gave two rows);
    - `total_trackpoints` is NULL with no readings (C3; it was 0).
  - **C6 and C8** do not apply here: nothing is binned by time of day, and no stop is matched to a stop area.
- **`LocatedPingsProjector`** gained the frequency windows (`survey_kind = 'FREQUENCY'`, version 1, replayed). A session with no end is bound to its planned end (`survey_windows.planned_end_at` = start + the frozen duration), as pg_trickle bound it. A completion or abort closes it earlier.
- **Runner view** (`frequency-survey-views.ts`): `frequency_surveys.surveys`, with the gold's columns, in order, with its smart tags. Its trace comes from `located_pings.survey_traces`, and `gps_points_ordered` comes from the readings. `survey_states` and `publication` read it as before.
- **Room for `ArrivalDistanceProjector`** (not built): each survey row has its departure terminal and its arrival fix.
- **GraphQL:**
  - The `schema.graphql` diff is one new column description (`Survey.totalTrackpoints`).
  - `check:graphql` passes (401 dashboard and 21 observer documents).
  - `read-models` was regenerated. With `frequency_surveys` consistent, `queueCounts`, `queueFrequencySurvey`, `projectRouteEvidence`, `summarySurveyPipeline`, `workspaceTerminalEvidence` and `ActivityAllModulesSeries` become CONSISTENT, and `headwayReadiness` becomes MIXED.
- **Read-your-writes:** `frequency_surveys` is in gql-api `CONSISTENCY_SCHEMAS`. The review lists surveys with their `validation` (`frequency_survey_validations`, already consistent), so a read after a verdict waits for both. The review's refresh keys were already in place.
- **Tests** (`test/FrequencySurveys.pg.test.ts`, 4):
  - status;
  - departures and the intervals between them: a correction, a restarted boarding, the vehicles' queue and boarding times;
  - the standing verdict: the latest wins, an acceptance wins a tie, retractions;
  - order-insensitivity: corrections, answers, passengers, the departures and the arrival projected after the rest give one pass's rows, and a replay gives them again;
  - the readings window to the planned end, then to the completion.
- **Dev comparison** (the kept parity check, R1: `frequency-surveys-parity.ts`, SQL from `public.events`, `EXCEPT` both ways):
  - surveys: 4 on each side, 0 rows differing on lifecycle, direction, terminal, departures, headways, occupancy, passengers, trackpoints, `updated_at` and the standing verdict;
  - vehicles: 44 on each side, 0 differing. The other 3 of the 47 `VehicleEnteredQueue` are onboard.
  - frequency readings: 219.
  - The standing verdict agrees with `frequency_survey_validations` (1 rejection).
  - Dev has no passenger events, no departure corrections and no frequency arrivals (its 4 `ArrivedAtTerminal` are identifications), so those are covered by the tests only.
- **The bridge (dev only, never ships):** `packages/pg-trickle-projector/src/projections/FrequencySurveys.ts` keeps, unexposed in `frequency_surveys_int`, `freq_vehicle_survey`, `freq_departure_state`, `freq_vehicle_answers`, `freq_departures` and `vehicles` (a former gold) for `demand_profile` and `platform_stats`. `surveys` and `passenger_events` are gone: no unported projection reads them. The bridge goes in wave 5.

### Wave 2B (done): traffic count results

- **`TrafficCountResultsProjector`** (schema `traffic_count_results`, declared-only).
  - **Facts:** insert-once, one table per link of the chain:
    - plan tables: `projects` (the zone), `schemes`, `scheme_revisions`, `scheme_segments`, `assignments`, `posts`, `post_removals`, `surveys` and `survey_cancellations`;
    - execution tables: `staffings` (researcher and shift), `telemetry`, `sessions`, `session_endings`, `runs`, `verdicts` and `verdict_retractions`.
  - **Typed:** a post's and a slot's categories are `text[]`. A run's taps are two arrays: offsets in ms (`integer[]`) and dimension values (`text[]`). Each slot's sampling segments are exploded once per slots-bearing scheme event (`scheme_segments`), so no jsonb is read in a recompute. The exposed JSON stays as the golds had it (`counting_window.category_ids`, `dimension_breakdown`).
  - **Exposed tables:** the seven golds, with the same columns, types and smart tags: `counting_session`, `counting_run`, `counting_window`, `counting_window_coverage`, `counting_interval_volume`, `counting_session_quality` and `counting_location_day`.
    - `counting_location_day` is a table, not a view. The plan said "no reader", but the collected-data page reads it (`TrafficCountResultsQuery.trafficCountLocationDays`).
    - Nullability is real `NOT NULL` where the gold had `@notNull`.
    - The `auth.user` tag rides in the comment text: the lint wants a column list, and `auth.user` has none in the gold.
  - **Views** (own schema, omitted): `survey_context`, `scheme_versions` (the latest slots-bearing event), `scheme_tolerances` and `session_verdicts` (the standing verdict).
  - **Recomputes** (`traffic-count-results-sql.ts`) work per counting day (survey), not per session as planned. Duplicates, coverage unions and the location-day are per day.
    - The day's rows are deleted and rebuilt from the facts, in order: windows, sessions, runs, coverage, volumes, quality, location-day. The SQL is the pg_trickle golds', restricted to one survey.
    - What triggers one:
      - a scheme revision recomputes its scheme's days;
      - a post defined or removed recomputes its assignment's days;
      - a session or a run also recomputes every day of the same researcher, because `flag_own_overlap` crosses days and is read from the facts.
  - **C6:** a traffic count project has no network, so its zone is the project's (`TrafficCountProjectCreated.timezoneTzdb`), kept as `projects`. Windows and shifts are made absolute in it; 15-minute bins stay UTC-aligned, as before.
  - **Rule changed:** ties between two aborts, or two arrivals, at one instant break by event id.
- **No runner views:** everything reads one schema.
- **GraphQL:**
  - `schema.graphql` has no diff for these types. Against HEAD it is unchanged apart from wave 2A's description.
  - Dashboard `codegen` changed nothing for traffic counts.
  - `check:graphql` passes (401 dashboard and 21 observer documents).
  - In `read-models`, these queries become CONSISTENT: `TrafficCountResultsQuery`, `TrafficCountSessionsQuery`, `trafficCountSurveyDay`, `opsDayTrafficCount`, `trafficCountLocationResults` and `summaryCountingResults`.
  - No reader outside GraphQL (Martin, postgres_exporter, geo-loader) names the schema.
- **Read-your-writes:** `traffic_count_results` is in gql-api `CONSISTENCY_SCHEMAS`. A verdict takes a session in or out of every volume. `session-review.ts` already sets the sequence header and refreshes `TrafficCountResultsQuery`, `TrafficCountSessionsQuery` and `trafficCountSurveyDay` after the act.
- **Tests** (`test/TrafficCountResults.pg.test.ts`, 5, over the scenarios' `traffic-count-days`):
  - sessions and runs: lifecycle, lead-up, taps, and windows in Cairo time (C6);
  - taps per category per window and per bin: a duplicate counts as one counter; quality flags; the location-day (owed, watched, raw 860, expanded × 1.5);
  - posts and flows: a post defined after the days, then removed;
  - corrections: a rejection and its retraction, a scheme revision, a cancellation;
  - late reference events: applied one at a time, all at once, and on a replay, they give the same rows.
- **Dev comparison** (the kept parity check, R1: `traffic-count-results-parity.ts`, SQL from `public.events` with the pg_trickle semantics, `EXCEPT` both ways, floats to 6 places). Every relation agrees, with 0 rows differing either way:
  - sessions 14;
  - runs 270 (3,118 taps, equal to the events' taps);
  - windows 56;
  - coverage 165;
  - 15-minute volumes 198;
  - quality 14;
  - location-days 4.
  - The replay from 0 was at the head (4,220) when first checked, seconds after setup. It was not timed.
  - Dev has no verdicts, revisions, post removals or cancellations, so those are covered by the tests only.
- **The bridge (dev only, never ships):** `packages/pg-trickle-projector/src/projections/CountingResults.ts` is now a `uses`-only declaration. It keeps 5 bronzes in `traffic_count_results_int`: run recorded, session begun, ended and aborted, and FR assigned to post. `platform_stats` reads them by bare name, so they do not re-home under its stream tables.
  - Its intermediates and golds were pruned on dev (25 stream tables).
  - No unported projection read them: `field_ops` reads no traffic-count relation.
  - The bridge goes with `platform_stats` (wave 5).

### Wave 3A (done): C5, the liveness rule, and dispatch warnings

- **C5, one liveness rule** (`packages/events/src/network-liveness.ts`, exported from `@routelab/events`; the rule moved there, so the runner needs no `@routelab/commands` dependency):
  - `networkEntities` (kind → documented tag, link, ending tags), `networkEndingKinds`, `networkLivenessTags`;
  - the pure per-event rule `livenessFact` (an ending of an entity, a retraction of a conclusion, or nothing), and the fold `foldLiveness` / `endedEntities` / `isInNetwork` / `isDirectionInNetwork` (N10: a direction is out with its route). Order-insensitive and idempotent.
  - `packages/commands/src/lineage.ts` imports the table instead of defining it (behaviour unchanged).
  - Tests (`packages/commands/src/test/network-liveness.test.ts`, 9, `@effect/vitest`): every kind's endings, absorbing entities not counted, retractions, attribute retractions ignored, every ordering and duplicates, N10, and that lineage's `networkConclusionTags` are exactly the table's endings (less `*Retracted` and the deprecated absorption) plus the attribute acts.
  - **Follow-up (not changed):** the four imperative copies derive their endings tables from `livenessFact`: `NetworkModelProjector.ts` (`network_endings`, `retracted_network_conclusions`, ~:1316-1345), `StopSequencesProjector.ts` (`network_endings`, `retracted_endings`, ~:227-241), `IdentificationProcessingProjector.ts` (`network_endings`, `retracted_endings`, ~:670-682), `CoverageTargetsProjector.ts` (`scope_retracted_endings`, ~:876). Replays as the audit's C5 says.
- **`DispatchWarningsProjector`** (schema `dispatch_warnings`, declared-only, tier NEAR in the freshness SLA):
  - **Facts:** `schedulings` (date, window in minutes, base duration, an onboard scheduling's two terminals), `terminals` (documented boundary), `scheduling_endings`, `assignments` (auth id), `assignment_removals`, `duration_aspects`, `execution_orders`, `execution_order_removals`, `runs`, `run_ends`, `commute_starts`, `commute_cancels`, `commute_arrivals`.
  - **Exposed tables** (the golds' names, columns, types and smart tags; real primary keys): `fr_day_load`, `warnings`, `executions`, `commutes`, `commute_trips`.
  - **Recomputes** (`dispatch-warnings-sql.ts`): per scheduled DAY (every project; an execution order may cross projects) the load and the warnings; per SCHEDULING its executions and commutes; a terminal recomputes the days of the schedulings that name it. Islands by a window sweep (equal to the gold's anti-join rule).
  - **Rules kept:** effective duration (aspect → frequency frozen → window span → onboard centroid distance at 283 m/min, none for a loop → 0); OVERLOAD, WINDOW_OVERLAP, ORDER_INFEASIBLE with the gold's ids; executions' status fold; commutes. Not needed: C6 (windows are the scheduling's own local minutes), C5 (a scheduling stays planned whatever happens to its route), located pings.
  - **R7:** `commute_trips.trip_id` → `commute_id` (GraphQL `tripId` → `commuteId`, `dispatchCommuteTripByCommuteId`, `COMMUTE_ID_*`). Documents changed: `apps/dashboard/src/components/onboard/graphql.ts` (`onboardSurveyHistory`), `onboard/survey-history.ts`. `commutes.has_open_trip` keeps its name (not `trip_*`; a candidate for R7).
- **Read-your-writes:** `dispatch_warnings` is in gql-api `CONSISTENCY_SCHEMAS` (the planner assigns, cancels, sets durations, then re-reads `listDispatchWarnings`). `fieldOpsCommutes`, `listDispatchExecutions`, `listDispatchWarnings`, `fieldOpsNetworkDay` and `onboardSurveyHistory` become CONSISTENT.
- **GraphQL:** the dispatch types' diff is the rename only; `check:graphql` passes (401 dashboard, 21 observer).
- **Tests** (`test/DispatchWarnings.pg.test.ts`, 3): the warnings' rules (overlap, overloaded island, touching windows apart, duration aspect, infeasible order and its removal, removed assignee, cancellation, the onboard estimate); executions and commutes (in progress, aborted, completed, open and canceled commutes, a cancellation takes them out); late reference events (the plan's acts before or after the field's give the same rows; a replay gives them again).
- **Dev comparison** (the kept parity check, R1: `dispatch-warnings-parity.ts`, SQL from `public.events`, islands by the gold's anti-join rule, `EXCEPT` both ways): `fr_day_load` 27 = 27, `warnings` 0 = 0, `executions` 17 = 17, `commutes` 10 = 10, `commute_trips` 11 = 11; 0 differing each way. Dev has no cancellations, removed assignees, duration aspects or execution orders and no overlapping windows, so those are covered by the tests only.
- **The bridge (dev only, never ships):** `packages/pg-trickle-projector/src/projections/DispatchWarnings.ts` keeps only the bronzes it owns that unported projections read (17 tags, with the terminal decoder and the shared silver overrides); its intermediates and golds are gone (no unported reader; `survey_states` reads the new `executions`). It goes with wave 5.

### Wave 3B (done): location history, field ops, users devices, field usage

- **`LocatedPingsProjector`, version 2** (replayed; C2: still the one copy of the pings).
  - Each ping keeps its device (its login's; null for an unknown-device login), with an index on `(user_id, recorded_at)`.
  - `survey_windows` gains each window's auth user and project, and identification and questionnaire windows (`survey_kind` IDENTIFICATION, QUESTIONNAIRE) with their ends in `window_ends`. Only ONBOARD and FREQUENCY windows bind readings (`survey_window_bounds`): a response or an identification survey never closed would claim every later ping, and nothing reads them.
  - New reference tables: `designations`, `designation_removals` (membership), `assignments` (the scheduling's tag, project, local date and times, terminal), `networks` and `projects`, with the view `project_zones` (C6: a network survey project's zone is its network's, the one set on `NetworkModelCreated`, else its first project's, as `NetworkModelProjector` reads it; a project without a network keeps its own).
  - After the replay on dev, wave 1's and 2A's outputs are byte-identical (readings 1,009, traces 8, the onboard views and trackpoints, `frequency_surveys.surveys`; md5 before and after).
- **`location_history`**: runner views over `located_pings` (`location-history-views.ts`), the golds' names, columns, types (`gps_point geometry(Point,4326)`) and comments: `location_pings`, `survey_intervals` (ONBOARD, FREQUENCY, QUESTIONNAIRE, as the gold had them: the dashboard knows three survey types; identification windows are recorded but stay out), `fr_status_facts` (the zone by C6), and the functions `fr_status_at`, `fr_day_bounds` (the project's local day in its network's zone), `fr_trails_at`. `survey_states.current_field_researcher_status` is unchanged and reads `fr_status_facts`.
- **`field_ops.spike_proximity_flips`**: a runner view over `located_pings` (pings, identification assignments, zones) and `network_model.terminals` (centroids); windows absolute in the project's zone (C6). **`prev_proximity` is dropped**: it was a pg_trickle workaround (8667f37a6), the schema is not exposed, and nothing reads it.
- **`UsersDevicesProjector`** (declared-only): `logins` and `app_reports` as insert-once facts (the user resolved at projection), and the seven golds as plain views over them (`mobile_devices`, `user_mobile_devices`, `active_user_devices`, `user_devices`, `device_login_history`, `device_users`, `observer_app_levels`). First and latest logins break ties by id.
- **`FieldUsageProjector`** (declared-only): projects (organization, name, type, network, zone), networks, commitments (date and minutes from the payload), cancellations, traffic-count surveys, posts and removals, onboard starts and ends, as facts; `shifts`, `billable_shifts` and `usage_monthly` as views (real `@notNull` tags kept). Onboard is dated in the network's zone (C6); an onboard survey bills from its trip's end, else its abort.
- **GraphQL:** every type of the four schemas is unchanged against the last complete schema (wave 1's); HEAD's `schema.graphql` had lost `CurrentFieldResearcherStatus` (regenerated mid-restart), and the regenerated file restores it. `check:graphql` passes (401 dashboard and 21 observer documents). Not read-your-writes: no `CONSISTENCY_SCHEMAS` change.
- **Tests:** `test/LocationHistory.pg.test.ts` (2), `test/UsersDevices.pg.test.ts` (1), `test/FieldUsage.pg.test.ts` (4): the interval open until its end in either order, a removal, identification windows without intervals or readings, C6 for a second project on the network, the scrubber functions, the field-ops flips, late reference events and replays giving the same rows; devices by time not arrival, relationships, app-level ties; commitments, cancellations, live posts, measured onboard with its end projected late, the monthly rollup.
- **Dev comparison** (the kept parity checks, R1: `location-history-parity.ts`, `users-devices-parity.ts`, `field-usage-parity.ts`, SQL from `public.events`, `EXCEPT` both ways), every relation 0 and 0:
  - pings 3,264 (= the 3,264 `UserLocationCaptured`, 77 % of dev's 4,220 events; the pg_trickle gold held 53,183 distinct rows, stale across reseeds), survey intervals 41, FR status facts 35, field-ops flips 14;
  - mobile devices 28, user–device rows 28, app levels 0 (dev has no reports: covered by the test);
  - billable shifts 30, monthly rows 6.
  - Survey intervals, flips, devices, user–device rows, shifts and monthly rows also equal the old pg_trickle rows (md5).
- **No dev bridge:** no unported projection reads these projections' relations by name. Their shared silvers re-homed (`evt_organization_created`, `evt_traffic_count_*` to `platform_stats_int`), which re-created 43 stream tables in `platform_stats`, `admin_areas` and `activity`; all exist and are populated. That deploy's closing refresh failed on the known frozen-group error ("INSERT has more expressions than target columns"); it is non-fatal, and the next deploy with no change skips the refresh.
- **Freshness (SLA §6):** `users_devices` NEAR; the `location_history` and `field_ops` views inherit `located_pings` (NEAR, 10 s); `field_usage` ANALYTIC. The feed agent wires `.freshness()`.

### Wave 4A (done): network history and activity

- **One rule for the acts** (`network-acts.ts`): per tag, the acts an event is, as the pg_trickle `nh_*_acts_raw` unions had them (same acts, columns and values; payload values read as SQL read them, `payload->>'x'`, so `evidence` is the same text). What the SQL joined is looked up through the DAG (every link is a parent); an act whose link does not resolve is left out. ENDING_RETRACTED is placed by C5 (`livenessFact` on the retraction and on the ending it names: the kind gives the table, a direction's and a stopping location's acts are their route's and area's). Both projectors read it, so Activity never reads `network_history`.
- **`NetworkHistoryProjector`** (schema `network_history`, declared-only, NEAR in the freshness SLA):
  - **Exposed tables** (the golds' names, columns, types, smart tags, comments; real primary keys, real NOT NULL where the gold had `@notNull`): `route_acts`, `terminal_acts`, `stop_area_acts`, `operator_acts`, `vehicle_type_acts`, `demand_period_acts`, with the panels' `(subject, occurred_at DESC)` indexes. `network_workspace.changes` reads them as before.
  - **Facts** (`@omit`): `routes`, `directions`, `route_absorptions`, `conclusion_retractions`, `demand_period_events`.
  - **One insert per act**, the actor as the auth user (an act whose actor is no account is left out, as the gold's join did). **Recomputes** (`network-history-sql.ts`): per route, the DOCUMENTED shape (loop; two-way when the way back is documented with it, d74e3b401, also when the way back is projected later) and the DIRECTION_ABSORBED rows that are the route's own absorption; per act, `retracted_at` (the first retraction, set whichever comes first); per demand period, its acts with their before and after.
  - 8d0f310d5's acts kept: ALTERNATIVE_SHORT_NAME_DOCUMENTED ("also goes by 03"), RENAMED, FORMALITY_ASSERTED with `since`.
- **`ActivityProjector`** (schema `activity`, declared-only, ANALYTIC):
  - **Exposed tables:** `activity_days`, `activity_weekday_hours` (the golds'; real primary keys; the project index kept).
  - **Facts** (`@omit`): `networks`, `projects` (zones), `counted_rows` (one per act, survey started, survey received, verdict: network, project, series, person, moment in UTC), `route_absorptions`, `verdict_retractions`, `observations`, `observation_links`, `observation_rejections`, `rejection_retractions`.
  - **Recompute per network** (`activity-sql.ts`; the plan said network × day, but a zone set late moves every day, and a network is small): standing verdicts only; observations processed at the first standing rejection, else when the last open end was linked; people per project and once per network (`*`).
  - **C6, changed:** every row is placed in the network's zone (set on `NetworkModelCreated`, else its first project's, else UTC). pg_trickle placed survey rows in their project's zone. On dev the two are the same (Africa/Cairo).
- **No runner views**, no reader outside GraphQL (Martin, postgres_exporter, geo-loader) names either schema.
- **No `@primaryKey` tag beside a real primary key:** the tag and the constraint made PostGraphile define `routeActById` twice ("naming conflict… Recoverable error" in gql-api's log; `trafficCountSessionQualityById` and `onboardSurveyStopById` show the same for the earlier ports). The real key alone gives the same GraphQL.
- **GraphQL:** against HEAD, every `RouteAct`, `TerminalAct`, `StopAreaAct`, `OperatorAct`, `VehicleTypeAct`, `DemandPeriodAct`, `ActivityDay` and `ActivityWeekdayHour` type, field and relation is unchanged (968 lines compared). Not read-your-writes: `network_history` is NEAR but "not waited on, re-read at the horizon" (SLA §6), `activity` ANALYTIC; no `CONSISTENCY_SCHEMAS` change.
- **Tests:** `test/NetworkHistory.pg.test.ts` (4): one row per act, the auth actor, "also goes by 03", the documented shape (one-way, two-way, the way back projected later); C5 endings (a discontinuation retracted later: `retracted_at` and ENDING_RETRACTED; a direction absorbed with its route); demand periods' before and after out of order; a replay. `test/Activity.pg.test.ts` (2): acts, fieldwork and people per project and network; the punchcard in Cairo time, not UTC (C6); a verdict retracted later leaves; an observation half-linked, rejected, the rejection retracted, then fully linked; a replay and a fresh projector give the same rows.
- **Dev comparison** (the kept parity checks, R1: `network-history-parity.ts`, `activity-parity.ts`, SQL from `public.events`, `EXCEPT` both ways; evidence compared as jsonb, and text-equal to `payload->>'evidence'`): `route_acts` 8 = 8, `terminal_acts` 17 = 17, `operator_acts` 2 = 2, `vehicle_type_acts` 1 = 1, `stop_area_acts` 0 = 0; `activity_days` 16 = 16, `activity_weekday_hours` 10 = 10; 0 differing each way. The series totals equal the old pg_trickle gold's. Dev has no stop areas, demand periods, endings, retractions, absorptions or open identification observations: those are covered by the tests only.
- **No dev bridge:** no unported projection (`network_confidence`, `platform_stats`, `sampling_target_progress`) reads `nh_*`, `act_*` or the golds by name; Activity read `terminal_entities` and `ps_*`, and it is gone. The deploy pruned both projections' stream tables (`network_history_int`, `activity_int`), and the shared silvers re-homed.

### Wave 4B (done): network confidence and sampling target progress

- **`NetworkConfidenceProjector`** (schema `network_confidence`, declared-only, NEAR in the freshness SLA):
  - **Facts** (`@omit`, insert-once, resolved through the DAG when projected): `terminals`, `routes` (network = the origin terminal's; `any_operator` for independent drivers; the documented short name), `directions`, `route_names` (corrections and renamings), `route_alternative_numbers`, `endings` and `conclusion_retractions` (C5, `livenessFact`, for routes, terminals and directions), `horizon_settings`, `onboard_trips`, `reassignments`, `frequency_watches`, `survey_rejections`, `verdict_retractions`, `observed_routes`, `identification_starts`, `identifications`, `identification_links`, `identification_rejections`, `rejection_retractions`.
  - **Recompute per network** (`network-confidence-sql.ts`), whole, after any fact of it: `identified_route_sightings` (`@omit`; 8d0f310d5's rule: same ends and a live direction, vehicle type, operator or independent drivers, the number by `routeNumberSql` against the current short name or an alternative; rejections that stand never count), then the exposed `entity_sightings`, `entity_evidence`, `entity_timeline`, `staleness_horizons` (the golds' names, columns and types; real primary keys, no `@primaryKey` tag; `@omit create,update,delete,all,many` as before), then the precomputes.
  - **Precomputes (open data performance §4):** P5 `routes_by_class` (`@omit`; per network: `routes_live` = the route and both its terminals still in the network by C5, `routes_exited`, `routes_seen`, `routes_source`, `routes_reported`, `routes_documented`, `seen_at timestamptz[]` newest first, `last_seen_at`, `horizon_months`); P0 `network_versions (network_model_id, version bigint)`, a hash of the network's evidence, timeline, sightings and horizon (changes exactly when they change, the same on a replay; summable into the ETag).
  - **Indexes (§3):** `entity_evidence (entity_id)` PK (not `(entity_kind, entity_id)`: the PK column set is the GraphQL key, and route and terminal ids never collide); `entity_evidence_network (network_model_id, entity_kind) INCLUDE (entity_id, last_seen_at, last_reported_at, has_source, exited)`; `entity_sightings (entity_id, project_id)`, `(network_model_id)`; `entity_timeline (network_model_id)`; `staleness_horizons`, `routes_by_class` PK on the network.
  - **Runner views** (`network-confidence-views.ts`; they read `now()`): `entity_confidence`, `route_confidence`, `terminal_confidence`, `network_summary` and `network_summary_at`, as the pg_trickle `.rawSql` had them (same text, comments and tags), and P5's read, `route_level_counts` (`@omit`; one row per network: `routes`, `routes_seen`, `routes_stale`, `routes_source`, `routes_reported`, `routes_documented`, `last_seen_month`, `last_seen_at`, `horizon_months`). Dropped before the deploy after the publication and workspace views, created once the projector's tables exist.
  - **Changed:** C5 for every ending (the `*Retracted` and `RouteAbsorbedAsReturnDirection` endings could not be un-said in SQL; the commands never retract them); a trip reassigned twice is on its latest reassignment's route (pg_trickle made a sighting per reassignment). C6 does not apply (nothing binned by time of day), nor C8 (no stops counted).
- **`SamplingTargetProgressProjector`** (schema `sampling_target_progress`, declared-only, NEAR):
  - **Facts** (`@omit`): `networks`, `projects` and the view `project_zones` (C6: the network's zone, else its first project's, else the project's own; pg_trickle used the project's), `survey_starts` (module, the scheduling's project, the direction: a `DirectionDocumented` scheduling's destination; on `OnboardSurveyScheduled`, its stored `direction` (way back → the route's origin) or `towardsTerminal`, else the destination; a frequency start's observed direction), `acceptances`, `verdict_retractions`.
  - **Exposed table:** `coverage_survey_completions` (the gold's columns and tags; real PK), recomputed per acceptance and per network (a zone), indexed `(project_id, module, day_of_week, route_id, towards_terminal_id, minute_of_day)` for the range join.
  - **The solver copy is gone** (audit §2): `st_cov_blocks`, `st_cov_block_segments`, `project_routes`, `coverage_block_progress`, `effective_route_coverage` and `route_coverage_window` are runner views (`sampling-target-progress-views.ts`) over `coverage_targets` (`coverage_blocks`, `coverage_block_segments`, `project_directions`, `descopes`) and the completions, with the golds' columns, types and smart tags; two `@omit` helpers, `applicable_blocks` and `route_block_progress`.
  - **Changed:** a descoped direction's blocks are the solver's (total 0, the project's shape where it has none of its own), so `coverage_block_progress` and `st_cov_blocks` list them; `project_routes` follows the solver's scope rule (`project_directions`).
- **GraphQL:** every definition naming the 14 exposed types (242, with their connections, conditions, filters and orderings) and every line referencing them equal HEAD's; `networkSummaryAt` unchanged; no naming-conflict warning for them. `check:graphql` passes (401 dashboard, 21 observer). `schema.graphql` has no diff from this wave, so no codegen. Not read-your-writes (NEAR, "not waited on"): no `CONSISTENCY_SCHEMAS` change.
- **Open data (rule 5a):** `EXPLAIN (ANALYZE, BUFFERS)` on dev: `route_level_counts` by network is a PK index scan on `routes_by_class` (0.17 ms); `route_confidence` and `network_summary` by network are index-only scans on `entity_evidence_network` (with `enable_seqscan = off`; at 10 rows the planner seq-scans the one page); `publication.routes` and `.terminals` join the confidence by `entity_evidence_pkey`; `network_summary_at` reads `entity_timeline_network_idx` and `entity_sightings_entity_idx`.
- **Tests:** `test/NetworkConfidence.pg.test.ts` (3): the evidence and P5 counts (seen, source, hearsay, nothing; a reassigned trip; a rejection and its retraction); exits by C5 and their retraction; identification sightings ("m 01" is M1, "٠٣" by the alternative 03 on an independent drivers' route, an end linked later, a rejection and its retraction, a direction ended and restored); late reference events (a renumbering, two horizons out of order), a replay and a fresh projector. `test/SamplingTargetProgress.pg.test.ts` (2): onboard placed in Cairo time (not UTC), retraction and re-acceptance, a replay and a fresh projector; frequency on the observed direction.
- **Dev comparison** (the kept parity checks, R1: `network-confidence-parity.ts`, `sampling-target-progress-parity.ts`, SQL from `public.events`, `EXCEPT ALL` both ways): `entity_evidence` 10 = 10, `entity_sightings` 10 = 10, `entity_timeline` 10 = 10, `staleness_horizons` 0 = 0, `coverage_survey_completions` 1 = 1; 0 differing each way. Dev has no identification observations, horizons, endings, alternative numbers or coverage assertions: those are covered by the tests only.
- **No dev bridge:** no unported projection (wave 5) reads `nc_*`, `route_sightings`, `terminal_entities`, `exited_entities`, `stp_*`, `st_cov_*`, `erc_*`, `cbp_*` or the golds by name. The deploy pruned 65 stream tables (`network_confidence_int`, `sampling_target_progress_int` and both golds' sets).

### Wave 5A (done): headway analytics, demand profile, admin areas

- **`HeadwayAnalyticsProjector`** (schema `headway_analytics`, declared-only, ANALYTIC):
  - **Facts** (`@omit`): `networks`, `projects` (C6 zones), `periods`, `period_acts` (demand periods, either definition tag), `surveys` (a frequency survey's direction, project, network = its route's), `completions`, `abortions`, `verdicts`, `verdict_retractions`, `departures` (every boarding's departure), `departure_corrections`, `arrivals` (group size). Views `survey_states` (first completion and abort, standing verdict by surveyVerdicts.ts), `period_states` (latest act per attribute).
  - **Exposed tables:** `period_estimates`, `hw_project_period_estimates`, `route_models` (real keys; no `@primaryKey`/`@unique` tag; `period_estimates` keeps `UNIQUE (route_id, towards_terminal_id, period_id)`). The `local_*` and `hw_route_*` golds had no reader and are gone.
  - **Recompute per direction** (`headway-analytics-sql.ts`): the pg_trickle SQL, per direction, its expressions kept (method-of-moments Gamma, the plpgsql quantile functions transliterated from `headway-analytics/math.ts`, Silverman KDE, breakpoints). A period act, a project or the network recomputes the network's directions.
  - **C6, changed:** a direction's clock is its network's zone (pg_trickle: the earliest surveyed project's). **Also changed:** retracted verdicts do not stand; a survey's first completion.
  - **P9 / rule 5a:** `period_estimates.network_model_id` (the only GraphQL change: `PeriodEstimate.networkModelId`), `period_estimates_public` (network, route, towards, window start, partial on sufficient) and `period_estimates_direction_idx`; `network_versions` (P0). `publication.headways` and the floor report's held-back count read the network from the estimate; a public direction only filters it.
- **`demand_profile`: runner views** (`demand-profile-views.ts`), not a projector: every figure is a sum over survey facts other projectors keep by rules that must not be restated (corrected stop counts, loads in seats, kept trace distance), so `demand_bins`, `period_volume`, `service_hour_coverage` and `demand_dates` (the golds' columns, types and tags) read `frequency_surveys` (`session_facts`, `vehicles`, `passenger_events`), `onboard_surveys` (`survey_facts`, `onboard_survey_stops`), `located_pings` (`survey_traces`; `project_zones` for C6) and `demand_periods.demand_periods`. Grouped and partitioned by network first, so a read reads one network (4 ms on dev). Changed: C6; a vehicle's departure is its latest boarding's (frequency_surveys' rule). If it grows slow, it becomes a composed projector (wave 5B's `composed-projector.ts`).
- **`AdminAreasProjector`** (schema `admin_areas`, declared-only, ANALYTIC; `VehicleStoppedEnRoute` bulk):
  - **Facts:** projects (kind, network, city, zone, area), area unit acts and renames, terminals and boundary acts, stopping locations, C5 endings and conclusion retractions, zones and their geometries, onboard surveys, stops, tallies, count corrections, verdicts and retractions.
  - **Cheap by design** (project_areas was 34 % of pg_trickle's refresh work): point-in-polygon once per entity location (`points.areas_computed`, `point_areas`); a project's unit list (`project_units`, ids only) rebuilt only when its signature changes (declared units, or a legacy region box); districts once per unit and project; per-unit counts sparse (`area_counts`, `area_rides`). Polygons, names and subtypes are read from `geo.areas` by key at read time.
  - **Exposed tables:** `district_rules`, `terminal_areas`, `project_regions` (geo-loader reads it), `project_cities`, `area_unit_entities`, `area_outside_counts`, `legacy_area_suggestions`. **Runner views** (a declared view reads only its own schema): `entity_areas`, `project_areas`, `area_names` (over geo) and `area_onboard_rides` (over `onboard_surveys.survey_facts`), `admin-areas-views.ts`.
  - Boardings and alightings as corrected by wave 1's rule (latest correction stating the count, else the tallies' sum), recorded here; standing verdicts by surveyVerdicts.ts; liveness by C5.
  - **The geo load:** `admin-areas-restate.ts`: the runner restates every project when `geo.loads` has a newer load than `admin_areas.geo_state` (at start, every 5 minutes; it replaces `refreshAfterGeoLoad`, removed), and `POST /api/projectors/admin_areas/restate-all` (console; `PROJECTOR_ACTIONS_TOKEN` when set). One advisory lock per schema serializes it with the projector's recomputes.
- **The geo schema** moved out of the platform_stats declaration into `apps/projectors-runner/src/geo-schema.ts`: the runner creates it (and geo-loader's grants) before the deploy; the admin areas projector's `.escape` too. Idempotent without locks on a loaded database (a lock wait on `ALTER TABLE geo.area_tiling` was the first version's mistake). `PlatformStats.ts` names the geo tables only.
- **pg_trickle:** with admin_areas gone, the onboard surveys dev bridge lost its last reader; `analyticsProjections` is empty (the deploy prunes everything; only the runbook's probes remain). No wave 5A bridge was needed: wave 5B ported every reader of `hw_*`, `local_*` and `dp_*`.
- **GraphQL:** against HEAD, every type of the three schemas is unchanged but `PeriodEstimate.networkModelId` (and its filter, order and aggregate entries). `check:graphql` passes (401 dashboard, 21 observer); `read-models` current. Not read-your-writes.
- **Tests:** `test/HeadwayAnalytics.pg.test.ts` (3): the fit to 6 decimals against `headway-analytics/math.ts`, a period in Cairo time (C6), an empty, a renamed and an archived period, the project lens, the route model (KDE bandwidth, peak, capacity); a rejection and its retraction; late periods, passengers and completion, and a replay. `test/DemandProfile.pg.test.ts` (1): bins, dates, hours and period volume in Cairo time over the four projectors; a rejection. `test/AdminAreas.pg.test.ts` (1): over a synthetic geography (country ZZ): every unit per entity, unit lists, counts with corrected boardings, the tiled district rule, terminal areas, region, outside counts, names; a boundary correction and its retraction, a stopping location ended and un-ended (C5); a geo load (restate-all); a replay.
- **Dev comparison** (the kept parity checks, R1: `headway-analytics-parity.ts`, `demand-profile-parity.ts`, `admin-areas-parity.ts`, SQL from `public.events` and geo, `EXCEPT` both ways, statistics to 6 decimals): `period_estimates` 0 = 0, `hw_project_period_estimates` 0 = 0, `route_models` 1 = 1; demand bins (network × weekday × bin) 14 = 14 (16 direction bins, as pg_trickle had); `entity_areas` 69 = 69, `project_areas` 16,508 = 16,508, `project_regions` 4 = 4, `area_unit_entities` 4 = 4, `area_outside_counts` 0 = 0, `area_onboard_rides` 13 = 13; 0 differing each way. Dev has no demand periods, no passenger arrivals, no corrections, no stop areas or stopping locations, no declared area with loaded polygons: the estimates, the fits, period volume, tiled districts and C5 for admin areas are covered by the tests only.

### Wave 5B (done): onboard OD, stop activity, typical day, stop heatmap, platform stats, questionnaire progress

- **Composed projectors (new, `composed-projector.ts`, `composed-cores.ts`).** OD, stop activity and typical day read a survey's stops with their counts as corrected, its load, its standing verdict, its kept path, the stop area each stop was made in (C8, absorptions) and its GPS trace: rules other projectors own. Restating them would let them drift; reading those schemas breaks rule 2. A composed projector keeps, in its own schema, a copy of another projector's tables and runs that projector's own handlers and recompute SQL over it (a "core": every relation `@omit`, smart tags and comments dropped). The cores' restates become `pending_scopes` rows; one restate per batch runs the cores' recomputes in a fixed order, then the projector's `derive`, so a derivation always reads the cores after every change of the batch, once per batch. Its version is its own plus its cores' (a core's bump replays it). Cores: onboard surveys, frequency surveys, located pings, and a small zones core (C6, `network_zones`). Cost: each copy replays its core (seconds on dev); C2 holds for the shipped data (one located-pings table read by the views), but stop activity keeps a copy of the pings for its raw-trace passes. **Owner decision (2026-10-16): keep the copy for now** (production holds few pings); if the volume grows, the located pings projector derives the passes itself and stop activity copies only that small table.
- **`OnboardODProjector`** (`onboard_od_analytics`, ANALYTIC, version 1): cores onboard + zones; own facts the network's demand periods (`od_period_acts`, view `od_demand_periods`: the latest act of each). Recompute per NETWORK (the p95 match cutoff is the network's): calibration, matched visits, trip fits (IPF kernel `od_fit_matrix` / `od_estimate_decay` in the escape, checked against `onboard-od/math.ts` in the test), flow profiles, trip flows, `route_period_od`, `od_project_route_period_od`. Changed: C6; the nearest stopping location is the 8 nearest by planar distance (GiST), then the nearest on the sphere, ties by id. **Open data:** P8 (`network_model_id`, `origin_stop_area_id`, `dest_stop_area_id` on `route_period_od`, `@omit` + `@behavior -*`), §3 indexes (`route_period_od_cell_idx` unique NULLS NOT DISTINCT, `route_period_od_public`, `route_period_od_direction`), P0 `network_versions`. Version 1 dropped version 0's copy of the demand periods core (its enum `demand_period_basis` collided in GraphQL with `demand_periods`', and stopped gql-api's re-introspection for a few minutes).
- **`StopActivityProjector`** (`stop_activity`, ANALYTIC): cores onboard + located + zones; own facts each direction's traces and stop-area assertions. Per SURVEY its passes (`stop_area_passes`, the gold plus internal per-pass columns), per NETWORK the cells, nearby unmatched stops and **P4 `stop_area_activity`** (the public stops read it by key) and P0 `network_versions`. pg_trickle's pass rules kept (traced from the kept path when it merges, else the raw trace; 300 m same-pass; inferred from the 20 m sequence ± assertions; time interpolated between timed points). C6, C8. §3 index `stop_area_passes_accepted`.
- **`TypicalDayProjector`** (`typical_day`, ANALYTIC): cores onboard + frequency + zones; own facts the route ends. Recompute per NETWORK of the four bins tables, pg_trickle's rules (demand profile's eligibility) over the cores. C6, C8.
- **`stop_heatmap`**: a runner view (`stop-heatmap-views.ts`) over `onboard_surveys` stops, matches and facts, the gold's comment line for line; the Martin function `stop_heatmap.stop_density` kept as it was (re-created by the view module, grants to `projection_reader`). `StopHeatmapProjector.ts` (R6) is deleted.
- **`PlatformStatsProjector`** (`platform_stats`, `Freshness.of("5 minutes")`): facts from events (orgs, projects, sign-ups as the golds' tables; fieldwork items, ends, counting runs, directions surveyed, identification observations, frequency passengers) and own views `project_activity`, `project_field_researchers`, `weekly`. Runner views (`platform-stats-views.ts`) for what reads other schemas or `geo`: `project_gps`, `project_volume`, `project_places`, `project_places_unmatched`, `cities`, `totals` (gps_points = `count(*)` of `located_pings.pings`). Exporter names and columns unchanged; grants to `pg_monitor` (schema) and `routelab_geo` (`projects`) kept. Changed: an item with two ends ends at its first end, else its first abort.
- **`QuestionnaireProgressProjector`** (`questionnaire_progress`, NEAR): facts from events, recomputed per census PROJECT; the six golds as tables with real keys.
- **publication-views.ts:** `stops` reads P4 `stop_area_activity`; `od_pairs` reads the P8 columns (no `stop_locations` lookups) and its network from `route_period_od`; `networks.analytics_version` is the sum of the analytics projectors' checkpoints (P0, coarse; `pgtrickle.stream_tables_info` is no longer read).
- **GraphQL:** every type of the six schemas (637 compared, field by field with descriptions) is unchanged against HEAD. Internal columns of exposed tables need `@behavior -*` beside `@omit`: the aggregates plugin ignores `@omit`. `check:graphql` passes (401 dashboard, 21 observer); `read-models --check` current. No `CONSISTENCY_SCHEMAS` change.
- **Tests** (`@effect/vitest`, `PROJECTOR_IT=1`; fixtures `test/onboard-analytics-fixtures.ts`): `OnboardOD.pg.test.ts` (1: accepted only, late stopping locations, the matrix equals the TS kernel, periods and archival, a discontinued location and its retraction (C5), replay and a fresh projector, the acceptance retracted); `StopActivity.pg.test.ts` (2: inferred → raw → kept line, late pings, C8, nearby stops, P4, rejection and its retraction, replay, fresh; the sequence with assertions and a new trace); `TypicalDay.pg.test.ts` (2: area and unmatched bins, C8, rejection, replay, fresh; terminal supply in Cairo time, C6); `PlatformStats.pg.test.ts` (2); `QuestionnaireProgress.pg.test.ts` (1: a late rejection retraction, a late quota, a canceled worked shift, replay, fresh).
- **Dev comparison** (the kept parity checks, R1, SQL from `public.events`, `EXCEPT ALL` both ways; shared CTEs `analytics-parity-sql.ts`): `onboard-od-parity.ts` calibration 0 = 0, matched stop visits 8 = 8, route_period_od 0 = 0; `stop-activity-parity.ts` (stops per trip and area, nearby stops, cells and P4 from the passes) 0 = 0 each; `typical-day-parity.ts` area bins 0 = 0, direction bins 0 = 0, unmatched stop bins 8 = 8, terminal bins 12 = 12; `stop-heatmap-parity.ts` 18 = 18; `platform-stats-parity.ts` projects 4 = 4, project activity 6 = 6, weekly 8 = 8, project volume 8 = 8 (KM_TRACED excluded), totals 1 = 1; `questionnaire-progress-parity.ts` zone counts 3, combos 6, need 3, planned shifts 6, shift counts 6, pace 1 on each side. 0 differing everywhere. Dev has no stop areas or stopping locations: OD's matrices, stop activity's passes and the area bins are covered by the tests only.
- **pg_trickle on dev after 5B:** the runner's deploy applies 0 statements; its first run with the empty set pruned the 190 stream tables left. What remains is the release's: the three probe stream tables (`public.zz_stsetsrid_probe`, `public.zz_geomtype_probe`, `zz_probe.geomtype_probe`), the empty `*_int` schemas, `trickle_projector`, the extension. The dev bridges (onboard surveys, frequency surveys, dispatch warnings, counting results, 5A's headway and demand profile) are out of `analyticsProjections`; their files go with the package (R6).

### Waves 2–5: worst in production first

"Worst" weighs three things:
- how much the dashboard reads the schema daily (operations in `read-models.generated.ts`);
- how big and fragile its pg_trickle graph is (stream tables on dev);
- known failures.

Because all of it ships in one release, the order inside the plan matters for dev and for which agent does what. It also lets a wave end at a consistent state that can be committed.

Every one of the 21 projections in `analyticsProjections` is listed once:

| Wave | Projection (stream tables on dev; dashboard ops) | Becomes | Tables / views | Exposed names |
|---|---|---|---|---|
| **1 (done)** | `onboard_surveys` (62; 26) | `OnboardSurveysProjector`, `LocatedPingsProjector`, runner views | above | all kept |
| **2A (done)** | `frequency_surveys` (17; 20): the review queue, the twin of onboard | `FrequencySurveysProjector` (C1 facts and shapes; its windows and traces in `located_pings`, `survey_kind = 'FREQUENCY'`) | facts `session_facts`, `vehicle_facts`; shapes; exposed as runner views `surveys`, `vehicles`, `passenger_events` | kept; the `gps_trace_linestring` type rewrite on every deploy goes with the declaration |
| 2 (done) | `traffic_count_results` (30; 6) | `TrafficCountResultsProjector`, recomputed per counting day (survey) | `counting_session`, `counting_run`, `counting_window`, `counting_window_coverage`, `counting_interval_volume`, `counting_session_quality`, `counting_location_day` (a table: the collected-data page reads it) | kept |
| **3A (done)** | `dispatch_warnings` (44; 5): field ops, daily | `DispatchWarningsProjector`, recomputed per scheduling; the scheduling facts it needs as its own reference tables (never `dispatch.*`) | the five golds as tables | **rename** (audit R7): the `trip_*` columns mean a commute; they become `commute_*` in the port, listed in its PR with the dashboard documents changed |
| 3 | `location_history` (12; 3): broken (duplicate ids) | views over `located_pings` (C2): pings by user and project, survey intervals from `survey_windows` (identification, frequency and questionnaire windows added), the latest fix per researcher; project membership and the network's zone (C6) as small reference tables in `located_pings` | views `location_history.location_pings`, `survey_intervals`, `fr_status_facts`; `survey_states.current_field_researcher_status` unchanged | kept |
| 3 | `field_ops` (6; 0 GraphQL, the field-ops page by name) | a runner view over `located_pings.pings` and `network_model.terminals` | view `field_ops.spike_proximity_flips` | kept |
| 3 | `users_devices` (12; 5) | `UsersDevicesProjector`: logins and devices as upserts | the seven golds as tables | kept |
| 3 | `field_usage` (16; 2) | `FieldUsageProjector`, recomputed per user × day (network zone, C6) | the two golds | kept |
| **4** | `network_history` (54; 11): the workspace, the biggest graph | `NetworkHistoryProjector`: one insert per act; session numbering stays in the `changes` view | as the golds | kept |
| 4 | `activity` (21; 3) | `ActivityProjector`, recomputed per network × day; reads its acts from events, not `nh_*` | as the golds | kept |
| 4 | `network_confidence` (20; 13): the cause of dev's freeze | `NetworkConfidenceProjector`, recomputed per network; liveness by C5 | as the golds | kept |
| 4 | `sampling_target_progress` (45; 8) | `SamplingTargetProgressProjector`: blocks × survey outcomes, recomputed per scope. The block ids are the coverage solver's (`coverage_targets`, imperative): a runner view joins them; its SQL solver copy goes (audit §2) | as the golds | kept |
| **5** | `headway_analytics` (26; 8): failed in production before | `HeadwayProjector`, recomputed per direction × period (network zone) | `period_estimates` and the fits; `local_*` and `hw_route_*` (no reader, `@omit`) become internal or go; `period_estimates_direction_idx` declared | kept |
| 5 | `demand_profile` (15; 3) | `DemandProfileProjector`, recomputed per direction × period; the eligibility rule ("completed, departed, not rejected") exported from `onboard-surveys-sql.ts` as SQL fragments and TS predicates, not restated | as the golds | kept |
| 5 | `onboard_od_analytics` (16; 7): failed in production on 2026-09-29 | `OnboardODProjector`, recomputed per direction | as the golds; the deferred `(route_id, towards_terminal_id, period_id)` indexes declared | kept |
| 5 | `stop_activity` (15; 4) | `StopActivityProjector`, recomputed per stop area × direction (C8) | as the golds | kept |
| 5 | `typical_day` (6; 1) | `TypicalDayProjector`, recomputed per direction × day type (C6, C8) | the four `*_bins` | kept |
| 5 | `stop_heatmap` (1; Martin tiles) | a runner view over `onboard_survey_stops`, `onboard_survey_stop_matches` and `survey_facts` (`ST_SnapToGrid` per network, unmatched counted; C8); the `stop_heatmap.stop_density` tile function kept as is. The disabled `StopHeatmapProjector` is deleted | view `stop_heatmap.stop_density_cells` | kept |
| 5 | `admin_areas` (38; 12) | `AdminAreasProjector`, recomputed per project, and per area on a `geo` load (`restate-all`) | as the golds | kept |
| 5 | `platform_stats` (38; Grafana `routelab-platform`, postgres_exporter, geo-loader) | views over projector tables where cheap (`project_gps` = sum of `located_pings.survey_traces`), a small projector for the rest | `totals`, `projects`, `project_activity`, `project_places`, … as today | kept (the exporter's SQL and the geo-loader read them) |
| 5 | `questionnaire_progress` (24; 2) | `QuestionnaireProgressProjector`, recomputed per zone | as the golds | kept |
| **retire** | pg_trickle | — | the package, the runner's deploy code, the CNPG config, the extension | — |

**C5 is done (wave 3A):** the liveness rule is exported; wave 4's agents start from it.

**Frequency wave (2), noted for later, not built now** (legacy import v2 design): a projector over frequency surveys will flag, for review, sessions whose GPS lies 500 m to 2 km from the departure terminal. It reads `located_pings.survey_readings` (`survey_kind = 'FREQUENCY'`) and the terminal's position. Leave room for it in the frequency facts (a `gps_terminal_distance_m` column, or a separate small projector); don't build the flag in wave 2. *(Wave 2A: room left. Each survey's departure terminal and arrival fix are in `session_facts` and `session_shapes`. Note that the design reads the fix from `ArrivedAtTerminal.gps`, not from the readings.)*

### Two agents in parallel: the pairs

The new projectors read only events, so **any two ports are independent in code**. They meet in four places:
- **Shared registration files:** `index.ts` (`declaredOnly`, `enabledProjectorsById`, priorities), `declared-projectors.ts`, `analyticsProjections`, gql-api `schemas.ts`, and `generated/rows.generated.ts`, which is regenerated once after both agents are done.
  - Each agent leaves these files to the orchestrator, or edits them last with targeted edits.
- **`LocatedPingsProjector`:** wave 2 (frequency) and wave 3 (location history) both add windows. They are in different waves, so they never edit it in parallel.
- **The dev deploy:** removing a projection from `analyticsProjections` must not leave an unported reader that names one of its intermediates (the compile fails, and the deploy, now non-fatal, applies nothing). The table below says, per pair, who removes what and when.
- **The heavy commands:** one typecheck, codegen or vitest at a time (the flock), and at most two heavy agents.

| Wave | Agent A | Agent B | Order between them on dev |
|---|---|---|---|
| 2 | `frequency_surveys` | `traffic_count_results` | Independent. A keeps a bridge (`frequency_surveys_int`: `freq_departures`, `vehicles`, `freq_vehicle_survey`) for `demand_profile` and `platform_stats` until wave 5, as wave 1 did. |
| 3 | `dispatch_warnings` | `location_history`, `field_ops`, `users_devices`, `field_usage` | Independent. Their readers use only shared `evt_*` bronzes, which re-home to the next declaring projection. B starts from `LocatedPingsProjector`, after wave 2's frequency windows. |
| 4 | `network_history`, `activity` | `network_confidence`, `sampling_target_progress` | `activity` reads `network_confidence.terminal_entities`, so A ports `activity` before B removes `network_confidence`, or both land in one dev deploy. Both start after C5. |
| 5 | `headway_analytics`, `demand_profile`, `admin_areas` | `onboard_od_analytics`, `stop_activity`, `typical_day`, `stop_heatmap`, then `platform_stats`, `questionnaire_progress` | Readers before sources: `stop_activity` and `typical_day` read `demand_profile` and `onboard_od_analytics`, and those read `headway_analytics`. Simplest: wave 5 lands on dev as one deploy, and the onboard and frequency bridges go in it. |

### On dev, wave by wave

The runner does it at its next start:
1. pg_trickle's deploy (with `prune`) drops the stream tables that a port removed from `analyticsProjections`.
2. The ported projector's setup creates its tables, and it replays from 0.
3. The runner views are re-created after both.

**What stays broken on dev:**
- **Every unported projection.** The atomic group has been frozen since 16:30 (20 of 21 projections with failing members). It is listed as "broken until wave N" (table above) and is not repaired.
- **Where a port removes intermediates that an unported reader needs by name:** either keep them in a bridge (wave 1's pattern; wave 2's frequency bridge), or take the reader out of `analyticsProjections` as well. In that case it is pruned and listed as broken until its wave.

### Also in the release (owner, 2026-10-15)

- **The shared feed** (`2026-10-15-shared-feed-pubsub-implementation.md`), behind `PROJECTOR_FEED`, measured on dev first; the release turns it on.
- **The freshness SLA** (`2026-10-15-projector-freshness-sla.md`, all Decide items accepted): every projector declares `.freshness()` (INTERACTIVE 1 s / NEAR 5 s / ANALYTIC 60 s); T1–T4 land with the feed; **T5–T7 land with the release** (generated freshness map → derived `CONSISTENCY_SCHEMAS` and request budgets, stale-with-marker past the budget, eventual re-reads timed from the requirements); T8 (Grafana, `projector-late` and burn-rate rules) after. New ports declare their tier from §6's table.

### Release step 1 (done on dev, 2026-10-16): renames, vocabulary, dead code

The release's code work, step 1. Built and verified on dev (every projector at the head, every kept parity check 0 missing / 0 extra); the schema and extension drops are the owner's (the runbook below, "Dev and production: the cleanup SQL").

**1. Projector and schema renames (owner-decided).**
- `coverage_targets` → **`sampling_targets`**: `SamplingTargetsProjector.ts` (id, schema, name; `SamplingTargetsRows`), `sampling-target-progress-views.ts` (its sources and `@foreignKey` targets), gql-api `EXPOSED_SCHEMAS`, `CONSISTENCY_SCHEMAS` and `NULLABLE_FOREIGN_KEYS`, `@routelab/graphql-client` banner label, the dashboard's `read-model.test.ts`. The projector replays into the new schema at start (dev: 4,220 events, under a second; every table `EXCEPT ALL` both ways against the old `coverage_targets`: 0 / 0). GraphQL: only the schema-prefixed type names change (`CoverageTargetsCountRevision` → `SamplingTargetsCountRevision`, … `SamplingTargetsProjectionCheckpoint`; none is read by a document); `ActiveAssertion`, `CoverageBlock`, `DirectionCoverage`, `CoverageHistory`, … keep their names, as do the page `plan/coverage-targets` and the command `SetProjectCoverageTargets`. The old schema is dropped by the cleanup (below).
- `transit_patterns` → `demand_periods`: nothing in code named it any more; the leftover `transit_patterns` schema (its `projection_checkpoints` and `transit_patterns` table on dev) is dropped by the cleanup.
- The `DECLARED_PROJECTORS` switch is gone: `demand_periods` and `sampling_targets` are declared-only like every other port (`declared` in `index.ts`); the Tiltfile env entry, `declaredSwitch` and the `.old.ts` projectors with their old-vs-new conformance tests (`test/CoverageTargets.pg.test.ts`, `test/DemandPeriods.pg.test.ts`) are deleted; `feed.ts`'s `oldBuilderFreshness` lists only the old builders left.

**2. R7, vocabulary at the column level** (each with its GraphQL names; the dashboard and observer documents follow in the same step).
- `network_model.agencies` → **`operators`**, `agency_id` → `operator_id`, `agency_alternative_names` → `operator_alternative_names`, `agency_snapshots` → `operator_snapshots`, `agencies_as_of` → `operators_as_of`, `project_snapshot_agencies` → `project_snapshot_operators`; the same column in `identification_processing.observation_reported_services` and `od_pair_routes` (`observed_agency_id` → `observed_operator_id`, `agency_differs` → `operator_differs` in `observation_route_matches`), and in `network_confidence`'s internal `routes` / `identifications` (version 1, replayed). The event tags (`AgencyDocumented`, …), backlinks and commands are not renamed. GraphQL: `Agency` → `Operator` (`operators`, `operatorById`, `operatorAlternativeNames`, `projectSnapshotOperators`, `ProjectSnapshotOperator`, `OperatorSnapshot`); on `Route`, `RoutePair`, `ProjectSnapshotRoute`, `ProjectSnapshotRoutePair`, `ProjectSnapshotRouteDirection`: `agencyId` → `operatorId`, relation `agency` → `operator`; `OdPairRoute.operatorId` / `operator`; `ObservationRouteMatch.observedOperatorId` / `observedOperator` / `operatorDiffers`.
- `routes.vehicle_id` → **`vehicle_type_id`** (routes, route_snapshots, the as-of functions, route_pairs and the project snapshot views; `network_workspace.suspects`, `publication.routes`). GraphQL: `Route.vehicleTypeId`, relation `vehicle` → `vehicleType`, likewise on the pairs and snapshots; the composite accessor `routeBy…AndVehicleTypeIdAndOperatorIdAndRouteNumber`. A frequency survey's `vehicle_id` (a physical vehicle) stays.
- `onboard_surveys.onboard_surveys_with_validation` → **`onboard_surveys.onboard_surveys`** (it carries no validation; `surveys`, the audit's suggestion, would collide with `frequency_surveys.surveys` on the GraphQL type `Survey`, which PostGraphile resolves by introspection order). GraphQL: `OnboardSurveysWithValidation` → `OnboardSurvey`, `onboardSurveysWithValidations` → `onboardSurveys`, `onboardSurveyById`, `OnboardSurveyFilter`, `OnboardSurveysOrderBy`, `Project.onboardSurveys`, and every `@foreignKey … references onboard_surveys.onboard_surveys (id)` (`onboard_survey_validations`, `survey_states`, the readings, stops, matches).
- `dispatch_warnings.commutes.has_open_trip` → **`has_open_commute`** (`DispatchCommute.hasOpenCommute`; version 1, replayed). `commute_trips.commute_id` was already renamed in wave 3A; the table name `commute_trips` (one row per journey of a commute) is kept.
- Status enum members nothing produces are dropped: `onboard_survey_status` = `ARRIVED_AT_TERMINAL, EN_ROUTE, COMPLETED, ABORTED, UNFINISHED` (no `STARTED`, `BOARDED_VEHICLE`); `survey_processing_status` = `PROCESSED`. GraphQL `OnboardSurveyStatus`, `SurveyProcessingStatus`. Postgres cannot drop an enum member, so `release-migrations.ts` `migratePublicEnums` (every start, idempotent) replaces a type still carrying one: renamed to `<name>__old`, created again, every table column of the runner's role moved over (`ALTER COLUMN … TYPE … USING …::text::…`, after the runner views are dropped and before the setups), the old type dropped once nothing uses it. On dev the four `zz_projtest_*` test schemas (postgres-owned leftovers of OOM-killed integration tests) still hold columns of the old types, so `onboard_survey_status__old` and `survey_processing_status__old` stay until those schemas are dropped (the cleanup SQL).
- How the imperative (old-builder) projectors rename in place: a guarded `DO` block at the top of the setup (`NetworkModelProjector`, `IdentificationProcessingProjector`): the views over the renamed columns are dropped first (`CREATE OR REPLACE VIEW` cannot rename an output column, nor `CREATE OR REPLACE FUNCTION` a result column) and recreated by the setup; tables, columns, constraints and indexes are renamed; no-ops once done and on a fresh database. Declared projectors rename through the catalog diff (`drop column` + `add column`) with a `.version()` bump that replays them.
- Also: the identification processing setup reads `pg_attribute` instead of `information_schema.columns` (that view deparses every table's column defaults and fails on a schema the role has no USAGE on, the postgres-owned test leftovers).

**3. R6, dead code.**
- `packages/pg-trickle-projector` deleted (with its undeployed ports, `Counting*.ts`, `knownExternalTables`, the deploy CLI and tests); the runner's dependency, Dockerfile COPY lines, the oxlint restricted-import entries, the `pnpm-lock.yaml` importer; `graphql-client`'s `projector-writes` derivation no longer loads it (`eventualTables` is `{}`).
- The runner: no `deploy`, no non-fatal deploy wrapper, no `RETIRED_VIEWS`, no `refreshAfter*` (`restateAfterGeoLoad` stays: it is the admin areas' geo recompute), no pg_trickle card, catalog read or `/api/pgtrickle` in the console; the setup note is the FDW's. `GraphEventStoreClientPostgres.ts`: the `block_source_ddl` handshake and the reconcile comments are gone.
- Infra: `docker-compose.yml` and the Tiltfile run `postgres-exporter` (was `pg-trickle-exporter`) on `infra/postgres-exporter/` (was `infra/pg-trickle-monitoring/`; the `pg_trickle_*` queries removed, `platform_stats_*`, `projector_checkpoints`, `projector_freshness`, `projection_schema_cost` kept; Vector forwards those); `db-init` and `init.sql` no longer create the extension; `grants.sql` has no `pgtrickle*` grants; Grafana: `pg-trickle-overview.json` deleted, the projectors dashboard's link removed. **Left for after the owner's `DROP EXTENSION`** (Tilt would recreate `db-primary` on a compose change): `db-primary`'s `shared_preload_libraries=pg_trickle,…` and the `pg_trickle.*` `-c` settings, then the `postgis-trickle.dockerfile` image. The gitops copies (`charts/routelab/files/pg-trickle-queries.yaml`, `grants.sql`) need the same cut.
- Golds nobody reads: the ported projectors' exposed relations were checked against `schema.graphql`'s root fields and the dashboard, observer and gql-api documents. The `@omit`ed internals are not in GraphQL. 23 exposed relations have a root field no document calls by name (`admin_areas.area_outside_counts`, `project_cities`, `project_regions`, `area_unit_entities`; `dispatch_warnings.fr_day_load`; `headway_analytics.route_models`; `network_confidence.staleness_horizons`; `onboard_surveys.onboard_survey_count_corrections`, `onboard_survey_stop_matches`, `onboard_survey_trackpoints`; `questionnaire_progress.project_pace`, `zone_combo_counts`, `zone_response_counts`; `sampling_target_progress.coverage_survey_completions`, `project_routes`; `traffic_count_results.counting_run`, `counting_session`, `counting_window_coverage`; `typical_day.unmatched_stop_bins`; `users_devices.device_users`, `mobile_devices`, `user_devices`, `user_mobile_devices`), but most are read through relation fields (a session's runs, a user's devices), by Martin, the exporter or the public views, so a root-field check is not proof: **none was dropped**; the owner decides per relation (audit §6), by `@omit`ing in the projector.
- `StopHeatmapProjector.ts` was already gone (the heatmap is a runner view, wave 5B); `onboard-od/math.ts` and `headway-analytics/math.ts` are used by their tests and projectors and stay.

**4. The database side, as code** (`apps/projectors-runner/src/release-migrations.ts`): `migratePublicEnums` (above) runs at every start; `releaseCleanup` runs only with `RELEASE_CLEANUP=1` (off by default, not set anywhere) and drops, as the runner's role, what that role owns: `coverage_targets` and `transit_patterns` (each only once its replacement has a checkpoint table), `trickle_projector`, every empty `<schema>_int` schema (plain `DROP SCHEMA`, so one with anything left fails and names itself), and the `public` enums only pg_trickle's projections used (`headway_survey_status`, `headway_validation_status`, `headway_departure_reason`, `departure_reason`, each only when no column uses it); a checkpoint or setup row in a schema no projector owns is logged, not deleted. The statements are `RELEASE_CLEANUP_SQL`, the same text the runbook lists. What needs `postgres` (the stream tables and probes, the `_pgt_guard_*` functions, the event triggers, the extension, the `zz_projtest_*` test schemas) is in the runbook only.

**Verified on dev (2026-10-16):** 34 projectors at the head (4,220); `sampling_targets` vs `coverage_targets` 0 / 0 on all 13 tables; every kept parity check (`*-parity.ts`, 69 relations, SQL from `public.events`) 0 missing / 0 extra, `dispatch_warnings`, `network_confidence` and `sampling_target_progress` included; gql-api re-introspected (`schema.graphql`, `read-models.json` regenerated); the only runner warnings are the console's checkpoint scan of the postgres-owned `zz_projtest_*` schemas. Typechecks: projectors-runner (with `generate:rows --check`, `generate:readers --check`), gql-api, graph-eventstore, graphql-client, dashboard, observer; dashboard `check:graphql`.

**Dev and production: the cleanup SQL (owner).** As `postgres`, after the runner has started on the release's code (so the renamed projectors have their new schemas), and before `RELEASE_CLEANUP=1`:

```sql
-- 1. The pg_trickle probe stream tables (the registry's last three rows on dev), then the registry must be empty.
SELECT pgtrickle.bulk_drop_stream_tables(ARRAY['zz_probe.geomtype_probe', 'public.zz_geomtype_probe', 'public.zz_stsetsrid_probe']);
SELECT count(*) FROM pgtrickle.pgt_stream_tables;   -- 0
DROP SCHEMA zz_probe;                                -- no CASCADE: empty once its probe is gone
-- 2. The integration tests' leftovers (postgres-owned; they hold the old enum types and fail the console's scan).
DROP SCHEMA zz_projtest_located_pings_jx6697, zz_projtest_onboard_od_analytics_d61d50, zz_projtest_onboard_od_analytics_shuq75,
            zz_projtest_onboard_surveys_f784pr, zz_projtest_stop_activity_u1ehh0, zz_projtest_stop_activity_yr4tjs,
            zz_projtest_typical_day_qkirvi, zz_projtest_typical_day_tpqdik CASCADE;
DROP TYPE public.onboard_survey_status__old, public.survey_processing_status__old;   -- nothing uses them once those schemas are gone
-- 3. The 659 _pgt_guard_* functions (postgres-owned, NOT members of the extension: DROP EXTENSION leaves them).
DO $$ DECLARE f record; BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p WHERE p.proname LIKE '\_pgt\_guard%' LOOP
    EXECUTE format('DROP FUNCTION %s', f.sig);
  END LOOP;
END $$;
-- 4. The extension, with its event triggers (pg_trickle_ddl_tracker, pg_trickle_drop_tracker) and catalog schemas.
DROP EXTENSION pg_trickle;
SELECT count(*) FROM pg_proc WHERE proname LIKE '\_pgt\_guard%';   -- 0
SELECT count(*) FROM pg_namespace WHERE nspname LIKE 'pgtrickle%';  -- 0
SELECT count(*) FROM pg_event_trigger;                              -- 0
```
Then restart the runner once with `RELEASE_CLEANUP=1` (its statements, `RELEASE_CLEANUP_SQL`, as the runner's role; each a guarded `DO` block, logged):

```sql
DO $$ BEGIN IF to_regclass('sampling_targets.projection_checkpoints') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'coverage_targets') THEN DROP SCHEMA coverage_targets CASCADE; END IF; END $$;
DO $$ BEGIN IF to_regclass('demand_periods.projection_checkpoints') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'transit_patterns') THEN DROP SCHEMA transit_patterns CASCADE; END IF; END $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'trickle_projector') THEN DROP SCHEMA trickle_projector CASCADE; END IF; END $$;
-- every empty "<schema>_int" schema the role owns: DROP SCHEMA <name> (no CASCADE)
-- every unused public enum of pg_trickle's: DROP TYPE public.headway_survey_status / headway_validation_status / headway_departure_reason / departure_reason
```
On dev these are the 21 `*_int` schemas, `coverage_targets`, `transit_patterns` and `trickle_projector`. Then unset `RELEASE_CLEANUP`, remove `pg_trickle` from `shared_preload_libraries` and the `pg_trickle.*` settings (`docker-compose.yml` on dev; the CNPG `Cluster` in production, a rolling restart), and run the runbook's step 8 checks.

**Left for step 2** (done below): the freshness SLA T5–T7 and turning the shared feed on; the `CLAUDE.md` and `docs/architecture/overview.md` updates; the gitops copies above.

### Release step 2 (done on dev, 2026-10-16): the freshness SLA T5–T7, the feed on

**The dev database cleanup** (the SQL of step 1, as `postgres`, 2026-10-16): the three probe stream tables dropped (`bulk_drop_stream_tables` → 3; `pgt_stream_tables` 0); the 659 `_pgt_guard_*` functions dropped first, because `zz_probe` still held one (`DROP SCHEMA zz_probe` without CASCADE then succeeded); the eight `zz_projtest_*` schemas dropped (220 objects); the two `__old` enums dropped; `DROP EXTENSION pg_trickle` needed, beyond the approved list, the four `=` operators on geometry/geography pg_trickle had created in its own schemas (`pgtrickle.=`, `pgtrickle_changes.=`; not extension members) dropped first — then it went through without CASCADE. Left behind by the extension and dropped too: the roles `pgtrickle_admin`, `pgtrickle_operator`, `pgtrickle_reader` (no dependents) and `public.pgt_utc_timestamptz(text)` (ours, unused). After: 0 guards, 0 `pgtrickle*` schemas, 0 event triggers, 8 extensions. Then the runner once with `RELEASE_CLEANUP=1` (through the Tiltfile): `coverage_targets`, `transit_patterns`, `trickle_projector`, the 21 `*_int` schemas and the four retired enums gone; 34 checkpoint tables remain. `docker-compose.yml`: `db-primary` and `db-init` run `postgis/postgis:18-3.6` (no build), `shared_preload_libraries=pg_stat_statements`, no `pg_trickle.*` setting, `max_worker_processes` back to the default; `infra/db-primary/postgis-trickle.dockerfile` deleted. Tilt recreated `db-primary` on the compose change (the volume kept: 4,219 events; the runner reconnected with backoff). Verified: 34 projectors fresh at 4,220; 19 parity modules, 68 relations, 0 differing; gql-api serving.

**T5 — the freshness map.** `apps/projectors-runner/scripts/generate-freshness.ts` (`generate:freshness`, `--check` in `typecheck`) writes, from every declared projector's `.freshness()` and `feed.ts`'s `oldBuilderFreshness`: `src/generated/freshness.generated.json`, `apps/gql-api/src/freshness.generated.ts` and `packages/graphql-client/src/generated/freshness.generated.ts` (34 schemas). Derived from it: gql-api's `CONSISTENCY_SCHEMAS` (`schemas.ts`: every exposed schema with a requirement within `WAITABLE_REQUIREMENT_MS` = 10 s; `EXPOSED_FRESHNESS` for the waiter), the client's `CONSISTENCY_SCHEMAS` (`banner-labels.ts`), `read-models.json` (`freshness`), the dashboard's `read-models.generated.ts` (`waitMs`, `eventualMs` per operation) and the runner's `readers.generated.ts`. The one-release assertion is `apps/gql-api/src/consistency-schemas.test.ts`: the hand-kept list is kept entirely, and the derivation adds exactly the NEAR tier — `display_aliases`, `network_confidence`, `network_history`, `questionnaire_progress`, `sampling_target_progress`, `users_devices` (25 schemas; `located_pings` is NEAR but not exposed). Eight newly CONSISTENT dashboard queries got banner labels (`read-labels.ts`).

**T6 — stale with a marker.** `apps/gql-api/src/consistency.ts`: a request's budget is the largest requirement among the waitable schemas it reads (`x-consistency-timeout-ms` overrides, capped at 10 s); `paused` and `requirement_ms` are re-read from the checkpoint tables every 5 s (a paused schema, or one above the cap, is skipped); past the budget the wait resolves `stale` (never rejects). `plugins/read-your-writes.ts`: `FreshnessMarkerPlugin` adds `extensions.freshness = { stale: [{ schema, checkpoint, required, tier }] }` (grafast `execute`) and `x-freshness: stale` (grafserv `processRequest`), for a read and for a command's `query`; telemetry `ryw.outcome=stale`, metric `ryw.stale_count` (was `ryw.timeout_count`). The `ConsistencyTimeoutError` is gone. Clients: `graphql-client`'s `observe` proves nothing for the stale schemas and the retry is gone; the dashboard's query atoms (`executeWithFreshness`) leave the pending entry and re-read the key at its budget and three times it; the engine (`engine.ts` `staleRereads`) invalidates the stale tables at the budget and three times it. Not done: the error for a paused projector whose table is empty (D2's one exception) — a follow-up.

**T7 — re-reads from the requirements.** `EVENTUAL_REREADS` (15 s / 60 s) and the dashboard's `EVENTUAL_REREAD_AFTER_MS` are gone: an eventual table is re-read at its horizon and three times it (`rereadsAt`; `horizonOfTable` from the map, `DEFAULT_HORIZON` 60 s for a plain view); the dashboard groups a mutation's eventual keys by horizon (`eventualMs`); the note says the horizon ("within 5 seconds" / "within a minute" / "within a few minutes") and stays `max(15 s, horizon)`. The `Table` scope did not gain a `tier` (structural equality; the policy looks it up).

**The feed on.** `feed.ts`: `feedEnabled = PROJECTOR_FEED !== "0"`; the Tiltfile passes `"1"` with the comment; the old per-projector path stays one release for the owner's measurement (`PROJECTOR_FEED=0`), then goes with the flag (feed plan T9). On dev, idle at the head: old path 474 MB RSS after 27 min and 38 connections (35 target, 2 event store, 1 LISTEN), no requirement recorded; the feed 506 MB RSS at start (the old path 504 MB at start) and 4 connections (2 target, 1 event store, 1 LISTEN), 34 requirements recorded, current latency 0 / ratio 0 on every projector (nothing was written during the measurement, so the ratio under load is still the owner's measurement).

**Checks:** typecheck projectors-runner (rows, readers and freshness `--check`), gql-api, graphql-client, dashboard; dashboard `codegen` (was stale), `read-models` (+ `--check`), `check:graphql` (401 + 21 documents); gql-api `catalogue`; tests: gql-api (12 files), graphql-client `consistency.test.ts`, dashboard `read-model.test.ts` (33). Pre-existing on dev, not from this step: graphql-client's `oracle.test.ts` lists 13 hand-list refreshes of `sampling_target_progress` / `dispatch_warnings` queries as misses — the declared projectors' writes are not recorded (`record-writes.ts` covers the old builders only; `eventualTables` is `{}`), a follow-up.

**Docs:** CLAUDE.md / AGENTS.md (the diagram, the projector lists, gotcha 7), `docs/architecture/overview.md`, `docs/reference/read-your-writes.md`.

**Left:** the gitops copies (listed in the hand-off: the chart's `pg-trickle-queries.yaml`, `grants.sql`, `monitoring.yaml`, `cluster.yaml` preload and `pg_trickle.*` parameters, `database.yaml` extension, `values.yaml` image volume, the pg_trickle Grafana dashboard and alert rules, `gql-api-ryw-timeouts` → stale); the production cleanup SQL gains the four operators, the three roles and the helper function; T8/T9 of the SLA; the old path's removal after the owner's measurement.

### Production: the release runbook (owner)

Production writes are the owner's. One release carries every wave and the code removal. Run it in a quiet window, in this order.

**Argo CD and the order (2026-10-16).** Argo auto-syncs gitops, and promoting the images starts the new runner at once; its projectors create tables where production's stream tables still are (e.g. `headway_analytics.period_estimates`), so its setup fails until steps 3–5 have run. Hold the runner back: before promoting, turn off auto-sync for the `routelab` application (Argo CD UI → App details → Sync policy, or `argocd app set routelab --sync-policy none`) and scale the runner to 0 (step 2); promote and sync after step 5. The gitops changes ship in two commits: **phase A** (exporter queries without pg_trickle → `files/exporter-queries.yaml`, grants without the `pgtrickle*` grants, the pg_trickle alert rules deleted, the RYW alert on stale answers, the account-integrity alert, the pg_trickle dashboard removed) is safe before or after the drops; **phase B** (`Cluster`: no `pg_trickle` in `shared_preload_libraries`, no `pg_trickle.*` parameters, no extension image volume; `Database`: no `pg_trickle` extension entry) only **after `DROP EXTENSION`**: pg_trickle's change-capture triggers sit on `public.events`, and with the library gone while the extension exists every event insert fails.

1. **Back up.** Take a CNPG on-demand backup and note its name: the rollback is a restore.
2. **Stop the old runner** (scale `projectors-runner` to 0), so no pg_trickle deploy or refresh runs from now on. Leave gql-api and event-sync-server up: writes keep landing in `public.events`. Reads of the analytics pages are stale from here until step 6.
3. **Drop the stream tables and their registrations**, leaves first, as `postgres`, with no `DROP … CASCADE`:
   ```sql
   -- Repeat until it reports 0 (each call drops the stream tables no other one reads).
   DO $$
   DECLARE leaves text[];
   BEGIN
     SELECT array_agg(st.pgt_schema || '.' || st.pgt_name) INTO leaves
       FROM pgtrickle.pgt_stream_tables st
      WHERE NOT EXISTS (SELECT 1 FROM pgtrickle.pgt_dependencies d
                          JOIN pgtrickle.pgt_stream_tables r ON r.pgt_id = d.pgt_id
                         WHERE d.source_relid = st.pgt_relid AND r.pgt_id <> st.pgt_id);
     IF leaves IS NOT NULL THEN
       PERFORM pgtrickle.bulk_drop_stream_tables(leaves[1:256]);
     END IF;
     RAISE NOTICE 'dropped %, left %', coalesce(cardinality(leaves[1:256]), 0),
       (SELECT count(*) FROM pgtrickle.pgt_stream_tables);
   END $$;
   ```
   Then confirm that `SELECT count(*) FROM pgtrickle.pgt_stream_tables` is 0.
   - The runner views over stream tables block a drop. Drop them first (the new runner recreates them): `network_workspace.*`, `survey_states.*`, `publication.*`, `location_history.current_field_researcher_status`. A drop that is still refused names its dependent.
4. **Drop what pg_trickle leaves behind** (release step 1 above has the SQL; the runner's `RELEASE_CLEANUP=1` does the role-owned part at step 6):
   - The empty `_int` schemas, with `DROP SCHEMA x` and no CASCADE: it fails if anything is left, and names it (the cleanup).
   - The `_pgt_guard_*` functions (postgres-owned, not members of the extension: the DO loop in release step 1). **Before** `DROP SCHEMA zz_probe`: one of them lives there (dev, 2026-10-16).
   - The `trickle_projector` schema (`deploy_hashes`) (the cleanup), and the old `coverage_targets` / `transit_patterns` schemas once their replacements exist (the cleanup).
   - The probes: `zz_probe`, `public.zz_geomtype_probe`, `public.zz_stsetsrid_probe` (stream tables: `pgtrickle.bulk_drop_stream_tables`, as `postgres`, in step 3).
   - **Keep the `geo` schema.** Its tables are plain tables (the Overture load), not stream tables.
   - Keep the public enums the new projectors use (`onboard_survey_status`, …). Their setups create them if missing.
5. **Remove the extension.** First the four `=` operators pg_trickle created in its own schemas (not extension members; `DROP EXTENSION` refuses without CASCADE while they exist):
   ```sql
   DROP OPERATOR IF EXISTS pgtrickle.= (geometry, geometry), pgtrickle.= (geography, geography),
     pgtrickle_changes.= (geometry, geometry), pgtrickle_changes.= (geography, geography);
   DROP EXTENSION pg_trickle;   -- no CASCADE: it names anything still depending on it
   -- left behind by the extension (dev had them; no dependents)
   DROP ROLE IF EXISTS pgtrickle_admin, pgtrickle_operator, pgtrickle_reader;
   DROP FUNCTION IF EXISTS public.pgt_utc_timestamptz(text);
   ```
   Then commit and sync gitops **phase B** (the `Cluster`: `shared_preload_libraries` without `pg_trickle`, no `pg_trickle.*` parameters, no extension image volume; the `Database`: no `pg_trickle` entry) — a rolling restart of Postgres. Keep `pg_stat_statements`.
6. **Deploy projectors-runner (the release).** On start:
   - Every new declared projector creates its schema and tables and replays from 0. The old exposed names (`onboard_surveys_with_validation`, …) are free after step 3. Expect seconds at production size. `sampling_targets` replays into its new schema; `network_confidence` and `dispatch_warnings` replay (version 1); `network_model` and `identification_processing` rename in place (release step 1); the public enums lose their dead members at start.
   - Once, with `RELEASE_CLEANUP=1` (release step 1): the old schemas, the `_int` schemas, `trickle_projector` and the unused enums go. `[production command removed]`, wait for the log line `release cleanup: dropping what the old names and pg_trickle left behind` and the runner at the head, then `kubectl … set env deploy/routelab-projectors RELEASE_CLEANUP-`. Argo shows the Deployment out of sync while it is set; re-enable auto-sync after unsetting it.
   - The runner views follow the setups.
   - Imperative projectors whose version the release bumps replay as their notes say. As of this plan, that is `onboard_survey_validations` (c8cf5586c, `path_kept_at`: reset its checkpoint with the runner stopped; see the onboard review one-step plan §5).
7. **Deploy gql-api** (its `CONSISTENCY_SCHEMAS` names the new read-your-writes schemas), then the dashboard, then Martin if its tile function changed. The exporter queries, grants, alert rules and dashboards are gitops phase A (above).
8. **Verify** (read-only, `routelab`):
   ```sql
   -- every new projector at the head
   SELECT 'onboard_surveys', last_sequence_number FROM onboard_surveys.projection_checkpoints
   UNION ALL SELECT 'located_pings', last_sequence_number FROM located_pings.projection_checkpoints
   UNION ALL SELECT 'frequency_surveys', last_sequence_number FROM frequency_surveys.projection_checkpoints
   -- … one line per wave's projector
   UNION ALL SELECT 'head', max(sequence_number) FROM public.events;
   -- surveys and stops from the events
   SELECT (SELECT count(*) FROM onboard_surveys.survey_facts) AS surveys,
          (SELECT count(*) FROM public.events s JOIN public.events a ON a.id = s.backlinks->>'scheduledSurveyAssignment'
             JOIN public.events sch ON sch.id = a.backlinks->>'surveyScheduling'
            WHERE s.tag = 'OnboardSurveyStarted' AND sch.tag IN ('OnboardSurveyScheduled','OnboardSurveyScheduledForDirection')) AS from_events,
          (SELECT count(*) FROM onboard_surveys.onboard_survey_stops) AS stops,
          (SELECT count(*) FROM public.events WHERE tag = 'VehicleStoppedEnRoute') AS stops_from_events,
          (SELECT count(*) FROM located_pings.pings) AS pings,
          (SELECT count(*) FROM public.events WHERE tag = 'UserLocationCaptured') AS pings_from_events;
   -- the trace is its readings (C3)
   SELECT count(*) AS disagreeing FROM onboard_surveys.onboard_surveys_with_validation s
    WHERE s.total_trackpoints IS DISTINCT FROM
          (SELECT NULLIF(count(*), 0) FROM onboard_surveys.onboard_survey_readings r WHERE r.survey_id = s.id);
   -- the kept path stands with the standing acceptance (both projectors, one rule)
   SELECT count(*) AS disagreeing FROM onboard_surveys.survey_facts f
     LEFT JOIN onboard_survey_validations.validations v ON v.survey_id = f.id
    WHERE f.match_kept_at IS DISTINCT FROM v.path_kept_at;
   -- pg_trickle is gone
   SELECT count(*) FROM pg_extension WHERE extname = 'pg_trickle';          -- 0
   SELECT count(*) FROM pg_namespace WHERE nspname LIKE 'pgtrickle%';       -- 0
   SHOW shared_preload_libraries;                                            -- no pg_trickle
   ```
   The full survey comparison (the wave 1 script: SQL from the events, `EXCEPT` both ways) runs as is. Each later wave adds its own checks: counts from the events, and one row recomputed by hand. Then open the dashboard pages that `read-models.generated.ts` lists for the ported schemas, the stop heatmap (Martin), and the Grafana platform dashboard.
9. **Rollback:** restore the backup from step 1 and redeploy the previous images. Once step 5 has run, re-creating pg_trickle needs the extension back in `shared_preload_libraries` and the old runner's deploy, so the restore is simpler.

**The code removal, in the same release, after the last wave:**
- Delete `packages/pg-trickle-projector` (its CLI and tests), after moving the `geo` DDL (Machinery).
- From the runner, remove `deploy`, `refreshAfterGeoLoad`, the drop-views-before-deploy steps, the non-fatal deploy wrapper and `RETIRED_VIEWS`.
- From `GraphEventStoreClientPostgres.ts`, remove the `block_source_ddl` handshake and the ddl-hash reconcile comment.
- From `docker-compose.yml` and the Tiltfile, remove `shared_preload_libraries` `pg_trickle`, the `pg_trickle.*` settings and the `pg-trickle-exporter` resource.
- From `infra/db-roles/grants.sql`, remove the `pgtrickle*` grants.
- Remove `infra/pg-trickle-monitoring`, except the `platform_stats` exporter queries.
- Update `CLAUDE.md`, `docs/architecture/overview.md` and the "Projectors / pg_trickle" memory notes (owner).

### Effort (one engineer; two agents halve waves 2–5)

| Wave | Effort |
|---|---:|
| 1 (done) | 2 d |
| 2 | 4.5 d |
| 3 | 5 d |
| 4 | 8 d (C5 included) |
| 5 | 13–15 d |
| release + retire | 2 d |
| **total** | **~35 d** sequential, ~20 d with two agents; phase 3 was ~52 |

---

## 0. Summary

Five pieces of work, in this order:

| # | What | Effort (one engineer) |
|---|---|---:|
| Q | **Quick win, first:** rebuild `idx_lineage` as `GIN (flat_ids jsonb_path_ops) WITH (fastupdate = off)`, concurrently, with a migration path for an existing database | 0.5 day |
| 0 | **Declarative API + intents, no shards.** `Projector.for(registry)` with `.table/.index/.view/.enum/.escape` parsed by `pgsql-parser` and linted; handlers return intents; the runner combines per key and emits one statement per table and kind in one transaction with the checkpoint; catalog diff at start; replay by `.version(n)`; a SQL test harness; metadata endpoints. Ports: **DemandPeriods** (pure intents) and **CoverageTargets** (`restate`). | 20 days machinery + 3.5 days ports |
| 1 | **Logical shards.** `shardBy`, `ShardIndex`, per-shard checkpoints and lanes with bounded concurrency, the global (reference) lane, cardinality limit in the declaration, per-shard replay and delete, `afterShardCatchUp`, the contribution log and `undo`, `ctx.pending`. Ports: Dispatch, NetworkModel, then the other 11; the old builders are deleted at the end. | 9 days machinery + 16 days ports |
| 2 | **Shared feed and scoped read-your-writes.** One `subscribe` per process fanned out over a `PubSub`; lanes join at their checkpoint and catch up by cone query; the gap filler goes; `projection_frontier` and `x-required-scope` in gql-api; the liveness leftovers that still apply. | 7 days |
| 3 | **pg_trickle replaced, projection by projection**, ordered by breakage risk in five waves; each cutover is compared against pg_trickle's output on dev before the switch; pg_trickle stays deployed and idle as the oracle during cutover only, then is removed. | 38–46 days |

The quick win is independent of everything else. Phases 0 → 1 → 2 are strictly ordered. Phase 3's first wave can start as soon as phase 1 is in (its projections are shard-rooted and some need `delta`), and it runs beside phase 2.

Totals: about **8.5 weeks** to the end of phase 2 (machinery and ports), and **8–9 weeks** more for phase 3. The ports and the phase 3 projections are independent of each other and parallelise across agents; the machinery tasks do not.

---

## 1. Constraints and what is settled

| Decision (owner, 2026-10-15) | Consequence in this plan |
|---|---|
| Imperative projectors must be incremental: bounded work per event | The handler contract is intents (`upsert`, `delta`, `delete`, `undo`, `restate`, `raw`); only `raw` can be unbounded and it is flagged (F§8.5). The §5.2 lint of the findings applies to `raw` only; a rows-touched-per-event histogram catches the rest (P0.5). |
| pg_trickle is replaced by imperative projectors; kept idle as a dev conformance oracle during cutover only | Phase 3 is part of this plan, not a separate one. Nothing new is built on pg_trickle. The deploy at runner start stays until the last cutover, then goes with the package (P3.x "retire"). |
| Shard logically (`shard_id` column), no partitions by default | No DDL at runtime; one checkpoint row per `(projection, shard)`; `partitioned:` is not built (F§2; kept as a lint rule name so the option is not lost). |
| Intents are the handler contract from phase 0 | DemandPeriods and CoverageTargets are ported once, to intents. `RelationalProjector`'s one-transaction-per-event path is never a target. |
| `pgsql-parser` (libpg_query) is the SQL parser | Already a dependency of `packages/pg-trickle-projector` (`^18.2.8`); `graph-eventstore` adds the same. `pgsql-ast-parser` is not introduced. |
| Shard roots: network for `network_model`, `demand_periods`, `stop_sequences`, `schematic_maps`, `identification_*`; project for `dispatch`, `coverage_targets`, `questionnaire`, `*_validations` | §5's table. Projectors the decision does not name follow F§7.3 Q1: project for `traffic_count_planning`, `survey_forms`, `project_memberships`; network for `network_publications`; `display_aliases` stays unsharded (global lane only). |
| An event in two shards is refused unless `onManyShards: "each"` | A build-time check (P1.1), with the multi-key count of F§1.2. |
| The cardinality limit lives in the declaration | `shardBy(roots, { cardinality: { max } })`, library default 2,000; breach stops the projector (P1.1). |
| Replays are triggered by an explicit `.version(n)` | No source-text hashing of handlers. The declaration's model hash drives DDL; the version drives replay (P0.7). |
| House rules (`MEMORY.md`) | No `for`/`while`; `Match` not `switch`; `HashMap`/`HashSet`; no `new Date()` (stamps come from `event.occurredAt`); tests only for complex logic, with `@effect/vitest`; projectors idempotent and order-insensitive; no cross-schema queries inside a projector; per-package typecheck; edits to shared files committed by explicit path. |

Settled by the findings and kept as is: the intent algebra and combine rules (F§8.1–8.2), emission order (F§8.3), reads through `RequestResolver` and the two read-your-own-batch routes (F§8.4), the lint kinds (F§4.2), the catalog-diff table (F§4.4), the three escape hatches (F§4.5), the checkpoint schema and lane model (F§3.4), the dashboard metadata (F§6).

---

## 2. Where the code is today (what the tasks touch)

- **Builders.** `RelationalProjector.for(registry).withId().withName().withSchema().description().withWideEventContext().events([...]).setup(fn).handle(tag, (event, sql, schemaSql, schema) => …).build()` (`RelationalProjector.ts:458-1098`) and `FreeRelationalProjector` with `.withHandler(({ stream, commitCheckpoint, … }))` (`:1306-1881`; used only by `StopSequencesProjector`). `build()` returns `BuiltRelationalProjector` (`:50`: `id`, `name`, `description`, `execute`, `checkpointStream`, …), which `apps/projectors-runner/src/index.ts:1114-1140` forks per projector under `retryTransient`, with `Effect.retry` deliberately off (a non-transient failure stops that projector until restart).
- **Checkpoints.** `CHECKPOINT_TABLE_DDL` (`:259-267`: `projection_id` PK, `last_sequence_number`, `owner_epoch`), `claimCheckpointEpoch` (`:316`), `advanceCheckpoint` (`:335`, fenced by epoch, `GREATEST`), `pg_notify('projection_checkpoint_advanced', {schema, sequence})` after each commit (`:791`). gql-api's waiter takes `MIN(last_sequence_number)` over the schema's checkpoint table (`apps/gql-api/src/consistency.ts:119`) and listens for the notification (`:168`); the header is `x-required-event-seq` (`:258`).
- **Setup.** `runProjectorSetup` hashes `setupFn.toString()` plus the checkpoint DDL (`:277-308`) through `runGatedSetup` (`ProjectorSetup.ts:103-159`: process-wide advisory lock, 5 s `lock_timeout`, `projection_setup(projection_id, setup_hash, applied_at)`).
- **Lease.** `withProjectorLease` / `runWhileLeased` (`ProjectorLease.ts`), key `projector:<schema>.<id>`.
- **Feed.** Each projector subscribes once with `tracesTo: {}` over its tags (`:659-661`, `:741`), plus a **gap-filler** subscription over every other tag (`:800-845`, `:1664-1800`). `subscribe` filters by tag and sequence in SQL and matches lineage in JS (`GraphEventStoreClientPostgres.ts:2155-2274`); `queryStream` already pushes `flat_ids @> $ids` (`:754`, `:860`, `:930`). The live tail is sequence-driven with a safe frontier, tick and a stall watchdog (`PostgresLiveDelivery.ts:1-30`, `:294`): **liveness Part 1 is landed**; the follow-up doc's status line says so.
- **Lineage index.** `idx_lineage ON events USING GIN (flat_ids)` is inside the hashed `migrationDdl` (`GraphEventStoreClientPostgres.ts:347`); the sequence index is built outside it, `CONCURRENTLY` and catalog-checked (`:519-545`). The runner opens the store with `migrate: false` (`index.ts:872`); the other services migrate.
- **Org context.** `resolveOrgId.ts` is shard membership in miniature (a 60 s cache of org ids, `ancestorClosure.includes`).
- **Tests.** `packages/graph-eventstore/src/test/fixtures.ts:46` has `TestSqlLayer` (`PgClient.layer` on localhost); `PostgresGraphEventStore.test.ts` and `ProjectorSetup.test.ts` use it. `pg-trickle-projector`'s integration test gates on `PG_TRICKLE_IT=1`. `apps/projectors-runner` has three pure tests (`arrivals`, `arrival-distance`, `directions`) and **no test that runs a projector against SQL**. `packages/scenarios` holds event chains usable as fixtures. Type tests follow the `*.test.types.ts` pattern (`DraftEventChain.test.types.ts`).
- **pg_trickle.** `analyticsProjections` (`packages/pg-trickle-projector/src/projections/index.ts:92-116`) lists 21 projections; `deploy(…, { prune })` drops stream tables no longer declared (`Deploy.ts:329`, `:569`). Three runner-created view sets read pg_trickle schemas: `network-workspace-views.ts` (`admin_areas`, `headway_analytics`, `network_confidence`, `network_history`, `onboard_surveys`), `survey-states-views.ts` (`dispatch_warnings`, `frequency_surveys`, `location_history`, `onboard_surveys`), `publication-views.ts` (`frequency_surveys`, `headway_analytics`, `network_confidence`, `onboard_od_analytics`, `onboard_surveys`, `stop_activity`). `apps/gql-api/read-models.json` says which schemas each dashboard operation reads.
- **What just changed in the projectors** (migration doc slices 3, 6, 6b): `NetworkModelProjector` gained the `directions` table and `route_directions` view, dropped `route_return_directions`, handles `DirectionTraceSet*`, `VehicleTypeAbsorbed`, `StopLocationDiscontinued/Retracted` and network endings (`restateTerminal/…` from `network_endings`); `CoverageTargetsProjector` keys scopes by `(project, module, day, route_id, towards_terminal_id)` and has `scope_directions` / `scope_direction_ends`; `DispatchProjector` resolves schedulings through `legacyDirectionEnds`; `StopSequencesProjector` and `IdentificationProcessingProjector` read the new trace tags. The ports in phases 0–1 take these shapes as they are; the read side keeps the `(route_id, towards_terminal_id)` key (migration doc §3.2 point 4). Slice 10 will remove the snapshot handlers, so NetworkModel's `sequential` use is short-lived.

---

## 3. Module map

All new code lives in `packages/graph-eventstore/src/projector/`, exported as the subpath `graph-eventstore/projector` (beside `graph-eventstore/postgres`), so the registry-deep types stay out of the root barrel. Relative imports with `.js` extensions.

| Module | Responsibility | Task |
|---|---|---|
| `Ddl.ts` | The `ddl` tagged template (no interpolation: `...values: never[]`); a `DdlText` brand | P0.1 |
| `Parse.ts` | `pgsql-parser` WASM init (memoised, `Effect.cached`); `parseDeclaration(text) → ParsedStatement` | P0.1 |
| `Declaration.ts` | `TableModel`, `ColumnModel`, `IndexModel`, `ViewModel`, `EnumModel`, `ProjectorDeclaration` (shape of effect-qb's `TableModel`, F§4.6) | P0.2 |
| `Lint.ts` | `Diagnostic` kinds of F§4.2; `lint(declaration) → ReadonlyArray<Diagnostic>` | P0.2, P1.1 |
| `SmartTags.ts` | Renders `COMMENT ON` text from `comment` + `tags` + `columns` | P0.2 |
| `Intent.ts` | The six intent kinds, `stamp(e)`, typed constructors | P0.3 |
| `Combine.ts` | Per-key combining; batch segmentation on `raw` / `sequential` | P0.3 |
| `internal/ModelTable.ts` | The in-memory reference model (apply one intent to a row map); used by property tests and `ctx.pending` | P0.3, P1.5 |
| `Emit.ts` | One statement per `(table, kind, column signature)` over `unnest` / `jsonb_to_recordset`; the carrier map per Postgres type | P0.4 |
| `Lookup.ts` | `RequestResolver`s: `row(table, key)`, `event(id)`, `ancestor(event, tag)` | P0.5 |
| `Checkpoint.ts` | `claimCheckpointEpoch`, `advanceCheckpoint`, the checkpoint DDL, the notify — extracted from `RelationalProjector.ts`, shared by old and new runtimes during the port | P0.5 |
| `Runtime.ts` | Lanes, batch transaction, restate rounds, poison isolation, metrics, `checkpointStream`, lease | P0.5, P1.2 |
| `Catalog.ts`, `Diff.ts` | Read `pg_attribute`/`pg_index`/`pg_constraint`/`pg_description`/`pg_enum`; the F§4.4 diff → DDL plan | P0.7 |
| `Builder.ts` | `Projector.for(registry)…build()` | P0.7 |
| `Shard.ts` | `ShardIndex`, `shardsOf`, reachability and multi-key checks, cardinality | P1.1 |
| `Replay.ts` | Per-shard replay and delete state machine | P1.3 |
| `Feed.ts` | One subscription per process, `PubSub` fan-out, `FeedPosition` ticks, join-at-checkpoint | P2.1 |
| `testing.ts` (subpath `graph-eventstore/projector/testing`) | The SQL harness: scratch schema, run events, read rows, diff two schemas | P0.6 |
| `packages/events/src/shardRoots.ts` | `ShardRoot` closed union | P1.1 |
| `apps/projectors-runner/scripts/{generate-rows,conformance}.ts` | Row-type codegen; the EXCEPT-ALL conformance driver | P0.8, P3.0 |

---

## 4. Tasks

Every task has: **Files**, **Write**, **Tests**, **Exit**, **Effort**. Line numbers are as of 2026-10-15; find by search if they drift.

### Q — The quick win, first

**Task Q1: `idx_lineage` as `jsonb_path_ops`, `fastupdate = off` (0.5 day)**
- Files: `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts` (the sequence-index block at `:505-545` is the model; the `create_index_lineage` entry at `:347` stays), `packages/graph-eventstore/src/test/PostgresGraphEventStore.test.ts`.
- Write:
  - Leave `migrationDdl` untouched. Changing or removing the `create_index_lineage` statement changes `ddlHash`, which re-runs the whole migration transaction *and* triggers the pg_trickle silver reconcile on the deploy side (comment at `:430-445`). An index is not a source-shape change, so it goes where the sequence index lives: outside the hash, `CONCURRENTLY`, catalog-checked.
  - After the sequence-index block, a second block for `${table}_lineage_pathops_idx`:
    1. absent → `CREATE INDEX CONCURRENTLY IF NOT EXISTS … ON "${table}" USING GIN (flat_ids jsonb_path_ops) WITH (fastupdate = off)`, then log;
    2. present and `indisvalid` → if `idx_lineage` still exists, `DROP INDEX CONCURRENTLY idx_lineage` and log (`DROP INDEX CONCURRENTLY` cannot run in a transaction block; this block already runs outside one, as the sequence index does);
    3. present and invalid → the same warning as the sequence index ("drop it so the next boot rebuilds it").
  - Only the migrating services run it (the runner opens with `migrate: false`, `index.ts:872`, and waits). On a fresh database the hashed DDL still creates `idx_lineage` and this block replaces it at once; the empty index costs nothing.
  - Check on dev that pg_trickle's `block_source_ddl` event trigger lets `DROP INDEX` through as it lets `CREATE INDEX` through (comment at `:519`). If it does not, run `SET pg_trickle.block_source_ddl = false` on the session before the drop and `RESET` after (session-level `SET`, not `SET LOCAL`, since there is no transaction), and say so in the log line.
  - Update the comment above the lineage filters (`:754`) to name the new index and the operator it serves (`@>` only).
- Tests (Postgres, `TestSqlLayer`): a fresh store ends with a valid `…_lineage_pathops_idx` and no `idx_lineage`; a store that already has the old index gets the new one and loses the old on the next init; `EXPLAIN (FORMAT JSON)` of `SELECT count(*) FROM events WHERE flat_ids @> '["x"]'` names the new index.
- Exit: on dev after one boot of a migrating service, `pg_relation_size('…_lineage_pathops_idx')` ≈ 300 kB (was 7,104 kB) and `EXPLAIN (ANALYZE, BUFFERS)` of one cone reads ≤ 5 index buffers (was 183; F§1.1). Owner action: a boot of gql-api or event-sync-server on prod (1,318 events; sub-second), off-hours by habit.
- **Status (2026-10-15): done.** On dev (61,666 events), after one `tilt trigger gql-api`: `events_lineage_pathops_idx` is 344 kB (352,256 bytes; `idx_lineage` was 7,104 kB, 7,274,496 bytes), and `idx_lineage` was dropped on the same boot. `EXPLAIN (ANALYZE, BUFFERS)` of `flat_ids @> '["<project id>"]'` on three project cones (110, 205 and 184 rows) read 3 index buffers each; before, it read 183. Execution time went from 1.6–8.4 ms to 0.3–2.9 ms, and the planner now picks the index without `enable_seqscan = off`. pg_trickle's `block_source_ddl` let `DROP INDEX` through on dev (tested in a rolled-back transaction), so the session-level `SET` fallback was not written. One addition to the plan: on an empty table (a fresh store) the index is created and the old one dropped without `CONCURRENTLY`. `CONCURRENTLY` waits out every open snapshot, and dev's pg_trickle workers hold some for seconds; that wait made fresh-store tests time out. Tests: fresh store, old index dropped on the next init, `EXPLAIN` names the index. They use a table of their own, `lineage_index_events`, and a 120 s timeout. The dist on dev predates the empty-table tweak; it only matters for a fresh table.
- **Addendum (2026-10-15, with P0.4):** the sequence index now follows the same empty-table rule (built without `CONCURRENTLY` on an empty table): the empty check moved above both index blocks in `GraphEventStoreClientPostgres.ts`. It fixes the flaky fresh-table timeouts of `PostgresRegistryEvolution.test.ts` (3/3 pass; `PostgresGraphEventStore.test.ts` 43 pass, 1 skipped).

### Phase 0 — Declarative API and intents, no shards (20 days + 3.5 days of ports)

Order inside the phase: P0.3 (combiner) and P0.1 (parser) are independent and come first; P0.2, P0.4, P0.6 next; P0.5 and P0.7 need all of them; P0.8–P0.11 last.

**Task P0.1: `ddl` and the parser (1 day)**
- Files: `packages/graph-eventstore/package.json` (`pgsql-parser` at the version pg-trickle-projector pins, `^18.2.8`; `pnpm install --filter graph-eventstore`), `src/projector/{Ddl.ts,Parse.ts}`, `package.json` `exports` (`./projector`, `./projector/testing`), `tsup.config.ts` entries, `src/test/projector/Parse.test.ts`, `src/test/projector/Ddl.test.types.ts`.
- Write: `ddl` returns a branded `DdlText`; its signature `(strings: TemplateStringsArray, ...values: never[])` makes any interpolation a type error. `parseDeclaration(text): Effect<ParsedStatement, DdlParseError>` where `ParsedStatement = { kind: "table" | "index" | "view" | "materialized_view" | "enum"; name; ast }`; exactly one statement or `DdlParseError({ kind: "NOT_A_CREATE" })`. WASM init is memoised once per process (`Effect.cached`); it is async, which is fine at startup and in tests.
- Tests: every row of F§4.2's shape table as a fixture (`GEOMETRY(Point, 4326)`, `geography`, `PARTITION BY LIST`, `EXCLUDE USING gist`, `GENERATED ALWAYS AS … STORED`, enum columns, partial and expression indexes, `COMMENT ON`, `CREATE OR REPLACE VIEW` with window functions, `DO $$`); two statements → `NOT_A_CREATE`; `IF NOT EXISTS` / `OR REPLACE` / a schema-qualified name → `NOT_A_CREATE` with the reason; the type test: `ddl\`… ${x} …\`` does not compile.
- Exit: tests pass; `pnpm --filter graph-eventstore typecheck` and build pass; the dts build (tsup, TypeScript 5.9) is unaffected.
- Effort: 1 day.
- **Status (2026-10-15): done.** `pgsql-parser` `^18.2.8` resolved to 18.2.12 in `packages/graph-eventstore/pnpm-lock.yaml` (+37 lines). Built: `ddl` (raw template text, `DdlText` brand) and `parseDeclaration`. There are 25 parser tests, and the type test refuses interpolation and a plain string. `CONCURRENTLY` and an unnamed index are also refused as `NOT_A_CREATE`, and a syntax error is `DdlParseError({ kind: "SYNTAX" })`. The subpath is `graph-eventstore/projector` (entry `src/projector.ts`, re-exporting `src/projector/index.ts`). `./projector/testing` is not exported yet: its file is P0.6's, and a tsup entry for a missing file breaks the build. The vitest include gained `src/test/projector/*.test.ts`. Typecheck and the tsup build (dts included) pass.

**Task P0.2: declaration model, lint, smart tags (2 days)**
- Files: `src/projector/{Declaration.ts,Lint.ts,SmartTags.ts}`, tests beside them.
- Write:
  - `TableModel { name, columns: ReadonlyArray<ColumnModel>, primaryKey, uniques, checks, comment, tags, lww: ReadonlyArray<string>, deltas?: { undo: boolean } }`, `ColumnModel { name, pgType (normalised text), nullable, default?, generated? , comment? }`, `IndexModel { name, table, columns, predicate?, opclass?, unique, method }`, `ViewModel { name, text, dependsOn: ReadonlyArray<string>, materialized }`, `EnumModel { name, values, comment }`. The shapes mirror effect-qb's `TableModel`/`ColumnModel` so the Effect 4 port is a swap (F§4.6).
  - From a parsed `CREATE TABLE`: columns, PK, uniques, generated expressions, defaults. An `lww: ["name", "basis"]` option **adds** `<g>_at TIMESTAMPTZ NOT NULL` and `<g>_event TEXT NOT NULL` columns with `@omit` comments to the model when the DDL does not already declare them (DemandPeriods declares them today; either way the model is the same).
  - Lint kinds (each a `Diagnostic { kind, detail, declaration }`): `NOT_A_CREATE`, `NAME_MISMATCH` (statement name ≠ declared name; an index names an undeclared table; a view's range tables include an undeclared relation — the mechanical no-cross-schema rule), `UNKNOWN_FK_TARGET` (smart-tag `references` not a declared table and not in `knownExternalTables`, which the builder takes as an option; the list in `pg-trickle-projector/src/projections/index.ts:118` is the seed), `UNTYPED_COLUMN` (type not in the carrier map of P0.4 and not `unchecked`), `VIEW_ORDER` (topological order of views by their range tables; a cycle is an error), `LWW_COLUMNS` (an `lww` group whose stamp columns exist with the wrong type), `COMMENT_DRIFT` is produced by the diff, not the lint. `MISSING_SHARD_COLUMN` and `PARTITION_KEY` come in P1.1.
  - `SmartTags.render(table) → string`: the `E'@omit create,update,delete\n@foreignKey (a) references s.t (b)|@fieldName x\n<comment>'` form every projector writes by hand today. pg-trickle's `SmartTags.ts` is the reference; nothing is shared across the packages (pg-trickle is being retired).
- Tests: a fixture per lint kind; the DemandPeriods and CoverageTargets DDL (copied from their `setup`) produce the expected models; smart-tag rendering matches the strings in `DemandPeriodsProjector.ts:118` and `CoverageTargetsProjector.ts:565` byte for byte.
- Exit: tests pass.
- Effort: 2 days.
- **Status (2026-10-15): done.** `Declaration.declare(items)` returns an Effect, because parsing waits for the WASM init. Statements it cannot read become `problems` (`NOT_A_CREATE`), and `Lint.lint(declaration, { schema, knownExternalTables, knownTypes })` reports them with the other kinds. `knownTypes` covers enums made by `.escape` in `public`, such as `day_of_week`. Types are normalised to `format_type` spelling (`time without time zone`, `geometry(Point,4326)`, `day_of_week[]`), so P0.7 can compare them with the catalog. Expressions (defaults, generated columns, checks, predicates, view text) are deparsed by libpg_query. A view's `dependsOn` is its range tables, without its CTE names. Differences from the text above: `IndexModel.opclass` is per column (`ReadonlyArray<string | null>`). Column smart tags are `{ comment, omit, rename }`, where `rename` renders `@name`. `LWW_COLUMNS` also flags a nullable stamp column. The known column types (`KNOWN_COLUMN_TYPES`) live in `Declaration.ts` for P0.4 to grow into the carrier map. `SmartTags.statements` renders the `COMMENT ON` statements. The tests ran on DemandPeriods' DDL, both as `setup` writes it today and with `lww` adding the stamps (the same model either way), and on eight CoverageTargets tables and views, with `towards_terminal_id` folded into the `CREATE`. Both lint clean. Smart tags match `DemandPeriodsProjector.ts:118`, `CoverageTargetsProjector.ts:565`, `coverage_history`'s and `count_revisions`' comments byte for byte. There is one fixture per lint kind; 17 tests in all.


**Task P0.3: the intent algebra and the combiner (2 days)**
- Files: `src/projector/{Intent.ts,Combine.ts,internal/ModelTable.ts}`, `src/test/projector/Combine.test.ts` (property tests with `effect/FastCheck`).
- Write:
  - `Intent` as F§8.1, with `Stamp = { at: DateTime.Utc, event: EventId }` ordered by `(at, event)`. Constructors `upsert(table, key, set, stamp, { group?, insert? })`, `delta(table, key, add, event)`, `del(table, key, stamp)`, `undo(table, key, of)` (phase 1 emission; the type and the combine rule are written now), `restate(table, keyOrScope, run)`, `raw(sql, { writes })`. Table and column names are `string` here; P0.8 narrows them.
  - `combine(intents) → Batch`: `Batch = ReadonlyArray<Segment>`, `Segment = { data: HashMap<TableName, TableIntents>, restates: Chunk<Restate> } | { raw } | { sequential: handlerRef }`; `TableIntents = { upserts: HashMap<KeyString, CombinedUpsert>, deltas: HashMap<KeyString, DeltaVector & { events: HashSet<EventId> }>, deletes: HashMap<KeyString, Stamp> }`. `KeyString` is canonical JSON of the key (sorted keys). The rules of F§8.2 exactly: per-group max stamp; `insert` columns from the defining event; delta vectors summed with event-id dedupe; delete vs upsert by stamp (causal deletes carry the event's stamp, which is always greater than the creation's); `undo` meeting its `delta` in the batch → both dropped and the pair recorded as applied-and-undone; restates deduped by key, ordered by first requester.
  - `ModelTable.apply(rows, intent)` — the sequential reference semantics on a `HashMap<KeyString, Row>` with stamp columns; `ModelTable.applyBatch(rows, batch)`.
- Tests (properties, 500 runs each; arbitraries over a 3-column table with two LWW groups and two numeric columns, 1–5 keys, stamps that tie on `at`):
  1. **Sequential equivalence:** `applyBatch(rows₀, combine(xs)) == foldLeft(apply, rows₀, xs)`.
  2. **Idempotence:** `combine(xs ++ xs)` applied == `combine(xs)` applied (stamped upserts and deletes; deltas by event id).
  3. **Split invariance:** `combine(xs)` == `combine(combine(a) ++ combine(b))` for any split `xs = a ++ b` (the batch boundary does not matter).
  4. **Undo:** `delta(e)` then `undo(of = e)` in one batch or across two gives `rows₀`.
  Plus examples: two groups on one key both survive; the later stamp wins per group regardless of order; a delete older than a later upsert loses.
- Exit: properties pass; `Combine.ts` has no `for`/`while` (folds over `Arr`/`HashMap`).
- Effort: 2 days.
- **Status (2026-10-15): done.** The four properties pass at 500 runs, and the five examples pass (a mutation that drops the delete pruning fails three of them). Differences from the text above: `combine` is a fold of an associative `merge(batchA, batchB)`, so split invariance is checked both structurally (`merge(combine(a), combine(b))` against `combine(a ++ b)`, compared through `describe`) and applied. `TableIntents.deltas` keeps one `add` per event and the standing undos (`{ contributions: HashMap<EventId, AddVector>, undos }`), not a summed vector; `deletes` keep the key beside the stamp. An `undo` that meets its delta drops the delta and stands, so emission records the event as undone. An undo that arrives first is recorded too, so a late delta is ignored. An upsert without `insert` on a missing row is a miss, both in the model and in the emitter's `UPDATE` form. The model's delete is the causal `DELETE`, with no tombstone. The conditions the generator respects: a key's defining upsert (`insert`) arrives before any other intent on the key, and deletes are stamped after it. `raw` and `sequential` are not modelled; the properties use `sequential` markers to split segments.

**Task P0.4: the emitter (2 days)**
- Files: `src/projector/Emit.ts`, `src/test/projector/Emit.test.ts` (rendering snapshots) and `src/test/projector/Emit.pg.test.ts` (Postgres, via the P0.6 harness).
- Write:
  - Per table and kind, the statements of F§8.3: `INSERT … SELECT FROM unnest(…) ON CONFLICT (pk) DO UPDATE SET <per-group CASE>` for keys with an `insert` part; `UPDATE t SET … FROM unnest(…) u WHERE (t.pk) = (u.pk)` for keys without; `INSERT … ON CONFLICT DO UPDATE SET c = t.c + EXCLUDED.c` for deltas; `DELETE … WHERE pk = ANY($1)` / composite `WHERE (k1, k2) IN (SELECT * FROM unnest(…))` for causal deletes; the tombstone `UPDATE` for stamped deletes when the table declares a tombstone column. One statement per `(table, kind, column signature)`; the signature count per batch is bounded by the handler shapes.
  - **Carriers.** One typed array parameter per column (`$n::text[]`, `::timestamptz[]`, `::int[]`, `::numeric[]`, `::<enum>[]`, `::jsonb[]`, `::boolean[]`, `::date[]`, `::time[]`). Two types need a carrier: array-typed columns (`day_of_week[]`: `unnest` flattens a 2-D array) and PostGIS (`GEOMETRY(Point, 4326)`). For a table with any array column the emitter uses `jsonb_to_recordset($1::jsonb) AS u(id text, days_of_week day_of_week[], …)` (one parameter, JSON arrays become Postgres arrays); geometry is carried as EWKT text and wrapped `ST_GeomFromEWKT(u.col)` in the select list under both forms. The carrier map is also the `UNTYPED_COLUMN` oracle of P0.2.
  - Statement text is constant per signature (prepared-statement cache); the emitter asserts equal array lengths.
  - Rows affected are returned per statement; an `UPDATE` form that affects fewer rows than it sent counts as **upsert misses** (`projector_upsert_misses{projector,table}`): a non-insert upsert on a row that does not exist is a lost write, the same loss today's guarded `UPDATE`s have, now visible.
  - Emission order inside a segment: deletes (children before parents by declared FK tags), upserts (parents first), deltas, then restates (P0.5 runs them and re-enters emission for their intents).
- Tests: snapshots of the rendered SQL for the DemandPeriods shape (the F§8.3 text) and for a composite-key delta table; the Postgres test applies `combine(xs)` through the emitter and compares the table with `ModelTable.applyBatch` for 100 random batches (the P0.3 property crossing into SQL); an array column round-trips through `jsonb_to_recordset`; a geometry column through EWKT; a micro-benchmark (`vitest bench`, non-blocking) at N = 100 / 1,000 / 10,000 against the F§8.6 numbers, for both carriers.
- Exit: tests pass; `jsonb_to_recordset` within 2× of `unnest` at N = 1,000, or arrays get their own `unnest` form (a `text[]` of JSON strings cast per row).
- Effort: 2 days.
- **Status (2026-10-15): done.** `src/projector/Emit.ts`: `render(declared, tables) → Either<ReadonlyArray<Rendered>, EmitError>` (pure) and `execute` / `emit` (run on the current connection; every statement returns one row `(touched, missed)`). One statement per `(table, kind, column signature)`; kinds and order: `delete` (children first by `@foreignKey` tags; `DELETE … USING (source)`), `upsert` (insert form, `ON CONFLICT (pk) DO UPDATE SET … WHERE` the incoming stamp is newer; with several groups a `CASE` per group column and the `WHERE` an `OR` of the group guards) and `update` (no insert part; `UPDATE … FROM`, same guard; keys with no row counted as `missed` → `projector_upsert_misses{projector,table}`), then `undo` and `delta`. Carriers: `unnest` with one typed array per column; `jsonb_to_recordset` for a statement with an array column (or forced, `carrier`); geometry/geography as EWKT, wrapped `ST_GeomFromEWKT` / `ST_GeogFromText`. Differences from the text above: (1) stamps compare as `(at, event COLLATE "C")`, since dev's collation is `en_US.utf8` and `StampOrder` compares code units; (2) a group the insert form does not write is inserted with the stamp `(-infinity, '')`, so the LWW stamp columns stay `NOT NULL` and any later write of that group wins, as in the model; (3) undo is emitted now, not in phase 1: a `deltas: { undo: true }` table gets `<table>__applied(event_id, key jsonb, delta jsonb, undone_at)`; a logged delta adds only the `(event, key)` pairs the log did not hold (a replayed batch adds nothing), an undo subtracts what the log holds and marks it undone (an undo first marks it, so the late delta is skipped), and a key left with no applied contribution loses its row, so delta + undo give the same rows in one batch or two; (4) no tombstone form: `TableModel` has no tombstone option yet and every delete in today's projectors is causal; (5) no `vitest bench` file: the pg test logs the two carriers at N = 1,000 (dev: `unnest` 20 ms, `jsonb_to_recordset` 16 ms for 1,000 events → 500 rows, three runs, median), so the exit criterion holds and arrays keep `jsonb_to_recordset`. Tests: `Emit.test.ts` (3: SQL snapshots of the DemandPeriods shape and of a composite-key and a logged delta table, the refusals) and `Emit.pg.test.ts` (4, `PROJECTOR_IT=1`): 100 random cases from the P0.3 generator, each checked three ways against `ModelTable` (prefix one by one then the batch combined; the same batch again, a no-op; everything one by one), arrays/jsonb/timestamptz through `jsonb_to_recordset` and geometry/geography through EWKT, the upsert-miss count, the carrier timing. Inverting the stamp guard fails two of them.

**Task P0.5: the batch runtime (3 days)**
- Files: `src/projector/{Runtime.ts,Lookup.ts,Checkpoint.ts}`; `RelationalProjector.ts` edited only to import `claimCheckpointEpoch` / `advanceCheckpoint` / `CHECKPOINT_TABLE_DDL` from `Checkpoint.ts` (the shared tree: a minimal, path-committed edit); `src/test/projector/Runtime.pg.test.ts`.
- Write:
  - `Checkpoint.ts`: the three functions moved verbatim, plus the `pg_notify` call. Both runtimes use them during the port.
  - `Runtime.ts` for the new builder: lease (`runWhileLeased`, same key format), gated setup (P0.7's diff runs inside it), `claimCheckpointEpoch`, then the loop. Phase 0 keeps **one subscription per projector** (`tracesTo: {}` over its tags, as today) and one lane. The lane drains its queue into a batch of up to `batchSize` (default 1,000; env `PROJECTOR_BATCH_SIZE`) events, drops any at or below the checkpoint, runs `Effect.forEach(events, handler, { batching: true })` in one fiber so `RequestResolver`s coalesce, `combine`s, and in **one transaction**: `SET LOCAL search_path`, emit segment by segment (a `raw` or `sequential` segment flushes before and after), run restates (deduped; their intents go through a second emission round, and a restate may read the database and sees the batch's rows), `advanceCheckpoint(lastSeq)`, commit. A fenced epoch rolls back the whole batch and ends the tenure, as today.
  - Handlers receive `(event, ctx)` with `ctx.lookup.row(table, key)`, `ctx.lookup.event(id)` (the store's `getById`), `ctx.lookup.ancestor(event, tag)`; `event.backlinks.x.fetch` keeps working. Resolvers read the transaction's snapshot: state as of the batch start.
  - `.on(tag, handler, { sequential: true })`: the event becomes its own segment (flush, run alone with its own transaction, continue).
  - **Poison isolation.** A failing batch of n > 1 is retried as single-event batches (each its own transaction); the first failing event is the poison: the projector stops with `lastError = { seq, tag, cause }` as today (`ProjectorLastError`), and the preceding events stay committed. A `ParseError` on a payload is skipped with a warning and a checkpoint advance, as today (`:941`).
  - Events with no handler advance the checkpoint in the batch (no warning per event; one debug line per batch with the tag counts). The old gap filler stays for the old builder only; the new runtime does not need it in phase 0 because its single subscription already covers only its tags and the checkpoint advances past unhandled sequence numbers at the end of each batch… except for sequence numbers of tags it never subscribed to. Keep the F§3.4 answer: the **feed tick** advances the checkpoint to the feed head when the queue is empty (`subscribeToLatestSequence`, which the runner already uses for lag, `index.ts:1085`), in one fenced `advanceCheckpoint`. That retires the gap filler for the new runtime now, not in phase 2.
  - Metrics: the existing `eventsProcessed`, `processingLatency`, `eventsFailed`, plus `projector_batch_events`, `projector_batch_statements`, `projector_rows_touched_per_event` (from the emitter's rows affected, exact, F§8.5), `projector_upsert_misses`. `checkpointStream` keeps its shape so `index.ts` works unchanged.
  - `withWideEventContext` is called once per batch per distinct org (the shard index of P1.1 replaces `resolveOrgId.ts`'s cache).
- Tests (harness P0.6, in-memory store feeding the runtime): a batch of 300 events (150 definitions, 150 renames) commits once and sets the checkpoint to the last seq; a stale epoch rolls back everything; a poison event in position 200 leaves 199 committed and reports seq 200; a `sequential` handler sees the rows of the events before it; a restate runs once for three events of one key and sees their upserts; an empty queue plus a feed tick advances the checkpoint.
- Exit: tests pass; a DemandPeriods-shaped projector on the new runtime replays dev's 61,666 events in under 10 s on the dev DB (the old runtime takes minutes).
- Effort: 3 days.
- **Status (2026-10-15): done, except the dev replay exit.** `src/projector/{Runtime,Lookup,Checkpoint,Install}.ts`. `Runtime.make(spec)` takes `{ id, name, schema, registry, declaration (items), handlers: { [tag]: { run, sequential? } }, batchSize?, idleTick?, idleSettle? }` and returns a `BuiltRelationalProjector` (so `index.ts` can run it unchanged) plus `openTenure` and `runUntilCaughtUp` for tests and the harness. Per batch: drop events at or below what the tenure committed; split at `sequential` handlers (each runs alone after the events before it commit); handlers in one `Effect.forEach(…, { batching: true })`; `combine`; one transaction with `SET LOCAL search_path`, the segments, each data segment's restates after its data (their intents a second emission round), the fenced `advanceCheckpoint` and the notify. A failing batch is bisected (halves in order, each its own transaction) down to the poison event: the projector stops with `ProjectorPoisonError` and `lastError` naming it as today; a `ParseError` is skipped with a checkpoint advance; a transient error restarts the tenure instead (`retryTransient`). Idle: when the queue is empty the lane reads the store head every `idleTick` (1 s) and advances to a head that stood for `idleSettle` (2 s) with `queryCount` of its tags in `(checkpoint, head]` = 0. Lookups: `row(table, key)` (one `JOIN unnest` per table per batch), `event(id)`, `ancestor(event, tag)` over the ancestor closure. Metrics: the old five plus `projector_batch_events`, `projector_batch_statements`, `projector_rows_touched_per_event`, and `projector_upsert_misses` from the emitter. Differences from the text above: (1) `RelationalProjector.ts` is not edited (outside this task's files in the shared tree); `Checkpoint.ts` has the functions with the table schema-qualified, the old builder keeps its copy until a path-committed edit imports them; (2) poison isolation bisects (owner's instruction) rather than retrying event by event; (3) the idle advance cannot use the store's safe frontier, which `EventStoreReader` does not expose, so it waits for the head to settle: an append whose transaction stays open longer than `idleSettle` while the lane is idle can be passed over by a restart in that window (in process it is still applied: the lane drops by what it committed, not by the checkpoint); P2.1's feed should hand over the safe frontier; (4) phase 0 setup is `Install.ts` (create what is missing: enums, tables plus missing LWW stamp columns, contribution logs, indexes, views in dependency order, all comments) inside `runGatedSetup`, hashed over the declaration items; P0.7's diff replaces it; no concurrent index build was needed, so Q1's build-check-drop block is not factored out yet (Install's header says P0.7 should reuse it); (5) `withWideEventContext` is not wired (the builder, P0.7, has the option); (6) handlers run before the batch transaction, so lookups read what was committed before the batch, as the text says; (7) on effect 3.21, `Effect.forEach(…, { batching: true })` never completes when an element that is not the last fails (reproduced in isolation), so handlers run under `Effect.exit` and the first failure is raised after the forEach (`Lookup.ancestor` likewise with `Effect.either`). Tests (`Runtime.pg.test.ts`, 8, `PROJECTOR_IT=1`): 300 events (150 definitions, 150 renames) commit in one transaction (one distinct `xmin`) with the checkpoint at the last and 150 restates; a mixed history (renames, logged counts, retractions through `ctx.lookup.event`, a sequential audit, removals, unhandled tags) gives the same rows in batches of 1,000 and of 1 (`diffSchemas` 0/0 on five tables); a replay from checkpoint 0 is idempotent; a poison rename at position 200 leaves 199 committed and reports seq 200; a sequential handler sees the rename before it and a restate runs once per key per batch; a stale epoch rolls the batch back (`ProjectorLeaseLostError`, no rows, checkpoint 0); live `execute` drains the subscription and the idle tick advances past unhandled tags; `ParseError`s are skipped. Not done: the exit's DemandPeriods-shaped replay of dev's 61,666 events, which needs the builder and the port (P0.7, P0.10).

**Task P0.6: the SQL test harness for projectors (2 days)**
- Files: `src/projector/testing.ts` (export `graph-eventstore/projector/testing`), `apps/projectors-runner/vitest.config.ts` (an `it` project gated on `PROJECTOR_IT=1`, like `PG_TRICKLE_IT`), `apps/projectors-runner/src/test/harness.ts` (RouteLab-specific: the registry, `packages/scenarios` chains as fixtures, `resolveOrgContext`).
- Write:
  - `withScratchSchema(projector, body)`: rebinds the built projector's schema to `zz_t_<id>_<random>`, runs its declaration DDL (P0.7's diff from an empty catalog), runs `body`, drops the schema `CASCADE` on exit (also on failure).
  - `runEvents(projector, events)`: appends the events to a `memory.ts` store and runs the runtime's lane to completion (the runtime exposes `runUntilCaughtUp` for tests); returns `{ rows: (table) => Effect<ReadonlyArray<Row>>, checkpoint }`.
  - `diffSchemas(sql, a, b, tables, { ignore?: columns, round?: { col: digits } })`: `EXCEPT ALL` both ways per table, returns counts and the first 20 differing rows. Used for old-vs-new (phase 0–1) and pg_trickle-vs-new (phase 3).
  - `runOldProjector(built, events)` for the `RelationalProjector`-built value (same scratch-schema trick through `withSchema` rebinding), so a port's test runs both and diffs.
  - A fixture helper `eventsOf(scenario)` over `packages/scenarios` and a `chain(registry)` builder for ad-hoc `DraftEventChain`s.
- Tests: the harness's own test runs the existing `DemandPeriodsProjector` (old builder) on a scenario and reads rows; `diffSchemas` reports 0/0 against itself and a planted difference.
- Exit: `PROJECTOR_IT=1 pnpm --filter @routelab/projectors-runner test` runs against the dev Postgres from `fixtures.ts` (`localhost`), and the suite is skipped without the flag.
- Effort: 2 days.
- **Status (2026-10-15): done in graph-eventstore; the runner side is not built.** `src/projector/testing.ts`, exported as `graph-eventstore/projector/testing` (`package.json` export and tsup entry; the build emits `dist/projector/testing.{js,cjs,d.ts}`). `enabled` (`PROJECTOR_IT=1`), `layer` (the `fixtures.ts` connection, localhost only), `withScratchSchema(id, body)` (schema `zz_projtest_<id>_<random>`, dropped `CASCADE` on exit and on failure; refuses any name without the prefix), `withProjector(spec, body)` / `withStore(spec, store, body)` (a fresh in-memory store, or a shared one so two projectors can be compared; the harness gives `withStore`, `run` = `runUntilCaughtUp`, `rows`, `checkpoint`), `rows(schema, table)` (as `to_jsonb`), `diffSchemas(a, b, tables, { ignore, round })` (`EXCEPT ALL` both ways, counts and 20 samples a side), `memoryStore(registry)`. The proof is the emitter and runtime tests above (12 integration tests, all skipped without the flag). Differences from the text above: the schema is created by the harness and the runtime installs the declaration into it (P0.7's diff is not built); `runOldProjector`, `eventsOf(scenario)`, `apps/projectors-runner/vitest.config.ts`'s `it` project and `apps/projectors-runner/src/test/harness.ts` are not built (outside graph-eventstore; they belong with the first port, P0.10); vitest gives up on a test that times out without running its finalizers, so a timed-out test can leave a `zz_projtest_` schema behind (drop it by name).

**Task P0.7: the builder, catalog diff and `.version` replay (3 days)**
- Files: `src/projector/{Builder.ts,Catalog.ts,Diff.ts}`, `ProjectorSetup.ts` (the gate takes `details: unknown` and `version: number` for `projection_setup`), tests beside them (`Diff.test.ts` against a fake catalog; `Builder.pg.test.ts` on the harness).
- Write:
  - `Projector.for(registry).withId().withSchema().withName().description().version(n).withWideEventContext().enum(name, values, { comment }).table(name, ddl, { comment, tags, columns, lww, deltas, unchecked })` `.reference(...)` (phase 0: identical to `.table`; phase 1 gives it the global-lane meaning) `.index(ddl).view(name, ddl, { comment }).escape(fn).events([...]).on(tag, handler, { sequential? }).build()`. `build()` parses every `ddl` (async: `build()` returns an `Effect` — or parses lazily at `execute` and in the declaration-check test; choose lazily, so module-level `export const x = Projector…build()` stays synchronous as today), lints, and returns `BuiltRelationalProjector & { declaration: ProjectorDeclaration }` so `index.ts` needs no change.
  - `Catalog.read(sql, schema) → CatalogModel` from `pg_attribute`, `pg_index` (with `indisvalid`, opclass, predicate text via `pg_get_indexdef`), `pg_constraint`, `pg_description`, `pg_enum`, `pg_views`.
  - `Diff.plan(declaration, catalog) → DdlPlan` by F§4.4: create table/view/index/enum value; `ADD COLUMN` (nullable or constant default); `DROP COLUMN`; `COMMENT ON` when the rendered comment differs (re-applied cheaply, the smart-tag lesson); index add/drop (`CONCURRENTLY`, outside the gate's transaction, catalog-checked like Q1); view `CREATE OR REPLACE` in dependency order when columns are only appended, else drop and recreate dependents-first. Anything else (type change, nullability tightened, generated expression changed, PK change) → `DeclarationDriftError` with the diff printed; the projector stops with status `error`; the author bumps `.version(n)` and, for a type change, supplies `.migration(fromVersion, sql)` (escape hatch 3 of F§4.5).
  - **Gate.** `runGatedSetup` keyed by `hash(model) + version + escapeText`; unchanged declarations cost one read of `projection_setup`. `projection_setup` gains `version INT NOT NULL DEFAULT 0`, `model_hash TEXT`, `details JSONB` (what the plan did, how long, which locks waited).
  - **`.version(n)` replay (phase 0, no shards):** inside the gate, `TRUNCATE` every declared table (not `DROP`: views and the GraphQL schema stay valid), reset the checkpoint to 0, record the version; the runtime then catches up from 0. Readers see empty tables during the replay, as with today's drop-and-replay; the dashboard shows `replaying`.
  - `.escape(fn)` runs after the plan inside the gate; hashed by text as today.
- Tests: diff unit tests per F§4.4 row against a fake catalog; harness: first start creates everything and records the hash; second start runs no DDL (the gate returns `false`); adding a nullable column emits `ALTER TABLE ADD COLUMN`; changing a column type stops with `DeclarationDriftError`; `.version(2)` truncates and resets the checkpoint; comments and smart tags are re-applied when they differ.
- Exit: tests pass; the DemandPeriods port (P0.10) starts against the schema the old setup created on dev with a plan that is comments-only.
- Effort: 3 days.
- **Status (2026-10-15): done.** `src/projector/{Builder,Catalog,Diff,Setup,Rows}.ts`; `Install.ts` is gone (`Setup.install` plans from the catalog and runs every step, for tests). **Builder:** `Projector.for(registry).withId().withName().withSchema().description().version(n).withWideEventContext().external({ tables, types }).enum().table().reference().index().view().escape((sql) => …).migration(from, ddl).rows<R>().batchSize(n).events([…]).on(tag, handler, { sequential }).build()`; `build()` is synchronous (the declaration is parsed and linted at start; lint findings are a `DeclarationError`) and returns the runtime's `BuiltRuntimeProjector` (a `BuiltRelationalProjector` plus `spec`, `version`, `declaration`, `status`). Tags in `.events` without `.on` are subscribed with a no-op handler. **Catalog:** `Catalog.read(schema)` (tables, columns with `format_type`, defaults and generated expressions, keys, comments, indexes with validity, opclass and predicate, constraint-backed or not, views, enums), expressions put in libpg_query's canonical form (`Parse.normaliseExpression`) so they compare with the model's; views compare through the server: `Catalog.renderViews` creates each declared view as a temporary view (in a savepoint) and reads back `pg_get_viewdef`. **Diff:** `Diff.plan` per the F§4.4 table; drift (type change, `NOT NULL` tightened or added without a default, generated expression changed, key or unique change, enum value removed or reordered, view cycle) is a `DeclarationDriftError` listing every item, nothing applied; a dropped column rebuilds the views reading the table; undeclared tables and views are left alone and reported (`undeclared`), an undeclared non-constraint index on a declared table is dropped. **Setup:** `Setup.runSetup` replaces `runGatedSetup` for the new builder: hash = model + version + escapes + migrations + checkpoint DDL; unchanged → one read; changed → one transaction under the setup lock (`ProjectorSetup.lockForSetup`): migrations (on a bump), the plan's transaction steps, escapes, then on a version bump `TRUNCATE` of the declared tables and their contribution logs and the checkpoint set to 0; `projection_setup` gains `version`, `model_hash`, `details` (`recordSetup`, also used by the old gate; read as JSON so an old table reads). Concurrent steps (index drops and builds on existing tables) run after the commit, each build checked valid (rebuilt once); an empty table's index is built plainly (Q1's rule); the hash is recorded only after them, so an interrupted build is redone. `Setup.dryRun` plans against a live schema in a rolled-back transaction (writes nothing; temporary views only): the ports' dev check. **Owner's answers to P0.5:** (1) `EventStore`/`EventStoreReader` gain an optional read-only `safeFrontier` (the Postgres store's live tracker's frontier, `GraphEventStoreClientPostgres.ts`, projected into `PostgresStoreLayer`/`PostgresReaderLayer`); the idle step advances to it (the head on a store without one), `idleSettle` is gone, and `runUntilCaughtUp` stops at it; (2) `RelationalProjector.ts` imports `CHECKPOINT_TABLE_DDL`, `claimCheckpointEpoch`, `advanceCheckpoint`, `leaseKey` and `notifyAdvanced` from `projector/Checkpoint.ts` (its copies deleted; the DDL text is byte-identical, so no old setup hash changes); (3) the counter row is dropped when its last contribution is undone, as P0.4 already emits. Additions the ports needed (deviations): `TableOptions.lww` takes `{ group, at, event }` for stamp columns of other names (`count_revisions`' `revised_at`/`revision_event`); `restated: [group]` (columns only restates write: unconditional, no stamp); `touch: "updated_at"` (the greatest stamp time of the row's writes: inserted as the max of the key's stamps, `GREATEST` on update; equals the old `GREATEST(updated_at, occurred_at)` beside each guarded write in any order); `Intent.insert(table, key, values, stamp)` (insert-once: an empty undeclared group writes nothing, `ON CONFLICT DO NOTHING`); `ProjectorLeaseOptions.onStandby`; `RuntimeStatus` (`starting | standby | setup | replaying | live | stopped | error`, the last setup outcome, the replay's end). Wide-event context: once per batch (`withWideEvent` method `batch`), each field set to its value or its distinct values over the batch. Tests: `Diff.test.ts` (10, fake catalog: empty schema, applied = no steps, comments only, add/drop column with view rebuild, defaults and `DROP NOT NULL`, five kinds of drift, enum value appended, four index cases incl. a constraint's index, view replace vs rebuild, undeclared relations) and `Builder.pg.test.ts` (5, `PROJECTOR_IT=1`: first start creates and records, second runs nothing and a dry run of the real catalog is empty — defaults, generated column, partial and expression indexes, views; LWW + touch + restated + custom stamps + insert-only rows equal in batches of 1 and 1,000; a nullable column added, a comment re-applied, an index built concurrently on a table with rows and the undeclared one dropped; a type change → `DeclarationDriftError`, nothing applied; `.version(2)` truncates, resets the checkpoint, status `replaying`, the replay restores the rows, a restart runs nothing). All 81 projector tests and `ProjectorSetup.test.ts` pass; typecheck clean.

**Task P0.8: row types from the declaration (1.5 days)**
- Files: `apps/projectors-runner/scripts/generate-rows.ts`, `apps/projectors-runner/src/generated/rows.generated.ts` (committed; a CI check regenerates and diffs, like `read-models.json`), `src/projector/Builder.ts` (the `Rows` type parameter).
- Write: the script imports each enabled projector, parses its declaration, maps Postgres types to TS (`text → string`, `int/bigint → number`, `numeric → string`, `timestamptz → DateTime.Utc` input / `Date` carrier, `boolean`, `jsonb → unknown`, `<enum> → "A" | "B"`, `t[] → ReadonlyArray<…>`, `geometry → Ewkt` brand) and emits `interface DemandPeriodsRows { demand_periods: { … } }` plus `Keys`, `Numeric`, `StampGroups`. The projector file passes it: `Projector.for(registry).rows<DemandPeriodsRows>()`; `.table(name)` then requires `name extends keyof Rows`, `upsert(table, key: Key<T>, set: Partial<Row<T>>, …)`, `delta(…, add: Partial<Numeric<T>>)`. Without `.rows<…>()` the helpers are typed over `string` keys (what P0.10 starts with, before the first generation).
- Tests: a type test that a wrong column name or a non-numeric delta column fails to compile; the script is idempotent (two runs, no diff).
- Exit: `pnpm --filter @routelab/projectors-runner generate:rows` is wired and CI checks the file.
- Effort: 1.5 days.
- **Status (2026-10-15): done.** The renderer is `Rows.render` in `graph-eventstore/projector` (`Rows.ts`, beside the typed constructors `Projector.intents<R>()`: `upsert`, `insert`, `delta`, `del`, `undo`, `restate`); `apps/projectors-runner/scripts/generate-rows.ts` reads `src/declared-projectors.ts` (the declared projectors and the `public` enums they use: `day_of_week`), writes `src/generated/rows.generated.ts`, and fails with `--check` when it is stale. Shape per table: `{ row (writable columns; generated ones left out; nullable `| null`), key, numeric, groups (lww + restated) }`, a `RowsShape<R>` (a mapped constraint, so a generated interface without an index signature satisfies it). Types: text/varchar/uuid/time/date/numeric → `string`, integers and floats → `number`, `timestamptz` → `DateTime.Utc`, `jsonb` → `unknown`, enums → literal unions, arrays → `ReadonlyArray`, PostGIS → `Ewkt` brand. Wiring: `generate:rows`; the runner's `typecheck` script runs `--check` after `tsgo` (CI's typecheck job builds dependencies first; the lint job does not, so it is not there). Tests: `graph-eventstore` `Rows.test.ts` (the rendered text for a declaration with an enum, an external enum array, LWW and restated groups, a generated column, a geometry and a composite key) and `Rows.test.types.ts` (a wrong table, column, column type, key, a delta on a non-numeric column and a wrong group do not compile); the script run twice, the second run reports "unchanged", and `--check` passes. `DemandPeriodsProjector.ts` uses `.rows<DemandPeriodsRows>()` and `Projector.intents<DemandPeriodsRows>()`.

**Task P0.9: metadata endpoints and the runner page (1.5 days)**
- Files: `apps/projectors-runner/src/index.ts` (`/api/projectors`, `/api/projectors/:id`; `ProjectorState` gains `status: "standby" | "replaying"` and `version`), the inline dashboard HTML (a declaration panel: tables, columns, indexes with validity, views, drift).
- Write: F§6's table for the fields that exist in phase 0 (declaration, version, last plan, lease holder from `pg_locks`, per-table live rows / size / index validity / drift from a 60 s catalog refresh). `standby` is set by `runWhileLeased` through a `SubscriptionRef` on the built projector (liveness Part 4.2).
- Tests: none (presentation); the JSON shape is snapshotted once.
- Exit: the page shows the two ported projectors with their declarations and the old ones as before.
- Effort: 1.5 days.
- **Status (2026-10-15): done for DemandPeriods; CoverageTargets joins with P0.11.** `graph-eventstore/projector` `Metadata.ts`: `describeProjector` (declaration as JSON, version, phase, this process's setup, the record in `projection_setup`), `catalogStats` (per table `n_live_tup` and total size, per index validity and size, and the drift: `Setup.dryRun`'s plan against the live schema, or the drift that would block it), `leaseView` (holder pid, backend start and application from `pg_locks` for the lease key, and the checkpoint row's `owner_epoch`). `RuntimeStatus.phase` is `starting | standby | setup | replaying | live | stopped | error`; `standby` comes from `ProjectorLeaseOptions.onStandby` in `withProjectorLease` (liveness Part 4.2). Runner (`index.ts`, `projector-api.ts`): `ProjectorState` gains `runtime` (`relational | declared`), `version`, `phase`, and `status` gains `standby | replaying` (from the phase); `GET /api/projectors` (every projector; a declared one with its declaration summary, setup, record, drift, invalid indexes and lease) and `GET /api/projectors/:id` (the full declaration and the per-table and per-index numbers); the catalog part refreshes every 60 s per declared projector. The page: declared cards show "declared runtime · version · phase" and a Declaration panel (tables with rows and size, columns, indexes with validity, views, drift, last setup, lease holder) loaded from `/api/projectors/:id`. **The switch (§5):** `DECLARED_PROJECTORS` (comma separated ids; default empty) picks the declared port over the old projector for each id in `ported` (`index.ts`); the default stays the OLD projector, so dev is not switched. Tests: `projector-api.test.ts` (the switch's parsing; the JSON of an old, a declared and a detailed declared projector, snapshotted once) and the metadata test in `Builder.pg.test.ts` (declaration, record, no drift on the real catalog, lease free then held with the next epoch). Not run as a live runner here: starting a runner process runs the pg_trickle deploy at startup.

**Task P0.10: port DemandPeriods (1 day)**
- Files: `apps/projectors-runner/src/DemandPeriodsProjector.ts` (rewritten in place; the old file kept as `DemandPeriodsProjector.old.ts` until P0.11's exit, not registered), `apps/projectors-runner/src/DemandPeriodsProjector.test.ts`.
- Write: F§4.7's sketch, adapted to intents: `.table("demand_periods", ddl\`…\`, { lww: ["name","schedule","days","basis","archive"], tags, comment, columns })`, the `day_of_week` enum through `.escape` (it lives in `public`, shared across schemas) and `demand_period_basis` through `.enum`, the partial index through `.index`. Eight handlers, each `Effect.succeed([upsert(…)])` or two upserts (schedule + basis). The definition handlers carry `insert: { created_at, defined_by }`. Root is `NetworkModelCreated` but no `shardBy` yet (phase 1 adds it in one line).
- Tests: pure handler tests (each tag → expected intents, stamps from `occurredAt`); harness: the demand-periods scenario through the old and the new projector → `diffSchemas` 0/0 on `demand_periods` including stamp columns; order-insensitivity: the same events in reverse arrival order (respecting causality) give the same rows.
- Exit: the new projector is the one registered in `enabledProjectorsById`; on dev it starts against the existing schema with a comments-only plan and no replay; the old file is deleted when P0.11 exits.
- Effort: 1 day.
- **Status (2026-10-15): done; registered behind the switch, OLD by default (owner).** `DemandPeriodsProjector.ts` is the port (pure intents: a definition is five group upserts with the insert-only columns on `name`; every other act one or two; `updated_at` is the table's `touch` column; `day_of_week` through `.escape`, `demand_period_basis` through `.enum`, both indexes declared); `DemandPeriodsProjector.old.ts` is the old projector, exporting its builder (`demandPeriodsProjectorBuilder`, rebound by the harness) and `demandPeriodsProjectorOld` (what the runner runs unless `DECLARED_PROJECTORS` lists `demand_periods`). **Runner harness** (P0.6's deferred half): `vitest.config.ts` has a `unit` project and, with `PROJECTOR_IT=1` only, an `it` project (`src/**/*.pg.test.ts`, serial, 300 s timeouts); `src/test/harness.ts`: `eventsOf(scenario)`, `world()` (the scenarios' world chain), `chain()`, `append`, `runOldProjector` (the old builder in a scratch schema until it has committed the last event of its own tags), `runNewProjector`, `conformance` (both over one store, then `diffSchemas`), and a `diffSchemas` that compares columns as text (each scratch schema has its own copy of an enum, and `EXCEPT ALL` cannot unify two enum types; `graph-eventstore`'s typed `diffSchemas` fails there). `@routelab/scenarios` became a devDependency of the runner (package.json, a `link:` entry in its lockfile, the `node_modules` symlink; no `pnpm install` was run). **Conformance** (`src/test/DemandPeriods.pg.test.ts`, `PROJECTOR_IT=1`, 5 tests): the scenarios' world plus every act with stamps out of arrival order → old and new 0/0 on `demand_periods`, stamp columns included (the rows checked: a renamed, rescheduled, re-dayed, confirmed period and an archived past-midnight one); the acts in reverse arrival order → the same rows, in batches of 1,000 and of 1, and 0/0 against the old; **dev's real events** (Postgres store, `migrate: false`, read-only) through both → 0/0; **dev's live `demand_periods` schema: `Setup.dryRun` plans nothing** (not even comments; no undeclared relations). Pure handler tests: `DemandPeriodsProjector.test.ts` (2). **Benchmark (P0.5's exit), dev, head 268,172:** the port replays from 0 in 74 ms (7 rows); the old projector in 234 ms (its 8 tags only); a DemandPeriods-shaped projector over every decodable event (61,498 events of 281 tags, five group upserts each, `jsonb_to_recordset`, batches of 1,000) in **14.5 s**, so the 10 s exit is not met. The split: the runtime's single `queryStream` with 281 tag filters takes about 10.5 s to read and decode the events (reading them tag by tag takes 3.95 s); handlers, combine and emission about 4 s. Before this task the same run took 103 s: `resolveOrgId.ts` built a new `Cache` on every call, so every event re-read every `OrganizationCreated` event (the old runtime paid it per event too); it now keeps a module-level 60 s memo. Findings on dev: events of tags no longer in the registry (`OnboardCoverageAssertedForRoute`, …) stall the old runtime's gap filler for good (it subscribes to registry tags only); the new runtime's frontier-based idle advance passes them. Three tags' stored payloads no longer decode (`RouteDisproved`, `NetworkPublished`, `OnboardSurveyRejected`): `toLiveEventNode` throws inside `queryStream`, which fails a whole catch-up read over those tags. Not done: dev is not switched (owner), so "starts on dev with a comments-only plan" is shown by the dry run, not by a start.

**Task P0.11: port CoverageTargets (2.5 days)**
- Files: `apps/projectors-runner/src/CoverageTargetsProjector.ts` (rewritten), `coverage-solver/*` unchanged, `CoverageTargetsProjector.test.ts`.
- Write:
  - Tables as declared today (`active_assertions`, `count_revisions`, `coverage_blocks`, `coverage_block_segments`, `descopes`, `descope_retractions`, `coverage_acts`, `scope_projects`, `scope_routes`, `scope_route_removals`, `scope_directions`, `scope_direction_ends`) and the views (`scope_targets`, `coverage_history`), each one `ddl` statement.
  - `recordAssertion` → upserts of the day-exploded `active_assertions` rows (`insert` with `seq`), `count_revisions`, `coverage_acts`, then `restate("coverage_blocks", scope, resolveAffected)` per touched scope; `CoverageAssertionRetracted` → `ctx.lookup.row("active_assertions", { id })` for the scope (replaces the `RETURNING`, F§8.4), `del(...)` (causal: the retraction backlinks the assertion), `recordAct`, `restate` for the scope; descopes and scope tables as upserts/deletes; `resolveProjectAndRoutes` becomes a restate keyed `(project, module, day)` whose `run` reads `active_assertions` + `descopes`, calls the unchanged solver, reads the existing block ids for the scope and returns upserts of blocks/segments and `del`s for blocks no longer in the solution.
  - Block ids stay `blockKey(scope, bindingAssertionId)` (the progress golds' `@foreignKey` depends on the format).
- Tests: pure tests per handler; a solver-equivalence harness test: the coverage scenarios (`packages/scenarios`) through old and new → 0/0 on every table; a batch containing assert + retract of the same assertion yields one restate and the same blocks as sequential application; a replay (`.version(2)` in the test) reproduces the rows.
- Exit: registered; comments-only plan on dev; old file deleted. **Phase 0 exit:** both ports live on dev for a day with `projector_upsert_misses = 0` and the conformance tests green.
- Effort: 2.5 days.
- **Status (2026-10-15): done; registered behind the switch, OLD by default (owner).** `CoverageTargetsProjector.ts` is the port; `CoverageTargetsProjector.old.ts` the old projector (exports `coverageTargetsProjectorBuilder` and `coverageTargetsProjectorOld`); `index.ts` lists `coverage_targets` in `ported`, so `DECLARED_PROJECTORS=demand_periods,coverage_targets` switches both. **Declaration:** the 13 tables (`towards_terminal_id` folded into the `CREATE`, last, as on dev), 4 indexes, 5 views (their text copied verbatim from the old setup), smart tags as before; `day_of_week` and the drop of the deprecated `scope_return_*` tables through `.escape`. **Handlers:** facts are `insert`s (assertions day-exploded, acts, descopes and their retractions, the `scope_*` facts); `count_revisions` is LWW with its own stamp columns (`{ group: "revision", at: "revised_at", event: "revision_event" }`); a retraction deletes its assertion's rows (causal). Retractions, revisions and descope retractions read their assertion's or descope's scope from the event DAG (`backlinks.assertion.match`, `backlinks.descope.fetch`), not from the rows (the plan's `ctx.lookup.row` cannot work: `active_assertions`' key is `(id, day)`, and the assertion may be in the same batch). Three restates: `scopeBlocks(scope)` (keyed `(project, module, day, route, towards)`; the solver unchanged; a project scope cascades into its directions with assertions or descopes, as `resolveProjectAndRoutes` did; it upserts the solution into the `restated` groups `block` and `segment` and deletes the scope's blocks and segments not in it, the legacy towards-NULL ones included); `assertionCount(id)` (the assertion's rows take the latest revision's count, `restated` group `count`; also asked by the assertion itself, so a revision arriving first still applies); and, since the restates of one round read one snapshot, the solver reads the effective count `COALESCE(count_revisions.count, active_assertions.count)`. `ProjectCompleted` is `raw` (a `GREATEST` over a nullable column). Block ids keep `blockKey`. Handlers that `fetch` wrap themselves in `withReader` (the runtime runs handlers with the event store in context, but `Handler`'s type has no `EventStoreReader`; changing it needs a graph-eventstore build). **Conformance** (`src/test/CoverageTargets.pg.test.ts`, `PROJECTOR_IT=1`, 6 tests): the scenarios' world plus onboard and frequency project assertions (one nested, so the solver carves out), direction assertions on both directions, two descopes (one retracted), two count revisions out of stamp order, a retraction, a direction discontinued and the ending retracted, a direction and a route retracted, the project completed: every one of the 13 tables and 5 views non-empty, old vs new 0/0 on all 18; the same acts in reverse arrival order (two causal layers, each reversed): new (batches of 1) vs new (1,000) 0/0 and old vs new 0/0; an assertion and its retraction in one batch give the rows of applying them one by one (no assertion rows, no blocks); `.version(2)` truncates and the replay gives the same rows on every table and view; **dev's events through both → 0/0 on all 18**, read through a test-only store wrapper (`withoutTags`) that leaves out the three tags whose stored payloads no longer decode under the registry as it stands in the tree (`RouteDisproved` is one this projector subscribes to); **dev's live `coverage_targets` schema: `Setup.dryRun` plans nothing**, no undeclared relations. Pure tests: `CoverageTargetsProjector.test.ts` (2: scope facts as insert-once rows; `ProjectCompleted` is a `raw` that writes `scope_projects`). Not done: the old files are kept (the owner's default is the old projectors, so they cannot be deleted at this exit); the phase 0 exit (both ports live on dev for a day, `projector_upsert_misses = 0`) needs `DECLARED_PROJECTORS` set on dev, which is the owner's call.

**Task P0.12: unreadable events (owner's decision (a)) and P0.11's follow-ups (added 2026-10-15)**
- Decision (a): a stored row this build cannot read (its payload no longer decodes, or its tag left the registry) is handled per event. The store reports it instead of failing the whole read, and a projector treats it as a poison event it can name without running it. It records the event, skips it and goes on. Skipping is loud.
- **Status (2026-10-15): done.**
  - **Store.**
    - `GraphEventStoreClient.ts` adds `UndecodableEvent { sequenceNumber, eventId, tag, reason: UNKNOWN_TAG | PAYLOAD | READ, detail }`, `OnUndecodable`, `ReadOptions` and `UnregisteredTagCount`.
    - `queryStream` takes an optional fourth argument `{ onUndecodable }`, and `SubscribeOptions` gains `onUndecodable`.
    - The Postgres store decodes with `decodeLiveEventNode` (an `Either`, exported from `graph-eventstore/postgres`). A caller that passes a reporter gets each unreadable row reported in stream order and left out of the stream; for a subscription, the high-water mark still passes the row.
    - A caller that does not pass a reporter fails with the named defect `StoredPayloadUndecodable` (the sequence is in its detail), not a bare `ParseError` or `TypeError`. `toLiveEventNode`, used by `getById` and ghost `fetch`, raises the same defect.
    - The optional `unregisteredTagsBetween(after, upTo)` counts the events whose tags this registry does not know, per tag, with each tag's last sequence (Postgres). The reader layers project it.
    - The memory, KV and SQLite stores ignore the option. KV keeps its `onUndecodablePayload` hook. The typed-channel plan (`2026-10-06-effectful-payload-decode-handoff.md`) is unchanged.
  - **Declared runtime (`Runtime.ts`).**
    - The lane takes `LaneItem = AnyEvent | UndecodableEvent` in sequence order. The live subscription queues each report. The backlog merges the reports with the events by sequence.
    - An unreadable row is a run of its own, like a `sequential` handler. One transaction records it in `<schema>.projection_undecodable_events` (P0.5's poison reporting, made durable) and advances the checkpoint past it.
    - A handler's `ParseError`, or a read in the handler that hit an unreadable ancestor (`StoredPayloadUndecodable`, reason `READ`), is now recorded the same way under the event's own sequence. Before this, it was skipped with only a warning.
    - Every advance past events of unknown tags logs a warning naming them: the idle step, and the end of `runUntilCaughtUp`.
  - **Old runtime (`RelationalProjector.ts`).**
    - Rows of the projector's own tags are queued with the events and skipped in order: one transaction records the row and advances the checkpoint. `FreeRelationalProjector` hands the developer its stream, so it records the row and leaves it out.
    - The gap filler passes unreadable rows of other tags.
    - The gap filler also runs a frontier step every second (`advanceToFrontierEverySecond`). When nothing of the projector's own tags lies in `(checkpoint, safe frontier]`, it advances the checkpoint to the frontier and warns with the unknown tags it passed. This ends the stall on tags the registry no longer has (`OnboardCoverageAssertedForRoute`, …).
    - `checkpointRef` only moves forward.
  - **Loud.**
    - Each skip logs an error line (projector, sequence, tag, id, reason, the decode error).
    - Each skip increments the counter `projector_undecodable_events_total{projector_name, projector_id, tag}`, and also `projector_events_failed`.
    - Each skip writes a row in `projection_undecodable_events` (created on the first skip, `@omit`; `Diff` treats it as an internal table).
    - `BuiltRelationalProjector.getUndecodable` returns `{ total, byTag, last }` for this process.
    - The runner's `/api/projectors` shows `undecodable` per projector, and the page card shows "Skipped N unreadable event(s)". `/api/projectors/:id` adds `undecodableRecorded` for a declared projector: the last 20 rows of the table, which survive restarts.
  - **Precondition reads: a command fails.** `captureContext`, `getById` and ghost `fetch` pass no reporter. A command whose precondition read meets an unreadable row therefore fails with the `StoredPayloadUndecodable` defect, which the error contract maps to UNEXPECTED with a reference id.
    - Why: a precondition read over a history with a hole can pass an invariant it should fail. A uniqueness check could miss the name it is about.
    - The release that made the row unreadable has to be fixed (a `revisePayload` with an upcast). Skipping is safe only where the reader can name what it skipped and the reader's output can be replayed: the projectors.
  - **P0.11 follow-ups.**
    - `Handler` and `ProjectorHandler` now require `EventStoreReader`. The runtime provides the store to each handler, and CoverageTargets' `withReader` bridge is gone. The pure handler tests provide an empty in-memory reader.
    - `testing.ts` `diffSchemas` compares every column as text (`round` too): each scratch schema's enum copies compare.
    - `withOldProjector` stops at the last stored event of the projector's own tags, not the head.
    - `Setup.runSetup` runs `.escape` before reading the catalog and planning, so a type an escape creates can be used by declared tables. This changes no setup hash.
  - **Tests.**
    - `src/test/projector/Undecodable.pg.test.ts` (4, `PROJECTOR_IT=1`). It writes with one registry and reads with another (`Note` narrowed in place, `Gone` removed), on a throwaway event table `zz_projtest_undecodable_<random>` (dropped afterwards) and harness scratch schemas:
      - the Postgres store reports the row per event in `queryStream` and in `subscribe`, fails an unasking read and `getById` with `StoredPayloadUndecodable`, and counts `Gone`;
      - the declared runtime, caught up, records the row, skips it, reaches the head past `Gone`, and records nothing new on a second run;
      - the declared runtime does the same live (`execute`);
      - the old runtime skips and records the row, and its frontier step passes `Gone` at the head.
    - `Runtime.pg.test.ts`'s ParseError test now checks the two recorded rows.
    - The projector suite: 91 tests, all pass. The memory and KV store suites, `CommandBuilder`, registry evolution and `revise-payload`: 115 tests, all pass. The runner's handler and API tests pass. CoverageTargets' conformance tests pass (4 run; the 2 that read dev's events were skipped during the dev reseed).
  - **Not done.**
    - Dev is not switched (`DECLARED_PROJECTORS`).
    - The runner's harness (`apps/projectors-runner/src/test/harness.ts`) keeps its own text `diffSchemas`, its `lastOwnSequence` and the `withoutTags` wrapper. They can now give way to `graph-eventstore/projector/testing` and the per-event reports.

Phase 0 total: 1 + 2 + 2 + 2 + 3 + 2 + 3 + 1.5 + 1.5 = **18 days** machinery (the findings said 10–13 for less: the harness, codegen and metadata are counted here), plus **3.5 days** of ports.

### Phase 1 — Logical shards, the contribution log, `undo`, `ctx.pending` (9 days + 16 days of ports)

**Task P1.1: `shardBy`, `ShardIndex`, membership, the startup checks (2 days)**
- Files: `src/projector/Shard.ts`, `Builder.ts`, `Lint.ts` (`MISSING_SHARD_COLUMN`, `PARTITION_KEY` as a reserved kind), `packages/events/src/shardRoots.ts` (`ShardRoot = "OrganizationCreated" | "NetworkModelCreated" | "NetworkSurveyProjectCreated" | "TrafficCountProjectCreated" | "CensusSurveyProjectCreated" | "UserAccountCreated"`), `apps/projectors-runner/src/resolveOrgId.ts` (becomes `ShardIndex.for("OrganizationCreated")`, losing the 60 s staleness), tests.
- Write:
  - `.shardBy(root | roots, { column, cardinality?: { max }, onManyShards?: "fail" | "each" })` with `root extends ShardRoot` (the static cardinality guard). The builder adds `(column, pk)` and `(column, <fk col>)` indexes to the model unless an index already leads with them (the `lookupIndexColumns` prefix rule).
  - `ShardIndex`: a `HashSet<string>` of root ids per root tag loaded at start by `queryStream` over the root tags (`idx_tag`), extended from the lane as root events arrive; `shardsOf(event)` = `ancestorClosure ∩ roots`, plus `event.id` when the event is a root (F§1.1).
  - Startup checks at `build()`/`execute`: every sharded tag reaches the root (`tagsReaching`, `EventRegistry.ts:1313`); the multi-key count per tag (walk each tag's backlink keys through `backlinkTargets`, count those reaching the root; more than one → `ProjectorDeclarationError` unless `onManyShards: "each"`); the cardinality count `SELECT count(*) FROM events WHERE tag = ANY($roots)` at start and on each root event, breach → `ProjectorDeclarationError` (status `error`, other projectors unaffected).
  - `reference` tags: tags handled by `.onReference(tag, (event, ctx) => intents)` run in the global lane and may write reference tables and `restate` sharded tables by key; `.on` tags are sharded, and a shard handler's intents for a sharded table get the shard column filled from `ctx.shard`; an intent naming another shard's id is a runtime error (F§8.5).
- Tests: membership on fixtures with closures of 1–20 ids; a synthetic registry where a tag reaches the root through two keys → refused, accepted with `"each"`; cardinality breach stops with the error; a per-projector unit test in `apps/projectors-runner/src/test/reachability.test.ts` asserting every sharded tag reaches its root (a registry change that cuts a path fails CI).
- Exit: tests pass.
- Effort: 2 days.

**Task P1.2: per-shard checkpoints and lanes (3 days)**
- Files: `src/projector/{Checkpoint.ts,Runtime.ts}`, `Diff.ts` (the checkpoint table's own migration), tests.
- Write:
  - `projection_checkpoints` becomes F§3.4's schema: `shard_id TEXT NOT NULL DEFAULT ''` (the global lane), `bucket INT NOT NULL DEFAULT 0`, `state TEXT NOT NULL DEFAULT 'LIVE'`, PK `(projection_id, shard_id)`; migration inside the gate: `ALTER TABLE … DROP CONSTRAINT projection_checkpoints_pkey, ADD PRIMARY KEY (projection_id, shard_id)` — the existing row becomes the global lane's row, so an unsharded projector is unchanged. `projection_shards (projection_id, shard_id, root_tag, root_seq, state, tombstoned_at)` and the `projection_frontier` view, both `@omit`.
  - Lanes on the **existing per-projector subscription**: the lane router takes each event, computes `shardsOf`, and offers it to each shard's `Queue` (created on demand; the root event itself is the shard's first event), reference tags to the global queue, everything else to "advance only". Lanes run under `Effect.forEach(readyLanes, runLane, { concurrency: 8 })` (env `PROJECTOR_LANE_CONCURRENCY`); each lane's batch commits its own checkpoint row with the P0.5 transaction. **Idle lanes advance:** on each feed tick, one fenced statement advances every idle lane of the projector to the feed head (`UPDATE projection_checkpoints SET last_sequence_number = GREATEST(…) WHERE projection_id = $1 AND shard_id = ANY($idle) AND owner_epoch = $e`); without it gql-api's `MIN(last_sequence_number)` would stall on the first quiet shard.
  - `wideEventContext` per lane: the org id from `ShardIndex` of orgs.
  - `.afterShardCatchUp((shard, ctx) => intents)`: a declared step the runtime runs once per shard when a lane's catch-up or replay completes (P1.3), for `refreshTargets`-style derivations.
  - gql-api needs no change for correctness: `MIN` over the rows is still the schema's frontier (slower for young scopes until P2.5).
- Tests (harness): events of two projects → two lanes, two checkpoint rows, rows carry the shard column; a reference event's `restate` updates rows in both shards and commits with the global row; an idle shard advances on the tick; a fenced lane rolls back only its batch; 8 shards with 9 ready lanes run at concurrency 8 (observable through a counter).
- Exit: tests pass; DemandPeriods and CoverageTargets gain `shardBy` (one line each) and run sharded on dev with no replay (their rows already carry `network_model_id` / `project_id`).
- Effort: 3 days.

**Task P1.3: per-shard replay and delete; `.version` replays every shard (1.5 days)**
- Files: `src/projector/Replay.ts`, `Runtime.ts`, `apps/projectors-runner/src/index.ts` (`POST /api/projectors/:id/shards/:shard/replay`, `…/delete`, `POST /api/projectors/:id/replay`; cluster-internal, no ingress), the page.
- Write: F§3.4's state machine. **Replay one shard:** `state := REPLAYING`; `DELETE FROM <every sharded table> WHERE <shard column> = $1`; checkpoint row := 0; catch-up from 0 through `queryStream` with `tracesTo: { <rootKey>: [shardId] }` and the projector's tags (uses the new index; the live subscription is still the old one in phase 1, so the lane buffers live events for its shard meanwhile and drains those above its checkpoint afterwards); `afterShardCatchUp`; `state := LIVE`. Reference tables are not touched by a shard replay. **Delete one shard:** `state := DELETING`, delete rows, delete the checkpoint row, tombstone in `projection_shards`; a late event for a tombstoned shard is dropped. **`.version(n)`:** every shard replayed at bounded concurrency, lowest lag first, live lanes untouched; the global lane's reference tables are truncated and replayed first (the only path that still needs "everything from 0"). Unsharded projectors keep P0.7's truncate-and-replay.
- Tests (harness): replaying one of two shards leaves the other's rows and checkpoint alone; a live event for the replaying shard is applied after catch-up exactly once; a deleted shard's late event is dropped; `.version` bump replays both.
- Exit: tests pass; the page shows per-shard state, lag and the replay button.
- Effort: 1.5 days.

**Task P1.4: the contribution log and `undo` emission (1.5 days)**
- Files: `src/projector/{Emit.ts,Combine.ts,Declaration.ts,Diff.ts}`, tests.
- Write: a table declared `deltas: { undo: true }` gets `<table>__applied (event_id TEXT, key JSONB, delta JSONB, undone_at TIMESTAMPTZ, PRIMARY KEY (event_id, key))`, `@omit`, carrying the shard column and deleted with its shard. Delta emission inserts the log rows in the same transaction; `undo` emission reads the contribution for `(of, key)` with `undone_at IS NULL`, applies its negation as a delta and marks it undone — all in one statement (`WITH c AS (UPDATE … SET undone_at = now() WHERE … RETURNING delta) INSERT … ON CONFLICT DO UPDATE SET n = t.n - (c.delta->>'n')::int`). `deltas: true` without `undo` gets no log (F§8.3). No current imperative projector uses deltas; phase 3's `stop_activity`, `onboard_od_analytics` and `headway_analytics` do.
- Tests: the P0.3 undo property through SQL; an undo arriving in a later batch than its delta; a second undo of the same event is a no-op; a shard replay rebuilds the log.
- Exit: tests pass.
- Effort: 1.5 days.

**Task P1.5: `ctx.pending` (1 day)**
- Files: `src/projector/{Runtime.ts,internal/ModelTable.ts}`, tests.
- Write: `ctx.pending(table, key) → Effect<Option<Row>>`: the resolver's row (as of the batch start) with the lane's combined intents so far for that key folded over it by `ModelTable.apply`. Key lookups only; a search (a `LIKE`, a range) is not expressible and the author uses `sequential`.
- Tests: a handler that reads a row an earlier event in the batch created sees it; the view equals what the sequential runner would show (property over random batches, comparing `pending` after k intents with `ModelTable` after k).
- Exit: tests pass.
- Effort: 1 day.

**Ports in phase 1.** Each follows the P0.10 procedure (rewrite in place, keep `.old.ts` unregistered until the conformance test is green, delete it at exit). Shard root per §5.

**Task P1.6: port Dispatch (2 days).** Project-sharded (`column: "project_id"`), `onManyShards: "fail"`. Sharded tables `scheduled_surveys`, `frequency_additional_routes` (now the direction suggestions), `execution_orders`; `.reference` tables `terminals`, `routes`, `zones` (`@omit` replicas) fed by `.onReference` handlers; `refreshTargets` (`DispatchProjector.ts:908`, called from 10 handlers) becomes `restate("scheduled_surveys", { scope: "terminal" | "route" | "zone" | "scheduling" | "suggestion", id })`; `.afterShardCatchUp` runs `refreshTargets` for the project. Tests: pure per handler; harness old-vs-new on the dispatch scenarios in both arrival orders (reference after surveys: `project_no_event_ordering_reference_after_surveys`); a terminal rename restates schedulings in two projects.

**Task P1.7: port NetworkModel (4 days).** Network-sharded (`column: "network_model_id"`). 43 handler registrations, ~20 tables, the nine `project_snapshot_*` views and `route_directions`, GIST indexes through `.index`. Restates: `restateTerminal/Agency/…` from `network_endings` by entity id, `refreshRouteShape` by route, network timezone from projects, `resolveOrganizationNetworkSlugs` by org (an `.onReference` restate: organisations are outside the network cone), the survey-acceptance standing count. The two snapshot handlers are `sequential: true` (they copy whole tables at a cutoff; slice 10 removes them). Projects are in the network cone (`NetworkSurveyProjectCreated.networkModelCreation`), so `projects` is sharded. Tests: pure per handler where the handler is more than one intent; harness old-vs-new on every network scenario; the endings cases (ending, retraction, un-ending) per migration doc 6b; a per-network replay leaves the other network alone. Owner action: none on dev (comments-only plan); prod gets a replay only if the diff shows a deliberate difference.

**Task P1.8: port the pure projectors (3 days).** One day for the pair of validations projectors + `survey_forms`, one for `schematic_maps` + `network_publications` + `identification_observations`, one for `project_memberships` (project-sharded; `accounts` is a reference table; the invitation match is `restate("project_invitations", { email })` from an `.onReference("UserAccountCreated")`). Each: `.table` declarations, handlers as one or two intents, old-vs-new harness test. `StopHeatmapProjector` (disabled) is not ported here; phase 3's wave A replaces it.

**Task P1.9: port the rest and delete the old builders (7 days).**
- `questionnaire` (2 days): project-sharded; the preset-version copy is `ctx.lookup.row` + upsert (the source backlinks the publication, so it is never in the same batch).
- `traffic_count_planning` (1.5 days): project-sharded; the cascade deletes by location (`:126`, `:453-468`) as `raw` with `writes` declared (non-causal delete by FK) — or child rows gain `location_id` and the cascade becomes causal `del`s; choose the latter when the test shows the column is cheap, else `raw`; `explodeSlots` as `restate` by scheme.
- `identification_processing` (1.5 days): network-sharded; `restateShape` by route; the clustering stays a view.
- `stop_sequences` (1.5 days): network-sharded; the `FreeRelationalProjector` worker becomes `.worker((ctx) => Effect)` on the builder (forked under the lease, stopped with it); handlers feed the dirty set from intents (`mark_directions_dirty` stays a SQL function called by a `raw`); the Part 4.1 fence problem goes away because the batch commits before the worker is signalled.
- `display_aliases` (0.5 day): unsharded; the allocation handler is `sequential: true` (a prefix search); the rest is intents.
- Then delete `RelationalProjector`'s and `FreeRelationalProjector`'s builders, their gap fillers and `runProjectorSetup`; `Checkpoint.ts` and `ProjectorSetup.ts` stay. `BillingProjector` keeps its own `execute` and gains the lease and a fenced checkpoint (liveness Part 3; 0.5 day inside this task). Update `CLAUDE.md`'s projector pattern and gotcha 7 (connections per projector: 1 subscription + handler connections until phase 2 makes it 1 per process).
- Tests: as per port; the `packages/graph-eventstore` suite without the old builders' tests.
- Exit: `enabledProjectorsById` lists only new-API projectors; `grep -r "RelationalProjector" apps packages` finds no builder use.

Phase 1 total: 2 + 3 + 1.5 + 1.5 + 1 = **9 days** machinery, 2 + 4 + 3 + 7 = **16 days** ports (parallelisable across agents after P1.5).

### Phase 2 — Shared feed and scoped read-your-writes (7 days)

**Task P2.1: one feed per process (2.5 days)**
- Files: `src/projector/Feed.ts`, `Runtime.ts`, `apps/projectors-runner/src/index.ts`, tests.
- Write: `Feed.make(store, { tags: union of every enabled projector's tags, from: min(checkpoints) })` runs one `store.subscribe` and publishes `Delivered` events on a bounded `PubSub` (backpressure, so a slow projector slows the feed rather than growing memory; capacity env `PROJECTOR_FEED_BUFFER`, default 10,000), plus `FeedPosition` ticks (the frontier's position every 5 s and after every batch). Each projector's router subscribes to the `PubSub`; lanes keep their queues. **Joining:** a lane whose checkpoint is behind the feed's position at subscribe time (new projector, reset shard, paused shard) subscribes first and buffers, catches up through `queryStream` (cone query with `tracesTo` for sharded lanes; by tag for the global lane) from its checkpoint to the subscription position, then drains the buffer dropping anything ≤ its checkpoint (the "attach first" rule). The idle-lane advance uses `FeedPosition`. The per-projector subscription and the tick-based advance of P0.5 are removed. `PROJECTORS=<id,…>` env subset (liveness Part 4.5): overlapping subsets across deployments are safe under the leases.
- Tests: harness with two projectors on one feed: both catch up and stay live; a projector started late joins at its checkpoint without missing or duplicating events (seed events, start, append more during catch-up, assert exactly-once per lane); a slow lane does not block another projector's lanes beyond the buffer; `PROJECTORS` subset starts only the named ones.
- Exit: `pg_stat_activity` on dev shows one subscription (one `LISTEN` session, one scan connection) for the runner, not 16; CLAUDE.md gotcha 7 rewritten: `maxConnections ≥ laneConcurrency × projectors + 3`.
- Effort: 2.5 days.

**Task P2.2: cone catch-up on the index (0.5 day)**
- Files: `GraphEventStoreClientPostgres.ts` (`queryStream` lineage filter, `:736-754`), `LineageEventFilter.ts`.
- Write: confirm `queryStream` with `tracesTo: { <key>: [shardId] }` and a tag list compiles to `flat_ids @> $1 AND tag = ANY($2) AND sequence_number > $3 ORDER BY sequence_number LIMIT $4` and uses the Q1 index (`EXPLAIN` in a test); add `maxSequenceNumber` to the lane's catch-up call so it stops at the join position. `subscribe`'s JS matcher (`:2155`) is left alone: the shared feed carries no lineage filter.
- Tests: the plan test; a catch-up of one project's cone on dev reads only that cone's rows (`rows returned == cone size`).
- Exit: a new shard's catch-up cost is proportional to its cone (measure: a 1-row cone catches up in < 50 ms on dev).
- Effort: 0.5 day.

**Task P2.3: liveness leftovers that still apply (1 day)**
- The live-tail fix (Part 1) is landed (`PostgresLiveDelivery.ts`); nothing to do. Part 2's watchdog exists (`:294`); add the two metrics it asked for if missing: notification-silence seconds and events delivered by tick rather than by notification (`eventstore_live_tick_deliveries_total`). Part 3 is in P1.9. Part 4.1 is resolved by the port. Part 4.2 is P0.9. Part 4.3: with poison isolation (P0.5) the projector stops with the seq; keep "no retry" and add a `POST /api/projectors/:id/resume` that re-runs after the fix — the retry schedule stays off. Part 4.4: `withProjectorLease("pg_trickle:deploy", deploy(…))` around the deploy at startup (two pods starting together must not run the same DDL) — needed until phase 3 removes the deploy. Parts 4.6–4.7: the connection budget and PgBouncer notes in `CLAUDE.md`.
- Tests: the tick-delivery counter increments in the existing "notification never arrives" contract test.
- Exit: the liveness doc's status line updated to list what remains (nothing, or W8 items).
- Effort: 1 day.

**Task P2.4: `projection_frontier` and `x-required-scope` (2.5 days)**
- Files: `apps/gql-api/src/consistency.ts` (`ensureConsistency`, `requirementFrom`), `apps/gql-api/plugins/read-your-writes.ts`, `src/projector/Checkpoint.ts` (notify payload gains `shard`), `apps/dashboard/src/lib/graphql/runtime.ts` (one header), `docs/reference/read-your-writes.md`.
- Write: the request may carry `x-required-scope: <id>[,<id>]` (the dashboard sends the current project id and network id when it has them; both, since schemas differ in their root). For each schema the query touches, the waiter reads `projection_frontier WHERE projection_id = $p AND shard_id = ANY($scopes)`; if the schema has a row for one of the scopes, wait on that row's `last_sequence_number`; else fall back to `MIN` over the schema (unsharded projectors, or a scope the schema has not seen). The notification carries `{ schema, shard, sequence }`; the waiter wakes on a matching shard or on the global row. The timeout and the `Consistency timeout` message are unchanged (the client retries by message).
- Tests: `run-command`/waiter tests in gql-api: a lagging shard the request does not name does not delay it; a named lagging shard does; no header → `MIN`; the notification with a shard wakes only waiters of that shard or of the schema minimum.
- Exit: on dev, with one shard artificially paused (`state := PAUSED` through the page), a write-then-read on another project returns without waiting the 2 s timeout.
- Effort: 2.5 days.

**Task P2.5: `ProjectorState` lag per shard on the page (0.5 day)**
- Files: `apps/projectors-runner/src/index.ts`.
- Write: lag = feed position − min over the projector's lanes; the per-shard table shows each lane's lag and state. SSE stream unchanged in shape.
- Exit: visible on dev.
- Effort: 0.5 day.

Phase 2 total: **7 days**.

### Phase 3 — Replacing pg_trickle, projection by projection (38–46 days)

> **Superseded (2026-10-15) by the fast track at the top of this plan:** no oracle waves, no `_next` schemas, no conformance driver; one production release. Kept for the record.

**Rules for every cutover.**
1. **Same schema, same table and view names, same columns** (types may widen; a column may be added; none dropped). `apps/gql-api/read-models.json` and the three runner view sets name the consumers; a dropped column breaks a dashboard query at codegen time, so the cutover test regenerates gql-api's schema and runs the dashboard typecheck.
2. **Conformance on dev before the switch.** The new projector runs under `withSchema("<schema>_next")` on dev beside the deployed pg_trickle projection; `scripts/conformance.ts` (P3.0) diffs every table (`EXCEPT ALL` both ways, modulo an allowlist: pg_trickle's internal columns, floating-point columns rounded to 6 decimals, `refreshed_at`-style timestamps). Required: 0/0 after a full replay **and** after appending a scenario to dev while both run. Then the dashboard pages that read the schema are opened by hand (the list from `read-models.json`).
3. **The switch** is one commit: remove the projection from `analyticsProjections`; the runner's deploy with `prune` drops its stream tables (`Deploy.ts:329`, `:569`) — check that the dependents the runner-created views have on them are re-created afterwards (`ensure*Views` are forked daemons at start; make them wait for the projector's gate, P3.0); rename the projector's schema to the real name; it replays from 0 into fresh tables. Reads of that schema are empty for the replay's duration (seconds on prod at 1,318 events; minutes on dev).
4. **Rollback** within the cutover window: re-add the projection to `analyticsProjections`, rename the imperative schema back to `_next`; the deploy rebuilds the stream tables.
5. **The oracle is only dev.** pg_trickle is never re-deployed to prod for a schema that was cut over.

**Task P3.0: the conformance driver and the view ordering (1.5 days)**
- Files: `apps/projectors-runner/scripts/conformance.ts`, `apps/projectors-runner/src/index.ts` (`ensure*Views` run after every projector's gate has run; `notifyGqlApiSchemaChanged` after each cutover), `src/projector/testing.ts` (`diffSchemas` reused).
- Write: `conformance --schema onboard_surveys --next onboard_surveys_next [--round col:6 …] [--ignore col …]`: lists tables of the declaration, diffs, prints counts and the first 20 rows per side, exits non-zero on any difference. A `--watch` mode re-diffs every 10 s while a scenario is appended.
- Tests: the driver's own test on two scratch schemas with a planted difference.
- Exit: usable on dev against `demand_periods` vs the retained `demandPeriodsProjection` (in `allProjections`, never deployed — deploy it to a scratch schema by CLI for this check only; the owner runs the deploy CLI, never an agent).
- Effort: 1.5 days.

**Projection tasks.** Each: Files `apps/projectors-runner/src/analytics/<Name>Projector.ts` (+ `.test.ts`); Write: the pg_trickle declaration's golds as tables (the silvers are the intents: one handler per source tag, `upsert`/`delta`/`restate` as the gold's SQL dictates), the `rawSql` views as `.view`, smart tags carried over; Tests: pure handler tests, harness on the scenarios, the conformance run on dev (the exit); Effort as listed. Shard roots per §5. Order within a wave is free.

| Wave | Projection (schema) | Lines / golds / silvers / raw | Consumers (reads in `read-models.json`; runner views) | Pattern under intents | Effort |
|---|---|---|---|---|---:|
| **A — warm-up, lowest risk** | `stop_heatmap` | 146 / 1 / 1 / 2 | 0 direct; publication | the disabled `StopHeatmapProjector` already exists: port it to intents (`delta` on stop × bucket), enable, cut over | 1 d |
| A | `field_usage` | 378 / 2 / 4 | low | `delta` per user × day | 1 d |
| A | `users_devices` | 322 / 7 / 0 | 18 (admin) | pure upserts | 1 d |
| A | `activity` | 446 / 2 / 2 / 1 | activity graph | `delta` per network × day × series (was FULL refresh every 60 s) | 1.5 d |
| A | `platform_stats` | 824 / 12 / 3 / 1 | 12 (admin page) | `delta` counters; a few `restate` | 2 d |
| **B — project analytics** | `traffic_count_results` | 831 / 5 / 1 | 15 | project-sharded; sums per location × slot as `delta` | 2 d |
| B | `questionnaire_progress` | 573 / 6 / 2 | 18 | project-sharded; quota counts as `delta`, zone totals `restate` | 2 d |
| B | `dispatch_warnings` | 716 / 5 / 8 | 15; survey_states | project-sharded; `restate` per scheduling (reads dispatch's own replicas — it must not read `dispatch.*`: carry the needed scheduling facts as reference tables fed from the same events) | 2 d |
| B | `typical_day` | 749 / 4 / 3 | 12 | network-sharded; `packages/typical-day` holds the pure logic; `restate` per direction × period | 2.5 d |
| B | `admin_areas` | 850 / 11 / 2 / 2 | 33; network_workspace | project/network; joins the `geo` schema (Overture); `restate` per area; `refreshAfterGeoLoad` becomes `POST /api/projectors/admin_areas/restate-all` called by `apps/geo-loader` | 3 d |
| **C — survey core** | `onboard_surveys` | 1,545 / 6 / 14 / 2 | 18; all three view sets | project-sharded; surveys, trackpoints, readings, stop matches as upserts (trackpoints are append-only `insert`); `verdict-silver` becomes the validations' tables joined by view | 4 d |
| C | `frequency_surveys` | 600 / 3 / 8 / 2 | survey_states, publication | project-sharded; sessions, vehicles, passenger events as upserts; the `gps_trace_linestring` type rewrite on every deploy (perf doc, deferred) disappears with the declaration | 2.5 d |
| **D — derived analytics (deltas, sufficient statistics)** | `stop_activity` | 1,058 / 3 / 5 | publication | `delta` on `(stop_area, direction, bucket)` with `undo` on retractions; `packages/stop-activity` holds the logic | 3 d |
| D | `onboard_od_analytics` | 657 / 7 / 3 | 17; publication | `delta` on OD cells per direction × period with `undo`; the deferred `(route_id, towards_terminal_id, period_id)` indexes from the perf doc are declared here | 3 d |
| D | `headway_analytics` | 1,062 / 12 / 4 / 2 | 18; network_workspace, publication | `delta` on `(n, sum, sumsq, min, max)` per direction × period; fits as views; `period_estimates_direction_idx` declared | 3.5 d |
| D | `demand_profile` | 1,491 / 4 / 0 | 12 | `restate` per direction × period over the two above; `packages/demand-periods` logic | 3 d |
| D | `sampling_target_progress` | 1,233 / 7 / 5 | 17 | project-sharded; the coverage solver is already imperative (phase 0): progress = blocks × survey outcomes, `restate` per scope; block ids unchanged | 3 d |
| D | `network_confidence` | 547 / 4 / 4 / 3 | 12; network_workspace, publication | network-sharded; evidence and staleness per entity as `delta`/`upsert`, `restate` for summaries | 2.5 d |
| D | `network_history` | 1,448 / 6 / 11 / 1 | 18; network_workspace | network-sharded; one `insert` per act, session numbering stays in the `changes` view (perf doc) | 3 d |
| **E — location (or W8)** | `location_history` | 445 / 3 / 3 / 5 | 10; survey_states | 59,919 of 61,666 dev events are pings; user × window shards are W8's design. Recommended: leave on pg_trickle until W8, or port the FR-status facts only (the `fr_status_facts` table survey_states reads) and let W8 own the pings | 2–4 d |
| E | `field_ops` | 165 / 1 / 2 | field ops page | reads positions: follows `location_history` | 1 d |

**Task P3.retire: remove pg_trickle (2 days, after the last cutover)**
- Files: `packages/pg-trickle-projector` (delete, with its CLI and tests), `apps/projectors-runner/src/index.ts` (the deploy, `refreshAfterGeoLoad`, the lease around it), `GraphEventStoreClientPostgres.ts` (the `block_source_ddl` handshake: `SET LOCAL pg_trickle.block_source_ddl` and the ddl-hash reconcile comment; harmless to keep, cleaner to remove), `docker-compose.yml` (`shared_preload_libraries`, keep `pg_stat_statements`), `CLAUDE.md` and `docs/architecture/overview.md`, the memory notes under "Projectors / pg_trickle" (owner).
- Owner actions: CNPG `Cluster` parameters on prod (drop `pg_trickle` from `shared_preload_libraries`; a rolling restart); `DROP EXTENSION pg_trickle` after the last stream table is gone; the `trickle_projector.deploy_hashes` table dropped.
- Exit: no `pgtrickle` relation in `pg_class` on dev; the runner starts with no deploy step; the 24/s catalog read the perf doc measured is gone from `pg_stat_statements`.

Phase 3 total: 1.5 + waves (6.5 + 11.5 + 6.5 + 21 + 3–5) + 2 = **~52 days** sequential; the findings' "4–6 days each, only when a measurement asks" was for the opt-ins, not this. Waves parallelise across agents (each projection is independent); with two agents on D the calendar is ~8 weeks. Range stated in §0 assumes `location_history` goes to W8.

---

## 5. Migration path for the 15 imperative projectors

| Projector (schema) | Phase | Shard root → column | Needs | Notes |
|---|---|---|---|---|
| `demand_periods` | 0 (P0.10) | network → `network_model_id` (added in P1.2) | pure intents (8 upserts, 5 LWW groups) | canonical pure port |
| `coverage_targets` | 0 (P0.11) | project → `project_id` | `restate` by scope; `ctx.lookup.row` for the retraction's scope | canonical restate port; block ids unchanged |
| `dispatch` | 1 (P1.6) | project → `project_id` | `restate` (`refreshTargets`, 10 call sites), `.reference` (terminals, routes, zones), `afterShardCatchUp` | the global-lane cross-shard restate case |
| `network_model` | 1 (P1.7) | network → `network_model_id` | `restate` (11 sites), `sequential` (2 snapshot handlers, until slice 10) | largest; per-network replay is the payoff |
| `onboard_survey_validations`, `frequency_survey_validations` | 1 (P1.8) | project | pure | |
| `survey_forms` | 1 (P1.8) | project | pure | |
| `schematic_maps` | 1 (P1.8) | network | pure | |
| `network_publications` | 1 (P1.8) | network | pure | |
| `identification_observations` | 1 (P1.8) | network | pure | |
| `project_memberships` | 1 (P1.8) | project; `accounts` reference | `restate` by email from the reference lane (or `ctx.pending`) | |
| `questionnaire` | 1 (P1.9) | project | `ctx.lookup.row` + upsert | 36 handlers |
| `traffic_count_planning` | 1 (P1.9) | project | `raw` for non-causal cascades, or causal `del`s once children carry `location_id`; `restate` by scheme | |
| `identification_processing` | 1 (P1.9) | network | `restate` by route | clustering stays a view (+ the trigram GIN from the perf doc) |
| `stop_sequences` | 1 (P1.9) | network | `.worker` + dirty set from intents; `raw` for the SQL functions | fixes liveness Part 4.1 |
| `display_aliases` | 1 (P1.9) | unsharded (global lane) | `sequential` for allocation | scopes span orgs/networks/projects |
| `stop_heatmap` (disabled) | 3 wave A | network | `delta` | replaces the pg_trickle projection of the same name |

**Coexistence during a port.** Old and new runtimes run in the same runner, on the same schema and tables, **one projector at a time**:
1. The new file is written beside the old (`<Name>Projector.old.ts`, unregistered); both build. The harness test runs a scenario through both into scratch schemas and `diffSchemas` must be 0/0 (stamp columns included).
2. `enabledProjectorsById` points at the new one. At its first start the gate finds the old `projection_setup` row (hash mismatch) and runs the catalog diff against the tables the old setup created: expected plan = comments only (the smart tags are re-rendered) and, in phase 1, the checkpoint table migration. No replay. The existing checkpoint row becomes the global lane's row; sharded tables already carry their shard column (every imperative table has `project_id` / `network_model_id` today, which is why the roots were chosen as they were).
3. If the conformance test shows a deliberate difference (a bug fixed by the port), the port ships with `.version(1)` and the owner notes the replay in the deploy.
4. Rollback = point `enabledProjectorsById` back at `.old.ts`; the checkpoint is shared, so the old projector resumes where the new one stopped (the old runtime ignores the extra checkpoint columns). The `.old.ts` file is deleted when the port's exit check passes on dev.
5. The two runtimes hold one lease key each (`projector:<schema>.<id>`), so the two files can never run together even by mistake.

---

## 6. Test strategy

| Layer | What | Where | Runs |
|---|---|---|---|
| **Pure handler tests** | `handler(event, ctxFromFixture)` → intents; `expect(intents).toContainEqual(upsert(…))`; stamps from `occurredAt`; no database | `apps/projectors-runner/src/<Name>Projector.test.ts` | always |
| **Combine-rule property tests** | the four properties of P0.3 (sequential equivalence, idempotence, split invariance, undo inverse) over random intent sequences with stamp ties and groups; the same through the emitter into Postgres (P0.4) | `packages/graph-eventstore/src/test/projector/` | always (pure); `PROJECTOR_IT` (SQL) |
| **Declaration checks** | every enabled projector's declaration parses and lints clean; every sharded tag reaches its root; multi-key tags are declared; the row-types file is current | `apps/projectors-runner/src/test/{declarations,reachability}.test.ts` | always (no DB) |
| **Type tests** | `ddl` interpolation; `.on` tag ∈ `.events`; table name ∈ declared; `shardBy` ∈ `ShardRoot`; `Key<T>`/`Numeric<T>` from the generated rows | `*.test.types.ts` | always |
| **SQL harness** | P0.6: scratch schema per test, scenario events through the runtime, rows read back, `diffSchemas` | `graph-eventstore/projector/testing` | `PROJECTOR_IT=1` against the dev Postgres (the `fixtures.ts` connection); CI job with the compose DB |
| **Old vs new conformance (phases 0–1)** | a scenario through the old builder and the new, 0/0 on every table, both arrival orders | per port's test | `PROJECTOR_IT` |
| **pg_trickle vs new conformance (phase 3)** | `scripts/conformance.ts` on dev: full replay and live appends, rounded floats, allowlisted columns; dashboard pages opened by hand | per cutover's exit | dev, by the engineer; the owner runs any deploy CLI |
| **Runtime tests** | batching, poison isolation, fencing, lanes, idle advance, replay/delete, feed join (P0.5, P1.2, P1.3, P2.1) | `graph-eventstore/src/test/projector/*.pg.test.ts` | `PROJECTOR_IT` |
| **gql-api waiter** | scope header, shard notifications, fallbacks (P2.4) | `apps/gql-api/src/test` | always (fake pool) |
| **Benchmarks** | combine + emit at N = 100/1,000/10,000 vs F§8.6; both carriers | `vitest bench`, non-blocking | on demand |

No frontend tests. No tests for one-intent handlers beyond the conformance run (the house rule: tests for complex logic).

---

## 7. Risks

| Risk | Where it bites | Mitigation |
|---|---|---|
| A poison event inside a batch of 1,000 | any lane | single-event bisect on failure (P0.5); the dashboard names the seq; `resume` after the fix |
| A non-insert upsert on a missing row is a silent lost write | every LWW table | `projector_upsert_misses` metric (P0.4); the pattern for late reference data is `restate` + `afterShardCatchUp`, never a bare update |
| Array and PostGIS columns do not fit `unnest` | demand_periods (`day_of_week[]`), every spatial table | the carrier map; `jsonb_to_recordset` and EWKT (P0.4), benchmarked |
| The builder's generics recurse over the registry (TS2589; the registry is at the depth limit) | `Projector.for(routeLabEventsRegistry)` with 43 handlers | keep `on<Tag extends EventTags[number]>`; reachability at runtime; row types from a generated flat file (F§1.4 option C) |
| Declaration drift stops a projector at start (`DeclarationDriftError`) | first start after a port or a type change | dev first, always; the plan is printed; `.version` + `.migration` is the documented way out |
| `.version` replay truncates under live reads | read-your-writes schemas | brief; per-shard from phase 1; a "beside and swap" path only for type changes |
| Cross-shard restates from the global lane interleave with a shard replay | dispatch, coverage | `afterShardCatchUp` re-derives (F§7.1) |
| An event in two shards | future cross-project acts | refused at build unless `onManyShards: "each"` |
| gql-api's `MIN` over per-shard rows stalls on a quiet shard | every consistency schema from P1.2 | idle-lane advance on the feed tick (P1.2); `x-required-scope` (P2.4) |
| `DROP INDEX CONCURRENTLY` blocked by pg_trickle's event trigger | Q1 on prod | checked on dev first; the session-level `SET` fallback |
| A phase 3 cutover drops a column a dashboard query reads | any wave | rule 1 (same names, same columns); gql-api schema regen + dashboard typecheck in the cutover test; `read-models.json` names the consumers |
| The runner-created cross-schema views break while stream tables are dropped and tables re-created | survey_states, network_workspace, publication | `ensure*Views` ordered after the gates (P3.0); `notifyGqlApiSchemaChanged` after each cutover |
| Phase 3 is long and the oracle is dev-only | all waves | waves ordered by risk; each cutover independent; pg_trickle stays until the last; never re-deployed to a cut-over schema |
| `RelationalProjector.ts` and `index.ts` are shared, uncommitted files | every task that edits them | minimal edits, committed by explicit path; `Checkpoint.ts` extraction keeps the old builder's diff small |
| Effect 4 / effect-qb later | the builder's model | `TableModel` shaped as effect-qb's; the DDL-string path stays as the escape hatch (F§4.6) |

---

## 8. Owner actions per phase

| Phase | Action |
|---|---|
| Q | Deploy the migrating services (gql-api, event-sync-server); the index builds concurrently on first boot; confirm on prod with the size and `EXPLAIN` checks of Q1. No replay. |
| 0 | `pnpm install --filter graph-eventstore` (the parser). Deploy the runner with the two ports: no replay (comments-only plan). If a port carries `.version(1)`, expect a truncate-and-replay of that schema (seconds on prod). Watch `projector_upsert_misses`. |
| 1 | Deploy the runner per port batch. P1.2's checkpoint-table migration runs in the gate on first start. No replays unless a port says so (NetworkModel: only if the conformance diff shows a deliberate fix; slice 6 already asked for a NetworkModel/Dispatch/Coverage/StopSequences/IdentificationProcessing replay — do both in one window if still pending). Env: `PROJECTOR_LANE_CONCURRENCY`, `PROJECTOR_BATCH_SIZE` defaults are fine. |
| 2 | Deploy runner and gql-api together (the notification payload gains `shard`; the old waiter ignores it, the new waiter accepts both). `TARGET_MAX_CONNECTIONS` / `EVENTSTORE_MAX_CONNECTIONS` can drop (one subscription per process). Optional: a second runner deployment with `PROJECTORS=…` for the heavy ones. |
| 3 | Per cutover: run the conformance driver on dev (the agent runs it; any pg_trickle deploy CLI is yours), review the diff and the pages, then deploy the switch commit; the replay into fresh tables is seconds on prod. After the last cutover: CNPG `shared_preload_libraries`, `DROP EXTENSION pg_trickle`, drop `trickle_projector`; update the memory notes under "Projectors / pg_trickle". `geo-loader` gets the `restate-all` call for `admin_areas`. |

---

## 9. Open questions, with recommended answers

1. **Subpath export or root barrel for the new API?** *Recommended:* `graph-eventstore/projector` (and `/projector/testing`), mirroring `graph-eventstore/postgres`; it keeps the registry-deep types out of every importer of the root.
2. **Replay on `.version`: truncate in place, or build beside and swap schemas?** *Recommended:* truncate in place (views and the GraphQL schema stay valid; shards make it per-shard in phase 1); beside-and-swap only for type changes through `.migration`.
3. **Row types: generated file or untyped column names?** *Recommended:* generated (`rows.generated.ts`, CI-checked), landing after the first two ports so they do not block on it.
4. **The cross-schema runner views (`network_workspace`, `survey_states`, `publication`)** cannot be `.view` declarations (the no-cross-schema lint). *Recommended:* keep them as runner-created views through phase 3, ordered after the gates; revisit as query-layer material (W2) once every schema they read is imperative.
5. **`x-required-scope` value from the dashboard?** *Recommended:* both the project id and the network id of the current route, comma-separated; the waiter matches whichever the schema's frontier knows.
6. **Batch cap and lane concurrency?** *Recommended:* 1,000 and 8, env-overridable; revisit with the benchmark numbers from P0.4 on prod-sized batches.
7. **`location_history` and `field_ops`: phase 3 or W8?** *Recommended:* W8. Port only `fr_status_facts` if `survey_states` needs it before W8; pg_trickle then stays for those two schemas, and P3.retire waits for W8 or ports them minimally.
8. **When do the old builders go?** *Recommended:* at the end of phase 1 (P1.9), once the last port is registered; `BillingProjector` keeps its own `execute` plus the lease.
9. **Replay and delete over HTTP on the runner?** *Recommended:* yes, cluster-internal (no ingress), plus the same through a small CLI (`pnpm --filter @routelab/projectors-runner replay --projector x --shard y`) for the owner's runbooks.
10. **Conformance tolerance for statistics (headway fits, OD shares)?** *Recommended:* round to 6 decimals; any residual difference is explained in the cutover's test file, not waved through.
11. **`admin_areas` after `geo-loader` runs?** *Recommended:* the loader calls `POST /api/projectors/admin_areas/restate-all`; the `restate` per area re-reads `geo`.
12. **Should `.table` accept effect-qb `Table.make` now?** No: Effect 3. The model is shaped for it; the overload comes with W0.
13. **Partition opt-in?** Not built (owner). The `PARTITION_KEY` lint kind is reserved so a `partitioned:` option has its guard the day it is needed.

---

## 10. Order and effort

```
Q1 (0.5 d) ─────────────────────────────────────────────────────────────────────────────┐
P0.3 combiner ─┬─► P0.4 emitter ─┐                                                      │
P0.1 parser ───┴─► P0.2 model ───┼─► P0.5 runtime ─► P0.7 builder+diff ─► P0.10 DemandPeriods ─► P0.11 CoverageTargets
                   P0.6 harness ─┘            └─► P0.8 rows, P0.9 metadata (any time after P0.7)
                                                                           │
P1.1 shards ─► P1.2 lanes ─► P1.3 replay ─► P1.4 undo ─► P1.5 pending ─► P1.6 Dispatch ─► P1.7 NetworkModel ─► P1.8/P1.9 ports (parallel) ─► old builders deleted
                                                                           │
P2.1 feed ─► P2.2 cone ─► P2.3 liveness ─► P2.4 scope header ─► P2.5 page
                                                                           │
P3.0 driver ─► wave A ─► wave B ─► wave C ─► wave D ─► (wave E or W8) ─► P3.retire
```

| Milestone | Effort (one engineer) |
|---|---:|
| Q1 | 0.5 day |
| Phase 0 machinery (P0.1–P0.9) | 18 days |
| Phase 0 ports (P0.10–P0.11) | 3.5 days |
| Phase 1 machinery (P1.1–P1.5) | 9 days |
| Phase 1 ports (P1.6–P1.9) | 16 days (parallelisable) |
| Phase 2 (P2.1–P2.5) | 7 days |
| **Through phase 2** | **~54 days ≈ 11 weeks sequential; ~8.5 weeks with ports in parallel** |
| Phase 3 (P3.0, waves A–D, retire; E to W8) | 38–46 days (parallelisable per projection) |

The first three tasks to build: **Q1** (independent, half a day, measurable at once), **P0.3** (the combiner: pure, property-tested, the heart of the contract, no dependencies), **P0.1 + P0.2** (the parser and the declaration model, which everything from P0.4 on consumes).
