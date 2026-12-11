/**
 * In-memory replicas (V07, first half): `k` memory stores of one model,
 * commands placed on replicas, sync steps, a partition, and convergence after
 * quiescence (R6).
 *
 * - **Replicas.** {@link make} builds `k` memory stores of the command
 *   registry's event registry. `setup` runs on each at logical time 0, so the
 *   replicas start equal (the same events, the same ids).
 * - **Commands.** {@link Cluster.run} runs a command on one replica, decided
 *   against that replica's store as it is (no lag: a replica's own writes are
 *   sequential; concurrency is between replicas). Time belongs to the cluster:
 *   each run takes the next logical tick, so two replicas running the same
 *   command with the same input append different events, as two devices would.
 * - **Sync steps.** {@link Cluster.sync} moves a downward-closed set of the
 *   events one replica holds and another lacks through the receiver's
 *   `insertReplicatedEvent` (no transport: the sync-path variant is V11). The
 *   set is delivered in a chosen order. An event whose parent has not arrived
 *   is refused with `MissingCausalParent` (contract rule 1) and **parked**
 *   outside the store; each later insert retries the parked events, so a child
 *   delivered before its parent applies once the parent does. The store's
 *   append rule is never weakened.
 * - **Partition.** {@link Cluster.partition} splits the replicas into groups;
 *   a sync across groups delivers nothing until {@link Cluster.heal}. A run of
 *   {@link converge} uses one partition by default, healed before quiescence.
 * - **Quiescence and convergence.** {@link Cluster.quiesce} syncs every
 *   reachable pair until a whole round moves nothing; {@link Cluster.compare}
 *   then says whether every replica holds the same events (id, tag, encoded
 *   payload, encoded backlinks, `occurredAt`, ancestor closure) with nothing
 *   parked.
 * - **Sampled schedules.** {@link converge} draws schedules from a seed:
 *   commands on random replicas and sync steps between random replicas of one
 *   side (random down-sets, random delivery orders: parents first, children
 *   first or shuffled), then heals, quiesces and compares; it fails with
 *   {@link Diverged} on the first schedule whose replicas differ. Every
 *   schedule is reproducible from its seed. An `afterQuiescence` hook runs on the healed,
 *   quiesced cluster (the rules re-checked under merge, PR76).
 *
 * Out of scope here: classifying rules under merge and the two-branch
 * counterexample (PR76), clock skew, more than one partition by default, the
 * real transport (V11).
 *
 * @module
 */
import { Clock, Data, DateTime, Effect, Layer, Stream } from "effect"

import { tag as tagFilter } from "../Filter.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import * as Explore from "./Explore.js"

import type { Scope } from "effect"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { FetchEventResponse } from "../SyncPorts.js"

// ============================================================================
// Options and steps
// ============================================================================

export interface ReplicasOptions {
	/** How many replicas, `k` (default 3). */
	readonly replicas?: number
	/** Runs on every replica at logical time 0 (seed events, say): the replicas start equal. */
	readonly setup?: Effect.Effect<unknown, unknown, EventStore>
	/** The commands placed on replicas, by name (default: every command of the registry). */
	readonly commands?: ReadonlyArray<string>
	/** Per command name: how its inputs are formed (as {@link Explore.ExploreOptions.inputs}). */
	readonly inputs?: Readonly<Record<string, Explore.CommandInputs>>
}

/**
 * The order a sync step delivers its events in: `"parents-first"` (sequence
 * order on the sender), `"children-first"` (the reverse: every event but the
 * roots parks, then applies) or `"shuffled"` (a seeded random order).
 */
export type Delivery = "parents-first" | "children-first" | "shuffled"

export interface SyncOptions {
	/**
	 * The events to move (default: every event `from` holds that `to` lacks).
	 * With `close` (the default) they are closed downward: their ancestors that
	 * `from` holds and `to` lacks move too.
	 */
	readonly ids?: ReadonlyArray<string>
	/** Close `ids` downward (default true). False moves exactly `ids`, so a child can arrive without its parent. */
	readonly close?: boolean
	/** Default `"parents-first"`. */
	readonly delivery?: Delivery
	/** Seeds a `"shuffled"` delivery (default 0). */
	readonly seed?: number
}

/** One thing that happened to the cluster, in order. */
export type Step =
	| {
			readonly _tag: "Run"
			readonly replica: number
			readonly command: string
			/** The encoded input the command ran with. */
			readonly input: unknown
			/** Its logical time, in seconds after {@link Explore.EPOCH}. */
			readonly time: number
			readonly outcome: Explore.Outcome
	  }
	| {
			readonly _tag: "Sync"
			readonly from: number
			readonly to: number
			/** The ids delivered, in delivery order (none when `blocked`). */
			readonly delivered: ReadonlyArray<string>
			/** The ids refused with `MissingCausalParent` on delivery and parked. */
			readonly parked: ReadonlyArray<string>
			/** The ids the receiver's store took, in the order it took them (parked ones once their parents arrived). */
			readonly applied: ReadonlyArray<string>
			/** The two replicas are on different sides of a partition: nothing moved. */
			readonly blocked: boolean
	  }
	| { readonly _tag: "Partition"; readonly groups: ReadonlyArray<ReadonlyArray<number>> }
	| { readonly _tag: "Heal" }

/** One stored event as replicas are compared. */
export interface StoredEvent {
	readonly id: string
	readonly tag: string
	/** The encoded payload as canonical JSON (keys sorted). */
	readonly payload: string
	readonly backlinks: Readonly<Record<string, string>>
	readonly occurredAt: number
	/** The ancestor closure, sorted. */
	readonly closure: ReadonlyArray<string>
}

/** Whether every replica holds the same events with nothing parked, and where not. */
export interface Comparison {
	readonly equal: boolean
	/** Per replica: how many events it holds. */
	readonly sizes: ReadonlyArray<number>
	/** One line per difference against replica 0, and per replica with parked events. */
	readonly differences: ReadonlyArray<string>
}

/** What {@link Cluster.quiesce} did. */
export interface Quiescence {
	/** Rounds of syncing every reachable ordered pair, the last of which moved nothing. */
	readonly rounds: number
	/** Events applied in all. */
	readonly applied: number
}

/** `k` replicas of one model (see the module comment). */
export interface Cluster {
	readonly size: number
	/** Runs `command` with `input` (encoded) on `replica`, at the next logical tick. */
	readonly run: (replica: number, command: string, input: unknown) => Effect.Effect<Extract<Step, { _tag: "Run" }>>
	/** Moves events from `from` to `to` through `to`'s `insertReplicatedEvent` (see {@link SyncOptions}). */
	readonly sync: (from: number, to: number, options?: SyncOptions) => Effect.Effect<Extract<Step, { _tag: "Sync" }>>
	/** Splits the replicas into `groups` (every replica in exactly one); a sync across groups moves nothing. */
	readonly partition: (groups: ReadonlyArray<ReadonlyArray<number>>) => Effect.Effect<void>
	/** Ends the partition. */
	readonly heal: Effect.Effect<void>
	/** Whether `from` can sync to `to` now. */
	readonly reachable: (from: number, to: number) => boolean
	/** Syncs every reachable ordered pair, parents first, until a round moves nothing. */
	readonly quiesce: Effect.Effect<Quiescence>
	/** Compares the replicas (see {@link Comparison}). */
	readonly compare: Effect.Effect<Comparison>
	/** A replica's events, sorted by id. */
	readonly events: (replica: number) => Effect.Effect<ReadonlyArray<StoredEvent>>
	/** The ids parked at a replica, waiting for a parent. */
	readonly parked: (replica: number) => ReadonlyArray<string>
	/** Runs `effect` on a replica's store (to read it, or check a rule there). */
	readonly on: <A, E>(replica: number, effect: Effect.Effect<A, E, EventStore>) => Effect.Effect<A, E>
	/** Every step so far, in order. */
	readonly steps: ReadonlyArray<Step>
}

// ============================================================================
// Reading a replica
// ============================================================================

/** Canonical JSON: object keys sorted at every depth. */
const canonical = (value: unknown): string =>
	JSON.stringify(value, (_, v: unknown) =>
		v !== null && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: v
	)

/** One held event: as compared, and as a sender ships it. */
interface Held {
	readonly sequence: number
	readonly stored: StoredEvent
	readonly wire: FetchEventResponse
}

/** Every event of the store in context, in sequence order. */
const heldEvents = (registry: SealedEventRegistry) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const stream = yield* store.queryStream(tagFilter(registry, Object.keys(registry.events)))
		const nodes = Array.from(yield* Stream.runCollect(stream))
		return nodes
			.map(
				(node): Held => ({
					sequence: node.sequenceNumber,
					stored: {
						id: node.id,
						tag: node.tag,
						payload: canonical(node.encodedPayload),
						backlinks: node.encodedBacklinks,
						occurredAt: DateTime.toEpochMillis(node.occurredAt),
						closure: [...node.ancestorClosure].sort(),
					},
					wire: {
						id: node.id,
						tag: node.tag,
						payload: node.encodedPayload,
						occurredAt: node.occurredAt,
						persistedAt: node.persistedAt,
						backlinks: node.encodedBacklinks,
						...(node.rev === undefined ? {} : { rev: node.rev }),
					} as FetchEventResponse,
				})
			)
			.sort((a, b) => a.sequence - b.sequence)
	}).pipe(Effect.orDie)

const sameEvent = (a: StoredEvent, b: StoredEvent): boolean =>
	a.tag === b.tag &&
	a.payload === b.payload &&
	canonical(a.backlinks) === canonical(b.backlinks) &&
	a.occurredAt === b.occurredAt &&
	a.closure.join(",") === b.closure.join(",")

// ============================================================================
// Seeded draws
// ============================================================================

/** A small seeded generator (mulberry32): `next(bound)` is an integer below `bound`. */
const generator = (seed: number) => {
	let state = seed >>> 0
	return (bound: number): number => {
		state = (state + 0x6d2b79f5) >>> 0
		let t = state
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * bound)
	}
}

const shuffle = <A>(items: ReadonlyArray<A>, next: (bound: number) => number): ReadonlyArray<A> => {
	const out = [...items]
	for (let i = out.length - 1; i > 0; i--) {
		const j = next(i + 1)
		;[out[i], out[j]] = [out[j]!, out[i]!]
	}
	return out
}

// ============================================================================
// The cluster
// ============================================================================

/** `insertReplicatedEvent`'s verdict on one delivery: taken, or refused for a missing parent. */
const insert = (wire: FetchEventResponse) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		return yield* store.insertReplicatedEvent(wire).pipe(
			Effect.as(true),
			Effect.catchTag("MissingCausalParent", () => Effect.succeed(false)),
			Effect.orDie
		)
	})

/**
 * Builds `k` replicas of `registry`'s event registry, each with `setup` run at
 * logical time 0 (see the module comment). The stores live as long as the scope.
 */
export const make = (
	registry: Explore.AnyCommandRegistry,
	options: ReplicasOptions = {}
): Effect.Effect<Cluster, never, Scope.Scope> =>
	Effect.gen(function* () {
		const k = options.replicas ?? 3
		if (!Number.isInteger(k) || k < 1) return yield* Effect.die(new RangeError(`Replicas: ${k} replicas`))
		const eventRegistry = registry.eventRegistry
		const stores = yield* Effect.forEach(Array.from({ length: k }), () =>
			Effect.map(Layer.build(InMemoryStoreLayer(eventRegistry)), (context) => Layer.succeedContext(context))
		)
		const parkedAt: Array<Map<string, FetchEventResponse>> = stores.map(() => new Map())
		const steps: Array<Step> = []
		let side: ReadonlyArray<number> | undefined
		let tick = 0

		const check = (replica: number) => {
			if (!Number.isInteger(replica) || replica < 0 || replica >= k) {
				throw new RangeError(`Replicas: no replica ${replica} of ${k}`)
			}
		}
		const on = <A, E>(replica: number, effect: Effect.Effect<A, E, EventStore>): Effect.Effect<A, E> =>
			Effect.suspend(() => {
				check(replica)
				return Effect.provide(effect, stores[replica]!)
			})

		if (options.setup !== undefined) {
			const setup = options.setup
			yield* Effect.forEach(stores, (_, r) =>
				on(r, Effect.orDie(setup).pipe(Effect.provideService(Clock.Clock, Explore.fixedClock(0)))),
			{ discard: true })
		}

		const run: Cluster["run"] = (replica, command, input) =>
			Effect.gen(function* () {
				const definition = registry.commands[command]
				if (definition === undefined) return yield* Effect.die(new Error(`Replicas: no command "${command}" in the registry`))
				const time = ++tick
				const outcome = yield* on(
					replica,
					Effect.gen(function* () {
						const store = yield* EventStore
						const snapshot = yield* Effect.orDie(store.getLatestSequenceNumber)
						const { outcome } = yield* Explore.runDecision(
							{ model: { command: definition }, input: input as Readonly<Record<string, unknown>>, snapshot },
							time
						)
						return outcome
					})
				)
				const step = { _tag: "Run", replica, command, input, time, outcome } as const
				steps.push(step)
				return step
			})

		const reachable = (from: number, to: number): boolean => side === undefined || side[from] === side[to]

		const sync: Cluster["sync"] = (from, to, syncOptions = {}) =>
			Effect.gen(function* () {
				check(from)
				check(to)
				if (!reachable(from, to)) {
					const step = { _tag: "Sync", from, to, delivered: [], parked: [], applied: [], blocked: true } as const
					steps.push(step)
					return step
				}
				const sent = yield* on(from, heldEvents(eventRegistry))
				const has = new Set((yield* on(to, heldEvents(eventRegistry))).map((held) => held.stored.id))
				const missing = sent.filter((held) => !has.has(held.stored.id))
				let chosen: ReadonlyArray<Held>
				if (syncOptions.ids === undefined) chosen = missing
				else if (syncOptions.close === false) {
					const wanted = new Set(syncOptions.ids)
					chosen = missing.filter((held) => wanted.has(held.stored.id))
				} else {
					const wanted = new Set(syncOptions.ids)
					for (const held of missing) if (wanted.has(held.stored.id)) for (const a of held.stored.closure) wanted.add(a)
					chosen = missing.filter((held) => wanted.has(held.stored.id))
				}
				const delivery = syncOptions.delivery ?? "parents-first"
				const ordered =
					delivery === "parents-first"
						? chosen
						: delivery === "children-first"
							? [...chosen].reverse()
							: shuffle(chosen, generator(syncOptions.seed ?? 0))

				const park = parkedAt[to]!
				const parked: Array<string> = []
				const applied: Array<string> = []
				yield* on(
					to,
					Effect.gen(function* () {
						for (const held of ordered) {
							if (!(yield* insert(held.wire))) {
								park.set(held.wire.id, held.wire)
								parked.push(held.wire.id)
								continue
							}
							applied.push(held.wire.id)
							// A parent arrived: retry the parked events until none applies.
							let progress = true
							while (progress) {
								progress = false
								for (const [id, wire] of park) {
									if (yield* insert(wire)) {
										park.delete(id)
										applied.push(id)
										progress = true
									}
								}
							}
						}
					})
				)
				const step = {
					_tag: "Sync",
					from,
					to,
					delivered: ordered.map((held) => held.wire.id),
					parked,
					applied,
					blocked: false,
				} as const
				steps.push(step)
				return step
			})

		const partition: Cluster["partition"] = (groups) =>
			Effect.suspend(() => {
				const assigned: Array<number | undefined> = stores.map(() => undefined)
				groups.forEach((group, g) =>
					group.forEach((r) => {
						check(r)
						if (assigned[r] !== undefined) throw new RangeError(`Replicas: replica ${r} is in two groups`)
						assigned[r] = g
					})
				)
				const unassigned = assigned.findIndex((g) => g === undefined)
				if (unassigned >= 0) throw new RangeError(`Replicas: replica ${unassigned} is in no group`)
				side = assigned as ReadonlyArray<number>
				steps.push({ _tag: "Partition", groups })
				return Effect.void
			})

		const heal = Effect.sync(() => {
			side = undefined
			steps.push({ _tag: "Heal" })
		})

		const quiesce = Effect.gen(function* () {
			let rounds = 0
			let total = 0
			for (;;) {
				rounds++
				let moved = 0
				for (let from = 0; from < k; from++) {
					for (let to = 0; to < k; to++) {
						if (from === to || !reachable(from, to)) continue
						const step = yield* sync(from, to)
						moved += step.applied.length
					}
				}
				total += moved
				if (moved === 0) return { rounds, applied: total } satisfies Quiescence
			}
		})

		const events = (replica: number) =>
			Effect.map(on(replica, heldEvents(eventRegistry)), (held) =>
				held.map((h) => h.stored).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
			)

		const compare = Effect.gen(function* () {
			const all = yield* Effect.forEach(stores, (_, r) => events(r))
			const differences: Array<string> = []
			const first = new Map(all[0]!.map((event) => [event.id, event]))
			all.forEach((held, r) => {
				if (parkedAt[r]!.size > 0) differences.push(`replica ${r} has ${parkedAt[r]!.size} parked: ${[...parkedAt[r]!.keys()].join(", ")}`)
				if (r === 0) return
				const mine = new Map(held.map((event) => [event.id, event]))
				for (const [id, event] of first) {
					const other = mine.get(id)
					if (other === undefined) differences.push(`replica ${r} lacks ${event.tag} ${id}`)
					else if (!sameEvent(event, other)) differences.push(`replica ${r} holds ${event.tag} ${id} differently`)
				}
				for (const [id, event] of mine) {
					if (!first.has(id)) differences.push(`replica ${r} holds ${event.tag} ${id}, which replica 0 lacks`)
				}
			})
			return { equal: differences.length === 0, sizes: all.map((held) => held.length), differences } satisfies Comparison
		})

		return {
			size: k,
			run,
			sync,
			partition,
			heal,
			reachable,
			quiesce,
			compare,
			events,
			parked: (replica) => {
				check(replica)
				return [...parkedAt[replica]!.keys()]
			},
			on,
			steps,
		} satisfies Cluster
	})

// ============================================================================
// Sampled schedules
// ============================================================================

export interface ConvergeOptions<A = unknown> extends ReplicasOptions {
	/** Seeds every schedule (schedule `i` draws from `seed + i`; default 0). */
	readonly seed?: number
	/** How many schedules (default 20). */
	readonly schedules?: number
	/** Commands and sync steps drawn per schedule, before the heal (default 10). */
	readonly steps?: number
	/**
	 * The partition the schedule runs under until it heals: the groups, or
	 * `false` for none. Default one partition: the first `ceil(k / 2)`
	 * replicas against the rest (none when `k` is 1).
	 */
	readonly partition?: ReadonlyArray<ReadonlyArray<number>> | false
	/** Out of 100, how many drawn steps are commands; the rest are sync steps (default 60). */
	readonly runShare?: number
	/** Runs on each schedule's cluster once it has healed, quiesced and compared equal. */
	readonly afterQuiescence?: (cluster: Cluster, schedule: number) => Effect.Effect<A>
}

/** One sampled schedule and how it ended. */
export interface Schedule<A = unknown> {
	readonly seed: number
	readonly steps: ReadonlyArray<Step>
	readonly quiescence: Quiescence
	readonly comparison: Comparison
	/** What `afterQuiescence` returned, if given. */
	readonly result: A | undefined
}

export interface ConvergenceReport<A = unknown> {
	readonly schedules: ReadonlyArray<Schedule<A>>
	readonly text: string
}

/** A schedule after which the replicas differ, healed and quiesced. */
export class Diverged extends Data.TaggedError("Diverged")<{
	readonly seed: number
	readonly steps: ReadonlyArray<Step>
	readonly differences: ReadonlyArray<string>
}> {
	override get message(): string {
		return [
			`replicas differ after quiescence (schedule seed ${this.seed}):`,
			...this.differences.map((line) => `  ${line}`),
			"schedule:",
			...this.steps.map((step) => `  ${describeStep(step)}`),
		].join("\n")
	}
}

/** One step as a line of text. */
export const describeStep = (step: Step): string => {
	switch (step._tag) {
		case "Run":
			return `r${step.replica}: ${step.command} ${JSON.stringify(step.input)} at ${step.time} → ${step.outcome._tag}`
		case "Sync":
			return step.blocked
				? `r${step.from} → r${step.to}: blocked by the partition`
				: `r${step.from} → r${step.to}: ${step.delivered.length} delivered, ${step.parked.length} parked, ${step.applied.length} applied`
		case "Partition":
			return `partition ${step.groups.map((group) => `{${group.map((r) => `r${r}`).join(", ")}}`).join(" | ")}`
		case "Heal":
			return "heal"
	}
}

const defaultPartition = (k: number): ReadonlyArray<ReadonlyArray<number>> | false => {
	if (k < 2) return false
	const cut = Math.ceil(k / 2)
	return [Array.from({ length: cut }, (_, i) => i), Array.from({ length: k - cut }, (_, i) => cut + i)]
}

/** A command on a replica drawn from what that replica holds, or none when no command's inputs can be formed. */
const drawRun = (
	cluster: Cluster,
	models: ReadonlyArray<Explore.CommandModel>,
	replica: number,
	next: (bound: number) => number
) =>
	Effect.gen(function* () {
		const held = yield* cluster.events(replica)
		const pools = (model: Explore.CommandModel) =>
			model.ids.map(([, tag]) => held.filter((event) => event.tag === tag).map((event) => event.id).sort())
		const feasible = models.filter((model) => model.bases.length > 0 && pools(model).every((pool) => pool.length > 0))
		if (feasible.length === 0) return undefined
		const model = feasible[next(feasible.length)]!
		const base = model.bases[next(model.bases.length)]!
		const picks = pools(model)
		const input = { ...base, ...Object.fromEntries(model.ids.map(([key], i) => [key, picks[i]![next(picks[i]!.length)]])) }
		return yield* cluster.run(replica, model.command.name, input)
	})

/**
 * Convergence over sampled schedules (R6): for each schedule, `k` replicas
 * start from `setup`, split by the partition, take `steps` drawn commands and
 * sync steps (each sync between two replicas of one side, a random down-set
 * of what the receiver lacks, in a random delivery order), heal, quiesce and
 * compare. Fails with {@link Diverged} on the first schedule whose replicas
 * differ.
 */
export const converge = <A = undefined>(
	registry: Explore.AnyCommandRegistry,
	options: ConvergeOptions<A> = {}
): Effect.Effect<ConvergenceReport<A>, Diverged> =>
	Effect.gen(function* () {
		const k = options.replicas ?? 3
		const seed = options.seed ?? 0
		const count = options.schedules ?? 20
		const length = options.steps ?? 10
		const runShare = options.runShare ?? 60
		const groups = options.partition ?? defaultPartition(k)
		const names = options.commands ?? Object.keys(registry.commands)
		const models = yield* Effect.forEach(names, (name) => {
			const command = registry.commands[name]
			return command === undefined
				? Effect.die(new Error(`Replicas: no command "${name}" in the registry`))
				: Explore.modelOf(command, options.inputs?.[name])
		})

		const schedules: Array<Schedule<A>> = []
		for (let i = 0; i < count; i++) {
			const scheduleSeed = seed + i
			const schedule = yield* Effect.scoped(
				Effect.gen(function* () {
					const next = generator(scheduleSeed)
					const cluster = yield* make(registry, options)
					if (groups !== false) yield* cluster.partition(groups)
					for (let s = 0; s < length; s++) {
						const replica = next(k)
						if (k === 1 || next(100) < runShare) {
							const ran = yield* drawRun(cluster, models, replica, next)
							if (ran !== undefined) continue
						}
						const peers = Array.from({ length: k }, (_, r) => r).filter(
							(r) => r !== replica && cluster.reachable(r, replica)
						)
						if (peers.length === 0) continue
						const from = peers[next(peers.length)]!
						const held = new Set((yield* cluster.events(replica)).map((event) => event.id))
						const lacking = (yield* cluster.events(from)).filter((event) => !held.has(event.id))
						// A random subset, closed downward by the sync.
						const ids = lacking.filter(() => next(2) === 0).map((event) => event.id)
						const delivery = (["parents-first", "children-first", "shuffled"] as const)[next(3)]!
						yield* cluster.sync(from, replica, { ids, delivery, seed: next(2 ** 31) })
					}
					yield* cluster.heal
					const quiescence = yield* cluster.quiesce
					const comparison = yield* cluster.compare
					if (!comparison.equal) {
						return yield* new Diverged({ seed: scheduleSeed, steps: [...cluster.steps], differences: comparison.differences })
					}
					const result = options.afterQuiescence === undefined ? undefined : yield* options.afterQuiescence(cluster, i)
					return { seed: scheduleSeed, steps: [...cluster.steps], quiescence, comparison, result } satisfies Schedule<A>
				})
			)
			schedules.push(schedule)
		}
		return { schedules, text: describe(schedules, k, groups) }
	})

/** A run of {@link converge} as text: what the schedules covered. */
const describe = (
	schedules: ReadonlyArray<Schedule<unknown>>,
	k: number,
	groups: ReadonlyArray<ReadonlyArray<number>> | false
): string => {
	const all = schedules.flatMap((schedule) => schedule.steps)
	const runs = all.filter((step) => step._tag === "Run")
	const accepted = runs.filter((step) => step.outcome._tag === "Accepted").length
	const syncs = all.filter((step) => step._tag === "Sync" && !step.blocked) as ReadonlyArray<Extract<Step, { _tag: "Sync" }>>
	const parked = syncs.reduce((sum, step) => sum + step.parked.length, 0)
	const partition = groups === false ? "no partition" : `partitioned ${describeStep({ _tag: "Partition", groups }).slice("partition ".length)} until healed`
	const sizes = schedules.map((schedule) => schedule.comparison.sizes[0] ?? 0)
	return `${schedules.length} schedules of ${k} replicas (${partition}) converged after quiescence: ${runs.length} commands (${accepted} accepted), ${syncs.length} sync steps, ${parked} deliveries parked before their parents; ${Math.min(...sizes)}–${Math.max(...sizes)} events per replica at the end`
}
