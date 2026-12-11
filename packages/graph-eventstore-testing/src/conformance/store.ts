import { it } from "@effect/vitest"

import type { Layer } from "effect"
import type { EventStore, EventStoreReader, EventStoreWriter, LocalOnlyOptions, SealedEventRegistry } from "graph-eventstore"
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
	/**
	 * `false` for a store built without its live machinery (a short-lived host: the Postgres store with
	 * `live: false`, as a Cloudflare Worker builds it, L05a), whose `subscribe` is unavailable by
	 * configuration: the subscribe and delivery contracts and every other case that subscribes are skipped,
	 * visibly. Defaults to `true`.
	 */
	readonly live?: boolean
}

/** Whether the store under test subscribes ({@link ConformanceStore.live}). */
export const subscribes = (store: ConformanceStore): boolean => store.live !== false

/** The title suffix of a case skipped because the store does not subscribe. */
export const notLive = "(skipped: built with live: false)"

/**
 * `it.effect` for a case written to the contract, or `it.effect.fails` on a
 * store that lists `bug`. Name the bug in the case's title.
 */
export const itEffectUnless = (store: ConformanceStore, bug: KnownGap) =>
	store.knownBugs.includes(bug) ? it.effect.fails : it.effect

/** {@link itEffectUnless} on the live clock, for cases that wait on a subscription. */
export const itLiveUnless = (store: ConformanceStore, bug: KnownGap) =>
	store.knownBugs.includes(bug) ? it.live.fails : it.live

/**
 * {@link itEffectUnless} for a case that subscribes: skipped on a store that does not
 * ({@link ConformanceStore.live}).
 */
export const itSubscribingUnless = (store: ConformanceStore, bug: KnownGap) =>
	subscribes(store) ? itEffectUnless(store, bug) : it.effect.skip

/** {@link itLiveUnless} for a case that subscribes: skipped on a store that does not. */
export const itLiveSubscribingUnless = (store: ConformanceStore, bug: KnownGap) =>
	subscribes(store) ? itLiveUnless(store, bug) : it.live.skip
