---
"graph-eventstore": minor
---

Read-your-writes on one store (Q03, `docs/architecture/queries.md` §3–4): `Queries.run(query, params, { after: token })` answers including the writes the token names, without waiting. A command's `CommandSuccess` (or any `{ position }`, `Queries.CommitToken`) is the token. A token past the store's head fails at once with `PositionAhead` (new, exported, in the error catalogue), and one from another store instance with `PositionFromAnotherInstance`. `after` and `upTo` cannot be given together; `RunOptions` is now `RunUpTo | RunAfter`.
