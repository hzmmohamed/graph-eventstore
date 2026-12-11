# One file per domain

A registry with many tags, and the commands written against it, grow into files nobody wants to scroll. You can
split them by domain today, with the API as it is: the registry stays one chain, and each domain's file continues
it. Nothing in the library changes, and nothing in the type checker does either.

The worked example is the library example, split under
[`examples/library/`](../../examples/library/) and run by
[`examples/library-loans.ts`](../../examples/library-loans.ts):

| File | Holds |
|---|---|
| [`catalog.ts`](../../examples/library/catalog.ts) | `withCatalog`: the chain's start, `BookAdded` and `MemberRegistered` (domain `Catalog`) |
| [`lending.ts`](../../examples/library/lending.ts) | `withLending = withCatalog.add(…)`: `BookLoaned` and `BookReturned` (domain `Lending`) |
| [`registry.ts`](../../examples/library/registry.ts) | `libraryRegistry`: the end of the chain, the one every other file imports |
| [`commands-lending.ts`](../../examples/library/commands-lending.ts) | Lending's query `OpenLoans`, requirement "Book is available" and command `LoanBook` |
| [`library-loans.ts`](../../examples/library-loans.ts) | the entry point: the one `CommandRegistry`, the model, the store, a run |

```sh
pnpm exec tsx examples/library-loans.ts   # from packages/graph-eventstore
```

## 1. Continue the chain across files

`EventRegistry` is immutable: every `.add` returns a new registry whose type holds one more tag. A domain file
imports the registry the previous file ended with, adds its own tags, and exports the result:

```ts
// catalog.ts
export const withCatalog = new EventRegistry()
	.add("BookAdded", { identity: { key: ["isbn"] }, domain: "Catalog", payload: S.Struct({ title: S.String, isbn: S.String }), backlinks: {} })
	.add("MemberRegistered", { identity: { key: ["name"] }, domain: "Catalog", payload: S.Struct({ name: S.String }), backlinks: {} })

// lending.ts
import { withCatalog } from "./catalog.js"

export const withLending = withCatalog
	.add("BookLoaned", { identity: { key: ["book", "member"] }, domain: "Lending", payload: S.Struct({}),
		backlinks: { book: "BookAdded", member: "MemberRegistered" } })
	.add("BookReturned", { identity: { key: ["loan"] }, domain: "Lending", payload: S.Struct({}),
		backlinks: { loan: "BookLoaned" } })

// registry.ts
export const libraryRegistry = withLending
export type LibraryRegistry = typeof libraryRegistry
```

Give every tag its `domain` label: it is what the domain map (section 5) reads, and the only thing that says which
file a tag belongs in. Name the exports after what they hold so far (`withCatalog`, `withLending`), and keep one
file, `registry.ts`, whose export is the end of the chain. Everything that needs the whole registry (the store
layer, command files, tests) imports from `registry.ts`, never from a file in the middle: adding a domain then
changes one import in `registry.ts` and nothing else.

## 2. The order of files is an order of tags

`.add` accepts a backlink only to a tag the registry already holds. So the chain's order is a valid order of tags,
and the order of the files is that order cut at domain boundaries: a domain's file comes after the files of every
domain it links. `Lending` links `Catalog` (`BookLoaned` backlinks a book and a member), so `lending.ts` continues
`catalog.ts`, not the other way round. If you put them in the wrong order, the backlink to a tag not yet added does
not compile, so a wrong order cannot slip through.

Each file is a straight continuation of the one before it. When two domains both link a third and not each other,
either can come first; pick one and keep it.

## 3. Where seam events go

A seam is a backlink from one domain's tag to another domain's tag. The tag that carries it belongs to the domain
that links, and so goes in that domain's file: `BookLoaned` is Lending's, and its backlinks into Catalog are
written in `lending.ts`. The linked domain does not change when someone links it; Catalog's file knows nothing of
loans.

A union backlink across domains (`about: ["PackageRegistered", "PackageScanned"]`) is the same: the tag goes in
the file of its own domain, after every domain its union members come from.

If two domains need to link each other, no single order of their files works, because each would have to come
after the other. That is a cycle in the domain map, and the map names the links to move (section 5). The usual
fix is to move the tag whose link closes the cycle into the domain it links, or to split one domain's file in two
(its early tags before the other domain, its late tags after).

## 4. Command files register into one `CommandRegistry`

A command file is typed by the whole registry, not by its own domain's part of the chain: a command's emits and its
requirements' sources may name any tag, and the store it runs against holds all of them. So
`commands-lending.ts` imports `libraryRegistry` from `registry.ts`, takes the kit from it, and exports its
definitions:

```ts
// commands-lending.ts
import { libraryRegistry } from "./registry.js"

const { Command, Requirement, Query, Filter, Id } = Model.kit(libraryRegistry)

export const OpenLoans = Query.make("OpenLoans", { /* … */ })
export const BookIsAvailable = Requirement.make({ /* … */ }, { over: OpenLoans, holds: (loans) => loans.length === 0 })
export const LoanBook = Command.make("LoanBook", { version: "1.0.0" }) /* … */ .build()
export const lendingQueries = [OpenLoans] as const
```

The entry point builds the one `CommandRegistry` from every command file and the one model from it:

```ts
// library-loans.ts
const commands = new CommandRegistry(libraryRegistry).add(LoanBook) // .add(…) for each other command file's commands
const Library = Model.make("Library", { registry: libraryRegistry, commands, queries: [...lendingQueries] })
```

Command files import the registry and nothing else of each other's. Keep a domain's commands in its own file
(`commands-<domain>.ts`) next to its events, and split it further when it grows; the `CommandRegistry` is the only
place they meet.

## 5. Let the domain map pick the order and find the seams

`DomainMap.domainMap(registry, { commands })` (R01) reads the `domain` labels and the backlinks, and gives what a
split needs:

- `edges`: one per pair of domains that link, `from` → `to`, with the links behind it. A domain's file comes after
  the files of every domain it has an edge to; any order in which each edge's `to` comes before its `from` is a
  valid order of files.
- `cycles`: the sets of domains that link each other, each with `breakBy`, the edges whose links to move. While
  `cycles` is not empty, no order of one file per domain exists (section 3).
- `links`, and per domain `imports` and `surface`: the seams. A domain's imports are the foreign tags its tags
  link; its surface is its own tags that other domains link. A tag on a surface is one other files depend on, so
  changing it touches more than its own file.
- `commands`: the domains each command emits into, which tells you which command file a command belongs in.

For the library example (`DomainMap.toMermaid(DomainMap.domainMap(libraryRegistry))`, printed by
`library-loans.ts`):

```mermaid
flowchart LR
  d0["Catalog"]
  d1["Lending"]
  d1 -->|2| d0
```

Lending has one edge to Catalog with two links (`BookLoaned.book -> BookAdded`, `BookLoaned.member ->
MemberRegistered`), and no edge comes back, so `catalog.ts` then `lending.ts` is the order. Catalog's surface is
`BookAdded` and `MemberRegistered`; Lending's imports are the same two tags.

To keep the seams from growing unseen, check the map against a baseline in a test
(`DomainLint.expectDomainMap(libraryRegistry, { baselinePath })`, R02): a new cross-domain link, a stale baseline
entry or a new cycle fails with the line to add or remove, and a rule such as `{ deny: ["Catalog", "Lending"] }`
keeps a domain from linking another at all.

## 6. What it does not change: the type checker

Splitting files changes nothing for the type checker. The registry is still one chain with one type, and every
command is still typed by it. The measurements in
[`docs/architecture/composable-registries.md` §4](../../../../docs/architecture/composable-registries.md#4-measurements)
show it: the `layered` variant (a file per domain, the same chain) checks in the same time as the single file
(0.66 s against 0.67 s at 100 events, 2.81 s against 2.85 s at 300), with the same instantiations to the digit
(§4.3, finding 2). The cost follows the number of tags a command is typed by, and a file split does not reduce it.

So split for people: smaller files, one owner per domain, seams you can see and lint. Do not split expecting a
faster check. A registry a command sees narrowed to its domain, and modules that own and import tags, are later
work (R06), not something this layout gives you.
