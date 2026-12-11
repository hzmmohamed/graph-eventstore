// U01 (second half) at the type level: both clients are typed from the
// declaration, and request-context middleware removes what it provides from
// what the handlers need.
import { expectTypeOf } from "vitest"
import { InMemoryStoreLayer } from "graph-eventstore/memory"

import { Api } from "../index.js"
import { library, libraryRegistry } from "./fixture.js"

import type { Refusal } from "../index.js"
import type { Context, Effect } from "effect"
import type { Actor, EventStore, EventStoreReader } from "graph-eventstore"

const bare = Api.make(library, {
	expose: { commands: ["LoanBook", "JoinLibrary"], queries: ["Titles"] },
})
declare const fromRequest: Api.RequestContext<Actor.Identifier>
const served = Api.withRequestContext(bare, fromRequest)

// Without middleware the handlers need the Actor; with it, only the store.
expectTypeOf<Api.Requirements<typeof bare>>().toEqualTypeOf<
	EventStore | EventStoreReader | Actor.Identifier
>()
expectTypeOf<Api.Requirements<typeof served>>().toEqualTypeOf<EventStore | EventStoreReader>()

// So serving the bare `Api` with only a store does not compile.
// @ts-expect-error -- the Actor is missing
Api.toWebHandler(bare, InMemoryStoreLayer(libraryRegistry))
Api.toWebHandler(served, InMemoryStoreLayer(libraryRegistry))

// Middleware needing a service of its own passes the need on.
declare const Verifier: Context.Service<"Verifier", { readonly verify: (token: string) => string }>
declare const verified: Api.RequestContext<Actor.Identifier, Context.Service.Identifier<typeof Verifier>>
expectTypeOf<Api.Requirements<Api.WithRequestContext<typeof bare, Actor.Identifier, "Verifier">>>().toEqualTypeOf<
	EventStore | EventStoreReader | "Verifier"
>()
expectTypeOf(Api.withRequestContext(bare, verified)).toEqualTypeOf<
	Api.WithRequestContext<typeof bare, Actor.Identifier, "Verifier">
>()

// In process: the declaration's inputs, answers and refusals; the handlers' needs.
const local = Api.clientInProcess(served)
expectTypeOf<keyof typeof local>().toEqualTypeOf<"LoanBook" | "JoinLibrary" | "Titles">()
type Join = ReturnType<typeof local.JoinLibrary>
expectTypeOf<Effect.Success<Join>["reply"]>().toEqualTypeOf<{ readonly name: string }>()
expectTypeOf<Effect.Services<Join>>().toEqualTypeOf<EventStore | EventStoreReader>()
type LoanError = Effect.Error<ReturnType<typeof local.LoanBook>>
expectTypeOf<Extract<LoanError, { readonly _tag: "RequirementFailed" }>>().toEqualTypeOf<
	Refusal<"BookAlreadyLoaned">
>()
expectTypeOf<Effect.Success<ReturnType<typeof local.Titles>>["value"]>().toEqualTypeOf<ReadonlyArray<string>>()
const bareLocal = Api.clientInProcess(bare)
expectTypeOf<Effect.Services<ReturnType<typeof bareLocal.JoinLibrary>>>().toEqualTypeOf<
	Actor.Identifier | EventStore | EventStoreReader
>()

// Over HTTP: the same procedures, needing nothing but a scope to make.
declare const remote: Effect.Success<ReturnType<typeof Api.clientHttp<typeof served>>>
expectTypeOf<keyof typeof remote>().toEqualTypeOf<"LoanBook" | "JoinLibrary" | "Titles">()
expectTypeOf<Effect.Success<ReturnType<typeof remote.JoinLibrary>>["reply"]>().toEqualTypeOf<{
	readonly name: string
}>()
expectTypeOf<Parameters<typeof remote.LoanBook>[0]>().toEqualTypeOf<Parameters<typeof local.LoanBook>[0]>()
