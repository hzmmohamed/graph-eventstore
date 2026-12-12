// Zooming in (`./zoom.ts`): the registry stays compatible, a stored onboarding keeps its id and is read by the
// zoomed model (the clock is stopped, since an id covers its event's time), the caller's input does not change, and the zoomed onboarding names the facts it is made of.
import { Effect, Result, Stream } from "effect"
import { DraftEventChain, EventStore, EventStoreReader, Registry } from "graph-eventstore"
import { InMemoryStoreLayer } from "graph-eventstore/memory"
import { describe, expect, it } from "vitest"

import { atTime } from "../src/Day.ts"
import { Commands, Model } from "./sketch.ts"
import { Coarse, coarse, CourierOnboardedWithRules, Zoomed, zoomed } from "./zoom.ts"

const amira = { name: "Amira Hassan" }
const cairoEast = { name: "Cairo East", city: "Cairo" }

describe("zooming in on CourierOnboarded", () => {
	it("is a compatible registry change", () => {
		expect(Registry.evolution(Registry.describe(coarse), Registry.describe(zoomed))).toEqual([])
	})

	it("keeps the id of an onboarding stored before, and reads it without the added backlinks", async () => {
		const before = await Effect.runPromise(
			Effect.gen(function* () {
				const depot = (yield* Commands.run(Coarse.commands.commands.DepotOpened, cairoEast)).namedIds.depotOpened
				const courier = (yield* Commands.run(Coarse.commands.commands.CourierOnboarded, { ...amira, depot })).namedIds
					.courierOnboarded
				return { depot, courier }
			}).pipe(atTime("07:05"), Effect.provide(InMemoryStoreLayer(coarse)))
		)
		// The same two events, replayed into a store of the zoomed registry (as a deploy would find them).
		const after = await Effect.runPromise(
			Effect.gen(function* () {
				const store = yield* EventStore
				const depot = (yield* Commands.run(Zoomed.commands.commands.DepotOpened, cairoEast)).namedIds.depotOpened
				const appended = yield* store.append(
					DraftEventChain.create(zoomed).add("courier", { tag: "CourierOnboarded", payload: amira, backlinks: { depot } })
				)
				const { Filter } = Model.kit(zoomed)
				const read = yield* Stream.runCollect(yield* (yield* EventStoreReader).query(Filter.tag("CourierOnboarded").filter))
				return { depot, courier: appended.namedIds.courier, parents: Array.from(read)[0]!.parents }
			}).pipe(atTime("07:05"), Effect.provide(InMemoryStoreLayer(zoomed)))
		)
		expect(after.depot).toBe(before.depot)
		expect(after.courier).toBe(before.courier)
		expect(after.parents).toEqual({ depot: before.depot })
	})

	it("refuses an onboarding whose parts are missing, by name, with the caller's input unchanged", async () => {
		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const depot = (yield* Commands.run(Zoomed.commands.commands.DepotOpened, cairoEast)).namedIds.depotOpened
				yield* Commands.run(Zoomed.commands.commands.DeviceReceived, { ...amira, serial: "SN-1", depot })
				// The same input a caller of the coarse model sends.
				return yield* Effect.result(Commands.run(Zoomed.commands.commands.CourierOnboarded, { ...amira, depot }))
			}).pipe(Effect.provide(InMemoryStoreLayer(zoomed)))
		)
		expect(Result.isFailure(result)).toBe(true)
		if (!Result.isFailure(result) || result.failure._tag !== "RequirementFailed") throw new Error("expected a refusal")
		expect(result.failure.violations.map((violation) => violation.errorTypeName)).toEqual(["UniformNotIssued", "AccessIdNotIssued"])
	})

	it("backlinks the parts it found, and gives the derived command the same refusals", async () => {
		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const { commands } = Zoomed.commands
				const depot = (yield* Commands.run(commands.DepotOpened, cairoEast)).namedIds.depotOpened
				const device = (yield* Commands.run(commands.DeviceReceived, { ...amira, serial: "SN-1", depot })).namedIds.deviceReceived
				const uniform = (yield* Commands.run(commands.UniformIssued, { ...amira, size: "M", depot })).namedIds.uniformIssued
				const accessId = (yield* Commands.run(commands.AccessIdIssued, { ...amira, badge: "B-7", depot })).namedIds.accessIdIssued
				// Someone else's device at the same depot is not Amira's.
				yield* Commands.run(commands.DeviceReceived, { name: "Youssef Nabil", serial: "SN-2", depot })
				const courier = (yield* Commands.run(commands.CourierOnboarded, { ...amira, depot })).namedIds.courierOnboarded
				const stored = yield* (yield* EventStore).getById(courier)
				return { expected: { depot, device, uniform, accessId }, parents: stored.parents }
			}).pipe(Effect.provide(InMemoryStoreLayer(zoomed)))
		)
		expect(result.parents).toEqual(result.expected)
		expect(CourierOnboardedWithRules.name).toBe("CourierOnboarded")
		expect(CourierOnboardedWithRules.requirementErrors.map((error) => error.errorTypeName)).toEqual([
			"DeviceNotReceived",
			"UniformNotIssued",
			"AccessIdNotIssued",
		])
	})
})
