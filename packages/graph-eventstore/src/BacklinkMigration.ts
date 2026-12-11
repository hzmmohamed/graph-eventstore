/**
 * Read-time backlink migration for `EventRegistry.addBacklink`.
 *
 * An event stored before a backlink was added lacks the key. Its bytes can
 * never be rewritten — the id is the hash of them — so every store presents
 * the backlink at READ time, derived by the `migrate` the registry holds.
 *
 * `migrate` sees only the event's causal past: the event itself and whatever
 * it reaches by following backlinks (a {@link ClosureNode}). It has no store in
 * its environment, so it cannot query sideways, and its result is a function of
 * the closure alone. Every replica holding the event holds that closure (stores
 * refuse an event whose parents they lack), so every replica derives the same
 * backlink — server and phone converge without coordinating. The result is
 * also checked at runtime: it must name an event in the closure, of the target
 * tag. A consequence the stores rely on: a migrated backlink points INTO the
 * ancestor closure, so `flat_ids` / `ancestorClosure` already contain it and
 * lineage filters (`tracesTo`) need no change.
 *
 * Stored backlinks always win: an event that carries the key is never
 * migrated. Re-hashing and transmitting an event must use `encodedBacklinks`
 * (the stored record), never `immediateBacklinkIds`, which carries the
 * migrated keys.
 *
 * See docs/plans/2026-10-09-registry-evolution-migrate-deprecate.md.
 */
import { Cache, Effect, HashMap, HashSet, Option, SchemaIssue, Predicate, Schema } from "effect"

import { BacklinkMigrationError, PersistedStorageError } from "./GraphEventStoreClient.js"
import type { EventNotFoundError } from "./GraphEventStoreClient.js"
import { ghostTagOf, isOptionalBacklink } from "./EventRegistry.js"
import type {
	OptionalBacklink,
	OptionalBacklinkKeys,
	RequiredBacklinkKeys,
	SealedEventRegistry,
	UnwrapBacklinkTarget,
} from "./EventRegistry.js"
import { makeGhost } from "./GraphNode.js"
import type { DistributedEventIdBrand, EventIdBrand, LiveEventNode } from "./GraphNode.js"
import type { DateTime } from "effect"

const formatIssue = SchemaIssue.makeFormatterDefault()

// ============================================================================
// Types — the closure a migrate callback may see
// ============================================================================

/** The registry shape `ClosureNode` is computed over (an `events` record). */
export type ClosureEvents = Record<
	string,
	{
		readonly payload: Schema.Top
		readonly backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
	}
>

/** The tag(s) a backlink definition points at. */
type BacklinkTargets<Definition> =
	Definition extends OptionalBacklink<infer Tag>
		? Tag
		: Definition extends readonly (infer Tag)[]
			? Tag
			: Definition

/**
 * An event of the causal past, as `migrate` sees it: its content and a way to
 * follow ITS backlinks further into the past. Nothing else — no store, no
 * descendants, no siblings. Following a backlink is an Effect with no
 * requirements; it fails only with `BacklinkMigrationError`.
 *
 * A union `Tags` gives a discriminated union on `tag` (polymorphic backlinks).
 */
export type ClosureNode<Events extends ClosureEvents, Tags extends keyof Events & string> = {
	[T in Tags]: ClosureNodeSingle<Events, T>
}[Tags]

export interface ClosureNodeSingle<
	Events extends ClosureEvents,
	Tag extends keyof Events & string,
> {
	readonly id: EventIdBrand<Tag>
	readonly tag: Tag
	/** Decoded with the registry's read schema (payload revisions applied). */
	readonly payload: Schema.Schema.Type<Events[Tag]["payload"]>
	readonly occurredAt: DateTime.Utc
	/** Ids of every event in this event's causal past. */
	readonly ancestorClosure: ReadonlyArray<string>
	readonly immediateBacklinkIds: {
		readonly [K in RequiredBacklinkKeys<Events[Tag]["backlinks"]> &
			string]: DistributedEventIdBrand<BacklinkTargets<Events[Tag]["backlinks"][K]> & string>
	} & {
		readonly [K in OptionalBacklinkKeys<Events[Tag]["backlinks"]> & string]: Option.Option<
			DistributedEventIdBrand<UnwrapBacklinkTarget<Events[Tag]["backlinks"][K]> & string>
		>
	}
	readonly backlinks: ClosureBacklinks<Events, Tag>
}

export type ClosureBacklinks<Events extends ClosureEvents, Tag extends keyof Events & string> = {
	readonly [K in RequiredBacklinkKeys<Events[Tag]["backlinks"]> & string]: Effect.Effect<
		ClosureNode<Events, BacklinkTargets<Events[Tag]["backlinks"][K]> & keyof Events & string>,
		BacklinkMigrationError
	>
} & {
	readonly [K in OptionalBacklinkKeys<Events[Tag]["backlinks"]> & string]: Effect.Effect<
		Option.Option<
			ClosureNode<Events, UnwrapBacklinkTarget<Events[Tag]["backlinks"][K]> & keyof Events & string>
		>,
		BacklinkMigrationError
	>
}

/**
 * What `addBacklink` stores on the event definition, in registration order.
 * `migrate` is erased here; `addBacklink` types it.
 */
export interface BacklinkMigrationSpec {
	readonly key: string
	/** The target tag, or the members of a union target. */
	readonly targets: ReadonlyArray<string>
	readonly required: boolean
	readonly migrate: (
		// eslint-disable-next-line @typescript-eslint/no-explicit-any -- erased at storage; typed at the addBacklink call site
		event: any
	) => Effect.Effect<unknown, unknown, never>
}

/** The migrations registered for `tag`, in the order they were added. */
export const backlinkMigrationsOf = (
	registry: SealedEventRegistry,
	tag: string
): ReadonlyArray<BacklinkMigrationSpec> => {
	const definition: unknown = registry.events[tag]
	return Predicate.hasProperty(definition, "backlinkMigrations") &&
		Array.isArray(definition.backlinkMigrations)
		? (definition.backlinkMigrations as ReadonlyArray<BacklinkMigrationSpec>)
		: []
}

/** Does any registered migration of `tag` apply to an event stored with `stored` backlinks? */
export const lacksMigratedKey = (
	registry: SealedEventRegistry,
	tag: string,
	stored: Readonly<Record<string, string>>
): boolean =>
	backlinkMigrationsOf(registry, tag).some((spec) => !Predicate.hasProperty(stored, spec.key))

// ============================================================================
// Migrator
// ============================================================================

/** Migrated keys of one event: key → target id, or none (optional, absent). */
export type MigratedBacklinks = HashMap.HashMap<string, Option.Option<string>>

/**
 * Where a store keeps derived backlinks beyond this process (Postgres: a side
 * table). Optional — the in-memory cache is always used.
 */
export interface MigrationMaterialisation {
	readonly load: (eventId: string) => Effect.Effect<MigratedBacklinks, PersistedStorageError>
	readonly save: (
		eventId: string,
		tag: string,
		migrated: MigratedBacklinks
	) => Effect.Effect<void, PersistedStorageError>
}

export interface BacklinkMigrator {
	/**
	 * The node with every added backlink its stored record lacks filled in
	 * (`immediateBacklinkIds` and ghost `backlinks`). Identity for events that
	 * need nothing — the common case costs one registry lookup.
	 */
	readonly apply: <N extends LiveEventNode<SealedEventRegistry, string>>(
		node: N
	) => Effect.Effect<N, PersistedStorageError>
	/**
	 * The backlinks of events about to be appended as reads will present them:
	 * as written, plus every added backlink a writer omitted, derived the same
	 * way. `pending` is the chain in order; its events may be one another's
	 * ancestors. Nothing is cached or materialised — the events are not stored
	 * yet. Rule checking uses this so a writer omitting an added key cannot
	 * pass a rule its readers would see broken.
	 */
	readonly derivePending: (
		pending: ReadonlyArray<SourceEvent>
	) => Effect.Effect<ReadonlyArray<Readonly<Record<string, string>>>, PersistedStorageError>
}

/** A stored event, as the migrator needs to read it. */
type RawNode = LiveEventNode<SealedEventRegistry, string>

/** What the migrator reads of an event, stored or about to be. */
export interface SourceEvent {
	readonly id: string
	readonly tag: string
	readonly encodedPayload: unknown
	/** Backlinks as written: key → parent id. */
	readonly encodedBacklinks: unknown
	readonly occurredAt: DateTime.Utc
	readonly ancestorClosure: ReadonlyArray<string>
}

type FetchSource = (
	id: string
) => Effect.Effect<SourceEvent, EventNotFoundError | PersistedStorageError>

const asRecord = (value: unknown): Readonly<Record<string, string>> =>
	Predicate.isObject(value) ? (value as Record<string, string>) : {}

const toStorageError = (error: BacklinkMigrationError): PersistedStorageError =>
	new PersistedStorageError({ message: error.message, cause: error })

/** Events whose migrated keys a migrator keeps in memory, unless told otherwise. */
export const DEFAULT_MIGRATION_CACHE_CAPACITY = 10_000

export const makeBacklinkMigrator = (
	registry: SealedEventRegistry,
	options: {
		/**
		 * The stored event, UNmigrated. The migrator follows backlinks with it
		 * and migrates ancestors itself.
		 */
		readonly fetchRaw: (
			id: string
		) => Effect.Effect<RawNode, EventNotFoundError | PersistedStorageError>
		readonly materialisation?: MigrationMaterialisation
		/**
		 * Events whose migrated keys are kept in memory; the least recently
		 * used are dropped past it (and loaded or derived again when read).
		 * Defaults to {@link DEFAULT_MIGRATION_CACHE_CAPACITY}.
		 */
		readonly cacheCapacity?: number
	}
): Effect.Effect<BacklinkMigrator> =>
	Effect.gen(function* () {
		// Read with getOption and filled with set; the lookup is never called.
		const cache = yield* Cache.make<string, MigratedBacklinks>({
			capacity: options.cacheCapacity ?? DEFAULT_MIGRATION_CACHE_CAPACITY,
			lookup: (id) => Effect.die(new Error(`backlink migration cache: no lookup (${id})`)),
		})

		const fail = (node: SourceEvent, key: string, detail: string) =>
			new BacklinkMigrationError({
				eventId: String(node.id),
				tag: node.tag,
				key,
				detail,
			})

		/** Stored backlinks plus every migrated key that resolved to an id. */
		const effectiveRecord = (
			node: SourceEvent,
			migrated: MigratedBacklinks
		): Readonly<Record<string, string>> =>
			HashMap.reduce(migrated, { ...asRecord(node.encodedBacklinks) }, (acc, target, key) =>
				Option.match(target, {
					onNone: () => acc,
					onSome: (id) => ({ ...acc, [key]: id }),
				})
			)

		/**
		 * The resolver over events read with `fetch`. Events in `pending` are not
		 * stored: their derivations are neither loaded, materialised nor cached.
		 */
		const resolverFor = (fetch: FetchSource, pending: HashSet.HashSet<string>) => {
			const fetchAncestor = (
				id: string,
				from: SourceEvent,
				key: string
			): Effect.Effect<SourceEvent, BacklinkMigrationError> =>
				fetch(id).pipe(
					Effect.mapError((e) =>
						fail(
							from,
							key,
							e._tag === "EventNotFoundError"
								? `ancestor ${id} is not held by this store`
								: `reading ancestor ${id} failed: ${e.message ?? e._tag}`
						)
					)
				)

			/**
			 * The closure node of `node`, exposing the definition's backlinks minus
			 * `hidden` (keys not yet derived when the migrate running now was
			 * registered).
			 */
			const closureNode = (
				node: SourceEvent,
				backlinks: Readonly<Record<string, string>>,
				hidden: HashSet.HashSet<string>
			): Effect.Effect<unknown, BacklinkMigrationError> =>
				Effect.gen(function* () {
					const definition = registry.events[node.tag]
					if (definition === undefined) {
						return yield* fail(node, "*", `unknown tag ${node.tag}`)
					}
					const payload = yield* Schema.decodeUnknownEffect(definition.payload)(
						node.encodedPayload,
						{ onExcessProperty: "error" }
					).pipe(
						Effect.mapError((e) =>
							fail(node, "*", `payload does not decode: ${formatIssue(e.issue)}`)
						)
					)
					const keys = Object.keys(definition.backlinks).filter((key) => !HashSet.has(hidden, key))
					const follow = (key: string) => {
						const optional = isOptionalBacklink(definition.backlinks[key])
						const id = Option.fromNullishOr(backlinks[key])
						const parent = (parentId: string) =>
							Effect.suspend(() =>
								fetchAncestor(parentId, node, key).pipe(
									Effect.flatMap((raw) =>
										resolve(raw).pipe(
											Effect.flatMap((migrated) =>
												closureNode(raw, effectiveRecord(raw, migrated), HashSet.empty())
											)
										)
									)
								)
							)
						return optional
							? Option.match(id, {
									onNone: () => Effect.succeed(Option.none()),
									onSome: (parentId) => Effect.map(parent(parentId), Option.some),
								})
							: Option.match(id, {
									onNone: () => Effect.fail(fail(node, key, "required backlink is absent")),
									onSome: parent,
								})
					}
					return {
						id: node.id,
						tag: node.tag,
						payload,
						occurredAt: node.occurredAt,
						ancestorClosure: node.ancestorClosure,
						immediateBacklinkIds: Object.fromEntries(
							keys.map((key) => [
								key,
								isOptionalBacklink(definition.backlinks[key])
									? Option.fromNullishOr(backlinks[key])
									: backlinks[key],
							])
						),
						backlinks: Object.fromEntries(keys.map((key) => [key, follow(key)])),
					}
				})

			/** Run one migration against `node` and check what it returned. */
			const runSpec = (
				node: SourceEvent,
				spec: BacklinkMigrationSpec,
				index: number,
				specs: ReadonlyArray<BacklinkMigrationSpec>,
				soFar: Readonly<Record<string, string>>
			): Effect.Effect<Option.Option<string>, BacklinkMigrationError> =>
				Effect.gen(function* () {
					const hidden = HashSet.fromIterable(specs.slice(index).map((later) => later.key))
					const view = yield* closureNode(node, soFar, hidden)
					const result = yield* spec
						.migrate(view)
						.pipe(
							Effect.mapError((e) =>
								fail(
									node,
									spec.key,
									`migrate failed: ${Predicate.hasProperty(e, "message") ? String(e.message) : String(e)}`
								)
							)
						)
					const target: Option.Option<unknown> = spec.required
						? Option.some(result)
						: Option.isOption(result)
							? result
							: Option.some(result)
					return yield* Option.match(target, {
						onNone: () => Effect.succeed(Option.none<string>()),
						onSome: (id) => validate(node, spec, id),
					})
				})

			/** The derived id must be a closure member of the target tag. */
			const validate = (
				node: SourceEvent,
				spec: BacklinkMigrationSpec,
				id: unknown
			): Effect.Effect<Option.Option<string>, BacklinkMigrationError> =>
				typeof id !== "string"
					? Effect.fail(fail(node, spec.key, `migrate returned ${String(id)}, not an event id`))
					: !node.ancestorClosure.includes(id)
						? Effect.fail(
								fail(
									node,
									spec.key,
									`migrate returned ${id}, which is not in the event's causal past`
								)
							)
						: fetchAncestor(id, node, spec.key).pipe(
								Effect.filterOrFail(
									(target) => spec.targets.includes(target.tag),
									(target) =>
										fail(
											node,
											spec.key,
											`migrate returned a ${target.tag}, expected ${spec.targets.join(" | ")}`
										)
								),
								Effect.as(Option.some(id))
							)

			/** Derive (or recall) every migrated key `node` lacks. */
			const resolve = (
				node: SourceEvent
			): Effect.Effect<MigratedBacklinks, BacklinkMigrationError> =>
				Effect.gen(function* () {
					const specs = backlinkMigrationsOf(registry, node.tag)
					const stored = asRecord(node.encodedBacklinks)
					const missing = specs.filter((spec) => !Predicate.hasProperty(stored, spec.key))
					if (missing.length === 0) return HashMap.empty()

					const id = String(node.id)
					const isStored = !HashSet.has(pending, id)
					const covers = (migrated: MigratedBacklinks) =>
						missing.every((spec) => HashMap.has(migrated, spec.key))

					const cached = yield* Cache.getOption(cache, id)
					if (Option.exists(cached, covers)) {
						return Option.getOrElse(cached, () => HashMap.empty())
					}

					const loaded =
						!isStored || options.materialisation === undefined
							? HashMap.empty<string, Option.Option<string>>()
							: yield* options.materialisation
									.load(id)
									.pipe(
										Effect.mapError((e) =>
											fail(node, "*", `loading migrated backlinks failed: ${e.message ?? e._tag}`)
										)
									)

					// In registration order: each migrate sees the keys derived before it.
					const { migrated, derived } = yield* Effect.reduce(
						specs.map((spec, index) => [spec, index] as const),
						() => ({
							migrated: loaded,
							derived: false,
						}),
						(acc, [spec, index]) =>
							Predicate.hasProperty(stored, spec.key) || HashMap.has(acc.migrated, spec.key)
								? Effect.succeed(acc)
								: runSpec(node, spec, index, specs, effectiveRecord(node, acc.migrated)).pipe(
										Effect.map((target) => ({
											migrated: HashMap.set(acc.migrated, spec.key, target),
											derived: true,
										}))
									)
					)

					if (!isStored) return migrated

					if (derived && options.materialisation !== undefined) {
						yield* options.materialisation
							.save(id, node.tag, migrated)
							.pipe(
								Effect.catch((e) =>
									Effect.logWarning(
										`backlink migration: could not materialise ${node.tag} ${id}; it will be derived again`,
										e
									)
								)
							)
					}
					yield* Cache.set(cache, id, migrated)
					return migrated
				})

			return resolve
		}

		const resolveStored = resolverFor(options.fetchRaw, HashSet.empty())

		const apply = <N extends RawNode>(node: N): Effect.Effect<N, PersistedStorageError> =>
			!lacksMigratedKey(registry, node.tag, asRecord(node.encodedBacklinks))
				? Effect.succeed(node)
				: resolveStored(node).pipe(
						Effect.map((migrated) => withMigratedBacklinks(registry, node, migrated)),
						Effect.mapError(toStorageError),
						Effect.withSpan("graph_eventstore.backlink_migration", {
							attributes: {
								"event.id": String(node.id),
								"event.tag": node.tag,
							},
						})
					)

		const derivePending = (
			pending: ReadonlyArray<SourceEvent>
		): Effect.Effect<ReadonlyArray<Readonly<Record<string, string>>>, PersistedStorageError> => {
			const byId = HashMap.fromIterable(pending.map((event) => [event.id, event] as const))
			const resolve = resolverFor(
				(id) =>
					Option.match(HashMap.get(byId, id), {
						onSome: (event) => Effect.succeed(event),
						onNone: () => options.fetchRaw(id),
					}),
				HashSet.fromIterable(HashMap.keys(byId))
			)
			return Effect.forEach(pending, (event) =>
				!lacksMigratedKey(registry, event.tag, asRecord(event.encodedBacklinks))
					? Effect.succeed(asRecord(event.encodedBacklinks))
					: resolve(event).pipe(Effect.map((migrated) => effectiveRecord(event, migrated)))
			).pipe(Effect.mapError(toStorageError))
		}

		return { apply, derivePending }
	})

/**
 * Present migrated keys on a node: `immediateBacklinkIds` (Option-wrapped for
 * optional backlinks) and the ghost `backlinks`. `encodedBacklinks` and
 * `ancestorClosure` are untouched — the stored event is what it was.
 */
export const withMigratedBacklinks = <N extends RawNode>(
	registry: SealedEventRegistry,
	node: N,
	migrated: MigratedBacklinks
): N => {
	const definition = registry.events[node.tag]
	const entries = [...HashMap.entries(migrated)]
	const idEntries = entries.map(([key, target]) => [
		key,
		isOptionalBacklink(definition.backlinks[key]) ? target : Option.getOrUndefined(target),
	])
	const ghostEntries = entries.map(([key, target]) => {
		const targetTag = ghostTagOf(definition.backlinks[key])
		const ghost = (id: string) =>
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- ghost tag/id are runtime-dispatched
			makeGhost(registry, targetTag as any, id as any)
		return [
			key,
			isOptionalBacklink(definition.backlinks[key])
				? Effect.succeed(Option.map(target, ghost))
				: Option.match(target, {
						onNone: () => undefined,
						onSome: ghost,
					}),
		]
	})
	return {
		...node,
		immediateBacklinkIds: {
			...(node.immediateBacklinkIds as object),
			...Object.fromEntries(idEntries),
		},
		backlinks: {
			...(node.backlinks as object),
			...Object.fromEntries(ghostEntries),
		},
	}
}
