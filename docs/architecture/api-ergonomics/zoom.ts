/**
 * Zooming in on a composite fact (the study, section 4). A sketch over `./sketch.ts`.
 *
 * Coarse: a courier's onboarding is one fact, recorded from the HR system. Zoomed in: the onboarding is made of
 * three earlier facts (a device received, a uniform issued, an access id issued), and an onboarding names them.
 *
 * What does not change between the two: the tag `CourierOnboarded`, the ids of the onboardings already stored,
 * every event that backlinks a courier, the command's name (so its route and its MCP tool) and its input.
 */
import { Schema as S } from "effect"

import { addedLater, define, Model, refuse } from "./sketch.ts"

// =====================================================================================================================
// Coarse: one fact, nothing to decide. The whole model of onboarding is these lines.
// =====================================================================================================================

export const coarse = define({
	Org: {
		DepotOpened: { payload: { name: S.String, city: S.String }, oneFactPer: ["name"] },
		CourierOnboarded: {
			description: "a courier's onboarding at a depot",
			payload: { name: S.String },
			backlinks: { depot: "DepotOpened" },
			oneFactPer: ["name"],
		},
	},
})

export const Coarse = (() => {
	const { Command } = Model.kit(coarse)
	return Model.make("Company", {
		events: coarse,
		commands: [
			Command.record("DepotOpened", { offline: true }),
			Command.record("CourierOnboarded", { offline: true }), // input: { name, depot }
		],
		queries: [],
	})
})()

// =====================================================================================================================
// Zoomed in. Step 1, the registry: three new tags, and three backlinks added to CourierOnboarded. Nothing is
// removed or renamed, so `Registry.evolution(coarse, zoomed)` finds nothing incompatible.
// =====================================================================================================================

export const zoomed = define({
	Org: {
		DepotOpened: { payload: { name: S.String, city: S.String }, oneFactPer: ["name"] },
		// The parts. Each is a plain fact from another system (stores, security), keyed as the onboarding is.
		DeviceReceived: {
			payload: { name: S.String, serial: S.String },
			backlinks: { depot: "DepotOpened" },
			oneFactPer: ["serial"],
		},
		UniformIssued: {
			payload: { name: S.String, size: S.String },
			backlinks: { depot: "DepotOpened" },
			oneFactPer: ["name", "depot"],
		},
		AccessIdIssued: {
			payload: { name: S.String, badge: S.String },
			backlinks: { depot: "DepotOpened" },
			oneFactPer: ["badge"],
		},
		CourierOnboarded: {
			description: "a courier's onboarding at a depot",
			payload: { name: S.String },
			backlinks: {
				depot: "DepotOpened",
				// Added when the model zoomed in. The onboardings stored before carry none of the three, and
				// their ids are what they were: a backlink that is absent is not part of an id.
				device: addedLater("DeviceReceived"),
				uniform: addedLater("UniformIssued"),
				accessId: addedLater("AccessIdIssued"),
			},
			oneFactPer: ["name"],
		},
	},
})

const { Command, Requirement, Query, Filter, Id } = Model.kit(zoomed)

// =====================================================================================================================
// Step 2, the prior facts as queries and requirements: "an onboarding needs a device received".
// =====================================================================================================================

const who = { name: S.String, depot: Id("DepotOpened") }

export const DevicesReceived = Query.make("DevicesReceived", {
	description: "The devices a person received at a depot.",
	params: who,
	sources: ({ name, depot }) => Filter.tag("DeviceReceived").tracesTo(depot, { via: "depot" }).where({ name }),
	fold: (f) => f.list((device) => device.id),
	bound: { events: 100 },
})
export const UniformsIssued = Query.make("UniformsIssued", {
	description: "The uniforms issued to a person at a depot.",
	params: who,
	sources: ({ name, depot }) => Filter.tag("UniformIssued").tracesTo(depot, { via: "depot" }).where({ name }),
	fold: (f) => f.list((uniform) => uniform.id),
	bound: { events: 100 },
})
export const AccessIdsIssued = Query.make("AccessIdsIssued", {
	description: "The access ids issued to a person at a depot.",
	params: who,
	sources: ({ name, depot }) => Filter.tag("AccessIdIssued").tracesTo(depot, { via: "depot" }).where({ name }),
	fold: (f) => f.list((accessId) => accessId.id),
	bound: { events: 100 },
})

export const DeviceWasReceived = Requirement.make("DeviceWasReceived", {
	over: DevicesReceived,
	holds: (devices) => devices.length > 0,
	otherwise: refuse("DeviceNotReceived", "This person has not received a device yet."),
})
export const UniformWasIssued = Requirement.make("UniformWasIssued", {
	over: UniformsIssued,
	holds: (uniforms) => uniforms.length > 0,
	otherwise: refuse("UniformNotIssued", "This person has not been issued a uniform yet."),
})
export const AccessIdWasIssued = Requirement.make("AccessIdWasIssued", {
	over: AccessIdsIssued,
	holds: (accessIds) => accessIds.length > 0,
	otherwise: refuse("AccessIdNotIssued", "This person has not been issued an access id yet."),
})

// =====================================================================================================================
// Step 3, the command, in two moves.
// =====================================================================================================================

/**
 * Move 1: rules appear, the shape does not. The derived command gains requirements; its name, input and event
 * are what they were, so no caller changes. It may now be refused, which it never was: the three error names
 * join its type and its OpenAPI and MCP descriptions.
 */
export const CourierOnboardedWithRules = Command.record("CourierOnboarded", {
	offline: false,
	requires: (input) => [DeviceWasReceived.for(input), UniformWasIssued.for(input), AccessIdWasIssued.for(input)],
})

/**
 * Move 2: the event names the facts it is made of. The command is written out, under the same name and with the
 * same input: the caller still sends `{ name, depot }`, and the command finds the three facts (in the answers its
 * requirements were checked against) and backlinks them.
 */
export const CourierOnboarded = Command.make("CourierOnboarded", {
	description: "Records a courier's onboarding at a depot; refused until the device, uniform and access id are there.",
	offline: false, // it reads three queries: two desks deciding apart could onboard on different devices
	input: { name: S.String, depot: Id.existing("DepotOpened") },
	requires: (input) => [DeviceWasReceived.for(input), UniformWasIssued.for(input), AccessIdWasIssued.for(input)],
	emits: ["CourierOnboarded"],
	handle: (input, chain, { answers }) =>
		chain.add("courierOnboarded", {
			tag: "CourierOnboarded",
			payload: { name: input.name },
			backlinks: {
				depot: input.depot,
				device: answers.DeviceWasReceived.at(-1)!, // the latest; `holds` made sure there is one
				uniform: answers.UniformWasIssued.at(-1)!,
				accessId: answers.AccessIdWasIssued.at(-1)!,
			},
		}),
})

export const Zoomed = Model.make("Company", {
	events: zoomed,
	commands: [
		Command.record("DepotOpened", { offline: true }),
		Command.record("DeviceReceived", { offline: true }),
		Command.record("UniformIssued", { offline: true }),
		Command.record("AccessIdIssued", { offline: true }),
		CourierOnboarded,
	],
	queries: [DevicesReceived, UniformsIssued, AccessIdsIssued],
})
