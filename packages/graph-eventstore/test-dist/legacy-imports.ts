/**
 * Compile-time check against the built `dist` through the package's own `exports` (T43, DR-15): no
 * published entry point exports sync, its ports, the replicator, the push scheduler, leases, the
 * relational or in-memory projectors, or the display aliases. Each forbidden import must fail to
 * compile (`@ts-expect-error`); the plain imports above them prove every entry resolves, so a missing
 * `dist` fails here rather than satisfying the expectations. Run by `scripts/dist-smoke.ts` after
 * `pnpm build`.
 */
import { EventRegistry, OptimisticLockError } from "graph-eventstore"
import { InMemoryStoreLayer } from "graph-eventstore/memory"
import { PostgresStoreLayer } from "graph-eventstore/postgres"
import { SqliteStoreLayerWith } from "graph-eventstore/sqlite"

export const resolved = [EventRegistry, OptimisticLockError, InMemoryStoreLayer, PostgresStoreLayer, SqliteStoreLayerWith]

// @ts-expect-error -- not exported (DR-15)
import { SyncQueue as _SyncQueue_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { SyncInbox as _SyncInbox_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { SyncStatus as _SyncStatus_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { SyncServer as _SyncServer_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { SyncWorker as _SyncWorker_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { EventSyncHandlers as _EventSyncHandlers_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { Replicator as _Replicator_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { defineReplicationStream as _defineReplicationStream_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { StreamStateStore as _StreamStateStore_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { PushScheduler as _PushScheduler_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { EventChainSchema as _EventChainSchema_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { LeaseSession as _LeaseSession_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { withProjectorLease as _withProjectorLease_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { runGatedSetup as _runGatedSetup_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { RelationalProjector as _RelationalProjector_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { InMemoryProjector as _InMemoryProjector_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { Projector as _Projector_root } from "graph-eventstore"
// @ts-expect-error -- not exported (DR-15)
import { displayAlias as _displayAlias_root } from "graph-eventstore"

// @ts-expect-error -- not exported (DR-15)
import { SyncQueue as _SyncQueue_memory } from "graph-eventstore/memory"
// @ts-expect-error -- not exported (DR-15)
import { SyncInbox as _SyncInbox_memory } from "graph-eventstore/memory"
// @ts-expect-error -- not exported (DR-15)
import { Replicator as _Replicator_memory } from "graph-eventstore/memory"
// @ts-expect-error -- not exported (DR-15)
import { PushScheduler as _PushScheduler_memory } from "graph-eventstore/memory"
// @ts-expect-error -- not exported (DR-15)
import { RelationalProjector as _RelationalProjector_memory } from "graph-eventstore/memory"
// @ts-expect-error -- not exported (DR-15)
import { InMemoryProjector as _InMemoryProjector_memory } from "graph-eventstore/memory"
// @ts-expect-error -- not exported (DR-15)
import { Projector as _Projector_memory } from "graph-eventstore/memory"
// @ts-expect-error -- not exported (DR-15)
import { displayAlias as _displayAlias_memory } from "graph-eventstore/memory"

// @ts-expect-error -- not exported (DR-15)
import { SyncQueue as _SyncQueue_sqlite } from "graph-eventstore/sqlite"
// @ts-expect-error -- not exported (DR-15)
import { SyncInbox as _SyncInbox_sqlite } from "graph-eventstore/sqlite"
// @ts-expect-error -- not exported (DR-15)
import { Replicator as _Replicator_sqlite } from "graph-eventstore/sqlite"
// @ts-expect-error -- not exported (DR-15)
import { PushScheduler as _PushScheduler_sqlite } from "graph-eventstore/sqlite"
// @ts-expect-error -- not exported (DR-15)
import { RelationalProjector as _RelationalProjector_sqlite } from "graph-eventstore/sqlite"
// @ts-expect-error -- not exported (DR-15)
import { InMemoryProjector as _InMemoryProjector_sqlite } from "graph-eventstore/sqlite"
// @ts-expect-error -- not exported (DR-15)
import { Projector as _Projector_sqlite } from "graph-eventstore/sqlite"
// @ts-expect-error -- not exported (DR-15)
import { displayAlias as _displayAlias_sqlite } from "graph-eventstore/sqlite"

// @ts-expect-error -- not exported (DR-15)
import { SyncQueue as _SyncQueue_postgres } from "graph-eventstore/postgres"
// @ts-expect-error -- not exported (DR-15)
import { SyncInbox as _SyncInbox_postgres } from "graph-eventstore/postgres"
// @ts-expect-error -- not exported (DR-15)
import { Replicator as _Replicator_postgres } from "graph-eventstore/postgres"
// @ts-expect-error -- not exported (DR-15)
import { PushScheduler as _PushScheduler_postgres } from "graph-eventstore/postgres"
// @ts-expect-error -- not exported (DR-15)
import { RelationalProjector as _RelationalProjector_postgres } from "graph-eventstore/postgres"
// @ts-expect-error -- not exported (DR-15)
import { InMemoryProjector as _InMemoryProjector_postgres } from "graph-eventstore/postgres"
// @ts-expect-error -- not exported (DR-15)
import { Projector as _Projector_postgres } from "graph-eventstore/postgres"
// @ts-expect-error -- not exported (DR-15)
import { displayAlias as _displayAlias_postgres } from "graph-eventstore/postgres"
