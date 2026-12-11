---
"graph-eventstore": minor
---

A store typed by its registry once (T30, DR-03). `EventStore.for(registry)`, `EventStoreReader.for(registry)` and `EventStoreWriter.for(registry)` give the store's own instance typed by `registry` (`EventStoreShape<Reg>`, new export), so `store.getById(id, "BookAdded")`, `store.append(chain)`, `store.captureContext(filters)`, `store.subscribe(filter)`, `store.query(filter)` and `store.count(filter)` infer from the store and no store method takes a type argument any more. `yield* EventStore` still gives the store untyped (`EventStoreShape<SealedEventRegistry>`). `for` checks that the store's registry declares every event of `registry` with the same definition (the registry itself, its `.seal()`, or a module merged into it); otherwise it dies with the new defect `StoreRegistryMismatch`.

**Breaking:** the per-method registry type parameters are gone: `getById<Reg, Tag>(id)`, `captureContext<Reg, F>(filters)`, `subscribe<Reg, Tag, F>(filter)` and the inferred `Reg` of `query` no longer exist. `getById(id)` without a tag returns the union of the store's events instead of letting the caller pick a tag unchecked. `append` refuses a chain with an unfilled input slot at its argument instead of returning `never`. `ReadContext.advisory` admits `undefined` entries (a key without a reason is pinned).

**Migrating:** drop the type arguments and type the store once: `const store = yield* EventStore.for(registry)`, then `store.getById(id, "BookAdded")` instead of `store.getById<typeof registry, "BookAdded">(id, "BookAdded")`.
