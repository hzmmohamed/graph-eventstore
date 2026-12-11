# json-logic-effect

The predicate language of [graph-eventstore](../graph-eventstore#readme): a typed subset of
[JSONLogic](https://jsonlogic.com) (`and`, `or`, `!`, `==`, `===`, `!=`, `!==`, `>`, `>=`, `<`, `<=`, `in`,
`var`) with one semantics in three engines: `matchesJsonLogic` in memory, and compilers to Postgres and SQLite
`WHERE` clauses. A missing field equals `null`, a comparison with `null` never matches, nothing is coerced, and
strings order by code point (`docs/decisions` DR-02).

```sh
npm install json-logic-effect effect
```

Peer: `effect` (`^4.2.1`).

MIT — see [LICENSE](./LICENSE).
