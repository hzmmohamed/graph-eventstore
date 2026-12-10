# Declared projector: declaration, intents, emission, setup

The static half of `src/projector/`: how a projector states its tables (a `ddl` tagged template parsed by `pgsql-parser` into a model), how its handlers state their writes (`Intent` values, merged per key by `Combine`, rendered to set-based SQL by `Emit`), and how the schema is brought to the declaration (`Catalog` reads `pg_catalog`, `Diff` plans DDL, `Setup` applies it under a lock and a hash gate).
`Intent`, `Combine`, `Rows`, `Lint`, `SmartTags`, `Ddl` and `internal/ModelTable` are pure; `Parse`, `Declaration` and `Diff` need only the WASM parser; `Emit.execute`, `Catalog`, `Setup`, `Metadata` and `Lookup` need a `SqlClient`.
The runtime half (`Runtime`, `Feed`, `Consumer`, `CatchUp`, `Drain`, `Checkpoint`, `Freshness`, `ReadFreshness`, `Process`, `TieredSemaphore`, `Undecodable`, `testing`) is mapped elsewhere; this file names it only where these modules call into it.

Source root: `packages/graph-eventstore/src/`. All paths below are relative to it. Tests live in `src/test/projector/` (not `test/`).

## How the pieces fit

```
ddl`CREATE TABLE ...`  --Ddl.ts-->  DdlText (branded string, no interpolation)
      |
      v  Parse.parseDeclaration  (pgsql-parser WASM: one CREATE TABLE/INDEX/VIEW/MATVIEW/ENUM)
ParsedStatement { kind, name, ast, text }
      |
      v  Declaration.declare(items)        items come from Builder .table/.index/.view/.enum
ProjectorDeclaration { tables, indexes, views, enums, problems }
      |--> Lint.lint        diagnostics (NAME_MISMATCH, UNKNOWN_FK_TARGET, UNTYPED_COLUMN, VIEW_ORDER, LWW_COLUMNS, NOT_A_CREATE)
      |--> SmartTags.*      PostGraphile comment text and COMMENT ON statements
      '--> Rows.render      generated TypeScript row interfaces

handler(event, ctx) ==> ReadonlyArray<Intent>   (Intent.ts: upsert | delta | delete | undo | restate | raw)
      |
      v  Combine.combine(items)   per-(table,key) merge; raw/sequential split into segments
Batch = Segment[]  (Data | Raw | Sequential)
      |
      v  Emit.render / Emit.execute / Emit.emit   deletes, upserts, undos, deltas as `WITH ... unnest(...)` statements

Catalog.read(schema) + Catalog.renderViews(views)  --pg_catalog-->  CatalogModel, RenderedView
      |
      v  Diff.plan({declaration, catalog, rendered})  ->  DdlPlan { steps, undeclared }  or  DeclarationDriftError
      |
      v  Setup.runSetup  (advisory lock, hash gate, version replay, migrations, escapes, plan, record)

Builder.Projector.for(registry)....build()  ->  Runtime.make(...)  (BuiltRuntimeProjector, runtime half)
```

Nothing in the intent half (`Intent`, `Combine`, `ModelTable`) refers to Postgres. `Emit` is the only module that turns intents into SQL, and it is where the Postgres specifics enter (see Findings).

---

## `projector/index.ts` (94 lines)

**Purpose.** The `graph-eventstore/projector` entry point. It re-exports the declared-projector modules, mostly as namespaces, plus a few types and error classes by name. The header comment names the plan phases (P0.1 to P0.9); these refer to RouteLab planning documents (`docs/plans/2026-10-15-projector-runtime-implementation.md`) that are not in this repository.

**Entry points.** `projector.ts` is `export * from "./projector/index.js"`, so `projector` (the subpath `graph-eventstore/projector`). The root `index.ts` does NOT export `projector/index.ts`; it exports the older `ProjectorSetup.ts`, `RelationalProjector.ts`, `InMemoryProjector.ts`, `ProjectorLease.ts` and `ProjectorTrace.ts` (index.ts:42-48). `projector/testing.ts` is a separate subpath.

**Imports.** Every `projector/*.ts` module listed below (re-exports only). No external packages.
**Imported by.** `projector.ts`. No test imports it.

### Exports

Form is `ns` (`export * as X`), `named` (value), `type` (type-only).

| Line | Symbol | Form | From |
|---|---|---|---|
| 11 | `Projector`, `ProjectorBuilder` | named | Builder |
| 12 | `ProjectorHandler` | type | Builder |
| 13 | `CatchUp` | ns | CatchUp |
| 14 | `CatchUpUnit`, `SetupReport`, `StepBound`, `StepOutcome` | type | CatchUp |
| 15-16 | `Drain`, `Process` | ns | Drain, Process |
| 17 | `ApplyFailed`, `StepFailed` | named | CatchUp |
| 18-20 | `Catalog`, `Checkpoint`, `Combine` | ns | Catalog, Checkpoint, Combine |
| 21 | `Batch`, `BatchItem`, `Segment`, `TableIntents` | type | Combine |
| 22 | `ddl`, `DdlText` | named (`DdlText` is both a type and a value) | Ddl |
| 23 | `Declaration` | ns | Declaration |
| 24-31 | `ColumnModel`, `EnumModel`, `IndexModel`, `ProjectorDeclaration`, `TableModel`, `ViewModel` | type | Declaration |
| 32 | `Diff` | ns | Diff |
| 33-34 | `DdlPlan`, `Step` (type); `DeclarationDriftError` (named) | mixed | Diff |
| 35 | `Emit` | ns | Emit |
| 36-37 | `Feed` (ns), `EventFeed` (named) | | Feed |
| 38-46 | `ConsumerMode`, `ConsumerSettings`, `FeedConfig`, `FeedItem`, `FeedStats`, `FeedTake`, `WindowState` | type | Feed |
| 47 | `Freshness`, `FreshnessRecord`, `Priority`, `Tier` | named | Freshness |
| 48 | `FreshnessRequirement` (= `Freshness` type) | type alias | Freshness |
| 49 | `Freshnesses` | ns | Freshness |
| 50-53 | `TieredSemaphore` (ns), `Consumer` (ns), `BatchPermits` (named), `FeedConsumer` (type) | | TieredSemaphore, Consumer |
| 54 | `Carrier`, `EmitOptions`, `Rendered`, `StatementResult` | type | Emit |
| 55 | `EmitError` | named | Emit |
| 56 | `Intent` | ns | Intent |
| 57 | `del`, `delta`, `insert`, `raw`, `restate`, `stamp`, `undo`, `upsert` | named (functions) | Intent |
| 58 | `Key`, `Stamp` | type | Intent |
| 59-61 | `Lint`, `Lookup` | ns | Lint, Lookup |
| 61 | `AnyEvent`, `Row` | type | Lookup |
| 62 | `Diagnostic` | type | Lint |
| 63-64 | `Metadata` (ns); `CatalogStats`, `DeclarationView`, `LeaseView`, `ProjectorMetadata` (type) | | Metadata |
| 65-66 | `DdlParseError`, `parseDeclaration` (named); `ParsedStatement` (type) | | Parse |
| 67-75 | `ReadFreshnesses` (ns), `ReadFreshness` (named), `EnsureReport`, `ReadRequirement` (= `FreshnessRequirement` of ReadFreshness), `Placement`, `ReadFreshnessShape`, `UnitFreshness` (type) | | ReadFreshness |
| 76-77 | `Rows` (ns); `Ewkt`, `Intents`, `RowsShape`, `RowsSource`, `TableRows`, `Untyped` (type) | | Rows |
| 78-90 | `Runtime` (ns); `BuiltRuntimeProjector`, `Handler`, `HandlerContext`, `HandlerSpec`, `RuntimePhase`, `RuntimeSpec`, `RuntimeStatus`, `LaneItem`, `Tenure` (type); `DeclarationError`, `ProjectorPoisonError` (named) | | Runtime |
| 91-92 | `Setup` (ns); `Escape`, `Migration`, `SetupOutcome` (type) | | Setup |
| 93-94 | `SmartTags`, `Undecodable` | ns | SmartTags, Undecodable |

Not re-exported at all: `Declaration` is reachable only as the namespace `Declaration` (no named functions), `Parse` only by `parseDeclaration` and `DdlParseError`, `Setup`'s `SetupSpec` type, `Lookup.Lookup` (reachable through `Lookup` ns), `internal/ModelTable` (internal). `Combine.Sequential`/`sequential`, `Combine.GroupWrite` etc. are reachable through the `Combine` namespace.

### Notes

- Two names for the intent constructors: `Intent.upsert` (namespace) and top-level `upsert` (line 57). Same functions.
- `Freshness` is exported as a value (the namespace-like object/constants) and `FreshnessRequirement` is its type; `ReadRequirement` is ReadFreshness's own type. Easy to confuse.
- `Drain`, `Process`, `CatchUp`, `Feed`, `Consumer` etc. are in the runtime half and appear here only as re-exports.

---

## `projector/Builder.ts` (324 lines)

**Purpose.** The fluent builder that assembles a declared projector from a sealed event registry: id, name, schema, declaration items, handlers, version, freshness. `build()` hands everything to `Runtime.make` and returns the runtime projector.

**Entry points.** `projector`: `Projector`, `ProjectorBuilder`, type `ProjectorHandler`.

**Imports.** Internal: `EventRegistry` (type), `GraphEventStoreClient` (type `EventStoreReader`), `GraphNode` (type `LiveEventNode`), `Ddl` (type), `Freshness` (type), `Declaration` (value), `Intent` (type), `Lint` (type `LintOptions`), `Lookup` (type `AnyEvent`), `Rows` (value `Rows.intents`), `Runtime` (value `Runtime.make`), `Setup` (types `Escape`, `Migration`). External: `effect`, `effect/Array`, `effect/sql/SqlClient`, `effect/sql/SqlError` (type).
**Imported by.** `projector/index.ts`. Tests: `Builder.pg.test.ts`, `CatchUp.pg.test.ts`, `Freshness.test.ts`, `Rows.test.types.ts`.
**Needs a database.** No. The built value does; the builder itself is pure.

### Exports

| Symbol | Kind | Signature in brief | Meaning |
|---|---|---|---|
| `ProjectorHandler<Reg, Tag>` | type | `(event: LiveEventNode<Reg, Tag>, ctx: HandlerContext) => Effect<ReadonlyArray<Intent>, unknown, EventStoreReader>` | A handler: gets the typed event and a `HandlerContext` (`lookup`, `schema`, `sql`; defined in `Runtime.ts:75`), returns intents. May read the event DAG through the `EventStoreReader` the runtime provides. Error channel is `unknown`. |
| `ProjectorBuilder<Reg, Tags, R, HasId, HasName, HasFreshness, Id>` | class | private constructor `(registry, config)` | Immutable builder; every method returns a new builder (`with`, line 80). Type parameters track the subscribed tag union (`Tags`), the generated row types (`R`), and three flags that gate `build`. |
| `ProjectorBuilder.for(registry)` | static | `(Reg extends SealedEventRegistry) => ProjectorBuilder<Reg>` | Starts a builder. Defaults: `schema "public"`, `description ""`, `version 0`, no items, escapes, migrations, tags or handlers, empty lint options (lines 64-77). |
| `.withId(id)` | method | `<const NewId extends string>` -> `HasId = true` | Projector id; also its checkpoint row key and lease key. Literal type kept in `Id`. |
| `.withName(name)` | method | -> `HasName = true` | Display name. Required. |
| `.withSchema(schema)` | method | | Postgres schema of the declaration; created at first start. |
| `.description(text)` | method | | Free text. |
| `.version(n)` | method | | Bump to truncate the declared tables and replay from sequence 0 (handled by `Setup.runSetup`). |
| `.withWideEventContext(fn)` | method | `fn(event) => Effect<Record<string, unknown>, unknown, EventStoreReader>` | Extra wide-event fields per event, merged over a batch by the runtime. Stored through a cast (see Notes). |
| `.external({tables?, types?})` | method | | Appends to `lint.knownExternalTables` / `lint.knownTypes` so `@foreignKey` targets and column types outside the projector pass lint. |
| `.enum(name, values, {comment?})` | method | | Adds a `Declaration.enumType` item. |
| `.table(name, ddl, options?)` | method | `name: keyof R & string`, `ddl: DdlText`, `TableOptions` | Adds a table item. `name` is restricted to generated row types when `.rows<R>()` was called. |
| `.reference(name, ddl, options?)` | method | | Same as `.table`; comment says "a table other projections' shards read; in phase 0, the same as `.table`". |
| `.index(ddl)` | method | | Adds an index item. |
| `.view(name, ddl, options?)` | method | | Adds a view or materialized view item. |
| `.escape(run)` | method | `run: (sql) => Effect<unknown, SqlError>` | Setup step outside the declaration, run before the diff in the setup transaction. Stored as `{ text: run.toString(), run }`; the function source is what the setup hash sees. |
| `.migration(from, sql)` | method | `sql: DdlText` | SQL run inside setup when upgrading from version `from`. |
| `.rows<R2>()` | method | type-only | Fixes the generated row type `R` (no runtime effect: `with({})`). |
| `.freshness(f)` | method | `Freshness` -> `HasFreshness = true` | Latency requirement (`Freshness.INTERACTIVE`, `.NEAR`, `.ANALYTIC`, `Freshness.of(duration)`). Required for `build`. |
| `.batchSize(n)` | method | | Events per batch; default is `PROJECTOR_BATCH_SIZE` env else 1,000 (the default is applied in `Runtime.ts`, `batchSizeFromEnv`). |
| `.events(tags)` | method | `<const T extends ReadonlyArray<TagOf<Reg>>>` | Declares the subscribed tags and resets `handlers` to `{}`. Sets `Tags = T[number]`. |
| `.on(tag, handler, {sequential?, bulk?})` | method | `Tag extends Tags` | Registers the handler for one subscribed tag. `sequential`: the runtime flushes the batch before it and runs the event alone. `bulk`: events of the tag arrive in sync bursts; the batch takes its transaction permit one priority lower. A second `.on` for the same tag replaces the first. |
| `.build()` | method | `this` must have `HasId`, `HasName`, `HasFreshness` all `true` (the `this` parameter collapses to `never` otherwise) -> `BuiltRuntimeProjector<Id>` | Runs `Runtime.make({...})`. |
| `Projector` | const | `{ for: ProjectorBuilder.for, intents: Rows.intents }` | The usual entry. `Projector.intents<R>()` gives the typed intent constructors. |

### Internal (non-exported) functions and state

- `TagOf<Reg>` (line 22): `keyof Reg["events"] & string`.
- `Config<Id>` (line 30): the builder's data record (id, name, schema, description, version, items, escapes, migrations, tags, handlers, lint, optional wideEventContext, batchSize, freshness).
- `with(patch)` (line 80): copy-with-patch; the only way a builder changes.

### Logic

- **What the built value is.** `build()` (line 279) throws a plain `Error` if `id` or `name` is `undefined` (the `this` type already prevents this; the throws are the runtime backstop). It builds the handler map as `Object.fromEntries` over `config.tags`: a tag with no `.on` gets `{ run: () => Effect.succeed([]) }`, so every declared tag is subscribed and an unhandled one writes nothing (line 293-298). It calls `Runtime.make` with `id, name, description, schema, registry, declaration: config.items, handlers, version, escapes, migrations`, `lint` (schema defaults to the builder's schema when not set), and the optional `wideEventContext`, `batchSize`, `freshness`. The result is `BuiltRuntimeProjector<Id>` (runtime half; carries `status`, `declaration`, `eventTags`, `schema`, `id`, `name`, `description`, `version`, and the units the drain and feed use).
- **Handler signature.** A handler receives the event node (`LiveEventNode<Reg, Tag>`, so payload and backlinks are typed) and `{ lookup, schema, sql }`. `lookup.row(table, key)` reads a committed row, `lookup.event(id)` and `lookup.ancestor(event, tag)` read the DAG (see `Lookup.ts`). It returns an array of `Intent`; with `.rows<R>()` the intents are built with `Projector.intents<R>()`.
- **How tags are declared.** `.events([...])` fixes the tag union and clears prior handlers; `.on(tag, ...)` is then limited to those tags. The runtime builds one lineage filter per tag (`makeLineageEventFilter(registry, tag, { tracesTo: {} })`, `Runtime.ts`).
- **Immutability.** Items, escapes and migrations are appended by array copy. `.external` merges lint arrays.

### Tests

`Builder.pg.test.ts` (builder, catalog diff, `.version`, metadata; needs Postgres via `PROJECTOR_IT=1`), `CatchUp.pg.test.ts`, `Freshness.test.ts` (freshness gate), `Rows.test.types.ts` (type-level, `.rows<R>()`). Not tested: `withWideEventContext`, `batchSize` (not verified), `reference` distinctly, the plain-`Error` throws in `build`.

### Notes

- Two cast sites with explanatory comments (lines 127-135 and 264-271): handlers and the wide-event context are stored erased as `AnyEvent`-based functions in a homogeneous record because of a TypeScript assignability limit ("confirmed by removing the cast (TS2322)"). Safe because `Runtime` dispatches a handler only to events with its tag.
- `escape` identity is `run.toString()`: the setup hash depends on the compiled function text, so a bundler or minifier change re-runs setup (and `Setup.modelHash` deliberately excludes escapes for that reason).
- `reference()` is a pure alias for `table()`.
- The `ProjectorBuilder.version(n)` name shadows nothing but reads like a property; `description(...)` has no `with` prefix while `withId/withName/withSchema` do.

---

## `projector/Ddl.ts` (16 lines)

**Purpose.** The `ddl` tagged template and its branded string type. A declaration must be a literal: interpolation is a compile error, so what the parser, the lint and the hash see is exactly the source text.

**Entry points.** `projector`: `ddl`, `DdlText` (type and value).

**Imports.** `effect` (`Brand`). **Imported by.** `Builder` (type), `Declaration` (type), `Parse` (type), `index`. Tests: many (`Builder.pg`, `CatchUp.pg`, `Ddl.test.types`, `Declaration`, `Diff`, `Emit.pg`, `Emit`, `Feed.pg`, `FeedLoad.pg`, `Parse`, `Rows`, `Runtime.pg`, `Undecodable.pg`).
**Needs a database.** No. Pure.

### Exports

| Symbol | Kind | Signature | Meaning |
|---|---|---|---|
| `DdlText` | type + const | `string & Brand.Brand<"DdlText">`; value is `Brand.nominal<DdlText>()` | Constructor with no check. |
| `ddl` | function | `(strings: TemplateStringsArray, ...values: never[]) => DdlText` | `DdlText(String.raw({ raw: strings.raw }, ...values))`. |

### Logic

`...values: never[]` makes any `${}` a type error. The text is taken from `strings.raw`, so a backslash in an `E'...'` literal reaches Postgres as written (no JS escape processing). `values` is empty at run time, so `String.raw` just joins the raw strings.

### Tests
`Ddl.test.types.ts` (three `@ts-expect-error` cases: interpolation, plain string to `DdlText`). Runtime behaviour of raw text is not directly tested (not verified).

### Notes
`DdlText` is nominal only; `Builder.migration(from, sql: DdlText)` accepts it, but `Setup.Migration.sql` is `string`, and `Parse.parseDeclaration` accepts `DdlText | string`.

---

## `projector/Parse.ts` (308 lines)

**Purpose.** Parses one declaration statement with `pgsql-parser` (libpg_query compiled to WASM, Postgres's own grammar), classifies it, and offers AST helpers and two normal forms (expressions and qualified index statements) used by the catalog diff.

**Entry points.** `projector`: `DdlParseError`, `parseDeclaration`, type `ParsedStatement`. The AST helpers (`field`, `list`, `str`, `svals`, `unwrap`, `deparse`, `isNode`, `normaliseExpression`, `qualifiedIndex`) are not exported from the entry point.

**Imports.** Internal: `Ddl` (type). External: `effect`, `effect/Array`, `pgsql-parser` (`deparseSync`, `loadModule`, `parseSync`).
**Imported by.** `Catalog`, `Declaration`, `Diff`, `Runtime` (type), `Setup` (type), `index`. Tests: `Diff.test.ts`, `Parse.test.ts`.
**Needs a database.** No. It needs the WASM module (loaded once, asynchronously, on first parse).

### Exports

| Symbol | Kind | Signature | Meaning |
|---|---|---|---|
| `AstNode` | type | `Readonly<Record<string, unknown>>` | libpg_query JSON node. |
| `isNode(v)` | fn | `unknown => v is AstNode` | Non-null, non-array object. |
| `field(node, key)` | fn | `=> Option<AstNode>` | The child object at `key`. |
| `list(node, key)` | fn | `=> ReadonlyArray<AstNode>` | The child array filtered to objects; `[]` when absent. |
| `str(node, key)` | fn | `=> Option<string>` | String child. |
| `svals(nodes)` | fn | `=> ReadonlyArray<string>` | `{ String: { sval } }` values from a name list. |
| `unwrap(node)` | fn | `=> Option<[kind, body]>` | The single key of a `{ Kind: body }` node. |
| `deparse(node)` | fn | `=> string` | `deparseSync` (cast, since the library's param type is stricter). |
| `StatementKind` | type | `"table" \| "index" \| "view" \| "materialized_view" \| "enum"` | |
| `ParsedStatement` | interface | `{ kind, name, ast, text }` | `ast` is the statement body (`CreateStmt`, `IndexStmt`, `ViewStmt`, `CreateTableAsStmt`, `CreateEnumStmt`). |
| `DdlParseError` | tagged error | `{ kind: "NOT_A_CREATE" \| "SYNTAX", reason, text }` | The only error these functions fail with. |
| `parseDeclaration(text)` | fn | `(DdlText \| string) => Effect<ParsedStatement, DdlParseError>` | Parse and classify exactly one statement. |
| `normaliseExpression(text)` | fn | `string => Effect<string>` | Canonical deparsed form of an expression; never fails (unparsable text is returned trimmed). |
| `qualifiedIndex(text, schema, {concurrently})` | fn | `=> Effect<string, DdlParseError>` | A declared `CREATE INDEX` rewritten with `concurrent`, `if_not_exists: true`, and the table schema-qualified. |

### Internal

- `initialised` (line 77): `Effect.runSync(Effect.cached(Effect.promise(() => loadModule())))`. Module-level; the WASM load happens at the first `statements()` call, once per process, and the `Effect.runSync` at import time only builds the cached effect.
- `shapes` (line 113): per statement kind, how to name it and what refuses it.
- `refuse`, `flag`, `ifNotExists`, `relationName`, `classify`, `statements`, `selectTarget`, `notACreate`.

### Logic

- **Accepted statements** (`shapes`, line 113): `CreateStmt` (table), `IndexStmt` (index), `ViewStmt` (view), `CreateTableAsStmt` only when `objtype === "OBJECT_MATVIEW"` (materialized view), `CreateEnumStmt` (enum). Exactly one statement in the text (`stmts.length === 1`, else "exactly one statement expected, found N"); an empty parse is "an empty statement".
- **Rejected (all `NOT_A_CREATE`):** any other statement kind (COMMENT ON, DO, ALTER, CREATE TABLE AS that is not a matview, ...); `IF NOT EXISTS` on table, index, matview; `CONCURRENTLY` on an index; an unnamed index (needs a name for the diff); `OR REPLACE` on a view; a statement that names nothing; any schema-qualified name ("the projector binds its schema at run time"). For enums, a name list longer than one is treated as schema-qualified and refused.
- **Syntax errors**: `parseSync` throws; mapped to `DdlParseError{ kind: "SYNTAX", reason: message }`.
- **Normal forms.** `normaliseExpression` wraps the text as `SELECT (<text>)`, parses it, takes the first target's `val` node and deparses it. A catalog default or index predicate printed by `pg_get_expr` and a declared one compare equal after this when they mean the same ("grouping parentheses, whitespace and keyword case go; casts the server adds stay"). `qualifiedIndex` rewrites the `IndexStmt` AST and deparses it.
- Errors: `DdlParseError` is typed. Parser exceptions are captured by `Effect.try`; a `loadModule()` rejection would be a defect (`Effect.promise`).

### Tests
`Parse.test.ts`: accepted shapes (generated columns, `day_of_week[]`, geometry/geography, partitions, EXCLUDE, partial/GIST/unique-expression indexes, window-function views, matviews, enums) and refusals (COMMENT ON, DO, ALTER, two statements, IF NOT EXISTS, OR REPLACE, qualified names, CONCURRENTLY, unnamed index, CTAS, syntax error). `normaliseExpression` and `qualifiedIndex` are exercised through `Diff.test.ts`.

### Notes
- `Parse.test.ts` fixtures are RouteLab-flavoured (`demand_periods`).
- `isNode`/`field`/`list`/`str` are reused by `Declaration.ts` but not part of the public entry.
- The comment "`IF NOT EXISTS` ... idempotence is the builder's job" is accurate: the diff makes things idempotent by reading the catalog, not by `IF NOT EXISTS`.

---

## `projector/Declaration.ts` (627 lines)

**Purpose.** The declaration model. It turns builder items (`Table`, `Index`, `View`, `Enum`) into `TableModel`, `IndexModel`, `ViewModel`, `EnumModel` by parsing the DDL text, and attaches the options (comments, PostGraphile smart tags, last-writer-wins stamp groups, restated groups, touch column, delta/undo, unchecked). The model is what `Lint`, `SmartTags`, `Emit`, `Diff`, `Rows`, `Metadata` and the setup hash read.

**Entry points.** `projector`: namespace `Declaration` (everything below), and types `ColumnModel`, `EnumModel`, `IndexModel`, `ProjectorDeclaration`, `TableModel`, `ViewModel`.

**Imports.** Internal: `Ddl` (type), `Lint` (type `Diagnostic`), `Parse` (value). External: `effect`, `effect/Array`.
**Imported by.** `Builder`, `Catalog` (type), `Diff` (type), `Emit`, `Lint`, `Lookup` (type), `Metadata` (type), `Rows`, `Runtime`, `Setup` (type), `SmartTags` (type), `index`. Tests: `Declaration`, `Diff`, `Emit.pg`, `Emit`, `Feed.pg`, `FeedLoad.pg`, `Freshness`, `Rows`, `Runtime.pg`, `Undecodable.pg`.
**Needs a database.** No. `declare` is an `Effect` only because parsing is async-initialised.

### Exports

Option types (what the author writes beside the DDL):

| Symbol | Kind | Fields |
|---|---|---|
| `ForeignKeyTag` | interface | `columns`, `references` (`"schema.table (cols)"`), `fieldName?`, `foreignFieldName?` |
| `OmitTag` | type | `true` (renders `@omit`) or a list (`@omit create,update,delete`) |
| `SmartTagSpec` | interface | `omit?`, `primaryKey?` (list), `unique?` (list of lists), `foreignKey?` (list of `ForeignKeyTag`), `name?` |
| `ColumnSpec` | interface | `comment?`, `omit?`, `rename?` (PostGraphile `@name`) |
| `LwwGroup` | type | `string` (group name; stamp columns `<g>_at`, `<g>_event`) or `{ group, at, event }` (own stamp column names) |
| `TableOptions` | interface | `comment?`, `tags?: SmartTagSpec`, `columns?: Record<name, string \| ColumnSpec>`, `lww?: LwwGroup[]`, `restated?: string[]`, `touch?: string`, `deltas?: { undo: boolean }`, `unchecked?: boolean` |
| `ViewOptions` | interface | `comment?`, `tags?`, `columns?` |

Models:

| Symbol | Kind | Fields |
|---|---|---|
| `ColumnModel` | interface | `name`, `pgType` (as `format_type` prints it), `nullable`, `default?`, `generated?` (deparsed), `comment?`, `omit?`, `rename?` |
| `TableModel` | interface | `name`, `statementName`, `columns`, `primaryKey`, `uniques`, `checks` (deparsed), `partitioned`, `comment?`, `tags`, `lww` (group names), `stamps` (group to `{at,event}` columns), `restated`, `touch?`, `deltas?`, `unchecked`, `text` (the DDL), `addedColumns` (stamp columns the model adds) |
| `IndexModel` | interface | `name`, `table`, `columns` (names, or `(expr)`), `opclass` (per column, `null` = default), `predicate?`, `unique`, `method` (default `btree`), `text` |
| `ViewModel` | interface | `name`, `statementName`, `text` (the deparsed query), `dependsOn` (range tables), `materialized`, `comment?`, `tags`, `columns` (`{name} & ColumnSpec`) |
| `EnumModel` | interface | `name`, `values`, `comment?` |
| `ProjectorDeclaration` | interface | `tables`, `indexes`, `views`, `enums`, `problems: Diagnostic[]` |
| `DeclarationItem` | type | union tagged `Table`/`Index`/`View`/`Enum` (what the builder collects) |

Functions and constants:

| Symbol | Signature | Meaning |
|---|---|---|
| `KNOWN_COLUMN_TYPES` | `HashSet<string>` | The 16 base types the emitter carries: text, character varying, integer, bigint, smallint, numeric, double precision, real, boolean, date, time without time zone, timestamp with time zone, jsonb, uuid, geometry, geography. |
| `table`, `index`, `view`, `enumType` | item constructors | Plain object builders. |
| `normaliseType(typeName)` | `AstNode => string` | A `TypeName` node as `format_type` prints it (aliases mapped: int/int4/integer to `integer`, int8 `bigint`, int2 `smallint`, bool `boolean`, float8 `double precision`, float4 `real`, varchar `character varying`, bpchar `character`, decimal `numeric`, timestamptz/timestamp/time/timetz spelled out; typmods appended; `[]` per array dimension; PostGIS subtype names recased: `Point` etc.). |
| `baseType(pgType)` | `string => string` | Strips `[]` and trailing `(...)`. |
| `rangeTables(query)` | `AstNode => string[]` | Relations a query reads, minus CTE names, deduplicated; `schema.name` when qualified. |
| `declare(items)` | `=> Effect<ProjectorDeclaration>` | Parses every item; never fails. |

### Internal

`tableModel` (341), `indexModel` (468), `viewModel` (521), `collect` (494; every node of a kind), `expecting` (557; parse and check the kind), `declareItem` (580), `notACreate` (552), `typmodText` (295), `TYPE_NAMES`, `SPATIAL_SUBTYPES`, `columnSpec`, `withSpec`, `constraintsOf`, `exprText`, `keysOf`.

### Logic

- **Table model.** From `CreateStmt.tableElts`: columns from `ColumnDef` (name, normalised type, `nullable` = not NOT NULL, not PRIMARY KEY (column or table constraint), `default` and `generated` deparsed from `CONSTR_DEFAULT` / `CONSTR_GENERATED` `raw_expr`). Primary key = column-level PRIMARY KEY columns then table-level PRIMARY KEY keys. Uniques = column-level `CONSTR_UNIQUE` then table-level. CHECKs deparsed (column then table). `partitioned` = the statement has `partspec`. `statementName` is what the statement creates; `name` is what the author declared; `Lint` reports a mismatch.
- **Stamps and groups.** `lww` groups are named strings or `{group, at, event}`. For a string group `g`, `<g>_at TIMESTAMPTZ NOT NULL` and `<g>_event TEXT NOT NULL` are added to the model unless the DDL already declares them (`addedColumns`); added stamp columns and declared ones carrying a named group's names get `omit: true` and a default comment `Stamp of the act that set <g>.` (overridable by `columns` spec). A group with its own `{at, event}` names must have those columns in the DDL (checked by lint `LWW_COLUMNS`, not added). `restated` groups are carried through unchanged: they have no stamp columns; the emitter writes them unconditionally. `touch` names a TIMESTAMPTZ column the emitter maintains as the greatest stamp time. `deltas: { undo }` marks numeric delta columns; `undo: true` gives the table a `<table>__applied` contribution log. `unchecked: true` skips lint rules (except name rules) and the diff.
- **Keys.** Primary key is read from the DDL, not declared separately; `Emit.checkKey` requires an intent's key columns to equal it as a set.
- **Index model.** `columns` are `IndexElem.name` or `(deparsed expr)`; `opclass` the last name of the opclass list or `null`; `predicate` from `whereClause`; `unique`; `method` from `accessMethod`, default `btree`; `table` from the relation.
- **View model.** `text` is the deparsed `query` node (libpg_query canonical form); `dependsOn` from `rangeTables`; `materialized` from the statement kind; options pass through.
- **Validation here** is only "can this item be parsed as the expected kind": `.table` expects `table`, `.index` expects `index`, `.view` expects `view` or `materialized_view`; otherwise a `NOT_A_CREATE` diagnostic is placed in `problems` (message `<slot> takes <kinds>, got a <kind> statement`); parse errors become `NOT_A_CREATE` with `syntax error: ` prefix for `SYNTAX`. All other rules are in `Lint`.
- Enums are not parsed: `.enum(name, values)` builds the model directly (the `CREATE TYPE` text is generated by `Diff`).

### Tests
`Declaration.test.ts`: reads a demand-periods declaration (types, nullability, generated column, key), lww stamp column addition, a coverage-targets declaration (composite keys, view range tables), smart tag rendering, and every lint rule. Not covered by name: `normaliseType` aliases beyond those used, `touch`, `restated`, `deltas` at the model level (covered via `Emit.test.ts`).

### Notes
- The comment on `TableOptions.touch` claims it "equals what an `updated_at = GREATEST(...)` beside each guarded write gives, in any arrival order"; in `Emit`, a write that loses every group guard is skipped entirely, so `touch` is not raised by it. Equivalent only if a losing write cannot carry a larger stamp time than the winner's, which holds when stamps compare by time first.
- `SmartTagSpec` and `ColumnSpec.omit/rename` are PostGraphile concepts in the core declaration model (see Findings).
- Test fixtures and doc comments refer to `DemandPeriodsProjector.ts:118` and `CoverageTargetsProjector.ts:565` in the old app (`Declaration.test.ts`, via the SmartTags tests).

---

## `projector/Lint.ts` (295 lines)

**Purpose.** Static checks on a `ProjectorDeclaration`. Returns a list of `Diagnostic`; empty means clean. Also hosts `orderViews`, the dependency ordering reused by `Diff`.

**Entry points.** `projector`: namespace `Lint`, type `Diagnostic`.

**Imports.** `Declaration` (value: `baseType`, `KNOWN_COLUMN_TYPES`; types). External: `effect`, `effect/Array`.
**Imported by.** `Builder` (type), `Declaration` (type), `Diff` (value `orderViews`), `Runtime`, `index`. Test: `Declaration.test.ts`.
**Needs a database.** No. Pure.

### Exports

| Symbol | Kind | Meaning |
|---|---|---|
| `DiagnosticKind` | type | `NOT_A_CREATE`, `NAME_MISMATCH`, `UNKNOWN_FK_TARGET`, `UNTYPED_COLUMN`, `VIEW_ORDER`, `LWW_COLUMNS`, `COMMENT_DRIFT`, `MISSING_SHARD_COLUMN`, `PARTITION_KEY` |
| `Diagnostic` | interface | `{ kind, detail, declaration }` (`declaration` = the table/view/index name) |
| `LintOptions` | interface | `schema?`, `knownExternalTables?`, `knownTypes?` |
| `orderViews(views)` | `=> Result<ViewModel[], string[]>` | Views ordered so each follows the views it reads; failure carries the cycle path. DFS with a path, `HashMap` by name. |
| `lint(declaration, options?)` | `=> Diagnostic[]` | `problems`, then name rules, FK rules, type rules, LWW rules per checked table, view order. |

### Logic: every rule

1. `NOT_A_CREATE` (from `declare`, passed through `declaration.problems`).
2. `NAME_MISMATCH` (`nameRules`, line 98), three forms: a table or view whose statement creates a different name than declared; an index on a table that is neither a declared table nor a declared materialized view; a view that reads a relation that is not a declared table, matview or view ("a projector reads only its own schema"). Applies to all tables including `unchecked`.
3. `UNKNOWN_FK_TARGET` (`foreignKeyRules`, line 157): each `tags.foreignKey[].references` must match `^\s*(?:schema\.)?table\s*\(cols\)\s*$`; if the schema is absent or equals `options.schema` the table must be a declared table or view; else `schema.table` must be in `knownExternalTables`. Checked tables and all views.
4. `UNTYPED_COLUMN` (`typeRules`, line 207): `baseType(column.pgType)` must be in `KNOWN_COLUMN_TYPES` or a declared enum name or `knownTypes`. Checked tables only.
5. `LWW_COLUMNS` (`lwwRules`, line 235): for each lww group, the `at` column must exist and be `timestamp with time zone NOT NULL`, the `event` column `text NOT NULL`.
6. `VIEW_ORDER` (line 272): a cycle among declared views.

`COMMENT_DRIFT`, `MISSING_SHARD_COLUMN` and `PARTITION_KEY` are declared in `DiagnosticKind` but produced nowhere in `src/` (grep: only the type member and a header comment; "from the shard declaration (P1.1)" is not implemented here).

### Tests
`Declaration.test.ts` `describe("lint")`: NOT_A_CREATE, NAME_MISMATCH, UNKNOWN_FK_TARGET, UNTYPED_COLUMN, VIEW_ORDER, LWW_COLUMNS. Not tested: the matview-index case (not verified).

### Notes
- Unused diagnostic kinds as above.
- `lint` does not check that `restated`/`touch`/`tags.primaryKey` columns exist; `Emit` fails later with `UNKNOWN_COLUMN`.
- The FK rule matches only the `@foreignKey` smart tag, so it is a PostGraphile-specific check (see Findings).

---

## `projector/SmartTags.ts` (94 lines)

**Purpose.** Renders PostGraphile "smart tag" comment text and the `COMMENT ON` statements for tables, views and their columns. A smart tag is a line starting with `@` inside a Postgres object comment that PostGraphile reads to change its GraphQL schema (hide fields, declare a foreign key it cannot see, rename).

**Entry points.** `projector`: namespace `SmartTags`.

**Imports.** `Declaration` (types). External: `effect`, `effect/Array`.
**Imported by.** `Diff`, `Metadata`, `index`. Tests: `Declaration.test.ts`, `Diff.test.ts`.
**Needs a database.** No. Pure string rendering.

### Exports

| Symbol | Signature | Meaning |
|---|---|---|
| `foreignKeyLine(fk)` | `ForeignKeyTag => string` | `@foreignKey (a, b) references s.t (c)`, then `\|@fieldName x`, `\|@foreignFieldName y` joined by `\|`. |
| `render(model)` | `Pick<TableModel \| ViewModel, "tags" \| "comment"> => string` | Newline-joined: `@omit[ list]`, `@primaryKey a,b`, one `@unique a,b` per set, one `foreignKeyLine` per FK, `@name x`, then the free-text comment. Empty string when nothing. |
| `renderColumn(column)` | `ColumnSpec => Option<string>` | `@omit`, `@name x`, comment; `None` when empty. (`@foreignKey` is table-level so it is not rendered on columns.) |
| `literal(text)` | `string => string` | `E'...'` with `\`, `'` and newline escaped. |
| `statements(schema, model)` | `{kind:"table", table} \| {kind:"view", view} => string[]` | `COMMENT ON TABLE\|VIEW\|MATERIALIZED VIEW "schema"."name" IS <literal or NULL>` (always, so a removed comment is cleared), then one `COMMENT ON COLUMN` per column with text. |

### Internal
`omitLine` (22), `keyList` (28; joins with `,` and no space, because PostGraphile v5 splits `@primaryKey` / `@unique` on `,` without trimming), `tagLines` (37), `quoteIdent` (63; a private copy of `Emit.quoteIdent`).

### Logic
Pure functions. The tag order is fixed: omit, primaryKey, unique, foreignKey, name, then comment. `Diff` uses `render`/`renderColumn`/`literal` to build and compare comments (`commentStep`); `Metadata.declarationView` uses them for display. `statements` is not called by any `src` module other than tests (grep) (the diff builds its own comment steps).

### Tests
`Declaration.test.ts` `describe("SmartTags")`: table comments (including a quote and three foreign keys), column comments with stamps omitted, `@omit` alone, `@name` with no comment.

### Notes
The doc comment says the comments are what "every imperative projector writes by hand today", referring to the app's old projectors. `SmartTags.statements` appears unused outside tests.

---

## `projector/Intent.ts` (210 lines)

**Purpose.** The intent algebra: the values a handler returns. An intent describes a write to a declared table without saying how it is applied. Also the key type, the last-writer-wins stamp and its order.

**Entry points.** `projector`: namespace `Intent` (everything), and top-level `del`, `delta`, `insert`, `raw`, `restate`, `stamp`, `undo`, `upsert`, types `Key`, `Stamp`.

**Imports.** External: `effect` (`DateTime`, `Order`, `Effect` type), `effect/Array`, `effect/sql/SqlClient` (type), `effect/sql/Statement` (type).
**Imported by.** `Builder` (type), `Combine`, `Emit` (type), `Lookup`, `Rows`, `Runtime` (type), `index`, `internal/ModelTable`. Tests: `Builder.pg`, `CatchUp.pg`, `Combine`, `Emit.pg`, `Emit`, `Feed.pg`, `FeedLoad.pg`, `Rows.test.types`, `Runtime.pg`, `Undecodable.pg`.
**Needs a database.** No. Pure at runtime; `Raw` and `Restate` carry types from `effect/sql`.

### Exports

Types: `EventId = string`; `TableName = string`; `KeyValue = string | number | boolean | null`; `Key = Readonly<Record<string, KeyValue>>` (the primary-key columns and values); `KeyString = string` (canonical JSON of a key); `Values = Readonly<Record<string, unknown>>`; `AddVector = Readonly<Record<string, number>>`; `Stamp = { at: DateTime.Utc, event: EventId }`; `RestateContext = { sql }`.

Intent shapes:

| Type | Fields | Exact meaning |
|---|---|---|
| `Upsert` (`kind: "upsert"`) | `table`, `key`, `set`, `stamp`, `group`, `insert?` | Last-writer-wins by stamp, per attribute group. `set` holds the group's columns (groups own disjoint columns). `insert` holds insert-only columns (`created_at`, `defined_by`): written when the row is created, never updated. An upsert without `insert` never creates a row: on a missing row it is a miss, counted by the emitter. |
| `Delta` (`"delta"`) | `table`, `key`, `add`, `event` | Adds to numeric columns. Applied once per `(event, key)`: a second delta from the same event on the same key is a duplicate and ignored. |
| `Delete` (`"delete"`) | `table`, `key`, `stamp` | Removes the row. Within a batch the stamp orders it against upserts of the same key. |
| `Undo` (`"undo"`) | `table`, `key`, `of` | Subtracts what the delta of event `of` contributed to the key. Needs the table to declare `deltas: { undo: true }`. |
| `Restate` (`"restate"`) | `table`, `key`, `run(ctx: {sql}) => Effect<DataIntent[], unknown>` | Recompute a key (or scope) from the rows: runs after the batch's data intents, in the same transaction, once per `(table, key)`, and returns more data intents. |
| `Raw` (`"raw"`) | `sql: Statement<unknown>`, `writes: TableName[]`, `flagged: true` | An unbatched statement with the tables it writes declared; runs in event order with the batch flushed before and after. "Flagged in the metadata". |
| `DataIntent` | `Upsert \| Delta \| Delete \| Undo` | The ones `Combine` merges. |
| `Intent` | `DataIntent \| Restate \| Raw` | |

Values and functions:

| Symbol | Signature | Meaning |
|---|---|---|
| `StampOrder` | `Order<Stamp>` | `at` first, then `event` by string order. A total order. |
| `stampMax`, `stampGreaterThan`, `stampLessThanOrEqualTo` | derived from `StampOrder` | `stampGreaterThan` is unused outside this file. |
| `stamp(event)` | `{occurredAt, id} => Stamp` | The stamp of an event: its `occurredAt` and its id. |
| `ROW_GROUP` | `"row"` | The group of an upsert with no explicit group. |
| `keyString(key)` | `Key => string` | `JSON.stringify` of the key's entries sorted by column name (so `[["id","k1"]]`). |
| `upsert(table, key, set, at, {group?, insert?})` | `=> Upsert` | `group` defaults to `ROW_GROUP`. |
| `insert(table, key, values, at)` | `=> Upsert` | An upsert with `set: {}` and `insert: values`: "a row created once and never updated (`INSERT ... ON CONFLICT DO NOTHING`)". On a table that does not declare group `row`, the group writes nothing. |
| `delta(table, key, add, event)` | `=> Delta` | |
| `del(table, key, at)` | `=> Delete` | `delete` is reserved. |
| `undo(table, key, of)` | `=> Undo` | |
| `restate(table, key, run)` | `=> Restate` | |
| `raw(sql, {writes})` | `=> Raw` | `flagged` is always `true`. |

There is no standalone `stamp` intent: `stamp` (exported at the entry point) builds a `Stamp` from an event, and `Stamp` is a type. The brief's "stamp" intent is the `stamp` field of `Upsert`/`Delete`.

### Logic: last-writer-wins and the stamp
The stamp of a write is `(occurredAt, event id)`. `StampOrder` compares `at` by `DateTime.Order` (milliseconds in JS), then `event` by `Order.String` (code-unit order). SQL compares `(at, event COLLATE "C")` as a row value (see `Emit`): the same order for ASCII ids. Because event ids are content hashes (hex), ties on `at` are broken deterministically in any process.
A `Key` must name exactly the table's primary-key columns; `Emit.checkKey` enforces it (`KEY_MISMATCH`). Key values are JSON scalars; `KeyString` equality drives merging in `Combine`.

### Tests
`Combine.test.ts` (through the algebra), `Emit.test.ts`, `Rows.test.types.ts`; no direct `Intent.test.ts`.

### Notes
- Stale comments: `Delete` says "or the table carries a tombstone (P0.4)", but no tombstone exists anywhere in `Emit` or `Declaration` (grep `tombstone`: only this comment). A delete is an unconditional keyed DELETE, so a later batch holding an older upsert with an `insert` part would recreate the row.
- `RestateContext` comment "Lookups join in P0.5" is stale: only `sql` is provided to `run`; lookups are available in the handler context instead.
- `Undo` comment says "(phase 1 emission)" while `Emit` implements it.
- `EventId` comment "P0.8 narrows it to the registry's branded ids": it is still `string`.

---

## `projector/Combine.ts` (373 lines)

**Purpose.** Merges a batch's intents per `(table, key)` before emission, because Postgres rejects a multi-row `INSERT ... ON CONFLICT DO UPDATE` that hits one row twice, and an `UPDATE ... FROM` with two source rows for one target applies one arbitrarily. The merge is defined so that applying the combined batch equals applying the intents one by one (`internal/ModelTable` is that reference).

**Entry points.** `projector`: namespace `Combine`; types `Batch`, `BatchItem`, `Segment`, `TableIntents`.

**Imports.** `Intent` (value: `keyString`, `stampLessThanOrEqualTo`, `stampMax`, `StampOrder`; types). External: `effect` (`Chunk`, `HashMap`, `HashSet`, `Match`, `Option`, `pipe`), `effect/Array`, `effect/Order`.
**Imported by.** `Emit`, `Runtime`, `index`, `internal/ModelTable` (type). Tests: `Combine.test.ts`, `Emit.pg.test.ts`, `Emit.test.ts`.
**Needs a database.** No. Pure.

### Exports

| Symbol | Kind | Meaning |
|---|---|---|
| `GroupWrite` | interface | `{ stamp, set }` |
| `InsertPart` | interface | `{ stamp, values }` |
| `CombinedUpsert` | interface | `{ key, groups: HashMap<group, GroupWrite>, insert: Option<InsertPart> }` |
| `CombinedDelta` | interface | `{ key, contributions: HashMap<EventId, AddVector>, undos: HashSet<EventId> }` |
| `CombinedDelete` | interface | `{ key, stamp }` |
| `TableIntents` | interface | `{ upserts, deltas, deletes }`, each `HashMap<KeyString, ...>` |
| `Sequential` | interface | `{ kind: "sequential", ref: unknown }` |
| `sequential(ref)` | fn | Builds a `Sequential` marker. |
| `BatchItem` | type | `Intent \| Sequential` |
| `Segment` | type | `{_tag:"Data", tables: HashMap<TableName, TableIntents>, restates: Chunk<Restate>} \| {_tag:"Raw", raw} \| {_tag:"Sequential", ref}` |
| `Batch` | type | `ReadonlyArray<Segment>` |
| `mergeTable(a, b)` | fn | `a` then `b` for one table. |
| `merge(a, b)` | fn | `a` then `b` for batches: fuses the last segment of `a` and the first of `b` when both are `Data`. |
| `combine(items)` | fn | `Arr.reduce(items, [], (acc, item) => merge(acc, [single(item)]))`. |
| `sumContributions(delta)` | fn | Column sums over a combined delta's contributions. |
| `describe(batch)` | fn | A plain, sorted JSON-able view (tests, logs). |

### Internal
`emptyTable`, `pruneUpsert` (124), `laterGroupWrite` (132), `mergeUpsert` (135), `mergeDelta` (150), `upsertOrElse`, `singletonTable` (224), `restateId` (267; `table + "\0" + keyString`), `mergeData` (269), `single` (289), `dataOf` (303), `emptyBatch`, `noSums`, `sortedEntries`, `stampJson`.

### Logic: the merge algebra, exactly

Each intent becomes a singleton `Segment` (`single`), and `combine` folds `merge` over them. `merge` fuses two `Data` segments at the seam; `Raw` and `Sequential` segments never fuse, so they split the batch into segments in arrival order. Within a `Data` segment, per table, per `KeyString`:

- **Upserts.** Per group the write with the greater stamp wins (`laterGroupWrite`: `b` replaces `a` only when strictly greater, so equal stamps keep the earlier one, and a total order means equal stamps imply the same event). `insert` is `Option.orElse(a.insert, b.insert)`: the first upsert carrying an insert part keeps it (the defining event). Groups merge independently, so two groups on one key both survive.
- **Deltas.** `contributions` keyed by event id; the same event twice counts once (`HashMap.has(acc, event)` keeps the first). An event in `a.undos` is not re-added by `b` (`mergeDelta` line 153). `b.undos` remove the event's contribution from the result and are unioned into `undos` (so the undo stands and is emitted).
- **Deletes.** Keyed by key; merging two keeps the greater stamp.
- **Delete versus upsert.** A delete drops every upsert part (each group write, and the insert part) whose stamp is `<=` the delete stamp (`pruneUpsert`; `None` when nothing is left). Pruning is applied in both directions (a's upserts by b's deletes, b's upserts by a's deletes), so the result does not depend on which came first; the surviving parts are emitted after the delete (emission order: deletes first).
- **Restates.** Deduplicated by `(table, key)` keeping the first requester's position (`Chunk.some(restateId)`).
- **Raw, sequential.** Never combined. `Raw` becomes a `Raw` segment; `Sequential` a `Sequential` segment (marker with a `ref`). The runtime flushes the batch to emission at every such segment, which gives "flush before and after". In the current runtime the `Sequential` segment kind is not produced by `Runtime.ts` (it splits events into runs itself with `runsOf`, `Runtime.ts:304`, and its `emitSegment` treats a `Sequential` segment as a no-op, `Runtime.ts:419`). `combine`'s only producer of `Sequential` is the tests.

**Laws and conditions.** Stated once in the header (lines 26-33): stamps are a total order; groups own disjoint columns; an upsert carrying `insert` reaches its key before any other intent on that key (the defining event comes first, causally), and a delete is stamped after it. Under these, `merge` is associative, `combine` is a fold of `merge` over singletons, so `merge(combine(a), combine(b))` equals `combine(a ++ b)`.
**What commutes:** upserts of different groups; upserts of one group (stamp decides); deltas of different events; deltas and deletes of different keys; any intents on different keys or tables. **What does not:** a delta and an undo of the same event commute only because the undo wins in either order (the delta is dropped either way) but the undo is retained; a delete against an upsert commutes only through the stamps, and not at all if the conditions fail (an upsert with an insert part stamped before a delete that arrives first would be pruned, whereas the sequential model would recreate it: excluded by the "defining event first" condition). `Raw` and sequential items never commute with anything and fix segment boundaries. Restates run after the segment's data.

### Tests: laws checked (`Combine.test.ts`, fast-check, 500 runs each, generators respect the stated conditions; five keys; stamps tie on `at` often)
1. Sequential equivalence: `applyBatch(rows0, combine(xs))` equals `applyAll(rows0, xs)` (with the contribution log) for random starting rows.
2. Idempotence: `combine(xs ++ xs)` applied equals `combine(xs)` applied.
3. Split invariance: structurally, `describe(merge(combine(a), combine(b)))` equals `describe(combine(xs))` for any split; applied, two batches in sequence equal one.
4. Undo is the inverse of the delta it undoes, in one batch or across two (visible rows equal the starting rows).
Examples: two groups on one key survive; the later stamp wins regardless of arrival order (ties fall to the event id); a delete older than a later upsert loses to it and a newer one drops it; restates are deduped in first-requester order; a `sequential` item splits into `Data, Sequential, Data` segments.
Not tested: `Raw` segment ordering against data (no property), `sumContributions` (covered by `Emit.test.ts`), the stated conditions being violated.

### Notes
- Header comment claims `ctx.pending` uses the reference model in "P1.5": no `pending` exists in `src/projector` (grep).
- `Sequential` is a runtime-unused segment kind (see above); `describe` has a case for it.
- `GroupWrite.stamp.at` precision: `DateTime` milliseconds; SQL `timestamptz` microseconds. A tie in SQL on `at` only occurs for identical ms-truncated values.

---

## `projector/internal/ModelTable.ts` (227 lines)

**Purpose.** The in-memory reference model of the intent algebra: the sequential semantics every combined batch must equal. Used by the property tests (and, according to the comment, by a planned `ctx.pending`).

**Entry points.** Internal only (not exported from any entry point).

**Imports.** `Combine` (types), `Intent` (value `keyString`, `StampOrder`; types). External: `effect` (`HashMap`, `HashSet`, `Match`, `Option`, `pipe`), `effect/Array`, `effect/Order`.
**Imported by (src).** None. **Tests.** `Combine.test.ts`, `Emit.pg.test.ts`.
**Needs a database.** No. Pure.

### Exports

`LwwPart { groups: HashMap<group, GroupWrite>, insert: Values }`, `ModelRow { key, lww: Option<LwwPart>, contributions: HashMap<EventId, AddVector>, undone: HashSet<EventId> }`, `Model = HashMap<TableName, HashMap<KeyString, ModelRow>>`, `empty`, `apply(model, intent)`, `applyBatch(model, batch)`, `applyAll(model, intents)`, `rows(model, {log?})`.

### Logic (the reference semantics)
- upsert: on a missing row, creates it only when the intent carries `insert`; on an existing row writes its group when the stamp is greater than the group's current stamp (a group not yet present is written). Insert-only columns of an existing row are kept.
- delete: removes the LWW part (unconditionally; the stamp is not checked).
- delta: adds the event's vector once; ignored if the event is already applied or undone.
- undo: removes the event's contribution and records it undone; an undo that arrives first records it, so a late delta is ignored.
- restate, raw, sequential: not modelled (`model` returned unchanged).
- `applyBatch(model, batch)` applies a combined batch in emission order: per `Data` segment and per table, deletes, then upserts, then deltas (undos first inside each delta entry). `Raw` and `Sequential` segments are skipped. Note the model applies tables of a segment in `HashMap` iteration order, but tables are independent here.
- `rows(model, {log})` renders a sorted plain view: the LWW columns with `<group>_at` (epoch ms) and `<group>_event`, the summed counters (`counters: null` when none), and with `log` the applied and undone event lists. A row exists while it has an LWW part or a counting contribution.

### Tests
Used as the oracle in `Combine.test.ts` and `Emit.pg.test.ts` (compares emitted SQL results against the model).

### Notes
- This is the nearest thing to an in-memory table applier in the library. It is not a general `Table` implementation: it ignores columns not named by intents, key schemas, column typing, restates, raw statements, `touch`, restated groups and stamp-less groups.
- Located under `internal/` and unreachable from the package, though it defines the algebra's semantics.

---

## `projector/Rows.ts` (239 lines)

**Purpose.** Row types from the declaration. A generator script (outside this repo: `apps/projectors-runner/scripts/generate-rows.ts`) calls `Rows.render` to write one TypeScript interface per projector (a `RowsShape`); a projector passes it to the builder with `.rows<R>()` and takes typed intent constructors from `Rows.intents<R>()`. A wrong column, a key that is not the key, or a delta on a non-numeric column then fails to compile.

**Entry points.** `projector`: namespace `Rows`; types `Ewkt`, `Intents`, `RowsShape`, `RowsSource`, `TableRows`, `Untyped`.

**Imports.** `Declaration` (value `baseType`; types), `Intent` (value; types `Key`, `Restate`, `Stamp`). External: `effect` (type `Brand`). The graph lists `graph-eventstore/projector` as an external import, but that string appears only inside the generated-file template (line 234); nothing is imported.
**Imported by.** `Builder`, `index`. Test: `Rows.test.ts` (and `Rows.test.types.ts` through the builder).
**Needs a database.** No. Pure.

### Exports

| Symbol | Kind | Meaning |
|---|---|---|
| `Ewkt` | type | `string & Brand<"Ewkt">`: a PostGIS value as EWKT text (`SRID=4326;POINT(31.2 30.0)`). |
| `TableRows` | interface | `{ row: object, key: string, numeric: string, groups: string }`: writable row type, key column names (union), numeric column names, group names. |
| `RowsShape<R>` | type | `{ readonly [T in keyof R]: TableRows }`. |
| `Untyped` | interface | Index-signature rows: any table, any column. The default `R`. |
| `KeyOf`, `SetOf`, `NumericOf` | types | Key columns of a table, partial row, numeric add vector. |
| `Intents<R>` | interface | Typed `upsert`, `insert`, `delta`, `del`, `undo`, `restate`. `restate`'s key is the untyped `Key`. |
| `intents<R>()` | fn | Returns the constructors; each casts to the `Intent` types and calls `Intent.*`. |
| `RowsSource` | interface | `{ id, declaration, externalEnums? }` |
| `render(sources)` | fn | `string`: the generated file. |

### Logic: rendering
Per table (unchecked tables skipped; generated columns omitted): `row` lists each column as `readonly name: TS`, `| null` if nullable. TS type by base type: integers, double, real to `number`; `numeric` to `string` (since only INTEGER_TYPES map to `number`); boolean to `boolean`; `timestamp with time zone` to `DateTime.Utc`; `jsonb` to `unknown`; geometry and geography to `Ewkt`; a declared or external enum to its literal union; everything else (text, uuid, date, time, varchar) to `string`; `ReadonlyArray<...>` per array dimension. `key` = union of primary key names; `numeric` = non-key, non-array columns of integer or numeric types (so `numeric` columns are delta-able but typed `string` in `row`, an inconsistency); `groups` = lww and restated group names. The file header names `apps/projectors-runner/scripts/generate-rows.ts` and `pnpm --filter @routelab/projectors-runner generate:rows` in the emitted text.

### Tests
`Rows.test.ts` (render output for a toy declaration), `Rows.test.types.ts` (compile-time `@ts-expect-error` cases).

### Notes
- RouteLab leftover in a generated artifact: the template's header and import line (`graph-eventstore/projector`) name the app's script and package.
- The `numeric` rows mismatch above: `numeric` columns are in `numeric` (delta may add a `number`) but `row` types them `string`.

---

## `projector/Emit.ts` (855 lines)

**Purpose.** Renders a combined segment's data into SQL statements and runs them. It is the only module that knows how intents become Postgres statements. One statement per (table, kind, shape) with N rows, shipped as arrays (`unnest`) or a JSON recordset, never one statement per row.

**Entry points.** `projector`: namespace `Emit`; types `Carrier`, `EmitOptions`, `Rendered`, `StatementResult`; named `EmitError`.

**Imports.** Internal: `Combine` (value `sumContributions`; types), `Declaration` (value `baseType`; types), `Intent` (types). External: `effect` (`Data`, `DateTime`, `Effect`, `Result`, `HashMap`, `Metric`, `Option`, `pipe`), `effect/Array`, `effect/Order`, `effect/sql/SqlClient`, `effect/sql/SqlError` (type).
**Imported by.** `RelationalProjector`, `Catalog` (`quoteIdent`), `CatchUp`, `Diff` (`appliedLogDdl`, `appliedLogName`, `quoteIdent`), `Lookup` (`arrayCast`, `arrayParam`, `quoteIdent`), `Runtime`, `Setup`, `index`, `testing`. Tests: `CatchUp.pg`, `Emit.pg`, `Emit`, `RelationalProjectorDateTime.pg`.
**Needs a database.** `render` is pure (returns `Result`). `execute` and `emit` need `SqlClient`.

### Exports

| Symbol | Kind | Signature | Meaning |
|---|---|---|---|
| `EmitError` | tagged error | `{ table, reason, detail }`; `reason`: `UNDECLARED_TABLE`, `UNKNOWN_COLUMN`, `UNDECLARED_GROUP`, `KEY_MISMATCH`, `UNDO_WITHOUT_LOG`, `NO_PRIMARY_KEY` | Typed failure of rendering. |
| `StatementKind` | type | `"delete" \| "upsert" \| "update" \| "undo" \| "delta"` | |
| `Rendered` | interface | `{ table, kind, text, params, rows }` | One statement. |
| `StatementResult` | interface | `{ table, kind, rows, touched, missed }` | What running it reported. |
| `Carrier` | type | `"auto" \| "unnest" \| "recordset"` | |
| `EmitOptions` | interface | `{ carrier?: Carrier }` | Default `auto`. |
| `quoteIdent(name)` | fn | | `"` doubling. |
| `arrayCast(pgType)` | fn | | The `$n::<type>[]` cast; `text[]` for spatial types. |
| `recordType(pgType)` | fn | | Column type in a `jsonb_to_recordset` list; `text` for spatial. |
| `bindableArray(elements)` | fn | `=> unknown` | Native array or a Postgres array literal string (see Logic). |
| `arrayParam(pgType, values)` | fn | | `bindableArray` over values converted by `paramValue`. |
| `appliedLogName(table)` | fn | | `<table>__applied`. |
| `appliedLogDdl(table)` | fn | `=> string[]` | `CREATE TABLE IF NOT EXISTS` and `COMMENT` for the contribution log. |
| `stampColumnsOf(model, group)` | fn | `=> [at, event]` | Declared stamp columns, else `<g>_at`, `<g>_event`. |
| `render(declared, tables, options?)` | fn | `=> Result<Rendered[], EmitError>` | Pure rendering of a segment. |
| `upsertMisses` | `Metric.counter` | name `projector_upsert_misses` | Counts misses; attributes `projector`, `table`. |
| `execute(rendered, {projector})` | fn | `=> Effect<StatementResult[], SqlError, SqlClient>` | Runs statements in order on the current connection. |
| `emit(declared, tables, options)` | fn | `=> Effect<StatementResult[], EmitError \| SqlError, SqlClient>` | `render` then `execute`. |

### Internal
`source` (178: builds the `unnest` or recordset sub-select), `wrap` (77: spatial wrapping), `plain` (87), `paramValue` (95), `inferredElementType` (111), `literalElement` (129), `columnOf`, `columnsOf`, `primaryKey`, `checkKey` (233), `tupleEq` (244), `keyColumns` (255), `numericColumns` (265), `NUMERIC` (263), `returning` (289), `renderDeletes` (295), `Signature`/`signatureOf` (324-338), `newer` (346), `renderUpsertGroup` (351), `renderUpserts` (519), `keyJson` (544), `renderDeltas` (552), `renderUndos` (655), `literal` (714), `parentsOf` (721), `depthOf` (734).

### Logic

**Carriers.** A statement's source rows are a sub-select with columns already wrapped:
- `unnest`: `SELECT <wrapped r.col AS col, ...> FROM unnest($1::int[], $2::text[], ...) AS r("a", "b")`; one array parameter per column; type cast from `arrayCast` (`baseType + "[]"`, `text[]` for geometry/geography).
- `recordset`: `SELECT ... FROM jsonb_to_recordset($1::jsonb) AS r("a" integer, "b" text, ...)`; one JSON parameter (array of row objects, `DateTime` as ISO text, `null` for missing). Chosen when `carrier = "auto"` and any column is an array type, or forced.
- Spatial columns travel as EWKT text and are wrapped `ST_GeomFromEWKT(x)` (geometry) or `ST_GeogFromText(x)` (geography).
- jsonb columns in the `unnest` path are `JSON.stringify`ed; `DateTime` become ISO strings.
- `bindableArray`: the driver `@effect/sql-pg` 4.1.1 infers an array parameter's element OID from its values and throws if elements disagree (int4 and float8, int4 and int8) or if all are null. If values have mixed inferred types (none "other") or are all null, the array is sent as a Postgres array literal string `{"a","b",NULL}` instead, which the server parses against the placeholder's cast. The comment cites a production backfill on 2026-11-06.

**Ordering within a segment (`render`).** Every table's depth in the foreign-key forest is computed from `@foreignKey` smart tags (`parentsOf`: the target table name in `references`, only if declared and not self; cycles cut). Output order: all deletes (children first, i.e. descending (depth, name)), then all upserts (parents first), then per table undos followed by deltas (parents first). Tables not declared are `EmitError UNDECLARED_TABLE`.

**Delete** (`renderDeletes`), one statement per table:
```sql
WITH d AS (DELETE FROM "t" AS t USING (SELECT r."id" AS "id" FROM unnest($1::text[]) AS r("id")) AS u
           WHERE t."id" = u."id" RETURNING 1)
SELECT count(*)::int AS touched, 0 AS missed FROM d
```
Composite keys compare as row values `(t."a", t."b") = (u."a", u."b")`. The statement carries no stamp: a delete is unconditional by key.

**Upsert** (`renderUpserts`). Upserts of one table are grouped by *signature* (sorted insert column names and each group's sorted column names), sorted by the signature JSON, one statement per signature. A group that writes no column and is not a declared lww/restated group is the insert-only upsert's and is dropped; a group with columns that is in neither `lww` nor `restated` is `UNDECLARED_GROUP`. Source columns: key, the insert-only columns, then for each group its columns plus (if stamped) `<g>_at` and `<g>_event` from the write's stamp, then the touch column (the greatest stamp time among the key's writes) unless some other column covers it.
Stamp comparison (`newer`, line 346):
```sql
(incoming."g_at", incoming."g_event" COLLATE "C") > (t."g_at", t."g_event" COLLATE "C")
```
a row-value compare: time first, event id bytewise.
- *Insert form* (some upsert in the signature has an `insert` part):
```sql
WITH w AS (INSERT INTO "t" AS t ("id", "created_at", "name", "name_at", "name_event", "basis_at", "basis_event")
  SELECT u."id", u."created_at", u."name", u."name_at", u."name_event", '-infinity'::timestamptz, ''
  FROM (<source>) AS u
  ON CONFLICT ("id") DO UPDATE SET "name" = EXCLUDED."name", "name_at" = EXCLUDED."name_at", "name_event" = EXCLUDED."name_event"
  WHERE (EXCLUDED."name_at", EXCLUDED."name_event" COLLATE "C") > (t."name_at", t."name_event" COLLATE "C")
  RETURNING 1)
SELECT count(*)::int AS touched, 0 AS missed FROM w
```
(`incoming` is `EXCLUDED` in the insert form and `u` in the update form.) Stamped lww groups of the table that this statement does not write get the stamp `'-infinity'::timestamptz` and `''` in the insert list, so any later real write beats them. With two or more written groups the assignments become `CASE WHEN <newer for that group> THEN incoming.col ELSE t.col END` per column and the `WHERE` is the OR of the groups' `newer` tests. If any written group is `restated` (no stamp), no `WHERE` is added and those columns are assigned unconditionally. If nothing is written (insert-only), the conflict clause is `DO NOTHING`. Insert-only columns are never in the `SET` list. The `touch` column is `GREATEST(t.col, EXCLUDED.col)`.
- *Update form* (no insert part): a miss on a missing row is counted:
```sql
WITH u AS (<source>), w AS (UPDATE "t" AS t SET <assignments from u> FROM u
   WHERE t."id" = u."id" AND (<guard>) RETURNING 1)
SELECT (SELECT count(*) FROM w)::int AS touched,
       (SELECT count(*) FROM u WHERE NOT EXISTS (SELECT 1 FROM "t" AS t WHERE t."id" = u."id"))::int AS missed
```
Only rows that do not exist are "missed"; rows that exist and lose the guard are neither touched nor missed. If nothing is to be written and nothing inserted: `SELECT 0 AS touched, 0 AS missed`.

**Delta** (`renderDeltas`; combined deltas with at least one contribution). Columns added are the union of the `add` keys (must be declared columns, else `UNKNOWN_COLUMN`), sorted.
- Without `deltas: {undo: true}`: contributions are summed per key (`sumContributions`):
```sql
WITH w AS (INSERT INTO "t" AS t ("id","n","m") SELECT "id","n","m" FROM (<source>) AS u
           ON CONFLICT ("id") DO UPDATE SET "n" = t."n" + EXCLUDED."n", "m" = t."m" + EXCLUDED."m" RETURNING 1)
SELECT count(*)::int AS touched, 0 AS missed FROM w
```
A delta on a missing row inserts a row containing only key and the added columns (other NOT NULL columns without defaults would fail). Exactly-once delivery then rests on the checkpoint.
- With undo log: one source row per `(key, event)` pair plus `__event`, `__key` (JSON of the key with sorted names), `__delta` (JSON of the vector):
```sql
WITH u AS (<source>),
     logged AS (INSERT INTO "t__applied" (event_id, key, delta) SELECT u.__event, u.__key, u.__delta FROM u
                ON CONFLICT (event_id, key) DO NOTHING RETURNING event_id, key),
     sums AS (SELECT u."id", sum(u."n") AS "n" FROM u JOIN logged l ON l.event_id = u.__event AND l.key = u.__key GROUP BY u."id"),
     w AS (INSERT INTO "t" AS t (...) SELECT ... FROM sums ON CONFLICT ("id") DO UPDATE SET ... RETURNING 1)
SELECT count(*)::int AS touched, 0 AS missed FROM w
```
Only pairs the log did not already hold are added (redelivery and "undone earlier" are both ignored by `DO NOTHING`).
- Log DDL (`appliedLogDdl`):
```sql
CREATE TABLE IF NOT EXISTS "t__applied" (
  event_id TEXT NOT NULL, key JSONB NOT NULL, delta JSONB, undone_at TIMESTAMPTZ,
  PRIMARY KEY (event_id, key))
COMMENT ON TABLE "t__applied" IS E'@omit\nContribution log of t: what each event added per key, and whether it was undone'
```

**Undo** (`renderUndos`; one source row per `(key, event)`; fails `UNDO_WITHOUT_LOG` if the table does not declare `deltas.undo`). One statement: `prev` (log rows not yet undone with a delta), `marked` (insert or update the log row with `undone_at = now()`; an undo that arrives before its delta inserts `delta NULL, undone_at now()`, so the late delta is ignored), `s` (per key sums of `prev.delta->>col` over every non-key numeric column), `remaining` (keys that still have an applied, un-undone contribution outside this batch's undos), `gone` (DELETE the row for keys with no remaining contribution), and `w` (UPDATE each remaining key subtracting the sums). `touched` = updated + deleted rows. Comment: "a key left with no applied contribution loses its row, as in the model". Key matching uses `(s.key->>'col')::<pgType>`, a JSON round trip.

**Execution** (`execute`): `Effect.forEach` over statements, sequentially, each `sql.unsafe(text, params).withoutTransform`; result `touched`, `missed` from row 0 (`Number(...)`). When `missed > 0`, `upsertMisses` is incremented by `missed` with attributes `projector` and `table`. Transaction scope is the caller's. `emit` renders (a `Result` lifted into the Effect error channel) then executes. Errors: `EmitError` (typed, from rendering) and `SqlError`. No retries or swallowing here.

### Tests
`Emit.test.ts` (pure rendering: demand-periods insert form and update form, composite-key delta table and logged table with an undo, refusals: undeclared group, wrong key, undo without a log); `Emit.pg.test.ts` (against Postgres with `PROJECTOR_IT=1`: batches equal the `ModelTable` result, arrays through recordset, PostGIS as EWKT, mixed number columns through `unnest`, upsert miss counting, carrier timing at N = 1,000); `CatchUp.pg.test.ts`, `RelationalProjectorDateTime.pg.test.ts` use pieces. Not tested: `restated` groups with `touch`, the `CASE` assignments for several stamped groups in SQL (not verified), cross-batch delete-then-older-upsert behaviour.

### Notes
- `Emit` imports nothing from `Parse`, `Catalog`, `Lint`; `Catalog`, `Diff` and `Lookup` import `quoteIdent` etc. from here (a general SQL-quoting helper living in the emitter).
- Duplicates: `literal` (714) equals `Diff.literal` (96); both differ from `SmartTags.literal` (E'' form). `quoteIdent` is also private in `SmartTags.ts:63` and `ProjectorSetup.ts`. `keyJson` (544) repeats `keyString`'s sort.
- `NUMERIC` (263) repeats `Rows.NUMERIC_TYPES`.
- Comment on `bindableArray` cites a dated production incident (2026-11-06) and "GPS coordinates, accuracies and speeds".
- `depthOf` is exponential in pathological FK graphs (no memoisation; cycle cut by path). Fine for tens of tables.

---

## `projector/Catalog.ts` (337 lines)

**Purpose.** Reads a schema's live structure from `pg_catalog` into a model comparable with the declaration, and renders declared views through the server so a view compares by meaning, not spelling.

**Entry points.** `projector`: namespace `Catalog`.

**Imports.** `Declaration` (type `ViewModel`), `Emit` (`quoteIdent`), `Parse` (`normaliseExpression`). External: `effect`, `effect/Array`, `effect/sql/SqlClient`, `effect/sql/SqlError` (type).
**Imported by.** `Diff` (type), `Setup`, `index`. Test: `Diff.test.ts`.
**Needs a database.** Yes (`SqlClient`).

### Exports
`CatalogColumn { name, pgType, nullable, default: Option, generated: Option, comment: Option }` (default and generated normalised), `CatalogTable { name, columns, primaryKey, uniques, comment }`, `CatalogIndex { name, table, columns, opclass, predicate, unique, method, valid, constraint }`, `CatalogView { name, materialized, definition, columns, comment, columnComments: HashMap }`, `CatalogEnum { name, values, comment }`, `CatalogModel { tables, indexes, views, enums }` (all `HashMap` by name), `empty`, `read(schema)`, `RenderedView { definition, columns }`, `renderViews(views)`.

### Logic: what is read
Five queries, each with `$1 = schema`, run sequentially on the current connection:
- `RELATIONS`: `pg_class` joined to `pg_namespace`, `relkind IN ('r','p','v','m')`, with `obj_description` and `pg_get_viewdef(oid, true)` for views and matviews.
- `COLUMNS`: `pg_attribute` (not dropped, `attnum > 0`) with `format_type(atttypid, atttypmod)`, `attnotnull`, `attgenerated`, `pg_get_expr(adbin, adrelid)` from `pg_attrdef`, `col_description`.
- `CONSTRAINTS`: `pg_constraint` of types `p` and `u` with ordered column names via `unnest(conkey) WITH ORDINALITY`.
- `INDEXES`: `pg_index` with `indisunique`, `indisvalid`, access method, `pg_get_expr(indpred)`, per key column `pg_get_indexdef(indexrelid, k, true)` for `k` in `1..indnkeyatts` (so INCLUDE columns are excluded), the opclass names (`NULL` for the default opclass), and whether a `pg_constraint` is backed by it (`conindid`).
- `ENUMS`: `pg_type` with `typtype = 'e'`, labels ordered by `enumsortorder`.
Expressions (defaults, generated, predicates, non-trivial index columns) are put through `Parse.normaliseExpression` so they compare to the declared ones. An index column that is a bare lowercase identifier or a quoted identifier is unquoted; anything else is normalised as an expression. Columns with `attgenerated <> ''` have their expression in `generated`, others in `default`.
`renderViews`: for each non-materialized declared view, in a `sql.withTransaction` (a savepoint inside the setup transaction) it creates `CREATE TEMPORARY VIEW zz_projector_render_<i> AS <view.text>`, reads `pg_get_viewdef('pg_temp.<name>'::regclass, true)` and the columns' `format_type`, then drops the temp view. Any failure (the view reads something that does not exist yet) is turned into `None` with `Effect.option` and the diff treats the view as changed. Needs `search_path` set to the schema so unqualified names in `view.text` resolve.

### Tests
`Diff.test.ts` builds `CatalogModel` values by hand and plans against them; the SQL queries are exercised by `Builder.pg.test.ts` (Postgres, `PROJECTOR_IT=1`). The queries themselves have no test without a database.

### Notes
- `Catalog.empty` has no importer other than the model default (`Diff.test.ts`, not verified).
- The temp view name is index-based; a failed creation inside the savepoint is rolled back, which is why each runs in its own `withTransaction`.
- Triggers, sequences, functions, check constraints, foreign keys, partitions, and ownership are not read; check constraints in the declaration are therefore not diffed.

---

## `projector/Diff.ts` (712 lines)

**Purpose.** The catalog diff: given the declaration, the live catalog and the server-rendered declared views, computes the DDL steps that bring the schema to the declaration, or the drift that stops it. It never touches the database.

**Entry points.** `projector`: namespace `Diff`; types `DdlPlan`, `Step`; named `DeclarationDriftError`.

**Imports.** `Catalog` (types), `Declaration` (types), `Emit` (`appliedLogDdl`, `appliedLogName`, `quoteIdent`), `Lint` (`orderViews`), `Parse` (`normaliseExpression`, `qualifiedIndex`; type `DdlParseError`), `SmartTags`. External: `effect`, `effect/Array`.
**Imported by.** `Metadata`, `Runtime` (type), `Setup`, `index`. Tests: `Builder.pg.test.ts`, `Diff.test.ts`.
**Needs a database.** No; pure given a `CatalogModel`. (It needs the WASM parser through `Parse`.)

### Exports
`StepKind` (`create`, `add`, `alter`, `drop`, `replace`, `comment`); `Step { phase: "transaction" | "concurrent", kind, object, sql, index?: { name, table, plain } }`; `DdlPlan { steps, undeclared }`; `DeclarationDriftError { projectorId, schema, drift: string[] }` (message lists the drift lines and tells the author to bump `.version(n)` with `.migration(from, sql)` for a type change); `isCommentsOnly(plan)`; `describe(plan)` (one line per step: `[concurrent] kind object`); `plan({projectorId, schema, declaration, catalog, rendered})` `=> Effect<DdlPlan, DeclarationDriftError | DdlParseError>`.

### Logic: every `Step` kind and what counts as drift

| Change | Step(s) |
|---|---|
| enum not in catalog | `create`: `CREATE TYPE "s"."e" AS ENUM ('a', ...)`, then a comment step |
| enum values are the catalog's values plus a suffix | `add` per new value: `ALTER TYPE ... ADD VALUE IF NOT EXISTS 'v'`; comment step if the comment differs |
| table not in catalog (unchecked tables skipped) | `create` with the declaration's own DDL text (unqualified; relies on `search_path`), then `create` `ALTER TABLE ... ADD COLUMN <def>` for each `addedColumns` stamp column, then comment steps (table comment, each column that has one) |
| column added | `add`: `ALTER TABLE "t" ADD COLUMN "c" <type> [GENERATED ALWAYS AS (...) STORED] [DEFAULT ...] [NOT NULL]` |
| column dropped (in catalog, not declared) | `drop`: `ALTER TABLE ... DROP COLUMN`; the table is marked *reshaped* |
| NOT NULL dropped | `alter`: `... DROP NOT NULL` |
| default changed (and not generated) | `alter`: `SET DEFAULT <expr>` or `DROP DEFAULT` |
| table or column comment/smart-tag differs | `comment`: `COMMENT ON TABLE\|COLUMN ... IS E'...'` or `NULL` |
| contribution log of an undoable delta table missing | `create` (the `CREATE TABLE IF NOT EXISTS` of `appliedLogDdl`) and `comment` |
| index on a table created in this plan | `create` `index.text` as written, in the transaction |
| index missing, or differs (invalid, table, unique, method, columns, opclass, predicate) | phase `concurrent`: optional `drop` `DROP INDEX CONCURRENTLY IF EXISTS "s"."i"`, then `create` with `CREATE INDEX CONCURRENTLY IF NOT EXISTS ... ON "s"."t"` (`qualifiedIndex`), carrying `index: {name, table, plain}` where `plain` is the non-concurrent form for an empty table |
| index in the catalog on a declared table, not declared, and not backed by a constraint | `drop` concurrent |
| view not in catalog | `create`: `CREATE [MATERIALIZED] VIEW "v" AS <text>` + comments |
| view rendered by the server equals the catalog's (definition and columns) | nothing (comments only) |
| view's columns only appended (same prefix) | `replace`: `CREATE OR REPLACE VIEW` |
| view changed otherwise, reads a reshaped table, or reads a rebuilt view; matview vs view changed; rendering failed | `drop` (dependents first, reverse dependency order) and `create` again (dependency order) |
| materialized view present | compared as `same` (its text is not diffed; only presence and kind) |

Order of `steps` (`plan`, line 692): enum non-comment steps, view drops, table non-comment steps, undo-log creation, in-transaction index creation, view creates (non-comment), enum comments, table comments, view comments, then the concurrent steps (drops of changed indexes, undeclared-index drops, then creates).

**Drift (no plan; `DeclarationDriftError` with every line collected):**
- enum values are not a prefix-extension of the catalog's (a value removed or reordered);
- a column's `pgType` differs from the catalog's (string compare of `format_type` text);
- NOT NULL added to an existing column;
- a generated expression changed (compared after normalisation);
- a NOT NULL column without default or generation added to an existing table;
- primary key columns differ (compared as ordered, comma-joined);
- the sorted set of unique constraints differs;
- views read each other in a cycle.
Not drift (left alone and reported in `undeclared`): any table or view in the schema not declared, except the known names `projection_checkpoints`, `projection_setup`, `projection_undecodable_events` and the `__applied` logs of declared undoable tables. CHECK constraints, foreign keys, and partitioning are not compared.

Comments are re-applied only when different. A table's comment is rendered as smart tags plus the free text (`SmartTags.render`), so changing a smart tag is a `COMMENT ON` step, not drift.

### Tests
`Diff.test.ts`: empty schema creates everything (indexes plain, in the transaction); declaration as applied gives no steps; changed comment/smart tag re-applied only; added/dropped/altered columns; enum value appended; indexes and views (replace, rebuild, dependents); undeclared relations reported; drift cases. `Builder.pg.test.ts` runs plans against Postgres.

### Notes
- `StepKind "alter"` carries no drop of a default on generated columns (skipped when `declaredGenerated` is set).
- `sameIndex` compares opclass lists by `JSON.stringify`. `Option.exists(present, ...)` chooses the index plan; an invalid index is rebuilt.
- Header table says an index change is `DROP INDEX CONCURRENTLY (+ CREATE ... CONCURRENTLY)`; `Setup.runConcurrent` uses the plain build (not concurrent) when the table is empty.

---

## `projector/Setup.ts` (325 lines)

**Purpose.** Applies a declaration to the database: a gated, transactional setup that skips when nothing changed, handles version bumps (replay), migrations, escapes, the catalog plan, and concurrent index builds, and records what it did.

**Entry points.** `projector`: namespace `Setup`; types `Escape`, `Migration`, `SetupOutcome`. (`SetupSpec`, `modelHash`, `setupHash`, `planFor`, `dryRun`, `runSetup`, `install` are reachable through the namespace; `SetupSpec` as a type only inside it.)

**Imports.** Internal: `DdlHash` (`hashDdl`), `ProjectorSetup` (`lockForSetup`, `readSetupRecord`, `recordSetup`), `Catalog`, `Checkpoint` (`CHECKPOINT_TABLE_DDL`), `Declaration` (type), `Diff`, `Emit` (`appliedLogName`, `quoteIdent`), `Freshness` (type `FreshnessRecord`), `Parse` (type). External: `effect` (`Clock`, `Data`, `Effect`, `Option`), `effect/Array`, `effect/sql/SqlClient`, `effect/sql/SqlError` (type).
**Imported by.** `Builder` (type), `Metadata`, `Runtime`, `index`. Tests: `Builder.pg.test.ts`, `Emit.pg.test.ts` (uses `install`), `Freshness.test.ts`.
**Needs a database.** Yes (`SqlClient`).

### Exports

| Symbol | Meaning |
|---|---|
| `Migration { from, sql }` | Runs when upgrading from this version (or older) to a newer. |
| `Escape { text, run }` | `text` is hashed; `run: Effect<void, SqlError, SqlClient>`. |
| `SetupSpec` | `{ schema, projectorId, declaration, version, escapes, migrations, freshness?: FreshnessRecord }` |
| `SetupOutcome` | `{ ran, replay, fromVersion: Option<number>, plan: string[], durationMs }` |
| `modelHash(declaration)` | sha256 hex of `JSON.stringify({tables, indexes, views, enums})` (problems excluded). |
| `setupHash(spec)` | sha256 over `"projector-declared-setup/v1"`, schema, projectorId, `modelHash`, version, each escape text, each `from:sql` migration, `CHECKPOINT_TABLE_DDL`, and `freshness:<json>` when given. |
| `planFor(spec)` | `Catalog.read` + `Catalog.renderViews` + `Diff.plan`. |
| `dryRun(spec)` | The plan inside a transaction that is rolled back (`RolledBack` tagged error carries the plan out). Writes nothing. |
| `runSetup(spec)` | The gated setup (below). |
| `install(schema, declaration, projectorId = "install")` | Plan and run every step without gate, record or version (concurrent index steps use `index.plain`). For tests and the harness. |

### Internal
`SETUP_VERSION`, `run` (`sql.unsafe(statement).withoutTransform`), `setSearchPath` (`SET LOCAL search_path TO "schema", public`), `RolledBack`, `isEmpty` (`SELECT NOT EXISTS (SELECT 1 FROM schema.table)`), `indexValid` (`pg_index.indisvalid` via `to_regclass`), `runConcurrent`.

### Logic: `runSetup`, in order
1. `hash = setupHash(spec)`. `readSetupRecord(schema, projectorId)` (from `ProjectorSetup.ts`): if its `hash` equals, log at debug and return `skipped` (`ran: false`). No lock, no DDL.
2. Otherwise one transaction (`sql.withTransaction`):
   a. `lockForSetup()`: `SELECT pg_advisory_xact_lock(hashtextextended('projector-setup', 0))` (one setup at a time, instance-wide), then `SET LOCAL lock_timeout = '5000ms'` (`DEFAULT_LOCK_TIMEOUT` in `ProjectorSetup.ts`; the declared setup does not override it).
   b. Re-read the record under the lock; if unchanged, return `None` (another process did it).
   c. `CREATE SCHEMA IF NOT EXISTS` (unless `public`), `SET LOCAL search_path`, then run `CHECKPOINT_TABLE_DDL` (quoted below).
   d. `fromVersion` = recorded version. `replay` = recorded version `<` declared. If recorded `>` declared: log a warning, no replay. On replay, run each migration with `from >= fromVersion && from < spec.version` (in array order), as raw `sql.unsafe`.
   e. Run escapes (their `run` effects) first, so types they create can be used by declared tables.
   f. `planFor(spec)`; run every `transaction`-phase step. A `DeclarationDriftError` here aborts the transaction (nothing is recorded).
   g. On replay: `TRUNCATE "schema"."t", ...` for every declared table and every `__applied` log, then `UPDATE projection_checkpoints SET last_sequence_number = 0 WHERE projection_id = <id>`. (The declared setup does not take the projector's lease key here; the runtime does it under its tenure, per `ProjectorSetup.ts` docs.)
   h. `recordSetup(schema, id, { hash: concurrent.length === 0 ? hash : "", version, modelHash, details: { plan, undeclared, replay, fromVersion, toVersion } })`. The empty hash while concurrent steps are pending means an interrupted build is redone at the next start.
3. After commit, run each `concurrent` step in order (`runConcurrent`): a step with no `index` runs its SQL; an index build uses the plain form when the table is empty (`isEmpty`), else the `CONCURRENTLY` form, then checks `indisvalid`. If invalid, a warning is logged, the index is dropped `CONCURRENTLY` and rebuilt once; a still-invalid index is a defect (`Effect.die`).
4. If there were concurrent steps, `UPDATE projection_setup SET setup_hash = <hash>`.
5. Returns `{ ran: true, replay, fromVersion, plan, durationMs }` (`Clock.currentTimeMillis`). Span `projector.setup` with `projector.schema` and `projector.id`.

### Tables created or used by setup (DDL)
From `Checkpoint.ts` `CHECKPOINT_TABLE_DDL` (run unqualified under `search_path`):
```sql
CREATE TABLE IF NOT EXISTS projection_checkpoints (projection_id TEXT PRIMARY KEY, last_sequence_number BIGINT NOT NULL)
ALTER TABLE projection_checkpoints ADD COLUMN IF NOT EXISTS owner_epoch BIGINT NOT NULL DEFAULT 0
ALTER TABLE projection_checkpoints ADD COLUMN IF NOT EXISTS advanced_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS oldest_pending_persisted_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS requirement_ms INTEGER,
  ADD COLUMN IF NOT EXISTS paused BOOLEAN
COMMENT ON TABLE projection_checkpoints IS E'@omit'
```
From `ProjectorSetup.ts` `recordSetup` (in the projector's schema):
```sql
CREATE TABLE IF NOT EXISTS <schema>.projection_setup (projection_id TEXT PRIMARY KEY, setup_hash TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now())
ALTER TABLE ... ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS model_hash TEXT,
  ADD COLUMN IF NOT EXISTS details JSONB     -- only when fewer than 3 of those columns exist
COMMENT ON TABLE ... IS E'@omit\nThe setup DDL last applied per projector (...)'
```
`projection_undecodable_events` is created elsewhere (`Undecodable.ts`) and only named by `Diff`. The `<table>__applied` logs are created by the plan.

### Relation to `src/ProjectorSetup.ts` (classic setup; exports only)
`ProjectorSetup.ts` is exported by the package root. It provides: `projectorSetupHash(parts)` (hash of gate version, schema, id, builder DDL, setup source text), type `SetupRecord { hash, version, modelHash, appliedAt, details }`, `readSetupRecord(schema, projectorId)`, `lockForSetup(lockTimeout?)`, `recordSetup(schema, id, {hash, version?, modelHash?, details?})`, types `GatedSetupOptions`, `GatedSetupOutcome`, and `runGatedSetup(options)` (the same gate for the old `RelationalProjector`, with an optional replay generation). The declared `Setup.runSetup` reuses the lock, the record table and the record format from it, and re-implements the gate (read record, lock, re-read, DDL, replay, record) rather than calling `runGatedSetup`. Differences: the declared setup computes its plan from the catalog and hashes the model; the classic gate hashes the setup function's source text and does not diff.

### Tests
`Builder.pg.test.ts` (setup, version replay, migrations, dry run, drift; Postgres-gated), `Emit.pg.test.ts` (uses `install`), `Freshness.test.ts` (freshness part of the hash). No test without a database covers `runSetup`'s skip path or the lock (not verified).

### Notes
- `Migration.sql` is `string` here and `DdlText` in `Builder.migration`.
- A migration with `from` lower than the recorded version is not run. `m.from >= from && m.from < spec.version`: `from` is the recorded version; a migration labelled with the recorded version runs.
- The hash includes `freshness` so a changed latency requirement is a recorded setup change, not a replay (comment on `SetupSpec.freshness`).
- Warning text when version regresses: replay is skipped silently apart from the log.

---

## `projector/Metadata.ts` (246 lines)

**Purpose.** Introspection for the operator pages: the declaration as plain JSON, catalog statistics and drift, who holds the projector's lease, and a combined metadata record for a built projector.

**Entry points.** `projector`: namespace `Metadata`; types `CatalogStats`, `DeclarationView`, `LeaseView`, `ProjectorMetadata`.

**Imports.** `ProjectorSetup` (`readSetupRecord`, type `SetupRecord`), `Declaration` (type), `Diff`, `Runtime` (types `BuiltRuntimeProjector`, `RuntimePhase`), `Setup` (`dryRun`), `SmartTags`. External: `effect` (`Effect`, `Option`, `SubscriptionRef`), `effect/Array`, `effect/sql/SqlClient`, `effect/sql/SqlError` (type).
**Imported by.** `index`. Test: `Builder.pg.test.ts`.
**Needs a database.** `declarationView` is pure; the other three need `SqlClient`.

### Exports
`DeclarationView` (tables with name, rendered comment, primary key, lww, restated, touch, undoLog, columns; indexes; views; enums), `declarationView(declaration)`, `CatalogStats { tables: {name, liveRows, sizeBytes}, indexes: {name, table, valid, sizeBytes}, drift, blocked, undeclared }`, `catalogStats(schema, projectorId, declaration)`, `LeaseView { held, pid, since, applicationName, epoch }`, `leaseView(schema, projectorId, leaseKey)`, `ProjectorMetadata`, `describeProjector(projector)`.

### Logic
- `catalogStats`: `pg_class` + `pg_stat_user_tables.n_live_tup` + `pg_total_relation_size` for `r` and `p` relations; `pg_index` validity and `pg_relation_size`; and `Setup.dryRun` mapped to `drift` (plan descriptions), `blocked` (drift lines or a parse error reason), `undeclared`.
- `leaseView`: finds the advisory lock holder: `hashtextextended(leaseKey, 0)` split into `classid`/`objid`, matched on `pg_locks` (`locktype = 'advisory'`, `granted`, `objsubid = 1`) joined to `pg_stat_activity` (`pid`, `backend_start`, `application_name`); reads `owner_epoch` from `<schema>.projection_checkpoints` if the table exists.
- `describeProjector`: reads `projector.status` (a `SubscriptionRef`), the projector's declaration result, and `readSetupRecord`; returns `runtime: "declared"` plus id, name, description, schema, version, phase, event tags, this process's last setup, the recorded setup, a `DeclarationView` or the declaration error `detail`.

### Tests
`Builder.pg.test.ts` (describeProjector, catalogStats, leaseView held and free; Postgres-gated).

### Notes
`ProjectorMetadata.runtime` is the literal `"declared"` (a vestige of the classic/declared split). `leaseKey` is computed by `Checkpoint.makeLeaseKey` (runtime half).

---

## `projector/Lookup.ts` (197 lines)

**Purpose.** The reads a handler may make: a committed row of a declared table, an event by id, and the first ancestor of an event with a given tag. Requests are batched through `RequestResolver`, so a batch of handlers asking for many rows or events issues one query per table or one batched store read.

**Entry points.** `projector`: namespace `Lookup`; types `AnyEvent`, `Row`.

**Imports.** `GraphEventStoreClient` (value `EventStoreReader`; types `EventNotFoundError`, `PersistedStorageError`), `EventRegistry` (type), `GraphNode` (type), `Declaration` (type `TableModel`), `Emit` (`arrayCast`, `arrayParam`, `quoteIdent`), `Intent` (`keyString`; types). External: `effect` (`Data`, `Effect`, `Result`, `HashMap`, `Option`, `Request`, `RequestResolver`, type `Context`), `effect/Array`, `effect/sql/SqlClient`, `effect/sql/SqlError` (type).
**Imported by.** `Builder` (type), `CatchUp`, `Feed` (type), `Runtime`, `index`. Tests: `Builder.pg`, `Feed.pg`, `Runtime.pg`, `Undecodable.pg`.
**Needs a database.** Yes (`SqlClient` for rows; `EventStoreReader` for events).

### Exports
`Row = Readonly<Record<string, unknown>>`, `AnyEvent = LiveEventNode<SealedEventRegistry, string>`, `LookupError { reason }`, `Lookup { row, event, ancestor }`, `FETCH_CONCURRENCY = 200`, `make(schema, tables)` `=> Effect<Lookup, never, SqlClient | EventStoreReader>`.

### Logic
- `row(table, key)`: `Effect.request(GetRow, rowResolver)`. The resolver groups a wave's requests by table and issues one query per table: `SELECT u.__k, t.* FROM unnest($1::text[], $2::<pk1 type>[], ...) AS u(__k, "pk1", ...) JOIN "schema"."table" AS t ON t."pk1" = u."pk1" AND ...`, with `$1` the `keyString`s and each primary-key component as its own array parameter (via `arrayParam`, to avoid the driver's all-null array issue). Result rows are mapped by `__k`. An undeclared table or a table without a usable primary key fails the request with `LookupError`. The read is of committed data on the connection `make` captured; it does not see a batch's pending writes.
- `event(id)`: `Effect.request(GetEvent, eventResolver)`; the resolver calls `store.getById` for each entry with concurrency `FETCH_CONCURRENCY` (200), bounded so rows (each with its full ancestor closure) do not all sit in memory (a dated OOM incident in the comment: 2026-11-06, a 1 GB drain). Failures are `EventNotFoundError | PersistedStorageError`.
- `ancestor(node, tag)`: fetches every id in `node.ancestorClosure` through `event` with concurrency 200, each captured with `Effect.result` inside the batched `forEach` (a workaround comment about effect 3.21 hanging on a non-last failure; the code now targets Effect 4), then `Result.all` and `Arr.findFirst` by tag. Cost is one fetch per ancestor.

### Tests
`Builder.pg.test.ts`, `Feed.pg.test.ts`, `Runtime.pg.test.ts`, `Undecodable.pg.test.ts` (all Postgres-gated and exercising it only through handlers). No isolated unit test of the resolvers.

### Notes
- Comments and the incident name refer to the app's `apps/projectors-drain` and a dated outage.
- The comment about effect 3.21 on `ancestor` is stale if the library only runs on Effect 4 (the `Effect.result` capture is a no-op safety).
- `ancestor` returns the first ancestor in `ancestorClosure` order with the tag, not the nearest by DAG distance (the closure order is the store's; not verified).

---
