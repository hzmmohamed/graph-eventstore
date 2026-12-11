// Prototype composition helpers over today's EventRegistry (types are the point; runtime is minimal).
// From docs/architecture/composable-registries/type-cost-harness.md, with three additions for the benchmark:
// the helper types are exported for styles.ts, and EventModule gains `revisePayload` and `addRules`.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Graph } from "effect"
import { EventRegistry, backlinkTargets } from "../../src/EventRegistry.js"
import type { GroupMetadata } from "../../src/EventRegistry.js"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyReg = EventRegistry<any, any>
export type EventsOf<R> = R extends EventRegistry<any, infer E> ? E : never
export type GroupsOf<R> = R extends EventRegistry<infer G, any> ? G : never
export type U2I<U> = (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void ? I : never
export type Flatten<T> = { [K in keyof T]: T[K] } & {}
export type OrEmpty<T> = [T] extends [never] ? {} : unknown extends T ? {} : T
export type EventsC = EventRegistry extends EventRegistry<any, infer E> ? E : never
export type Cast<T, C> = T extends C ? T : C

export const rebuild = (groups: Record<string, GroupMetadata>, events: Record<string, any>): AnyReg => {
	const tx = Graph.beginMutation(Graph.directed<string, string>())
	const index = new Map<string, Graph.NodeIndex>()
	Object.keys(events).forEach((tag) => index.set(tag, Graph.addNode(tx, tag)))
	Object.entries(events).forEach(([tag, def]) =>
		Object.entries(def.backlinks as Record<string, unknown>).forEach(([key, target]) =>
			backlinkTargets(target).forEach((t) => {
				const to = index.get(t)
				if (to !== undefined) Graph.addEdge(tx, index.get(tag)!, to, key)
			})
		)
	)
	return new EventRegistry(groups, events, Graph.endMutation(tx))
}

/** Import surface: only the named tags of another module. */
export const pick = <R extends AnyReg, const K extends keyof EventsOf<R> & string>(
	r: R,
	tags: readonly K[]
): EventRegistry<{}, Pick<EventsOf<R>, K>> =>
	rebuild({}, Object.fromEntries(tags.map((t) => [t, r.events[t]]))) as any

/** A module: its own groups, seeded with what it imports. */
export const moduleOf = <const G extends Record<string, GroupMetadata>, const Imports extends readonly AnyReg[]>(
	groups: G,
	...imports: Imports
): EventRegistry<G, Cast<OrEmpty<U2I<EventsOf<Imports[number]>>>, EventsC>> =>
	rebuild(groups, Object.assign({}, ...imports.map((i) => i.events))) as any

/** Merge modules: an intersection of their event maps. */
export const merge = <const Rs extends readonly AnyReg[]>(
	...rs: Rs
): EventRegistry<Cast<U2I<GroupsOf<Rs[number]>>, Record<string, GroupMetadata>>, Cast<U2I<EventsOf<Rs[number]>>, EventsC>> =>
	rebuild(Object.assign({}, ...rs.map((r) => r.groups)), Object.assign({}, ...rs.map((r) => r.events))) as any

/** Merge modules into one flat object type (a mapped type over the intersection). */
export const mergeFlat = <const Rs extends readonly AnyReg[]>(
	...rs: Rs
): EventRegistry<Cast<Flatten<U2I<GroupsOf<Rs[number]>>>, Record<string, GroupMetadata>>, Cast<Flatten<U2I<EventsOf<Rs[number]>>>, EventsC>> =>
	rebuild(Object.assign({}, ...rs.map((r) => r.groups)), Object.assign({}, ...rs.map((r) => r.events))) as any

/** Flatten one registry's type (what a flattening `seal()` would return). */
export const flat = <R extends AnyReg>(r: R): EventRegistry<Cast<Flatten<GroupsOf<R>>, Record<string, GroupMetadata>>, Cast<Flatten<EventsOf<R>>, EventsC>> => r as any

/** A typed view of one registry: only the named tags (annotation-only registries, narrow consumer types). */
export const view = pick

/** A module's own events: what it registered, without what it imported (stands in for a `Module<Own, Imports>` type). */
export const own = <R extends AnyReg, const K extends keyof EventsOf<R> & string>(
	r: R,
	imported: readonly K[]
): EventRegistry<GroupsOf<R>, Cast<Omit<EventsOf<R>, K>, EventsC>> => r as any

// ---------------------------------------------------------------------------
// The recommended shape: a module tracks what it owns apart from what it imports.
// ---------------------------------------------------------------------------
import type { Schema } from "effect"
import type { CommutesOption, OptionalBacklink } from "../../src/EventRegistry.js"

type Visible<Own, Imports> = keyof (Own & Imports) & string

export class EventModule<
	G extends Record<string, GroupMetadata>,
	Own extends EventsC,
	Imports extends EventsC,
> {
	constructor(
		/** What this module's commands, chains and filters are typed by: own and imported tags. */
		readonly registry: EventRegistry<G, Cast<Own & Imports, EventsC>>
	) {}

	add<
		Tag extends string,
		Payload extends Schema.Struct<Schema.Struct.Fields>,
		Links extends Record<
			string,
			Visible<Own, Imports> | readonly Visible<Own, Imports>[] | OptionalBacklink<Visible<Own, Imports>>
		>,
		GroupName extends keyof G & string,
	>(
		tag: Tag,
		options: {
			group?: GroupName
			description?: string
			payload: Payload
			backlinks: Links & Record<string, string | readonly string[]>
			// Kept for parity with `EventRegistry.add`, so the comparison is fair.
			commutes?: CommutesOption<
				Own & Imports & {
					[K in Tag]: { tag: Tag; payload: Payload; backlinks: Links; group: GroupName; description: string }
				},
				Tag
			>
		}
	): EventModule<
		G,
		Own & {
			[K in Tag]: {
				tag: Tag
				payload: Payload
				currentPayload: Payload
				backlinks: Links
				group: GroupName
				description: string
			}
		},
		Imports
	> {
		return new EventModule((this.registry as AnyReg).add(tag, options as any) as any)
	}

	/** As `EventRegistry.revisePayload`, on a tag the module owns. */
	revisePayload<Tag extends keyof Own & string, NewPayload extends Schema.Struct<Schema.Struct.Fields>>(
		tag: Tag,
		options: {
			payload: NewPayload
			upcast: (old: Schema.Schema.Type<Own[Tag]["payload"]>) => Schema.Schema.Type<NewPayload>
		}
	): EventModule<
		G,
		Omit<Own, Tag> & {
			[K in Tag]: Omit<Own[Tag], "payload" | "currentPayload"> & {
				payload: Schema.Codec<Schema.Schema.Type<NewPayload>, unknown>
				currentPayload: NewPayload
			}
		},
		Imports
	> {
		return new EventModule((this.registry as AnyReg).revisePayload(tag, options as any) as any)
	}

	/** As `EventRegistry.addRules`: commutativity rules typed by own and imported tags. */
	addRules<Tag extends keyof Own & string>(tag: Tag, commutes: CommutesOption<Own & Imports, Tag>): EventModule<G, Own, Imports> {
		return new EventModule((this.registry as AnyReg).addRules(tag, commutes as any) as any)
	}
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyModule = EventModule<any, any, any>
export type OwnOf<M> = M extends EventModule<any, infer Own, any> ? Own : never
export type ModuleGroups<M> = M extends EventModule<infer G, any, any> ? G : never

/** Import surface of a module: the named tags it owns. */
export const use = <M extends AnyModule, const K extends keyof OwnOf<M> & string>(
	m: M,
	tags: readonly K[]
): EventRegistry<{}, Cast<Pick<OwnOf<M>, K>, EventsC>> =>
	rebuild({}, Object.fromEntries(tags.map((t) => [t, m.registry.events[t]]))) as any

export const defineModule = <const G extends Record<string, GroupMetadata>, const Imports extends readonly AnyReg[]>(
	groups: G,
	...imports: Imports
): EventModule<G, {}, Cast<OrEmpty<U2I<EventsOf<Imports[number]>>>, EventsC>> =>
	new EventModule(rebuild(groups, Object.assign({}, ...imports.map((i) => i.events))) as any)

/** The whole: every module's own events. Keys are disjoint, so this is one flat intersection. */
export const mergeModules = <const Ms extends readonly AnyModule[]>(
	...ms: Ms
): EventRegistry<
	Cast<U2I<ModuleGroups<Ms[number]>>, Record<string, GroupMetadata>>,
	Cast<U2I<OwnOf<Ms[number]>>, EventsC>
> =>
	rebuild(
		Object.assign({}, ...ms.map((m) => m.registry.groups)),
		Object.assign({}, ...ms.map((m) => m.registry.events))
	) as any

/**
 * For a parametrised module (composable-registries.md §3.3): a module whose imports are typed as a plain `Pick`,
 * so inside a generic function its visible tags are exactly `K`. `defineModule(groups, use(m, subjects))` does
 * not type-check there (TS2322: the generic `subjects` is not provably a visible tag); this does.
 */
export const moduleOver = <
	const G extends Record<string, GroupMetadata>,
	M extends AnyModule,
	const K extends keyof OwnOf<M> & string,
>(
	groups: G,
	m: M,
	subjects: readonly K[]
): EventModule<G, {}, Cast<Pick<OwnOf<M>, K>, EventsC>> =>
	new EventModule(rebuild(groups, Object.fromEntries(subjects.map((t) => [t, m.registry.events[t]]))) as any)
