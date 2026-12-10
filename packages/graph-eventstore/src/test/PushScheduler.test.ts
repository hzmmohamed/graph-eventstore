/**
 * PushScheduler tests.
 *
 * Two properties carry most of the weight, because they are the ones a future
 * refactor is most likely to break quietly:
 *
 * - **the residual cannot be switched off** — with every setting off and no
 *   standing scope, old work must still leave. Anything else is data loss with
 *   a preference attached.
 * - **a one-shot request retires itself** — "sync this survey" is a request,
 *   not a mode, and a request that outlives its work would pin the top rung
 *   forever.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Duration, Effect, Layer, Option, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry, tagsReaching } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { KVStoreLayer } from "../GraphEventStoreClientKV.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { makeMemoryListenableKV } from "../ListenableKeyValueStoreMemory.js"
import { between, make as makeScheduler, olderThan, since } from "../PushScheduler.js"
import { define } from "../ReplicationStream.js"

import type { EventIdBrand } from "../GraphNode.js"

// ============================================================================
// Registry — a survey shaped like the real one
// ============================================================================

const registry = new EventRegistry()
	.defineGroups({
		Identity: { label: "Identity", description: "" },
		Surveys: { label: "Surveys", description: "" },
	})
	.add("UserAccountCreated", {
		group: "Identity",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})
	.add("SurveyStarted", {
		group: "Surveys",
		payload: S.Struct({ label: S.String }),
		backlinks: { startedBy: "UserAccountCreated" },
	})
	.add("ObservationRecorded", {
		group: "Surveys",
		payload: S.Struct({ note: S.String }),
		backlinks: { survey: "SurveyStarted", recordedBy: "UserAccountCreated" },
	})

const surveyScope = define("surveyScope", (p: { survey: EventIdBrand<"SurveyStarted"> }) => [
	makeLineageEventFilter(registry, "ObservationRecorded", {
		tracesTo: { SurveyStarted: [p.survey] },
	}),
])

/** Fresh KV per test — the scheduler reads the store, so state must not leak. */
const makeLayer = () =>
	KVStoreLayer(registry, { kv: makeMemoryListenableKV() })
		.pipe
		// PseudoRandom mirrors React Native: Hermes has no `global.crypto`.
		()

const schedulerTest = (name: string, self: Effect.Effect<void, unknown, EventStore>) =>
	it.effect(name, () => self.pipe(Effect.provide(makeLayer())))

// ============================================================================
// Seeding
// ============================================================================

/**
 * Two surveys, each with one observation, at a caller-chosen age.
 *
 * `occurredAt` is pinned rather than left to the clock because the windows are
 * the thing under test — a test that depended on wall time would be measuring
 * the runner, not the scheduler.
 */
const seed = (ageOfSecond: Duration.Duration) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const now = yield* DateTime.now
		const old = DateTime.subtractDuration(now, ageOfSecond)

		const first = yield* store.append(
			DraftEventChain.create(registry)
				.addWithRef("user", {
					tag: "UserAccountCreated",
					payload: { name: "Alice" },
					backlinks: {},
					occurredAt: old,
				})
				.addWithRef("surveyA", (ctx) => ({
					tag: "SurveyStarted" as const,
					payload: { label: "A" },
					backlinks: { startedBy: ctx.refs.user },
					occurredAt: old,
				}))
				.addWithRef("obsA", (ctx) => ({
					tag: "ObservationRecorded" as const,
					payload: { note: "a1" },
					backlinks: { survey: ctx.refs.surveyA, recordedBy: ctx.refs.user },
					occurredAt: old,
				}))
		)

		const second = yield* store.append(
			DraftEventChain.create(registry)
				.addWithRef("surveyB", () => ({
					tag: "SurveyStarted" as const,
					payload: { label: "B" },
					backlinks: { startedBy: first.namedIds.user },
					occurredAt: now,
				}))
				.addWithRef("obsB", (ctx) => ({
					tag: "ObservationRecorded" as const,
					payload: { note: "b1" },
					backlinks: {
						survey: ctx.refs.surveyB,
						recordedBy: first.namedIds.user,
					},
					occurredAt: now,
				}))
		)

		return { ...first.namedIds, ...second.namedIds }
	})

const idsIn = (chains: ReadonlyArray<{ events: ReadonlyArray<{ id: string }> }>) =>
	new Set(chains.flatMap((c) => c.events.map((e) => String(e.id))))

// ============================================================================

describe("tagsReaching", () => {
	it.effect("finds direct and transitive descendants", () =>
		Effect.sync(() => {
			expect(tagsReaching(registry, "SurveyStarted")).toEqual(["ObservationRecorded"])
			// Transitive: an observation reaches the account through its survey as
			// well as directly. A scope built from this is what lets "everything in
			// this survey" stay correct as new event tags are added.
			expect(new Set(tagsReaching(registry, "UserAccountCreated"))).toEqual(
				new Set(["SurveyStarted", "ObservationRecorded"])
			)
		})
	)

	it.effect("a leaf has no descendants, and nothing reaches itself", () =>
		Effect.sync(() => {
			expect(tagsReaching(registry, "ObservationRecorded")).toEqual([])
		})
	)
})

describe("PushScheduler", () => {
	schedulerTest(
		"falls through to the residual when nothing else is declared",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1")

			const batch = yield* scheduler.nextBatch(10)
			expect(Option.isSome(batch)).toBe(true)
			if (Option.isNone(batch)) return

			expect(batch.value.tier).toBe("residual")
			// Everything pending, both surveys — the residual has no selector.
			expect(idsIn(batch.value.chains).has(String(ids.obsA))).toBe(true)
			expect(idsIn(batch.value.chains).has(String(ids.obsB))).toBe(true)
		})
	)

	schedulerTest(
		"a standing scope outranks the residual",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1")

			yield* scheduler.setStanding([
				{
					descriptor: surveyScope({ survey: ids.surveyB }),
					kind: "activeSurvey",
				},
			])

			const batch = yield* scheduler.nextBatch(10)
			if (Option.isNone(batch)) throw new Error("expected a batch")

			expect(batch.value.tier).toBe("standing")
			const selected = idsIn(batch.value.chains)
			expect(selected.has(String(ids.obsB))).toBe(true)
			// Survey A is not in scope and is not an ancestor of anything in it.
			expect(selected.has(String(ids.obsA))).toBe(false)
			// …but the unsynced ancestors of what IS in scope come along, or the
			// hub answers MissingParentError forever.
			expect(selected.has(String(ids.surveyB))).toBe(true)
			expect(selected.has(String(ids.user))).toBe(true)
		})
	)

	schedulerTest(
		"turning a tier off demotes its scope to the residual rather than dropping it",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1")

			yield* scheduler.setStanding([
				{
					descriptor: surveyScope({ survey: ids.surveyB }),
					kind: "activeSurvey",
				},
			])
			yield* scheduler.updateSettings({ activeSurvey: false })

			const batch = yield* scheduler.nextBatch(10)
			if (Option.isNone(batch)) throw new Error("expected a batch")

			expect(batch.value.tier).toBe("residual")
			expect(idsIn(batch.value.chains).has(String(ids.obsB))).toBe(true)
		})
	)

	schedulerTest(
		"a `since` window keeps a live tier to recent work",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1")

			// Survey A is ten hours old; a fifteen-minute live window must not
			// claim it, so the tier finds nothing and the residual takes over.
			yield* scheduler.setStanding([
				{
					descriptor: surveyScope({ survey: ids.surveyA }),
					kind: "liveLocation",
					window: since(Duration.minutes(15)),
				},
			])

			const batch = yield* scheduler.nextBatch(10)
			if (Option.isNone(batch)) throw new Error("expected a batch")
			expect(batch.value.tier).toBe("residual")
		})
	)

	schedulerTest(
		"the deadline floor survives every setting being off",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1", {
				deadline: Duration.hours(4),
			})

			yield* scheduler.updateSettings({
				activeSurvey: false,
				liveLocation: false,
				backlogInBackground: false,
			})

			const batch = yield* scheduler.nextBatch(10)
			if (Option.isNone(batch)) throw new Error("expected a batch")

			// Ten hours old, past a four-hour floor: it leaves regardless of what
			// the FR turned off. This is the promise the floor exists to make.
			expect(batch.value.tier).toBe("residual")
			expect(idsIn(batch.value.chains).has(String(ids.obsA))).toBe(true)
		})
	)

	schedulerTest(
		"with background sync off, work inside the deadline waits",
		Effect.gen(function* () {
			yield* seed(Duration.minutes(5))
			const scheduler = yield* makeScheduler("device-1", {
				deadline: Duration.hours(4),
			})

			yield* scheduler.updateSettings({
				activeSurvey: false,
				liveLocation: false,
				backlogInBackground: false,
			})

			// Nothing eligible is not the same as nothing pending — the device
			// idles holding work until the window opens.
			expect(Option.isNone(yield* scheduler.nextBatch(10))).toBe(true)
		})
	)

	schedulerTest(
		"a user request preempts a standing scope",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1")

			yield* scheduler.setStanding([
				{
					descriptor: surveyScope({ survey: ids.surveyB }),
					kind: "activeSurvey",
				},
			])
			yield* scheduler.requestSync(surveyScope({ survey: ids.surveyA }))

			const batch = yield* scheduler.nextBatch(10)
			if (Option.isNone(batch)) throw new Error("expected a batch")

			expect(batch.value.tier).toBe("requested")
			expect(idsIn(batch.value.chains).has(String(ids.obsA))).toBe(true)
		})
	)

	schedulerTest(
		"a request retires itself once its scope has nothing pending",
		Effect.gen(function* () {
			const store = yield* EventStore
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1")

			const request = surveyScope({ survey: ids.surveyA })
			yield* scheduler.requestSync(request)
			expect((yield* scheduler.getRequested).length).toBe(1)

			// Drain everything the request would have sent.
			const selected = yield* scheduler.pendingChains(request)
			yield* store.markEventsSynced([...idsIn(selected)])

			const batch = yield* scheduler.nextBatch(10)
			if (Option.isNone(batch)) throw new Error("expected a batch")

			// It stepped aside rather than pinning the top rung on an empty scope.
			expect(batch.value.tier).not.toBe("requested")
			expect((yield* scheduler.getRequested).length).toBe(0)
		})
	)

	schedulerTest(
		"a `between` window selects a fixed span",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1")
			const now = yield* DateTime.now

			// Survey A sits ten hours back. A span covering only the last hour
			// must not claim it, and the residual takes over.
			yield* scheduler.setStanding([
				{
					descriptor: surveyScope({ survey: ids.surveyA }),
					kind: "activeSurvey",
					window: between(DateTime.subtractDuration(now, Duration.hours(1)), now),
				},
			])
			expect(Option.map(yield* scheduler.nextBatch(10), (b) => b.tier)).toEqual(
				Option.some("residual")
			)

			// Widen the span to cover it and the tier claims it back. The span is
			// absolute, unlike `since`, so this is the same window either way the
			// clock moves.
			yield* scheduler.setStanding([
				{
					descriptor: surveyScope({ survey: ids.surveyA }),
					kind: "activeSurvey",
					window: between(DateTime.subtractDuration(now, Duration.hours(12)), now),
				},
			])
			expect(Option.map(yield* scheduler.nextBatch(10), (b) => b.tier)).toEqual(
				Option.some("standing")
			)
		})
	)

	schedulerTest(
		"the batch limit is respected",
		Effect.gen(function* () {
			yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1")

			const batch = yield* scheduler.nextBatch(1)
			if (Option.isNone(batch)) throw new Error("expected a batch")
			expect(batch.value.chains.length).toBe(1)
		})
	)

	schedulerTest(
		"nothing pending yields None",
		Effect.gen(function* () {
			const scheduler = yield* makeScheduler("device-1")
			expect(Option.isNone(yield* scheduler.nextBatch(10))).toBe(true)
		})
	)

	schedulerTest(
		"olderThan measures the oldest event in a chain",
		Effect.gen(function* () {
			const ids = yield* seed(Duration.hours(10))
			const scheduler = yield* makeScheduler("device-1")

			// Survey B's own events are minutes old, but its closure reaches the
			// ten-hour-old user account. The floor is a statement about the oldest
			// thing still in hand, so the chain qualifies.
			yield* scheduler.setStanding([
				{
					descriptor: surveyScope({ survey: ids.surveyB }),
					kind: "activeSurvey",
					window: olderThan(Duration.hours(4)),
				},
			])

			const batch = yield* scheduler.nextBatch(10)
			if (Option.isNone(batch)) throw new Error("expected a batch")
			expect(batch.value.tier).toBe("standing")
		})
	)
})
