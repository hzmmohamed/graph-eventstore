/**
 * Bounding a `getPendingChains` selection.
 *
 * The push worker ships one batch per cycle, and a backlog on a working device
 * is thousands of events — mostly GPS fixes, each its own chain. A store that
 * materialised every pending chain to hand back the first ten did work
 * proportional to the backlog on every cycle, on the JS thread, and the app
 * stuttered for as long as the drain lasted. These options let a store stop
 * once the batch is full, before reading anything it would throw away.
 */
import { DateTime, Effect } from "effect"

import { makeUuid7s } from "./Uuid7.js"

import type { EventChain, PersistedEvent } from "./EventChain.js"

/** A chain's event-time span, epoch ms. */
export interface ChainBounds {
	readonly first: number
	readonly last: number
}

export interface PendingChainsOptions {
	/**
	 * Admit a chain by its event-time span. Applied BEFORE the budget, so a
	 * window never comes back empty just because out-of-window chains filled
	 * the batch first.
	 */
	readonly admit?: (bounds: ChainBounds) => boolean
	/** Stop after this many chains. */
	readonly maxChains?: number
	/**
	 * Stop before a chain that would take the batch past this many events.
	 * The first chain is always taken whatever its size — a chain is the
	 * unit of submission and cannot be split, so refusing it would stall
	 * the queue behind it forever.
	 */
	readonly maxEvents?: number
}

/**
 * Take chains in order until the budget is spent.
 *
 * Shared by every store so the budget means the same thing everywhere; the KV
 * store applies the same rule to index entries before materialising, the
 * others apply it to chains they have already built.
 */
export const takeWithinBudget = <A>(
	items: Iterable<A>,
	size: (item: A) => number,
	options: PendingChainsOptions | undefined
): A[] => {
	const maxChains = options?.maxChains ?? Number.POSITIVE_INFINITY
	const maxEvents = options?.maxEvents ?? Number.POSITIVE_INFINITY
	const taken: A[] = []
	let events = 0
	for (const item of items) {
		if (taken.length >= maxChains) break
		const n = size(item)
		if (taken.length > 0 && events + n > maxEvents) break
		taken.push(item)
		events += n
	}
	return taken
}

/** A fold rather than `Math.min(...)`: one chain can be the whole backlog. */
const eventBounds = (events: ReadonlyArray<PersistedEvent>): ChainBounds =>
	events.reduce(
		(b, e) => {
			const t = DateTime.toEpochMillis(e.occurredAt)
			return { first: Math.min(b.first, t), last: Math.max(b.last, t) }
		},
		{ first: Number.POSITIVE_INFINITY, last: Number.NEGATIVE_INFINITY }
	)

/** A chain's event-time span. */
export const chainBounds = (chain: EventChain): ChainBounds => eventBounds(chain.events)

/** Post-hoc selection, for stores that build every chain anyway. */
export const selectPendingChains = (
	chains: ReadonlyArray<EventChain>,
	options: PendingChainsOptions | undefined
): ReadonlyArray<EventChain> => {
	if (options === undefined) return chains
	const admit = options.admit
	const admitted = admit === undefined ? chains : chains.filter((c) => admit(chainBounds(c)))
	return takeWithinBudget(admitted, (c) => c.events.length, options)
}

/** What decides whether a stored event is still to be sent. */
export interface PendingMeta {
	/** Received from a remote: never sent back. */
	readonly isReplicated: boolean
	/** Already acknowledged by the remote. */
	readonly isSynced: boolean
	readonly tag: string
}

/**
 * The one pending predicate: an event is pending when this store authored it,
 * the remote has not acknowledged it, and its tag is not local-only (see
 * `LocalOnlyOptions`). SQLite's SQL `WHERE` clauses spell the same rule.
 */
export const isPending = (meta: PendingMeta, localOnly: ReadonlySet<string>): boolean =>
	!meta.isReplicated && !meta.isSynced && !localOnly.has(meta.tag)

export interface BuildPendingChainsOptions extends PendingChainsOptions {
	/** Stamped on every chain built. */
	readonly deviceId: string
	/**
	 * What the window and the budget count.
	 *
	 * - `"chain"` (default): the chains, once built (`selectPendingChains`).
	 * - `"component"`: the causal components of the rows (rows linked by a
	 *   backlink between two pending rows, transitively), before any chain is
	 *   built; the chains are then built from the admitted rows only. This is
	 *   the key-value store's bounded selection, kept for its 0.2 rebuild: a
	 *   store whose rows are cheap to group but costly to materialise can
	 *   stop before reading what it would throw away.
	 */
	readonly budgetBy?: "chain" | "component"
}

/** A row's pending parents, in backlink order. */
const pendingParents = (event: PersistedEvent, pendingIds: ReadonlySet<string>): string[] =>
	Object.values(event.backlinks as Record<string, string>).filter((id) => pendingIds.has(id))

/** Causal components of `rows`, each in row order, ordered by their first row. */
const pendingComponents = (rows: ReadonlyArray<PersistedEvent>): PersistedEvent[][] => {
	const parent = new Map<string, string>(rows.map((e) => [e.id, e.id]))
	const find = (id: string): string => {
		let root = id
		for (;;) {
			const next = parent.get(root)
			if (next === undefined || next === root) break
			root = next
		}
		// Path compression: later finds on this branch are one hop.
		let node = id
		while (node !== root) {
			const next = parent.get(node)
			if (next === undefined) break
			parent.set(node, root)
			node = next
		}
		return root
	}
	for (const row of rows) {
		for (const parentId of Object.values(row.backlinks as Record<string, string>)) {
			if (!parent.has(parentId)) continue
			const a = find(row.id)
			const b = find(parentId)
			if (a !== b) parent.set(a, b)
		}
	}
	const components = new Map<string, PersistedEvent[]>()
	for (const row of rows) {
		const root = find(row.id)
		const members = components.get(root)
		if (members === undefined) components.set(root, [row])
		else members.push(row)
	}
	return [...components.values()]
}

/** The rows of the components the window admits and the budget takes, in row order. */
const selectByComponent = (
	rows: ReadonlyArray<PersistedEvent>,
	options: PendingChainsOptions
): ReadonlyArray<PersistedEvent> => {
	const admit = options.admit
	const admitted = pendingComponents(rows).filter(
		(members) => admit === undefined || admit(eventBounds(members))
	)
	const kept = new Set(takeWithinBudget(admitted, (m) => m.length, options).flat())
	return rows.filter((row) => kept.has(row))
}

/**
 * Group pending events into ready-to-send chains: the one pending-chain
 * builder of every store.
 *
 * `rows` are the pending events in queue order (sequence order). A root is a
 * row none of whose parents is pending; from each root, in row order, the
 * rows reachable forward through pending children not yet taken form one
 * chain, ordered parents first (Kahn's algorithm, ties in discovery order).
 * Every chain gets a fresh id, `createdAt` now and `options.deviceId`; then
 * the window and the budget apply (`budgetBy`).
 */
export const buildPendingChains = (
	rows: ReadonlyArray<PersistedEvent>,
	options: BuildPendingChainsOptions
): Effect.Effect<ReadonlyArray<EventChain>> =>
	Effect.gen(function* () {
		const byComponent = options.budgetBy === "component"
		const selected = byComponent ? selectByComponent(rows, options) : rows
		if (selected.length === 0) return []

		const pendingIds = new Set<string>(selected.map((e) => e.id))
		const eventsById = new Map<string, PersistedEvent>(selected.map((e) => [e.id, e]))
		const childrenOf = new Map<string, string[]>()

		// Parent → child adjacency among pending rows.
		for (const event of selected) {
			for (const parentId of pendingParents(event, pendingIds)) {
				const children = childrenOf.get(parentId) ?? []
				children.push(event.id)
				childrenOf.set(parentId, children)
			}
		}

		// Roots: rows whose parents are all outside the pending set.
		const roots: string[] = selected
			.filter((event) => pendingParents(event, pendingIds).length === 0)
			.map((event) => event.id)

		const visited = new Set<string>()
		const groups: PersistedEvent[][] = []

		for (const rootId of roots) {
			if (visited.has(rootId)) continue

			// Forward BFS from the root over children not yet taken.
			const componentIds: string[] = []
			const queue = [rootId]
			while (queue.length > 0) {
				const current = queue.shift()
				if (current === undefined) break
				if (visited.has(current)) continue
				visited.add(current)
				componentIds.push(current)
				for (const childId of childrenOf.get(current) ?? []) {
					if (!visited.has(childId)) queue.push(childId)
				}
			}

			// Topological sort within the chain (Kahn's algorithm).
			const inDegree = new Map<string, number>()
			const componentSet = new Set(componentIds)
			for (const id of componentIds) inDegree.set(id, 0)
			for (const id of componentIds) {
				for (const childId of childrenOf.get(id) ?? []) {
					if (componentSet.has(childId)) {
						inDegree.set(childId, (inDegree.get(childId) ?? 0) + 1)
					}
				}
			}

			const sorted: PersistedEvent[] = []
			const topoQueue = componentIds.filter((id) => inDegree.get(id) === 0)
			while (topoQueue.length > 0) {
				const id = topoQueue.shift()
				if (id === undefined) break
				const event = eventsById.get(id)
				if (event === undefined) continue
				sorted.push(event)
				for (const childId of childrenOf.get(id) ?? []) {
					if (!componentSet.has(childId)) continue
					const deg = (inDegree.get(childId) ?? 1) - 1
					inDegree.set(childId, deg)
					if (deg === 0) topoQueue.push(childId)
				}
			}

			if (sorted.length > 0) groups.push(sorted)
		}

		const now = yield* DateTime.now
		const ids = yield* makeUuid7s(groups.length)
		const chains = groups.map(
			(events, i) =>
				({ chainId: ids[i], events, createdAt: now, deviceId: options.deviceId }) as EventChain
		)
		return byComponent ? chains : selectPendingChains(chains, options)
	})
