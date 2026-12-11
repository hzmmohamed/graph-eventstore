/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for T28: a capability is a Layer requirement, so a program that
// needs one a layer does not provide does not compile against that layer, and
// the conformance suite's capability flags are fixed by the layer type.
// Checked by `pnpm typecheck`.

import { Effect, Layer, Schema as S } from "effect"

import { EventRegistry } from "../../../graph-eventstore/src/EventRegistry.js"
import { InMemoryStoreLayer } from "../../../graph-eventstore/src/EventStoreMemory.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { PostgresReaderLayer, PostgresStoreLayer } from "../Layers.js"
import { Prunable, Sequenced } from "../../../graph-eventstore/src/StoreCapabilities.js"
import { SyncInbox, SyncQueue, SyncStatus } from "../../../graph-eventstore/src/SyncPorts.js"

import type { PgClient } from "@effect/sql-pg"
import type { CapabilitiesOf, Capability } from "../../../graph-eventstore/src/test/conformance/capabilities.js"

const registry = new EventRegistry().add("Thing", {
	domain: "Test",
	payload: S.Struct({ name: S.String }),
	backlinks: {},
})

/** Needs the core and `Prunable`. */
const prune = Effect.flatMap(Prunable, (prunable) => prunable.deleteEvents(["x"]))

/** Needs `Sequenced`. */
const head = Effect.flatMap(Sequenced, (sequenced) => sequenced.head.current)

// The memory layer provides the core, `Sequenced` and `Prunable`: nothing is left to provide.
export const onMemory: Effect.Effect<number, unknown, never> = Effect.provide(
	Effect.andThen(head, prune),
	InMemoryStoreLayer(registry)
)

// A layer without `Prunable` (the Postgres reader: `EventStoreReader` and
// `Sequenced`) leaves the requirement unmet: the program does not compile
// where nothing else provides it.
export const headOnReader: Effect.Effect<number, unknown, PgClient.PgClient> = Effect.provide(
	head,
	PostgresReaderLayer(registry)
)
// @ts-expect-error -- `Prunable` is not provided by the reader layer
export const pruneOnReader: Effect.Effect<number, unknown, PgClient.PgClient> = Effect.provide(
	prune,
	PostgresReaderLayer(registry)
)

// A core-only layer satisfies neither capability.
declare const coreOnly: Layer.Layer<EventStore>
// @ts-expect-error -- `Sequenced` is not provided by a core-only layer
export const headOnCore: Effect.Effect<number, unknown, never> = Effect.provide(head, coreOnly)

// The sync ports are Layer requirements too (T28, part 3). The memory layer
// provides all three; the Postgres layer provides `SyncQueue` only with
// `trackPending: true`.
/** Needs `SyncQueue`. */
const pending = Effect.flatMap(SyncQueue, (queue) => queue.getPendingChains("device"))
/** Needs `SyncInbox` and `SyncStatus`. */
const progress = Effect.andThen(SyncInbox, Effect.flatMap(SyncStatus, (status) => status.syncProgress()))

export const pendingOnMemory: Effect.Effect<unknown, unknown, never> = Effect.provide(
	Effect.andThen(pending, progress),
	InMemoryStoreLayer(registry)
)
export const pendingOnTrackingPostgres: Effect.Effect<unknown, unknown, PgClient.PgClient> = Effect.provide(
	pending,
	PostgresStoreLayer(registry, { trackPending: true })
)
export const progressOnPostgres: Effect.Effect<unknown, unknown, PgClient.PgClient> = Effect.provide(
	progress,
	PostgresStoreLayer(registry)
)
// @ts-expect-error -- `SyncQueue` is not provided by a Postgres layer without `trackPending`
export const pendingOnPostgres: Effect.Effect<unknown, unknown, PgClient.PgClient> = Effect.provide(
	pending,
	PostgresStoreLayer(registry)
)
// @ts-expect-error -- the core carries no sync member
export const pendingOnCore = Effect.flatMap(EventStore, (store) => store.getPendingChains("device"))

// The conformance flags follow the layer type.
export const memoryFlags: CapabilitiesOf<Capability> = {
	sequenced: true,
	prunable: true,
	syncQueue: true,
	syncInbox: true,
	syncStatus: true,
}
export const coreFlags: CapabilitiesOf<never> = {
	// @ts-expect-error -- a store whose layer lacks `Sequenced` cannot declare it
	sequenced: true,
	prunable: false,
	// @ts-expect-error -- nor a sync port it lacks
	syncQueue: true,
	syncInbox: false,
	syncStatus: false,
}
