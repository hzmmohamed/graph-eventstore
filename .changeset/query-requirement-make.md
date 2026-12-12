---
"graph-eventstore": minor
"graph-eventstore-api": minor
---

A query says what it is in a field, and a requirement is named once and says how it refuses (AE04). No alias is kept (DR-15).

- `Query.make(name, { description, params, sources, fold, bound? })`: `description` is required (one sentence) and `Query` carries it; `params` are plain fields (`{}` for none), from which the query makes its parameters' struct. A schema is still accepted for parameters that are not a plain struct. `Query.make(name, { params: S.Struct({ … }).annotate({ description }), … })` becomes `Query.make(name, { description, params: { … }, … })`.
- `Requirement.make(name, { over, holds, otherwise, description?, fails? })` with `otherwise: refuse(errorName, message)` (`Requirement.refuse`, and `refuse` on `Model.kit`); `description` defaults to the name, and the error name stays a literal, so it reaches the command's error union. The four-string form is removed: `Requirement.make({ name, description, errorTypeName, defaultMessage }, { over, holds })` becomes `Requirement.make("Name", { over, holds, otherwise: refuse(errorTypeName, defaultMessage) })`. The builder starts from `Requirement.make("Name", { otherwise }).input(…)…`, and `alsoRefusesWith` takes refusals (`[refuse("Overbooked", "Too many.")]`). With a command registry: `Requirement.make(commands, "Name", { … })`.
- A requirement (`Requirement.Definition`) has its `name` and `.for(params)`, the requirement bound to its query's parameters (`Requirement.Bound`), typed by them: an id of the wrong tag does not compile. `.require(key, R, map)` takes the new values as before. New types `Requirement.Refusal`, `Requirement.Refuses`, `Requirement.MetadataOf`, `Requirement.AnyBound`.
- graph-eventstore-api: a query's OpenAPI operation and MCP tool description is its `description` field (it was the parameters schema's annotation). The parameters' JSON schema no longer carries the description.
