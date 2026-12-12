/**
 * BENCH-ONLY, not library source and not published: the part of the API ergonomics sketch
 * (`docs/architecture/api-ergonomics/sketch.ts`, copied at PR100) that the benchmark's new command styles are
 * written against until the library has the shapes (AE01). Copied as is, except the imports (from the source
 * tree, as every bench file) and the parts the styles do not use (P1 `define`, `domains`, `Rule`, `namesOf`,
 * P7 `Commands.run`), which are left out.
 *
 * Each later PR of the batch switches its style to the library and deletes its part here (README.md):
 *   AE03  P3: `PathsTo`, `Leaf`, `Source`, the kit's `Filter` (done in PR103: the kit's `Filter` is the library's)
 *   AE04  P4: `Refusal`, `refuse`, `Requirement`, `Required`; the kit's `Query` and `Requirement` (done in PR104:
 *         they are the library's; `Answers` stays, over the library's bound requirement, until AE05)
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
	Requirement as CoreRequirement,
	Rule as CoreRule,
} from "../../src/index.js"
import type { ErrorTypeNamesOf } from "../../src/CommandRegistry.js"
import type {
	AnyCommandDefinition,
	CommandDefinition,
	DraftEventChain,
	EmittableTag,
	EventIdBrand,
	EventStoreReader,
	FilterExpr,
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

type Tags<Reg extends SealedEventRegistry> = keyof Reg["events"] & string
type TargetsOf<B> = B extends { readonly target: infer T } ? (T extends ReadonlyArray<infer M> ? M : T) : B extends ReadonlyArray<infer M> ? M : B
/** The tags a query's sources select (P3's filters are the library's since PR103). */
type TagsFrom<Reg extends SealedEventRegistry, F> = Extract<TagsOfFilter<F>, Tags<Reg>>

// =====================================================================================================================
// P4 is the library's since PR104: `Requirement.make(name, { over, holds, otherwise })`, `refuse`, `.for(params)`
// =====================================================================================================================

/** A bound requirement (`R.for(params)`): what `requires` lists. */
type Required = CoreRequirement.AnyBound

/** The errors a bound requirement refuses with. */
type ErrorsOfBound<R> = R extends CoreRequirement.Bound<any, any, any, infer M, any> ? ErrorTypeNamesOf<M> : never

/**
 * P9. The answers the command's requirements read, by requirement name: the same answers they were checked
 * against, from the snapshot the command decides on. A handler uses them to fill backlinks it was not given.
 */
export type Answers<Rs extends ReadonlyArray<Required>> = {
	readonly [R in Rs[number] as R["requirement"]["name"]]: R extends CoreRequirement.Bound<any, any, any, any, infer A>
		? A
		: never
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
	readonly Filter: CoreModel.Kit<Reg>["Filter"]
	readonly Query: CoreModel.Kit<Reg>["Query"]
	readonly Requirement: CoreModel.Kit<Reg>["Requirement"]
	readonly refuse: CoreModel.Kit<Reg>["refuse"]
	readonly Command: {
		readonly make: <
			const Name extends string,
			In extends Fields,
			const Emits extends EmittableTag<Reg> & Tags<Reg>,
			C extends Satisfied<Reg>,
			const Requires extends ReadonlyArray<Required> = readonly [],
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
		) => Command<Reg, Name, S.Struct<In>, C, Emits, ErrorsOfBound<Requires[number]>, R>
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
				readonly requires?: (
					input: FactInput<Reg, Tag>
				) => ReadonlyArray<CoreRequirement.Bound<any, any, any, CoreRequirement.MetadataOf<string, Errors>, any>>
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
			builder = builder.require(required.requirement.name, required.requirement, (input: unknown) => {
				const now = requires!(input)[index]
				if (now?.requirement.name !== required.requirement.name)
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
							const over = required.requirement.over as CoreQuery | undefined
							if (over === undefined) continue
							const name = required.requirement.name
							const events = yield* Stream.runCollect(
								filterResults.requirements[name][over.name] as Stream.Stream<StoredEvent<any, string>>
							)
							answers[name] = over.fold.run(Array.from(events).sort(byOccurredAtThenId))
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
		Filter: core.Filter,
		Query: core.Query,
		Requirement: core.Requirement,
		refuse: core.refuse,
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
