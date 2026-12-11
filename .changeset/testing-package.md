---
"graph-eventstore": minor
"graph-eventstore-testing": minor
---

New package `graph-eventstore-testing` (T46): what a store needs to prove itself and what an application's tests can reuse. `runConformance(name, layer, capabilities, knownBugs?, views?)` runs every contract case on one store from its layer; the capability flags are typed `CapabilitiesOf<Caps>` from the layer's services (`everyCapability`, `noCapability`), and a case needing a capability the store lacks is skipped. `runDifferential(name, layer, options?)` (also `differential`, a promise, and `compare`, one history) appends random histories, payloads drawn from `Arbitrary.schema`, to the memory store and to the store under test and fails with `DifferentialMismatch` when the store holds other events or reads a child before its parent. The library fixture (`libraryRegistry`, `seedLibrary`, `MARY`, `BOOK`). From `graph-eventstore-testing/laws`, the laws that lived in the core's source: `History`, `Orders`, `OrderIndependence`, `Explore`, `Rules`, `Replicas`, `StoreLaws`. The core's `ErrorCatalogue` gains `DifferentialMismatch` (a defect); its other API does not change.
