# Definitions: registry, ids, nodes, evolution

The registry (`EventRegistry.ts`) is an immutable, copy-on-write builder that holds event definitions (tag, payload schema, backlinks, commutativity rules, migrations, deprecation); almost all of its work is at the type level, and `seal()` is a runtime no-op.
Ids are the multibase-base32 SHA-256 multihash of a canonical JSON form of `(tag, payload, occurredAt in whole ms, backlinks)` (`EventHash.ts`); nodes (`GraphNode.ts`, `LiveEventNodeBuilder.ts`) are the read shapes: a live node with `immediateBacklinkIds` plus lazy Proxy "ghost" nodes that fetch through `EventStoreReader`.
Evolution is read-time only: `revisePayload` builds a union read schema with an upcast, `addBacklink` derives missing backlinks from the causal past (`BacklinkMigration.ts`), `addRules`/`commutes` feed `Commutativity.ts` which stores call at append; `TransientError.ts` (Postgres retry classification), `Uuid7.ts` (chain and instance ids only) and `DisplayAlias.ts` (short display handles) are small utilities.

Source folder: `/home/hfahmi/work/oss/graph-eventstore/packages/graph-eventstore/src/`. Entry points: `index.ts` (package root), `memory.ts`, `sqlite.ts`, `postgres.ts`, `kv.ts`, `display-alias.ts`, `projector.ts`, `projector/testing.ts`. None of the files below is re-exported by `memory.ts`, `sqlite.ts`, `postgres.ts`, `kv.ts`, `projector.ts`; `projector/testing.ts` only imports the `SealedEventRegistry` type.

---

## `EventRegistry.ts` (1426 lines)

**Purpose.** Defines `EventRegistry`, the object every other module takes as its schema of the world, and a large set of type helpers over it. A registry is built by chaining `add`, `revisePayload`, `addBacklink`, `addRules`, `deprecate` calls, each of which returns a NEW `EventRegistry` instance with a new, wider type. The file also holds the optional-backlink marker, the commutativity path builder (a Proxy), the deprecation helpers and `tagsReaching`. Almost everything is type-level machinery; the runtime part is a plain record of definitions plus an `effect/Graph` of tags.

**Entry points.** `index.ts` only, through `export * from "./EventRegistry.js"` (index.ts:11): every exported symbol below is public from the package root. Not exported by `memory.ts`, `sqlite.ts`, `postgres.ts`, `kv.ts`, `display-alias.ts`. `projector/testing.ts:8` imports the `SealedEventRegistry` type from it.

**Imports.** Internal: `EventHash.ts` (`EventIdString`, value), `GraphEventStoreClient.ts` (`DeprecatedEventEmitted`, `EventStoreReader`, values), `BacklinkMigration.ts` (type: `BacklinkMigrationSpec`, `ClosureNodeSingle`), `GraphNode.ts` (type: `DistributedEventIdBrand`, `EventIdBrand`, `LiveEventNodeSingle`). External: `effect` (`Effect`, `Graph`, `Option`, `SchemaGetter`, `SchemaIssue`, `Predicate`, `Schema as S`) and `effect/Schema` (imported a second time as `Schema`, used for types and `Schema.Trimmed`).
**Imported by.** Source: `BacklinkMigration.ts`, `Commutativity.ts`, `EventDeletion.ts`, `GraphNode.ts`, `LiveEventNodeBuilder.ts`, `LocalOnly.ts` (values); `CmdRegistry.ts`, `CommandBuilder.ts`, `ContextReads.ts`, `DomainPrecondition.ts`, `DraftEventChain.ts`, `FilterMatch.ts`, `FineGrainedContext.ts`, `GraphEventStoreClient.ts`, `InMemoryProjector.ts`, `LineageEventFilter.ts`, `PushScheduler.ts`, `RelationalProjector.ts`, `ReplicationStream.ts`, `SyncServer.ts`, `projector/Builder.ts`, `projector/CatchUp.ts`, `projector/Lookup.ts`, `projector/Runtime.ts`, `projector/testing.ts` (types); the four `GraphEventStoreClient{KV,Memory,Postgres,Sqlite}.ts` stores; `index.ts`. Tests: about 45 files under `src/test/` (every store test, `commutativity.test.ts`, `registry-evolution.test.ts`, `revise-payload.test.ts`, `golden-hashes.test.ts`, the contract files).

### Exports

Registry class and sealing:

| Symbol | Kind | What it is |
|---|---|---|
| `EventRegistry<Groups, RegisteredEvents>` | class | Immutable builder. Public constructor `(groups = {}, events = {}, schemaGraph = Graph.directed())`. Members below. |
| `SealedEventRegistry<Groups, RegisteredEvents>` | type | `Pick<EventRegistry<…>, "groups" \| "events" \| "schemaGraph" \| "eventId" \| "liveEventNode">`. The constraint every consumer uses. |
| `SchemaNoContext` | type | `Schema.Codec<any, any, never, never>`; payload schemas must need no services. |
| `EventTagSchema` | const | `Schema.Trimmed.check(Schema.isNonEmpty())`. Used by the Postgres and Sqlite stores to validate tags (grep). |

`EventRegistry` members:

| Member | Signature in brief | Runtime effect |
|---|---|---|
| `groups`, `events`, `schemaGraph` | `readonly` constructor properties | The three runtime data structures (see Logic). |
| `defineGroups(groups)` | `<const G>(G) => EventRegistry<G, {}>` | Returns `new EventRegistry(groups, {})`: events and graph start empty. |
| `add(tag, options)` | `options: { group?, description?, payload: Struct, backlinks: record \| (opt) => record, commutes? }` | Registers a new event (see Logic). |
| `revisePayload(tag, { payload, upcast })` | | Replaces `payload` with a union read schema, keeps `currentPayload` as the new struct. |
| `addBacklink(tag, { key, target, required?, migrate })` | | Adds a backlink key to an existing tag, with a read-time migration. |
| `addRules(tag, commutes)` | | Appends commutativity rules to an existing tag. |
| `deprecate(tag, { reason, supersededBy? })` | | Sets `definition.deprecation`. |
| `seal()` | `() => SealedEventRegistry` | `return this`. Type-level only. |
| `eventId(tag)` | returns a Schema, requires `EventStoreReader` | Store-validated event-id schema. |
| `liveEventNode(tag)` | returns a Schema, requires `EventStoreReader` | Id string to full node schema. |
| `findNodeIndexByTag(tag)` | private | Linear scan of the schema graph. |

Optional backlinks and target helpers:

| Symbol | Kind | What it does |
|---|---|---|
| `OptionalBacklink<T>` | type | `{ [OptionalBacklinkBrand]: true; target: T \| ReadonlyArray<T> }`. The runtime marker for an optional backlink. The brand key is `Symbol.for("graph-eventstore/OptionalBacklinkBrand")` (line 56), so two copies of the package agree on it. |
| `UnwrapBacklinkTarget<T>` | type | `T extends OptionalBacklink<infer Tag> ? Tag : T`. Not distributive over arrays. |
| `BacklinkTargetTags<Target>` | type | Array member tags, or the string itself. |
| `RequiredBacklinkKeys<B>`, `OptionalBacklinkKeys<B>` | types | Mapped type + index access that picks keys whose value is / is not `OptionalBacklink<string>`. |
| `isOptionalBacklink(value)` | fn | Runtime guard: object with the brand symbol set to `true`. |
| `backlinkTargets(definition)` | fn | Unwraps optional; returns the tag array (array target as is, string as `[string]`, anything else `[]`). |
| `isUnionBacklink(definition)` | fn | True when the (unwrapped) target is an array. Used by `Commutativity.ts`. |
| `ghostTagOf(definition)` | fn | `backlinkTargets(def).join(" \| ")`: the string tag a ghost carries. `makeGhost` splits it on `" \| "` again. |
| `backlinkTagMismatch(registry, tag, key, actualTag)` | fn | Declared tags of `registry.events[tag].backlinks[key]` when `actualTag` is not among them; `undefined` when nothing is declared or it matches. Used by the four stores and `enforceBacklinkTags`. |

Payload typing:

| Symbol | Kind | What it computes |
|---|---|---|
| `WritePayloadSchema<Def>` | type | `Def["currentPayload"]` when present, else `Def["payload"]`, else `never`. |
| `WritePayloadEncoded<Def>` | type | `Schema.Codec.Encoded<WritePayloadSchema<Def>>`: the encoded payload a writer must supply. Needed because after `revisePayload` the `payload` field is a read schema typed `Codec<Type, unknown>` whose Encoded side is `unknown` (accepts anything), so write-side typing must use `currentPayload`. Used by `DraftEventChain.ts` and `GraphEventStoreClient.ts`. |

Type-level graph helpers (all exported, all unused outside this file, see Notes):

| Symbol | What it computes | Depth limit |
|---|---|---|
| `GetFlattenedTransitive<Events, Tag>` | Object type: this tag's REQUIRED backlink keys mapped to `EventIdBrand<Target>`, intersected (via `UnionToIntersection`) with the same for each required parent, recursively. Array targets give `EventIdBrand<member union>`. Wrapped in `Pretty`. | Recursive, no explicit limit; terminates because the registry is a DAG. |
| `GetFlattenedTransitiveAsTuple<Events, Tag, Flattened>` | `ObjectValuesToTuple<Flattened>`: the value union as an array (`T[keyof T][]`); not a real tuple despite the name. | Inherits. |
| `CausalNode<IdType, ParentTree>` | `{ id: EventIdBrand<IdType>; backlinks: ParentTree }`. | none |
| `GetNestedTransitive<Events, Tag>` | Nested tree of `CausalNode`s over ALL backlink keys (optional ones too, not unwrapped: an `OptionalBacklink` value is not `readonly string[]` so falls to `& string`, giving `never`-ish targets; not verified). | Recursive, no explicit limit. |
| `RegistryEventUnion<Reg, Tag>` | Union over every tag `K` of `{ tag: K, payload: Type<read schema>, backlinks: {key: EventIdBrand} }`. | none. Bug: the inner `backlinks` map indexes `Reg["events"][Tag]` where `Tag` is the type parameter default (all tags), not the outer `K`; see Notes. |

Groups and history grade:

| Symbol | Kind | What it is |
|---|---|---|
| `HistoryGrade` | type | `"CHRONICLE" \| "VERSIONED" \| "CHANGELOG"`. Documented as how fine a group's event vocabulary must be. Never read by any code (grep). |
| `GroupMetadata` | type | `{ label, description, grade?: HistoryGrade }`. Stored by `defineGroups`; only `group` names are copied onto definitions. |

Commutativity types and path builder:

| Symbol | Kind | What it is |
|---|---|---|
| `PathStep` | type | `string \| { key; narrow }`. |
| `CommutativityRule` | type | `{ pathA, pathB }` (explicit) or `{ convergesTo, via: [string, string] }` (shorthand). Semantics in `Commutativity.ts`. |
| `PathTerminal<ResolvedTag>`, `AnyPathTerminal` | types | A path value with a phantom, invariant `ResolvedTag` (via `(tag: T) => T`); `AnyPathTerminal` erases it and carries `__steps`. |
| `PathBuilder<Events, Tag, Depth>` | type | Recursive: one readonly property per backlink key of `Tag`; each is a `PathBuilder` of the target, or a `UnionStep` for array or optional-union targets; every level is also a `PathTerminal<Tag>`. **Depth limit 10**: at `Depth extends 10` it collapses to `PathTerminal<Tag>` (no further keys). `Increment<N> = [1,…,10,10][N]`. |
| `TypedCommutativityRule<T>`, `AnyTypedCommutativityRule` | types | `{ pathA, pathB }` of terminals. |
| `RuleFn` | type | `<T extends string>(pathA: PathTerminal<T>, pathB: PathTerminal<NoInfer<T>>) => TypedCommutativityRule<T>`; forces both paths to the same resolved tag. |
| `CommutesOption<Events, Tag>` | type | `ReadonlyArray<CommutativityRule>` or `(path, rule) => ReadonlyArray<AnyTypedCommutativityRule \| CommutativityRule>`. |
| `createPathBuilder()` | fn | Returns a Proxy-based builder (runtime). |
| `extractPathSteps(terminal)` | fn | `terminal.__steps ?? []`. |

Deprecation and reachability:

| Symbol | Kind | What it does |
|---|---|---|
| `DeprecationInfo<SupersededBy>` | interface | `{ reason; supersededBy: ReadonlyArray<SupersededBy> }`. |
| `EmittableTag<Reg>` | type | Every registered tag whose definition does not have a `deprecation` key. |
| `deprecationOf(registry, tag)` | fn | `Option<DeprecationInfo>` from `registry.events[tag]?.deprecation`. No other use in `src` (grep). |
| `ensureEmittable(registry, tags)` | fn | `Effect<void, DeprecatedEventEmitted>`: `Effect.forEach` over tags, fails on the first deprecated tag. Called by all four stores' `append`. |
| `tagsReaching(registry, anchor)` | fn | Every tag with a backlink path down to `anchor` (the anchor itself excluded unless a cycle). Used only in `test/PushScheduler.test.ts`, not by `PushScheduler.ts`. |

### Internal (non-exported) functions and state

- `Pretty<T>` (48): flattening helper `{ [K in keyof T]: T[K] } & {}`.
- `mkOptional(target)` (69): builds an `OptionalBacklink`; passed to `.add`'s callback form as `opt`, and used by `addBacklink` for `required !== true`.
- `UnionToIntersection`, `ObjectValuesToTuple`, `Increment`, `IsUnion`, `PathEvents`, `UnionStep`, `OptFn` (types): helpers.
- `PathTerminalSymbol`, `PathTerminalTag` (353): `declare const` unique symbols, type-only phantoms.
- `makeRule` (483): runtime `RuleFn`, `(pathA, pathB) => ({ pathA, pathB })`.
- `resolveCommutes(raw)` (489): see Logic.
- `PATH_BUILDER_BRAND = Symbol.for("PathBuilder")` (520) and `_createPathBuilderProxy(steps)` (531): the Proxy.
- `withEntry<T, R>(record, key, value)` (591): `{ ...record, [key]: value } as any`. The one cast that lets every mutator return its declared type (comment at 570 to 590 explains the TS2322 computed-key widening).
- `findNodeIndexByTag` (1120): `Graph.findNode(schemaGraph, v => v === tag)`.

### Logic

**Runtime data structures.** `EventRegistry` holds three fields. `groups` is the object passed to `defineGroups`. `events` is a plain object `tag -> definition`; every mutator creates a NEW object with `{ ...record, [tag]: definition }` (`withEntry`), so building N events costs O(N^2) copying and old registry instances stay valid and unchanged. `schemaGraph` is an `effect/Graph` directed graph whose node value is the tag string and whose edge value is the backlink key; edges point child to parent. A definition object at runtime holds: `tag`, `group` (may be `undefined`), `description` (may be `undefined`), `payload` (the read schema), `currentPayload` (the write struct), `backlinks` (record key to tag string, tag array, or `OptionalBacklink`), `commutes` (array, possibly empty), and after the evolution calls `backlinkMigrations` and `deprecation`. `schemaGraph` is never read outside this file (grep for `schemaGraph` across `src` and `examples` finds only EventRegistry.ts): it is built on every `add` and `addBacklink` but nothing queries it at runtime.

**`add`.**
1. Resolves backlinks: if the option is a function, calls it with `mkOptional` (so `opt("Tag")` gives an optional single-tag backlink); else uses the record.
2. Opens a `Graph.beginMutation`, adds a node for the tag, and for each backlink key and each target tag from `backlinkTargets` adds an edge if the target node already exists (`findNodeIndexByTag`, linear). A target not yet registered is silently skipped at runtime; the type level (`Links` constrained to `keyof RegisteredEvents`) is what prevents it.
3. Calls `resolveCommutes(options.commutes)`.
4. Returns `new EventRegistry(groups, events + definition, endMutation graph)`. `payload` and `currentPayload` are both `options.payload`.
There is no duplicate-tag check: a second `add` with the same tag overwrites the definition and adds a second graph node. `group` is not validated against `groups` at runtime (only the type `GroupName extends keyof Groups & string`). The `backlinks` option type is `(Links & Record<string, string | readonly string[]>) | ((opt) => Links)`; the comment at 657 to 661 says intersecting with the tag union itself crossed two tag unions (n^2 members) and hit TS2590 at 317 tags on 2026-11-29. The `commutes` option's type builds `RegisteredEvents & { [K in Tag]: {...} }` so a path builder can follow the new event's own backlinks; it is instantiated on every `add` call.

**`resolveCommutes` and the path builder.** `undefined` gives `[]`. An array is stored as is (cast, not validated). A function is called with `(createPathBuilder(), makeRule)` immediately at registration time. The builder is a Proxy (531 to 561) over a target carrying `__steps` and the brand. `get`: the brand and `__steps` return their values; any other symbol returns `undefined`; `"narrow"` returns a function that pops the last step (a string key) and re-pushes it as `{ key, narrow: tag }`, returning a new proxy (if the last step is already an object, the same steps are reused); every other property name returns a new proxy with the name appended. So a backlink key named `narrow` or `__steps` is unreachable through the builder. `has` answers true only for the brand and `__steps`. After calling the function, each rule is mapped: a rule with `convergesTo` passes through; a rule whose `pathA` has the brand (`PATH_BUILDER_BRAND in rule.pathA`, answered by the `has` trap) is converted to `{ pathA: steps, pathB: steps }` via `extractPathSteps`; otherwise it is a raw rule and passes through. Type-level checking: `PathBuilder` only exposes keys of the current tag's backlinks; a union (array) backlink is a `UnionStep` which has `narrow(tag)` and is also a terminal; `RuleFn` makes both paths resolve to one tag type.

**`revisePayload`.** Type level: the tag's definition becomes `Omit<old, "payload" | "currentPayload"> & { payload: Codec<Type<New>, unknown>; currentPayload: New }` (an `Omit` per revision nests the type one level). Runtime:
1. `previous` = the current read schema; `priorFields` = `currentPayload?.fields ?? {}`.
2. `addedKeys` = keys of the new struct not in `priorFields`.
3. `upcastMember` = `S.Unknown.pipe(S.decodeTo(S.toType(new payload), {decode, encode}))`. `decode` fails with `InvalidValue` ("not a previous payload shape: has a key added by the revision (...)") when the raw input has any added key; otherwise decodes the input with `previous` (`S.decodeUnknownEffect(previous)`, issue forwarded via `mapError(e => e.issue)`) and calls `options.upcast(old)`. A throwing `upcast` is a defect (not caught). `encode` always fails with `SchemaIssue.Forbidden("previous payload shapes are read-only")`.
4. The new read schema is `S.Union([options.payload, upcastMember])`. First member matches first, so current-shape payloads decode and encode unchanged. Revising twice chains because `previous` is the first revision's union.
5. The new definition is `{ ...old, payload: readSchema, currentPayload: options.payload }`; the schema graph is shared unchanged.
A revision that adds only optional keys never upcasts (old rows match member one). A revision with no added key has no guard: anything member one rejects is tried against the previous shape. Which stores decode with `definition.payload`: Postgres, Memory, KV (per the doc comment at 745 to 752); Sqlite does not decode, so mobile readers must decode themselves. Hashing must use the stored bytes (`encodedPayload`), because a decoded old row re-encodes to the new shape and would not re-hash to its id.

**`addBacklink`.** Computes `targets = backlinkTargets(options.target)`; new backlinks record is old plus `[key]: required === true ? target : mkOptional(target)` (a second `addBacklink` with the same key overwrites it). Adds graph edges (when both nodes exist). Appends a `BacklinkMigrationSpec { key, targets, required: required === true, migrate }` to `definition.backlinkMigrations` (order of registration matters). Type level: `RegisteredEvents & { [K in Tag]: { backlinks: { [Key]: Target | OptionalBacklink<...> } } }` (plain intersection; the comment at 946 explains `Omit` would nest deeper). The `migrate` callback's type: `(event: ClosureNodeSingle<RegisteredEvents, Tag>) => Effect<Req extends true ? Id : Option<Id>, unknown, never>`; the `never` requirement means it cannot read the store. Nothing at registration checks that `target` is a registered tag beyond types, nor that the new key does not create a cycle (a later tag can be targeted, even the tag itself; `tagsReaching` has a `seen` guard for that case, nothing else does).

**`addRules`.** Resolves the commutes option and appends to `definition.commutes`. Registry type unchanged. Needed for rules over keys `addBacklink` added, which `add`'s builder cannot see. Rules are checked only when appending, never against stored events.

**`deprecate`.** Sets `definition.deprecation = { reason, supersededBy: options.supersededBy ?? [] }` (overwrites a previous one). Type level: intersection adds `readonly deprecation: DeprecationInfo<SupersededBy>`, which makes the tag drop out of `EmittableTag`. Runtime enforcement is `ensureEmittable` in each store's `append`; `insertReplicatedEvent` is documented as still accepting deprecated tags.

**`seal()`.** Returns `this`. At runtime it does nothing: no freeze, no copy; the "sealed" object still has `add` etc. The effect is the narrowed return type, `Pick<…, "groups" | "events" | "schemaGraph" | "eventId" | "liveEventNode">`. `EventRegistry` structurally satisfies `SealedEventRegistry`, so sealed and unsealed registries are both accepted everywhere; consumers constrain on `SealedEventRegistry`.

**`eventId(tag)`.** Returns `EventIdString` (pattern `^b[a-z2-7]+$`, no length check) piped through `S.brand(tag)` (cast `tag as never`, because v4 wants a single literal brand key), then `S.decode({ encode: passthrough, decode: SchemaGetter.checkEffect(id => ...) })` and an annotation (`message: "Referenced <tag> ID does not exist in the Event Store"`, identifier `ExistsInStore(<tag>)`). The check effect does `yield* EventStoreReader` (the Context service tag of the reader half of the store, `GraphEventStoreClient.ts:1091`) and calls `store.getById(id)`. Because `getById` is typed to fail with `EventNotFoundError | PersistedStorageError` rather than return `undefined`, the `eventNode !== undefined` test can never be false; a missing id raises `EventNotFoundError`, a wrong tag gives `false`. The whole check is wrapped in `Effect.withSpan("CommandRegistry.validateEventId", { "event.tag", "event.id", "domain.entity" })` and then `Effect.catchCause`: on ANY cause (not found, storage error, defect) it logs `Effect.logError("EventId validation infrastructure failure", cause)` and returns `false`. Consequences: a missing id is logged at error level as an infrastructure failure; a store outage and "does not exist" give the same validation message; defects are swallowed into `false`. The schema's decoding requirement is `EventStoreReader`; `CommandBuilder.ts:640` notes input schemas may need the reader for this reason. It loads the whole node (payload decoded) just to test existence. A TODO at 1124 asks for an `eventIdBrand(tag)` variant without the store lookup.

**`liveEventNode(tag)`.** `EventIdString.pipe(S.decodeTo(node, { decode, encode }), S.annotate(...))` where `node = S.declare(guard that always returns true)` is only a type carrier (its guard never runs). `decode`: `transformEffect` that reads `EventStoreReader`, calls `getById`, checks `undefined` (unreachable, as above) and `eventNode.tag !== tag` (fails with `SchemaIssue.InvalidValue`), returns the node cast to `LiveEventNodeSingle<EventRegistry, Tag>`. Span `EventRegistry.fetchLiveEventNode`. `catchCause` wraps everything: logs `logError("LiveEventNode fetch infrastructure failure")` and fails `InvalidValue("Failed to fetch event: <cause>")`. Because the `catchCause` is outside the `Effect.gen`, it also catches the `InvalidValue` failures raised inside (tag mismatch) and rewraps them, so the specific tag-mismatch message never reaches the caller and a tag mismatch is logged at error level. `encode` maps a node back to its id string. The result type is `LiveEventNodeSingle<EventRegistry, Tag>` over the DEFAULT registry type, not the caller's registry, so the node's payload is `any`.

**Span attribute `domain.entity`.** `tag.replace(/Created_v\d+/, "")` (lines 1171 and 1236). It removes a `Created_v<digits>` substring anywhere in the tag, so `ProjectCreated_v1` becomes `Project`. It is a leftover of versioned tag names (the host application dropped the suffix: tags now carry no version); for current tags it is a no-op and the attribute equals the tag. The span name `CommandRegistry.validateEventId` is also a stale name (there is no `CommandRegistry` class).

**`ensureEmittable`, `deprecationOf`.** Straight lookups of `registry.events[tag]?.deprecation`; the error is `DeprecatedEventEmitted({ tag, reason, supersededBy })`.

**`tagsReaching`.** Builds `parentsOf(tag)` = every target tag of every backlink key. Memoised DFS `reaches(tag, seen)`: result true when some parent equals `anchor` or reaches it; `decided` map caches results; `seen` guards cycles (a result computed while cutting a cycle is cached as false; not an issue for a DAG). Returns all registered tags that reach `anchor`. Time is O(tags + backlinks) after memoisation.

**Type-level cost.** `RegisteredEvents` grows by one intersection per `add`/`addBacklink`/`deprecate`, two by `revisePayload` (`Omit` plus intersection); `Reg["events"][Tag]["backlinks"]` on an `addBacklink`ed tag is an intersection of record types. Recursive types: `GetFlattenedTransitive`, `GetNestedTransitive` (unbounded recursion, DAG-terminated), `PathBuilder` (bounded at depth 10). The three copies of the `RegisteredEvents` constraint (class generics at 598 to 628, `SealedEventRegistry` at 1279 to 1303) are written out in full because the shape must stay assignable from every instantiation. The registry carries comments about `any` vs `unknown` in `SchemaNoContext` (line 38 to 42: `unknown` collapses `.Type` to `unknown` for every reader) and the TS2590 incident at 317 tags.

### Tests

- `test/registry-evolution.test.ts`, `test/registryEvolutionFixtures.ts`: `addBacklink` read-time migration, types (required/optional added backlinks, writers must supply, migrate sees only closure), `deprecate`.
- `test/PostgresRegistryEvolution.test.ts`: the same against Postgres (materialisation).
- `test/revise-payload.test.ts`: `revisePayload` upcasting and the added-key guard.
- `test/commutativity.test.ts`, `commutativity.test.types.ts`, `unionCommutativity.test.ts` and `unionCommutativityContract.ts`: path builder, `.narrow()`, `convergesTo`, raw arrays.
- `test/backlinkTag.test.ts`, `backlinkTagContract.ts`: `backlinkTagMismatch` through the stores.
- `test/PushScheduler.test.ts`: the only user of `tagsReaching`.
- `test/golden-hashes.test.ts`: pins ids for a registry built with `defineGroups({})`, `.seal()`.
- Not tested directly (grep finds no call): `EventRegistry.eventId`, `EventRegistry.liveEventNode`, `createPathBuilder`/`extractPathSteps` beyond what `commutativity.test.ts` exercises, `deprecationOf`, `GetFlattenedTransitive*`, `GetNestedTransitive`, `RegistryEventUnion`.

### Notes

- `eventId(...)` and `liveEventNode(...)` have no caller anywhere in `src`, `src/test` or `examples` (grep `\beventId\(`, `liveEventNode\(`); only the doc comment in `CommandBuilder.ts:76, 640` and `EventHash.ts:47` mention `eventId(tag)`. They are the only reason `EventRegistry.ts` imports `EventStoreReader` (a value import from `GraphEventStoreClient.ts`, which in turn imports the registry only as a type).
- `GetFlattenedTransitive`, `GetFlattenedTransitiveAsTuple`, `GetNestedTransitive`, `CausalNode`, `RegistryEventUnion`, `HistoryGrade`, `WritePayloadSchema` (used only by `WritePayloadEncoded`), `deprecationOf`, `createPathBuilder`, `extractPathSteps`, `isOptionalBacklink`, `isUnionBacklink`, `ghostTagOf`, `BacklinkTargetTags` have no use outside `EventRegistry.ts` and the other definition files (grep of `src` and `examples`; `isUnionBacklink` and `ghostTagOf`, `isOptionalBacklink` are used by `Commutativity.ts`, `LiveEventNodeBuilder.ts`, `BacklinkMigration.ts`, `GraphNode.ts`).
- Large commented-out code at lines 10 to 26 and 229 to 244 (old `GetTransitive`, `GetNestedTransitive`), stray comment `// group: keyof Groups;` at 605 and 622, doc-comment fragments `/** * 1. TYPE UTILITIES */` at 226 and `/** 2. TRANSITIVE CLOSURE UTILITY (Revised)` at 28 to 33 that describe nothing now.
- The `seal()` doc comment says "removes mutation methods (`.add()`, ... `.defineGroups()`)"; `SealedEventRegistry` also drops `addRules` and `seal`. The doc at 1264 to 1269 omits `addBacklink`/`addRules`.
- `RegistryEventUnion` is likely wrong: the backlinks mapping uses `Tag` (the type parameter, default `keyof Reg["events"] & string`) where it should use the outer `K`, and shadows `K`; unused so nobody notices.
- Registry examples use application tags (`ProjectCreated`, `OnboardSurveyStarted`, `TripDocumented`, `RouteCoverageTargetSet_v1`, `RouteDocumented`, `RouteReturnDirectionDocumented`, `NetworkCreated`, `SessionScheduled`, `Terminal`) in doc comments.
- `HistoryGrade` doc ("the world, the field", `*Updated` acceptable) is application vocabulary; it is a pure annotation.
- The `.add` doc says "No need for separate aggregate"; no relevant stale text. `EventTagSchema` trims but the registry never applies it to registered tags; only the stores use it.

---

## `EventHash.ts` (237 lines)

**Purpose.** Defines event identity: how a canonical JSON string is built, hashed with SHA-256 and encoded as a multibase base32 multihash string. Also holds the wire/internal id brand bridge.

**Entry points.** `index.ts` exports only `EventIdSchema`, `EventIdString`, `canonicalStringify`, `hashCanonical`, `hashEvent`, `type EventId` (index.ts:20 to 26). `toWireEventId`, `toWireBacklinks`, `toWireEventIds`, `fromWireEventId` are NOT exported from any entry point (internal to the package). Not in `memory.ts`, `sqlite.ts`, `postgres.ts`, `kv.ts`, `display-alias.ts`.

**Imports.** Internal: `GraphNode.ts` (type `EventIdBrand`). External: `@noble/hashes/sha2.js` (`sha256`), `effect` (`DateTime`, `Schema`).
**Imported by.** Source: `ContextReads.ts`, `EventChain.ts`, `EventRegistry.ts`, the four stores, `ReplicationStream.ts`, `Replicator.ts`, `SyncProtocol.ts`, `SyncRpc.ts`, `SyncServer.ts`, `index.ts`. Tests: `EventHash.test.ts`, `golden-hashes.test.ts`, `DistributedSync.test.ts`, `KVGraphEventStore.test.ts`, `MemoryGraphEventStore.test.ts`, `PostgresLiveDelivery.test.ts`, `SyncBatchSize.test.ts`, `SyncRpc.test.ts`, `backlinkTagContract.ts`, `idsReadContract.ts`, `probe.test.ts`, `projector/Feed.pg.test.ts`, `projector/FeedLoad.pg.test.ts`, `registry-evolution.test.ts`, `registryEvolutionFixtures.ts`, `revise-payload.test.ts`, `subscribeContract.ts`, `unionCommutativityContract.ts`.

### Exports

| Symbol | Kind | Signature / meaning |
|---|---|---|
| `EventIdString` | const Schema | `Schema.String.check(isPattern(/^b[a-z2-7]+$/))`, annotated identifier `EventIdString`. No brand, no length check. |
| `EventIdSchema` | const Schema | `EventIdString.pipe(Schema.brand("EventId"))`, the wire/persistence id. |
| `EventId` | type | `Schema.Schema.Type<typeof EventIdSchema>` (`string & Brand<"EventId">`). |
| `canonicalStringify(value: unknown): string` | fn | Deterministic JSON, sorted keys, `undefined` keys dropped. |
| `hashEvent<Tag>({ tag, payload, occurredAt: DateTime.Utc, backlinks: Record<string,string> }): EventIdBrand<Tag>` | fn | The id of an event. Pure. |
| `hashCanonical(value: unknown): string` | fn | Same hash and encoding over `canonicalStringify(value)`; used for `filterKey`/stream keys in `ReplicationStream.ts`. |
| `toWireEventId(id: EventIdBrand): EventId` | fn | Cast only. |
| `toWireBacklinks(Record<string, EventIdBrand>): Record<string, EventId>` | fn | Cast only. |
| `toWireEventIds(Iterable<EventIdBrand>): ReadonlyArray<EventId>` | fn | Copies to an array, cast. |
| `fromWireEventId(id: EventId): EventIdBrand` | fn | Cast only. No caller in `src` or `examples`. |

### Internal (non-exported) functions and state

- `MULTIBASE_BASE32_PREFIX = "b"`, `MULTIHASH_SHA2_256 = 0x12`, `MULTIHASH_LENGTH_32 = 0x20`, `BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"` (lines 32 to 38).
- `base32LowerNoPad(bytes)` (75): RFC 4648 base32, lower case, no padding, hand-written so every platform (server, browser, React Native) gets byte-identical ids.

### Logic

**What is hashed.** `hashEvent` builds the object `{ tag, payload, occurredAt, backlinks }` and hashes `canonicalStringify` of it, UTF-8 encoded (`TextEncoder`):
- `tag`: the string.
- `payload`: the value passed in, which the caller must already have encoded through the event's schema (the ENCODED payload, canonical wire form, not the decoded value). A decoded old row re-encodes in the new shape, so existing events must be hashed from `encodedPayload`, never `Schema.encode(payload)`.
- `occurredAt`: `Math.trunc(DateTime.toEpochMillis(occurredAt))`, a JSON number of whole milliseconds since the epoch (truncation toward zero, so negative fractions round up). Fractions are dropped because the ISO wire form carries ms only and an NTP-corrected clock can return fractions (comment at 157 to 162).
- `backlinks`: a record of backlink key to parent id string, exactly the stored/written record. It is re-built with sorted keys (`Object.keys().sort()` then reduce) before hashing, though `canonicalStringify` sorts again. Optional backlinks that are absent simply have no key; a key whose value is `undefined` is dropped; a `null` value would be emitted as `null` (type forbids it). Backlinks added later by `addBacklink` and derived at read time are NOT in the hash (stores re-hash with `encodedBacklinks`).
The top-level keys are sorted by `canonicalStringify`, so the preimage is `{"backlinks":{…},"occurredAt":<int>,"payload":<…>,"tag":"<tag>"}`.

**Canonical form, byte for byte** (`canonicalStringify`, 101 to 130):
- `null` and every non-object (`typeof value !== "object"`): `JSON.stringify(value) ?? "null"`. Strings are JSON-escaped with double quotes; numbers use JS `JSON.stringify` formatting (shortest round trip, `-0` becomes `0`, `NaN` and `Infinity` become `null`, `1e21` stays `1e+21`); booleans `true`/`false`; `undefined`, functions and symbols give `undefined` from `JSON.stringify` so become `null`; a `bigint` makes `JSON.stringify` throw a `TypeError` (not handled).
- Array: `[` + elements each through `canonicalStringify`, joined by `,` + `]`. An `undefined` element becomes `null`, as transport does.
- Any other object: own enumerable string keys (`Object.keys`), those whose value is `undefined` removed, sorted with the default `Array.prototype.sort` (UTF-16 code unit order), each emitted as `JSON.stringify(key) + ":" + canonicalStringify(value)`, joined by `,` inside `{}`. No whitespace anywhere. `null` values are kept.
- `toJSON` is NOT called on objects (only `JSON.stringify` on primitives happens): a `Date`, `Map`, `Set` or typed array has no own enumerable keys and would serialize as `{}`. That is why the payload must be encoded first (a `DateTime` encodes to an ISO string, etc.). Symbol keys are ignored. Objects with cycles recurse forever.
- The undefined-key rule exists because an absent optional produced `"routeNumber":null` when hashed from a JS object with the key present, while `JSON.stringify` drops it in transit, so the receiving side hashed something else (comment 108 to 123: a real event lost its identity that way).

**Hash and encoding.** `sha256(bytes)` gives 32 bytes. A 34-byte multihash is built: byte 0 `0x12` (sha2-256), byte 1 `0x20` (length 32), then the digest. It is encoded with base32 lower case no padding and prefixed with the multibase code `b`. 34 bytes = 272 bits = 55 base32 characters, so ids are 56 characters and start `bciq` (the first characters encode the constant header; `DisplayAlias.ts` relies on this). `hashCanonical` repeats the same multihash and encoding steps (duplicated code, lines 172 to 177 and 192 to 196) for `canonicalStringify(value)`.

**`base32LowerNoPad`.** Accumulates `value = (value << 8) | byte`, emitting 5-bit groups while `bits >= 5`; a final partial group is left-shifted by `5 - bits` and masked with 31. The 32-bit overflow of `<<` is harmless because only the low `bits` bits are ever read.

**Wire/internal bridge.** `EventIdBrand<Tag>` (compile-time domain brand, `GraphNode.ts`) and `EventId` (validation witness) are different phantoms of one runtime string. The four bridge functions are pure casts (`as unknown as`), used at the sync boundary (`SyncServer.ts`, the Memory and KV stores).

**Invariants relied on.** The registry/stores pass an already-encoded payload and the resolved backlink ids; `hashEvent` does not check the id pattern of backlinks.

### Tests

- `test/EventHash.test.ts`: `canonicalStringify` rules and "hash survives serialization" (undefined vs missing key, fractional ms).
- `test/golden-hashes.test.ts`: pins ids from an "Effect 3.21 baseline" so Effect upgrades cannot change ids.
- Contract tests use `toWireEventId` (`idsReadContract.ts`, store tests).
- Not tested directly: `base32LowerNoPad` against a reference implementation (only through golden hashes), `hashCanonical` (used in `DistributedSync.test.ts`), `fromWireEventId`, `bigint` handling.

### Notes

- Header doc (line 25 to 29) talks about identity of authorship through an `actorAccountCreation` backlink on ACTOR events versus OBSERVATION events: application vocabulary (RouteLab's user-account events).
- The doc comment block at lines 40 to 49 has two stacked comments for `EventIdString` (the first is orphaned: "The string form of a content-addressed event ID...").
- `hashCanonical` returns plain `string`; callers brand it themselves.
- `EventIdString` accepts any length of `b[a-z2-7]+`, so `"b"` followed by one letter passes; ids are not validated for length 56.

---

## `GraphNode.ts` (434 lines)

**Purpose.** The read-side node shapes: `LiveEventNodeSingle` (a fully materialised event), the `LiveEventNode` union, the lazy `GhostNode` graph used to walk backlinks, the `makeGhost` Proxy builder, and the id brand types.

**Entry points.** `index.ts` exports ONLY the types `DistributedEventIdBrand`, `EventIdBrand`, `LiveEventNode`, `LiveEventNodeSingle` (index.ts:35 to 40). `makeGhost`, `GhostNode`, `GetGhostTransitive`, `BasicLiveEventNode` are not exported from any entry point. Not in the other seven entry points.

**Imports.** Internal: `EventRegistry.ts` (values `backlinkTargets`, `isOptionalBacklink`; types `OptionalBacklinkKeys`, `RequiredBacklinkKeys`, `SealedEventRegistry`, `UnwrapBacklinkTarget`), `GraphEventStoreClient.ts` (value `EventStoreReader`, value `EventTagMismatchError` as `EventTagMismatchErrorValue`, types `EventNotFoundError`, `EventTagMismatchError`, `PersistedStorageError`). External: `effect` (`DateTime`, `Duration`, `Effect`, `Metric`, `Option`; types `Brand`, `Schema`).
**Imported by.** Source: `BacklinkMigration.ts`, `LiveEventNodeBuilder.ts` (values: `makeGhost`); types: `CmdRegistry.ts`, `DraftEventChain.ts`, `EventHash.ts`, `EventRegistry.ts`, `FineGrainedContext.ts`, `GraphEventStoreClient.ts`, the four stores, `InMemoryProjector.ts`, `LineageEventFilter.ts`, `RelationalProjector.ts`, `SyncServer.ts`, `projector/Builder.ts`, `projector/Lookup.ts`; `index.ts`. Tests: about 19 files (`ContextReads.test.ts`, `PushScheduler.test.ts`, `ReplicationStream.test.ts`, `commutativity.test.ts`, `registry-evolution.test.ts`, and the contract files).

### Exports

| Symbol | Kind | Meaning |
|---|---|---|
| `GetGhostTransitive<Reg, Tag>` | type | The `backlinks` shape of a node: required keys give `GhostNode<Reg, Target>`; optional keys give `Effect<Option<GhostNode>, PersistedStorageError \| EventNotFoundError, EventStoreReader>`. Array targets give a union-tag ghost. |
| `GhostNode<Reg, Tag>` | type | `BaseGhostNode<Reg, Tag> & (IsUnion<Tag> extends true ? PolymorphicGhostMethods<Reg, Tag> : unknown)`. |
| `BasicLiveEventNode<Reg, Tag>` | interface | A node without `encodedPayload`, `encodedBacklinks`, `backlinks`, `ancestorClosure`. Only `CmdRegistry.ts` uses it. |
| `LiveEventNodeSingle<Reg, Tag>` | interface | One node for one tag: `id: EventIdBrand<Tag>`, `tag`, `payload` (decoded type of the read schema), `encodedPayload: unknown`, `encodedBacklinks: Readonly<Record<string,string>>`, `sequenceNumber`, `occurredAt`, `persistedAt`, `syncedAt` (all `DateTime.Utc`), `immediateBacklinkIds` (required keys: id brand, `DistributedEventIdBrand` for arrays; optional keys: `Option<…>`), `backlinks: GetGhostTransitive`, `ancestorClosure: ReadonlyArray<string>`. |
| `LiveEventNode<Reg, Tag>` | type | `{ [K in Tag]: LiveEventNodeSingle<Reg, K> }[Tag]`: a discriminated union over tag unions. Default `Tag` is every tag. |
| `makeGhost(registry, tag, idSource)` | fn | `<Reg, Tag>(Reg, Tag, EventIdBrand<Tag> \| Effect<EventIdBrand<Tag>, any, any>) => GhostNode<Reg, Tag>`. |
| `EventIdBrand<T>` | type | `Brand.Brand<T> & string`. |
| `DistributedEventIdBrand<T>` | type | `T extends string ? EventIdBrand<T> : never`; distributes over a union so `EventIdBrand<"A">` fits a slot for `"A" \| "B"`. |

Non-exported types: `IsUnion`, `DistributedLiveEventNode`, `BaseGhostNode` (`id`, `backlinks`, `fetch`), `PolymorphicGhostMethods` (`narrow`, `match`).

### Internal (non-exported) functions and state

- `ghostFetchesTotal` (21): `Metric.counter("graph_eventstore_ghost_node_fetches_total")`.
- `ghostFetchLatency` (22): `Metric.histogram("graph_eventstore_ghost_node_fetch_latency_ms", boundaries linear start 0, width 10, count 101)`, i.e. 0 to 1000 ms in 10 ms steps.
- Inside `makeGhost`: `id`, `fetch`, `tagMembers`, `resolveBacklinkTarget`, `backlinks` Proxy, `narrow`, `match` (see Logic).

### Logic

**Node types and how they relate.**
- `LiveEventNodeSingle<Reg, Tag>` is the real event as a store returns it. `LiveEventNode<Reg, Tags>` distributes it across a tag union so `node.tag` narrows `payload` and backlinks (works with `Match.discriminators("tag")`). `BasicLiveEventNode` is an older smaller shape.
- `immediateBacklinkIds` is the registry's CURRENT view (stored keys plus keys `addBacklink` derives; optional keys as `Option`). `encodedBacklinks` is the stored record (what the id was hashed from). `encodedPayload` is the stored bytes; `payload` is decoded (Postgres, Memory, KV) or raw (Sqlite).
- `backlinks` is the ghost graph: for each backlink key, a `GhostNode` for the parent (required), or an `Effect<Option<GhostNode>>` (optional; the effect is `Effect.succeed` on a live node because the presence is already known, see `LiveEventNodeBuilder.ts`).
- A `GhostNode` has `id: Effect<EventIdBrand<Tag>, PersistedStorageError, EventStoreReader>`, `backlinks` (next level of ghosts) and `fetch: Effect<LiveEventNode<Reg, Tag>, PersistedStorageError | EventNotFoundError, EventStoreReader>`. A ghost over a union tag adds `narrow(tag)` and `match(cases)`.

**`makeGhost`.** Everything is lazy; no store access happens until an Effect is run.
1. `id`: `Effect.isEffect(idSource) ? idSource : Effect.succeed(idSource)`.
2. `fetch`: an `Effect.gen` that reads the clock (`DateTime.now`), runs `id`, logs debug, annotates the span (`ghost.operation`, `ghost.node_id`, `ghost.tag`), then `yield* EventStoreReader` and `store.getById(actualId)` (the reader service; the ghost needs `EventStoreReader` in its environment), records latency and the counter, annotates `ghost.fetch_duration_ms` and `ghost.resolved_tag`, returns the node. The whole thing is under `Effect.withSpan("graph_eventstore.ghost_fetch", { "ghost.tag": tag })`. `fetch` does not compare `node.tag` with `tag`; for a monomorphic ghost the resolved tag is only annotated. Each run of `fetch` re-queries the store; nothing is cached in the ghost (a store may cache `getById`, not verified here).
3. `tagMembers`: `tag.includes(" | ") ? tag.split(" | ") : [tag]`. A union ghost is therefore identified by a joined string (`ghostTagOf`).
4. `backlinks` is a Proxy over `{}` whose `get(_, key: string)`:
   - `resolveBacklinkTarget(key)`: the set of target tags of `key` across all `tagMembers` (via `backlinkTargets` on `registry.events[member]?.backlinks?.[key]`), joined with `" | "`; `"any"` if none is declared.
   - `isOpt` = key is optional in ANY member. If optional: returns `fetch.pipe(Effect.map(node => ...))` yielding `Option<GhostNode>`: reads `node.immediateBacklinkIds[key]`; if it is an `Option`, maps it into a ghost; if null/undefined gives `Option.none()`; else `Option.some(ghost)` (fallback for pre-optional data).
   - Otherwise (required): `nextIdSource = fetch.pipe(Effect.map(node => node.immediateBacklinkIds[key]))`, and returns `makeGhost(registry, targetTag, nextIdSource)`. So `ghost.backlinks.a.backlinks.b.fetch` costs one `getById` for the root ghost's node, one for `a`, then `b`, each time it is run.
   - Any key at all returns something: an unknown key, a symbol, or `then` yields a ghost tagged `"any"` (or, for a symbol key, a call with a symbol), failing only when fetched. No guard.
5. `base = { id, fetch, backlinks }`. If `tagMembers.length > 1` the ghost is polymorphic and gets:
   - `narrow(targetTag)`: `fetch`, then fails with `EventTagMismatchError({ id, expectedTag, actualTag })` when `node.tag !== targetTag`, else `Effect.succeed(makeGhost(registry, targetTag, node.id))`. Span `graph_eventstore.ghost_narrow`.
   - `match(cases)`: `fetch`, then calls `cases[node.tag](node)`; if the handler returns an Effect it is used, else wrapped with `Effect.succeed`. A missing handler is a `TypeError` defect (type system requires all members). Span `graph_eventstore.ghost_match`.
6. Return type is `any` internally (comment at 346: Proxy-based graph needs type erasure; eslint disable block).

**Type-level behaviour.** `IsUnion<T>` is the distributive-check trick `T extends U ? ([U] extends [T] ? false : true) : never`. `GhostNode` adds `PolymorphicGhostMethods` only for unions. `LiveEventNode` uses one mapped type per tag: `LiveEventNodeSingle` instantiates `RequiredBacklinkKeys` and `OptionalBacklinkKeys` over the registry, so the cost is per tag per instantiation.

**Requirement summary.** A ghost `fetch`, `id` (nested), `narrow`, `match`, and an optional-backlink effect all require `EventStoreReader` (the same service `EventRegistry.eventId` uses, `GraphEventStoreClient.ts:1091`). `EventNotFoundError` is possible on `fetch`/`narrow`/`match`; `EventTagMismatchError` only on `narrow`.

**Who builds nodes.** The four stores through `buildLiveEventNode` (`LiveEventNodeBuilder.ts`), `BacklinkMigration.ts` (`withMigratedBacklinks` replaces ghost entries with new `makeGhost` calls), and `makeGhost` calling itself.

### Tests

No dedicated test file. Ghosts are exercised through store contract tests and `registry-evolution.test.ts` (migrated ghosts), `commutativity.test.types.ts`. Not tested directly (not verified by grep for `makeGhost`: no test imports it): the Proxy fallback for unknown keys, the `Option` fallback for pre-optional data, the metric values.

### Notes

- `BaseGhostNode.id` is typed with error `PersistedStorageError` only, but a nested ghost's `id` is `fetch.map(...)` which can also fail with `EventNotFoundError` (cast `nextIdSource as any` at 385). The type under-reports errors.
- `GetGhostTransitive` doc comment says "Effect because GhostNode.backlinks uses a Proxy that doesn't know if the backlink is present"; the Effect wrapper is the contract for both ghost and live nodes.
- Doc examples reference application tags (`IdentificationSurveyScheduled`, `OnboardSurveyScheduled`, `terminal`, `trip`).
- `EventIdBrand<T>` is `Brand<T> & string`, so `EventIdBrand<"A"> & EventIdBrand<"B">` is a branded intersection; `DistributedEventIdBrand` exists to avoid that.
- `makeGhost` imports `EventTagMismatchError` twice (type and value) because of how the file arranged imports.

---

## `LiveEventNodeBuilder.ts` (144 lines)

**Purpose.** The single shared function that turns one stored row (already normalised to `RawEventRecord`) plus its payload into a `LiveEventNode`, wrapping each backlink id in a ghost. Before this file each store had its own copy.

**Entry points.** Internal only. No entry point exports it (stores export their own `toLiveEventNode`).

**Imports.** Internal: `EventRegistry.ts` (values `ghostTagOf`, `isOptionalBacklink`; type `SealedEventRegistry`), `GraphNode.ts` (value `makeGhost`; types `EventIdBrand`, `LiveEventNode`), `GraphEventStoreClient.ts` (type `EncodedEventNode`). External: `effect` (`Effect`, `Option`, type `DateTime`).
**Imported by.** Source: `GraphEventStoreClientKV.ts`, `GraphEventStoreClientMemory.ts`, `GraphEventStoreClientPostgres.ts`, `GraphEventStoreClientSqlite.ts`. Tests: none.

### Exports

| Symbol | Kind | Meaning |
|---|---|---|
| `RawEventRecord` | interface | `{ id, tag, backlinks: Readonly<Record<string,string>>, sequenceNumber, occurredAt, persistedAt, syncedAt, ancestorClosure }` (no payload). |
| `buildLiveEventNode(registry, raw, payload, encodedPayload)` | fn | `LiveEventNode<Reg, Tag>`. |
| `buildEncodedEventNode(raw, encodedPayload)` | fn | `EncodedEventNode<Tag>` for `queryEncodedStream`: no decode, no ghosts, no derivation. |

### Internal (non-exported) functions and state

None beyond locals (`typedBacklinkIds`, `ghostBacklinks`).

### Logic

`buildLiveEventNode`:
1. `definition = registry.events[raw.tag]` (a missing definition throws a `TypeError` on `definition.backlinks`).
2. For each key in `definition.backlinks`: `id = raw.backlinks[key]`; `targetTag = ghostTagOf(target)` (cast `as Tag`).
   - Optional target: `immediateBacklinkIds[key] = id != null ? Option.some(id) : Option.none()`; `backlinks[key] = Effect.succeed(Option.some(makeGhost(...)))` or `Effect.succeed(Option.none())`.
   - Required target: `immediateBacklinkIds[key] = id` (may be `undefined` for an event stored before `addBacklink` added the key; the migrator replaces it later) and `backlinks[key] = makeGhost(registry, targetTag, id)`; a ghost over an `undefined` id is built (id becomes `Effect.succeed(undefined)`) until `withMigratedBacklinks` overwrites it.
3. Assembles `{ id, tag, payload, encodedPayload, encodedBacklinks: raw.backlinks, sequenceNumber, occurredAt, persistedAt, syncedAt, immediateBacklinkIds, backlinks, ancestorClosure }` and returns it cast `as unknown as LiveEventNode` (comment at 107 to 120 gives the TS2352 message).
It does NOT decode the payload, apply migrations (`migrator.apply` runs afterwards), or touch the store.

`buildEncodedEventNode` copies the raw fields (`id` and `tag` cast to the brand and tag) with `encodedBacklinks = raw.backlinks`; no backlink derivation, so migrated keys are absent by design.

### Tests

None directly (grep: no test imports it). Covered through the store tests.

### Notes

- Module doc says Postgres and SQLite columns are snake_case and KV/Memory camelCase; each store maps to `RawEventRecord` itself.
- Stale comment: refers to `docs/plans/effect-v4-progress.md` (a document of the host application's repository).
- The "single home" claim is true for ghost assembly; the per-store row mapping and payload decoding still differ per store.

---

## `BacklinkMigration.ts` (550 lines)

**Purpose.** Implements read-time migration for `EventRegistry.addBacklink`: for an event stored before a backlink key existed, derive that key from the event's causal past, check it, cache it (and optionally persist it) and present it on the node as if stored. Also defines the closure types a `migrate` callback sees.

**Entry points.** `index.ts` exports only `backlinkMigrationsOf` and the types `BacklinkMigrationSpec`, `ClosureBacklinks`, `ClosureNode`, `ClosureNodeSingle` (index.ts:12 to 18). `makeBacklinkMigrator`, `lacksMigratedKey`, `withMigratedBacklinks`, `BacklinkMigrator`, `MigrationMaterialisation`, `SourceEvent`, `MigratedBacklinks`, `ClosureEvents` are internal.

**Imports.** Internal: `GraphEventStoreClient.ts` (values `BacklinkMigrationError`, `PersistedStorageError`; type `EventNotFoundError`), `EventRegistry.ts` (values `ghostTagOf`, `isOptionalBacklink`; types), `GraphNode.ts` (value `makeGhost`; types). External: `effect` (`Effect`, `HashMap`, `HashSet`, `Option`, `SchemaIssue`, `Predicate`, `Ref`, `Schema`, type `DateTime`).
**Imported by.** Source: `EventDeletion.ts` (`backlinkMigrationsOf`), `EventRegistry.ts` (types), the four stores, `index.ts`. Tests: none directly (covered by `registry-evolution.test.ts`, `PostgresRegistryEvolution.test.ts` through stores).

### Exports

| Symbol | Kind | Meaning |
|---|---|---|
| `ClosureEvents` | type | Registry `events` shape for closure types: `{ payload: Schema.Top; backlinks }`. |
| `ClosureNode<Events, Tags>` | type | `{ [T in Tags]: ClosureNodeSingle<Events, T> }[Tags]`. |
| `ClosureNodeSingle<Events, Tag>` | interface | What `migrate` sees: `id`, `tag`, `payload` (decoded with the read schema), `occurredAt`, `ancestorClosure`, `immediateBacklinkIds` (required: id brand; optional: `Option`), `backlinks: ClosureBacklinks`. |
| `ClosureBacklinks<Events, Tag>` | type | Per required key: `Effect<ClosureNode<Events, TargetTags>, BacklinkMigrationError>`; per optional key: `Effect<Option<ClosureNode>, BacklinkMigrationError>`. No requirements (`R = never`). Recursive through `ClosureNode`; lazily evaluated, no explicit depth cap. |
| `BacklinkMigrationSpec` | interface | `{ key, targets: ReadonlyArray<string>, required: boolean, migrate: (event: any) => Effect<unknown, unknown, never> }`. |
| `backlinkMigrationsOf(registry, tag)` | fn | The tag's `backlinkMigrations` array, or `[]`. Used by `EventDeletion.ts:44` (to include migrated target tags when deciding deletion), Postgres. |
| `lacksMigratedKey(registry, tag, stored)` | fn | True when some migration's `key` is absent from `stored`. |
| `MigratedBacklinks` | type | `HashMap<string, Option<string>>`: key to target id or `none` (optional, absent). |
| `MigrationMaterialisation` | interface | `{ load(eventId) => Effect<MigratedBacklinks, PersistedStorageError>; save(eventId, tag, migrated) => Effect<void, PersistedStorageError> }`, an optional persistent store of derived keys. |
| `BacklinkMigrator` | interface | `{ apply, derivePending }`. |
| `SourceEvent` | interface | `{ id, tag, encodedPayload, encodedBacklinks, occurredAt, ancestorClosure }`: an event stored or about to be. |
| `makeBacklinkMigrator(registry, { fetchRaw, materialisation? })` | fn | `Effect<BacklinkMigrator>` (allocates the cache `Ref`). |
| `withMigratedBacklinks(registry, node, migrated)` | fn | Returns a copy of the node with `immediateBacklinkIds` and ghost `backlinks` updated; `encodedBacklinks` and `ancestorClosure` untouched. |

### Internal (non-exported) functions and state

- `formatIssue = SchemaIssue.makeFormatterDefault()` (42).
- `BacklinkTargets<Definition>` (type, 58): the tag(s) of a definition.
- `RawNode`, `FetchSource` (types), `asRecord(value)` (208: object or `{}`), `toStorageError(e)` (211: wraps in `PersistedStorageError({ message, cause })`).
- Within `makeBacklinkMigrator`: `cache` (a `Ref<HashMap<id, MigratedBacklinks>>`, per migrator instance), `fail`, `effectiveRecord(node, migrated)`, `resolverFor(fetch, pending)` (which defines `fetchAncestor`, `closureNode`, `runSpec`, `validate`, `resolve`), `resolveStored`, `apply`, `derivePending`.

### Logic

**Idea.** An old event's bytes (and so its id) cannot change, so a newly added key must be derived at read time, deterministically from the event's ancestors only (every replica holding the event holds its closure, so all derive the same value). A migrated backlink points into the ancestor closure, so `ancestorClosure` already contains it and lineage filters need no change. A stored key always wins.

**`apply(node)`** (472): if `!lacksMigratedKey(registry, node.tag, node.encodedBacklinks)` it returns the node unchanged (one registry lookup). Else `resolveStored(node)` then `withMigratedBacklinks`; errors mapped to `PersistedStorageError`; span `graph_eventstore.backlink_migration` with `event.id`, `event.tag`.

**`resolve(node)`** (401), the core:
1. `specs` = registered migrations of the tag; `missing` = those whose key is not in the stored record. None missing gives an empty map.
2. `isStored` = id not in the `pending` set. `covers(m)` = `m` has every missing key.
3. Cache lookup by event id in `cache`; a hit that covers all missing keys is returned.
4. If stored and a `materialisation` is configured, `load(id)` seeds `migrated` (load failure becomes a `BacklinkMigrationError`).
5. In registration order (`Effect.reduce` over specs with index), for each spec whose key is neither stored nor already in `migrated`: `runSpec(node, spec, index, specs, effectiveRecord(node, migrated))` and set the result (`Option<string>`) in `migrated`, marking `derived = true`. So each `migrate` sees the keys derived by earlier ones.
6. If not stored (pending), return `migrated` without caching or persisting.
7. If something was newly derived and a materialisation exists, `save(id, tag, migrated)`; a failure is logged as a warning and swallowed (`Effect.catch` to `logWarning`), the value is derived again next time. Then the cache is updated and `migrated` returned. The cache is a plain `HashMap` in a `Ref` with no eviction or size limit (one entry per migrated event ever read by this migrator instance). Failures are never cached.

**`runSpec`** (339): builds the closure view with `closureNode(node, soFar, hidden)` where `hidden` = keys of the specs from this one onward (so a migrate cannot see keys not yet derived; note this also hides later keys that happen to be stored). Runs `spec.migrate(view)`; any failure is mapped to a `BacklinkMigrationError` (`migrate failed: ...`). The result: if `required` it is taken as the id; if optional it is taken as an `Option` (a bare non-`Option` value is accepted as `Some`). `none` gives `none`; `some(id)` goes to `validate`.

**`validate`** (372): the id must be a string, must be in `node.ancestorClosure` (the "causal past" check), must be fetchable (`fetchAncestor`: `fetch(id)` failures become `BacklinkMigrationError`: "ancestor ... is not held by this store" for `EventNotFoundError`) and its `tag` must be among `spec.targets` (the tag check). Violations are `BacklinkMigrationError({ eventId, tag, key, detail })`.

**`closureNode(node, backlinks, hidden)`** (277): looks up the definition (unknown tag fails); decodes `node.encodedPayload` with `definition.payload` (the read schema, so revisions apply; failure is a `BacklinkMigrationError`); returns `{ id, tag, payload, occurredAt, ancestorClosure, immediateBacklinkIds, backlinks }` for the keys not hidden. `immediateBacklinkIds` is built from the effective record (optional keys as `Option.fromNullishOr`). Each `backlinks[key]` is an `Effect.suspend` that, when run, fetches the parent with `fetchAncestor`, runs `resolve(raw)` on it (the PARENT's own migrations apply, recursively, with the same cache and pending set) and builds the parent's closure node with `hidden` empty. A required key absent in the record fails with "required backlink is absent"; an optional absent key gives `Option.none()`.

**`derivePending(pending)`** (486): for events about to be appended (the chain, in order; they may be each other's ancestors). `byId` maps chain ids to events; a new resolver reads from `byId` first and falls back to `options.fetchRaw`, with `pending` = chain ids, so nothing is loaded, saved or cached for them. For each event: identity record if it lacks no key, else `effectiveRecord(event, migrated)`. Returns one record per event. Used by append so commutativity rules see the backlinks readers will see.

**`withMigratedBacklinks`** (513): for each migrated key: id entry = the `Option` for optional keys, `getOrUndefined` for required; ghost entry = `Effect.succeed(Option.map(target, ghost))` for optional, the ghost or `undefined` for required, with `makeGhost(registry, ghostTagOf(definition.backlinks[key]), id)` (cast). Spreads onto copies of `immediateBacklinkIds` and `backlinks`.

**Which store calls what.**
- Postgres (`GraphEventStoreClientPostgres.ts`): `makeBacklinkMigrator` at 1589 with a `materialisation` (side table `<table>_backlink_migrations`, created at 495/1021); `migrator.apply` on reads (1473, 1650, 1869, 2329, 3069, 3265, 3367); `derivePending` in append (2824); `lacksMigratedKey` (1843, 2977) and `backlinkMigrationsOf` (2181, 2236) for backfill/watermark logic (`backlink_migrations:<tag>:<keys>`, 2182).
- Memory (262, 269, 321, 459, 508, 1160), KV (716, 723, 791, 971, 994, 1063, 1939): `makeBacklinkMigrator` without materialisation, `apply` on reads, `derivePending` in append.
- Sqlite (827 and 844): TWO migrators (`migrator` and `transactionMigrator`, the second presumably reading inside a transaction; not verified), `apply` on reads (700, 1039, 1950, 2073); no `derivePending` in the grep for Sqlite append at those lines (not verified whether it is called through a different name).
- `EventDeletion.ts:44`: `backlinkMigrationsOf(...).flatMap(spec => spec.targets)` to include added-backlink targets.

**Errors.** `BacklinkMigrationError` (typed, `GraphEventStoreClient.ts:491`) inside the migrator; converted to `PersistedStorageError` by `toStorageError` at `apply`/`derivePending`, so a failing `migrate` makes every read of that event fail (not swallowed, never cached).

**Invariants relied on.** The store holds the whole causal closure (appending requires parents); `ancestorClosure` of a node lists all ancestors; `migrate` is pure with respect to the closure.

### Tests

Via stores: `registry-evolution.test.ts` (memory/KV behaviour, closure-only reach, ordering, required/optional), `PostgresRegistryEvolution.test.ts` (materialisation). No unit test of `makeBacklinkMigrator` itself; the cache and the warning-on-save-failure path are not covered by a named test (not verified).

### Notes

- Module doc mentions `docs/plans/2026-10-09-registry-evolution-migrate-deprecate.md` (host repo plan).
- `ClosureNode` doc: "It has no store in its environment" is enforced by `R = never` in `addBacklink`'s `migrate` type; `BacklinkMigrationSpec.migrate` erases it to `any`.
- `hidden` hides later specs' keys even if stored (see runSpec); only a concern for a stored key that a later migration also names.

---

## `Commutativity.ts` (328 lines)

**Purpose.** Append-time enforcement shared by every store: (1) commutativity rules (two backlink paths must reach the same event), (2) the declared tag of each backlink target (`enforceBacklinkTags`). Also holds the `backlink_paths` entry builder and a node-present-backlinks helper the stores use. The name covers only the first job.

**Entry points.** Internal only. No entry point exports it.

**Imports.** Internal: `EventRegistry.ts` (values `backlinkTagMismatch`, `backlinkTargets`, `isUnionBacklink`; types `CommutativityRule`, `PathStep`, `SealedEventRegistry`), `GraphEventStoreClient.ts` (values `CommutativityViolationError`, `InvalidBacklinkTag`). External: `effect` (`Effect`, `HashMap`, `Option`, `Predicate`).
**Imported by.** Source: the four stores (Memory, KV: `enforceBacklinkTags`, `enforceCommutativity`, `backlinkPathEntry`; Postgres: `backlinkPathEntry`, `enforceCommutativity`, `presentBacklinks`; Sqlite: `enforceCommutativity`, `presentBacklinks`). Tests: none import it directly (`commutativity.test.ts`, `unionCommutativityContract.ts`, `backlinkTagContract.ts` exercise it through stores).

### Exports

| Symbol | Kind | Meaning |
|---|---|---|
| `CommutativityNode` | interface | `{ id, tag, backlinks: Record<key, parentId> (present, as the reader will see them), backlinkPaths: Record<string, unknown> (materialised, or {}), ancestorClosure }`. |
| `CommutativityReader<E>` | interface | `node(id) => Effect<CommutativityNode, E>`; `withTag(ids, tag) => Effect<ReadonlyArray<string>, E>` (the ids among `ids` whose event has that tag). |
| `backlinkPathEntry(definition, parentId, parentTag, parentPaths)` | fn | The `backlink_paths` JSON entry for one backlink: `{ _id, ...parentPaths }`, or `{ "[ParentTag]": { _id, ...parentPaths } }` when the backlink is a union. |
| `presentBacklinks(immediateBacklinkIds)` | fn | Turns a live node's `immediateBacklinkIds` into a plain record: string values kept; `Option.some` unwrapped; the rest dropped. |
| `formatCommutativityPath(path)` | fn | `"a.b.c"` with `key[narrow]` for narrowed steps. Used inside the file only (no other use in `src`). |
| `enforceCommutativity(registry, chain, reader)` | fn | `Effect<void, CommutativityViolationError \| E>`. |
| `enforceBacklinkTags(registry, chain, reader)` | fn | `Effect<void, InvalidBacklinkTag \| E>` with `E extends { _tag: string }`. |

### Internal (non-exported) functions and state

`Violation`, `Paths`, `Cursor` (types); `rulesOf(registry, tag)` (84: `definition.commutes` as array, else `[]`); `asPaths`, `cursorAt`, `unionBranch` (the single `[Tag]` key of a materialised union entry); inside `enforceCommutativity`: `inChain`, `lookup`, `singleTarget`, `materialised`, `fetched`, `step`, `resolve`, `reach`, `check`.

### Logic

**What a rule is.** Either explicit `{ pathA, pathB }` (walk each path of backlink keys from the event and require both to end at the same event id) or `{ convergesTo, via: [k1, k2] }` (collect events of tag `convergesTo` in the causal past of each `via` backlink, linked event included, and require the two sets to intersect). Rules live in `definition.commutes` (from `add`'s `commutes`, `addRules`).

**How it is checked.** Each store calls it inside `append` with the chain as `CommutativityNode`s (backlinks "as written plus derived by `derivePending`") and a `CommutativityReader` over its own storage (Memory 272, KV 732, Postgres 1654, Sqlite 849 define the reader). It runs over the chain nodes sequentially and every rule of every node, collects ALL violations and fails once with `CommutativityViolationError({ violations })`. A violation is `{ eventTag, pathA, pathB, resolvedA, resolvedB }` (shorthand: `pathA = "via0…convergesTo"`, resolved lists sorted and joined by `,`).

**Explicit paths.** `resolve(root, path)` folds the path from a cursor `{ id: root.id, tag: root.tag, paths: root.backlinkPaths }`. `step(cursor, pathStep)`:
- First tries the materialised `backlink_paths` (`materialised`): `cursor.paths[key]` is an entry; an entry with a string `_id` uses the single declared target tag (from the registry through `singleTarget`; if the backlink is union-declared this gives none and falls through); an entry without `_id` is a union entry: exactly one `[Tag]` key must exist (`unionBranch`), cursor tag from the key.
- Otherwise (`fetched`) it reads the cursor's node through `lookup` (chain node, else `reader.node`), takes `node.backlinks[key]`, then looks up the parent and continues with the parent's `backlinkPaths`. This covers events stored before `addBacklink`, replicated events (no paths materialised), and Sqlite (keeps none).
- A `narrow` step accepts the next cursor only if its tag equals `narrow`, else the walk ends with `none` (rule skipped).
- A missing key anywhere gives `none`. A rule is skipped (no violation) when either side is `none` (`Option.all`).
- `resolvedA === resolvedB` (event ids, content-addressed and unique across tags) means pass; ends on union backlinks compare the linked ids.
**Shorthand.** `reach(root, key, tag)`: `root.backlinks[key]` absent gives `none` (skip); else `candidates = [linked, ...ancestorClosure of linked]`; those in the chain with the tag are taken from the chain; the rest (stored) go through `reader.withTag(stored, tag)`. Skipped when either reach set is empty; violation when the sets share no id.

**`enforceBacklinkTags`.** For every `(node, key, targetId)` of every chain node: `actualTagOf(targetId)` = chain node's tag, else `reader.node(id)`'s tag; `EventNotFoundError` is turned into `none` (the target is skipped, "reference events arrive late"), any other error fails; then `backlinkTagMismatch(registry, node.tag, key, actualTag)` gives the declared tags when wrong. All lookups run, then the first mismatch (in chain order) fails as `InvalidBacklinkTag({ eventTag, backlinkKey, targetId, actualTag, expectedTags })`. Undeclared keys are never flagged here. Memory and KV call it before commutativity (Memory 1179, KV 1960); Postgres and Sqlite do not import it and use `backlinkTagMismatch` directly through their own paths (per the import lists; Postgres test `PostgresBatchedLookup.test.ts` uses `backlinkTagMismatch`).

**Concurrency.** None here; all `Effect.forEach` calls are sequential (default concurrency), so lookups of the same id repeat (no memo).

### Tests

`commutativity.test.ts` (explicit paths, narrow, shorthand, builder), `unionCommutativity.test.ts` / `unionCommutativityContract.ts` (union backlinks across stores), `backlinkTag.test.ts` / `backlinkTagContract.ts` (tag enforcement). Direct unit tests of `backlinkPathEntry` or `presentBacklinks`: none found.

### Notes

- The comment at 264 quotes a dated incident of the host application (2026-11-08, `scheduledSurveyAssignment` holding a `QuestionnaireSurveyScheduled` id).
- The module doc says "a store that keeps none (SQLite)"; consistent with the import list.
- `CommutativityNode`/`CommutativityReader` also serve the tag check; naming is narrower than the content.

---

## `Uuid7.ts` (46 lines)

**Purpose.** Mints UUIDv7 strings from Effect's `Clock` and `Random` services, used for sync chain ids and store instance ids. Never for event identity.

**Entry points.** Internal only.

**Imports.** External: `effect` (`Clock`, `Effect`, `Random`). **Imported by.** Source: the four stores (`makeUuid7s` as `generateIds`: Memory 215/218/627, KV 284/298/1537, Postgres 1710/2021, Sqlite 894/1201). Tests: `test/Uuid7.test.ts`. So it IS used now: for the per-store `instanceId` (Memory 218) and the `chainId` of each appended chain.

### Exports

| Symbol | Meaning |
|---|---|
| `formatUuid7(timestampMillis, random: ReadonlyArray<number>): string` | Pure formatter: 48-bit big-endian ms timestamp (`floor`, masked to 48 bits), `random` bytes written to bytes 6 and up, byte 6 masked `0x0f \| 0x70` (version 7), byte 8 masked `0x3f \| 0x80` (variant), hex with dashes. |
| `makeUuid7: Effect<string>` | `Clock.currentTimeMillis` plus ten bytes from `Random.nextIntBetween(0, 255)` via `Effect.replicateEffect`. |
| `makeUuid7s(count): Effect<Array<string>>` | `Effect.replicateEffect(makeUuid7, count)`, sequential. |

### Logic

No monotonic counter: two ids in the same millisecond order randomly. Uses the fiber's `Random` (not `crypto`, for Hermes) and is deterministic under `Random.withSeed`. Not security sensitive.

### Tests

`test/Uuid7.test.ts`: format, version/variant bits, ordering over time, determinism with a seed, count.

### Notes

`makeUuid7` and `formatUuid7` are only used by `makeUuid7s` and the test. The doc mentions Hermes (React Native), the host app's phone runtime.

---

## `DisplayAlias.ts` (69 lines) and `display-alias.ts` (1 line)

**Purpose.** Short user-facing aliases derived from a content-addressed id: 7 to 15 letters from the alphabet `zyxwvutsrqponmlk` (Jujutsu's "reverse hex"), allocated so that a shorter alias is a prefix of a longer one and an issued alias never changes. `display-alias.ts` is the one-line entry point `export * from "./DisplayAlias.js"` so apps can import the aliasing without the rest of the package.

**Entry points.** `index.ts` (`export *`, index.ts:29) and `display-alias.ts` (the `./display-alias` package export, `package.json:96`, `tsup.config.ts:10`).

**Imports.** None (no internal, no external). **Imported by.** Source: `display-alias.ts`, `index.ts`. Tests: `test/DisplayAlias.test.ts`.

### Exports

| Symbol | Meaning |
|---|---|
| `ALIAS_MAX_LENGTH = 15`, `ALIAS_DEFAULT_LENGTH = 7` | Constants. |
| `displayAlias(eventId, length): string` | Candidate alias of the given length (`1..15`, else throws `Error`). |
| `isDisplayAlias(value): boolean` | Matches `^[zyxwvutsrqponmlk]{7,15}$`; a full id starts with `b` so never matches. |
| `allocateAlias(eventId, isHeld, minLength = 7): string` | Shortest prefix of at least `minLength` letters for which `isHeld` is false; throws if all lengths up to 15 are held. |

### Logic

`sourceBits(eventId)` reads characters 5 to 16 of the id (`slice(5, 17)`: 12 base32 characters = 60 bits), mapping each through `BASE32.indexOf`; any other character throws "not a content-addressed event id" (no length check: a shorter id silently yields fewer bits). Rationale: character 0 is the multibase `b`, characters 1 to 3 the constant multihash header, character 4 carries 4 digest bits with the top bit always 0. `displayAlias` takes the top `4 * length` bits in 4-bit groups: letter `i` = `ALPHABET[(bits >> (60 - 4*(i+1))) & 15]`. Uniqueness is the caller's: `isHeld` must reflect everything assigned EARLIER in one total order (the host's display-aliases projector); `allocateAlias` itself is pure and deterministic. `displayAlias(id, n)` for `n < 7` is allowed but `isDisplayAlias` rejects it.

### Tests

`test/DisplayAlias.test.ts`: reference vectors, prefix property, length bounds, alias vs id, allocation, collision growth, exhaustion.

### Notes

- Mentions "the hub" and "display aliases projector" and "scope": host application concepts (the projector that holds the allocation table is not in this package).
- No dependency on anything else, which is why it has its own entry point.

---

## `TransientError.ts` (315 lines)

**Purpose.** Classifies database errors as transient (retry later) or lost-race conflicts (rerun a transaction), and provides retry combinators with backoff schedules. It is Postgres-specific: SQLSTATE codes, `node-postgres` message strings, `effect/sql` error reasons.

**Entry points.** `index.ts` only (`export *`, index.ts:49). Not in `postgres.ts` or the others.

**Imports.** External: `effect` (`Array as Arr`, `Cause`, `Duration`, `Effect`, `Option`, `pipe`, `Predicate`, `Schedule`). No internal imports.
**Imported by.** Source: `RelationalProjector.ts` (`retryTransient`, lines 1254 and 2315), `projector/Runtime.ts` (`isTransientError` at 719, `retryTransient` at 1043), `projector/CatchUp.ts` (`retryConflicts`), `ProjectorSetup.ts` (comment only), `index.ts`. The stores do not use it. Tests: `TransientError.test.ts`, `ProjectorSetup.test.ts`, `projector/BackfillFailure.test.ts` (`isConflictError`, `retryConflicts`, `isRetriedConflict`).

### Exports

| Symbol | Kind | Meaning |
|---|---|---|
| `isTransientError(u, depth = 0)` | fn | Boolean; see rules below. |
| `isTransientCause(cause)` | fn | `!Cause.hasInterruptsOnly(cause)` and some failure or defect is transient. |
| `transientCode(cause)` | fn | `Option<string>`: first transient code found along the `cause` chain of a failure/defect (message-only matches have no code). |
| `transientRetrySchedule` | const | `Schedule.min([exponential("1 second"), spaced("60 seconds")])`, jittered, wrapped by `resetAfter(10 minutes)`. Documented as 1 s doubling capped at 60 s. How `Schedule.min` combines delays is not verified here. |
| `RetryTransientOptions` | interface | `{ label, schedule? }`. |
| `retryTransient(options)` | fn | `(effect) => effect` that retries as long as failures are transient. |
| `isConflictError(u)` | const fn | Deadlock or serialization failure anywhere along `cause`. |
| `isLockTimeoutError(u)` | const fn | `lock_timeout` anywhere along `cause`. |
| `conflictRetrySchedule` | const | `exponential("250 millis")`, jittered, `upTo({ times: 4 })`. |
| `RetryConflictsOptions` | interface | `{ label, schedule?, lockTimeouts? }`. |
| `isRetriedConflict({ lockTimeouts })` | fn | `(error) => isConflictError(error) \|\| (lockTimeouts === true && isLockTimeoutError(error))`. |
| `retryConflicts(options)` | fn | Bounded rerun at a transaction boundary. |

### Internal (non-exported) functions and state

`TRANSIENT_SQLSTATES`, `TRANSIENT_NODE_CODES`, `TRANSIENT_MESSAGES`, `MAX_CAUSE_DEPTH = 8`, `codeIsTransient`, `ownIsTransient`, `failuresAndDefects(cause)` (reasons that are fail or die, from the flat v4 `cause.reasons`), `resetAfter(duration)` (a local polyfill of v3's `Schedule.resetAfter`: wraps `Schedule.fromStep`, keeps `step` and `lastAt` in closure variables per run, and if more than `duration` ms passed since the previous recurrence acquires a fresh step), `CONFLICT_SQLSTATES`, `CONFLICT_REASONS`, `LOCK_TIMEOUT_SQLSTATES`, `LOCK_TIMEOUT_REASONS`, `ownMatches(codes, reasons)`, `alongChain(own)`.

### Logic

**Classification (`isTransientError`).** True when `depth <= 8` (up to 9 links) and the value is an object and any of:
- Its own `code` (string) is in `{ 40P01 deadlock_detected, 40001 serialization_failure, 55P03 lock_not_available, 57P01 admin_shutdown, 57P02 crash_shutdown, 57P03 cannot_connect_now, 53300 too_many_connections }`, or a 5-character code starting `08` (connection exception class), or one of the Node socket codes `ECONNRESET, ECONNREFUSED, ECONNABORTED, ETIMEDOUT, EPIPE, EHOSTUNREACH, ENETUNREACH, EAI_AGAIN`.
- Its own `message` (string) matches any of `/Connection terminated/i`, `/timeout exceeded when trying to connect/i`, `/Client has encountered a connection error/i`, `/Connection ended unexpectedly/i`.
- Its `cause` is transient (recursion, depth + 1).
- Its `errors` array (AggregateError) has a transient member.
The depth cap also stops cyclic cause chains. Messages are matched on any object, not only database errors.

**`isConflictError` / `isLockTimeoutError`** follow ONLY the `cause` chain (not `errors`), matching an own `code` in `{40P01, 40001}` / `{55P03}` or an own `reason._tag` in `{DeadlockError, SerializationError}` / `{LockTimeoutError}` (`effect/sql` reasons).

**`retryTransient`.** `effect.pipe(Effect.sandbox, tapError(log), Effect.retry({ schedule, while: isTransientCause }), Effect.catch(cause => Effect.failCause(cause)))`. Logging: transient causes at WARN with the code (`<label>: transient database error (<code>); will retry with backoff`); interruption silent; anything else at ERROR (`non-transient error; terminating (not retried)`). Retries are unbounded in count (the schedule never stops), so a permanently down database retries forever at the capped interval. Defects are retried when transient.

**`retryConflicts`.** `Effect.tapError` logs WARN `"<label>: lost a lock conflict; retrying"` with annotation `pg_code` (from `transientCode(Cause.fail(error))`, which only finds codes, so `unknown` for a `reason`-tag-only match) and `Effect.retry({ schedule, while: retried })`: bounded to 4 retries, about 4 s of waiting. Typed failures only; defects and interruptions are never retried (doc comment). The retry must be at a transaction boundary.

### Tests

`test/TransientError.test.ts`: SQLSTATEs, class 08, socket and message matches, cause chains, deterministic errors, cyclic chains, `isTransientCause`, `transientCode`, `retryTransient`. `projector/BackfillFailure.test.ts`: `isConflictError`, `retryConflicts`, `isRetriedConflict`. Not tested directly: `resetAfter`, `conflictRetrySchedule` bounds, `isLockTimeoutError`, `errors` arrays in the conflict functions.

### Notes

- Postgres-specific code in a package that also ships SQLite, KV and memory stores; used only by projectors (`RelationalProjector`, `projector/Runtime`, `projector/CatchUp`), never by the stores.
- Label example "Projector Network Model Projector" in a doc comment is application naming.
- `isTransientError`'s doc says "a SqlError, a driver error, or anything wrapping one"; accurate.

---

## `AGENTS.md` (139 lines, in `src/`)

**What it tells agents.** A guide titled "Graph Event Store — Projector Implementation Guide" for the `RelationalProjector` and `FreeRelationalProjector` builders: what a checkpoint (`last_sequence_number`) means (everything up to it is processed or acknowledged irrelevant); relevant vs irrelevant events; a "sync stream" (an unfiltered `subscribeToLatestSequence` subscription fed by PG NOTIFY, throttled to one write per 300 ms, written with `GREATEST` upsert) coordinated with the handler stream by an Effect `Latch` (handler closes it instantly, sync stream waits for it to open); in `RelationalProjector` the latch is automatic, in `FreeRelationalProjector` the developer calls `commitCheckpoint`; common mistakes (a separate "last seen" column, mutable state for coordination, polling, a Semaphore instead of a Latch); `getLag` as `store.getLatestSequenceNumber - checkpoint`.

**Is it accurate?** Partly stale. Still true: both builders exist (`RelationalProjector.ts:547`, `:1645`), `FreeRelationalProjector` has `commitCheckpoint` (`:1452`), `RelationalProjector.ts` uses a `Latch` (`:2017`) and `getLag` (`:111`), `subscribeToLatestSequence` is on the reader (`GraphEventStoreClient.ts:870, 1216`; the KV store makes it die as unsupported, `GraphEventStoreClientKV.ts:2159`). Stale or not matching the code: the "sync stream with a 300 ms throttle and `GREATEST` upsert" is no longer in `RelationalProjector.ts` (grep for `GREATEST`, `throttle` finds nothing there); the code talks about a "gap filler" and a shared feed ("on the feed there is no gap filler", lines 849, 1201), and the newer declared projectors live in `src/projector/` (`Runtime.ts`, `Feed`, `Consumer`, `CatchUp`) which AGENTS.md does not mention. It also says nothing about the registry, ids or nodes, so it does not belong with the "definitions" area and is misleading as the only agent guide in the `src/` folder. Not verified: the Postgres trigger/notify detail ("`event_updates` PG NOTIFY channel").
