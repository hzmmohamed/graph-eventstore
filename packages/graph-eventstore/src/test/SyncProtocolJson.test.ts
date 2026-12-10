import { describe, expect, it } from "@effect/vitest"
import { Schema as S } from "effect"
import { AuthorizationError } from "../SyncProtocol.js"

// The sync RPC serializes typed errors as JSON. With `S.Unknown` values,
// v4's JSON codec refused `metadata` and the server sent a Defect instead of
// the typed AuthorizationError (found migrating event-sync-server, Effect 4
// wave 7).
describe("AuthorizationError on the JSON wire", () => {
	it("encodes metadata as plain JSON, the v3 shape", () => {
		const error = new AuthorizationError({ reason: "not a member", metadata: { chainId: "c-1" } })
		expect(S.encodeSync(S.toCodecJson(AuthorizationError))(error)).toEqual({
			_tag: "AuthorizationError",
			reason: "not a member",
			metadata: { chainId: "c-1" },
		})
	})

	it("encodes without metadata", () => {
		expect(
			S.encodeSync(S.toCodecJson(AuthorizationError))(new AuthorizationError({ reason: "nope" }))
		).toEqual({
			_tag: "AuthorizationError",
			reason: "nope",
		})
	})
})
