// The company's requirements are named once and say how they refuse (AE04): the error name `refuse` is given stays a
// literal in the type, so it is the command's error; `.for(params)` binds a requirement to its query's parameters.
// Its queries carry their description in a field, which the Api shows (OpenAPI operation, MCP tool).
import type { ErrorsOf, EventIdBrand } from "graph-eventstore"
import { describe, expect, it } from "vitest"

import { Company, CurrentAssignment, PackageIsUnassigned, queries } from "../src/Company.ts"

type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

/** Compiles only while `AssignPackage` refuses with exactly `PackageAlreadyAssigned`. */
const assignErrors: Exactly<ErrorsOf<typeof Company.commands, "AssignPackage">, "PackageAlreadyAssigned"> = true

describe("the company's requirements and queries (AE04)", () => {
	it("a requirement is named once, refuses as `otherwise` says and binds to its query's parameters", () => {
		expect(assignErrors).toBe(true)
		expect(PackageIsUnassigned.name).toBe("PackageIsUnassigned")
		expect(PackageIsUnassigned.metadata).toEqual({
			name: "PackageIsUnassigned",
			description: "PackageIsUnassigned",
			errorTypeName: "PackageAlreadyAssigned",
			defaultMessage: "This package is already assigned to a courier.",
		})
		expect(PackageIsUnassigned.over).toBe(CurrentAssignment)
		const pkg = "p-1" as EventIdBrand<"PackageRegistered">
		const bound = PackageIsUnassigned.for({ pkg })
		expect(bound).toMatchObject({ _tag: "BoundRequirement", params: { pkg } })
		expect(bound.requirement).toBe(PackageIsUnassigned)
		// @ts-expect-error -- a courier's id is not a package's
		PackageIsUnassigned.for({ pkg: "c-1" as EventIdBrand<"CourierOnboarded"> })
	})

	it("every query says what it answers", () => {
		for (const query of queries) expect(query.description).toMatch(/\.$/)
		expect(CurrentAssignment.description).toBe("Who a package is assigned to.")
	})
})
