---
"graph-eventstore": minor
---

Request context replaces `userData` (T33). `execute(input)` takes one argument. A command declares the services its handler reads with `.uses(Tag)` (new) and the handler reads them with `yield* Tag` in `.handlerEffect`; they join `execute`'s environment, so running the command without them does not compile. `Actor` (new) is `Actor.Service<A>()`, a `Context.Service` whose value type the application declares (DR-29); the pipeline runs requirements without it. Removed, with no alias: `withUserData`, the handler's `userData`, `defineUserScopedPrecondition`, `UserScopedPreconditionBuilder`, `UserScopedPreconditionDescription` and `BoundUserScopedPrecondition`. `CommandDefinition` gains a fifth type parameter, `R`, the services it uses.

**Migrating from `withUserData(schema)`:** the user data becomes a `Context.Service` the host provides per request.

```ts
// Before
registry.defineCommand("OpenCase", meta).withInput(Input).emits(["CaseOpened"])
  .withUserData(S.Struct({ id: S.String }))
  .handler(({ payload, userData }, chain) => chain.add("case", { …, backlinks: { by: userData.id } }))
command.execute(payload, { id })

// After
import { Actor } from "graph-eventstore"
const AppActor = Actor.Service<{ readonly id: string }>()

registry.defineCommand("OpenCase", meta).withInput(Input).emits(["CaseOpened"])
  .uses(AppActor)
  .handlerEffect(({ payload }, chain) =>
    Effect.gen(function* () {
      const actor = yield* AppActor
      return chain.add("case", { …, backlinks: { by: actor.id } })
    })
  )
command.execute(payload).pipe(Effect.provideService(AppActor, { id }))
```

The host decodes and validates what it used to pass as `userData` (the schema's decode, an `eventIdSchema` lookup) before providing the service; `execute` no longer decodes it, so a bad value is the host's error, not the command's `SchemaError`. A user-scoped precondition becomes a plain one whose input carries the ids it needs, mapped from the payload: requirements never read the actor.
