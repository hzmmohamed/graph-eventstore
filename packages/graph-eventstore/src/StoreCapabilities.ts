/**
 * Capabilities: services a store's layer provides beside the core
 * {@link EventStore} when the store implements them (contract rule 2). A
 * program that needs one names it in its requirements, so providing a layer
 * that lacks it is a type error, not a failure when it runs.
 *
 * - {@link Sequenced}: the store numbers what it holds, and reports and
 *   streams its head.
 * - {@link Prunable}: the store can delete events it holds.
 */
import { Context, Effect, Layer } from "effect"

import { EventStore, EventStoreReader, EventStoreWriter, coreOf, pickMembers, readerOf, writerOf } from "./EventStore.js"

import type { Brand, Scope, Stream } from "effect"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { UndecodableEvent } from "./EventStore.js"
import type { LiveEventNode } from "./GraphNode.js"
import type { EventDeletionRefused, PersistedStorageError } from "./StoreErrors.js"

/** A store's number for an event's place in its order (a `Sequenced` store's). */
export type SequenceNumber = number & Brand.Brand<"SequenceNumber">

/**
 * One stored row of a range read (`readRange`): the node, or the marker of a
 * row this build cannot decode, with an estimate of its stored size.
 */
export interface RangeItem {
	readonly item: LiveEventNode<SealedEventRegistry, string> | UndecodableEvent
	/** Stored size of the row's JSON columns (payload, backlinks, flat_ids), in bytes. */
	readonly storedBytes: number
}

/** What `readRange` returns: the rows in sequence order, and how far the read is complete. */
export interface RangeRead {
	readonly items: ReadonlyArray<RangeItem>
	/**
	 * Every stored row (of the asked tags) in `(after, complete]` is in `items`:
	 * `upTo` when the read returned fewer than `limit` rows, else the last row's
	 * sequence.
	 */
	readonly complete: number
}

/** Options of `readRange`. */
export interface RangeReadOptions {
	readonly after: number
	readonly upTo: number
	/** Only these tags; every tag the registry knows when absent (rows of unknown tags are left out). */
	readonly tags?: ReadonlyArray<string>
	readonly limit: number
}

/** Events of tags the registry does not know, between two sequence numbers (`unregisteredTagsBetween`). */
export interface UnregisteredTagCount {
	readonly tag: string
	readonly count: number
	readonly lastSequenceNumber: number
}

/**
 * The store numbers the events it holds, in the order it holds them, and
 * reports its head: the highest number at or below which nothing more will
 * appear.
 */
export class Sequenced extends Context.Service<
	Sequenced,
	{
		/** The highest sequence number the store holds; 0 when it holds none. */
		readonly getLatestSequenceNumber: Effect.Effect<number, PersistedStorageError>

		/**
		 * The latest sequence number, first as it is now, then again each time
		 * an append raises it.
		 */
		readonly subscribeToLatestSequence: Effect.Effect<
			Stream.Stream<number, PersistedStorageError>,
			PersistedStorageError
		>

		/**
		 * The safe frontier, when the store commits appends out of order: no
		 * event can still appear at or below it. A store without it commits in
		 * order, so its latest sequence number is already safe.
		 */
		readonly safeFrontier?: Effect.Effect<number, PersistedStorageError>

		/** The safe frontier as it advances, the current value first, when the store has one. */
		readonly safeFrontierChanges?: Stream.Stream<number>

		/**
		 * Events of tags this registry does not know, per tag, numbered in
		 * `(after, upTo]`, when the store can count them. No read delivers
		 * them; a projector runtime calls this when it advances past such a
		 * range, to say so.
		 */
		readonly unregisteredTagsBetween?: (
			after: number,
			upTo: number
		) => Effect.Effect<ReadonlyArray<UnregisteredTagCount>, PersistedStorageError>

		/**
		 * The events numbered in `(after, upTo]`, ascending, at most `limit`,
		 * decoded as `subscribe` decodes them; an event that does not decode is
		 * its marker, in its place. Never reads past `upTo`, which the caller
		 * keeps at or below the safe frontier. Only stores with a safe frontier
		 * have it.
		 */
		readonly readRange?: (
			options: RangeReadOptions
		) => Effect.Effect<RangeRead, PersistedStorageError>
	}
>()("Sequenced") {}

/** The store can delete events it holds. */
export class Prunable extends Context.Service<
	Prunable,
	{
		/**
		 * Deletes these events, all or none; returns how many it deleted. Ids
		 * the store does not hold are ignored, so a retry is a no-op.
		 *
		 * Refuses the call, deleting nothing ({@link EventDeletionRefused}),
		 * when an id is `PENDING` (authored here, not synced and not
		 * local-only: it exists nowhere else) or `HAS_DESCENDANTS` (a held
		 * event outside `eventIds` has it in its causal past). Ids are content
		 * addresses, so deleting an event changes no other event's id, and
		 * with no held descendant no read of a remaining event changes. The
		 * store's own bookkeeping for the event (sync state) goes with it.
		 */
		readonly deleteEvents: (
			eventIds: ReadonlyArray<string>
		) => Effect.Effect<number, EventDeletionRefused | PersistedStorageError>
	}
>()("Prunable") {}

const sequencedMembers = [
	"getLatestSequenceNumber",
	"subscribeToLatestSequence",
	"safeFrontier",
	"safeFrontierChanges",
	"unregisteredTagsBetween",
	"readRange",
] as const satisfies ReadonlyArray<keyof Sequenced["Service"]>

/** The {@link Sequenced} service of a store instance: its members, the same functions. */
export const sequencedOf = (store: Sequenced["Service"]): Sequenced["Service"] =>
	pickMembers(store, sequencedMembers)

/** The {@link Prunable} service of a store instance. */
export const prunableOf = (store: Prunable["Service"]): Prunable["Service"] => ({
	deleteEvents: store.deleteEvents,
})

/** What a store that is sequenced and prunable builds: one object with every member. */
export type SequencedPrunableInstance = EventStore["Service"] & Sequenced["Service"] & Prunable["Service"]

/** The services the layer of a sequenced, prunable store provides. */
export type SequencedPrunableServices =
	| EventStore
	| EventStoreReader
	| EventStoreWriter
	| Sequenced
	| Prunable

/**
 * The layer of a store that is sequenced and prunable: the core, its reader
 * and writer views, {@link Sequenced} and {@link Prunable}, all from the one
 * instance `make` builds.
 */
export const sequencedPrunableLayer = <E, R>(
	make: Effect.Effect<SequencedPrunableInstance, E, R>
): Layer.Layer<SequencedPrunableServices, E, Exclude<R, Scope.Scope>> =>
	Layer.effectContext(
		Effect.map(make, (instance) =>
			Context.make(EventStore, coreOf(instance)).pipe(
				Context.add(EventStoreReader, readerOf(instance)),
				Context.add(EventStoreWriter, writerOf(instance)),
				Context.add(Sequenced, sequencedOf(instance)),
				Context.add(Prunable, prunableOf(instance))
			)
		)
	)
