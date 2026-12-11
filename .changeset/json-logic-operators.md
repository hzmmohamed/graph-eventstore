---
"json-logic-effect": minor
"graph-eventstore": minor
---

`json-logic-effect` admits exactly the operators its SQL compilers accept (T25): `and`, `or`, `!`, `==`, `===`, `!=`, `!==`, `>`, `>=`, `<`, `<=`, `in` and `var` (`SUPPORTED_OPERATORS`). `TypedRulesLogic<T>` is restricted to them, in the shapes the compilers take (a field on the left of a comparison, exactly two operands: the three-operand `<`/`<=` is refused everywhere), and its var paths no longer widen to `string` on array or date fields; its `AddOps` parameter is gone. `validateJsonLogic(rule)` checks untyped input and throws the now-exported `JsonLogicError`, which extends `Error`; `makeLineageEventFilter` runs it, so another operator fails when the filter is built. `jsonLogicToPostgresWhere` binds JSON keys as parameters by default; `{ literalKeys: true }` (which the Postgres store passes) inlines them so an expression index matches. The evaluator evaluates `in`. The sample constants and the unreachable `date` branch are gone.
