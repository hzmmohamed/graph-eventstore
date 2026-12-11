// U01 (first half) at the type level: the group's procedures carry each
// exposed command's encoded input, result and declared refusals, and each
// exposed query's parameters and answer; an unexposed name is no procedure.
import { expectTypeOf } from "vitest"

import { Api } from "../index.js"
import { library } from "./fixture.js"

import type { InvalidInput, Refusal } from "../index.js"
import type { Effect } from "effect"
import type { RpcClient } from "effect/rpc"

const LibraryApi = Api.make(library, {
	expose: { commands: ["AddBook", "LoanBook"], queries: ["LoansOf", "Titles"] },
})
declare const client: RpcClient.RpcClient<Api.RpcsOf<typeof LibraryApi>>

expectTypeOf<Parameters<typeof client.AddBook>[0]>().toEqualTypeOf<{
	readonly title: string
	readonly member: string
}>()
type LoanError = Effect.Error<ReturnType<typeof client.LoanBook>>
expectTypeOf<Extract<LoanError, { readonly _tag: "RequirementFailed" }>>().toEqualTypeOf<
	Refusal<"BookAlreadyLoaned">
>()
expectTypeOf<InvalidInput>().toExtend<LoanError>()
// AddBook declares no requirement, so it has no refusal.
type AddError = Effect.Error<ReturnType<typeof client.AddBook>>
expectTypeOf<Extract<AddError, { readonly _tag: "RequirementFailed" }>>().toEqualTypeOf<never>()

expectTypeOf<Effect.Success<ReturnType<typeof client.LoansOf>>["value"]>().toEqualTypeOf<number>()
expectTypeOf<Effect.Success<ReturnType<typeof client.Titles>>["value"]>().toEqualTypeOf<
	ReadonlyArray<string>
>()
expectTypeOf<Effect.Success<ReturnType<typeof client.AddBook>>["namedIds"]["book"]>().toExtend<string>()

expectTypeOf<keyof typeof client>().toEqualTypeOf<"AddBook" | "LoanBook" | "LoansOf" | "Titles">()

// @ts-expect-error -- "BurnBook" is not a command of the model
Api.make(library, { expose: { commands: ["BurnBook"] } })
// @ts-expect-error -- "AddBook" is a command, not a query
Api.make(library, { expose: { queries: ["AddBook"] } })
