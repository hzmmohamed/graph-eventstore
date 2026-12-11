import { Cause, Exit, Schema } from "effect"

import type { DateTime } from "effect"
import { withDecodeFailure } from "./ChainDecodeFailure.js"
import type {
	EmittableTag,
	OptionalBacklinkKeys,
	RequiredBacklinkKeys,
	SealedEventRegistry,
	UnwrapBacklinkTarget,
	WritePayloadEncoded,
	SchemaNoContext,
} from "./EventRegistry.js"
import type { DistributedEventIdBrand, EventIdBrand } from "./GraphNode.js"

/**
 * The schema writer inputs are decoded with: the event's current shape, never
 * the read schema (which also accepts previous shapes via `revisePayload`
 * upcasts), so a writer can never produce an old shape. Hand-built registry
 * definitions without `currentPayload` fall back to `payload`.
 */
const writeSchema = (definition: {
	readonly payload: SchemaNoContext
	readonly currentPayload?: Schema.Struct<Schema.Struct.Fields>
}): SchemaNoContext =>
	(definition.currentPayload as SchemaNoContext | undefined) ?? definition.payload

// ============================================================================
// Core Types
// ============================================================================

/**
 * A symbolic reference to a node within a chain.
 * The Tag type preserves which event type this reference points to.
 */
export type NodeRef<Tag extends string = string> = {
	readonly _brand: "NodeRef"
	readonly name: string
	readonly tag: Tag
}

/**
 * An input slot that must be provided from outside the chain.
 * These are "holes" that need to be filled either by:
 * - Direct provision of an EventIdBrand
 * - Composition with another chain that outputs a matching ref
 */
export type InputSlot<Tag extends string = string, Name extends string = string> = {
	readonly _brand: "InputSlot"
	readonly name: Name
	readonly tag: Tag
}

/**
 * Type guard for NodeRef
 */
export const isNodeRef = (value: unknown): value is NodeRef => {
	return (
		typeof value === "object" && value !== null && "_brand" in value && value._brand === "NodeRef"
	)
}

/**
 * Type guard for InputSlot
 */
export const isInputSlot = (value: unknown): value is InputSlot => {
	return (
		typeof value === "object" && value !== null && "_brand" in value && value._brand === "InputSlot"
	)
}

/**
 * Creates a typed node reference.
 */
export const nodeRef = <Tag extends string>(name: string, tag: Tag): NodeRef<Tag> => ({
	_brand: "NodeRef",
	name,
	tag,
})

/**
 * Creates an input slot that must be filled.
 */
export const inputSlot = <Name extends string, Tag extends string>(
	name: Name,
	tag: Tag
): InputSlot<Tag, Name> => ({
	_brand: "InputSlot",
	name,
	tag,
})

// ============================================================================
// Backlink Value Types
// ============================================================================

/**
 * A backlink value can be:
 * - An existing EventIdBrand (from the event store)
 * - A NodeRef (reference to a node defined earlier in the same chain)
 * - An InputSlot (a hole that must be filled from outside)
 */
export type BacklinkValue<Tag extends string> = EventIdBrand<Tag> | NodeRef<Tag> | InputSlot<Tag>

/**
 * Backlinks for an event in a chain, allowing all three types. A registry
 * optional backlink (`addBacklink` without `required: true`) stays optional
 * here too — a writer may omit the key entirely, exactly as `.add`'s
 * `ConstrainedBacklinks` allows.
 */
export type ChainBacklinks<
	EReg extends SealedEventRegistry,
	Tag extends keyof EReg["events"] & string,
> = {
	readonly [K in RequiredBacklinkKeys<EReg["events"][Tag]["backlinks"]> &
		string]: EReg["events"][Tag]["backlinks"][K] extends readonly string[]
		? BacklinkValue<EReg["events"][Tag]["backlinks"][K][number] & string>
		: BacklinkValue<EReg["events"][Tag]["backlinks"][K] & string>
} & {
	readonly [K in OptionalBacklinkKeys<EReg["events"][Tag]["backlinks"]> & string]?: BacklinkValue<
		UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string
	>
}

// ============================================================================
// Node Definition
// ============================================================================

/**
 * An event definition within a draft chain.
 * `name` is `null` for unnamed (anonymous) nodes added via `append()`.
 */
export interface DraftNode<
	EReg extends SealedEventRegistry,
	Tag extends keyof EReg["events"] & string = keyof EReg["events"] & string,
> {
	readonly name: string | null
	readonly tag: Tag
	readonly payload: Schema.Schema.Type<EReg["events"][Tag]["payload"]>
	readonly backlinks: ChainBacklinks<EReg, Tag>
	/** When the event actually happened. If omitted, the store sets it to DateTime.now at append time. */
	readonly occurredAt?: DateTime.Utc
}

/**
 * Builds a `DraftNode<EReg>` from a node resolved for one specific `Tag`,
 * widening it from `Tag`'s own backlink shape to the chain's heterogeneous
 * node array element type (`DraftNode<EReg>` defaults `Tag` to the full tag
 * union).
 *
 * TS limitation: indexed access over a union of tags distributes member by
 * member, so `ChainBacklinks<EReg, Tag>` for one literal `Tag` is not a
 * subtype of `ChainBacklinks<EReg, keyof EReg["events"] & string>` for the
 * union — each tag's backlinks have different keys, and nothing reconciles a
 * value checked against one tag's keys with the union's. Confirmed by
 * removing the cast: tsgo TS2345, "Types of property 'backlinks' are
 * incompatible ... Type 'ChainBacklinks<EReg, Tag>' is not assignable to
 * type 'ChainBacklinks<EReg, keyof EReg["events"] & string>'." Centralized
 * here instead of once per call site that appends a node.
 */
function toDraftNode<
	EReg extends SealedEventRegistry,
	Tag extends keyof EReg["events"] & string,
>(node: {
	readonly name: string | null
	readonly tag: Tag
	readonly payload: Schema.Schema.Type<EReg["events"][Tag]["payload"]>
	readonly backlinks: ChainBacklinks<EReg, Tag>
	readonly occurredAt?: DateTime.Utc
}): DraftNode<EReg> {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see doc comment above
	return node as any
}

/**
 * Builds the node `add`/`addWithRef` append, decoding its payload with the
 * tag's write schema. A payload that fails to decode does not throw here:
 * the node keeps the payload as given and carries the failure, which the
 * store reports as a `ChainExecutionError` when the chain is appended.
 */
function decodeNode<EReg extends SealedEventRegistry, Tag extends keyof EReg["events"] & string>(
	registry: EReg,
	name: string | null,
	event: {
		readonly tag: Tag
		readonly payload: unknown
		readonly backlinks: object
		readonly occurredAt?: DateTime.Utc
	}
): DraftNode<EReg> {
	const decoded = Schema.decodeUnknownExit(writeSchema(registry.events[event.tag]))(event.payload)
	const node = toDraftNode<EReg, Tag>({
		name,
		tag: event.tag,
		// On a failure the payload is the undecoded input; the node never reaches
		// a store's encoder (see `decodeFailureOf`).
		payload: (Exit.isSuccess(decoded) ? decoded.value : event.payload) as Schema.Schema.Type<
			EReg["events"][Tag]["payload"]
		>,
		backlinks: event.backlinks as ChainBacklinks<EReg, Tag>,
		occurredAt: event.occurredAt,
	})
	if (Exit.isSuccess(decoded)) return node
	const error = Cause.squash(decoded.cause)
	return withDecodeFailure(node, error instanceof Error ? error.message : String(error))
}

/**
 * The required inputs after adding the input slots among `backlinks`. A slot
 * name already required with another tag is an error, not an overwrite.
 */
function requireSlots(
	required: ReadonlyMap<string, string>,
	backlinks: object
): Map<string, string> {
	const next = new Map(required)
	for (const value of Object.values(backlinks)) {
		if (!isInputSlot(value)) continue
		const existing = next.get(value.name)
		if (existing !== undefined && existing !== value.tag) {
			throw new Error(
				`DraftEventChain: Input "${value.name}" is required as ${existing} and as ${value.tag}.`
			)
		}
		next.set(value.name, value.tag)
	}
	return next
}

// ============================================================================
// Type-Level Tracking (internal aliases — re-exported via namespace below)
// ============================================================================

type DefinedNodes = Record<string, string>
type RequiredInputs = Record<string, string>

// ============================================================================
// Constrained Backlinks Type
// ============================================================================

/**
 * Helper: Returns NodeRef if any defined node has a matching tag, otherwise never.
 */
type ValidNodeRefForBacklink<RequiredTag extends string, Defined extends DefinedNodes> = {
	[N in keyof Defined]: Defined[N] extends RequiredTag ? NodeRef<Defined[N]> : never
}[keyof Defined]

/**
 * Helper: Returns InputSlot for the required tag.
 */
type InputSlotForBacklink<RequiredTag extends string> = InputSlot<RequiredTag>

/**
 * Backlinks constrained by what's available (defined nodes) and what can be requested (input slots).
 */
export type ConstrainedBacklinks<
	EReg extends SealedEventRegistry,
	Tag extends keyof EReg["events"] & string,
	Defined extends DefinedNodes,
> = {
	// Required backlinks — must be provided
	readonly [K in RequiredBacklinkKeys<EReg["events"][Tag]["backlinks"]> &
		string]: EReg["events"][Tag]["backlinks"][K] extends readonly string[]
		?
				| DistributedEventIdBrand<EReg["events"][Tag]["backlinks"][K][number] & string>
				| ValidNodeRefForBacklink<EReg["events"][Tag]["backlinks"][K][number] & string, Defined>
				| InputSlotForBacklink<EReg["events"][Tag]["backlinks"][K][number] & string>
		:
				| EventIdBrand<EReg["events"][Tag]["backlinks"][K] & string>
				| ValidNodeRefForBacklink<EReg["events"][Tag]["backlinks"][K] & string, Defined>
				| InputSlotForBacklink<EReg["events"][Tag]["backlinks"][K] & string>
} & {
	// Optional backlinks — may be omitted
	readonly [K in OptionalBacklinkKeys<EReg["events"][Tag]["backlinks"]> & string]?:
		| DistributedEventIdBrand<UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string>
		| ValidNodeRefForBacklink<
				UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string,
				Defined
		  >
		| InputSlotForBacklink<UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string>
}

// ============================================================================
// Refs Object for Callbacks
// ============================================================================

/**
 * Object passed to add() callbacks, providing access to:
 * - refs: previously defined nodes
 * - input: function to create input slots
 */
export type BuilderContext<_EReg extends SealedEventRegistry, Defined extends DefinedNodes> = {
	readonly refs: {
		readonly [N in keyof Defined & string]: NodeRef<Defined[N]>
	}
	readonly input: <Name extends string, Tag extends string>(
		name: Name,
		tag: Tag
	) => InputSlot<Tag, Name>
}

// ============================================================================
// Extract Input Slots from Backlinks
// ============================================================================

/**
 * Extracts input slot requirements from a backlinks object at the type level.
 */
type ExtractInputsFromBacklinks<Backlinks> = {
	[K in keyof Backlinks as Backlinks[K] extends InputSlot<infer _Tag, infer Name>
		? Name
		: never]: Backlinks[K] extends InputSlot<infer Tag, infer _Name> ? Tag : never
}

// ============================================================================
// Compile-time naming checks
// ============================================================================

/**
 * Stands in for a parameter type when a call would break a naming rule; the
 * compiler then reports the message as the type the argument should have.
 */
export type ChainTypeError<Msg extends string> = { readonly __error: Msg }

type Simplify<T> = { [K in keyof T]: T[K] } & {}

// `any` for the three non-extracted positions, not their declared
// constraints: `DraftEventChain`'s type parameters are invariant (each
// appears in both input and output positions across its methods — e.g.
// `compose`'s `other` parameter), so `SomeChain extends
// DraftEventChain<SealedEventRegistry, ...>` fails to match a chain whose
// actual registry is a proper subtype, exactly the structural check these
// four helpers need to work for every chain. Confirmed by substituting the
// constraint types: tsgo TS2741/TS2345 across every call site that composes
// or concats two differently-registry-typed chains. `any` is the only
// position-filler that is assignable both ways regardless of variance.
/* eslint-disable @typescript-eslint/no-explicit-any -- see comment above */
type DefinedOf<C> = C extends DraftEventChain<any, infer D, any, any> ? D : never
type RequiredOf<C> = C extends DraftEventChain<any, any, infer R, any> ? R : never
type AppendedOf<C> = C extends DraftEventChain<any, any, any, infer A> ? A : never
type RegistryOf<C> = C extends DraftEventChain<infer R, any, any, any> ? R : never
/* eslint-enable @typescript-eslint/no-explicit-any */

type IsDynamic<T extends readonly unknown[]> = number extends T["length"] ? true : false

// The keyof check first keeps a generic Name usable on a chain with no names yet.
type FreshName<Name extends string, Defined> = [keyof Defined] extends [never]
	? unknown
	: Name extends keyof Defined
		? ChainTypeError<`Node name "${Name}" is already defined in this chain`>
		: unknown

type NamesWithTag<Defined, Tag> = {
	[N in keyof Defined & string]: Defined[N] extends Tag ? N : never
}[keyof Defined & string]

type SlotConflicts<A, B> = {
	[K in keyof A & keyof B]: A[K] extends B[K] ? (B[K] extends A[K] ? never : K) : K
}[keyof A & keyof B]

type DisjointNames<Defined, OtherDefined> = [keyof Defined & keyof OtherDefined] extends [never]
	? unknown
	: ChainTypeError<`Node name "${keyof Defined & keyof OtherDefined & string}" is defined in both chains`>

/**
 * The keys of a `compose` mapping or a `provide` input whose value is
 * defined: a key mapped to `undefined` (or to a type that may be
 * `undefined`) fills nothing, so its slot stays required. An `any` value
 * counts as filled.
 */
type FilledKeys<T> = {
	[K in keyof T]-?: 0 extends 1 & T[K] ? K : undefined extends T[K] ? never : K
}[keyof T]

type MappingCheck<Required, OtherRequired, Mapping> = [
	Exclude<keyof Mapping, keyof OtherRequired>,
] extends [never]
	? [SlotConflicts<Required, Omit<OtherRequired, FilledKeys<Mapping>>>] extends [never]
		? unknown
		: ChainTypeError<`Input slot "${SlotConflicts<Required, Omit<OtherRequired, FilledKeys<Mapping>>> &
				string}" is required with different event tags by the two chains`>
	: ChainTypeError<`Input slot "${Exclude<keyof Mapping, keyof OtherRequired> &
			string}" is not required by the composed chain`>

// ============================================================================
// DraftEventChain
// ============================================================================

/**
 * A draft event chain that tracks:
 * - Defined: nodes that will be created (outputs)
 * - Required: input slots that must be filled (inputs)
 *
 * A chain can only be appended when Required is empty ({}).
 * Chains can be composed to fill input requirements.
 *
 * @example
 * ```typescript
 * // Chain that requires a project to exist
 * const createZone = DraftEventChain.create(registry)
 *   .addWithRef("zone", (ctx) => ({
 *     tag: "ZoneCreated",
 *     payload: { name: "Zone A" },
 *     backlinks: {
 *       project: ctx.input("project", "ProjectCreated"),
 *       createdBy: userId
 *     }
 *   }))
 *
 * // Chain that creates the project
 * const createProject = DraftEventChain.create(registry)
 *   .addWithRef("project", {
 *     tag: "ProjectCreated",
 *     payload: { name: "Project 1" },
 *     backlinks: { organization: orgId, createdBy: userId }
 *   })
 *
 * // Compose: createProject satisfies createZone's "project" requirement
 * const fullChain = createProject.compose(createZone, { project: "project" })
 *
 * // Now fullChain has no required inputs and can be appended
 * const result = yield* store.append(fullChain)
 * ```
 */
export class DraftEventChain<
	EReg extends SealedEventRegistry,
	Defined extends DefinedNodes = {},
	Required extends RequiredInputs = {},
	Appended extends string = never,
> {
	private constructor(
		readonly registry: EReg,
		readonly nodes: ReadonlyArray<DraftNode<EReg>>,
		private readonly definedNames: Map<string, string>,
		private readonly requiredInputs: Map<string, string>
	) {}

	/**
	 * Creates a new empty draft chain.
	 */
	static create<EReg extends SealedEventRegistry>(
		registry: EReg
	): DraftEventChain<EReg, {}, {}, never> {
		return new DraftEventChain(registry, [], new Map(), new Map())
	}

	/**
	 * Adds a node to the chain.
	 *
	 * The event definition can reference:
	 * - Previously defined nodes via ctx.refs
	 * - External requirements via ctx.input()
	 * - Existing EventIdBrand values
	 */
	addWithRef<
		Name extends string,
		// Deprecated tags are excluded: they can no longer be emitted.
		Tag extends EmittableTag<EReg> & keyof EReg["events"] & string,
		Backlinks extends ConstrainedBacklinks<EReg, Tag, Defined>,
	>(
		name: Name & FreshName<Name, Defined>,
		eventOrFn:
			| {
					readonly tag: Tag
					readonly payload: WritePayloadEncoded<EReg["events"][Tag]>
					readonly backlinks: Backlinks
					readonly occurredAt?: DateTime.Utc
			  }
			| ((ctx: BuilderContext<EReg, Defined>) => {
					readonly tag: Tag
					readonly payload: WritePayloadEncoded<EReg["events"][Tag]>
					readonly backlinks: Backlinks
					readonly occurredAt?: DateTime.Utc
			  })
	): DraftEventChain<
		EReg,
		Defined & { [K in Name]: Tag },
		Required & ExtractInputsFromBacklinks<Backlinks>,
		Appended
	> {
		// Check for duplicate names
		if (this.definedNames.has(name)) {
			throw new Error(`DraftEventChain: Node name "${name}" is already defined.`)
		}

		// Build context for callback
		const ctx = this.buildContext()

		// Resolve the event definition
		const event = typeof eventOrFn === "function" ? eventOrFn(ctx) : eventOrFn

		// Clone and update state
		const newDefined = new Map(this.definedNames)
		newDefined.set(name, event.tag)

		const newRequired = requireSlots(this.requiredInputs, event.backlinks)

		const newNodes = [...this.nodes, decodeNode(this.registry, name, event)]

		return new DraftEventChain(this.registry, newNodes, newDefined, newRequired)
	}

	/**
	 * Appends an anonymous event to the chain.
	 *
	 * The event is appended and persisted like any other node, but it has no
	 * name: it does not appear in refs, cannot be referenced by later nodes,
	 * and does not appear in the append result's namedIds.
	 *
	 * Useful for side-effect events (e.g. an audit log entry) that need to
	 * live in the same causal sequence but are never referenced.
	 */
	add<
		// Deprecated tags are excluded: they can no longer be emitted.
		Tag extends EmittableTag<EReg> & keyof EReg["events"] & string,
		Backlinks extends ConstrainedBacklinks<EReg, Tag, Defined>,
	>(
		eventOrFn:
			| {
					readonly tag: Tag
					readonly payload: WritePayloadEncoded<EReg["events"][Tag]>
					readonly backlinks: Backlinks
					readonly occurredAt?: DateTime.Utc
			  }
			| ((ctx: BuilderContext<EReg, Defined>) => {
					readonly tag: Tag
					readonly payload: WritePayloadEncoded<EReg["events"][Tag]>
					readonly backlinks: Backlinks
					readonly occurredAt?: DateTime.Utc
			  })
	): DraftEventChain<
		EReg,
		Defined,
		Required & ExtractInputsFromBacklinks<Backlinks>,
		Appended | Tag
	> {
		const ctx = this.buildContext()
		const event = typeof eventOrFn === "function" ? eventOrFn(ctx) : eventOrFn

		const newRequired = requireSlots(this.requiredInputs, event.backlinks)

		const newNodes = [...this.nodes, decodeNode(this.registry, null, event)]

		return new DraftEventChain(this.registry, newNodes, new Map(this.definedNames), newRequired)
	}

	/**
	 * Composes this chain with another chain, where this chain's outputs
	 * can satisfy the other chain's input requirements.
	 *
	 * Checked at compile time (and again at runtime): the two chains define
	 * disjoint node names; each mapping key is an input slot of `other` and
	 * each value names a node of this chain with that slot's tag; an unmapped
	 * slot both chains require has the same tag in both (it then merges).
	 *
	 * @param other - The chain to append
	 * @param mapping - Maps other's input slot names to this chain's node names
	 */
	compose<
		OtherDefined extends DefinedNodes,
		OtherRequired extends RequiredInputs,
		OtherAppended extends string,
		const Mapping extends {
			readonly [K in keyof OtherRequired]?: NamesWithTag<Defined, OtherRequired[K]>
		},
	>(
		other: DraftEventChain<EReg, OtherDefined, OtherRequired, OtherAppended> &
			DisjointNames<Defined, OtherDefined>,
		mapping: Mapping & MappingCheck<Required, OtherRequired, Mapping>
	): DraftEventChain<
		EReg,
		Simplify<Defined & OtherDefined>,
		Simplify<Required & Omit<OtherRequired, FilledKeys<Mapping>>>,
		Appended | OtherAppended
	> {
		// A slot mapped to `undefined` is not filled: it stays required (B23).
		const mappingByName = mapping as Record<string, string | undefined>
		const conflictingSlot = Array.from(other.requiredInputs).find(
			([name, tag]) =>
				mappingByName[name] === undefined &&
				this.requiredInputs.has(name) &&
				this.requiredInputs.get(name) !== tag
		)
		if (conflictingSlot) {
			const [name, tag] = conflictingSlot
			throw new Error(
				`DraftEventChain.compose: Input "${name}" is required as ${this.requiredInputs.get(name)} ` +
					`by the source chain and as ${tag} by the target chain.`
			)
		}

		// Validate mapping: each mapped input must match tag types
		for (const [inputName, nodeName] of Object.entries(mapping)) {
			if (nodeName === undefined) continue

			const inputTag = other.requiredInputs.get(inputName)
			const nodeTag = this.definedNames.get(nodeName as string)

			if (!inputTag) {
				throw new Error(
					`DraftEventChain.compose: Input "${inputName}" is not required by the target chain.`
				)
			}
			if (!nodeTag) {
				throw new Error(
					`DraftEventChain.compose: Node "${nodeName}" is not defined in the source chain.`
				)
			}
			if (inputTag !== nodeTag) {
				throw new Error(
					`DraftEventChain.compose: Type mismatch for "${inputName}". ` +
						`Expected ${inputTag}, got ${nodeTag} from node "${nodeName}".`
				)
			}
		}

		// Merge defined nodes (check for conflicts)
		const newDefined = new Map(this.definedNames)
		for (const [name, tag] of other.definedNames) {
			if (newDefined.has(name)) {
				throw new Error(`DraftEventChain.compose: Node name "${name}" exists in both chains.`)
			}
			newDefined.set(name, tag)
		}

		// Transform other's nodes: replace InputSlots with NodeRefs where mapped
		const transformedNodes: DraftNode<EReg>[] = other.nodes.map((node) => {
			const transformedBacklinks: Record<string, BacklinkValue<string>> = {}
			const backlinkEntries = Object.entries(node.backlinks) as ReadonlyArray<
				[string, BacklinkValue<string>]
			>

			for (const [key, value] of backlinkEntries) {
				if (isInputSlot(value)) {
					const mappedNodeName = mappingByName[value.name]
					if (mappedNodeName) {
						// Replace input slot with node ref
						transformedBacklinks[key] = nodeRef(mappedNodeName, value.tag)
					} else {
						// Keep as input slot (unsatisfied)
						transformedBacklinks[key] = value
					}
				} else {
					transformedBacklinks[key] = value
				}
			}

			return { ...node, backlinks: transformedBacklinks } as DraftNode<EReg>
		})

		// Merge required inputs: this chain's + other's unsatisfied
		const newRequired = new Map(this.requiredInputs)
		for (const [name, tag] of other.requiredInputs) {
			if (mappingByName[name] === undefined) {
				newRequired.set(name, tag)
			}
		}

		return new DraftEventChain(
			this.registry,
			[...this.nodes, ...transformedNodes],
			newDefined,
			newRequired
		)
	}

	/**
	 * Provides values for input slots, returning a chain with fewer requirements.
	 *
	 * @param inputs - Map of input slot names to EventIdBrand values
	 */
	provide<
		Inputs extends {
			[K in keyof Required]?: DistributedEventIdBrand<Required[K] & string>
		},
	>(inputs: Inputs): DraftEventChain<EReg, Defined, Omit<Required, FilledKeys<Inputs>>, Appended> {
		// Transform nodes: replace InputSlots with provided IDs. An input given as
		// `undefined` provides nothing: its slot and backlink stay (B23).
		const inputsByName = inputs as Record<string, BacklinkValue<string> | undefined>
		const transformedNodes: DraftNode<EReg>[] = this.nodes.map((node) => {
			const transformedBacklinks: Record<string, BacklinkValue<string>> = {}
			const backlinkEntries = Object.entries(node.backlinks) as ReadonlyArray<
				[string, BacklinkValue<string>]
			>

			for (const [key, value] of backlinkEntries) {
				const provided = isInputSlot(value) ? inputsByName[value.name] : undefined
				if (provided !== undefined) {
					transformedBacklinks[key] = provided
				} else {
					transformedBacklinks[key] = value
				}
			}

			return { ...node, backlinks: transformedBacklinks } as DraftNode<EReg>
		})

		// Remove provided inputs from required
		const newRequired = new Map(this.requiredInputs)
		for (const [name, provided] of Object.entries(inputsByName)) {
			if (provided !== undefined) newRequired.delete(name)
		}

		return new DraftEventChain(
			this.registry,
			transformedNodes,
			new Map(this.definedNames),
			newRequired
		)
	}

	/**
	 * Returns the names of all required input slots.
	 */
	getRequiredInputs(): ReadonlyArray<{ name: string; tag: string }> {
		return Array.from(this.requiredInputs.entries()).map(([name, tag]) => ({
			name,
			tag,
		}))
	}

	/**
	 * Returns the names of all defined nodes.
	 */
	getDefinedNodes(): ReadonlyArray<{ name: string; tag: string }> {
		return Array.from(this.definedNames.entries()).map(([name, tag]) => ({
			name,
			tag,
		}))
	}

	/**
	 * Checks if the chain has any unsatisfied input requirements.
	 */
	hasUnsatisfiedInputs(): boolean {
		return this.requiredInputs.size > 0
	}

	/**
	 * Builds the context object for add() callbacks.
	 */
	private buildContext(): BuilderContext<EReg, Defined> {
		const refs: Record<string, NodeRef> = {}
		for (const [name, tag] of this.definedNames.entries()) {
			refs[name] = nodeRef(name, tag)
		}

		// TS limitation: `refs` is built from `this.definedNames`, a runtime
		// `Map<string,string>` with no connection to the type-level `Defined`
		// map, so its inferred type is the general `Record<string, NodeRef<string>>`
		// — not the mapped type `{ [N in keyof Defined & string]: NodeRef<Defined[N]> }`
		// `BuilderContext` declares, which only a per-key proof could satisfy.
		// Confirmed by removing the cast: tsgo TS2322, "Type 'Record<string,
		// NodeRef<string>>' is not assignable to type '{ readonly [N in keyof
		// Defined & string]: NodeRef<Defined[N]>; }'."
		return {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
			refs: refs as any,
			input: inputSlot,
		}
	}
}

// ============================================================================
// Errors
// ============================================================================

/**
 * Error thrown when chain execution fails.
 */
export class ChainExecutionError extends Schema.TaggedError<ChainExecutionError>()(
	"ChainExecutionError",
	{
		refName: Schema.String,
		message: Schema.String,
	}
) {}

// ============================================================================
// concat / concatAll — merge satisfied chains
// ============================================================================

type FoldDefined<Chains extends readonly unknown[], Acc = {}> = Chains extends readonly [
	infer Head,
	...infer Tail,
]
	? keyof RequiredOf<Head> extends never
		? keyof DefinedOf<Head> & keyof Acc extends never
			? FoldDefined<Tail, Acc & DefinedOf<Head>>
			: ChainTypeError<`Node name "${keyof DefinedOf<Head> &
					keyof Acc &
					string}" is defined by more than one chain`>
		: ChainTypeError<`Input slot "${keyof RequiredOf<Head> &
				string}" is unfilled; concat takes satisfied chains (provide or compose first)`>
	: Simplify<Acc>

type ConcatArgs<Chains extends readonly unknown[]> = Chains extends readonly []
	? [ChainTypeError<"concat requires at least one chain">]
	: IsDynamic<Chains> extends true
		? ChainTypeError<"concat takes a fixed list of chains; use concatAll for a list built at runtime">[]
		: FoldDefined<Chains> extends ChainTypeError<string>
			? { -readonly [K in keyof Chains]: FoldDefined<Chains> }
			: Chains

type ConcatDefined<Chains extends readonly unknown[]> =
	FoldDefined<Chains> extends infer D extends DefinedNodes ? D : never

type NamedChain<C> = C extends unknown ? (keyof DefinedOf<C> extends never ? never : C) : never
type UnsatisfiedChain<C> = C extends unknown
	? keyof RequiredOf<C> extends never
		? never
		: C
	: never

type ConcatAllCheck<Chains extends readonly unknown[]> = [NamedChain<Chains[number]>] extends [
	never,
]
	? [UnsatisfiedChain<Chains[number]>] extends [never]
		? unknown
		: ChainTypeError<"concatAll takes satisfied chains (provide or compose first)">
	: ChainTypeError<"concatAll only accepts chains built with .add (no named events); use concat for named chains">

/**
 * Builds a `DraftEventChain` from its parts, outside the class.
 *
 * TS2673: `DraftEventChain`'s constructor is private, reachable only from
 * inside the class — intentional, so the public surface is only
 * `create`/`compose`/`provide`/`add`/`addWithRef` and the concat family,
 * never a bare `new DraftEventChain(...)`. The concat family's module-level
 * functions cannot be methods, so this is the one place that privacy is
 * bridged, shared instead of repeated at each of their construction sites.
 */
function constructChain<
	EReg extends SealedEventRegistry,
	Defined extends DefinedNodes,
	Required extends RequiredInputs,
	Appended extends string,
>(
	registry: EReg,
	nodes: ReadonlyArray<DraftNode<EReg>>,
	definedNames: Map<string, string>,
	requiredInputs: Map<string, string>
): DraftEventChain<EReg, Defined, Required, Appended> {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see doc comment above
	return new (DraftEventChain as any)(registry, nodes, definedNames, requiredInputs)
}

/**
 * The concat family's runtime checks on its chains: each is built on
 * `registry` (the same object, B29) and has no unfilled input slot.
 */
function checkSatisfiedOn(
	label: string,
	registry: SealedEventRegistry,
	registryOwner: string,
	chains: ReadonlyArray<DraftEventChain<SealedEventRegistry, DefinedNodes, RequiredInputs, string>>
): void {
	const foreignIndex = chains.findIndex((chain) => chain.registry !== registry)
	if (foreignIndex !== -1) {
		throw new Error(
			`${label}: chain #${foreignIndex} is built on a different registry than ${registryOwner}`
		)
	}
	const unsatisfiedIndex = chains.findIndex((chain) => chain.hasUnsatisfiedInputs())
	if (unsatisfiedIndex !== -1) {
		throw new Error(`${label}: chain #${unsatisfiedIndex} has unfilled input slots`)
	}
}

/**
 * Shared runtime merge for `concat`/`concatAll`: checks no
 * unfilled input slots and no node name owned by two chains, then builds one
 * combined chain. Its own return type is the widest honest one it can prove;
 * each caller already proves its OWN precise `Defined`/`Appended` from the
 * arguments' tuple/array type (`ConcatDefined`, `AppendedOf`, …) — something
 * this function, taking a plain `ReadonlyArray`, structurally cannot recover
 * — so each caller asserts the merge's result to that already-proven type.
 */
function mergeSatisfied(
	label: string,
	registry: SealedEventRegistry,
	registryOwner: string,
	chains: ReadonlyArray<DraftEventChain<SealedEventRegistry, DefinedNodes, RequiredInputs, string>>
): DraftEventChain<SealedEventRegistry, DefinedNodes, {}, string> {
	checkSatisfiedOn(label, registry, registryOwner, chains)
	const owners = chains
		.flatMap((chain, index) => chain.getDefinedNodes().map((node) => ({ ...node, index })))
		.reduce((acc, { name, tag, index }) => {
			const owner = acc.get(name)
			if (owner !== undefined) {
				throw new Error(
					`${label}: node name "${name}" is defined by chain #${owner.index} and chain #${index}`
				)
			}
			return acc.set(name, { tag, index })
		}, new Map<string, { readonly tag: string; readonly index: number }>())
	return constructChain(
		registry,
		chains.flatMap((chain) => chain.nodes),
		new Map(Array.from(owners, ([name, { tag }]) => [name, tag])),
		new Map()
	)
}

/**
 * Concatenates a fixed list of satisfied chains (Required = {}) into one.
 * Nodes are appended in argument order. The result defines every node name
 * of every chain and its Appended is the union of the chains' Appendeds.
 *
 * Checked at compile time (and again at runtime): no node name is defined by
 * more than one chain, and the list is fixed — `concat(...array)` does not
 * compile; a list built at runtime goes through `concatAll`.
 *
 * @example
 * ```typescript
 * const merged = DraftEventChain.concat(chain1, chain2, chain3)
 * const { namedIds } = yield* store.append(merged)
 * ```
 */
// `any` here, not the declared constraints, for the same invariance reason
// as DefinedOf/RequiredOf/AppendedOf/RegistryOf above: a concrete chain's
// `addWithRef`/`compose`/… use its EReg/Defined/Required/Appended in
// parameter position, so a real chain is not assignable to
// `DraftEventChain<SealedEventRegistry, DefinedNodes, RequiredInputs,
// string>` (confirmed: tsgo TS2345/TS2322 on every call site passing an
// actual chain built from a concrete registry).
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
export const concatChains = <const Chains extends readonly DraftEventChain<any, any, any, any>[]>(
	...chains: ConcatArgs<Chains>
): DraftEventChain<
	RegistryOf<Chains[number]>,
	ConcatDefined<Chains>,
	{},
	AppendedOf<Chains[number]>
> => {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
	const list = chains as unknown as ReadonlyArray<
		DraftEventChain<SealedEventRegistry, any, any, any>
	>
	if (list.length === 0) {
		throw new Error("DraftEventChain.concat: requires at least one chain")
	}
	// See mergeSatisfied's doc comment: it cannot recover `ConcatDefined<Chains>`
	// / `AppendedOf<Chains[number]>` from a plain `ReadonlyArray`, so this
	// asserts its result to the type `ConcatArgs`/`FoldDefined` already
	// proved. `SealedEventRegistry` and `RegistryOf<Chains[number]>` don't
	// structurally overlap enough for a direct assertion (TS2352), so this
	// goes through `unknown` first.
	return mergeSatisfied(
		"DraftEventChain.concat",
		list[0].registry,
		"chain #0",
		list
	) as unknown as DraftEventChain<
		RegistryOf<Chains[number]>,
		ConcatDefined<Chains>,
		{},
		AppendedOf<Chains[number]>
	>
}

/**
 * Concatenates any number of satisfied chains built with `.add` only (no
 * named events) into one, in array order. For batches whose length is only
 * known at runtime; an empty array gives an empty chain over `registry`.
 *
 * A dynamic batch of named chains is the job of a future
 * `appendMany(chains)` returning one typed `namedIds` per chain
 * (`{ readonly [K in keyof Chains]: AppendResult<EReg, DefinedOf<Chains[K]>> }`).
 *
 * @example
 * ```typescript
 * const batch = DraftEventChain.concatAll(registry, emails.map(planChainFor))
 * yield* store.append(batch)
 * ```
 */
// `any` for the same invariance reason as concatChains above.
export const concatAllChains = <
	EReg extends SealedEventRegistry,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
	const Chains extends readonly DraftEventChain<EReg, any, any, any>[],
>(
	registry: EReg,
	chains: Chains & ConcatAllCheck<Chains>
): DraftEventChain<EReg, {}, {}, AppendedOf<Chains[number]>> => {
	const namedIndex = chains.findIndex((chain) => chain.getDefinedNodes().length > 0)
	if (namedIndex !== -1) {
		throw new Error(
			`DraftEventChain.concatAll: chain #${namedIndex} has named events; use concat for named chains`
		)
	}
	// See mergeSatisfied's doc comment.
	return mergeSatisfied(
		"DraftEventChain.concatAll",
		registry,
		"the one given",
		chains as ReadonlyArray<
			DraftEventChain<SealedEventRegistry, DefinedNodes, RequiredInputs, string>
		>
	) as DraftEventChain<EReg, {}, {}, AppendedOf<Chains[number]>>
}

type ScopedCheck<Chains extends readonly unknown[]> = [UnsatisfiedChain<Chains[number]>] extends [
	never,
]
	? unknown
	: ChainTypeError<"concatAllScoped takes satisfied chains (provide or compose first)">

type ChainNames<C> = C extends unknown ? keyof DefinedOf<C> & string : never
type TagOfName<C, Name> = C extends unknown
	? Name extends keyof DefinedOf<C>
		? DefinedOf<C>[Name]
		: never
	: never

/**
 * The names a `concatAllScoped` batch defines: each chain's names as the
 * `"<index>:<name>"` keys the stores' `namedIds` carry (B29).
 */
type ScopedDefined<C> =
	Simplify<{
		[Name in ChainNames<C> as `${number}:${Name}`]: TagOfName<C, Name>
	}> extends infer D extends DefinedNodes
		? D
		: never

/** A node's name and its refs, renamed into chain #index's scope. */
function scopeNode<EReg extends SealedEventRegistry>(
	index: number,
	node: DraftNode<EReg>
): DraftNode<EReg> {
	const scoped = (name: string) => `${index}:${name}`
	const backlinkEntries = Object.entries(node.backlinks) as ReadonlyArray<
		[string, BacklinkValue<string>]
	>
	// `Object.fromEntries` rebuilds an index-signature object; it is not the
	// mapped-type-over-one-tag `ChainBacklinks<EReg, Tag>` `toDraftNode`
	// declares, even though its content is exactly the source backlinks with
	// only `NodeRef` names rewritten — the same widening gap `toDraftNode`
	// itself documents.
	const scopedBacklinks = Object.fromEntries(
		backlinkEntries.map(([key, value]) => [
			key,
			isNodeRef(value) ? nodeRef(scoped(value.name), value.tag) : value,
		])
	) as ChainBacklinks<EReg, keyof EReg["events"] & string>
	return toDraftNode({
		...node,
		name: node.name === null ? null : scoped(node.name),
		backlinks: scopedBacklinks,
	})
}

/**
 * Concatenates any number of satisfied chains, named or not, into one, in
 * array order: a runtime-length batch of one factory's named chains (every
 * stop of a trip, every passenger of a session) in one append.
 *
 * Each chain's names stay private to it: renamed apart (`<index>:<name>`),
 * so two chains may define the same name and each resolves its own refs.
 * The result defines the renamed names, which are the keys of the append's
 * `namedIds` (`"0:stop"`, `"1:stop"`, …). Nothing that goes into an event changes, so
 * every id is the one appending each chain separately gives; the append's
 * `ids` hold each chain's ids in turn, and `namedIdsPerChain` reads each
 * chain's `namedIds` back out of them.
 *
 * @example
 * ```typescript
 * const chains = stops.map(stopChainFor)
 * const { ids } = yield* store.append(DraftEventChain.concatAllScoped(registry, chains))
 * const perStop = DraftEventChain.namedIdsPerChain(chains, ids) // [{ vehicleStopped }, …]
 * ```
 */
// `any` for the same invariance reason as concatChains above.
export const concatAllScopedChains = <
	EReg extends SealedEventRegistry,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
	const Chains extends readonly DraftEventChain<EReg, any, any, any>[],
>(
	registry: EReg,
	chains: Chains & ScopedCheck<Chains>
): DraftEventChain<EReg, ScopedDefined<Chains[number]>, {}, AppendedOf<Chains[number]>> => {
	checkSatisfiedOn(
		"DraftEventChain.concatAllScoped",
		registry,
		"the one given",
		chains as ReadonlyArray<
			DraftEventChain<SealedEventRegistry, DefinedNodes, RequiredInputs, string>
		>
	)
	const nodes = chains.flatMap((chain, index) => chain.nodes.map((node) => scopeNode(index, node)))
	return constructChain<EReg, ScopedDefined<Chains[number]>, {}, AppendedOf<Chains[number]>>(
		registry,
		nodes,
		new Map(nodes.flatMap((node) => (node.name === null ? [] : [[node.name, node.tag]]))),
		new Map()
	)
}

/**
 * Each chain's `namedIds`, read out of the `ids` of appending
 * `concatAllScoped(registry, chains)` (the same `chains`, in the same order).
 */
// `any` for the same invariance reason as concatChains above.
export const namedIdsOfChains = <
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
	C extends DraftEventChain<any, any, any, any>,
>(
	chains: ReadonlyArray<C>,
	ids: ReadonlyArray<string>
): ReadonlyArray<{
	readonly [K in keyof DefinedOf<C> & string]: EventIdBrand<DefinedOf<C>[K]>
}> => {
	const total = chains.reduce((n, chain) => n + chain.nodes.length, 0)
	if (total !== ids.length) {
		throw new Error(
			`DraftEventChain.namedIdsPerChain: the chains hold ${total} events, the append returned ${ids.length} ids`
		)
	}
	// `Object.fromEntries` rebuilds a plain index-signature `Record<string,
	// string>`, never the mapped-type-over-the-generic-`C`'s-own-`Defined`
	// shape this function declares as its return — the same widening gap as
	// `withEntry` in EventRegistry.ts and `toDraftNode` above, here at the
	// function's own return rather than at a helper boundary.
	return chains.reduce<{
		readonly offset: number
		readonly out: ReadonlyArray<Record<string, string>>
	}>(
		(acc, chain) => ({
			offset: acc.offset + chain.nodes.length,
			out: [
				...acc.out,
				Object.fromEntries(
					chain.nodes.flatMap((node, k) =>
						node.name === null ? [] : [[node.name, ids[acc.offset + k]]]
					)
				),
			],
		}),
		{ offset: 0, out: [] }
		// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
	).out as any
}

// ============================================================================
// Namespace — type helpers merged onto the DraftEventChain export
// ============================================================================

// eslint-disable-next-line @typescript-eslint/no-namespace -- companion namespace for type helpers
export namespace DraftEventChain {
	/**
	 * The shape of the Defined type-parameter: maps node name -> event tag.
	 */
	export type Defined = DefinedNodes

	/**
	 * The shape of the Required type-parameter: maps input-slot name -> event tag.
	 */
	export type Required = RequiredInputs

	/**
	 * Extract the Defined map from a DraftEventChain instance type.
	 *
	 * @example
	 * type MyDefined = DraftEventChain.InferDefined<typeof myChain>
	 * // => { org: "OrganizationCreated"; project: "ProjectCreated" }
	 */
	export type InferDefined<T> = DefinedOf<T>

	/**
	 * Extract the Required map from a DraftEventChain instance type.
	 *
	 * @example
	 * type MyRequired = DraftEventChain.InferRequired<typeof myChain>
	 * // => { projectId: "ProjectCreated" }
	 */
	export type InferRequired<T> = RequiredOf<T>

	/**
	 * The return type of append()'s namedIds for a given Defined map.
	 * Maps each node name to its resolved EventIdBrand.
	 *
	 * @example
	 * type Result = DraftEventChain.ExecutionResult<typeof myChain>
	 * // => { readonly org: EventIdBrand<"OrganizationCreated">; ... }
	 */
	export type ExecutionResult<T> = {
		readonly [K in keyof InferDefined<T> & string]: EventIdBrand<InferDefined<T>[K]>
	}

	/**
	 * Extract the union of event tags added via append() from a DraftEventChain instance type.
	 *
	 * @example
	 * type MyAppended = DraftEventChain.InferAppended<typeof myChain>
	 * // => "AuditLogCreated" | "NotificationSent"
	 */
	export type InferAppended<T> = AppendedOf<T>

	/**
	 * Concatenates a fixed list of satisfied chains into one, in argument order.
	 * A node name defined by two chains, or a list spread from an array, does
	 * not compile; see `concatChains`.
	 */
	export const concat = concatChains

	/**
	 * Concatenates any number of satisfied, anonymous (`.add`-only) chains into
	 * one, in array order; see `concatAllChains`.
	 */
	export const concatAll = concatAllChains

	/**
	 * Concatenates any number of satisfied chains, named or not, into one, in
	 * array order, each chain's names private to it; see `concatAllScopedChains`.
	 */
	export const concatAllScoped = concatAllScopedChains

	/** Each chain's namedIds out of a `concatAllScoped` append's ids; see `namedIdsOfChains`. */
	export const namedIdsPerChain = namedIdsOfChains
}
