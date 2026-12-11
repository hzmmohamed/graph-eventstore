/**
 * Footprints: what each command of a command registry pins, reads and emits,
 * derived without declarations (P03, `docs/architecture/dynamic-placement.md`
 * §2.3 and §7.4). The one owner of `Footprint`: V06's lint reads it, storage
 * classes read the free-tag list from it.
 *
 * A command's filters are functions of its input, so the concrete keys exist
 * only per command instance; the *shape* of each pinned leaf is fixed by the
 * code. {@link of} finds the shapes by probing: it runs the command's own
 * pipeline on generated inputs (drawn from `Arbitrary.schema` of its input
 * schema by fixed seeds, as graph-eventstore-testing's `laws/History.ts` draws payloads) against a store
 * whose `captureContext` records the filters and stops the run there. Nothing
 * is appended and no handler runs.
 *
 * Probing can miss a branch: an input that never takes it, an input that fails
 * to decode (an `eventIdSchema` field names no stored event), a
 * `.resolvedFilters` step whose facts are absent. The record says how many
 * probes reached `captureContext`, and {@link recorder} is the backstop: a
 * layer over a real store that logs the shapes every captured context pins.
 * A `setup` ({@link ProbeOptions}) seeds each probe's store first, and an
 * event-id field (`eventIdSchema`) takes an id of its tag from that store, so
 * a command whose input names stored events can be probed too.
 *
 * A rule's footprint ({@link of} given a rule, V06) is what it reads: the tags
 * its query's sources select (probed as `Model.make` probes them) and its
 * `forEach` tag. `laws/Rules.ts` reads both kinds to skip commands that cannot
 * affect a rule and to lint a command that can break one without pinning.
 *
 * Out of scope here (later todos): role paths and refinements of a shape
 * (P02 extends {@link WatchShape}), the placement laws (law:placement-12).
 *
 * @module
 */
import { sequenceOf } from "./Position.js"
import { Arbitrary, Effect, Exit, Layer, Option, Result, Schema, Stream } from "effect"

import { isCanonicalValue } from "./EventHash.js"
import { EventStore } from "./EventStore.js"
import { InMemoryStoreLayer } from "./EventStoreMemory.js"
import { leavesOf } from "./FilterLeaves.js"
import { makeLineageEventFilter } from "./LineageEventFilter.js"
import { sourceTags } from "./QueryProbe.js"
import { eventIdFields } from "./StoreSchemas.js"

import type { AnyCommandDefinition } from "./CommandRegistry.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FilterExpr, LineageEventFilter } from "./LineageEventFilter.js"
import type { CaptureOptions } from "./ReadContext.js"
import type { AnyRule } from "./Rule.js"

// ============================================================================
// Watch shapes
// ============================================================================

/**
 * What a pinned leaf is anchored by: an ancestor of the named tag (a
 * `tracesTo` key), the event itself (an `ids` leaf), or nothing (`Any`, ⊤:
 * the leaf watches every event of its tag).
 */
export type Anchor =
	| { readonly _tag: "Ancestor"; readonly tag: string }
	| { readonly _tag: "Self" }
	| { readonly _tag: "Any" }

/**
 * `(event tag, anchor)`: the shape of a key some command pins, a property of
 * the command registry (dynamic-placement §2.1). Defined here for 0.1; P02
 * adds role paths and `field = value` refinements.
 */
export interface WatchShape {
	readonly tag: string
	readonly anchor: Anchor
}

const anchorText = (anchor: Anchor): string =>
	anchor._tag === "Ancestor" ? anchor.tag : anchor._tag === "Self" ? "self" : "⊤"

/** `(BookLoaned, BookAdded)`, `(BookLoaned, self)`, `(BookAdded, ⊤)`. */
export const formatShape = (shape: WatchShape): string => `(${shape.tag}, ${anchorText(shape.anchor)})`

/** Shapes without duplicates, sorted by their printed form (stable across runs). */
const normalise = (shapes: Iterable<WatchShape>): ReadonlyArray<WatchShape> => {
	const byKey = new Map<string, WatchShape>()
	for (const shape of shapes) byKey.set(formatShape(shape), shape)
	return [...byKey.keys()].sort().map((key) => byKey.get(key)!)
}

/**
 * The shapes one leaf pins: one per `tracesTo` key it names ids under, `self`
 * when it names its own ids, ⊤ when it names neither.
 */
const leafShapes = (leaf: LineageEventFilter<SealedEventRegistry>): ReadonlyArray<WatchShape> => {
	const tracesTo = leaf.tracesTo as Readonly<Record<string, unknown>>
	const shapes: Array<WatchShape> = Object.entries(tracesTo)
		.filter(([, entry]) => entry !== undefined)
		.map(([ancestor]) => ({ tag: leaf.eventTag, anchor: { _tag: "Ancestor", tag: ancestor } }))
	if (leaf.ids !== undefined) shapes.push({ tag: leaf.eventTag, anchor: { _tag: "Self" } })
	if (shapes.length === 0) shapes.push({ tag: leaf.eventTag, anchor: { _tag: "Any" } })
	return shapes
}

/**
 * The watch shapes a context's filters pin: the shapes of the leaves of each
 * filter the context does not read advisory (`CaptureOptions.advisory`).
 */
export const shapesOfFilters = (
	filters: Readonly<Record<string, FilterExpr<SealedEventRegistry>>>,
	options?: CaptureOptions<AnyFilters>
): ReadonlyArray<WatchShape> =>
	normalise(
		Object.entries(filters).flatMap(([key, filter]) =>
			options?.advisory?.[key] === undefined ? leavesOf(filter).flatMap(leafShapes) : []
		)
	)

/** Every tag a context's filters read, pinned or advisory, sorted. */
const tagsRead = (filters: Readonly<Record<string, FilterExpr<SealedEventRegistry>>>): ReadonlyArray<string> =>
	[...new Set(Object.values(filters).flatMap((f) => leavesOf(f).map((leaf) => leaf.eventTag)))].sort()

// ============================================================================
// Recorder
// ============================================================================

type AnyFilters = Readonly<Record<string, FilterExpr<SealedEventRegistry>>>

/**
 * The run-time backstop for what probing misses: `layer` wraps the
 * `EventStore` it is given and logs the shapes every `captureContext` pins,
 * then captures as the store would. `shapes()` is what it has seen so far.
 */
export interface Recorder {
	readonly layer: Layer.Layer<EventStore, never, EventStore>
	readonly shapes: () => ReadonlyArray<WatchShape>
	readonly reads: () => ReadonlyArray<string>
}

/** A store whose `captureContext` passes its filters and options to `onCapture` first. */
const recording = (
	onCapture: (filters: AnyFilters, options: CaptureOptions<AnyFilters> | undefined) => Option.Option<Effect.Effect<never>>
): Layer.Layer<EventStore, never, EventStore> =>
	Layer.effect(
		EventStore,
		Effect.map(Effect.service(EventStore), (store) => ({
			...store,
			captureContext: ((filters: AnyFilters, options?: CaptureOptions<AnyFilters>) =>
				Option.getOrElse(onCapture(filters, options), () =>
					store.captureContext(filters, options)
				)) as typeof store.captureContext,
		}))
	)

/** A fresh {@link Recorder}. */
export const recorder = (): Recorder => {
	const seen: Array<WatchShape> = []
	const read = new Set<string>()
	return {
		layer: recording((filters, options) => {
			seen.push(...shapesOfFilters(filters, options))
			for (const tag of tagsRead(filters)) read.add(tag)
			return Option.none()
		}),
		shapes: () => normalise(seen),
		reads: () => [...read].sort(),
	}
}

// ============================================================================
// Probing
// ============================================================================

/** How many generated inputs each command is probed with by default. */
export const DEFAULT_PROBES = 32

export interface ProbeOptions {
	/** Generated inputs per command ({@link DEFAULT_PROBES} by default). */
	readonly probes?: number
	/** The first seed; probe `i` draws its input with seed `seed + i` (0 by default). */
	readonly seed?: number
	/**
	 * Runs on each probe's fresh store before the command (seed events, say);
	 * probe `i` fills each event-id field with the `i`-th id of its tag there,
	 * cycling. None by default: the store is empty and such a field fails to
	 * decode.
	 */
	readonly setup?: Effect.Effect<unknown, unknown, EventStore>
}

/**
 * One command's footprint, with ids abstracted to tags (the record of
 * dynamic-placement §7.4, without P19's reach):
 *
 * - `pins`: the watch shapes of the filters it pins;
 * - `reads`: every tag its context reads, pinned or advisory;
 * - `emits`: the tags it declares in `.emits([...])`;
 * - `probes`: how many generated inputs ran, how many reached
 *   `captureContext`, and why the others did not (distinct reasons, sorted).
 */
export interface CommandFootprint {
	readonly command: string
	readonly pins: ReadonlyArray<WatchShape>
	readonly reads: ReadonlyArray<string>
	readonly emits: ReadonlyArray<string>
	readonly probes: {
		readonly total: number
		readonly captured: number
		readonly missed: ReadonlyArray<string>
	}
}

/** Thrown into the run once its context is recorded: nothing after the capture runs. */
class ProbeStop {
	readonly _tag = "ProbeStop"
}

/** Why a probe ended without reaching `captureContext`, in a few words. */
const missReason = (exit: Exit.Exit<unknown, unknown>): string => {
	if (Exit.isSuccess(exit)) {
		const value = exit.value
		if (Result.isResult(value)) {
			if (Result.isSuccess(value)) return "ran to completion without a context read"
			const failure = value.failure as { readonly _tag?: string }
			return `refused before the capture (${failure._tag ?? "unknown"})`
		}
		return "ran to completion without a context read"
	}
	return "failed before the capture (input decoding, a resolve step or a defect)"
}

/** How many times an input with non-canonical strings is drawn again, and the seed step between draws. */
const CANONICAL_REDRAWS = 16
const REDRAW_STRIDE = 1_000_003

/** The command's inputs, generated from its input schema by seeds and encoded. */
const generatedInputs = (command: AnyCommandDefinition, count: number, seed: number) =>
	Effect.gen(function* () {
		const schema = command.inputSchema as Schema.Codec<unknown, unknown, unknown, unknown>
		const arbitrary = Arbitrary.schema(schema)
		const encode = Schema.encodeUnknownEffect(schema)
		const inputs: Array<Option.Option<unknown>> = []
		const draw = (s: number) =>
			Effect.gen(function* () {
				const drawn = yield* Effect.option(Arbitrary.sampleEffect(arbitrary, { count: 1, seed: s }))
				return yield* Option.match(Option.flatMap(drawn, (values) => Option.fromNullishOr(values[0])), {
					onNone: () => Effect.succeedNone,
					onSome: (value) => Effect.option(encode(value) as Effect.Effect<unknown, unknown>),
				})
			})
		for (let i = 0; i < count; i++) {
			// An input whose strings an append would refuse (U+0000, a lone
			// surrogate, not NFC: `docs/spec/event-id.md` §3) is drawn again from
			// a further seed, a bounded number of times.
			let encoded = yield* draw(seed + i)
			for (let retry = 1; retry <= CANONICAL_REDRAWS && Option.exists(encoded, (v) => !isCanonicalValue(v)); retry++) {
				encoded = yield* draw(seed + i + retry * REDRAW_STRIDE)
			}
			inputs.push(encoded)
		}
		return inputs
	})

/**
 * What a rule reads, with ids abstracted to tags (V06):
 *
 * - `sources`: the tags its query's sources select, across generated
 *   parameters; `undefined` when no parameters reached them (`Model.make`
 *   warns `RuleSourcesUnprobed`);
 * - `forEach`: the tag whose events the rule is checked for, if any;
 * - `reads`: both together, sorted (`undefined` with `sources`).
 *
 * Tag-level and therefore conservative: a command emitting a source tag may
 * affect the rule's answer, never certainly does.
 */
export interface RuleFootprint {
	readonly rule: string
	readonly sources: ReadonlyArray<string> | undefined
	readonly forEach: string | undefined
	readonly reads: ReadonlyArray<string> | undefined
}

const isRule = (subject: AnyRule | AnyCommandDefinition): subject is AnyRule =>
	(subject as { readonly _tag?: unknown })._tag === "Rule"

const ruleFootprint = (rule: AnyRule): RuleFootprint => {
	const sources = Option.getOrUndefined(sourceTags(rule.over))
	const forEach = rule.forEach as string | undefined
	return {
		rule: rule.name,
		sources,
		forEach,
		reads:
			sources === undefined
				? undefined
				: [...new Set([...sources, ...(forEach === undefined ? [] : [forEach])])].sort(),
	}
}

/** Fills each event-id field of an encoded input with the `n`-th id of its tag in `pools`, cycling; an empty pool leaves it. */
const fillIds = (
	input: unknown,
	fields: ReadonlyArray<readonly [string, string]>,
	pools: ReadonlyMap<string, ReadonlyArray<string>>,
	n: number
): unknown => {
	if (fields.length === 0 || typeof input !== "object" || input === null) return input
	const filled: Record<string, unknown> = { ...(input as Record<string, unknown>) }
	for (const [field, tag] of fields) {
		const pool = pools.get(tag) ?? []
		if (pool.length > 0) filled[field] = pool[n % pool.length]
	}
	return filled
}

/** The ids of each of `tags` in the store, in sequence order. */
const idPools = (eventRegistry: SealedEventRegistry, tags: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const pools = new Map<string, ReadonlyArray<string>>()
		for (const tag of new Set(tags)) {
			const nodes = yield* Effect.orDie(
				Effect.flatMap(store.query(makeLineageEventFilter(eventRegistry, tag, {})), Stream.runCollect)
			)
			pools.set(
				tag,
				Array.from(nodes)
					.sort((a, b) => sequenceOf(a) - sequenceOf(b))
					.map((node) => node.id as string)
			)
		}
		return pools
	})

/**
 * The footprint of one command, by probing it (see the module comment) over
 * a fresh memory store of `eventRegistry`, the registry its commands are
 * typed by; or, given a rule, the rule's footprint ({@link RuleFootprint}).
 */
export function of(rule: AnyRule): Effect.Effect<RuleFootprint>
export function of(
	command: AnyCommandDefinition,
	eventRegistry: SealedEventRegistry,
	options?: ProbeOptions
): Effect.Effect<CommandFootprint>
export function of(
	subject: AnyRule | AnyCommandDefinition,
	eventRegistry?: SealedEventRegistry,
	options: ProbeOptions = {}
): Effect.Effect<RuleFootprint | CommandFootprint> {
	return isRule(subject) ? Effect.sync(() => ruleFootprint(subject)) : commandFootprint(subject, eventRegistry!, options)
}

const commandFootprint = (
	command: AnyCommandDefinition,
	eventRegistry: SealedEventRegistry,
	options: ProbeOptions
): Effect.Effect<CommandFootprint> =>
	Effect.gen(function* () {
		const total = options.probes ?? DEFAULT_PROBES
		const pins: Array<WatchShape> = []
		const reads = new Set<string>()
		const missed = new Set<string>()
		let captured = 0
		const probeStore = recording((filters, options) => {
			pins.push(...shapesOfFilters(filters, options))
			for (const tag of tagsRead(filters)) reads.add(tag)
			captured++
			return Option.some(Effect.die(new ProbeStop()))
		})
		const idFields = eventIdFields(command.inputSchema as Schema.Top)

		const inputs = yield* generatedInputs(command, total, options.seed ?? 0)
		for (const [n, input] of inputs.entries()) {
			if (Option.isNone(input)) {
				missed.add("no input could be generated from the input schema")
				continue
			}
			const before = captured
			// Each probe on a fresh store: the setup, then the command with its
			// event-id fields taken from the store. The command's own services
			// (`.uses`) are only read by its handler, which a probe never
			// reaches; a probe that gets there dies here.
			const probe = Effect.gen(function* () {
				if (options.setup !== undefined) yield* Effect.orDie(options.setup)
				const pools = yield* idPools(
					eventRegistry,
					idFields.map(([, tag]) => tag)
				)
				return yield* (
					command.execute(fillIds(input.value, idFields, pools, n)) as Effect.Effect<unknown, unknown, EventStore>
				).pipe(Effect.provide(probeStore))
			}).pipe(Effect.provide(InMemoryStoreLayer(eventRegistry)))
			const exit = yield* Effect.exit(probe)
			if (captured === before) missed.add(missReason(exit))
		}
		return {
			command: command.name,
			pins: normalise(pins),
			reads: [...reads].sort(),
			emits: [...command.emits].sort(),
			probes: { total, captured, missed: [...missed].sort() },
		}
	})

/** What footprints read of a command registry: its event registry and its commands. */
export interface AnyCommandRegistry {
	readonly eventRegistry: SealedEventRegistry
	readonly commands: Readonly<Record<string, AnyCommandDefinition>>
}

/** Every command's footprint, by name in registration order. */
export const all = (
	registry: AnyCommandRegistry,
	options: ProbeOptions = {}
): Effect.Effect<ReadonlyArray<CommandFootprint>> =>
	Effect.forEach(Object.values(registry.commands), (command) => of(command, registry.eventRegistry, options))

/** The watch-shape set of a command registry: every shape some command pins. */
export const shapes = (
	registry: AnyCommandRegistry,
	options: ProbeOptions = {}
): Effect.Effect<ReadonlyArray<WatchShape>> =>
	Effect.map(all(registry, options), (footprints) => normalise(footprints.flatMap((f) => f.pins)))

/** The registry's tags that no shape in `watched` has as its event tag, sorted. */
const freeOf = (eventRegistry: SealedEventRegistry, watched: ReadonlyArray<WatchShape>): ReadonlyArray<string> => {
	const pinned = new Set(watched.map((shape) => shape.tag))
	return Object.keys(eventRegistry.events)
		.filter((tag) => !pinned.has(tag))
		.sort()
}

/**
 * The free tags of a command registry: its event registry's tags that no
 * command pins (no watch shape has them as its event tag). An event of a free
 * tag is a free append: any unit may take it (dynamic-placement §2.3).
 */
export const freeTags = (
	registry: AnyCommandRegistry,
	options: ProbeOptions = {}
): Effect.Effect<ReadonlyArray<string>> =>
	Effect.map(shapes(registry, options), (watched) => freeOf(registry.eventRegistry, watched))

/**
 * The printed report: one footprint record per command, then the watch-shape
 * set and the free tags. A command some probes missed says so: probing can
 * miss a branch, and the {@link recorder} is the backstop.
 */
export const report = (
	registry: AnyCommandRegistry,
	options: ProbeOptions = {}
): Effect.Effect<string> =>
	Effect.map(all(registry, options), (footprints) => {
		const watched = normalise(footprints.flatMap((f) => f.pins))
		const list = (items: ReadonlyArray<string>) => (items.length === 0 ? "—" : items.join(" "))
		const lines: Array<string> = []
		for (const footprint of footprints) {
			const { total, captured, missed } = footprint.probes
			lines.push(footprint.command)
			lines.push(`  pins     ${list(footprint.pins.map(formatShape))}`)
			lines.push(`  reads    ${list(footprint.reads)}`)
			for (const tag of footprint.emits.length === 0 ? [undefined] : footprint.emits) {
				const registers = watched.filter((shape) => shape.tag === tag).map(formatShape)
				lines.push(
					tag === undefined
						? "  emits    —"
						: `  emits    ${tag}${registers.length === 0 ? " (free)" : ` → registers under ${registers.join(" ")}`}`
				)
			}
			lines.push(`  probes   ${captured}/${total} reached captureContext`)
			if (captured < total)
				for (const reason of missed) lines.push(`    missed: ${reason} — probing can miss a branch; the recorder is the backstop`)
		}
		lines.push("")
		lines.push(`watch shapes  ${list(watched.map(formatShape))}`)
		lines.push(`free tags     ${list(freeOf(registry.eventRegistry, watched))}`)
		return lines.join("\n")
	})
