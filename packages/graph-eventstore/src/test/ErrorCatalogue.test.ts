/**
 * The error catalogue (ER01): surfaces read an error's wire mapping from data,
 * keyed by the error's tag. `scripts/error-catalogue.ts --check` covers the
 * other direction (every exported error class has an entry).
 */
import { describe, expect, it } from "@effect/vitest"

import { RequirementFailed } from "../CommandBuilder.js"
import { ErrorCatalogue } from "../ErrorCatalogue.js"
import { EventNotFoundError, OptimisticLockError } from "../GraphEventStoreClient.js"

describe("ErrorCatalogue", () => {
	it("maps a conflict to 409, retryable, and keeps OptimisticLockError internal", () => {
		const error = new OptimisticLockError({ expectedSequence: 1, actualSequence: 2 })
		const entry = ErrorCatalogue[error._tag]
		expect(entry.http).toBe(409)
		expect(entry.retryable).toBe(true)
		expect(entry.public).toBe(false)
	})

	it("maps a requirement's refusal to 409, not retryable", () => {
		const entry = ErrorCatalogue[RequirementFailed.name as "RequirementFailed"]
		expect(entry).toMatchObject({ layer: "command", kind: "expected", http: 409, retryable: false, mcp: "tool-error" })
	})

	it("maps a missing event to 404", () => {
		const error = new EventNotFoundError({ id: "e1" })
		expect(ErrorCatalogue[error._tag]).toMatchObject({ layer: "read", http: 404 })
	})

	it("maps every defect to 500 and an MCP internal error", () => {
		for (const entry of Object.values(ErrorCatalogue))
			if (entry.kind === "defect") expect([entry.http, entry.mcp]).toEqual([500, "internal-error"])
	})
})
