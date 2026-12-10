/**
 * A backlink naming a real event of the wrong tag — the 2026-11-08 incident
 * (`RespondentRefused.scheduledSurveyAssignment` held a
 * `QuestionnaireSurveyScheduled` id, declared target
 * `ScheduledSurveyAssignedToFR`) — is refused by `append` and by
 * `insertReplicatedEvent`, in every store. A contract every store runs, same
 * shape as `unionCommutativityContract.ts`.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Result, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { toWireEventId } from "../EventHash.js"
import { EventStore, EventStoreReader } from "../GraphEventStoreClient.js"
import { stored } from "./registryEvolutionFixtures.js"

import type { EventIdBrand } from "../GraphNode.js"
import type { StoreLayerFactory } from "./queryWindowContract.js"

const Named = S.Struct({ name: S.optional(S.String) })

export const registry = new EventRegistry()
	.defineGroups({})
	.add("Org", { payload: Named, backlinks: {} })
	.add("Assignment", { payload: Named, backlinks: { org: "Org" } })
	.add("Scheduled", { payload: Named, backlinks: { org: "Org" } })
	.add("Refused", { payload: Named, backlinks: { assignment: "Assignment" } })
	.add("UnionRefused", {
		payload: Named,
		backlinks: { assignment: ["Assignment", "Scheduled"] },
	})
	.seal()

const network = DraftEventChain.create(registry)
	.addWithRef("org", { tag: "Org", payload: {}, backlinks: {} })
	.addWithRef("assignment", (ctx) => ({
		tag: "Assignment",
		payload: {},
		backlinks: { org: ctx.refs.org },
	}))
	.addWithRef("scheduled", (ctx) => ({
		tag: "Scheduled",
		payload: {},
		backlinks: { org: ctx.refs.org },
	}))

const setup = Effect.gen(function* () {
	const store = yield* EventStore
	const { namedIds } = yield* store.append(network)
	return { store, ids: namedIds }
})

/** The wire shape an `asEventId`-style cast would have produced: a real id, the wrong brand. */
const asWrongTag = <Tag extends string>(id: string) => id as unknown as EventIdBrand<Tag>

export const describeBacklinkTagContract = (storeName: string, makeLayer: StoreLayerFactory) =>
	describe(`${storeName}: backlink tag enforcement`, () => {
		const run = <A, E>(self: Effect.Effect<A, E, EventStore | EventStoreReader>) =>
			self.pipe(
				Effect.provideServiceEffect(EventStoreReader, EventStore),
				Effect.provide(makeLayer(registry))
			)

		describe("append", () => {
			it.effect("refuses a backlink naming a real event of the wrong tag", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const chain = DraftEventChain.create(registry).addWithRef("refused", {
							tag: "Refused",
							payload: {},
							// A real `Scheduled` id, cast to the `Assignment` slot — the
							// shape of the 2026-11-08 bug (an `asEventId` cast on the
							// wrong source id), not a type error DraftEventChain itself
							// would catch.
							backlinks: { assignment: asWrongTag<"Assignment">(ids.scheduled) },
						})
						const error = yield* store.append(chain).pipe(Effect.flip)
						expect(error._tag).toBe("InvalidBacklinkTag")
						if (error._tag === "InvalidBacklinkTag") {
							expect(error.eventTag).toBe("Refused")
							expect(error.backlinkKey).toBe("assignment")
							expect(error.actualTag).toBe("Scheduled")
							expect(error.expectedTags).toEqual(["Assignment"])
						}
					})
				)
			)

			it.effect("passes when the backlink names an event of the declared tag", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const chain = DraftEventChain.create(registry).addWithRef("refused", {
							tag: "Refused",
							payload: {},
							backlinks: { assignment: ids.assignment },
						})
						const result = yield* store.append(chain)
						expect(result.namedIds.refused).toBeDefined()
					})
				)
			)

			it.effect("passes when the backlink names a union member's tag", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const viaAssignment = yield* store.append(
							DraftEventChain.create(registry).addWithRef("unionRefused", {
								tag: "UnionRefused",
								payload: {},
								backlinks: { assignment: ids.assignment },
							})
						)
						expect(viaAssignment.namedIds.unionRefused).toBeDefined()

						const viaScheduled = yield* store.append(
							DraftEventChain.create(registry).addWithRef("unionRefused", {
								tag: "UnionRefused",
								payload: {},
								backlinks: { assignment: ids.scheduled },
							})
						)
						expect(viaScheduled.namedIds.unionRefused).toBeDefined()
					})
				)
			)

			it.effect("refuses a union backlink naming a tag outside the union", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const chain = DraftEventChain.create(registry).addWithRef("unionRefused", {
							tag: "UnionRefused",
							payload: {},
							backlinks: { assignment: asWrongTag<"Assignment">(ids.org) },
						})
						const error = yield* store.append(chain).pipe(Effect.flip)
						expect(error._tag).toBe("InvalidBacklinkTag")
						if (error._tag === "InvalidBacklinkTag") {
							expect(error.actualTag).toBe("Org")
							expect(error.expectedTags).toEqual(["Assignment", "Scheduled"])
						}
					})
				)
			)

			it.effect("skips a target this store doesn't have locally yet, rather than failing", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						// An external id no store in this contract has been given —
						// "reference events arrive late" (project rule): a local store
						// must not refuse an append merely because it hasn't replicated
						// a reference yet. The real guarantee lives server-side, in
						// `insertReplicatedEvent`, tested below.
						const neverSeen = asWrongTag<"Assignment">(
							"wrongtag-0000000000000000000000000000000000000000000000000000"
						)
						const chain = DraftEventChain.create(registry).addWithRef("refused", {
							tag: "Refused",
							payload: {},
							backlinks: { assignment: neverSeen },
						})
						// Not a type mismatch to report on, and not a `MissingCausalParent`
						// either — `append` does not check external existence (see
						// `Commutativity.ts`'s module doc) — so this either succeeds or
						// fails for a reason that has nothing to do with the tag check.
						const result = yield* store.append(chain).pipe(Effect.result)
						if (Result.isFailure(result)) {
							expect(result.failure._tag).not.toBe("InvalidBacklinkTag")
						}
						void ids
					})
				)
			)
		})

		describe("insertReplicatedEvent", () => {
			it.effect("refuses a backlink naming a stored event of the wrong tag", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const bad = stored(
							"Refused",
							{ name: "bad" },
							{ assignment: toWireEventId(ids.scheduled) }
						)
						const error = yield* store.insertReplicatedEvent(bad).pipe(Effect.flip)
						expect(error._tag).toBe("InvalidBacklinkTag")
						if (error._tag === "InvalidBacklinkTag") {
							expect(error.backlinkKey).toBe("assignment")
							expect(error.actualTag).toBe("Scheduled")
							expect(error.expectedTags).toEqual(["Assignment"])
						}
					})
				)
			)

			it.effect("passes a backlink naming a stored event of the declared tag", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const ok = stored(
							"Refused",
							{ name: "ok" },
							{ assignment: toWireEventId(ids.assignment) }
						)
						yield* store.insertReplicatedEvent(ok)
						const node = yield* store.getById(ok.id)
						expect(node.tag).toBe("Refused")
					})
				)
			)

			it.effect("passes a backlink naming a union member's tag", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const viaScheduled = stored(
							"UnionRefused",
							{ name: "via-scheduled" },
							{ assignment: toWireEventId(ids.scheduled) }
						)
						yield* store.insertReplicatedEvent(viaScheduled)
						const node = yield* store.getById(viaScheduled.id)
						expect(node.tag).toBe("UnionRefused")
					})
				)
			)

			it.effect("still refuses an absent parent as MissingCausalParent, not a tag mismatch", () =>
				run(
					Effect.gen(function* () {
						const { store } = yield* setup
						const bad = stored(
							"Refused",
							{ name: "absent" },
							{
								assignment:
									"0000000000000000000000000000000000000000000000000000000000000000" as never,
							}
						)
						const error = yield* store.insertReplicatedEvent(bad).pipe(Effect.flip)
						expect(error._tag).toBe("MissingCausalParent")
					})
				)
			)
		})
	})
