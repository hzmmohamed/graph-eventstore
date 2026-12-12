---
title: graph-eventstore
---

# graph-eventstore

Entity-less event sourcing: every fact is an event, events are content-addressed, and an event links to the
events it depends on (its backlinks), so the store is a DAG rather than a set of aggregate streams. Commands
check requirements against the events they read; queries fold the events their filters select. The library is
built with [Effect](https://effect.website) and ships memory, SQLite and Postgres stores.

> **Try it:** [the in-browser demo](/demo) runs a day at a shipping company's depot on the memory store, in your
> browser, ending with Verify breaking a rule on purpose.
>
> **Why it works this way:** [event sourcing from first principles](/first-principles) and
> [synchronisation and coordination](/sync).

> This site is a skeleton (DOC01). The getting-started guide, the "why entity-less" page and the guides land
> with their own todos; see `docs/architecture/release.md` §5 in the repository.

## A domain in a few lines

Events are declared in a registry, one literal grouped by domain: per tag, its payload fields, its backlinks and
what makes two recordings one fact (`oneFactPer`).

```ts example
import { Schema as S } from "effect"
import { Registry } from "graph-eventstore"

export const registry = Registry.define({
	Catalog: {
		BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] },
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
	Lending: {
		BookLoaned: {
			payload: {},
			backlinks: { book: "BookAdded", member: "MemberRegistered" },
			oneFactPer: ["book", "member"],
		},
	},
})
```

## Where to go

- [Event sourcing from first principles](/first-principles): the problem a command solves, the articles the
  library started from (Ralf Westphal's, and Dynamic Consistency Boundaries), and one rule written with aggregates,
  with DCB and here.
- [Synchronisation and coordination](/sync): merging histories between phones, a hub and replicas, when a rule
  needs coordination, and what ships in 0.1 versus 0.2.
- [The same domain in both](/side-by-side): the library's loans written with Alchemy's domain package and with
  this library, side by side, and what each one verifies.
- [Reference](/reference/): every package's public surface, the error catalogue and the specifications,
  generated from the repository on each build.
- [Contributing to the docs](/contributing): how pages are written and how their examples are checked.
