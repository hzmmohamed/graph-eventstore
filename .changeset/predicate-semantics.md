---
"graph-eventstore": minor
"json-logic-effect": minor
---

One predicate semantics in three engines (T25, DR-02). The in-memory matcher, SQLite and Postgres evaluate payload predicates over the encoded payload with the same rules: a missing field equals `null`; a comparison with `null` never matches (its negation does); no coercion (`"5"` never equals `5`; a comparison across types is unequal and unordered); dates compare as their encoded ISO strings (Postgres no longer casts to `TIMESTAMP`); strings order by code point (Postgres `COLLATE "C"` on orderings); `null` is never a member for `in`. The in-memory engine is now `json-logic-effect`'s new `matchesJsonLogic` (`json-logic-js` is no longer a dependency), and `evaluateJsonLogic` follows the same rules (a missing `var` resolves to `null`). `makeLineageEventFilter`'s `payload` predicate is typed over the payload's encoded type. `introspectSchema` maps an unannotated `S.Array(...)` field to `"array"`.
