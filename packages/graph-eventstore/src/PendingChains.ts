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
import { DateTime } from "effect"
import type { EventChain } from "./EventChain.js"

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
export const chainBounds = (chain: EventChain): ChainBounds =>
	chain.events.reduce(
		(b, e) => {
			const t = DateTime.toEpochMillis(e.occurredAt)
			return { first: Math.min(b.first, t), last: Math.max(b.last, t) }
		},
		{ first: Number.POSITIVE_INFINITY, last: Number.NEGATIVE_INFINITY }
	)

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
