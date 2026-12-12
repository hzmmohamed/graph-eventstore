// R01: the domain map of a registry, its renderers, and the rule that only
// EventRegistry.ts and DomainMap.ts read a tag's domain label (9.2.2).
import { readdirSync, readFileSync } from "node:fs"
import { join, relative, sep } from "node:path"

import { Schema as S } from "effect"
import { describe, expect, it } from "vitest"

import { CommandRegistry } from "../CommandRegistry.js"
import * as DomainMap from "../DomainMap.js"
import * as Registry from "../Registry.js"
import * as Model from "../Model.js"
import { libraryRegistry } from "./libraryFixture.js"

const Kit = Model.kit(libraryRegistry)
const LoanBook = Kit.Command.make("LoanBook", {})
	.withInput(S.Struct({}))
	.emits(["BookLoaned"])
	.handler((_input, chain) => chain)
	.build()
const AddBook = Kit.Command.make("AddBook", {})
	.withInput(S.Struct({}))
	.emits(["BookAdded", "MemberRegistered"])
	.handler((_input, chain) => chain)
	.build()
const libraryCommands = new CommandRegistry(libraryRegistry).add(LoanBook).add(AddBook)

/**
 * A synthetic shipping company with a deliberate two-domain cycle: Shipping
 * links two Orders tags, and Orders links back to Shipping once. One tag has
 * no domain, and a union backlink spans two domains.
 */
const defined = Registry.define({
	Orders: {
		OrderPlaced: { payload: {}, oneFactPer: [] },
		CustomerJoined: { payload: {}, oneFactPer: [] },
		OrderShipped: { payload: {}, backlinks: { shipment: "ShipmentBooked" }, oneFactPer: ["shipment"] },
	},
	Shipping: {
		ShipmentBooked: { payload: {}, backlinks: { order: "OrderPlaced" }, oneFactPer: ["order"] },
		LabelPrinted: {
			payload: {},
			backlinks: { shipment: "ShipmentBooked", for: ["OrderPlaced", "CustomerJoined"] },
			oneFactPer: ["shipment", "for"],
		},
	},
	Notes: {
		NoteAdded: { payload: {}, backlinks: { about: Registry.optional("OrderPlaced") }, oneFactPer: ["about"] },
	},
})
// `define` gives every tag a domain; a registry assembled by hand may leave one out.
const { domain: _noDomain, ...noteAdded } = defined.events.NoteAdded
const shippingCompany = { events: { ...defined.events, NoteAdded: noteAdded } }

describe("DomainMap.domainMap (R01)", () => {
	it("maps the library fixture: Lending imports two Catalog tags, which are Catalog's surface", () => {
		const map = DomainMap.domainMap(libraryRegistry, { commands: libraryCommands })
		expect(map.domains).toEqual([
			{
				name: "Catalog",
				tags: ["BookAdded", "MemberRegistered"],
				imports: [],
				surface: ["BookAdded", "MemberRegistered"],
			},
			{
				name: "Lending",
				tags: ["BookLoaned", "BookReturned"],
				imports: ["BookAdded", "MemberRegistered"],
				surface: [],
			},
		])
		expect(map.edges.map((e) => [e.from, e.to, e.count])).toEqual([["Lending", "Catalog", 2]])
		expect(map.edges[0]!.links.map((l) => `${l.tag}.${l.key}`)).toEqual(["BookLoaned.book", "BookLoaned.member"])
		expect(map.cycles).toEqual([])
		expect(map.commands).toEqual([
			{ command: "AddBook", emits: ["BookAdded", "MemberRegistered"], domains: ["Catalog"] },
			{ command: "LoanBook", emits: ["BookLoaned"], domains: ["Lending"] },
		])
	})

	it("finds the two-domain cycle and breaks it at the edge with fewer links", () => {
		const map = DomainMap.domainMap(shippingCompany)
		expect(map.domains.map((d) => [d.name, d.imports, d.surface])).toEqual([
			["(none)", ["OrderPlaced"], []],
			["Orders", ["ShipmentBooked"], ["CustomerJoined", "OrderPlaced"]],
			["Shipping", ["CustomerJoined", "OrderPlaced"], ["ShipmentBooked"]],
		])
		expect(map.edges.map((e) => [e.from, e.to, e.count])).toEqual([
			["(none)", "Orders", 1],
			["Orders", "Shipping", 1],
			["Shipping", "Orders", 3],
		])
		expect(map.cycles).toHaveLength(1)
		expect(map.cycles[0]!.domains).toEqual(["Orders", "Shipping"])
		expect(map.cycles[0]!.breakBy.flatMap((e) => e.links.map((l) => `${l.tag}.${l.key} -> ${l.target}`))).toEqual([
			"OrderShipped.shipment -> ShipmentBooked",
		])
	})

	it("names the unassigned domain by option", () => {
		const map = DomainMap.domainMap(shippingCompany, { unassigned: "Misc" })
		expect(map.domains.map((d) => d.name)).toEqual(["Misc", "Orders", "Shipping"])
	})

	it("breaks a three-domain cycle with one edge, and keeps two disjoint cycles apart", () => {
		const ring = Registry.define({
			A: {
				A0: { payload: {}, oneFactPer: [] },
				A1: { payload: {}, backlinks: { c: "C0" }, oneFactPer: ["c"] },
			},
			B: {
				B0: { payload: {}, backlinks: { a: "A0" }, oneFactPer: ["a"] },
			},
			C: {
				C0: { payload: {}, backlinks: { b: "B0" }, oneFactPer: ["b"] },
			},
			X: {
				X0: { payload: {}, oneFactPer: [] },
				X1: { payload: {}, backlinks: { y: "Y0" }, oneFactPer: ["y"] },
			},
			Y: {
				Y0: { payload: {}, backlinks: { x: "X0" }, oneFactPer: ["x"] },
			},
		})
		const map = DomainMap.domainMap(ring)
		expect(map.cycles.map((c) => [c.domains, c.breakBy.map((e) => `${e.from}->${e.to}`)])).toEqual([
			[["A", "B", "C"], ["A->C"]],
			[["X", "Y"], ["X->Y"]],
		])
	})
})

describe("DomainMap renderers (R01)", () => {
	const library = DomainMap.domainMap(libraryRegistry, { commands: libraryCommands })
	const shipping = DomainMap.domainMap(shippingCompany)

	it("toMermaid", () => {
		expect(DomainMap.toMermaid(library)).toMatchInlineSnapshot(`
			"flowchart LR
			  d0["Catalog"]
			  d1["Lending"]
			  d1 -->|2| d0"
		`)
		expect(DomainMap.toMermaid(shipping)).toMatchInlineSnapshot(`
			"flowchart LR
			  d0["(none)"]
			  d1["Orders"]
			  d2["Shipping"]
			  d0 -->|1| d1
			  d1 -.->|1| d2
			  d2 -->|3| d1"
		`)
	})

	it("toDot", () => {
		expect(DomainMap.toDot(library)).toMatchInlineSnapshot(`
			"digraph domains {
			  rankdir=LR;
			  "Catalog";
			  "Lending";
			  "Lending" -> "Catalog" [label="2"];
			}"
		`)
		expect(DomainMap.toDot(shipping)).toMatchInlineSnapshot(`
			"digraph domains {
			  rankdir=LR;
			  "(none)";
			  "Orders";
			  "Shipping";
			  "(none)" -> "Orders" [label="1"];
			  "Orders" -> "Shipping" [label="1", style=dashed];
			  "Shipping" -> "Orders" [label="3"];
			}"
		`)
	})

	it("toMarkdown", () => {
		expect(DomainMap.toMarkdown(library)).toMatchInlineSnapshot(`
			"# Domains

			## Catalog

			- Tags: \`BookAdded\`, \`MemberRegistered\`
			- Imports: none
			- Surface: \`BookAdded\`, \`MemberRegistered\`

			## Lending

			- Tags: \`BookLoaned\`, \`BookReturned\`
			- Imports: \`BookAdded\`, \`MemberRegistered\`
			- Surface: none

			| To | Links | Backlinks |
			|---|---|---|
			| Catalog | 2 | \`BookLoaned.book -> BookAdded\`, \`BookLoaned.member -> MemberRegistered\` |

			## Cycles

			None.

			## Commands

			| Command | Emits | Domains |
			|---|---|---|
			| AddBook | \`BookAdded\`, \`MemberRegistered\` | Catalog |
			| LoanBook | \`BookLoaned\` | Lending |
			"
		`)
		expect(DomainMap.toMarkdown(shipping)).toMatchInlineSnapshot(`
			"# Domains

			## (none)

			- Tags: \`NoteAdded\`
			- Imports: \`OrderPlaced\`
			- Surface: none

			| To | Links | Backlinks |
			|---|---|---|
			| Orders | 1 | \`NoteAdded.about -> OrderPlaced\` |

			## Orders

			- Tags: \`CustomerJoined\`, \`OrderPlaced\`, \`OrderShipped\`
			- Imports: \`ShipmentBooked\`
			- Surface: \`CustomerJoined\`, \`OrderPlaced\`

			| To | Links | Backlinks |
			|---|---|---|
			| Shipping | 1 | \`OrderShipped.shipment -> ShipmentBooked\` |

			## Shipping

			- Tags: \`LabelPrinted\`, \`ShipmentBooked\`
			- Imports: \`CustomerJoined\`, \`OrderPlaced\`
			- Surface: \`ShipmentBooked\`

			| To | Links | Backlinks |
			|---|---|---|
			| Orders | 3 | \`LabelPrinted.for -> CustomerJoined\`, \`LabelPrinted.for -> OrderPlaced\`, \`ShipmentBooked.order -> OrderPlaced\` |

			## Cycles

			- Orders, Shipping: break by moving \`OrderShipped.shipment -> ShipmentBooked\`
			"
		`)
	})

	it("the package README carries the library fixture's diagram as toMermaid renders it", () => {
		const readme = readFileSync(join(import.meta.dirname, "..", "..", "README.md"), "utf8")
		expect(readme).toContain("```mermaid\n" + DomainMap.toMermaid(library) + "\n```")
	})
})

describe("rule 9.2.2: the domain label is read only by the registry (EventRegistry.ts, RegistryDefine.ts) and DomainMap.ts", () => {
	// Tests may read the label to test it; the rule is about library code.
	it("no other library file under src/ (tests aside) reads `.domain`", () => {
		const src = join(import.meta.dirname, "..")
		const files = (readdirSync(src, { recursive: true }) as Array<string>).filter((f) => f.endsWith(".ts"))
		const allowed = new Set(["EventRegistry.ts", "RegistryDefine.ts", "DomainMap.ts"])
		// Built so this file's own text does not match.
		const read = new RegExp("[.]" + "domain\\b")
		const offenders = files
			.filter((f) => !allowed.has(f) && !f.startsWith(`test${sep}`) && !f.endsWith(".test.ts"))
			.filter((f) => read.test(readFileSync(join(src, f), "utf8")))
			.map((f) => relative(src, join(src, f)))
		expect(offenders).toEqual([])
	})
})
