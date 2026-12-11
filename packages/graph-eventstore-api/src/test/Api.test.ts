// U01 (first half): an `Api` exposes only what it names, as an RPC group whose
// procedures run commands and answer queries; a refusal arrives as its error
// catalogue tag, in process and over the `fetch` that serves the group.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { RpcClient, RpcClientError, RpcSerialization, RpcTest } from "effect/rpc"
import { Queries } from "graph-eventstore"
import { InMemoryStoreLayer } from "graph-eventstore/memory"

import { Api, ConflictRetryExhausted, httpStatusOf, InvalidInput } from "../index.js"
import { library, libraryRegistry, OpenLoans } from "./fixture.js"

import type { EventIdBrand } from "graph-eventstore"

const LibraryApi = Api.make(library, {
	expose: { commands: ["AddBook", "LoanBook"], queries: ["LoansOf", "Titles"] },
})

type Client = RpcClient.RpcClient<Api.RpcsOf<typeof LibraryApi>, RpcClientError.RpcClientError>

/** One scenario, run through a client of the group: what each step answered. */
const scenario = (client: Client) =>
	Effect.gen(function* () {
		const added = yield* client.AddBook({ title: "Seeing Like a State", member: "Mary" })
		const { book, member } = added.namedIds
		const loaned = yield* client.LoanBook({ book, member })
		const refused = yield* Effect.flip(client.LoanBook({ book, member }))
		const invalid = yield* Effect.flip(client.LoanBook({ book: 42, member } as never))
		const loans = yield* client.LoansOf({ book })
		const titles = yield* client.Titles({})
		return {
			added: { ids: added.ids.length, inserted: added.insertedIds.length },
			loaned: { ids: loaned.ids.length, position: typeof loaned.position },
			refused,
			invalid,
			loans: loans.value,
			titles: titles.value,
		}
	})

const expectScenario = (result: Effect.Success<ReturnType<typeof scenario>>) => {
	expect(result.added).toEqual({ ids: 2, inserted: 2 })
	expect(result.loaned.ids).toBe(1)
	expect(result.loaned.position).toBe("string")
	expect(result.refused).toMatchObject({
		_tag: "RequirementFailed",
		errorTypeName: "BookAlreadyLoaned",
		violations: [{ requirementName: "onShelf", errorTypeName: "BookAlreadyLoaned" }],
	})
	expect(httpStatusOf(result.refused)).toBe(409)
	expect(result.invalid).toBeInstanceOf(InvalidInput)
	expect(httpStatusOf(result.invalid)).toBe(400)
	expect(result.loans).toBe(1)
	expect(result.titles).toEqual(["Seeing Like a State"])
}

describe("Api.make (U01)", () => {
	it("exposes only the names it is given", () => {
		const procedures = [...LibraryApi.group.requests.keys()]
		expect(procedures).toEqual(["AddBook", "LoanBook", "LoansOf", "Titles"])
		expect(procedures).not.toContain("ReturnBook")
		expect(LibraryApi.exposed).toEqual({
			commands: ["AddBook", "LoanBook"],
			queries: ["LoansOf", "Titles"],
		})
	})

	it("exposes nothing by default", () => {
		const none = Api.make(library, { expose: {} })
		expect([...none.group.requests.keys()]).toEqual([])
	})

	it("refuses a name the model lacks, a name given twice, and a command and query of one name", () => {
		const untyped = Api.make as (model: unknown, options: unknown) => unknown
		expect(() => untyped(library, { expose: { commands: ["BurnBook"] } })).toThrow(
			'Api: the model has no command "BurnBook".'
		)
		expect(() => untyped(library, { expose: { queries: ["Members"] } })).toThrow(
			'Api: the model has no query "Members".'
		)
		expect(() => untyped(library, { expose: { commands: ["AddBook", "AddBook"] } })).toThrow(
			'Api: "AddBook" is exposed twice.'
		)
		const clash = { ...library, queries: [{ ...library.queries[1], name: "AddBook" }] }
		expect(() => untyped(clash, { expose: { commands: ["AddBook"], queries: ["AddBook"] } })).toThrow(
			'Api: "AddBook" is exposed twice.'
		)
		// @ts-expect-error -- "BurnBook" is not a command of the model
		expect(() => Api.make(library, { expose: { commands: ["BurnBook"] } })).toThrow()
	})

	it("maps each wire error to its catalogue status", () => {
		expect(httpStatusOf(new ConflictRetryExhausted({ message: "" }))).toBe(409)
		expect(httpStatusOf({ _tag: "PersistedStorageError" })).toBe(503)
		expect(httpStatusOf({ _tag: "NoSuchTag" })).toBe(500)
	})

	it.effect("in process: runs commands and queries; a refusal arrives as its catalogue tag", () =>
		Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(LibraryApi.group)
			// @ts-expect-error -- ReturnBook is in the model but not exposed
			expect(client.ReturnBook).toBeUndefined()
			expectScenario(yield* scenario(client))
		}).pipe(
			Effect.scoped,
			Effect.provide(LibraryApi.handlers.pipe(Layer.provideMerge(InMemoryStoreLayer(libraryRegistry))))
		)
	)

	it.effect("LoanBook's rule is a condition on OpenLoans, and the same query runs alone (Q04)", () =>
		Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(LibraryApi.group)
			const { book, member } = (yield* client.AddBook({ title: "Seeing Like a State", member: "Mary" })).namedIds
			const loaned = yield* client.LoanBook({ book, member })
			const refused = yield* Effect.flip(client.LoanBook({ book, member }))
			expect(refused).toMatchObject({ _tag: "RequirementFailed", errorTypeName: "BookAlreadyLoaned" })
			const open = yield* Queries.run(OpenLoans, { book: book as EventIdBrand<"BookAdded"> })
			expect(open.value).toEqual([loaned.namedIds.loan])
		}).pipe(
			Effect.scoped,
			Effect.provide(LibraryApi.handlers.pipe(Layer.provideMerge(InMemoryStoreLayer(libraryRegistry))))
		)
	)

	it.effect("over HTTP: the fetch serving the group answers the same", () =>
		Effect.gen(function* () {
			const web = Api.toWebHandler(LibraryApi, InMemoryStoreLayer(libraryRegistry))
			yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
			// The client's requests go to the handler instead of the network. The
			// fetch client reads `Fetch` from the calling fiber, so it is provided there.
			const viaHandler = ((input: RequestInfo | URL, init?: RequestInit) =>
				web.fetch(new Request(input, init))) as typeof globalThis.fetch
			const client = yield* RpcClient.make(LibraryApi.group).pipe(
				Effect.provide(
					RpcClient.layerProtocolHttp({ url: "http://library.test/rpc" }).pipe(
						Layer.provide([FetchHttpClient.layer, RpcSerialization.layerJson])
					)
				)
			)
			const result = yield* scenario(client).pipe(Effect.provideService(FetchHttpClient.Fetch, viaHandler))
			expectScenario(result)
			// The refusal crossed the wire as tagged JSON and decoded to its class.
			expect(result.refused.constructor.name).toBe("RequirementFailed")
		}).pipe(Effect.scoped)
	)
})
