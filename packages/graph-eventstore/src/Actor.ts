/**
 * The `Actor` service: who is running a command (DR-29).
 *
 * In 0.1 the library ships only the key; the application declares the value
 * type with `Actor.Service<A>()`. A command declares it with `.uses(…)` and
 * its handler reads it with `yield*`; the command pipeline provides it to the
 * handler and removes it from the environment of requirements, which never
 * read the actor. A missing actor is a compile error, not a default: a command
 * that uses it has `Actor.Identifier` in its `execute` environment.
 *
 * The host builds the request context, the `Actor` among it, per request, in
 * middleware. The Alchemy package will own the two host adapters that do so:
 * one for a serverless function URL and one for a Worker's `fetch` (no adapter
 * code is in this package). The library's own actor value, with the
 * application's type as a field of it, comes in 0.2 (I02).
 *
 * @example
 * ```ts
 * import { Actor } from "graph-eventstore"
 *
 * const AppActor = Actor.Service<{ readonly userId: string }>()
 *
 * const openCase = registry
 *   .defineCommand("OpenCase", {})
 *   .withInput(S.Struct({ title: S.String }))
 *   .emits(["CaseOpened"])
 *   .uses(AppActor)
 *   .handlerEffect((_input, chain) =>
 *     Effect.gen(function* () {
 *       const actor = yield* AppActor
 *       return chain.add("case", { tag: "CaseOpened", payload: { by: actor.userId }, backlinks: {} })
 *     })
 *   )
 *   .build()
 *
 * openCase.execute({ title: "…" }).pipe(Effect.provideService(AppActor, { userId: "u-1" }))
 * ```
 *
 * @module
 */
import { Context } from "effect"

/** The key string every `Actor.Service` shares: one actor slot per context. */
export const key = "graph-eventstore/Actor"

/** The identifier of the `Actor` service in an Effect's environment. */
export interface Identifier {
	readonly "graph-eventstore/Actor": "graph-eventstore/Actor"
}

/**
 * The `Actor` service with the value type `A` the application declares.
 * Every call returns a key for the same slot.
 */
export const Service = <A>(): Context.Service<Identifier, A> => Context.Service<Identifier, A>(key)

/** The slot itself, whatever its value type: what the pipeline removes. */
export const Any: Context.Service<Identifier, unknown> = Service<unknown>()
