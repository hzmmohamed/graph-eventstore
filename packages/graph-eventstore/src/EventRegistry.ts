import { Effect, Option, SchemaGetter, SchemaIssue, Predicate, Schema as S } from "effect"
import * as Schema from "effect/Schema"

import { OccurrenceNonceSchema, RESERVED_PAYLOAD_MEMBERS } from "./EventHash.js"
import { resolveCommutes } from "./CommutativityPath.js"

import type { BacklinkMigrationSpec, ClosureNodeSingle } from "./BacklinkMigration.js"
import type { CommutativityRule, CommutesOption } from "./CommutativityPath.js"
import type { DistributedEventIdBrand } from "./GraphNode.js"

/**
 * A schema with no service requirements (v3's `SchemaNoContext`).
 * Payload schemas are decoded by the stores with nothing in context.
 */
// `unknown` instead of `any` here makes every concrete payload's `.Type` collapse to `unknown`
// for every reader (confirmed: tsgo TS18046/TS2571 on `delivered.event.payload`,
// `parentNode.payload` in the Postgres/KV store tests) wherever the specific schema isn't known.
// `any` here is the type-erasure boundary itself, not a shortcut around it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
export type SchemaNoContext = Schema.Codec<any, any, never, never>

export const EventTagSchema = Schema.Trimmed.check(Schema.isNonEmpty())

// ============================================================================
// Optional Backlinks
// ============================================================================

const OptionalBacklinkBrand: unique symbol = Symbol.for("graph-eventstore/OptionalBacklinkBrand")

/**
 * Branded type marking a backlink as optional in the schema.
 * Created only via the `opt()` callback in `.add()` or internally by `.addBacklink()`.
 */
export type OptionalBacklink<T extends string> = {
	readonly [OptionalBacklinkBrand]: true
	/** One tag, or the member tags of a union target (`addBacklink` with an array). */
	readonly target: T | ReadonlyArray<T>
}

/** Internal constructor for OptionalBacklink markers. */
function mkOptional<T extends string>(target: T | ReadonlyArray<T>): OptionalBacklink<T> {
	return { [OptionalBacklinkBrand]: true, target }
}

/**
 * Unwrap: if T is OptionalBacklink<Tag>, return Tag. Otherwise return T unchanged.
 */
export type UnwrapBacklinkTarget<T> = T extends OptionalBacklink<infer Tag> ? Tag : T

/** The tag(s) an `addBacklink` target names: the tag itself, or an array's members. */
type TargetTags<Target> = Target extends readonly (infer Tag extends string)[] ? Tag : Target & string

/**
 * The schema a writer's payload is checked against: the event's current shape
 * (`currentPayload`) when it has one, else `payload`. A revised event's
 * `payload` is the read schema, whose Encoded side is `unknown` (it accepts
 * previous shapes), so typing writes against it would accept anything.
 */
export type WritePayloadSchema<Definition> = Definition extends {
	readonly currentPayload: infer Current extends Schema.Top
}
	? Current
	: Definition extends { readonly payload: infer Payload }
		? Payload
		: never

/** The encoded payload a writer supplies for an event definition. */
export type WritePayloadEncoded<Definition> = Schema.Codec.Encoded<WritePayloadSchema<Definition>>

/**
 * Extract keys of a backlinks record that are required (not wrapped in OptionalBacklink).
 */
export type RequiredBacklinkKeys<Backlinks extends Record<string, unknown>> = {
	[K in keyof Backlinks]: Backlinks[K] extends OptionalBacklink<string> ? never : K
}[keyof Backlinks]

/**
 * Extract keys of a backlinks record that are optional (wrapped in OptionalBacklink).
 */
export type OptionalBacklinkKeys<Backlinks extends Record<string, unknown>> = {
	[K in keyof Backlinks]: Backlinks[K] extends OptionalBacklink<string> ? K : never
}[keyof Backlinks]

/**
 * Runtime check: is this value an OptionalBacklink marker?
 */
export function isOptionalBacklink(value: unknown): value is OptionalBacklink<string> {
	return (
		typeof value === "object" &&
		value !== null &&
		Predicate.hasProperty(value, OptionalBacklinkBrand) &&
		value[OptionalBacklinkBrand] === true
	)
}

/** The tags a backlink definition (`backlinks[key]` of a registered event) may point at. */
export const backlinkTargets = (definition: unknown): ReadonlyArray<string> => {
	const raw = isOptionalBacklink(definition) ? definition.target : definition
	return Array.isArray(raw) ? (raw as ReadonlyArray<string>) : typeof raw === "string" ? [raw] : []
}

/**
 * Is the backlink a union — declared with an array, required or optional? Its
 * parent may be any member, and `backlink_paths` keys it by `[Tag]`.
 */
export const isUnionBacklink = (definition: unknown): boolean =>
	Array.isArray(isOptionalBacklink(definition) ? definition.target : definition)

/** The tag a ghost over this backlink carries: one tag, or the members joined by " | ". */
export const ghostTagOf = (definition: unknown): string => backlinkTargets(definition).join(" | ")

/**
 * `backlinks[key]` on an event tagged `tag` declares the tag(s) its target
 * may carry. Given the target's *actual* tag, this returns the declared
 * tags when `actualTag` is not among them — the backlink's KIND is wrong,
 * even though (by the time this is worth calling) its existence already
 * checked out. `undefined` when the key declares nothing to check (an
 * undeclared key — a different bug, not this one) or `actualTag` is one of
 * the declared tags.
 */
export const backlinkTagMismatch = (
	registry: SealedEventRegistry,
	tag: string,
	key: string,
	actualTag: string
): ReadonlyArray<string> | undefined => {
	const declared = backlinkTargets(registry.events[tag]?.backlinks[key])
	return declared.length > 0 && !declared.includes(actualTag) ? declared : undefined
}

/**
 * Type for the `opt` callback parameter in the backlinks callback form.
 * Constrains to registered event tags for autocomplete and type safety.
 */
type OptFn<RegisteredEvents> = <T extends keyof RegisteredEvents & string>(
	tag: T
) => OptionalBacklink<T>

/**
 * The payload members the id format reserves (`docs/spec/event-id.md` §2):
 * `$nonce` and `$personal` are declared by the registry in the payload schemas
 * it builds (identity modes, ID03; personal fields, PD02), never by a tag's own
 * schema, so a stored `$nonce` or commitment always means what the spec says.
 */
const refuseReservedMembers = (method: string, tag: string, payload: unknown): void => {
	const fields = (payload as { readonly fields?: unknown }).fields
	if (typeof fields !== "object" || fields === null) return
	const reserved = RESERVED_PAYLOAD_MEMBERS.filter((name) => Object.hasOwn(fields, name))
	if (reserved.length > 0) {
		throw new Error(
			`EventRegistry.${method}: "${tag}" declares ${reserved.map((name) => `"${name}"`).join(", ")}, a payload member the id format reserves`
		)
	}
}

// ============================================================================
// Identity modes (`docs/spec/event-id.md` §5, DR-05)
// ============================================================================

/**
 * How a tag's id is formed (`docs/spec/event-id.md` §5, DR-05):
 *
 * - `"content"` (the default): the id is the content's; equal content is one event.
 * - `"content-per-run"`: as `"content"`; a personal field's salts come from the
 *   command run's seed, so equal content from two runs is two events.
 * - `"occurrence"`: the payload gains `$nonce`, derived from the run's seed and
 *   the event's place in its chain (§4.1), so each recording is its own event
 *   while a retry of the same run keeps its ids.
 * - `{ key: [...] }`: as `"content"`; the named non-personal payload fields
 *   (and the backlinks) are what make two recordings one fact.
 */
export type IdentityMode = "content" | "content-per-run" | "occurrence" | { readonly key: ReadonlyArray<string> }

/** JSON Pointer (RFC 6901) segment escaping. */
const pointerSegment = (key: string): string => key.replaceAll("~", "~0").replaceAll("/", "~1")

/**
 * The personal fields a payload schema declares, as JSON Pointers: the members
 * whose schema is a `$personal` commitment (`PersonalCommitment`, which
 * `Personal.field` (PD02) puts in place of the field's schema). An array
 * element is `*`.
 */
export const personalFieldsOf = (schema: unknown, path = ""): ReadonlyArray<string> => {
	// A schema may be a function (a class schema) as well as an object.
	if ((typeof schema !== "object" && typeof schema !== "function") || schema === null) return []
	const node = schema as {
		readonly ast?: { readonly _tag?: string; readonly annotations?: { readonly identifier?: unknown } }
		readonly fields?: unknown
		readonly schema?: unknown
		readonly value?: unknown
	}
	if (node.ast?.annotations?.identifier === "PersonalCommitment") return [path]
	if (typeof node.fields === "object" && node.fields !== null) {
		return Object.entries(node.fields).flatMap(([key, field]) => personalFieldsOf(field, `${path}/${pointerSegment(key)}`))
	}
	if (node.ast?._tag === "Arrays") return personalFieldsOf(node.value, `${path}/*`)
	// An optional member's wrapper.
	if (node.schema !== undefined) return personalFieldsOf(node.schema, path)
	return []
}

/** A copy of the mode the caller gave (`"content"` when absent), its key list included. */
const normalizeIdentity = (identity: IdentityMode | undefined): IdentityMode =>
	identity === undefined ? "content" : typeof identity === "object" ? { key: [...identity.key] } : identity

/** A key names the tag's payload fields or backlinks, never a personal field. */
const checkIdentityKey = (
	tag: string,
	identity: IdentityMode,
	payload: { readonly fields: Readonly<Record<string, unknown>> },
	backlinks: object
): void => {
	if (typeof identity !== "object") return
	const personal = new Set(personalFieldsOf(payload).map((pointer) => pointer.split("/")[1]))
	for (const name of identity.key) {
		if (!Object.hasOwn(payload.fields, name) && !Object.hasOwn(backlinks, name)) {
			throw new Error(`EventRegistry: "${tag}"'s identity key names "${name}", which is neither a payload field nor a backlink`)
		}
		if (personal.has(name)) {
			throw new Error(`EventRegistry: "${tag}"'s identity key names "${name}", a personal field; a key names non-personal fields`)
		}
	}
}

/**
 * An occurrence tag's payload schema declares the reserved `$nonce` member
 * (`docs/spec/event-id.md` §2, §5): optional, because the writer never gives
 * it; the append fills it in before hashing, and every stored payload has it.
 */
const withOccurrenceNonce = <Payload extends Schema.Struct<Schema.Struct.Fields>>(
	identity: IdentityMode,
	payload: Payload
): Payload =>
	identity === "occurrence"
		? // The runtime schema gains `$nonce`; the declared type stays the writer's
			// payload, which never names it.
			(payload.mapFields((fields) => ({ ...fields, $nonce: S.optionalKey(OccurrenceNonceSchema) })) as unknown as Payload)
		: payload

/** The identity mode of `tag` (`"content"` when it declares none). */
export const identityOf = (registry: SealedEventRegistry, tag: string): IdentityMode =>
	registry.events[tag]?.identity ?? "content"

/**
 * The `seal()` lint (`docs/spec/event-id.md` §4.1, §5; DR-05), one message per
 * broken rule, each naming the tag and the fix:
 *
 * 1. a tag with no actor backlink declares `"occurrence"` or a key, since
 *    equal content recorded twice would otherwise be one event;
 * 2. a tag with a personal field declares a key or `"content-per-run"` (or
 *    `"occurrence"`), since its salts make content identity hold per run only.
 *
 * Deprecated tags are skipped: nothing appends them any more.
 */
const identityLint = (definition: {
	readonly tag: string
	readonly payload: unknown
	readonly currentPayload?: unknown
	readonly identity?: IdentityMode
	readonly actorBacklinks?: ReadonlyArray<string>
	readonly deprecation?: DeprecationInfo
}): ReadonlyArray<string> => {
	if (definition.deprecation !== undefined) return []
	const identity = definition.identity ?? "content"
	const tag = definition.tag
	const refusals: Array<string> = []
	if ((definition.actorBacklinks ?? []).length === 0 && (identity === "content" || identity === "content-per-run")) {
		refusals.push(
			`"${tag}" has no actor backlink, so two recordings of equal content would be one event: ` +
				`declare identity: "occurrence" (each recording is its own event) or identity: { key: [...] } ` +
				`(the fields that make it one fact), or name its actor backlink in actorBacklinks`
		)
	}
	const personal = personalFieldsOf(definition.currentPayload ?? definition.payload)
	if (personal.length > 0 && identity === "content") {
		refusals.push(
			`"${tag}" has a personal field (${personal.join(", ")}), whose salts differ per command run: ` +
				`declare identity: { key: [...] } over non-personal fields, or acknowledge identity: "content-per-run"`
		)
	}
	return refusals
}

/**
 * Adds (or overwrites) one entry on a record, keyed by `key`, and returns the
 * exact type `R` the caller's method declares as its return type.
 *
 * TS limitation: a computed property key typed by a generic (`{ [key]:
 * value }` with `key: string`) widens to an index signature (`{ [x: string]:
 * V }`), never the mapped-over-one-key type (`{ [K in Tag]: V }`) every
 * `EventRegistry` mutator method declares as its return type, so the object
 * literal itself never typechecks against it. Confirmed by removing the
 * cast: tsgo TS2322, "Type '... { [x: string]: V } ...' is not assignable to
 * type '... { [K in Tag]: V } ...'". Each mutator also carries its own gap
 * between this internal literal and its public return shape — `.add()`'s
 * runtime object also carries `commutes` bookkeeping the per-event type
 * never declares, and its `description` is typed required in the
 * return shape (every real caller supplies them) though the input type
 * allows omitting them; `.addBacklink()`/`.addRules()` similarly carry
 * `backlinkMigrations`/`commutes` fields the record type doesn't model. None
 * of that changes what a caller may pass in or read back — it is this one
 * assertion, reviewed once here instead of once per mutator, from the
 * literal actually built to the shape the mutator promises.
 */
function withEntry<T, R>(record: T, key: string, value: unknown): R {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see doc comment: TS2322 computed-key widening
	return { ...record, [key]: value } as any
}

/**
 * What a registry holds per tag: the constraint of {@link EventRegistry} and
 * {@link SealedEventRegistry} (and the default of the latter).
 */
export type RegistryEvents = Record<
	string,
	{
		tag: string
		payload: SchemaNoContext
		currentPayload?: Schema.Struct<Schema.Struct.Fields>
		backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
		description: string
		/** The tag's domain: a label for documentation and the domain map, never read at run time. */
		domain?: string
		// Bookkeeping the per-call mutator return types don't model (every
		// `.add`/`.addBacklink`/`.addRules`/`.deprecate` definition carries
		// some of these at runtime; declaring them here as optional lets
		// readers access them without a cast).
		commutes?: ReadonlyArray<CommutativityRule>
		backlinkMigrations?: ReadonlyArray<BacklinkMigrationSpec>
		deprecation?: DeprecationInfo
		/** The index of the current payload revision: 0 from `.add`, one more per `.revisePayload`. */
		revision?: number
		/** How the tag's id is formed (`docs/spec/event-id.md` §5); absent means `"content"`. */
		identity?: IdentityMode
		/** The backlinks that name the act's actor; read by the `seal()` identity lint. */
		actorBacklinks?: ReadonlyArray<string>
	}
>

/** The options of `revisePayload` on a registry holding `Events`. */
export type RevisePayloadOptions<
	Events extends RegistryEvents,
	Tag extends keyof Events & string,
	NewPayload extends Schema.Struct<Schema.Struct.Fields>,
> = {
	payload: NewPayload
	upcast: (old: Schema.Schema.Type<Events[Tag]["payload"]>) => Schema.Schema.Type<NewPayload>
}

/** `Events` after `revisePayload(tag, { payload: NewPayload, … })`. */
export type RevisedEvents<
	Events extends RegistryEvents,
	Tag extends keyof Events & string,
	NewPayload extends Schema.Struct<Schema.Struct.Fields>,
> = Omit<Events, Tag> & {
	[K in Tag]: Omit<Events[Tag], "payload" | "currentPayload"> & {
		payload: Schema.Codec<
			Schema.Schema.Type<NewPayload>,
			// The previous-shape branch decodes from raw input.
			unknown
		>
		currentPayload: NewPayload
	}
}

/** The options of `addBacklink` on a registry holding `Events`. */
export type AddBacklinkOptions<
	Events extends RegistryEvents,
	Tag extends keyof Events & string,
	Key extends string,
	Target extends (keyof Events & string) | readonly (keyof Events & string)[],
	Req extends boolean,
> = {
	key: Key
	target: Target
	required?: Req
	migrate: (event: ClosureNodeSingle<Events, Tag>) => Effect.Effect<
		Req extends true
			? DistributedEventIdBrand<TargetTags<Target>>
			: Option.Option<DistributedEventIdBrand<TargetTags<Target>>>,
		unknown,
		// Closure-only: no services. Following `event.backlinks` needs none.
		never
	>
}

/**
 * `Events` after `addBacklink(tag, { key: Key, target: Target, required: Req })`.
 * An intersection, not `Omit<…> & …`: adding a key only adds to the
 * definition (`backlinks` intersects to old & new), and intersections stay
 * flat where each `Omit` nests the registry type a level deeper.
 */
export type WithBacklink<
	Events extends RegistryEvents,
	Tag extends keyof Events & string,
	Key extends string,
	Target,
	Req extends boolean,
> = Events & {
	[K in Tag]: {
		backlinks: {
			[K2 in Key]: Req extends true ? Target : OptionalBacklink<TargetTags<Target>>
		}
	}
}

/** The options of `deprecate`. */
export type DeprecateOptions<SupersededBy extends string> = {
	readonly reason: string
	readonly supersededBy?: ReadonlyArray<SupersededBy>
}

/** `Events` after `deprecate(tag, …)`: an intersection, as for {@link WithBacklink}. */
export type WithDeprecation<Events extends RegistryEvents, Tag extends string, SupersededBy extends string> = Events & {
	[K in Tag]: {
		readonly deprecation: DeprecationInfo<SupersededBy>
	}
}

export class EventRegistry<
	// `{}`, so `new EventRegistry()` starts with no tags (and `.add` narrows
	// from there); `SealedEventRegistry`'s default is the wide record.
	RegisteredEvents extends RegistryEvents = {},
> {
	constructor(readonly events: RegisteredEvents = {} as RegisteredEvents) {}

	add<
		Tag extends string,
		Payload extends Schema.Struct<Schema.Struct.Fields>,
		Links extends Record<
			string,
			| (keyof RegisteredEvents & string)
			| readonly (keyof RegisteredEvents & string)[]
			| OptionalBacklink<keyof RegisteredEvents & string>
		>,
	>(
		tag: Tag,
		options: {
			/** The tag's domain: an optional label for documentation and the domain map. */
			domain?: string
			description?: string
			payload: Payload
			/**
			 * How the tag's id is formed (`docs/spec/event-id.md` §5, DR-05); `"content"` when absent.
			 * `"occurrence"` adds a `$nonce` derived from the command run's seed, so two recordings
			 * of equal content are two events; `{ key: [...] }` names the payload fields (and
			 * backlinks) that make two recordings one fact. `seal()` lints the choice.
			 */
			identity?: IdentityMode
			/**
			 * The backlinks that name the act's actor (identity decision 4): a tag with one may keep
			 * `"content"` identity. Until actor-marked backlinks land (I02), this is how the
			 * `seal()` lint knows a backlink is an actor's.
			 */
			actorBacklinks?: ReadonlyArray<keyof Links & string>
			// The plain form forbids optional markers (they come from `opt`): its
			// values are strings or arrays, and `Links`' constraint already makes
			// them registered tags. Intersecting with the tag union itself instead
			// would cross the two tag unions (n² members), and TypeScript refuses
			// past 100,000 (TS2590), which a registry of a few hundred tags reaches.
			backlinks:
				| (Links & Record<string, string | readonly string[]>)
				| ((opt: OptFn<RegisteredEvents>) => Links)
			commutes?: CommutesOption<
				RegisteredEvents & {
					[K in Tag]: {
						tag: Tag
						payload: Payload
						backlinks: Links
						description: string
					}
				},
				Tag
			>
		}
	): EventRegistry<
		RegisteredEvents & {
			[K in Tag]: {
				tag: Tag
				payload: Payload
				currentPayload: Payload
				backlinks: Links
				description: string
				domain?: string
				revision: number
				identity: IdentityMode
				actorBacklinks: ReadonlyArray<string>
			}
		}
	> {
		if (Object.hasOwn(this.events, tag)) {
			throw new Error(`EventRegistry.add: "${tag}" is already registered`)
		}
		refuseReservedMembers("add", tag, options.payload)
		// Resolve backlinks — plain record or callback
		const resolvedBacklinks: Links =
			typeof options.backlinks === "function" ? options.backlinks(mkOptional) : options.backlinks
		const resolvedCommutes = resolveCommutes(options.commutes)
		const identity = normalizeIdentity(options.identity)
		const actorBacklinks = [...(options.actorBacklinks ?? [])]
		for (const key of actorBacklinks) {
			if (!Object.hasOwn(resolvedBacklinks, key)) {
				throw new Error(`EventRegistry.add: "${tag}" names "${key}" as an actor backlink, but declares no backlink "${key}"`)
			}
		}
		checkIdentityKey(tag, identity, options.payload, resolvedBacklinks)
		const payload = withOccurrenceNonce(identity, options.payload)

		return new EventRegistry(
			withEntry<
				RegisteredEvents,
				RegisteredEvents & {
					[K in Tag]: {
						tag: Tag
						payload: Payload
						currentPayload: Payload
						backlinks: Links
						description: string
						domain?: string
						revision: number
						identity: IdentityMode
						actorBacklinks: ReadonlyArray<string>
					}
				}
			>(this.events, tag, {
				tag,
				domain: options.domain,
				description: options.description,
				payload,
				currentPayload: payload,
				backlinks: resolvedBacklinks,
				commutes: resolvedCommutes,
				revision: 0,
				identity,
				actorBacklinks,
			})
		)
	}

	/**
	 * Appends a payload revision to an existing event's revision chain.
	 *
	 * The type parameter `RegisteredEvents` updates to reflect the new payload type.
	 *
	 * At runtime the event's `payload` becomes a read schema:
	 * `Union(newPayload, previous → upcast)`, where `previous` is the event's
	 * read schema before this revision. Every store decodes stored rows with
	 * `events[tag].payload` (contract rule 4), so payloads persisted in an older
	 * shape decode through `upcast` into the new shape (in memory — rows are
	 * never rewritten), while current-shape payloads decode and encode unchanged
	 * (the first union member matches first). Encoding back to a previous shape
	 * is forbidden.
	 *
	 * The previous-shape branch only accepts input that genuinely has the
	 * previous shape: raw input carrying any key the revision adds (new fields
	 * minus the prior `currentPayload` fields) is rejected there, so an invalid
	 * current-shape payload fails to decode instead of silently upcasting. A
	 * revision that adds no keys (a pure type change) has no such guard — any
	 * input the first member rejects is tried against the previous shape.
	 * A revision that adds only optional fields never upcasts: old rows already
	 * match the first member.
	 *
	 * The revised `payload` is typed as `Schema<Type<New>, unknown>`
	 * — not a Struct — so `.fields` / `.ast` introspection on it fails to
	 * compile. `currentPayload` holds the plain new Struct: use it for the write
	 * shape (decoding writer inputs, reading `.fields`, walking the AST). Use
	 * `payload` only to read stored rows. A decoded old row re-encodes in the NEW
	 * shape, so it no longer hashes to its id: to transmit or re-hash an existing
	 * event use the node's `encodedPayload` (the stored bytes) instead.
	 *
	 * Revisions compose: revising twice chains the upcasts, since the second
	 * revision's `previous` is the first revision's read schema.
	 *
	 * This method is append-only — old revisions are never deleted.
	 *
	 * @example
	 * ```typescript
	 * registry
	 *   .add("ProjectCreated", {
	 *     payload: S.Struct({ name: S.NonEmptyString }),
	 *     backlinks: { organizationCreation: "OrganizationCreated" }
	 *   })
	 *   .revisePayload("ProjectCreated", {
	 *     payload: S.Struct({ name: S.NonEmptyString, description: S.String }),
	 *     upcast: (old) => ({ ...old, description: "" })
	 *   })
	 * ```
	 */
	revisePayload<
		Tag extends keyof RegisteredEvents & string,
		NewPayload extends Schema.Struct<Schema.Struct.Fields>,
	>(
		tag: Tag,
		options: RevisePayloadOptions<RegisteredEvents, Tag, NewPayload>
	): EventRegistry<RevisedEvents<RegisteredEvents, Tag, NewPayload>> {
		refuseReservedMembers("revisePayload", tag, options.payload)
		const identity = this.events[tag].identity ?? "content"
		checkIdentityKey(tag, identity, options.payload, this.events[tag].backlinks)
		const revised = withOccurrenceNonce(identity, options.payload)
		const previous: SchemaNoContext = this.events[tag].payload
		const priorFields: Readonly<Record<string, unknown>> =
			this.events[tag].currentPayload?.fields ?? {}
		const addedKeys = Object.keys(revised.fields).filter(
			(key) => !Predicate.hasProperty(priorFields, key)
		)
		const hasAddedKey = (input: unknown): boolean =>
			addedKeys.some((key) => Predicate.hasProperty(input, key))
		const currentShape = S.toType(revised)
		const decodePrevious = S.decodeUnknownEffect(previous)
		const upcastMember = S.Unknown.pipe(
			S.decodeTo(currentShape, {
				decode: SchemaGetter.transformEffect((input: unknown) =>
					hasAddedKey(input)
						? Effect.fail(
								new SchemaIssue.InvalidValue(
									{
										message: `not a previous payload shape: has a key added by the revision (${addedKeys.join(", ")})`,
									},
									input
								)
							)
						: decodePrevious(input).pipe(
								Effect.mapError((error) => error.issue),
								Effect.map((old) =>
									options.upcast(old as Schema.Schema.Type<RegisteredEvents[Tag]["payload"]>)
								)
							)
				),
				// Writers always encode the current shape (the first union member
				// matches first); encoding back to a previous shape is never needed.
				encode: SchemaGetter.transformEffect(
					(value: NewPayload["Type"]): Effect.Effect<unknown, SchemaIssue.Issue> =>
						Effect.fail(
							new SchemaIssue.Forbidden({ message: "previous payload shapes are read-only" }, value)
						)
				),
			})
		)
		const readSchema = S.Union([revised, upcastMember])
		return new EventRegistry(
			withEntry<RegisteredEvents, RevisedEvents<RegisteredEvents, Tag, NewPayload>>(this.events, tag, {
				...this.events[tag],
				payload: readSchema,
				currentPayload: revised,
				revision: (this.events[tag].revision ?? 0) + 1,
			})
		)
	}

	/**
	 * Adds a single backlink to an existing event definition.
	 *
	 * Events written from now on carry the key (the type level requires it for
	 * `required: true`). Events stored BEFORE — whose bytes and content-addressed
	 * ids can never change — get it at read time from `migrate`, in every store:
	 * a read event's `parents` presents it as if stored, while the stored form
	 * (`EncodedEventNode.parents`) keeps the record for re-hashing and sync.
	 *
	 * `migrate` sees ONLY the event's causal past: a {@link ClosureNodeSingle}
	 * whose `backlinks` follow the event's own backlinks, ancestor to ancestor.
	 * Its environment is empty — no `EventStoreReader`, no other service — so it
	 * cannot look sideways, and every replica holding the event (which always
	 * holds its closure) derives the same backlink. It never writes. The result
	 * is checked at read time: it must be an event of `target` (of one of its
	 * members, for a union) in the event's causal past, or the read fails.
	 *
	 * `target` is one tag or a readonly array of tags. An array adds a union
	 * backlink, exactly like an array in `.add` (`.narrow()` in path builders,
	 * polymorphic ghosts); `migrate` returns an id branded as any member, and
	 * the store reads which member it is from the event it names.
	 *
	 * - `required: true` — `migrate` returns the id for every pre-existing event.
	 *   Readers get the id in `parents`; writers must supply the key.
	 * - `required: false` (default) — `migrate` returns `Option`; `none` leaves
	 *   the backlink absent from `parents`.
	 *
	 * Migrations of one tag run in registration order: a later `migrate` sees
	 * the keys derived by earlier ones.
	 *
	 * @example
	 * ```typescript
	 * registry
	 *   .add("OnboardSurveyStarted", {
	 *     payload: S.Struct({}),
	 *     backlinks: { tripAddition: "TripDocumented" }
	 *   })
	 *   .addBacklink("OnboardSurveyStarted", {
	 *     key: "network",
	 *     target: "NetworkCreated",
	 *     required: true,
	 *     // The trip's network: reached through the event's own backlinks.
	 *     migrate: (event) =>
	 *       event.backlinks.tripAddition.pipe(
	 *         Effect.map((trip) => trip.parents.network)
	 *       ),
	 *   })
	 * ```
	 */
	addBacklink<
		Tag extends keyof RegisteredEvents & string,
		Key extends string,
		const Target extends
			| (keyof RegisteredEvents & string)
			| readonly (keyof RegisteredEvents & string)[],
		Req extends boolean = false,
	>(
		tag: Tag,
		options: AddBacklinkOptions<RegisteredEvents, Tag, Key, Target, Req>
	): EventRegistry<WithBacklink<RegisteredEvents, Tag, Key, Target, Req>> {
		return addBacklinkTo(this, tag, options, "registration")
	}

	/**
	 * Adds commutativity rules to an existing event.
	 *
	 * Rules are checked when an event is appended, never against stored events,
	 * so they can be added at any time. Use this for rules over keys that
	 * `addBacklink` added — `.add`'s path builder cannot see them, since they
	 * are registered later. Events appended from now on must satisfy them;
	 * stored events are not rechecked. The registry type is unchanged.
	 *
	 * @example
	 * ```typescript
	 * registry
	 *   .addBacklink("SessionScheduled", { key: "terminal", target: "Terminal", required: true, migrate })
	 *   .addRules("SessionScheduled", (path, rule) => [
	 *     rule(path.route.originTerminal, path.terminal),
	 *   ])
	 * ```
	 */
	addRules<Tag extends keyof RegisteredEvents & string>(
		tag: Tag,
		commutes: CommutesOption<RegisteredEvents, Tag>
	): EventRegistry<RegisteredEvents> {
		const previous: ReadonlyArray<CommutativityRule> = this.events[tag].commutes ?? []
		return new EventRegistry(
			withEntry<RegisteredEvents, RegisteredEvents>(this.events, tag, {
				...this.events[tag],
				commutes: [...previous, ...resolveCommutes(commutes)],
			})
		)
	}

	/**
	 * Retires an event: it can no longer be emitted, but stays readable.
	 *
	 * - Type level: the tag drops out of `EmittableTag`, so `DraftEventChain`'s
	 *   `add` and a command's `.emits([...])` reject it.
	 * - Runtime: every store's `append` fails with `DeprecatedEventEmitted`
	 *   for a chain containing it. Replicated events (`insertReplicatedEvent`)
	 *   are still accepted — an offline device running an older build may
	 *   hold some — and stored ones decode, query and subscribe as before.
	 * - Metadata: `registry.events[tag].deprecation` (`reason`,
	 *   `supersededBy`) for documentation.
	 *
	 * @example
	 * ```typescript
	 * registry.deprecate("RouteCoverageTargetSet_v1", {
	 *   reason: "superseded by coverage assertions and the solver",
	 *   supersededBy: ["RouteCoverageAsserted_v1"],
	 * })
	 * ```
	 */
	deprecate<
		Tag extends keyof RegisteredEvents & string,
		const SupersededBy extends keyof RegisteredEvents & string = never,
	>(tag: Tag, options: DeprecateOptions<SupersededBy>): EventRegistry<WithDeprecation<RegisteredEvents, Tag, SupersededBy>> {
		const deprecation: DeprecationInfo<SupersededBy> = {
			reason: options.reason,
			supersededBy: options.supersededBy ?? [],
		}
		return new EventRegistry(
			withEntry<RegisteredEvents, WithDeprecation<RegisteredEvents, Tag, SupersededBy>>(this.events, tag, {
				...this.events[tag],
				deprecation,
			})
		)
	}

	/**
	 * Seals the registry: returns its read-only surface.
	 *
	 * The result is a new, frozen object holding `events` and nothing else: `.add()`, `.revisePayload()`,
	 * `.addBacklink()`, `.addRules()`, `.deprecate()` and `.seal()` are absent
	 * at run time as well as in the type. The `events` record, each definition and its `backlinks`, `commutes`,
	 * `backlinkMigrations` and `deprecation` are frozen. The registry `seal` is
	 * called on is left usable (it never mutates what it holds).
	 *
	 * It refuses (throws, listing every refusal) a registry whose identity modes
	 * break the lint of `docs/spec/event-id.md` §5: a tag with no actor backlink
	 * (`actorBacklinks`) needs `identity: "occurrence"` or `{ key: [...] }`; a tag
	 * with a personal field needs a key or `"content-per-run"`.
	 *
	 * @example
	 * ```typescript
	 * const sealed = registry
	 *   .add("ProjectCreated", { ... })
	 *   .add("TaskAdded", { ... })
	 *   .seal()
	 *
	 * sealed.add(...)           // Type error, and `add` is undefined at run time
	 * sealed.events.TaskAdded  // OK
	 * ```
	 */
	seal(): SealedEventRegistry<RegisteredEvents> {
		const refusals = Object.values(this.events).flatMap(identityLint)
		if (refusals.length > 0) {
			throw new Error(`EventRegistry.seal: identity lint (docs/spec/event-id.md §5):\n${refusals.map((r) => `  - ${r}`).join("\n")}`)
		}
		for (const definition of Object.values(this.events)) {
			Object.freeze(definition.backlinks)
			if (definition.actorBacklinks !== undefined) Object.freeze(definition.actorBacklinks)
			if (typeof definition.identity === "object") Object.freeze(definition.identity.key)
			if (definition.commutes !== undefined) Object.freeze(definition.commutes)
			if (definition.backlinkMigrations !== undefined) Object.freeze(definition.backlinkMigrations)
			if (definition.deprecation !== undefined) {
				Object.freeze(definition.deprecation.supersededBy)
				Object.freeze(definition.deprecation)
			}
			Object.freeze(definition)
		}
		const sealed: SealedEventRegistry<RegisteredEvents> = {
			events: Object.freeze(this.events),
		}
		return Object.freeze(sealed)
	}

}

/** The tags `from` reaches through backlinks, as a path from `from` to `to` (both included), or none. */
const backlinkPath = (events: RegistryEvents, from: string, to: string): ReadonlyArray<string> | undefined => {
	const seen = new Set<string>()
	const walk = (tag: string): ReadonlyArray<string> | undefined => {
		if (tag === to) return [tag]
		if (seen.has(tag)) return undefined
		seen.add(tag)
		for (const parent of Object.values(events[tag]?.backlinks ?? {}).flatMap(backlinkTargets)) {
			const rest = walk(parent)
			if (rest !== undefined) return [tag, ...rest]
		}
		return undefined
	}
	return walk(from)
}

/**
 * `addBacklink`, for both ways of building a registry. `"registration"` (the
 * `.add` chain) keeps the definition order a topological order of the
 * backlink graph: a target registered after `tag` is refused. `"acyclic"`
 * (`Registry.define`, whose order is not the author's) refuses only a target
 * that already traces back to `tag`, naming the cycle.
 *
 * @internal
 */
export function addBacklinkTo<
	RegisteredEvents extends RegistryEvents,
	Tag extends keyof RegisteredEvents & string,
	Key extends string,
	const Target extends (keyof RegisteredEvents & string) | readonly (keyof RegisteredEvents & string)[],
	Req extends boolean,
>(
	registry: EventRegistry<RegisteredEvents>,
	tag: Tag,
	options: AddBacklinkOptions<RegisteredEvents, Tag, Key, Target, Req>,
	order: "registration" | "acyclic"
): EventRegistry<WithBacklink<RegisteredEvents, Tag, Key, Target, Req>> {
	const events = registry.events
	const targets = backlinkTargets(options.target)
	// A backlink never points at the tag itself (an event cannot be its own
	// parent), and the backlink graph stays acyclic.
	const tags = Object.keys(events)
	const position = tags.indexOf(tag)
	for (const target of targets) {
		if (target === tag) {
			throw new Error(`EventRegistry.addBacklink: "${tag}" cannot backlink to itself`)
		}
		const targetPosition = tags.indexOf(target)
		if (targetPosition === -1) {
			throw new Error(
				`EventRegistry.addBacklink: "${tag}" cannot backlink to "${target}": "${target}" is not registered`
			)
		}
		if (order === "registration" && targetPosition > position) {
			throw new Error(
				`EventRegistry.addBacklink: "${tag}" cannot backlink to "${target}": "${target}" is registered after it`
			)
		}
		const cycle = order === "acyclic" ? backlinkPath(events, target, tag) : undefined
		if (cycle !== undefined) {
			throw new Error(
				`EventRegistry.addBacklink: "${tag}" cannot backlink to "${target}": backlink cycle ${[tag, ...cycle].join(" → ")}`
			)
		}
	}
	const updatedBacklinks = {
		...events[tag].backlinks,
		[options.key]: options.required === true ? options.target : mkOptional<string>(options.target),
	}

	const spec: BacklinkMigrationSpec = {
		key: options.key,
		targets,
		required: options.required === true,
		migrate: options.migrate as BacklinkMigrationSpec["migrate"],
	}
	const previousMigrations: ReadonlyArray<BacklinkMigrationSpec> = events[tag].backlinkMigrations ?? []

	return new EventRegistry(
		withEntry<RegisteredEvents, WithBacklink<RegisteredEvents, Tag, Key, Target, Req>>(events, tag, {
			...events[tag],
			backlinks: updatedBacklinks,
			backlinkMigrations: [...previousMigrations, spec],
		})
	)
}

/** An optional backlink to `target` (one tag, or a union's members): `optional("Tag")` in `Registry.define`. */
export const optionalBacklink = <const T extends string>(target: T | ReadonlyArray<T>): OptionalBacklink<T> =>
	mkOptional(target)

/**
 * A sealed EventRegistry — the read-only surface after `.seal()`.
 *
 * Retains `events` and nothing else: no add, revisePayload, addBacklink, addRules, deprecate or
 * seal, in the type or (for a `.seal()` result) at
 * run time.
 *
 * All downstream consumers (CommandRegistry, DraftEventChain, store clients,
 * GraphNode) use `EReg extends SealedEventRegistry` as their constraint.
 * This ensures they accept both sealed and unsealed registries (since
 * `EventRegistry` structurally satisfies `SealedEventRegistry`), while
 * `.seal()` genuinely prevents further mutation at the call site.
 */
export type SealedEventRegistry<
	RegisteredEvents extends RegistryEvents = RegistryEvents,
> = Pick<EventRegistry<RegisteredEvents>, "events">

// ============================================================================
// Deprecation
// ============================================================================

/** Why an event was retired, and what to emit instead (`EventRegistry.deprecate`). */
export interface DeprecationInfo<SupersededBy extends string = string> {
	readonly reason: string
	readonly supersededBy: ReadonlyArray<SupersededBy>
}

/**
 * The tags that may still be emitted: every registered tag except deprecated
 * ones. Writers (`DraftEventChain`, `.emits([...])`) are constrained to it;
 * readers (filters, subscriptions, decoding) use every tag.
 */
export type EmittableTag<Reg extends SealedEventRegistry> = {
	[K in keyof Reg["events"] & string]: Reg["events"][K] extends {
		readonly deprecation: DeprecationInfo
	}
		? never
		: K
}[keyof Reg["events"] & string]

/** The deprecation of `tag`, if the registry has deprecated it. */
export const deprecationOf = (
	registry: SealedEventRegistry,
	tag: string
): Option.Option<DeprecationInfo> => Option.fromUndefinedOr(registry.events[tag]?.deprecation)


// ============================================================================
// Reachability
// ============================================================================

/**
 * Every tag whose causal history can reach `anchor` — i.e. every kind of event
 * that could ever be a descendant of one.
 *
 * Derived from the registry's backlinks rather than listed, and that is the
 * point. A push scope like "the survey I am recording right now" wants *all*
 * the events of that survey, and a scope has to name tags — so a hand-written
 * list would go stale the moment a new observation event is added, silently
 * demoting it out of the priority tier. Deriving it means a new event tag joins
 * the scope by virtue of backlinking into the survey, which is the same fact
 * that makes it part of the survey.
 *
 * Structural reachability, not instance reachability: the result says which
 * tags *could* descend from the anchor. Whether a particular event actually
 * does is what `tracesTo` decides at query time.
 *
 * Note the direction. Backlinks point from child to parent, so this inverts
 * them: the answer is the set of tags with a path DOWN to `anchor`.
 */
export const tagsReaching = (
	registry: SealedEventRegistry,
	anchor: string
): ReadonlyArray<string> => {
	// The backlink graph as an adjacency map: each tag to the tags it backlinks to.
	const parents = new Map<string, ReadonlyArray<string>>(
		Object.entries(registry.events).map(([tag, event]) => [
			tag,
			Object.values(event.backlinks).flatMap(backlinkTargets),
		])
	)

	// Memoized DFS rather than a fixpoint sweep: the backlink graph is a DAG,
	// so each tag is decided once and cycles cannot arise.
	const decided = new Map<string, boolean>()
	const reaches = (tag: string, seen: ReadonlySet<string>): boolean => {
		const known = decided.get(tag)
		if (known !== undefined) return known
		if (seen.has(tag)) return false
		const next = new Set(seen).add(tag)
		const result = (parents.get(tag) ?? []).some((parent) => parent === anchor || reaches(parent, next))
		decided.set(tag, result)
		return result
	}

	return Object.keys(registry.events).filter((tag) => reaches(tag, new Set()))
}
