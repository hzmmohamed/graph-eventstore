// U01 (second half): the typed clients of an `Api`, over HTTP against the
// `fetch` serving it and in process against its handlers, answer the same; a
// refusal arrives as its catalogue tag; request-context middleware gives a
// command that uses the `Actor` the value the request supplied.
import { describe, expect, it } from "@effect/vitest"
import { Cause, Context, Effect, Exit } from "effect"
import { InMemoryStoreLayer } from "graph-eventstore/memory"

import { Api, httpStatusOf, InvalidInput } from "../index.js"
import { library, LibraryActor, libraryRegistry } from "./fixture.js"

import type { Actor } from "graph-eventstore"

/** The actor is the member the request names in `x-member`. */
const memberFromHeader: Api.RequestContext<Actor.Identifier> = ({ headers }) =>
	Effect.succeed(Context.make(LibraryActor, { name: headers["x-member"] ?? "nobody" }))

const LibraryApi = Api.withRequestContext(
	Api.make(library, {
		expose: { commands: ["AddBook", "LoanBook", "JoinLibrary"], queries: ["LoansOf", "Titles"] },
	}),
	memberFromHeader
)

type Rpcs = Api.RpcsOf<typeof LibraryApi>
type Client = Api.InProcessClient<Rpcs, any>

/** One scenario, run through a client: what each step answered, without its fresh ids. */
const scenario = (client: Client) =>
	Effect.gen(function* () {
		const added = yield* client.AddBook({ title: "Seeing Like a State", member: "Mary" })
		const { book, member } = added.namedIds
		const loaned = yield* client.LoanBook({ book, member })
		const refused = yield* Effect.flip(client.LoanBook({ book, member }))
		const invalid = yield* Effect.flip(client.LoanBook({ book: 42, member } as never))
		const joined = yield* client.JoinLibrary({})
		const loans = yield* client.LoansOf({ book })
		const titles = yield* client.Titles({})
		return {
			added: { ids: added.ids.length, inserted: added.insertedIds.length, reply: added.reply },
			loaned: { ids: loaned.ids.length, sequence: loaned.position.sequence, reply: loaned.reply },
			refused: {
				tag: refused._tag,
				status: httpStatusOf(refused),
				errorTypeName: refused._tag === "RequirementFailed" ? refused.errorTypeName : undefined,
				violations:
					refused._tag === "RequirementFailed"
						? refused.violations.map((v) => [v.requirementName, v.errorTypeName])
						: [],
			},
			invalid: { isInvalidInput: invalid instanceof InvalidInput, status: httpStatusOf(invalid) },
			joined: joined.reply,
			loans: loans.value,
			titles: titles.value,
		}
	})

/** A web `fetch` serving `LibraryApi` against a fresh store, disposed with the scope. */
const serve = Effect.gen(function* () {
	const web = Api.toWebHandler(LibraryApi, InMemoryStoreLayer(libraryRegistry))
	yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
	return ((input: RequestInfo | URL, init?: RequestInit) =>
		web.fetch(new Request(input, init))) as typeof globalThis.fetch
})

const overHttp = Effect.gen(function* () {
	const fetch = yield* serve
	const client = yield* Api.clientHttp(LibraryApi, {
		baseUrl: "http://library.test/",
		headers: { "x-member": "Ada" },
		fetch,
	})
	return yield* scenario(client as unknown as Client)
}).pipe(Effect.scoped)

const inProcess = scenario(Api.clientInProcess(LibraryApi, { headers: { "x-member": "Ada" } })).pipe(
	Effect.provide(InMemoryStoreLayer(libraryRegistry))
)

describe("Api clients (U01)", () => {
	it.effect("clientHttp and clientInProcess answer the same; a refusal arrives as its catalogue tag", () =>
		Effect.gen(function* () {
			const http = yield* overHttp
			const local = yield* inProcess
			expect(http).toEqual(local)
			expect(http).toEqual({
				added: { ids: 2, inserted: 2, reply: undefined },
				loaned: { ids: 1, sequence: local.loaned.sequence, reply: undefined },
				refused: {
					tag: "RequirementFailed",
					status: 409,
					errorTypeName: "BookAlreadyLoaned",
					violations: [["onShelf", "BookAlreadyLoaned"]],
				},
				invalid: { isInvalidInput: true, status: 400 },
				joined: { name: "Ada" },
				loans: 1,
				titles: ["Seeing Like a State"],
			})
		})
	)

	it.effect("over HTTP, a refusal decodes to its class", () =>
		Effect.gen(function* () {
			const fetch = yield* serve
			const client = yield* Api.clientHttp(LibraryApi, { baseUrl: "http://library.test", fetch })
			const { namedIds } = yield* client.AddBook({ title: "Metis", member: "Mary" })
			yield* client.LoanBook({ book: namedIds.book, member: namedIds.member })
			const refused = yield* Effect.flip(client.LoanBook({ book: namedIds.book, member: namedIds.member }))
			expect(refused.constructor.name).toBe("RequirementFailed")
			expect(refused).toMatchObject({ _tag: "RequirementFailed", errorTypeName: "BookAlreadyLoaned" })
		}).pipe(Effect.scoped)
	)
})

describe("request-context middleware (U01, T33)", () => {
	it.effect("over HTTP, a command using the Actor gets the value each request supplied", () =>
		Effect.gen(function* () {
			const fetch = yield* serve
			const ada = yield* Api.clientHttp(LibraryApi, {
				baseUrl: "http://library.test",
				headers: { "x-member": "Ada" },
				fetch,
			})
			expect((yield* ada.JoinLibrary({})).reply).toEqual({ name: "Ada" })
			// Headers of one call: the middleware sees each call's own.
			const client = yield* Api.clientHttp(LibraryApi, { baseUrl: "http://library.test", fetch })
			const asGrace = yield* client.JoinLibrary({}, { headers: { "x-member": "Grace" } })
			expect(asGrace.reply).toEqual({ name: "Grace" })
			const asLin = yield* client.JoinLibrary({}, { headers: { "x-member": "Lin" } })
			expect(asLin.reply).toEqual({ name: "Lin" })
		}).pipe(Effect.scoped)
	)

	it.effect("in process, the client's headers are the request's", () =>
		Effect.gen(function* () {
			const grace = Api.clientInProcess(LibraryApi, { headers: { "x-member": "Grace" } })
			expect((yield* grace.JoinLibrary({})).reply).toEqual({ name: "Grace" })
			const anonymous = Api.clientInProcess(LibraryApi)
			expect((yield* anonymous.JoinLibrary({})).reply).toEqual({ name: "nobody" })
		}).pipe(Effect.provide(InMemoryStoreLayer(libraryRegistry)))
	)

	it.effect("without middleware, the caller provides the Actor", () =>
		Effect.gen(function* () {
			const bare = Api.make(library, { expose: { commands: ["JoinLibrary"] } })
			const client = Api.clientInProcess(bare)
			const joined = yield* client.JoinLibrary({}).pipe(Effect.provideService(LibraryActor, { name: "Lin" }))
			expect(joined.reply).toEqual({ name: "Lin" })
		}).pipe(Effect.provide(InMemoryStoreLayer(libraryRegistry)))
	)

	it.effect("a later middleware runs first; the earlier one's services win", () =>
		Effect.gen(function* () {
			const seen: Array<string> = []
			const outer = Api.withRequestContext(LibraryApi, ({ procedure }) =>
				Effect.sync(() => {
					seen.push(procedure)
					return Context.make(LibraryActor, { name: "outer" })
				})
			)
			const joined = yield* Api.clientInProcess(outer, { headers: { "x-member": "Ada" } }).JoinLibrary({})
			expect(joined.reply).toEqual({ name: "Ada" })
			expect(seen).toEqual(["JoinLibrary"])
		}).pipe(Effect.provide(InMemoryStoreLayer(libraryRegistry)))
	)

	it.effect("a defect in the middleware reaches the caller with no detail", () =>
		Effect.gen(function* () {
			const broken = Api.withRequestContext(
				Api.make(library, { expose: { commands: ["JoinLibrary"] } }),
				() => Effect.die(new Error("the token store is down"))
			)
			const exit = yield* Effect.exit(Api.clientInProcess(broken).JoinLibrary({}))
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) {
				expect(Cause.squash(exit.cause)).toBe("Internal error")
			}
		}).pipe(
			Effect.provide(InMemoryStoreLayer(libraryRegistry)),
			Effect.provideService(LibraryActor, { name: "unused" })
		)
	)
})
