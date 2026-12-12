// R02: the domain lint against a baseline, each finding kind and each rule.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Schema as S } from "effect"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import * as DomainLint from "../DomainLint.js"
import * as DomainMap from "../DomainMap.js"
import { EventRegistry } from "../EventRegistry.js"
import * as Registry from "../Registry.js"
import { libraryDomains, libraryRegistry } from "./libraryFixture.js"

const library = DomainMap.domainMap(libraryRegistry)
const libraryBaseline = DomainLint.baselineOf(library)

// The library plus a Fines domain: a fine links a loan (Fines -> Lending).
const withFines = Registry.define({
	...libraryDomains,
	Fines: { FineIssued: { payload: {}, backlinks: { loan: "BookLoaned" }, oneFactPer: ["loan"] } },
})

describe("DomainLint.baselineOf", () => {
	it("lists every cross-domain link, one line each, after a header", () => {
		expect(libraryBaseline).toMatchInlineSnapshot(`
			"# Cross-domain backlinks accepted by review, one per line (graph-eventstore DomainLint).
			# Regenerate with DomainLint.baselineOf(map); a new line here is a new coupling.
			Lending -> Catalog: BookLoaned.book -> BookAdded
			Lending -> Catalog: BookLoaned.member -> MemberRegistered
			"
		`)
		expect(DomainLint.parseBaseline(libraryBaseline)).toEqual([
			"Lending -> Catalog: BookLoaned.book -> BookAdded",
			"Lending -> Catalog: BookLoaned.member -> MemberRegistered",
		])
	})

	it("passes a map against its own baseline", () => {
		expect(DomainLint.checkDomainMap(library, libraryBaseline)).toEqual([])
	})
})

describe("DomainLint.checkDomainMap findings", () => {
	it("NewLink: a cross-domain link not in the baseline, with the event, key and line to add", () => {
		const findings = DomainLint.checkDomainMap(DomainMap.domainMap(withFines), libraryBaseline)
		expect(findings.map((f) => f._tag)).toEqual(["NewLink"])
		const [finding] = findings
		expect(finding).toMatchObject({ line: "Fines -> Lending: FineIssued.loan -> BookLoaned" })
		expect(finding!.message).toMatchInlineSnapshot(`
			"New cross-domain link: FineIssued (Fines) links BookLoaned (Lending) through backlink "loan". If reviewed, add to the baseline:
			  Fines -> Lending: FineIssued.loan -> BookLoaned"
		`)
	})

	it("StaleBaselineEntry: a baseline line no link matches any more", () => {
		const findings = DomainLint.checkDomainMap(
			library,
			libraryBaseline + "Fines -> Lending: FineIssued.loan -> BookLoaned\n"
		)
		expect(findings.map((f) => [f._tag, "line" in f ? f.line : undefined])).toEqual([
			["StaleBaselineEntry", "Fines -> Lending: FineIssued.loan -> BookLoaned"],
		])
		expect(findings[0]!.message).toMatchInlineSnapshot(`
			"Baseline entry no longer present; remove it from the baseline:
			  Fines -> Lending: FineIssued.loan -> BookLoaned"
		`)
	})

	it("NewCycle: a link that closes a cycle between domains, beside its NewLink", () => {
		const cyclic = Registry.define({
			...libraryDomains,
			Catalog: {
				...libraryDomains.Catalog,
				BookRecalled: { payload: {}, backlinks: { loan: "BookLoaned" }, oneFactPer: ["loan"] },
			},
		})
		const findings = DomainLint.checkDomainMap(DomainMap.domainMap(cyclic), libraryBaseline)
		expect(findings.map((f) => f._tag)).toEqual(["NewLink", "NewCycle"])
		expect(findings[1]).toMatchObject({ domains: ["Catalog", "Lending"] })
		expect(findings[1]!.message).toMatchInlineSnapshot(`
			"New cycle between domains Catalog, Lending, through:
			  BookRecalled (Catalog) links BookLoaned (Lending) through backlink "loan"; baseline line:
			    Catalog -> Lending: BookRecalled.loan -> BookLoaned"
		`)
		// Once the link is baselined, the cycle is reviewed too.
		const reviewed = DomainLint.baselineOf(DomainMap.domainMap(cyclic))
		expect(DomainLint.checkDomainMap(DomainMap.domainMap(cyclic), reviewed)).toEqual([])
	})

	it("accepts the baseline as lines as well as text", () => {
		expect(DomainLint.checkDomainMap(library, DomainLint.parseBaseline(libraryBaseline))).toEqual([])
		expect(DomainLint.checkDomainMap(library, []).map((f) => f._tag)).toEqual(["NewLink", "NewLink"])
	})
})

describe("DomainLint rules", () => {
	const map = DomainMap.domainMap(withFines)
	const baseline = DomainLint.baselineOf(map)

	it("deny: 'domain X may not link to domain Y' is one rule object, baselined or not", () => {
		const findings = DomainLint.checkDomainMap(map, baseline, [{ deny: ["Fines", "Lending"] }])
		expect(findings.map((f) => f._tag)).toEqual(["RuleBroken"])
		expect(findings[0]!.message).toMatchInlineSnapshot(`"Rule {"deny":["Fines","Lending"]} forbids: FineIssued (Fines) links BookLoaned (Lending) through backlink "loan" (Fines -> Lending: FineIssued.loan -> BookLoaned)."`)
		expect(DomainLint.checkDomainMap(map, baseline, [{ deny: ["Lending", "Fines"] }])).toEqual([])
	})

	it("deny with a wildcard: nothing links into Catalog", () => {
		const findings = DomainLint.checkDomainMap(map, baseline, [{ deny: ["*", "Catalog"] }])
		expect(findings.map((f) => (f._tag === "RuleBroken" ? f.line : f._tag))).toEqual([
			"Lending -> Catalog: BookLoaned.book -> BookAdded",
			"Lending -> Catalog: BookLoaned.member -> MemberRegistered",
		])
	})

	it("surface: other domains may link only the listed tags", () => {
		const findings = DomainLint.checkDomainMap(map, baseline, [{ surface: { Catalog: ["BookAdded"] } }])
		expect(findings.map((f) => (f._tag === "RuleBroken" ? f.line : f._tag))).toEqual([
			"Lending -> Catalog: BookLoaned.member -> MemberRegistered",
		])
		expect(findings[0]!.message).toMatchInlineSnapshot(`"Rule {"surface":{"Catalog":["BookAdded"]}}: MemberRegistered is not on Catalog's surface, but BookLoaned (Lending) links MemberRegistered (Catalog) through backlink "member" (Lending -> Catalog: BookLoaned.member -> MemberRegistered)."`)
	})

	it("everyEventLinks: every tag of the domains links the tag", () => {
		const rule = { everyEventLinks: { domains: ["Lending", "Fines"], tag: "MemberRegistered" } }
		const findings = DomainLint.checkDomainMap(map, baseline, [rule])
		expect(findings.map((f) => (f._tag === "MissingLink" ? f.tag : f._tag))).toEqual([
			"BookReturned",
			"FineIssued",
		])
		expect(findings[0]!.message).toMatchInlineSnapshot(`"Rule {"everyEventLinks":{"domains":["Lending","Fines"],"tag":"MemberRegistered"}}: BookReturned (Lending) has no backlink to MemberRegistered."`)
	})
})

describe("DomainLint.expectDomainMap", () => {
	let dir: string
	let previous: string | undefined
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "domain-lint-"))
		previous = process.env[DomainLint.UPDATE_BASELINE_ENV]
		delete process.env[DomainLint.UPDATE_BASELINE_ENV]
	})
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true })
		if (previous === undefined) delete process.env[DomainLint.UPDATE_BASELINE_ENV]
		else process.env[DomainLint.UPDATE_BASELINE_ENV] = previous
	})

	it("fails with every finding against a missing baseline, and writes it when asked", async () => {
		const baselinePath = join(dir, "domains.baseline")
		await expect(DomainLint.expectDomainMap(libraryRegistry, { baselinePath })).rejects.toThrow(
			/2 finding\(s\)[\s\S]*Lending -> Catalog: BookLoaned\.book -> BookAdded/
		)
		process.env[DomainLint.UPDATE_BASELINE_ENV] = "1"
		await DomainLint.expectDomainMap(libraryRegistry, { baselinePath })
		expect(readFileSync(baselinePath, "utf8")).toBe(libraryBaseline)
		delete process.env[DomainLint.UPDATE_BASELINE_ENV]
		await expect(DomainLint.expectDomainMap(libraryRegistry, { baselinePath })).resolves.toMatchObject({
			edges: [{ from: "Lending", to: "Catalog", count: 2 }],
		})
	})

	it("still fails on rules after writing the baseline", async () => {
		const baselinePath = join(dir, "domains.baseline")
		writeFileSync(baselinePath, "")
		process.env[DomainLint.UPDATE_BASELINE_ENV] = "1"
		await expect(
			DomainLint.expectDomainMap(libraryRegistry, { baselinePath, rules: [{ deny: ["Lending", "Catalog"] }] })
		).rejects.toThrow(/Rule \{"deny":\["Lending","Catalog"\]\} forbids/)
	})

	it("an unlabelled registry has no cross-domain links", () => {
		const plain = new EventRegistry()
			.add("A", { payload: S.Struct({}), backlinks: {} })
			.add("B", { payload: S.Struct({}), backlinks: { a: "A" } })
		expect(DomainLint.checkDomainMap(DomainMap.domainMap(plain), "")).toEqual([])
	})
})
