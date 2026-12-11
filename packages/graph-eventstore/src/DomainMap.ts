/**
 * The domain map: a registry's domains and the backlinks between them
 * (`docs/architecture/composable-registries.md` §6, R01).
 *
 * Imported as a namespace: `DomainMap.domainMap(registry)`, then
 * `DomainMap.toMermaid(map)`, `DomainMap.toDot(map)` or
 * `DomainMap.toMarkdown(map)`.
 *
 * A domain is the optional `domain` label of `.add`. It is documentation:
 * this module and `EventRegistry.ts` are the only files that read it (rule
 * 9.2.2, tested), and nothing at run time branches on it.
 *
 * Only backlinks are mapped. What a command *reads* (its filters) needs
 * `Footprint` probing and is a later edge kind.
 */
import { backlinkTargets, type SealedEventRegistry } from "./EventRegistry.js"

/** One backlink key of a tag, with the tags it may point at (several for a union). */
export interface DomainBacklink {
	readonly key: string
	readonly targets: ReadonlyArray<string>
}

/** A registered tag, the domain it is labelled with, and its backlinks. */
export interface DomainTag {
	readonly tag: string
	readonly domainName: string
	readonly backlinks: ReadonlyArray<DomainBacklink>
}

/**
 * A backlink that crosses two domains: `tag` (in `fromDomain`) links `target`
 * (in `toDomain`) under `key`. A union backlink whose members sit in several
 * other domains gives one link per member.
 */
export interface DomainLink {
	readonly fromDomain: string
	readonly tag: string
	readonly key: string
	readonly toDomain: string
	readonly target: string
}

/** One domain: its tags, the foreign tags it links (imports) and its tags linked from outside (surface). */
export interface DomainNode {
	readonly name: string
	readonly tags: ReadonlyArray<string>
	readonly imports: ReadonlyArray<string>
	readonly surface: ReadonlyArray<string>
}

/** Every link from one domain to another: `from` depends on `to`. */
export interface DomainEdge {
	readonly from: string
	readonly to: string
	readonly count: number
	readonly links: ReadonlyArray<DomainLink>
}

/**
 * A strongly connected set of domains (two or more), and the edges whose
 * links would have to move to make it acyclic.
 */
export interface DomainCycle {
	readonly domains: ReadonlyArray<string>
	/** Chosen by the heuristic of `domainMap`; not guaranteed minimal. */
	readonly breakBy: ReadonlyArray<DomainEdge>
}

/** A command and the domains of the tags it emits. */
export interface CommandDomains {
	readonly command: string
	readonly emits: ReadonlyArray<string>
	readonly domains: ReadonlyArray<string>
}

/** A registry's domains and the links between them. Every list is sorted. */
export interface DomainMap {
	readonly domains: ReadonlyArray<DomainNode>
	readonly tags: ReadonlyArray<DomainTag>
	readonly links: ReadonlyArray<DomainLink>
	readonly edges: ReadonlyArray<DomainEdge>
	readonly cycles: ReadonlyArray<DomainCycle>
	readonly commands: ReadonlyArray<CommandDomains>
}

export interface DomainMapOptions {
	/** A command registry (or anything with `commands` by name, each with `emits`). */
	readonly commands?: {
		readonly commands: Readonly<Record<string, { readonly emits: ReadonlyArray<string> }>>
	}
	/** The domain of tags with no `domain` label. Default `"(none)"`. */
	readonly unassigned?: string
}

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const sorted = (values: Iterable<string>): ReadonlyArray<string> => [...new Set(values)].sort(byString)
const linkOrder = (a: DomainLink, b: DomainLink) =>
	byString(a.fromDomain, b.fromDomain) ||
	byString(a.toDomain, b.toDomain) ||
	byString(a.tag, b.tag) ||
	byString(a.key, b.key) ||
	byString(a.target, b.target)

/**
 * Tarjan's strongly connected components over `edges` restricted to `nodes`.
 * Returns only the components that hold a cycle (two or more nodes: edges never
 * join a domain to itself), each sorted, in sorted order.
 */
const cyclicComponents = (
	nodes: ReadonlyArray<string>,
	edges: ReadonlyArray<{ readonly from: string; readonly to: string }>
): ReadonlyArray<ReadonlyArray<string>> => {
	const next = new Map<string, Array<string>>(nodes.map((n) => [n, []]))
	for (const edge of edges) next.get(edge.from)?.push(edge.to)
	let counter = 0
	const index = new Map<string, number>()
	const low = new Map<string, number>()
	const stack: Array<string> = []
	const onStack = new Set<string>()
	const components: Array<ReadonlyArray<string>> = []
	const visit = (node: string): void => {
		index.set(node, counter)
		low.set(node, counter)
		counter++
		stack.push(node)
		onStack.add(node)
		for (const to of next.get(node) ?? []) {
			if (!index.has(to)) {
				visit(to)
				low.set(node, Math.min(low.get(node)!, low.get(to)!))
			} else if (onStack.has(to)) {
				low.set(node, Math.min(low.get(node)!, index.get(to)!))
			}
		}
		if (low.get(node) === index.get(node)) {
			const component: Array<string> = []
			let member: string
			do {
				member = stack.pop()!
				onStack.delete(member)
				component.push(member)
			} while (member !== node)
			if (component.length > 1) components.push(sorted(component))
		}
	}
	for (const node of nodes) if (!index.has(node)) visit(node)
	return components.sort((a, b) => byString(a.join("\0"), b.join("\0")))
}

/** The cyclic components of a set of domain edges (used by the lint as well). */
export const cyclesOf = (
	edges: ReadonlyArray<{ readonly from: string; readonly to: string }>
): ReadonlyArray<ReadonlyArray<string>> =>
	cyclicComponents(
		sorted(edges.flatMap((e) => [e.from, e.to])),
		edges
	)

/**
 * The edges to cut to make one component acyclic. Heuristic (minimum
 * feedback arc set is NP-hard): while the component's remaining edges hold a
 * cycle, drop the edge with the fewest links among those inside a cyclic
 * component (ties broken by `from`, then `to`), and repeat.
 */
const breakCycle = (
	domains: ReadonlyArray<string>,
	edges: ReadonlyArray<DomainEdge>
): ReadonlyArray<DomainEdge> => {
	const inside = new Set(domains)
	let remaining = edges.filter((e) => inside.has(e.from) && inside.has(e.to))
	const cut: Array<DomainEdge> = []
	for (;;) {
		const components = cyclicComponents(domains, remaining)
		if (components.length === 0) break
		const sameComponent = (e: DomainEdge) =>
			components.some((c) => c.includes(e.from) && c.includes(e.to))
		const candidate = remaining
			.filter(sameComponent)
			.sort((a, b) => a.count - b.count || byString(a.from, b.from) || byString(a.to, b.to))[0]!
		cut.push(candidate)
		remaining = remaining.filter((e) => e !== candidate)
	}
	return cut.sort((a, b) => byString(a.from, b.from) || byString(a.to, b.to))
}

/**
 * The domain map of a registry: per domain its tags, imports and surface; the
 * links and edges between domains with their counts; the cycles among domains
 * with the edges whose links would have to move to break each (see
 * `breakCycle`'s heuristic); and, given `options.commands`, the domains each
 * command emits into.
 */
export const domainMap = (registry: SealedEventRegistry, options: DomainMapOptions = {}): DomainMap => {
	const unassigned = options.unassigned ?? "(none)"
	const domainOf = new Map<string, string>()
	const tags: Array<DomainTag> = []
	for (const [tag, definition] of Object.entries(registry.events)) {
		const label = definition.domain
		domainOf.set(tag, label === undefined || label === "" ? unassigned : label)
	}
	for (const [tag, definition] of Object.entries(registry.events)) {
		tags.push({
			tag,
			domainName: domainOf.get(tag)!,
			backlinks: Object.entries(definition.backlinks)
				.map(([key, backlink]) => ({ key, targets: sorted(backlinkTargets(backlink)) }))
				.sort((a, b) => byString(a.key, b.key)),
		})
	}
	tags.sort((a, b) => byString(a.tag, b.tag))

	const links: Array<DomainLink> = []
	for (const { tag, domainName, backlinks } of tags) {
		for (const { key, targets } of backlinks) {
			for (const target of targets) {
				const toDomain = domainOf.get(target)
				if (toDomain === undefined || toDomain === domainName) continue
				links.push({ fromDomain: domainName, tag, key, toDomain, target })
			}
		}
	}
	links.sort(linkOrder)

	const edgeLinks = new Map<string, Array<DomainLink>>()
	for (const link of links) {
		const id = `${link.fromDomain}\0${link.toDomain}`
		const list = edgeLinks.get(id) ?? []
		list.push(link)
		edgeLinks.set(id, list)
	}
	const edges: ReadonlyArray<DomainEdge> = [...edgeLinks.values()].map((list) => ({
		from: list[0]!.fromDomain,
		to: list[0]!.toDomain,
		count: list.length,
		links: list,
	}))

	const names = sorted(domainOf.values())
	const domains: ReadonlyArray<DomainNode> = names.map((name) => ({
		name,
		tags: tags.filter((t) => t.domainName === name).map((t) => t.tag),
		imports: sorted(links.filter((l) => l.fromDomain === name).map((l) => l.target)),
		surface: sorted(links.filter((l) => l.toDomain === name).map((l) => l.target)),
	}))

	const cycles: ReadonlyArray<DomainCycle> = cyclicComponents(names, edges).map((component) => ({
		domains: component,
		breakBy: breakCycle(component, edges),
	}))

	const commands: ReadonlyArray<CommandDomains> = Object.entries(options.commands?.commands ?? {})
		.map(([command, definition]) => ({
			command,
			emits: sorted(definition.emits),
			domains: sorted(definition.emits.map((tag) => domainOf.get(tag) ?? unassigned)),
		}))
		.sort((a, b) => byString(a.command, b.command))

	return { domains, tags, links, edges, cycles, commands }
}

// ============================================================================
// Renderers
// ============================================================================

const mermaidLabel = (text: string) => text.replaceAll('"', "#quot;")

/**
 * A Mermaid flowchart: one node per domain, one arrow per edge labelled with
 * its link count. Edges that a cycle's `breakBy` names are dotted.
 */
export const toMermaid = (map: DomainMap): string => {
	const id = new Map(map.domains.map((d, i) => [d.name, `d${i}`]))
	const cut = new Set(map.cycles.flatMap((c) => c.breakBy.map((e) => `${e.from}\0${e.to}`)))
	return [
		"flowchart LR",
		...map.domains.map((d) => `  ${id.get(d.name)}["${mermaidLabel(d.name)}"]`),
		...map.edges.map(
			(e) =>
				`  ${id.get(e.from)} ${cut.has(`${e.from}\0${e.to}`) ? "-.->" : "-->"}|${e.count}| ${id.get(e.to)}`
		),
	].join("\n")
}

const dotString = (text: string) => `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`

/**
 * A Graphviz digraph: one node per domain, one edge per domain edge labelled
 * with its link count. Edges that a cycle's `breakBy` names are dashed.
 */
export const toDot = (map: DomainMap): string => {
	const cut = new Set(map.cycles.flatMap((c) => c.breakBy.map((e) => `${e.from}\0${e.to}`)))
	return [
		"digraph domains {",
		"  rankdir=LR;",
		...map.domains.map((d) => `  ${dotString(d.name)};`),
		...map.edges.map(
			(e) =>
				`  ${dotString(e.from)} -> ${dotString(e.to)} [label="${e.count}"${
					cut.has(`${e.from}\0${e.to}`) ? ", style=dashed" : ""
				}];`
		),
		"}",
	].join("\n")
}

const code = (text: string) => `\`${text}\``
const list = (values: ReadonlyArray<string>) => (values.length === 0 ? "none" : values.map(code).join(", "))

/**
 * A Markdown page: a section per domain (tags, imports, surface, and the links
 * behind its outgoing edges), then the cycles and the commands.
 */
export const toMarkdown = (map: DomainMap): string => {
	const out: Array<string> = ["# Domains", ""]
	for (const domain of map.domains) {
		out.push(`## ${domain.name}`, "")
		out.push(`- Tags: ${list(domain.tags)}`)
		out.push(`- Imports: ${list(domain.imports)}`)
		out.push(`- Surface: ${list(domain.surface)}`)
		const outgoing = map.edges.filter((e) => e.from === domain.name)
		if (outgoing.length > 0) {
			out.push("", "| To | Links | Backlinks |", "|---|---|---|")
			for (const edge of outgoing) {
				out.push(
					`| ${edge.to} | ${edge.count} | ${edge.links
						.map((l) => code(`${l.tag}.${l.key} -> ${l.target}`))
						.join(", ")} |`
				)
			}
		}
		out.push("")
	}
	out.push("## Cycles", "")
	if (map.cycles.length === 0) out.push("None.", "")
	for (const cycle of map.cycles) {
		out.push(
			`- ${cycle.domains.join(", ")}: break by moving ${cycle.breakBy
				.flatMap((e) => e.links.map((l) => code(`${l.tag}.${l.key} -> ${l.target}`)))
				.join(", ")}`
		)
	}
	if (map.cycles.length > 0) out.push("")
	if (map.commands.length > 0) {
		out.push("## Commands", "", "| Command | Emits | Domains |", "|---|---|---|")
		for (const command of map.commands) {
			out.push(`| ${command.command} | ${list(command.emits)} | ${command.domains.join(", ")} |`)
		}
		out.push("")
	}
	return out.join("\n")
}
