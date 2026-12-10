import {
	Clock,
	Filter,
	DateTime,
	Effect,
	Result,
	Layer,
	Option,
	SchemaIssue,
	PubSub,
	Schema,
	Stream,
} from "effect"

import { ChainExecutionError, isInputSlot, isNodeRef } from "./DraftEventChain.js"
import { hashEvent, toWireBacklinks, toWireEventId } from "./EventHash.js"
import { makeBacklinkMigrator } from "./BacklinkMigration.js"
import {
	backlinkPathEntry,
	enforceBacklinkTags,
	enforceCommutativity,
	presentBacklinks,
} from "./Commutativity.js"
import { backlinkTagMismatch, ensureEmittable } from "./EventRegistry.js"
import { decodeCursor, encodeCursor } from "./Cursor.js"
import { filterMatcher } from "./FilterMatch.js"
import {
	ContentAddressMismatch,
	EventNotFoundError,
	EventStore,
	EventStoreReader,
	EventStoreWriter,
	InvalidBacklinkTag,
	MissingCausalParent,
	PersistedStorageError,
	StoredPayloadUndecodable,
	projectLayer,
} from "./GraphEventStoreClient.js"
import { makeUuid7s } from "./Uuid7.js"
import {
	buildEncodedEventNode,
	buildLiveEventNode as buildLiveEventNodeShared,
} from "./LiveEventNodeBuilder.js"
import { ListenableKeyValueStore } from "./ListenableKeyValueStore.js"
import { ListenableKVLayerFrom } from "./ListenableKeyValueStoreMemory.js"
import { Fetcher } from "./SyncClient.js"
import { takeWithinBudget } from "./PendingChains.js"
import { resolveLocalOnlyTags } from "./LocalOnly.js"
import { childTagsByParent, descendantsFirst, refusalOf } from "./EventDeletion.js"
import { elapsedMs, resolveCallLabel } from "./KVStoreMetrics.js"
import type { KVStoreMetric, KVStoreOp } from "./KVStoreMetrics.js"
import type { PendingChainsOptions } from "./PendingChains.js"
import type { LocalOnlyOptions } from "./LocalOnly.js"

import type { DraftEventChain } from "./DraftEventChain.js"
import type { EventChain, PersistedEvent } from "./EventChain.js"
import type { CommutativityReader } from "./Commutativity.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { CursorToken, SubscribeFrom, SubscribeOptions } from "./Cursor.js"
import type { FilterMatcher } from "./FilterMatch.js"
import type { FineGrainedContext } from "./FineGrainedContext.js"
import type {
	AppendResult,
	EncodedEventNode,
	EventDeletionRefused,
	GraphStoreError,
	ParkedEvent,
	ReplicationResult,
	ScopeProgressRequest,
	ScopeProgressResult,
	LocalTagStats,
	ScopeSelector,
	SequenceNumber,
} from "./GraphEventStoreClient.js"
import type { EventIdBrand, LiveEventNode } from "./GraphNode.js"
import type { LineageEventFilter, TagsFromFilters } from "./LineageEventFilter.js"
import type { ListenableKV } from "./ListenableKeyValueStore.js"
import type { FetchEventResponse } from "./SyncProtocol.js"
import type { Context, Scope } from "effect"

const formatIssue = SchemaIssue.makeFormatterDefault()

// ============================================================================
// Key layout
// ============================================================================
//
// Two keys per event under the store prefix:
//   ges:e:<id> — payload record: the exact canonical content that hashes to <id>
//   ges:m:<id> — compact metadata: what the index scans and sync bookkeeping mutates
//
// `m:` is written LAST and is the commit record — readers and the index trust
// only `m:`, so a crash between the two writes leaves an invisible orphan `e:`
// that an idempotent retry simply overwrites.

const EVENT_KEY_PREFIX = "ges:e:"
const META_KEY_PREFIX = "ges:m:"

// ges:w:<writer> is that writer role's last-used counter.
// ges:instance is this store's identity, minted once and shared by every runtime.
const WRITER_COUNTER_PREFIX = "ges:w:"
const INSTANCE_KEY = "ges:instance"
/** Records written before writer stamps existed. Always inside any backlog, never "after" a cursor. */
const LEGACY_WRITER = "legacy"

const eventKey = (id: string) => `${EVENT_KEY_PREFIX}${id}`
const metaKey = (id: string) => `${META_KEY_PREFIX}${id}`

// ============================================================================
// Stored record shapes (JSON in the KV)
// ============================================================================

/** `ges:e:<id>` — immutable after write; hashes to the id. */
interface StoredEvent {
	readonly tag: string
	readonly payload: unknown
	readonly backlinks: Record<string, string>
	readonly occurredAt: number
}

/** `ges:m:<id>` — index/bookkeeping record; sync flags are mutable. */
interface StoredMeta {
	readonly tag: string
	readonly occurredAt: number
	readonly flatIds: ReadonlyArray<string>
	readonly backlinkPaths: Record<string, unknown>
	readonly backlinks: Record<string, string>
	readonly isReplicated: boolean
	readonly isSynced: boolean
	readonly persistedAt: number
	readonly syncedAt: number
	/**
	 * Parking bookkeeping — all optional, so records written before this existed
	 * read back as "never attempted" rather than needing a migration.
	 *
	 * Local-only and never hashed, same rule as `isSynced`: how many times *this
	 * device* failed to send an event is not a fact about the event.
	 */
	readonly syncAttempts?: number
	readonly syncLastError?: string
	readonly syncParkedAt?: number
	/**
	 * Which runtime role wrote this event, and its place in that role's own
	 * numbering. Local-only and never hashed, like `isSynced`. Together they
	 * make a per-writer vector cursor: each role counts on its own, so the
	 * main runtime and the headless task never coordinate.
	 */
	readonly writer?: string
	readonly n?: number
}

const readJson = <A>(kv: ListenableKV, key: string): Option.Option<A> =>
	Option.map(kv.getString(key), (raw) => JSON.parse(raw) as A)

// ============================================================================
// Seq-dependent surface — deliberately unsupported
// ============================================================================
//
// This store abolishes sequence numbers: with no shared counter there is no
// cross-runtime coordination problem between the main app and Expo headless
// tasks. Anything inherently sequence-based dies with a clear defect.

const dieSeqUnsupported = (method: string) =>
	Effect.die(new Error(`KV event store does not support sequence-number semantics: ${method}`))

/**
 * Sequence numbers start at 1 in every store, so a lower bound of 0 (or
 * undefined) is the identity bound — "everything" — not a sequence query.
 * InMemoryProjector passes 0 by default on every execute; honouring it costs
 * nothing. An upper bound, or a lower bound above 0, is a real sequence query
 * and still dies.
 */
const hasSequenceBound = (max?: number, from?: number): boolean =>
	max !== undefined || (from !== undefined && from > 0)

// ============================================================================
// Helpers shared with the memory implementation
// ============================================================================

/**
 * Decodes the stored payload against the event's own schema, reporting a
 * decode failure as a named `StoredPayloadUndecodable` defect (sync, because
 * the node is built inside `Stream.filterMap`: the app logs it and tells the
 * FR it needs support, then throws rather than surfacing a bare ParseError —
 * a typed failure in the read methods' error channel is the intended end
 * state, docs/plans/2026-10-06-effectful-payload-decode-handoff.md), then
 * hands off to the shared {@link buildLiveEventNodeShared} for the
 * ghost-backlink construction every store shares.
 */
const toLiveEventNode = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	id: string,
	event: StoredEvent,
	meta: StoredMeta,
	onUndecodable?: (error: StoredPayloadUndecodable) => void
): LiveEventNode<Reg, Tag> => {
	const tag = event.tag as keyof Reg["events"] & string
	const definition = registry.events[tag]

	const decoded = Schema.decodeUnknownResult(definition.payload)(event.payload)
	if (Result.isFailure(decoded)) {
		const error = new StoredPayloadUndecodable({
			eventId: id,
			tag,
			detail: formatIssue(decoded.failure.issue),
		})
		onUndecodable?.(error)
		throw error
	}

	return buildLiveEventNodeShared<Reg, Tag>(
		registry,
		{
			id,
			tag,
			backlinks: event.backlinks,
			sequenceNumber: 0,
			occurredAt: DateTime.makeUnsafe(event.occurredAt),
			persistedAt: DateTime.makeUnsafe(meta.persistedAt),
			syncedAt: DateTime.makeUnsafe(meta.syncedAt),
			ancestorClosure: meta.flatIds,
		},
		decoded.success,
		event.payload
	)
}

// ============================================================================
// Store factory
// ============================================================================

export interface KVStoreOptions extends LocalOnlyOptions {
	/**
	 * Eagerly fork the read index build at layer construction so the first
	 * query doesn't pay the cold-start scan. The headless writer runtime keeps
	 * the default (`false`) and never scans.
	 */
	readonly warmIndex?: boolean
	/**
	 * This runtime's writer ROLE, not its run: one persisted counter per role,
	 * so a restart continues the same numbering. Two live instances must never
	 * share a role. Default `"main"`; the Expo headless task passes
	 * `"headless"`.
	 */
	readonly writer?: string
	/**
	 * Called when a stored payload no longer decodes with this build's registry,
	 * just before the read fails with a `StoredPayloadUndecodable` defect. Screens
	 * that swallow a failed read would otherwise hide it entirely; this is where
	 * the app logs it and tells the FR it needs support. May be called once per
	 * read, so dedupe on `eventId`.
	 */
	readonly onUndecodablePayload?: (error: StoredPayloadUndecodable) => void
	/**
	 * Called once per measured store call (see `KVStoreMetrics.ts`). Absent by
	 * default, and then each measured site costs one `undefined` check and
	 * resolves no label. The Observer passes it only in sampled perf sessions.
	 */
	readonly onMetric?: (metric: KVStoreMetric) => void
}

export const make = <Reg extends SealedEventRegistry>(
	eventRegistry: Reg,
	options?: KVStoreOptions
): Effect.Effect<
	Context.Service.Shape<typeof EventStore>,
	never,
	ListenableKeyValueStore | Scope.Scope
> =>
	Effect.gen(function* () {
		const kv = yield* ListenableKeyValueStore
		// Captured here: `options` is shadowed by per-call options further down.
		const onUndecodablePayload = options?.onUndecodablePayload
		const onMetric = options?.onMetric
		// The fiber's clock, for the one measured site that runs outside any
		// effect: the KV listener's arrival publish.
		const clock = yield* Clock.Clock

		// Chain ids for the sync wire format only — never event identity, which
		// is a content hash. Minted from the fiber's Clock and Random, so React
		// Native needs no `global.crypto`.
		const generateIds = makeUuid7s

		const writer = options?.writer ?? "main"

		/** Kept here, never sent: see {@link LocalOnlyOptions}. */
		const localOnly = yield* resolveLocalOnlyTags(eventRegistry, options)

		/**
		 * Minted on first open, then read back. If two runtimes race to mint it,
		 * the write that lands last wins; the loser hasn't issued any tokens yet.
		 */
		const instanceId: string = yield* Option.match(kv.getString(INSTANCE_KEY), {
			onSome: (existing) => Effect.succeed(existing),
			onNone: () =>
				generateIds(1).pipe(
					Effect.map(([minted]) => {
						kv.set(INSTANCE_KEY, String(minted))
						return Option.getOrElse(kv.getString(INSTANCE_KEY), () => String(minted))
					})
				),
		})

		/**
		 * The next number in this role's sequence. The counter is written BEFORE
		 * the event, so a crash can leave a gap in the numbering but never reuse a
		 * number. Gaps are harmless, because cursors compare with `>`.
		 */
		const nextWriterSeq = (): number => {
			const key = `${WRITER_COUNTER_PREFIX}${writer}`
			const next = Option.match(kv.getString(key), {
				onNone: () => 1,
				onSome: (raw) => Number(raw) + 1,
			})
			kv.set(key, String(next))
			return next
		}

		// ================================================================
		// Derived read index — per-runtime, in-memory, listener-fresh
		// ================================================================
		//
		// Built lazily on the first query (a runtime that only appends — the
		// headless task — never builds it). Rebuilt-from-events derived state
		// needs no cross-runtime coordination: each runtime maintains its own,
		// and the KV listener upserts entries for writes made by any runtime,
		// this one included.
		//
		// Entries are compact metadata only (dominated by flatIds); payloads
		// and full stored metadata are read per-event when a query materializes
		// results. Memory stays bounded by metadata, never payloads.

		interface IndexEntry {
			readonly id: string
			readonly tag: string
			readonly occurredAt: number
			readonly flatIds: ReadonlyArray<string>
			readonly isReplicated: boolean
			readonly isSynced: boolean
			readonly isParked: boolean
			readonly writer: string
			readonly n: number
		}

		/**
		 * New events only, for `subscribe`. Published from the index listener,
		 * the one place that can tell a new event from a rewrite: sync
		 * bookkeeping rewrites the `m:` record of events the index already holds.
		 */
		const arrivals = yield* PubSub.unbounded<IndexEntry>()

		/** Live `subscribe` tails: the subscribers one arrival publish notifies. */
		let subscribers = 0
		/**
		 * Arrival publishes since the running append began, for its PUBLISH
		 * metric. Only counted when `onMetric` is set. Bound: one append's
		 * events; reset at each append.
		 */
		let published = { n: 0, nanos: 0n }

		/**
		 * The read index: every entry by id, and the same entries by tag.
		 *
		 * Every filter names exactly one `eventTag`, and an entry whose tag no
		 * filter names is never admitted, so a query only needs the buckets of
		 * its own tags. On the phone the store is mostly location fixes (one
		 * every 10–30 s, never pruned), so scanning `byId` made every query pay
		 * for all of them. Each bucket keeps its entries in `byId`'s insertion
		 * order; results are sorted canonically either way, so they are
		 * identical to a full scan.
		 *
		 * Both maps change only in {@link upsertIndexEntry}, the one place the
		 * index is written (initial scan and KV listener alike).
		 */
		interface ReadIndex {
			readonly byId: Map<string, IndexEntry>
			readonly byTag: Map<string, Map<string, IndexEntry>>
		}

		let index: ReadIndex | null = null
		let indexListener: { remove: () => void } | null = null

		const toIndexEntry = (id: string, meta: StoredMeta): IndexEntry => ({
			id,
			tag: meta.tag,
			occurredAt: meta.occurredAt,
			flatIds: meta.flatIds,
			isReplicated: meta.isReplicated,
			isSynced: meta.isSynced,
			isParked: meta.syncParkedAt !== undefined,
			writer: meta.writer ?? LEGACY_WRITER,
			n: meta.n ?? 0,
		})

		const upsertIndexEntry = (idx: ReadIndex, key: string) => {
			const id = key.slice(META_KEY_PREFIX.length)
			const meta = readJson<StoredMeta>(kv, key)
			const previous = idx.byId.get(id)
			const next = Option.isSome(meta) ? toIndexEntry(id, meta.value) : undefined
			// Leave the old bucket only when the entry leaves it (removed, or a
			// different tag — ids are content-addressed, so the latter is a
			// rewritten record, not a real case). A rewrite with the same tag,
			// like sync bookkeeping, replaces in place and keeps its position.
			if (previous !== undefined && previous.tag !== next?.tag) {
				const bucket = idx.byTag.get(previous.tag)
				bucket?.delete(id)
				if (bucket?.size === 0) idx.byTag.delete(previous.tag)
			}
			if (next === undefined) {
				idx.byId.delete(id)
				return
			}
			idx.byId.set(id, next)
			const bucket = idx.byTag.get(next.tag)
			if (bucket === undefined) idx.byTag.set(next.tag, new Map([[id, next]]))
			else bucket.set(id, next)
		}

		const ensureReadIndex = (): ReadIndex => {
			if (index !== null) return index
			const idx: ReadIndex = { byId: new Map(), byTag: new Map() }
			// Attach the listener BEFORE scanning: everything is synchronous in
			// this runtime, and writes from other runtimes that land mid-scan
			// are either seen by the scan or delivered to the listener — both
			// paths upsert, and upserts are idempotent.
			indexListener = kv.listen((changedKey) => {
				if (!changedKey.startsWith(META_KEY_PREFIX)) return
				const id = changedKey.slice(META_KEY_PREFIX.length)
				// Checked BEFORE the upsert: an id the index already holds is a rewrite.
				const isNew = !idx.byId.has(id)
				upsertIndexEntry(idx, changedKey)
				const entry = idx.byId.get(id)
				if (isNew && entry !== undefined) {
					if (onMetric === undefined) {
						Effect.runSync(PubSub.publish(arrivals, entry))
						return
					}
					const start = clock.currentTimeNanosUnsafe()
					Effect.runSync(PubSub.publish(arrivals, entry))
					published = {
						n: published.n + 1,
						nanos: published.nanos + clock.currentTimeNanosUnsafe() - start,
					}
				}
			})
			const keys = kv.getAllKeys()
			for (const key of keys) {
				if (key.startsWith(META_KEY_PREFIX)) {
					upsertIndexEntry(idx, key)
				}
			}
			keysReadByBuild = keys.length
			index = idx
			return idx
		}

		/** Keys the last index build read, for its INDEX_BUILD metric. */
		let keysReadByBuild = 0

		/** Reports one metric; only ever called when `onMetric` is set. */
		const report = (
			emit: (metric: KVStoreMetric) => void,
			op: KVStoreOp,
			label: string,
			startNanos: bigint,
			scanned: number,
			hits: number
		) =>
			Effect.map(Clock.currentTimeNanos, (end) =>
				emit({ op, label, ms: elapsedMs(startNanos, end), scanned, hits })
			)

		/**
		 * The read index, built and measured (INDEX_BUILD) on first use. Used
		 * only when `onMetric` is set (queries, subscribe, the warm build); otherwise the sync
		 * {@link ensureReadIndex} builds it lazily, unmeasured, as before. The
		 * sync surface (pending, parked, stats) still calls the sync form: the
		 * main runtime warms the index at construction, so it is built here.
		 */
		const readyIndex: Effect.Effect<ReadIndex, PersistedStorageError> = Effect.suspend(() => {
			if (index !== null) return Effect.succeed(index)
			const build = Effect.try({
				try: ensureReadIndex,
				catch: (e) => new PersistedStorageError({ cause: e }),
			})
			const emit = onMetric
			if (emit === undefined) return build
			return Effect.gen(function* () {
				const start = yield* Clock.currentTimeNanos
				const label = yield* resolveCallLabel
				const idx = yield* build
				yield* report(emit, "INDEX_BUILD", label, start, keysReadByBuild, idx.byId.size)
				return idx
			})
		})

		/** Every entry by id — for the sync surface, which is not tag-scoped. */
		const ensureIndex = (): Map<string, IndexEntry> => ensureReadIndex().byId

		/**
		 * The entries any of `filters` could admit, from the tag index: the
		 * buckets of the filters' distinct tags. Each entry lives in exactly one
		 * bucket, so the union has no duplicates. Unordered — callers sort.
		 */
		const candidatesFor = (
			filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>
		): IndexEntry[] => {
			const { byTag } = ensureReadIndex()
			return [...new Set(filters.map((f) => f.eventTag))].flatMap((tag) => {
				const bucket = byTag.get(tag)
				return bucket === undefined ? [] : [...bucket.values()]
			})
		}

		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				indexListener?.remove()
				indexListener = null
				index = null
			}).pipe(Effect.andThen(PubSub.shutdown(arrivals)))
		)

		/** Canonical result order: (occurredAt, id) — deterministic, seq-free. */
		const byOccurredAtThenId = (a: IndexEntry, b: IndexEntry): number =>
			a.occurredAt - b.occurredAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

		/**
		 * Time order, except that an event never comes before its ancestors.
		 * Walks entries in (occurredAt, id) order and, before emitting one, emits
		 * its not-yet-emitted in-set ancestors, also in time order. With
		 * consistent clocks this IS time order; with a skewed clock it pulls the
		 * parent forward instead of delivering an orphan. `flatIds` is the
		 * transitive closure, so no graph walk is needed.
		 */
		const causalTimeOrder = (entries: ReadonlyArray<IndexEntry>): IndexEntry[] => {
			const byId = new Map(entries.map((e) => [e.id, e]))
			const emitted = new Set<string>()
			const out: IndexEntry[] = []
			const emit = (entry: IndexEntry): void => {
				if (emitted.has(entry.id)) return
				emitted.add(entry.id)
				entry.flatIds
					.flatMap((id) => {
						const ancestor = byId.get(id)
						return ancestor === undefined ? [] : [ancestor]
					})
					.sort(byOccurredAtThenId)
					.forEach(emit)
				out.push(entry)
			}
			;[...entries].sort(byOccurredAtThenId).forEach(emit)
			return out
		}

		type Heads = Readonly<Record<string, number>>

		const headsOf = (entries: ReadonlyArray<IndexEntry>): Heads =>
			entries.reduce<Record<string, number>>((heads, e) => {
				if (e.n > (heads[e.writer] ?? 0)) heads[e.writer] = e.n
				return heads
			}, {})

		const kvCursor = (heads: Heads): CursorToken =>
			encodeCursor({
				v: 1,
				kind: "kv",
				instance: instanceId,
				heads: { ...heads },
			})

		/**
		 * Where a subscription starts: which held entries count as unseen, and
		 * which heads the backlog's cursors carry. A token from elsewhere, or an
		 * unreadable one, replays; it never skips.
		 */
		const resolveStart = (
			from: SubscribeFrom | undefined,
			snapshot: Heads
		): {
			readonly unseen: (e: IndexEntry) => boolean
			readonly startHeads: Heads
		} => {
			if (from === undefined || from === "beginning") return { unseen: () => true, startHeads: {} }
			if (from === "now") return { unseen: () => false, startHeads: snapshot }
			return Option.match(decodeCursor(from), {
				onNone: () => ({ unseen: () => true, startHeads: {} }),
				onSome: (env) =>
					env.kind === "kv" && env.instance === instanceId
						? {
								unseen: (e: IndexEntry) => e.n > (env.heads[e.writer] ?? 0),
								startHeads: env.heads,
							}
						: { unseen: () => true, startHeads: {} },
			})
		}

		/**
		 * Index-level filtering shared by queryStream/queryCount: tag, pooled
		 * lineage and each filter's window, sorted canonically. Payload
		 * predicates are NOT applied here, since they need the payload. Visits
		 * only the filters' tag buckets ({@link candidatesFor}).
		 */
		const filterIndex = (
			filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>,
			matcher: FilterMatcher
		): { readonly visited: number; readonly entries: IndexEntry[] } => {
			const candidates = candidatesFor(filters)
			return {
				visited: candidates.length,
				entries: candidates
					.filter((entry) =>
						matcher.admitsWithoutPayload({
							id: entry.id,
							tag: entry.tag,
							occurredAt: entry.occurredAt,
							ancestors: entry.flatIds,
						})
					)
					.sort(byOccurredAtThenId),
			}
		}

		/**
		 * A query's stream, measured (QUERY_STREAM) when metrics are on: from the
		 * call to the stream's end, `hits` counting what it emitted. The label is
		 * resolved at the call, where the caller's span is.
		 */
		const measuredQuery = <A>(
			build: () => {
				readonly visited: number
				readonly stream: Stream.Stream<A, PersistedStorageError>
			}
		): Effect.Effect<Stream.Stream<A, PersistedStorageError>, PersistedStorageError> => {
			const run = Effect.try({ try: build, catch: (e) => new PersistedStorageError({ cause: e }) })
			const emit = onMetric
			if (emit === undefined) return Effect.map(run, ({ stream }) => stream)
			return Effect.gen(function* () {
				yield* readyIndex
				const start = yield* Clock.currentTimeNanos
				const label = yield* resolveCallLabel
				const { visited, stream } = yield* run
				// A plain counter: this is the per-element hot path.
				let hits = 0
				return stream.pipe(
					Stream.map((a) => {
						hits += 1
						return a
					}),
					Stream.ensuring(
						Effect.suspend(() => report(emit, "QUERY_STREAM", label, start, visited, hits))
					)
				)
			})
		}

		/** Read both records for an id; null when either is missing. */
		const readStored = (id: string): { event: StoredEvent; meta: StoredMeta } | null => {
			const event = readJson<StoredEvent>(kv, eventKey(id))
			const meta = readJson<StoredMeta>(kv, metaKey(id))
			if (Option.isNone(event) || Option.isNone(meta)) return null
			return { event: event.value, meta: meta.value }
		}

		/** Read the stored records and apply the exact match; null when either fails. */
		const materializeIfMatching = (
			entry: IndexEntry,
			matcher: FilterMatcher
		): { event: StoredEvent; meta: StoredMeta } | null => {
			const stored = readStored(entry.id)
			if (stored === null) return null
			return matcher({
				id: entry.id,
				tag: entry.tag,
				occurredAt: entry.occurredAt,
				payload: stored.event.payload,
				ancestors: entry.flatIds,
			})
				? stored
				: null
		}

		// ================================================================
		// Direct-key reads
		// ================================================================

		/** The stored event as is — added backlinks NOT yet migrated. */
		const getByIdRaw = <R extends Reg, T extends keyof R["events"] & string>(
			id: string
		): Effect.Effect<LiveEventNode<R, T>, EventNotFoundError | PersistedStorageError, never> =>
			Effect.try({
				try: () => {
					const meta = readJson<StoredMeta>(kv, metaKey(id))
					const event = readJson<StoredEvent>(kv, eventKey(id))
					if (Option.isNone(meta) || Option.isNone(event)) return null
					// TS limitation, re-confirmed after take 4's EventRegistry/
					// ChainBacklinks tightening (TS2345): "'Reg' is assignable to the
					// constraint of type 'R', but 'R' could be instantiated with a
					// different subtype of constraint 'SealedEventRegistry'" -- `R
					// extends Reg` is this call's own narrower generic, and the module's
					// one `eventRegistry: Reg` can't be narrowed to an arbitrary caller's
					// `R` without a cast.
					return toLiveEventNode<R, T>(eventRegistry as never, id, event.value, meta.value)
				},
				catch: (e) => new PersistedStorageError({ cause: e }),
			}).pipe(
				Effect.flatMap((node) =>
					node === null ? Effect.fail(new EventNotFoundError({ id })) : Effect.succeed(node)
				)
			)

		// Added backlinks (EventRegistry.addBacklink) are derived at read time
		// for events stored before them, from their causal past only, and
		// cached per event for this runtime.
		const migrator = yield* makeBacklinkMigrator(eventRegistry, {
			fetchRaw: (id) => getByIdRaw(id),
		})

		const getById = <R extends Reg, T extends keyof R["events"] & string>(
			id: string
		): Effect.Effect<LiveEventNode<R, T>, EventNotFoundError | PersistedStorageError, never> =>
			getByIdRaw<R, T>(id).pipe(Effect.flatMap((node) => migrator.apply(node)))

		const readMeta = (id: string) =>
			Effect.try({
				try: () => readJson<StoredMeta>(kv, metaKey(id)),
				catch: (e) => new PersistedStorageError({ cause: e }),
			})

		/** Stored events as rule checking reads them: added backlinks derived. */
		const commutativityReader: CommutativityReader<EventNotFoundError | PersistedStorageError> = {
			node: (id) =>
				Effect.all([getById(id), readMeta(id)]).pipe(
					Effect.map(([node, meta]) => ({
						id,
						tag: node.tag,
						backlinks: presentBacklinks(node.immediateBacklinkIds),
						backlinkPaths: Option.match(meta, {
							onNone: () => ({}),
							onSome: (stored) => stored.backlinkPaths,
						}),
						ancestorClosure: node.ancestorClosure,
					}))
				),
			withTag: (ids, tag) =>
				Effect.filter(ids, (id) =>
					readMeta(id).pipe(Effect.map(Option.exists((meta) => meta.tag === tag)))
				),
		}

		// ================================================================
		// Queries
		// ================================================================

		const queryStream = <
			F extends ReadonlyArray<LineageEventFilter<SealedEventRegistry, string>>,
			R extends SealedEventRegistry = Reg,
		>(
			filters: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number
		): Effect.Effect<
			Stream.Stream<LiveEventNode<R, TagsFromFilters<R, F>>, PersistedStorageError>,
			PersistedStorageError
		> =>
			hasSequenceBound(maxSequenceNumber, fromSequenceNumber)
				? dieSeqUnsupported("queryStream(sequence bounds)")
				: (measuredQuery(() => {
						const matcher = filterMatcher(filters)
						const { visited, entries } = filterIndex(filters, matcher)
						return {
							visited,
							stream: Stream.fromIterable(entries).pipe(
								Stream.filterMap(
									Filter.fromPredicateOption((entry) => {
										const stored = materializeIfMatching(entry, matcher)
										return stored === null
											? Option.none()
											: Option.some(
													toLiveEventNode(
														eventRegistry,
														entry.id,
														stored.event,
														stored.meta,
														onUndecodablePayload
													)
												)
									})
								),
								Stream.mapEffect(migrator.apply)
							),
						}
						// TS limitation, confirmed by removing the cast (TS2322): this one
						// shared implementation builds a `LiveEventNode<Reg, keyof
						// Reg["events"] & string>` over the full registry, but the declared
						// return type is this call's own narrower `LiveEventNode<R,
						// TagsFromFilters<R, F>>` - same "registry generic narrowing
						// requires cast" family as Postgres/Sqlite's subscribe. Found and
						// fixed alongside this: the return type annotation above had
						// `TagsFromFilters<R, never>` (always `never`, never `F`) - a
						// copy-paste bug against the pattern every other store/method uses
						// (`TagsFromFilters<Reg, F>` in GraphEventStoreClient.ts); fixed to
						// `TagsFromFilters<R, F>` so this signature actually varies with the
						// caller's filters like its siblings do.
						// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
					}) as any)

		/**
		 * `queryStream`'s events as stored: the same index walk (tag buckets,
		 * lineage, windows) and exact match, but the stored payload is never
		 * decoded and added backlinks are not derived.
		 */
		const queryEncodedStream = <
			F extends ReadonlyArray<LineageEventFilter<SealedEventRegistry, string>>,
			R extends SealedEventRegistry = Reg,
		>(
			filters: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number
		): Effect.Effect<
			Stream.Stream<EncodedEventNode<TagsFromFilters<R, F>>, PersistedStorageError>,
			PersistedStorageError
		> =>
			hasSequenceBound(maxSequenceNumber, fromSequenceNumber)
				? dieSeqUnsupported("queryEncodedStream(sequence bounds)")
				: measuredQuery(() => {
						const matcher = filterMatcher(filters)
						const { visited, entries } = filterIndex(filters, matcher)
						return {
							visited,
							stream: Stream.fromIterable(entries).pipe(
								Stream.filterMap(
									Filter.fromPredicateOption((entry) =>
										Option.map(
											Option.fromNullishOr(materializeIfMatching(entry, matcher)),
											({ event, meta }) =>
												buildEncodedEventNode<TagsFromFilters<R, F>>(
													{
														id: entry.id,
														tag: event.tag,
														backlinks: event.backlinks,
														sequenceNumber: 0,
														occurredAt: DateTime.makeUnsafe(event.occurredAt),
														persistedAt: DateTime.makeUnsafe(meta.persistedAt),
														syncedAt: DateTime.makeUnsafe(meta.syncedAt),
														ancestorClosure: meta.flatIds,
													},
													event.payload
												)
										)
									)
								)
							),
						}
					})

		const queryCount = (
			filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number
		): Effect.Effect<number, PersistedStorageError> =>
			hasSequenceBound(maxSequenceNumber, fromSequenceNumber)
				? dieSeqUnsupported("queryCount(sequence bounds)")
				: measuredCount(
						Effect.try({
							try: () => {
								const matcher = filterMatcher(filters)
								const { visited, entries } = filterIndex(filters, matcher)
								// Fast path: with only trivial predicates the index alone
								// answers the count — no payload reads at all.
								const allTrivial = filters.every((f) => f.payloadPredicate === true)
								if (allTrivial) return { visited, count: entries.length }
								return {
									visited,
									count: entries.filter((entry) => materializeIfMatching(entry, matcher) !== null)
										.length,
								}
							},
							catch: (e) => new PersistedStorageError({ cause: e }),
						})
					)

		/** A count, measured (QUERY_COUNT) when metrics are on. */
		const measuredCount = (
			run: Effect.Effect<
				{ readonly visited: number; readonly count: number },
				PersistedStorageError
			>
		): Effect.Effect<number, PersistedStorageError> => {
			const emit = onMetric
			if (emit === undefined) return Effect.map(run, ({ count }) => count)
			return Effect.gen(function* () {
				yield* readyIndex
				const start = yield* Clock.currentTimeNanos
				const label = yield* resolveCallLabel
				const { visited, count } = yield* run
				yield* report(emit, "QUERY_COUNT", label, start, visited, count)
				return count
			})
		}

		const subscribe = (
			filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>,
			options?: SubscribeOptions
		) =>
			Effect.gen(function* () {
				const emit = onMetric
				if (emit !== undefined) yield* readyIndex
				const start = emit === undefined ? 0n : yield* Clock.currentTimeNanos
				const idx = yield* Effect.try({
					try: ensureIndex,
					catch: (e) => new PersistedStorageError({ cause: e }),
				})

				// Attach BEFORE the snapshot. A write after this point reaches the
				// queue; one before it is in the snapshot; one in between is in both,
				// and gets dropped from the tail by id.
				const tail = yield* PubSub.subscribe(arrivals)
				// Counted for PUBLISH's `scanned`; released with the subscription.
				yield* Effect.acquireRelease(
					Effect.sync(() => {
						subscribers += 1
					}),
					() =>
						Effect.sync(() => {
							subscribers -= 1
						})
				)

				const snapshot = [...idx.values()]
				const snapshotHeads = headsOf(snapshot)
				const { unseen, startHeads } = resolveStart(options?.from, snapshotHeads)
				const matcher = filterMatcher(filters)
				const admits = (e: IndexEntry) =>
					matcher.admitsWithoutPayload({
						id: e.id,
						tag: e.tag,
						occurredAt: e.occurredAt,
						ancestors: e.flatIds,
					})
				const inSnapshot = new Set(snapshot.map((e) => e.id))
				const until = options?.until
				const untilHeld = until !== undefined && inSnapshot.has(until)

				const toNode = (entry: IndexEntry) =>
					Option.map(Option.fromNullishOr(materializeIfMatching(entry, matcher)), (stored) =>
						toLiveEventNode(
							eventRegistry,
							entry.id,
							stored.event,
							stored.meta,
							onUndecodablePayload
						)
					)

				// A causally ordered backlog isn't a per-writer prefix, so a
				// mid-backlog cursor carries the START position: resuming from it
				// repeats, never skips. The last delivered backlog event carries the
				// snapshot, because by then everything held has been passed.
				const startCursor = kvCursor(startHeads)
				const snapshotCursor = kvCursor(snapshotHeads)
				// Taken in the same synchronous step as `snapshot`, so the two agree.
				const backlogEntries = candidatesFor(filters).filter((e) => unseen(e) && admits(e))
				if (emit !== undefined) {
					const label = yield* resolveCallLabel
					yield* report(emit, "SUBSCRIBE", label, start, snapshot.length, backlogEntries.length)
				}
				const backlog = Stream.fromIterable(causalTimeOrder(backlogEntries)).pipe(
					Stream.filterMap(Filter.fromPredicateOption(toNode)),
					Stream.mapEffect(migrator.apply),
					Stream.zipWithNext,
					Stream.map(([event, next]) => ({
						event,
						cursor: Option.isNone(next) ? snapshotCursor : startCursor,
					}))
				)

				// Arrivals come in each writer's own order, so advancing that writer's
				// head for each delivered event keeps the cut consistent.
				const queued = Stream.fromSubscription(tail)
				const bounded =
					until === undefined ? queued : Stream.takeUntil(queued, (e: IndexEntry) => e.id === until)
				const live = untilHeld
					? Stream.empty
					: bounded.pipe(
							Stream.filter((e) => !inSnapshot.has(e.id) && admits(e)),
							Stream.filterMap(
								Filter.fromPredicateOption((e) =>
									Option.map(toNode(e), (event) => ({ entry: e, event }))
								)
							),
							Stream.mapEffect(({ entry, event }) =>
								Effect.map(migrator.apply(event), (migrated) => ({
									entry,
									event: migrated,
								}))
							),
							Stream.mapAccum(
								() => snapshotHeads,
								(heads, { entry, event }) => {
									const next: Heads = { ...heads, [entry.writer]: entry.n }
									return [next, [{ event, cursor: kvCursor(next) }]] as const
								}
							)
						)

				return Stream.concat(backlog, live)
			})

		// ================================================================
		// Distributed sync surface
		// ================================================================

		const pendingEntries = (): IndexEntry[] => {
			const idx = ensureIndex()
			const pending: IndexEntry[] = []
			for (const entry of idx.values()) {
				if (!entry.isReplicated && !entry.isSynced && !localOnly.has(entry.tag)) pending.push(entry)
			}
			pending.sort(byOccurredAtThenId)
			return pending
		}

		/**
		 * Pending events this device is still willing to send.
		 *
		 * Two exclusions, and the difference between them is the whole of the
		 * parking design:
		 *
		 * - the parked events themselves, which we have given up on;
		 * - their still-unsynced **descendants**, which would earn a
		 *   `MissingParentError` forever — but which are NOT parked, carry no
		 *   attempt count, and become sendable the moment the ancestor resolves.
		 *
		 * The descendant test needs no graph walk: `flatIds` is already the
		 * transitive ancestor set, and a parked event is by definition unsynced,
		 * so intersecting the two is exact.
		 */
		const sendableEntries = (): IndexEntry[] => {
			const pending = pendingEntries()
			const parked = new Set(pending.filter((e) => e.isParked).map((e) => e.id))
			// The overwhelmingly common case, and worth not paying for.
			if (parked.size === 0) return pending
			return pending.filter(
				(entry) => !entry.isParked && !entry.flatIds.some((id) => parked.has(id))
			)
		}

		const getPendingLocalEvents = <R extends SealedEventRegistry>(): Effect.Effect<
			ReadonlyArray<LiveEventNode<R>>,
			PersistedStorageError
		> =>
			Effect.try({
				try: () =>
					pendingEntries().flatMap((entry) => {
						const stored = readStored(entry.id)
						return stored === null
							? []
							: [toLiveEventNode<R>(eventRegistry as never, entry.id, stored.event, stored.meta)]
					}),
				catch: (e) => new PersistedStorageError({ cause: e }),
			}).pipe(Effect.flatMap((nodes) => Effect.forEach(nodes, (node) => migrator.apply(node))))

		const markEventsSynced = (
			eventIds: ReadonlyArray<string>
		): Effect.Effect<void, PersistedStorageError> =>
			Effect.try({
				try: () => {
					for (const id of eventIds) {
						const meta = readJson<StoredMeta>(kv, metaKey(id))
						// A local-only event was never sent, so it cannot have been synced.
						if (Option.isNone(meta) || localOnly.has(meta.value.tag)) continue
						kv.set(metaKey(id), JSON.stringify({ ...meta.value, isSynced: true }))
					}
				},
				catch: (e) => new PersistedStorageError({ cause: e }),
			})

		const DEFAULT_PARK_AFTER = 5

		const recordSyncFailure = (
			eventIds: ReadonlyArray<string>,
			error: string,
			parkAfter: number = DEFAULT_PARK_AFTER
		): Effect.Effect<void, PersistedStorageError> =>
			Effect.try({
				try: () => {
					const now = Date.now()
					for (const id of eventIds) {
						const meta = readJson<StoredMeta>(kv, metaKey(id))
						if (Option.isNone(meta) || localOnly.has(meta.value.tag)) continue
						const attempts = (meta.value.syncAttempts ?? 0) + 1
						kv.set(
							metaKey(id),
							JSON.stringify({
								...meta.value,
								syncAttempts: attempts,
								syncLastError: error,
								// Keep the original parking instant if it is already
								// parked — "since when" is what the FR is shown.
								syncParkedAt: meta.value.syncParkedAt ?? (attempts >= parkAfter ? now : undefined),
							})
						)
					}
				},
				catch: (e) => new PersistedStorageError({ cause: e }),
			})

		const getParkedEvents = (): Effect.Effect<ReadonlyArray<ParkedEvent>, PersistedStorageError> =>
			Effect.try({
				try: () =>
					pendingEntries()
						.filter((entry) => entry.isParked)
						.flatMap((entry) => {
							const meta = readJson<StoredMeta>(kv, metaKey(entry.id))
							if (Option.isNone(meta)) return []
							return [
								{
									id: entry.id,
									tag: entry.tag,
									occurredAt: entry.occurredAt,
									attempts: meta.value.syncAttempts ?? 0,
									lastError: meta.value.syncLastError ?? "unknown",
									parkedAt: meta.value.syncParkedAt ?? 0,
								},
							]
						}),
				catch: (e) => new PersistedStorageError({ cause: e }),
			})

		const unparkEvents = (
			eventIds: ReadonlyArray<string>
		): Effect.Effect<void, PersistedStorageError> =>
			Effect.try({
				try: () => {
					for (const id of eventIds) {
						const meta = readJson<StoredMeta>(kv, metaKey(id))
						if (Option.isNone(meta)) continue
						// Attempts reset with the parking: a manual retry is a fresh
						// budget, or the event would re-park on its very next failure
						// and the button would look broken.
						const { syncParkedAt, syncAttempts, ...rest } = meta.value
						void syncParkedAt
						void syncAttempts
						kv.set(metaKey(id), JSON.stringify(rest))
					}
				},
				catch: (e) => new PersistedStorageError({ cause: e }),
			})

		/**
		 * A compiled selector: tag-indexed lineage plus an optional span.
		 *
		 * Indexed rather than scanned for the same reason `pendingInScope` is — a
		 * registry-derived scope carries a seed per reachable tag, and most of the
		 * index matches none of them.
		 */
		interface CompiledSelector {
			readonly byTag: Map<string, string[][]>
			readonly from: number
			readonly to: number
		}

		const compileSelector = (selector: ScopeSelector): CompiledSelector => {
			const byTag = new Map<string, string[][]>()
			for (const seed of selector.scope) {
				const ancestors = Object.values(seed.tracesTo).flat() as string[]
				const existing = byTag.get(seed.eventTag)
				if (existing === undefined) byTag.set(seed.eventTag, [ancestors])
				else existing.push(ancestors)
			}
			return {
				byTag,
				from: selector.from ?? Number.NEGATIVE_INFINITY,
				to: selector.to ?? Number.POSITIVE_INFINITY,
			}
		}

		const selectorMatches = (compiled: CompiledSelector, entry: IndexEntry): boolean => {
			if (entry.occurredAt < compiled.from || entry.occurredAt > compiled.to) {
				return false
			}
			// An empty scope means "no lineage restriction" — the span alone
			// selects. That is what makes a pure time window expressible.
			if (compiled.byTag.size === 0) return true
			return (compiled.byTag.get(entry.tag) ?? []).some((ancestors) =>
				ancestors.every((id) => entry.flatIds.includes(id))
			)
		}

		/**
		 * Per-tag counts by sync state, from the index alone. "Blocked" uses the
		 * same rule as {@link sendableEntries}: parked, or behind a parked
		 * ancestor — `flatIds` is transitive, so one intersection decides it.
		 */
		const localStats = (): Effect.Effect<ReadonlyArray<LocalTagStats>, PersistedStorageError> =>
			Effect.try({
				try: () => {
					const entries = [...ensureIndex().values()]
					const parked = new Set(
						entries.filter((e) => e.isParked && !e.isSynced && !e.isReplicated).map((e) => e.id)
					)
					const byTag = new Map<string, LocalTagStats>()
					for (const entry of entries) {
						const prev = byTag.get(entry.tag) ?? {
							tag: entry.tag,
							uploaded: 0,
							pending: 0,
							blocked: 0,
							received: 0,
							localOnly: 0,
						}
						const state: keyof Omit<LocalTagStats, "tag"> = entry.isReplicated
							? "received"
							: localOnly.has(entry.tag)
								? "localOnly"
								: entry.isSynced
									? "uploaded"
									: parked.has(entry.id) || entry.flatIds.some((id) => parked.has(id))
										? "blocked"
										: "pending"
						byTag.set(entry.tag, { ...prev, [state]: prev[state] + 1 })
					}
					return [...byTag.values()]
				},
				catch: (e) => new PersistedStorageError({ cause: e }),
			})

		const scopeProgress = (
			requests: ReadonlyArray<ScopeProgressRequest>
		): Effect.Effect<ScopeProgressResult, PersistedStorageError> =>
			Effect.try({
				try: () => {
					const idx = ensureIndex()
					const parked = new Set(
						[...idx.values()]
							.filter((e) => !e.isReplicated && !e.isSynced && e.isParked)
							.map((e) => e.id)
					)

					const compiled = requests.map((request) => ({
						key: request.key,
						selectors: request.selectors.map(compileSelector),
					}))

					interface Tally {
						total: number
						sent: number
						pending: number
						blocked: number
						oldestPendingAt: number | null
					}
					const empty = (): Tally => ({
						total: 0,
						sent: 0,
						pending: 0,
						blocked: 0,
						oldestPendingAt: null,
					})
					const buckets = new Map<string, Tally>(requests.map((r) => [r.key, empty()]))
					const unmatched = empty()

					for (const entry of idx.values()) {
						// Never ours to send, or ours to keep.
						if (entry.isReplicated || localOnly.has(entry.tag)) continue

						// At most one bucket. The units are disjoint by construction
						// (distinct surveys, non-overlapping spans); first-match keeps
						// the partition well-defined if that ever stops being true,
						// rather than double-counting silently.
						const hit = compiled.find((c) => c.selectors.some((s) => selectorMatches(s, entry)))
						const tally = hit === undefined ? unmatched : (buckets.get(hit.key) ?? unmatched)

						tally.total += 1
						if (entry.isSynced) {
							tally.sent += 1
							continue
						}
						tally.pending += 1
						if (entry.isParked || entry.flatIds.some((id) => parked.has(id))) {
							tally.blocked += 1
						}
					}

					return { buckets, unmatched }
				},
				catch: (e) => new PersistedStorageError({ cause: e }),
			})

		/**
		 * Pending events matching `scope`, widened to include every still-unsynced
		 * ancestor they depend on.
		 *
		 * The widening is the correctness condition, not an optimisation: a
		 * selector can cut a causal chain, and the hub rejects a child whose
		 * parent it has never seen. Closing over ancestors is the mirror image of
		 * the pull side's closure — pull fills in ancestors *we* lack, push fills
		 * in ancestors *the hub* lacks.
		 *
		 * Walks the pending set only. A parent that is already synced is the hub's
		 * problem solved, and an external/replicated parent was never ours.
		 */
		const pendingInScope = (
			scope: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>
		): IndexEntry[] => {
			// Sendable, not merely pending: a scoped selection must obey parking
			// exactly as the unscoped one does, or "sync this survey now" would
			// hand the worker a batch it is guaranteed to fail on.
			const pending = sendableEntries()
			const byId = new Map(pending.map((e) => [e.id, e]))

			/**
			 * Seeds are a UNION, and each one carries its own lineage. Testing the
			 * pooled tag set against the pooled ancestor set would silently
			 * intersect them — a scope of "routes under terminal A" plus "agencies
			 * under network N" would select nothing at all, because no event
			 * descends from both. It happens to be harmless for a scope whose
			 * seeds share one `tracesTo`, which is why it is worth stating.
			 */
			//
			// Indexed by tag rather than scanned: a scope like "everything in the
			// survey I am recording" is derived from the registry and so carries a
			// seed per reachable tag, while the pending set on a working device is
			// mostly GPS fixes that match none of them. Scanning would make the
			// common case the product of the two.
			const byTag = new Map<string, string[][]>()
			for (const seed of scope) {
				const ancestors = Object.values(seed.tracesTo).flat() as string[]
				const existing = byTag.get(seed.eventTag)
				if (existing === undefined) byTag.set(seed.eventTag, [ancestors])
				else existing.push(ancestors)
			}

			const matches = (entry: IndexEntry): boolean =>
				(byTag.get(entry.tag) ?? []).some((ancestors) =>
					ancestors.every((id) => entry.flatIds.includes(id))
				)

			// `flatIds` is the TRANSITIVE ancestor set, so the unsynced-ancestor
			// closure is one intersection per match — no walk, and no `m:` read
			// per visited event.
			const selected = new Map<string, IndexEntry>()
			const visit = (entry: IndexEntry) => {
				if (selected.has(entry.id)) return
				selected.set(entry.id, entry)
				for (const ancestorId of entry.flatIds) {
					const ancestor = byId.get(ancestorId)
					if (ancestor !== undefined) selected.set(ancestor.id, ancestor)
				}
			}

			for (const entry of pending) {
				if (matches(entry)) visit(entry)
			}

			return [...selected.values()].sort(byOccurredAtThenId)
		}

		/**
		 * Group pending entries into their causal components from the index
		 * alone, in queue order (a component sits where its earliest member
		 * does).
		 *
		 * `flatIds` is transitive, so linking each entry to its pending
		 * ancestors connects exactly what the backlink walk below connects.
		 * This is what lets a bounded selection stop before reading a payload:
		 * the components, their sizes and their time spans are all known from
		 * memory.
		 */
		const pendingComponents = (entries: ReadonlyArray<IndexEntry>): IndexEntry[][] => {
			const parent = new Map<string, string>(entries.map((e) => [e.id, e.id]))
			const find = (id: string): string => {
				let root = id
				for (;;) {
					const next = parent.get(root)
					if (next === undefined || next === root) break
					root = next
				}
				// Path compression: later finds on this branch are one hop.
				let node = id
				while (node !== root) {
					const next = parent.get(node)
					if (next === undefined) break
					parent.set(node, root)
					node = next
				}
				return root
			}
			for (const entry of entries) {
				for (const ancestorId of entry.flatIds) {
					if (!parent.has(ancestorId)) continue
					const a = find(entry.id)
					const b = find(ancestorId)
					if (a !== b) parent.set(a, b)
				}
			}
			const components = new Map<string, IndexEntry[]>()
			for (const entry of entries) {
				const root = find(entry.id)
				const members = components.get(root)
				if (members === undefined) components.set(root, [entry])
				else members.push(entry)
			}
			return [...components.values()]
		}

		const boundedEntries = (
			entries: ReadonlyArray<IndexEntry>,
			options: PendingChainsOptions | undefined
		): ReadonlyArray<IndexEntry> => {
			if (options === undefined) return entries
			const admit = options.admit
			const admitted = pendingComponents(entries).filter(
				(members) =>
					admit === undefined ||
					admit(
						// A fold, not `Math.min(...)`: a component rooted at an
						// unsynced login is the whole backlog, and spreading
						// thousands of arguments is how that becomes a stack error.
						members.reduce(
							(b, m) => ({
								first: Math.min(b.first, m.occurredAt),
								last: Math.max(b.last, m.occurredAt),
							}),
							{
								first: Number.POSITIVE_INFINITY,
								last: Number.NEGATIVE_INFINITY,
							}
						)
					)
			)
			return takeWithinBudget(admitted, (m) => m.length, options).flat()
		}

		const getPendingChains = (
			deviceId: string,
			scope?: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>,
			options?: PendingChainsOptions
		): Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError> =>
			Effect.gen(function* () {
				const unsynced = yield* Effect.try({
					try: () => {
						const entries = boundedEntries(
							scope === undefined || scope.length === 0 ? sendableEntries() : pendingInScope(scope),
							options
						)
						return entries.flatMap((entry) => {
							const stored = readStored(entry.id)
							return stored === null ? [] : [{ id: entry.id, ...stored }]
						})
					},
					catch: (e) => new PersistedStorageError({ cause: e }),
				})

				if (unsynced.length === 0) return []

				const unsyncedIds = new Set(unsynced.map((e) => e.id))
				const eventsById = new Map(unsynced.map((e) => [e.id, e]))
				const childrenOf = new Map<string, string[]>()

				// Build parent→child adjacency
				for (const event of unsynced) {
					for (const parentId of Object.values(event.event.backlinks)) {
						if (unsyncedIds.has(parentId)) {
							const children = childrenOf.get(parentId) ?? []
							children.push(event.id)
							childrenOf.set(parentId, children)
						}
					}
				}

				// Roots: events whose backlinks all point to synced/external events
				const roots = unsynced
					.filter((event) =>
						Object.values(event.event.backlinks).every((parentId) => !unsyncedIds.has(parentId))
					)
					.map((e) => e.id)

				const visited = new Set<string>()
				const sortedChains: PersistedEvent[][] = []
				const now = yield* DateTime.now

				for (const rootId of roots) {
					if (visited.has(rootId)) continue

					const componentIds: string[] = []
					const queue = [rootId]
					while (queue.length > 0) {
						const current = queue.shift()
						if (current === undefined) break
						if (visited.has(current)) continue
						visited.add(current)
						componentIds.push(current)
						for (const childId of childrenOf.get(current) ?? []) {
							if (!visited.has(childId)) queue.push(childId)
						}
					}

					// Topological sort via Kahn's algorithm
					const inDegree = new Map<string, number>()
					const componentSet = new Set(componentIds)
					for (const id of componentIds) inDegree.set(id, 0)
					for (const id of componentIds) {
						for (const childId of childrenOf.get(id) ?? []) {
							if (componentSet.has(childId)) {
								inDegree.set(childId, (inDegree.get(childId) ?? 0) + 1)
							}
						}
					}

					const sorted: PersistedEvent[] = []
					const topoQueue = componentIds.filter((id) => inDegree.get(id) === 0)
					while (topoQueue.length > 0) {
						const id = topoQueue.shift()
						if (id === undefined) break
						const event = eventsById.get(id)
						if (event === undefined) continue
						sorted.push({
							id: toWireEventId(id as EventIdBrand),
							tag: event.event.tag,
							payload: event.event.payload,
							backlinks: toWireBacklinks(event.event.backlinks as Record<string, EventIdBrand>),
							occurredAt: DateTime.makeUnsafe(event.event.occurredAt),
						} satisfies PersistedEvent)
						for (const childId of childrenOf.get(id) ?? []) {
							if (!componentSet.has(childId)) continue
							const deg = (inDegree.get(childId) ?? 1) - 1
							inDegree.set(childId, deg)
							if (deg === 0) topoQueue.push(childId)
						}
					}

					if (sorted.length > 0) sortedChains.push(sorted)
				}

				const chainIds = yield* generateIds(sortedChains.length)
				return sortedChains.map(
					(events, i) =>
						({
							chainId: chainIds[i],
							events,
							createdAt: now,
							deviceId,
						}) as EventChain
				)
			}).pipe(Effect.mapError((e) => new PersistedStorageError({ cause: e })))

		/**
		 * Insert an event received from a remote, deriving its ancestor closure
		 * locally.
		 *
		 * **The closure is computed, not accepted.** It used to be stored exactly
		 * as the sender supplied it, which made every lineage query downstream a
		 * restatement of a remote claim — and lineage is what scopes are built on,
		 * so a wrong closure puts an event in scopes it does not belong to and out
		 * of ones it does. Deriving it makes reachability a fact about the local
		 * graph.
		 *
		 * Deriving requires the parents to be here, so this enforces that rather
		 * than assuming it: {@link MissingCausalParent} on a parent that is
		 * absent. That is the closure-soundness law stated as an invariant instead
		 * of hoped for, and it is the backstop for the replication closure step —
		 * which is correct today, with nothing catching it if it stops being.
		 */
		const insertReplicatedEvent = (
			event: FetchEventResponse
		): Effect.Effect<void, PersistedStorageError | MissingCausalParent | InvalidBacklinkTag> =>
			Effect.gen(function* () {
				const now = yield* DateTime.now
				if (kv.contains(metaKey(event.id))) return

				const parentIds = Object.values(event.backlinks as Record<string, string>)

				const parents = yield* Effect.try({
					try: () =>
						parentIds.map((parentId) => ({
							id: parentId,
							meta: readJson<StoredMeta>(kv, metaKey(parentId)),
						})),
					catch: (e) => new PersistedStorageError({ cause: e }),
				})

				const missing = parents.find((parent) => Option.isNone(parent.meta))
				if (missing !== undefined) {
					return yield* Effect.fail(new MissingCausalParent({ id: missing.id }))
				}

				// Every parent exists (just checked above); one can still be the
				// wrong KIND of parent for its backlink key — a real id, wrong tag.
				const tagByParentId = new Map(
					parents.flatMap((parent) =>
						Option.isSome(parent.meta) ? [[parent.id, parent.meta.value.tag] as const] : []
					)
				)
				const mismatchKey = Object.keys(event.backlinks as Record<string, string>).find((key) => {
					const targetId = (event.backlinks as Record<string, string>)[key]
					const actualTag = tagByParentId.get(targetId)
					return (
						actualTag !== undefined &&
						backlinkTagMismatch(eventRegistry, event.tag, key, actualTag) !== undefined
					)
				})
				if (mismatchKey !== undefined) {
					const targetId = (event.backlinks as Record<string, string>)[mismatchKey]
					const actualTag = tagByParentId.get(targetId)!
					const expectedTags = backlinkTagMismatch(
						eventRegistry,
						event.tag,
						mismatchKey,
						actualTag
					)!
					return yield* Effect.fail(
						new InvalidBacklinkTag({
							eventTag: event.tag,
							backlinkKey: mismatchKey,
							targetId,
							actualTag,
							expectedTags,
						})
					)
				}

				// ∪ parents' closures + the parents themselves — the same derivation
				// `append` runs for locally authored events, so a replicated event
				// and an authored one end up with closures of identical provenance.
				const closure = new Set<string>(parentIds)
				for (const parent of parents) {
					if (Option.isNone(parent.meta)) continue
					for (const id of parent.meta.value.flatIds) closure.add(id)
				}

				yield* Effect.try({
					try: () => {
						const stored: StoredEvent = {
							tag: event.tag,
							payload: event.payload,
							backlinks: event.backlinks as Record<string, string>,
							occurredAt: DateTime.toEpochMillis(event.occurredAt),
						}
						const n = nextWriterSeq()
						const meta: StoredMeta = {
							tag: event.tag,
							occurredAt: DateTime.toEpochMillis(event.occurredAt),
							flatIds: [...closure],
							backlinkPaths: {},
							backlinks: event.backlinks as Record<string, string>,
							isReplicated: true,
							isSynced: true,
							persistedAt: DateTime.toEpochMillis(event.persistedAt ?? now),
							syncedAt: DateTime.toEpochMillis(now),
							writer,
							n,
						}
						kv.set(eventKey(event.id), JSON.stringify(stored))
						kv.set(metaKey(event.id), JSON.stringify(meta))
					},
					catch: (e) => new PersistedStorageError({ cause: e }),
				})
			})

		/**
		 * Fetch an event from a remote, and everything it descends from.
		 *
		 * The ancestor walk is new, and it is what makes the invariant in
		 * {@link insertReplicatedEvent} satisfiable by every caller rather than
		 * only by the replication planner. Before, this fetched exactly one event
		 * and inserted it with no parent check: lineage *queries* still worked
		 * because the sender's closure came along, so the gap stayed silent right
		 * up until something traversed a backlink and found nothing there.
		 *
		 * Recursion is bounded by DAG depth and each step short-circuits on an
		 * event already held, so a warm device costs one membership check per
		 * ancestor. Safe to run concurrently with itself: inserts are
		 * content-addressed and idempotent, so two walks meeting at a shared
		 * ancestor converge rather than conflict.
		 */
		const replicateFromRemote = (
			eventId: string
		): Effect.Effect<
			ReplicationResult,
			PersistedStorageError | ContentAddressMismatch | MissingCausalParent | InvalidBacklinkTag,
			Fetcher
		> =>
			Effect.gen(function* () {
				// Already local? No fetch needed.
				const existing = yield* Effect.try({
					try: () => readStored(eventId),
					catch: (e) => new PersistedStorageError({ cause: e }),
				})
				if (existing !== null) {
					return {
						_tag: "AlreadyExists" as const,
						event: {
							id: eventId,
							tag: existing.event.tag,
							payload: existing.event.payload,
							occurredAt: DateTime.makeUnsafe(existing.event.occurredAt),
							persistedAt: DateTime.makeUnsafe(existing.meta.persistedAt),
							backlinks: existing.event.backlinks,
						} as FetchEventResponse,
					}
				}

				// Fetch from remote (untrusted)
				const fetcher = yield* Fetcher
				const fetchedEvent = (yield* fetcher.fetchEvent(eventId)) as FetchEventResponse

				// Trust boundary: recompute the content address from the received
				// content and require it to equal the requested id. On mismatch,
				// reject — store nothing.
				const computed = hashEvent({
					tag: fetchedEvent.tag,
					payload: fetchedEvent.payload,
					occurredAt: fetchedEvent.occurredAt,
					backlinks: fetchedEvent.backlinks,
				})
				if (computed !== eventId) {
					return yield* Effect.fail(new ContentAddressMismatch({ requested: eventId, computed }))
				}

				// Parents first — depth-first, so the deepest ancestor lands before
				// anything that descends from it and every insert can derive its own
				// closure.
				yield* Effect.forEach(
					Object.values(fetchedEvent.backlinks as Record<string, string>),
					(parentId) => replicateFromRemote(parentId),
					{ concurrency: 1, discard: true }
				)

				yield* insertReplicatedEvent(fetchedEvent)

				return { _tag: "Fetched" as const, event: fetchedEvent }
			}).pipe(
				// Remote-origin fetch errors are wrapped as storage errors. Our own
				// ContentAddressMismatch and PersistedStorageError pass through.
				Effect.catchTags({
					EventNotFoundInRemoteError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					ChainValidationError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					MissingParentError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					PendingDependencyError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					DuplicateChainError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					SyncPersistenceError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					AuthorizationError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					ChainTooLargeError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					BacklinkTagMismatchError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
				})
			)

		// ================================================================
		// Append
		// ================================================================

		const append = <
			R extends SealedEventRegistry,
			Defined extends Record<string, string>,
			Required extends Record<string, string>,
		>(
			chain: DraftEventChain<R, Defined, Required>,
			options?: { readonly validatedAgainst?: FineGrainedContext<R> }
		): keyof Required extends never
			? Effect.Effect<AppendResult<R, Defined>, GraphStoreError | ChainExecutionError>
			: never =>
			Effect.gen(function* () {
				if (options?.validatedAgainst) {
					return yield* dieSeqUnsupported("append({ validatedAgainst })")
				}
				const emit = onMetric
				const start = emit === undefined ? 0n : yield* Clock.currentTimeNanos

				yield* ensureEmittable(
					eventRegistry,
					chain.nodes.map((n) => n.tag)
				)

				// occurredAt is part of the hash and must equal the stored value —
				// resolve `occurredAt ?? now` once and reuse for both.
				const now = yield* DateTime.now
				const occurredAts = chain.nodes.map((n) => n.occurredAt ?? now)

				// Canonically encode payloads via their declared Schema before
				// hashing, so DateTime/HashSet/etc. normalize identically.
				const encodedPayloads = yield* Effect.all(
					chain.nodes.map((node) =>
						Schema.encodeEffect(eventRegistry.events[node.tag].payload)(node.payload).pipe(
							Effect.mapError(
								(e) =>
									new ChainExecutionError({
										refName: node.name ?? node.tag,
										message: `Payload encoding failed for node "${node.name ?? node.tag}": ${String(e)}`,
									})
							)
						)
					)
				)

				// Resolve NodeRefs to ids, compute content-addressed ids, and build
				// namedIds — one topological pass.
				const ids: string[] = []
				const namedIds: Record<string, string> = {}
				const nameToId = new Map<string, string>()
				const resolvedNodes: Array<{
					name: string | null
					tag: string
					resolvedBacklinks: Record<string, string>
				}> = []

				for (let i = 0; i < chain.nodes.length; i++) {
					const node = chain.nodes[i]

					const resolvedBacklinks: Record<string, string> = {}
					for (const [key, value] of Object.entries(node.backlinks)) {
						if (isNodeRef(value)) {
							const resolvedId = nameToId.get(value.name)
							if (!resolvedId) {
								return yield* Effect.fail(
									new ChainExecutionError({
										refName: value.name,
										message:
											`Cannot resolve reference to "${value.name}" in node "${node.name}". ` +
											`The referenced node must be defined earlier in the chain.`,
									})
								)
							}
							resolvedBacklinks[key] = resolvedId
						} else if (isInputSlot(value)) {
							return yield* Effect.fail(
								new ChainExecutionError({
									refName: value.name,
									message:
										`Unsatisfied input slot "${value.name}" in node "${node.name}". ` +
										`Use provide() or compose() to satisfy all inputs before appending.`,
								})
							)
						} else if (value == null) {
							return yield* Effect.fail(
								new ChainExecutionError({
									refName: key,
									message:
										`Backlink "${key}" in node "${node.name ?? node.tag}" resolved to null. ` +
										`This usually means a ctx.refs reference pointed to a non-existent name.`,
								})
							)
						} else {
							resolvedBacklinks[key] = value as string
						}
					}

					const nodeId = hashEvent({
						tag: node.tag,
						payload: encodedPayloads[i],
						occurredAt: occurredAts[i],
						backlinks: resolvedBacklinks,
					})
					ids.push(nodeId)

					if (node.name !== null) {
						nameToId.set(node.name, nodeId)
						namedIds[node.name] = nodeId
					}

					resolvedNodes.push({
						name: node.name,
						tag: node.tag,
						resolvedBacklinks,
					})
				}

				const inChainIds = new Set(ids)

				// External parents must exist — read their metadata (flatIds and
				// backlinkPaths feed the children). This is the entire read cost of
				// an append: a handful of small `m:` keys, no store load, no index.
				const externalParentMeta = new Map<string, StoredMeta>()
				for (const node of resolvedNodes) {
					for (const parentId of Object.values(node.resolvedBacklinks)) {
						if (inChainIds.has(parentId)) continue
						if (externalParentMeta.has(parentId)) continue
						const meta = yield* Effect.try({
							try: () => readJson<StoredMeta>(kv, metaKey(parentId)),
							catch: (e) => new PersistedStorageError({ cause: e }),
						})
						if (Option.isNone(meta)) {
							return yield* Effect.fail(new MissingCausalParent({ id: parentId }))
						}
						externalParentMeta.set(parentId, meta.value)
					}
				}

				// Compute flat_ids and backlink_paths per node, in chain order.
				const flatIdsPerNode: string[][] = []
				const backlinkPathsPerNode: Array<Record<string, unknown>> = []

				for (let i = 0; i < resolvedNodes.length; i++) {
					const node = resolvedNodes[i]
					const parentIds = Object.values(node.resolvedBacklinks)

					let flatIds: string[] = [...parentIds]
					for (const parentId of parentIds) {
						if (inChainIds.has(parentId)) {
							const parentIndex = ids.indexOf(parentId)
							if (parentIndex >= 0 && parentIndex < i) {
								flatIds = [...flatIds, ...flatIdsPerNode[parentIndex]]
							}
						} else {
							flatIds = [...flatIds, ...(externalParentMeta.get(parentId)?.flatIds ?? [])]
						}
					}
					flatIdsPerNode.push(Array.from(new Set(flatIds)))

					const backlinkPaths: Record<string, unknown> = {}
					for (const [key, parentId] of Object.entries(node.resolvedBacklinks)) {
						let parentTag: string
						let parentBP: Record<string, unknown>

						if (inChainIds.has(parentId)) {
							const parentIndex = ids.indexOf(parentId)
							parentTag = resolvedNodes[parentIndex].tag
							parentBP =
								parentIndex >= 0 && parentIndex < i ? backlinkPathsPerNode[parentIndex] : {}
						} else {
							const meta = externalParentMeta.get(parentId)
							parentTag = meta?.tag ?? ""
							parentBP = (meta?.backlinkPaths ?? {}) as Record<string, unknown>
						}

						backlinkPaths[key] = backlinkPathEntry(
							eventRegistry.events[node.tag]?.backlinks[key],
							parentId,
							parentTag,
							parentBP
						)
					}
					backlinkPathsPerNode.push(backlinkPaths)
				}

				// Rules see the backlinks reads will present: an added key the
				// writer omitted is derived first.
				const effectiveBacklinks = yield* migrator.derivePending(
					resolvedNodes.map((node, i) => ({
						id: ids[i],
						tag: node.tag,
						encodedPayload: encodedPayloads[i],
						encodedBacklinks: node.resolvedBacklinks,
						occurredAt: occurredAts[i],
						ancestorClosure: flatIdsPerNode[i],
					}))
				)
				const commutativityNodes = resolvedNodes.map((node, i) => ({
					id: ids[i],
					tag: node.tag,
					backlinks: effectiveBacklinks[i],
					backlinkPaths: backlinkPathsPerNode[i],
					ancestorClosure: flatIdsPerNode[i],
				}))
				// A backlink naming a real id of the wrong tag — the 2026-11-08
				// incident was minted right here, on the phone, by an `asEventId`
				// cast on a route param. A target not yet replicated locally is
				// skipped, not failed: see `enforceBacklinkTags`.
				yield* enforceBacklinkTags(eventRegistry, commutativityNodes, commutativityReader)
				// Enforce commutativity rules.
				yield* enforceCommutativity(eventRegistry, commutativityNodes, commutativityReader)

				// Write phase — fully synchronous, so within this JS runtime the
				// existence check and the writes cannot interleave with another
				// append. Across runtimes no coordination is needed: identical ids
				// are identical content (convergence), and distinct ids write
				// distinct keys.
				//
				// Idempotence: an id that already exists is skipped entirely.
				// Crash consistency: `e:` first, `m:` last — `m:` is the commit.
				const nowMillis = DateTime.toEpochMillis(now)
				// The write phase's `m:` sets publish the arrivals synchronously,
				// through the index listener; count only this append's.
				if (emit !== undefined) published = { n: 0, nanos: 0n }
				const insertedIds = yield* Effect.try({
					try: () => {
						const inserted: string[] = []
						for (let i = 0; i < resolvedNodes.length; i++) {
							const id = ids[i]
							if (kv.contains(metaKey(id))) continue
							const n = nextWriterSeq()

							const stored: StoredEvent = {
								tag: resolvedNodes[i].tag,
								payload: encodedPayloads[i],
								backlinks: resolvedNodes[i].resolvedBacklinks,
								occurredAt: DateTime.toEpochMillis(occurredAts[i]),
							}
							const meta: StoredMeta = {
								tag: resolvedNodes[i].tag,
								occurredAt: DateTime.toEpochMillis(occurredAts[i]),
								flatIds: flatIdsPerNode[i],
								backlinkPaths: backlinkPathsPerNode[i],
								backlinks: resolvedNodes[i].resolvedBacklinks,
								isReplicated: false,
								isSynced: false,
								persistedAt: nowMillis,
								syncedAt: nowMillis,
								writer,
								n,
							}
							kv.set(eventKey(id), JSON.stringify(stored))
							kv.set(metaKey(id), JSON.stringify(meta))
							inserted.push(id)
						}
						return inserted
					},
					catch: (e) => new PersistedStorageError({ cause: e }),
				})

				if (emit !== undefined) {
					const label = yield* resolveCallLabel
					yield* report(emit, "APPEND", label, start, 0, insertedIds.length)
					if (published.n > 0) {
						emit({
							op: "PUBLISH",
							label,
							ms: elapsedMs(0n, published.nanos),
							scanned: subscribers,
							hits: published.n,
						})
					}
				}

				// Branded-type coercion: event ids are content-addressed strings
				// (`EventHash.ts`), not schema-validated at this boundary, and
				// `EventIdBrand<T>`'s brand is a pure compile-time marker (no runtime
				// tag to check) — there is nothing to decode. Same as Sqlite's append
				// (take 5): `Brand.nominal<EventIdBrand<...>>()` doesn't apply either,
				// since its `Unbranded<X>` doesn't resolve back to plain `string` when
				// X's Tag parameter is a union.
				return {
					ids: ids as unknown as ReadonlyArray<EventIdBrand<keyof R["events"] & string>>,
					namedIds: namedIds as {
						readonly [K in keyof Defined & string]: EventIdBrand<Defined[K]>
					},
					insertedIds: insertedIds as unknown as ReadonlyArray<
						EventIdBrand<keyof R["events"] & string>
					>,
					lastSequenceNumber: 0 as SequenceNumber,
				}
				// TS limitation, re-confirmed after take 4's EventRegistry/
				// ChainBacklinks tightening (TS2322): append's return type is
				// `keyof Required extends never ? Effect<AppendResult<R, Defined>,
				// ...> : never` — conditional on the caller's own Defined/Required,
				// which this one shared implementation cannot narrow to. Same family
				// as Postgres/Sqlite's append (takes 2/3/4/5).
				// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
			}) as any

		// ================================================================
		// Deletion (device growth bound; see EventStore.deleteEvents)
		// ================================================================

		/** Per tag, the tags that may backlink it: where its descendants are. */
		const childTags = childTagsByParent(eventRegistry)

		/**
		 * Checks against the index, then removes `m:` (the commit record: the
		 * event is gone for every reader the moment it is) and then `e:`, per
		 * event, descendants first — MMKV has no transaction, so a crash
		 * midway leaves only whole deletions and never an event whose parent
		 * is gone. A crash between the two writes leaves an invisible `e:`
		 * orphan, which a retry of the same ids removes.
		 *
		 * The descendant check visits only the tag buckets that may hold a
		 * child of a candidate's tag (none for a location fix or a draft: no
		 * event backlinks either), plus any tag this build does not know.
		 * Bound: those buckets' entries × their `flatIds`, once per call.
		 * Time: ~2 index map reads and 2 KV removes per event (MMKV ≈ tens of
		 * µs each on a Nokia 3.1), so a 500-event batch is ~50 ms.
		 */
		const deleteEvents = (
			eventIds: ReadonlyArray<string>
		): Effect.Effect<number, EventDeletionRefused | PersistedStorageError> =>
			Effect.gen(function* () {
				const emit = onMetric
				const start = emit === undefined ? 0n : yield* Clock.currentTimeNanos
				const idx = yield* readyIndex
				const deleting = new Set(eventIds)
				const entries = [...deleting].flatMap((id) => {
					const entry = idx.byId.get(id)
					return entry === undefined ? [] : [entry]
				})
				const candidateTags = new Set(entries.map((entry) => entry.tag))
				const bucketTags = [
					...new Set([
						...[...candidateTags].flatMap((tag) => [...(childTags.get(tag) ?? [])]),
						...[...idx.byTag.keys()].filter((tag) => eventRegistry.events[tag] === undefined),
					]),
				]
				const visited = bucketTags.flatMap((tag) => [...(idx.byTag.get(tag)?.values() ?? [])])
				const withDescendants = new Set(
					visited
						.filter((entry) => !deleting.has(entry.id))
						.flatMap((entry) => entry.flatIds.filter((id) => deleting.has(id)))
				)
				const refusal = refusalOf(
					entries.map((entry) => ({
						id: entry.id,
						tag: entry.tag,
						pending: !entry.isReplicated && !entry.isSynced && !localOnly.has(entry.tag),
					})),
					withDescendants
				)
				if (refusal !== null) return yield* refusal

				yield* Effect.try({
					try: () => {
						descendantsFirst(entries).forEach((entry) => {
							kv.remove(metaKey(entry.id))
							kv.remove(eventKey(entry.id))
							// The listener upserts too (MMKV fires on delete); this keeps
							// the index right even where a delete is not notified.
							upsertIndexEntry(idx, metaKey(entry.id))
						})
						// Orphan payloads of an interrupted earlier deletion.
						eventIds
							.filter((id) => !idx.byId.has(id))
							.forEach((id) => {
								kv.remove(eventKey(id))
							})
					},
					catch: (e) => new PersistedStorageError({ cause: e }),
				})
				if (emit !== undefined) {
					const label = yield* resolveCallLabel
					yield* report(emit, "DELETE", label, start, visited.length, entries.length)
				}
				return entries.length
			})

		// ================================================================
		// Assemble — remaining methods land in subsequent TDD cycles
		// ================================================================

		if (options?.warmIndex) {
			if (onMetric === undefined) ensureIndex()
			else yield* Effect.orDie(readyIndex)
		}

		return {
			registry: eventRegistry,
			getLatestSequenceNumber: dieSeqUnsupported("getLatestSequenceNumber"),
			getById,
			queryStream,
			queryEncodedStream,
			queryCount,
			// TS limitation, re-confirmed after take 4's EventRegistry/
			// ChainBacklinks tightening (TS2322): the store's EventStore.subscribe
			// member is typed per concrete filter tuple F (`TagsFromFilters<Reg,
			// Filters>`), but this factory builds one implementation shared by every
			// caller's F, so its return (over the full `keyof Reg["events"] &
			// string`) cannot narrow to the caller's own F without this cast. Same
			// family as Postgres/Sqlite's subscribe (takes 2/3/4/5).
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
			subscribe: subscribe as any,
			subscribeToLatestSequence: dieSeqUnsupported("subscribeToLatestSequence"),
			// No sequence numbers, so no contexts and no conflict check: pinned and
			// advisory filters (LineageEventFilter.advisory) are only reads here.
			captureContext: () => dieSeqUnsupported("captureContext"),
			getPendingLocalEvents,
			getPendingChains,
			append,
			insertReplicatedEvent,
			markEventsSynced,
			recordSyncFailure,
			getParkedEvents,
			unparkEvents,
			scopeProgress,
			localStats,
			deleteEvents,
			replicateFromRemote,
		}
	})

// ============================================================================
// Layer factories
// ============================================================================

export interface KVStoreLayerOptions extends KVStoreOptions {
	/** The listenable KV instance backing the store (e.g. an MMKV adapter). */
	readonly kv: ListenableKV
}

/**
 * Layer providing EventStore, EventStoreReader, and EventStoreWriter backed
 * by a listenable key-value store (MMKV on mobile).
 */
export const KVStoreLayer = (registry: SealedEventRegistry, options: KVStoreLayerOptions) => {
	const base = Layer.effect(EventStore, make(registry, options)).pipe(
		Layer.provide(ListenableKVLayerFrom(options.kv))
	)
	return Layer.mergeAll(
		base,
		projectLayer(base, EventStore, EventStoreReader, (store) => ({
			registry: store.registry,
			getLatestSequenceNumber: store.getLatestSequenceNumber,
			getById: store.getById,
			queryStream: store.queryStream,
			queryEncodedStream: store.queryEncodedStream,
			queryCount: store.queryCount,
			subscribe: store.subscribe,
			subscribeToLatestSequence: store.subscribeToLatestSequence,
			captureContext: store.captureContext,
			getPendingLocalEvents: store.getPendingLocalEvents,
			getPendingChains: store.getPendingChains,
		})),
		projectLayer(base, EventStore, EventStoreWriter, (store) => ({
			registry: store.registry,
			append: store.append,
			replicateFromRemote: store.replicateFromRemote,
			insertReplicatedEvent: store.insertReplicatedEvent,
			markEventsSynced: store.markEventsSynced,
		}))
	)
}

/**
 * Standalone read-side layer over a KV-backed store. State lives in the KV,
 * so independent reader/writer layers over the same instance stay consistent.
 */
export const KVReaderLayer = (registry: SealedEventRegistry, options: KVStoreLayerOptions) =>
	projectLayer(
		Layer.effect(EventStore, make(registry, options)).pipe(
			Layer.provide(ListenableKVLayerFrom(options.kv))
		),
		EventStore,
		EventStoreReader,
		(store) => ({
			registry: store.registry,
			getLatestSequenceNumber: store.getLatestSequenceNumber,
			getById: store.getById,
			queryStream: store.queryStream,
			queryEncodedStream: store.queryEncodedStream,
			queryCount: store.queryCount,
			subscribe: store.subscribe,
			subscribeToLatestSequence: store.subscribeToLatestSequence,
			captureContext: store.captureContext,
			getPendingLocalEvents: store.getPendingLocalEvents,
			getPendingChains: store.getPendingChains,
		})
	)

/**
 * Standalone write-side layer over a KV-backed store — the shape the headless
 * runtime uses: append-only, never builds the read index.
 */
export const KVWriterLayer = (registry: SealedEventRegistry, options: KVStoreLayerOptions) =>
	projectLayer(
		Layer.effect(EventStore, make(registry, options)).pipe(
			Layer.provide(ListenableKVLayerFrom(options.kv))
		),
		EventStore,
		EventStoreWriter,
		(store) => ({
			registry: store.registry,
			append: store.append,
			replicateFromRemote: store.replicateFromRemote,
			insertReplicatedEvent: store.insertReplicatedEvent,
			markEventsSynced: store.markEventsSynced,
		})
	)
