/**
 * Rules: statements over every reachable history, as pure data (V06,
 * `docs/evaluation/2026-12-10-alchemy-domain-comparison.md` §3.2 and §3.7).
 * A rule is a predicate over a query's answer; the query's sources are what
 * the rule reads.
 *
 *     export const OneOpenLoanPerBook = Rule.always("OneOpenLoanPerBook", {
 *       over: OpenLoans,          // a query (Q02)
 *       forEach: "BookAdded",     // one check per book: its id is the query's parameter
 *       holds: (open) => open <= 1,
 *     })
 *
 * - {@link always}: the predicate holds of the answer in every reachable
 *   history.
 * - {@link stable}: a relation between the answer at a downward-closed subset
 *   of a history (a past a replica may hold) and at any larger one: "a
 *   returned loan stays returned".
 * - {@link sometimes}: some reachable history satisfies the predicate (the
 *   shortest is reported).
 *
 * `forEach: tag` checks the rule once per event of that tag, with the event's
 * id as the query's parameter: the query's only parameter field, or the one
 * named by `param`. Without `forEach` the query is run with `{}`.
 *
 * Declarations only: `Model.make` checks them statically (the query's sources
 * and the `forEach` tag are in the registry, the parameter is bound), and
 * graph-eventstore-testing's `laws/Rules.ts` checks them over the command explorer's histories (V05).
 * `merge` is read by the under-merge check (`laws/Replicas.ts`, V07).
 *
 * Imported as a namespace: `Rule.always(name, …)`.
 *
 * @module
 */
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { Query } from "./Query.js"

/** Which statement a rule makes. */
export type Kind = "always" | "stable" | "sometimes"

/**
 * How a rule must fare when replicas merge (V07): `"required"` must survive
 * offline decisions; `"coordinated"` documents that the commands that can
 * break it run online only.
 */
export type Merge = "required" | "coordinated"

/** An answer before and after: what a {@link stable} rule relates. */
export interface Transition<A> {
	readonly before: A
	readonly after: A
}

/** A rule: a kind, a query and a predicate over its answers. */
export interface Rule<
	K extends Kind = Kind,
	Name extends string = string,
	P = unknown,
	A = unknown,
	Reg extends SealedEventRegistry = SealedEventRegistry,
> {
	readonly _tag: "Rule"
	readonly kind: K
	readonly name: Name
	/** The query whose answer the rule is about; its sources are what the rule reads. */
	readonly over: Query<string, P, A, Reg>
	/** The tag whose events the rule is checked for, each id as the query's parameter. */
	readonly forEach?: keyof Reg["events"] & string
	/** The parameter field the `forEach` id fills; default the query's only field. */
	readonly param?: string
	/** The predicate: of an answer, or of a {@link Transition} for a `stable` rule. */
	readonly holds: (value: K extends "stable" ? Transition<A> : A, params: P) => boolean
	/** How the rule must fare under merge (V07). */
	readonly merge?: Merge
}

/** A rule of any kind, name, query or registry. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parameters and answer vary per rule
export type AnyRule = Rule<Kind, string, any, any, any>

type Tags<Reg extends SealedEventRegistry> = keyof Reg["events"] & string

/** What every kind's definition shares. */
interface Definition<P, A, Reg extends SealedEventRegistry> {
	readonly over: Query<string, P, A, Reg>
	readonly forEach?: Tags<Reg>
	readonly param?: keyof P & string
}

const make = <K extends Kind, Name extends string, P, A, Reg extends SealedEventRegistry>(
	kind: K,
	name: Name,
	definition: Definition<P, A, Reg> & {
		readonly holds: Rule<K, Name, P, A, Reg>["holds"]
		readonly merge?: Merge
	}
): Rule<K, Name, P, A, Reg> =>
	Object.freeze({
		_tag: "Rule",
		kind,
		name,
		over: definition.over,
		holds: definition.holds,
		...(definition.forEach === undefined ? {} : { forEach: definition.forEach }),
		...(definition.param === undefined ? {} : { param: definition.param }),
		...(definition.merge === undefined ? {} : { merge: definition.merge }),
	}) as Rule<K, Name, P, A, Reg>

/** The answer satisfies `holds` in every reachable history, for every `forEach` event. */
export const always = <const Name extends string, P, A, Reg extends SealedEventRegistry>(
	name: Name,
	definition: Definition<P, A, Reg> & {
		readonly holds: (answer: A, params: P) => boolean
		readonly merge?: Merge
	}
): Rule<"always", Name, P, A, Reg> => make("always", name, definition)

/**
 * For every downward-closed subset of a reachable history and every larger
 * one, `holds({ before, after })` of the answers there, for every `forEach`
 * event the smaller one holds.
 */
export const stable = <const Name extends string, P, A, Reg extends SealedEventRegistry>(
	name: Name,
	definition: Definition<P, A, Reg> & {
		readonly holds: (transition: Transition<A>, params: P) => boolean
		readonly merge?: Merge
	}
): Rule<"stable", Name, P, A, Reg> => make("stable", name, definition)

/** Some reachable history has a `forEach` event whose answer satisfies `holds`. */
export const sometimes = <const Name extends string, P, A, Reg extends SealedEventRegistry>(
	name: Name,
	definition: Definition<P, A, Reg> & {
		readonly holds: (answer: A, params: P) => boolean
	}
): Rule<"sometimes", Name, P, A, Reg> => make("sometimes", name, definition)
