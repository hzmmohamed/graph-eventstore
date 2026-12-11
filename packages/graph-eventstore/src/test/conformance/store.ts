import { it } from "@effect/vitest"

import type { Layer } from "effect"
import type { SealedEventRegistry } from "../../EventRegistry.js"
import type {
	EventStore,
	EventStoreReader,
	EventStoreWriter,
} from "../../EventStore.js"
import type { LocalOnlyOptions } from "../../LocalOnly.js"
import type { Capabilities, Capability, KnownGap } from "./capabilities.js"

/**
 * A fresh store per call: every case provides its own, so no case sees another's
 * events. The error channel is `unknown` so a SQLite layer can fail with
 * `ConfigError`.
 */
export type ConformanceLayerFactory = (
	registry: SealedEventRegistry,
	options?: LocalOnlyOptions
) => Layer.Layer<EventStore | EventStoreReader | Capability, unknown>

/**
 * The reader and writer views an application wires: for memory and SQLite,
 * the store layer's own (one instance); for Postgres, its standalone reader and
 * writer layers over one database, each its own instance. A fresh store per call.
 */
export type ConformanceViewsFactory = (
	registry: SealedEventRegistry
) => Layer.Layer<EventStoreReader | EventStoreWriter, unknown>

/** One store under the conformance suite. */
export interface ConformanceStore {
	readonly name: string
	readonly layer: ConformanceLayerFactory
	readonly capabilities: Capabilities
	/**
	 * Divergences this store has today, and parts it waits on; cases written
	 * to the rule are `it.fails` here.
	 */
	readonly knownBugs: ReadonlyArray<KnownGap>
	/** Separately built reader and writer views, when the store has them. */
	readonly views?: ConformanceViewsFactory
}

/**
 * `it.effect` for a case written to the contract, or `it.effect.fails` on a
 * store that lists `bug`. Name the bug in the case's title.
 */
export const itEffectUnless = (store: ConformanceStore, bug: KnownGap) =>
	store.knownBugs.includes(bug) ? it.effect.fails : it.effect

/** {@link itEffectUnless} on the live clock, for cases that wait on a subscription. */
export const itLiveUnless = (store: ConformanceStore, bug: KnownGap) =>
	store.knownBugs.includes(bug) ? it.live.fails : it.live
