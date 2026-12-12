# One file per domain

A registry with many tags, and the commands written against it, grow into files nobody wants to scroll. You can
split them by domain today: each domain's file holds its block of the `Registry.define` literal, and one file
defines them together. Nothing in the library changes.

The worked example is the library example, split under
[`examples/library/`](../../examples/library/) and run by
[`examples/library-loans.ts`](../../examples/library-loans.ts):

| File | Holds |
|---|---|
| [`catalog.ts`](../../examples/library/catalog.ts) | `catalog`: the Catalog block, `BookAdded` and `MemberRegistered` |
| [`lending.ts`](../../examples/library/lending.ts) | `lending`: the Lending block, `BookLoaned` and `BookReturned` |
| [`registry.ts`](../../examples/library/registry.ts) | `libraryRegistry = Registry.define({ Catalog: catalog, Lending: lending })`, the one every other file imports |
| [`commands-lending.ts`](../../examples/library/commands-lending.ts) | Lending's query `OpenLoans`, requirement "Book is available" and command `LoanBook` |
| [`library-loans.ts`](../../examples/library-loans.ts) | the entry point: the one `CommandRegistry`, the model, the store, a run |

```sh
pnpm exec tsx examples/library-loans.ts   # from packages/graph-eventstore
```

## 1. A block per file, defined together

A domain file exports its block, `as const` so its tags, keys and backlinks keep their literal types. One file,
`registry.ts`, gives every block to `Registry.define` under its domain's name:

```ts
// catalog.ts
export const catalog = {
	BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] },
	MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
} as const

// lending.ts
export const lending = {
	BookLoaned: { payload: {}, backlinks: { book: "BookAdded", member: "MemberRegistered" }, oneFactPer: ["book", "member"] },
	BookReturned: { payload: {}, backlinks: { loan: "BookLoaned" }, oneFactPer: ["loan"] },
} as const

// registry.ts
export const libraryDomains = { Catalog: catalog, Lending: lending } as const
export const libraryRegistry = Registry.define(libraryDomains)
export type LibraryRegistry = typeof libraryRegistry
```

The name a block is given in `registry.ts` is its domain: it is what the domain map (section 5) reads. Everything
that needs the whole registry (the store layer, command files, tests) imports from `registry.ts`, never from a
domain file: adding a domain then changes `registry.ts` and nothing else.

## 2. The checks happen where the blocks meet

A domain file names other domains' tags by string (`book: "BookAdded"`), so on its own it checks nothing across
the seam. `Registry.define` in `registry.ts` checks every block against all the others: a backlink to a tag no
block defines, a `oneFactPer` key that is neither a field nor a backlink, a tag defined in two blocks. The error is
reported at the `define` call. The order of the blocks does not matter, and a block
may link a domain listed after it; a backlink cycle is refused when `define` runs, naming it.

## 3. Where seam events go

A seam is a backlink from one domain's tag to another domain's tag. The tag that carries it belongs to the domain
that links, and so goes in that domain's file: `BookLoaned` is Lending's, and its backlinks into Catalog are
written in `lending.ts`. The linked domain does not change when someone links it; Catalog's file knows nothing of
loans.

A union backlink across domains (`about: ["PackageRegistered", "PackageScanned"]`) is the same: the tag goes in
the file of its own domain.

Two domains that link each other are a cycle in the domain map, and the map names the links to move (section 5).
The usual fix is to move the tag whose link closes the cycle into the domain it links.

## 4. Command files register into one `CommandRegistry`

A command file is typed by the whole registry, not by its own domain's block: a command's emits and its
requirements' sources may name any tag, and the store it runs against holds all of them. So
`commands-lending.ts` imports `libraryRegistry` from `registry.ts`, takes the kit from it, and exports its
definitions:

```ts
// commands-lending.ts
import { libraryRegistry } from "./registry.js"

const { Command, Requirement, Query, Filter, Id, refuse } = Model.kit(libraryRegistry)

export const OpenLoans = Query.make("OpenLoans", { description: "A book's open loans.", /* … */ })
export const BookIsAvailable = Requirement.make("BookIsAvailable", {
	over: OpenLoans,
	holds: (loans) => loans.length === 0,
	otherwise: refuse("BookAlreadyLoaned", "This book is already on loan."),
})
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

## 5. Let the domain map find the seams

`DomainMap.domainMap(registry, { commands })` (R01) reads the `domain` labels and the backlinks, and gives what a
split needs:

- `edges`: one per pair of domains that link, `from` → `to`, with the links behind it.
- `cycles`: the sets of domains that link each other, each with `breakBy`, the edges whose links to move
  (section 3).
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
MemberRegistered`), and no edge comes back. Catalog's surface is
`BookAdded` and `MemberRegistered`; Lending's imports are the same two tags.

To keep the seams from growing unseen, check the map against a baseline in a test
(`DomainLint.expectDomainMap(libraryRegistry, { baselinePath })`, R02): a new cross-domain link, a stale baseline
entry or a new cycle fails with the line to add or remove, and a rule such as `{ deny: ["Catalog", "Lending"] }`
keeps a domain from linking another at all.

## 6. What it does not change: the type checker

Splitting files changes nothing for the type checker. The registry is still one literal with one type, and every
command is still typed by it. The measurements in
[`docs/architecture/composable-registries.md` §4](../../../../docs/architecture/composable-registries.md#4-measurements)
show it for the `.add` chain the library had before `Registry.define`: the `layered` variant (a file per domain,
the same chain) checked in the same time as the single file (0.66 s against 0.67 s at 100 events, 2.81 s against
2.85 s at 300), with the same instantiations to the digit (§4.3, finding 2). The cost follows the number of tags a
command is typed by, and a file split does not reduce it.

So split for people: smaller files, one owner per domain, seams you can see and lint. Do not split expecting a
faster check. A registry a command sees narrowed to its domain, and modules that own and import tags, are later
work (R06), not something this layout gives you.
