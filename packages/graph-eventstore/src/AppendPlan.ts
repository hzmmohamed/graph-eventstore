/**
 * One append plan shared by the three stores (T18).
 *
 * Every store's `append` used to repeat the same nine steps. They live here
 * once, in order:
 *
 * 1. refuse deprecated tags (`ensureEmittable`);
 * 2. encode, resolve and hash the chain (`resolveChain`);
 * 3. the store's conflict check, which needs the chain's ids (the store's own);
 * 4. read the external parents in one call (the store's `parents`);
 * 5. refuse a missing parent where the store does (`missingParents`);
 * 6. derive each event's ancestor closure and `backlink_paths` in one pass;
 * 7. check every backlink's target tag (`enforceBacklinkTags`, over the parents in hand);
 * 8. derive the backlinks pending migrations add (`derivePending`);
 * 9. check commutativity (`enforceCommutativity`).
 *
 * The plan returns `{ events, namedIds }`; each store keeps its transaction,
 * its conflict check, its write and its notification.
 */
import { Effect } from "effect"

import { backlinkPathEntry, enforceBacklinkTags, enforceCommutativity, ensureEmittable } from "./AppendChecks.js"
import { resolveChain } from "./ChainResolution.js"
import { ChainExecutionError } from "./DraftEventChain.js"
import { EventNotFoundError } from "./GraphEventStoreClient.js"

import type { DateTime } from "effect"
import type { CommutativityNode, CommutativityReader } from "./AppendChecks.js"
import type { SourceEvent } from "./BacklinkMigration.js"
import type { DraftChain, ResolvedEvent } from "./ChainResolution.js"
import type {
	CommutativityViolationError,
	DeprecatedEventEmitted,
	InvalidBacklinkTag,
} from "./GraphEventStoreClient.js"
import type { SealedEventRegistry } from "./EventRegistry.js"

/** What the plan reads of a stored parent. */
export interface StoredParent {
	readonly tag: string
	/** Its ancestor closure (`flat_ids`). */
	readonly flatIds: ReadonlyArray<string>
	/** Its materialised `backlink_paths`; `{}` or absent where the store keeps none. */
	readonly backlinkPaths?: Readonly<Record<string, unknown>>
}

/** One event of the plan: resolved, with its closure and paths. */
export interface PlannedEvent extends ResolvedEvent {
	/** Ids of every event in its causal past (`flat_ids`). */
	readonly ancestorClosure: ReadonlyArray<string>
	/** Its `backlink_paths`; `{}` when the store materialises none. */
	readonly backlinkPaths: Readonly<Record<string, unknown>>
}

export interface AppendPlan {
	readonly events: ReadonlyArray<PlannedEvent>
	readonly namedIds: Readonly<Record<string, string>>
}

export interface AppendPlanOptions<EC, EP, EM, ER> {
	/** `occurredAt` of a node that gives none. */
	readonly now: DateTime.Utc
	/** The store's conflict check, run once the ids are known and before the parents are read. */
	readonly checkConflicts?: ((ids: ReadonlyArray<string>) => Effect.Effect<void, EC>) | undefined
	/** Reads the stored events among `ids` (never empty); an id it does not return is not stored. */
	readonly parents: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, StoredParent>, EP>
	/**
	 * `"refuse"` fails on an external parent that is not stored (SQLite today);
	 * `"accept"` gives it an empty closure (memory and Postgres today). PR38
	 * makes every store refuse, with `MissingCausalParent`.
	 */
	readonly missingParents: "accept" | "refuse"
	/** Whether the store materialises `backlink_paths` (SQLite does not). */
	readonly backlinkPaths: boolean
	/** The store's `BacklinkMigrator.derivePending`. */
	readonly derivePending: (
		pending: ReadonlyArray<SourceEvent>
	) => Effect.Effect<ReadonlyArray<Readonly<Record<string, string>>>, EM>
	/** How commutativity rules read stored events. */
	readonly commutativity: CommutativityReader<ER>
}

/** The message SQLite has refused a missing parent with since before T18. */
const missingParentsError = (
	missing: ReadonlyArray<string>,
	events: ReadonlyArray<ResolvedEvent>
): ChainExecutionError => {
	const details = missing.map((parentId) => {
		const referencing = events.find((e) => Object.values(e.backlinks).includes(parentId))
		const backlinkKey = referencing
			? Object.entries(referencing.backlinks).find(([, v]) => v === parentId)?.[0]
			: undefined
		return `${parentId} (referenced by ${referencing?.name ?? referencing?.tag ?? "unknown"}.${backlinkKey ?? "?"})`
	})
	return new ChainExecutionError({
		refName: missing[0],
		message:
			`Missing external backlink target(s) in local store: ${details.join(", ")}. ` +
			`Use store.replicateFromRemote() to fetch these events before appending.`,
	})
}

/**
 * Ancestor closures and `backlink_paths` of `events`, in one pass in chain
 * order. An in-chain parent is found by its first position (a chain may repeat
 * an event); one at or after the child contributes nothing, as before T18.
 */
const closuresAndPaths = (
	registry: SealedEventRegistry,
	events: ReadonlyArray<ResolvedEvent>,
	external: ReadonlyMap<string, StoredParent>,
	materialisePaths: boolean
): ReadonlyArray<PlannedEvent> => {
	const firstIndex = new Map<string, number>()
	events.forEach((event, i) => {
		if (!firstIndex.has(event.id)) firstIndex.set(event.id, i)
	})
	const planned: Array<PlannedEvent> = []
	for (let i = 0; i < events.length; i++) {
		const event = events[i]
		const parentIds = Object.values(event.backlinks)
		const closure = new Set<string>(parentIds)
		for (const parentId of parentIds) {
			const parentIndex = firstIndex.get(parentId)
			const parentClosure =
				parentIndex === undefined
					? (external.get(parentId)?.flatIds ?? [])
					: parentIndex < i
						? planned[parentIndex].ancestorClosure
						: []
			for (const id of parentClosure) closure.add(id)
		}

		const backlinkPaths: Record<string, unknown> = {}
		if (materialisePaths) {
			for (const [key, parentId] of Object.entries(event.backlinks)) {
				const parentIndex = firstIndex.get(parentId)
				const parent = parentIndex === undefined ? external.get(parentId) : undefined
				backlinkPaths[key] = backlinkPathEntry(
					registry.events[event.tag]?.backlinks[key],
					parentId,
					parentIndex === undefined ? (parent?.tag ?? "") : events[parentIndex].tag,
					parentIndex === undefined
						? (parent?.backlinkPaths ?? {})
						: parentIndex < i
							? planned[parentIndex].backlinkPaths
							: {}
				)
			}
		}

		planned.push({ ...event, ancestorClosure: Array.from(closure), backlinkPaths })
	}
	return planned
}

/**
 * Plans the append of `chain`: everything but the store's transaction,
 * conflict check, write and notification. See the module comment for the steps.
 */
export const planAppend = <EC, EP, EM, ER extends { readonly _tag: string }>(
	registry: SealedEventRegistry,
	chain: DraftChain,
	options: AppendPlanOptions<EC, EP, EM, ER>
): Effect.Effect<
	AppendPlan,
	| DeprecatedEventEmitted
	| ChainExecutionError
	| InvalidBacklinkTag
	| CommutativityViolationError
	| EC
	| EP
	| EM
	| ER
> =>
	Effect.gen(function* () {
		yield* ensureEmittable(
			registry,
			chain.nodes.map((n) => n.tag)
		)
		const { events, namedIds } = yield* resolveChain(registry, chain, options.now)
		const ids = events.map((e) => e.id)

		if (options.checkConflicts !== undefined) yield* options.checkConflicts(ids)

		const inChain = new Set(ids)
		const externalIds = [
			...new Set(events.flatMap((e) => Object.values(e.backlinks).filter((id) => !inChain.has(id)))),
		]
		const external: ReadonlyMap<string, StoredParent> =
			externalIds.length === 0 ? new Map() : yield* options.parents(externalIds)

		if (options.missingParents === "refuse") {
			const missing = externalIds.filter((id) => !external.has(id))
			if (missing.length > 0) return yield* missingParentsError(missing, events)
		}

		const planned = closuresAndPaths(registry, events, external, options.backlinkPaths)

		// A real id of the wrong tag (2026-11-08 incident), checked against the
		// tags already in hand: in-chain from the chain, external from the one
		// parents read. An external parent not stored is skipped, not failed.
		const asNode = (event: PlannedEvent): CommutativityNode => ({
			id: event.id,
			tag: event.tag,
			backlinks: event.backlinks,
			backlinkPaths: event.backlinkPaths,
			ancestorClosure: event.ancestorClosure,
		})
		yield* enforceBacklinkTags(registry, planned.map(asNode), {
			node: (id) => {
				const parent = external.get(id)
				return parent === undefined
					? Effect.fail(new EventNotFoundError({ id }))
					: Effect.succeed({
							id,
							tag: parent.tag,
							backlinks: {},
							backlinkPaths: parent.backlinkPaths ?? {},
							ancestorClosure: parent.flatIds,
						})
			},
			withTag: () => Effect.succeed([]),
		}).pipe(
			// `enforceBacklinkTags` skips a target its reader does not find.
			Effect.catchTag("EventNotFoundError", (e) => Effect.die(e))
		)

		// Rules see the backlinks reads will present: an added key the writer
		// omitted is derived first.
		const effectiveBacklinks = yield* options.derivePending(
			planned.map((event) => ({
				id: event.id,
				tag: event.tag,
				encodedPayload: event.encodedPayload,
				encodedBacklinks: event.backlinks,
				occurredAt: event.occurredAt,
				ancestorClosure: event.ancestorClosure,
			}))
		)
		yield* enforceCommutativity(
			registry,
			planned.map((event, i) => ({ ...asNode(event), backlinks: effectiveBacklinks[i] })),
			options.commutativity
		)

		return { events: planned, namedIds }
	})
