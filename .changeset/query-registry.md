---
"graph-eventstore": minor
---

A typed query registry (Q05): the `QueryRegistry` namespace (new). `QueryRegistry.make(registry).add(query)` returns a new immutable registry whose type records each query under its name; a duplicate name, a name that is not a literal or a query of another event registry does not compile, and a duplicate also throws. `QueryRegistry.ParamsOf<typeof queries, "Name">` and `QueryRegistry.AnswerOf<typeof queries, "Name">` give a registered query's parameter and answer types; `QueriesOf`, `QueryName` and `QueryOf` enumerate it. `AnswerOf<typeof query>` now gives the query's answer type (it was `never`).
