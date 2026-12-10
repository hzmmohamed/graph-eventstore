> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-06-28-sqlite-subscribe-pubsub.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# SQLite In-Memory PubSub Subscribe Implementation Plan

**Status:** done — PubSub + subscribeToLatestSequence in SQLite client

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Implement `subscribe` and `subscribeToLatestSequence` for the SQLite graph event store using an in-memory PubSub, mirroring the Postgres LISTEN/NOTIFY pattern.

**Architecture:** Create an `Effect.PubSub` at store initialization. After every successful persist (`append` and `insertReplicatedEvent`), publish `{ id, sequence_number }` notifications to the PubSub. `subscribe()` concatenates a history stream (via existing `queryStream`) with a live stream (from PubSub), applying in-memory filters for tag, lineage, and payload. `subscribeToLatestSequence` maps the same PubSub to just sequence numbers.

**Tech Stack:** Effect PubSub, Effect Stream, existing SQLite event store internals

---

### Task 1: Add PubSub and notification type

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts:1-12` (imports)
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts:301-303` (inside `make`, after `Effect.gen(function* ()`)

**Step 1: Add PubSub, Chunk, Duration to imports**

Update the import from `effect`:

```typescript
import {
	Cache,
	Chunk,
	Data,
	DateTime,
	Duration,
	Effect,
	Layer,
	Metric,
	MetricBoundaries,
	PubSub,
	Stream,
} from "effect"
```

**Step 2: Create the PubSub inside `make`, right after `const table = ...`**

```typescript
const table = options?.tableName ?? "events"

// In-memory PubSub for subscribe support.
// Mirrors the Postgres LISTEN/NOTIFY pattern but entirely in-process.
// Each append/insertReplicatedEvent publishes notifications here.
type NotifyPayload = { readonly id: string; readonly sequence_number: number }
const notificationPubSub = yield* PubSub.unbounded<NotifyPayload>()
```

**Step 3: Verify typecheck passes**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: No new errors

**Step 4: Commit**

```bash
git add packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts
git commit -m "feat(sqlite): add in-memory PubSub for subscribe support"
```

---

### Task 2: Publish notifications from `append`

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts` — inside the `append` method, after all events are inserted and `lastSequenceNumber` is computed (around line 1310)

**Step 1: Add publish calls after the insert loop**

Find the block that ends with `lastSequenceNumber = currentSeq as SequenceNumber` (around line 1309). After it, before the duration/metrics block, add:

```typescript
// Publish notifications for all appended events
yield* Effect.forEach(
	encodedRows.map((row, i) => ({
		id: row.id,
		sequence_number: (lastSequenceNumber as number) - encodedRows.length + 1 + i,
	})),
	(notification) => PubSub.publish(notificationPubSub, notification),
	{ discard: true }
)
```

**Step 2: Verify typecheck passes**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: No new errors

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts
git commit -m "feat(sqlite): publish to PubSub after append"
```

---

### Task 3: Publish notifications from `insertReplicatedEvent`

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts` — inside `insertReplicatedEvent`, after the INSERT SQL succeeds

**Step 1: Add publish after the INSERT**

The `insertReplicatedEvent` function inserts with a known `sequenceNumber`. After the SQL insert succeeds (after the `.pipe(Effect.mapError(...))` block, before the closing of `Effect.gen`), add:

```typescript
yield* PubSub.publish(notificationPubSub, {
	id: event.id,
	sequence_number: sequenceNumber,
})
```

**Step 2: Verify typecheck passes**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: No new errors

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts
git commit -m "feat(sqlite): publish to PubSub after insertReplicatedEvent"
```

---

### Task 4: Implement `subscribe`

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts` — replace the existing `subscribe` stub (lines ~1372-1398)

**Step 1: Replace the subscribe stub with the full implementation**

Replace the entire `subscribe` property (from `subscribe: <` through the closing of its `Effect.fail(...)`) with:

```typescript
subscribe: <
	R extends Reg,
	T extends keyof R["events"] & string,
	Filters extends ReadonlyArray<LineageEventFilter<R, T>>,
>(
	fromSequence: number,
	filters: Filters
): Effect.Effect<
	{
		subscriptionBacklogSize: number
		subscriptionStream: Stream.Stream<
			LiveEventNode<R, TagsFromFilters<R, Filters>>,
			PersistedStorageError
		>
	},
	PersistedStorageError,
	never
> =>
	Effect.gen(function* () {
		const filterTags = filters.map((f) => f.eventTag)

		yield* Effect.logDebug("Creating SQLite subscription", {
			fromSequence,
			filterCount: filters.length,
			filterTags: filterTags.join(","),
		})

		const backlogSize = yield* queryCount(
			filters,
			undefined,
			fromSequence
		)

		// History: replay all matching events from fromSequence onward
		const historyStream = (yield* queryStream(
			filters,
			undefined,
			fromSequence
		)).pipe(
			Stream.tap(() => Effect.logDebug("History event delivered"))
		)

		// Live: subscribe to PubSub for new events after history is exhausted.
		// Unlike Postgres (which batches notifications and re-queries by seq range),
		// SQLite runs in-process so we can query each notification individually.
		// We still batch for efficiency.
		const liveStream = Stream.fromPubSub(notificationPubSub).pipe(
			Stream.filter((n) => n.sequence_number >= fromSequence),
			Stream.groupedWithin(100, Duration.millis(200)),
			Stream.mapEffect((chunk) => {
				const notifications = Chunk.toArray(chunk)
				const minSeq = Math.min(
					...notifications.map((n) => n.sequence_number)
				)
				const maxSeq = Math.max(
					...notifications.map((n) => n.sequence_number)
				)
				return sql
					.unsafe(
						`SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, synced_at
						FROM ${table}
						WHERE sequence_number >= ${minSeq}
							AND sequence_number <= ${maxSeq}
						ORDER BY sequence_number ASC`
					)
					.pipe(
						Effect.mapError(
							(e) => new PersistedStorageError({ cause: e })
						)
					)
			}),
			Stream.flatMap((rows) =>
				Stream.fromIterable(rows).pipe(
					Stream.map((row) =>
						parseJsonFields(row as Record<string, unknown>)
					),
					Stream.mapEffect(decodeEntry),
					Stream.map((decoded) =>
						toLiveEventNode<R, TagsFromFilters<R, Filters>>(
							eventRegistry,
							decoded
						)
					)
				)
			),
			Stream.tap((e) =>
				Effect.logDebug("Live event delivered", {
					eventTag: e.tag,
					sequenceNumber: e.sequenceNumber,
				})
			),
			Stream.tapError(Effect.logError),
			Stream.mapError(
				(e) =>
					new PersistedStorageError({
						cause: e,
						message: "error in sqlite subscribe.live",
					})
			)
		)

		// Concatenate history then live, with in-memory filtering
		const requiredAncestors = filters
			.flatMap((f) => Object.values(f.tracesTo))
			.flat()

		const fullStream = historyStream.pipe(
			Stream.concat(liveStream),
			Stream.filter((event) => filterTags.includes(event.tag)),
			Stream.filter(
				(event) =>
					requiredAncestors.length === 0 ||
					requiredAncestors.every((ancestorId) =>
						// @ts-expect-error — allAncestorsIds is a branded tuple
						event.allAncestorsIds.includes(ancestorId)
					)
			),
			Stream.filter((event) =>
				filters
					.filter((f) => f.eventTag === event.tag)
					.some((f) =>
						matchesPayload(event.payload, f.payloadPredicate)
					)
			)
		)

		return {
			subscriptionBacklogSize: backlogSize,
			subscriptionStream: fullStream,
		}
	}).pipe(
		Effect.withSpan("graph_eventstore.sqlite.subscribe", {
			attributes: { "eventstore.table": table },
		})
	),
```

**Step 2: Verify typecheck passes**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: No new errors

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts
git commit -m "feat(sqlite): implement subscribe via in-memory PubSub"
```

---

### Task 5: Implement `subscribeToLatestSequence`

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts` — replace the existing `subscribeToLatestSequence` stub (line ~1528-1535)

**Step 1: Replace the stub**

Replace:

```typescript
subscribeToLatestSequence: Effect.fail(
	new PersistedStorageError({
		message:
			"subscribeToLatestSequence() is not supported in SQLite. " +
			"SQLite lacks LISTEN/NOTIFY capabilities. " +
			"Use getLatestSequenceNumber with polling instead.",
	})
),
```

With:

```typescript
subscribeToLatestSequence: Effect.gen(function* () {
	yield* Effect.logDebug(
		"Creating SQLite subscription to latest sequence numbers"
	)

	const currentSequenceNumber = yield* getLatestSequenceNumber

	const liveSequenceStream = Stream.fromPubSub(notificationPubSub).pipe(
		Stream.map((n) => n.sequence_number),
		Stream.tapError(Effect.logError),
		Stream.mapError(
			(e) =>
				new PersistedStorageError({
					cause: e,
					message: "error in sqlite subscribeToLatestSequence",
				})
		)
	)

	return Stream.make(currentSequenceNumber).pipe(
		Stream.concat(liveSequenceStream)
	)
}),
```

**Step 2: Remove the `SubscribeNotSupportedError` class**

Delete the `SubscribeNotSupportedError` class (lines ~62-66) — it is no longer needed since subscribe is now supported.

**Step 3: Verify typecheck passes**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: No new errors. If `SubscribeNotSupportedError` is exported and used elsewhere, check for imports first with `grep -r "SubscribeNotSupportedError"` — if unused, safe to remove.

**Step 4: Commit**

```bash
git add packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts
git commit -m "feat(sqlite): implement subscribeToLatestSequence via in-memory PubSub"
```

---

### Task 6: Final typecheck and build

**Step 1: Run full typecheck**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: PASS with no errors

**Step 2: Run build**

Run: `cd packages/graph-eventstore && pnpm build`
Expected: PASS

**Step 3: Check for downstream consumers**

Run: `grep -r "SubscribeNotSupportedError" --include="*.ts" packages/ apps/`
Expected: No results (or only the definition we already removed). If found, remove those imports.

**Step 4: Commit if any cleanup was needed**

```bash
git add -A
git commit -m "chore(sqlite): clean up removed SubscribeNotSupportedError references"
```
