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

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { toWireEventId } from "../../EventHash.js"
import { EventStore, EventStoreReader } from "../../EventStore.js"
import { stored } from "../registryEvolutionFixtures.js"
import { SyncInbox } from "../../SyncPorts.js"

import type { EventIdBrand } from "../../GraphNode.js"
import type { ConformanceStore } from "./store.js"
import type { Capability } from "./capabilities.js"

const Named = S.Struct({ name: S.optional(S.String) })

export const registry = new EventRegistry()
	.add("Org", { identity: { key: ["name"] }, payload: Named, backlinks: {} })
	.add("Assignment", { identity: { key: ["org"] }, payload: Named, backlinks: { org: "Org" } })
	.add("Scheduled", { identity: { key: ["org"] }, payload: Named, backlinks: { org: "Org" } })
	.add("Refused", { identity: { key: ["assignment"] }, payload: Named, backlinks: { assignment: "Assignment" } })
	.add("UnionRefused", {
		identity: { key: ["assignment"] },
		payload: Named,
		backlinks: { assignment: ["Assignment", "Scheduled"] },
	})
	.seal()

const network = DraftEventChain.create(registry)
	.add("org", { tag: "Org", payload: {}, backlinks: {} })
	.add("assignment", (ctx) => ({
		tag: "Assignment",
		payload: {},
		backlinks: { org: ctx.refs.org },
	}))
	.add("scheduled", (ctx) => ({
		tag: "Scheduled",
		payload: {},
		backlinks: { org: ctx.refs.org },
	}))

const setup = Effect.gen(function* () {
	const store = yield* EventStore
	const inbox = yield* SyncInbox
	const { namedIds } = yield* store.append(network)
	return { store, ids: namedIds }
})

/** The wire shape an `asEventId`-style cast would have produced: a real id, the wrong brand. */
const asWrongTag = <Tag extends string>(id: string) => id as unknown as EventIdBrand<Tag>

export const describeBacklinkTagContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: backlink tag enforcement`, () => {
		const run = <A, E>(self: Effect.Effect<A, E, EventStore | EventStoreReader | Capability>) =>
			self.pipe(
				Effect.provideServiceEffect(EventStoreReader, EventStore),
				Effect.provide(subject.layer(registry))
			)

		describe("append", () => {
			it.effect("refuses a backlink naming a real event of the wrong tag", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const chain = DraftEventChain.create(registry).add("refused", {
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
						const chain = DraftEventChain.create(registry).add("refused", {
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
							DraftEventChain.create(registry).add("unionRefused", {
								tag: "UnionRefused",
								payload: {},
								backlinks: { assignment: ids.assignment },
							})
						)
						expect(viaAssignment.namedIds.unionRefused).toBeDefined()

						const viaScheduled = yield* store.append(
							DraftEventChain.create(registry).add("unionRefused", {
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
						const chain = DraftEventChain.create(registry).add("unionRefused", {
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

			// Contract rule 1: an external parent the store does not hold refuses the
			// append with `MissingCausalParent`, never a tag mismatch (B1, fixed by T18).
			it.effect(
				"refuses a target the store does not hold as MissingCausalParent, not a tag mismatch (B1)",
				() =>
					run(
						Effect.gen(function* () {
							const { store } = yield* setup
							const neverSeen = asWrongTag<"Assignment">(
								"wrongtag-0000000000000000000000000000000000000000000000000000"
							)
							const chain = DraftEventChain.create(registry).add("refused", {
								tag: "Refused",
								payload: {},
								backlinks: { assignment: neverSeen },
							})
							const result = yield* store.append(chain).pipe(Effect.result)
							expect(Result.isFailure(result) ? result.failure._tag : "Success").toBe(
								"MissingCausalParent"
							)
						})
					)
			)
		})

		describe.skipIf(!subject.capabilities.syncInbox)("insertReplicatedEvent", () => {
			it.effect("refuses a backlink naming a stored event of the wrong tag", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const bad = stored(
							"Refused",
							{ name: "bad" },
							{ assignment: toWireEventId(ids.scheduled) }
						)
						const error = yield* (yield* SyncInbox).insertReplicatedEvent(bad).pipe(Effect.flip)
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
						yield* (yield* SyncInbox).insertReplicatedEvent(ok)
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
						yield* (yield* SyncInbox).insertReplicatedEvent(viaScheduled)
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
						const error = yield* (yield* SyncInbox).insertReplicatedEvent(bad).pipe(Effect.flip)
						expect(error._tag).toBe("MissingCausalParent")
					})
				)
			)
		})
	})
