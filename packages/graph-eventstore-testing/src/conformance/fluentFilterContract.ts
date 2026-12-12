import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S, Stream } from "effect"

import { DraftEventChain, EventRegistry, EventStore, Filter } from "graph-eventstore"
import type { EventIdBrand, FilterExpr } from "graph-eventstore"

import type { ConformanceStore } from "./store.js"

/**
 * A filter `Filter.tag(…).tracesTo(id, { via })` made narrows, the same in
 * every store (AE03). The study's sketch found the regression this guards:
 * a method named like the leaf's lineage field replaced the field, and the
 * filter matched every event of the tag (the demo's second assignment was
 * refused). Two packages, each assigned and scanned: a filter traced to the
 * first reads only the first's events.
 */
export const fluentRegistry = new EventRegistry()
	.add("Package", { domain: "Test", payload: S.Struct({ ref: S.String }), backlinks: {} })
	.add("Assignment", {
		domain: "Test",
		payload: S.Struct({ ref: S.String }),
		backlinks: { package: "Package" },
	})
	.add("Scan", {
		domain: "Test",
		payload: S.Struct({ ref: S.String }),
		backlinks: { assignment: "Assignment" },
	})

type Reg = typeof fluentRegistry

const T0 = DateTime.makeUnsafe(1_700_000_000_000)

/** A package, its assignment and a scan of it, all with `ref` in their payload. */
const shipped = (ref: string) =>
	DraftEventChain.create(fluentRegistry)
		.add("package", { tag: "Package", payload: { ref }, backlinks: {}, occurredAt: T0 })
		.add("assignment", (ctx) => ({
			tag: "Assignment",
			payload: { ref },
			backlinks: { package: ctx.refs.package },
			occurredAt: T0,
		}))
		.add("scan", (ctx) => ({
			tag: "Scan",
			payload: { ref },
			backlinks: { assignment: ctx.refs.assignment },
			occurredAt: T0,
		}))

const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const first = (yield* store.append(shipped("first"))).namedIds.package as EventIdBrand<"Package">
	yield* store.append(shipped("second"))
	return first
})

const refs = (filter: FilterExpr<Reg>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const read = yield* store.query(filter).pipe(Effect.flatMap(Stream.runCollect))
		return Array.from(read, (e) => `${e.tag}:${(e.payload as { ref: string }).ref}`).sort()
	})

export const describeFluentFilterContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: fluent filters`, () => {
		it.effect("a .tracesTo filter over two packages reads only the first package's events", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const first = yield* seed
				const scans = Filter.tag(fluentRegistry, "Scan").tracesTo(first, { via: "assignment.package" })
				expect(yield* refs(Filter.tag(fluentRegistry, "Scan"))).toEqual(["Scan:first", "Scan:second"])
				expect(yield* refs(scans)).toEqual(["Scan:first"])
				expect(yield* store.count(scans)).toBe(1)
				expect(
					yield* refs(
						Filter.tag(fluentRegistry, ["Assignment", "Scan"]).tracesTo(first, { anyRole: "Package" })
					)
				).toEqual(["Assignment:first", "Scan:first"])
				expect(
					yield* refs(Filter.tag(fluentRegistry, ["Package", "Scan"]).where({ ref: "second" }))
				).toEqual(["Package:second", "Scan:second"])
				expect(yield* refs(Filter.tag(fluentRegistry, "Package").only(first))).toEqual(["Package:first"])
			}).pipe(Effect.provide(subject.layer(fluentRegistry)))
		)
	})
