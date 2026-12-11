/**
 * The model: one registry with the commands and queries over it, checked
 * once, when it is made (MD01, `docs/architecture/target-api.md` §2–3, §7).
 *
 * Definitions come from a kit typed by the registry they belong to, never from
 * free functions that would need one global registry (finding R2B-10):
 *
 *     const { Query, Command, Requirement, Filter, Id } = Model.kit(library)
 *
 *     export const OpenLoans = Query.make("OpenLoans", {
 *       params: S.Struct({ book: Id("BookAdded") }),
 *       sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"], { tracesTo: { BookAdded: [book] } }),
 *       fold: (f) => f.count(),
 *       bound: { events: 10_000 },
 *     })
 *
 *     export const Library = Model.make("Library", {
 *       registry: library, commands, queries: [OpenLoans],
 *     })
 *
 * A domain's kit is a kit over the domain's own registry: the registry the
 * model's registry was built from by `.add` (sub-registries and modules are
 * R06, later). A query or command made from it names only the domain's tags.
 *
 * `make` refuses (throws {@link ModelInvalid}) a command that emits, or a
 * query that selects, a tag not in the model's registry. It warns (on
 * `model.warnings`, never thrown) about a query with no bound (`queries.md`
 * §6; materialisation policies are 0.3) and about a query selecting a tag the
 * model marks as held only as stubs on a copy (`BeyondHorizon`, rule 1′).
 * The `rules` field is stored; V06 adds its static check.
 *
 * Imported as a namespace: `Model.kit(registry)`, `Model.make(name, …)`.
 *
 * @module
 */
import { Arbitrary, Data, Effect, Exit, Option, Schema } from "effect"

import { CommandRegistry } from "./CommandRegistry.js"
import { leavesOf } from "./FilterLeaves.js"
import { queryKit } from "./Query.js"
import * as Requirement from "./Requirement.js"

import type { AnyCommandDefinition, RequirementMetadata } from "./CommandRegistry.js"
import type { CommandMetadata } from "./CommandBuilder.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FilterExpr } from "./LineageEventFilter.js"
import type { Query, QueryKit } from "./Query.js"
import type { AnyQuery } from "./QueryRegistry.js"

// ============================================================================
// Kit
// ============================================================================

/**
 * Everything a domain defines, typed by its registry: `Query`, `Filter` and
 * `Id` (the query kit, Q02), `Command` and `Requirement` (the command
 * registry's builders, T35).
 */
export interface Kit<Reg extends SealedEventRegistry> extends QueryKit<Reg> {
	readonly Command: {
		/**
		 * Starts a command typed by the registry, as
		 * `CommandRegistry.defineCommand`:
		 * `Command.make(name, metadata).withInput(schema).emits([...])…build()`.
		 */
		readonly make: CommandRegistry<Reg>["defineCommand"]
	}
	readonly Requirement: {
		/**
		 * Starts a requirement typed by the registry, as `Requirement.make`:
		 * `Requirement.make(metadata).input(schema).filters(…).validate(…)`.
		 */
		readonly make: <const M extends RequirementMetadata>(
			metadata: M
		) => Requirement.Builder<unknown, Reg, {}, M>
	}
}

/** The kit of `registry`: every definition made from it is typed by it. */
export const kit = <Reg extends SealedEventRegistry>(registry: Reg): Kit<Reg> => {
	const commands = new CommandRegistry(registry)
	return {
		...queryKit(registry),
		Command: {
			make: <const Name extends string>(name: Name, metadata: CommandMetadata) =>
				commands.defineCommand(name, metadata),
		},
		Requirement: {
			make: (metadata) => Requirement.make(commands, metadata),
		},
	}
}

// ============================================================================
// Problems and warnings
// ============================================================================

/** Why `make` refused a model. */
export type ModelProblem =
	| {
			readonly _tag: "CommandEmitsUnknownTag"
			readonly command: string
			readonly tag: string
	  }
	| {
			readonly _tag: "QuerySelectsUnknownTag"
			readonly query: string
			readonly tag: string
	  }
	| {
			readonly _tag: "DuplicateQueryName"
			readonly query: string
	  }
	| {
			readonly _tag: "HorizonTagUnknown"
			readonly tag: string
	  }

/** What `make` warns about: the model is usable, but something is likely wrong. */
export type ModelWarning =
	| {
			/** An exposed query with neither a bound nor a materialisation policy (`queries.md` §6). */
			readonly _tag: "QueryUnbounded"
			readonly query: string
			readonly message: string
	  }
	| {
			/** A query that can select tags a copy holds only as stubs: it fails there (rule 1′). */
			readonly _tag: "BeyondHorizon"
			readonly query: string
			readonly tags: ReadonlyArray<string>
			readonly message: string
	  }
	| {
			/** A query whose sources could not be computed from generated parameters: its tags are unchecked. */
			readonly _tag: "QuerySourcesUnprobed"
			readonly query: string
			readonly message: string
	  }

const problemText = (problem: ModelProblem): string => {
	switch (problem._tag) {
		case "CommandEmitsUnknownTag":
			return `command "${problem.command}" emits "${problem.tag}", which is not in the registry`
		case "QuerySelectsUnknownTag":
			return `query "${problem.query}" selects "${problem.tag}", which is not in the registry`
		case "DuplicateQueryName":
			return `query "${problem.query}" is listed more than once`
		case "HorizonTagUnknown":
			return `horizon-only tag "${problem.tag}" is not in the registry`
	}
}

/** `make` refused the model: every problem found, in the order checked. */
export class ModelInvalid extends Data.TaggedError("ModelInvalid")<{
	readonly model: string
	readonly problems: ReadonlyArray<ModelProblem>
}> {
	override get message(): string {
		return `Model "${this.model}" is invalid: ${this.problems.map(problemText).join("; ")}.`
	}
}

// ============================================================================
// Model
// ============================================================================

/** A command registry of any registry and commands. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the commands vary per model
export type AnyCommandRegistry = CommandRegistry<any, any>

/**
 * A model: a registry, the commands and queries over it, and the rules that
 * must hold. Made by {@link make}, which checks it.
 */
export interface Model<
	Name extends string = string,
	Reg extends SealedEventRegistry = SealedEventRegistry,
	Commands extends AnyCommandRegistry = AnyCommandRegistry,
	Queries extends ReadonlyArray<AnyQuery> = ReadonlyArray<AnyQuery>,
	Rules extends ReadonlyArray<unknown> = ReadonlyArray<unknown>,
> {
	readonly _tag: "Model"
	readonly name: Name
	readonly registry: Reg
	readonly commands: Commands
	/** The queries, as listed. Every one is exposed in 0.1. */
	readonly queries: Queries
	/** The rules, stored unchecked until V06. */
	readonly rules: Rules
	/** The tags a copy of this model holds only as stubs (rule 1′). */
	readonly horizonOnly: ReadonlyArray<string>
	/** What `make` found worth a look, sorted by query then kind. */
	readonly warnings: ReadonlyArray<ModelWarning>
}

/** How many generated parameter sets a query's sources are probed with. */
const PROBES = 8

/**
 * The tags a query's sources select, found by calling `sources` with
 * parameters generated from its `params` schema by fixed seeds (as
 * `Footprint.of` probes commands). `none` when no probe produced a filter.
 */
const probeTags = (query: AnyQuery): Option.Option<ReadonlyArray<string>> => {
	const schema = query.params as Schema.Codec<unknown, unknown, unknown, unknown>
	const exit = Effect.runSyncExit(
		Effect.suspend(() =>
			Arbitrary.sampleEffect(Arbitrary.schema(schema), { count: PROBES, seed: 0 })
		)
	)
	if (Exit.isFailure(exit)) return Option.none()
	const tags = new Set<string>()
	let reached = false
	for (const params of exit.value) {
		let sources: FilterExpr<SealedEventRegistry>
		try {
			sources = query.sources(params)
		} catch {
			continue
		}
		reached = true
		for (const leaf of leavesOf(sources)) tags.add(leaf.eventTag)
	}
	return reached ? Option.some([...tags].sort()) : Option.none()
}

/**
 * Makes a model and checks it. Throws {@link ModelInvalid} when a command
 * emits, or a query selects, a tag not in `registry`, when a query name is
 * listed twice, or when a `horizonOnly` tag is not in `registry`; returns the
 * model with its `warnings` otherwise.
 *
 * - `commands`: a command registry; its commands' emitted tags are checked
 *   (their requirements are typed by their own registries, R04).
 * - `queries`: every query the model exposes. Each one's tags are found by
 *   probing its sources with generated parameters; a query no probe reaches
 *   is warned about (`QuerySourcesUnprobed`), not refused.
 * - `rules`: stored; V06 checks them.
 * - `horizonOnly`: the tags a copy holds only as stubs; a query that can
 *   select one is warned about (`BeyondHorizon`).
 */
export const make = <
	const Name extends string,
	Reg extends SealedEventRegistry,
	Commands extends AnyCommandRegistry,
	const Queries extends ReadonlyArray<AnyQuery>,
	const Rules extends ReadonlyArray<unknown> = readonly [],
>(
	name: Name,
	definition: {
		readonly registry: Reg
		readonly commands: Commands
		readonly queries: Queries
		readonly rules?: Rules
		readonly horizonOnly?: ReadonlyArray<keyof Reg["events"] & string>
	}
): Model<Name, Reg, Commands, Queries, Rules> => {
	const { registry, commands, queries } = definition
	const known = (tag: string) => Object.hasOwn(registry.events, tag)
	const horizonOnly: ReadonlyArray<string> = [...(definition.horizonOnly ?? [])]
	const problems: Array<ModelProblem> = []
	const warnings: Array<ModelWarning> = []

	for (const tag of horizonOnly) if (!known(tag)) problems.push({ _tag: "HorizonTagUnknown", tag })

	for (const command of Object.values(commands.commands as Record<string, AnyCommandDefinition>))
		for (const tag of command.emits)
			if (!known(tag)) problems.push({ _tag: "CommandEmitsUnknownTag", command: command.name, tag })

	const seen = new Set<string>()
	for (const query of queries as ReadonlyArray<Query<string, unknown, unknown>>) {
		if (seen.has(query.name)) problems.push({ _tag: "DuplicateQueryName", query: query.name })
		seen.add(query.name)

		const probed = probeTags(query)
		if (Option.isNone(probed))
			warnings.push({
				_tag: "QuerySourcesUnprobed",
				query: query.name,
				message: `query "${query.name}": no generated parameters produced its sources, so its tags are unchecked`,
			})
		else {
			for (const tag of probed.value)
				if (!known(tag)) problems.push({ _tag: "QuerySelectsUnknownTag", query: query.name, tag })
			const beyond = probed.value.filter((tag) => horizonOnly.includes(tag))
			if (beyond.length > 0)
				warnings.push({
					_tag: "BeyondHorizon",
					query: query.name,
					tags: beyond,
					message: `query "${query.name}" selects ${beyond.map((t) => `"${t}"`).join(", ")}, held only as stubs on a copy: it fails there with BeyondHorizon`,
				})
		}

		if (query.bound === undefined)
			warnings.push({
				_tag: "QueryUnbounded",
				query: query.name,
				message: `query "${query.name}" has neither a bound nor a materialisation policy`,
			})
	}

	if (problems.length > 0) throw new ModelInvalid({ model: name, problems })

	const order = (w: ModelWarning) => `${w.query}\u0000${w._tag}`
	return Object.freeze({
		_tag: "Model",
		name,
		registry,
		commands,
		queries: Object.freeze([...queries]) as unknown as Queries,
		rules: Object.freeze([...(definition.rules ?? [])]) as unknown as Rules,
		horizonOnly: Object.freeze(horizonOnly),
		warnings: Object.freeze(warnings.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0))),
	})
}
