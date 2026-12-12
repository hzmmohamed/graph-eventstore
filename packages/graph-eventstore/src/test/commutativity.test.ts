/** @effect-diagnostics missingEffectContext:skip-file */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { type CommutativityViolationError } from "../StoreErrors.js"
import * as Registry from "../Registry.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { stored } from "./registryEvolutionFixtures.js"
import { SyncInbox } from "../SyncPorts.js"

import type { EventIdBrand } from "../GraphNode.js"

// --- Test Registry ---
// NOTE: events carry an optional `name` discriminator. Under content-addressed
// IDs, two structurally identical events (same payload + same backlinks) are the
// SAME event (convergence). To model genuinely-distinct branches — e.g. two
// networks that must NOT share an ancestor — the branches must differ in
// content. `name` provides that distinguishing content.
const commutativityRegistry = Registry.define({
	Test: {
		Org: { payload: { name: S.optional(S.String) }, oneFactPer: ["name"] },
		Network: { payload: { name: S.optional(S.String) }, backlinks: { org: "Org" }, oneFactPer: ["name", "org"] },
		Terminal: {
			payload: { name: S.optional(S.String) },
			backlinks: { network: "Network" },
			oneFactPer: ["name", "network"],
		},
		Agency: {
			payload: { name: S.optional(S.String) },
			backlinks: { network: "Network" },
			oneFactPer: ["name", "network"],
		},
		Trip: {
			payload: {},
			backlinks: {
				origin: "Terminal",
				destination: "Terminal",
				agency: "Agency",
			},
			oneFactPer: ["origin", "destination", "agency"],
		},
		UnionEvent: {
			payload: {},
			backlinks: { ref: ["Terminal", "Agency"], network: "Network" },
			oneFactPer: ["ref", "network"],
		},
		NoRulesEvent: { payload: {}, backlinks: { org: "Org" }, oneFactPer: ["org"] },
		ConvergesToEvent: {
			payload: {},
			backlinks: { origin: "Terminal", destination: "Terminal" },
			oneFactPer: ["origin", "destination"],
		},
	},
})
	.addRules("Trip", [
		{ pathA: ["origin", "network"], pathB: ["destination", "network"] },
		{ pathA: ["origin", "network"], pathB: ["agency", "network"] },
	])
	.addRules("UnionEvent", [
		{
			pathA: [{ key: "ref", narrow: "Terminal" }, "network"],
			pathB: ["network"],
		},
	])
	.addRules("ConvergesToEvent", [{ convergesTo: "Org", via: ["origin", "destination"] as const }])

// --- Test Layer ---
// Runs each test against a FRESH in-memory store — isolation replaces the
// per-test DELETE that a shared Postgres table required.
const commTest = (name: string, self: Effect.Effect<void, unknown, EventStore | SyncInbox>) =>
	it.effect(name, () => self.pipe(Effect.provide(InMemoryStoreLayer(commutativityRegistry))))

// --- Helper: build the standard "same network" graph ---
const sameNetworkChain = DraftEventChain.create(commutativityRegistry)
	.add("org", { tag: "Org", payload: {}, backlinks: {} })
	.add("network", (ctx) => ({
		tag: "Network",
		payload: {},
		backlinks: { org: ctx.refs.org },
	}))
	.add("terminal1", (ctx) => ({
		tag: "Terminal",
		payload: {},
		backlinks: { network: ctx.refs.network },
	}))
	.add("terminal2", (ctx) => ({
		tag: "Terminal",
		payload: {},
		backlinks: { network: ctx.refs.network },
	}))
	.add("agency", (ctx) => ({
		tag: "Agency",
		payload: {},
		backlinks: { network: ctx.refs.network },
	}))

describe("Commutativity Enforcement", () => {
	describe("commutativity tests", () => {
		// 1. Append succeeds when all paths commute
		commTest(
			"append succeeds when all paths commute",
			Effect.gen(function* () {
				const store = yield* EventStore

				const setup = yield* store.append(sameNetworkChain)

				const tripChain = DraftEventChain.create(commutativityRegistry).add("trip", {
					tag: "Trip",
					payload: {},
					backlinks: {
						origin: setup.namedIds.terminal1,
						destination: setup.namedIds.terminal2,
						agency: setup.namedIds.agency,
					},
				})

				const result = yield* store.append(tripChain)
				expect(result.namedIds.trip).toBeDefined()
			})
		)

		// 2. Append fails when paths don't commute
		commTest(
			"append fails when paths don't commute",
			Effect.gen(function* () {
				const store = yield* EventStore

				// Two genuinely-distinct networks (distinct root Orgs) — so
				// origin.network ≠ destination.network and the rule is violated.
				const divergentChain = DraftEventChain.create(commutativityRegistry)
					.add("org1", {
						tag: "Org",
						payload: { name: "Org 1" },
						backlinks: {},
					})
					.add("org2", {
						tag: "Org",
						payload: { name: "Org 2" },
						backlinks: {},
					})
					.add("network1", (ctx) => ({
						tag: "Network",
						payload: {},
						backlinks: { org: ctx.refs.org1 },
					}))
					.add("network2", (ctx) => ({
						tag: "Network",
						payload: {},
						backlinks: { org: ctx.refs.org2 },
					}))
					.add("terminal1", (ctx) => ({
						tag: "Terminal",
						payload: {},
						backlinks: { network: ctx.refs.network1 },
					}))
					.add("terminal2", (ctx) => ({
						tag: "Terminal",
						payload: {},
						backlinks: { network: ctx.refs.network2 },
					}))
					.add("agency", (ctx) => ({
						tag: "Agency",
						payload: {},
						backlinks: { network: ctx.refs.network1 },
					}))

				const setup = yield* store.append(divergentChain)

				const tripChain = DraftEventChain.create(commutativityRegistry).add("trip", {
					tag: "Trip",
					payload: {},
					backlinks: {
						origin: setup.namedIds.terminal1,
						destination: setup.namedIds.terminal2,
						agency: setup.namedIds.agency,
					},
				})

				const result = yield* store.append(tripChain).pipe(Effect.flip)
				expect(result._tag).toBe("CommutativityViolationError")
				const violation = (result as CommutativityViolationError).violations[0]
				expect(violation.eventTag).toBe("Trip")
				expect(violation.pathA).toBe("origin.network")
				expect(violation.pathB).toBe("destination.network")
			})
		)

		// 3. Narrow step skips rule for non-matching variant
		commTest(
			"narrow step skips rule for non-matching variant",
			Effect.gen(function* () {
				const store = yield* EventStore

				const setup = yield* store.append(sameNetworkChain)

				// UnionEvent with ref pointing to Agency — narrow("Terminal") should skip
				const chain = DraftEventChain.create(commutativityRegistry).add("unionEvent", {
					tag: "UnionEvent",
					payload: {},
					backlinks: {
						ref: setup.namedIds.agency,
						network: setup.namedIds.network,
					},
				})

				const result = yield* store.append(chain)
				expect(result.namedIds.unionEvent).toBeDefined()
			})
		)

		// 4. Narrow step enforces rule for matching variant
		commTest(
			"narrow step enforces rule for matching variant",
			Effect.gen(function* () {
				const store = yield* EventStore

				// network1 and network2 are genuinely distinct (distinct names) —
				// so terminal.network (network1) ≠ network2 and the rule is violated.
				const divergent = DraftEventChain.create(commutativityRegistry)
					.add("org", { tag: "Org", payload: {}, backlinks: {} })
					.add("network1", (ctx) => ({
						tag: "Network",
						payload: { name: "Network 1" },
						backlinks: { org: ctx.refs.org },
					}))
					.add("network2", (ctx) => ({
						tag: "Network",
						payload: { name: "Network 2" },
						backlinks: { org: ctx.refs.org },
					}))
					.add("terminal", (ctx) => ({
						tag: "Terminal",
						payload: {},
						backlinks: { network: ctx.refs.network1 },
					}))

				const setup = yield* store.append(divergent)

				// ref=Terminal (narrow matches), but terminal's network ≠ network2
				const chain = DraftEventChain.create(commutativityRegistry).add("unionEvent", {
					tag: "UnionEvent",
					payload: {},
					backlinks: {
						ref: setup.namedIds.terminal,
						network: setup.namedIds.network2,
					},
				})

				const result = yield* store.append(chain).pipe(Effect.flip)
				expect(result._tag).toBe("CommutativityViolationError")
			})
		)

		// 5. Deep path (3 hops) resolves correctly
		commTest(
			"deep path (3 hops) resolves correctly",
			Effect.gen(function* () {
				const store = yield* EventStore

				const setup = yield* store.append(sameNetworkChain)

				// Trip in same network — origin.network.org is walkable (3 hops)
				const tripChain = DraftEventChain.create(commutativityRegistry).add("trip", {
					tag: "Trip",
					payload: {},
					backlinks: {
						origin: setup.namedIds.terminal1,
						destination: setup.namedIds.terminal2,
						agency: setup.namedIds.agency,
					},
				})

				const result = yield* store.append(tripChain)
				expect(result.namedIds.trip).toBeDefined()
			})
		)

		// 6. Multiple rules — collects all violations
		commTest(
			"multiple rules — collects all violations",
			Effect.gen(function* () {
				const store = yield* EventStore

				// origin in network1, destination AND agency in network2
				const chain = DraftEventChain.create(commutativityRegistry)
					.add("org", { tag: "Org", payload: {}, backlinks: {} })
					.add("net1", (ctx) => ({
						tag: "Network",
						payload: { name: "Net 1" },
						backlinks: { org: ctx.refs.org },
					}))
					.add("net2", (ctx) => ({
						tag: "Network",
						payload: { name: "Net 2" },
						backlinks: { org: ctx.refs.org },
					}))
					.add("t1", (ctx) => ({
						tag: "Terminal",
						payload: {},
						backlinks: { network: ctx.refs.net1 },
					}))
					.add("t2", (ctx) => ({
						tag: "Terminal",
						payload: {},
						backlinks: { network: ctx.refs.net2 },
					}))
					.add("agency", (ctx) => ({
						tag: "Agency",
						payload: {},
						backlinks: { network: ctx.refs.net2 },
					}))

				const setup = yield* store.append(chain)

				const tripChain = DraftEventChain.create(commutativityRegistry).add("trip", {
					tag: "Trip",
					payload: {},
					backlinks: {
						origin: setup.namedIds.t1,
						destination: setup.namedIds.t2,
						agency: setup.namedIds.agency,
					},
				})

				const result = yield* store.append(tripChain).pipe(Effect.flip)
				expect(result._tag).toBe("CommutativityViolationError")
				// Both rules fail: origin.network ≠ destination.network, origin.network ≠ agency.network
				expect((result as CommutativityViolationError).violations).toHaveLength(2)
			})
		)

		// 7. Event with no commutes rules passes through
		commTest(
			"event with no commutes rules passes through",
			Effect.gen(function* () {
				const store = yield* EventStore

				const chain = DraftEventChain.create(commutativityRegistry)
					.add("org", { tag: "Org", payload: {}, backlinks: {} })
					.add("noRules", (ctx) => ({
						tag: "NoRulesEvent",
						payload: {},
						backlinks: { org: ctx.refs.org },
					}))

				const result = yield* store.append(chain)
				expect(result.namedIds.noRules).toBeDefined()
			})
		)

		// 8. convergesTo rule is enforced
		commTest(
			"convergesTo rule rejects terminals under different Orgs",
			Effect.gen(function* () {
				const store = yield* EventStore

				const chain = DraftEventChain.create(commutativityRegistry)
					.add("org1", { tag: "Org", payload: { name: "Org 1" }, backlinks: {} })
					.add("org2", { tag: "Org", payload: { name: "Org 2" }, backlinks: {} })
					.add("net1", (ctx) => ({
						tag: "Network",
						payload: {},
						backlinks: { org: ctx.refs.org1 },
					}))
					.add("net2", (ctx) => ({
						tag: "Network",
						payload: {},
						backlinks: { org: ctx.refs.org2 },
					}))
					.add("t1", (ctx) => ({
						tag: "Terminal",
						payload: {},
						backlinks: { network: ctx.refs.net1 },
					}))
					.add("t2", (ctx) => ({
						tag: "Terminal",
						payload: {},
						backlinks: { network: ctx.refs.net2 },
					}))

				const setup = yield* store.append(chain)

				const convergesToChain = DraftEventChain.create(commutativityRegistry).add("evt", {
					tag: "ConvergesToEvent",
					payload: {},
					backlinks: {
						origin: setup.namedIds.t1,
						destination: setup.namedIds.t2,
					},
				})

				const result = yield* store.append(convergesToChain).pipe(Effect.flip)
				expect(result._tag).toBe("CommutativityViolationError")
			})
		)

		// 8b. Paths through replicated events (no materialised backlink paths)
		commTest(
			"rules walk through replicated parents instead of skipping",
			Effect.gen(function* () {
				const store = yield* EventStore
				const inbox = yield* SyncInbox

				const setup = yield* store.append(
					DraftEventChain.create(commutativityRegistry)
						.add("org", { tag: "Org", payload: {}, backlinks: {} })
						.add("net1", (ctx) => ({
							tag: "Network",
							payload: { name: "Net 1" },
							backlinks: { org: ctx.refs.org },
						}))
						.add("net2", (ctx) => ({
							tag: "Network",
							payload: { name: "Net 2" },
							backlinks: { org: ctx.refs.org },
						}))
				)
				const replicated = (name: string, network: string) =>
					stored("Terminal", { name }, { network: network as never })
				const t1 = replicated("T1", setup.namedIds.net1)
				const t2 = replicated("T2", setup.namedIds.net2)
				const agency = stored("Agency", {}, { network: setup.namedIds.net1 as never })
				yield* Effect.forEach([t1, t2, agency], (event) => inbox.insertReplicatedEvent(event), {
					discard: true,
				})

				const tripChain = DraftEventChain.create(commutativityRegistry).add("trip", {
					tag: "Trip",
					payload: {},
					backlinks: {
						origin: t1.id as unknown as EventIdBrand<"Terminal">,
						destination: t2.id as unknown as EventIdBrand<"Terminal">,
						agency: agency.id as unknown as EventIdBrand<"Agency">,
					},
				})

				const result = yield* store.append(tripChain).pipe(Effect.flip)
				expect(result._tag).toBe("CommutativityViolationError")
				expect((result as CommutativityViolationError).violations[0].pathA).toBe("origin.network")
			})
		)

		// 9. Violation in second event of chain rejects entire chain
		commTest(
			"violation in second event of chain rejects entire chain",
			Effect.gen(function* () {
				const store = yield* EventStore

				const setupChain = DraftEventChain.create(commutativityRegistry)
					.add("org", { tag: "Org", payload: {}, backlinks: {} })
					.add("net1", (ctx) => ({
						tag: "Network",
						payload: { name: "Net 1" },
						backlinks: { org: ctx.refs.org },
					}))
					.add("net2", (ctx) => ({
						tag: "Network",
						payload: { name: "Net 2" },
						backlinks: { org: ctx.refs.org },
					}))
					.add("t1", (ctx) => ({
						tag: "Terminal",
						payload: {},
						backlinks: { network: ctx.refs.net1 },
					}))
					.add("t2", (ctx) => ({
						tag: "Terminal",
						payload: {},
						backlinks: { network: ctx.refs.net2 },
					}))
					.add("agency", (ctx) => ({
						tag: "Agency",
						payload: {},
						backlinks: { network: ctx.refs.net1 },
					}))

				const setup = yield* store.append(setupChain)

				// Chain with: valid NoRulesEvent first, then invalid Trip second
				const mixedChain = DraftEventChain.create(commutativityRegistry)
					.add("ok", {
						tag: "NoRulesEvent",
						payload: {},
						backlinks: { org: setup.namedIds.org },
					})
					.add("bad", {
						tag: "Trip",
						payload: {},
						backlinks: {
							origin: setup.namedIds.t1,
							destination: setup.namedIds.t2,
							agency: setup.namedIds.agency,
						},
					})

				const result = yield* store.append(mixedChain).pipe(Effect.flip)
				expect(result._tag).toBe("CommutativityViolationError")
			})
		)
	})
})

describe("typed commutativity paths", () => {
	it("valid builder paths compile and produce correct steps", () => {
		const typedRegistry = Registry.define({
			Test: {
				Org: { payload: {}, oneFactPer: [] },
				Network: { payload: {}, backlinks: { org: "Org" }, oneFactPer: ["org"] },
				Terminal: { payload: {}, backlinks: { network: "Network" }, oneFactPer: ["network"] },
				Agency: { payload: {}, backlinks: { network: "Network" }, oneFactPer: ["network"] },
				Trip: {
					payload: {},
					backlinks: {
						origin: "Terminal",
						destination: "Terminal",
						agency: "Agency",
					},
					oneFactPer: ["origin", "destination", "agency"],
				},
			},
		})
			.addRules("Trip", (path, rule) => [
				rule(path.origin.network, path.destination.network),
				rule(path.origin.network, path.agency.network),
			])

		const rules = (typedRegistry.events.Trip as any).commutes
		expect(rules).toEqual([
			{ pathA: ["origin", "network"], pathB: ["destination", "network"] },
			{ pathA: ["origin", "network"], pathB: ["agency", "network"] },
		])
	})

	it("union backlinks require .narrow() and produce { key, narrow } steps", () => {
		const typedRegistry = Registry.define({
			Test: {
				Org: { payload: {}, oneFactPer: [] },
				Network: { payload: {}, backlinks: { org: "Org" }, oneFactPer: ["org"] },
				Terminal: { payload: {}, backlinks: { network: "Network" }, oneFactPer: ["network"] },
				Agency: { payload: {}, backlinks: { network: "Network" }, oneFactPer: ["network"] },
				UnionEvent: {
					payload: {},
					backlinks: {
						ref: ["Terminal", "Agency"] as const,
						network: "Network",
					},
					oneFactPer: ["ref", "network"],
				},
			},
		})
			.addRules("UnionEvent", (path, rule) => [rule(path.ref.narrow("Terminal").network, path.network)])

		const rules = (typedRegistry.events.UnionEvent as any).commutes
		expect(rules).toEqual([
			{
				pathA: [{ key: "ref", narrow: "Terminal" }, "network"],
				pathB: ["network"],
			},
		])
	})

	it("backward compat: raw arrays still work", () => {
		const registry = Registry.define({
			Test: {
				Org: { payload: {}, oneFactPer: [] },
				Network: { payload: {}, backlinks: { org: "Org" }, oneFactPer: ["org"] },
				Terminal: { payload: {}, backlinks: { network: "Network" }, oneFactPer: ["network"] },
				Trip: {
					payload: {},
					backlinks: { origin: "Terminal", destination: "Terminal" },
					oneFactPer: ["origin", "destination"],
				},
			},
		})
			.addRules("Trip", [
				{
					pathA: ["origin", "network"],
					pathB: ["destination", "network"],
				},
			])

		const rules = (registry.events.Trip as any).commutes
		expect(rules).toEqual([{ pathA: ["origin", "network"], pathB: ["destination", "network"] }])
	})

	it("convergesTo rules pass through unchanged in builder callback", () => {
		const registry = Registry.define({
			Test: {
				Org: { payload: {}, oneFactPer: [] },
				Network: { payload: {}, backlinks: { org: "Org" }, oneFactPer: ["org"] },
				Terminal: { payload: {}, backlinks: { network: "Network" }, oneFactPer: ["network"] },
				Trip: {
					payload: {},
					backlinks: { origin: "Terminal", destination: "Terminal" },
					oneFactPer: ["origin", "destination"],
				},
			},
		})
			.addRules("Trip", (path, rule) => [
				rule(path.origin.network, path.destination.network),
				{ convergesTo: "Org", via: ["origin", "destination"] as const },
			])

		const rules = (registry.events.Trip as any).commutes
		expect(rules).toHaveLength(2)
		expect(rules[0]).toEqual({
			pathA: ["origin", "network"],
			pathB: ["destination", "network"],
		})
		expect(rules[1]).toEqual({
			convergesTo: "Org",
			via: ["origin", "destination"],
		})
	})
})
