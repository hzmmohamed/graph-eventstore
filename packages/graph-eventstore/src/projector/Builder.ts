/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import type * as SqlError from "effect/sql/SqlError"
import { Effect } from "effect"
import * as Arr from "effect/Array"

import type { SealedEventRegistry } from "../EventRegistry.js"
import type { EventStoreReader } from "../EventStore.js"
import type { LiveEventNode } from "../GraphNode.js"
import type { DdlText } from "./Ddl.js"
import type { Freshness } from "./Freshness.js"
import * as Declaration from "./Declaration.js"
import type { DeclarationItem, TableOptions, ViewOptions } from "./Declaration.js"
import type { Intent } from "./Intent.js"
import type { LintOptions } from "./Lint.js"
import type { AnyEvent } from "./Lookup.js"
import * as Rows from "./Rows.js"
import type { RowsShape, Untyped } from "./Rows.js"
import * as Runtime from "./Runtime.js"
import type { BuiltRuntimeProjector, Handler, HandlerContext, HandlerSpec } from "./Runtime.js"
import type { Escape, Migration } from "./Setup.js"

type TagOf<Reg extends SealedEventRegistry> = keyof Reg["events"] & string

/** A handler's writes, as intents; it may read the event DAG (`backlinks.x.fetch`): the runtime provides the store. */
export type ProjectorHandler<Reg extends SealedEventRegistry, Tag extends TagOf<Reg>> = (
	event: LiveEventNode<Reg, Tag>,
	ctx: HandlerContext
) => Effect.Effect<ReadonlyArray<Intent>, unknown, EventStoreReader>

interface Config<Id extends string = string> {
	readonly id: Id | undefined
	readonly name: string | undefined
	readonly schema: string
	readonly description: string
	readonly version: number
	readonly items: ReadonlyArray<DeclarationItem>
	readonly escapes: ReadonlyArray<Escape>
	readonly migrations: ReadonlyArray<Migration>
	readonly tags: ReadonlyArray<string>
	readonly handlers: Readonly<Record<string, HandlerSpec>>
	readonly lint: LintOptions
	readonly wideEventContext?: (
		event: AnyEvent
	) => Effect.Effect<Record<string, unknown>, unknown, EventStoreReader>
	readonly batchSize?: number
	readonly freshness?: Freshness
}

export class ProjectorBuilder<
	Reg extends SealedEventRegistry,
	Tags extends TagOf<Reg> = never,
	R extends RowsShape<R> = Untyped,
	HasId extends boolean = false,
	HasName extends boolean = false,
	HasFreshness extends boolean = false,
	/** The id, literal from `withId` (placement tables key on it). */
	Id extends string = string,
> {
	private constructor(
		private readonly registry: Reg,
		private readonly config: Config<Id>
	) {}

	static for<Reg extends SealedEventRegistry>(registry: Reg): ProjectorBuilder<Reg> {
		return new ProjectorBuilder(registry, {
			id: undefined,
			name: undefined,
			schema: "public",
			description: "",
			version: 0,
			items: [],
			escapes: [],
			migrations: [],
			tags: [],
			handlers: {},
			lint: {},
		})
	}

	private with<
		T extends TagOf<Reg> = Tags,
		R2 extends RowsShape<R2> = R,
		I extends boolean = HasId,
		N extends boolean = HasName,
		F extends boolean = HasFreshness,
	>(patch: Partial<Config<Id>>): ProjectorBuilder<Reg, T, R2, I, N, F, Id> {
		return new ProjectorBuilder(this.registry, { ...this.config, ...patch })
	}

	/** The projector's id; also its checkpoint row's and its lease's. Kept literal. */
	withId<const NewId extends string>(
		id: NewId
	): ProjectorBuilder<Reg, Tags, R, true, HasName, HasFreshness, NewId> {
		return new ProjectorBuilder<Reg, Tags, R, true, HasName, HasFreshness, NewId>(this.registry, {
			...this.config,
			id,
		})
	}

	withName(name: string): ProjectorBuilder<Reg, Tags, R, HasId, true, HasFreshness, Id> {
		return this.with({ name })
	}

	/** The schema the declaration lives in (created at first start). */
	withSchema(schema: string): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.with({ schema })
	}

	description(
		description: string
	): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.with({ description })
	}

	/** Bump to truncate the declared tables and replay from 0 (the handlers' meaning changed). */
	version(version: number): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.with({ version })
	}

	/** Wide-event fields of an event (e.g. its org), merged over each batch. */
	withWideEventContext(
		context: (
			event: LiveEventNode<Reg, TagOf<Reg>>
		) => Effect.Effect<Record<string, unknown>, unknown, EventStoreReader>
	): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.with({
			// TS limitation, confirmed by removing the cast (TS2322): `Config["wideEventContext"]`
			// is stored once per builder instance over the erased `AnyEvent =
			// LiveEventNode<SealedEventRegistry, string>`, but `context` is typed over this
			// builder's own `Reg`/`Tag`. `LiveEventNodeSingle<SealedEventRegistry, string>` is not
			// assignable to `LiveEventNode<Reg, TagOf<Reg>>` ("the types of 'id[TypeId]' are
			// incompatible… Type '{ readonly [x: string]: string }' is not assignable to type
			// '{ readonly [K in TagOf<Reg>]: TagOf<Reg>] }'"). Safe at runtime: `Runtime.ts` only
			// ever invokes this with events the registry itself produced.
			wideEventContext: context as unknown as Config["wideEventContext"],
		})
	}

	/**
	 * Relations and types outside the projector its declaration may name: smart
	 * tag `@foreignKey` targets (`network_model.projects`), types made by
	 * `.escape` in `public` (`day_of_week`).
	 */
	external(options: {
		readonly tables?: ReadonlyArray<string>
		readonly types?: ReadonlyArray<string>
	}): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.with({
			lint: {
				...this.config.lint,
				knownExternalTables: [
					...(this.config.lint.knownExternalTables ?? []),
					...(options.tables ?? []),
				],
				knownTypes: [...(this.config.lint.knownTypes ?? []), ...(options.types ?? [])],
			},
		})
	}

	enum(
		name: string,
		values: ReadonlyArray<string>,
		options: { readonly comment?: string } = {}
	): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.with({ items: [...this.config.items, Declaration.enumType(name, values, options)] })
	}

	table(
		name: keyof R & string,
		ddl: DdlText,
		options: TableOptions = {}
	): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.with({ items: [...this.config.items, Declaration.table(name, ddl, options)] })
	}

	/** A table other projections' shards read; in phase 0, the same as `.table`. */
	reference(
		name: keyof R & string,
		ddl: DdlText,
		options: TableOptions = {}
	): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.table(name, ddl, options)
	}

	index(ddl: DdlText): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.with({ items: [...this.config.items, Declaration.index(ddl)] })
	}

	view(
		name: string,
		ddl: DdlText,
		options: ViewOptions = {}
	): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.with({ items: [...this.config.items, Declaration.view(name, ddl, options)] })
	}

	/** Setup outside the declaration, before the diff (so a type it creates can be used by declared tables), in the setup's transaction. */
	escape(
		run: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError.SqlError>
	): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.with({
			escapes: [
				...this.config.escapes,
				{ text: run.toString(), run: Effect.asVoid(Effect.flatMap(SqlClient.SqlClient, run)) },
			],
		})
	}

	/** SQL run inside the setup when upgrading from version `from` (with a `.version` bump). */
	migration(
		from: number,
		sql: DdlText
	): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.with({ migrations: [...this.config.migrations, { from, sql }] })
	}

	/** The generated row types (P0.8). */
	rows<R2 extends RowsShape<R2>>(): ProjectorBuilder<
		Reg,
		Tags,
		R2,
		HasId,
		HasName,
		HasFreshness,
		Id
	> {
		return this.with<Tags, R2>({})
	}

	/**
	 * The projector's latency requirement (freshness SLA §2): `Freshness.INTERACTIVE`,
	 * `.NEAR`, `.ANALYTIC` or `Freshness.of(duration)`. Required: `build()` does
	 * not compile without it.
	 */
	freshness(freshness: Freshness): ProjectorBuilder<Reg, Tags, R, HasId, HasName, true, Id> {
		return this.with<Tags, R, HasId, HasName, true>({ freshness })
	}

	/** Events per batch (default `PROJECTOR_BATCH_SIZE`, else 1,000). */
	batchSize(batchSize: number): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.with({ batchSize })
	}

	events<const T extends ReadonlyArray<TagOf<Reg>>>(
		tags: T
	): ProjectorBuilder<Reg, T[number], R, HasId, HasName, HasFreshness, Id> {
		return this.with<T[number]>({ tags, handlers: {} })
	}

	/** The handler of one subscribed tag: its writes, as intents. */
	on<Tag extends Tags>(
		tag: Tag,
		handler: ProjectorHandler<Reg, Tag>,
		options: {
			readonly sequential?: boolean
			/** The tag arrives in sync bursts: a batch mostly of bulk tags takes its permit one priority lower. */
			readonly bulk?: boolean
		} = {}
	): ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id> {
		return this.with({
			handlers: {
				...this.config.handlers,
				[tag]: {
					// TS limitation, confirmed by removing the cast (TS2322, same shape as
					// `withWideEventContext` above): `HandlerSpec.run: Handler` is the erased
					// `(event: AnyEvent) => ...` stored once per tag in a homogeneous
					// `Record<string, HandlerSpec>`, while `handler` is typed over this call's own
					// `Tag`. Not assignable ("Type 'EventIdBrand<string>' is not assignable to type
					// 'EventIdBrand<Tag>'"). Safe at runtime: `Runtime.ts` only dispatches a handler
					// to events whose `tag` equals the key it was registered under.
					run: handler as unknown as Handler,
					...(options.sequential === true ? { sequential: true } : {}),
					...(options.bulk === true ? { bulk: true } : {}),
				},
			},
		})
	}

	build(
		this: HasId extends true
			? HasName extends true
				? HasFreshness extends true
					? ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id>
					: never
				: never
			: never
	): BuiltRuntimeProjector<Id> {
		const config = this.config
		if (config.id === undefined) throw new Error("Projector id is required: call withId() first")
		if (config.name === undefined)
			throw new Error("Projector name is required: call withName() first")
		// Every declared tag is subscribed; one without a handler writes nothing.
		const handlers = Object.fromEntries(
			Arr.map(config.tags, (tag): readonly [string, HandlerSpec] => [
				tag,
				config.handlers[tag] ?? { run: () => Effect.succeed([]) },
			])
		)
		return Runtime.make({
			id: config.id,
			name: config.name,
			description: config.description,
			schema: config.schema,
			registry: this.registry,
			declaration: config.items,
			handlers,
			version: config.version,
			escapes: config.escapes,
			migrations: config.migrations,
			lint: { ...config.lint, schema: config.lint.schema ?? config.schema },
			...(config.wideEventContext === undefined
				? {}
				: { wideEventContext: config.wideEventContext }),
			...(config.batchSize === undefined ? {} : { batchSize: config.batchSize }),
			...(config.freshness === undefined ? {} : { freshness: config.freshness }),
		})
	}
}

export const Projector = {
	for: ProjectorBuilder.for,
	/** Typed intent constructors for a projector's generated rows (P0.8). */
	intents: Rows.intents,
}
