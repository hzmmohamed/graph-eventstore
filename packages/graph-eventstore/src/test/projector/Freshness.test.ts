/**
 * The latency requirement (freshness SLA §2, T1): the tiers, `Freshness.of`'s
 * thresholds and linger rule, the record's round trip, the builder's
 * requirement (a type error without it) and the setup hash.
 */
import { describe, expect, it } from "@effect/vitest"
import { Duration, Effect, Schema as S } from "effect"

import { EventRegistry } from "../../EventRegistry.js"
import { Projector } from "../../projector/Builder.js"
import * as Declaration from "../../projector/Declaration.js"
import { Freshness, FreshnessRecord, fromRecord, toRecord } from "../../projector/Freshness.js"
import { setupHash } from "../../projector/Setup.js"

const registry = new EventRegistry()
	.defineGroups({ T: { label: "T", description: "" } })
	.add("A", { group: "T", payload: S.Struct({}), backlinks: {} })

describe("freshness", () => {
	it("the tiers carry the decided defaults (D1)", () => {
		expect([Freshness.INTERACTIVE, Freshness.NEAR, Freshness.ANALYTIC].map(toRecord)).toEqual([
			{ tier: "INTERACTIVE", requirementMs: 1_000, lingerMs: 0, maxBatch: 200, priority: 0 },
			{ tier: "NEAR", requirementMs: 5_000, lingerMs: 300, maxBatch: 500, priority: 1 },
			{ tier: "ANALYTIC", requirementMs: 60_000, lingerMs: 2_000, maxBatch: 1_000, priority: 2 },
		])
	})

	it("of: the tier word by threshold, the linger at most a tenth of the requirement and never above the tier's", () => {
		expect(toRecord(Freshness.of("500 millis"))).toEqual({
			tier: "INTERACTIVE",
			requirementMs: 500,
			lingerMs: 0,
			maxBatch: 200,
			priority: 0,
		})
		expect(toRecord(Freshness.of("1 second")).tier).toBe("INTERACTIVE")
		expect(toRecord(Freshness.of("2 seconds"))).toMatchObject({ tier: "NEAR", lingerMs: 200 })
		expect(toRecord(Freshness.of("10 seconds", { maxBatch: 2_000 }))).toEqual({
			tier: "NEAR",
			requirementMs: 10_000,
			lingerMs: 300,
			maxBatch: 2_000,
			priority: 1,
		})
		expect(toRecord(Freshness.of("11 seconds")).tier).toBe("ANALYTIC")
		expect(toRecord(Freshness.of("5 minutes"))).toEqual({
			tier: "ANALYTIC",
			requirementMs: 300_000,
			lingerMs: 2_000,
			maxBatch: 1_000,
			priority: 2,
		})
		expect(toRecord(Freshness.of("15 seconds")).lingerMs).toBe(1_500)
		expect(toRecord(Freshness.of("1 minute", { priority: 1, linger: 0 }))).toMatchObject({
			priority: 1,
			lingerMs: 0,
		})
	})

	it.effect("the record round-trips through FreshnessRecord", () =>
		Effect.gen(function* () {
			const f = Freshness.of("10 seconds", { maxBatch: 2_000 })
			const encoded = yield* S.encodeEffect(FreshnessRecord)(toRecord(f))
			const decoded = fromRecord(
				yield* S.decodeUnknownEffect(FreshnessRecord)(JSON.parse(JSON.stringify(encoded)))
			)
			expect(Duration.toMillis(decoded.requirement)).toBe(10_000)
			expect(toRecord(decoded)).toEqual(toRecord(f))
		})
	)

	it("a builder without .freshness does not build (a type error)", () => {
		const base = Projector.for(registry).withId("x").withName("X").withSchema("x").events(["A"])
		// @ts-expect-error -- build() needs .freshness(…)
		expect(() => base.build()).not.toThrow()
		expect(base.freshness(Freshness.NEAR).build().id).toBe("x")
	})

	it("the setup hash changes with the requirement, not otherwise", () => {
		const declaration = Declaration.declare([])
		const hashOf = (freshness?: Freshness) =>
			Effect.runSync(
				Effect.map(declaration, (d) =>
					setupHash({
						schema: "s",
						projectorId: "p",
						declaration: d,
						version: 0,
						escapes: [],
						migrations: [],
						...(freshness === undefined ? {} : { freshness: toRecord(freshness) }),
					})
				)
			)
		expect(hashOf(Freshness.NEAR)).toBe(hashOf(Freshness.NEAR))
		expect(hashOf(Freshness.NEAR)).not.toBe(hashOf(Freshness.INTERACTIVE))
		expect(hashOf(Freshness.NEAR)).not.toBe(hashOf())
		// `waited` is read-side only: taking a projector out of the waited set replays nothing.
		expect(hashOf(Freshness.notWaited(Freshness.INTERACTIVE))).toBe(hashOf(Freshness.INTERACTIVE))
	})

	it("waited defaults to INTERACTIVE only; notWaited and of's override take it out or in", () => {
		expect(
			[Freshness.INTERACTIVE, Freshness.NEAR, Freshness.ANALYTIC].map((f) => f.waited)
		).toEqual([true, false, false])
		expect(Freshness.of("500 millis").waited).toBe(true)
		expect(Freshness.of("10 seconds").waited).toBe(false)
		expect(Freshness.of("5 seconds", { waited: true }).waited).toBe(true)
		expect(Freshness.notWaited(Freshness.INTERACTIVE)).toMatchObject({
			tier: "INTERACTIVE",
			waited: false,
		})
		expect(fromRecord(toRecord(Freshness.INTERACTIVE)).waited).toBe(true)
	})
})
