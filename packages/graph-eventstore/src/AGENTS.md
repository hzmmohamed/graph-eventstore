# Graph Event Store — Projector Implementation Guide

This document provides guidance for implementing projectors using the `RelationalProjector` and `FreeRelationalProjector` builders. It focuses on the checkpoint management model, the distinction between relevant and irrelevant events, and the coordination mechanisms that make lag detection accurate.

## Checkpoint Semantics

### What a Checkpoint Means

A checkpoint (`last_sequence_number`) is a **commitment**: every event up to and including that sequence number has been fully accounted for. "Accounted for" means one of two things:

1. **Processed**: The projector handled the event — its side effects (SQL writes, state updates) have been persisted.
2. **Acknowledged as irrelevant**: The projector confirmed the event does not match its filters and requires no action.

A checkpoint is **not** simply "the last event I saw". It is a resumption point: on restart, the projector subscribes from `checkpoint + 1` and is guaranteed to miss nothing.

### Why This Matters

Without proper checkpoint management, a projector that only handles a subset of events will lag behind the event store. If the store is at sequence 1000 and the projector last handled a relevant event at sequence 50, the checkpoint stays at 50 — even though events 51–1000 are all irrelevant. This creates phantom lag that makes it impossible to distinguish:

- **Real lag**: The projector is behind because it has work to do.
- **Idle**: The projector is up to date but the checkpoint hasn't advanced past irrelevant events.

## Event Stratification

From a projector's perspective, events in the store fall into two categories:

| Category | Description | Checkpoint behavior |
|----------|-------------|---------------------|
| **Relevant** | Matches the projector's filters. Requires handler execution and side effects. | Advanced by the handler/commitCheckpoint after processing completes. |
| **Irrelevant** | Does not match. No processing needed. | Advanced by the **sync stream** when the handler is idle. |

The projector must advance its checkpoint past both kinds of events. The challenge is coordinating between the two so that:

1. Relevant events are never skipped — the checkpoint only advances past them after processing.
2. Irrelevant events don't create phantom lag — the checkpoint advances past them automatically.
3. The handler has priority — if a relevant event arrives while the sync stream is about to write, the handler wins.

## Coordination Model: The Latch

Both projector builders use an Effect `Latch` to coordinate between two streams:

- **Handler stream**: The filtered subscription that delivers relevant events.
- **Sync stream**: An unfiltered subscription (`subscribeToLatestSequence`) that advances the checkpoint past irrelevant events.

The latch acts as a gate:

```
Latch OPEN  → sync stream may advance the checkpoint
Latch CLOSED → sync stream waits (handler is working)
```

### RelationalProjector (simpler builder)

The latch lifecycle is fully automatic:

1. **Event arrives** → `commit()` closes the latch before processing.
2. **Processing completes** → `Effect.ensuring(latch.open)` reopens the latch, even on failure.
3. **Between events** → latch stays open, sync stream advances checkpoint.

The developer never interacts with the latch.

### FreeRelationalProjector (developer-controlled)

The latch lifecycle is split between automatic and developer-controlled:

1. **Event arrives on the subscription** → The stream automatically closes the latch (`Stream.tap(() => latch.close)`) before yielding the event to the developer's handler.
2. **Developer calls `commitCheckpoint(event)`** → Persists the checkpoint and opens the latch.
3. **Between commits** → latch stays closed. Multiple events can arrive and the latch remains closed until the developer explicitly commits.

This supports accumulating state across multiple events before committing. The projector may:
- Receive event A, process it, hold state in memory (latch stays closed)
- Receive event B, process it, combine with A's state
- Call `commitCheckpoint(B)` — persists combined state and opens the latch
- On restart, events A and B replay because only B's sequence was checkpointed (correct behavior — the in-memory state from A is rebuilt)

### Priority: Handler Always Wins

The latch gives the handler unconditional priority:

- `latch.close` is instant and non-blocking — the handler never waits.
- `latch.whenOpen(effect)` on the sync stream side suspends until the latch opens.
- If a relevant event arrives while the sync stream is mid-write, the next sync iteration will wait.

This is why a `Latch` is used instead of a `Semaphore`. A semaphore provides mutual exclusion (both sides wait for the lock). A latch provides asymmetric priority: the handler closes the gate instantly, the sync stream respects the gate.

## The Sync Stream

The sync stream subscribes to `subscribeToLatestSequence` — a stream of sequence numbers from **all** events appended to the store, delivered via PG NOTIFY. It:

1. **Throttles** to avoid excessive DB writes (one update per 300ms).
2. **Waits for the latch** to be open before writing.
3. **Uses `GREATEST`** in the upsert to ensure the checkpoint only moves forward:

```sql
ON CONFLICT (projection_id) DO UPDATE SET
  last_sequence_number = GREATEST(
    projection_checkpoints.last_sequence_number,
    EXCLUDED.last_sequence_number
  )
```

This prevents a race where the sync stream writes a lower sequence number than the handler just committed.

## `subscribeToLatestSequence`

This method on `EventStore` returns a `Stream<number, PersistedStorageError>` of sequence numbers. It is implemented in Postgres by listening to the existing `event_updates` PG NOTIFY channel (the same channel used by the filtered subscription) and extracting only the `sequence_number` field.

Key properties:
- **Zero additional infrastructure** — reuses the existing trigger/notification.
- **Push-based** — no polling. Events arrive as they are inserted.
- **Unfiltered** — every appended event produces a sequence number, regardless of tag or lineage.

## Common Mistakes

### Adding a separate "last seen" column

It's tempting to add a `last_seen_sequence_number` column alongside `last_sequence_number` to track what the projector has "seen" vs "processed". This leads to:

- Two numbers that must be interpreted together to determine lag.
- Ambiguity about which number to use for subscription resumption.
- The need for a second subscription that runs independently with no coordination.

Instead, use a single checkpoint with coordinated streams. One number, one meaning: "everything up to here is accounted for."

### Using mutable state for coordination

Avoid `let` variables or mutable objects (`{ value: false }`) for cross-fiber signaling. Effect provides `Latch`, `Semaphore`, `Ref`, and `Deferred` for this purpose. These are fiber-safe and composable.

### Polling instead of streaming

The `subscribeToLatestSequence` method exists specifically to avoid polling `getLatestSequenceNumber` on a schedule. Polling introduces latency (up to one poll interval of lag) and unnecessary load. The stream delivers sequence numbers as they occur.

### Using a Semaphore where a Latch is needed

A semaphore with 1 permit provides mutual exclusion — both the handler and sync stream would wait for each other equally. The handler should never wait for the sync stream. Use a `Latch` for this asymmetric priority pattern.

## getLag

The `getLag` effect computes `store.getLatestSequenceNumber - checkpoint`. With the sync stream keeping the checkpoint current past irrelevant events, this number now accurately reflects real lag — events that the projector needs to process but hasn't yet.
