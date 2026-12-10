import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect } from "effect"
import { hashEvent, toWireEventId } from "../EventHash.js"

const backlinks = {
	agencyDesignation: "bciqia43miiedh5phe5urcti52akjrwfhcojqjrjofamth5unmofbskq",
	vehicleTypeAddition: "bciqatztxs6oz4fgwd6mjtx57opyy2hnoeskorwskgryvkyd666ivtdq",
	actorAccountCreation: "bciqlfcob3emsdxmk4krgkhogvlw4rm3zllkednuwlcvqz6zuet4qvgi",
	originTerminalAddition: "bciqlin7eigiklxctq3ir75yxc2nuqnp6tnvlxkvvvjsfjj744u6wxja",
	destinationTerminalAddition: "bciqhvjl3rszuu6ahkm37dc2powysn2lxo4xlw45e6depukd5kmsefjy",
}
const occurredAt = DateTime.makeUnsafe(1743954547452)
const STORED = "bciqlbjcdmy5ow7umqhchpq2anj6akqn6margoeatg3trcl5rrdta6pa"
const CLIENT_COMPUTED = "bciqevw7yjprvp3hhzjwvmzls5ku2nq3d5ypqja36xza4qs2et4givqi"

const h = (payload: unknown) =>
	toWireEventId(hashEvent({ tag: "RouteDocumented", payload, occurredAt, backlinks }))

describe("the offending event", () => {
	it.effect("what does its stored content hash to?", () =>
		Effect.sync(() => {
			const stored = {
				evidence: { type: "survey_based" },
				confirmationStatus: "confirmed",
			}
			console.log("stored content  ->", h(stored))
			console.log("stored id        =", STORED)
			console.log("client computed  =", CLIENT_COMPUTED)
			console.log("+ routeNumber:null ->", h({ ...stored, routeNumber: null }))
			console.log(
				"UPPERCASE enums    ->",
				h({
					evidence: { type: "SURVEY_BASED" },
					confirmationStatus: "CONFIRMED",
				})
			)
			expect(true).toBe(true)
		})
	)
})
