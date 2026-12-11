// The two event-definition styles T04 compares with today's chained `.add`, as prototypes over today's
// EventRegistry type (so commands, chains and lineage filters are today's types in every style).
// Runtime halves are minimal: the types are what is measured. Nothing here is library code.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Schema } from "effect"
import { createPathBuilder, EventRegistry } from "../../src/EventRegistry.js"
import type { PathTerminal, RuleFn, TypedCommutativityRule } from "../../src/EventRegistry.js"
import { EventModule, rebuild } from "./compose.js"
import type { AnyReg, GroupMetadata, Cast, EventsC, EventsOf, OrEmpty, U2I } from "./compose.js"

type Struct = Schema.Struct<Schema.Struct.Fields>

// ---------------------------------------------------------------------------
// Revisions, for the two styles that have no `revisePayload` call to chain.
// ---------------------------------------------------------------------------

/** A payload with one revision: reads old rows through `upcast`, writes the new shape. */
export interface Revised<New extends Struct> {
	readonly _revised: true
	readonly read: Schema.Codec<Schema.Schema.Type<New>, unknown>
	readonly current: New
}
export const revise = <Old extends Struct, New extends Struct>(
	_old: Old,
	next: New,
	_upcast: (old: Schema.Schema.Type<Old>) => Schema.Schema.Type<New>
): Revised<New> => ({ _revised: true, read: next as any, current: next })

type ReadPayload<P> = P extends Revised<infer N> ? Schema.Codec<Schema.Schema.Type<N>, unknown> : P
type CurrentPayload<P> = P extends Revised<infer N> ? N : P

// ---------------------------------------------------------------------------
// Style 2: one object literal, `defineEvents(groups, { Tag: { … }, … })`.
// ---------------------------------------------------------------------------

type LiteralLinks = Record<string, string | readonly string[]>
export type LiteralDef = {
	readonly domain?: string
	readonly description?: string
	readonly payload: Struct | Revised<Struct>
	readonly backlinks: LiteralLinks
}
/** Every backlink names a tag of the same literal (or of the imports, for a module). */
type ValidLinks<E, Visible extends string> = {
	readonly [K in keyof E]: { readonly backlinks: Record<string, Visible | readonly Visible[]> }
}
/** The literal, as today's registry type (same members as `.add` produces). */
export type LiteralEvents<E> = {
	[K in keyof E & string]: E[K] extends LiteralDef
		? {
				tag: K
				payload: ReadPayload<E[K]["payload"]>
				currentPayload: CurrentPayload<E[K]["payload"]>
				backlinks: E[K]["backlinks"]
				domain: E[K]["domain"]
				description: string
			}
		: never
}
const literalRuntime = (events: Record<string, LiteralDef>) =>
	Object.fromEntries(
		Object.entries(events).map(([tag, def]) => {
			const p = def.payload as any
			const current = p._revised === true ? p.current : p
			return [tag, { tag, ...def, payload: p._revised === true ? p.read : p, currentPayload: current }]
		})
	)

export const defineEvents = <
	const G extends Record<string, GroupMetadata>,
	const E extends Record<string, LiteralDef & { readonly domain?: keyof G & string }>,
>(
	groups: G,
	events: E & ValidLinks<E, keyof E & string>
): EventRegistry<Cast<LiteralEvents<E>, EventsC>> => rebuild(groups, literalRuntime(events)) as any

/** A module in the literal style: its own literal, links to own and imported tags. */
export const literalModule = <const G extends Record<string, GroupMetadata>, const Imports extends readonly AnyReg[]>(
	groups: G,
	...imports: Imports
) => ({
	events: <const E extends Record<string, LiteralDef & { readonly domain?: keyof G & string }>>(
		events: E & ValidLinks<E, (keyof E & string) | (keyof U2I<EventsOf<Imports[number]>> & string)>
	): EventModule<G, Cast<LiteralEvents<E>, EventsC>, Cast<OrEmpty<U2I<EventsOf<Imports[number]>>>, EventsC>> =>
		new EventModule(
			rebuild(groups, Object.assign({}, ...imports.map((i) => i.events), literalRuntime(events))) as any
		),
})

// ---------------------------------------------------------------------------
// Style 3: a class per event, `class T extends Event("T", { backlinks: { k: OtherClass } }) {}`.
// Backlinks name classes, so a link is checked by the import graph, not against a registry type, and a
// commutativity path is typed from the classes alone (no registry needed while defining).
// ---------------------------------------------------------------------------

export interface AnyEventClass {
	readonly tag: string
	readonly payload: Struct | Revised<Struct>
	readonly backlinks: ClassLinks
	readonly domain: string | undefined
}
export type ClassLinks = { readonly [key: string]: AnyEventClass | readonly AnyEventClass[] }

type Inc<N extends number> = [1, 2, 3, 4, 5, 6, 6][N]
/** The commutativity path builder over class references (depth-limited like today's `PathBuilder`). */
export type ClassPath<C extends { tag: string; backlinks: ClassLinks }, D extends number = 0> = D extends 6
	? PathTerminal<C["tag"]>
	: {
			readonly [K in keyof C["backlinks"] & string]: C["backlinks"][K] extends readonly AnyEventClass[]
				? PathTerminal<C["backlinks"][K][number]["tag"]>
				: C["backlinks"][K] extends AnyEventClass
					? ClassPath<C["backlinks"][K], Inc<D>>
					: never
		} & PathTerminal<C["tag"]>

const rule: RuleFn = (pathA, pathB) => ({ pathA, pathB })

export const Event = <
	const Tag extends string,
	P extends Struct | Revised<Struct>,
	const B extends ClassLinks,
	const Domain extends string | undefined = undefined,
>(
	tag: Tag,
	def: {
		domain?: Domain
		description?: string
		payload: P
		backlinks: B
		commutes?: (
			path: ClassPath<{ tag: Tag; backlinks: B }>,
			rule: RuleFn
		) => ReadonlyArray<TypedCommutativityRule<any>>
	}
) => {
	const commutes = def.commutes === undefined ? [] : def.commutes(createPathBuilder() as any, rule)
	return class {
		static readonly tag: Tag = tag
		static readonly payload: P = def.payload
		static readonly backlinks: B = def.backlinks
		static readonly domain: Domain = def.domain as Domain
		static readonly commutes = commutes
	}
}

type ClassLinkTags<B> = {
	[K in keyof B]: B[K] extends readonly AnyEventClass[] ? B[K][number]["tag"][] : B[K] extends AnyEventClass ? B[K]["tag"] : never
}
/** A namespace of event classes (`import * as C from "./classes.js"`), as today's registry type. */
export type ClassEvents<NS> = {
	[K in keyof NS as NS[K] extends AnyEventClass ? NS[K]["tag"] : never]: NS[K] extends AnyEventClass
		? {
				tag: NS[K]["tag"]
				payload: ReadPayload<NS[K]["payload"]>
				currentPayload: CurrentPayload<NS[K]["payload"]>
				backlinks: ClassLinkTags<NS[K]["backlinks"]>
				domain: NS[K]["domain"]
				description: string
			}
		: never
}
const classRuntime = (ns: Record<string, unknown>) =>
	Object.fromEntries(
		Object.values(ns)
			.filter((c: any) => typeof c === "function" && typeof c.tag === "string")
			.map((c: any) => [
				c.tag,
				{
					tag: c.tag,
					domain: c.domain,
					payload: c.payload._revised === true ? c.payload.read : c.payload,
					currentPayload: c.payload._revised === true ? c.payload.current : c.payload,
					backlinks: Object.fromEntries(
						Object.entries(c.backlinks).map(([k, v]: [string, any]) => [k, Array.isArray(v) ? v.map((x) => x.tag) : v.tag])
					),
					commutes: c.commutes,
				},
			])
	)

export const registryOf = <const G extends Record<string, GroupMetadata>, NS extends Record<string, unknown>>(
	groups: G,
	ns: NS
): EventRegistry<Cast<ClassEvents<NS>, EventsC>> => rebuild(groups, classRuntime(ns)) as any

/** A module in the class style: its own classes, plus `use(...)` imports for what its commands see. */
export const classModule = <
	const G extends Record<string, GroupMetadata>,
	NS extends Record<string, unknown>,
	const Imports extends readonly AnyReg[],
>(
	groups: G,
	ns: NS,
	...imports: Imports
): EventModule<G, Cast<ClassEvents<NS>, EventsC>, Cast<OrEmpty<U2I<EventsOf<Imports[number]>>>, EventsC>> =>
	new EventModule(rebuild(groups, Object.assign({}, ...imports.map((i) => i.events), classRuntime(ns))) as any)
