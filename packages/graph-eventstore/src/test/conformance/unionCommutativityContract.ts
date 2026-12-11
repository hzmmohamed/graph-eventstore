/**
 * Commutativity over union backlinks, union-target `addBacklink`, and
 * `convergesTo` — a contract every store runs.
 *
 * "Scheduled" gained a union `direction` (a route, or a route's return
 * direction) after events were stored; old ones derive it from their route.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option, Schema as S } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { toWireEventId } from "../../EventHash.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore, EventStoreReader } from "../../EventStore.js"
import { stored } from "../registryEvolutionFixtures.js"
import { SyncInbox } from "../../SyncPorts.js"

import type { CommutativityViolationError } from "../../StoreErrors.js"
import type { DistributedEventIdBrand, EventIdBrand } from "../../GraphNode.js"
import type { StoredEventSingle } from "../../Event.js"
import type { ConformanceStore } from "./store.js"
import type { Capability } from "./capabilities.js"
import { withAncestors } from "../../Ancestors.js"
import { storedFormOf } from "../storedForm.js"

// ============================================================================
// Registry
// ============================================================================

const Named = S.Struct({ name: S.optional(S.String) })
const DIRECTION = ["RouteDocumented", "RouteReturnDirectionDocumented"] as const

const base = new EventRegistry()
	.add("Org", { identity: { key: ["name"] }, payload: Named, backlinks: {} })
	.add("RouteDocumented", { identity: { key: ["org", "name"] }, payload: Named, backlinks: { org: "Org" } })
	.add("RouteReturnDirectionDocumented", {
		identity: { key: ["route"] },
		payload: Named,
		backlinks: { route: "RouteDocumented" },
	})
	.add("Elsewhere", { identity: { key: ["org"] }, payload: Named, backlinks: { org: "Org" } })
	.add("Scheduled", { identity: { key: ["route"] }, payload: Named, backlinks: { route: "RouteDocumented" } })

export const registry = base
	.addBacklink("Scheduled", {
		key: "direction",
		target: DIRECTION,
		required: true,
		// Every old scheduling was of the route's first direction.
		migrate: (event) => Effect.succeed(event.parents.route),
	})
	.addBacklink("Scheduled", {
		key: "previousDirection",
		target: DIRECTION,
		migrate: (event) => Effect.succeed(Option.some(event.parents.direction)),
	})
	// A rule over the added key: the direction belongs to the scheduled route.
	.addRules("Scheduled", (path, rule) => [
		rule(path.direction.narrow("RouteDocumented"), path.route),
		rule(path.direction.narrow("RouteReturnDirectionDocumented").route, path.route),
	])
	.add("Reassigned", {
		identity: { key: ["scheduling"] },
		payload: Named,
		backlinks: (opt) => ({
			scheduling: "Scheduled",
			direction: DIRECTION,
			earlierScheduling: opt("Scheduled"),
		}),
		commutes: (path, rule) => [
			rule(path.scheduling.direction, path.direction),
			rule(path.earlierScheduling.direction, path.direction),
		],
	})
	// A rule over an optional ADDED key: a writer may omit it, and the rule
	// must still see the value readers derive.
	.add("Followed", {
		identity: { key: ["scheduling"] },
		payload: Named,
		backlinks: { scheduling: "Scheduled", direction: DIRECTION },
		commutes: (path, rule) => [rule(path.scheduling.previousDirection, path.direction)],
	})
	.add("Evidence", {
		identity: { key: ["subject", "elsewhere"] },
		payload: Named,
		backlinks: { subject: DIRECTION, elsewhere: "Elsewhere" },
		commutes: [{ convergesTo: "Org", via: ["subject", "elsewhere"] }],
	})
	.seal()

type Scheduled = StoredEventSingle<typeof registry, "Scheduled">

// ============================================================================
// Fixtures
// ============================================================================

/** Two orgs; route r1 (with return direction d1) and r2 in org A; route r3 in org B. */
const network = DraftEventChain.create(registry)
	.add("orgA", { tag: "Org", payload: { name: "A" }, backlinks: {} })
	.add("orgB", { tag: "Org", payload: { name: "B" }, backlinks: {} })
	.add("r1", (ctx) => ({
		tag: "RouteDocumented",
		payload: { name: "1" },
		backlinks: { org: ctx.refs.orgA },
	}))
	.add("d1", (ctx) => ({
		tag: "RouteReturnDirectionDocumented",
		payload: {},
		backlinks: { route: ctx.refs.r1 },
	}))
	.add("r2", (ctx) => ({
		tag: "RouteDocumented",
		payload: { name: "2" },
		backlinks: { org: ctx.refs.orgA },
	}))
	.add("r3", (ctx) => ({
		tag: "RouteDocumented",
		payload: { name: "3" },
		backlinks: { org: ctx.refs.orgB },
	}))
	.add("elsewhereA", (ctx) => ({
		tag: "Elsewhere",
		payload: { name: "A" },
		backlinks: { org: ctx.refs.orgA },
	}))
	.add("elsewhereB", (ctx) => ({
		tag: "Elsewhere",
		payload: { name: "B" },
		backlinks: { org: ctx.refs.orgB },
	}))

const setup = Effect.gen(function* () {
	const store = yield* EventStore
	const inbox = yield* SyncInbox
	const { namedIds } = yield* store.append(network)
	return { store, ids: namedIds }
})

type Direction = DistributedEventIdBrand<(typeof DIRECTION)[number]>

const schedule = (route: EventIdBrand<"RouteDocumented">, direction: Direction, name: string) =>
	DraftEventChain.create(registry).add("scheduled", {
		tag: "Scheduled",
		payload: { name },
		backlinks: { route, direction },
	})

const reassign = (
	scheduling: EventIdBrand<"Scheduled">,
	direction: Direction,
	earlierScheduling?: EventIdBrand<"Scheduled">
) =>
	DraftEventChain.create(registry).add("reassigned", {
		tag: "Reassigned",
		payload: {},
		backlinks:
			earlierScheduling === undefined
				? { scheduling, direction }
				: { scheduling, direction, earlierScheduling },
	})

/** A Scheduled as a build before `direction` existed stored it. */
const oldScheduled = (route: EventIdBrand<"RouteDocumented">) =>
	stored("Scheduled", { name: "old" }, { route: toWireEventId(route) })

const violationsOf = (error: unknown) => (error as CommutativityViolationError).violations

// ============================================================================
// Tests
// ============================================================================

const evidence = (subject: Direction, elsewhere: EventIdBrand<"Elsewhere">) =>
	DraftEventChain.create(registry).add("evidence", {
		tag: "Evidence",
		payload: {},
		backlinks: { subject, elsewhere },
	})

export const describeUnionCommutativityContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: commutativity over unions`, () => {
		const run = <A, E>(self: Effect.Effect<A, E, EventStore | EventStoreReader | Capability>) =>
			self.pipe(
				Effect.provideServiceEffect(EventStoreReader, EventStore),
				Effect.provide(subject.layer(registry))
			)

		describe("union-path rules", () => {
			it.effect("pass when both paths reach the same event", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const { namedIds } = yield* store.append(schedule(ids.r1, ids.d1, "s"))
						const result = yield* store.append(reassign(namedIds.scheduled, ids.d1))
						expect(result.namedIds.reassigned).toBeDefined()
					})
				)
			)

			it.effect("fail when the paths reach different branches", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const { namedIds } = yield* store.append(schedule(ids.r1, ids.r1, "s"))
						const error = yield* store
							.append(reassign(namedIds.scheduled, ids.d1))
							.pipe(Effect.flip)
						expect(error._tag).toBe("CommutativityViolationError")
						expect(violationsOf(error)).toEqual([
							{
								eventTag: "Reassigned",
								pathA: "scheduling.direction",
								pathB: "direction",
								resolvedA: ids.r1,
								resolvedB: ids.d1,
							},
						])
					})
				)
			)

			it.effect("fail when the paths reach different events of one branch", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const { namedIds } = yield* store.append(schedule(ids.r1, ids.r1, "s"))
						const error = yield* store
							.append(reassign(namedIds.scheduled, ids.r2))
							.pipe(Effect.flip)
						expect(error._tag).toBe("CommutativityViolationError")
					})
				)
			)

			it.effect("skip a rule whose optional backlink is absent, check it when present", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const first = yield* store.append(schedule(ids.r2, ids.r2, "first"))
						const second = yield* store.append(schedule(ids.r1, ids.r1, "second"))
						const without = yield* store.append(reassign(second.namedIds.scheduled, ids.r1))
						expect(without.namedIds.reassigned).toBeDefined()

						const error = yield* store
							.append(reassign(second.namedIds.scheduled, ids.r1, first.namedIds.scheduled))
							.pipe(Effect.flip)
						expect(violationsOf(error).map((v) => v.pathA)).toEqual(["earlierScheduling.direction"])
					})
				)
			)

			it.effect("check a chain's own events against each other", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const chain = DraftEventChain.create(registry)
							.add("scheduled", {
								tag: "Scheduled",
								payload: { name: "in chain" },
								backlinks: { route: ids.r1, direction: ids.d1 },
							})
							.add("reassigned", (ctx) => ({
								tag: "Reassigned",
								payload: {},
								backlinks: { scheduling: ctx.refs.scheduled, direction: ids.r1 },
							}))
						const error = yield* store.append(chain).pipe(Effect.flip)
						expect(error._tag).toBe("CommutativityViolationError")
					})
				)
			)
		})

		// Old events come in as replicated ones: the inbound side.
		describe.skipIf(!subject.capabilities.syncInbox)("union-target addBacklink", () => {
			it.effect("old events derive the backlink on the right branch", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const old = oldScheduled(ids.r1)
						yield* (yield* SyncInbox).insertReplicatedEvent(old)
						const node = (yield* store.getById(old.id)) as unknown as Scheduled

						expect(node.parents.direction).toBe(ids.r1)
						expect(node.parents.previousDirection).toBe(ids.r1)
						expect((yield* storedFormOf(old.id)).parents).toEqual({ route: ids.r1 })

						const ghosts = withAncestors(store.registry as typeof registry, node).backlinks
						const branch = yield* ghosts.direction.match({
							RouteDocumented: (route) => Effect.succeed<string>(route.tag),
							RouteReturnDirectionDocumented: (direction) => Effect.succeed(direction.tag),
						})
						expect(branch).toBe("RouteDocumented")
						const narrowed = yield* ghosts.direction.narrow("RouteDocumented")
						expect(yield* narrowed.id).toBe(ids.r1)

						const previous = yield* ghosts.previousDirection
						expect(Option.isSome(previous)).toBe(true)
						const previousRoute = yield* Option.getOrThrow(previous).narrow("RouteDocumented")
						expect(yield* previousRoute.id).toBe(ids.r1)
					})
				)
			)

			it.effect("rules over the migrated backlink pass on the derived branch", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const old = oldScheduled(ids.r1)
						yield* (yield* SyncInbox).insertReplicatedEvent(old)
						const result = yield* store.append(
							reassign(old.id as unknown as EventIdBrand<"Scheduled">, ids.r1)
						)
						expect(result.namedIds.reassigned).toBeDefined()
					})
				)
			)

			it.effect("rules over the migrated backlink fail on another branch", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const old = oldScheduled(ids.r1)
						yield* (yield* SyncInbox).insertReplicatedEvent(old)
						const error = yield* store
							.append(reassign(old.id as unknown as EventIdBrand<"Scheduled">, ids.d1))
							.pipe(Effect.flip)
						expect(violationsOf(error)).toEqual([
							{
								eventTag: "Reassigned",
								pathA: "scheduling.direction",
								pathB: "direction",
								resolvedA: ids.r1,
								resolvedB: ids.d1,
							},
						])
					})
				)
			)
		})

		describe("addRules", () => {
			it.effect("checks rules over an added key on every branch", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const forward = yield* store.append(schedule(ids.r1, ids.r1, "forward"))
						const back = yield* store.append(schedule(ids.r1, ids.d1, "back"))
						expect(forward.namedIds.scheduled).toBeDefined()
						expect(back.namedIds.scheduled).toBeDefined()

						const other = yield* store.append(schedule(ids.r2, ids.r1, "x")).pipe(Effect.flip)
						expect(violationsOf(other).map((v) => v.pathA)).toEqual(["direction[RouteDocumented]"])
						const otherBack = yield* store.append(schedule(ids.r2, ids.d1, "y")).pipe(Effect.flip)
						expect(violationsOf(otherBack).map((v) => v.pathA)).toEqual([
							"direction[RouteReturnDirectionDocumented].route",
						])
					})
				)
			)
		})

		describe("omitted added backlinks", () => {
			const followed = (scheduling: EventIdBrand<"Scheduled">, direction: Direction) =>
				DraftEventChain.create(registry).add("followed", {
					tag: "Followed",
					payload: {},
					backlinks: { scheduling, direction },
				})

			it.effect("are derived for a stored event before its dependants' rules run", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						// previousDirection is omitted; readers derive it as d1.
						const { namedIds } = yield* store.append(schedule(ids.r1, ids.d1, "s"))
						const ok = yield* store.append(followed(namedIds.scheduled, ids.d1))
						expect(ok.namedIds.followed).toBeDefined()
						const error = yield* store
							.append(followed(namedIds.scheduled, ids.r1))
							.pipe(Effect.flip)
						expect(violationsOf(error)).toEqual([
							{
								eventTag: "Followed",
								pathA: "scheduling.previousDirection",
								pathB: "direction",
								resolvedA: ids.d1,
								resolvedB: ids.r1,
							},
						])
					})
				)
			)

			it.effect("are derived for an event appended in the same chain", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const chain = (direction: Direction) =>
							DraftEventChain.create(registry)
								.add("scheduled", {
									tag: "Scheduled",
									payload: { name: "in chain" },
									backlinks: { route: ids.r1, direction: ids.d1 },
								})
								.add("followed", (ctx) => ({
									tag: "Followed",
									payload: {},
									backlinks: { scheduling: ctx.refs.scheduled, direction },
								}))
						const error = yield* store.append(chain(ids.r1)).pipe(Effect.flip)
						expect(violationsOf(error)).toEqual([
							{
								eventTag: "Followed",
								pathA: "scheduling.previousDirection",
								pathB: "direction",
								resolvedA: ids.d1,
								resolvedB: ids.r1,
							},
						])
						const ok = yield* store.append(chain(ids.d1))
						expect(ok.namedIds.followed).toBeDefined()
					})
				)
			)
		})

		describe("convergesTo", () => {
			it.effect("passes when both sides reach the same ancestor, by any path", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const viaRoute = yield* store.append(evidence(ids.r1, ids.elsewhereA))
						const viaReturn = yield* store.append(evidence(ids.d1, ids.elsewhereA))
						expect(viaRoute.namedIds.evidence).toBeDefined()
						expect(viaReturn.namedIds.evidence).toBeDefined()
					})
				)
			)

			it.effect("fails when the sides reach different ancestors", () =>
				run(
					Effect.gen(function* () {
						const { store, ids } = yield* setup
						const error = yield* store.append(evidence(ids.d1, ids.elsewhereB)).pipe(Effect.flip)
						expect(violationsOf(error)).toEqual([
							{
								eventTag: "Evidence",
								pathA: "subject…Org",
								pathB: "elsewhere…Org",
								resolvedA: ids.orgA,
								resolvedB: ids.orgB,
							},
						])
						const other = yield* store.append(evidence(ids.r3, ids.elsewhereA)).pipe(Effect.flip)
						expect(other._tag).toBe("CommutativityViolationError")
					})
				)
			)
		})
	})
