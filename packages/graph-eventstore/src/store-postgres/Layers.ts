/** The Postgres store's layers: the whole store, and its standalone reader and writer. */
import { PgClient } from "@effect/sql-pg"
import type { SyncInbox, SyncStatus } from "../SyncPorts.js"
import { Context, Effect, Layer, Scope } from "effect"
import { StoreLayoutTooNew } from "../Migrations.js"
import {
	EventStore,
	EventStoreReader,
	EventStoreWriter,
	coreOf,
	projectLayer,
	readerOf,
	writerOf,
} from "../EventStore.js"
import { Sequenced, allSyncPorts, sequencedOf, storeLayer } from "../StoreCapabilities.js"
import type { SequencedPrunableServices, SyncedStoreServices } from "../StoreCapabilities.js"
import { EventStoreSchemaPendingError } from "../StoreErrors.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type * as SqlError from "effect/sql/SqlError"
import type { PostgresStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/** Why the Postgres store's layer fails to build. */
type PostgresStoreLayerError = SqlError.SqlError | EventStoreSchemaPendingError | StoreLayoutTooNew

/**
 * The Postgres store's layer: `EventStore`, its reader and writer views,
 * `Sequenced`, `Prunable`, `SyncInbox` and `SyncStatus`, all from one
 * instance; with `trackPending: true`, also `SyncQueue`.
 */
export function PostgresStoreLayer(
	registry: SealedEventRegistry,
	options: PostgresStoreOptions & { readonly trackPending: true }
): Layer.Layer<SyncedStoreServices, PostgresStoreLayerError, PgClient.PgClient>
export function PostgresStoreLayer(
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions
): Layer.Layer<SequencedPrunableServices | SyncInbox | SyncStatus, PostgresStoreLayerError, PgClient.PgClient>
export function PostgresStoreLayer(
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions
): Layer.Layer<SyncedStoreServices, PostgresStoreLayerError, PgClient.PgClient> {
	const trackPending = options?.trackPending ?? false
	return storeLayer<SyncedStoreServices, PostgresStoreLayerError, PgClient.PgClient | Scope.Scope>(
		make(registry, options),
		trackPending ? allSyncPorts : { queue: false, inbox: true, status: true }
	)
}

/**
 * Standalone read-side layer: `EventStoreReader` and `Sequenced` over an event
 * store instance of its own on the same database. It reads what any writer on
 * that database committed, and hears it through the database's notifications.
 * Use PostgresStoreLayer instead when reads and writes coexist in one process.
 */
export const PostgresReaderLayer = (
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions
): Layer.Layer<
	EventStoreReader | Sequenced,
	SqlError.SqlError | EventStoreSchemaPendingError | StoreLayoutTooNew,
	PgClient.PgClient
> =>
	Layer.effectContext(
		Effect.map(make(registry, options), (instance) =>
			Context.make(EventStoreReader, readerOf(instance)).pipe(
				Context.add(Sequenced, sequencedOf(instance))
			)
		)
	)

/**
 * Standalone write-side layer. Creates its own event store instance over the
 * same database.
 * Use PostgresStoreLayer instead when reads and writes coexist in one process.
 */
export const PostgresWriterLayer = (
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions
) =>
	projectLayer(
		Layer.effect(EventStore, Effect.map(make(registry, options), coreOf)),
		EventStore,
		EventStoreWriter,
		writerOf
	)
