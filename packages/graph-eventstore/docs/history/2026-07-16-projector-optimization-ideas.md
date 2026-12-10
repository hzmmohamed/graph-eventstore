> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-16-projector-optimization-ideas.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Projector Optimization Ideas

**Status:** accepted — brain-dump of ideas "not planned for immediate implementation"; informed later metrics design

> Brain dump of optimization ideas for the projector infrastructure. July 16, 2026. Not planned for immediate implementation — these are ideas to be validated with data before acting on.

---

## Prerequisite: Define What Performance Means

Before optimizing, we need to answer: what is performance for a projector?

**Primary metric**: Time from event persistence to event projection (event-to-projection latency). This is the end-to-end latency that determines how stale the read side is.

**But this metric is misleading** for projectors with internal batching (e.g. OnboardSurveyProjector batches GPS points). An event arriving at the start of a batching window has higher latency than one arriving just before the window closes. The distribution within the window matters, not just the average.

**Two performance tiers exist:**

1. **User-action projectors** (network model, sampling targets, project management): The user performs an action on the dashboard, expects it reflected immediately. The read-your-writes plugin gives us a 2-second SLA — if the projection isn't ready within 2 seconds, the user sees a stale-data error. For these, we minimize event-to-projection latency aggressively.

2. **Observation projectors** (onboard surveys, frequency surveys, live locations): Events originate from the mobile app. The dashboard user sees them later. Latency matters less — seconds to minutes is acceptable. For these, we optimize throughput and reliability over latency.

**Signals to capture:**
- Event-to-projection latency histogram per projector (p50, p95, p99)
- Read-your-writes failure rate (the 2-second timeout exceeded count)
- Projector lag over time (trend, not snapshot)
- Events/second throughput per projector
- Transaction count and duration on the target DB

---

## Idea 1: Subscription Consolidation (Event Store Layer)

### Problem

Each projector opens its own LISTEN connection to PostgreSQL via `store.subscribe()`. With 18 projectors, that's 18+ persistent connections just for event notifications. PostgreSQL has a limited connection pool; in production this causes timeouts when the pool is exhausted by idle LISTEN connections.

### Idea

Consolidate multiple `subscribe()` calls into a single LISTEN connection with an in-memory PubSub fan-out.

**How it works:**

1. Multiple projectors call `store.subscribe(fromSequence, filters)`.
2. Instead of each opening its own LISTEN query, the event store maintains a **single** LISTEN connection.
3. A shared PubSub receives all event notifications and fans them out to per-subscriber queues.
4. Each subscriber's queue filters events based on its own filters and starting sequence.

**The consolidation algorithm:**

Given N active subscriptions, each with a starting sequence and a set of event tag filters:
- Find the lowest starting sequence across all active subscriptions (the "lowest common denominator").
- Merge the event tag filters into a union.
- Run one LISTEN query from that lowest sequence with the merged filter.
- In-memory, each subscriber's PubSub channel applies its own filter and skips events below its starting sequence.

**Dynamic adaptation:**

The merge is wasteful when subscribers are far apart (subscriber A is at sequence 0, subscriber B at 100,000). Subscriber B has to wait for A to catch up. The system could **dynamically** decide when to merge:
- When two subscribers are within N events of each other, merge their LISTEN connections.
- When a subscriber falls behind by more than a threshold, split it back to a dedicated connection.
- Factor in event arrival rate: if the subscribed events are rare (e.g. 1 per minute), consolidation saves little. If frequent (100/second), consolidation is high value.

**Domain-aware thresholds:**

Projectors could declare their catch-up SLA:
- "Network Model Projector must not lag by more than 2 seconds" (user-action tier)
- "Frequency Survey Analytics Projector can lag by up to 5 minutes" (analytical tier)

The consolidation algorithm uses these SLAs to decide when merging is acceptable.

**Where it lives:** Inside the event store implementation (`GraphEventStoreClientPostgres.ts`), specifically in the `subscribe` method. The optimization is invisible to projectors — they still call `store.subscribe()` with their filters.

**Infrastructure needed:**
- A shared PubSub (Effect's `TPubSub` or `PubSub`)
- A graph/registry of active subscriptions and their current positions
- Statistics about event arrival rates per tag
- Decision logic for merge/split

### Open Questions

- How much connection pressure is actually caused by LISTEN connections vs. handler transactions? Need metrics.
- Does PgBouncer in session mode (which we use for the event store) already handle this adequately?
- What's the overhead of the in-memory fan-out vs. just increasing `max_connections`?

---

## Idea 2: Implicit Transaction Batching (Write Path)

### Problem

Each event handler currently runs in its own transaction on the target database. When processing 1000 events in sequence, that's 1000 transactions — each with its own `BEGIN`/`SET LOCAL search_path`/`COMMIT` overhead.

### Previous Approach

An earlier implementation exposed batching in the developer-facing API: the handler received a `Chunk<Event>` and the developer processed them in a loop, all within a single transaction. This worked but complicated the API — developers had to think about batch semantics instead of single-event handling.

### Idea

Keep the clean per-event handler API (`handle("EventTag", (event, sql) => ...)`) but batch transactions implicitly inside the framework.

**How it works:**

1. The framework's main loop takes multiple events from the queue (using `groupedWithin` or similar).
2. It opens a single transaction.
3. It calls each event's handler sequentially within that transaction.
4. It commits the transaction and updates the checkpoint to the last event's sequence.
5. If any handler fails, the entire batch rolls back and the framework retries from the batch start.

The handler author sees no difference — they write a function that handles one event. The framework decides batch size based on queue depth and timing.

**Pipeline mode extension:**

PostgreSQL's pipeline mode allows streaming multiple SQL statements without waiting for each response. Combined with batching:
- Multiple `INSERT` statements from different handler invocations could be pipelined.
- The framework could even detect when consecutive events produce `INSERT` into the same table and merge them into multi-value `INSERT ... VALUES (...), (...), (...)` statements.

This detection is tricky — it requires inspecting the SQL or having the handler declare its intent. But it could be done for common patterns (e.g. "this handler always inserts into table X").

**Batching window:**

- When the queue has many events (burst/import): large batches (100-1000 events per transaction).
- When the queue is slow (real-time trickle): small batches (1-10) or immediate single-event transactions.
- The framework adapts automatically based on queue depth.

### Trade-offs

- **Latency vs. throughput**: Batching adds latency (events wait for the batch window) but increases throughput. For user-action projectors, batching should be disabled or very small.
- **Error blast radius**: A failing handler rolls back the entire batch. For a batch of 100, that's 99 events re-processed unnecessarily. Mitigation: smaller batches, or retry with batch-of-1 on failure.
- **Memory**: Buffering events in memory before processing.

### Open Questions

- What's the actual transaction overhead on our target PostgreSQL? Is it significant enough to warrant this complexity?
- Can we use `COPY` for bulk inserts in projectors that are primarily append-only?

---

## Idea 3: Event Cone Partitioning (Domain-Aware Scaling)

### Problem

All projectors process events for all organizations. A high-traffic organization (running many surveys) creates a "noisy neighbor" effect — its events delay processing of other organizations' events in the same projector.

### Idea

Run the same projector logic multiple times, each scoped to a different "event cone" in the DAG. An event cone is defined by an ancestor event — e.g. `OrganizationCreated(id=org123)` — and includes all descendant events in the DAG.

**How it works:**

1. The Network Model Projector currently subscribes to all `TerminalDocumented`, `RouteDocumented`, etc. events globally.
2. We could run two instances: one scoped to `OrganizationCreated(id=org_hightraffic)` and another for everything else.
3. The subscribe call would include an ancestry filter: `tracesTo: { OrganizationCreated: [orgId] }`.
4. Each instance maintains its own checkpoint in the projection database.

**Doesn't have to be per-org:**

This can be done surgically. If org X is causing lag on the network model projector, deploy a dedicated instance for org X. Everyone else stays on the shared instance. No need to partition every org.

**Implications for the read-your-writes plugin:**

Currently the plugin checks a single checkpoint per projector schema. With multiple instances, it needs to know which checkpoint is relevant for the user's query. This requires:
- The plugin becomes domain-aware: it maps the query's organization context to the right checkpoint.
- Multiple checkpoint rows per projector schema (one per cone).
- The Postgraphile plugin receives the organization ID from the request context and checks the appropriate checkpoint.

**Implications for the projection schema:**

The target tables remain shared (one `terminals` table, not per-org). But two instances writing to the same table need coordination:
- Idempotent handlers (current design) ensure duplicate processing is safe.
- Checkpoint isolation ensures each instance tracks its own progress.

### Trade-offs

- **Complexity**: Multiple checkpoints, domain-aware read-your-writes, deployment configuration per org.
- **Resource cost**: More connections, more fibers, more memory.
- **When justified**: Only when metrics show that a specific org is causing significant lag for others.

### Open Questions

- Does the `subscribe` method currently support ancestry filters? (Need to check — may only support event tag filters.)
- What metrics would signal that this optimization is needed? (e.g. p95 event-to-projection latency diverging between orgs)
- Can Effect Cluster handle this naturally? (place org-specific projector instances on nodes near that org's data)

---

## Idea 4: Fiber Priority and Reactive Scheduling

### Problem

All projector fibers run at the same priority. A projector with a 2-second SLA (network model) competes for CPU with an analytics projector that can lag by minutes.

### Idea

Assign priorities to projector fibers and have the Effect runtime schedule them accordingly.

**Static priority:**
- Critical projectors (live locations, project memberships) get highest fiber priority.
- Background projectors (analytics, stop sequences) get lowest.
- This maps directly to the priority tiers already defined in the dashboard.

**Dynamic priority:**
- A projector that is falling behind its SLA gets temporarily boosted.
- A projector that is caught up gets deprioritized.
- Based on real-time lag metrics and arrival rate.

**Effect Cluster integration:**
- Priority could inform placement decisions — critical projectors on nodes with less load.
- Lag-based migration: if a projector is consistently lagging on one node, migrate it to another.

### Open Questions

- Does Effect's fiber scheduler support priority? (Need to check `Effect.withSchedulingPriority` or similar)
- Is CPU actually the bottleneck, or is it I/O (PostgreSQL queries)? If I/O-bound, fiber priority has little effect.
- Would this just starve background projectors indefinitely during bursts?

---

## Idea 5: Observability Signals Needed

To validate any of these optimizations, we need data. Here's what to capture:

### Per-Projector Metrics

| Metric | Type | Purpose |
|--------|------|---------|
| `projector.event_to_projection_latency_ms` | Histogram | End-to-end latency from event persistence to projection commit |
| `projector.handler_duration_ms` | Histogram | Time spent in the handler (existing: `processingLatency`) |
| `projector.transaction_duration_ms` | Histogram | Time spent in the target DB transaction |
| `projector.events_per_second` | Rate | Throughput |
| `projector.queue_depth` | Gauge | Events waiting to be processed |
| `projector.connection_wait_ms` | Histogram | Time waiting for a PostgreSQL connection from the pool |
| `projector.batch_size` | Histogram | Events per batch (if batching is implemented) |

### System-Level Metrics

| Metric | Type | Purpose |
|--------|------|---------|
| `eventstore.listen_connections` | Gauge | Active LISTEN connections |
| `eventstore.connection_pool_available` | Gauge | Available connections in pool |
| `eventstore.connection_pool_waiting` | Gauge | Fibers waiting for a connection |
| `read_your_writes.timeout_count` | Counter | 2-second SLA violations |
| `read_your_writes.latency_ms` | Histogram | Time until projection was ready |

### Per-Organization Metrics (for Idea 3 validation)

| Metric | Type | Purpose |
|--------|------|---------|
| `projector.org_lag` | Gauge per org | Lag specific to an organization's events |
| `projector.org_events_per_second` | Rate per org | Event rate by org |

### How to Decide

- If `connection_pool_waiting > 0` frequently → Idea 1 (subscription consolidation) is worth investigating.
- If `transaction_duration_ms` is high relative to `handler_duration_ms` → Idea 2 (transaction batching) could help.
- If `org_lag` diverges significantly between orgs → Idea 3 (event cone partitioning) is justified.
- If `read_your_writes.timeout_count > 0` frequently → prioritize the specific projectors causing it.

---

## Summary

| Idea | Layer | Complexity | When to Pursue |
|------|-------|-----------|----------------|
| 1. Subscription consolidation | Event store | High | Connection pool pressure measured |
| 2. Implicit transaction batching | Framework | Medium | Transaction overhead measured |
| 3. Event cone partitioning | Domain/deployment | High | Noisy neighbor measured |
| 4. Fiber priority | Runtime | Low-Medium | CPU contention measured |
| 5. Observability signals | Framework | Medium | Always (prerequisite for all above) |

**Key principle:** All of these are premature until metrics show they're needed. The observability work done earlier in this session (wide events, OTEL, dashboard) is the foundation for gathering those metrics.

---

**Last Updated**: 2026-07-16
