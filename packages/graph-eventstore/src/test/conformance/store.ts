import { it } from "@effect/vitest"

import type { Layer } from "effect"
import type { SealedEventRegistry } from "../../EventRegistry.js"
import type { EventStore, EventStoreReader } from "../../GraphEventStoreClient.js"
import type { LocalOnlyOptions } from "../../LocalOnly.js"
import type { BugId, Capabilities } from "./capabilities.js"

/**
 * A fresh store per call: every case provides its own, so no case sees another's
 * events. The error channel is `unknown` so a SQLite layer can fail with
 * `ConfigError`.
 */
export type ConformanceLayerFactory = (
	registry: SealedEventRegistry,
	options?: LocalOnlyOptions
) => Layer.Layer<EventStore | EventStoreReader, unknown>

/** One store under the conformance suite. */
export interface ConformanceStore {
	readonly name: string
	readonly layer: ConformanceLayerFactory
	readonly capabilities: Capabilities
	/** Divergences this store has today; cases written to the rule are `it.fails` here. */
	readonly knownBugs: ReadonlyArray<BugId>
}

/**
 * `it.effect` for a case written to the contract, or `it.effect.fails` on a
 * store that lists `bug`. Name the bug in the case's title.
 */
export const itEffectUnless = (store: ConformanceStore, bug: BugId) =>
	store.knownBugs.includes(bug) ? it.effect.fails : it.effect
