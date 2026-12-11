/**
 * Filter expressions in one read (contract rule 3, T22): leaves combine only
 * through `Filter.or` and `Filter.and`, each leaf evaluated on its own, so
 * neither payload predicates (B2) nor `tracesTo` lineage (B38) pool across
 * leaves. Role paths (DR-06): a leaf that names a path (`via`) matches only
 * events that reach the ancestor through it; `anyRole` through any.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { and, or } from "../../Filter.js"
import { EventStore } from "../../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../../LineageEventFilter.js"
import { itEffectUnless, itLiveUnless } from "./store.js"

import type { EventIdBrand } from "../../GraphNode.js"
import type { FilterExpr } from "../../LineageEventFilter.js"
import type { ConformanceStore } from "./store.js"

const Named = S.Struct({ name: S.String })

const multiRegistry = new EventRegistry()
	.add("Network", { domain: "Test", payload: Named, backlinks: {} })
	.add("Item", { domain: "Test", payload: Named, backlinks: { network: "Network" } })
	.add("Note", { domain: "Test", payload: Named, backlinks: {} })
	.add("Account", { domain: "Test", payload: Named, backlinks: {} })
	// An account reaches a shift two ways: as its courier and as its actor.
	.add("Shift", {
		domain: "Test",
		payload: Named,
		backlinks: { courier: "Account", actor: "Account" },
	})

type Reg = typeof multiRegistry

/** Two networks with an item each, two notes, and two shifts dispatched by one account. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const network = (name: string) =>
		Effect.map(
			store.append(
				DraftEventChain.create(multiRegistry).add("root", {
					tag: "Network",
					payload: { name },
					backlinks: {},
				})
			),
			(r) => r.namedIds.root
		)
	const account = (name: string) =>
		Effect.map(
			store.append(
				DraftEventChain.create(multiRegistry).add("root", {
					tag: "Account",
					payload: { name },
					backlinks: {},
				})
			),
			(r) => r.namedIds.root
		)
	const item = (network: EventIdBrand<"Network">, name: string) =>
		store.append(
			DraftEventChain.create(multiRegistry).add({
				tag: "Item",
				payload: { name },
				backlinks: { network },
			})
		)
	const note = (name: string) =>
		store.append(
			DraftEventChain.create(multiRegistry).add({ tag: "Note", payload: { name }, backlinks: {} })
		)
	const shift = (courier: EventIdBrand<"Account">, actor: EventIdBrand<"Account">, name: string) =>
		store.append(
			DraftEventChain.create(multiRegistry).add({
				tag: "Shift",
				payload: { name },
				backlinks: { courier, actor },
			})
		)
	const n1 = yield* network("n1")
	const n2 = yield* network("n2")
	yield* item(n1, "a")
	yield* item(n2, "b")
	yield* note("x")
	yield* note("y")
	const dispatcher = yield* account("dispatcher")
	const courier = yield* account("courier")
	// The dispatcher starts their own shift and the courier's.
	yield* shift(dispatcher, dispatcher, "own")
	yield* shift(courier, dispatcher, "dispatched")
	return { n1, n2, dispatcher, courier }
})

const read = (filter: FilterExpr<Reg>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const events = yield* store.queryStream(filter).pipe(Effect.flatMap(Stream.runCollect))
		return {
			names: Array.from(events)
				.map((e) => (e.payload as { name: string }).name)
				.sort(),
			count: yield* store.queryCount(filter),
		}
	})

export const describeMultiFilterContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: filter expressions`, () => {
		itEffectUnless(subject, "B2")(
			"an or of leaves with different payload predicates selects each leaf's events (B2)",
			() =>
				Effect.gen(function* () {
					yield* seed
					expect(
						yield* read(
							or(
								makeLineageEventFilter(multiRegistry, "Item", {
									payload: { "==": [{ var: "name" }, "a"] },
								}),
								makeLineageEventFilter(multiRegistry, "Note", {
									payload: { "==": [{ var: "name" }, "x"] },
								})
							)
						)
					).toEqual({ names: ["a", "x"], count: 2 })
				}).pipe(Effect.provide(subject.layer(multiRegistry)))
		)

		// The lineage half of B2, split out as B38.
		itEffectUnless(subject, "B38")(
			"an or of leaves with different tracesTo selects each leaf's lineage (B38)",
			() =>
				Effect.gen(function* () {
					const { n1, n2 } = yield* seed
					expect(
						yield* read(
							or(
								makeLineageEventFilter(multiRegistry, "Item", { tracesTo: { Network: [n1] } }),
								makeLineageEventFilter(multiRegistry, "Item", { tracesTo: { Network: [n2] } })
							)
						)
					).toEqual({ names: ["a", "b"], count: 2 })
				}).pipe(Effect.provide(subject.layer(multiRegistry)))
		)

		it.effect("an and of two leaves selects what both select", () =>
			Effect.gen(function* () {
				const { n1 } = yield* seed
				const items = (name: string) =>
					and(
						makeLineageEventFilter(multiRegistry, "Item", { tracesTo: { Network: [n1] } }),
						makeLineageEventFilter(multiRegistry, "Item", {
							payload: { "==": [{ var: "name" }, name] },
						})
					)
				expect(yield* read(items("a"))).toEqual({ names: ["a"], count: 1 })
				expect(yield* read(items("b"))).toEqual({ names: [], count: 0 })
			}).pipe(Effect.provide(subject.layer(multiRegistry)))
		)

		itEffectUnless(subject, "T23")(
			"a leaf with a role path matches only events that reach the ancestor through it (DR-06)",
			() =>
				Effect.gen(function* () {
					const { dispatcher } = yield* seed
					expect(
						yield* read(
							makeLineageEventFilter(multiRegistry, "Shift", {
								tracesTo: { Account: { ids: [dispatcher], via: "courier" } },
							})
						)
					).toEqual({ names: ["own"], count: 1 })
				}).pipe(Effect.provide(subject.layer(multiRegistry)))
		)

		it.effect(
			"anyRole matches an ancestor reached through any backlink path (DR-06)",
			() =>
				Effect.gen(function* () {
					const { dispatcher, courier } = yield* seed
					const shiftsOf = (account: EventIdBrand<"Account">) =>
						makeLineageEventFilter(multiRegistry, "Shift", {
							tracesTo: { Account: { ids: [account], anyRole: true } },
						})
					expect(yield* read(shiftsOf(dispatcher))).toEqual({
						names: ["dispatched", "own"],
						count: 2,
					})
					expect(yield* read(shiftsOf(courier))).toEqual({ names: ["dispatched"], count: 1 })
				}).pipe(Effect.provide(subject.layer(multiRegistry)))
		)

		// Context reads that differ only in lineage are read together on
		// Postgres (one statement); each must still get only its own events.
		itEffectUnless(subject, "T23")(
			"context reads with role paths each get their own events (DR-06)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const { dispatcher, courier } = yield* seed
					const filters = {
						asCourier: makeLineageEventFilter(multiRegistry, "Shift", {
							tracesTo: { Account: { ids: [dispatcher], via: "courier" } },
						}),
						anyRole: makeLineageEventFilter(multiRegistry, "Shift", {
							tracesTo: { Account: { ids: [courier], anyRole: true } },
						}),
					}
					const context = yield* store.captureContext<Reg, typeof filters>(filters)
					const names = (stream: Stream.Stream<unknown, unknown>) =>
						Effect.map(Stream.runCollect(stream), (events) =>
							Array.from(events).map((e) => (e as { payload: { name: string } }).payload.name)
						)
					expect(yield* names(context.streams.asCourier)).toEqual(["own"])
					expect(yield* names(context.streams.anyRole)).toEqual(["dispatched"])
				}).pipe(Effect.provide(subject.layer(multiRegistry)))
		)

		itLiveUnless(subject, "T23")(
			"subscribe with a role path delivers only events that reach the ancestor through it (DR-06)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const { dispatcher } = yield* seed
					const stream = yield* store.subscribe(
						makeLineageEventFilter(multiRegistry, "Shift", {
							tracesTo: { Account: { ids: [dispatcher], via: "courier" } },
						})
					)
					// A shift the dispatcher works themselves, after the backlog.
					yield* store.append(
						DraftEventChain.create(multiRegistry).add({
							tag: "Shift",
							payload: { name: "sentinel" },
							backlinks: { courier: dispatcher, actor: dispatcher },
						})
					)
					const delivered = yield* Stream.runCollect(Stream.take(stream, 2)).pipe(
						Effect.timeout("3 seconds")
					)
					expect(
						Array.from(delivered).map((d) => (d.event.payload as { name: string }).name)
					).toEqual(["own", "sentinel"])
				}).pipe(Effect.scoped, Effect.provide(subject.layer(multiRegistry)))
		)
	})
