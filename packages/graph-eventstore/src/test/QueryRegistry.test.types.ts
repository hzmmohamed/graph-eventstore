/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for Q05: the query registry's type records each query under its
// name, with its parameter and answer types (`ParamsOf`, `AnswerOf` with a
// name); a duplicate name, a name that is not a literal and a query of
// another event registry do not compile. Checked by `pnpm typecheck`.

import { Schema as S } from "effect"

import { queryKit } from "../Query.js"
import * as QueryRegistry from "../QueryRegistry.js"
import { libraryRegistry } from "./libraryFixture.js"
import { stressRegistry } from "./fixtures.js"

import type { EventIdBrand } from "../GraphNode.js"
import type { AnswerOf, ParamsOf, QueryName, QueryOf } from "../QueryRegistry.js"

/** `true` only when `A` and `B` are the same type. */
type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

/** `true` when `A` and `B` are assignable both ways (schema types are mapped, not identical). */
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

const { Query, Filter, Id } = queryKit(libraryRegistry)

const OpenCount = Query.make("OpenCount", {
	description: "The OpenCount query.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})

const Titles = Query.make("Titles", {
	description: "The Titles query.",
	params: {},
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.list((event) => event.payload.title),
})

const queries = QueryRegistry.make(libraryRegistry).add(OpenCount).add(Titles)

// The names are enumerated.
const names: Equals<QueryName<typeof queries>, "OpenCount" | "Titles"> = true
void names

// Each query keeps its own type under its name.
const openCount: Equals<QueryOf<typeof queries, "OpenCount">, typeof OpenCount> = true
void openCount

// Parameters and answer by name.
const openCountParams: Mutual<
	ParamsOf<typeof queries, "OpenCount">,
	{ readonly book: EventIdBrand<"BookAdded"> }
> = true
const openCountAnswer: Equals<AnswerOf<typeof queries, "OpenCount">, number> = true
const titlesParams: Mutual<ParamsOf<typeof queries, "Titles">, {}> = true
const titlesAnswer: Mutual<AnswerOf<typeof queries, "Titles">, ReadonlyArray<string>> = true
void openCountParams
void openCountAnswer
void titlesParams
void titlesAnswer

// The single-query form gives the same types (an answer of `never` would
// pass an assignment check, so these compare exactly).
const single: Equals<AnswerOf<typeof OpenCount>, number> = true
const singleParams: Mutual<ParamsOf<typeof OpenCount>, { readonly book: EventIdBrand<"BookAdded"> }> =
	true
void single
void singleParams

// The registry's queries are typed by name.
const byName: typeof Titles = queries.queries.Titles
void byName

// @ts-expect-error -- "Unknown" is not a query of the registry
type NotAQuery = ParamsOf<typeof queries, "Unknown">

// @ts-expect-error -- "Unknown" is not a query of the registry
type NotAnAnswer = AnswerOf<typeof queries, "Unknown">

// A duplicate name does not compile, even for a different query of that name.
const AnotherOpenCount = Query.make("OpenCount", {
	description: "The OpenCount query.",
	params: {},
	sources: () => Filter.tag("BookLoaned"),
	fold: (f) => f.exists(),
})
// @ts-expect-error -- "OpenCount" is already registered
queries.add(OpenCount)
// @ts-expect-error -- "OpenCount" is already registered
queries.add(AnotherOpenCount)

// A name that is not a literal does not compile.
declare const unnamed: ReturnType<typeof Query.make<string, S.Struct<{}>, ReturnType<typeof Filter.tag<"BookAdded">>, boolean>>
// @ts-expect-error -- the name must be a string literal
queries.add(unnamed)

// A query of another event registry does not compile.
const other = queryKit(stressRegistry)
const Orgs = other.Query.make("Orgs", {
	description: "The Orgs query.",
	params: {},
	sources: () => other.Filter.tag("Organization"),
	fold: (f) => f.count(),
})
// @ts-expect-error -- the query is over another event registry
queries.add(Orgs)
