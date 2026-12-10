> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-07-06-event-sourcing-vs-crud-analysis.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Event Sourcing vs CRUD — Honest Assessment

**Status:** done — pure analysis, delivered conclusion

> Analyzing whether event sourcing is justified for RouteLab by examining each entity's events against CRUD equivalents. The question: do our verbs go beyond Create/Read/Update/Delete, or are we using event sourcing infrastructure for what is fundamentally CRUD?

---

## 1. Entity-by-Entity Analysis

### Network Model Entities (Terminal, Agency, VehicleType, Trip, StopArea, StopLocation)

**Events**: Added, ConfirmationStatusChanged, Corrected, Invalidated, Retracted

**CRUD equivalent**:
```sql
CREATE TABLE terminals (
  id UUID PRIMARY KEY,
  name TEXT, geom GEOMETRY, confirmation_status TEXT,
  is_retracted BOOLEAN, is_invalidated BOOLEAN,
  created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ
);
-- Added → INSERT
-- Corrected → UPDATE name, geom
-- ConfirmationStatusChanged → UPDATE confirmation_status
-- Invalidated → UPDATE is_invalidated = true
-- Retracted → UPDATE is_retracted = true (soft delete)
```

**Verdict**: Mostly CRUD. The verbs (Added, Corrected, Invalidated, Retracted) are domain-specific names for Create, Update, Update, SoftDelete. The `ConfirmationStatusChanged` is an UPDATE on a status field.

**What event sourcing adds**: History. "What was the terminal's name before correction?" "When was it invalidated?" "Who corrected it?" In CRUD you'd need an audit log table. In event sourcing, the history IS the data.

**But**: Would an audit log table work just as well? For network model entities — probably yes. The correction history is useful but not critical to the core workflow.

### Evidence Attachment

**Events**: `EvidenceFromSurveyDataAttached` — links survey data to network model edits

**CRUD equivalent**: A join table `evidence(edit_id, survey_id, attached_by, attached_at)`

**Verdict**: Pure CRUD join.

### Project Management (Projects, Roles, Team Members, Devices)

**Events**: ProjectCreated, ProjectArchived/Paused/Resumed/Completed, ProjectNameUpdated, roles assigned/revoked, members planned/fulfilled/canceled, devices acquired/assigned/returned

**CRUD equivalent**:
```sql
CREATE TABLE projects (id, name, status, created_at, ...);
CREATE TABLE project_roles (id, project_id, member_id, role, revoked_at);
CREATE TABLE planned_members (id, project_id, canceled_at, fulfilled_by);
```

**Verdict**: CRUD with status machine. The project lifecycle (created → active → paused → resumed → completed → archived) is a state machine that CRUD handles with a `status` column. Role assignment/revocation is insert/soft-delete.

**What event sourcing adds**: The ability to reconstruct project state at any point in time. "What roles did Ahmed have on June 15?" requires temporal queries that CRUD handles poorly without explicit versioning.

### Transit Patterns

**Events**: TransitPatternDefined, Renamed, ScheduleRevised, Archived/Unarchived

**CRUD equivalent**: `CREATE TABLE transit_patterns (id, name, days, start_time, end_time, archived_at)`

**Verdict**: CRUD. Define = INSERT, Rename = UPDATE name, ScheduleRevised = UPDATE times, Archive = UPDATE archived_at.

### Sampling Targets

**Events**: SamplingTargetSet, Increased, Decreased, TripOverrides

**CRUD equivalent**: `CREATE TABLE sampling_targets (id, project_id, module, target_count, days, start_time, end_time)`

**Verdict**: Mostly CRUD. The Increased/Decreased events capture the previous and new values — this is an UPDATE with audit trail. The override pattern (per-trip) is a second table.

**What event sourcing adds**: The increment/decrement history. "The target was 5, then increased to 10, then decreased to 8." In CRUD you'd just have `target_count = 8`. In event sourcing you have the full negotiation history. Is this valuable? For understanding how planning evolved — maybe. For daily operations — no.

### Scheduled Surveys (Assignments)

**Events**: OnboardSurveyScheduled, FrequencySurveyScheduled, IdentificationSurveyScheduled, QuestionnaireSurveyScheduled, TrafficCountSurveyScheduled, ScheduledSurveyAssignedToMember, AssigneeRemoved, BackupAssigned, MarkedUpForGrabs, Discarded, Canceled, CancellationAcknowledged

**CRUD equivalent**:
```sql
CREATE TABLE scheduled_surveys (
  id, type, project_id, trip_id, scheduled_date,
  start_time, end_time, status, assignee_id, origin,
  created_at, canceled_at, discarded_at
);
```

**Verdict**: State machine. The lifecycle (created → assigned → up-for-grabs → assigned → canceled → acknowledged) is richer than simple CRUD. Multiple state transitions, some reversible.

**What event sourcing adds**: The assignment history. "This survey was assigned to Ahmed, then reassigned to Sara, then canceled." In CRUD you'd see only the current state. The negotiation history matters for team coordination and performance tracking.

### Survey Data Collection (Onboard, Frequency, Identification)

**Events**: SurveyStarted, VehicleEnteredQueue, VehicleBoardingStarted, PassengerArrived, PassengerBoarded, VehicleDeparted, VehicleStopped, PassengersBoarded/Alighted, TripEnded, SurveyCompleted/Aborted, Accepted/Rejected

**CRUD equivalent**: This is where CRUD breaks down.

```sql
-- You'd need:
CREATE TABLE surveys (id, type, status, started_at, completed_at, ...);
CREATE TABLE vehicle_observations (id, survey_id, entered_at, boarded_at, departed_at, ...);
CREATE TABLE passenger_observations (id, survey_id, vehicle_id, count, type, ...);
CREATE TABLE stops (id, survey_id, location, reason, stopped_at, continued_at, ...);
CREATE TABLE boarding_at_stops (id, stop_id, passenger_count, ...);
CREATE TABLE alighting_at_stops (id, stop_id, passenger_count, ...);
```

**Verdict**: NOT CRUD. The survey data collection is a **temporal observation stream**. Each event is a timestamped observation of what happened in the real world. The order matters. The granularity matters. You can't UPDATE a stop — you observed it at a specific moment.

This is the core justification for event sourcing in RouteLab. The survey data is fundamentally a sequence of observations, not a set of entities with mutable state.

**What CRUD loses**:
- The exact temporal ordering of observations (passenger arrived before vehicle, vehicle departed after 3 passengers boarded)
- The ability to replay the survey from the FR's perspective
- The ability to compute derived metrics from the raw observation stream (headway from departure timestamps, occupancy from boarding/alighting counts)
- The offline-first mobile sync — events can be collected offline and synced later without merge conflicts

### Questionnaire Responses

**Events**: ResponseStarted, ResponseSubmitted, ResponseAbandoned, ResponseRejected, ValidatedBySystem, ValidatedByTeamMember, Invalidated

**CRUD equivalent**:
```sql
CREATE TABLE questionnaire_responses (
  id, campaign_id, zone_id, schema_version_id,
  answers JSONB, status, started_at, submitted_at, validated_at
);
```

**Verdict**: Mostly CRUD for the response lifecycle. But the validation workflow (submit → auto-validate or flag → manual review → accept/reject) is a state machine.

### Traffic Count Observations

**Events**: TripToSegment, ArrivedAtSegment, StandbyReady, StintBegun, ObservationRecorded, ObservationUndone, StintPaused/Resumed/Aborted

**CRUD equivalent**: Similar to survey data — a temporal stream of observations.

**Verdict**: NOT CRUD. Same reasoning as survey data. The traffic count session is a time-bounded observation stream where each count is a timestamped event. The stint lifecycle (begun → paused → resumed → observations → completed) is a real-time workflow.

### Questionnaire Campaign Management

**Events**: CampaignCreated, Renamed, Archived, ZoneCreated, ZoneGeometryUpdated, SchemaCreated, SchemaDraftUpdated, SchemaVersionPublished, QuotaCategoryDefined, QuotaSet/Increased/Decreased

**CRUD equivalent**:
```sql
CREATE TABLE campaigns (id, name, archived_at, ...);
CREATE TABLE campaign_zones (id, campaign_id, name, geom, archived_at, ...);
CREATE TABLE campaign_schemas (id, campaign_id, version, schema JSONB, published_at, ...);
CREATE TABLE campaign_quotas (id, zone_id, category_id, min, max, ...);
```

**Verdict**: CRUD with versioning. The schema versioning (draft → published) adds some complexity, but it's fundamentally CREATE rows with version numbers.

### Traffic Count Planning (Categories, Segments, Tags, Schedules, Slots)

**Events**: ~30 events for the planning hierarchy

**CRUD equivalent**: Multiple tables with foreign keys. The coverage schedule → slot → category observation hierarchy maps to relational tables naturally.

**Verdict**: CRUD. The planning hierarchy is a set of entities with relationships. The events are mostly Create, Update, Archive, Assign, Detach — all expressible as CRUD operations.

---

## 2. Where Event Sourcing Is Genuinely Needed

| Domain area | Event count | CRUD-equivalent? | ES justification |
|---|---|---|---|
| **Survey data collection** (onboard, frequency) | ~30 events | No | Temporal observation stream, offline-first sync |
| **Traffic count observations** | ~10 events | No | Temporal observation stream, real-time session |
| **Identification survey observations** | ~10 events | No | Observation recordings |
| **Location tracking** | 1 event | No | Continuous telemetry stream |
| Network model entities | ~30 events | Yes (with audit log) | History is nice but not essential |
| Project management | ~15 events | Yes | State machine, temporal queries useful |
| Scheduling/assignments | ~12 events | Partially | Lifecycle history valuable for coordination |
| Transit patterns | 5 events | Yes | Simple CRUD entity |
| Sampling targets | ~8 events | Yes | UPDATE with audit |
| Questionnaire campaigns | ~20 events | Yes | CRUD with versioning |
| Traffic count planning | ~30 events | Yes | CRUD hierarchy |
| Questionnaire responses | ~7 events | Partially | Validation workflow is a state machine |

**~50 events (35%) genuinely need event sourcing** — the observation/data collection layer.

**~85 events (65%) could be CRUD** — the planning, management, and configuration layers.

---

## 3. What a CRUD Implementation Would Look Like

```
┌─────────────────────────────────────┐
│  Postgres (single database)         │
│                                     │
│  ┌─────────────┐  ┌──────────────┐  │
│  │ CRUD Tables  │  │ Event Store  │  │
│  │ (planning,   │  │ (surveys,    │  │
│  │  config,     │  │  observations│  │
│  │  management) │  │  telemetry)  │  │
│  └──────┬──────┘  └──────┬───────┘  │
│         │                │          │
│  ┌──────┴────────────────┴───────┐  │
│  │  Unified Query Layer          │  │
│  │  (PostGraphile or similar)    │  │
│  └───────────────────────────────┘  │
└─────────────────────────────────────┘
```

The CRUD layer would be:
- Standard normalized Postgres tables
- Foreign keys for relationships
- Trigger-based audit log for history (who changed what, when)
- Postgraphile for GraphQL API generation
- Standard REST/GraphQL mutations for writes

The event store would remain for:
- Survey observation streams (onboard, frequency, identification)
- Traffic count observation sessions
- Location telemetry
- Any domain where temporal ordering of observations is the primary concern

---

## 4. The Honest Assessment

### What event sourcing gives us across the whole system

1. **Unified programming model** — one way to think about state changes everywhere, no cognitive switching between "this is CRUD" and "this is events"
2. **Built-in audit trail** — every change is recorded with who, when, and what, for free
3. **Offline-first sync** — events can be collected offline and merged without conflicts (critical for mobile)
4. **Temporal queries** — "what was the state on June 15?" works for any entity, not just observation data
5. **CQRS** — read models optimized independently of write models
6. **Schema evolution** — `.reviseStructure()` and upcast chains handle evolving data models

### What event sourcing costs us

1. **Complexity** — projectors, eventual consistency, event store infrastructure
2. **CRUD ceremony** — simple things like "rename a campaign" require defining an event, a command, a handler, and a projector handler
3. **Performance overhead** — reconstructing current state from events vs reading a row
4. **Cognitive load** — 170+ event types vs ~30 tables
5. **Debug difficulty** — "why does the campaign show the wrong name?" requires tracing through events and projectors, not just checking a column

### The pragmatic conclusion

Event sourcing is **essential** for the data collection layer (surveys, observations, telemetry). It's **convenient** for the management layer (nice audit trail, temporal queries, unified model). It's **overhead** for the configuration layer (transit patterns, quota categories, campaign schemas).

The question isn't "should we use event sourcing?" — it's "is the unified programming model worth the overhead for the 65% that doesn't strictly need it?"

Arguments for keeping it unified:
- One mental model for the entire team
- No boundary between "CRUD entities" and "event-sourced entities"
- The graph event store's structural guarantees (backlinks, commutativity) apply uniformly
- Simpler infrastructure (one store, one sync mechanism)

Arguments for a hybrid:
- Less ceremony for simple CRUD operations
- Faster development for configuration features
- Lower cognitive load for new team members
- Each layer uses the tool appropriate to its complexity

### Our recommendation

**Keep unified for now.** The overhead of the CRUD ceremony is real but manageable. The benefits of a single programming model, unified audit trail, and consistent sync mechanism outweigh the ceremony cost. The alternative (maintaining two data access patterns, two sync mechanisms, and a boundary between them) would likely cost more in coordination overhead than the ceremony it saves.

Revisit if:
- The team grows significantly and cognitive load becomes the bottleneck
- Configuration features multiply (more campaign settings, more planning UI) and the ceremony becomes the dominant development cost
- A hybrid sync mechanism is needed for non-event-sourced data

---

## 5. What This Analysis Reveals About Our Events

The 65% of events that are "CRUD-equivalent" aren't poorly designed — they're intentionally simple. Not every event needs to be a rich domain concept. `CampaignRenamed` IS just an UPDATE, and that's fine. The event store gives it a timestamp, an actor, and a position in the global order for free.

The 35% that genuinely need event sourcing are the heart of the system — the observation data that RouteLab exists to collect. These events ARE the product. Everything else supports them.

This aligns with the transit pattern insight: the analytical layer (understanding demand patterns) and the operational layer (organizing fieldwork) exist to serve the data collection layer (recording observations). The architecture should reflect this — event sourcing is the right tool for observations, and it happens to be a convenient tool for everything else.

---

## 6. Devil's Advocate: What Would a Relational Implementation Look Like?

### CRUD layer with audit hooks

For entities like terminals, projects, campaigns, scheduled surveys — standard Postgres tables with trigger-based audit logging:

```sql
-- Entity table
CREATE TABLE terminals (
  id UUID PRIMARY KEY, name TEXT, geom GEOMETRY,
  confirmation_status TEXT, is_retracted BOOLEAN,
  created_by UUID, created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ
);

-- Immutable field enforcement (e.g., scheduled surveys)
CREATE TRIGGER prevent_immutable_update BEFORE UPDATE ON scheduled_surveys
FOR EACH ROW EXECUTE FUNCTION check_immutable_fields();

-- Audit log via generic trigger
CREATE TABLE audit_log (
  id BIGSERIAL, table_name TEXT, row_id UUID,
  operation TEXT, old_values JSONB, new_values JSONB,
  changed_by UUID, changed_at TIMESTAMPTZ
);
```

This gives history, immutability constraints, and change tracking without event sourcing infrastructure.

### Observation layer — three options

**Option A: Normalized observation tables** — each observation type gets its own table (`vehicle_arrivals`, `vehicle_stops`, `passenger_activity`). INSERTs only, never UPDATEd. Works for storage and querying. Mobile sync is INSERT-only — no conflicts for immutable observation rows.

**Option B: JSONB event log** — a single `observation_events` table with `event_type TEXT, payload JSONB, parent_event_id UUID`. This is essentially our event store without typed schema validation. The DAG structure is maintained by `parent_event_id` foreign keys.

**Option C: Hybrid** — CRUD tables for planning/config, JSONB event log for observations. This is architecturally what our system IS — the projectors materialize CRUD tables from events. Skipping the projectors for the CRUD layer would eliminate a layer of indirection.

### The sync question

The critical difference: CRUD entities sync via row-level upsert (conflict resolution needed), observation events sync via append-only (no conflicts). With event sourcing, everything syncs the same way — append events, no conflicts. With CRUD + observations, the mobile app needs two sync codepaths.

For observation data specifically, both models sync identically — INSERT-only rows = append-only events. The sync benefit of event sourcing is real but concentrated in the CRUD layer (which has fewer sync operations anyway, since config changes happen on the dashboard, not on mobile).

### What the graph gives us that CRUD doesn't

The typed backlink DAG connects every entity to its causal context: a survey observation → its trip → its terminal → its network model → its project → its organization. In CRUD, this is a chain of foreign keys — queryable but not type-checked, not commutativity-verified, and not traversable as a unified graph.

The graph enables:
- **Lineage queries**: "show me all observations that trace to Terminal X" — one query in the event store, a multi-join in CRUD
- **ReBAC authorization**: "can this user see this observation?" — graph traversal to find the common ancestor (project/org)
- **Commutativity verification**: "do the trip's terminal and the survey's terminal belong to the same network model?" — structural guarantee vs runtime check

These are valuable but not essential — CRUD systems solve them with joins, middleware, and application logic. The event store makes them structural guarantees; CRUD makes them application-level responsibilities.

### The honest conclusion

A CRUD implementation would work. It would be simpler for 65% of the system and equally complex for 35%. The observation data layer would look almost identical (append-only tables or event log). The planning/config layer would be dramatically simpler.

The unified event sourcing approach pays a ceremony tax on the 65% to get a unified programming model, a unified sync mechanism, and structural guarantees (typed backlinks, commutativity) across the entire system. Whether that tax is worth it depends on team size, development velocity, and how much the structural guarantees actually prevent bugs in practice.

---

## 7. The Decisive Argument: Offline-First Mobile Architecture

The strongest justification for unified event sourcing isn't the event model's expressiveness — it's the **operational architecture** that the dual-implementation event store enables.

### What we have

The graph event store has two implementations:
- **PostgresGraphEventStore** — server-side, backed by Postgres
- **GraphEventStoreClientSqlite** — mobile-side, backed by SQLite

Both implement the same interface. This means:

1. **Commands run locally on the mobile device** — the same `CommandBuilder` that runs on the server runs on the phone against SQLite. Same preconditions, same handlers, same event emission. No separate "mobile command" layer.

2. **Projectors run locally** — the same projector code that builds read models on the server builds read models on the phone. The FR sees the same data structure locally that the dashboard shows remotely.

3. **Partial replication from server → mobile** — the server sends a subset of events (relevant to this FR's project, assignments, network model) to the mobile store. The mobile store is a filtered replica. Because events are immutable and append-only, the replica is guaranteed consistent — no merge conflicts, no stale reads.

4. **Event sync from mobile → server** — when the FR collects data (survey observations, location events), the mobile app appends events to local SQLite. When connectivity is available, these events sync to the server's Postgres. Again, append-only — no conflicts.

### What a CRUD implementation would require

In a relational model, the mobile app would need:

**For server → mobile (partial replication):**
- A partial Postgres replication solution (e.g., PowerSync, ElectricSQL) — these exist but are immature and impose constraints on schema design
- OR a GraphQL normalized cache (Apollo, Relay) — works for reads but doesn't support offline writes with the same consistency guarantees
- OR a custom sync protocol that mirrors relevant rows to SQLite and handles schema migrations

**For mobile → server (data upload):**
- A dedicated sync endpoint per entity type (survey sessions, observations, location points)
- Conflict resolution logic for any entity that could be modified on both sides
- Transaction boundaries for related rows (a survey session + its observations must sync atomically)

**For offline writes:**
- A separate "offline mutation queue" that records intended writes and replays them when online
- Optimistic UI that shows local state while mutations are pending
- Rollback handling when a mutation fails on the server

### Why the event store makes this trivial

With the event store, all three problems collapse into one mechanism:

```
Mobile (SQLite)                    Server (Postgres)
┌─────────────────┐               ┌─────────────────┐
│  Local events    │──── sync ───→│  Global events   │
│  (append-only)   │               │  (append-only)   │
│                  │←── replicate ─│                  │
│  Local projectors│               │  Server projectors│
└─────────────────┘               └─────────────────┘
```

- **Sync** = "send events the server hasn't seen" (one endpoint, one protocol)
- **Replicate** = "send events the mobile hasn't seen" (same endpoint, same protocol, filtered by relevance)
- **Offline writes** = "append to local store, sync when online" (no queue, no rollback, events are facts)
- **Conflict resolution** = none needed (events are immutable facts, not mutable state)

The mobile app and the server are **symmetric** — they both have an event store, they both run commands, they both run projectors. The only difference is the filter (mobile sees a subset) and the authority (server is the source of truth for non-mobile events).

### What CRUD loses here

The CRUD model fragments this into multiple concerns:

| Concern | Event store approach | CRUD approach |
|---|---|---|
| Server → mobile data | Replicate events (one protocol) | Partial row replication (per-table, schema-aware) |
| Mobile → server data | Sync events (one endpoint) | Upload per entity type (multiple endpoints) |
| Offline writes | Append locally (no conflicts) | Mutation queue + conflict resolution |
| Local reads | Run projectors (same code as server) | Local SQLite schema (separate from server schema) |
| Local commands | Same CommandBuilder (same validation) | Separate offline validation logic |
| Schema evolution | Event upcast chains | SQLite migration scripts + server migration scripts |

The event store gives us **one sync mechanism, one write path, one read path, one schema evolution strategy** for both mobile and server. CRUD would require **separate implementations of each** for the two environments.

### The real cost of hybrid

If we used CRUD for the 65% (planning, config) and event sourcing for the 35% (observations), the mobile app would need:

1. **Two sync mechanisms** — event sync for observations, row sync for config data
2. **Two local stores** — SQLite event store for observations, SQLite relational tables for config
3. **Two query patterns** — projector-derived reads for observations, direct SQL for config
4. **Two offline write strategies** — local event append for observations, mutation queue for config

This doubles the mobile engineering surface. The ceremony tax of event sourcing for CRUD entities (defining events, commands, projectors) is paid once during development. The operational tax of two sync mechanisms is paid continuously in maintenance, debugging, and user-facing reliability.

### The verdict (revised)

The event sourcing ceremony tax on the 65% of "CRUD-equivalent" events is the price of a **symmetric mobile-server architecture**. This isn't a theoretical benefit — it's the operational foundation that makes RouteLab work offline in environments with unreliable connectivity (the exact environments where transit data collection happens).

The alternative (CRUD + observations) would save development ceremony but create operational complexity. For a team building a mobile-first data collection platform in connectivity-challenged environments, the unified event store is not overhead — it's infrastructure.

---

## 8. Incremental Projections vs Materialized Views

### The projector advantage: per-projection update rates

Each projector is an independent consumer with its own checkpoint. This means different read models update at different rates — by design, not by accident:

| Projection | Update rate | Why |
|---|---|---|
| Live location tracking | Real-time (every event) | FR tracking dashboard needs immediate visibility |
| Survey progress | Near real-time | Assignment status must reflect completed surveys quickly |
| Sampling target progress | Seconds behind | Quota progress informs scheduling decisions |
| Network model | Seconds behind | Terminal/trip edits visible promptly |
| Frequency survey analytics | Minutes behind | Statistical aggregations can lag |
| Stop sequence reconstruction | Minutes/hours behind | Map matching is computationally expensive |
| Pattern analytics (future) | Hours behind | Statistical analysis across time windows is heavy |

Each projector processes events from its checkpoint forward, applying only the logic relevant to its read model. A new event triggers 18 projectors, but each does minimal work — only the projectors that subscribe to that event type do anything.

### What Postgres materialized views can't do

**Full recomputation**: `REFRESH MATERIALIZED VIEW` recomputes the entire view from scratch. For a view aggregating 100,000 survey observations, this is expensive. Projectors process only new events since the last checkpoint — O(new events) not O(all events).

**Incremental materialized views**: Postgres has experimental support (`CREATE INCREMENTAL MATERIALIZED VIEW` in some extensions), but:
- Not mature — limited query support, no complex aggregations
- No selective refresh — the whole view refreshes or nothing
- No per-view update rate control
- No checkpoint/resume semantics

**Trigger-based updates**: Using triggers to maintain denormalized tables (essentially DIY projectors):
- Triggers run synchronously within the transaction — slow triggers slow down writes
- No backpressure — if the trigger computation is expensive, the write blocks
- No independent failure — a trigger error fails the write
- No replay — if trigger logic changes, you can't reprocess historical data

### Projectors solve all of these

| Concern | Materialized view | Trigger-based | Projector |
|---|---|---|---|
| Update granularity | Full refresh | Per-row (synchronous) | Per-event (asynchronous) |
| Update rate control | Manual refresh schedule | Always immediate | Per-projector checkpoint |
| Write path impact | None (refresh is separate) | Slows writes | None (fully decoupled) |
| Failure isolation | Refresh failure is independent | Trigger failure blocks write | Projector failure doesn't affect writes |
| Logic change | Re-materialize from scratch | Rewrite triggers + backfill | Rebuild projector from event 0 |
| Complex aggregations | Full SQL support | Full SQL but must be fast | Full Effect-TS — can do expensive computation |
| Selective processing | Entire source table | Per-row | Per-event-type subscription |

### The rebuild capability

The most powerful property: **projectors can be rebuilt from scratch**. If the analytics logic changes, drop the projection tables and replay all events. The projector rebuilds the entire read model with the new logic, processing events from the beginning.

In Postgres, changing a materialized view's query requires:
1. Drop the old view
2. Create the new view
3. Refresh — full recomputation from source tables
4. Hope nothing depended on the old view's existence during the gap

For trigger-based denormalization:
1. Write a migration to transform existing data
2. Update the trigger logic
3. Hope the migration is correct for all edge cases
4. If wrong, write another migration to fix it

For projectors:
1. Update the projector code
2. Delete the projection schema
3. Restart the projector — it rebuilds from event 0
4. If wrong, repeat step 1

The projector rebuild is **idempotent and complete** — it always produces the correct state for the current logic, regardless of what the previous logic was. No migration scripts, no edge cases, no "hope it's correct."

### Per-projection databases

RouteLab's architecture takes this further — each projector writes to its own Postgres schema (or database). This means:
- Projections are physically isolated — one projector's schema can be dropped and rebuilt without affecting others
- Each projection gets its own Postgraphile instance for GraphQL auto-generation
- Schema evolution is per-projection, not global
- Connection pool sizing is per-projector

In a CRUD model, all read and write concerns share one schema. Schema changes affect everything. Index optimization for analytics queries may conflict with write performance.

### The real-world impact

In RouteLab's deployment:
- The **live tracking projector** processes location events within milliseconds — the dashboard shows FR positions in near real-time
- The **sampling progress projector** updates within seconds — managers see quota fulfillment as surveys complete
- The **analytics projectors** can lag by minutes — statistical reports don't need to be instant
- If analytics logic changes (new aggregation method, different statistical model), the analytics projection rebuilds from scratch while live tracking and sampling progress continue uninterrupted

This differential update rate is not achievable with materialized views or triggers without building custom infrastructure that essentially reinvents projectors.

---

## 9. Domain Verbs vs CRUD Verbs — Epistemic Meaning

### CRUD verbs describe the database, domain verbs describe the world

CRUD operations tell you what happened to a row:
- `INSERT` — a row was created
- `UPDATE` — a row was modified
- `DELETE` — a row was removed

Domain events tell you what happened in the real world and why:
- `TerminalAdded` — the team recognized a transit hub that exists in the real world
- `TerminalCorrected` — the previous representation was wrong, fixed based on better data
- `TerminalInvalidated` — determined to not actually exist or function as a terminal
- `TerminalRetracted` — withdrawn from the model (maybe temporarily, for reconsideration)

The CRUD verb `UPDATE terminals SET name = 'New Name'` could mean any of:
- The name was wrong and has been corrected (epistemic correction)
- The terminal was renamed by the transit operator (real-world change)
- The name was translated to a different language (representation change)
- The name was standardized to match a naming convention (administrative change)

In event sourcing, each of these would be a different event with a different name, because they represent different things that happened. The event name IS the reason for the change.

### Epistemic events — modeling knowledge, not just data

RouteLab's network model events carry **epistemic meaning** — they describe the team's evolving understanding of the transit network:

| Event | Epistemic meaning | CRUD equivalent |
|---|---|---|
| `TerminalAdded` | "We now know this terminal exists" | INSERT |
| `TerminalCorrected` | "Our previous data was wrong" | UPDATE |
| `TerminalConfirmationStatusChanged` | "Our confidence level in this data changed" | UPDATE status |
| `TerminalInvalidated` | "We determined this doesn't actually exist" | UPDATE is_valid = false |
| `TerminalRetracted` | "We're withdrawing this from the model" | soft DELETE |
| `EvidenceFromSurveyDataAttached` | "This survey supports this model edit" | INSERT into join table |

The CRUD model loses the epistemic layer entirely. When you look at a terminal row, you see its current state. You don't know whether it was corrected (previous data was wrong) or updated (new information arrived). In event sourcing, the event name distinguishes these — `TerminalCorrected` means "we were wrong," which has different implications for data quality assessment than "we received new information."

### Survey events — observation verbs, not CRUD verbs

Survey data collection events go even further from CRUD:

| Event | What it means | CRUD equivalent |
|---|---|---|
| `VehicleEnteredQueue` | "A vehicle appeared at the boarding location" | INSERT into vehicle_observations |
| `PassengerArrivedAtQueue` | "A passenger showed up waiting to board" | INSERT into passenger_observations |
| `VehicleDeparted` | "A vehicle left the terminal" | INSERT into departures |
| `VehicleStoppedInOnboardSurvey` | "The vehicle paused at a location" | INSERT into stops |

These are **observation verbs** — they describe what the field researcher witnessed. `VehicleEnteredQueue` is not "create a vehicle observation record" — it's "I saw a vehicle arrive." The verb captures the FR's experience, not a database operation.

In CRUD, `INSERT INTO vehicle_observations (vehicle_id, arrived_at, ...)` strips away the observational context. The row is a data point. The event is a witnessed fact.

### The implication for domain modeling

This epistemic layer justifies event sourcing beyond the operational arguments (sync, projections). Even if we solved offline sync and incremental updates with CRUD infrastructure, we'd lose the domain vocabulary that event names provide.

The event name answers "what happened and why?" The CRUD verb answers only "what changed in the database?" For a system whose purpose is to model an imperfectly known transit network through iterative observation, the epistemic layer is not decoration — it's the domain model itself.
