> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-03-16-mobile-event-store-module-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Mobile Event Store Module Design

**Date**: 2026-03-16
**Status:** superseded by [2026-03-21-event-store-atom-redesign.md](2026-03-21-event-store-atom-redesign.md) — ManagedRuntime approach replaced by Atom.runtime
**Scope**: `apps/test/lib/event-store/`

## Overview

A mobile-side module that initializes a per-user SQLite-backed Graph Event Store, syncs events to the server over HTTP, and exposes reactive inspection atoms for UI consumption.

### Goals

1. **Store**: SQLite-backed `EventStore` using `@effect/sql-sqlite-react-native`, initialized per authenticated user
2. **Sync**: Push pending local events to the event-sync-server using `SyncClient` with an HTTP `Transport`
3. **Inspection**: Reactive Effect Atoms exposing event count, DB size, sync health, and sync rate

### Non-Goals

- WebSocket transport (HTTP only for now)
- Real-time subscriptions (`subscribe()` is unsupported in SQLite)
- Cross-user background sync of orphaned data

---

## Architecture

### Layer Composition

```
SqliteClient.layer({ filename: `events-${userId}.db` })
  -> SqliteStoreLayer(eventRegistry)     // provides EventStore
  -> SyncClientLive()                     // provides SyncClient (needs Transport)
  -> HttpTransport.layer(serverUrl)       // provides Transport
```

The entire stack is constructed when a user signs in and torn down on sign-out. A `ManagedRuntime` (from Effect) holds the running layers and bridges Effect to React.

### File Structure

```
lib/event-store/
  runtime.ts       - ManagedRuntime lifecycle (init/teardown per user)
  transport.ts     - HTTP Transport implementation for SyncClient
  atoms.ts         - Reactive atoms for inspection/status
  logout.ts        - Flush-before-logout + orphan tracking
```

---

## Module Design

### 1. Runtime Lifecycle (`runtime.ts`)

Manages a per-user `ManagedRuntime` tied to the auth session.

**On sign-in:**

1. Receive `userId` from auth session
2. Build the full layer stack with DB filename `events-{userId}.db`
3. Create a `ManagedRuntime` — initializes SQLite tables, indexes, starts sync and inspection fibers
4. Store the runtime reference for atoms and hooks to access
5. Check MMKV for orphan reminders and surface them if present

**On sign-out:**

1. Trigger flush-before-logout (see Logout Flow)
2. Call `runtime.dispose()` — closes SQLite connection, stops all fibers
3. Clear the runtime reference, resetting all atoms to initial state

**Key decisions:**

- `ManagedRuntime` is the recommended Effect pattern for framework integration (React). It provides `runPromise`, `runFork`, `runSync` bridges and `dispose()` for clean teardown.
- Runtime creation depends on auth state, so it integrates with `SessionProvider`, not `_layout.tsx`.
- Per-user DB files (`events-{userId}.db`) mean zero changes to `GraphEventStoreClientSqlite` — it is unaware of users.

### 2. HTTP Transport (`transport.ts`)

Implements the `Transport` interface required by `SyncClient`:

```typescript
interface SyncTransport {
  submit: (request: SubmitChainRequest) => Effect.Effect<ChainAck, SyncError>
  submitBatch: (chains: readonly EventChain[]) => Effect.Effect<readonly (ChainAck | SyncError)[]>
}
```

- POST requests to the event-sync-server `/rpc` endpoint
- Maps HTTP responses to `ChainAck` or `SyncError`
- Uses `@effect/platform` `HttpClient` or `Effect.tryPromise` with `fetch`

### 3. Sync Lifecycle

Driven by background fibers started when the `ManagedRuntime` initializes:

**Sync loop fiber:**

1. Check network connectivity via `expo-network`
2. If online, call `eventStore.getPendingLocalEvents()` to find `is_synced=0` events
3. Build `EventChain`s from pending events
4. Enqueue into `SyncClient` (handles retry with exponential backoff)
5. On successful ack, call `eventStore.markEventsSynced(eventIds)`
6. Poll on interval (~30s) or trigger immediately after an `append`

**Health check fiber:**

- Pings the sync endpoint every ~60s with a lightweight request
- Updates `serverHealthy` atom (boolean)
- Tracks response times for sync rate calculation

**Sync rate tracking:**

- Maintains a sliding window of successful syncs
- Computes events synced per minute from `markEventsSynced` calls

**Resilience:**

- `SyncClient` provides built-in exponential backoff with jitter (1s base, 30s max, 5 retries)
- In-memory chain tracking via `Ref<Map>` — on app kill, pending queue is rebuilt from DB (`is_synced=0` flag)
- No need to persist `TrackedChain` state; the DB is the source of truth for sync status

### 4. Inspection Atoms (`atoms.ts`)

Reactive state for UI consumption via `@effect-atom/atom`.

**Store stats:**

| Atom | Type | Source |
|------|------|--------|
| `eventCount` | `number` | `SELECT COUNT(*) FROM events` |
| `dbSizeBytes` | `number` | File size of `events-{userId}.db` |
| `pendingSyncCount` | `number` | `SELECT COUNT(*) FROM events WHERE is_synced=0 AND is_replicated=0` |
| `lastSyncTimestamp` | `DateTime.Utc \| null` | Timestamp of most recent successful sync |

**Sync health:**

| Atom | Type | Source |
|------|------|--------|
| `serverHealthy` | `boolean` | Health check ping result |
| `syncRatePerMinute` | `number` | Sliding window of events synced/min |
| `syncClientStats` | `SyncStats` | `SyncClient.getStats()` — pending, submitting, acknowledged, failed counts |

**Derived:**

| Atom | Type | Derivation |
|------|------|------------|
| `syncStatus` | `"offline" \| "healthy" \| "degraded" \| "error"` | Computed from `serverHealthy`, `pendingSyncCount`, `syncClientStats.failedCount` |

**Refresh strategy:**

A single background fiber polls every ~10s and updates all atoms. Aligns with the NTP polling interval the app already uses.

**React usage:**

```typescript
const count = useAtomValue(eventCount)       // 142
const size = useAtomValue(dbSizeBytes)       // 2_458_624
const status = useAtomValue(syncStatus)      // "healthy"
const rate = useAtomValue(syncRatePerMinute) // 12.5
```

### 5. Logout Flow & Orphan Tracking (`logout.ts`)

**Flush-before-logout:**

1. User initiates sign-out
2. Check `pendingSyncCount` — if zero, proceed to teardown
3. If pending events exist and online: attempt sync with progress UI ("Syncing 12 events..."), timeout after ~15s
4. If pending events exist and offline (or sync times out):
   - Show warning: "You have X unsynced events. Sign out anyway?"
   - If user confirms, write an orphan record to MMKV
   - Proceed to teardown

**Orphan record** (stored in MMKV, keyed by userId):

```typescript
{
  userId: string
  dbFilename: string
  pendingCount: number
  lastSeenAt: string  // ISO timestamp
}
```

MMKV is the right storage for orphan records because:
- Already in the app (`react-native-mmkv`)
- Not scoped to a user DB — survives across sign-in/sign-out cycles
- Synchronous reads on app launch

**On next app launch (any user):**

1. Read orphan records from MMKV
2. If any exist, surface a notification: "User X has Y unsynced events"
3. The current user can dismiss or (if they are that user) sign back in to sync
4. Once the orphaned user signs in and syncs successfully, clear the orphan record

---

## Multi-User Design

Each authenticated user gets a separate SQLite database file: `events-{userId}.db`.

**Benefits:**
- Zero changes to `GraphEventStoreClientSqlite` — unaware of users
- Stats (count, file size) are naturally per-user
- Sign-out = close connection, no data leaks between users
- Deleting a user's local data = delete one file

**Tradeoff:**
- If a user logs out before syncing, their events are orphaned until they log back in
- Mitigated by flush-before-logout + MMKV orphan reminders (see Section 5)

---

## Dependencies

**New workspace dependencies for `apps/test`:**

| Package | Purpose |
|---------|---------|
| `@routelab/graph-eventstore` | `SqliteStoreLayer`, `SyncClient`, `Transport`, `EventStore` |
| `@routelab/events` | `eventRegistry` — all domain event definitions |

**New npm dependencies:**

| Package | Purpose |
|---------|---------|
| `@typed/id` | UUID v7 generation (used internally by SQLite store) |
| `json-logic-js` | Payload predicate evaluation (used internally by SQLite store) |
| `@effect/experimental` | Peer dependency of `@effect/sql-sqlite-react-native` for `Reactivity` service |

**Already present:**

- `effect` 3.19.14
- `@effect/sql-sqlite-react-native` 0.52.0
- `@op-engineering/op-sqlite` (native SQLite driver)
- `react-native-mmkv` (orphan record storage)
- `expo-network` (connectivity checks)

---

## Integration Points

| Touchpoint | Change |
|------------|--------|
| `context/SessionProvider.tsx` | After sign-in: call `initEventStoreRuntime(userId)`. Before sign-out: call `flushAndTeardown()`. |
| `lib/storage.ts` (MMKV) | Used for orphan records. No changes to existing storage usage. |
| `app/_layout.tsx` | No changes. Event store lifecycle is auth-driven. |
