/**
 * A SKETCH, not library source: the API shapes `docs/architecture/api-ergonomics.md` proposes, written as a thin
 * layer over today's public API (graph-eventstore 0.1.0, Effect 4.2.1) so that the proposals are known to
 * type-check and their inference is known to work. Each section names the proposal it belongs to (P1, P2, …).
 *
 * What is real here: every type, and the run-time halves that today's API can express (the registry, queries,
 * requirements, commands, derived commands, the model, `Commands.run`). What is a stub: nothing. What the layer
 * cannot do from outside the library is listed where it applies (`requiredFromNowOn`, in `zoom.ts`).
 *
 * Type-checked with `tsgo --noEmit` inside `examples/company` (which resolves `graph-eventstore` and `effect`).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { DateTime, Effect, Option, Result, Schema as S, Stream } from "effect"
import {
	CommandRegistry,
	EventRegistry,
	eventIdSchema,
	isOptionalBacklink,
	Model as CoreModel,
	Rule as CoreRule,
} from "graph-eventstore"
import type {
	AnyCommandDefinition,
	CommandDefinition,
	CommandSuccess,
	DraftEventChain,
	EmittableTag,
	EventIdBrand,
	EventStore,
	EventStoreReader,
	FilterAnd,
	FilterExpr,
	FilterOr,
	Fold,
	FoldKit,
	IdentityMode,
	OptionalBacklink,
	RequiredBacklinkKeys,
	Query as CoreQuery,
	RequirementFailed,
	SealedEventRegistry,
	StoredEvent,
	TagsOfFilter,
} from "graph-eventstore"

type Fields = S.Struct.Fields
/** Payload fields: schemas that need no service to decode or encode (the stores decode them with nothing in context). */
type PayloadFields = { readonly [name: string]: S.Codec<any, any, never, never> }
type U2I<U> = (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void ? I : never
type Simplify<T> = { [K in keyof T]: T[K] } & {}

// =====================================================================================================================
// P1. The registry: one literal, grouped by domain (`Registry.define`)
// =====================================================================================================================

/**
 * One event, as written inside its domain.
 *
 *   payload      REQUIRED  the fields (plain `Schema` fields; `{}` for none)
 *   oneFactPer   REQUIRED  what makes two recordings one fact (today's `identity`):
 *                            ["field", "backlink", …]   those fields and backlinks (a natural key)
 *                            "occurrence"               never: each recording is its own event
 *                            "content"                  the whole content; allowed only with an `actor` backlink
 *                            "content-per-run"          as "content", for a tag with a personal field
 *   backlinks    optional  default: none (a root event)
 *   actor        optional  default: none; the backlink keys that name who did it
 *   description  optional  default: the tag; shown by the domain map, OpenAPI and MCP
 */
export interface EventDefinition {
	readonly payload: PayloadFields
	readonly oneFactPer: "content" | "content-per-run" | "occurrence" | ReadonlyArray<string>
	readonly backlinks?: Readonly<Record<string, string | ReadonlyArray<string> | AddedLater<string>>>
	readonly actor?: ReadonlyArray<string>
	readonly description?: string
}

/**
 * P8. A backlink added to a tag that already has stored events (`addedLater("DeviceReceived")`): the events
 * recorded before it carry no such backlink and keep their ids. In this sketch it is today's optional
 * `.addBacklink` with a `migrate` that finds nothing, so new events may omit it too; the study proposes that the
 * library require it of new events (which a layer outside the library cannot do).
 */
export interface AddedLater<T extends string> {
	readonly addedLater: T
}
export const addedLater = <const T extends string>(tag: T): AddedLater<T> => ({ addedLater: tag })

type Domains = Readonly<Record<string, Readonly<Record<string, EventDefinition>>>>

/** Every tag of every domain. */
type TagsOf<D extends Domains> = { [Dom in keyof D]: keyof D[Dom] & string }[keyof D]

type BacklinksOf<Def> = Def extends { readonly backlinks: infer B } ? B : {}

/**
 * What `define` checks in the type, per event:
 * - a backlink names a tag of the registry (any domain);
 * - an `actor` entry names one of the event's own backlinks;
 * - a `oneFactPer` key names one of the event's own payload fields or backlinks;
 * - `oneFactPer: "content"` needs an `actor` backlink (today's `seal()` lint, moved into the type).
 */
type Checked<D extends Domains> = {
	readonly [Dom in keyof D]: {
		readonly [Tag in keyof D[Dom]]: {
			readonly backlinks?: Readonly<Record<string, TagsOf<D> | ReadonlyArray<TagsOf<D>> | AddedLater<TagsOf<D>>>>
			readonly actor?: ReadonlyArray<keyof BacklinksOf<D[Dom][Tag]> & string>
			readonly oneFactPer:
				| "occurrence"
				| "content-per-run"
				| (D[Dom][Tag] extends { readonly actor: readonly [string, ...Array<string>] } ? "content" : never)
				| ReadonlyArray<(keyof D[Dom][Tag]["payload"] | keyof BacklinksOf<D[Dom][Tag]>) & string>
		}
	}
}

type Mutable<T> = {
	-readonly [K in keyof T]: T[K] extends AddedLater<infer Tag>
		? OptionalBacklink<Tag>
		: T[K] extends ReadonlyArray<infer E>
			? Array<E>
			: T[K]
}

/** The domains flattened to today's registry type: one flat mapped type, not an intersection per `.add`. */
export type EventsOf<D extends Domains> = {
	[Tag in keyof U2I<D[keyof D]> & string]: U2I<D[keyof D]>[Tag] extends infer Def extends EventDefinition
		? {
				tag: Tag
				payload: S.Struct<Def["payload"]>
				currentPayload: S.Struct<Def["payload"]>
				backlinks: Mutable<BacklinksOf<Def>>
				description: string
				domain: { [Dom in keyof D]: Tag extends keyof D[Dom] ? Dom : never }[keyof D] & string
				revision: number
				identity: IdentityMode
				actorBacklinks: ReadonlyArray<string>
			}
		: never
}

const isAddedLater = (link: unknown): link is AddedLater<string> =>
	typeof link === "object" && link !== null && "addedLater" in link

/**
 * The registry, defined in one literal grouped by domain. A domain cannot be forgotten (an event sits inside
 * one), nor can an event be missed by a later `.domain(…)` call (there is none). Returns a sealed registry: with
 * no `.add` there is nothing left to seal.
 *
 * Run time: today's `EventRegistry`, with the events added parents-first; a backlink cycle throws here.
 */
export const define = <const D extends Domains>(domains: D & Checked<D>): SealedEventRegistry<EventsOf<D>> => {
	const all = new Map<string, EventDefinition & { readonly domain: string }>()
	for (const [domain, events] of Object.entries(domains as Domains))
		for (const [tag, definition] of Object.entries(events)) {
			if (all.has(tag)) throw new Error(`Registry.define: "${tag}" is defined in "${all.get(tag)!.domain}" and in "${domain}"`)
			all.set(tag, { ...definition, domain })
		}
	let registry: EventRegistry<any> = new EventRegistry()
	const state = new Map<string, "adding" | "added">()
	const add = (tag: string, from: ReadonlyArray<string>): void => {
		if (state.get(tag) === "added") return
		if (state.get(tag) === "adding") throw new Error(`Registry.define: backlink cycle ${[...from, tag].join(" → ")}`)
		const definition = all.get(tag)
		if (definition === undefined) throw new Error(`Registry.define: "${from.at(-1)}" backlinks "${tag}", which is not defined`)
		state.set(tag, "adding")
		const links = Object.entries(definition.backlinks ?? {})
		const original = links.filter((link): link is [string, string | ReadonlyArray<string>] => !isAddedLater(link[1]))
		for (const target of original.flatMap(([, to]) => to)) add(target, [...from, tag])
		registry = registry.add(tag, {
			domain: definition.domain,
			description: definition.description ?? tag,
			payload: S.Struct(definition.payload),
			backlinks: Object.fromEntries(original) as never,
			identity: typeof definition.oneFactPer === "string" ? definition.oneFactPer : { key: definition.oneFactPer },
			actorBacklinks: [...(definition.actor ?? [])] as never,
		})
		state.set(tag, "added")
	}
	for (const tag of all.keys()) add(tag, [])
	for (const [tag, definition] of all)
		for (const [key, link] of Object.entries(definition.backlinks ?? {}))
			if (isAddedLater(link))
				registry = registry.addBacklink(tag, {
					key,
					target: link.addedLater,
					migrate: () => Effect.succeed(Option.none()),
				} as never)
	return registry.seal() as never
}

/**
 * Direction B of the study, for comparison: domains declared after the events, as one exhaustive record. A tag
 * left out, or listed under two domains, does not compile.
 */
export const domains =
	<Reg extends SealedEventRegistry>(_registry: Reg) =>
	<const G extends Readonly<Record<string, ReadonlyArray<keyof Reg["events"] & string>>>>(
		groups: G &
			([Exclude<keyof Reg["events"] & string, G[keyof G][number]>] extends [never]
				? unknown
				: { readonly "tags with no domain": Exclude<keyof Reg["events"] & string, G[keyof G][number]> })
	): G => groups

// =====================================================================================================================
// P3. Filters that read as a sentence: `Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })`
// =====================================================================================================================

type Events = SealedEventRegistry["events"]
type Tags<Reg extends SealedEventRegistry> = keyof Reg["events"] & string
type TargetsOf<B> = B extends { readonly target: infer T } ? (T extends ReadonlyArray<infer M> ? M : T) : B extends ReadonlyArray<infer M> ? M : B

/** The role paths (`"assignment.package"`) from `Tag` to an ancestor tagged `Target`, to depth 6. */
export type PathsTo<E extends Events, Tag extends keyof E, Target extends string, Depth extends ReadonlyArray<0> = []> =
	Depth["length"] extends 6
		? never
		: {
				[K in keyof E[Tag]["backlinks"] & string]: TargetsOf<E[Tag]["backlinks"][K]> extends infer Next
					? Next extends string
						?
								| (Next extends Target ? K : never)
								| (Next extends keyof E ? `${K}.${PathsTo<E, Next, Target, [...Depth, 0]>}` : never)
						: never
					: never
			}[keyof E[Tag]["backlinks"] & string]

/**
 * A leaf that can still be narrowed. `Filter.or`, `Filter.and` and a query's `sources` take it as they take a
 * filter expression; `filter` is the expression itself. (The sketch wraps the expression because today's leaf
 * has a data field named `tracesTo`; in the library the leaf's own type would carry the methods.)
 */
export interface Leaf<Reg extends SealedEventRegistry, T extends Tags<Reg>> {
	readonly filter: FilterExpr<Reg, T>
	/**
	 * Only the events that trace to `ancestor`. The ancestor's tag is the id's own (its brand), and `via` is
	 * completed and checked against the registry: a path that does not lead from the leaf's tag to that tag does
	 * not compile.
	 */
	readonly tracesTo: <Target extends Tags<Reg>>(
		ancestor: EventIdBrand<Target>,
		path: { readonly via: PathsTo<Reg["events"], T, Target> }
	) => Leaf<Reg, T>
	/** Only these events of the tag, by their own ids. */
	readonly only: (...ids: ReadonlyArray<EventIdBrand<T>>) => Leaf<Reg, T>
	/** Only the events whose payload has these values (today: a JSON Logic expression under `payload`). */
	readonly where: (equals: Partial<S.Codec.Encoded<Reg["events"][T]["payload"]>>) => Leaf<Reg, T>
}

/** What `sources` returns and the combinators take: a filter expression, or a leaf. */
export type Source<Reg extends SealedEventRegistry> = FilterExpr<Reg, Tags<Reg>> | Leaf<Reg, any>
type TagsIn<F> = F extends Leaf<any, infer T> ? T : TagsOfFilter<F>
type TagsFrom<Reg extends SealedEventRegistry, F> = Extract<TagsIn<F>, Tags<Reg>>
const isLeaf = (source: unknown): source is Leaf<any, any> =>
	typeof source === "object" && source !== null && "filter" in source && "only" in source
const filterOf = (source: unknown) => (isLeaf(source) ? source.filter : source)

const targetOf = (registry: SealedEventRegistry, tag: string, via: string): string => {
	let current = tag
	for (const key of via.split(".")) {
		const target = registry.events[current]?.backlinks[key]
		const tags = typeof target === "string" ? [target] : Array.isArray(target) ? target : [(target as any)?.target].flat()
		if (tags[0] === undefined) throw new Error(`Filter: "${current}" has no backlink "${key}" (via "${via}")`)
		current = tags[0]
	}
	return current
}

// =====================================================================================================================
// P4. Requirements named once: `Requirement.make("PackageIsUnassigned", { over, holds, otherwise })`
// =====================================================================================================================

/** The refusal a requirement gives when it does not hold: an error name clients match on, and a message. */
export interface Refusal<E extends string = string> {
	readonly error: E
	readonly message: string
}
export const refuse = <const E extends string>(error: E, message: string): Refusal<E> => ({ error, message })

export interface Requirement<Name extends string, P, E extends string, Reg extends SealedEventRegistry, A = unknown> {
	readonly name: Name
	readonly error: E
	/** The requirement for these parameters of its query: what a command's `requires` lists. */
	readonly for: (params: P) => Required<Name, E, A>
	/** Today's description, for the layer below. */
	readonly description: unknown
	readonly registry?: Reg
}

/** A requirement with its query's parameters filled in. */
export interface Required<Name extends string = string, E extends string = string, A = unknown> {
	readonly name: Name
	readonly error: E
	readonly description: unknown
	readonly params: unknown
	readonly answer?: A
}

/**
 * P9. The answers the command's requirements read, by requirement name: the same answers they were checked
 * against, from the snapshot the command decides on. A handler uses them to fill backlinks it was not given.
 */
export type Answers<Rs extends ReadonlyArray<Required<string, string, any>>> = {
	readonly [R in Rs[number] as R["name"]]: R extends Required<string, string, infer A> ? A : never
}

/**
 * A stand-in for a command's input, to read the list `requires` returns once, when the command is defined (its
 * names and errors are part of the definition: the Api's error documentation and `Verify`'s declared outcomes
 * read them). The list must be the same for every input; only the parameters may differ.
 */
const anyInput: any = new Proxy(() => undefined, { get: (_, key) => (typeof key === "symbol" ? undefined : anyInput) })

// =====================================================================================================================
// P2 and P5. Commands as one definition; commands derived from a fact
// =====================================================================================================================

type Chain<Reg extends SealedEventRegistry> = DraftEventChain<Reg, {}, {}, never>
type Satisfied<Reg extends SealedEventRegistry> = DraftEventChain<Reg, DraftEventChain.Defined, {}, string>
type ChainTags<C> = DraftEventChain.InferDefined<C>[keyof DraftEventChain.InferDefined<C>] | DraftEventChain.InferAppended<C>
type EmitsWithin<C, Emits extends string> = [Exclude<ChainTags<C>, Emits>] extends [never]
	? unknown
	: { readonly "undeclared tags (add them to emits)": Exclude<ChainTags<C>, Emits> }

/** A command, as today's `CommandDefinition`: everything downstream (`Model`, `Api`, `Verify`, `Story`) takes it. */
export type Command<
	Reg extends SealedEventRegistry,
	Name extends string,
	In extends S.Top,
	C,
	Emits extends Tags<Reg>,
	Errors extends string,
	R,
> = CommandDefinition<Reg, In, DraftEventChain.InferDefined<C>, undefined, R, Name, Emits, Errors>

/**
 * The input of the command derived from an event: its payload fields and its backlinks, in one flat record. A
 * backlink is the id of a stored event of the backlink's tag. (A registry refuses a tag whose payload field and
 * backlink share a name, so the record is unambiguous; see the study, P5.)
 */
export type FactInput<Reg extends SealedEventRegistry, Tag extends Tags<Reg>> = Simplify<
	S.Schema.Type<Reg["events"][Tag]["payload"]> & {
		readonly [K in RequiredBacklinkKeys<Reg["events"][Tag]["backlinks"]>]: EventIdBrand<
			TargetsOf<Reg["events"][Tag]["backlinks"][K]> & string
		>
	}
>

/** {@link FactInput} as a caller writes it: the payload encoded, the backlinks as id strings. */
export type FactInputEncoded<Reg extends SealedEventRegistry, Tag extends Tags<Reg>> = Simplify<
	S.Codec.Encoded<Reg["events"][Tag]["payload"]> & {
		readonly [K in RequiredBacklinkKeys<Reg["events"][Tag]["backlinks"]>]: string
	}
>

type IdFn<Reg extends SealedEventRegistry> = {
	/** A typed id; nothing is looked up. For query parameters. */
	<const T extends Tags<Reg>>(tag: T): S.Codec<EventIdBrand<T>, string>
	/** A typed id that decodes only if the store holds an event of that tag. For command inputs. */
	readonly existing: <const T extends Tags<Reg>>(tag: T) => S.Codec<EventIdBrand<T>, string, EventStoreReader>
}

export interface Kit<Reg extends SealedEventRegistry> {
	readonly Id: IdFn<Reg>
	readonly Filter: {
		readonly tag: <const T extends Tags<Reg>>(tag: T | ReadonlyArray<T>) => Leaf<Reg, T>
		readonly or: <const Fs extends ReadonlyArray<Source<Reg>>>(...parts: Fs) => FilterOr<Reg, TagsFrom<Reg, Fs[number]>>
		readonly and: <const Fs extends ReadonlyArray<Source<Reg>>>(...parts: Fs) => FilterAnd<Reg, TagsFrom<Reg, Fs[number]>>
	}
	readonly Query: {
		readonly make: <const Name extends string, P extends Fields, F extends Source<Reg>, A>(
			name: Name,
			definition: {
				/** REQUIRED: one sentence; the OpenAPI operation's and the MCP tool's description. */
				readonly description: string
				/** REQUIRED: the parameters, as plain fields (`{}` for none). */
				readonly params: P
				/** REQUIRED: the events the answer is folded from. */
				readonly sources: (params: S.Struct<P>["Type"]) => F
				/** REQUIRED: how they become the answer. */
				readonly fold: (
					f: FoldKit<StoredEvent<Reg, TagsFrom<Reg, F>>>
				) => Fold<A, StoredEvent<Reg, TagsFrom<Reg, F>>>
				/** optional, but `Model.make` warns without it: the most events it may fold. */
				readonly bound?: { readonly events: number }
			}
		) => CoreQuery<Name, S.Struct<P>["Type"], A, Reg>
	}
	readonly Requirement: {
		readonly make: <const Name extends string, P, A, const E extends string>(
			name: Name,
			definition: {
				/** REQUIRED: the query whose answer the condition is on. */
				readonly over: CoreQuery<string, P, A, Reg>
				/** REQUIRED: whether the command may go ahead. */
				readonly holds: (answer: A, params: P) => boolean
				/** REQUIRED: what the caller is told when it does not. */
				readonly otherwise: Refusal<E>
				/** optional: default, the name. */
				readonly description?: string
			}
		) => Requirement<Name, P, E, Reg, A>
	}
	readonly Command: {
		readonly make: <
			const Name extends string,
			In extends Fields,
			const Emits extends EmittableTag<Reg> & Tags<Reg>,
			C extends Satisfied<Reg>,
			const Requires extends ReadonlyArray<Required<string, string, any>> = readonly [],
			R = never,
		>(
			name: Name,
			definition: {
				/** REQUIRED: one sentence; the OpenAPI operation's and the MCP tool's description. */
				readonly description: string
				/** REQUIRED: may it be decided on a replica that cannot reach the others? */
				readonly offline: boolean
				/** REQUIRED: the input, as plain fields. */
				readonly input: In
				/**
				 * optional: default, none. The requirements, each for parameters taken from the input; all are
				 * checked against the snapshot the command decides on. The list is the same for every input.
				 */
				readonly requires?: (input: S.Struct<In>["Type"]) => Requires
				/** REQUIRED: every tag the command may append. */
				readonly emits: ReadonlyArray<Emits>
				/** REQUIRED: the events, from the input. Returns the chain, or an Effect of it (to read a service). */
				readonly handle: (
					input: S.Struct<In>["Type"],
					chain: Chain<Reg>,
					read: { readonly answers: Answers<Requires> }
				) => (C & EmitsWithin<C, Emits>) | Effect.Effect<C & EmitsWithin<C, Emits>, never, R>
			}
		) => Command<Reg, Name, S.Struct<In>, C, Emits, Requires[number]["error"], R>
		/**
		 * The command derived from a fact: its name is the tag, its input is {@link FactInput}, and it appends that
		 * one event. For facts recorded from elsewhere, which have nothing to decide.
		 */
		readonly record: <
			const Tag extends EmittableTag<Reg> & Tags<Reg>,
			const Errors extends string = never,
		>(
			tag: Tag,
			options: {
				/** REQUIRED, as for any command. */
				readonly offline: boolean
				/** optional: default, the event's description. */
				readonly description?: string
				/** optional: default, none. The first step of the upgrade to a full command. */
				readonly requires?: (input: FactInput<Reg, Tag>) => ReadonlyArray<Required<string, Errors>>
			}
		) => CommandDefinition<
			Reg,
			S.Codec<FactInput<Reg, Tag>, FactInputEncoded<Reg, Tag>, EventStoreReader>,
			{ readonly [K in Uncapitalize<Tag>]: Tag },
			undefined,
			never,
			Tag,
			Tag,
			Errors
		>
	}
}

const camel = (tag: string) => tag.charAt(0).toLowerCase() + tag.slice(1)

const byOccurredAtThenId = (
	a: { readonly occurredAt: DateTime.Utc; readonly id: string },
	b: { readonly occurredAt: DateTime.Utc; readonly id: string }
): number => {
	const at = DateTime.toEpochMillis(a.occurredAt) - DateTime.toEpochMillis(b.occurredAt)
	return at !== 0 ? at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export const kit = <Reg extends SealedEventRegistry>(registry: Reg): Kit<Reg> => {
	const core = CoreModel.kit(registry) as CoreModel.Kit<any>

	const leaf = (tags: string | ReadonlyArray<string>, options: Record<string, unknown>): any => {
		const first = typeof tags === "string" ? tags : tags[0]!
		return {
			filter: core.Filter.tag(tags as never, options as never),
			tracesTo: (ancestor: string, path: { readonly via: string }) =>
				leaf(tags, {
					...options,
					tracesTo: {
						...(options["tracesTo"] as object),
						[targetOf(registry, first, path.via)]: { ids: [ancestor], via: path.via },
					},
				}),
			only: (...ids: ReadonlyArray<string>) => leaf(tags, { ...options, ids }),
			where: (equals: Record<string, unknown>) => {
				const tests = Object.entries(equals).map(([field, value]) => ({ "==": [{ var: field }, value] }))
				return leaf(tags, { ...options, payload: tests.length === 1 ? tests[0] : { and: tests } })
			},
		}
	}

	const build = (
		name: string,
		definition: {
			readonly description: string
			readonly offline: boolean
			readonly input: S.Top
			readonly requires?: (input: any) => ReadonlyArray<Required>
			readonly emits: ReadonlyArray<string>
			readonly handle: (input: any, chain: any, read: { readonly answers: any }) => unknown
		}
	): any => {
		let builder: any = core.Command.make(name, { offline: definition.offline })
			.withInput(definition.input.annotate({ description: definition.description }) as never)
			.emits(definition.emits as never)
		const requires = definition.requires
		for (const [index, required] of (requires?.(anyInput) ?? []).entries())
			builder = builder.require(required.name, required.description, (input: unknown) => {
				const now = requires!(input)[index]
				if (now?.name !== required.name)
					throw new Error(`Command "${name}": requires returned a different list for this input`)
				return now.params
			})
		const listed = requires?.(anyInput) ?? []
		return builder
			.handlerEffect(
				({ payload, filterResults }: { readonly payload: unknown; readonly filterResults: any }, chain: unknown) =>
					Effect.gen(function* () {
						// Each requirement over a query: its events as the command's context holds them, folded as
						// `Queries.run` folds them (in `(occurredAt, id)` order).
						const answers: Record<string, unknown> = {}
						for (const required of listed) {
							const over = (required.description as { readonly over?: CoreQuery }).over
							if (over === undefined) continue
							const events = yield* Stream.runCollect(
								filterResults.requirements[required.name][over.name] as Stream.Stream<StoredEvent<any, string>>
							)
							answers[required.name] = over.fold.run(Array.from(events).sort(byOccurredAtThenId))
						}
						const made = definition.handle(payload, chain, { answers })
						return yield* Effect.isEffect(made) ? made : Effect.succeed(made)
					})
			)
			.build()
	}

	return {
		Id: Object.assign((tag: string) => core.Id(tag), {
			existing: (tag: string) => eventIdSchema(registry, tag as never),
		}) as never,
		Filter: {
			tag: (tags) => leaf(tags, {}),
			or: (...parts) => core.Filter.or(...(parts.map(filterOf) as never)) as never,
			and: (...parts) => core.Filter.and(...(parts.map(filterOf) as never)) as never,
		},
		Query: {
			make: (name, definition) =>
				core.Query.make(name, {
					params: S.Struct(definition.params).annotate({ description: definition.description }),
					sources: ((params: never) => filterOf(definition.sources(params))) as never,
					fold: definition.fold as never,
					...(definition.bound === undefined ? {} : { bound: definition.bound }),
				}) as never,
		},
		Requirement: {
			make: (name, definition) => {
				const description = core.Requirement.make(
					{
						name,
						description: definition.description ?? name,
						errorTypeName: definition.otherwise.error,
						defaultMessage: definition.otherwise.message,
					},
					{ over: definition.over as never, holds: definition.holds as never }
				)
				return {
					name,
					error: definition.otherwise.error,
					description,
					for: (params) => ({ name, error: definition.otherwise.error, description, params }),
				}
			},
		},
		Command: {
			make: (name, definition) => build(name, { ...definition, input: S.Struct(definition.input) }),
			record: (tag, options) => {
				const event = registry.events[tag]!
				// Backlinks added later (optional today) are not part of the derived input: a command that fills
				// them is written out (the study, P8).
				const backlinks = Object.keys(event.backlinks).filter((key) => !isOptionalBacklink(event.backlinks[key]))
				const fields = (event.currentPayload as S.Struct<Fields>).fields
				const clash = backlinks.filter((key) => Object.hasOwn(fields, key))
				if (clash.length > 0)
					throw new Error(`Command.record: "${tag}" has a payload field and a backlink named ${clash.join(", ")}`)
				return build(tag, {
					description: options.description ?? `Records ${event.description ?? tag}.`,
					offline: options.offline,
					input: S.Struct({
						...fields,
						...Object.fromEntries(
							backlinks.map((key) => [key, eventIdSchema(registry, (event.backlinks[key] as string) as never)])
						),
					}),
					...(options.requires === undefined ? {} : { requires: options.requires }),
					emits: [tag],
					handle: (input: Record<string, unknown>, chain: any) =>
						chain.add(camel(tag), {
							tag,
							payload: Object.fromEntries(Object.keys(fields).map((key) => [key, input[key]])),
							backlinks: Object.fromEntries(backlinks.map((key) => [key, input[key]])),
						}),
				})
			},
		},
	}
}

// =====================================================================================================================
// P6. The model takes lists; rules say what the report says
// =====================================================================================================================

type ByName<Cs extends ReadonlyArray<AnyCommandDefinition>> = { readonly [D in Cs[number] as D["name"]]: D }

/** `underMerge`: the words `Verify`'s report prints for the two outcomes. */
export type UnderMerge = "holds" | "needsCoordination"
const merge = (underMerge: UnderMerge): CoreRule.Merge => (underMerge === "holds" ? "required" : "coordinated")

type RuleDefinition<P, A, Reg extends SealedEventRegistry, Holds> = {
	readonly over: CoreQuery<string, P, A, Reg>
	readonly forEach?: Tags<Reg>
	readonly holds: Holds
	readonly underMerge: UnderMerge
}

export const Rule = {
	always: <const Name extends string, P, A, Reg extends SealedEventRegistry>(
		name: Name,
		{ underMerge, ...definition }: RuleDefinition<P, A, Reg, (answer: A, params: P) => boolean>
	) => CoreRule.always(name, { ...definition, merge: merge(underMerge) }),
	stable: <const Name extends string, P, A, Reg extends SealedEventRegistry>(
		name: Name,
		{ underMerge, ...definition }: RuleDefinition<P, A, Reg, (change: CoreRule.Transition<A>, params: P) => boolean>
	) => CoreRule.stable(name, { ...definition, merge: merge(underMerge) }),
}

export const Model = {
	kit,
	/** A model from lists: the commands need no registry of their own, and no second list of their names. */
	make: <
		const Name extends string,
		Reg extends SealedEventRegistry,
		const Cs extends ReadonlyArray<AnyCommandDefinition>,
		const Qs extends ReadonlyArray<CoreQuery<string, any, any, any>>,
		const Rs extends ReadonlyArray<CoreRule.AnyRule> = readonly [],
	>(
		name: Name,
		definition: { readonly events: Reg; readonly commands: Cs; readonly queries: Qs; readonly rules?: Rs }
	): CoreModel.Model<Name, Reg, CommandRegistry<Reg, ByName<Cs>>, Qs, Rs> =>
		CoreModel.make(name, {
			registry: definition.events,
			commands: definition.commands.reduce(
				(commands: CommandRegistry<Reg, any>, command) => commands.add(command as never),
				new CommandRegistry(definition.events)
			) as CommandRegistry<Reg, ByName<Cs>>,
			queries: definition.queries,
			...(definition.rules === undefined ? {} : { rules: definition.rules }),
		} as never) as never,
}

/** The names of definitions, for `Api.make`'s `expose` (which takes names today): exposure by value. */
export const namesOf = <const Ds extends ReadonlyArray<{ readonly name: string }>>(definitions: Ds) =>
	definitions.map((definition) => definition.name) as { readonly [I in keyof Ds]: Ds[I]["name"] }

// =====================================================================================================================
// P7. `Commands.run`, beside `Queries.run`
// =====================================================================================================================

type SuccessOf<D> = D extends CommandDefinition<infer Reg, any, infer Named, infer Reply, any, any, any, any>
	? CommandSuccess<Reg, Named, Reply>
	: never
type ServicesOf<D> = D extends CommandDefinition<any, any, any, any, infer R, any, any, any> ? R : never
type RefusalOf<D> = D extends { readonly execute: (input: unknown) => Effect.Effect<Result.Result<any, infer E>, any, any> }
	? E
	: never
type FailureOf<D> = D extends { readonly execute: (input: unknown) => Effect.Effect<any, infer E, any> } ? E : never

export const Commands = {
	/**
	 * Runs a command: succeeds with what it appended, fails with its refusal. (`execute` keeps the refusal in the
	 * success channel for tracing; `run` is what application code calls.)
	 */
	run: <D extends AnyCommandDefinition>(
		command: D,
		input: S.Codec.Encoded<D["inputSchema"]>
	): Effect.Effect<SuccessOf<D>, RefusalOf<D> | FailureOf<D>, EventStore | ServicesOf<D>> =>
		Effect.flatMap(command.execute(input), (result) =>
			Result.isSuccess(result) ? Effect.succeed(result.success) : Effect.fail(result.failure)
		) as never,
}

export type { RequirementFailed }
