import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore } from "../../EventStore.js"
import { makeLineageEventFilter } from "../../LineageEventFilter.js"

import type { EventIdBrand } from "../../GraphNode.js"
import type { ConformanceStore } from "./store.js"

/**
 * Advisory (unpinned) reads, the same in every store that checks conflicts
 * (chained lineage filters §3e1): a read `captureContext` is told is advisory
 * is read inside the snapshot, and an event it matches landing after the
 * snapshot doesn't fail the append; a pinned read still does. Whether a read
 * is advisory is the command's declaration, never the filter's.
 */
export const advisoryRegistry = new EventRegistry()
	.add("Account", { domain: "Test", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("Report", {
		domain: "Test",
		payload: S.Struct({ level: S.Number }),
		backlinks: { account: "Account" },
	})
	.add("Work", {
		domain: "Test",
		payload: S.Struct({ name: S.String }),
		backlinks: { assignee: "Account" },
	})

type Reg = typeof advisoryRegistry

const REASON = { reason: "test: an app version a command cannot hold" }

export const describeAdvisoryReadContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: advisory reads`, () => {
		const seed = Effect.gen(function* () {
			const store = yield* EventStore
			const { namedIds } = yield* store.append(
				DraftEventChain.create(advisoryRegistry)
					.add("account", { tag: "Account", payload: { name: "fr" }, backlinks: {} })
					.add("report", (ctx) => ({
						tag: "Report",
						payload: { level: 2 },
						backlinks: { account: ctx.refs.account },
					}))
			)
			return namedIds.account
		})

		const reportAfter = (account: EventIdBrand<"Account">, level: number) =>
			Effect.gen(function* () {
				const store = yield* EventStore
				yield* store.append(
					DraftEventChain.create(advisoryRegistry).add({
						tag: "Report",
						payload: { level },
						backlinks: { account },
					})
				)
			})

		const reportFilter = (account: EventIdBrand<"Account">) =>
			makeLineageEventFilter(advisoryRegistry, "Report", { tracesTo: { Account: [account] } })

		const work = (account: EventIdBrand<"Account">, name: string) =>
			DraftEventChain.create(advisoryRegistry).add({
				tag: "Work",
				payload: { name },
				backlinks: { assignee: account },
			})

		it.effect("an advisory read sees the snapshot and doesn't conflict with a later match", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const account = yield* seed
				const filters = { reports: reportFilter(account) }
				const context = yield* store.captureContext<Reg, typeof filters>(filters, {
					advisory: { reports: REASON },
				})
				expect(context.advisory).toEqual({ reports: REASON })
				// Read inside the snapshot: the seeded report only.
				const seen = yield* Stream.runCollect(context.streams.reports)
				expect(Array.from(seen).map((r) => (r.payload as { level: number }).level)).toEqual([2])

				yield* reportAfter(account, 1)

				// The report landed after the snapshot: an advisory read doesn't pin it.
				const result = yield* store
					.append(work(account, "dispatch"), { validatedAgainst: context })
					.pipe(Effect.result)
				expect(result._tag).toBe("Success")
			}).pipe(Effect.provide(subject.layer(advisoryRegistry)))
		)

		it.effect("a pinned read of the same filter still conflicts", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const account = yield* seed
				const filters = { reports: reportFilter(account) }
				const context = yield* store.captureContext<Reg, typeof filters>(filters)
				yield* reportAfter(account, 1)
				const result = yield* store
					.append(work(account, "dispatch"), { validatedAgainst: context })
					.pipe(Effect.result)
				expect(result._tag).toBe("Failure")
				if (result._tag === "Failure") expect(result.failure._tag).toBe("OptimisticLockError")
			}).pipe(Effect.provide(subject.layer(advisoryRegistry)))
		)

		it.effect("pinned and advisory together: only the pinned filter conflicts", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const account = yield* seed
				const filters = {
					reports: reportFilter(account),
					works: makeLineageEventFilter(advisoryRegistry, "Work", {
						tracesTo: { Account: [account] },
					}),
				}
				// A new report only: the pinned works filter matches nothing new.
				const first = yield* store.captureContext<Reg, typeof filters>(filters, {
					advisory: { reports: REASON },
				})
				yield* reportAfter(account, 3)
				expect(
					(yield* store
						.append(work(account, "first"), { validatedAgainst: first })
						.pipe(Effect.result))._tag
				).toBe("Success")

				// A new work after the snapshot: the pinned filter conflicts.
				const second = yield* store.captureContext<Reg, typeof filters>(filters, {
					advisory: { reports: REASON },
				})
				yield* store.append(work(account, "concurrent"))
				const result = yield* store
					.append(work(account, "stale"), { validatedAgainst: second })
					.pipe(Effect.result)
				expect(result._tag).toBe("Failure")
				if (result._tag === "Failure") expect(result.failure._tag).toBe("OptimisticLockError")
			}).pipe(Effect.provide(subject.layer(advisoryRegistry)))
		)
	})
