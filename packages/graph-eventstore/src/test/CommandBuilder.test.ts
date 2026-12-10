import { describe, expect, it } from "@effect/vitest"
import { Effect, MutableHashMap, Option, Schema as S } from "effect"

import { CommandRegistry } from "../CmdRegistry.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { MemoryTestLayer, stressRegistry } from "./fixtures.js"

// Use the stressRegistry from fixtures which has proper versioned events
const cmdRegistry = new CommandRegistry(stressRegistry)

describe("CommandBuilder - UserDataSchema", () => {
	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("should work without UserDataSchema (default empty object)", () =>
			Effect.gen(function* () {
				const store = yield* EventStore

				// Define command without user data - handler returns DraftEventChain
				const registerOrgCmd = cmdRegistry
					.defineCommand("RegisterOrg", { version: "1.0.0" })
					.withInput(
						S.Struct({
							name: S.String,
						})
					)
					.emits(["Organization"])
					.handler((_input, chain) =>
						chain.addWithRef("org", {
							tag: "Organization",
							payload: {},
							backlinks: {},
						})
					)
					.build()

				// Execute command without userData
				const result = cmdRegistry.registerCommand(registerOrgCmd)
				const cmd = Option.getOrThrow(MutableHashMap.get(cmdRegistry.commandSpecs, result))

				yield* cmd
					.execute({ name: "Test Org" }, undefined)
					.pipe(Effect.provideService(EventStore, store))

				expect(result).toBe("RegisterOrg")
			})
		)
	)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("should work with explicit UserDataSchema", () =>
			Effect.gen(function* () {
				const store = yield* EventStore

				// First create an organization using DraftEventChain
				const orgChain = DraftEventChain.create(stressRegistry).addWithRef("org", {
					tag: "Organization",
					payload: {},
					backlinks: {},
				})
				const orgResult = yield* store.append(orgChain)
				const orgId = orgResult.namedIds.org

				// Define user data schema
				const UserDataSchema = S.Struct({
					userId: S.String,
					role: S.Literals(["admin", "user"]),
				})

				// Define command with user data - handler returns DraftEventChain
				const createProjectCmd = cmdRegistry
					.defineCommand("CreateProject", { version: "1.0.0" })
					.withInput(
						S.Struct({
							orgId: S.String,
						})
					)
					.emits(["Project"])
					.withUserData(UserDataSchema)
					.handler(({ payload, userData }, chain) => {
						// Verify userData is typed correctly
						const typedUserData = userData as S.Schema.Type<typeof UserDataSchema>
						expect(typedUserData.role).toBeDefined()
						expect(typedUserData.userId).toBeDefined()

						return chain.addWithRef("project", {
							tag: "Project",
							payload: {},
							backlinks: { org: payload.orgId as any },
						})
					})
					.build()

				// Execute command with userData
				const result = cmdRegistry.registerCommand(createProjectCmd)
				const cmd = Option.getOrThrow(MutableHashMap.get(cmdRegistry.commandSpecs, result))

				yield* cmd
					.execute({ orgId }, { userId: "user-123", role: "admin" })
					.pipe(Effect.provideService(EventStore, store))

				expect(result).toBe("CreateProject")
			})
		)
	)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("should fail when invalid userData is provided", () =>
			Effect.gen(function* () {
				const store = yield* EventStore

				const UserDataSchema = S.Struct({
					userId: S.String,
					role: S.Literals(["admin", "user"]),
				})

				const cmd = cmdRegistry
					.defineCommand("FailCommand", { version: "1.0.0" })
					.withInput(S.Struct({ data: S.String }))
					.emits(["Organization"])
					.withUserData(UserDataSchema)
					.handler((_input, chain) =>
						chain.addWithRef("org", {
							tag: "Organization",
							payload: {},
							backlinks: {},
						})
					)
					.build()

				const cmdName = cmdRegistry.registerCommand(cmd)
				const cmdDef = Option.getOrThrow(MutableHashMap.get(cmdRegistry.commandSpecs, cmdName))

				// Execute with invalid userData (missing required fields)
				const result = yield* Effect.result(
					cmdDef
						.execute(
							{ data: "test" },
							{ userId: "user-123" } // Missing 'role'
						)
						.pipe(Effect.provideService(EventStore, store))
				)

				// Invalid input is a domain outcome: `Result.fail(SchemaError)` in the
				// success channel (HTTP 400), never an infrastructure failure.
				expect(result._tag).toBe("Success")
				if (result._tag === "Success") {
					expect(result.success._tag).toBe("Failure")
					if (result.success._tag === "Failure") {
						expect(result.success.failure._tag).toBe("SchemaError")
					}
				}
			})
		)
	)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("should work with default empty userData when withUserData is not called", () =>
			Effect.gen(function* () {
				const store = yield* EventStore

				const cmd = cmdRegistry
					.defineCommand("SimpleCommand", { version: "1.0.0" })
					.withInput(S.Struct({ name: S.String }))
					.emits(["Organization"])
					.handler(({ userData }, chain) => {
						// userData should be an empty object {}
						expect(userData).toEqual({})

						return chain.addWithRef("org", {
							tag: "Organization",
							payload: {},
							backlinks: {},
						})
					})
					.build()

				const cmdName = cmdRegistry.registerCommand(cmd)
				const cmdDef = Option.getOrThrow(MutableHashMap.get(cmdRegistry.commandSpecs, cmdName))

				// Execute without providing userData (should default to {})
				yield* cmdDef
					.execute({ name: "charlie" }, undefined)
					.pipe(Effect.provideService(EventStore, store))

				expect(cmdName).toBe("SimpleCommand")
			})
		)
	)
})
