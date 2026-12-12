// T35 (first half) and R04 at run time: `add` returns a new registry and
// leaves the one it was called on unchanged; a duplicate name is a
// construction error; a command runs a requirement defined against another
// registry over the one store. The types are in CommandRegistry.test.types.ts.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Result, Schema as S, Stream } from "effect"

import { CommandRegistry } from "../CommandRegistry.js"
import * as Requirement from "../Requirement.js"
import * as Registry from "../Registry.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { stressRegistry } from "./fixtures.js"

import type { EventIdBrand } from "../GraphNode.js"

const openOrg = (registry: CommandRegistry<typeof stressRegistry>) =>
	registry
		.defineCommand("OpenOrg", {})
		.withInput(S.Struct({}))
		.emits(["Organization"])
		.handler((_input, chain) =>
			chain.add("org", { tag: "Organization", payload: {}, backlinks: {} })
		)
		.build()

describe("CommandRegistry (T35)", () => {
	it("add returns a new registry; the one it was called on is unchanged", () => {
		const empty = new CommandRegistry(stressRegistry)
		const command = openOrg(empty)
		const one = empty.add(command)
		expect(one).not.toBe(empty)
		expect(Object.keys(empty.commands)).toEqual([])
		expect(one.commands.OpenOrg).toBe(command)
		expect(one.eventRegistry).toBe(stressRegistry)
		expect(Object.isFrozen(one.commands)).toBe(true)
	})

	it("a duplicate name is a construction error", () => {
		const empty = new CommandRegistry(stressRegistry)
		const one = empty.add(openOrg(empty))
		// The type rejects it too (CommandRegistry.test.types.ts); the cast
		// stands for a caller the types do not see.
		const untypedAdd = one.add.bind(one) as (definition: unknown) => unknown
		expect(() => untypedAdd(openOrg(empty))).toThrow(
			'Command "OpenOrg" is already in this command registry.'
		)
	})
})

describe("A requirement of another registry (R04)", () => {
	// Assets owns DeviceReturned and the rule over it; Shipping shares
	// DeviceIssued (the same entry) and does not hold DeviceReturned.
	// The store's registry holds every tag.
	const company = Registry.define({
		Assets: {
			DeviceRegistered: { payload: { serial: S.String }, oneFactPer: ["serial"] },
			DeviceIssued: { payload: {}, backlinks: { device: "DeviceRegistered" }, oneFactPer: ["device"] },
			DeviceReturned: { payload: {}, backlinks: { issue: "DeviceIssued" }, oneFactPer: ["issue"] },
		},
		Shipping: {
			PackageScanned: { payload: { at: S.String }, backlinks: { deviceIssue: "DeviceIssued" }, oneFactPer: ["at", "deviceIssue"] },
		},
	})
	const assets = {
		events: {
			DeviceRegistered: company.events.DeviceRegistered,
			DeviceIssued: company.events.DeviceIssued,
			DeviceReturned: company.events.DeviceReturned,
		},
	}
	const shipping = {
		events: {
			DeviceRegistered: company.events.DeviceRegistered,
			DeviceIssued: company.events.DeviceIssued,
			PackageScanned: company.events.PackageScanned,
		},
	}

	const assetCommands = new CommandRegistry(assets)
	const DeviceStillHeld = Requirement.make(assetCommands, {
			name: "Device still held",
			description: "The issue has no return.",
			errorTypeName: "DeviceReturned",
			defaultMessage: "This device was returned.",
		})
		.input(S.Struct({ issue: S.String }))
		.filters(({ issue }) => ({
			returns: makeLineageEventFilter(assets, "DeviceReturned", {
				lineage: { DeviceIssued: [issue as EventIdBrand<"DeviceIssued">] },
			}),
		}))
		.validate((_input, context) =>
			Effect.map(Stream.runCollect(context.returns), (rows) => rows.length === 0)
		)

	const issue = assetCommands
		.defineCommand("IssueDevice", {})
		.withInput(S.Struct({ serial: S.String }))
		.emits(["DeviceRegistered", "DeviceIssued"])
		.handler(({ payload }, chain) =>
			chain
				.add("device", {
					tag: "DeviceRegistered",
					payload: { serial: payload.serial },
					backlinks: {},
				})
				.add("issue", (c) => ({
					tag: "DeviceIssued",
					payload: {},
					backlinks: { device: c.refs.device },
				}))
		)
		.build()

	const giveBack = assetCommands
		.defineCommand("ReturnDevice", {})
		.withInput(S.Struct({ issue: S.String }))
		.emits(["DeviceReturned"])
		.handler(({ payload }, chain) =>
			chain.add("return", {
				tag: "DeviceReturned",
				payload: {},
				backlinks: { issue: payload.issue as EventIdBrand<"DeviceIssued"> },
			})
		)
		.build()

	const scan = new CommandRegistry(shipping)
		.defineCommand("ScanPackage", {})
		.withInput(S.Struct({ deviceIssue: S.String, at: S.String }))
		.emits(["PackageScanned"])
		.require("held", DeviceStillHeld, (p) => ({ issue: p.deviceIssue }))
		.handler(({ payload }, chain) =>
			chain.add("scan", {
				tag: "PackageScanned",
				payload: { at: payload.at },
				backlinks: { deviceIssue: payload.deviceIssue as EventIdBrand<"DeviceIssued"> },
			})
		)
		.build()

	it.layer(InMemoryStoreLayer(company))("memory", (it) =>
		it.effect("passes while the device is held, refuses once it is returned", () =>
			Effect.gen(function* () {
				const issued = yield* issue.execute({ serial: "S-1" })
				if (Result.isFailure(issued)) return expect.fail("issue refused")
				const deviceIssue = issued.success.namedIds.issue

				const held = yield* scan.execute({ deviceIssue, at: "depot" })
				expect(Result.isSuccess(held)).toBe(true)

				const returned = yield* giveBack.execute({ issue: deviceIssue })
				expect(Result.isSuccess(returned)).toBe(true)

				const refused = yield* scan.execute({ deviceIssue, at: "door" })
				if (Result.isSuccess(refused)) return expect.fail("scan accepted after the return")
				expect(refused.failure).toMatchObject({
					_tag: "RequirementFailed",
					errorTypeName: "DeviceReturned",
				})
			})
		)
	)
})
