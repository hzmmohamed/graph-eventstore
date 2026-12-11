/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Sequenced } from "./StoreCapabilities.js"
import * as Arr from "effect/Array"
import {
	DateTime,
	Duration,
	Effect,
	Fiber,
	HashSet,
	Latch,
	Metric,
	Option,
	pipe,
	PubSub,
	Queue,
	Ref,
	Stream,
	SubscriptionRef,
	TxQueue,
} from "effect"

import { WideEvent, withWideEvent } from "effect-wide-event"

import { or } from "./Filter.js"
import { EventStoreReader, UndecodableEvent } from "./EventStore.js"
import { ownPositions, sequencePosition, sequenceRange } from "./Position.js"
import { makeLineageEventFilter } from "./LineageEventFilter.js"
import { ProjectorLeaseLostError, runWhileLeased } from "./ProjectorLease.js"
import { projectorSetupHash, runGatedSetup } from "./ProjectorSetup.js"
import { retryTransient } from "./TransientError.js"
import { trace } from "./ProjectorTrace.js"
import {
	advanceCheckpoint,
	CHECKPOINT_TABLE_DDL,
	claimCheckpointEpoch,
	leaseKey as projectorLeaseKey,
	markFreshness,
	notifyAdvanced,
} from "./projector/Checkpoint.js"
import * as Undecodable from "./projector/Undecodable.js"
import { bindableArray } from "./projector/Emit.js"
import * as CatchUp from "./projector/CatchUp.js"
import type { CatchUpUnit } from "./projector/CatchUp.js"
import {
	make as makeFeedConsumer,
	runQueueProducer,
	withBatchPermit,
} from "./projector/Consumer.js"
import { EventFeed, isUndecodable } from "./projector/Feed.js"
import type { Summary as UndecodableSummary } from "./projector/Undecodable.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { EventNotFoundError, PersistedStorageError } from "./StoreErrors.js"
import type { LiveEventNode } from "./GraphNode.js"
import type { LineageEventFilter } from "./LineageEventFilter.js"
import type { Context, Schema as S } from "effect"
import type * as SqlError from "effect/sql/SqlError"

/**
 * Last error encountered by a projector's event handler.
 */
export interface ProjectorLastError {
	readonly message: string
	readonly stack: string
	readonly eventTag: string
	readonly eventSeq: number
	readonly occurredAt: string
}

/**
 * A fully built relational projector with metadata, execution, and observability
 */
export interface BuiltRelationalProjector {
	/** Unique identifier for this projector */
	readonly id: string
	/** Human-readable name */
	readonly name: string
	/** Description of what this projector does */
	readonly description: string
	/** Event types this projector subscribes to */
	readonly eventTags: readonly string[]

	/** Execute the projector (subscribes to events and projects them) */
	readonly execute: Effect.Effect<
		void,
		SqlError.SqlError | PersistedStorageError | EventNotFoundError | ProjectorLeaseLostError,
		EventStoreReader | Sequenced | SqlClient.SqlClient
	>

	/** Metrics exported by this projector */
	readonly metrics: {
		/** Counter for total events processed */
		readonly eventsProcessed: Metric.Counter<number>
		/** Counter for events that failed to process */
		readonly eventsFailed: Metric.Counter<number>
		/** Gauge: events behind head sequence number */
		readonly lag: Metric.Gauge<number>
	}

	/** Get the last handler error, if any. Cleared on next successful handler. */
	readonly getLastError: Effect.Effect<Option.Option<ProjectorLastError>>

	/**
	 * The events this process skipped because the store could not decode them
	 * (`projector/Undecodable.ts`). Absent on projectors that never skip.
	 */
	readonly getUndecodable?: Effect.Effect<UndecodableSummary>

	/** Get the current checkpoint (last processed sequence number) */
	readonly getCheckpoint: Effect.Effect<number, SqlError.SqlError, SqlClient.SqlClient>

	/** Get the current lag (difference between latest event and checkpoint) */
	readonly getLag: Effect.Effect<
		number,
		SqlError.SqlError | PersistedStorageError | EventNotFoundError,
		EventStoreReader | Sequenced | SqlClient.SqlClient
	>

	/**
	 * Push-based stream of checkpoint updates.
	 *
	 * Emits `null` initially (projector not yet started), then switches to
	 * emitting checkpoint sequence numbers once execute begins. Uses a Queue
	 * with sliding strategy (capacity 1), so slow consumers always see the
	 * latest value.
	 *
	 * The stream fails if the projector's execute fiber dies, ensuring
	 * consumers are notified of projector failures rather than silently
	 * hanging on a stream that will never emit again.
	 *
	 * This is a plain Stream — no need to wait for execute before subscribing.
	 */
	readonly checkpointStream: Stream.Stream<number | null, unknown>
}

/**
 * A SQL client wrapper that sets the search_path before each query.
 * This ensures queries run in the correct schema regardless of connection pooling.
 */
export type SchemaSqlClient = SqlClient.SqlClient

/**
 * Transaction wrapper that sets search_path at the transaction level.
 *
 * This function type represents a projector-specific transaction wrapper that ensures
 * all queries within a transaction execute in the correct PostgreSQL schema.
 */
export type WithSchemaTransaction = <A, E, R>(
	effect: Effect.Effect<A, E, R>
) => Effect.Effect<A, E | SqlError.SqlError, R>

/**
 * Creates a SQL client wrapper that sets search_path before each query.
 *
 * **IMPORTANT - Schema Isolation Strategy:**
 *
 * PostgreSQL's `search_path` is session-scoped, not transaction-scoped. In connection
 * pooling environments, this creates a race condition where multiple projectors sharing
 * the same connection pool can interfere with each other's schema context.
 *
 * **The Problem:**
 * When using `sql.withTransaction(...)`, the transaction machinery in `@effect/sql` cannot
 * be intercepted by a Proxy. This means:
 *
 * 1. A transaction started via `sql.withTransaction` uses the connection's current `search_path`
 * 2. If another projector modified `search_path` on that connection, queries go to the wrong schema
 * 3. The Proxy's `apply` handler only intercepts direct tagged-template calls, not method calls
 *
 * **The Solution:**
 * We use a two-part strategy:
 *
 * 1. **For non-transactional queries**: Use this `makeSchemaSql` Proxy to set `search_path`
 *    before each query via the `apply` handler
 *
 * 2. **For transactional queries**: Use `withSchemaTransaction` (see below) which sets
 *    `search_path` at the START of the transaction using `SET LOCAL search_path`. The
 *    `LOCAL` keyword ensures the setting is transaction-scoped and automatically reverts
 *    when the transaction ends.
 *
 * **When the schema is "public":**
 * Returns the original client unchanged since PostgreSQL defaults to the public schema.
 *
 * **Otherwise:**
 * Returns a Proxy that prepends `SET search_path TO <schema>, public` before every
 * tagged-template SQL call. This ensures non-transactional queries target the correct
 * schema regardless of connection pool state.
 *
 * @param sql - The original SqlClient instance
 * @param schema - The PostgreSQL schema name for this projector
 * @returns A proxied SqlClient that sets search_path before each query (if schema !== "public")
 */
/**
 * A tagged-template parameter as `@effect/sql-pg` can bind it.
 *
 * `PgConnection.ts` infers a parameter's Postgres type from `instanceof Date`
 * (binds `timestamptz`) but has no case for an Effect `DateTime.Utc` — a gap
 * in `@effect/sql-pg` (confirmed still present in 4.2.1, 2026-12-10), not a
 * RouteLab type — so interpolating one
 * raises `PgTypesCodecError: Cannot infer a PostgreSQL type for
 * DateTime.Utc(...)`. `LiveEventNode.occurredAt` (`GraphNode.ts`) and decoded
 * `S.DateTimeUtc` payload fields are `DateTime.Utc`, and old-builder handlers
 * interpolate them straight into `sql`/`schemaSql` calls (e.g.
 * `ProjectMembershipsProjector`'s `UserAccountCreated` handler binding
 * `event.occurredAt`), so every handler hits this. Converts one level into
 * an array too, for a row of values built from event fields, and binds an
 * array the driver cannot type from its elements (numbers mixing int4,
 * int8 and float8) as its Postgres literal (`bindableArray`).
 */
const toSqlScalar = (value: unknown): unknown =>
	DateTime.isDateTime(value) ? new Date(DateTime.toEpochMillis(value)) : value

const toSqlParam = (value: unknown): unknown =>
	Array.isArray(value) ? bindableArray(value.map(toSqlScalar)) : toSqlScalar(value)

/**
 * Wraps a SqlClient so every tagged-template call runs its interpolated
 * values through {@link toSqlParam} first. Applied once where the old
 * builders obtain their `SqlClient.SqlClient` (before deriving `schemaSql`
 * and `withSchemaTransaction` from it), so every handler's `sql`/`schemaSql`
 * parameter is DateTime-safe without touching each handler.
 */
const makeDateTimeSafeSql = (sql: SqlClient.SqlClient): SqlClient.SqlClient => {
	const handler: ProxyHandler<SqlClient.SqlClient> = {
		apply: (target, _thisArg, args) => {
			const [strings, ...values] = args as [TemplateStringsArray, ...unknown[]]
			return Reflect.apply(target, sql, [strings, ...values.map(toSqlParam)])
		},
		get: (target, prop) => Reflect.get(target, prop),
	}
	return new Proxy(sql, handler) as SqlClient.SqlClient
}

const makeSchemaSql = (sql: SqlClient.SqlClient, schema: string): SchemaSqlClient => {
	if (schema === "public") {
		return sql
	}

	const handler: ProxyHandler<SqlClient.SqlClient> = {
		apply: (_target, _thisArg, args) => {
			const [strings, ...values] = args as [TemplateStringsArray, ...unknown[]]
			return sql.withTransaction(
				sql`SET LOCAL search_path TO ${sql.literal(schema)}, public`.pipe(
					Effect.andThen(
						pipe(
							sql(strings, ...values),
							// TODO: figure out a better way to log here, especially in production
							Effect.tapErrorTag("SqlError", (e) => Effect.logError("Error in sql statement", e)),
							Effect.annotateLogs("pg_schema", schema)
						)
					)
				)
			)
		},
		get: (target, prop) => {
			return Reflect.get(target, prop)
		},
	}

	return new Proxy(sql, handler) as SchemaSqlClient
}

/**
 * Creates a transaction wrapper that sets search_path at the transaction level.
 *
 * **Why this is necessary:**
 *
 * The `makeSchemaSql` Proxy cannot intercept `sql.withTransaction(...)` calls because
 * `withTransaction` is a method, not a tagged-template function call. This means that
 * even if you use `schemaSql` inside a transaction, the transaction itself was started
 * with the original `sql` client, which may have the wrong `search_path` set by another
 * projector using the same connection from the pool.
 *
 * **How this works:**
 *
 * 1. Wraps the user's effect with `SET LOCAL search_path TO <schema>, public`
 * 2. The `LOCAL` keyword makes this setting transaction-scoped (auto-reverts on commit/rollback)
 * 3. All queries within the transaction execute in the correct schema
 * 4. When the transaction ends, PostgreSQL automatically restores the previous search_path
 *
 * **Usage:**
 *
 * ```typescript
 * // Projector handlers receive this as a parameter
 * const handler = (event, sql, schemaSql, schema, withSchemaTransaction) =>
 *   withSchemaTransaction(Effect.gen(function* () {
 *     // All queries here execute in the projector's schema
 *     yield* sql`INSERT INTO my_table ...`
 *     yield* sql`UPDATE another_table ...`
 *   }))
 * ```
 *
 * **RelationalProjector:** Automatically wraps all handler execution with this
 * **FreeRelationalProjector:** Passes this to the handler function for manual use
 *
 * @param sql - The original SqlClient instance
 * @param schema - The PostgreSQL schema name for this projector
 * @returns A function that wraps effects in a schema-isolated transaction
 */
const makeWithSchemaTransaction = (
	sql: SqlClient.SqlClient,
	schema: string
): WithSchemaTransaction => {
	if (schema === "public") {
		// For public schema, no need to set search_path
		return (effect) => sql.withTransaction(effect)
	}

	return (effect) =>
		sql.withTransaction(
			sql`SET LOCAL search_path TO ${sql.literal(schema)}, public`.pipe(Effect.andThen(effect))
		)
}

/**
 * The gap filler's tail (projector runtime plan, 2026-10-15). The gap filler
 * hears only events of tags the registry knows, so a store whose newest events
 * are of tags since removed (dev has `OnboardCoverageAssertedForRoute`, …), or
 * rows that do not decode, left the checkpoint below the head for good. While
 * the gap filler runs, every second: when no event of the projector's own tags
 * lies in `(checkpoint, frontier]` (`ownSkipped` discounts own events already
 * skipped as unreadable), the checkpoint advances to the store's safe frontier
 * (its head on a store without one), with a warning naming the unknown tags
 * it passed. Nothing can still be inserted at or below the safe frontier.
 */
const advanceToFrontierEverySecond = <E, R>(options: {
	readonly store: Context.Service.Shape<typeof EventStoreReader>
	readonly sequenced: Sequenced["Service"]
	readonly projectorName: string
	readonly filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>
	readonly checkpoint: Effect.Effect<number>
	readonly ownSkipped?: (after: number, upTo: number) => Effect.Effect<number>
	readonly advance: (seq: number) => Effect.Effect<void, E, R>
}) =>
	Effect.gen(function* () {
		const { store, sequenced } = options
		const frontier = yield* sequenced.head.current
		const checkpoint = yield* options.checkpoint
		if (frontier <= checkpoint) return
		const own = yield* ownPositions(
			store.count(or(...options.filters), sequenceRange({ after: checkpoint, upTo: frontier }))
		)
		const skipped =
			options.ownSkipped === undefined ? 0 : yield* options.ownSkipped(checkpoint, frontier)
		if (own - skipped > 0) return
		yield* Undecodable.warnUnregistered(sequenced, options.projectorName, checkpoint, frontier)
		yield* options.advance(frontier)
	}).pipe(Effect.delay("1 second"), Effect.forever)

/** An old builder's declared setup identity (`withSetupIdentity`). */
export interface SetupIdentity {
	readonly revision: number
	/** The tables its setup creates, unqualified. */
	readonly tables: ReadonlyArray<string>
	/**
	 * The replay generation, the old builders' `.version`: raise it (from
	 * none, 1) when rows already projected must be projected again — a new
	 * column the handlers fill, a fixed handler. The next setup (the
	 * backfill's) then truncates `tables`, resets the checkpoint and reports
	 * a replay, which the backfill runs before stepping every unit
	 * (`apps/projectors-drain/src/programs.ts`). Without it, a changed setup
	 * only re-runs its DDL.
	 */
	readonly replay?: number
}

/** What the setup hash covers: the declared identity, or (without one) the setup's source text. */
const setupSourceOf = (
	identity: SetupIdentity | undefined,
	setupFn: { toString(): string } | undefined
) =>
	identity === undefined
		? (setupFn?.toString() ?? "")
		: `identity r${identity.revision}${identity.replay === undefined ? "" : ` replay g${identity.replay}`}: ${[...identity.tables].sort().join(", ")}`

const setupHashOf = (
	schema: string,
	projectorId: string,
	identity: SetupIdentity | undefined,
	setupFn: { toString(): string } | undefined
) =>
	projectorSetupHash({
		schema,
		projectorId,
		setupSource: setupSourceOf(identity, setupFn),
		builderDdl: CHECKPOINT_TABLE_DDL.join(";\n"),
	})

/**
 * Runs a projector's setup, and the checkpoint table DDL, through
 * {@link runGatedSetup}: skipped (no DDL, no exclusive locks) when the setup's
 * source text is unchanged since it last ran against this schema.
 *
 * The hash covers the setup function's own source text, so a setup must keep
 * its DDL inside its body: a change to a helper it calls is not noticed.
 */
const runProjectorSetup = (
	sql: SqlClient.SqlClient,
	schemaSql: SchemaSqlClient,
	schema: string,
	projectorId: string,
	identity: SetupIdentity | undefined,
	setupFn:
		| ((
				sql: SqlClient.SqlClient,
				schemaSql: SchemaSqlClient,
				schema: string
		  ) => Effect.Effect<
				void,
				EventNotFoundError | PersistedStorageError | ProjectorLeaseLostError | SqlError.SqlError,
				never
		  >)
		| undefined,
	/** The unit's lease key, for a replay to wait on; none when the caller holds the lease (the runner). */
	leaseKey: Option.Option<string> = Option.none()
) =>
	runGatedSetup({
		schema,
		projectorId,
		setupHash: setupHashOf(schema, projectorId, identity, setupFn),
		...(identity?.replay === undefined
			? {}
			: {
					replay: {
						generation: identity.replay,
						tables: identity.tables,
						...Option.match(leaseKey, { onNone: () => ({}), onSome: (key) => ({ leaseKey: key }) }),
					},
				}),
		apply: Effect.gen(function* () {
			if (setupFn) {
				yield* setupFn(sql, schemaSql, schema)
			}
			yield* Effect.forEach(CHECKPOINT_TABLE_DDL, (statement) => sql.unsafe(statement), {
				discard: true,
			})
		}),
	})

/**
 * Runtime configuration (loosely typed for internal use)
 * Type safety is enforced at the builder type parameter level
 */
/**
 * An effect that extracts additional wide event fields from an event.
 * Called by the framework before each handler invocation.
 * Return a Record of key-value pairs to merge into the wide event.
 */
/**
 * An effect that extracts additional wide event fields from an event.
 * Called by the framework before each handler invocation.
 * May use EventStoreReader to resolve context (e.g. org ID from ancestors).
 * Errors are caught by the framework — a failing context function
 * does not block handler execution.
 */
export type WideEventContextFn<Reg extends SealedEventRegistry> = (
	event: LiveEventNode<Reg, keyof Reg["events"] & string>
) => Effect.Effect<
	Record<string, unknown>,
	PersistedStorageError | EventNotFoundError,
	EventStoreReader
>

interface RuntimeConfig<
	Reg extends SealedEventRegistry,
	EventTags extends readonly (keyof Reg["events"] & string)[],
	Id extends string = string,
> {
	readonly id: Id | undefined
	readonly name: string | undefined
	readonly description?: string
	readonly schema: string
	readonly eventTags: EventTags
	readonly setupIdentity?: SetupIdentity
	readonly setupFn?: (
		sql: SqlClient.SqlClient,
		schemaSql: SchemaSqlClient,
		schema: string
	) => Effect.Effect<
		void,
		EventNotFoundError | PersistedStorageError | ProjectorLeaseLostError | SqlError.SqlError,
		never
	>
	readonly handlers: Partial<
		Record<
			EventTags[number],
			(
				event: LiveEventNode<Reg, EventTags[number]>,
				sql: SqlClient.SqlClient,
				schemaSql: SchemaSqlClient,
				schema: string
			) => Effect.Effect<
				void,
				// A handler commonly decodes nested schemas out of the payload
				// (`S.decodeUnknown`/`S.decode`), whose failure is caught below
				// (`Effect.catchTag("SchemaError", …)`) and turned into a skipped,
				// logged, checkpoint-advancing event rather than a projector crash.
				| S.SchemaError
				| EventNotFoundError
				| PersistedStorageError
				| ProjectorLeaseLostError
				| SqlError.SqlError,
				never
			>
		>
	>
	readonly wideEventContextFn?: WideEventContextFn<Reg>
}

/**
 * Relational Projector Builder
 *
 * Provides a fluent builder API for creating relational projectors that subscribe
 * to event streams and project them into SQL tables with automatic schema isolation.
 *
 * **Schema Isolation:**
 * All handler executions are automatically wrapped in `withSchemaTransaction`, which
 * sets `SET LOCAL search_path` at the transaction start. This ensures that queries
 * within transactions execute in the correct schema, even with connection pooling.
 *
 * @example
 * ```typescript
 * const projector = RelationalProjector.for(eventsRegistry)
 *   .withId("network_model_projector")
 *   .withName("Network Model Projector")
 *   .withSchema("network_model") // Tables created in network_model schema
 *   .description("Projects network model events into relational tables")
 *   .events(["NetworkModelCreated", "TerminalDocumented"])
 *   .setup((sql, schemaSql, schema) => Effect.gen(function* () {
 *     // sql - regular client (public schema, for extensions)
 *     yield* sql`CREATE EXTENSION IF NOT EXISTS postgis`
 *     // schemaSql - sets search_path to schema before each non-transactional query
 *     yield* schemaSql`CREATE TABLE IF NOT EXISTS terminals (...)`
 *   }))
 *   .handle("NetworkModelCreated", (event, sql, schemaSql, schema) =>
 *     // Handlers are automatically wrapped in schema-isolated transactions
 *     // All queries here execute in the 'network_model' schema
 *     schemaSql`INSERT INTO network_models ...`
 *   )
 *   .handle("TerminalDocumented", (event, sql, schemaSql, schema) =>
 *     schemaSql`INSERT INTO terminals ...`
 *   )
 *   .build()
 *
 * // Later, execute the projector
 * yield* projector.execute
 *
 * // Or query its state
 * const checkpoint = yield* projector.getCheckpoint
 * const lag = yield* projector.getLag
 * ```
 */
export class RelationalProjectorBuilder<
	Reg extends SealedEventRegistry,
	EventTags extends readonly (keyof Reg["events"] & string)[] = readonly [],
	HasId extends boolean = false,
	HasName extends boolean = false,
	/** The id, literal from `withId` (placement tables key on it). */
	Id extends string = string,
> {
	private constructor(
		private readonly registry: Reg,
		private readonly config: RuntimeConfig<Reg, EventTags, Id>
	) {}

	/**
	 * Create a new projector builder for a given event registry
	 */
	static for<Reg extends SealedEventRegistry>(
		registry: Reg
	): RelationalProjectorBuilder<Reg, [], false, false> {
		return new RelationalProjectorBuilder(registry, {
			id: undefined,
			name: undefined,
			schema: "public",
			eventTags: [],
			handlers: {},
		})
	}

	/**
	 * Set the projector ID (used for checkpoint management) - REQUIRED
	 */
	withId<const NewId extends string>(
		projectorId: NewId
	): RelationalProjectorBuilder<Reg, EventTags, true, HasName, NewId> {
		return new RelationalProjectorBuilder<Reg, EventTags, true, HasName, NewId>(this.registry, {
			...this.config,
			id: projectorId,
		})
	}

	/**
	 * Set a human-readable name for the projector - REQUIRED
	 */
	withName(projectorName: string): RelationalProjectorBuilder<Reg, EventTags, HasId, true, Id> {
		return new RelationalProjectorBuilder(this.registry, {
			...this.config,
			name: projectorName,
		})
	}

	/**
	 * Set the schema where projection tables will be created.
	 * If not called, defaults to "public".
	 *
	 * When a schema is set:
	 * - The schema is auto-created if it doesn't exist (unless "public")
	 * - schemaSql client sets search_path to [schema, public] before each query
	 * - PostGIS and other extensions in public remain accessible
	 */
	withSchema(schemaName: string): RelationalProjectorBuilder<Reg, EventTags, HasId, HasName, Id> {
		return new RelationalProjectorBuilder(this.registry, {
			...this.config,
			schema: schemaName,
		})
	}

	/**
	 * Set a description of what the projector does
	 */
	description(desc: string): RelationalProjectorBuilder<Reg, EventTags, HasId, HasName, Id> {
		return new RelationalProjectorBuilder(this.registry, {
			...this.config,
			description: desc,
		})
	}

	/**
	 * Specify which event types to subscribe to
	 */
	events<const NewEventTags extends readonly (keyof Reg["events"] & string)[]>(
		eventTags: NewEventTags
	): RelationalProjectorBuilder<Reg, NewEventTags, HasId, HasName, Id> {
		return new RelationalProjectorBuilder(this.registry, {
			id: this.config.id,
			name: this.config.name,
			description: this.config.description,
			schema: this.config.schema,
			eventTags,
			...(this.config.setupIdentity === undefined
				? {}
				: { setupIdentity: this.config.setupIdentity }),
			setupFn: this.config.setupFn,
			handlers: {},
		})
	}

	/**
	 * Define setup logic (e.g., CREATE TABLE IF NOT EXISTS)
	 * Runs once before subscription starts.
	 *
	 * @param setupFn - Function receiving:
	 *   - sql: Regular SQL client (for public schema operations like extensions)
	 *   - schemaSql: SQL client that sets search_path to [schema, public] before each query
	 *   - schema: The schema name (from withSchema() or "public" by default)
	 */
	setup(
		setupFn: (
			sql: SqlClient.SqlClient,
			schemaSql: SchemaSqlClient,
			schema: string
		) => Effect.Effect<
			void,
			EventNotFoundError | PersistedStorageError | ProjectorLeaseLostError | SqlError.SqlError,
			never
		>
	): RelationalProjectorBuilder<Reg, EventTags, HasId, HasName, Id> {
		return new RelationalProjectorBuilder(this.registry, {
			...this.config,
			setupFn,
		})
	}

	/**
	 * The setup's identity, independent of the bundle (serverless leapfrog
	 * §1, gap 4b): a revision and the tables the setup creates. The setup
	 * gate and the step's setup check hash this instead of the setup
	 * function's source text, which esbuild renames per bundle, so gql-api's
	 * and the drain's bundles agree with the runner's on whether the schema
	 * is set up for this code. Bump the revision with every change to the
	 * setup (a changed source alone no longer reruns it).
	 */
	withSetupIdentity(
		identity: SetupIdentity
	): RelationalProjectorBuilder<Reg, EventTags, HasId, HasName, Id> {
		return new RelationalProjectorBuilder(this.registry, {
			...this.config,
			setupIdentity: identity,
		})
	}

	/**
	 * Provide an effect that extracts additional wide event context from each event.
	 * Called once per handler invocation before the handler runs.
	 * The returned fields are merged into the wide event via WideEvent.set().
	 *
	 * Define domain-specific context extraction once at the projector level
	 * instead of repeating WideEvent.set() in every handler.
	 *
	 * @example
	 * ```ts
	 * .withWideEventContext((event) =>
	 *   resolveOrgId(event.ancestorClosure).pipe(
	 *     Effect.map(orgId => ({ "org.id": orgId })),
	 *     Effect.orElseSucceed(() => ({}))
	 *   )
	 * )
	 * ```
	 */
	withWideEventContext(
		fn: WideEventContextFn<Reg>
	): RelationalProjectorBuilder<Reg, EventTags, HasId, HasName, Id> {
		return new RelationalProjectorBuilder(this.registry, {
			...this.config,
			wideEventContextFn: fn,
		})
	}

	/**
	 * Define a handler for a specific event type.
	 * Handlers are called for each event in order, wrapped in a transaction with checkpoint update.
	 *
	 * @param eventTag - The event type to handle
	 * @param handler - Function receiving:
	 *   - event: The event node
	 *   - sql: Regular SQL client (for public schema operations)
	 *   - schemaSql: SQL client that sets search_path to [schema, public] before each query
	 *   - schema: The schema name (from withSchema() or "public" by default)
	 */
	handle<Tag extends EventTags[number]>(
		eventTag: Tag,
		handler: (
			event: LiveEventNode<Reg, Tag>,
			sql: SqlClient.SqlClient,
			schemaSql: SchemaSqlClient,
			schema: string
		) => Effect.Effect<
			void,
			SqlError.SqlError | PersistedStorageError | EventNotFoundError,
			EventStoreReader
		>
	): RelationalProjectorBuilder<Reg, EventTags, HasId, HasName, Id> {
		return new RelationalProjectorBuilder(this.registry, {
			...this.config,
			handlers: {
				...this.config.handlers,
				[eventTag]: handler,
			},
		})
	}

	/**
	 * Build the projector - Requires withId() and withName() to be called
	 */
	build(
		this: HasId extends true ? (HasName extends true ? this : never) : never
	): BuiltRelationalProjector & { readonly catchUp: CatchUpUnit<Id> } {
		// Runtime checks with type assertions after validation
		if (!this.config.id) {
			throw new Error("Projector ID is required - call withId() first")
		}

		if (!this.config.name) {
			throw new Error("Projector name is required - call withName() first")
		}

		if (this.config.eventTags.length === 0) {
			throw new Error("At least one event type must be specified")
		}

		// After runtime checks, we know these are defined
		const projectorId: Id = this.config.id
		const projectorName: string = this.config.name
		const projectorDescription = this.config.description ?? ""
		const projectorSchema = this.config.schema
		const eventTags = [...this.config.eventTags] as const
		const config = this.config

		// Build filters from event tags
		const filters = config.eventTags.map((tag) =>
			makeLineageEventFilter(this.registry, tag, { tracesTo: {} })
		)
		// Define metrics for this projector (shared metric name + projector labels as MetricLabel)
		const labels = { projector_name: projectorName, projector_id: projectorId }
		const metrics = {
			eventsProcessed: Metric.withAttributes(
				Metric.counter("projector_events_processed", {
					description: "Total events processed by projector",
				}),
				labels
			),
			eventsFailed: Metric.withAttributes(
				Metric.counter("projector_events_failed", {
					description: "Total events that failed processing",
				}),
				labels
			),
			lag: Metric.withAttributes(
				Metric.gauge("projector_lag", {
					description: "Events behind head sequence number",
				}),
				labels
			),
		}
		const eventRegistry = this.registry

		// Error tracking: accessible from both execute and the return object
		const lastErrorRef = Ref.makeUnsafe<Option.Option<ProjectorLastError>>(Option.none())
		// Rows of our tags the store could not decode, skipped (owner's decision (a))
		const undecodableTracker = Undecodable.makeTracker({ id: projectorId, name: projectorName })

		// Created once per built projector, so it survives lease hand-offs:
		// execute re-runs its body each time the lease is re-acquired.
		const cpMailbox = Effect.runSync(Queue.sliding<number | null, unknown>(1))
		const leaseKey = projectorLeaseKey(projectorSchema, projectorId)

		// One tenure: runs only while this instance holds the lease. Scoped,
		// so its subscriptions detach when the tenure ends.
		const runLeased = Effect.scoped(
			Effect.gen(function* () {
				const store = yield* EventStoreReader
				const sequenced = yield* Sequenced
				const sql = makeDateTimeSafeSql(yield* SqlClient.SqlClient)
				const schemaSql = makeSchemaSql(sql, projectorSchema)
				const withSchemaTransaction = makeWithSchemaTransaction(sql, projectorSchema)

				// 1-3. Schema, setup and checkpoint table — only when the setup
				// changed since it last ran (see runGatedSetup)
				yield* runProjectorSetup(
					sql,
					schemaSql,
					projectorSchema,
					projectorId,
					config.setupIdentity,
					config.setupFn
				)

				// 4. Claim a new epoch and get the checkpoint
				const { checkpoint: initialCheckpoint, epoch } = yield* claimCheckpointEpoch(
					projectorSchema,
					projectorId
				)

				yield* Effect.logInfo(
					`Projector ${projectorName}: started (${config.eventTags.length} event tags, checkpoint=${initialCheckpoint}, epoch=${epoch})`
				)

				// Create a queue for filtered events, and for the rows of our tags the
				// store cannot decode (skipped in order, below)
				const queue = yield* TxQueue.unbounded<
					LiveEventNode<Reg, EventTags[number]> | UndecodableEvent
				>()

				// On the shared feed (PROJECTOR_FEED=1) the producer below reads the
				// feed instead, and there is no gap filler.
				const feed = yield* Effect.serviceOption(EventFeed)

				// 5. Subscribe to filtered events (the ones this projector cares about).
				// A row that does not decode is reported in stream order and queued, so
				// its skip (and checkpoint advance) waits for the events before it.
				const subscription = Option.isSome(feed)
					? Option.none()
					: Option.some(
							(yield* store.subscribe(or(...filters), {
								from: sequencePosition(initialCheckpoint),
								onUndecodable: (undecodable) => TxQueue.offer(queue, undecodable),
							})).pipe(Stream.map((delivered) => delivered.event))
						)

				// Checkpoint tracking:
				// - Ref for internal reads (gap-filler)
				// - Queue for external push-based stream (dashboard)
				const checkpointRef = yield* Ref.make(initialCheckpoint)
				// Emit the initial checkpoint so subscribers see it immediately
				yield* Queue.offer(cpMailbox, initialCheckpoint)

				// Start the producer: push filtered events into the queue. A child
				// fiber, not a daemon, so losing the lease stops it.
				if (Option.isSome(subscription))
					yield* subscription.value.pipe(
						Stream.tap((event) =>
							Effect.logTrace(
								`Projector ${projectorName}: Subscription received ${event.tag} seq=${event.sequenceNumber}`
							).pipe(
								trace(projectorName, "EventStore", "Producer", "deliver", {
									tag: event.tag,
									seq: event.sequenceNumber,
								})
							)
						),
						Stream.runForEach((event) =>
							Effect.gen(function* () {
								// TS limitation, confirmed by removing the cast (TS2345):
								// `store.subscribe(filters, …)` returns the registry's full
								// `LiveEventNode<Reg, keyof Reg["events"] & string>`, not narrowed to
								// `EventTags[number]` even though `filters` only matches those tags —
								// the narrowing happens at runtime (the filters), not in `subscribe`'s
								// type. Safe: the queue only ever receives events `filters` let through.
								yield* TxQueue.offer(queue, event as LiveEventNode<Reg, EventTags[number]>)
								const size = yield* TxQueue.size(queue)
								yield* Effect.logTrace(
									`Projector ${projectorName}: Producer enqueued ${event.tag} seq=${event.sequenceNumber}, queueSize=${size}`
								).pipe(
									trace(projectorName, "Producer", "Queue", "offer", {
										tag: event.tag,
										seq: event.sequenceNumber,
									})
								)
							})
						),
						Effect.forkChild
					)

				// Helper: Update checkpoint in database (fenced by this tenure's epoch)
				const updateCheckpoint = (sequenceNumber: number) =>
					Effect.gen(function* () {
						yield* advanceCheckpoint({
							schema: projectorSchema,
							projectorId,
							leaseKey,
							epoch,
							sequenceNumber,
						})
						yield* notifyAdvanced(projectorSchema, sequenceNumber)
						// Never backwards: the gap filler and its frontier step run side by side
						yield* Ref.update(checkpointRef, (cp) => Math.max(cp, sequenceNumber))
						yield* Queue.offer(cpMailbox, sequenceNumber)
					})

				// Helper: skip a row of our tags the store cannot decode (owner's
				// decision (a)): record it and advance the checkpoint past it in one
				// transaction, then say so loudly (log, metric, metadata).
				const skipUndecodable = (undecodable: UndecodableEvent) =>
					Effect.gen(function* () {
						yield* Undecodable.ensureTable(projectorSchema)
						yield* withSchemaTransaction(
							Undecodable.record(projectorSchema, projectorId, undecodable).pipe(
								Effect.andThen(updateCheckpoint(undecodable.sequenceNumber))
							)
						)
						yield* Metric.update(metrics.eventsFailed, 1)
						yield* undecodableTracker.note(undecodable, "checkpoint advanced past it")
					})

				// Helper: Run the gap filler (advances checkpoint for ignored events)
				// This subscribes to ALL events and processes until hitting an interesting one
				// Scoped: each run's subscription detaches when the run ends or is
				// interrupted, instead of piling up on the lease scope.
				const runGapFiller = Effect.scoped(
					Effect.gen(function* () {
						const currentCheckpoint = yield* Ref.get(checkpointRef)
						const gapFillerStartSequenceNumber = currentCheckpoint + 1
						yield* Effect.logTrace(
							`Projector ${projectorName}: Starting gap filler from checkpoint ${gapFillerStartSequenceNumber}`
						).pipe(
							trace(projectorName, "Handler", "EventStore", "gap-subscribe", {
								seq: gapFillerStartSequenceNumber,
							})
						)

						const ignoredEventsStream = (yield* store.subscribe(
							or(
								...Object.keys(eventRegistry.events)
									.filter((tag) => !config.eventTags.includes(tag))
									.map((tag) => makeLineageEventFilter(eventRegistry, tag, { tracesTo: {} }))
							),
							// Rows of other tags that do not decode are not ours: pass them
							// (the frontier step below carries the checkpoint over them)
							{ from: sequencePosition(currentCheckpoint), onUndecodable: () => Effect.void }
						)).pipe(Stream.map((delivered) => delivered.event))

						// Process ignored events in batches, only checkpointing the last event per batch
						const drainIgnored = ignoredEventsStream.pipe(
							Stream.groupedWithin(1000, Duration.millis(500)),
							Stream.mapEffect((chunk) =>
								Effect.gen(function* () {
									const last = Arr.last(chunk)
									if (Option.isSome(last)) {
										yield* updateCheckpoint(last.value.sequenceNumber)
										yield* Effect.logTrace(
											`Projector ${projectorName}: Gap filler advanced checkpoint to ${last.value.sequenceNumber} (${chunk.length} events skipped)`
										).pipe(
											trace(projectorName, "Handler", "Checkpoint", "gap-advance", {
												seq: last.value.sequenceNumber,
												count: chunk.length,
											})
										)
									}
								})
							),
							Stream.runDrain
						)
						yield* Effect.all(
							[
								drainIgnored,
								advanceToFrontierEverySecond({
									store,
									sequenced,
									projectorName,
									filters,
									checkpoint: Ref.get(checkpointRef),
									advance: updateCheckpoint,
								}),
							],
							{ concurrency: "unbounded", discard: true }
						)
					})
				)

				// On the feed: the producer reads the feed into the queue, and its idle
				// advance replaces the gap filler (projector/Consumer.ts, T6). Its
				// failure (a fenced advance, a read error) ends the tenure.
				const feedConsumer = Option.isSome(feed)
					? Option.some(
							yield* makeFeedConsumer(feed.value, { id: projectorId, tags: config.eventTags })
						)
					: Option.none()
				// Its requirement (the runner's registration) on the checkpoint row.
				if (Option.isSome(feedConsumer)) {
					yield* markFreshness({
						schema: projectorSchema,
						projectorId,
						requirementMs: feedConsumer.value.settings.requirementMs,
						paused: false,
					})
				}
				/** A batch permit at the projector's priority on the feed (as is without one). */
				const permit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
					Option.match(feedConsumer, {
						onNone: () => withBatchPermit(effect),
						onSome: (consumer) => consumer.withBatchPermit(effect),
					})
				const feedProducer = Option.isSome(feedConsumer)
					? Option.some(
							yield* Effect.forkChild(
								runQueueProducer({
									consumer: feedConsumer.value,
									from: initialCheckpoint,
									batchSize: 1_000,
									offer: (item) =>
										TxQueue.offer(
											queue,
											item as LiveEventNode<Reg, EventTags[number]> | UndecodableEvent
										),
									awaitsCommit: () => true,
									awaitDrained: Effect.tx(
										Effect.flatMap(TxQueue.isEmpty(queue), (empty) =>
											empty ? Effect.void : Effect.txRetry
										)
									),
									isDrained: TxQueue.isEmpty(queue),
									checkpoint: Ref.get(checkpointRef),
									advance: (seq) => permit(updateCheckpoint(seq)),
									beforeAdvance: (after, upTo) =>
										Undecodable.warnUnregistered(sequenced, projectorName, after, upTo),
								})
							)
						)
					: Option.none()

				// 6. Main processing loop
				yield* Effect.gen(function* () {
					// Try to take one event from the queue; a row that did not decode is
					// skipped here, in order
					const item = yield* TxQueue.poll(queue)
					const eventOption = Option.filter(
						item,
						(i): i is LiveEventNode<Reg, EventTags[number]> => !(i instanceof UndecodableEvent)
					)
					const undecodableOption = Option.filter(
						item,
						(i): i is UndecodableEvent => i instanceof UndecodableEvent
					)
					if (Option.isSome(undecodableOption)) {
						return yield* skipUndecodable(undecodableOption.value)
					}
					const queueSize = yield* TxQueue.size(queue)

					yield* Effect.logTrace(`Projector ${projectorName}: Loop iteration`, {
						hasEvent: Option.isSome(eventOption),
						queueSize,
						eventTag: Option.isSome(eventOption) ? eventOption.value.tag : null,
						sequenceNumber: Option.isSome(eventOption) ? eventOption.value.sequenceNumber : null,
					})

					if (Option.isSome(eventOption)) {
						const event = eventOption.value

						// Process this filtered event (under a batch permit on the feed)
						yield* permit(
							pipe(
								Option.product(
									Option.fromNullishOr(config.handlers[event.tag as EventTags[number]]),
									Option.fromNullishOr(
										eventRegistry.events[event.tag as EventTags[number]]?.payload
									)
								),
								Option.match({
									onNone: () =>
										Effect.gen(function* () {
											yield* Effect.logWarning(`No handler defined for event type: ${event.tag}`)
											// Still update checkpoint even if no handler
											yield* updateCheckpoint(event.sequenceNumber)
											yield* Effect.logTrace(
												`Projector ${projectorName}: Skipped ${event.tag} seq=${event.sequenceNumber} (no handler)`
											).pipe(
												trace(projectorName, "Handler", "Checkpoint", "skip", {
													tag: event.tag,
													seq: event.sequenceNumber,
												})
											)
										}),
									onSome: ([handler]) =>
										Effect.gen(function* () {
											// Payload parsing moved to toLiveEventNode (not effectful),
											// so `event` already carries its decoded payload: the
											// `Option.product` above just confirms a handler and a
											// registered payload schema both exist for this tag.
											// Run handler in schema-isolated transaction
											// withSchemaTransaction ensures all queries execute in the correct schema
											// by setting `SET LOCAL search_path` at the transaction start
											yield* Effect.gen(function* () {
												yield* WideEvent.set({
													"event.tag": event.tag,
													"event.seq": event.sequenceNumber,
													"event.id": event.id,
												})

												// Apply projector-level wide event context (e.g. org.id)
												if (config.wideEventContextFn) {
													yield* config
														.wideEventContextFn(
															event as LiveEventNode<Reg, keyof Reg["events"] & string>
														)
														.pipe(
															Effect.flatMap((fields) => WideEvent.set(fields)),
															Effect.catch(() => Effect.void)
														)
												}

												// Handler writes and the fenced checkpoint commit
												// together: a fenced (stale) instance's writes roll back
												yield* withSchemaTransaction(
													handler(event, sql, schemaSql, projectorSchema).pipe(
														Effect.annotateLogs({
															"event.tag": event.tag,
															"event.seq": event.sequenceNumber,
															"event.id": event.id,
														}),
														Effect.andThen(updateCheckpoint(event.sequenceNumber))
													)
												)

												yield* Metric.update(metrics.eventsProcessed, 1)
												yield* Ref.set(lastErrorRef, Option.none())
											}).pipe(
												withWideEvent({
													service: projectorName,
													method: "handle",
													level: "Debug",
													envelope: {
														"projector.schema": projectorSchema,
													},
												})
											)
										}).pipe(
											// BUG (Effect v3 -> v4 migration leftover): Schema's decode error tag
											// renamed from "ParseError" to "SchemaError" in Effect 4
											// (`effect/Schema`'s `decodeUnknown`/`decode` now fail with
											// `SchemaError`, not `ParseError`). This catchTag never matched
											// anything after the migration, so a handler's decode failure fell
											// through to the generic failure path below instead of being
											// skipped as a corrupted payload.
											Effect.catchTag("SchemaError", () =>
												Effect.gen(function* () {
													yield* Effect.logWarning(
														`Corrupted payload for event no. ${event.sequenceNumber} of type ${event.tag}. Skipping..`
													)
													// Update checkpoint even for corrupted events
													yield* updateCheckpoint(event.sequenceNumber)
												})
											),
											Effect.catchIf(
												// A fenced write is a hand-off, not a handler failure
												(error) => !(error instanceof ProjectorLeaseLostError),
												(error) =>
													Effect.gen(function* () {
														yield* Metric.update(metrics.eventsFailed, 1)
														yield* Ref.set(
															lastErrorRef,
															Option.some({
																message: error instanceof Error ? error.message : String(error),
																stack: error instanceof Error ? (error.stack ?? "") : "",
																eventTag: event.tag,
																eventSeq: event.sequenceNumber,
																occurredAt: new Date().toISOString(),
															})
														)
														return yield* Effect.fail(error)
													})
											)
										),
								})
							)
						)
					} else {
						yield* Effect.logTrace(
							`Projector ${projectorName}: Queue empty, starting gap-filler race`
						)
						// On the feed there is no gap filler: wait for the next item (the
						// producer's idle advance moves the checkpoint meanwhile).
						const raceResult = Option.isSome(feed)
							? yield* Effect.as(TxQueue.peek(queue), "event-arrived")
							: yield* Effect.race(
									runGapFiller.pipe(
										Effect.tap(() =>
											Effect.logTrace(`Projector ${projectorName}: Gap-filler completed`)
										),
										Effect.as("gap-filler")
									),
									TxQueue.peek(queue).pipe(
										Effect.flatMap((event) =>
											Effect.gen(function* () {
												yield* Effect.logTrace(
													`Projector ${projectorName}: New event arrived during gap-filling, interrupting`,
													{
														eventTag: event.tag,
														sequenceNumber: event.sequenceNumber,
													}
												).pipe(
													trace(projectorName, "Producer", "Handler", "gap-interrupt", {
														tag: event.tag,
														seq: event.sequenceNumber,
													})
												)
											})
										),
										Effect.as("event-arrived")
									)
								)
						yield* Effect.logTrace(
							`Projector ${projectorName}: Race completed, winner: ${raceResult}`
						)
					}
				}).pipe(
					Effect.forever,
					// Logger.withMinimumLogLevel(LogLevel.Debug),
					(loop) =>
						Option.match(feedProducer, {
							onNone: () => loop,
							onSome: (producer) => Effect.raceFirst(loop, Fiber.join(producer)),
						})
				)
			})
		)

		// Execute effect: stand by for the lease, run while holding it, and go
		// back to standby whenever it is lost. A transient failure (deadlock,
		// lock timeout, serialization failure, lost connection) in setup or a
		// handler restarts the tenure from the checkpoint with backoff; any
		// other failure stops the projector.
		const execute = runWhileLeased(leaseKey, runLeased).pipe(
			retryTransient({ label: `Projector ${projectorName}` }),
			Effect.tapCause((cause) =>
				Effect.all([
					Queue.failCause(cpMailbox, cause),
					Effect.logError(`Projector ${projectorName}: stopped`).pipe(
						trace(projectorName, "Handler", "Handler", "error")
					),
				])
			)
		)

		// Get checkpoint effect
		const getCheckpoint = Effect.gen(function* () {
			const sql = makeDateTimeSafeSql(yield* SqlClient.SqlClient)
			const schemaSql = makeSchemaSql(sql, projectorSchema)
			const rows = yield* schemaSql`
				SELECT last_sequence_number
				FROM projection_checkpoints
				WHERE projection_id = ${projectorId}
			`
			return Number(rows[0]?.last_sequence_number ?? 0)
		})

		// Get lag effect
		const getLag = Effect.gen(function* () {
			const store = yield* EventStoreReader
			const sequenced = yield* Sequenced
			const checkpoint = yield* getCheckpoint

			// Get the latest sequence number from the event store
			const latestSeq = yield* sequenced.head.current

			return latestSeq - checkpoint
		})

		// Stream starts with null (not started), then emits checkpoint values
		// from the mailbox as execute offers them.
		const checkpointStream: Stream.Stream<number | null, unknown> = Stream.concat(
			Stream.make(null),
			Stream.fromQueue(cpMailbox)
		)

		/**
		 * The step (inline projections design §5.2): the handlers of a range of
		 * events in the step's one transaction, each in a savepoint so a payload
		 * it cannot read rolls back alone and is passed, as the tenure does. The
		 * DateTime-safe client and `schemaSql` are built over the step's target.
		 * The setup check compares the setup hash when the projector declares
		 * its setup identity (`withSetupIdentity`: the same hash in every
		 * bundle), else only requires a completed setup (the hash of the setup
		 * function's source text differs per bundle; `CatchUp.SetupExpectation`).
		 */
		const catchUp = CatchUp.makeUnit({
			id: projectorId,
			name: projectorName,
			schema: projectorSchema,
			registry: eventRegistry,
			tags: config.eventTags,
			freshness: Option.none(),
			setup: Effect.succeed(
				config.setupIdentity === undefined
					? CatchUp.SetupExpectation.Recorded()
					: CatchUp.SetupExpectation.Hash({
							hash: setupHashOf(projectorSchema, projectorId, config.setupIdentity, config.setupFn),
						})
			),
			install: Effect.gen(function* () {
				const sql = makeDateTimeSafeSql(yield* SqlClient.SqlClient)
				return yield* runProjectorSetup(
					sql,
					makeSchemaSql(sql, projectorSchema),
					projectorSchema,
					projectorId,
					config.setupIdentity,
					config.setupFn,
					Option.some(leaseKey)
				)
			}),
			runsAlone: () => false,
			apply: (events) =>
				Effect.gen(function* () {
					const sql = makeDateTimeSafeSql(yield* SqlClient.SqlClient)
					const schemaSql = makeSchemaSql(sql, projectorSchema)
					// The handlers run one at a time: their `.fetch`es would each read alone.
					yield* CatchUp.prefetchParents(events)
					const ran = yield* Effect.forEach(events, (event) =>
						Option.match(Option.fromNullishOr(config.handlers[event.tag as EventTags[number]]), {
							onNone: () => Effect.succeed(false),
							onSome: (handler) =>
								sql
									.withTransaction(
										// TS limitation (as the tenure's producer above): the step reads
										// the registry-erased `LiveEventNode<SealedEventRegistry, string>`;
										// the range read only returns rows of `config.eventTags`, so the
										// node is one of this builder's tags at run time.
										handler(
											event as unknown as LiveEventNode<Reg, EventTags[number]>,
											sql,
											schemaSql,
											projectorSchema
										).pipe(
											Effect.annotateLogs({
												"event.tag": event.tag,
												"event.seq": event.sequenceNumber,
												"event.id": event.id,
											})
										)
									)
									.pipe(
										Effect.as(true),
										Effect.catchTag("SchemaError", () =>
											Effect.as(
												Effect.logWarning(
													`Corrupted payload for event no. ${event.sequenceNumber} of type ${event.tag}. Skipping..`
												),
												false
											)
										)
									),
						})
					)
					const applied = Arr.reduce(ran, 0, (n, r) => (r ? n + 1 : n))
					return { applied, skipped: ran.length - applied }
				}),
			onUndecodable: (undecodable) =>
				Effect.andThen(
					Metric.update(metrics.eventsFailed, 1),
					undecodableTracker.note(undecodable, "passed by a step, checkpoint advanced past it")
				),
			onApplied: (applied) => Metric.update(metrics.eventsProcessed, applied),
		})

		return {
			id: projectorId,
			name: projectorName,
			description: projectorDescription,
			eventTags,
			catchUp,
			execute: execute.pipe(
				Effect.annotateLogs({
					"projector.name": projectorName,
					"projector.schema": projectorSchema,
					"projector.id": projectorId,
				})
			),
			metrics,
			getLastError: Ref.get(lastErrorRef),
			getUndecodable: undecodableTracker.summary,
			getCheckpoint,
			getLag,
			checkpointStream,
		}
	}
}

/**
 * Main entry point for creating relational projectors.
 * Uses per-event-tag handlers with automatic checkpoint management.
 */
export const RelationalProjector = {
	for: RelationalProjectorBuilder.for,
}

// ============================================================================
// Free Relational Projector Builder
// ============================================================================

/**
 * Context object passed to the free-form handler function.
 * Provides all resources the developer needs to process the event stream.
 */
export interface FreeHandlerContext<
	Reg extends SealedEventRegistry,
	EventTags extends readonly (keyof Reg["events"] & string)[],
> {
	/**
	 * The event stream, typed as a union of all subscribed event tags.
	 * The developer is responsible for pattern matching on `event.tag`
	 * and processing each event accordingly.
	 */
	readonly stream: Stream.Stream<
		LiveEventNode<Reg, EventTags[number] & string>,
		PersistedStorageError
	>

	/**
	 * Persists the projector checkpoint at the given event's sequence number.
	 * Must be called with monotonically increasing sequence numbers — calling
	 * with a sequence number <= the last committed checkpoint is a programming
	 * error and will cause the projector to crash (Effect.die).
	 *
	 * The developer controls when and how often to commit checkpoints.
	 * For example, commit after every event, or batch N events and commit
	 * at the end of the batch.
	 *
	 * Fails with {@link ProjectorLeaseLostError} if another instance has taken
	 * over this projector. Call it inside the same `withSchemaTransaction` as
	 * the writes it covers, so a stale instance's writes roll back with it.
	 */
	readonly commitCheckpoint: (
		event: LiveEventNode<Reg, EventTags[number]>
	) => Effect.Effect<void, SqlError.SqlError | ProjectorLeaseLostError, never>

	/** Regular SQL client (queries run against the default/public schema) */
	readonly sql: SqlClient.SqlClient

	/**
	 * Schema-scoped SQL client. Sets `search_path TO <schema>, public` before
	 * each query, ensuring tables resolve in the projector's schema while
	 * extensions in public remain accessible.
	 *
	 * **Use for non-transactional queries only.** For transactions, use
	 * `withSchemaTransaction` instead.
	 */
	readonly schemaSql: SchemaSqlClient

	/** The schema name (from withSchema() or "public" by default) */
	readonly schema: string

	/**
	 * Transaction wrapper that sets search_path at the transaction level.
	 *
	 * **Critical for schema isolation in transactions:**
	 * The `schemaSql` Proxy cannot intercept `sql.withTransaction(...)` calls,
	 * which means transactions started with `sql.withTransaction` may execute
	 * in the wrong schema due to connection pooling. Always use this wrapper
	 * for transactional queries to ensure `SET LOCAL search_path` is executed
	 * at the transaction start.
	 *
	 * @example
	 * ```typescript
	 * yield* withSchemaTransaction(Effect.gen(function* () {
	 *   yield* sql`INSERT INTO my_table ...`
	 *   yield* sql`UPDATE another_table ...`
	 * }))
	 * ```
	 */
	readonly withSchemaTransaction: WithSchemaTransaction

	/**
	 * Pre-built metrics for this projector. The free-form builder does NOT
	 * auto-instrument these — the developer can use them at their discretion
	 * (e.g., increment eventsProcessed after handling an event).
	 */
	readonly metrics: {
		readonly eventsProcessed: Metric.Counter<number>
		readonly eventsFailed: Metric.Counter<number>
	}
}

/**
 * Runtime configuration for the free-form relational projector builder.
 * Type safety is enforced at the builder type parameter level.
 */
/**
 * A free-form projector's step (inline projections design §5.2): applies a
 * run of its events (sequence order) in the step's one transaction,
 * `search_path` set to its schema. What the stream handler defers to a
 * background worker is either done here (bounded) or left for a scheduled
 * job; the step must leave the schema as a reader may see it at the
 * checkpoint it advances to.
 */
export type FreeStep<
	Reg extends SealedEventRegistry,
	EventTags extends readonly (keyof Reg["events"] & string)[],
> = (
	events: Arr.NonEmptyReadonlyArray<LiveEventNode<Reg, EventTags[number] & string>>,
	ctx: {
		readonly sql: SqlClient.SqlClient
		readonly schemaSql: SchemaSqlClient
		readonly schema: string
	}
) => Effect.Effect<
	void,
	SqlError.SqlError | PersistedStorageError | EventNotFoundError,
	EventStoreReader
>

interface FreeRuntimeConfig<
	Reg extends SealedEventRegistry,
	EventTags extends readonly (keyof Reg["events"] & string)[],
> {
	readonly id: string | undefined
	readonly name: string | undefined
	readonly description?: string
	readonly schema: string
	readonly eventTags: EventTags
	readonly setupIdentity?: SetupIdentity
	readonly setupFn?: (
		sql: SqlClient.SqlClient,
		schemaSql: SchemaSqlClient,
		schema: string
	) => Effect.Effect<void, SqlError.SqlError, never>
	readonly step?: FreeStep<Reg, EventTags>
	readonly handler?: (
		ctx: FreeHandlerContext<Reg, EventTags>
	) => Effect.Effect<
		void,
		SqlError.SqlError | PersistedStorageError | EventNotFoundError | ProjectorLeaseLostError,
		EventStoreReader
	>
}

/**
 * Creates a watched TQueue that tracks size via an external SubscriptionRef.
 * The SubscriptionRef can be shared with other code (like commitCheckpoint) to check if queue is empty.
 *
 * @param sizeRef - External SubscriptionRef to update with queue size
 * @returns Effect containing the queue, stream, and offer helper that update the size ref
 */
const makeWatchedTQueue = <A>(sizeRef: SubscriptionRef.SubscriptionRef<number>) =>
	Effect.gen(function* () {
		const queue = yield* TxQueue.unbounded<A>()

		const offer = (a: A) =>
			TxQueue.offer(queue, a).pipe(
				Effect.andThen(TxQueue.size(queue)),
				Effect.flatMap((s) => SubscriptionRef.set(sizeRef, s))
			)

		const take = TxQueue.take(queue).pipe(
			Effect.tap(() =>
				TxQueue.size(queue).pipe(Effect.flatMap((s) => SubscriptionRef.set(sizeRef, s)))
			)
		)

		// Create stream that uses our wrapped take (which updates size ref)
		const stream = Stream.fromEffectRepeat(take)

		return {
			queue,
			offer,
			stream,
		}
	})

/**
 * Free Relational Projector Builder
 *
 * A variant of the relational projector that gives the developer full control
 * over event stream processing. Instead of per-event-tag handlers with automatic
 * checkpointing, this builder provides the raw event stream and a checkpoint
 * commit function, allowing custom stream processing pipelines.
 *
 * **Schema Isolation:**
 * Provides `withSchemaTransaction` in the handler context for manual transaction
 * management with schema isolation. Use this wrapper for any transactional queries
 * to ensure `SET LOCAL search_path` is set correctly.
 *
 * Use this when you need:
 * - Batched event processing (e.g., group N events before writing)
 * - Cross-event logic (e.g., correlating multiple event types in a window)
 * - Custom transaction boundaries
 * - Stateful stream processing (e.g., accumulating state across events)
 *
 * @example
 * ```typescript
 * const projector = FreeRelationalProjector.for(eventsRegistry)
 *   .withId("network_model_projector")
 *   .withName("Network Model Projector")
 *   .withSchema("network_model")
 *   .description("Projects network events with batched writes")
 *   .events(["NetworkModelCreated", "TerminalDocumented"])
 *   .setup((sql, schemaSql, schema) => Effect.gen(function* () {
 *     yield* schemaSql`CREATE TABLE IF NOT EXISTS terminals (...)`
 *   }))
 *   .withHandler(({ stream, commitCheckpoint, sql, withSchemaTransaction, metrics }) =>
 *     stream.pipe(
 *       Stream.mapEffect((event) =>
 *         // Use withSchemaTransaction for schema-isolated writes
 *         withSchemaTransaction(Effect.gen(function* () {
 *           switch (event.tag) {
 *             case "NetworkModelCreated":
 *               yield* sql`INSERT INTO network_models ...`
 *               break
 *             case "TerminalDocumented":
 *               yield* sql`INSERT INTO terminals ...`
 *               break
 *           }
 *           yield* Metric.update(metrics.eventsProcessed, 1)
 *           yield* commitCheckpoint(event)
 *         }))
 *       ),
 *       Stream.runDrain
 *     )
 *   )
 *   .build()
 *
 * // Execute, query checkpoint, or check lag — same as RelationalProjector
 * yield* projector.execute
 * ```
 */
export class FreeRelationalProjectorBuilder<
	Reg extends SealedEventRegistry,
	EventTags extends readonly (keyof Reg["events"] & string)[] = readonly [],
	HasId extends boolean = false,
	HasName extends boolean = false,
	HasEvents extends boolean = false,
	HasHandler extends boolean = false,
> {
	private constructor(
		private readonly registry: Reg,
		private readonly config: FreeRuntimeConfig<Reg, EventTags>
	) {}

	/**
	 * Create a new free-form projector builder for a given event registry
	 */
	static for<Reg extends SealedEventRegistry>(
		registry: Reg
	): FreeRelationalProjectorBuilder<Reg, [], false, false, false, false> {
		return new FreeRelationalProjectorBuilder(registry, {
			id: undefined,
			name: undefined,
			schema: "public",
			eventTags: [],
		})
	}

	/**
	 * Set the projector ID (used for checkpoint management) - REQUIRED
	 */
	withId(
		projectorId: string
	): FreeRelationalProjectorBuilder<Reg, EventTags, true, HasName, HasEvents, HasHandler> {
		return new FreeRelationalProjectorBuilder(this.registry, {
			...this.config,
			id: projectorId,
		})
	}

	/**
	 * Set a human-readable name for the projector - REQUIRED
	 */
	withName(
		projectorName: string
	): FreeRelationalProjectorBuilder<Reg, EventTags, HasId, true, HasEvents, HasHandler> {
		return new FreeRelationalProjectorBuilder(this.registry, {
			...this.config,
			name: projectorName,
		})
	}

	/**
	 * Set the schema where projection tables will be created.
	 * If not called, defaults to "public".
	 *
	 * When a schema is set:
	 * - The schema is auto-created if it doesn't exist (unless "public")
	 * - schemaSql client sets search_path to [schema, public] before each query
	 * - PostGIS and other extensions in public remain accessible
	 */
	withSchema(
		schemaName: string
	): FreeRelationalProjectorBuilder<Reg, EventTags, HasId, HasName, HasEvents, HasHandler> {
		return new FreeRelationalProjectorBuilder(this.registry, {
			...this.config,
			schema: schemaName,
		})
	}

	/**
	 * Set a description of what the projector does
	 */
	description(
		desc: string
	): FreeRelationalProjectorBuilder<Reg, EventTags, HasId, HasName, HasEvents, HasHandler> {
		return new FreeRelationalProjectorBuilder(this.registry, {
			...this.config,
			description: desc,
		})
	}

	/**
	 * Specify which event types to subscribe to.
	 * This determines the type of events in the stream passed to the handler.
	 * Must be called before .withHandler() — the stream is typed based on these tags.
	 */
	events<const NewEventTags extends readonly (keyof Reg["events"] & string)[]>(
		eventTags: NewEventTags
	): FreeRelationalProjectorBuilder<Reg, NewEventTags, HasId, HasName, true, false> {
		return new FreeRelationalProjectorBuilder(this.registry, {
			id: this.config.id,
			name: this.config.name,
			description: this.config.description,
			schema: this.config.schema,
			eventTags,
			...(this.config.setupIdentity === undefined
				? {}
				: { setupIdentity: this.config.setupIdentity }),
			setupFn: this.config.setupFn,
			// Reset handler and step when events change — their event types change
			handler: undefined,
			step: undefined,
		})
	}

	/**
	 * Define setup logic (e.g., CREATE TABLE IF NOT EXISTS).
	 * Runs once before subscription starts.
	 *
	 * @param setupFn - Function receiving:
	 *   - sql: Regular SQL client (for public schema operations like extensions)
	 *   - schemaSql: SQL client that sets search_path to [schema, public] before each query
	 *   - schema: The schema name (from withSchema() or "public" by default)
	 */
	setup(
		setupFn: (
			sql: SqlClient.SqlClient,
			schemaSql: SchemaSqlClient,
			schema: string
		) => Effect.Effect<void, SqlError.SqlError, never>
	): FreeRelationalProjectorBuilder<Reg, EventTags, HasId, HasName, HasEvents, HasHandler> {
		return new FreeRelationalProjectorBuilder(this.registry, {
			...this.config,
			setupFn,
		})
	}

	/** The setup's identity in every bundle (as `RelationalProjectorBuilder.withSetupIdentity`). */
	withSetupIdentity(
		identity: SetupIdentity
	): FreeRelationalProjectorBuilder<Reg, EventTags, HasId, HasName, HasEvents, HasHandler> {
		return new FreeRelationalProjectorBuilder(this.registry, {
			...this.config,
			setupIdentity: identity,
		})
	}

	/**
	 * The projector's step ({@link FreeStep}): what makes a free-form
	 * projector steppable (read-time freshness, the drain). Requires
	 * `.events()` first; `buildSteppable()` then returns its `catchUp`.
	 */
	withStep(
		this: HasEvents extends true ? this : never,
		step: FreeStep<Reg, EventTags>
	): FreeRelationalProjectorBuilder<Reg, EventTags, HasId, HasName, HasEvents, HasHandler> {
		return new FreeRelationalProjectorBuilder(this.registry, {
			...this.config,
			step,
		})
	}

	/**
	 * Define the stream handler for this projector - REQUIRED.
	 * Requires .events() to be called first (enforced at compile time).
	 *
	 * The handler receives a context object with the event stream, a checkpoint
	 * commit function, SQL clients, and metrics. The developer is responsible for:
	 * - Consuming the stream (e.g., Stream.runDrain)
	 * - Pattern matching on event.tag for different event types
	 * - Calling commitCheckpoint() to persist progress
	 * - Managing transaction boundaries as needed
	 *
	 * @param handler - Function receiving a FreeHandlerContext and returning an Effect
	 */
	withHandler(
		this: HasEvents extends true ? this : never,
		handler: (
			ctx: FreeHandlerContext<Reg, EventTags>
		) => Effect.Effect<
			void,
			SqlError.SqlError | PersistedStorageError | EventNotFoundError | ProjectorLeaseLostError,
			EventStoreReader
		>
	): FreeRelationalProjectorBuilder<Reg, EventTags, HasId, HasName, true, true> {
		return new FreeRelationalProjectorBuilder(this.registry, {
			...this.config,
			handler,
		})
	}

	/**
	 * Build the projector.
	 * Requires withId(), withName(), events(), and withHandler() to have been called.
	 * Returns a BuiltRelationalProjector with execute, metrics, getCheckpoint, and getLag.
	 */
	build(
		this: HasId extends true
			? HasName extends true
				? HasEvents extends true
					? HasHandler extends true
						? this
						: never
					: never
				: never
			: never
	): BuiltRelationalProjector & { readonly catchUp?: CatchUpUnit<string> } {
		return this.make()
	}

	/** `build()` for a projector with a step (`withStep`): its `catchUp` is there. */
	buildSteppable(
		this: HasId extends true
			? HasName extends true
				? HasEvents extends true
					? HasHandler extends true
						? this
						: never
					: never
				: never
			: never
	): BuiltRelationalProjector & { readonly catchUp: CatchUpUnit<string> } {
		const built = this.make()
		const catchUp = built.catchUp
		if (catchUp === undefined) {
			throw new Error("A step is required for buildSteppable() - call withStep() first")
		}
		return { ...built, catchUp }
	}

	private make(): BuiltRelationalProjector & { readonly catchUp?: CatchUpUnit<string> } {
		// Runtime validation (mirrors compile-time constraints as a safety net)
		if (!this.config.id) {
			throw new Error("Projector ID is required - call withId() first")
		}
		if (!this.config.name) {
			throw new Error("Projector name is required - call withName() first")
		}
		if (this.config.eventTags.length === 0) {
			throw new Error("At least one event type must be specified - call events() first")
		}
		if (!this.config.handler) {
			throw new Error("Handler is required - call withHandler() first")
		}
		// Captured once, narrowed: `config.handler` below is read inside an
		// `Effect.gen` closure defined much later, where TS cannot see this guard.
		const handlerFn = this.config.handler

		const projectorId: string = this.config.id
		const projectorName: string = this.config.name
		const projectorDescription = this.config.description ?? ""
		const projectorSchema = this.config.schema
		const eventTags = [...this.config.eventTags] as const
		const config = this.config

		// Build lineage filters from event tags for the event store subscription
		const filters = config.eventTags.map((tag) =>
			makeLineageEventFilter(this.registry, tag, { tracesTo: {} })
		)

		// Define metrics for this projector (shared metric name + projector labels)
		const freeLabels = { projector_name: projectorName, projector_id: projectorId }
		const metrics = {
			eventsProcessed: Metric.withAttributes(
				Metric.counter("projector_events_processed", {
					description: "Total events processed by projector",
				}),
				freeLabels
			),
			eventsFailed: Metric.withAttributes(
				Metric.counter("projector_events_failed", {
					description: "Total events that failed processing",
				}),
				freeLabels
			),
			lag: Metric.withAttributes(
				Metric.gauge("projector_lag", {
					description: "Events behind head sequence number",
				}),
				freeLabels
			),
		}

		const eventRegistry = this.registry

		// Created once per built projector, so it survives lease hand-offs:
		// execute re-runs its body each time the lease is re-acquired.
		const cpMailbox = Effect.runSync(Queue.sliding<number | null, unknown>(1))
		const leaseKey = projectorLeaseKey(projectorSchema, projectorId)
		// Rows of our tags the store could not decode, skipped (owner's decision (a))
		const undecodableTracker = Undecodable.makeTracker({ id: projectorId, name: projectorName })

		// One tenure, run only while this instance holds the lease:
		// 1. Resolves services (EventStore, SqlClient)
		// 2. Creates schema + runs setup
		// 3. Claims an epoch, reads checkpoint, subscribes to events
		// 4. Creates queue-based architecture with gap-filler
		// 5. Delegates to the developer's handler with event stream from queue
		const runLeased = Effect.scoped(
			Effect.gen(function* () {
				const store = yield* EventStoreReader
				const sequenced = yield* Sequenced
				const sql = makeDateTimeSafeSql(yield* SqlClient.SqlClient)
				const schemaSql = makeSchemaSql(sql, projectorSchema)
				const withSchemaTransaction = makeWithSchemaTransaction(sql, projectorSchema)

				// Schema, developer-provided setup (e.g. CREATE TABLE) and checkpoint
				// table — only when the setup changed since it last ran
				yield* runProjectorSetup(
					sql,
					schemaSql,
					projectorSchema,
					projectorId,
					config.setupIdentity,
					config.setupFn
				)

				// Claim a new epoch and read the checkpoint to resume from
				const { checkpoint: initialCheckpoint, epoch } = yield* claimCheckpointEpoch(
					projectorSchema,
					projectorId
				)
				yield* Effect.logInfo(
					`Projector ${projectorName}: started (checkpoint=${initialCheckpoint}, epoch=${epoch})`
				)

				// Subscribe to events starting after the checkpoint
				// Preserves the previous behaviour, which re-delivered the checkpointed
				// event itself (an inclusive start).
				// A row of our tags that does not decode never reaches the handler's
				// stream (it commits checkpoints itself): it is recorded and noted
				// here, and the frontier step discounts it.
				const skippedRef = yield* Ref.make(HashSet.empty<number>())
				const recordUnreadable = (undecodable: UndecodableEvent) =>
					Ref.update(skippedRef, HashSet.add(undecodable.sequenceNumber)).pipe(
						Effect.andThen(Undecodable.ensureTable(projectorSchema)),
						Effect.andThen(Undecodable.record(projectorSchema, projectorId, undecodable)),
						Effect.catch((e) =>
							Effect.logError(
								`Projector ${projectorName}: could not record unreadable event seq=${undecodable.sequenceNumber}`,
								e
							)
						),
						Effect.andThen(Metric.update(metrics.eventsFailed, 1)),
						Effect.andThen(
							undecodableTracker.note(undecodable, "left out of the handler's stream")
						),
						Effect.provideService(SqlClient.SqlClient, sql)
					)
				// On the shared feed (PROJECTOR_FEED=1) the producer below reads the
				// feed instead, and there is no gap filler.
				const feed = yield* Effect.serviceOption(EventFeed)
				const subscription = Option.isSome(feed)
					? Option.none()
					: Option.some(
							(yield* store.subscribe(or(...filters), {
								from: sequencePosition(Math.max(0, initialCheckpoint - 1)),
								onUndecodable: recordUnreadable,
							})).pipe(Stream.map((delivered) => delivered.event))
						)
				const subscriptionBacklogSize = Option.isSome(feed)
					? 0
					: yield* ownPositions(store.count(or(...filters), sequenceRange({ after: initialCheckpoint - 1 })))

				// Create SubscriptionRef to track queue size (shared between producer and commitCheckpoint)
				const queueSizeRef = yield* SubscriptionRef.make(0)

				// Create watched queue that updates size ref on offer/take
				const { offer: queueOffer, stream: watchedQueueStream } =
					yield* makeWatchedTQueue<LiveEventNode<Reg, EventTags[number]>>(queueSizeRef)

				// Event arrival signal - PubSub for gap-filler race
				const eventArrivalSignal = yield* PubSub.unbounded<void>()

				// Checkpoint tracking:
				// - Ref for internal reads (gap-filler, commitCheckpoint)
				// - Queue for external push-based stream (dashboard)
				const checkpointRef = yield* Ref.make(initialCheckpoint)
				// Emit the initial checkpoint so subscribers see it immediately
				yield* Queue.offer(cpMailbox, initialCheckpoint)

				// Latch controls when gap-filler can run
				// Starts open (no events queued yet)
				const latch = yield* Latch.make(subscriptionBacklogSize > 0 ? false : true)

				// Start the producer: push filtered events into the queue and close the latch
				if (Option.isSome(subscription))
					yield* subscription.value.pipe(
						Stream.tap((event) =>
							Effect.logTrace(
								`Projector ${projectorName}: Subscription delivered event seq=${event.sequenceNumber} tag=${event.tag} id=${event.id}`
							).pipe(
								trace(projectorName, "EventStore", "Producer", "deliver", {
									tag: event.tag,
									seq: event.sequenceNumber,
								})
							)
						),
						Stream.runForEach((event) =>
							Effect.gen(function* () {
								yield* Effect.logTrace(
									`Projector ${projectorName}: Producer received filtered event`,
									{ eventTag: event.tag, sequenceNumber: event.sequenceNumber }
								).pipe(
									trace(projectorName, "Producer", "Queue", "offer", {
										tag: event.tag,
										seq: event.sequenceNumber,
									})
								)
								yield* latch.close // Signal: we have events to process
								// TS limitation, same as the relational builder's subscribe loop
								// above (TS2345, confirmed the same way): `store.subscribe`'s stream
								// isn't narrowed to `EventTags[number]`, only runtime-filtered to it.
								yield* queueOffer(event as LiveEventNode<Reg, EventTags[number]>) // Offer updates queueSizeRef automatically
								yield* PubSub.publish(eventArrivalSignal, void 0) // Signal for gap-filler race
								yield* Effect.logTrace(
									`Projector ${projectorName}: Event ${event.sequenceNumber} queued, latch closed`
								).pipe(trace(projectorName, "Producer", "Handler", "latch-close"))
							})
						),
						// Scoped, not daemon, so losing the lease stops it
						Effect.forkScoped
					)

				// Helper: Update checkpoint in database
				const updateCheckpoint = (sequenceNumber: number) =>
					Effect.gen(function* () {
						yield* advanceCheckpoint({
							schema: projectorSchema,
							projectorId,
							leaseKey,
							epoch,
							sequenceNumber,
						}).pipe(withSchemaTransaction, Effect.provideService(SqlClient.SqlClient, sql))
						yield* notifyAdvanced(projectorSchema, sequenceNumber).pipe(
							Effect.provideService(SqlClient.SqlClient, sql)
						)
						// Never backwards: the gap filler and its frontier step run side by side
						yield* Ref.update(checkpointRef, (cp) => Math.max(cp, sequenceNumber))
						yield* Queue.offer(cpMailbox, sequenceNumber)
					})

				// Helper: Run the gap filler (advances checkpoint for ignored events)
				// Subscribes only to events that this projector ignores, advancing checkpoint
				// for each one. Runs until interrupted by an interesting event arriving.
				// Scoped: each run's subscription detaches when the run ends or is
				// interrupted.
				const runGapFiller = Effect.scoped(
					Effect.gen(function* () {
						const currentCheckpoint = yield* Ref.get(checkpointRef)
						const gapFillerFromSequenceNumber = currentCheckpoint + 1
						yield* Effect.logTrace(
							`Projector ${projectorName}: Gap-filler subscribing from checkpoint ${gapFillerFromSequenceNumber}`
						).pipe(
							trace(projectorName, "Handler", "EventStore", "gap-subscribe", {
								seq: gapFillerFromSequenceNumber,
							})
						)
						// Subscribe only to ignored events (filters out interesting tags);
						// rows of them that do not decode are not ours: pass them (the
						// frontier step below carries the checkpoint over them)
						const ignoredEventsStream = (yield* store.subscribe(
							or(
								...Object.keys(eventRegistry.events)
									.filter((tag) => !config.eventTags.includes(tag))
									.map((tag) => makeLineageEventFilter(eventRegistry, tag, { tracesTo: {} }))
							),
							{ from: sequencePosition(currentCheckpoint), onUndecodable: () => Effect.void }
						)).pipe(Stream.map((delivered) => delivered.event))

						// Process ignored events in batches, only checkpointing the last event per batch
						const drainIgnored = ignoredEventsStream.pipe(
							Stream.groupedWithin(1000, Duration.millis(500)),
							Stream.mapEffect((chunk) =>
								Effect.gen(function* () {
									const last = Arr.last(chunk)
									if (Option.isSome(last)) {
										yield* updateCheckpoint(last.value.sequenceNumber)
										yield* Effect.logTrace(
											`Projector ${projectorName}: Gap-filler advanced checkpoint to ${last.value.sequenceNumber} (${chunk.length} events skipped)`
										).pipe(
											trace(projectorName, "Handler", "Checkpoint", "gap-advance", {
												seq: last.value.sequenceNumber,
												count: chunk.length,
											})
										)
									}
								})
							),
							Stream.runDrain
						)
						yield* Effect.all(
							[
								drainIgnored,
								advanceToFrontierEverySecond({
									store,
									sequenced,
									projectorName,
									filters,
									checkpoint: Ref.get(checkpointRef),
									ownSkipped: (after, upTo) =>
										Effect.map(Ref.get(skippedRef), (skipped) =>
											HashSet.size(HashSet.filter(skipped, (seq) => seq > after && seq <= upTo))
										),
									advance: updateCheckpoint,
								}),
							],
							{ concurrency: "unbounded", discard: true }
						)
					})
				)

				/**
				 * Checkpoint commit function passed to the developer's handler.
				 * Updates the checkpoint and signals that processing is complete,
				 * allowing the gap-filler to run if the queue is empty.
				 */
				const commitCheckpoint = (
					event: LiveEventNode<Reg, EventTags[number]>
				): Effect.Effect<void, SqlError.SqlError | ProjectorLeaseLostError, never> => {
					const seq = event.sequenceNumber
					return Effect.gen(function* () {
						yield* updateCheckpoint(seq)
						yield* Effect.logTrace(
							`Projector ${projectorName}: commitCheckpoint advanced checkpoint to ${seq}`
						).pipe(trace(projectorName, "Handler", "Checkpoint", "advance", { seq }))

						// Check if queue is empty by reading the size ref
						const queueSize = yield* SubscriptionRef.get(queueSizeRef)
						const isEmpty = queueSize === 0

						if (isEmpty) {
							// No pending events, open latch to allow gap-filler
							yield* Effect.logTrace(
								`Projector ${projectorName}: After commit, queue empty, opening latch for gap-filler`
							).pipe(trace(projectorName, "Handler", "Handler", "latch-open"))
							yield* latch.open
						} else {
							yield* Effect.logTrace(
								`Projector ${projectorName}: After commit, queue has ${queueSize} pending events, latch remains closed`
							)
						}
					})
				}

				// Use the watched stream that updates size ref on each take
				const queueStream = watchedQueueStream.pipe(
					// Close latch when taking events (signals: busy processing)
					Stream.tap((event) =>
						Effect.gen(function* () {
							yield* Effect.logTrace(
								`Projector ${projectorName}: Handler consuming event from queue`,
								{ eventTag: event.tag, sequenceNumber: event.sequenceNumber }
							).pipe(
								trace(projectorName, "Queue", "Handler", "take", {
									tag: event.tag,
									seq: event.sequenceNumber,
								})
							)
							yield* latch.close
						})
					)
				)

				// On the feed: the producer reads the feed into the queue; rows that
				// do not decode are recorded, not queued; the idle advance replaces the
				// gap filler (projector/Consumer.ts, T6). Its failure ends the tenure.
				const feedConsumer = Option.isSome(feed)
					? Option.some(
							yield* makeFeedConsumer(feed.value, { id: projectorId, tags: config.eventTags })
						)
					: Option.none()
				// Its requirement (the runner's registration) on the checkpoint row.
				if (Option.isSome(feedConsumer)) {
					yield* markFreshness({
						schema: projectorSchema,
						projectorId,
						requirementMs: feedConsumer.value.settings.requirementMs,
						paused: false,
					}).pipe(Effect.provideService(SqlClient.SqlClient, sql))
				}
				/** A batch permit at the projector's priority on the feed (as is without one). */
				const permit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
					Option.match(feedConsumer, {
						onNone: () => withBatchPermit(effect),
						onSome: (consumer) => consumer.withBatchPermit(effect),
					})
				const feedProducer = Option.isSome(feedConsumer)
					? Option.some(
							yield* Effect.forkScoped(
								runQueueProducer({
									consumer: feedConsumer.value,
									from: Math.max(0, initialCheckpoint - 1),
									batchSize: 1_000,
									offer: (item) =>
										isUndecodable(item)
											? recordUnreadable(item)
											: latch.close.pipe(
													Effect.andThen(queueOffer(item as LiveEventNode<Reg, EventTags[number]>)),
													Effect.andThen(PubSub.publish(eventArrivalSignal, void 0)),
													Effect.asVoid
												),
									awaitsCommit: (item) => !isUndecodable(item),
									awaitDrained: SubscriptionRef.changes(queueSizeRef).pipe(
										Stream.filter((size) => size === 0),
										Stream.runHead,
										Effect.asVoid
									),
									isDrained: Effect.map(SubscriptionRef.get(queueSizeRef), (size) => size === 0),
									checkpoint: Ref.get(checkpointRef),
									advance: (seq) => permit(updateCheckpoint(seq)),
									beforeAdvance: (after, upTo) =>
										Undecodable.warnUnregistered(sequenced, projectorName, after, upTo),
								})
							)
						)
					: Option.none()

				// Start the gap-filler worker: runs when latch is open (queue empty)
				if (Option.isNone(feed))
					yield* Effect.logTrace(`Projector ${projectorName}: Gap-filler worker started`)
				if (Option.isNone(feed))
					yield* Effect.gen(function* () {
						// Separate subscription for gap-filler race to peek for new events
						const raceSignalSubscription = yield* PubSub.subscribe(eventArrivalSignal)

						yield* Effect.logTrace(
							`Projector ${projectorName}: Gap-filler waiting for latch to open...`
						)
						// Wait for latch to open (queue becomes empty)
						yield* latch.await
						yield* Effect.logTrace(
							`Projector ${projectorName}: Latch opened! Starting gap-filler race`
						)

						// Race gap-filler against next event arrival
						// Note: Cannot use TQueue.peek because queue is consumed by Stream.fromTQueue
						// Instead, peek the signal subscription which is fed by the producer
						const raceResult = yield* Effect.race(
							runGapFiller.pipe(
								Effect.tap(() =>
									Effect.logTrace(`Projector ${projectorName}: Gap-filler completed`)
								),
								Effect.as("gap-filler")
							),
							PubSub.take(raceSignalSubscription).pipe(
								Effect.tap(() =>
									Effect.logTrace(
										`Projector ${projectorName}: New event signal received, interrupting gap-filler`
									).pipe(trace(projectorName, "Producer", "Handler", "gap-interrupt"))
								),
								Effect.as("event-arrived")
							)
						)
						yield* Effect.logTrace(
							`Projector ${projectorName}: Race completed, winner: ${raceResult}`
						)
					}).pipe(Effect.scoped, Effect.forever, Effect.forkScoped)

				// Invoke the developer's handler with the full context. On the feed its
				// transactions take a batch permit, and it runs against the producer.
				const handling = handlerFn({
					stream: queueStream,
					commitCheckpoint,
					sql,
					schemaSql,
					schema: projectorSchema,
					withSchemaTransaction: Option.isSome(feed)
						? <A, E, R>(effect: Effect.Effect<A, E, R>) => permit(withSchemaTransaction(effect))
						: withSchemaTransaction,
					metrics,
				})
				return yield* Option.match(feedProducer, {
					onNone: () => handling,
					onSome: (producer) => Effect.raceFirst(handling, Fiber.join(producer)),
				})
			})
		)

		// Stand by for the lease, run while holding it, and go back to standby
		// whenever it is lost. A transient failure restarts the tenure from the
		// checkpoint with backoff. If the handler fails for any other reason,
		// fail the mailbox so checkpointStream consumers are notified.
		const execute = runWhileLeased(leaseKey, runLeased).pipe(
			retryTransient({ label: `Projector ${projectorName}` }),
			Effect.tapCause((cause) =>
				Effect.all([
					Queue.failCause(cpMailbox, cause),
					Effect.logError(`Projector ${projectorName}: stopped`).pipe(
						trace(projectorName, "Handler", "Handler", "error")
					),
				])
			)
		)

		// Read-only effect to query the current checkpoint from the database
		const getCheckpoint = Effect.gen(function* () {
			const sql = makeDateTimeSafeSql(yield* SqlClient.SqlClient)
			const schemaSql = makeSchemaSql(sql, projectorSchema)
			const rows = yield* schemaSql`
				SELECT last_sequence_number
				FROM projection_checkpoints
				WHERE projection_id = ${projectorId}
			`
			return Number(rows[0]?.last_sequence_number ?? 0)
		})

		// Computes the difference between the latest event in the store
		// and this projector's checkpoint — indicates how far behind we are
		const getLag = Effect.gen(function* () {
			const store = yield* EventStoreReader
			const sequenced = yield* Sequenced
			const currentCheckpoint = yield* getCheckpoint
			const latestSeq = yield* sequenced.head.current
			return latestSeq - currentCheckpoint
		})

		const checkpointStream: Stream.Stream<number | null, unknown> = Stream.concat(
			Stream.make(null),
			Stream.fromQueue(cpMailbox)
		)

		const stepFn = config.step
		const catchUp =
			stepFn === undefined
				? undefined
				: CatchUp.makeUnit({
						id: projectorId,
						name: projectorName,
						schema: projectorSchema,
						registry: eventRegistry,
						tags: config.eventTags,
						freshness: Option.none(),
						setup: Effect.succeed(
							config.setupIdentity === undefined
								? CatchUp.SetupExpectation.Recorded()
								: CatchUp.SetupExpectation.Hash({
										hash: setupHashOf(
											projectorSchema,
											projectorId,
											config.setupIdentity,
											config.setupFn
										),
									})
						),
						install: Effect.gen(function* () {
							const sql = makeDateTimeSafeSql(yield* SqlClient.SqlClient)
							return yield* runProjectorSetup(
								sql,
								makeSchemaSql(sql, projectorSchema),
								projectorSchema,
								projectorId,
								config.setupIdentity,
								config.setupFn,
								Option.some(leaseKey)
							)
						}),
						runsAlone: () => false,
						apply: (events) =>
							Effect.gen(function* () {
								const sql = makeDateTimeSafeSql(yield* SqlClient.SqlClient)
								// TS limitation (as the old builder's step): the range read returns
								// rows of `config.eventTags` only, typed registry-erased.
								yield* stepFn(
									events as unknown as Arr.NonEmptyReadonlyArray<
										LiveEventNode<Reg, EventTags[number] & string>
									>,
									{ sql, schemaSql: makeSchemaSql(sql, projectorSchema), schema: projectorSchema }
								)
								return { applied: events.length, skipped: 0 }
							}),
						onUndecodable: (undecodable) =>
							Effect.andThen(
								Metric.update(metrics.eventsFailed, 1),
								undecodableTracker.note(
									undecodable,
									"passed by a step, checkpoint advanced past it"
								)
							),
						onApplied: (applied) => Metric.update(metrics.eventsProcessed, applied),
					})

		return {
			...(catchUp === undefined ? {} : { catchUp }),
			id: projectorId,
			name: projectorName,
			description: projectorDescription,
			eventTags,
			execute: execute.pipe(
				Effect.annotateLogs({
					"projector.name": projectorName,
					"projector.schema": projectorSchema,
					"projector.id": projectorId,
				})
			),
			metrics,
			getLastError: Effect.succeed(Option.none<ProjectorLastError>()),
			getUndecodable: undecodableTracker.summary,
			getCheckpoint,
			getLag,
			checkpointStream,
		}
	}
}

/**
 * Main entry point for creating free-form relational projectors.
 * Gives the developer full control over stream processing and checkpoint management.
 */
export const FreeRelationalProjector = {
	for: FreeRelationalProjectorBuilder.for,
}
