/**
 * `Registry.define`: a model's events as one literal grouped by domain
 * (`docs/architecture/api-ergonomics.md` §2.3, DR-65, DR-66).
 *
 * Re-exported by the `Registry` namespace: `Registry.define({ … })`,
 * `Registry.optional("Tag")`.
 */
import { Schema as S } from "effect"

import { addBacklinkTo, EventRegistry, optionalBacklink, personalUnderContent, sealRegistry } from "./EventRegistry.js"

import type { CommutesOption } from "./CommutativityPath.js"
import type {
	AddBacklinkOptions,
	DeprecateOptions,
	IdentityMode,
	OptionalBacklink,
	RegistryEvents,
	RevisedEvents,
	RevisePayloadOptions,
	SchemaNoContext,
	WithBacklink,
	WithDeprecation,
} from "./EventRegistry.js"

/** What makes two recordings of a tag one fact: its identity mode (`docs/spec/event-id.md` §5). */
export type OneFactPer = "content" | "content-per-run" | "occurrence" | ReadonlyArray<string>

/** A backlink as `define` takes it: one tag, a union's tags, or `optional(…)` of either. */
export type BacklinkDefinition = string | ReadonlyArray<string> | OptionalBacklink<string>

/**
 * One event, as written inside its domain.
 *
 *   payload      REQUIRED  the fields (plain `Schema` fields; `{}` for none); `define` makes the struct
 *   oneFactPer   REQUIRED  what makes two recordings one fact (the spec's identity mode):
 *                            ["field", "backlink", …]   those payload fields and backlinks (a natural key)
 *                            "occurrence"               never: each recording is its own event
 *                            "content"                  the whole content; only with an `actor`
 *                            "content-per-run"          as "content", for a tag with a personal field; only
 *                                                       with an `actor`
 *   backlinks    optional  default: none (a root event); a tag, a list of tags (a union) or `optional(…)`
 *   actor        optional  default: none; the backlink keys that name who did it
 *   description  optional  default: the tag
 */
export interface EventDefinition {
	readonly payload: { readonly [field: string]: SchemaNoContext }
	readonly oneFactPer: OneFactPer
	readonly backlinks?: { readonly [key: string]: BacklinkDefinition }
	readonly actor?: ReadonlyArray<string>
	readonly description?: string
}

/** The literal `define` takes: domains, each a record of events by tag. */
export type DomainsDefinition = { readonly [domain: string]: { readonly [tag: string]: EventDefinition } }

/** Every tag of every domain. */
type TagsOf<D> = { [Dom in keyof D]: keyof D[Dom] & string }[keyof D]

/** The tags of every domain but `Dom`. */
type TagsOutside<D, Dom extends keyof D> = { [Other in Exclude<keyof D, Dom>]: keyof D[Other] & string }[Exclude<
	keyof D,
	Dom
>]

type BacklinksOf<Def> = Def extends { readonly backlinks: infer B } ? B : {}
type PayloadOf<Def> = Def extends { readonly payload: infer P } ? P : {}

/**
 * What `define` checks in the type, per event:
 * - a tag is defined in one domain only;
 * - a backlink names a tag of some domain;
 * - an `actor` entry names one of the event's own backlinks;
 * - a `oneFactPer` key names one of the event's own payload fields or backlinks;
 * - `"content"` and `"content-per-run"` need an `actor`.
 */
type Checked<D> = {
	readonly [Dom in keyof D]: {
		readonly [Tag in keyof D[Dom]]: Tag extends TagsOutside<D, Dom>
			? { readonly "is also defined in another domain": Tag }
			: {
					readonly backlinks?: {
						readonly [key: string]: TagsOf<D> | ReadonlyArray<TagsOf<D>> | OptionalBacklink<TagsOf<D>>
					}
					readonly actor?: ReadonlyArray<keyof BacklinksOf<D[Dom][Tag]> & string>
					readonly oneFactPer:
						| "occurrence"
						| (D[Dom][Tag] extends { readonly actor: readonly [string, ...Array<string>] }
								? "content" | "content-per-run"
								: never)
						| ReadonlyArray<(keyof PayloadOf<D[Dom][Tag]> | keyof BacklinksOf<D[Dom][Tag]>) & string>
				}
	}
}

type UnionToIntersection<U> = (U extends unknown ? (u: U) => void : never) extends (i: infer I) => void ? I : never

/** Backlinks as today's registry types them: a union's readonly tuple becomes an array. */
type Backlinks<B> = {
	-readonly [K in keyof B]: B[K] extends OptionalBacklink<string>
		? B[K]
		: B[K] extends ReadonlyArray<infer Tag>
			? Array<Tag>
			: B[K]
}

type AllEvents<D> = UnionToIntersection<D[keyof D]>

/** The domains flattened to the registry type: one mapped type, not an intersection per `.add`. */
export type EventsOf<D extends DomainsDefinition> = {
	[Tag in keyof AllEvents<D> & string]: AllEvents<D>[Tag] extends infer Def extends EventDefinition
		? {
				tag: Tag
				payload: S.Struct<Def["payload"]>
				currentPayload: S.Struct<Def["payload"]>
				backlinks: Backlinks<BacklinksOf<Def>>
				description: string
				domain: { [Dom in keyof D]: Tag extends keyof D[Dom] ? Dom : never }[keyof D] & string
				revision: number
				identity: IdentityMode
				actorBacklinks: ReadonlyArray<string>
			}
		: never
}

/**
 * A registry made by {@link define}: a sealed registry (stores, chains,
 * filters and the kit take it as they take any), with its evolution as
 * methods. Each returns a new registry; the one it is called on is unchanged.
 */
export interface DefinedRegistry<Events extends RegistryEvents> {
	readonly events: Events
	/** A new payload revision of `tag`; stored events decode through `upcast` (`EventRegistry.revisePayload`). */
	revisePayload<Tag extends keyof Events & string, NewPayload extends S.Struct<S.Struct.Fields>>(
		tag: Tag,
		options: RevisePayloadOptions<Events, Tag, NewPayload>
	): DefinedRegistry<RevisedEvents<Events, Tag, NewPayload>>
	/**
	 * A backlink added to `tag`; stored events get it from `migrate` at read
	 * time (`EventRegistry.addBacklink`). A target that already traces back
	 * to `tag` is refused, naming the cycle.
	 */
	addBacklink<
		Tag extends keyof Events & string,
		Key extends string,
		const Target extends (keyof Events & string) | readonly (keyof Events & string)[],
		Req extends boolean = false,
	>(
		tag: Tag,
		options: AddBacklinkOptions<Events, Tag, Key, Target, Req>
	): DefinedRegistry<WithBacklink<Events, Tag, Key, Target, Req>>
	/** Path agreements on `tag`, checked on append (`EventRegistry.addRules`). */
	addRules<Tag extends keyof Events & string>(
		tag: Tag,
		commutes: CommutesOption<Events, Tag>
	): DefinedRegistry<Events>
	/** Retires `tag`: no longer emitted, still read (`EventRegistry.deprecate`). */
	deprecate<Tag extends keyof Events & string, const SupersededBy extends keyof Events & string = never>(
		tag: Tag,
		options: DeprecateOptions<SupersededBy>
	): DefinedRegistry<WithDeprecation<Events, Tag, SupersededBy>>
}

/**
 * An optional backlink: `backlinks: { mentor: optional("CourierOnboarded") }`.
 * A list of tags makes it an optional union.
 */
export const optional: <const T extends string>(target: T | ReadonlyArray<T>) => OptionalBacklink<T> =
	optionalBacklink

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the run-time registry is untyped; `define`'s signature types it
type AnyRegistry = EventRegistry<any>

/**
 * Seals `registry` and gives the result its evolution methods. A tag still appended (not deprecated) whose
 * current payload has a personal field under plain `"content"` is refused, here as after each revision.
 */
const defined = <Events extends RegistryEvents>(registry: AnyRegistry): DefinedRegistry<Events> => {
	const refusals = Object.values(registry.events as RegistryEvents).flatMap((definition) => {
		if (definition.deprecation !== undefined) return []
		const refusal = personalUnderContent(
			definition.tag,
			definition.currentPayload ?? definition.payload,
			definition.identity ?? "content"
		)
		return refusal === undefined ? [] : [refusal]
	})
	if (refusals.length > 0) throw new Error(`Registry.define: ${refusals.join("; ")}`)
	const sealed = sealRegistry(registry)
	const result: DefinedRegistry<RegistryEvents> = {
		events: sealed.events,
		revisePayload: (tag, options) => defined(registry.revisePayload(tag, options as never)),
		addBacklink: (tag, options) => defined(addBacklinkTo(registry, tag, options as never, "acyclic")),
		addRules: (tag, commutes) => defined(registry.addRules(tag, commutes as never)),
		deprecate: (tag, options) => defined(registry.deprecate(tag, options)),
	}
	return Object.freeze(result) as unknown as DefinedRegistry<Events>
}

const identityOf = (oneFactPer: OneFactPer): IdentityMode =>
	typeof oneFactPer === "string" ? oneFactPer : { key: [...oneFactPer] }

const copyBacklink = (link: BacklinkDefinition): BacklinkDefinition =>
	typeof link === "string" || !Array.isArray(link) ? link : [...(link as ReadonlyArray<string>)]

/**
 * A model's events, as one literal grouped by domain (DR-65):
 *
 * ```ts
 * export const events = Registry.define({
 *   Org: {
 *     DepotOpened: { payload: { name: S.String, city: S.String }, oneFactPer: ["name"] },
 *     CourierOnboarded: {
 *       payload: { name: S.String },
 *       backlinks: { depot: "DepotOpened" },
 *       oneFactPer: ["name"],
 *     },
 *   },
 * })
 * ```
 *
 * Per event, `payload` and `oneFactPer` are required; `backlinks`, `actor`
 * and `description` are optional ({@link EventDefinition}). The type refuses
 * a tag defined in two domains, a backlink to a tag no domain defines, an
 * `actor` that is not one of the event's backlinks, a `oneFactPer` key that
 * is neither a payload field nor a backlink of the event, and `"content"` (or
 * `"content-per-run"`) without an `actor`.
 *
 * When it runs, it refuses (throws) a backlink cycle, naming it, and a tag
 * whose payload field and backlink share a name (DR-67), a reserved payload
 * member, a personal field in `oneFactPer`'s key, and a personal field under
 * `"content"` (the type cannot see personal fields).
 *
 * The result is a sealed registry: it has no `.add` and no `.seal()`; evolution
 * (`revisePayload`, `addBacklink`, `deprecate`) and path agreements
 * (`addRules`) are methods on it ({@link DefinedRegistry}).
 */
export const define = <const D extends DomainsDefinition>(domains: D & Checked<D>): DefinedRegistry<EventsOf<D>> => {
	const all = new Map<string, EventDefinition & { readonly domain: string }>()
	for (const [domain, events] of Object.entries(domains as DomainsDefinition))
		for (const [tag, definition] of Object.entries(events)) {
			const earlier = all.get(tag)
			if (earlier !== undefined)
				throw new Error(`Registry.define: "${tag}" is defined in "${earlier.domain}" and in "${domain}"`)
			const clash = Object.keys(definition.backlinks ?? {}).filter((key) => Object.hasOwn(definition.payload, key))
			if (clash.length > 0)
				throw new Error(
					`Registry.define: "${tag}" has a payload field and a backlink both named ${clash.map((key) => `"${key}"`).join(", ")}; rename one (a command's input holds both)`
				)
			all.set(tag, { ...definition, domain })
		}
	// The events are added parents first; a cycle has no such order.
	let registry: AnyRegistry = new EventRegistry()
	const state = new Map<string, "adding" | "added">()
	const add = (tag: string, path: ReadonlyArray<string>): void => {
		if (state.get(tag) === "added") return
		if (state.get(tag) === "adding") {
			const cycle = [...path.slice(path.indexOf(tag)), tag]
			throw new Error(`Registry.define: backlink cycle ${cycle.join(" → ")}`)
		}
		const definition = all.get(tag)
		if (definition === undefined)
			throw new Error(`Registry.define: "${path.at(-1)}" backlinks "${tag}", which no domain defines`)
		state.set(tag, "adding")
		const backlinks = Object.entries(definition.backlinks ?? {})
		for (const target of backlinks.flatMap(([, link]) =>
			typeof link === "string" ? [link] : Array.isArray(link) ? link : [...[(link as OptionalBacklink<string>).target].flat()]
		))
			add(target, [...path, tag])
		registry = registry.add(tag, {
			domain: definition.domain,
			description: definition.description ?? tag,
			payload: S.Struct(definition.payload),
			backlinks: Object.fromEntries(backlinks.map(([key, link]) => [key, copyBacklink(link)])) as never,
			identity: identityOf(definition.oneFactPer),
			actorBacklinks: [...(definition.actor ?? [])] as never,
		})
		state.set(tag, "added")
	}
	for (const tag of all.keys()) add(tag, [])
	return defined(registry)
}
