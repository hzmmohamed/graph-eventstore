/**
 * ReplicationStream / Replicator tests.
 *
 * The centrepiece is the **closure property** (last describe block): seed a
 * remote store with a realistic graph, converge a scope, and assert that every
 * backlink of every locally-present event resolves locally. That is the
 * guarantee the hand-written replication sequences this replaces could not
 * make, so it is checked structurally rather than by enumerating what ought to
 * have been pulled.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Fiber, Layer, Logger, Option, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import {
	constant,
	define,
	deriveSeedKey,
	deriveStreamKey,
	isUnfiltered,
	ReplicationStreamDescriptor,
} from "../ReplicationStream.js"
import {
	isCold,
	isFresh,
	makeMemoryStreamStateStore,
	scopeConvergedAt,
	StreamStateStore,
} from "../StreamState.js"
import { makeReplicator, RemoteSource, RemoteSourceFromSyncServer } from "../Replicator.js"
import { SyncServer, SyncServerLive } from "../SyncServer.js"

import type { EventIdBrand } from "../GraphNode.js"
import type { StreamKey, StreamSeed } from "../ReplicationStream.js"

// ============================================================================
// Registry — an assignment graph shaped like the real one
// ============================================================================

const registry = new EventRegistry()
	.defineGroups({
		Identity: { label: "Identity", description: "" },
		Network: { label: "Network", description: "" },
		Assignments: { label: "Assignments", description: "" },
	})
	.add("UserAccountCreated", {
		group: "Identity",
		payload: S.Struct({ authSystemId: S.String }),
		backlinks: {},
	})
	.add("NetworkModelCreated", {
		group: "Network",
		payload: S.Struct({ name: S.String }),
		backlinks: { createdBy: "UserAccountCreated" },
	})
	.add("TerminalDocumented", {
		group: "Network",
		payload: S.Struct({ name: S.String }),
		backlinks: {
			networkModelCreation: "NetworkModelCreated",
			documentedBy: "UserAccountCreated",
		},
	})
	.add("RouteDocumented", {
		group: "Network",
		payload: S.Struct({ name: S.String }),
		backlinks: {
			origin: "TerminalDocumented",
			documentedBy: "UserAccountCreated",
		},
	})
	.add("SurveyAssigned", {
		group: "Assignments",
		payload: S.Struct({}),
		backlinks: {
			terminal: "TerminalDocumented",
			assignee: "UserAccountCreated",
		},
	})

// ============================================================================
// Two-store harness — no sockets, no RPC, no server
// ============================================================================

/** The remote: a store plus the SyncServer that serves it. */
const remoteLayer = SyncServerLive.pipe(Layer.provideMerge(InMemoryStoreLayer(registry)))

/**
 * Build a `RemoteSource` from an isolated remote store, seed it, and return
 * both the layer and whatever the seeding produced.
 *
 * The remote is constructed and seeded *inside* one scope, then exposed as a
 * plain `RemoteSource` — so the local store under test cannot accidentally see
 * the remote's `EventStore`, which would make every assertion vacuous.
 */
const makeRemote = <A>(seed: Effect.Effect<A, unknown, EventStore>) =>
	Effect.gen(function* () {
		const ctx = yield* Layer.build(remoteLayer)
		const seeded = yield* seed.pipe(Effect.provide(ctx), Effect.orDie)
		const source = yield* Effect.provide(
			RemoteSource,
			RemoteSourceFromSyncServer.pipe(Layer.provide(Layer.succeedContext(ctx)))
		)
		return { seeded, sourceLayer: Layer.succeed(RemoteSource, source) }
	})

/** Seeds the remote with user → network → terminals → routes → assignment. */
const seedGraph = Effect.gen(function* () {
	const store = yield* EventStore
	const chain = DraftEventChain.create(registry)
		.addWithRef("user", {
			tag: "UserAccountCreated",
			payload: { authSystemId: "auth-123" },
			backlinks: {},
		})
		.addWithRef("network", (ctx) => ({
			tag: "NetworkModelCreated",
			payload: { name: "Cairo" },
			backlinks: { createdBy: ctx.refs.user },
		}))
		.addWithRef("terminalA", (ctx) => ({
			tag: "TerminalDocumented",
			payload: { name: "Ramses" },
			backlinks: {
				networkModelCreation: ctx.refs.network,
				documentedBy: ctx.refs.user,
			},
		}))
		.addWithRef("terminalB", (ctx) => ({
			tag: "TerminalDocumented",
			payload: { name: "Giza" },
			backlinks: {
				networkModelCreation: ctx.refs.network,
				documentedBy: ctx.refs.user,
			},
		}))
		.addWithRef("route", (ctx) => ({
			tag: "RouteDocumented",
			payload: { name: "Ramses → Giza" },
			backlinks: { origin: ctx.refs.terminalA, documentedBy: ctx.refs.user },
		}))
		.addWithRef("assignment", (ctx) => ({
			tag: "SurveyAssigned",
			payload: {},
			backlinks: { terminal: ctx.refs.terminalA, assignee: ctx.refs.user },
		}))

	const result = yield* store.append(chain)
	return result.namedIds
})

// ============================================================================
// Key derivation
// ============================================================================

describe("stream key derivation", () => {
	const seedA: StreamSeed = {
		eventTag: "TerminalDocumented",
		payloadPredicate: true,
		tracesTo: { NetworkModelCreated: ["bnm1", "bnm2"] },
	}
	const seedB: StreamSeed = {
		eventTag: "RouteDocumented",
		payloadPredicate: true,
		tracesTo: {},
	}

	it("is stable across seed order — seeds are a set, not a list", () => {
		expect(deriveStreamKey("s", [seedA, seedB])).toBe(deriveStreamKey("s", [seedB, seedA]))
	})

	it("is stable across tracesTo id order — ids are a set too", () => {
		const reordered: StreamSeed = {
			...seedA,
			tracesTo: { NetworkModelCreated: ["bnm2", "bnm1"] },
		}
		expect(deriveStreamKey("s", [seedA])).toBe(deriveStreamKey("s", [reordered]))
	})

	it("distinguishes different parameters", () => {
		const other: StreamSeed = {
			...seedA,
			tracesTo: { NetworkModelCreated: ["bnm3"] },
		}
		expect(deriveStreamKey("s", [seedA])).not.toBe(deriveStreamKey("s", [other]))
	})

	it("distinguishes different scope names holding the same seeds", () => {
		expect(deriveStreamKey("a", [seedA])).not.toBe(deriveStreamKey("b", [seedA]))
	})

	it("treats an absent payload predicate as `true`", () => {
		const implicit = { ...seedA, payloadPredicate: undefined } as StreamSeed
		expect(deriveSeedKey(implicit)).toBe(deriveSeedKey(seedA))
	})

	it("gives equal descriptors equal keys across distinct id arrays", () => {
		// The Data.Class equality footgun this derivation exists to avoid: two
		// structurally-equal-but-distinct arrays must not produce two keys.
		const scope = define("terminals", (p: { network: EventIdBrand<"NetworkModelCreated"> }) => [
			makeLineageEventFilter(registry, "TerminalDocumented", {
				tracesTo: { NetworkModelCreated: [p.network] },
			}),
		])
		const id = "bnm1" as EventIdBrand<"NetworkModelCreated">
		expect(scope({ network: id }).key).toBe(scope({ network: id }).key)
	})

	it("marks a seedless scope unfiltered — the residual push stream", () => {
		expect(isUnfiltered(constant("allPending", []))).toBe(true)
	})

	it("refuses a filter with ids rather than widening it to the tag", () => {
		const id = "bt1" as EventIdBrand<"TerminalDocumented">
		expect(() =>
			constant("byId", [makeLineageEventFilter(registry, "TerminalDocumented", { ids: [id] })])
		).toThrow(/can't carry ids/)
	})
})

// ============================================================================
// The page closure
// ============================================================================

describe("result-set closure", () => {
	it.effect("answers what a page descends from, once, without the page itself", () =>
		Effect.gen(function* () {
			const { sourceLayer } = yield* makeRemote(seedGraph)
			const source = yield* Effect.provide(RemoteSource, sourceLayer)

			// Seeds only — the deepest events in the graph. Their closure is what
			// the caller must hold before it can insert any of them.
			const page = yield* source.fetchByFilter(
				[
					{
						eventTag: "SurveyAssigned",
						payloadPredicate: true,
						tracesTo: {},
					},
				],
				100
			)

			// The closure is a property of the answer, not of each event in it:
			// one deduplicated set, however many events share those ancestors.
			expect(page.ancestorIds.length).toBeGreaterThan(0)
			expect(new Set(page.ancestorIds).size).toBe(page.ancestorIds.length)

			// A seed is replicated in its own right, so naming it as its own
			// ancestor would only make the caller subtract it again.
			const pageIds = new Set(page.events.map((e) => String(e.id)))
			expect(page.ancestorIds.some((id) => pageIds.has(String(id)))).toBe(false)

			// Every backlink of every returned event resolves either inside the
			// page or inside the closure — which is exactly what makes the diff
			// that follows complete.
			const known = new Set([...pageIds, ...page.ancestorIds.map((id) => String(id))])
			for (const event of page.events) {
				for (const parent of Object.values(event.backlinks)) {
					expect(known.has(String(parent))).toBe(true)
				}
			}
		}).pipe(Effect.scoped)
	)
})

// ============================================================================
// The closure property — the definition of done
// ============================================================================

describe("convergence", () => {
	const localLayer = InMemoryStoreLayer(registry)

	it.effect("pulls a scope's seeds AND their full ancestor closure", () =>
		Effect.gen(function* () {
			const { seeded, sourceLayer } = yield* makeRemote(seedGraph)

			const assignmentScope = define(
				"myWork",
				(p: { user: EventIdBrand<"UserAccountCreated"> }) => [
					makeLineageEventFilter(registry, "SurveyAssigned", {
						tracesTo: { UserAccountCreated: [p.user] },
					}),
				]
			)

			const run = Effect.gen(function* () {
				const replicator = yield* makeReplicator
				const stats = yield* replicator.run(assignmentScope({ user: seeded.user }))
				const store = yield* EventStore

				// The one seed matched; everything else arrived as closure.
				expect(stats.seedsSeen).toBe(1)
				expect(stats.ancestorsSeen).toBeGreaterThan(0)

				// One traversal to the deepest ancestor. If this resolves, every
				// hop on the path resolved locally as well — assignment →
				// terminal → network model → user, none of which the scope
				// named. That IS the closure property, asserted structurally.
				const assignment = yield* store.getById(String(seeded.assignment))
				const user =
					yield* assignment.backlinks.terminal.backlinks.networkModelCreation.backlinks.createdBy
						.fetch

				expect(String(user.id)).toBe(String(seeded.user))

				return stats
			})

			const stats = yield* run.pipe(Effect.provide(Layer.mergeAll(localLayer, sourceLayer)))

			// Guards against a vacuous pass: if the local store had not started
			// empty, the traversal above would succeed without replicating
			// anything and prove nothing.
			expect(stats.fetched).toBeGreaterThan(0)

			// Siblings the scope never named stay out: terminalB and the route
			// are not ancestors of the assignment.
			expect(stats.fetched).toBeLessThan(6)
		}).pipe(Effect.scoped)
	)

	it.effect("is idempotent — a second run transfers nothing", () =>
		Effect.gen(function* () {
			const { seeded, sourceLayer } = yield* makeRemote(seedGraph)

			const scope = define("terminals", (p: { network: EventIdBrand<"NetworkModelCreated"> }) => [
				makeLineageEventFilter(registry, "TerminalDocumented", {
					tracesTo: { NetworkModelCreated: [p.network] },
				}),
			])
			const descriptor = scope({ network: seeded.network })

			const run = Effect.gen(function* () {
				const replicator = yield* makeReplicator
				const first = yield* replicator.run(descriptor)
				const second = yield* replicator.run(descriptor)
				return { first, second }
			})

			const { first, second } = yield* run.pipe(
				Effect.provide(Layer.mergeAll(localLayer, sourceLayer))
			)

			expect(first.fetched).toBeGreaterThan(0)
			expect(second.fetched).toBe(0)
			expect(second.alreadyLocal).toBe(first.fetched + first.alreadyLocal)
		}).pipe(Effect.scoped)
	)

	// The Stage 2 fix (sync design §8): a run inserts page by page and records
	// each seed's cursor, so a run that dies mid-scope keeps what it moved and
	// the next one resumes instead of paging from the beginning.
	it.effect("resumes an interrupted run from the seed's cursor, keeping what it moved", () =>
		Effect.gen(function* () {
			const TERMINALS = 250 // three pages at PAGE_SIZE 100
			const { seeded, sourceLayer } = yield* makeRemote(
				Effect.gen(function* () {
					const store = yield* EventStore
					const base = yield* store.append(
						DraftEventChain.create(registry)
							.addWithRef("user", {
								tag: "UserAccountCreated",
								payload: { authSystemId: "auth-pages" },
								backlinks: {},
							})
							.addWithRef("network", (ctx) => ({
								tag: "NetworkModelCreated",
								payload: { name: "Cape Town" },
								backlinks: { createdBy: ctx.refs.user },
							}))
					)
					yield* Effect.forEach(
						Array.from({ length: TERMINALS }, (_, i) => i),
						(i) =>
							store.append(
								DraftEventChain.create(registry).add({
									tag: "TerminalDocumented",
									payload: { name: `T${i}` },
									backlinks: {
										networkModelCreation: base.namedIds.network,
										documentedBy: base.namedIds.user,
									},
								})
							)
					)
					return base.namedIds
				})
			)
			const realSource = yield* Effect.provide(RemoteSource, sourceLayer)

			// Records every page request; fails the `failAt`-th one (1-based).
			const requests: Array<string | undefined> = []
			const sourceFailingAt = (failAt: number) =>
				Layer.succeed(RemoteSource, {
					fetchEvent: realSource.fetchEvent,
					fetchByFilter: (seeds, limit, cursor) => {
						if (limit > 1) requests.push(cursor)
						return limit > 1 && requests.length === failAt
							? Effect.fail("connection dropped")
							: realSource.fetchByFilter(seeds, limit, cursor)
					},
				})

			const descriptor = define(
				"terminals",
				(p: { network: EventIdBrand<"NetworkModelCreated"> }) => [
					makeLineageEventFilter(registry, "TerminalDocumented", {
						tracesTo: { NetworkModelCreated: [p.network] },
					}),
				]
			)({ network: seeded.network })

			const stateLayer = Layer.effect(StreamStateStore, makeMemoryStreamStateStore)
			const localTerminals = Effect.gen(function* () {
				const store = yield* EventStore
				return yield* store.queryCount([makeLineageEventFilter(registry, "TerminalDocumented")])
			})

			const outcome = yield* Effect.gen(function* () {
				// Run 1 dies on its third page.
				const first = yield* makeReplicator.pipe(
					Effect.flatMap((r) => r.run(descriptor)),
					Effect.provide(sourceFailingAt(3)),
					Effect.flip
				)
				const afterFirst = yield* localTerminals

				// Run 2 resumes: its first page request carries a cursor.
				requests.length = 0
				const second = yield* makeReplicator.pipe(
					Effect.flatMap((r) => r.run(descriptor)),
					Effect.provide(sourceFailingAt(Number.POSITIVE_INFINITY))
				)
				const resumedFrom = requests[0]

				// Run 3 from the start pages from the beginning again.
				requests.length = 0
				const third = yield* makeReplicator.pipe(
					Effect.flatMap((r) => r.run(descriptor, { fromStart: true })),
					Effect.provide(sourceFailingAt(Number.POSITIVE_INFINITY))
				)
				return { first, afterFirst, second, resumedFrom, third, thirdFrom: requests[0] }
			}).pipe(Effect.provide(Layer.mergeAll(localLayer, stateLayer)))

			expect(outcome.first._tag).toBe("ReplicationUnavailable")
			// Two full pages went in before the drop, and were kept.
			expect(outcome.afterFirst).toBe(200)
			expect(outcome.resumedFrom).toBeDefined()
			// Only the missing third page moved, and the watermark still got the
			// seed's WHOLE count, not the count beyond the cursor.
			expect(outcome.second.fetched).toBe(TERMINALS - 200)
			expect(Object.values(outcome.second.remoteCounts)).toEqual([TERMINALS])
			expect(outcome.thirdFrom).toBeUndefined()
			expect(outcome.third.fetched).toBe(0)
			expect(outcome.third.seedsSeen).toBe(TERMINALS)
		}).pipe(Effect.scoped)
	)

	it.effect("refuses an unfiltered pull rather than silently doing nothing", () =>
		Effect.gen(function* () {
			const { sourceLayer } = yield* makeRemote(seedGraph)

			const result = yield* Effect.gen(function* () {
				const replicator = yield* makeReplicator
				return yield* replicator.run(constant("allPending", []))
			}).pipe(Effect.provide(Layer.mergeAll(localLayer, sourceLayer)), Effect.result)

			expect(result._tag).toBe("Failure")
			if (result._tag === "Failure") {
				expect(result.failure._tag).toBe("ReplicationUnsupported")
			}
		}).pipe(Effect.scoped)
	)

	// Production incident (2026-10-28): a device's `myWork` scope matched
	// ~12k historical assignments and never converged. Every interruption —
	// the session runtime rebuilding, the app backgrounding — discarded all
	// progress with nothing in the log to explain why; the only trace was the
	// sync server quietly re-serving the same pages from `cursor=undefined` on
	// every retry. This asserts the fix: an interrupted run is now audible.
	it.effect("logs when a run is interrupted mid-flight, since nothing else will", () =>
		Effect.gen(function* () {
			const messages: Array<string> = []
			const capturingLogger = Logger.make(({ message }) => {
				messages.push(String(message))
			})

			// A source that never answers, so `resolve`'s first `fetchByFilter`
			// is still suspended — and therefore genuinely interruptible —
			// whenever the test below pulls the trigger.
			const blockedSource = Layer.succeed(RemoteSource, {
				fetchEvent: () => Effect.never,
				fetchByFilter: () => Effect.never,
			})

			const scope = define("myWork", (p: { user: EventIdBrand<"UserAccountCreated"> }) => [
				makeLineageEventFilter(registry, "SurveyAssigned", {
					tracesTo: { UserAccountCreated: [p.user] },
				}),
			])

			const run = Effect.gen(function* () {
				const replicator = yield* makeReplicator
				const fiber = yield* Effect.forkChild(
					replicator.run(scope({ user: "u1" as EventIdBrand<"UserAccountCreated"> }))
				)
				// Let the forked fiber actually start and suspend inside
				// `fetchByFilter` before interrupting it.
				yield* Effect.yieldNow
				yield* Fiber.interrupt(fiber)
			})

			yield* run.pipe(
				Effect.provide(Layer.mergeAll(localLayer, blockedSource)),
				Effect.provide(Logger.layer([capturingLogger]))
			)

			expect(messages.some((m) => m.includes("interrupted before converging"))).toBe(true)
		}).pipe(Effect.scoped)
	)
})

// ============================================================================
// Engineered convergence — the property the login-event fix rests on
// ============================================================================

describe("pinned occurredAt", () => {
	const appendLogin = (occurredAt?: DateTime.Utc) =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const chain = DraftEventChain.create(registry)
				.addWithRef("user", {
					tag: "UserAccountCreated",
					payload: { authSystemId: "auth-123" },
					occurredAt: DateTime.makeUnsafe(0),
					backlinks: {},
				})
				.addWithRef("network", (ctx) => ({
					tag: "NetworkModelCreated",
					payload: { name: "session-stand-in" },
					...(occurredAt === undefined ? {} : { occurredAt }),
					backlinks: { createdBy: ctx.refs.user },
				}))
			const result = yield* store.append(chain)
			return String(result.namedIds.network)
		}).pipe(Effect.orDie)

	it.effect("converges: the same pinned instant yields the same id", () =>
		Effect.gen(function* () {
			// This is why a login event can be re-appended on every runtime
			// rebuild without minting a new one: the preimage is identical, so
			// the content address is identical and the insert is a no-op.
			const pinned = DateTime.makeUnsafe(1_700_000_000_000)
			const first = yield* appendLogin(pinned)
			const second = yield* appendLogin(pinned)
			expect(second).toBe(first)
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)

	it.effect("diverges when the instant is not pinned", () =>
		Effect.gen(function* () {
			// The bug being fixed. Two appends, two ids — and since
			// UserLocationCaptured backlinks the login, a rebuild mid-shift
			// re-anchored every subsequent GPS fix onto the second one.
			const first = yield* appendLogin(DateTime.makeUnsafe(1_700_000_000_000))
			const second = yield* appendLogin(DateTime.makeUnsafe(1_700_000_000_001))
			expect(second).not.toBe(first)
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)
})

// ============================================================================
// Watermark semantics
// ============================================================================

describe("stream state", () => {
	const watermarkSeed: StreamSeed = {
		eventTag: "A",
		payloadPredicate: true,
		tracesTo: {},
	}
	const scope = new ReplicationStreamDescriptor({
		name: "watermark",
		seeds: [watermarkSeed],
		key: deriveStreamKey("watermark", [watermarkSeed]),
	})

	const stats = (fetched: number, at: number) => ({
		streamKey: scope.key,
		seedsSeen: 1,
		ancestorsSeen: 0,
		fetched,
		alreadyLocal: 0,
		durationMs: 1,
		remoteCounts: { [deriveSeedKey(watermarkSeed)]: 1 },
		convergedAt: DateTime.makeUnsafe(at),
	})

	it.effect("treats a confirmed no-op as convergence, so an unchanging scope stays fresh", () =>
		Effect.gen(function* () {
			const store = yield* makeMemoryStreamStateStore
			const t1 = DateTime.makeUnsafe(10_000)
			const t2 = DateTime.makeUnsafe(70_000)

			yield* store.recordRun(stats(0, 0))
			yield* store.recordConfirmed(scope, t1)
			expect(isFresh(yield* store.get(scope), t2, 65_000)).toBe(true)

			// Without recordConfirmed advancing convergence, a scope nobody ever
			// changes would re-probe every TTL forever and its "as of" line
			// would report the last transfer rather than the last check.
			expect(scopeConvergedAt(yield* store.get(scope))).toStrictEqual(Option.some(t1))
		})
	)

	it.effect("confirming a seed that never converged invents nothing", () =>
		Effect.gen(function* () {
			const store = yield* makeMemoryStreamStateStore
			yield* store.recordConfirmed(scope, DateTime.makeUnsafe(0))

			// There is no count to confirm against. Writing one would have the
			// next probe compare the remote with a number nobody observed.
			expect(isCold(yield* store.get(scope))).toBe(true)
		})
	)

	it.effect("a bare probe does not claim convergence", () =>
		Effect.gen(function* () {
			const store = yield* makeMemoryStreamStateStore
			yield* store.recordProbe(scope.key, DateTime.makeUnsafe(0))

			// "We looked" is not "we agree" — an unreachable remote records a
			// probe attempt, and that must never make a never-converged scope
			// look fresh enough to serve.
			const state = yield* store.get(scope)
			expect(isFresh(state, DateTime.makeUnsafe(1), 60_000)).toBe(false)
			expect(isCold(state)).toBe(true)
		})
	)

	it.effect("keeps only transferring runs, newest first, capped", () =>
		Effect.gen(function* () {
			const store = yield* makeMemoryStreamStateStore

			yield* store.recordRun(stats(0, 1)) // no-op: not worth a row
			yield* store.recordRun(stats(3, 2))
			yield* store.recordRun(stats(5, 3))

			const runs = (yield* store.get(scope)).runs
			expect(runs.map((r) => r.fetched)).toStrictEqual([5, 3])
		})
	)

	it.effect("clear drops everything — the purge / account-switch path", () =>
		Effect.gen(function* () {
			const store = yield* makeMemoryStreamStateStore
			yield* store.recordRun(stats(1, 0))
			yield* store.clear
			expect(isCold(yield* store.get(scope))).toBe(true)
		})
	)
})

// ============================================================================
// Probe soundness
// ============================================================================

describe("probe", () => {
	const localLayer = InMemoryStoreLayer(registry)

	it.effect("reports stale with no watermark — the cold-start fallback", () =>
		Effect.gen(function* () {
			const { seeded, sourceLayer } = yield* makeRemote(seedGraph)
			const scope = define("terminals", (p: { network: EventIdBrand<"NetworkModelCreated"> }) => [
				makeLineageEventFilter(registry, "TerminalDocumented", {
					tracesTo: { NetworkModelCreated: [p.network] },
				}),
			])

			const stale = yield* Effect.gen(function* () {
				const replicator = yield* makeReplicator
				return yield* replicator.probe(scope({ network: seeded.network }), undefined)
			}).pipe(Effect.provide(Layer.mergeAll(localLayer, sourceLayer)))

			expect(stale).toBe(true)
		}).pipe(Effect.scoped)
	)

	it.effect("reports fresh when the remote has not grown since last convergence", () =>
		Effect.gen(function* () {
			const { seeded, sourceLayer } = yield* makeRemote(seedGraph)
			const scope = define("terminals", (p: { network: EventIdBrand<"NetworkModelCreated"> }) => [
				makeLineageEventFilter(registry, "TerminalDocumented", {
					tracesTo: { NetworkModelCreated: [p.network] },
				}),
			])
			const descriptor = scope({ network: seeded.network })

			const fresh = yield* Effect.gen(function* () {
				const replicator = yield* makeReplicator
				const stats = yield* replicator.run(descriptor)
				return yield* replicator.probe(descriptor, stats.remoteCounts)
			}).pipe(Effect.provide(Layer.mergeAll(localLayer, sourceLayer)))

			expect(fresh).toBe(false)
		}).pipe(Effect.scoped)
	)

	it.effect("stays fresh after a LOCAL append — local counts must not enter the test", () =>
		Effect.gen(function* () {
			const { seeded, sourceLayer } = yield* makeRemote(seedGraph)
			const scope = define("terminals", (p: { network: EventIdBrand<"NetworkModelCreated"> }) => [
				makeLineageEventFilter(registry, "TerminalDocumented", {
					tracesTo: { NetworkModelCreated: [p.network] },
				}),
			])
			const descriptor = scope({ network: seeded.network })

			const fresh = yield* Effect.gen(function* () {
				const replicator = yield* makeReplicator
				const store = yield* EventStore
				const stats = yield* replicator.run(descriptor)

				// Author a terminal locally that the hub has never seen. A probe
				// comparing remote-to-local would now report stale forever.
				yield* store.append(
					DraftEventChain.create(registry).addWithRef("t", {
						tag: "TerminalDocumented",
						payload: { name: "Local-only" },
						backlinks: {
							networkModelCreation: seeded.network,
							documentedBy: seeded.user,
						},
					})
				)

				return yield* replicator.probe(descriptor, stats.remoteCounts)
			}).pipe(Effect.provide(Layer.mergeAll(localLayer, sourceLayer)))

			expect(fresh).toBe(false)
		}).pipe(Effect.scoped)
	)
})
