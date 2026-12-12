/**
 * What a model needs deployed, as pure data with stable hashes (L02,
 * `docs/architecture/alchemy-integration.md` §3.1, DR-09): the manifest is the
 * boundary between the core and any deploy tool. It is computed with no
 * service, and a deploy tool diffs two of them, so "nothing changed" plans
 * nothing.
 *
 *     const manifest = Deployment.manifest(Company, { store: postgresStoreSchema(options) })
 *     Deployment.diff(deployed, manifest) // [{ _tag: "QueryChanged", query: "OpenLoans", … }]
 *
 * In 0.1 the manifest carries the registry fingerprint, the store's DDL hash
 * and layout version, and one fingerprint per query. Wake classes, schedules
 * and projector fields are added by 0.3 todos (after T39); storage classes,
 * units and access by SC04, P16 and A07.
 *
 * Imported as a namespace: `Deployment.manifest(model, { store })`.
 *
 * @module
 */
import { DateTime, Option, Schema, SchemaRepresentation } from "effect"

import { hashCanonical } from "./EventHash.js"
import { probeSources } from "./QueryProbe.js"
import { fingerprint as registryFingerprint } from "./Registry.js"

import type { FilterExpr } from "./LineageEventFilter.js"
import type { Model } from "./Model.js"
import type { AnyQuery } from "./QueryRegistry.js"
import type { SealedEventRegistry } from "./EventRegistry.js"

// ============================================================================
// The manifest
// ============================================================================

/** The store a model is deployed to: its tables' structure, as `postgresStoreSchema` reports it. */
export const StoreManifest = Schema.Struct({
	/** The events table; every other object's name derives from it. */
	table: Schema.String,
	/** sha256 of the layout, the objects and the payload indexes. */
	ddlHash: Schema.String,
	/** The layout version: the store's last numbered migration step. */
	layout: Schema.Number,
	/** Whether the store keeps the `<table>_sync_status` side table (T07). */
	syncTable: Schema.Boolean,
})
export type StoreManifest = typeof StoreManifest.Type

/** One query the model exposes and the fingerprint of its definition. */
export const QueryManifest = Schema.Struct({
	name: Schema.String,
	/** A hash of the query's name, parameters schema and sources shape ({@link queryFingerprint}). */
	fingerprint: Schema.String,
})
export type QueryManifest = typeof QueryManifest.Type

/**
 * What a model needs deployed. `version` is the version of this shape; a
 * field added by a later todo bumps it.
 */
export const Manifest = Schema.Struct({
	version: Schema.Literal(1),
	/** The model's name. */
	model: Schema.String,
	/** `Registry.fingerprint` of the model's registry: independent of registration order. */
	registry: Schema.Struct({ fingerprint: Schema.String }),
	store: StoreManifest,
	/** Every query the model exposes, sorted by name. */
	queries: Schema.Array(QueryManifest),
})
export type Manifest = typeof Manifest.Type

/** What `manifest` needs beside the model. */
export interface ManifestOptions {
	/**
	 * The store's structure: `postgresStoreSchema(options)` from
	 * `graph-eventstore-postgres` with the options the store is made with (any
	 * value with these fields will do).
	 */
	readonly store: {
		readonly table: string
		readonly ddlHash: string
		readonly layout: number
		readonly syncTable: boolean
	}
}

/** The manifest of `model` deployed to `options.store`: pure data, no service. */
export const manifest = (model: Model, options: ManifestOptions): Manifest => ({
	version: 1,
	model: model.name,
	registry: { fingerprint: registryFingerprint(model.registry) },
	store: {
		table: options.store.table,
		ddlHash: options.store.ddlHash,
		layout: options.store.layout,
		syncTable: options.store.syncTable,
	},
	queries: model.queries
		.map((query) => ({ name: query.name, fingerprint: queryFingerprint(query) }))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
})

// ============================================================================
// Query fingerprints
// ============================================================================

/** Stands for a value of the filter that came from the parameters. */
const PARAM = "?param"

/** Every scalar in a generated parameter value (a `DateTime` as its ISO string). */
const scalarsOf = (value: unknown, into: Set<unknown>): Set<unknown> => {
	if (DateTime.isDateTime(value)) into.add(DateTime.formatIso(value))
	else if (Array.isArray(value)) for (const item of value) scalarsOf(item, into)
	else if (value !== null && typeof value === "object")
		for (const item of Object.values(value)) scalarsOf(item, into)
	else if (typeof value === "string" || typeof value === "number" || typeof value === "bigint")
		into.add(value)
	return into
}

/**
 * A plain copy of `value` with every scalar that is one of `params` replaced
 * by {@link PARAM}: what is left is what the definition wrote, not what the
 * caller passed.
 */
const abstracted = (value: unknown, params: Set<unknown>): unknown => {
	if (value === undefined) return undefined
	if (DateTime.isDateTime(value)) return abstracted(DateTime.formatIso(value), params)
	if (Array.isArray(value)) return value.map((item) => abstracted(item, params))
	if (value !== null && typeof value === "object")
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, abstracted(item, params)]))
	if (typeof value === "bigint") return params.has(value) ? PARAM : value.toString()
	return params.has(value) ? PARAM : value
}

/** The shape of one filter expression: its tree and leaves, parameter values abstracted. */
const shapeOf = (expr: FilterExpr<SealedEventRegistry>, params: Set<unknown>): unknown => {
	switch (expr._tag) {
		case "FilterOr":
			return { or: expr.filters.map((f) => shapeOf(f, params)) }
		case "FilterAnd":
			return { and: expr.filters.map((f) => shapeOf(f, params)) }
		case "LineageEventFilter":
			return {
				tag: expr.eventTag,
				predicate: abstracted(expr.payloadPredicate, params),
				// Described under its name before AE03 renamed the field, so fingerprints stay as they were.
				tracesTo: abstracted(expr.lineage, params),
				ids: abstracted(expr.ids, params),
				occurredAt: abstracted(expr.occurredAt, params),
			}
	}
}

/** The canonical description of a parameters schema: Effect's schema representation of its AST. */
const paramsDescription = (query: AnyQuery): unknown => {
	try {
		return SchemaRepresentation.toJson(SchemaRepresentation.toRepresentation(query.params.ast))
	} catch {
		return { unrepresentable: String(query.params.ast) }
	}
}

/**
 * A stable hash of a query's definition: its name, its parameters schema and
 * the shape of its sources. The fold is a function and is not hashed.
 *
 * - **Parameters:** Effect's `SchemaRepresentation` of the schema's AST (a
 *   brand is not part of it, so `Id("A")` and `Id("B")` describe alike; the
 *   sources name the tag anyway).
 * - **Sources:** a function of the parameters, so it is probed, as
 *   `Model.make` probes it: called with parameters generated from the schema
 *   by fixed seeds. Each result is described as its tree of `or`, `and` and
 *   leaves (tag, payload predicate, `lineage`, `ids`, `occurredAt` window),
 *   with every value that equals a generated parameter's
 *   scalar replaced by a placeholder, so the description names what the
 *   definition wrote (tags, roles, constants), not the generated values. The
 *   distinct descriptions are sorted. Sources no probe reached hash as `null`.
 *
 * The value is `hashCanonical` of `{ fingerprint: 2, name, params, sources }`,
 * where `2` is the version of this description (1 also described each leaf's advisory flag).
 */
export const queryFingerprint = (query: AnyQuery): string => {
	const sources = Option.match(probeSources(query), {
		onNone: () => null,
		onSome: (probes) => {
			const shapes = new Map<string, unknown>()
			for (const probe of probes) {
				const shape = shapeOf(probe.sources, scalarsOf(probe.params, new Set()))
				shapes.set(JSON.stringify(shape), shape)
			}
			return [...shapes.keys()].sort().map((key) => shapes.get(key))
		},
	})
	return hashCanonical({ fingerprint: 2, name: query.name, params: paramsDescription(query), sources })
}

// ============================================================================
// Diff
// ============================================================================

/** One thing a deploy from manifest `a` to manifest `b` would change. */
export type Change =
	| { readonly _tag: "RegistryChanged"; readonly from: string; readonly to: string }
	| {
			readonly _tag: "StoreChanged"
			readonly field: keyof StoreManifest
			readonly from: StoreManifest[keyof StoreManifest]
			readonly to: StoreManifest[keyof StoreManifest]
	  }
	| { readonly _tag: "QueryAdded"; readonly query: string; readonly fingerprint: string }
	| { readonly _tag: "QueryRemoved"; readonly query: string; readonly fingerprint: string }
	| { readonly _tag: "QueryChanged"; readonly query: string; readonly from: string; readonly to: string }

const STORE_FIELDS = ["table", "ddlHash", "layout", "syncTable"] as const

/**
 * What a deploy from `a` (deployed) to `b` (wanted) would change: the
 * registry, then each store field, then the queries by name. Empty when the
 * two describe the same deployment. The model's name is a label and is not
 * compared.
 */
export const diff = (a: Manifest, b: Manifest): ReadonlyArray<Change> => {
	const changes: Array<Change> = []
	if (a.registry.fingerprint !== b.registry.fingerprint)
		changes.push({ _tag: "RegistryChanged", from: a.registry.fingerprint, to: b.registry.fingerprint })
	for (const field of STORE_FIELDS)
		if (a.store[field] !== b.store[field])
			changes.push({ _tag: "StoreChanged", field, from: a.store[field], to: b.store[field] })
	const before = new Map(a.queries.map((q) => [q.name, q.fingerprint]))
	const after = new Map(b.queries.map((q) => [q.name, q.fingerprint]))
	for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
		const from = before.get(name)
		const to = after.get(name)
		if (from === undefined) changes.push({ _tag: "QueryAdded", query: name, fingerprint: to! })
		else if (to === undefined) changes.push({ _tag: "QueryRemoved", query: name, fingerprint: from })
		else if (from !== to) changes.push({ _tag: "QueryChanged", query: name, from, to })
	}
	return changes
}
