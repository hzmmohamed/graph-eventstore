# Chains, filters, cursors and commands

Draft chains (`DraftEventChain`) are the immutable, type-tracked builders that stores append; `EventChain` is the separate wire form used only by sync. Lineage filters (`LineageEventFilter`, `FilterMatch`, `Cursor`) describe reads, the reference matching rule and resume positions. The command layer (`CmdRegistry`, `CommandBuilder`, `DomainPrecondition`, `ContextReads`) turns a payload into one append: decode, read through filters, check preconditions, build a chain, `append` with `validatedAgainst`; it does not retry and it cannot run on the KV store.
Two words are used for one thing in two places: invariant/precondition (code says precondition, comments and README say invariant) and DraftEventChain/EventChain (builder vs wire form; unrelated types).
No file here imports a store; the four stores each re-implement chain resolution (id hashing and ref resolution) themselves, 4 copies, and `execute` needs the `EventStore` service (not the Reader/Writer split).

All source paths are under `packages/graph-eventstore/src/`. Line numbers are for the files as read. "Root" means the package root entry point `index.ts`.

---

## `DraftEventChain.ts` (1186 lines)

**Purpose.** An immutable builder for a sequence of related events, written before any id exists. Nodes refer to each other by symbolic `NodeRef`s, leave holes as `InputSlot`s, or take existing ids. Two compile-time facts are tracked in type parameters: the named nodes (`Defined`) and the unfilled slots (`Required`); `store.append` only type-checks when `Required` is empty. Stores turn a chain into content-addressed events; this module has no resolution function of its own.

**Entry points.** Root: `export * from "./DraftEventChain.js"` (`index.ts:32`), so every export below, including the namespace. Not exported from `memory.ts`, `sqlite.ts`, `postgres.ts`, `kv.ts` (they import it internally).

**Imports.** Internal, type-only: `EventRegistry.ts` (`EmittableTag`, `OptionalBacklinkKeys`, `RequiredBacklinkKeys`, `SealedEventRegistry`, `UnwrapBacklinkTarget`, `WritePayloadEncoded`, `SchemaNoContext`), `GraphNode.ts` (`DistributedEventIdBrand`, `EventIdBrand`). External: `effect` (`Schema` as value; `DateTime` type).
**Imported by.** Source: `CommandBuilder.ts` (value: `DraftEventChain.create`), `GraphEventStoreClient.ts` [type], the four stores (values `ChainExecutionError`, `isInputSlot`, `isNodeRef`; type `DraftEventChain`, and `ChainBacklinks` in the stores), `index.ts`. Tests: `test/DraftEventChain.test.ts`, `test/DraftEventChain.test.types.ts`, and about 35 more that build chains for fixtures (`import-graph.md`).

### Exports

| Symbol | Kind | Signature (brief) | What it does |
|---|---|---|---|
| `NodeRef<Tag>` | type `:35` | `{ _brand: "NodeRef"; name: string; tag: Tag }` | Symbolic pointer to an earlier named node of this chain. |
| `InputSlot<Tag, Name>` | type `:47` | `{ _brand: "InputSlot"; name: Name; tag: Tag }` | A hole a caller fills later (by `provide` or `compose`). |
| `isNodeRef(v)` | fn `:56` | `unknown -> v is NodeRef` | Checks `_brand === "NodeRef"`. Used by all four stores. |
| `isInputSlot(v)` | fn `:65` | `unknown -> v is InputSlot` | Same for slots. Used by all four stores. |
| `nodeRef(name, tag)` | fn `:74` | `-> NodeRef<Tag>` | Constructor. Used only inside this file. |
| `inputSlot(name, tag)` | fn `:83` | `-> InputSlot<Tag, Name>` | Constructor; it is what `ctx.input` is. Used only inside this file. |
| `BacklinkValue<Tag>` | type `:102` | `EventIdBrand<Tag> \| NodeRef<Tag> \| InputSlot<Tag>` | The three things a backlink may hold at runtime. |
| `ChainBacklinks<EReg, Tag>` | type `:110` | mapped over the tag's required and optional backlink keys | Runtime backlink object of a node; array targets give `BacklinkValue<union>`; optional keys stay optional. |
| `DraftNode<EReg, Tag>` | interface `:132` | `{ name: string\|null; tag; payload (decoded type); backlinks: ChainBacklinks; occurredAt?: DateTime.Utc }` | One node in `chain.nodes`. `name` is `null` for `.add` nodes. |
| `ConstrainedBacklinks<EReg, Tag, Defined>` | type `:200` | required keys: `EventIdBrand \| ValidNodeRefForBacklink \| InputSlot`; optional keys the same, optional | What `add`/`addWithRef` accept for `backlinks`. Union-target keys take `DistributedEventIdBrand<A\|B>` (any member). A `NodeRef` is only accepted for a defined node whose tag extends the key's tag. |
| `BuilderContext<EReg, Defined>` | type `:236` | `{ refs: { [N in keyof Defined]: NodeRef<Defined[N]> }; input(name, tag): InputSlot }` | The `ctx` of a callback form. |
| `ChainTypeError<Msg>` | type `:267` | `{ readonly __error: Msg }` | Stands in for a parameter type so the compiler prints `Msg` when a naming rule breaks. Never constructed. |
| `DraftEventChain<EReg, Defined = {}, Required = {}, Appended = never>` | class `:359` | see below | The builder. Constructor is private. |
| `ChainExecutionError` | class `:763` | `Schema.TaggedError` `"ChainExecutionError"` `{ refName: string, message: string }` | Raised by stores (not here) when a chain cannot be resolved. |
| `concatChains` | fn `:900` | `(...chains: ConcatArgs) -> DraftEventChain<RegistryOf, ConcatDefined, {}, AppendedOf>` | Merge a fixed list of satisfied chains. Public name: `DraftEventChain.concat`. |
| `concatAllChains` | fn `:949` | `(registry, chains) -> DraftEventChain<EReg, {}, {}, AppendedOf>` | Merge a runtime-length array of satisfied, anonymous chains. `DraftEventChain.concatAll`. |
| `concatAllScopedChains` | fn `:1026` | `(registry, chains) -> DraftEventChain<EReg, {}, {}, AppendedOf>` | Merge a runtime-length array of satisfied chains, named or not, renaming names apart. `DraftEventChain.concatAllScoped`. |
| `namedIdsOfChains` | fn `:1053` | `(chains, ids) -> ReadonlyArray<{ [K in names]: EventIdBrand }>` | Reads each chain's `namedIds` back out of an `append` result's `ids`. `DraftEventChain.namedIdsPerChain`. |
| namespace `DraftEventChain` | `:1098` | types `Defined`, `Required`, `Satisfied<R>`, `InferDefined<T>`, `InferRequired<T>`, `ExecutionResult<T>`, `InferAppended<T>`, `UnnamedEventCounts<T>`; consts `concat`, `concatAll`, `concatAllScoped`, `namedIdsPerChain` | Companion namespace merged onto the class. |

Class members (runtime):

| Member | Line | Signature | Behaviour |
|---|---|---|---|
| `registry`, `nodes` | `:366-367` | `readonly` public fields | The registry and the ordered node array. Stores read `chain.nodes` directly. |
| `definedNames`, `requiredInputs` | `:368-369` | private `Map<string,string>` | name -> tag, slot name -> tag. Type-level `Defined`/`Required` mirror them. |
| `static create(registry)` | `:375` | `-> DraftEventChain<EReg,{},{},never>` | Empty chain. |
| `addWithRef(name, eventOrFn)` | `:389` | returns chain with `Defined & {[Name]: Tag}`, `Required & slots` | Named node (see Logic). |
| `add(eventOrFn)` | `:467` | returns chain with `Appended \| Tag`, `Required & slots` | Anonymous node (`name: null`). |
| `getUnnamedEventCounts()` | `:525` | `-> Partial<Record<Appended, number>>` | Counts nodes with `name === null` by tag. Not called anywhere in src, tests or examples. |
| `compose(other, mapping)` | `:554` | see Logic | `this` first, then `other`, with `other`'s slots mapped to `this`'s named nodes. |
| `provide(inputs)` | `:664` | `-> DraftEventChain<EReg, Defined, Omit<Required, keyof Inputs>, Appended>` | Replaces slots by existing ids. |
| `getRequiredInputs()` | `:707` | `-> {name, tag}[]` | Used in a type test only. |
| `getDefinedNodes()` | `:717` | `-> {name, tag}[]` | Used by `mergeSatisfied` and `concatAll`. |
| `hasUnsatisfiedInputs()` | `:727` | `-> boolean` | `requiredInputs.size > 0`. |
| `buildContext()` | `:734` | private | Builds `ctx` for callbacks. |

### Internal (non-exported) functions and state

- `writeSchema(definition)` `:21`: `definition.currentPayload ?? definition.payload`. Payloads are decoded with the event's current shape, never the read schema that accepts older shapes (`revisePayload` upcasts).
- `toDraftNode(node)` `:160`: one cast (`as any`, `:171`) widening a node of one `Tag` to `DraftNode<EReg>`; the comment reports the TS2345 that removing it gives. Used by `addWithRef`, `add`, `scopeNode`.
- `constructChain(...)` `:825`: `new (DraftEventChain as any)(...)` to get past the private constructor from module-level functions (comment: TS2673).
- `mergeSatisfied(label, registry, chains)` `:849`: shared runtime merge for `concat` and `concatAll` (not `concatAllScoped`).
- `scopeNode(index, node)` `:980`: renames a node and its `NodeRef`s to `<index>:<name>`; casts the rebuilt backlinks (`:998`).
- Type helpers (all non-exported unless noted): `DefinedNodes`, `RequiredInputs` `:178-179`; `ValidNodeRefForBacklink` `:188`; `InputSlotForBacklink` `:195`; `ExtractInputsFromBacklinks` `:253`; `Simplify` `:269`; `DefinedOf/RequiredOf/AppendedOf/RegistryOf` `:282-285` (pattern-match on `DraftEventChain<any,...>`; `any` because the class parameters are invariant, per the comment `:271-280`); `IsDynamic` `:288`; `FreshName` `:291`; `NamesWithTag` `:297`; `SlotConflicts` `:301`; `DisjointNames` `:305`; `MappingCheck` `:309`; `FoldDefined`, `ConcatArgs`, `ConcatDefined` `:775-798`; `NamedChain`, `UnsatisfiedChain`, `ConcatAllCheck` `:800-813`; `ScopedCheck` `:973`.

### Logic

**Runtime representation.** `nodes: ReadonlyArray<DraftNode>` in append order; a node's `backlinks` is a plain object whose values are an id string, a `NodeRef` or an `InputSlot`. `definedNames` maps node name to tag, `requiredInputs` maps slot name to tag. Every method returns a new chain (`new Map(...)`, array spread); node objects are shared. The array order is the topological order: `NodeRef`s only point backward because `ctx.refs` only holds names defined so far.

**`addWithRef(name, eventOrFn)` (`:389`).** Throws `Error("DraftEventChain: Node name ... is already defined.")` on a duplicate name (`:416`; the type also rejects it through `FreshName`). Resolves a callback with `buildContext()` (refs are `nodeRef(name, tag)` for every defined name, cast `as any` at `:750`; `input` is `inputSlot`). Records every `InputSlot` found in `event.backlinks` into `requiredInputs` (`Map.set`, so the same slot name with another tag silently overwrites at runtime; the type intersects the two tags to `never`). The payload is decoded at add time with `Schema.decodeSync(writeSchema(registry.events[tag]))(event.payload)` (`:446`): the argument type is the encoded write payload, the stored value is the decoded type (DateTime, etc.). A bad payload throws synchronously (a ParseError/SchemaError), not an Effect failure; two TODOs at `:444-445` say so ("Could be better to move the decoding to the append function"; "try catch here properly. In a broken test, this showed as an undefined error..."). An unknown tag at runtime would throw a TypeError on `registry.events[tag]`. Tag type is `EmittableTag<EReg>`: deprecated tags are rejected by the type only; stores check at append (`ensureEmittable`).

**`add(eventOrFn)` (`:467`).** Same without name or duplicate check; the node gets `name: null`; it is neither in `ctx.refs` nor in `namedIds`. `Appended` grows by the tag. `Appended` therefore lists only anonymous tags, never named ones.

**`compose(other, mapping)` (`:554`).** `this` supplies named nodes, `other` supplies the nodes that need them; result nodes are `[...this.nodes, ...transformed other.nodes]`. Runtime checks, in order: (1) a slot required by both chains, not in `mapping`, with different tags: throws (`:571-581`); (2) every `mapping` entry whose value is not `undefined`: the slot must be required by `other` and the node defined in `this` and the tags must be equal, else three distinct errors (`:584-606`); (3) name clash between the two chains' defined names throws (`:608-615`); (4) `other`'s nodes are rewritten: an `InputSlot` whose name is in `mapping` becomes `nodeRef(mappedNodeName, slot.tag)`, others stay slots (`:619-641`); (5) `requiredInputs` = this's plus other's slots not in `mapping` (`:644-649`). An unmapped slot required by both with the same tag merges into one slot. Type level: `other` is intersected with `DisjointNames<Defined, OtherDefined>`; `mapping` is `const Mapping extends { [K in keyof OtherRequired]?: NamesWithTag<Defined, OtherRequired[K]> }` intersected with `MappingCheck` (unknown slot key, or two chains requiring the same slot with different tags, give a `ChainTypeError`). Result: `Defined`/`Required` simplified; `Appended | OtherAppended`.

**`provide(inputs)` (`:664`).** Replaces each `InputSlot` whose name is a key of `inputs` with the given value and deletes the slot name. Type: `{ [K in keyof Required]?: DistributedEventIdBrand<Required[K]> }` (a wrong-tag id is a type error; at runtime an unknown slot name is accepted and `newRequired.delete` of it is a no-op, and no tag is checked). A value of `undefined` is dropped without a replacement (`:681`): the backlink key disappears from the node while the slot is deleted from `requiredInputs`, so the chain reports itself satisfied and appends an event without that backlink. The values are cast from the typed `inputs` to `BacklinkValue` (`:670`), so a `NodeRef` would also pass at runtime.

**Same gap in `compose`:** a mapping key with value `undefined` is skipped by validation (`:585`) but `name in mapping` is true (`:646`), so the slot is removed from `Required` while the node keeps its `InputSlot` (`:627-633`); the store then fails with `ChainExecutionError` "Unsatisfied input slot". Only reachable through an explicit `undefined`.

**`concat(...chains)` (`:900`).** `const Chains` tuple. Type: `ConcatArgs` is `[ChainTypeError<"concat requires at least one chain">]` for `[]`; a non-tuple (spread array) gives `ChainTypeError<"concat takes a fixed list...">[]`; `FoldDefined` walks the tuple, erroring on an unfilled input slot or a node name defined twice. Result `Defined` is the fold, `Required = {}`, `Appended` the union. Runtime: throws on an empty list, then `mergeSatisfied` (`:849`): throws if any chain has unfilled slots ("chain #i has unfilled input slots"), throws if a node name is defined by two chains ("... chain #a and chain #b"); builds one chain over `list[0].registry` (no check that all registries are the same object). Nodes are concatenated in argument order; refs inside each chain still point to names that are now merged, so they resolve because names are disjoint.

**`concatAll(registry, chains)` (`:949`).** For arrays of unknown length. Accepts only `.add`-only chains: type `ConcatAllCheck` (named chain gives a `ChainTypeError`, unsatisfied chain gives another), runtime: throws if a chain has defined names, then `mergeSatisfied`. Result defines nothing; an empty array gives an empty chain over `registry`.

**`concatAllScoped(registry, chains)` (`:1026`).** For arrays of named chains. Throws if any chain has unfilled slots; every node name `n` of chain `i` becomes `i:n` and each `NodeRef` inside backlinks is renamed likewise (`scopeNode`), so names are private per chain; result `definedNames` is empty and `Defined = {}`. Nothing that goes into the hash changes, so each event id equals the id appending that chain alone gives. Caveat: at append time the stores build `namedIds` from node names (`namedIds[node.name] = nodeId`: Memory `:1048`, KV `:1859`, SQLite `:1539`, Postgres `:2632`), so the runtime `namedIds` holds keys like `"0:stop"` even though the type says `{}`; `namedIdsPerChain(chains, ids)` is the intended reader.

**`namedIdsOfChains(chains, ids)` (`:1053`).** Throws if the total node count differs from `ids.length`; walks chains with a running offset and builds `{name: ids[offset + k]}` for every named node (the original, unscoped names). Relies on `AppendResult.ids` being in node order (documented in `GraphEventStoreClient.ts:49`). One `as any` at `:1090`.

**How a store resolves a chain (who calls what).** Nothing in this module resolves a chain. Each of the four stores' `append` has its own copy of the same loop: Memory `GraphEventStoreClientMemory.ts:940-1040`, KV `:1775-1845`, SQLite `:1450-1520`, Postgres `:2545-2615`. The steps: `ensureEmittable(registry, tags)`; `now = DateTime.now`; `occurredAts = chain.nodes.map(n => n.occurredAt ?? now)`; encode every payload with `Schema.encodeEffect(registry.events[tag].payload)` (the read schema, while `addWithRef` decoded with `currentPayload`; failure becomes `ChainExecutionError("Payload encoding failed for node ...")`); then one pass in node order: a `NodeRef` is looked up in a `name -> id` map (missing: `ChainExecutionError` "Cannot resolve reference ..."), an `InputSlot` fails with `ChainExecutionError` "Unsatisfied input slot ...", `null`/`undefined` fails with `ChainExecutionError` "resolved to null", anything else is an id string; `id = hashEvent({ tag, payload: encoded, occurredAt, backlinks: resolved })`; named nodes fill `namedIds`. `ChainExecutionError` is therefore raised only by stores and only for these four causes (SQLite has one more site at `:1626`, not read). Everything else the store does (parent checks, closure, conflict check) is in the store maps.

**`occurredAt`.** Optional per node. If omitted the store supplies `DateTime.now` (Effect clock), read once per append, so all unset nodes of a chain share one instant. `occurredAt` is part of the id hash. A command handler may set it (offline capture) or leave it.

**Type-level cost.** `ChainBacklinks`, `ConstrainedBacklinks` and `FoldDefined` are mapped/conditional types over the registry's backlink map for every `addWithRef`; the class has four type parameters and is invariant in all of them (comment `:271-280`), which forces `any` in five places (`DefinedOf`..`RegistryOf`, `concatChains`, `concatAllChains`, `concatAllScopedChains`, `namedIdsOfChains`) and four `as any`/`as unknown as` casts (`:171`, `:750`, `:837`, `:1090`), each with a comment naming the compiler error.

**Errors and observability.** Synchronous throws for builder misuse (duplicate name, bad compose mapping, bad concat); `ChainExecutionError` only from stores; no spans, logs or metrics.

### Tests

- `test/DraftEventChain.test.ts`: concat (duplicate name, unfilled slot, keeps names, `concatAll` order, empty, rejects named), compose slot conflict, a `concatAll` batch gives the ids of separate appends, `concatAllScoped` (order, no names, unfilled slot), `namedIdsPerChain` count mismatch. Memory store.
- `test/DraftEventChain.test.types.ts` (338 lines): type-level `@ts-expect-error` cases for unsatisfied append, duplicate names, concat shapes, compose mapping mistakes, slot-tag conflicts.
- Not tested: `getUnnamedEventCounts`, `provide` with `undefined`, `compose` mapping with `undefined`, runtime `compose` errors other than the slot conflict, `addWithRef` payload decoding failure, `concatAll` across registries, `occurredAt` propagation as a unit (stores' tests cover appends).

### Notes

- Stale header example (`:331-357`) is correct; the doc of `concatAllChains` (`:938-940`) mentions a future `appendMany`.
- `DraftEventChain.Satisfied` (`:1114`) says it is "used internally by store.append()"; `append` uses `keyof Required extends never` inline and nothing references `Satisfied`.
- Examples in comments use RouteLab-style names (`UserAccountCreated`, `createdBy`, `AuditLogCreated`, "every stop of a trip, every passenger of a session", `stopChainFor`, `vehicleStopped`).
- The runtime `namedIds` of a `concatAllScoped` append contains scoped keys (see Logic).
- `BuilderContext` has an unused type parameter (`_EReg`).

---

## `EventChain.ts` (258 lines)

**Purpose.** The wire form of a resolved chain for synchronisation: fully resolved events (id, tag, payload, backlinks as ids, `occurredAt`) with a chain id, creation time and device id. It is unrelated to `DraftEventChain` at the type level; a store's `getPendingChains` builds these from stored rows and the sync server validates and appends them event by event. Not a result of `DraftEventChain`.

**Entry points.** Root only: `ChainId`, `EventChainSchema`, type `EventChain` (`index.ts:120`). `PersistedEventSchema`, `PersistedEvent`, `ExternalBacklink`, `ValidationResult` and the helper namespace are not re-exported from the root (namespace `EventChain` is a value too, but the root re-exports `EventChain` as a `type` only, so the helpers are internal to the package).

**Imports.** Internal: `EventHash.ts` (`EventIdSchema`). External: `effect` (`Brand`, `Schema as S`, `DateTime` type).
**Imported by.** Source: `SyncProtocol.ts`, `SyncRpc.ts` (schema values), `SyncServer.ts` (namespace helpers), `GraphEventStoreClient.ts`, `GraphEventStoreClientKV.ts`, `GraphEventStoreClientMemory.ts`, `GraphEventStoreClientPostgres.ts`, `GraphEventStoreClientSqlite.ts`, `PendingChains.ts`, `PushScheduler.ts`, `SyncClient.ts` (types), `index.ts`. Tests: `DistributedSync.test.ts`, `SyncBatchSize.test.ts`, `SyncRpc.test.ts` (schema only).

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `ChainId` | type + const `:27,32` | `string & Brand<"ChainId">`, `Brand.nominal` | Branded chain id. Not used anywhere else in src (grep): the schema field is a plain string. |
| `PersistedEventSchema` | schema `:52` | `Struct { id: EventIdSchema, tag: Trimmed non-empty, payload: Unknown, backlinks: Record<string, EventIdSchema>, occurredAt: DateTimeUtcFromString }` | One event on the wire: exactly the fields the id hashes over. |
| `PersistedEvent` | type `:64` | `typeof PersistedEventSchema.Type` | |
| `EventChainSchema` | schema `:75` | `Struct { chainId: String.check(isUUID), events: Array<PersistedEvent>, createdAt: DateTimeUtcFromString, deviceId: Trimmed non-empty }` | The wire chain. `isUUID` accepts any UUID version; the doc says UUIDv7. |
| `EventChain` | type `:86` + namespace `:127` | `typeof EventChainSchema.Type` | See namespace. |
| `ExternalBacklink` | interface `:96` | `{ eventId, backlinkKey, targetId }` | A backlink to an id not in the chain. |
| `ValidationResult` | type `:108` | `{_tag:"Valid"} \| {_tag:"Invalid", eventIndex, eventId, backlinkKey, targetId, reason}` | Result of internal validation. |
| `EventChain.getInternalIds(chain)` | fn `:131` | `-> Set<string>` | Ids of the chain's events. Used by `SyncServer.ts:212`. |
| `EventChain.getExternalBacklinks(chain)` | fn `:140` | `-> ExternalBacklink[]` | Backlinks whose target is not an internal id. `SyncServer.ts:308,332`. |
| `EventChain.validateInternal(chain)` | fn `:169` | `-> ValidationResult` | Fails on the first internal backlink whose target has not yet appeared (a self-reference fails too). `SyncServer.ts:466`. |
| `EventChain.isValid`, `size`, `isEmpty`, `getTags`, `getRoots`, `getLeaves`, `empty(chainId, deviceId, createdAt)` | fns `:200-257` | trivial | Not used anywhere in src, tests or examples. |

### Internal (non-exported) functions and state

None.

### Logic

The schemas are the only wire contract here. The module comment (`:48-50`) records that the event once carried an ancestor closure and no longer does: the receiver derives it. `validateInternal` is a single forward pass with a `seen` set; it does not detect duplicate event ids in a chain. Producers: each store's `getPendingChains` (Memory `GraphEventStoreClientMemory.ts:520-640`, chain id from the store's id generator; the others likewise). Consumers: `SyncClient`/`PushScheduler` (send), `SyncRpc`/`SyncServer` (receive and validate). The deviceId and createdAt belong to the sync layer.

### Tests

No `EventChain.test.ts`. The schema is exercised through the sync tests (`DistributedSync`, `SyncRpc`, `SyncBatchSize`). The namespace helpers `validateInternal` and `getExternalBacklinks` are covered only indirectly through `SyncServer` tests; the other helpers are untested and unused.

### Notes

- Example tag in a comment: `"TripDocumented"` (`:43`).
- `ChainId` brand is dead; `deviceId` is a required wire field (sync-specific).

---

## `LineageEventFilter.ts` (200 lines)

**Purpose.** The description of a read: an event tag, a JSON-Logic payload predicate, a lineage (ancestor ids by tag), and optional occurred-at window, ids and advisory marker. It is a plain data value; the stores compile or interpret it. Also the type-level machinery that computes which ancestor tags a filter may name.

**Entry points.** Root: `export *` (`index.ts:27`). `projector/testing.ts` and the stores import it directly.

**Imports.** Internal, type-only: `EventRegistry.ts` (`OptionalBacklink`, `SealedEventRegistry`), `GraphNode.ts` (`EventIdBrand`). External: `effect` (`Option` value; `DateTime`, `Schema` types), `json-logic-effect` (`TypedRulesLogic` type).
**Imported by.** Source: `ContextReads.ts` (`isPinned`), the four stores (`pinnedFilters`, types), `InMemoryProjector.ts`, `RelationalProjector.ts`, projector modules, `GraphEventStoreClient.ts` etc. [type], `CmdRegistry.ts`, `CommandBuilder.ts`, `DomainPrecondition.ts`, `FilterMatch.ts`, `FineGrainedContext.ts` [type]. Tests: `FilterMatch.test.ts`, `ContextReads.test.ts`, the store tests and contracts (`advisoryReadContract`, `queryWindowContract`, `idsReadContract`, ...).

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `GetLineageUnion<Events, Tag>` | type `:11` | recursive: union of `EventIdBrand<T>` for every tag reachable through backlinks | Unused anywhere else (dead). |
| `GetLineageRecord<Events, Tag>` | type `:38` | `{ readonly [T in GetLineageTags<Events,Tag>]?: ReadonlyArray<EventIdBrand<T>> }` | Type of `tracesTo`: keys are all ancestor tags reachable from `Tag` (transitively), values are ids. |
| `OccurredAtWindow` | interface `:75` | `{ from?: DateTime.Utc; to?: DateTime.Utc }` | Half-open `[from, to)` on `occurredAt`. |
| `LineageEventFilter<Reg, Tag, Payload, LineageRecord>` | interface `:80` | fields below | The filter value. |
| `AdvisoryRead` | interface `:129` | `{ reason: string }` | Marks a read as not pinned. The reason is not interpreted. |
| `isPinned(filter)` | fn `:134` | `{advisory?} -> boolean` | `advisory === undefined`. |
| `pinnedFilters(filters)` | fn `:144` | `Record<string,F> -> Option<ReadonlyArray<F>>` | `none` when the record is non-empty and every filter is advisory; otherwise `some(pinned filters)` (`some([])` for an empty record). |
| `makeLineageEventFilter(registry, tag, options?)` | fn `:152` | `-> LineageEventFilter<Reg, Tag, Payload, GetLineageRecord>` | Constructor. The `registry` argument is only for type inference (named `_registry`, unused). |
| `ExtractFilterTag<Filter>` | type `:187` | `Filter extends { eventTag: infer T extends string } ? T : never` | |
| `TagsFromFilters<Reg, Filters>` | type `:197` | `Filters extends ReadonlyArray<infer F> ? ExtractFilterTag<F> : never` | The union of tags a filter list reads; `subscribe`'s node type. |

`LineageEventFilter` fields: `_tag: "LineageEventFilter"`; `eventTag: Tag`; `payloadPredicate: TypedRulesLogic<Payload>` (default `true`); `tracesTo: LineageRecord` (default `{}`); `occurredAt?: OccurredAtWindow` (a filter, never a position, never ends a subscription; replication scopes drop it); `advisory?: AdvisoryRead`; `ids?: ReadonlyArray<string>` (absent = any id; empty = none; narrows with the other conditions).

### Internal (non-exported) functions and state

- `GetLineageTags` `:54`: the recursive tag-only twin of `GetLineageUnion`.

### Logic

`makeLineageEventFilter` copies only the options given; `occurredAt`, `advisory` and `ids` keys are absent when not passed (`:178-180`), so equality and JSON of a filter do not carry `undefined` keys. `options.ids` is typed `EventIdBrand<Tag>[]`, the interface field `string[]`. `tracesTo` is a record keyed by tag whose values are ancestor ids; every store flattens it to one conjunction (`Object.values(tracesTo).flat()`), so the grouping tag is a type-level convenience only and an ancestor listed under a wrong key still matches. Semantics of `advisory`: reads are unchanged; only `append`'s conflict check consults it, via `pinnedFilters` (Memory `:899`, SQLite `:516`, Postgres `:1251`); a context whose filters are all advisory runs no conflict check, an empty context keeps each store's own rule (differs between stores, see `FineGrainedContext` and `CommandBuilder` notes). `ids` conflicts only for ids appended after the snapshot (comment `:118-123`).

Type-level cost: `GetLineageRecord` recurses through the whole backlink graph above `Tag` at each filter creation and for the default type argument of `LineageEventFilter` (the union over all tags when `Tag` is the full union); on a registry with hundreds of tags this is the expensive instantiation of this file.

### Tests

`FilterMatch.test.ts` (semantics of the matcher, built through `makeLineageEventFilter`), `ContextReads.test.ts` (keys and advisory), and the shared store contracts (`queryWindowContract`, `idsReadContract`, `advisoryReadContract`). Not tested directly: `makeLineageEventFilter` defaults, `pinnedFilters` on its own, the type helpers.

### Notes

- Doc examples name `TerminalCreated`, `NetworkModelCreated`, `TripCreated` (`:34-35`, `:91`).
- Comments cite design-doc sections ("chained lineage filters §3e1", "§3e3").
- `GetLineageUnion` is exported and never used.

---

## `FilterMatch.ts` (97 lines)

**Purpose.** The reference, in-process semantics of a list of filters against one event: used by the memory and KV stores for reads and by all four stores for live delivery (`subscribe`). The SQL stores implement their own SQL for queries; this is what the analysis should treat as the reference rule.

**Entry points.** Root: `export *` (`index.ts:28`): `windowContains`, `matchesPayload`, `MatchableEvent`, `filterMatcher`, `FilterMatcher`.

**Imports.** Internal, type-only: `EventRegistry.ts`, `LineageEventFilter.ts`. External: `effect` (`DateTime`), `json-logic-js` (`apply`; `// eslint-disable-next-line import-x/default`).
**Imported by.** Source: Memory (`:162`, `:426`, and `matchesPayload` in `checkConflicts` `:914`), KV (`:770`, `:828`, `:868`, `:934`), SQLite (`:1918`), Postgres (`:3042`, `:3394`), `index.ts`. Tests: `FilterMatch.test.ts`, `KVGraphEventStore.test.ts`.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `windowContains(window)` | fn `:12` | `OccurredAtWindow \| undefined -> (ms: number) => boolean` | `ms >= from && ms < to`; a missing end is infinite. |
| `matchesPayload(payload, predicate)` | fn `:21` | `(unknown, unknown) -> boolean` | `true` predicate passes; else `!!jsonLogic.apply(predicate, payload)`; any exception returns `false` (swallowed). |
| `MatchableEvent` | interface `:31` | `{ id, tag, occurredAt: number (epoch ms), payload, ancestors: ReadonlyArray<string> }` | What a store must give. `ancestors` is the transitive closure (`flatIds`/`ancestorClosure`). |
| `filterMatcher(filters)` | fn `:61` | `ReadonlyArray<LineageEventFilter<Reg>> -> ((e: MatchableEvent) => boolean) & { admitsWithoutPayload(e: Omit<MatchableEvent,"payload">): boolean }` | The matcher. |
| `FilterMatcher` | type `:97` | `ReturnType<typeof filterMatcher>` | |

### Internal (non-exported) functions and state

`CompiledFilter` `:42` (`inWindow`, `ids` as `Set | undefined`, raw `predicate`). Inside `filterMatcher`: `ancestors` (`:64`), `byTag` (`:67`), `lineageOk` (`:79`), `admitsAt` (`:82`), `admitsWithoutPayload` (`:85`), `matches` (`:88`).

### Logic

The exact rule for `filterMatcher([F1..Fn])` and an event `e`:

1. `A` = every ancestor id named by **any** filter, pooled: `F1.tracesTo` values flattened, then `F2`'s, and so on. The grouping key of `tracesTo` is ignored.
2. `lineageOk(e)` = every id in `A` is in `e.ancestors` (`Array.includes`). An empty `A` is true.
3. `byTag` groups the compiled filters by `eventTag`. Only the filters whose tag equals `e.tag` take part below; a filter of another tag never admits `e`, but its ancestors are still in `A` (step 1).
4. `matches(e)` = `lineageOk(e)` AND there exists a filter `f` with `f.eventTag === e.tag`, `f.window(e.occurredAt)` (half-open `[from, to)`, epoch ms), `f.ids === undefined || f.ids.has(e.id)`, and `matchesPayload(e.payload, f.payloadPredicate)`. Window, ids and predicate are therefore evaluated per filter and never mix across filters; lineage is pooled across all filters.
5. `admitsWithoutPayload(e)` = step 4 without the payload test, so a store can skip reading the payload for events no filter could accept.
6. An empty filter list matches nothing (`byTag` is empty). `ids: []` matches nothing (test `:103-105`).

Worked example. Tag `Leaf` with backlink `root: Root`; `r1`, `r2` are `Root` event ids.
`F1 = { Leaf, tracesTo {Root:[r1]}, payload n==1 }` and `F2 = { Leaf, tracesTo {Root:[r2]}, payload n==2 }`.
`A = [r1, r2]`.
- Leaf `n=1`, ancestors `[r1]`: `lineageOk` fails (r2 missing), so false even though it fits F1 alone.
- Leaf `n=1`, ancestors `[r1, r2]`: true (F1).
- Leaf `n=3`, ancestors `[r1, r2]`: false (no predicate holds).
Add `F3 = { Other, tracesTo {Root:[r3]} }`: now every `Leaf` also needs `r3` among its ancestors.
Window case (test `:45-60`): `F1` window `[0,100)` with `n==1`, `F2` window `[100,200)` with `n==2`; `n=1` at 150 is false because no single filter accepts both the value and the time.
Consequence for callers: pooled lineage only agrees with a union of independent reads when all filters share one lineage or the list has one filter. `captureContext` runs one single-filter read per key (Memory `:470-489`), so commands never see the pooling; a multi-filter `queryStream`/`subscribe` does. Postgres's own comment (`GraphEventStoreClientPostgres.ts:3318-3321`) calls the pooled form the `pooledLineageClause` bug that `queryStream`'s multi-filter form "still has, left alone here on purpose", and its batched `captureContext` re-attributes rows with one `filterMatcher([filter])` per member, never pooled (`:3323-3325`, `:3394`). So the reference rule below is the documented behaviour of Memory, KV and Postgres `queryStream`, and the Postgres authors regard it as a defect.

Predicate engine: `json-logic-js` here; Postgres and SQLite compile predicates with `json-logic-effect` for queries. Two engines for one predicate language. `matchesPayload` swallows evaluation errors as "no match".

Limits and complexity: `lineageOk` is `O(|A| * |ancestors|)` per event; no caches; `byTag` built per call to `filterMatcher`.

### Tests

`FilterMatch.test.ts`: window half-openness; per-filter window with predicate; pooled lineage; other tags and `admitsWithoutPayload`; per-filter ids and empty ids. Not tested: the conflict-check use in Memory, the equivalence of this matcher with each store's SQL.

### Notes

- Memory's `checkConflicts` does not use `filterMatcher`: it inlines per-filter tag/ids/lineage/payload and ignores `occurredAt` (`GraphEventStoreClientMemory.ts:906-915`).
- `windowContains` is used only here and in the test.

---

## `Cursor.ts` (108 lines)

**Purpose.** Opaque resume positions for subscriptions: an issuing store encodes its own position; consumers store the token and hand it back. A foreign, old or garbage token replays from the beginning (at-least-once).

**Entry points.** Root: `CursorToken` (value and type), types `Delivered`, `SubscribeFrom`, `SubscribeOptions` (`index.ts:30`). `sequenceCursor` from `memory.ts:7`, `sqlite.ts:10`, `postgres.ts:13` (not from `kv.ts` or root). The `@internal` symbols are imported by the stores by relative path.

**Imports.** Internal, type-only: `GraphEventStoreClient.ts` (`OnUndecodable`). External: `effect` (`Option`, `Schema`).
**Imported by.** Source: Memory, SQLite, Postgres (`sequenceStart`, `seqCursorFor`), KV (`encodeCursor`, `decodeCursor`), `RelationalProjector.ts`, `projector/Runtime.ts` (`sequenceCursor`), `GraphEventStoreClient.ts` [type], `index.ts`, `memory.ts`, `sqlite.ts`, `postgres.ts`. Tests: `Cursor.test.ts`, `subscribeContract.ts`.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `CursorToken` | schema + type `:16-17` | `Schema.String.pipe(Schema.brand("CursorToken"))` | The token. Its content is a JSON string. |
| `CursorEnvelope` | schema + type `:36-37` (`@internal`) | `Union[SeqEnvelope, KVEnvelope]` | `{v:1, kind:"seq", instance?: string, seq: int>=0}` or `{v:1, kind:"kv", instance: string, heads: Record<string,int>=0>}`. |
| `encodeCursor(env)` | fn `:42` (`@internal`) | `-> CursorToken` | `Schema.encodeSync(Schema.fromJsonString(CursorEnvelope))`. Format: JSON text, fields in declared order, e.g. `{"v":1,"kind":"seq","seq":7}`. |
| `decodeCursor(token)` | fn `:46` (`@internal`) | `-> Option<CursorEnvelope>` | `none` for anything unreadable (wrong `v`, not JSON). |
| `sequenceCursor(seq)` | fn `:56` | `number -> CursorToken` | Seq token with no `instance`; "trusted, store-specific": any sequence store accepts it. Meaning: the position after `seq`. |
| `SubscribeFrom` | type `:59` | `CursorToken \| "beginning" \| "now"` | |
| `SubscribeOptions` | interface `:61` | `{ from?: SubscribeFrom (default "beginning"); until?: string (event id; the stream completes once held, need not match filters); onUndecodable?: OnUndecodable (Postgres only) }` | |
| `Delivered<N>` | interface `:79` | `{ event: N; cursor: CursorToken }` | One delivered event and the position after it. |
| `sequenceStart(from, instanceId, cutoff)` | fn `:88` (`@internal`) | `-> number` | For sequence stores: deliver events with sequence greater than the result. `undefined`/`"beginning"` -> 0; `"now"` -> `cutoff`; token -> its `seq` if `kind:"seq"` and (`instance` absent or equal to this store's), else 0. |
| `seqCursorFor(instanceId)` | fn `:105` (`@internal`) | `-> (seq) => CursorToken` | Seq token carrying the store's instance id. |

### Internal (non-exported) functions and state

`SeqEnvelope` `:19`, `KVEnvelope` `:27`, `EnvelopeJson` `:39`.

### Logic

Two token kinds exist: `seq` (Postgres, SQLite, Memory) and `kv` (a per-writer `heads` vector, for the KV store, which has no global sequence). A token of the wrong kind or instance decodes fine but resolves to "replay from 0" in `sequenceStart`; the KV store calls `decodeCursor` itself. No expiry, signature or checksum: a client could forge a `sequenceCursor`-shaped token, which is accepted by any sequence store (the instance check is skipped when `instance` is absent). Postgres-only `onUndecodable` is documented in the options.

### Tests

`Cursor.test.ts` round-trips both envelopes, garbage and wrong-version decoding to `none`, `sequenceCursor` has no instance, `sequenceStart` for every `from` kind. Subscription behaviour is in `subscribeContract.ts`.

### Notes

- The module imports `OnUndecodable` from `GraphEventStoreClient.ts` while that file imports Cursor types (type-only cycle).
- `@internal` is a comment convention only; the symbols are not hidden from the file's own exports, and the root does not re-export them.

---

## `FineGrainedContext.ts` (36 lines)

Mapped by another agent (`03-store-contract-memory-kv.md`). What the command pipeline depends on: `FineGrainedContext<Reg, F> = { streams: { [K in keyof F]: Stream<LiveEventNode<Reg, Tag>, never, never> }; atSequence: number; filters: F }` (`:11-36`). `captureContext` returns it; `append(chain, { validatedAgainst })` reads `atSequence` and `filters` (through `pinnedFilters`) for the conflict check. `atSequence` is a global sequence number, so only sequence stores (Memory, SQLite, Postgres) can produce it. The KV store's `captureContext` is `() => dieSeqUnsupported("captureContext")` (`GraphEventStoreClientKV.ts:2162`) and `append` with `validatedAgainst` dies (`:1766`). The declared stream error type is `never`; the stores' real streams carry `PersistedStorageError` (Memory uses `@ts-expect-error`). `ContextReads.ts` re-exposes the streams as `Stream<unknown>` (no error channel in the type).

What the stores do with `validatedAgainst` (from `03`, `04`, `05` and the code at `GraphEventStoreClientMemory.ts:884-931`, `GraphEventStoreClientPostgres.ts:1228-1290`):

| Store | `captureContext` | conflict check at `append` |
|---|---|---|
| Memory | head sequence; each filter's `queryStream([f], maxSeq, 0)` materialised at capture | scans nodes with `sequence > atSequence` outside the chain, **pinned filters only**, per filter: tag, `ids`, that filter's own lineage, payload; no `occurredAt` window; read outside the write transaction; **an empty filter record conflicts with nothing** |
| SQLite, Postgres | head sequence; one read per filter (batched in Postgres) | one SQL count over the pinned filters, `OR`-ed, `sequence > atSequence`, excluding the chain's own ids, inside the write transaction (Postgres after the advisory lock); **an empty filter record becomes `true`, so any event appended after the snapshot conflicts**; no window; all-advisory means no check |
| KV | dies (defect) | dies (defect) if `validatedAgainst` is passed |

Consequences for commands: `execute` always calls `captureContext` (even with no filters, `ContextReads.ts:211`) and always passes `validatedAgainst`. So (a) no command can run on the KV store; (b) a command with no `.require`, `.query` or `.queryById` filters behaves differently on Memory (never conflicts) and on Postgres/SQLite (fails with `OptimisticLockError` if any event, of any tag, lands between capture and append).

---

## `CmdRegistry.ts` (250 lines)

**Purpose.** The command registry class plus the types for preconditions and their materialised contexts. `CommandRegistry` creates precondition builders and command builders for one event registry, and stores built command definitions by name.

**Entry points.** Root: `export *` (`index.ts:1`).

**Imports.** Internal: `CommandBuilder.ts` (value `CommandBuilder`; types `CommandDefinition`, `CommandMetadata`), `DomainPrecondition.ts` (values `PreconditionBuilder`, `UserScopedPreconditionBuilder`; type `PreconditionOutcome`), `EventRegistry.ts` [type] (`EmittableTag`, `SealedEventRegistry`), `GraphEventStoreClient.ts` [type] (`EventStoreReader`), `GraphNode.ts` [type], `LineageEventFilter.ts` [type]. External: `effect` (`MutableHashMap`, `Stream` as values; `Effect`, `Schema` types). The import graph cycles with `CommandBuilder.ts` and `DomainPrecondition.ts` (types one way, values the other).
**Imported by.** Source: `CommandBuilder.ts` [type], `DomainPrecondition.ts` [type], `index.ts`. Tests: `CommandBuilder.test.ts`, `ContextReads.test.ts`, `registry-evolution.test.ts`.

### Exports

| Symbol | Kind | Signature (brief) | What it does |
|---|---|---|---|
| `PreconditionMetadata` | interface `:16` | `{ name, description, errorTypeName, defaultMessage, alsoRefusesWith?: {errorTypeName, defaultMessage}[] }` | Identity and declared errors of a precondition. |
| `PreconditionDescription<I, EReg, Filters>` | interface `:37` | `{ _tag:"Global", metadata, inputSchema, definition(input) -> Effect<{filters, validate}, never, EventStoreReader>, bindToCommand(map) }` | The reusable blueprint ("Layer 1"). `definition` may read the store only in the `resolvedFilters` case. |
| `UserScopedPreconditionDescription<I, U, EReg, Filters>` | interface `:73` | same with `_tag:"UserScoped"`, `definition(input, userData)` | Receives the acting user's data. |
| `BoundPrecondition<Payload, I, EReg, Filters>` | interface `:105` | `{ description, map: (payload) => I }` | Layer 2: a description plus the command's mapping. |
| `BoundUserScopedPrecondition<Payload, U, I, EReg, Filters>` | interface `:115` | `{ description, map: (payload, userData) => I }` | |
| `AnyBoundPrecondition<EReg>` | type `:126` | union of the two bound shapes with `unknown` parameters | Constraint on a command's requirements record. |
| `MaterializedContext<EReg, Filters>` | type `:140` | `{ [K in keyof Filters]: Stream<BasicLiveEventNode<EReg, Tag>, never, never> }` | The per-key streams a `validate` or handler sees. |
| `CombinedContext<EReg, BoundPreconditions>` | type `:152` | per precondition key, the `MaterializedContext` of its filters | `filterResults.preconditions` type. |
| `PreconditionsBinder<P>` | type `:166` | generic function type `(map, precondition) -> BoundPrecondition` | Not used anywhere (dead). |
| `CommandRegistry<EReg>` | class `:177` | below | |

`CommandRegistry` members: `commandSpecs` (`:179`) `readonly MutableHashMap<string, CommandDefinition<EReg>>`, public, mutable; `constructor(readonly eventRegistry)` (`:181`); `definePrecondition(metadata)` (`:186`) `-> new PreconditionBuilder<unknown, EReg, {}>(metadata, eventRegistry)`; `defineUserScopedPrecondition(metadata)` (`:190`) `-> new UserScopedPreconditionBuilder<unknown, unknown, EReg, {}>`; `defineCommand(name, metadata)` (`:201`) returns a plain object `{ withInput(input) -> { emits(tags) -> new CommandBuilder(eventRegistry, name, metadata, input, tags) } }`; `registerCommand(def)` (`:214`) throws `Error('Command "x" already exists.')` on a duplicate name, otherwise `MutableHashMap.set` and returns the name; `materializeStreamContext(eventStream, filters)` (`:228`) arrow property.

### Internal (non-exported) functions and state

None. State: `commandSpecs`, a mutable map that grows with each `registerCommand`; it has no removal, no lookup method (tests use `MutableHashMap.get(registry.commandSpecs, name)`), no freeze or seal, and the registry is not tied to the event registry's sealing.

### Logic

`definePrecondition` and `defineUserScopedPrecondition` only seed a builder. `defineCommand` is a two-step typed curry: `withInput(P extends Codec<unknown, unknown, EventStoreReader | never, never>)` then `emits(tags: ReadonlyArray<E>)` where `E extends EmittableTag<EReg> & keyof events` (deprecated tags rejected by the type). After `emits` everything else is on `CommandBuilder`. `registerCommand` is the only registration; `build()` does not register.

`materializeStreamContext` filters an event stream by tag per key and maps each node to `{ id, payload, backlinks }`. It does not apply payload predicates, lineage, windows or ids, and nothing calls it (grep over `src` and `examples`: only its definition). It is superseded by `readContext` in `ContextReads.ts`.

### Tests

`CommandBuilder.test.ts` registers and looks up commands through `commandSpecs`; `registry-evolution.test.ts` imports the registry. Not tested: duplicate registration, `defineUserScopedPrecondition`, `materializeStreamContext`.

### Notes

- Comments say "invariants" throughout (`:38`, `:70`, `:125`, `:150`) for what the types call preconditions. `defineCommand`'s doc says "REGISTER: Adds a command" (`:198`) though it only returns a builder. The `definePrecondition` doc (`:182-185`) describes inference of `F`, which belongs to `.filters()`.
- `PreconditionDescription.bindToCommand` (`:62`) and `PreconditionsBinder` are never used; `CommandBuilder.require` builds the bound value itself.

---

## `DomainPrecondition.ts` (182 lines)

**Purpose.** Builders for reusable preconditions (business rules): input schema, optional lineage filters (plain, resolved, or user-scoped), and a `validate` function over the materialised streams that returns `true`, `false` or a `PreconditionViolated`.

**Entry points.** Root: `PreconditionViolated` and type `PreconditionOutcome` only (`index.ts:2`). The two builder classes are reachable only through `CommandRegistry.definePrecondition` / `defineUserScopedPrecondition`.

**Imports.** Internal, type-only: `CmdRegistry.ts`, `EventRegistry.ts`, `GraphEventStoreClient.ts` (`EventStoreReader`), `LineageEventFilter.ts`. External: `effect` (`Data`, `Effect` values; `Schema` type).
**Imported by.** Source: `CmdRegistry.ts` (values), `CommandBuilder.ts` [type], `index.ts`. Tests: none directly (`ContextReads.test.ts` uses `definePrecondition`).

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `PreconditionViolated` | class `:19` | `Data.TaggedClass("PreconditionViolated")<{ subjectId?, message?, errorTypeName? }>` | A rejection that can name the entity the rule hit (surfaces as `subjectId`), override the message, and pick one of the declared errors (`errorTypeName` among `metadata` and `alsoRefusesWith`). |
| `PreconditionOutcome` | type `:27` | `boolean \| PreconditionViolated` | |
| `PreconditionBuilder<I, EReg, F>` | class `:29` | constructor `(metadata, reg, _input?, _filtersFn?)`; `input(schema)`, `filters(fn)`, `resolvedFilters(resolve, fn)`, `validate(fn)` | Global precondition builder. |
| `UserScopedPreconditionBuilder<I, U, EReg, F>` | class `:113` | constructor `(metadata, reg, _input?, _userDataSchema?, _filtersFn?)`; `input(schema)`, `userData(schema)`, `userFilters(fn)`, `validate(fn)` | User-scoped builder. |

### Internal (non-exported) functions and state

None. Both builders are immutable (each step returns a new instance) and keep the event registry in a private `reg` field that no method reads.

### Logic

Global: `.input(schema)` (required, first), then `.filters(fn)` (sync, `Effect.succeed(fn(input))`) or `.resolvedFilters(resolve, fn)` (`resolve(input)` is an Effect needing `EventStoreReader`, run before the context is captured and therefore not pinned: only for facts no later event can change), then `.validate(fn)`, which returns the `PreconditionDescription`. `validate` throws a plain `Error` if `.input()` was not called (`:98`), so the ordering is checked at runtime, not by types. With no `.filters()` the filter set defaults to `{}` (payload-only precondition). `definition(input)` returns `{ filters, validate: fn }` as an Effect. `validate` returns `Effect<PreconditionOutcome, never, never>`: it cannot fail and cannot read services; it only sees the materialised streams of its own filters.

User-scoped: same shape; `.userData(schema)` stores a schema that nothing reads (the description has no field for it and `validate()` drops it, `:123`, `:173-180`); `.userFilters(fn)` takes `(input, userData)`; `definition(input, userData)` is `Effect.succeed({ filters: fn(input, userData), validate })`, so there is no `resolvedFilters` equivalent. `validate(fn)` still receives `(input, context)` only, never the user data: the user identity can scope the filters but cannot be inspected in the rule unless copied into `input` by the command's `map(payload, userData)`.

### Tests

`ContextReads.test.ts:329` uses `definePrecondition`. Not tested: `PreconditionViolated` (subject, message, `errorTypeName`), `resolvedFilters`, the user-scoped builder, the `.input()`-missing error.

### Notes

- Doc of `PreconditionViolated` mentions "the existing route a new one would duplicate" (RouteLab).
- The user-scoped builder is the library's only connection to an authenticated identity; see the `userData` section in the `CommandBuilder.ts` Notes.

---

## `ContextReads.ts` (234 lines)

**Purpose.** Makes a command's reads cheap: filters declared under different keys that read the same events are captured once (dedupe by structural key), and each captured stream runs at most once per context with its rows replayed (memoise) up to a per-context row budget.

**Entry points.** Internal only (not in `index.ts`; not in any entry point). Used by `CommandBuilder.ts`.

**Imports.** Internal: `EventHash.ts` (`canonicalStringify`), `LineageEventFilter.ts` (`isPinned`), types `EventRegistry.ts`, `FineGrainedContext.ts`, `GraphEventStoreClient.ts` (`PersistedStorageError`), `LineageEventFilter.ts` (`AdvisoryRead`, `LineageEventFilter`, `OccurredAtWindow`). External: `effect` (`Array as Arr`, `DateTime`, `Effect`, `Option`, `Ref`, `Stream`).
**Imported by.** Source: `CommandBuilder.ts`. Tests: `ContextReads.test.ts`.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `CONTEXT_MEMO_ROW_BUDGET` | const `:38` | `100_000` | Rows one context may memoise across all its reads. |
| `contextReadKey(filter)` | fn `:74` | `ReadFilter -> string` | Structural identity of a read (see Logic). |
| `DedupedFilters<F>` | interface `:87` | `{ distinct: Record<string,F>; readOf: Record<string,string> }` | Distinct reads under the first declaring key, and each declared key's read key. |
| `dedupeContextFilters(filters)` | fn `:100` | `Record<string,F> -> DedupedFilters<F>` | Groups by `contextReadKey`. |
| `memoizeContextStream(stream, budget, eventTag)` | fn `:157` | `-> Effect<Stream<A>>` | A stream that runs once. |
| `ContextReads<Reg>` | interface `:186` | `{ context: FineGrainedContext<Reg, Record<string, LineageEventFilter<Reg>>>; streams: Record<string, Stream<unknown>>; distinctReads: number }` | Result of `readContext`. |
| `readContext(capture, filters, budget = CONTEXT_MEMO_ROW_BUDGET)` | fn `:199` | `-> Effect<ContextReads<Reg>, PersistedStorageError>` | Dedupe, capture, memoise. |

### Internal (non-exported) functions and state

`ReadFilter` interface `:41`; `byCodeUnit` `:50` (comparator); `windowEnd` `:52` (`DateTime -> epoch ms \| null`); `collectWithin(stream, budget)` `:127`.

### Logic

**Canonical key (`contextReadKey`, `:74`).** `canonicalStringify([eventTag, predicate, ancestors, [fromMs, toMs], ids])` where: predicate is `JSON.parse(JSON.stringify(payloadPredicate ?? true))` (object keys sorted by `canonicalStringify`; array order kept, so `and:[a,b]` differs from `and:[b,a]`, costing only a second read); ancestors are `Object.values(tracesTo).flatMap(...)`, deduplicated and sorted by code unit (the grouping tag does not matter); window ends as epoch ms or `null`; ids deduplicated and sorted, or `null` when absent (so absent and `[]` differ). `advisory` is not in the key.

**Dedupe (`:100`).** `Arr.groupBy` on the key; `distinct` keeps the first declaring key and, as its filter, the first **pinned** filter of the group (the first when all are advisory) so deduping never drops a conflict term; `readOf` maps every declared key to the group's first key.

**Memoise (`:157`).** `Effect.cached(tap(collectWithin(stream, budget), warn-if-none))` wrapped as a stream that replays the collected rows, or runs the original stream if the budget ran out. `collectWithin` pulls rows and reserves one budget row each through `Ref.modify`; at the first row past the budget it stops (`takeUntil(isNone)`), gives back the rows it reserved (`Ref.update`) and returns `none`; the caller logs `Effect.logWarning("A context read passed the memo budget: it is read again on every run", { eventTag })`. Concurrent first consumers share the run; the comment says an interrupted first run is not cached (an `Effect.cached` property; not verified beyond the test at `ContextReads.test.ts:186`). The budget is a `Ref<number>` per context, shared by its reads, in creation order.

**`readContext` (`:199`).** `dedupeContextFilters`; `capture({...distinct})` (the store's `captureContext`, called even for an empty record); a budget `Ref`; memoise each captured stream; build `streams` for every declared key from `readOf`; return the **un-memoised** store context as `context` (that is what goes to `append` as `validatedAgainst`, so the conflict check sees the distinct filters, including the pinned one). Errors: `PersistedStorageError` from `capture` only; the streams are typed without an error channel.

### Tests

`ContextReads.test.ts` (381 lines): key invariances and differences (order, grouping, repeats, key order, advisory, tag, predicate, ancestors, window, ids absent vs empty); dedupe groups and pinned preference; memoise runs once under concurrency and gives rows back past the budget; `readContext` over the memory store with a counting store; conflicts with equal pinned and advisory filters; and a `CommandBuilder` run with two preconditions and a `.query` reading once. Not tested: `Effect.cached` interruption, a real Postgres store.

### Notes

- Comment (`:29-37`) cites a production command `CommitDispatchPlan`, `directionInNetworkFilters`, "15-30k rows in production", "3 GB Lambda": RouteLab specifics in a general module. Section references to design notes (`§3e2`, `§5 step 3`).
- Memory bound: the comment's arithmetic (100k rows, 2-4 KB each, 200-400 MB) is the only stated sizing.

---

## `CommandBuilder.ts` (933 lines)

**Purpose.** The typed builder for commands (`withUserData`, `require`, `query`, `queryById`, `handler`/`handlerEffect`, `build`) and the definition of what `execute` does. It also declares the error taxonomy of a command run and the `PreconditionViolationError` value.

**Entry points.** Root (`index.ts:3-10`): types `CommandDefinition`, `CommandDomainError`, `CommandInfrastructureError`, `CommandHandlerDefect`, `PreconditionErrorInfo`, and the class `PreconditionViolationError`. The `CommandBuilder` class itself, `CommandMetadata`, `CommandExecutionError`, `ChainHandler`, `ChainHandlerEffect`, `HasHandler`, `NoHandler` are not re-exported by name from the root (the root has `export * from "./CmdRegistry.js"`, which does not include them); `CommandMetadata` is used in the public signature of `defineCommand`.

**Imports.** Internal: `ContextReads.ts` (`readContext`), `DraftEventChain.ts` (value `DraftEventChain`; type `ChainExecutionError`), `GraphEventStoreClient.ts` (values `EventNotFoundError`, `EventStore`, `EventStoreReader`, `makeGetByIdAndTag`; types `CommutativityViolationError`, `CycleDetected`, `DeprecatedEventEmitted`, `InvalidBacklinkTag`, `MissingCausalParent`, `OptimisticLockError`, `PersistedStorageError`, `SequenceNumber`), types from `CmdRegistry.ts`, `DomainPrecondition.ts`, `EventRegistry.ts`, `LineageEventFilter.ts`. External: `effect` (`Array as Arr`, `DateTime`, `Duration`, `Effect`, `Option`, `Result`, `Schema` imported twice as `S` and `Schema`, `Stream`).
**Imported by.** Source: `CmdRegistry.ts`, `index.ts`. Tests: none by name; `CommandBuilder.test.ts` and `ContextReads.test.ts` go through `CommandRegistry`.

### Exports

| Symbol | Kind | Signature (brief) | What it does |
|---|---|---|---|
| `CommandDomainError` | type `:57` | `PreconditionViolationError \| OptimisticLockError \| Schema.SchemaError` | Outcomes returned as `Result.fail` in the success channel. |
| `CommandInfrastructureError` | type `:66` | `PersistedStorageError \| ChainExecutionError` | Stay in the Effect error channel. |
| `CommandHandlerDefect` | type `:85` | six store/handler error classes | Converted to defects; the type is documentation only. |
| `CommandExecutionError` | type `:97` | union of all three, `@deprecated` | Not exported from the root; not used. Dead. |
| `PreconditionViolationError` | class `:102` | `S.TaggedError` `{ preconditionName, errorTypeName, description?, message?, context?, subjectId? }` | The rejection. `description` and `context` are never set by `execute`. |
| `PreconditionErrorInfo` | interface `:115` | `{ errorTypeName, defaultMessage }` | |
| `CommandDefinition<EReg, Input>` | interface `:120` | `{ name, metadata, inputSchema, emits, preconditionErrors, execute }` | A built command. |
| `HasHandler`, `NoHandler` | types `:207-208` | tag markers | Type-state of the builder. |
| `ChainHandler<...>` | type `:249` | `(input: { payload, filterResults: { preconditions, queries }, userData }, chain: DraftEventChain<EReg,{},{}>) => DraftEventChain<EReg, Defined, {}>` | Handler signature. `_Emits` is unused in the type. |
| `ChainHandlerEffect<...>` | type `:268` | same arguments `=> Effect<DraftEventChain<EReg>, never, never>` | Effectful handler. |
| `CommandBuilder<EReg, Input, Emits, UserDataSchema, Requirements, Queries, HandlerState>` | class `:279` | below | |
| `CommandMetadata` | interface `:926` | `{ version: string; summary?: string; deprecated?: { reason; supersededBy? } }` | `deprecated` is never read anywhere. |

`CommandBuilder` members (each non-handler step returns a new builder): `constructor` (`:288`) with ten positional fields (registry, name, metadata, input schema, emit tags, user-data schema (default `S.Struct({})`), requirements (default `{}`), query function, handler function, by-id function); `withUserData(schema)` `:324`; `require(key, precondition, map)` `:363` (two overloads: global `map(payload)`, user-scoped `map(payload, userData)`; the implementation signature is `any` throughout, explained at `:399-409`); `query(fn)` `:440` (merges with earlier `query` functions, later keys win); `queryById(key, getId, tag)` `:471`; `handler(fn)` `:533` (wraps in `Effect.succeed(fn(...))`); `handlerEffect(fn)` `:556`; `build()` `:583` (requires `HasHandler`).

### Internal (non-exported) functions and state

- `getPreconditionStreams(key, rule, streams)` `:149`: picks `streams["inv_<key>_<filterKey>"]` for every filter key of a rule. It is defined and then re-inlined at `:734-736` inside `execute`; the `:808-812` use passes it to build the handler's `preconditions`.
- `ResolvedPrecondition` interface `:161`.
- `resolvePreconditions(requirements, payload, userData)` `:171`: for each requirement computes `input = map(payload)` or `map(payload, userData)` by `_tag`, calls `definition(input[, userData])`, all with `Effect.forEach(..., { concurrency: "unbounded" })` so batching resolvers share a read.
- `assertNoHandlerYet(method)` `:351`: throws `Error('Command "x": <method>() must be called before handler()')` from `withUserData`, `require`, `query`, `queryById`.

### Logic

**Build order (the pipeline up to `registerCommand`).**
1. `registry.defineCommand(name, { version, summary?, deprecated? })` (`CmdRegistry.ts:201`) returns `{ withInput }`.
2. `.withInput(schema)` then `.emits(tags)` constructs the `CommandBuilder` (`CmdRegistry.ts:209`). `Input` must be a `Codec<unknown, unknown, EventStoreReader | never, never>`: the decode may use the store reader (for `eventId(tag)` look-ups).
3. Optional, any order before `.handler`: `.withUserData(schema)` (default `S.Struct({})`), `.require(key, precondition, map)`, `.query(payload => filters)`, `.queryById(key, getId, tag)`. Each rebuilds the builder with the new type parameters; calling one after `handler()` throws at run time (`:351`), although the types allow it (`HandlerState` is passed through unchanged).
4. `.handler(fn)` or `.handlerEffect(fn)`; calling `handler` twice replaces the first. `handlerEffect` can read the context streams but cannot fail or need services (`Effect<DraftEventChain, never, never>`).
5. `.build()` throws if no handler (`:586`), computes `preconditionErrors` (each requirement's metadata error plus `alsoRefusesWith`, `:605-613`) and returns the `CommandDefinition` whose `execute` is `Effect.fn("command.<name>.execute")(body, pipe)`.
6. `registry.registerCommand(def)`: stores by name (`CmdRegistry.ts:214`).

**`.emits([...])` is documentation, not a guard.** `emitTags` is stored, copied into `CommandDefinition.emits` (`:619`) and into the span attribute `command.emits` (`:628`); nothing compares it to the tags the handler's chain actually contains, at the type level or at run time. The type only restricts the list itself to emittable (non-deprecated) tags (`CmdRegistry.ts:207`); the handler can add any tag and `_Emits` is unused in `ChainHandler`. A deprecated tag is caught later by the store (`ensureEmittable` -> `DeprecatedEventEmitted`, a defect here).

**`execute(payload, userData = {})` (`:621-859`), step by step.**
1. `startTime = DateTime.now`; span attributes `command.name`, `command.version`, `command.emits`; trace logs (`:623-634`). Requires the `EventStore` service (`:636`); the type of `execute` is `Effect<Result<SequenceNumber, CommandDomainError>, CommandInfrastructureError, EventStore>` (`:135-142`). It is not the Reader/Writer split: it needs reads (`captureContext`, `getById`) and `append`. Inside, the same `store` object is provided as `EventStoreReader` for schema decoding and precondition factories (`:648`, `:652`, `:664`, `:722`). `EventStoreWriter` is never used.
2. Decode the payload with `Schema.decodeUnknownEffect(inputSchema, { concurrency: "unbounded" })` (`:645`); then decode `userData` with the user-data schema (`:650`). A failure of either is a `SchemaError` (typed). `execute` called with `undefined` userData gets `{}` (default parameter).
3. `resolvePreconditions` (`:660`): computes every precondition's input and `definition` (filters) before the context is captured (so `resolvedFilters` reads are not pinned).
4. All filters in one record (`:678`): `queryFilters(payload)` keys as declared by `.query`, plus every precondition filter under `inv_<requirementKey>_<filterKey>`. No collision check: a `.query` key starting `inv_` could shadow.
5. `readContext(filters => store.captureContext(filters), allFilters)` (`:700`): dedupe and memoise (see `ContextReads.ts`), giving `context` (for `append`), per-key `streams`, `distinctReads`. Span attributes `command.context_sequence`, `command.distinct_reads`. On KV this dies.
6. `.queryById` entries (`:712-723`): sequentially (`Effect.forEach` without concurrency) `makeGetByIdAndTag(registry)(id, tag)` through `store.getById`; `EventTagMismatchError` is mapped to `EventNotFoundError`; each result becomes a one-element stream. These reads are not in the captured context and not checked at append (an event is immutable, so a late arrival cannot change the answer); they are not visible to preconditions (comment `:467-469`).
7. Validate preconditions (`:730-778`): `Effect.forEach(requirements, ..., { concurrency: "unbounded" })`: fail-fast, not collect-all; when several fail, the first to fail interrupts the rest and only that one is reported (which one depends on timing). For each: build the precondition's own stream record from `inv_<key>_<f>` keys, call `rule.validate(input, precStreams)`. If the outcome is not `true`: a `PreconditionViolated` may name `errorTypeName`, which must be the metadata's own or one of `alsoRefusesWith` (else `Effect.die(Error("Precondition ... refused with X, which it does not declare."))`, `:755-757`); the error is `PreconditionViolationError { preconditionName: <require key>, errorTypeName, message: named.message ?? refusal.defaultMessage, subjectId? }` (`:764-771`). `metadata.name`/`description` are not copied into it.
8. Handler context (`:785-814`): `queries` = `{ ...streams, ...queryByIdStreams }` (so it also contains the `inv_*` keys, and a by-id key overrides a `.query` key of the same name silently); `preconditions` = per requirement, the stream record of its filter keys. Two casts (`as unknown as MaterializedContext`, `as CombinedContext`) with TS-limitation comments (`:786-807`).
9. `chainHandlerFn({ payload, filterResults, userData }, DraftEventChain.create(registry))` (`:820`). A synchronous throw in the handler (including `addWithRef` payload decode failures and duplicate names) is a defect.
10. `store.append(eventChain, { validatedAgainst: combinedCausalContext })` (`:840`). `occurredAt` is whatever the handler's nodes carry, else the store's `now`. Span attributes `command.chain_nodes`, `command.events_appended`, `command.duration_ms`, `command.success`.
11. Returns `Result.succeed(lastSequenceNumber)` (`:858`): only the last sequence number. The created ids (`ids`, `namedIds`) are not returned; the caller cannot learn the new entity's id from the result (on KV `lastSequenceNumber` would be 0 anyway).

**Retries.** None. `execute` never retries `OptimisticLockError`; it returns it as a domain failure (`Result.fail`), so the caller (the client, per the comment "HTTP 409") must re-run the whole command, including the reads.

**Error classification (`:860-920`).** The pipe applied after the body: `catchTag("PreconditionViolationError")` -> `Result.fail` with span attributes `command.outcome = "precondition_rejected"` and details; `catchTag("OptimisticLockError")` -> `Result.fail` (`optimistic_lock`); `catchTag("SchemaError")` -> `Result.fail` (`parse_error`) (note: also for a bad `userData`, which comes from the server's own auth layer, so a server bug shows as a client 400); `catchTags` for `CycleDetected`, `MissingCausalParent`, `InvalidBacklinkTag`, `CommutativityViolationError`, `EventNotFoundError`, `DeprecatedEventEmitted` -> `Effect.die` (so a client-supplied id that does not exist becomes a defect, unless the input schema's `eventId()` already refused it); everything left (`PersistedStorageError`, `ChainExecutionError`) stays as a typed failure; `tapError` annotates `command.error`, `command.error_type` and logs `Effect.logError("Command execution failed", ...)`. Domain failures are therefore not logged at error level and leave the span unset. The `CommandExecutionError` type that unions all three is `@deprecated` and unused.

**userData and auth.** `userData` is a second argument of `execute`, opaque to the library: the caller (RouteLab: the gql-api layer, from the session) supplies it, `UserDataSchema` decodes it, and the handler and user-scoped preconditions receive it. The library performs no authentication or authorisation and cannot tell whether the caller forged it; `.withUserData` is how a command declares "needs an acting identity" (doc `:322-323`: "typically extracted from authentication tokens on the server side"). Handler docs show `backlinks: { createdBy: userData.id }`, i.e. an actor-account event id, but nothing in the library requires or checks that backlink. A user-scoped precondition (`defineUserScopedPrecondition`, `.userData`, `.userFilters`) can scope its filters by `userData` and can only see it in `validate` if the command copies it into `input`.

### Tests

- `CommandBuilder.test.ts` (189 lines): no userData schema (default `{}`), explicit userData schema and typed handler, invalid userData returns a `Result` failure with `_tag "SchemaError"` in the success channel, default userData. Memory store.
- `ContextReads.test.ts:346-381`: a command with two preconditions and a `.query` over one filter captures once and runs once (`handlerEffect`).
- Not tested anywhere: a precondition rejection through `execute` (only the example shows it), `PreconditionViolated` subject/override/undeclared error defect, `alsoRefusesWith`, `OptimisticLockError` as a `Result`, the defect conversions, `.queryById`, `resolvedFilters`, user-scoped preconditions, `.emits` mismatch, `build()` without a handler, post-handler builder calls, retry behaviour, `CommandMetadata.deprecated`, the span attributes.

### Notes

- Stale doc comments: they describe `Either.Left/Right` (`:49-52`, `:128`; the code uses `Result`), `chain.add("evt", ...).build()` with a name argument and a `.build()` on the chain (`:219-246`, `:515-531`; `DraftEventChain.add` takes no name and has no `build`), "EventChainBuilder" (`:211`, `:511`).
- Comments with RouteLab specifics: the `2026-11-08` incident and "the Observer" (`:75-79`), "the accounts of auth ids, commands.ts" (`:643-644`).
- Two imports of the same module namespace: `Schema as S` and `Schema` (`:8-9`); `Stream` imported on a separate line (`:12`).
- Casts: `as unknown as UserDataSchema` for the default (`:294`), `as unknown as` on `queryFilters` (`:501`), two in `execute` (`:799`, `:813`), `e as CommandDomainError` x3, `inputSchema as S.Codec<...>`, `any` implementation of `require`; each has a TS-limitation comment except the small `as CommandDomainError` ones.
- `Effect.fn(name)(body, pipe)` creates the span `command.<name>.execute`; the `startTime` is the effect clock, so tests with a test clock get zero durations.
- `queryById` result streams are typed as `LineageEventFilter` queries (`MaterializedContext` gives `BasicLiveEventNode`) while the runtime value is the full `LiveEventNodeSingle`.

---

## `examples/library-loans.ts` (165 lines)

**Where it uses these APIs.** `DraftEventChain.create(...).addWithRef(...)` x3 and `store.append(seed)` (`:112-129`); `makeLineageEventFilter(registry, "BookLoaned", { tracesTo })` (`:63-66`, `:152-154`); `CommandRegistry`, `.definePrecondition(...).input(...).filters(...).validate(...)` (`:61-85`); `.defineCommand(...).withInput(...).emits(...).require(...).handler(...).build()` (`:87-99`); `registerCommand` (`:101`); `loanBookCmd.execute(payload, undefined)` provided with the `EventStore` service (`:132-141`); checks `_tag === "Failure"` on the returned `Result` (`:146`); `store.queryStream([filter])` (`:155`).
Not used: `add`, `compose`, `provide`, `concat*`, `occurredAt`, `advisory`/`ids`/window, `.query`, `.queryById`, `withUserData`, `defineUserScopedPrecondition`, cursors/subscribe.

**Where it differs from the code or from good practice.**
- The handler uses `payload.book as any` and `payload.member as any` (`:96`) because the input schema is `S.String` while backlinks need `EventIdBrand<...>`. The README's version of the same handler (below) has no cast and would not compile as written.
- The precondition counts every `BookLoaned` ever made for the book (`:77-79`); the file says a real version would also look for returns.
- It imports from `../src/...js`, not the package name; the README imports from `"graph-eventstore"`.
- `execute(..., undefined)` relies on the `_userData = {}` default (`CommandBuilder.ts:622`).

## `README.md` (305 lines)

**Where it uses these APIs.** `DraftEventChain` build and append (`:100-134`), `makeLineageEventFilter` (`:136-153`), `CommandRegistry`/`definePrecondition`/`defineCommand` (`:178-240`), dedupe/memoise (`:221-224`), `Result` outcome (`:232-235`), content-addressed convergence (`:236-240`).

**Where the README disagrees with the code.**
1. Handler snippet `backlinks: { book: payload.book, member: payload.member }` (`:215`): `payload.book` is a `string`; `addWithRef` needs `EventIdBrand<"BookAdded">`, a `NodeRef` or an `InputSlot`. The example needs `as any`.
2. `openLoansForBook` is used (`:198`) but not defined in the README (it is in the example, `:63`).
3. `const loans = yield * store.queryStream([filter]).pipe(...)` (`:146`): a formatter turned `yield*` into `yield *`, and the snippet is outside a generator; as written it is a multiplication.
4. "Swapping stores is a layer swap — ... commands, chains, queries is store-agnostic" (`:168-170`): false for commands on the KV store, whose `captureContext` and `append({validatedAgainst})` die; and a command with no filters conflicts differently on Memory and on SQLite/Postgres (see `FineGrainedContext` above). The KV row of the stores table says it is for offline clients; commands (`execute`) are not usable there.
5. "the DAG itself guarantees the parent exists" (`:45-46`, `:227-228`): the Memory store does not check missing external parents at append (see `03-store-contract-memory-kv.md` conformance table).
6. "`yield* cmd.execute(...)` resolves successfully either way" (`:233-235`): only for the three domain errors; infrastructure errors (`PersistedStorageError`, `ChainExecutionError`) still fail the Effect and handler bugs are defects.
7. The README says "invariants" (`:50`, `:180-183`, `:221-229`) and also "preconditions"; the API is `definePrecondition`, `PreconditionBuilder`, `require`. The prose "Invariants only ever see the command's payload plus whatever their filters pull" matches `DomainPrecondition.ts`.
8. "Not exported for standalone use yet: ... `DisplayAlias`, projector builder (`./projector`)" (`:265-274`) while `tsup.config.ts` ships `projector.ts`, `display-alias.ts` as entry points; consistent only if "not documented" is meant.
9. A command result carries only `lastSequenceNumber` (`CommandBuilder.ts:858`), which the README never states; the README's own `LoanBook` flow gives no way to read the new loan id.
10. "`LineageEventFilter` also supports JSON-Logic payload predicates, compiled to SQL where the backing store supports it" (`:151-153`): true for Postgres and SQLite; Memory and KV evaluate with `json-logic-js` in process (`FilterMatch.ts:4`).
