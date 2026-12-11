/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for Q02: a query's fold takes a kit typed by its sources' events,
// so a fold over `Filter.tag(["BookLoaned", "BookReturned"])` sees only those
// events and their payload and backlink types. Checked by `pnpm typecheck`.

import { Effect, Match, Schema as S } from "effect"

import * as Queries from "../Queries.js"
import { queryKit } from "../Query.js"
import { libraryRegistry } from "./conformance/libraryRegistry.js"

import type { EventStoreReader } from "../EventStore.js"
import type { PersistedStorageError } from "../StoreErrors.js"
import type { EventIdBrand } from "../GraphNode.js"
import type { Position, PositionAhead, PositionFromAnotherInstance } from "../Position.js"
import type { Answer } from "../Queries.js"
import type { AnswerOf, ParamsOf } from "../Query.js"

const { Query, Filter, Id } = queryKit(libraryRegistry)

const params = S.Struct({ book: Id("BookAdded") })

// The step's event is exactly the sources' events.
Query.make("Tags", {
	params,
	sources: ({ book }) =>
		Filter.tag(["BookLoaned", "BookReturned"], { tracesTo: { BookAdded: [book] } }),
	fold: (f) =>
		f.reduce(0, (n, event) => {
			const tag: "BookLoaned" | "BookReturned" = event.tag
			// @ts-expect-error -- "BookAdded" is not among the sources' tags
			const notASource: "BookAdded" = event.tag
			void notASource
			if (event.tag === "BookReturned") {
				const loan: EventIdBrand<"BookLoaned"> = event.immediateBacklinkIds.loan
				void loan
			} else {
				const book: EventIdBrand<"BookAdded"> = event.immediateBacklinkIds.book
				void book
				// @ts-expect-error -- a loan has no `loan` backlink
				void event.immediateBacklinkIds.loan
			}
			void tag
			return n + 1
		}),
})

// A payload is the tag's payload type: a fold over books sees `title`.
Query.make("Titles", {
	params: S.Struct({}),
	sources: () => Filter.tag("BookAdded"),
	fold: (f) =>
		f.list((event) => {
			const title: string = event.payload.title
			// @ts-expect-error -- a book's payload has no `name`
			void event.payload.name
			return title
		}),
})

// `Match.exhaustive` checks inside the fold: both tags handled.
Query.make("Exhaustive", {
	params: S.Struct({}),
	sources: () => Filter.or(Filter.tag("BookLoaned"), Filter.tag("BookReturned")),
	fold: (f) =>
		f.reduce(0, (n, event) =>
			Match.value(event).pipe(
				Match.discriminators("tag")({ BookLoaned: () => n + 1, BookReturned: () => n - 1 }),
				Match.exhaustive
			)
		),
})

// A tag outside the registry does not compile.
// @ts-expect-error -- "Unknown" is not a tag of the registry
Filter.tag("Unknown")

// An Id of a tag outside the registry does not compile.
// @ts-expect-error -- "Unknown" is not a tag of the registry
Id("Unknown")

// The answer and the parameters are typed.
const OpenCount = Query.make("OpenCount", {
	params,
	sources: ({ book }) => Filter.tag("BookLoaned", { tracesTo: { BookAdded: [book] } }),
	fold: (f) => f.count(),
})
const answer: number = null as unknown as AnswerOf<typeof OpenCount>
const p: { readonly book: EventIdBrand<"BookAdded"> } = null as unknown as ParamsOf<typeof OpenCount>
void answer
void p

declare const book: EventIdBrand<"BookAdded">
const run: Effect.Effect<
	Answer<number>,
	PersistedStorageError | PositionFromAnotherInstance,
	EventStoreReader
> = Queries.run(
	OpenCount,
	{ book }
)
// The frontier is a store position (T27a).
const frontier: Position = null as unknown as Answer<number>["frontier"]
void frontier
void run

// Read-your-writes (Q03): a command's result is a token; only `after` can fail with `PositionAhead`.
declare const token: { readonly position: Position; readonly ids: ReadonlyArray<string> }
const afterRun: Effect.Effect<
	Answer<number>,
	PersistedStorageError | PositionFromAnotherInstance | PositionAhead,
	EventStoreReader
> = Queries.run(OpenCount, { book }, { after: token })
void afterRun
// @ts-expect-error -- `after` and `upTo` are exclusive: an answer as of a frontier may miss the write
Queries.run(OpenCount, { book }, { after: token, upTo: frontier })

// @ts-expect-error -- the parameter is a book id, not a loan id
Queries.run(OpenCount, { book: null as unknown as EventIdBrand<"BookLoaned"> })

void Effect.void
