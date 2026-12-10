> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-15-projector-data-architecture-audit.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Projector data architecture audit

**Date:** 2026-10-15 · **Scope:** the read side (imperative projectors, pg_trickle projections, runner-managed views, API exposure) · **Method:** read-only; code at the commit of 8d0f310d5 plus the uncommitted tree; dev database measured through the pgtrickle catalog at 15:30–15:40 UTC.

Dev at the time of measurement: **4,215 events (5.5 MB)** feed **526 stream tables** (113 golds, 198 bronze `evt_*`, 212 silver intermediates), **1,349 dependency edges**, **1,055 pg_trickle triggers**, **638 `_pgt_guard` functions**, and **16 imperative schemas**. The database is 1,796 MB, of which **1,640 MB is pg_trickle's own bookkeeping** (`pgt_refresh_history` 824 MB, `pgt_scheduler_jobs` 83 MB, `pgt_dependencies` 43 MB, `pgt_stream_tables` 42 MB); stream-table data is 176 MB; imperative schemas total under 8 MB.

---

## 0. Summary: recommendations ranked by value ÷ effort

| # | Recommendation | Saves | Risk | Effort |
|---|---|---|---|---|
| R1 | **Add the parity invariant as a job** (every stream table's `count(*)` against its own defining query, plus orphan checks against `public.events`), surfaced on the runner dashboard and as an alert. On dev today it flags 36 of 523 tables, including the four verdict bronze tables and `ob_trace_stats`. | Catches every drift class seen today (stale intermediate, orphaned rows after a reseed, a silently failing atomic group) in minutes instead of by a user noticing "0 trackpoints". | None to data; the check is `SELECT`-only and runs ~1 min on dev. On prod, run it off-peak or sample. | S |
| R2 | **Split the onboard gold into facts and shapes**: `onboard_surveys.surveys` (scalar, DIFFERENTIAL-safe) and `onboard_surveys.survey_shapes` (geometry/jsonb), and delete `od_local_surveys`, `dp_onboard_trips`' status restatement and `hw local_surveys`' status restatement, which exist only because a DIFFERENTIAL reader cannot touch the gold's geometry. | 3 FULL-300 s intermediates, 3 restatements of "what is this survey's status / verdict", one `'VALIDATED'` literal, and the ~12 `evt_*` re-joins they carry. | GraphQL surface changes (~20 dashboard operations touch `onboard_surveys`); the virtual `survey → validation` FK moves with the facts table. | M |
| R3 | **One located-pings intermediate** (`location_history_int.located_pings`), read by OnboardSurveys, FrequencySurveys, FieldOps, PlatformStats. Today the ping→user rule is restated four times over the largest table in the store (77 % of all events). | 3 copies of the biggest table (on dev: 53,183 + 56,447 stale rows for 3,264 pings), 3 DIFFERENTIAL maintenance paths, 3 change buffers. | Cross-projection read, which is already the norm (254 edges already point into `onboard_surveys_int`). | S |
| R4 | **Stop `onboard_surveys_int` being the hub.** Give the bronze layer its own owner schema (`evt`) so claims do not land in whichever theme projection first used a tag. 17 of 21 projections depend on `onboard_surveys_int`; the whole DIFFERENTIAL graph forms **one atomic group of 435 tables**, and one member's failure (live now) freezes all of them. | Blast radius: a failure in one theme stops being a failure in every theme. Clarifies ownership: bronze is not a theme. | Needs pg_trickle's atomic-group policy (`diamond_consistency`) checked at projection boundaries; a redeploy reinitialises every bronze. | M |
| R5 | **Share the fold, not the table** for route/direction liveness. Four imperative projectors (`network_model`, `stop_sequences`, `identification_processing`, `coverage_targets`) keep their own `network_endings`/`retracted_endings` and restate "is this live". Keep the tables (no cross-schema reads is the rule) but derive them with one TypeScript fold exported from `packages/commands/src/lineage.ts`, which the commands already use. | One rule instead of four; the drift class where a route reads live in the stop-sequence editor and ended in the identification queue. | Replay of the three non-network-model projectors after the change. | M |
| R6 | **Delete dead code and dead tables**: 6 undeployed pg_trickle ports (3,262 LOC), 4 `Counting*.ts` files in no list (838 LOC), 2 `.old.ts` projectors + `StopHeatmapProjector` (1,639 LOC), `knownExternalTables` entry for a table that does not exist, 17 `projection_setup` tables, and ~20 golds with no reader (§6). | ~5,700 LOC, ~25 stream tables, every "is this file live?" mistake (`reference_counting_locations_served_by_imperative`). | None if the readers list in §6 is verified against `schema.graphql` first. | S |
| R7 | **Normalise the vocabulary at the column level**: `trip_*` in `dispatch_warnings` means an FR's commute; `routes.vehicle_id` means vehicle type; `agencies` means operators; `onboard_surveys_with_validation` carries no validation; three status enums carry members nothing produces. | Fewer wrong readings of the schema by people and agents. | Renames ripple into GraphQL and the dashboard; batch with R2. | M |
| R8 | **Fix dev now**: the onboard atomic group has failed 22 times since 14:59 ("row identity v2: field 'f5' … JSONB"), costing 1,161 s; a second error "UNION types text and bigint cannot be matched" appeared at 15:22. Until it is fixed, every DIFFERENTIAL table is frozen (only 23 of 305 have a `data_timestamp` after 15:00). Also cap `pgt_refresh_history` retention (824 MB for a 5 MB store). | Trust in dev. | — | S |

Everything below gives the evidence, the measurements and the decision each item needs.

---

## 1. Ontology map

The read side has two owners of truth: the imperative schemas (read-your-writes, one writer each, checkpointed; all 16 at sequence 4216 = head on dev) and the pg_trickle analytics projections (eventual; 21 deployed from `analyticsProjections`, `packages/pg-trickle-projector/src/projections/index.ts:93-120`). Views the runner creates (`network_workspace`, `survey_states`, `publication`) compose both at read time.

Legend: **C** consistent (imperative, in `CONSISTENCY_SCHEMAS`, `apps/gql-api/schemas.ts:88-123`), **I** imperative but not in the consistency list, **E** eventual (pg_trickle), **V** runner view.

| Entity / fact | Canonical home | Other places it is derived or copied | Same rule? |
|---|---|---|---|
| **Project** (typed) | `network_model.projects` (C) | bronze `evt_network_survey_project_created` and the other two project tags; `admin_areas_int.aa_created_projects`; `location_history_int.project_timezones`; `dispatch.zones.project_id` | Yes (it is a creation event). |
| **Network model timezone** | `network_model.network_models` (C) from `NetworkModelCreated` | `demand_profile_int.dp_network_tz`, `onboard_od_analytics_int.od_network_meta`, `headway_analytics.local_surveys.timezone_tzdb`: **the earliest survey's project timezone**; `activity_int`: the model's own zone, else its first project's (Activity.ts header) | **No — three rules.** The model's own zone vs the earliest survey's project zone vs the first project's zone. They agree only while every project of a network shares one zone. |
| **Route** (service) | `network_model.routes` (C) | `dispatch.routes` (@omit replica, DispatchProjector.ts:250); `identification_processing.od_pair_routes`; `stop_sequences.route_liveness` (:212); `coverage_targets.scope_routes`; bronze `evt_route_documented` claimed by `onboard_surveys_int`, read by 14 projections; `network_confidence_int.nc_route_numbers`; `network_history.route_acts` | Liveness restated 4× imperatively (see Direction). Short name: `routeDocumentedSilver` reads `COALESCE(shortName, routeNumber)` (route-silver.ts) and NetworkModelProjector folds corrections; the imperative `od_pair_routes.short_name` and the pg_trickle `nc_route_numbers` both fold `RouteNameCorrected` + alternative names — same inputs, two implementations. |
| **Direction** (one way, named by `towards`) | `network_model.route_directions` view (NetworkModelProjector.ts:1451-1475): live `DirectionDocumented` per `(route, towards)` (DISTINCT ON earliest), else the route's stored ends | `stop_sequences.direction_keys` (:251); `identification_processing.od_pair_directions`; `coverage_targets.scope_directions` / `scope_direction_ends`; pg_trickle `liveDirectionsSql` (route-silver.ts) instantiated as `nc_route_directions`, `stp_route_directions`, `ss_directions`; `directionJoins` resolution in 9 projections and its TypeScript twin in 5 imperative projectors | Mostly. One divergence to verify: `liveDirectionsSql` does not collapse two live `DirectionDocumented` on the same `(route, towards)`; the imperative view keeps the earliest. |
| **Route/direction liveness** ("is it still in the network") | `network_model.network_endings` + `retracted_network_conclusions` (C, NetworkModelProjector.ts:1316-1345) | `stop_sequences.network_endings` + `retracted_endings` (:227-241); `identification_processing.network_endings` + `retracted_endings` (:670-682); `coverage_targets.scope_retracted_endings`; pg_trickle `STANDING_DIRECTION_ENDINGS_SQL` / `notRetracted()` in 7 projections | Same intent, **four hand-written imperative folds** and one SQL fold. Dev parity: all three imperative `network_endings` tables hold 0 rows (no endings on dev), so drift is untested. |
| **Terminal** | `network_model.terminals` (C) | `dispatch.terminals` (geom + centroid replica, :210); `headway_analytics_int.hw_terminal_refs`; `onboard_od_analytics_int.od_terminal_refs`; `dispatch_warnings_int.dw_terminal_points`; `field_ops_int.fo_terminal_points`; `admin_areas_int.aa_terminal_geoms`; `network_confidence_int` terminal entities; `network_history.terminal_acts` | "Terminal → its network model" is restated at least 6 times as tiny FULL tables because the terminal silver carries geometry a DIFFERENTIAL reader cannot hash (pg_trickle #14). |
| **Stop area / stopping location** | `network_model.stop_areas`, `stop_locations` (C) | `stop_sequences.stop_areas_geom` (ST_MakeValid, retires discontinued; :285) and `stop_locations_geom` (:303); `onboard_surveys_int.ob_stop_area_shapes` (raw GeoJSON, **keeps discontinued areas**, resolves absorption one hop; OnboardSurveys.ts:1334-1373) and `ob_stopping_location_points` (:1376); `admin_areas` STOP entities; `stop_activity_int.sa_*` | **No.** Two spatial-matching copies with different liveness rules and different geometry cleaning. A stop made in a discontinued area matches in `onboard_survey_stop_matches` but not in the stop-sequence editor. |
| **Demand period** | `demand_periods.demand_periods` (C; declared-runtime projector) | `headway_analytics_int.hw_demand_periods` (HeadwayAnalytics.ts:233-295; also folds legacy `TransitPatternDefined`), read by OD, DemandProfile and TypicalDay; `network_history` demand-period acts; `display_aliases` | Same latest-wins rule, two implementations (TS fold vs DISTINCT ON per attribute). Dev parity: 0 vs 0. |
| **Scheduling / assignment** | `dispatch.scheduled_surveys` (C) | `dispatch_warnings_int.st_dw_schedulings` (E); `survey_states.scheduling_windows` (V); `onboard_surveys_int.ob_survey_schedulings`; `frequency_surveys_int.freq_sessions`; `headway_analytics_int.hw_sessions`; `field_usage_int.usg_shifts`; `questionnaire_progress.zone_planned_shifts`; `sampling_target_progress` | Window end: `survey_states` builds absolute time from local date + time in the project zone with a past-midnight wrap; `dispatch_warnings` works in minutes-since-midnight. Compatible, not shared. |
| **Onboard survey (trip)** | `onboard_surveys.onboard_surveys_with_validation` (E; OnboardSurveys.ts:798-1209) | `onboard_od_analytics_int.od_local_surveys` (3-state status; :200-225); `demand_profile_int.dp_onboard_trips` (eligibility); `survey_states.onboard_survey_states` (adds UNFINISHED; survey-states-views.ts:64-80); `location_history.survey_intervals` (open/closed; LocationHistory.ts:109-164); `dispatch_warnings.executions.execution_status` (:587); `activity` SURVEYS/RECEIVED series; `admin_areas_int.aa_accepted_surveys`; `sampling_target_progress.coverage_survey_completions`; `platform_stats`, `field_usage` (measured minutes) | **Status is restated in 8 places** with four different enum spellings (§3). |
| **Survey trace** | `onboard_surveys_int.ob_gps_points` (E; :359-386) → golds `onboard_survey_readings` (all pings, :1291), `onboard_survey_trackpoints` (from departure, :1245), intermediates `ob_trace_stats` (:399) and `ob_trace_lines` (:411) → gold columns `total_trackpoints`, `gps_trace_linestring`, `bounding_box` | Ping→user resolution also in `frequency_surveys_int.freq_located_pings` (:242-256), `location_history_int.login_sessions` + `location_history.location_pings` (:69-191), `field_ops_int`, `platform_stats_int.ps_ping_count` | Identical SQL in the first two; same semantics in LocationHistory. **Today's bug lives here**: the review panel reads `total_trackpoints` (from `ob_trace_stats`) while the accuracy strip reads `onboard_survey_readings` (from `ob_gps_points`); `items.ts:173` coalesces the stale 0. |
| **Verdict** (accept / reject / retract) | RYW: `onboard_survey_validations.verdicts` + `validations` (C; surveyVerdicts.ts:119-139 restates the standing verdict) and the frequency twin | Analytics: `onboard_surveys_int.survey_verdicts` + `survey_latest_verdicts` (verdict-silver.ts:43-122), read by 10 projections; `onboard_od_analytics_int.od_survey_validations` relabels ACCEPTED as `'VALIDATED'` (:176-181); `headway_analytics.local_surveys` adds an explicit `PENDING`; `network_model.survey_acceptances` + `retracted_survey_acceptances` (NetworkModelProjector.ts:1261-1290) for trace flags; the backlink-shape twin `surveyVerdictStart.ts` | The latest-wins-acceptance-wins-tie rule is the same in the two primary homes by construction (comment in surveyVerdicts.ts:13). The other three are partial restatements. The queue read the eventual copy (in flight). |
| **Identification observation** | `identification_observations.identification_observations` (C) | processing: `identification_processing.*` (C); `network_confidence_int.nc_identified_observations` (own link + rejection folds; NetworkConfidence.ts:145-212); `activity_int.obs_*`; `platform_stats_int.ps_id_contexts`, `ps_standing_id_rejections` | **"Which route explains this observation" is restated twice**: `identification_processing.route_identity_sightings` (IdentificationProcessingProjector.ts:824) and `network_confidence_int` route matching (:249-270). Both use the one normaliser (`routeNumberSql` from `@routelab/events/route-numbers`, wrapped as `normalise_route_number()` at :561-574) — the normaliser is **not** duplicated; the matching predicate is. |
| **Coverage target / block** | `coverage_targets.coverage_blocks` (C; TS solver in `coverage-solver/`) | `sampling_target_progress_int.st_cov_blocks` + `st_cov_block_segments`: the same solver transliterated to SQL (SamplingTargetProgress.ts header, "both solvers derive the same block id") | Two implementations of one algorithm, joined by a nullable FK (`schemas.ts` NULLABLE_FOREIGN_KEYS). Dev: `cbp_route_block_met` holds 864 rows, its query returns 0. |
| **Count session / run** | `traffic_count_planning.surveys`, `posts`, `session_verdicts` (C) | `traffic_count_results.counting_session`, `counting_run` (E); `platform_stats_int.ps_tc_session_time`; `field_usage_int` shifts | Session time: CountingResults (union of run windows) vs PlatformStats (sum of distinct run windows) — stated the same, implemented twice. |
| **Field usage minutes** | `field_usage.billable_shifts` (E) | `packages/billing/BillingProjector.ts` re-derives minutes from execution events (FieldUsage.ts header, "two implementations that can drift; accepted") | Known, accepted divergence. |
| **Confidence level** | `network_confidence.entity_confidence` + per-kind views (E) | `network_workspace.snapshot_entity_confidence` restates the ladder at a checkpoint (network-workspace-views.ts:153-188) | Same ladder, two SQL bodies. |
| **Direction stage** | `network_workspace.direction_stages` (V; :53-92) | `snapshot_direction_stages` (:103-145) | Same rungs, two bodies; the snapshot's `periods_*` are NULL at a past checkpoint. |
| **Admin-area membership** | `admin_areas.*` (E) | — | Single home. |
| **Publication** | `network_publications.standing` (C) | `publication.*` views (V) | Single home; the views are the public floor. |

Shared SQL that is genuinely single-sourced and should stay so: `route-silver.ts` (direction resolution, standing endings), `verdict-silver.ts`, `departure-silver.ts` (departure as amended, vehicle-form answers), `kept-path-silver.ts`, `@routelab/events/route-numbers`.

---

## 2. Duplication inventory

| Fact | Where it lives | Class | Drift risk and concrete failure mode | Who reads it |
|---|---|---|---|---|
| **GPS trace of an onboard survey** | `ob_gps_points` → `onboard_survey_readings` (DIFF 10 s); `ob_trace_stats`, `ob_trace_lines` (DIFF, unscheduled) → `onboard_surveys_with_validation.total_trackpoints` etc. (FULL 10 s) | E / E | Intermediates refresh only when the atomic group succeeds. **Today on dev:** `ob_trace_stats` holds 40 rows from before the reseed, `is_populated = false`, none of the 4 current surveys present; the gold says `total_trackpoints = 0` (COALESCE, OnboardSurveys.ts:957) while `onboard_survey_readings` has the 343 points. | Dashboard: `queueOnboardSurveys`, `onboardSurveyDetail`, `onboardSurveyPage`, `listOnboardSurveys`, `fieldOpsOnboardTrace`, `traceCandidates` (MIXED); `items.ts:173`, `survey-readings.ts:47-58`. Observer: none. |
| **Ping → user** | `ob_gps_points` (OnboardSurveys), `freq_located_pings` (FrequencySurveys), `login_sessions`+`location_pings` (LocationHistory), `fo_*` (FieldOps), `ps_ping_count` (PlatformStats) | E ×4 | After the dev reseed (events truncated 14:53, 194 FULL tables re-ran on `SOURCE_TRUNCATED`, DIFF-on-DIFF tables did not): `location_pings` has **49,919 orphan rows of 53,183**; `freq_located_pings` **50,431 orphans of 56,447 plus 2,752 duplicate ids**. Every FR trail, headway GPS binding and field-ops proximity on dev is computed over phantom pings. | `getUserLocationHistory`, `getUserSurveyIntervals`, `getProjectFieldResearcherStatuses` (EVENTUAL); `current_field_researcher_status` view; frequency `surveys.gps_trace_linestring` (1 dashboard reader). |
| **Survey verdict** | RYW `onboard_survey_validations.validations`; analytics `survey_latest_verdicts`; `od_survey_validations`; `hw local_surveys.validation_status`; `network_model.survey_acceptances` | C + E ×3 + I | The analytics copies lag the RYW one by the refresh period, or forever when the group fails. **Dev now:** 7 verdict events since 15:19; the RYW tables hold them (1 accept retracted, 2 rejects retracted, none standing); the four analytics bronze tables hold **0 rows**, and `survey_latest_verdicts` holds **17 rows all referring to deleted surveys**. Any analytics gold counting accepted surveys is wrong on dev. The queue bug: `survey_states.onboard_survey_states` and `onboard_surveys` are eventual while the verdict is consistent, so a MIXED query showed the old standing. | Dashboard: `queueOnboardSurveys`, `queueCounts`, `queueFrequencySurveys`, `direction_stages` (reads the RYW table, correct), `accepted_trips` (RYW, correct), `demandPeriodEstimates`, `odProjectFlows`, confidence, activity (all eventual). |
| **Survey status** | gold `status` (4 values produced), `od_local_surveys.status` (STARTED/COMPLETED/ABORTED), `survey_states` (+UNFINISHED), `survey_intervals` (open/closed), `executions.execution_status`, `hw local_surveys.status` (frequency) | E ×5 + V | A survey can read EN_ROUTE in the list, UNFINISHED in the schedule, GOING in dispatch warnings and STARTED in OD at the same moment, by design (different refresh periods) and by drift (atomic group). The UNFINISHED rule lives only in the view (correct: it needs `now()`). | `listScheduledSurveys`, `fieldOpsNetworkDay`, `getFrequencySurveyDetail`, `listDispatchExecutions`, `odReadiness`. |
| **Network timezone** | `network_models.timezone` (C); `dp_network_tz`, `od_network_meta`, `hw` route tz (earliest survey's project); `activity` (model, else first project) | C + E ×3 | Bins in `demand_profile`, `typical_day`, `stop_activity` and `headway_analytics` can be an hour off `activity` and the dashboard's displayed zone for a network whose first-surveyed project used another zone. | `demandProfileOfNetwork`, `typicalDayBins`, `stopActivityCells`, `headway*`, `networkActivityDays`. |
| **Stop-area boundary (for matching)** | `stop_sequences.stop_areas_geom` (C, MakeValid, retires discontinued) vs `ob_stop_area_shapes` (E, raw, keeps discontinued) | C + E | A discontinued area still absorbs onboard stops (`onboard_survey_stop_matches`) and therefore stop-activity and typical-day cells, while it is gone from the stop sequence and the public page. An invalid polygon matches in one and not the other. | `stopActivity*`, `typicalDay*`, `queueStoppingActivity` vs `getRouteStopSequence`, `workspaceStopAreas`, `publication.direction_stops`. |
| **Route/direction liveness** | `network_model.network_endings` (C) and three imperative copies; SQL copies in 7 projections | C ×4 + E | Four hand folds of `*Discontinued / *Retracted / *Absorbed / NetworkConclusionRetracted`. Untested on dev (0 endings). A missed tag in one copy (the memory note on `StopLocationRemoved` splitting into two tags, 2026-10-15, is exactly this hazard) shows a route live in one queue and ended in another. | Everything. |
| **Coverage blocks** | `coverage_targets.coverage_blocks` (C, TS) vs `st_cov_blocks` (E, SQL) | C + E | Block ids must be byte-equal across two solvers; `cbp_route_block_met` is already out of parity on dev (864 vs 0). Progress rows name blocks the planner re-solved (acknowledged in `NULLABLE_FOREIGN_KEYS`). | `coverageProgress`, `ModulesSamplingTargets`, `CoverageProgressRoutesQuery` (MIXED), observer `effectiveRouteCoverages`, `FindAssignmentsCoverageFinished`. |
| **Terminal → network model (+ point)** | 6 tiny FULL tables | E ×6 | Low (one row per terminal), but 6 FULL schedules for one fact. | Internal. |
| **Demand periods** | `demand_periods` (C) vs `hw_demand_periods` (E) | C + E | Low; same rule, two implementations; the analytics copy is the one three other projections read, so a change to the imperative fold must be mirrored. | `getPeriodEstimate`, OD, DemandProfile, TypicalDay. |
| **Field minutes** | `field_usage` vs billing | E ×2 | Accepted; documented in FieldUsage.ts. | Grafana, FlexPrice. |
| **Confidence ladder / stage rungs** | live tables vs `snapshot_*` views | E + V | Low; both are SQL in the same repo; a rung added to one and not the other shows in the snapshot page. | `WorkspaceRouteInspectorQuery`, `snapshotTerminals`. |
| **"Route explains observation"** | `identification_processing.route_identity_sightings` (C) vs `nc` matching (E) | C + E | A change to the identity rule (e.g. alternative numbers, decided 2026-10-15) must be made twice; confidence would count sightings the queue does not, or the reverse. | `queueNames`, `route_observation_evidence` view vs `listRoutesWithinProject` confidence. |

---

## 3. Semantic consistency

**Vocabulary (route = service, direction = one way named by destination, trip = one run, stop area ⊃ stopping locations, acts).**

| Finding | Where | Verdict |
|---|---|---|
| `trip` meaning an FR's commute, not a run | `dispatch_warnings`: `trip_id`, `commute_trips`, `cm_trips`, `cm_per_trip`, `ctr_trips`, bronze `evt_trip_to_survey_location_started` / `_canceled` (event tags `TripToSurveyLocation*`) | Clash with the 2026-10-09 vocabulary. The GraphQL root already says `fieldOpsCommutes`. Rename the columns/tables `commute_*`; the event tags are an event-design question (events are not in prod). |
| `trip` meaning a run | `onboard_od_analytics.trip_od_flows`, `sample_trips`, `demand_profile.*trips*`, `typical_day`, `stop_activity`, `publication.accepted_trips`, event `OnboardSurveyTripEnded` | Correct. |
| `vehicle_id` meaning vehicle type | `network_model.routes.vehicle_id`, `network_workspace.suspects` (`b.vehicle_id = a.vehicle_id`), snapshot tables, dispatch | Misleading next to `vehicle_queue_entry` (a physical vehicle). Rename `vehicle_type_id`. |
| `agencies` / `agency_id` meaning operators | `network_model.agencies`, `routes.agency_id`, `od_pair_routes.agency_id`; `network_history.operator_acts`; events `AgencyDocumented` | Mixed. The history table says operator, the model says agency. |
| `formality` | `network_model.routes.formality_asserted` (78 mentions in NetworkModelProjector.ts), `OperatorFormalitySchema` / `TerminalFormalitySchema` (events.ts:133-146), dashboard batch-import | The memory note says the term is retired; it is live in the model and the events. Decide one way. |
| `onboard_surveys_with_validation` | the onboard gold | It carries no validation (OnboardSurveys.ts:1502-1512); the validation is a virtual relation from another schema. Name it `onboard_surveys.surveys`, as `frequency_surveys.surveys` already is. |
| `local_*` and `hw_*`/`od_*` replica names exposed as golds | `headway_analytics.local_surveys`, `local_vehicles`, `local_arrivals`, `local_boardings`, `local_left_queue`, `route_models`, `hw_route_*` are in the **public** schema with `@omit` | Implementation leaking into the exposed schema. They should be intermediates (`_int`). |
| Direction key | `(route_id, towards_terminal_id)` everywhere; `direction_id` only on `route_directions` | Consistent. |

**Status enums that mean different things.**

| Enum | Members | Produced | Note |
|---|---|---|---|
| `onboard_survey_status` | STARTED, ARRIVED_AT_TERMINAL, BOARDED_VEHICLE, EN_ROUTE, COMPLETED, ABORTED, UNFINISHED | gold: ARRIVED_AT_TERMINAL, EN_ROUTE, COMPLETED, ABORTED; view adds UNFINISHED | STARTED and BOARDED_VEHICLE are never produced (OnboardSurveys.ts:937-942); the dashboard and the `survey_states` rule still enumerate them (survey-states-views.ts:70). |
| `survey_processing_status` | PENDING_PROCESSING, PROCESSING, PROCESSED, FAILED | PROCESSED or NULL | Three dead members. |
| `frequency_survey_status` vs `headway_survey_status` | OBSERVING, COMPLETED, ABORTED(, UNFINISHED) | both | Two enums for one fact. |
| `onboard_survey_validation_status` / `frequency_…` | ACCEPTED, REJECTED; **absence = PENDING** | | |
| `headway_validation_status` | PENDING, ACCEPTED, REJECTED | explicit PENDING | Opposite convention to the RYW tables. |
| `od_survey_validations.validation_status` | `'VALIDATED'` / `'REJECTED'` text | | A third spelling, internal only (OnboardODAnalytics.ts:178). |
| `stop_sequence_status` (`current`, `stale`, `computing`), `direction_stop_assertion` (`serves`, `does_not_serve`), `confirmation_status`, projects `status` (`active`, `completed`, `archived`), `stop_reason_enum` (payload literals) | lowercase | | Everything else is UPPERCASE (memory rule). PostGraphile constant-cases labels, so the GraphQL names already differ from the stored values. |
| `dispatch_warnings.executions.execution_status` | IN_PROGRESS → read as GOING by `scheduled_survey_outcomes` (:147) | | A fourth spelling of "still going". |

**Nullable vs zero.**

- `total_trackpoints`: `COALESCE(tr.total_trackpoints, 0)` (OnboardSurveys.ts:957) while `total_distance_meters`, `avg_gps_accuracy_meters`, `first_trackpoint_at` are NULL in the same row when the stats row is missing. So 0 means "no trace" **or** "stats not computed yet / stale". `items.ts:173` then `?? 0`. Make it NULL when `tr.survey_id IS NULL` (unknown) and 0 only when the aggregate says 0, or drop the column and count `onboard_survey_readings` (R2).
- `total_stops_recorded`, `total_passengers_*` are COALESCEd to 0; `passengers_total`, `peak_load`, `count_incomplete` are NULL before departure. Documented per column; acceptable, but the convention is not written anywhere a reader can find it.
- Literal columns kept "so the GraphQL schema doesn't change": `device_id 'unknown'`, `boarded_vehicle_at NULL`, `end_gps_point NULL`, `gps_trace_pending_flush FALSE`, `gps_points_ordered '[]'` (OnboardSurveys.ts:944-979); frequency `gps_points_ordered` (FrequencySurveys.ts:368), `passenger_events` NULL `group_size`, `member_responses`, `vehicle_id`, `left_reason`, `left_member_count` (:543-545). The dashboard still names `deviceId` (8 files), `boardedVehicleAt` (8), `processingStatus` (10) in fragments; verify whether any renders them before dropping.

---

## 4. Consolidation candidates

Each stays inside one theme. Savings are measured on dev where possible; "ST" = stream table.

### C1. Split the onboard gold into facts and shapes (R2)

- **Merges:** `od_local_surveys` (OnboardODAnalytics.ts:200-225), the status/eligibility part of `dp_onboard_trips` (DemandProfile.ts), and the frequency twin `headway_analytics.local_surveys` (HeadwayAnalytics.ts:325-371) **into** a scalar gold `onboard_surveys.surveys` (no geometry, no jsonb) that DIFFERENTIAL readers can join directly; geometry and jsonb (`gps_trace_linestring`, `bounding_box`, `matched_geom`, `match_corrections`, `end_of_line_answers`, `vehicle_answers`) move to `onboard_surveys.survey_shapes` keyed by survey id.
- **Theme:** still "onboard surveys". The consumers stop owning survey facts.
- **Saves:** 3 ST (one FULL 300 s, one AUTO 30 s), three restatements of status and verdict, the `'VALIDATED'` literal, `od_terminal_refs` and `hw_terminal_refs` (they exist to reach the network model without the gold), ~400 LOC. Dev refresh work of the three: 11 s/24 h (small today; it grows with surveys because they are FULL).
- **Risk:** every dashboard operation on `onboard_surveys` (≈20, all MIXED/EVENTUAL) and the virtual FK targets (`validations`, `onboard_survey_stops`, `survey_states`, `publication.accepted_trips`) change their target table name. Batch with the rename in §3.
- **Migration:** deploy (replace); dependants reinitialise; dashboard codegen; `read-models.generated.ts` regenerates.
- **RYW:** no. The RYW `validations` keeps its `@foreignKey` onto the new facts table.
- **Decide:** do the split, or keep `od_local_surveys` as the one analytics-local copy and delete the other two restatements only.

### C2. One located-pings intermediate (R3)

- **Merges:** `freq_located_pings`, the `located` CTE of `ob_gps_points`, `login_sessions` + the resolution in `location_pings`, `fo_*` ping resolution **into** `location_history_int.located_pings` (id, occurred_at, user_id, device_id, lon, lat, accuracy, speed, heading, altitude), DIFFERENTIAL, append-only.
- **Theme:** LocationHistory is "where people were"; the others read positions and bind them to their own windows (`ob_survey_windows`, `freq_bounds`), which stay theirs.
- **Saves:** 2–3 copies of the largest table (3,264 of 4,215 events on dev; the same proportion holds in prod), 2 DIFF maintenance paths with change buffers and 2 × 4 CDC triggers, one rule. On dev it would also have prevented 100,350 orphan rows.
- **Risk:** adds a cross-projection edge; the pattern already exists 254 times into `onboard_surveys_int`. A DIFFERENTIAL reader of `located_pings` must not read geometry: keep lon/lat as floats (as today) and build points in the readers.
- **Migration:** deploy; OnboardSurveys/FrequencySurveys/FieldOps reinitialise their chains.
- **RYW:** no.
- **Decide:** approve the shared intermediate, and whether LocationHistory or a bronze-owner schema (C4) owns it.

### C3. Trace stats: collapse or guard

- **Options:** (a) fold `ob_trace_stats` and `ob_trace_lines` into the FULL gold as CTEs (one less staleness surface, but the gold then rebuilds every line every 10 s; cost grows with pings); (b) keep them DIFFERENTIAL and add the parity check (R1) plus `total_trackpoints` NULL-when-missing; (c) make the survey list count `onboard_survey_readings` through PostGraphile's aggregate instead of a stored column.
- **Saves (a):** 2 ST, 2 buffers; **(c):** the column and the bug class.
- **Risk (a):** FULL cost at prod scale; **(c):** one more aggregate per list row (indexed by `survey_id`, cheap).
- **Decide:** (b) now, (c) with C1.

### C4. A bronze owner schema; stop the hub (R4)

- **What:** today a bronze table is created once, in the `_int` schema of the first projection in deploy order that `.uses` the tag (Consolidate.ts:61-90, 182-240). OnboardSurveys is first, so `onboard_surveys_int` holds 48 of 198 bronze tables and is read by 17 projections (254 edges); `dispatch_warnings_int` holds 24 and is read by 15. Declare the bronze in a projection of its own (`evt`) that owns no gold.
- **Theme:** bronze is not a theme; giving it an owner removes a false one.
- **Saves:** no ST, but it removes the ordering dependency that makes OnboardSurveys the root of the graph, makes the dependency table readable, and is the precondition for splitting the atomic group.
- **The atomic group:** pg_trickle schedules the connected DIFFERENTIAL graph as one `atomic_group` — 435 of 526 tables on dev, FULL golds included (`onboard_surveys_with_validation` is a member). One failing member fails the unit (22 attempts × ~53 s since 14:59; the OD comment at OnboardODAnalytics.ts:184-188 records the same on prod on 2026-09-29 with 182 tables). `pgt_stream_tables.diamond_consistency` defaults to `atomic`; whether a relaxed policy at projection boundaries splits the unit is the thing to test next.
- **Risk:** a redeploy that moves 198 bronze tables reinitialises everything; do it once, in a quiet window.
- **Decide:** whether to own the bronze separately, and whether to test `diamond_consistency` per boundary table.

### C5. Share the liveness fold (R5)

- **What:** export one fold (route, direction, stop area, stopping location, terminal: standing endings minus retractions) from `packages/commands/src/lineage.ts` (the commands already fold lineage there) and have `NetworkModelProjector`, `StopSequencesProjector`, `IdentificationProcessingProjector` and `CoverageTargetsProjector` write their own `network_endings` tables from it.
- **Theme:** each projector keeps its own table (no cross-schema reads); only the rule is shared.
- **Saves:** 3 hand folds (~300 LOC), the drift class above.
- **Risk:** replay of three projectors (checkpoint reset per `reference_imperative_projector_replay`; audit INSERTs for ON CONFLICT first).
- **RYW:** yes — all four schemas are in `CONSISTENCY_SCHEMAS`; the replay must happen with the runner disabled.
- **Decide:** approve the shared fold and the replay window.

### C6. One network-timezone intermediate

- **Merges:** `dp_network_tz`, `od_network_meta`'s zone, `hw` route zone, `activity`'s rule **into** `network_timezones` (model's own zone from `NetworkModelCreated`, else its first project's) read by all.
- **Theme:** a network-model fact; lives with the bronze owner (C4) or NetworkHistory.
- **Saves:** 3 ST, one rule. **Risk:** bins shift for networks whose first-surveyed project is in another zone (none on dev). **Decide:** which rule is right — the model's own zone is the only one a user set.

### C7. One terminal-refs intermediate

- **Merges:** `hw_terminal_refs`, `od_terminal_refs`, `dw_terminal_points`, `fo_terminal_points`, `aa_terminal_geoms`' id→model part **into** `terminal_refs` (id, network_model_id) and `terminal_points` (centroid). **Saves:** 4–5 FULL ST and schedules. **Risk:** none. **Decide:** yes/no.

### C8. One stop-area-shape rule

- **What:** `ob_stop_area_shapes` (E) and `stop_sequences.stop_areas_geom` (C) disagree on discontinued areas and geometry cleaning. The owner rule keeps them in separate schemas; align the rule (does a stop made in a now-discontinued area still count there? the onboard comment at OnboardSurveys.ts:1331 says yes, the stop-sequence editor says no) and apply `ST_MakeValid` in both.
- **Decide:** the rule for discontinued areas.

### What should not be consolidated, and why

| Keep separate | Why |
|---|---|
| RYW `onboard_survey_validations` / `frequency_survey_validations` and the analytics `survey_latest_verdicts` | Owner rule: RYW is imperative, analytics eventual, linked by `@foreignKey`. Two homes is the design; the fix is to make readers choose the right one (the queue work in flight). |
| `dispatch` (C) and `dispatch_warnings` (E) | Different aspects: the plan vs advisory load; the split is documented and correct. |
| `coverage_targets` (C) and `sampling_target_progress` (E) | Targets vs progress; keep, but the solver duplicate is a candidate for a shared TS/SQL fixture test, not a merge. |
| `network_model` and `network_history` / `network_confidence` / `activity` | State vs acts vs evidence vs calendar: four aspects. |
| `demand_periods` (C) and `hw_demand_periods` (E) | Same reason as verdicts; but move `hw_demand_periods` to the bronze/shared owner so it is not "headway's". |
| `onboard_surveys` and `stop_activity` / `typical_day` / `demand_profile` / `onboard_od_analytics` | Each is one analysis; merging them would be the catch-all the owner forbids. The fix is C1 (one facts table they all read), not a merge. |
| `admin_areas` | One aspect, one home; its cost (380 s/24 h, 34 % of all refresh work on dev, `project_areas` FULL every 300 s rewriting 1.1 M rows/day) is a scheduling question, not a duplication. |
| `survey_states`, `network_workspace`, `publication` views | Read-time composition is the right place for `now()` and for mixing consistency classes; keep them views. |
| `field_usage` and billing | Accepted drift; revisit when billing is real. |

---

## 5. Staleness surfaces and the checks that catch them

**Chains most exposed.**

1. **The DIFFERENTIAL atomic group (435 tables).** Any member error freezes all. Dev now: `row identity v2: field 'f5' has unsupported structural type OID 3802 (JSON/JSONB)` from `pg_trickle::dvm::row_id_v2::encode_row_id_v2` (`public.events` column 5 is `backlinks jsonb`; no stream table has a jsonb column, so the source row identity is the suspect), and `UNION types text and bigint cannot be matched` (7 attempts from 15:22). Symptoms: 305 DIFF tables, 23 fresh; 4 bronze verdict tables empty; `survey_latest_verdicts` 17 orphan rows; the onboard gold not refreshed since 14:58:19 (schedule 10 s).
2. **Unscheduled DIFF intermediates under FULL golds** (`ob_trace_stats`, `ob_trace_lines`, `ob_ride_starts`, `freq_located_pings`, `survey_verdicts`): they refresh only as part of the group, so a stalled group leaves the FULL gold reading stale inputs while reporting a fresh `data_timestamp` of its own.
3. **DIFF-on-DIFF after a source truncate.** `SOURCE_TRUNCATED` re-ran 194 tables; everything downstream of a DIFF table kept its rows: 100,350 orphans in two ping tables, 17 in verdicts, 40 in trace stats.
4. **FULL tables on long schedules reading fresh DIFF tables** (`admin_areas` 300 s, `typical_day`/`stop_activity` 300 s, `onboard_od` 300 s): up to 5 minutes behind their inputs by design; acceptable, but `publication.networks.analytics_version` (publication-views.ts:113-116) takes the max `data_timestamp` across source schemas, so the public ETag moves before every source has caught up.
5. **Cross-system views.** `survey_states.onboard_survey_states` (E inputs) joined with `onboard_survey_validations` (C) in `queueOnboardSurveys`: a reject is visible in one column and not the other for one refresh period or for as long as the group fails.
6. **`consecutive_errors` is stale** (18 on tables that refreshed fine; 1 on `ob_trace_stats`), so health must be judged from `pgt_scheduler_jobs.outcome_code` (which did carry the errors) and `pgt_refresh_history`; `pgt_refresh_history.error_message` was NULL for every row.

**Cheap invariant checks** (all `SELECT`; the first ran in ~60 s on dev and found 36 mismatches):

```sql
-- 1. Parity of every stream table with its own defining query (run per table, statement_timeout 20 s).
SELECT format('select %L, (select count(*) from %I.%I), (select count(*) from (%s) q)',
              pgt_schema||'.'||pgt_name, pgt_schema, pgt_name, defining_query)
  FROM pgtrickle.pgt_stream_tables WHERE pgt_schema NOT IN ('public','zz_probe');

-- 2. Orphans: rows of a bronze or ping table whose event is gone.
SELECT count(*) FROM location_history.location_pings p
 WHERE NOT EXISTS (SELECT 1 FROM public.events e WHERE e.id = p.event_id);

-- 3. Bronze count = events count per tag (bronze is the root of everything).
SELECT st.pgt_name, (SELECT n_live_tup FROM pg_stat_user_tables t WHERE t.relid = st.pgt_relid) AS rows,
       (SELECT count(*) FROM public.events WHERE tag = <tag>) AS events
  FROM pgtrickle.pgt_stream_tables st WHERE st.pgt_name LIKE 'evt_%';

-- 4. Group health: the last job per atomic group.
SELECT unit_key, status, outcome_code, finished_at
  FROM pgtrickle.pgt_scheduler_jobs WHERE unit_kind = 'atomic_group'
 ORDER BY job_id DESC LIMIT 5;

-- 5. Freshness: any DIFFERENTIAL table whose data_timestamp is older than the newest event.
SELECT pgt_schema, pgt_name, data_timestamp FROM pgtrickle.pgt_stream_tables
 WHERE effective_refresh_mode = 'DIFFERENTIAL'
   AND data_timestamp < (SELECT max(persisted_at) FROM public.events) - interval '2 minutes';

-- 6. Today's exact bug, as a one-liner.
SELECT s.id, s.total_trackpoints, count(r.id) AS readings
  FROM onboard_surveys.onboard_surveys_with_validation s
  LEFT JOIN onboard_surveys.onboard_survey_readings r ON r.survey_id = s.id
 GROUP BY s.id, s.total_trackpoints HAVING s.total_trackpoints <> count(r.id);
```

Where to run them: the runner already has a dashboard and a `refreshAfterGeoLoad` loop (`index.ts`, every 5 minutes); checks 4–6 are cheap enough to run there every minute; checks 1–3 hourly or after every deploy and after every reseed.

**Decide:** add the checks to the runner (and alert on 4–6), or keep them as a CLI the operator runs after deploys.

---

## 6. Dead weight

**Code that nothing deploys.**

| What | Size | Note |
|---|---|---|
| `NetworkModel.ts`, `ProjectMemberships.ts`, `DemandPeriods.ts`, `StopSequences.ts`, `IdentificationObservations.ts`, `Questionnaire.ts` in `allProjections` but not `analyticsProjections` | 3,262 LOC | "Retained for reference" (index.ts:33-37); they drift from the imperative owners they mirror (`NetworkModel.ts` still models `formality`; `StopSequences.ts` is what `knownExternalTables` points at). |
| `CountingLocations.ts`, `CountingSchemeAssignments.ts`, `CountingSchemes.ts`, `CountingSurveys.ts` | 838 LOC | In **neither** list; the memory note records a lost afternoon editing one. |
| `knownExternalTables` entry `stop_sequences_int.st_latest_direction_trace` (index.ts:139) | — | The relation does not exist on dev. |
| `CoverageTargetsProjector.old.ts`, `DemandPeriodsProjector.old.ts`, the `DECLARED_PROJECTORS` switch (index.ts:146-153) | ~1,500 LOC | Keep until the declared runtime is the default, then delete. |
| `StopHeatmapProjector.ts` | 140 LOC | Compiled, disabled; the pg_trickle projection owns the schema. |
| `apps/projectors-runner/src/headway-analytics/`, `onboard-od/` | ~600 LOC | Only `onboard-od/math.ts` is referenced; the imperative pipelines were ported. Verify, then delete. |
| `RETIRED_VIEWS` (index.ts:1113) | — | Keep one release, then drop. |

**Stream tables and tables with no reader outside their own projection** (external = dashboard, observer, gql-api, public endpoint, field-attention, schematic-worker; verified by name and by loose substring; confirm against `apps/gql-api/schema.graphql` root fields before dropping):

- Golds in a public schema that nothing reads: `headway_analytics.local_surveys`, `local_vehicles`, `local_arrivals`, `local_boardings`, `local_left_queue`, `route_models`, `hw_route_arrivals`, `hw_route_bandwidth`, `hw_route_capacity`, `hw_route_curve` (all `@omit`; move to `_int` or delete); `onboard_od_analytics.matched_stop_visits`, `od_trip_fits`; `sampling_target_progress.st_cov_blocks`, `st_cov_block_segments`; `network_confidence.entity_evidence`; `questionnaire_progress.zone_combo_counts`, `zone_response_counts`; `users_devices.device_users`, `mobile_devices`; `traffic_count_results.counting_location_day`; `onboard_surveys.onboard_survey_trackpoints` (superseded by `onboard_survey_readings`, which the queue reads; the dashboard names it in two files — verify) and `onboard_survey_count_corrections` (two mentions, verify).
- Imperative tables nothing reads: 17 `*.projection_setup` tables; `network_model.survey_acceptances`, `retracted_survey_acceptances`, `survey_path_corrections`, `attribute_acts`, `direction_trace_acts`, `road_travel_retractions`, `retracted_network_conclusions` (internal to the projector; `@omit`, fine, but they are the C5 fold's working tables); `stop_sequences.route_liveness`, `direction_keys`; `identification_processing.od_pair_directions`; `questionnaire.response_submissions`, `response_abandonments`; `network_publications.share_link_history`, `share_link_revocations`; `schematic.cluster_*` (worker internals).
- Columns nothing reads: `gps_points_ordered` (both survey golds), `end_gps_point`, `gps_trace_pending_flush`; probably `device_id`, `boarded_vehicle_at` (named in fragments only).
- Views: `network_workspace.snapshot_entity_confidence` (read only through the two per-kind views: fine), `survey_states.scheduling_windows` (`@omit`, read by siblings: fine).
- Bookkeeping: `pgt_refresh_history` 824 MB (54,497 rows, 173,413 live tuples reported, so bloated) and `pgt_scheduler_jobs` 83 MB for a 5 MB event store; 1,003 refreshes/24 h of the `zz_probe`/`public.zz_*` probes. Set a retention and drop the probes.

**Decide:** delete the undeployed ports and the four `Counting*.ts` files now (git keeps them), and which of the no-reader golds to drop after the `schema.graphql` cross-check.

---

## Appendix A. Dev measurements (2026-10-15 15:30 UTC)

| Measure | Value |
|---|---|
| Events / size | 4,215 / 5.5 MB (`UserLocationCaptured` 3,264; next largest tag 270) |
| Stream tables | 526 = 113 golds + 198 bronze + 212 silver + 3 probes; per schema: `onboard_surveys_int` 61 (48 bronze), `network_history_int` 48 (37), `dispatch_warnings_int` 39 (24), `sampling_target_progress_int` 38 (16) |
| Effective modes | DIFFERENTIAL 305, FULL 174, NO_DATA 47; all 526 flagged `has_keyless_source` |
| Dependencies / triggers | 1,349 edges (1,120 ST→ST, 229 ST→table); 1,055 `pg_trickle` triggers; 638 `_pgt_guard_*` functions |
| Cross-projection edges into `onboard_surveys(_int)` | 254 (network_history 35, network_confidence 28, platform_stats 26, sampling_target_progress 20, stop_activity 18, frequency_surveys 17, dispatch_warnings 15, admin_areas 14, …) |
| Atomic group | 435 members (also 433/429/411 as the DAG was redeployed); 55 singletons; 9 fused chains |
| Refresh work, last 24 h | 49,027 refreshes, 1,082 s: NO_DATA 25,764 (282 s), FULL 11,616 (675 s), DIFF 11,625 (124 s). Top: `admin_areas.project_areas` 369 s (66 × 5.6 s, 1.13 M rows rewritten), `aa_terminal_geoms` 94 s, `qp_responses` 44 s, `coverage_survey_completions` 34 s |
| Group failures | 22 since 14:59 (1,161 s); errors: row identity v2 JSONB (20), UNION text/bigint (7), lock timeout (20 at 14:55), deadlock (5 at 15:17), worker died |
| Parity mismatches | 36 of 523 (list in §2/§5; includes `evt_onboard_survey_accepted` 0 vs 1, `evt_onboard_survey_rejected` 0 vs 2, `evt_onboard_survey_verdict_retracted` 0 vs 3, `evt_frequency_observation_rejected` 0 vs 1, `ob_trace_stats` 40 vs 4, `survey_latest_verdicts` 17 vs 0, `location_pings` 53,183 vs 3,264, `freq_located_pings` 56,447 vs 3,264, `cbp_route_block_met` 864 vs 0, `admin_areas.area_names` 11,989 vs 8,626, `stop_density_cells` 91 vs 18) |
| Imperative | 16 schemas, 177 relations, < 8 MB, every checkpoint at 4216 (= head) |
| Views | network_workspace 11, publication 13, survey_states 4 (+1 in location_history), network_model 13, coverage_targets 5, identification_processing 3, network_confidence 4, network_publications 4 |
| Code | live pg_trickle 17,120 LOC + 523 shared silvers; undeployed ports 3,262; unlisted Counting 838; imperative enabled 14,166; old/disabled 1,639; runner views 1,374 |
| pg_trickle / Postgres | 0.108.1 / 18.6 |

## Appendix B. Files read

`apps/projectors-runner/src/index.ts`, `*Projector.ts` (table and event inventories; NetworkModel, StopSequences, IdentificationProcessing, Dispatch replicas in full), `surveyVerdicts.ts`, `OnboardSurveyValidationsProjector.ts`, `survey-states-views.ts`, `network-workspace-views.ts`, `publication-views.ts`, `declared-projectors.ts`; `packages/pg-trickle-projector/src/projections/index.ts`, `OnboardSurveys.ts` (full), `FrequencySurveys.ts`, `LocationHistory.ts`, `HeadwayAnalytics.ts`, `OnboardODAnalytics.ts`, `NetworkConfidence.ts`, `DemandProfile.ts` (parts), the headers of every other projection, `route-silver.ts`, `verdict-silver.ts`, `departure-silver.ts`, `kept-path-silver.ts`, `identification-silver.ts`, `Consolidate.ts`; `apps/gql-api/schemas.ts`, `src/consistency.ts`, `src/public/open-data-route.ts`, `read-models.json`; `apps/dashboard/src/lib/graphql/read-models.generated.ts`, the queue's `items.ts`, `survey-readings.ts`, `graphql.ts`; observer `queries.ts` files; `packages/billing/src`; the memory notes on authoring rules, RYW vs analytics, consolidation, replay.
