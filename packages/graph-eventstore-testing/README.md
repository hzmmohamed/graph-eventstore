# graph-eventstore-testing

What a store needs to prove itself, and what an application's tests can reuse:

- **The conformance suite**, `runConformance`: every contract case of the store contract, run on one store
  from its layer. A case that needs a capability the store lacks is skipped, visibly; which ones is fixed
  by the layer's type.
- **The differential test**, `runDifferential` (or `differential`, a promise, or `compare`, one history):
  random histories of a registry, payloads drawn from `Arbitrary.schema` of each event's schema, appended
  to the memory store and to the store under test; the two must hold the same events, each read listing
  every event after its parents.
- **The library fixture**: `libraryRegistry` (books, members, loans, returns), its domain blocks `libraryDomains` (to define a registry with one more domain: `Registry.define({ ...libraryDomains, More: { … } })`), `seedLibrary`, `MARY`, `BOOK`.
- **The laws**, from `graph-eventstore-testing/laws`: `History` (generated histories), `Orders`,
  `OrderIndependence`, `Explore` (the command explorer), `Rules`, `Replicas` (rules under merge) and
  `StoreLaws`, `Report` (the model report's sections and summary), `Shrink` (a counterexample made
  smaller: commands dropped with what depends on them, staleness, payloads) and `Lock` (the rule lock).
- **`Verify.model(model, options)`**: every law over one model in one call (the rules on one store, the
  queries' order-independence, the store laws on each store, the rules under merge, seeded walks), with
  the report: *By construction*, *Checked*, *Under merge*, *Reached*, *Sampled*, *Left out*, *Assumed*,
  *Not done*, as text and as a `Schema`-typed summary a gate can read. A pass means the whole check was
  done: a search cut short at its budget fails unless `allow: { truncated: true }`.
  Each broken rule's counterexample is shrunk and printed as a story, with its DAG in Mermaid.
  With `lock: "./Model.lock.json"` every rule is checked against the model's lock file (name, kind,
  footprint, merge class, source text): a rule deleted, weakened or downgraded fails with its name.
  `UPDATE_VERIFY_LOCK=1` rewrites the lock, never under `CI` or `ALCHEMY_PHASE`; the report carries the
  lock's hash for `Graph.gate`. `require: { byConstruction, underMerge }` pins what must hold.
- **`Story`**: given a chain, when a command, then the events it appends or its refusal, on a fresh memory
  store, strict about what is not asserted; the model's rules are checked after the last step. A
  counterexample's story, pasted into a test, fails the same way.

The suite runs under vitest with `@effect/vitest` (peer dependencies) and imports nothing Node-only (the rule lock imports `node:fs` when
it checks a lock file).

## Running the suite against a new store

```ts
import { describe } from "@effect/vitest"
import { everyCapability, runConformance, runDifferential } from "graph-eventstore-testing"
import { MyStoreLayer } from "my-graph-eventstore-store"
import type { SealedEventRegistry } from "graph-eventstore"

// An empty store of `registry` every time the layer is built.
const layer = (registry: SealedEventRegistry) => MyStoreLayer(registry)

runConformance("my store", layer, everyCapability)
describe("my store: differential", () => runDifferential("my store", layer))
```

`everyCapability` claims every capability and sync port (`Sequenced`, `Prunable`, `SyncQueue`,
`SyncInbox`, `SyncStatus`); `noCapability` claims none. The flags are typed `CapabilitiesOf<Caps>`, where
`Caps` is what the layer provides, so a flag that disagrees with the layer does not compile, and the cases
of a capability the store lacks are skipped.

`runConformance` takes two more arguments: the store's known divergences (`KnownGap`: a bug id from
`docs/architecture/module-analysis.md` §2, or a todo the store waits on), whose cases run as `it.fails`; and
a factory of the store's separately built reader and writer views, without which that case is skipped.

The memory store runs both in this package's own tests (`src/test/MemoryConformance.test.ts`); the SQLite
and Postgres stores in theirs.

## Status

Published with the other 0.1 packages (T47) and built like them (`dist/`, ESM and CommonJS). Its peers are
`graph-eventstore`, `effect`, `vitest` and `@effect/vitest`: the suite runs on the application's own copy of the
core. It reaches the core only through the core's entries (`graph-eventstore`, `graph-eventstore/memory`, and the
store kit `graph-eventstore/internal`); the sync ports' service keys, which DR-15 keeps out of every published
entry until 0.2, are declared here with the core's keys (`src/internal/syncPorts.ts`), and the library registry
is a copy of the core's walkthrough's (`src/library/`). `src/internal/coreSource.ts` lists each. Within this
repository the store packages' tests still load the package from its source, through vitest aliases and
tsconfig `paths`.
