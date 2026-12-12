// U02 (first half): the `Api` as plain HTTP with an OpenAPI document. Commands
// and queries answer over HTTP; a refusal answers with its catalogue status and
// tagged JSON; `/openapi.json` matches its snapshot, and a request built from
// the document alone (path and body schema) is answered as the document says.
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect } from "effect"
import { InMemoryStoreLayer } from "graph-eventstore/memory"

import { Api, Http } from "../index.js"
import { library, LibraryActor, libraryRegistry } from "./fixture.js"

import type { Actor } from "graph-eventstore"

const memberFromHeader: Api.RequestContext<Actor.Identifier> = ({ headers }) =>
	Effect.succeed(Context.make(LibraryActor, { name: headers["x-member"] ?? "nobody" }))

const LibraryApi = Api.withRequestContext(
	Api.make(library, {
		expose: { commands: ["AddBook", "LoanBook", "JoinLibrary"], queries: ["LoansOf", "Titles"] },
	}),
	memberFromHeader
)

/** A web `fetch` serving `LibraryApi` over plain HTTP against a fresh store, disposed with the scope. */
const serve = Effect.gen(function* () {
	const web = Http.toWebHandler(LibraryApi, InMemoryStoreLayer(libraryRegistry))
	yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
	const call = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
		Effect.promise(async () => {
			const response = await web.fetch(
				new Request(`http://library.test${path}`, {
					method,
					headers: { "content-type": "application/json", ...headers },
					...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
				})
			)
			const text = await response.text()
			return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as any) }
		})
	return { call, post: (path: string, body?: unknown, headers?: Record<string, string>) => call("POST", path, body, headers) }
})

type Json = Record<string, any>

/** Follows a `$ref` into the document's components. */
const resolve = (document: Json, schema: Json): Json =>
	typeof schema.$ref === "string"
		? resolve(document, schema.$ref.split("/").slice(1).reduce((node: Json, key: string) => node[key], document))
		: schema

/** A value of a JSON schema, built from the schema alone (the types this document uses). */
const sample = (document: Json, schema: Json, name: string): unknown => {
	const resolved = resolve(document, schema)
	switch (resolved.type) {
		case "object":
			return Object.fromEntries(
				(resolved.required ?? []).map((key: string) => [key, sample(document, resolved.properties[key], key)])
			)
		case "string":
			return `${name} from the document`
		case "number":
		case "integer":
			return 1
		case "boolean":
			return true
		default:
			// An empty struct: any value but null.
			if (resolved.not?.type === "null") return {}
			throw new Error(`sample: no value for ${JSON.stringify(resolved)}`)
	}
}

describe("Http (U02)", () => {
	it("generates /openapi.json: its snapshot", async () => {
		const document = Http.openApi(LibraryApi)
		await expect(`${JSON.stringify(document, null, "\t")}\n`).toMatchFileSnapshot("./__snapshots__/openapi.json")
	})

	it("documents only the exposed commands and queries, with their descriptions and catalogue statuses", () => {
		const document = Http.openApi(LibraryApi) as unknown as Json
		expect(Object.keys(document.paths).sort()).toEqual([
			"/commands/AddBook",
			"/commands/JoinLibrary",
			"/commands/LoanBook",
			"/queries/LoansOf",
			"/queries/Titles",
		])
		expect(document.info).toMatchObject({ title: "Library", version: "0.1.0" })
		const loan = document.paths["/commands/LoanBook"].post
		expect(loan.description).toBe("Loan a book to a member.")
		expect(Object.keys(loan.responses).sort()).toEqual(["200", "400", "409", "503"])
		// A query's description is its `description` field.
		expect(document.paths["/queries/LoansOf"].post.description).toBe("How many times a book was loaned.")
		expect(document.paths["/queries/Titles"].post.description).toBe(
			"Every book's title, in the order they were added."
		)
		expect(Object.keys(document.paths["/queries/LoansOf"].post.responses).sort()).toEqual(["200", "400", "503"])
		// The same value every time: a stack can publish it as an Output.
		expect(Http.openApi(LibraryApi)).toEqual(document)
		expect(Http.toHttpApi(LibraryApi)).toBe(Http.toHttpApi(LibraryApi))
	})

	it.effect("serves /openapi.json beside the endpoints", () =>
		Effect.gen(function* () {
			const { call } = yield* serve
			const served = yield* call("GET", "/openapi.json")
			expect(served.status).toBe(200)
			expect(served.body).toEqual(Http.openApi(LibraryApi))
		}).pipe(Effect.scoped)
	)

	it.effect("answers a request generated from the document as the document says", () =>
		Effect.gen(function* () {
			const { post } = yield* serve
			const document = Http.openApi(LibraryApi) as unknown as Json
			const [path, item] = Object.entries(document.paths as Json).find(
				([, item]) => item.post?.operationId?.endsWith("AddBook")
			)!
			const operation = item.post
			const body = sample(document, operation.requestBody.content["application/json"].schema, "field")
			expect(body).toEqual({ title: "title from the document", member: "member from the document" })

			const answer = yield* post(path, body)
			expect(answer.status).toBe(200)
			const documented = resolve(document, operation.responses["200"].content["application/json"].schema)
			for (const key of documented.required) expect(answer.body).toHaveProperty(key)
			expect(answer.body.ids).toHaveLength(2)

			const query = document.paths["/queries/Titles"].post
			const titles = yield* post("/queries/Titles", sample(document, query.requestBody.content["application/json"].schema, "field"))
			expect(titles.status).toBe(200)
			expect(titles.body.value).toEqual(["title from the document"])
		}).pipe(Effect.scoped)
	)

	it.effect("runs commands and queries; a refusal answers with its catalogue status and tagged JSON", () =>
		Effect.gen(function* () {
			const { call, post } = yield* serve
			const added = yield* post("/commands/AddBook", { title: "Seeing Like a State", member: "Mary" })
			expect(added.status).toBe(200)
			expect(added.body.insertedIds).toHaveLength(2)
			const { book, member } = added.body.namedIds

			const loaned = yield* post("/commands/LoanBook", { book, member })
			expect(loaned.status).toBe(200)
			expect(loaned.body.ids).toHaveLength(1)

			const refused = yield* post("/commands/LoanBook", { book, member })
			expect(refused.status).toBe(409)
			expect(refused.body).toMatchObject({
				_tag: "RequirementFailed",
				errorTypeName: "BookAlreadyLoaned",
				violations: [{ requirementName: "onShelf", errorTypeName: "BookAlreadyLoaned" }],
			})

			const invalid = yield* post("/commands/LoanBook", { book: 42, member })
			expect(invalid.status).toBe(400)
			expect(invalid.body._tag).toBe("InvalidInput")

			const notJson = yield* post("/commands/LoanBook", "{ not json")
			expect(notJson.status).toBe(400)
			expect(notJson.body._tag).toBe("InvalidInput")

			const loans = yield* post("/queries/LoansOf", { book })
			expect(loans.status).toBe(200)
			expect(loans.body.value).toBe(1)
			expect(loans.body.frontier).toBeDefined()

			const badParams = yield* post("/queries/LoansOf", { book: 42 })
			expect(badParams.status).toBe(400)
			expect(badParams.body._tag).toBe("InvalidInput")

			// Not exposed: no endpoint.
			const hidden = yield* post("/commands/ReturnBook", { loan: loaned.body.ids[0] })
			expect(hidden.status).toBe(404)
			expect((yield* call("GET", "/commands/AddBook")).status).toBe(404)
		}).pipe(Effect.scoped)
	)

	it.effect("runs the request-context middleware with the request's HTTP headers", () =>
		Effect.gen(function* () {
			const { post } = yield* serve
			const joined = yield* post("/commands/JoinLibrary", {}, { "x-member": "Ada" })
			expect(joined.status).toBe(200)
			expect(joined.body.reply).toEqual({ name: "Ada" })
		}).pipe(Effect.scoped)
	)

	it("leaves out a group with nothing exposed", () => {
		const document = Http.openApi(Api.make(library, { expose: { queries: ["Titles"] } })) as unknown as Json
		expect(Object.keys(document.paths)).toEqual(["/queries/Titles"])
		expect(Object.keys(Http.openApi(Api.make(library, { expose: {} })).paths)).toEqual([])
	})
})
