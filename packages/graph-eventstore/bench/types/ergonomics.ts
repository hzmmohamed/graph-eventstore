/**
 * BENCH-ONLY, not library source and not published: the part of the API ergonomics sketch
 * (`docs/architecture/api-ergonomics/sketch.ts`, copied at PR100) that the benchmark's new command styles are
 * written against until the library has the shapes (AE01). Copied as is, except the imports (from the source
 * tree, as every bench file) and the parts the styles do not use (P1 `define`, `domains`, `Rule`, `namesOf`,
 * P7 `Commands.run`), which are left out.
 *
 * Each later PR of the batch switches its style to the library and deletes its part here (README.md):
 *   AE03  P3: `PathsTo`, `Leaf`, `Source`, the kit's `Filter`
 *   AE04  P4: `Refusal`, `refuse`, `Requirement`, `Required`, `Answers`; the kit's `Query` and `Requirement`
 *   AE05  P2: `Command.make` (the object form), `Id.existing`
 *   AE06  P5: `Command.record`, `FactInput`, `FactInputEncoded`
 *   AE07  P6: `Model.make` from lists
 * The file goes when the last of them lands.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { DateTime, Effect, Schema as S, Stream } from "effect"
import {
	CommandRegistry,
	eventIdSchema,
	isOptionalBacklink,
	Model as CoreModel,
	Rule as CoreRule,
} from "../../src/index.js"
import type {
	AnyCommandDefinition,
	CommandDefinition,
	DraftEventChain,
	EmittableTag,
	EventIdBrand,
	EventStoreReader,
	FilterAnd,
	FilterExpr,
	FilterOr,
	Fold,
	FoldKit,
	RequiredBacklinkKeys,
	Query as CoreQuery,
	SealedEventRegistry,
	StoredEvent,
	TagsOfFilter,
} from "../../src/index.js"

type Fields = S.Struct.Fields
type Simplify<T> = { [K in keyof T]: T[K] } & {}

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
