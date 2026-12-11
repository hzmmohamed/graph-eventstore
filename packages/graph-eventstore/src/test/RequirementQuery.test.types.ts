// Type tests for Q04: a requirement over a query takes the query's parameters
// as its input and sees the query's answer in `holds` and `fails`. Checked by
// `pnpm typecheck`.

import { Schema as S } from "effect"

import { CommandRegistry } from "../CommandRegistry.js"
import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import { libraryRegistry } from "./conformance/libraryRegistry.js"

import type { EventIdBrand } from "../GraphNode.js"

const { Query, Filter, Id, Command, Requirement: Requirements } = Model.kit(libraryRegistry)

const LoanCount = Query.make("LoanCount", {
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) => Filter.tag("BookLoaned", { tracesTo: { BookAdded: [book] } }),
	fold: (f) => f.count(),
})

const metadata = {
	name: "NeverLoaned",
	description: "The book was never loaned.",
	errorTypeName: "BookLoanedBefore",
	defaultMessage: "This book was loaned before.",
}

// `holds` and `fails` see the answer and the parameters, typed.
export const NeverLoaned = Requirements.make(metadata, {
	over: LoanCount,
	holds: (count, { book }) => {
		const n: number = count
		const id: EventIdBrand<"BookAdded"> = book
		return n === 0 && id.length > 0
	},
	fails: ({ book }) => new Requirement.Refused({ subjectId: book }),
})

// @ts-expect-error -- the answer is a number, not a list
Requirements.make(metadata, { over: LoanCount, holds: (count) => count.length === 0 })

const commands = new CommandRegistry(libraryRegistry)

// The same form from `Requirement.make` with a command registry.
export const ViaRegistry = Requirement.make(commands, metadata, {
	over: LoanCount,
	holds: (count) => count === 0,
})

const base = Command.make("Loan", {})
	.withInput(S.Struct({ book: Id("BookAdded"), title: S.String }))
	.emits(["BookLoaned"])

// The binding maps the payload to the query's parameters.
base.require("never", NeverLoaned, ({ book }) => ({ book }))

// @ts-expect-error -- a string is not a BookAdded id
base.require("never", NeverLoaned, ({ title }) => ({ book: title }))
