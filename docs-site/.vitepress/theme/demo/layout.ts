// Layouts of the DAG's views, from the story's events (`examples/company/src/Story.ts`). Pure functions: the
// components only place what these return.
import type { DagEvent } from "../../../../examples/company/src/Story.ts"

/** Graph (2A): each event's layer is its longest path from a root; within a layer, ordered to cut crossings. */
export const layers = (events: ReadonlyArray<DagEvent>): ReadonlyArray<ReadonlyArray<DagEvent>> => {
	const byId = new Map(events.map((e) => [e.id, e]))
	const depth = new Map<string, number>()
	const depthOf = (e: DagEvent): number => {
		const known = depth.get(e.id)
		if (known !== undefined) return known
		const parents = e.parents.flatMap((p) => (byId.has(p.id) ? [byId.get(p.id)!] : []))
		const d = parents.length === 0 ? 0 : 1 + Math.max(...parents.map(depthOf))
		depth.set(e.id, d)
		return d
	}
	const rows: Array<Array<DagEvent>> = []
	for (const e of events) (rows[depthOf(e)] ??= []).push(e)
	// Barycentre ordering: a layer follows the mean position of its parents in the layers above.
	const x = new Map<string, number>()
	return rows.map((row, r) => {
		const ordered =
			r === 0
				? row
				: [...row].sort((a, b) => {
						const mean = (e: DagEvent) => {
							const xs = e.parents.flatMap((p) => (x.has(p.id) ? [x.get(p.id)!] : []))
							return xs.length === 0 ? 0 : xs.reduce((s, v) => s + v, 0) / xs.length
						}
						return mean(a) - mean(b) || a.position - b.position
					})
		ordered.forEach((e, i) => x.set(e.id, (i + 0.5) / ordered.length))
		return ordered
	})
}

/** The root an event belongs to for the lanes and the nesting: follow the first backlink up. */
export const rootOf = (e: DagEvent, byId: ReadonlyMap<string, DagEvent>): DagEvent => {
	let current = e
	for (;;) {
		const parent = current.parents[0] && byId.get(current.parents[0].id)
		if (parent === undefined) return current
		current = parent
	}
}

/** Lineage lanes (2B): one lane per root, its events by store position. */
export const lanes = (events: ReadonlyArray<DagEvent>) => {
	const byId = new Map(events.map((e) => [e.id, e]))
	const roots = events.filter((e) => e.parents.length === 0)
	return roots.map((root) => ({ root, events: events.filter((e) => rootOf(e, byId).id === root.id) }))
}

/** Nested (2C): each root's descendants under it, by first backlink; other backlinks are links. */
export interface Nested {
	readonly event: DagEvent
	readonly depth: number
	readonly links: ReadonlyArray<{ readonly role: string; readonly id: string }>
}

export const nested = (events: ReadonlyArray<DagEvent>) => {
	const children = new Map<string, Array<DagEvent>>()
	for (const e of events) if (e.parents[0]) (children.get(e.parents[0].id) ?? children.set(e.parents[0].id, []).get(e.parents[0].id)!).push(e)
	const walk = (e: DagEvent, depth: number): Array<Nested> => [
		{ event: e, depth, links: e.parents.slice(1) },
		...(children.get(e.id) ?? []).flatMap((c) => walk(c, depth + 1)),
	]
	return events.filter((e) => e.parents.length === 0).map((root) => ({ root, rows: walk(root, 0) }))
}

/** The ancestors and descendants of an event, itself included: what a tap on a node highlights. */
export const lineageOf = (id: string, events: ReadonlyArray<DagEvent>): ReadonlySet<string> => {
	const byId = new Map(events.map((e) => [e.id, e]))
	const out = new Set<string>([id])
	const up = (e: DagEvent | undefined) =>
		e?.parents.forEach((p) => {
			if (!out.has(p.id)) {
				out.add(p.id)
				up(byId.get(p.id))
			}
		})
	up(byId.get(id))
	let grew = true
	const down = new Set<string>([id])
	while (grew) {
		grew = false
		for (const e of events)
			if (!down.has(e.id) && e.parents.some((p) => down.has(p.id))) {
				down.add(e.id)
				grew = true
			}
	}
	for (const d of down) out.add(d)
	return out
}

/** `PKG-20261212-0041` → `PKG-0041`. */
export const shortRef = (label: string) => label.replace(/^PKG-\d{8}-/, "PKG-")
