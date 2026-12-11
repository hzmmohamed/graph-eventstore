---
"graph-eventstore": minor
---

Queries, the one read concept (Q02): `queryKit(registry)` (new) gives `Query`, `Filter` and `Id` typed by the registry. `Query.make(name, { params, sources, fold })` defines a query whose `fold` takes a kit typed by the events its sources select (`fold: (f) => f.reduce(init, (s, e) => …)`; also `f.exists()`, `f.count()`, `f.list(fn)`). `Queries.run(query, params, { upTo? })` is the one-shot reference engine: it reads the sources with `queryStream` up to the store head (or `upTo`), folds them in `(occurredAt, id)` order and returns an `Answer` `{ value, frontier }`, the frontier being the head as a `Sequenced` value until positions land (T27a). New exports: `queryKit`, `Query`, `QueryKit`, `SourceEvent`, `ParamsOf`, `AnswerOf`, `Fold`, `FoldKit`, `FoldKind`, `foldKit`, `Queries`.
