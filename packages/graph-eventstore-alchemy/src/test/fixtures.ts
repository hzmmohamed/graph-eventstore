/**
 * The library fixture of graph-eventstore-testing as a model with one query and one rule, and the files a gate
 * reads (its rule lock and domain baseline), written to a temporary directory.
 */
import { Effect, Schema as S } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { CommandRegistry, DomainLint, DomainMap, Model, Registry, Rule } from "graph-eventstore"
import { libraryRegistry } from "graph-eventstore-testing"
import { Lock } from "graph-eventstore-testing/laws"

import type { SealedEventRegistry } from "graph-eventstore"

const { Query, Filter, Id } = Model.kit(libraryRegistry)

/** The open loans of a book: its loans less those returned. */
export const OpenLoans = Query.make("OpenLoans", {
	description: "The open loans of a book: its loans less those returned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) =>
		Filter.or(
			Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
			Filter.tag("BookReturned").tracesTo(book, { via: "loan.book" })
		),
	fold: (f) => f.reduce(0, (open, event) => (event.tag === "BookLoaned" ? open + 1 : open - 1)),
	bound: { events: 1_000 },
})

export const OneOpenLoanPerBook = Rule.always("OneOpenLoanPerBook", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open <= 1,
})

/** The rule weakened: two open loans per book pass. */
export const Weakened = Rule.always("OneOpenLoanPerBook", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open <= 2,
})

export const library = (rule: typeof OneOpenLoanPerBook = OneOpenLoanPerBook) =>
	Model.make("Library", {
		registry: libraryRegistry,
		commands: new CommandRegistry(libraryRegistry),
		queries: [OpenLoans],
		rules: [rule],
	})

/** A model of a registry alone: no queries, no rules. */
export const bare = (registry: SealedEventRegistry) =>
	Model.make("Library", { registry, commands: new CommandRegistry(registry), queries: [], rules: [] })

/**
 * The library's domain blocks, as graph-eventstore-testing's `src/library/` defines them: a registry with one more
 * domain is `Registry.define({ ...libraryBlocks, More: { … } })`.
 */
export const libraryBlocks = {
	Catalog: {
		BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] },
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
	Lending: {
		BookLoaned: { payload: {}, backlinks: { book: "BookAdded", member: "MemberRegistered" }, oneFactPer: ["book", "member"] },
		BookReturned: { payload: {}, backlinks: { loan: "BookLoaned" }, oneFactPer: ["loan"] },
	},
} as const

/** The library's registry and a Reviews domain linking the Catalog: a cross-domain link the baseline lacks. */
export const withReviews = Registry.define({
	...libraryBlocks,
	Reviews: { BookReviewed: { payload: {}, backlinks: { book: "BookAdded" }, oneFactPer: ["book"] } },
})

/** The library's registry with BookAdded at payload revision 1. */
export const revised = libraryRegistry.revisePayload("BookAdded", {
	payload: S.Struct({ title: S.String, isbn: S.String, year: S.Number }),
	upcast: (old) => ({ ...old, year: 0 }),
})

/** A directory with the library's rule lock and domain baseline, as reviewed; removed after `use`. */
export const withGateFiles = <A, E, R>(use: (files: { readonly lock: string; readonly baseline: string }) => Effect.Effect<A, E, R>) =>
	Effect.acquireUseRelease(
		Effect.gen(function* () {
			const dir = mkdtempSync(join(tmpdir(), "ges-gate-"))
			const lock = join(dir, "Library.lock.json")
			const baseline = join(dir, "Library.domains.txt")
			writeFileSync(lock, Lock.render(yield* Lock.of(library())))
			writeFileSync(baseline, DomainLint.baselineOf(DomainMap.domainMap(libraryRegistry)))
			return { dir, lock, baseline }
		}),
		use,
		({ dir }) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
	)
