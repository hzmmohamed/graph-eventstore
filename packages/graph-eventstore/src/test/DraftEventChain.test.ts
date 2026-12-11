import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { DateTime, Effect, Layer, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { SqliteStoreLayerWith } from "../GraphEventStoreClientSqlite.js"

const testRegistry = new EventRegistry()
	.defineGroups({ Identity: { label: "Identity", description: "" } })
	.add("UserAccountCreated", {
		group: "Identity",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})
	.add("OrganizationCreated", {
		group: "Identity",
		payload: S.Struct({ name: S.String }),
		backlinks: { creator: "UserAccountCreated" },
	})
	.add("TeamCreated", {
		group: "Identity",
		payload: S.Struct({ name: S.String }),
		backlinks: { organization: "OrganizationCreated" },
	})

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, minute))

const userChain = (name: string, minute: number) =>
	DraftEventChain.create(testRegistry).add({
		tag: "UserAccountCreated",
		payload: { name },
		backlinks: {},
		occurredAt: at(minute),
	})

const namedUser = <Name extends string>(name: Name) =>
	DraftEventChain.create(testRegistry).addWithRef(name, {
		tag: "UserAccountCreated",
		payload: { name },
		backlinks: {},
		occurredAt: at(0),
	})

const orgNeedingCreator = () =>
	DraftEventChain.create(testRegistry).add((ctx) => ({
		tag: "OrganizationCreated",
		payload: { name: "Org" },
		backlinks: { creator: ctx.input("creator", "UserAccountCreated") },
		occurredAt: at(1),
	}))

describe("DraftEventChain composition", () => {
	it("concat throws on a node name defined by two chains, naming both", () => {
		expect(() =>
			// @ts-expect-error -- node name "alice" is defined by more than one chain
			DraftEventChain.concat(namedUser("alice"), namedUser("bob"), namedUser("alice"))
		).toThrow('DraftEventChain.concat: node name "alice" is defined by chain #0 and chain #2')
	})

	it("concat throws on a chain with unfilled input slots", () => {
		expect(() =>
			// @ts-expect-error -- input slot "creator" is unfilled
			DraftEventChain.concat(namedUser("alice"), orgNeedingCreator())
		).toThrow("DraftEventChain.concat: chain #1 has unfilled input slots")
	})

	it("concat keeps every chain's names", () => {
		const merged = DraftEventChain.concat(namedUser("alice"), namedUser("bob"))
		expect(merged.getDefinedNodes()).toEqual([
			{ name: "alice", tag: "UserAccountCreated" },
			{ name: "bob", tag: "UserAccountCreated" },
		])
	})

	it("concatAll keeps array order", () => {
		const batch = DraftEventChain.concatAll(testRegistry, [
			userChain("a", 0),
			userChain("b", 1),
			userChain("c", 2),
		])
		expect(batch.nodes.map((node) => node.payload)).toEqual([
			{ name: "a" },
			{ name: "b" },
			{ name: "c" },
		])
		expect(batch.getDefinedNodes()).toEqual([])
	})

	it("concatAll of nothing is an empty chain", () => {
		expect(DraftEventChain.concatAll(testRegistry, []).nodes).toEqual([])
	})

	it("concatAll rejects a chain with named events", () => {
		expect(() =>
			// @ts-expect-error -- concatAll only accepts chains without named events
			DraftEventChain.concatAll(testRegistry, [userChain("a", 0), namedUser("alice")])
		).toThrow("DraftEventChain.concatAll: chain #1 has named events; use concat for named chains")
	})

	it("compose throws when both chains require one slot with different tags", () => {
		const source = DraftEventChain.create(testRegistry).addWithRef("org", (ctx) => ({
			tag: "OrganizationCreated",
			payload: { name: "Source" },
			backlinks: { creator: ctx.input("creator", "UserAccountCreated") },
		}))
		const target = DraftEventChain.create(testRegistry).add((ctx) => ({
			tag: "TeamCreated",
			payload: { name: "Target" },
			backlinks: { organization: ctx.input("creator", "OrganizationCreated") },
		}))
		expect(() =>
			// @ts-expect-error -- slot "creator" is required with different event tags
			source.compose(target, {})
		).toThrow(
			'DraftEventChain.compose: Input "creator" is required as UserAccountCreated by the source chain and as OrganizationCreated by the target chain.'
		)
	})

	it.effect("a concatAll batch yields the ids of appending each chain separately", () =>
		Effect.gen(function* () {
			const chains = [userChain("a", 0), userChain("b", 1), userChain("c", 2)]
			const batched = yield* Effect.gen(function* () {
				const store = yield* EventStore
				return yield* store.append(DraftEventChain.concatAll(testRegistry, chains))
			}).pipe(Effect.provide(InMemoryStoreLayer(testRegistry)))
			const separate = yield* Effect.gen(function* () {
				const store = yield* EventStore
				return yield* Effect.forEach(chains, (chain) => store.append(chain))
			}).pipe(Effect.provide(InMemoryStoreLayer(testRegistry)))
			expect(batched.ids).toEqual(separate.flatMap((result) => result.ids))
		})
	)

	const userWithOrg = (name: string, minute: number) =>
		DraftEventChain.create(testRegistry)
			.addWithRef("user", {
				tag: "UserAccountCreated",
				payload: { name },
				backlinks: {},
				occurredAt: at(minute),
			})
			.addWithRef("org", (ctx) => ({
				tag: "OrganizationCreated",
				payload: { name: `${name}'s org` },
				backlinks: { creator: ctx.refs.user },
				occurredAt: at(minute),
			}))
			.add((ctx) => ({
				tag: "TeamCreated",
				payload: { name: `${name}'s team` },
				backlinks: { organization: ctx.refs.org },
				occurredAt: at(minute),
			}))

	it("concatAllScoped keeps array order and defines each chain's names as \"i:name\"", () => {
		const batch = DraftEventChain.concatAllScoped(testRegistry, [
			userWithOrg("a", 0),
			userWithOrg("b", 1),
		])
		expect(batch.nodes.map((node) => node.payload)).toEqual([
			{ name: "a" },
			{ name: "a's org" },
			{ name: "a's team" },
			{ name: "b" },
			{ name: "b's org" },
			{ name: "b's team" },
		])
		expect(batch.getDefinedNodes()).toEqual([
			{ name: "0:user", tag: "UserAccountCreated" },
			{ name: "0:org", tag: "OrganizationCreated" },
			{ name: "1:user", tag: "UserAccountCreated" },
			{ name: "1:org", tag: "OrganizationCreated" },
		])
		expect(batch.hasUnsatisfiedInputs()).toBe(false)
	})

	it("concatAllScoped rejects a chain with unfilled input slots", () => {
		expect(() =>
			// @ts-expect-error -- concatAllScoped takes satisfied chains
			DraftEventChain.concatAllScoped(testRegistry, [userWithOrg("a", 0), orgNeedingCreator()])
		).toThrow("DraftEventChain.concatAllScoped: chain #1 has unfilled input slots")
	})

	it.effect(
		"a concatAllScoped batch of chains sharing names yields each chain's ids, as appended separately",
		() =>
			Effect.gen(function* () {
				const chains = [userWithOrg("a", 0), userWithOrg("b", 1), userWithOrg("c", 2)]
				const batched = yield* Effect.gen(function* () {
					const store = yield* EventStore
					return yield* store.append(DraftEventChain.concatAllScoped(testRegistry, chains))
				}).pipe(Effect.provide(InMemoryStoreLayer(testRegistry)))
				const separate = yield* Effect.gen(function* () {
					const store = yield* EventStore
					return yield* Effect.forEach(chains, (chain) => store.append(chain))
				}).pipe(Effect.provide(InMemoryStoreLayer(testRegistry)))
				expect(batched.ids).toEqual(separate.flatMap((result) => result.ids))
				expect(DraftEventChain.namedIdsPerChain(chains, batched.ids)).toEqual(
					separate.map((result) => result.namedIds)
				)
			})
	)

	it("namedIdsPerChain throws when the ids are not the chains'", () => {
		expect(() => DraftEventChain.namedIdsPerChain([userWithOrg("a", 0)], ["x"])).toThrow(
			"DraftEventChain.namedIdsPerChain: the chains hold 3 events, the append returned 1 ids"
		)
	})
})

describe("DraftEventChain fixes (B23, B29, decode failures)", () => {
	it("provide with an undefined value keeps the slot required and its backlink", () => {
		const chain = orgNeedingCreator().provide({ creator: undefined })
		expect(chain.getRequiredInputs()).toEqual([{ name: "creator", tag: "UserAccountCreated" }])
		expect(chain.nodes[0].backlinks).toEqual({
			creator: { _brand: "InputSlot", name: "creator", tag: "UserAccountCreated" },
		})
	})

	it("compose with an undefined mapping keeps the slot required and its backlink", () => {
		const chain = namedUser("alice").compose(orgNeedingCreator(), { creator: undefined })
		expect(chain.getRequiredInputs()).toEqual([{ name: "creator", tag: "UserAccountCreated" }])
		expect(chain.nodes[1].backlinks).toEqual({
			creator: { _brand: "InputSlot", name: "creator", tag: "UserAccountCreated" },
		})
	})

	it("a slot name reused with a different tag is an error, not an overwrite", () => {
		expect(() =>
			orgNeedingCreator().add((ctx) => ({
				tag: "TeamCreated",
				payload: { name: "Team" },
				backlinks: { organization: ctx.input("creator", "OrganizationCreated") },
			}))
		).toThrow(
			'DraftEventChain: Input "creator" is required as UserAccountCreated and as OrganizationCreated.'
		)
		expect(() =>
			orgNeedingCreator().addWithRef("team", (ctx) => ({
				tag: "TeamCreated",
				payload: { name: "Team" },
				backlinks: { organization: ctx.input("creator", "OrganizationCreated") },
			}))
		).toThrow(
			'DraftEventChain: Input "creator" is required as UserAccountCreated and as OrganizationCreated.'
		)
	})

	it("a slot name reused with the same tag still merges", () => {
		const chain = orgNeedingCreator().add((ctx) => ({
			tag: "OrganizationCreated",
			payload: { name: "Second" },
			backlinks: { creator: ctx.input("creator", "UserAccountCreated") },
		}))
		expect(chain.getRequiredInputs()).toEqual([{ name: "creator", tag: "UserAccountCreated" }])
	})

	const badPayload = { name: 42 as unknown as string }

	it("a payload that fails to decode does not throw while building", () => {
		expect(() =>
			DraftEventChain.create(testRegistry)
				.add({ tag: "UserAccountCreated", payload: badPayload, backlinks: {} })
				.addWithRef("user", { tag: "UserAccountCreated", payload: badPayload, backlinks: {} })
		).not.toThrow()
	})

	it.effect.each([
		["memory", InMemoryStoreLayer(testRegistry)],
		[
			"SQLite",
			SqliteStoreLayerWith(testRegistry).pipe(
				Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
			),
		],
	] as const)("a payload that fails to decode is a ChainExecutionError at append (%s store)", ([, layer]) =>
		Effect.gen(function* () {
			const chain = namedUser("alice").addWithRef("bad", {
				tag: "UserAccountCreated",
				payload: badPayload,
				backlinks: {},
			})
			const error = yield* Effect.gen(function* () {
				const store = yield* EventStore
				return yield* store.append(chain)
			}).pipe(Effect.flip, Effect.provide(layer))
			expect(error._tag).toBe("ChainExecutionError")
			expect(error).toMatchObject({ refName: "bad" })
			expect(error.message).toContain('Payload decoding failed for node "bad"')
		})
	)

	it.effect("concatAllScoped types namedIds with the \"i:name\" keys the store returns", () =>
		Effect.gen(function* () {
			const chains = [namedUser("user"), namedUser("user")]
			const scoped = DraftEventChain.concatAllScoped(testRegistry, chains)
			expect(scoped.getDefinedNodes()).toEqual([
				{ name: "0:user", tag: "UserAccountCreated" },
				{ name: "1:user", tag: "UserAccountCreated" },
			])
			const result = yield* Effect.gen(function* () {
				const store = yield* EventStore
				return yield* store.append(scoped)
			}).pipe(Effect.provide(InMemoryStoreLayer(testRegistry)))
			const first: string | undefined = result.namedIds["0:user"]
			expect(Object.keys(result.namedIds)).toEqual(["0:user", "1:user"])
			expect(first).toBe(result.ids[0])
		})
	)

	it("concat rejects chains built on different registries", () => {
		const otherRegistry = new EventRegistry()
			.defineGroups({ Identity: { label: "Identity", description: "" } })
			.add("UserAccountCreated", {
				group: "Identity",
				payload: S.Struct({ name: S.String }),
				backlinks: {},
			})
		const foreign = DraftEventChain.create(otherRegistry).addWithRef("bob", {
			tag: "UserAccountCreated",
			payload: { name: "bob" },
			backlinks: {},
		})
		expect(() => DraftEventChain.concat(namedUser("alice"), foreign)).toThrow(
			"DraftEventChain.concat: chain #1 is built on a different registry than chain #0"
		)
		expect(() =>
			DraftEventChain.concatAll(testRegistry, [
				userChain("a", 0),
				// @ts-expect-error -- the registries' types differ too, so this one is also a compile error
				DraftEventChain.create(otherRegistry).add({
					tag: "UserAccountCreated",
					payload: { name: "b" },
					backlinks: {},
				}),
			])
		).toThrow("DraftEventChain.concatAll: chain #1 is built on a different registry than the one given")
	})
})
