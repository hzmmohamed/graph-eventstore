/**
 * Replicator — executes a {@link ReplicationStreamDescriptor} against a remote.
 *
 * The descriptor describes a scope; this interprets it. The split is the point:
 * a descriptor never learns *how* replication happens, so swapping the RPC
 * substrate for a connection-based protocol later replaces only
 * {@link RemoteSource} and leaves every scope definition untouched.
 *
 * ## What "converged" guarantees
 *
 * > Every backlink of every locally-present event in the scope resolves locally.
 *
 * That is stronger than what the imperative call sites it replaces provided.
 * `replicateFromRemote` fetches exactly one event and does not walk ancestors,
 * so hand-written replication sequences guaranteed closure only insofar as
 * whoever wrote them enumerated every ancestor by hand — which, in practice,
 * they did not.
 *
 * Closure is affordable here because `FetchByFilter` already returns each
 * event's `flatIds` — **the transitive ancestor set is already on the wire**.
 * Filling it costs one extra batched round trip on a cold scope and nothing
 * afterwards, since membership is a single indexed lookup per id.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import {
	Chunk,
	Context,
	DateTime,
	Effect,
	HashSet,
	Layer,
	Option,
	Schema as S,
	Stream,
} from "effect"

import { EventIdSchema } from "./EventHash.js"
import { deriveSeedKey, isUnfiltered } from "./ReplicationStream.js"
import { Fetcher, SyncInbox } from "./SyncPorts.js"
import { StreamStateStore } from "./StreamState.js"
import { SyncServer } from "./SyncServer.js"

import type { ReplicationStreamDescriptor, StreamKey, StreamSeed } from "./ReplicationStream.js"
import type { FetchEventResponse } from "./SyncPorts.js"

// ============================================================================
// Errors
// ============================================================================

/**
 * The remote could not be reached, or refused the request.
 *
 * Kept distinct from the two below so consumers can branch on it — this is the
 * one a UI renders as "offline", and the only one a retry is likely to fix.
 */
export class ReplicationUnavailable extends S.TaggedError<ReplicationUnavailable>()(
	"ReplicationUnavailable",
	{
		streamKey: S.String,
		phase: S.Literals(["resolve", "probe", "fetch"]),
		message: S.String,
	}
) {}

/**
 * A fetched event's content did not re-hash to the id we asked for.
 *
 * This is the network trust boundary failing, not a transient fault: the remote
 * is serving something other than what it claims. Never retried.
 */
export class ReplicationIntegrityError extends S.TaggedError<ReplicationIntegrityError>()(
	"ReplicationIntegrityError",
	{
		streamKey: S.String,
		eventId: S.String,
		message: S.String,
	}
) {}

/**
 * The remote refused us — no valid token.
 *
 * Deliberately NOT a flavour of {@link ReplicationUnavailable}, because the two
 * demand opposite responses. Unreachable is a state you wait out, and a scope
 * that converged before can keep serving its local closure meanwhile. Denied is
 * a state you *act* on: waiting never fixes it, and a device that degrades to
 * "working offline" here will sit there indefinitely while its session is dead.
 * So this must never take the degraded path.
 */
export class ReplicationDenied extends S.TaggedError<ReplicationDenied>()("ReplicationDenied", {
	streamKey: S.String,
	phase: S.Literals(["resolve", "probe", "fetch"]),
}) {}

/** The local store rejected a write. */
export class ReplicationStorageError extends S.TaggedError<ReplicationStorageError>()(
	"ReplicationStorageError",
	{
		streamKey: S.String,
		message: S.String,
	}
) {}

/**
 * The scope cannot be executed on this substrate.
 *
 * Today's only case: a *pull* of an unfiltered scope. "Everything your gate will
 * give me" needs a wildcard the RPC surface does not offer — `FetchByFilter`
 * requires at least one filter. Unfiltered descriptors are still legal; they are
 * how the residual *push* stream is expressed.
 */
export class ReplicationUnsupported extends S.TaggedError<ReplicationUnsupported>()(
	"ReplicationUnsupported",
	{
		streamKey: S.String,
		message: S.String,
	}
) {}

export type ReplicationError =
	| ReplicationUnavailable
	| ReplicationDenied
	| ReplicationIntegrityError
	| ReplicationStorageError
	| ReplicationUnsupported

// ============================================================================
// RemoteSource — the transport port
// ============================================================================

export interface FetchByFilterResult {
	readonly events: ReadonlyArray<FetchEventResponse>
	/**
	 * What this result set collectively descends from, minus the set itself.
	 *
	 * Deduplicated once for the whole page rather than repeated on every event.
	 * The receiver diffs it against local membership to learn what it must fetch
	 * before it can insert anything — which is the only reason the closure needs
	 * to cross the wire at all.
	 */
	readonly ancestorIds: ReadonlyArray<string>
	readonly totalCount: number
	readonly nextCursor?: string | undefined
}

/**
 * Everything the Replicator needs from a remote store, and nothing else.
 *
 * This absorbs the old `Fetcher` tag (`fetchEvent`) and adds the filter query
 * the scope language needs. It is the **seam**: today an RPC client implements
 * it; a connection-based implementation would implement the same two methods
 * over a duplex socket, and no descriptor or scope definition would change.
 */
export interface RemoteSourceService {
	readonly fetchEvent: (eventId: string) => Effect.Effect<FetchEventResponse, unknown>

	readonly fetchByFilter: (
		seeds: ReadonlyArray<StreamSeed>,
		limit: number,
		cursor?: string
	) => Effect.Effect<FetchByFilterResult, unknown>
}

export class RemoteSource extends Context.Service<RemoteSource, RemoteSourceService>()(
	"@graph-eventstore/RemoteSource"
) {}

/**
 * A `RemoteSource` backed by a {@link SyncServer} in the same process.
 *
 * `SyncServerService` already exposes exactly these two operations, so this is
 * an adapter rather than an implementation. It serves two purposes:
 *
 * - **the deterministic test harness** — two in-memory stores replicating with
 *   no sockets, no server, and no RPC, which is what makes the closure property
 *   testable as a property;
 * - **the in-process seam** — the shape a device↔device or embedded-hub
 *   implementation slots into, unchanged.
 *
 * The over-the-wire implementation lives in the app that owns the transport.
 */
export const RemoteSourceFromSyncServer: Layer.Layer<RemoteSource, never, SyncServer> =
	Layer.effect(
		RemoteSource,
		Effect.gen(function* () {
			const server = yield* SyncServer
			return {
				fetchEvent: (eventId) => server.fetchEvent({ eventId: EventIdSchema.make(eventId) }),
				fetchByFilter: (seeds, limit, cursor) =>
					server.fetchByFilter({ filters: seeds, limit, cursor }),
			} satisfies RemoteSourceService
		})
	)

// ============================================================================
// Results
// ============================================================================

/** Per-seed remote cardinality, keyed by the seed's content address. */
export type RemoteCounts = Readonly<Record<string, number>>

/**
 * What a run *would* transfer, computed without writing anything.
 *
 * `ancestorIds` is the scope's full ancestor closure, not the missing subset —
 * membership is resolved during the run itself, fused with the fetch, so that
 * a dry run costs no local queries.
 */
export interface ReplicationPlan {
	readonly streamKey: StreamKey
	readonly seedEvents: ReadonlyArray<FetchEventResponse>
	readonly ancestorIds: ReadonlyArray<string>
	readonly remoteCounts: RemoteCounts
}

export interface RunStats {
	readonly streamKey: StreamKey
	readonly seedsSeen: number
	readonly ancestorsSeen: number
	/** Events actually transferred — the rest were already local. */
	readonly fetched: number
	readonly alreadyLocal: number
	readonly durationMs: number
	/** Feeds the watermark, which is what makes {@link probe} sound. */
	readonly remoteCounts: RemoteCounts
	readonly convergedAt: DateTime.Utc
}

// ============================================================================
// Internals
// ============================================================================

/** `FetchByFilter`'s limit is clamped to 1..100 server-side. */
const PAGE_SIZE = 100

/**
 * Classify a transport failure.
 *
 * `SyncAuthDenied` is the ONE case that must not read as "offline" — see
 * {@link ReplicationDenied}. Everything else is genuinely indistinguishable
 * from an unreachable server from here, and is treated as such.
 */
const transportFailure =
	(streamKey: StreamKey, phase: "resolve" | "probe" | "fetch") =>
	(cause: unknown): ReplicationUnavailable | ReplicationDenied =>
		typeof cause === "object" &&
		cause !== null &&
		"_tag" in cause &&
		cause._tag === "SyncAuthDenied"
			? new ReplicationDenied({ streamKey, phase })
			: new ReplicationUnavailable({
					streamKey,
					phase,
					message: String(cause),
				})

/**
 * Drain one seed to exhaustion, following `nextCursor`.
 *
 * This is why the scope language does not leak the server's page cap: callers
 * that asked for more than 100 previously got silently truncated, because the
 * limit is `Schema.clamp(1, 100)` rather than a validation failure.
 */
const drainSeed = (
	streamKey: StreamKey,
	source: RemoteSourceService,
	seed: StreamSeed
): Effect.Effect<FetchByFilterResult, ReplicationUnavailable | ReplicationDenied> =>
	Stream.paginate(Option.none<string>(), (cursor: Option.Option<string>) =>
		source.fetchByFilter([seed], PAGE_SIZE, Option.getOrUndefined(cursor)).pipe(
			Effect.mapError(transportFailure(streamKey, "resolve")),
			Effect.map(
				(page) =>
					[
						[page],
						page.nextCursor === undefined
							? Option.none<Option.Option<string>>()
							: Option.some(Option.some(page.nextCursor)),
					] as const
			)
		)
	).pipe(
		Stream.runCollect,
		Effect.map((pages) => {
			const all = pages
			return {
				events: all.flatMap((p) => p.events),
				// Union across pages. Each page reports the closure of its own rows,
				// so a scope spanning several pages needs them merged before the
				// diff — a per-page closure would only ever be missing ancestors,
				// never wrong, which is the failure mode that shows up later as a
				// backlink resolving to nothing.
				ancestorIds: [...new Set(all.flatMap((p) => p.ancestorIds))],
				// Every page reports the same total; an empty seed reports zero.
				totalCount: all[0]?.totalCount ?? 0,
				nextCursor: undefined,
			} satisfies FetchByFilterResult
		})
	)

// ============================================================================
// Replicator
// ============================================================================

export interface ReplicatorService {
	/**
	 * Has the remote grown since the counts recorded at last convergence?
	 *
	 * Compares remote to **remote**, never remote to local. The device authors
	 * its own events matching the same seeds, so local and remote cardinalities
	 * drift in both directions and their equality means nothing. Append-only
	 * monotonicity makes "the remote total is unchanged ⟹ nothing new" hold
	 * exactly, which is what buys a ~300-byte liveness check.
	 *
	 * No recorded counts (cold start) ⟹ stale ⟹ full resolve. Correct fallback,
	 * no special case.
	 */
	readonly probe: (
		descriptor: ReplicationStreamDescriptor,
		since: RemoteCounts | undefined
	) => Effect.Effect<boolean, ReplicationError>

	/** What a run would transfer. Writes nothing. */
	readonly resolve: (
		descriptor: ReplicationStreamDescriptor
	) => Effect.Effect<ReplicationPlan, ReplicationError>

	/**
	 * Converge the scope: seeds plus their full ancestor closure.
	 *
	 * Page by page: each page's closure and events are inserted before the next
	 * page is fetched, and — when a {@link StreamStateStore} is in context — the
	 * seed's cursor is recorded after each one. A run resumes every seed from
	 * its cursor, so an interrupted run keeps what it moved and a converged
	 * seed re-reads only its last page plus what is new.
	 *
	 * `fromStart` ignores the cursors and pages every seed from the beginning:
	 * the escape hatch for a remote whose visibility widened behind a cursor
	 * (sync design §8 Stage 2; Stage 3's visibility epoch replaces it).
	 */
	readonly run: (
		descriptor: ReplicationStreamDescriptor,
		options?: { readonly fromStart?: boolean }
	) => Effect.Effect<RunStats, ReplicationError>
}

export class Replicator extends Context.Service<Replicator, ReplicatorService>()(
	"@graph-eventstore/Replicator"
) {}

export const makeReplicator = Effect.gen(function* () {
	const inbox = yield* SyncInbox
	const source = yield* RemoteSource

	/**
	 * `replicateFromRemote` already does local-membership-then-fetch-then-verify
	 * in one call, so we hand it our own port rather than requiring a separate
	 * `Fetcher` layer. Membership is fused with the fetch: no id is looked up
	 * twice, and a dry run costs no local queries at all.
	 */
	/**
	 * A failed fetch is classified exactly like a failed lookup — unreachable or
	 * denied, phase "fetch" — instead of being cast away.
	 *
	 * This used to type the port's failure as `never`. A transport failure then
	 * surfaced as whatever `replicateFromRemote` made of it: its remote-error
	 * wrapper turns fetch failures into `PersistedStorageError`, so a network
	 * drop between the lookup and the fetch read as a local STORAGE fault — a
	 * defect, not "the server went away", and never retried.
	 *
	 * The classified errors carry tags `replicateFromRemote` does not catch, so
	 * they pass through it untouched; the widened type says so honestly.
	 */
	const withFetcher = <A, E, R>(streamKey: StreamKey, effect: Effect.Effect<A, E, R | Fetcher>) =>
		effect.pipe(
			Effect.provideService(Fetcher, {
				fetchEvent: (eventId: string) =>
					source.fetchEvent(eventId).pipe(Effect.mapError(transportFailure(streamKey, "fetch"))),
			} as unknown as Context.Service.Shape<typeof Fetcher>)
		) as Effect.Effect<A, E | ReplicationUnavailable | ReplicationDenied, Exclude<R, Fetcher>>

	const replicateOne = (streamKey: StreamKey, eventId: string) =>
		withFetcher(streamKey, inbox.replicateFromRemote(eventId)).pipe(
			Effect.catchTags({
				ContentAddressMismatch: (e) =>
					Effect.fail(
						new ReplicationIntegrityError({
							streamKey,
							eventId,
							message: `content address mismatch: computed ${e.computed}`,
						})
					),
				// A remote served an event that breaks the canonical-form rules
				// (`docs/spec/event-id.md` §6): the remote's data, not this disk.
				PayloadNotCanonical: (e) =>
					Effect.fail(
						new ReplicationIntegrityError({
							streamKey,
							eventId,
							message: `payload not canonical: ${e.reason} at ${e.path}`,
						})
					),
				// A remote served an event of a tag this build does not know.
				UnregisteredEventTag: (e) =>
					Effect.fail(
						new ReplicationIntegrityError({
							streamKey,
							eventId,
							message: `unregistered tag ${e.tag}`,
						})
					),
				// Integrity, not storage. The store refuses to insert an event whose
				// parents are absent, so reaching this means the closure step missed
				// an ancestor — a defect in this module, not a failing disk, and
				// classifying it as storage would have it read as a transient blip
				// worth retrying forever.
				MissingCausalParent: (e) =>
					Effect.fail(
						new ReplicationIntegrityError({
							streamKey,
							eventId,
							message: `closure incomplete: parent ${e.id} is not local`,
						})
					),
				// A remote served a real event whose backlink names the wrong tag
				// (2026-11-08 incident class) — the remote's data is wrong, not
				// this device's disk, so integrity rather than storage.
				InvalidBacklinkTag: (e) =>
					Effect.fail(
						new ReplicationIntegrityError({
							streamKey,
							eventId,
							message: `backlink "${e.backlinkKey}" on ${e.eventTag} names ${e.targetId}, tagged ${e.actualTag}, not one of [${e.expectedTags.join(", ")}]`,
						})
					),
				PersistedStorageError: (e) =>
					Effect.fail(
						new ReplicationStorageError({
							streamKey,
							message: e.message ?? String(e),
						})
					),
			})
		)

	const resolve = (
		descriptor: ReplicationStreamDescriptor
	): Effect.Effect<ReplicationPlan, ReplicationError> =>
		Effect.gen(function* () {
			if (isUnfiltered(descriptor)) {
				return yield* Effect.fail(
					new ReplicationUnsupported({
						streamKey: descriptor.key,
						message:
							"unfiltered pull is not supported on the RPC substrate — FetchByFilter requires at least one filter",
					})
				)
			}

			const results = yield* Effect.forEach(
				descriptor.seeds,
				(seed) => drainSeed(descriptor.key, source, seed),
				{ concurrency: 3 }
			)

			// Seeds may overlap (a scope can name the same event twice), so dedup
			// before anything downstream counts or fetches.
			const seedEvents = [
				...new Map(results.flatMap((r) => r.events).map((e) => [e.id as string, e])).values(),
			]
			const seedIds = HashSet.fromIterable(seedEvents.map((e) => e.id as string))

			// The closure arrives once per page rather than once per event: the
			// remote answers "what does this result set descend from" as a property
			// of the answer, deduplicated. Subtract the seeds themselves, since
			// they are replicated in their own pass.
			const ancestorIds = [
				...HashSet.difference(
					HashSet.fromIterable(results.flatMap((r) => r.ancestorIds.map((id) => id as string))),
					seedIds
				),
			]

			const remoteCounts = Object.fromEntries(
				descriptor.seeds.map((seed, i) => [deriveSeedKey(seed), results[i]?.totalCount ?? 0])
			)

			return {
				streamKey: descriptor.key,
				seedEvents,
				ancestorIds,
				remoteCounts,
			} satisfies ReplicationPlan
		})

	/**
	 * Where each seed's pull resumes. Optional: without a state store (tests,
	 * in-process harnesses) every run pages from the beginning, as it always did.
	 */
	const cursors = yield* Effect.serviceOption(StreamStateStore)

	interface SeedRun {
		readonly seedsSeen: number
		readonly ancestorsSeen: number
		readonly fetched: number
		readonly alreadyLocal: number
		readonly remoteCount: number
	}

	/**
	 * Drain one seed from its cursor, inserting as it goes.
	 *
	 * Each page is self-sufficient — `replicateFromRemote` walks an event's own
	 * ancestors before inserting it — so a page's rows can go in before the next
	 * page is asked for, and the cursor after them is a sound resume point: every
	 * match below it is local, closure included. `done` skips ids this run has
	 * already handled for another seed or page (shared ancestors), a pure saving
	 * since inserts are idempotent.
	 */
	const runSeed = (
		descriptor: ReplicationStreamDescriptor,
		seed: StreamSeed,
		fromStart: boolean,
		done: Set<string>
	): Effect.Effect<SeedRun, ReplicationError> =>
		Effect.gen(function* () {
			const seedKey = deriveSeedKey(seed)
			const resumeFrom = fromStart
				? Option.none<string>()
				: Option.isSome(cursors)
					? yield* cursors.value.readCursor(seedKey)
					: Option.none<string>()

			const replicateNew = (ids: ReadonlyArray<string>) =>
				Effect.forEach(
					ids.filter((id) => !done.has(id)),
					(id) => {
						done.add(id)
						return replicateOne(descriptor.key, id)
					},
					{ concurrency: 5 }
				)

			const pages = yield* Stream.paginate(resumeFrom, (cursor: Option.Option<string>) =>
				source.fetchByFilter([seed], PAGE_SIZE, Option.getOrUndefined(cursor)).pipe(
					Effect.mapError(transportFailure(descriptor.key, "resolve")),
					Effect.flatMap((page) =>
						Effect.gen(function* () {
							const pageIds = new Set(page.events.map((e) => e.id as string))
							const ancestors = yield* replicateNew(
								page.ancestorIds.map((id) => id as string).filter((id) => !pageIds.has(id))
							)
							const events = yield* replicateNew([...pageIds])
							// Only a full page moves the cursor: the last page's end is
							// where the next run picks up what is new.
							if (page.nextCursor !== undefined && Option.isSome(cursors)) {
								yield* cursors.value.writeCursor(seedKey, page.nextCursor)
							}
							const all = [...ancestors, ...events]
							const fetched = all.filter((r) => r._tag === "Fetched").length
							return [
								[
									{
										seedsSeen: page.events.length,
										ancestorsSeen: ancestors.length,
										fetched,
										alreadyLocal: all.length - fetched,
										totalCount: page.totalCount,
									},
								],
								page.nextCursor === undefined
									? Option.none<Option.Option<string>>()
									: Option.some(Option.some(page.nextCursor)),
							] as const
						})
					)
				)
			).pipe(Stream.runCollect)

			// The watermark needs the seed's whole remote count. A page fetched
			// from a cursor counts only what lies beyond it, so a resumed seed
			// asks once more without one — the probe's own one-row request.
			const remoteCount = Option.isNone(resumeFrom)
				? (pages[0]?.totalCount ?? 0)
				: yield* source.fetchByFilter([seed], 1).pipe(
						Effect.mapError(transportFailure(descriptor.key, "probe")),
						Effect.map((page) => page.totalCount)
					)

			const sum = (field: "seedsSeen" | "ancestorsSeen" | "fetched" | "alreadyLocal") =>
				pages.reduce((total, page) => total + page[field], 0)

			return {
				seedsSeen: sum("seedsSeen"),
				ancestorsSeen: sum("ancestorsSeen"),
				fetched: sum("fetched"),
				alreadyLocal: sum("alreadyLocal"),
				remoteCount,
			} satisfies SeedRun
		})

	const run = (
		descriptor: ReplicationStreamDescriptor,
		options?: { readonly fromStart?: boolean }
	): Effect.Effect<RunStats, ReplicationError> =>
		Effect.gen(function* () {
			if (isUnfiltered(descriptor)) {
				return yield* Effect.fail(
					new ReplicationUnsupported({
						streamKey: descriptor.key,
						message:
							"unfiltered pull is not supported on the RPC substrate — FetchByFilter requires at least one filter",
					})
				)
			}

			const startedAt = yield* DateTime.now
			const done = new Set<string>()
			const seeds = yield* Effect.forEach(
				descriptor.seeds,
				(seed) => runSeed(descriptor, seed, options?.fromStart === true, done),
				{ concurrency: 3 }
			)

			const convergedAt = yield* DateTime.now
			const total = (field: "seedsSeen" | "ancestorsSeen" | "fetched" | "alreadyLocal") =>
				seeds.reduce((sum, seed) => sum + seed[field], 0)

			const stats: RunStats = {
				streamKey: descriptor.key,
				seedsSeen: total("seedsSeen"),
				ancestorsSeen: total("ancestorsSeen"),
				fetched: total("fetched"),
				alreadyLocal: total("alreadyLocal"),
				durationMs: DateTime.toEpochMillis(convergedAt) - DateTime.toEpochMillis(startedAt),
				remoteCounts: Object.fromEntries(
					descriptor.seeds.map((seed, i) => [deriveSeedKey(seed), seeds[i]?.remoteCount ?? 0])
				),
				convergedAt,
			}

			yield* Effect.logDebug(
				`[Replicator] ${descriptor.toString()} converged — ` +
					`${stats.fetched} fetched, ${stats.alreadyLocal} already local, ${stats.durationMs}ms`
			)

			return stats
		}).pipe(
			Effect.withSpan("replicator.run", {
				attributes: {
					"stream.name": descriptor.name,
					"stream.key": descriptor.key,
				},
			}),
			// A run cut short — the atom runtime it lives under rebuilt, the app
			// backgrounded, the live tick's scope tore down — keeps every page it
			// inserted, and with a state store the next run resumes each seed from
			// its cursor. The watermark still advances only on a completed run, so
			// an interrupted scope keeps reporting itself unconverged until then.
			Effect.onInterrupt(() =>
				Effect.logWarning(
					`[Replicator] ${descriptor.toString()} run interrupted before converging — ` +
						(Option.isSome(cursors)
							? "pages inserted so far are kept, and the next run resumes each seed from its cursor"
							: "no state store in context, so the next run restarts this scope's pagination from the beginning")
				)
			)
		)

	const probe = (
		descriptor: ReplicationStreamDescriptor,
		since: RemoteCounts | undefined
	): Effect.Effect<boolean, ReplicationError> =>
		since === undefined
			? Effect.succeed(true)
			: Effect.forEach(
					descriptor.seeds,
					(seed) =>
						source.fetchByFilter([seed], 1).pipe(
							Effect.mapError(transportFailure(descriptor.key, "probe")),
							Effect.map((page) => page.totalCount !== (since[deriveSeedKey(seed)] ?? -1))
						),
					{ concurrency: 3 }
				).pipe(Effect.map((grew) => grew.includes(true)))

	return { probe, resolve, run } satisfies ReplicatorService
})
