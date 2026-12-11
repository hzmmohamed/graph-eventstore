/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for T28: a capability is a Layer requirement, so a program that
// needs one a layer does not provide does not compile against that layer, and
// the conformance suite's capability flags are fixed by the layer type.
// Checked by `pnpm typecheck`.

import { Effect, Layer, Schema as S } from "effect"

import { EventRegistry } from "../EventRegistry.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { PostgresReaderLayer } from "../EventStorePostgres.js"
import { Prunable, Sequenced } from "../StoreCapabilities.js"

import type { PgClient } from "@effect/sql-pg"
import type { EventStore } from "../EventStore.js"
import type { CapabilitiesOf } from "./conformance/capabilities.js"

const registry = new EventRegistry().add("Thing", {
	domain: "Test",
	payload: S.Struct({ name: S.String }),
	backlinks: {},
})

/** Needs the core and `Prunable`. */
const prune = Effect.flatMap(Prunable, (prunable) => prunable.deleteEvents(["x"]))

/** Needs `Sequenced`. */
const head = Effect.flatMap(Sequenced, (sequenced) => sequenced.getLatestSequenceNumber)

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

// The conformance flags follow the layer type.
export const memoryFlags: CapabilitiesOf<Sequenced | Prunable> = {
	sequenced: true,
	prunable: true,
	syncQueue: true,
	syncInbox: true,
}
export const coreFlags: CapabilitiesOf<never> = {
	// @ts-expect-error -- a store whose layer lacks `Sequenced` cannot declare it
	sequenced: true,
	prunable: false,
	syncQueue: true,
	syncInbox: true,
}
