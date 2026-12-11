# Store contract rules

Decided by the owner on 2026-12-10 (todo T01). Every store (Postgres, SQLite,
key-value, memory, and any future one) follows these rules, and the
conformance suite (T03) enforces them. The divergences they settle are
described in `docs/architecture/module-analysis.md` (section 1.3, `B1`, `B2`,
`B4`) and `docs/architecture/module-map/11-store-conformance-matrix.md`.

## 1. A missing parent is refused, on every store

An `append` whose backlink points at an event that is neither stored nor
earlier in the same chain fails with one error, `MissingCausalParent`, naming
the event and the backlink. No store accepts it and stores a shortened
lineage, because every lineage query, scope and conflict check relies on the
ancestor closure being complete.

    append(TaskAssigned { backlinks: { task: <id not in the store> } })
    // => MissingCausalParent { tag: "TaskAssigned", backlink: "task", parent: <id> }

Sync code that receives children before parents parks them as pending chains
outside the store's append (as the key-value store does today); it does not
weaken the rule.

### 1′. Copies may hold stubs (owner, 2026-12-11)

Rule 1 holds for **authoring stores**: stores where commands append. A **copy**
(a replica or a device cut at horizon tags, `docs/architecture/dynamic-placement.md`
§6) may hold an ancestor without its body:

- a **direct parent** of a held event is either present or a **known stub**;
- **any other ancestor** is at least a **known id** (it appears in a held event's
  ancestor closure);
- reading the body of a stub or a known id fails with a typed `BeyondHorizon`,
  never with "not found".

    getById(<stub id>)
    // => BeyondHorizon { id, tag: "ProjectCreated", horizon: "ProjectCreated" }

A copy refuses, with `MissingCausalParent`, a parent that is none of the three.
Lineage filters and conflict checks on a copy give the same answers as on the full
store (law `law:placement-6`). Ancestor closures and stubs are accepted only from
an authenticated server source, never from a device (a device's chain is checked
against the hub's own store). Decided in `docs/decisions/2026-12-review-round-1.md`
item 4; built by P18.

**Amended 2026-12-11 (review round 2, R2A-06, R2B-09; the owner's confirmation
is DR-28, recommended).** The three levels are defined once, as `dynamic-placement.md` §6.2 uses them:

| Level | Holds | Enough for |
|---|---|---|
| body | the event | everything |
| stub | id, tag, ancestor-closure ids, backlink paths; optionally the stored payload (commitments in place of personal values, no sidecar) | appending or inserting a child under it (its closure and paths derive the child's), lineage and path agreement |
| known id | id and tag | lineage answers only |

- A stub that carries its stored payload is **re-hashed like any event**, so its
  tag and backlinks are checked, not trusted. Only a stub kept without a payload
  (an exclusive horizon held back for non-personal confidentiality) rests on the
  authenticated server source's claim.
- **Body after stub.** When a stub's body later arrives, it must re-hash to the
  stub's id and its tag and backlink paths must equal the stub's; otherwise the
  copy refuses it and reports the source. Its arrival gets a position like any
  insert, so fold caches see it.
- **A store that both authors and copies (a device) treats a stub as stored for
  rule 1**: a command may append a child under a stub it holds.
- **Selecting a stubbed tag.** A query whose leaf can select a tag that the copy
  holds only as stubs fails with `BeyondHorizon` (statically warned at
  `Model.make`, refused at run time), never with an empty or partial answer.
  law:placement-6 reads: every query answers as on the full store, or fails with
  `BeyondHorizon`.

## 2. Positions are opaque; sequence numbers are a capability

Reads, subscriptions and command contexts take and return an opaque
`Position` defined by the store. A store whose log has a total order can also
offer sequence numbers through a `Sequenced` capability, but no core API takes
a number. The key-value store (the phone's) gains command contexts, so
commands run offline on the same contract.

## 3. Filters combine only through explicit combinators

There is no implicit meaning for a list of filters. Today a list means
different things in different places (SQL stores AND payload predicates across
filters and pool lineage; the reference matcher evaluates each filter alone),
so the list goes away as a semantic carrier. A read, a count, a subscription
and a command context take one filter expression, built from leaf filters
(tag, window, ids, payload predicate, `tracesTo` lineage) with explicit
combinators: `or`, `and` (and `not` where a store can support it; T22 decides
whether it ships in the first cut).

    Filter.or(
      Filter.tag("TaskAssigned").tracesTo({ project: p1 }),
      Filter.tag("TaskClosed").where(payload.reason == "duplicate"),
    )

Shorthand (owner, 2026-12-11): a leaf may list several tags, `Filter.tag("A", "B")`, meaning any of
them with the same narrowing; it is exactly `Filter.or(Filter.tag("A")…, Filter.tag("B")…)`.

Each leaf is evaluated on its own: lineage is never pooled across leaves.
Within one leaf, several ids under one `tracesTo` key keep meaning "all of
them". Reads and conflict checks evaluate the same expression, so a command's
consistency boundary is exactly what it read. One reference matcher defines
the semantics; the SQL compilers must agree with it (differential test, T23).

## 4. SQLite decodes payloads like the other stores

Every read path decodes payloads through the registry, applying
`revisePayload` upcasts, on every store. A row that does not decode is reported
the same way everywhere (T24).

## Related, decided elsewhere

- **Ids follow a written format.** How an event becomes its id (canonical form,
  personal fields as salted commitments, identity modes) is specified in
  `docs/spec/event-id.md`, frozen at release 0.1 (`2026-12-review-round-1.md`
  item 2). Every store computes ids by that specification and nothing else.
