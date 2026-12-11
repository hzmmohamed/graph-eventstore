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
 * schema by fixed seeds, as `laws/History.ts` draws payloads) against a store
 * whose `captureContext` records the filters and stops the run there. Nothing
 * is appended and no handler runs.
 *
 * Probing can miss a branch: an input that never takes it, an input that fails
 * to decode (an `eventIdSchema` field names no stored event), a
 * `.resolvedFilters` step whose facts are absent. The record says how many
 * probes reached `captureContext`, and {@link recorder} is the backstop: a
 * layer over a real store that logs the shapes every captured context pins.
 *
 * Out of scope here (later todos): role paths and refinements of a shape
 * (P02 extends {@link WatchShape}), the placement laws (law:placement-12).
 *
 * @module
 */
import { Arbitrary, Effect, Exit, Layer, Option, Result, Schema } from "effect"

import { isCanonicalValue } from "./EventHash.js"
import { EventStore } from "./GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "./GraphEventStoreClientMemory.js"
import { leavesOf, pinnedPart } from "./FilterLeaves.js"

import type { AnyCommandDefinition } from "./CommandRegistry.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FilterExpr, LineageEventFilter } from "./LineageEventFilter.js"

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
 * filter's pinned part (an advisory leaf of an `or` drops out; an `and` with a
 * pinned part stays whole, as `pinnedPart` says).
 */
export const shapesOfFilters = (
	filters: Readonly<Record<string, FilterExpr<SealedEventRegistry>>>
): ReadonlyArray<WatchShape> =>
	normalise(
		Object.values(filters).flatMap((filter) =>
			Option.match(pinnedPart(filter), {
				onNone: () => [],
				onSome: (pinned) => leavesOf(pinned).flatMap(leafShapes),
			})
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

/** A store whose `captureContext` passes its filters to `onCapture` first. */
const recording = (
	onCapture: (filters: AnyFilters) => Option.Option<Effect.Effect<never>>
): Layer.Layer<EventStore, never, EventStore> =>
	Layer.effect(
		EventStore,
		Effect.map(Effect.service(EventStore), (store) => ({
			...store,
			captureContext: ((filters: AnyFilters) =>
				Option.getOrElse(onCapture(filters), () => store.captureContext(filters))) as typeof store.captureContext,
		}))
	)

/** A fresh {@link Recorder}. */
export const recorder = (): Recorder => {
	const seen: Array<WatchShape> = []
	const read = new Set<string>()
	return {
		layer: recording((filters) => {
			seen.push(...shapesOfFilters(filters))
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
 * The footprint of one command, by probing it (see the module comment) over
 * a fresh memory store of `eventRegistry`, the registry its commands are
 * typed by.
 */
export const of = (
	command: AnyCommandDefinition,
	eventRegistry: SealedEventRegistry,
	options: ProbeOptions = {}
): Effect.Effect<CommandFootprint> =>
	Effect.gen(function* () {
		const total = options.probes ?? DEFAULT_PROBES
		const pins: Array<WatchShape> = []
		const reads = new Set<string>()
		const missed = new Set<string>()
		let captured = 0
		const probeStore = recording((filters) => {
			pins.push(...shapesOfFilters(filters))
			for (const tag of tagsRead(filters)) reads.add(tag)
			captured++
			return Option.some(Effect.die(new ProbeStop()))
		}).pipe(Layer.provide(InMemoryStoreLayer(eventRegistry)))

		const inputs = yield* generatedInputs(command, total, options.seed ?? 0)
		for (const input of inputs) {
			if (Option.isNone(input)) {
				missed.add("no input could be generated from the input schema")
				continue
			}
			const before = captured
			// The command's own services (`.uses`) are only read by its handler,
			// which a probe never reaches; a probe that gets there dies here.
			const exit = yield* Effect.exit(
				command.execute(input.value).pipe(Effect.provide(probeStore)) as Effect.Effect<unknown, unknown>
			)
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
