> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-15-projector-freshness-sla.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Projector freshness: a latency requirement per projector

**Date:** 2026-10-15
**Status:** T1–T4 built on 2026-10-15 with the feed ([2026-10-15-shared-feed-pubsub-implementation.md](2026-10-15-shared-feed-pubsub-implementation.md) §11); every Decide item accepted as recommended. The runtime behaviour (linger, caps, tiered permits, measurement, the checkpoint columns' values) runs only behind `PROJECTOR_FEED=1`. The columns themselves are added on both paths (`CHECKPOINT_TABLE_DDL`), so every projector re-runs its setup once. `.freshness()` is required on `Projector.for`. The old builders get their requirement by id at registration (`apps/projectors-runner/src/feed.ts`, `oldBuilderFreshness`). The console reads the ratio on the feed and falls back to movement without it. T8 built on 2026-10-15 as uncommitted gitops edits, not deployed (see T8 below). T5–T7 and T9 are not started.
**Inputs:** `packages/graph-eventstore/src/projector/{Builder,Runtime,Checkpoint}.ts`, `apps/projectors-runner/src/console/state.ts`, `apps/gql-api/{schemas.ts,src/consistency.ts,plugins/read-your-writes.ts}`, `packages/graphql-client/src/{scopes,consistency}.ts`, `packages/atom-graphql/src/{Watermark,Mutation}.ts`, `apps/dashboard/src/lib/graphql/{consistency.ts,read-models.generated.ts}`, `docs/reference/read-your-writes.md`, the Grafana rules in gitops (`projector-stalled`, `projector-stopped`), [2026-10-15-projector-dashboard-ux-sre-audit.md](2026-10-15-projector-dashboard-ux-sre-audit.md) §4.0.3, [2026-10-15-gql-api-observability.md](2026-10-15-gql-api-observability.md) §4, §8.
**The owner's framing:** *latency is the main projector metric; every projector has a latency requirement; its measured latency is compared against that requirement.* Everything below is organised around that sentence.

---

## 0. Summary

- **One metric, defined once:** apply latency = `persisted_at` of an event → the commit of the checkpoint that includes it, measured with the database's clock on both ends. It is accounted **per event** (a batch commit observes one sample per event it carries), reported as a histogram and as the exact "within requirement" ratio (two counters), and complemented by a **current latency gauge** = the age of the oldest unapplied event of the projector's tags, which is **0 when nothing is unapplied** — an idle projector meets its requirement; "no data" does not exist.
- **Every projector declares a requirement** (`.freshness(...)` on the builder; `build()` does not compile without it). Three named tiers carry the defaults — **INTERACTIVE 1 s, NEAR 5 s, ANALYTIC 60 s** (requirement, linger, batch cap, priority) — and an explicit `Duration` is accepted. The requirement is per projector (a projector that needs two is two projectors); per-tag options are weights, not requirements.
- **Health is `latency / requirement`.** The console's words become `fresh · late · stalled · paused · standby · stopped · not_running`, derived from the ratio first and from movement second; `projector-stalled` is replaced by `projector-late` (DB-side, no runner needed) and a burn-rate alert on the within-requirement ratio; gql-api's wait budget per request is the largest requirement among the schemas it reads, and the read-model classes, `CONSISTENCY_SCHEMAS` and the client's eventual re-read delays are **generated from the declarations**.
- **The runtime:** a consumer lingers at most `linger` after the first available item (0 for INTERACTIVE: apply at once), takes at most `maxBatch`, and takes its transaction permit from a **tiered semaphore** (reserved permits per tier, so an Observer sync burst of thousands of `UserLocationCaptured` on a NEAR projector never starves an INTERACTIVE one). SLAs are paused during a `.version` replay; a restart's catch-up is **not** paused in the DB-side metric (users feel it) but is excluded from the runner's SLI (Decide D4).
- **Dev measures nothing useful yet:** checkpoints carry no time, the store was reseeded today (every inter-event gap < 300 ms), so §7 says what to record. A 300 ms linger costs 300 ms of p50 and nothing else at RouteLab's rates; it buys nothing either until two users write within the same window, which the data says never happens today.
- Nine tasks, about **6.5 days**; T1–T4 (≈ 3 d) land with the feed, T5–T7 with the fast track's release, T8–T9 after.

---

## 1. The concepts, precisely

**Apply latency** of an event *e* for projector *P*: `commit_at(P, e) − persisted_at(e)`, where `commit_at` is the database's `clock_timestamp()` at the commit of the first checkpoint write of *P* whose `last_sequence_number ≥ seq(e)` (a batch commits one checkpoint; every event in it gets that commit time). `persisted_at` is the store's `now()` at insert (`persisted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, so the transaction's start — a bias of the append's own duration, a few ms, in the direction of overstating latency; acceptable, and the same for every projector). Both ends come from the database clock: no pod skew enters the number. The runner also keeps a local **skew estimate** (`db_clock − local_clock`, sampled at every feed fill) for the current-latency gauge below.

Apply latency is not handler time: a projector that is idle for an hour and then applies an event in 5 ms had an apply latency of 5 ms plus the feed's delivery (one NOTIFY round trip and one fill), not an hour. It does include the linger and any wait on a semaphore.

**Read wait:** how long gql-api holds a request that carried `x-required-event-seq` until every consistency schema it reads has a checkpoint ≥ that sequence (`consistency.ts`, `ryw.wait_duration_ms`). A read wait is an apply latency *seen from the request*: the request arrives at `t_r`, the event was persisted at `t_e ≤ t_r`, and the wait ends at `commit_at`; wait = `max(0, commit_at − t_r) ≤ apply latency`. So **the apply-latency requirement bounds the read wait**: if *P* meets `requirement` at p99, a request arriving right after the write waits at most `requirement` at p99, and a request arriving later waits less. That is why the request's budget is derived from the requirements of what it reads (§4).

**Staleness as seen by a reader** (no sequence header): `now − persisted_at(oldest unapplied event of P)` at the time of the read, which is exactly the **current latency** gauge (§1.1). A reader of a `fresh` projector sees every event older than `requirement`, at worst.

**What a per-projector requirement promises, in event-sourcing terms.** Two different things, and the requirement serves both:
- *Causal consistency for the writer* ("read your writes"): after a command returns sequence *S*, the writer's next read reflects every event ≤ *S* that its projectors handle. This is a *wait*, not a time: gql-api waits until the checkpoint passes *S*. The requirement bounds how long that wait can be, so the UI can promise "within a second" (INTERACTIVE) or "within a minute" (ANALYTIC) and choose to wait or to re-read later accordingly.
- *Global freshness for every other reader* ("read everyone's writes"): every event older than `requirement` is reflected. This is a *time*, and it is what the gauge, the SLO and the alerts measure.

A projector that meets its requirement delivers both; a projector that is `late` breaks the second for everyone and makes the first take longer than the UI promised — the request then either waits past its budget or serves stale with a marker (§4.2).

**Scoped frontiers: is read-your-writes "read your cone"?** For the *causal* promise, yes: a writer in project *X* needs *P* to have applied the events of *X* up to *S*; events of project *Y* at sequences below *S* are irrelevant to it, and today's single checkpoint makes it wait for them anyway. P2.4's `(schema, shard)` frontier and `x-required-scope` make the wait exact for sharded projectors: the lane of *X* can be fresh while *Y*'s lane is replaying. The requirement composes without change — it is a property of the projector, enforced per lane (§2.3) — and the request's budget is unchanged. Two limits: (1) a read that spans scopes (an org dashboard, the network list) waits on the global minimum, as P2.4 says; (2) the *global* promise is per lane too, so a lane can be `late` while the projector's other lanes are `fresh`; the console shows the worst lane (`projector_lane_lag_max` of the audit becomes `projector_lane_latency_max`). Reference lanes (events outside any root) are part of every cone's causal history (a terminal documented before a survey mentions it), so the global lane's requirement is the projector's.

### 1.1 The latency metric, defined once

| | Definition | Reported as |
|---|---|---|
| **Apply latency** (per event) | `commit_at(P, e) − persisted_at(e)`, database clock both ends; one sample per event in the committing batch; **only in the `live` phase of a tenure** (§3.4) | `projector_apply_latency_seconds` histogram `{projector}`; buckets 0.05 · 0.1 · 0.25 · 0.5 · 1 · 2.5 · 5 · 10 · 30 · 60 · 300 · 900 (12); `_sum`, `_count` |
| **Within requirement** (exact SLI) | the same sample, compared with the projector's requirement at observation time | `projector_apply_within_requirement_total{projector}`, `projector_apply_total{projector}` counters (exact per projector; a histogram bucket never aligns with a per-projector requirement) |
| **Current latency** (gauge) | `(local_now + skew) − persisted_at(oldest unapplied event of P's tags)`; **0 when there is none** (the cursor is at the feed position and the window holds nothing of P's tags above it) | `projector_current_latency_seconds{projector}`; also written to the database at every checkpoint advance (`advanced_at`, `oldest_pending_persisted_at`, below) so the exporter reports it without the runner |
| **Requirement** | the declaration's `requirement` | `projector_latency_requirement_seconds{projector}` gauge, and the column `projection_checkpoints.requirement_ms` |
| **Paused** | the tenure is replaying (`.version` bump) or the operator paused it | `projector_sla_paused{projector}` 0/1 |

**Per-event versus per-batch accounting.** Per event. A batch of 1,000 events committed at once yields 1,000 samples whose latencies differ by their `persisted_at`; the oldest is the batch's worst. Per-batch accounting (one sample at the oldest) would under-count the good events and over-weight bursts; per-event is what a user of any one event experienced. The cost is 1,000 `Metric.update`s per batch, in-process, negligible against the commit. The histogram's `_count` therefore equals events applied, which `projector_events_processed` already counts — keep both one release, then drop the latter.

**Percentiles.** The requirement is on **p99 over 5 minutes** for the dashboards (`histogram_quantile(0.99, rate(..._bucket[5m]))`) and on the **30-day ratio** for the SLO (`within / total` ≥ 99%, the error budget being the 1%). The alerts (§5.3) use the ratio (burn rate) and the current gauge (immediacy).

**The idle projector reports "meeting its requirement".** Current latency is 0, the ratio has no new samples (its 30-day value stands), and `fresh` is the word. There is no "no data" state: a projector with no event in a week is fresh by definition, because every event older than the requirement is applied — trivially.

**A projector that is behind reports it before any event is applied.** The gauge is computed from the feed, not from commits: on every position change and every second (the console's tick), the consumer looks at the first item above its cursor with one of its tags (in the window: `Chunk.findFirst`; in database catch-up: the first row of its last take, cached) and reports its age. A stalled lane shows a growing gauge at once; a lane whose handler is stuck in a transaction likewise. The DB-side twin: `advanceCheckpoint` writes `advanced_at = clock_timestamp()` and `oldest_pending_persisted_at` (the `persisted_at` of the first pending item at commit time, NULL when none) into `projection_checkpoints`; the exporter's query computes `COALESCE(now() − oldest_pending_persisted_at, 0)` — correct between advances only if the projector keeps advancing (an idle advance writes the row too, every `idleTick` when the frontier moved), and a dead runner leaves `oldest_pending_persisted_at` frozen, so its age grows exactly as it should.

**Cardinality** (37 projectors, the audit's budget ≈ 4,000 series at 60 s): histogram 37 × 14 = 518; counters 74; gauges 37 × 3 = 111; lanes later as `_max` per projector (37), never per shard. **≈ 740 series**, under the headroom the audit left; `projector_handler_duration_seconds{projector,tag}` (≈ 2,400) stays the budget's biggest item, not this.

---

## 2. The declaration API

### 2.1 Shape

```ts
// packages/graph-eventstore/src/projector/Freshness.ts
import { Duration, Schema as S } from "effect"

/** The three named requirements. The words are the UI's and the alerts'. */
export const Tier = S.Literal("INTERACTIVE", "NEAR", "ANALYTIC")
export type Tier = typeof Tier.Type

/** Transaction priority: 0 is served first. Derived from the tier unless overridden. */
export const Priority = S.Literal(0, 1, 2)
export type Priority = typeof Priority.Type

export interface Freshness {
	/** The latency requirement: p99 apply latency, event persisted → checkpoint committed. */
	readonly requirement: Duration.Duration
	/** How long a consumer waits for more after the first available item. Zero: apply at once. */
	readonly linger: Duration.Duration
	/** The most events one batch (one transaction) carries. */
	readonly maxBatch: number
	readonly priority: Priority
	/** The word the console and gql-api use; derived from the requirement when given a Duration. */
	readonly tier: Tier
}

const make = (tier: Tier, requirement: Duration.DurationInput, linger: Duration.DurationInput, maxBatch: number, priority: Priority): Freshness => ({
	tier, requirement: Duration.decode(requirement), linger: Duration.decode(linger), maxBatch, priority,
})

export const Freshness = {
	/** A user is waiting right after writing: apply at once. */
	INTERACTIVE: make("INTERACTIVE", "1 second", Duration.zero, 200, 0),
	/** Read soon after writing, or by other users within seconds. */
	NEAR: make("NEAR", "5 seconds", "300 millis", 500, 1),
	/** Figures and pages read later; a minute is fine. */
	ANALYTIC: make("ANALYTIC", "1 minute", "2 seconds", 1_000, 2),

	/** An explicit budget. The tier word, linger and batch follow from it; `priority` may be overridden. */
	of: (requirement: Duration.DurationInput, overrides: Partial<Pick<Freshness, "linger" | "maxBatch" | "priority">> = {}): Freshness => {
		const r = Duration.decode(requirement)
		const tier: Tier = Duration.lessThanOrEqualTo(r, Duration.seconds(1)) ? "INTERACTIVE"
			: Duration.lessThanOrEqualTo(r, Duration.seconds(10)) ? "NEAR" : "ANALYTIC"
		const base = Freshness[tier]
		return {
			...base,
			requirement: r,
			// linger ≤ a tenth of the requirement, never above the tier's
			linger: Duration.min(base.linger, Duration.millis(Duration.toMillis(r) / 10)),
			...overrides,
		}
	},
} as const

/** What a declaration records (setup hash, console, gql-api codegen): milliseconds, not Durations. */
export const FreshnessRecord = S.Struct({
	tier: Tier,
	requirementMs: S.Int.pipe(S.positive()),
	lingerMs: S.Int.pipe(S.nonNegative()),
	maxBatch: S.Int.pipe(S.positive()),
	priority: Priority,
})
export const toRecord = (f: Freshness): typeof FreshnessRecord.Type => ({
	tier: f.tier, requirementMs: Duration.toMillis(f.requirement), lingerMs: Duration.toMillis(f.linger), maxBatch: f.maxBatch, priority: f.priority,
})
```

Effect gotchas observed: `Duration` values are compared with `Duration.lessThanOrEqualTo` and converted with `Duration.toMillis`, never `.value`; `Duration.decode` accepts `"300 millis"` and numbers (millis); the record form holds integers because declarations are hashed and serialised (`projection_setup`), and a `Duration` is not plain JSON. Timestamps in the runtime are epoch milliseconds from `Clock.currentTimeMillis` and `DateTime.toEpochMillis(event.persistedAt)` — no `new Date()`, no `Date.now()`.

### 2.2 On the builder

```ts
// Builder.ts — one more required step, enforced at the type level like withId/withName
export class ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness extends boolean = false> {
	/** The projector's latency requirement. Required: `build()` does not compile without it. */
	freshness(f: Freshness): ProjectorBuilder<Reg, Tags, R, HasId, HasName, true> { return this.with({ freshness: f }) }

	/** A tag the projector handles in bulk (sync bursts): it lowers the take's priority by one while such events dominate the batch. */
	on<Tag extends Tags>(tag: Tag, handler: ProjectorHandler<Reg, Tag>, options: { readonly sequential?: boolean; readonly bulk?: boolean } = {}) { … }

	build(this: HasId extends true ? HasName extends true ? HasFreshness extends true ? ProjectorBuilder<…> : never : never : never): BuiltRuntimeProjector
}

// A projector
export const demandPeriodsProjector = Projector.for(registry)
	.withId("demand_periods").withName("Demand periods").withSchema("demand_periods")
	.freshness(Freshness.INTERACTIVE)
	.events([...])
	.on("DemandPeriodDefined", handler)
	.build()

export const locatedPingsProjector = Projector.for(registry)
	…
	.freshness(Freshness.of("10 seconds", { maxBatch: 2_000 }))
	.on("UserLocationCaptured", handler, { bulk: true })
	.build()
```

**Per projector, not per tag.** A requirement is a promise to a *reader* of the projector's tables, and a table does not know which event wrote its row; two requirements on one schema would mean two checkpoints, two waits and two health words for one row set. When two tags of one schema really need different promises, that is two projectors (the fast track already split `onboard_survey_validations` from `onboard_surveys` for this reason). What *is* per tag is **weight**: `bulk: true` names the tags that arrive in Observer sync bursts (`UserLocationCaptured`, `VehicleStoppedEnRoute`, `TrafficCountCountingRunRecorded`, the questionnaire responses); a batch that is mostly bulk takes its transaction permit at `priority + 1` (§3.3), so a burst of pings on a NEAR projector queues behind an INTERACTIVE batch and behind the same projector's non-bulk batches of other tags only when those are the minority — order within the projector is never changed.

**Setup and drift.** `toRecord(freshness)` joins the declaration items in the setup hash, so a changed requirement is a recorded setup change (`projection_setup.details`), not a replay; it is also written to `projection_checkpoints.requirement_ms` at every start, which is where gql-api's codegen and the exporter read it (§4.3).

### 2.3 Shards (phase 1)

The requirement is the projector's; each lane (the global lane and every shard lane) is measured against it, the projector reports the **worst lane** (`projector_current_latency_seconds` = max over lanes; the histogram pools every lane's samples), and `paused` is per lane (a shard replay pauses that lane only). gql-api's budget per request is unchanged; its wait key becomes `(schema, shard)` (P2.4). The `Freshness` of the declaration gains nothing; `shardBy` and `freshness` are orthogonal builder steps.

---

## 3. The runtime

### 3.1 Linger: `Stream.groupedWithin` versus a custom linger

`Stream.groupedWithin(n, d)` runs its timer on a fixed schedule from the stream's start, so a lone event arriving in a quiet period waits up to `d` whatever happens — it adds the whole window to p50 and is wrong for INTERACTIVE (linger 0 would still emit per chunk, but the consumer is pull-based, not a stream). The custom linger starts the clock at the **first available item**, is skipped when `linger` is zero, and ends early when the batch cap is reached:

```ts
// Consumer.ts (sketch; the feed's `take`, `position` and the consumer's `cursor` are from the feed plan)
const pull = (c: ConsumerState): Effect.Effect<FeedBatch> =>
	Effect.gen(function* () {
		// 1. wait until something of mine (or an idle advance) exists above the cursor
		yield* awaitAbove(c)                                   // position.changes filtered > cursor, or the window has my tags above it
		// 2. linger: give other events `linger` to arrive, unless the cap fills first or linger is zero
		if (Duration.greaterThan(c.freshness.linger, Duration.zero)) {
			yield* Effect.race(
				Effect.sleep(c.freshness.linger),
				waitUntilCount(c, c.freshness.maxBatch),            // completes when ≥ maxBatch of my items are visible above the cursor
			)
		}
		// 3. take at most maxBatch
		const position = yield* SubscriptionRef.get(feed.position)
		return yield* feed.take(c.cursor, c.tags, position, c.freshness.maxBatch)
	})
```

`awaitAbove` and `waitUntilCount` are both `feed.position.changes` streams with a predicate, `Stream.runHead`; they allocate nothing per event (the position is a number). The linger is measured by `Effect.sleep` on the runtime clock, so `TestClock.adjust` drives it in tests.

### 3.2 Why not a single queue with priorities

A priority queue across projectors would need every consumer to put its batch *into* one structure and a scheduler to pick, which moves the per-projector sequence order into the scheduler and makes the lanes' independence (one transaction in flight per lane) a scheduler invariant instead of a structural one. What actually contends is **two resources**: the transaction connection (the batch semaphore) and database catch-up reads (the catch-up semaphore). Priority belongs at those two points, and nowhere else.

### 3.3 Tiered semaphores

Effect's `Semaphore` is FIFO with no priority. A `TieredSemaphore` with **reserved permits per tier** gives strict priority without starvation accounting:

```ts
// TieredSemaphore.ts
export interface TieredSemaphore {
	readonly withPermit: <A, E, R>(priority: Priority, body: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
	readonly waiting: Effect.Effect<ReadonlyArray<number>>   // per priority, for the gauge
}

/** `reserved[p]` permits only priority ≤ p may use; `shared` permits anyone may use. */
export const make = (reserved: readonly [number, number, number], shared: number): Effect.Effect<TieredSemaphore> =>
	Effect.gen(function* () {
		const tiers = yield* Effect.forEach(reserved, (n) => Effect.makeSemaphore(n))   // tiers[0] for INTERACTIVE only, tiers[1] for ≤ NEAR, tiers[2] for all
		const pool = yield* Effect.makeSemaphore(shared)
		const waiting = yield* Ref.make([0, 0, 0] as const)
		const withPermit: TieredSemaphore["withPermit"] = (priority, body) =>
			// try every semaphore this priority may use, without waiting; else wait on the first eligible one and the shared pool, whichever grants first
			Effect.acquireUseRelease(
				acquireAny([...tiers.slice(priority), pool]),           // Effect.raceAll of `take(1)` on each, releasing the losers (Effect.race with onInterrupt releases a permit taken late)
				() => body,
				(held) => held.release(1),
			)
		return { withPermit, waiting: Ref.get(waiting) }
	})
```

With `reserved = [2, 2, 1]` and `shared = 3` (eight target connections, the feed plan's `BATCH_CONCURRENCY`): an INTERACTIVE batch always finds one of its two reserved permits or a shared one, a NEAR batch cannot take the INTERACTIVE pair, an ANALYTIC batch has one permit of its own and the shared three. `raceAll` over `take(1)` effects is the only subtle part: a loser that acquired after the winner must release — `Effect.race` interrupts losers, and an interrupted `Semaphore.take` releases what it took (the semaphore's `take` is interruptible and uninterruptibly reverts); the IT test in T3 checks the permit count never drifts over 10,000 contended acquires. The catch-up semaphore (`FEED_CATCHUP_CONCURRENCY` 4) uses the same type with `[1, 1, 0]` + 2 shared: a replaying ANALYTIC projector never blocks an INTERACTIVE lane's catch-up after a restart.

**By projector and by tag.** The permit's priority is the projector's, raised by one for a batch whose items are mostly `bulk` tags (§2.2). So the Observer's offline sync — 1,916 rows in one second on dev, 414 in one append — lands on `located_pings` (NEAR, bulk) and `onboard_surveys` (INTERACTIVE, with `VehicleStoppedEnRoute` bulk): the pings batches queue at priority 2, the onboard batches at 0 or 1 depending on their mix, and the dispatch planner's `DispatchPlanCommitted` on `dispatch` (INTERACTIVE) is never behind either. The window itself is never contended (the feed plan §4.5): a burst only makes the fills larger.

### 3.4 Replays, catch-up and the paused state

- **A `.version` replay** (tenure phase `replaying`): the SLA is **paused** — no histogram samples, no SLI counts, `projector_sla_paused = 1`, the word is `paused`; the current gauge still reports (it is the replay's progress in seconds) and the DB-side column too. gql-api treats a paused consistency schema as **eventual for the duration** (it reads `paused` from the same table it reads `requirement_ms` from, cached 5 s): the request does not wait, serves with the stale marker (§4.2), and the UI's banner says "replaying" instead of "catching up".
- **A restart's catch-up** (the cursor behind the position at tenure start, `live` phase): the runner's SLI **excludes** samples until the consumer first reaches the position (`caughtUpOnce`), because they measure the outage, not the projector; the histogram records them (they are real latencies, and the dashboard should show the catch-up hump); the DB-side current latency reports the truth throughout, so `projector-late` (§5.3) fires if the catch-up outlives the requirement — which is what the user experiences. Decide D4 if the owner wants the SLI to count them too.
- **Backpressure with the window:** lingering holds nothing in the window; a lane with a 2,000-event batch cap can out-run the window's 5,000 only in catch-up, which is the database path anyway. The linger does interact with the **idle advance**: a lane with nothing of its tags above the cursor advances at once (no linger — there is nothing to coalesce), so an idle INTERACTIVE lane's checkpoint follows the position within one fill, which is what gql-api's wait needs when the request's events are not the projector's.

### 3.5 Measuring in the runtime

```ts
// Runtime.ts, in `commit` — one round trip gives the DB commit time and writes the freshness columns
const checkpointWrite = (seq: number, oldestPending: Option.Option<number>) =>
	advanceCheckpoint({ …, sequenceNumber: seq, oldestPendingPersistedAt: oldestPending })   // RETURNING clock_timestamp() AS committed_at
	.pipe(Effect.tap(({ committedAt }) => observeBatch(batchEvents, committedAt)))

const observeBatch = (events: ReadonlyArray<AnyEvent>, committedAtMs: number) =>
	Effect.forEach(events, (e) => {
		const latencyS = (committedAtMs - DateTime.toEpochMillis(e.persistedAt)) / 1000
		return Effect.all([
			Metric.update(metrics.applyLatency, latencyS),
			Metric.increment(metrics.applyTotal),
			Effect.when(Metric.increment(metrics.applyWithin), () => latencyS * 1000 <= Duration.toMillis(freshness.requirement)),
		], { discard: true })
	}, { discard: true }).pipe(Effect.when(() => tenure.phase === "live" && (caughtUpOnce || !excludeCatchUp)))
```

`advanceCheckpoint`'s `RETURNING` already exists for the fence; adding `clock_timestamp()` costs nothing. The current gauge is set by the consumer's tick (`Metric.set(metrics.currentLatency, ageOfOldestPending)`), and `projector_latency_requirement_seconds` once per tenure.

---

## 4. gql-api and the client

### 4.1 Whether a request waits, and its budget

Today: every request with `x-required-event-seq` waits up to 2 s (`x-consistency-timeout-ms` overrides) on every `CONSISTENCY_SCHEMAS` schema it reads. With requirements: the **budget of a request is the largest requirement among the consistency schemas it reads** (`max(requirement_ms)` over `touchedSchemas ∩ waitable`), where a schema is *waitable* when its projector is declared **`waited`** and it is not paused. A read of only non-waited schemas does not wait at all — that is the EVENTUAL read model, now derived rather than listed. `x-consistency-timeout-ms` stays as an override, capped at 10 s.

*Waited* is declared beside the tier, not derived from it (2026-11-01, `docs/plans/2026-11-01-interactive-scope-audit.md` §5.1, §8 steps 2–3): the tier is the promise to every reader, `waited` decides whether a writer's read blocks. `Freshness.waited` defaults to **INTERACTIVE only** — no NEAR schema blocks a writer's read (owner, 2026-11-01); NEAR and ANALYTIC readers are re-read at their horizon (§4.4). An INTERACTIVE projector fed by field data opts out with `Freshness.notWaited(…)`: `identification_observations` (and `frequency_surveys` until step 5). Since steps 4–5 of the audit, `onboard_surveys` and `frequency_surveys` are NEAR (so not waited), their review parts split into `onboard_review` and `frequency_review`. `waited` is not in `FreshnessRecord`, so changing it moves no setup hash. `generate-freshness.ts` writes it into the freshness map (`waited` per schema), and gql-api's and the client's `CONSISTENCY_SCHEMAS` are the exposed schemas declared waited (15 on 2026-11-01; 14 after audit steps 4–7).

*Waited per field* (2026-11-01, audit §4.3, §8 step 4): a column tagged `@freshnessFrom <schema>[.<table>]` reads that schema whatever its type's schema is. `ReadYourWritesTypeMapPlugin` records it in the type map under `Type.field` (one map: `read-models.json`'s `typeSchemas` and the exported schema's `typeSchemas` carry it, `typeTables` the table when named), and `touchedSchemas` adds it for each selected field, as do the dashboard's read-model derivation, the operations catalogue and the engine client's codegen (`annotate-tables.ts`). So `OnboardSurvey.matchedGeom` waits on `onboard_review`; `OnboardSurvey.status` waits on nothing. A command's own read (`afterCommand`, `query { … }`) further narrows the set to the schemas whose projector handles a tag the command emits (B1; `apps/gql-api/src/handled-tags.generated.ts`, from the same script).

Source of the per-schema requirement: `apps/gql-api/read-models.json` gains `freshness: { schema → { tier, requirementMs } }`, written by the same dev-server plugin from a new generated file in the runner's package, `apps/projectors-runner/src/generated/freshness.generated.json` (T5: a script over `declared-projectors.ts` + the old builders' explicit tiers), and at runtime the waiter refreshes `paused` and `requirement_ms` from `<schema>.projection_checkpoints` every 5 s (one query over the ≤ 20 consistency schemas, on the waiter's pool).

### 4.2 When the wait exceeds the budget: stale with a marker, not an error

Today's timeout is an error (`CONSISTENCY_TIMEOUT`, "Consistency timeout waiting for projectors") that the client retries once a second for two minutes and shows as the banner. For a projector that is merely `late`, an error blanks data the page could show. **Recommended:** serve the result after the budget, with `extensions.freshness = { stale: [{ schema, checkpoint, required, tier }] }` and the response header `x-freshness: stale`; the client does **not** observe the watermark for those scopes (atom-graphql's `observe` reads the extension and skips the stale tables), so its pending entry stays, the inline `CatchingUp` or the banner keeps saying "catching up", and the re-read happens on the next invalidation or on the eventual schedule (§4.4). Errors remain for a paused projector only when the read is `CONSISTENT` and the data would be empty (a replay truncated the table) — then the page's empty state says "replaying". This changes `ensureConsistency` to resolve with `outcome: "stale"` instead of rejecting; `ryw.outcome` and the gql-api observability plan's histogram gain the value. Decide D2.

### 4.3 Read models, `CONSISTENCY_SCHEMAS` and the dashboard's map, generated

`CONSISTENCY_SCHEMAS` (`schemas.ts:88`) becomes **derived**: every schema whose declared tier is INTERACTIVE or NEAR (since 2026-11-01: every schema declared `waited`, §4.1). The hand-kept comments ("the planner asserts/retracts coverage, then re-reads") move to the declarations as the `freshness` reason, which is the right place: the projector's author states who reads it. The list in `schemas.ts` stays one release as an assertion (`expect(derived).toEqual(CONSISTENCY_SCHEMAS)` in gql-api's tests), then goes.

`read-models.generated.ts` (CONSISTENT / MIXED / EVENTUAL per operation) keeps its three words with the derivation: CONSISTENT = every selected schema waitable (or `auth`); EVENTUAL = none waitable; MIXED = some. It gains per operation the **budget** (`waitMs = max requirement of its waitable schemas`) and the **eventual horizon** (`eventualMs = max requirement of its non-waitable schemas`), so the client knows both how long a read may be held and when a re-read is worth it. `scripts/read-models.ts` reads `freshness` from `read-models.json`; `read-model.test.ts` keeps its checks and adds: every CONSISTENT operation's budget ≤ 10 s; every schema in a CONSISTENT operation is a waitable tier.

### 4.4 The eventual re-reads from the targets

`EVENTUAL_REREADS = [15 s, 60 s]` (`graphql-client/src/consistency.ts`, `dashboard/lib/graphql/consistency.ts`) was pg_trickle's refresh cadence. With requirements, a mutation that feeds eventual tables schedules re-reads at **`requirement` and `3 × requirement` of the slowest eventual schema it feeds** (from `mutation-scopes.generated.ts` + the freshness map): a NEAR schema at 5 s is re-read at 5 s and 15 s, an ANALYTIC at 60 s and 180 s. The plumbing exists: `afterMutation` returns `later: [{ invalidate, after: Duration }]` and `Mutation.ts` already forks `Effect.delay(invalidate, later.after)`. The quiet "Analytics refresh within a minute" toast says the horizon instead ("within 5 s" / "within a minute" / "within a few minutes").

### 4.5 atom-graphql's watermarks with tiers

Nothing in the core changes (a scope is opaque, a watermark a counter). In RouteLab's policy (`graphql-client/src/consistency.ts`): `annotate` sends `x-required-event-seq` only for waitable tables (today: `CONSISTENCY_SCHEMAS` tables) and adds `x-consistency-timeout-ms` = the operation's budget from the generated map; `observe` skips the tables named stale in `extensions.freshness`; `afterMutation` raises watermarks on waitable tables (as today) and schedules `later` from the horizons; the retry on "Consistency timeout" disappears with the error (a stale response is a success that proved nothing for those scopes). The `Table` scope could carry its tier so a query atom can render its own freshness affordance (`CatchingUp` for INTERACTIVE/NEAR, the quiet toast for ANALYTIC) without a lookup — a `Data` field on the scope, structural equality unaffected.

---

## 5. Observability

### 5.1 The console's state model, relative to the requirement

`console/state.ts` today derives the word from **movement** (`at_head · catching_up · stalled` from lag and `movedAt`). With a requirement, the headline is the ratio, and movement is the diagnostic that distinguishes "late and working" from "late and stuck":

| Word | Rule (`r = current latency / requirement`) | Band | Was |
|---|---|---|---|
| `fresh` | `r ≤ 1` (an idle projector: current 0) | index | `at_head` |
| `late` | `r > 1` and the checkpoint moved within `STALL_AFTER` (unchanged 5 min, or `max(5 min, 10 × requirement)`) | watch; **needs_you after `late` for `max(3 × requirement, 1 min)`** | `catching_up` |
| `stalled` | `r > 1` and not moved for `STALL_AFTER` | needs_you | `stalled` |
| `paused` | a replay or an operator pause (the SLA is paused; `r` shown but not judged) | watch | `replaying` + `paused` |
| `standby`, `stopped`, `not_running` | as today | index / needs_you / index | same |

`Signals` gains `currentLatencyMs: Option<number>` (none for billing, which does not track the head — it keeps the movement rule) and `requirementMs`; `Derived` gains `ratio`. The hovercard's rule texts change accordingly ("Fresh: the oldest event this projector has not applied is younger than its requirement of 1 s; nothing pending counts as 0"). Lag in events and "moved n ago" stay in the row as secondary columns, and in the diagnostic sentence of `late`/`stalled` ("1,240 events behind, moved 12 s ago").

The summary line of the board becomes "33 fresh · 2 late · 1 paused · 0 stopped"; the per-projector page's first figure is the ratio with a sparkline of `projector_current_latency_seconds` over the requirement line; the Grafana table (audit §4.0.4 panel 3) sorts by ratio.

### 5.2 Grafana

The audit's panels 1–4 read the ratio: stat row "fresh / late / stalled / stopped"; the state timeline from `projector_state`; the table's lag column after the ratio column; panel 4 becomes "latency p99 vs requirement" (`histogram_quantile(0.99, sum by (le, projector) (rate(projector_apply_latency_seconds_bucket[5m]))) / on (projector) projector_latency_requirement_seconds`) with a threshold line at 1, and the current gauge beside it. One PromQL shape, `… / on (projector) projector_latency_requirement_seconds`, drives every panel and rule; the requirement is a gauge, not a label, so a change of requirement does not fork the series.

### 5.3 SLO, error budget, alerts

- **SLO per projector:** 99% of applied events within the requirement over 30 days (`sum(increase(projector_apply_within_requirement_total[30d])) / sum(increase(projector_apply_total[30d]))`), error budget 1%. Interactive projectors may deserve 99.9% once there is data; the objective is a Grafana variable per tier, not per projector.
- **Burn-rate alerts** (multiwindow, the SRE workbook shape): page when the 1 h burn rate > 14.4 and the 5 min > 14.4 (2% of the 30-day budget in an hour); ticket when the 6 h > 6 and the 30 min > 6. Burn rate = `(1 − within/total over window) / 0.01`. Idle windows have no samples and no burn: an idle projector cannot page, which is right.
- **`projector-late`** replaces `projector-stalled`: `cnpg_projector_checkpoints_current_latency_seconds / cnpg_projector_checkpoints_requirement_seconds > 1` for `2 min` (both from the exporter's new query over `projection_checkpoints`, so a dead runner is still late — the audit's rule that the stalled alert must not depend on the runner is kept). Severity by tier: INTERACTIVE pages, NEAR warns, ANALYTIC tickets. The old rule's "checkpoint unchanged for 10 min while lag > 0" becomes a *diagnostic* annotation on the same alert (the runbook's first question: moving or not).
- **`projector-stopped`** stays as it is.
- gql-api's side (observability plan §8): `gql-api-ryw-timeouts` becomes `gql-api-ryw-stale` on `ryw_outcome="stale"`, and its SLO "CONSISTENT reads: stale / checks < 0.5%" keeps its number.

---

## 6. The tier table

Reason = who reads it and whether a user waits right after writing. "Writes & re-reads" = in `CONSISTENCY_SCHEMAS` today or listed by the fast track as read-your-writes. Dashboard reads = operations in `read-models.generated.ts` (the fast track's counts).

| Projector (schema) | Tier | Requirement | Reason |
|---|---|---|---|
| `network_model` | INTERACTIVE | 1 s | every network act (document, correct, discontinue…) is written and re-read by the workspace at once; the most-read schema |
| `dispatch` | INTERACTIVE | 1 s | the manager assigns / commits a plan and re-reads the week |
| `demand_periods` | INTERACTIVE | 1 s | the periods page writes and re-reads |
| `questionnaire` | INTERACTIVE | 1 s | census forms, zones, quotas and the responses' verdicts, written and read in the same interaction |
| `questionnaire_responses` (since 2026-11-01, audit §8 step 6) | NEAR, not waited | 5 s | the responses (phone data); the view `questionnaire_responses` reads its verdict columns from `questionnaire.response_verdicts`, tagged `@freshnessFrom` |
| `project_memberships` | INTERACTIVE | 1 s | adding FRs re-reads the member list |
| `stop_sequences` | INTERACTIVE | 1 s | the sequence editor |
| `traffic_count_planning` | INTERACTIVE | 1 s | the counting plan |
| `coverage_targets` | INTERACTIVE | 1 s | assert / retract coverage, re-read the solved timeline |
| `identification_observations` | INTERACTIVE | 1 s | the "to process" queue |
| `identification_processing` | INTERACTIVE | 1 s | a documented name leaves `unresolved_endpoint_names` at once |
| `onboard_review` (was `onboard_survey_validations` until 2026-11-01) | INTERACTIVE | 1 s | the reviewer's verdict, the kept path with its evidence and corrections, reassignments (interactive scope audit §8 step 4) |
| `frequency_review` (was `frequency_survey_validations` until 2026-11-01) | INTERACTIVE | 1 s | same (audit §8 step 5) |
| `onboard_surveys` | NEAR (since 2026-11-01; INTERACTIVE before), not waited | 5 s | field data; the view's review columns (kept path, `match_*`, the reassigned direction) read `onboard_review` and are tagged `@freshnessFrom onboard_review.<table>`, so a read selecting them waits on onboard_review only; `VehicleStoppedEnRoute` and `UserLocationCaptured`-shaped tallies are `bulk` |
| `survey_forms` | INTERACTIVE | 1 s | form editing |
| `schematic_maps` | INTERACTIVE | 1 s | the schematic editor's drafts |
| `network_publications` | NEAR | 5 s | publish then share a link; a few seconds is fine |
| `display_aliases` | NEAR | 5 s | aliases appear on the next render; EVENTUAL reads today |
| `located_pings` | NEAR | 10 s (`of`) | field-ops pages read it; sync bursts of thousands (`bulk`); no user waits on a ping |
| `frequency_surveys` (wave 2) | NEAR (since 2026-11-01; INTERACTIVE before), not waited | 5 s | field data; the review queue reads verdicts through `frequency_review` (`validation { … }`) |
| `traffic_count_results` (wave 2) | NEAR (since 2026-11-01; INTERACTIVE before), not waited | 5 s | a session's verdict changes every volume here, within 5 s (the review page notes the totals catching up); the verdict itself is read through `traffic_count_review`; `TrafficCountCountingRunRecorded` is `bulk` |
| `traffic_count_review` (since 2026-11-01, audit §8 step 7) | INTERACTIVE | 1 s | the session verdicts (`session_verdicts`, moved from `traffic_count_planning`), re-read at once |
| `dispatch_warnings` (wave 3) | NEAR | 5 s | field ops, daily; recomputed per scheduling after dispatch writes |
| `location_history` (wave 3, views over `located_pings`) | NEAR | inherits 10 s | views have no checkpoint; their freshness is their source's |
| `field_ops` (wave 3, view) | NEAR | inherits | same |
| `users_devices` (wave 3) | NEAR | 5 s | logins and devices, read on the researcher profile |
| `field_usage` (wave 3) | ANALYTIC | 60 s | org usage pages; per user × day |
| `network_history` (wave 4) | NEAR | 5 s | the workspace's history rail after an act; not waited on, re-read at the horizon |
| `activity_calendar` (`activity` until 2026-11-01; wave 4) | ANALYTIC | 60 s | per network × day |
| `network_confidence` (wave 4) | NEAR | 5 s | read on terminals lists and the rail (13 operations); recompute per network |
| `sampling_target_progress` (wave 4) | NEAR | 5 s | progress after a survey outcome; the planner looks soon, not instantly |
| `headway_analytics` (wave 5) | ANALYTIC | 60 s | fits per direction × period |
| `demand_profile` (wave 5) | ANALYTIC | 60 s | same |
| `onboard_od_analytics` (wave 5) | ANALYTIC | 60 s | per direction |
| `stop_activity` (wave 5) | ANALYTIC | 60 s | |
| `typical_day` (wave 5) | ANALYTIC | 60 s | |
| `stop_heatmap` (wave 5, view) | ANALYTIC | inherits from `onboard_surveys` | Martin tiles |
| `admin_areas` (wave 5) | ANALYTIC | 60 s | area previews; `restate-all` on a geo load |
| `platform_stats` (wave 5) | ANALYTIC | 5 min (`of`) | Grafana and the exporter; the loosest in the system |
| `questionnaire_progress` (wave 5) | NEAR | 5 s | zone progress after a response, read by supervisors in the field |
| `billing` | ANALYTIC | 5 min (`of`) | FlexPrice sync; no reader in the product; keeps the movement rule (no head tracking) |

Counts: 17 INTERACTIVE, 12 NEAR, 9 ANALYTIC (views inherit). The ANALYTIC set is where linger and batch caps do real work; the INTERACTIVE set is 17 projectors applying each event at once — which, at today's rates, is what they already do.

---

## 7. Measurements on dev, and what 300 ms costs

**What can be derived today: nothing honest.** `projection_checkpoints` has `(projection_id, last_sequence_number, owner_epoch)` — no time. The only timestamps in projection tables are `projection_setup.applied_at` (setup, not events) and `created_at`/`updated_at DEFAULT now()` on a few `network_model` tables; joining `network_model.agencies.created_at` to the events' `persisted_at` gives −193,988 s (the rows predate today's reseed of the events), i.e. replay artefacts, not latency. pg_trickle's `pgt_refresh_history` measures refreshes, not events, and is going. The event timing on dev is a seed: 4,219 events in 10 distinct minutes, **100% of inter-event gaps under 300 ms**, 6 seconds with over 100 rows, a 1,916-row second, 352 distinct `persisted_at` values (same-millisecond appends, p50 2, max 414 — the sync batch shape), and `persisted_at − occurred_at` p50 1.8 h / p99 3.4 days (the import's offline history, not users). So nothing here says how often two *users* write within a window; the production store (≈ 1,300 events over weeks) says it is rare.

**What must be recorded** (T1): `projection_checkpoints.advanced_at`, `.oldest_pending_persisted_at`, `.requirement_ms`, `.paused`; the histogram and the two counters; and, for the read side, the gql-api wait histogram from the observability plan (exists). After one week on production, the first numbers worth having are: p50/p99 apply latency per tier at idle load (expected: the feed's delivery — one NOTIFY, one fill, one take — some tens of ms, plus the commit), the catch-up hump after a deploy, and how often `late` fires per tier.

**What 300 ms costs.** A linger of 300 ms adds up to 300 ms to every event's apply latency at p50 on a quiet system (every event is "the first item" and waits the full linger alone), and nothing at p99 relative to a 5 s requirement. It saves a transaction per coalesced event, which matters only when events arrive closer than 300 ms apart — on production, essentially only during an Observer sync burst, where the window already batches naturally: a fill after a 414-row append delivers all 414 at once with linger 0. So **for INTERACTIVE the linger is zero and costs nothing; for NEAR the 300 ms buys little today and costs 300 ms, kept because it bounds transactions per second at 3/s per projector when a burst arrives in dribbles (the sync server appending chain by chain); for ANALYTIC 2 s is cheap against 60 s.** The real cost of "apply at once" is transactions: 17 INTERACTIVE projectors × one transaction per event burst; at production rates that is a few per minute.

---

## 8. Implementation plan

Every task: Files, Write, Tests, Exit, Effort. "Feed" = lands with the feed implementation (behind `PROJECTOR_FEED`), "Release" = the fast track's production release, "After" = later.

**T1 — Freshness.ts and the builder (Feed, 0.5 d).** Files: `projector/Freshness.ts`, `Builder.ts`, `Runtime.ts` (spec gains `freshness`), `Checkpoint.ts` (DDL: `advanced_at timestamptz`, `oldest_pending_persisted_at timestamptz`, `requirement_ms int`, `paused bool`; `advanceCheckpoint` writes them and `RETURNING clock_timestamp()`), `Setup.ts` (the record in the hash). Write: §2. Tests (`@effect/vitest`): `Freshness.of` thresholds and the linger rule; the record round-trips through `FreshnessRecord`; a builder without `.freshness` is a type error (a `// @ts-expect-error` test); the setup hash changes with the requirement. Exit: every declared projector in the runner compiles with a tier from §6; the old builders get an explicit `freshness` option with the same table.

**T2 — Consumer linger, batch cap, measurement (Feed, 1 d).** Files: `projector/Consumer.ts` (the hooks the feed agent left), `Runtime.ts` (`observeBatch`, the current gauge tick, `caughtUpOnce`, paused), metrics. Write: §3.1, §3.4, §3.5, §1.1's metrics. Tests: with `TestClock`: linger 0 takes the first item at once; linger 300 ms with a second item at 100 ms takes both at 300 ms; the cap ends the linger early; an idle lane advances without lingering; samples are recorded only in `live` and after `caughtUpOnce`; the current gauge is 0 at position and grows with a pending item's age under `TestClock.adjust`. pg (`PROJECTOR_IT=1`): the checkpoint row carries `advanced_at` from the database clock and `oldest_pending_persisted_at` NULL when at position. Exit: the console shows the ratio per projector on dev.

**T3 — `TieredSemaphore` for batches and catch-up (Feed, 1 d).** Files: `projector/TieredSemaphore.ts`, the runner's wiring (`BATCH_CONCURRENCY` → `[2,2,1]+3`, `FEED_CATCHUP_CONCURRENCY` → `[1,1,0]+2`), the `bulk` tag option. Write: §3.3. Tests: a priority-1 holder of all shared permits never blocks a priority-0 acquire; priority 2 cannot take reserved permits; 10,000 contended acquires under random interruption leave every permit count at its initial value; a bulk-dominated batch takes `priority + 1`. pg IT: two projectors on one feed, an ANALYTIC one with a 2 s handler per batch and an INTERACTIVE one; 5,000 bulk events appended in a burst; the INTERACTIVE projector's p99 apply latency stays under 1 s (the feed-plan load harness). Exit: on dev, a replay of `located_pings` while writing network acts leaves `network_model` fresh.

**T4 — Console state on the ratio (Feed, 0.5 d).** Files: `console/state.ts` (+ its test), the page, `/api/projectors`. Write: §5.1. Tests: the rule table of §5.1 as cases; `fresh` with current 0 and a huge event lag (a projector that handles none of the pending tags); `late` → needs_you after `3 × requirement`. Exit: the board reads "n fresh · n late".

**T5–T7 status (2026-10-16): done on dev with release step 2** (`2026-10-15-projector-runtime-implementation.md`, "Release step 2"): the map is `apps/projectors-runner/scripts/generate-freshness.ts`; the stale marker is `extensions.freshness` + `x-freshness`; the re-reads are `rereadsAt(horizon)`. Not done: the empty-table error of D2's exception; the `Table` scope's `tier`.

**T5 — Generated freshness map, `CONSISTENCY_SCHEMAS` derived, budgets (Release, 1 d).** Files: `apps/projectors-runner/scripts/freshness.ts` → `src/generated/freshness.generated.json`; gql-api's `makeReadModelsExportPlugin` (`read-models.json` gains `freshness`), `schemas.ts` (derived + the one-release assertion), `plugins/read-your-writes.ts` + `src/consistency.ts` (budget = max requirement; `paused` and `requirement_ms` refreshed from the checkpoint tables every 5 s); `apps/dashboard/scripts/read-models.ts` + `read-models.generated.ts` (budget and horizon per operation); `read-model.test.ts`. Tests: gql-api waiter with a fake pool: budget follows the schemas; an ANALYTIC-only read does not wait; a paused schema does not wait. Exit: `CONSISTENCY_SCHEMAS` equals the derived set on dev; `check:graphql` and `read-models --check` pass.

**T6 — Stale-with-marker instead of the timeout error (Release, 1 d).** Files: `consistency.ts` (`outcome: "stale"`, `extensions.freshness`, `x-freshness`), `plugins/read-your-writes.ts`, `plugins/telemetry.ts` (`ryw_outcome=stale`), `graphql-client/src/consistency.ts` (`observe` skips stale tables; the lag retry removed), `apps/dashboard` banner copy. Tests: gql-api: a wait past the budget resolves with the marker and the data; client: a stale response leaves the pending entry and the banner; a later fresh response resolves it. Exit: no "Consistency timeout" error reaches the dashboard on dev with a paused projector. Decide D2 first.

**T7 — Eventual re-reads from the horizons; scope tier (Release, 0.5 d).** Files: `graphql-client/src/consistency.ts` (`EVENTUAL_REREADS` → horizons from the map), `scopes.ts` (`Table` gains `tier`), the toast copy. Tests: a mutation feeding a NEAR table schedules re-reads at 5 s and 15 s under `TestClock`. Exit: the 15 s / 60 s constants are gone.

**T8 — Exporter query, Grafana, alerts (After, gitops, 0.5 d + owner).** Files: the CNPG monitoring query (`projection_checkpoints` → `cnpg_projector_checkpoints_current_latency_seconds`, `_requirement_seconds`, `_paused`), the "RouteLab projectors" dashboard's panels 1–4, `projector-late` replacing `projector-stalled`, the burn-rate pair. Exit: the alert fires on dev with a paused… no: with a projector held `late` by a `pg_sleep` in a test handler behind a flag, and clears.

**T8 status (2026-10-15, gitops edits, not deployed).**
- **Exporter.** `monitoring.projector_checkpoints()` (grants.sql) now also returns:
  - the four freshness columns, as NULLs on a table without them;
  - `first_pending_persisted_at`, the first event above the checkpoint.

  Two queries read it:
  - `projector_checkpoints` gains `pending_age_seconds`. It works on both paths.
  - The new `projector_freshness` query emits, per projector with a `requirement_ms`, the series `cnpg_projector_freshness_{requirement_seconds, current_latency_seconds, latency_ratio, paused, measured, since_advanced_seconds}{schema, projector, tier}`. These are the names to use: not `cnpg_projector_checkpoints_current_latency_seconds` as written above.
- **Current latency.** It is the column's age, capped by the age of the first event above the checkpoint. With nothing pending and the row older than 5 s, it is that first event's age. The cap covers two cases §1.1 misses:
  - a dead runner whose last write said "nothing pending";
  - a column left behind when the old path took over.
- **Dashboard and rules.**
  - The dashboard's freshness row and the `tier` and `slo` variables are in place.
  - `projector-late` (INTERACTIVE, critical), `projector-late-near` and `projector-late-analytic` are warnings (D9's "ticket"). Each carries a Diagnostic line: moving or not.
  - The burn-rate pair: `projector-slo-burn-fast` (critical) and `projector-slo-burn-slow` (warning), at SLO 99% and at least 20 events in the long window.
  - `projector-stalled` is kept, but only for projectors with no recorded requirement. It hands over to `projector-late` projector by projector, so nothing goes blind while `PROJECTOR_FEED` is off. No uid is deleted.
- **Runbook:** `docs/operations/runbooks/projector-late.md`.
- **Still open.** The exit test (a projector held late by a `pg_sleep` on dev) needs the feed on and the grants block on the dev database.

**T9 — Per-lane measurement (After, with phase 1, 0.5 d).** §2.3: worst-lane gauge, pooled histogram, paused per lane, `(schema, shard)` in gql-api's refresh.

Total ≈ **6.5 days**; T1–T4 ≈ 3 d with the feed, T5–T7 ≈ 2.5 d with the release, T8–T9 after.

**Tests in all:** `@effect/vitest` with `TestClock` for every timing rule (linger, gauge age, re-read horizons); `PROJECTOR_IT=1` pg tests for the checkpoint columns, the DB-clock commit time, and the burst-vs-interactive isolation; gql-api's fake-pool waiter tests for budgets, paused and stale; the dashboard's `read-model.test.ts` for the generated map's invariants.

---

## 9. Decide

- **D1 — Tier defaults:** INTERACTIVE 1 s / linger 0 / batch 200 / priority 0; NEAR 5 s / 300 ms / 500 / 1; ANALYTIC 60 s / 2 s / 1,000 / 2. *Recommended:* as listed; revisit NEAR's linger after a production week (§7 says it buys little today).
- **D2 — Past the budget: stale with a marker, or the error.** *Recommended:* stale with a marker (§4.2); the error stays only for a paused schema whose table is empty.
- **D3 — Requirement per projector only; per-tag `bulk` weight.** *Recommended:* yes; a second requirement is a second projector.
- **D4 — Restart catch-up in the SLI.** *Recommended:* excluded from the runner's ratio (it measures the outage), included in the histogram and in the DB-side gauge that alerts. If the owner wants outages to burn the budget, flip `excludeCatchUp` — one flag.
- **D5 — Semaphore shape:** reserved `[2,2,1]` + 3 shared for batches (8 target connections, as the feed plan), `[1,1,0]` + 2 for catch-up. *Recommended:* as listed.
- **D6 — SLO objective:** 99% within requirement over 30 d for every tier now; 99.9% for INTERACTIVE once a month of data exists.
- **D7 — `STALL_AFTER` for the `stalled` diagnostic:** keep 5 min, or `max(5 min, 10 × requirement)`. *Recommended:* keep 5 min; it is a diagnostic now, not the headline.
- **D8 — Where gql-api reads `paused`/`requirement_ms`:** the checkpoint tables (5 s refresh, no new endpoint) versus the runner's `/api/projectors`. *Recommended:* the tables; gql-api must not depend on the runner being up.
- **D9 — Severity by tier for `projector-late`:** INTERACTIVE pages, NEAR warns, ANALYTIC tickets. *Recommended:* yes; and `projector-stopped` pages regardless of tier.
- **D10 — `platform_stats` and `billing` at 5 min:** explicit `Freshness.of("5 minutes")` (ANALYTIC word) rather than a fourth tier. *Recommended:* yes; three words are enough for the UI.
