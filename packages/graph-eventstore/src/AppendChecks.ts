/**
 * Checks every store's `append` runs before writing: deprecated tags
 * (`ensureEmittable`), backlink tags (`enforceBacklinkTags`) and commutativity
 * rules (`enforceCommutativity`).
 *
 * A rule names two backlink paths that must reach the same event (see
 * `CommutativityRule`). Paths are walked over the materialised
 * `backlink_paths` where a store keeps them; where a step's key is not there —
 * an event stored before `addBacklink` added the key, a replicated event (no
 * paths are materialised for those), or a store that keeps none (SQLite) — the
 * walk reads that event from the store with its added backlinks derived, so a
 * missing materialisation never passes for an absent backlink.
 */
import { Effect, HashMap, Option, Predicate } from "effect"

import { backlinkTagMismatch, backlinkTargets, deprecationOf, isUnionBacklink } from "./EventRegistry.js"
import { CommutativityViolationError, DeprecatedEventEmitted, InvalidBacklinkTag } from "./GraphEventStoreClient.js"

import type { CommutativityRule, PathStep } from "./CommutativityPath.js"
import type { SealedEventRegistry } from "./EventRegistry.js"

/** What rule checking needs to know about one event. */
export interface CommutativityNode {
	readonly id: string
	readonly tag: string
	/**
	 * Present backlinks, key → parent id. For a stored event, the registry's
	 * current view (stored keys plus those `addBacklink` derives); for an event
	 * being appended, as written.
	 */
	readonly backlinks: Readonly<Record<string, string>>
	/** Materialised backlink paths, or `{}` where the store keeps none. */
	readonly backlinkPaths: Readonly<Record<string, unknown>>
	readonly ancestorClosure: ReadonlyArray<string>
}

/** How the checker reads stored events. */
export interface CommutativityReader<E> {
	readonly node: (id: string) => Effect.Effect<CommutativityNode, E>
	/** The ids among `ids` whose event has tag `tag`. */
	readonly withTag: (
		ids: ReadonlyArray<string>,
		tag: string
	) => Effect.Effect<ReadonlyArray<string>, E>
}

type Violation = CommutativityViolationError["violations"][number]

type Paths = Readonly<Record<string, unknown>>

interface Cursor {
	readonly id: string
	readonly tag: string
	readonly paths: Paths
}

/** The `backlink_paths` entry for one backlink: `{ _id, …parent paths }`, under `[Tag]` for a union. */
export const backlinkPathEntry = (
	definition: unknown,
	parentId: string,
	parentTag: string,
	parentPaths: Paths
): Record<string, unknown> =>
	isUnionBacklink(definition)
		? { [`[${parentTag}]`]: { _id: parentId, ...parentPaths } }
		: { _id: parentId, ...parentPaths }

/**
 * Present backlinks of a live node's `immediateBacklinkIds` (required keys are
 * ids, optional keys `Option`s).
 */
export const presentBacklinks = (immediateBacklinkIds: unknown): Record<string, string> =>
	Object.fromEntries(
		Object.entries(Predicate.isObject(immediateBacklinkIds) ? immediateBacklinkIds : {}).flatMap(
			([key, value]): ReadonlyArray<readonly [string, string]> =>
				typeof value === "string"
					? [[key, value]]
					: Option.isOption(value) && Option.isSome(value)
						? [[key, String(value.value)]]
						: []
		)
	)

export const formatCommutativityPath = (path: ReadonlyArray<PathStep>): string =>
	path.map((s) => (typeof s === "string" ? s : `${s.key}[${s.narrow}]`)).join(".")

const rulesOf = (registry: SealedEventRegistry, tag: string): ReadonlyArray<CommutativityRule> => {
	const definition: unknown = registry.events[tag]
	return Predicate.hasProperty(definition, "commutes") && Array.isArray(definition.commutes)
		? (definition.commutes as ReadonlyArray<CommutativityRule>)
		: []
}

const asPaths = (value: unknown): Option.Option<Paths> =>
	Predicate.isObject(value) ? Option.some(value) : Option.none()

const cursorAt = (paths: Paths, tag: string): Option.Option<Cursor> =>
	typeof paths._id === "string" ? Option.some({ id: paths._id, tag, paths }) : Option.none()

/**
 * The single `[Tag]` branch of a materialised union entry. A union backlink
 * links exactly one event, so exactly one branch is present.
 */
const unionBranch = (entry: Paths): Option.Option<Cursor> => {
	const branches = Object.keys(entry).filter((key) => key.startsWith("[") && key.endsWith("]"))
	return branches.length === 1
		? Option.flatMap(asPaths(entry[branches[0]]), (paths) =>
				cursorAt(paths, branches[0].slice(1, -1))
			)
		: Option.none()
}

/**
 * Check every rule of every event in `chain` (the events being appended, in
 * chain order); fails with all violations at once.
 */
export const enforceCommutativity = <E>(
	registry: SealedEventRegistry,
	chain: ReadonlyArray<CommutativityNode>,
	reader: CommutativityReader<E>
): Effect.Effect<void, CommutativityViolationError | E> => {
	const inChain = HashMap.fromIterable(chain.map((node) => [node.id, node] as const))

	const lookup = (id: string): Effect.Effect<CommutativityNode, E> =>
		Option.match(HashMap.get(inChain, id), {
			onSome: Effect.succeed,
			onNone: () => reader.node(id),
		})

	/** The single (non-union) target of `key` on events of `tag`, if that is what it is. */
	const singleTarget = (tag: string, key: string): Option.Option<string> => {
		const definition = registry.events[tag]?.backlinks[key]
		const targets = backlinkTargets(definition)
		return !isUnionBacklink(definition) && targets.length === 1
			? Option.some(targets[0])
			: Option.none()
	}

	const materialised = (cursor: Cursor, key: string): Option.Option<Cursor> =>
		Option.flatMap(asPaths(cursor.paths[key]), (entry) =>
			typeof entry._id === "string"
				? Option.flatMap(singleTarget(cursor.tag, key), (tag) => cursorAt(entry, tag))
				: unionBranch(entry)
		)

	const fetched = (cursor: Cursor, key: string): Effect.Effect<Option.Option<Cursor>, E> =>
		lookup(cursor.id).pipe(
			Effect.flatMap((node) =>
				Option.match(Option.fromNullishOr(node.backlinks[key]), {
					onNone: () => Effect.succeed(Option.none<Cursor>()),
					onSome: (parentId) =>
						lookup(parentId).pipe(
							Effect.map((parent) =>
								Option.some({ id: parent.id, tag: parent.tag, paths: parent.backlinkPaths })
							)
						),
				})
			)
		)

	const step = (cursor: Cursor, pathStep: PathStep): Effect.Effect<Option.Option<Cursor>, E> => {
		const key = typeof pathStep === "string" ? pathStep : pathStep.key
		const accepts = (next: Cursor) => typeof pathStep === "string" || next.tag === pathStep.narrow
		return Option.match(materialised(cursor, key), {
			onSome: (next) => Effect.succeed(Option.some(next)),
			onNone: () => fetched(cursor, key),
		}).pipe(Effect.map(Option.filter(accepts)))
	}

	const resolve = (
		root: CommutativityNode,
		path: ReadonlyArray<PathStep>
	): Effect.Effect<Option.Option<string>, E> =>
		Effect.reduce(
			path,
			() => Option.some<Cursor>({ id: root.id, tag: root.tag, paths: root.backlinkPaths }),
			(cursor, pathStep) =>
				Option.match(cursor, {
					onNone: () => Effect.succeed(Option.none<Cursor>()),
					onSome: (current) => step(current, pathStep),
				})
		).pipe(Effect.map(Option.map((cursor) => cursor.id)))

	/** Events of `tag` in the causal past of `root.backlinks[key]`, the linked event included. */
	const reach = (
		root: CommutativityNode,
		key: string,
		tag: string
	): Effect.Effect<Option.Option<ReadonlyArray<string>>, E> =>
		Option.match(Option.fromNullishOr(root.backlinks[key]), {
			onNone: () => Effect.succeed(Option.none()),
			onSome: (linked) =>
				lookup(linked).pipe(
					Effect.flatMap((node) => {
						const candidates = [linked, ...node.ancestorClosure]
						const chainTagged = candidates.filter((id) =>
							Option.exists(HashMap.get(inChain, id), (n) => n.tag === tag)
						)
						const stored = candidates.filter((id) => !HashMap.has(inChain, id))
						return (stored.length === 0 ? Effect.succeed([]) : reader.withTag(stored, tag)).pipe(
							Effect.map((ids) => Option.some([...chainTagged, ...ids]))
						)
					})
				),
		})

	const check = (
		node: CommutativityNode,
		rule: CommutativityRule
	): Effect.Effect<Option.Option<Violation>, E> =>
		"convergesTo" in rule
			? Effect.all([
					reach(node, rule.via[0], rule.convergesTo),
					reach(node, rule.via[1], rule.convergesTo),
				]).pipe(
					Effect.map(([a, b]) =>
						Option.flatMap(Option.all([a, b]), ([reachedA, reachedB]) =>
							reachedA.length === 0 ||
							reachedB.length === 0 ||
							reachedA.some((id) => reachedB.includes(id))
								? Option.none()
								: Option.some({
										eventTag: node.tag,
										pathA: `${rule.via[0]}…${rule.convergesTo}`,
										pathB: `${rule.via[1]}…${rule.convergesTo}`,
										resolvedA: [...reachedA].sort().join(","),
										resolvedB: [...reachedB].sort().join(","),
									})
						)
					)
				)
			: Effect.all([resolve(node, rule.pathA), resolve(node, rule.pathB)]).pipe(
					Effect.map(([a, b]) =>
						Option.flatMap(Option.all([a, b]), ([resolvedA, resolvedB]) =>
							resolvedA === resolvedB
								? Option.none()
								: Option.some({
										eventTag: node.tag,
										pathA: formatCommutativityPath(rule.pathA),
										pathB: formatCommutativityPath(rule.pathB),
										resolvedA,
										resolvedB,
									})
						)
					)
				)

	return Effect.forEach(chain, (node) =>
		Effect.forEach(rulesOf(registry, node.tag), (rule) => check(node, rule))
	).pipe(
		Effect.map((perNode) => perNode.flat().flatMap(Option.toArray)),
		Effect.flatMap((violations) =>
			violations.length === 0
				? Effect.void
				: Effect.fail(new CommutativityViolationError({ violations }))
		)
	)
}

/**
 * Every backlink in `chain` names a tag the registry declares for that key;
 * fails on the first one that doesn't, shared by every store's `append` the
 * same way {@link enforceCommutativity} is.
 *
 * Existence (the DAG) and payload shape (requirements) are checked elsewhere;
 * neither looks at a backlink's target's TAG, which is how a real id of the
 * wrong kind (2026-11-08: a `scheduledSurveyAssignment` backlink holding a
 * `QuestionnaireSurveyScheduled` id) passed every check on the way in.
 *
 * A target not resolvable here — not in this chain, and `reader.node`
 * answers `EventNotFoundError` — is skipped rather than failed: a local
 * store may legitimately append an event backlinking to a reference it
 * hasn't replicated yet ("reference events arrive late" is a known shape of
 * this store). Existence is a separate, store-specific concern; the
 * replicated-insert path, where every parent is already known to exist,
 * enforces this check unconditionally.
 */
export const enforceBacklinkTags = <E extends { readonly _tag: string }>(
	registry: SealedEventRegistry,
	chain: ReadonlyArray<CommutativityNode>,
	reader: CommutativityReader<E>
): Effect.Effect<void, InvalidBacklinkTag | E> => {
	const inChain = HashMap.fromIterable(chain.map((node) => [node.id, node] as const))

	const actualTagOf = (id: string): Effect.Effect<Option.Option<string>, E> =>
		Option.match(HashMap.get(inChain, id), {
			onSome: (node) => Effect.succeed(Option.some(node.tag)),
			onNone: () =>
				reader.node(id).pipe(
					Effect.map((node) => Option.some(node.tag)),
					// `E` is generic here (every store's own union of errors), so this
					// is a runtime tag check rather than `catchTag`, which needs the
					// literal to already be a member of a concrete union.
					Effect.catch((e: E) =>
						Predicate.isTagged(e, "EventNotFoundError")
							? Effect.succeed(Option.none<string>())
							: Effect.fail(e)
					)
				),
		})

	const backlinkEntries = chain.flatMap((node) =>
		Object.entries(node.backlinks).map(([key, targetId]) => ({ node, key, targetId }))
	)

	return Effect.forEach(backlinkEntries, ({ node, key, targetId }) =>
		actualTagOf(targetId).pipe(
			Effect.map((actualTag) =>
				Option.flatMap(actualTag, (tag) =>
					Option.fromNullishOr(backlinkTagMismatch(registry, node.tag, key, tag)).pipe(
						Option.map(
							(expectedTags) =>
								new InvalidBacklinkTag({
									eventTag: node.tag,
									backlinkKey: key,
									targetId,
									actualTag: tag,
									expectedTags,
								})
						)
					)
				)
			)
		)
	).pipe(
		Effect.flatMap((results) => {
			const mismatch = results.find(Option.isSome)
			return mismatch === undefined ? Effect.void : Effect.fail(mismatch.value)
		})
	)
}

/**
 * Runtime backstop for `EmittableTag`: fails with `DeprecatedEventEmitted` on
 * the first deprecated tag. Every store's `append` runs it before writing.
 */
export const ensureEmittable = (
	registry: SealedEventRegistry,
	tags: ReadonlyArray<string>
): Effect.Effect<void, DeprecatedEventEmitted> =>
	Effect.forEach(
		tags,
		(tag) =>
			Option.match(deprecationOf(registry, tag), {
				onNone: () => Effect.void,
				onSome: (deprecation) =>
					Effect.fail(
						new DeprecatedEventEmitted({
							tag,
							reason: deprecation.reason,
							supersededBy: [...deprecation.supersededBy],
						})
					),
			}),
		{ discard: true }
	)
