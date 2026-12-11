import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, MutableHashMap, Option, Schema as S } from "effect"

import { CommandRegistry } from "../CmdRegistry.js"
import { UndeclaredEventEmitted } from "../CommandBuilder.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { Sequenced } from "../Sequenced.js"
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
						chain.add("org", {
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
				const orgChain = DraftEventChain.create(stressRegistry).add("org", {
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

						return chain.add("project", {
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
						chain.add("org", {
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

						return chain.add("org", {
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

describe("CommandBuilder - what execute returns (T32)", () => {
	const registry = new CommandRegistry(stressRegistry)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("returns the chain's ids, its named ids, the inserted ids and a position", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				// No version: it is optional.
				const cmd = registry
					.defineCommand("OpenOrgWithProject", {})
					.withInput(S.Struct({}))
					.emits(["Organization", "Project"])
					.handler((_input, chain) =>
						chain
							.add("org", { tag: "Organization", payload: {}, backlinks: {} })
							.add("project", (c) => ({
								tag: "Project",
								payload: {},
								backlinks: { org: c.refs.org },
							}))
					)
					.build()

				const first = yield* cmd.execute({}, undefined)
				expect(first._tag).toBe("Success")
				if (first._tag !== "Success") return
				const { ids, namedIds, insertedIds, position, reply } = first.success
				expect(ids).toEqual([namedIds.org, namedIds.project])
				expect(insertedIds).toEqual(ids)
				expect(position).toBeInstanceOf(Sequenced)
				expect(position.sequence).toBe(yield* store.getLatestSequenceNumber)
				expect(reply).toBeUndefined()
				expect(yield* store.getById(namedIds.project)).toMatchObject({ tag: "Project" })

				// Run again: the same ids, nothing inserted (the chain converged).
				const again = yield* cmd.execute({}, undefined)
				expect(again._tag).toBe("Success")
				if (again._tag !== "Success") return
				expect(again.success.namedIds).toEqual(namedIds)
				expect(again.success.insertedIds).toEqual([])
			})
		)
	)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("returns the reply the handler produced", () =>
			Effect.gen(function* () {
				const cmd = registry
					.defineCommand("OpenOrgWithReply", { version: "1.0.0" })
					.withInput(S.Struct({ label: S.String }))
					.emits(["Organization"])
					.reply(S.Struct({ greeting: S.String }))
					.handler(({ payload }, chain) => ({
						chain: chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
						reply: { greeting: `hello ${payload.label}` },
					}))
					.build()

				const result = yield* cmd.execute({ label: "org" }, undefined)
				expect(result._tag).toBe("Success")
				if (result._tag !== "Success") return
				expect(result.success.reply).toEqual({ greeting: "hello org" })
				expect(cmd.replySchema).toBeDefined()
			})
		)
	)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("a chain with a tag outside .emits is a defect, and nothing is appended", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const before = yield* store.getLatestSequenceNumber
				const cmd = registry
					.defineCommand("SneaksAProject", { version: "1.0.0" })
					.withInput(S.Struct({}))
					.emits(["Organization"])
					// The handler's type rejects the undeclared tag (see
					// CommandBuilder.test.types.ts); the cast reaches the runtime check.
					.handler(
						((_input: unknown, chain: DraftEventChain<typeof stressRegistry, {}, {}>) =>
							chain
								.add("org", { tag: "Organization", payload: {}, backlinks: {} })
								.add("project", (c) => ({
									tag: "Project",
									payload: {},
									backlinks: { org: c.refs.org },
								}))) as never
					)
					.build()

				const exit = yield* Effect.exit(cmd.execute({}, undefined))
				expect(Exit.isFailure(exit)).toBe(true)
				if (!Exit.isFailure(exit)) return
				const defect = Cause.squash(exit.cause)
				expect(defect).toBeInstanceOf(UndeclaredEventEmitted)
				expect(defect).toMatchObject({
					command: "SneaksAProject",
					tags: ["Project"],
					emits: ["Organization"],
				})
				expect(yield* store.getLatestSequenceNumber).toBe(before)
			})
		)
	)
})
