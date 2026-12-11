---
"graph-eventstore": minor
"graph-eventstore-postgres": minor
"graph-eventstore-sqlite": minor
"graph-eventstore-api": minor
"graph-eventstore-testing": minor
"graph-eventstore-alchemy": minor
"json-logic-effect": minor
---

Every package is publishable (T47): not private, MIT with copyright Hazem Fahmi, `dist` in ESM and CommonJS with each format's own types (`import` → `.d.ts`, `require` → `.d.cts`), and `prepack` builds. Peers: `effect` (and `@effect/*`) at `^4.2.1`, the tested floor (was `^4.0.0`); the core is a peer of `-postgres`, `-sqlite`, `-api` and `-testing` (one copy of its classes), as it already was of `-alchemy`. `json-logic-effect` (0.1.0) takes `effect` as a peer. The core no longer depends on `@effect/sql-pg`, `pgsql-parser` or `effect-wide-event` (only its unpublished projector code used them). `Queries.run` accepts a query of any registry under TypeScript 5.9 too (it did under tsgo only). `graph-eventstore-testing` is built and reaches the core only through its entries; the store kit `graph-eventstore/internal` (not public API) gains what the suite and the laws use.
