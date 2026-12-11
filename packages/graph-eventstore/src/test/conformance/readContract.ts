/**
 * What a read returns: parents before children whatever the clocks say;
 * payloads decoded through the registry, `revisePayload` upcasts included
 * (contract rule 4, B10); a stored row that does not decode reported to a
 * caller that asks and skipped, the same way on every store (B20).
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore } from "../../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../../LineageEventFilter.js"
import { stored } from "../registryEvolutionFixtures.js"
import { BOOK, libraryRegistry, MARY } from "./libraryRegistry.js"
import { itEffectUnless } from "./store.js"

import type { UndecodableEvent } from "../../GraphEventStoreClient.js"
import type { ConformanceStore } from "./store.js"

const T0 = 1_700_000_000_000
const at = (ms: number) => DateTime.makeUnsafe(ms)

/** A thing whose payload gained `area` after things were stored; old ones upcast. */
const revisedRegistry = new EventRegistry()
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("Thing", {
		group: "Test",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})
	.revisePayload("Thing", {
		payload: S.Struct({ name: S.String, area: S.String }),
		upcast: (old) => ({ ...old, area: "unknown" }),
	})

export const describeReadContract = (subject: ConformanceStore) => {
	describeReadOrder(subject)
	describeStoredRows(subject)
}

const describeReadOrder = (subject: ConformanceStore) =>
	describe(`${subject.name}: read order`, () => {
		it.effect("a read puts parents before children even when clocks disagree", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				// The roots' clock runs a minute ahead of the loan's.
				yield* store.append(
					DraftEventChain.create(libraryRegistry)
						.addWithRef("book", {
							tag: "BookAdded",
							payload: BOOK,
							backlinks: {},
							occurredAt: at(T0 + 60_000),
						})
						.addWithRef("member", {
							tag: "MemberRegistered",
							payload: MARY,
							backlinks: {},
							occurredAt: at(T0 + 60_000),
						})
						.addWithRef("loan", (ctx) => ({
							tag: "BookLoaned",
							payload: {},
							backlinks: { book: ctx.refs.book, member: ctx.refs.member },
							occurredAt: at(T0),
						}))
				)
				const events = yield* store
					.queryStream([
						makeLineageEventFilter(libraryRegistry, "BookLoaned"),
						makeLineageEventFilter(libraryRegistry, "BookAdded"),
					])
					.pipe(Effect.flatMap(Stream.runCollect))
				expect(Array.from(events).map((e) => e.tag)).toEqual(["BookAdded", "BookLoaned"])
			}).pipe(Effect.provide(subject.layer(libraryRegistry)))
		)

	})

/** Rows written by another build, inserted as a replica receives them. */
const describeStoredRows = (subject: ConformanceStore) =>
	describe.skipIf(!subject.capabilities.syncInbox)(`${subject.name}: stored rows`, () => {
		// Rule 4: every read decodes through the registry. SQLite returns the
		// stored JSON as is.
		itEffectUnless(subject, "B10")(
			"a payload stored in an older shape is read upcast, by queryStream and getById (B10)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const old = stored("Thing", { name: "kept" }, {})
					yield* store.insertReplicatedEvent(old)
					const events = yield* store
						.queryStream([makeLineageEventFilter(revisedRegistry, "Thing")])
						.pipe(Effect.flatMap(Stream.runCollect))
					const byId = yield* store.getById(old.id)
					expect([...Array.from(events).map((e) => e.payload), byId.payload]).toEqual([
						{ name: "kept", area: "unknown" },
						{ name: "kept", area: "unknown" },
					])
				}).pipe(Effect.provide(subject.layer(revisedRegistry)))
		)

		// One report per undecodable row, the read going on. Memory throws a raw
		// schema error; SQLite cannot tell (it does not decode, B10).
		itEffectUnless(subject, "B20")(
			"a stored row whose payload does not decode is reported to a caller that asks, and skipped (B20)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const bad = stored("Thing", { name: 42 }, {})
					const good = stored("Thing", { name: "fine", area: "here" }, {})
					yield* store.insertReplicatedEvent(bad)
					yield* store.insertReplicatedEvent(good)
					const reports: Array<UndecodableEvent> = []
					const events = yield* store
						.queryStream([makeLineageEventFilter(revisedRegistry, "Thing")], undefined, undefined, {
							onUndecodable: (e) => Effect.sync(() => void reports.push(e)),
						})
						.pipe(Effect.flatMap(Stream.runCollect))
					expect({
						read: Array.from(events).map((e) => e.id),
						reports: reports.map((r) => [r.eventId, r.reason]),
					}).toEqual({ read: [good.id], reports: [[bad.id, "PAYLOAD"]] })
				}).pipe(Effect.provide(subject.layer(revisedRegistry)))
		)
	})
