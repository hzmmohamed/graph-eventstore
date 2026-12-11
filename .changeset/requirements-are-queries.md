---
"graph-eventstore": minor
---

Requirements are queries (Q04). `Requirement.make(commands, metadata, { over, holds, fails })`, and the kit's `Requirement.make(metadata, { over, holds, fails })`, make a requirement from a query and a condition on its answer: the requirement's input is the query's parameters, the read it pins (what a concurrent command conflicts on) is the query's sources, and a command answers it from the context it captured. `holds(answer, params)` decides; `fails(params, answer)` may return a `Requirement.Refused`. `RequirementDescription` has a new optional `over` (the query). The builder form, `Requirement.make(commands, metadata).input(…).filters(…).validate(…)`, is unchanged.
