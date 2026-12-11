/**
 * What a read returns: parents before children whatever the clocks say;
 * payloads decoded through the registry, `revisePayload` upcasts included
 * (contract rule 4, B10); a stored row that does not decode reported to a
 * caller that asks and skipped, the same way on every store (B20).
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, DateTime, Effect, Exit, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { or } from "../../Filter.js"
import { EventStore, StoredPayloadUndecodable } from "../../GraphEventStoreClient.js"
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
	.add("Thing", {
		domain: "Test",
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
						.add("book", {
							tag: "BookAdded",
							payload: BOOK,
							backlinks: {},
							occurredAt: at(T0 + 60_000),
						})
						.add("member", {
							tag: "MemberRegistered",
							payload: MARY,
							backlinks: {},
							occurredAt: at(T0 + 60_000),
						})
						.add("loan", (ctx) => ({
							tag: "BookLoaned",
							payload: {},
							backlinks: { book: ctx.refs.book, member: ctx.refs.member },
							occurredAt: at(T0),
						}))
				)
				const events = yield* store
					.queryStream(
						or(
							makeLineageEventFilter(libraryRegistry, "BookLoaned"),
							makeLineageEventFilter(libraryRegistry, "BookAdded")
						)
					)
					.pipe(Effect.flatMap(Stream.runCollect))
				expect(Array.from(events).map((e) => e.tag)).toEqual(["BookAdded", "BookLoaned"])
			}).pipe(Effect.provide(subject.layer(libraryRegistry)))
		)

	})

/** Rows written by another build, inserted as a replica receives them. */
const describeStoredRows = (subject: ConformanceStore) =>
	describe.skipIf(!subject.capabilities.syncInbox)(`${subject.name}: stored rows`, () => {
		// Rule 4: every read decodes through the registry.
		itEffectUnless(subject, "B10")(
			"a payload stored in an older shape is read upcast, by queryStream and getById (B10)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const old = stored("Thing", { name: "kept" }, {})
					yield* store.insertReplicatedEvent(old)
					const events = yield* store
						.queryStream(makeLineageEventFilter(revisedRegistry, "Thing"))
						.pipe(Effect.flatMap(Stream.runCollect))
					const byId = yield* store.getById(old.id)
					expect([...Array.from(events).map((e) => e.payload), byId.payload]).toEqual([
						{ name: "kept", area: "unknown" },
						{ name: "kept", area: "unknown" },
					])
				}).pipe(Effect.provide(subject.layer(revisedRegistry)))
		)

		// One report per undecodable row, the read going on.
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
						.queryStream(makeLineageEventFilter(revisedRegistry, "Thing"), undefined, undefined, {
							onUndecodable: (e) => Effect.sync(() => void reports.push(e)),
						})
						.pipe(Effect.flatMap(Stream.runCollect))
					expect({
						read: Array.from(events).map((e) => e.id),
						reports: reports.map((r) => [r.eventId, r.reason]),
					}).toEqual({ read: [good.id], reports: [[bad.id, "PAYLOAD"]] })
				}).pipe(Effect.provide(subject.layer(revisedRegistry)))
		)

		itEffectUnless(subject, "B20")(
			"subscribe reports a stored row that does not decode to a subscriber that asks, and skips it (B20)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const bad = stored("Thing", { name: 42 }, {})
					const good = stored("Thing", { name: "fine", area: "here" }, {})
					yield* store.insertReplicatedEvent(bad)
					yield* store.insertReplicatedEvent(good)
					const reports: Array<UndecodableEvent> = []
					const delivered = yield* store
						.subscribe(makeLineageEventFilter(revisedRegistry, "Thing"), {
							until: good.id,
							onUndecodable: (e) => Effect.sync(() => void reports.push(e)),
						})
						.pipe(Effect.flatMap(Stream.runCollect), Effect.scoped)
					expect({
						read: Array.from(delivered).map((d) => d.event.id),
						reports: reports.map((r) => [r.eventId, r.reason]),
					}).toEqual({ read: [good.id], reports: [[bad.id, "PAYLOAD"]] })
				}).pipe(Effect.provide(subject.layer(revisedRegistry)))
		)

		// `evolution.md` §2 rule 2: a row whose recorded revision is newer than
		// the registry knows is kept unread and reported, never decoded by shape.
		itEffectUnless(subject, "B20")(
			"a stored row of a newer payload revision is reported as NEWER_REVISION, and skipped (B20)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const newer = { ...stored("Thing", { name: "new", area: "x" }, {}), rev: 2 }
					const good = stored("Thing", { name: "fine", area: "here" }, {})
					yield* store.insertReplicatedEvent(newer)
					yield* store.insertReplicatedEvent(good)
					const reports: Array<UndecodableEvent> = []
					const events = yield* store
						.queryStream(makeLineageEventFilter(revisedRegistry, "Thing"), undefined, undefined, {
							onUndecodable: (e) => Effect.sync(() => void reports.push(e)),
						})
						.pipe(Effect.flatMap(Stream.runCollect))
					expect({
						read: Array.from(events).map((e) => e.id),
						reports: reports.map((r) => [r.eventId, r.reason]),
					}).toEqual({ read: [good.id], reports: [[newer.id, "NEWER_REVISION"]] })
				}).pipe(Effect.provide(subject.layer(revisedRegistry)))
		)

		// Without a reporter the read cannot leave a hole: it dies, named.
		itEffectUnless(subject, "B20")(
			"a read that does not ask, and getById, die with StoredPayloadUndecodable (B20)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const bad = stored("Thing", { name: 42 }, {})
					yield* store.insertReplicatedEvent(bad)
					const read = yield* store
						.queryStream(makeLineageEventFilter(revisedRegistry, "Thing"))
						.pipe(Effect.flatMap(Stream.runCollect), Effect.exit)
					const byId = yield* store.getById(bad.id).pipe(Effect.exit)
					expect([defectOf(read), defectOf(byId)]).toEqual([
						"StoredPayloadUndecodable",
						"StoredPayloadUndecodable",
					])
				}).pipe(Effect.provide(subject.layer(revisedRegistry)))
		)
	})

/** The named defect an exit died with, or what else it was. */
const defectOf = (exit: Exit.Exit<unknown, unknown>) =>
	Exit.isFailure(exit)
		? Cause.squash(exit.cause) instanceof StoredPayloadUndecodable
			? "StoredPayloadUndecodable"
			: String(Cause.squash(exit.cause))
		: "Success"
