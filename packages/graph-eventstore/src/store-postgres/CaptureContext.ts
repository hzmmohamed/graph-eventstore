/**
 * The Postgres store's `captureContext`: every filter read at one sequence
 * number, filters that differ only in their ids read in one statement.
 */
import { DateTime, Duration, Effect, Option, Stream } from "effect"
import * as Arr from "effect/Array"
import { ownPositions, seqPositionFor, sequencePosition } from "../Position.js"
import type { Position } from "../Position.js"
import { PersistedStorageError } from "../StoreErrors.js"
import { type FilterExpr } from "../LineageEventFilter.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { CaptureOptions, ReadContext } from "../ReadContext.js"
import type { StoredEvent } from "../Event.js"
import { decodeEntry, decodeOrReport } from "./Decode.js"
import type { PgStoreConfig } from "./Config.js"
import { MIGRATION_CONCURRENCY, type Backlinks } from "./Backlinks.js"
import type { Reads } from "./Read.js"
import { storageError } from "./SqlErrors.js"
import type { PostgresFilterCompiler } from "./FilterSql.js"

export const makeCaptureContext = <Reg extends SealedEventRegistry>(
	config: PgStoreConfig<Reg>,
	deps: {
		readonly instanceId: string
		readonly eventPosition: (seq: number) => Position
		readonly compileFilter: PostgresFilterCompiler["compileFilter"]
		readonly migrator: Backlinks<Reg>["migrator"]
		readonly latestSequenceNumber: Reads<Reg>["latestSequenceNumber"]
		readonly queryDecoded: Reads<Reg>["queryDecoded"]
	}
) => {
	const { eventRegistry, sql, table } = config
	const { instanceId, eventPosition, compileFilter, migrator, latestSequenceNumber, queryDecoded } = deps

	return {
		captureContext<const F extends Record<string, FilterExpr<Reg>>>(
			filters: F,
			options?: CaptureOptions<F>
		): Effect.Effect<ReadContext<Reg, F>, PersistedStorageError, never> {
			return Effect.gen({ self: this }, function* () {
				const startTime = yield* DateTime.now
				const filterKeys = Object.keys(filters)

				yield* Effect.logDebug("Capturing context", {
					filterCount: filterKeys.length,
					filterKeys: filterKeys.join(","),
				})

				yield* Effect.annotateCurrentSpan({
					"eventstore.operation": "captureContext",
					"context.filter_count": filterKeys.length,
					"context.filter_keys": filterKeys.join(","),
				})

				// 1. Get the consistency fence
				const maxSeq = yield* latestSequenceNumber

				yield* Effect.logDebug("Captured sequence number", {
					sequenceNumber: maxSeq,
				})

				yield* Effect.annotateCurrentSpan({
					"context.at_sequence": maxSeq,
				})

				// 2. Filters that share a tag, payload predicate and occurredAt
				// window — differing only in `tracesTo`/`ids` — are
				// read with ONE SQL statement (an OR of each member's own
				// condition) instead of one per filter. A narrowed scope (one
				// exact filter per named direction or route, chained lineage
				// filters §3, 2026-11-09) would otherwise cost one round trip
				// per filter, each a Lambda→RDS trip in production (coordinator's
				// review of §3, 2026-11-09, "batch filters sharing a tag"). A
				// solo filter in its own group is read exactly as before — zero
				// behaviour change for the common (unbatched) case. Semantics
				// stay exact and per-filter: the combined condition is `cond_1 OR
				// … OR cond_N`, each `cond_i` the SAME condition `compileFilter`
				// builds for that member unbatched, so the fetched rows are the
				// union, never a pooled intersection. Each row carries the value of
				// every `cond_i` (`batch_members`), so it is attributed to exactly
				// the members whose own read would select it. The batch's one
				// query runs at most once: the first
				// member stream consumed triggers it (`Effect.cached`), and every
				// other member — and a re-run of the same member — reuses the
				// result, consistent with every other context stream being lazy
				// and re-runnable (bounded by `atSequence`, so a re-run returns
				// what it already returned).
				// A combinator expression is read on its own (its key alone).
				const batchKeyOf = (key: string, f: FilterExpr<Reg>) =>
					f._tag !== "LineageEventFilter" ? JSON.stringify(["expression", key]) :
					JSON.stringify([
						f.eventTag,
						f.payloadPredicate,
						f.occurredAt?.from === undefined ? null : DateTime.formatIso(f.occurredAt.from),
						f.occurredAt?.to === undefined ? null : DateTime.formatIso(f.occurredAt.to),
					])

				const groups = new Map<string, Array<readonly [string, FilterExpr<Reg>]>>()
				for (const entry of Object.entries(filters) as ReadonlyArray<
					readonly [string, FilterExpr<Reg>]
				>) {
					const batchKey = batchKeyOf(entry[0], entry[1])
					const bucket = groups.get(batchKey)
					if (bucket === undefined) groups.set(batchKey, [entry])
					else bucket.push(entry)
				}

				/** A batch's rows, decoded exactly as `queryDecoded` decodes them
				 * (an undecodable row dies, as captureContext's unbatched reads
				 * already do — it passes no `onUndecodable`). */
				const decodeBatchRows = (
					rows: ReadonlyArray<unknown>
				): Effect.Effect<
					ReadonlyArray<StoredEvent<Reg, keyof Reg["events"] & string>>,
					PersistedStorageError
				> =>
					Effect.forEach(rows, (row) =>
						decodeEntry(row).pipe(
							Effect.mapError(storageError),
							Effect.flatMap((e) => decodeOrReport(eventRegistry, e, eventPosition, undefined)),
							Effect.flatMap(
								Option.match({
									onNone: () =>
										Effect.succeed(
											Option.none<StoredEvent<Reg, keyof Reg["events"] & string>>()
										),
									onSome: (node) => Effect.map(migrator.apply(node), Option.some),
								})
							)
						),
						// Order kept; the side-table reads of the rows in flight are batched.
						{ concurrency: MIGRATION_CONCURRENCY }
					).pipe(Effect.map(Arr.getSomes))

				const streamEntries: Array<
					readonly [string, Stream.Stream<unknown, PersistedStorageError>]
				> = []
				for (const members of groups.values()) {
					if (members.length === 1) {
						const [key, filter] = members[0]!
						streamEntries.push([key, yield* ownPositions(queryDecoded(filter, { upTo: sequencePosition(maxSeq) }))])
						continue
					}
					// Each member's own compiled condition, evaluated per row by
					// Postgres: the row's membership, exactly as each member's
					// unbatched read would select it.
					const conditions = members.map(([, f]) =>
						compileFilter(f as FilterExpr<SealedEventRegistry, string>, { to: maxSeq })
					)
					const memberFlags = conditions
						.slice(1)
						.reduce((acc, cond) => sql`${acc}, ${cond}`, conditions[0]!)
					const cachedRows = yield* Effect.cached(
						sql<{ readonly id: string; readonly batch_members: ReadonlyArray<boolean> }>`
									SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at, rev,
										ARRAY[${memberFlags}] AS batch_members
									FROM ${sql(table)}
									WHERE ${conditions.slice(1).reduce((acc, cond) => sql`${acc} OR ${cond}`, conditions[0]!)}
									ORDER BY sequence_number ASC
								`.withoutTransform.pipe(
							Effect.mapError(storageError),
							Effect.flatMap((rows) =>
								Effect.map(decodeBatchRows(rows), (nodes) => {
									const byId = new Map(rows.map((r) => [r.id, r.batch_members]))
									return nodes.map((node) => [node, byId.get(node.id) ?? []] as const)
								})
							)
						)
					)
					members.forEach(([key], index) => {
						streamEntries.push([
							key,
							Stream.unwrap(
								Effect.map(cachedRows, (rows) =>
									Stream.fromIterable(
										rows.flatMap(([node, flags]) => (flags[index] === true ? [node] : []))
									)
								)
							),
						])
					})
				}
				const streams = Object.fromEntries(streamEntries)

				const durationMs = Duration.toMillis(DateTime.distance(startTime, yield* DateTime.now))

				yield* Effect.annotateCurrentSpan({
					"context.duration_ms": durationMs,
					"context.stream_count": Object.keys(streams).length,
				})

				yield* Effect.logDebug("Context captured successfully", {
					atSequence: maxSeq,
					filterCount: filterKeys.length,
					durationMs,
				})

				return {
					// TS limitation: `Object.entries`/`Object.fromEntries` drop the
					// record's keys, so the per-key stream types are restated.
					streams: streams as ReadContext<Reg, F>["streams"],
					at: seqPositionFor(instanceId)(maxSeq),
					filters,
					...(options?.advisory === undefined ? {} : { advisory: options.advisory }),
				}
			}).pipe(
				Effect.withSpan("graph_eventstore.captureContext", {
					attributes: {
						"eventstore.table": table,
					},
				}),
				Effect.tapError((e) =>
					Effect.all([
						Effect.logError("Failed to capture context", { error: String(e) }),
						Effect.annotateCurrentSpan({
							"context.error": String(e),
							"context.success": false,
						}),
					])
				),
				Effect.mapError((e: unknown) =>
					e instanceof PersistedStorageError
						? e
						: new PersistedStorageError({ message: `captureContext failed: ${String(e)}`, cause: e })
				)
			)
		},
	}
}
