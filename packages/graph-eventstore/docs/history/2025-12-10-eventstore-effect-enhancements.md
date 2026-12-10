> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2025-12-10-eventstore-effect-enhancements.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# @routelab/eventstore-effect Enhancements Implementation Plan

**Status:** done — invariants/auth landed in graph-eventstore (DomainPrecondition.ts)

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Enhance @routelab/eventstore-effect with authorization support, instrumentation, domain invariants, proxy server, and network subscriptions based on updated event-sourcing-distilled.md

**Architecture:** Five major enhancements to the existing event sourcing package:
1. Authorization support in command slices (CCC pattern extended)
2. Instrumentation/observability with Effect Tracer
3. Domain invariants as explicit objects
4. EventStore proxy server for remote access
5. Network subscriptions with arbitrary starting points

**Tech Stack:** Effect-TS, @effect/rpc, @effect/platform-node, OpenTelemetry

---

## Task 1: Authorization Support in CommandSlice

**Files:**
- Modify: `packages/eventstore-effect/src/CommandSlice.ts`
- Test: `packages/eventstore-effect/test/CommandSlice.test.ts`

### Step 1: Add authorization types to CommandSlice.ts

Add authorization context types after existing imports:

```typescript
/**
 * Authorization query builder function type
 * Constructs query to retrieve events needed for permission checking
 */
export type AuthQueryBuilder<C> = (
	command: C,
	userId: string,
) => EventQuery

/**
 * Authorization checker function type
 * Validates if user has permission to execute command
 */
export type AuthChecker<C, E = never> = (
	command: C,
	userId: string,
	context: QueryResult,
) => Effect.Effect<boolean, E, never>

/**
 * Authorization error
 */
export class AuthorizationError extends Schema.TaggedError<AuthorizationError>()(
	"AuthorizationError",
	{
		message: Schema.String,
		userId: Schema.String,
		command: Schema.Unknown,
	},
) {}
```

**Run:** `pnpm build` in packages/eventstore-effect
**Expected:** Compiles successfully

### Step 2: Extend CommandSliceConfig with optional authorization

Update CommandSliceConfig interface:

```typescript
/**
 * Command slice configuration
 */
export interface CommandSliceConfig<C, R = void, E = never> {
	readonly contextQuery: (command: C) => EventQuery
	readonly handler: CommandHandler<C, R, E>
	// New optional authorization fields
	readonly authQuery?: AuthQueryBuilder<C>
	readonly authChecker?: AuthChecker<C, E>
}
```

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 3: Update makeCommandSlice to support authorization

Replace the existing makeCommandSlice implementation:

```typescript
/**
 * Create a command handler with CCC support and optional authorization
 */
export const makeCommandSlice = <C, R = void, E = never>(
	config: CommandSliceConfig<C, R, E>,
) => {
	return (
		command: C,
		userId?: string,
	): Effect.Effect<R, OptimisticLockError | EventStoreError | AuthorizationError | E, EventStore> =>
		Effect.gen(function* () {
			const store = yield* EventStore

			// Authorization check if configured
			if (config.authQuery && config.authChecker) {
				if (!userId) {
					yield* Effect.fail(
						new AuthorizationError({
							message: "User ID required for authorization",
							userId: "anonymous",
							command,
						}),
					)
				}

				const authQuery = config.authQuery(command, userId!)
				const authContext = yield* store.query(authQuery)
				const isAuthorized = yield* config.authChecker(command, userId!, authContext)

				if (!isAuthorized) {
					yield* Effect.fail(
						new AuthorizationError({
							message: "User not authorized to execute command",
							userId: userId!,
							command,
						}),
					)
				}
			}

			// Existing CCC logic
			const contextQuery = config.contextQuery(command)
			return yield* store.withCCC(contextQuery, (context) =>
				config.handler(command, context),
			)
		})
}
```

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 4: Write test for authorization

Create or update test file with authorization tests. Test multi-tenant authorization where users can only act on resources in their organization.

**Run:** `pnpm test -- CommandSlice.test.ts`
**Expected:** New tests pass

### Step 5: Update exports in index.ts

Add authorization exports to public API.

**Run:** `pnpm build`
**Expected:** Compiles and builds successfully

### Step 6: Commit authorization support

```bash
git add packages/eventstore-effect/src/CommandSlice.ts \
        packages/eventstore-effect/test/CommandSlice.test.ts \
        packages/eventstore-effect/src/index.ts
git commit -m "feat(eventstore-effect): add authorization support to command slices

- Add AuthQueryBuilder and AuthChecker types
- Extend CommandSliceConfig with optional auth fields
- Update makeCommandSlice to execute auth checks before CCC
- Add AuthorizationError for permission failures
- Add tests for multi-tenant authorization scenarios"
```

---

## Task 2: Instrumentation with Effect Tracer

**Files:**
- Create: `packages/eventstore-effect/src/Instrumentation.ts`
- Modify: `packages/eventstore-effect/src/Memory.ts`
- Modify: `packages/eventstore-effect/src/CommandSlice.ts`
- Test: `packages/eventstore-effect/test/Instrumentation.test.ts`

### Step 1: Create Instrumentation.ts with span attributes

Create module defining standard span attributes for event store operations (query, append, CCC, authorization).

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 2: Add instrumentation to Memory.ts query

Update query method to use `Effect.withSpan` with appropriate attributes.

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 3: Add instrumentation to Memory.ts append

Add spans to append operations, including CCC conflict annotations.

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 4: Add instrumentation to CommandSlice

Add spans around authorization checks and command execution.

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 5: Write instrumentation tests

Create tests that verify spans are created and annotated correctly.

**Run:** `pnpm test -- Instrumentation.test.ts`
**Expected:** Tests pass

### Step 6: Update exports

Export instrumentation utilities from index.ts.

**Run:** `pnpm build`
**Expected:** Builds successfully

### Step 7: Commit instrumentation

```bash
git add packages/eventstore-effect/src/Instrumentation.ts \
        packages/eventstore-effect/src/Memory.ts \
        packages/eventstore-effect/src/CommandSlice.ts \
        packages/eventstore-effect/src/index.ts \
        packages/eventstore-effect/test/Instrumentation.test.ts
git commit -m "feat(eventstore-effect): add observability instrumentation

- Create Instrumentation module with span attributes
- Add Effect.withSpan to query and append operations
- Instrument authorization checks in command slices
- Annotate CCC conflicts for debugging
- Add helper functions for structured logging"
```

---

## Task 3: Domain Invariants as Explicit Objects

**Files:**
- Create: `packages/eventstore-effect/src/DomainInvariant.ts`
- Modify: `packages/eventstore-effect/src/CommandSlice.ts`
- Test: `packages/eventstore-effect/test/DomainInvariant.test.ts`

### Step 1: Create DomainInvariant.ts with core types

Create domain invariant as an Effect-based object with description:

```typescript
/**
 * @fileoverview Domain invariants as explicit, self-documenting objects
 * @module DomainInvariant
 */

import { Effect, Schema } from "effect"
import type { QueryResult } from "./Event.js"

/**
 * Error when a domain invariant is violated
 */
export class InvariantViolationError extends Schema.TaggedError<InvariantViolationError>()(
	"InvariantViolationError",
	{
		invariantName: Schema.String,
		description: Schema.String,
		message: Schema.String,
		context: Schema.optional(Schema.Unknown),
	},
) {}

/**
 * A domain invariant is a business rule that must always hold
 *
 * Domain invariants are NOT composed with combinators (no allOf/anyOf/not).
 * Each invariant encapsulates its own logic, including any OR/AND conditions.
 *
 * Example: "User is either 10 or 20 years old" is ONE invariant that
 * internally checks (age === 10 || age === 20), not two separate invariants.
 */
export interface DomainInvariant<C = unknown, E = never> {
	/**
	 * Unique name for this invariant (e.g., "CourseCapacityNotExceeded")
	 */
	readonly name: string

	/**
	 * Human-readable description of what this invariant enforces
	 * This is documentation for domain experts and developers
	 */
	readonly description: string

	/**
	 * The invariant check as an Effect
	 * Returns true if invariant holds, false if violated
	 */
	readonly check: Effect.Effect<boolean, E, never>
}

/**
 * Create a domain invariant with command and context closure
 */
export const makeInvariant = <C, E = never>(
	name: string,
	description: string,
	check: (command: C, context: QueryResult) => Effect.Effect<boolean, E, never>,
) => {
	return (command: C, context: QueryResult): DomainInvariant<C, E> => ({
		name,
		description,
		check: check(command, context),
	})
}

/**
 * Run a single invariant, failing if violated
 */
export const checkInvariant = <C, E>(
	invariant: DomainInvariant<C, E>,
): Effect.Effect<void, InvariantViolationError | E, never> =>
	Effect.gen(function* () {
		const passed = yield* invariant.check
		if (!passed) {
			yield* Effect.fail(
				new InvariantViolationError({
					invariantName: invariant.name,
					description: invariant.description,
					message: `Domain invariant violated: ${invariant.description}`,
					context: { invariantName: invariant.name },
				}),
			)
		}
	})

/**
 * Run multiple invariants sequentially, failing on first violation
 * All provided invariants are REQUIRED - there is no optional composition
 */
export const checkAllInvariants = <C, E>(
	invariants: ReadonlyArray<DomainInvariant<C, E>>,
): Effect.Effect<void, InvariantViolationError | E, never> =>
	Effect.gen(function* () {
		for (const invariant of invariants) {
			yield* checkInvariant(invariant)
		}
	})
```

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 2: Extend CommandSliceConfig with invariants field

Update CommandSliceConfig to accept invariant factory functions:

```typescript
export interface CommandSliceConfig<C, R = void, E = never> {
	readonly contextQuery: (command: C) => EventQuery
	readonly handler: CommandHandler<C, R, E>
	readonly authQuery?: AuthQueryBuilder<C>
	readonly authChecker?: AuthChecker<C, E>
	// Invariant factories: given command and context, return invariant instances
	readonly invariants?: ReadonlyArray<
		(command: C, context: QueryResult) => DomainInvariant<C, E>
	>
}
```

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 3: Update makeCommandSlice to check invariants

Execute invariants after authorization but before handler:

```typescript
export const makeCommandSlice = <C, R = void, E = never>(
	config: CommandSliceConfig<C, R, E>,
) => {
	return (
		command: C,
		userId?: string,
	): Effect.Effect<
		R,
		| OptimisticLockError
		| EventStoreError
		| AuthorizationError
		| InvariantViolationError
		| E,
		EventStore
	> =>
		Effect.gen(function* () {
			const store = yield* EventStore

			// Authorization check (existing code)
			// ...

			// CCC with invariant checking
			const contextQuery = config.contextQuery(command)
			return yield* store.withCCC(contextQuery, (context) =>
				Effect.gen(function* () {
					// Check invariants if configured
					if (config.invariants && config.invariants.length > 0) {
						const invariantInstances = config.invariants.map((factory) =>
							factory(command, context),
						)
						yield* checkAllInvariants(invariantInstances)
					}

					// Run handler
					return yield* config.handler(command, context)
				}),
			)
		}).pipe(
			withSpan("CommandSlice.execute", {
				[SpanAttributes.COMMAND_USER_ID]: userId,
				[SpanAttributes.COMMAND_HAS_AUTH]: !!(config.authQuery && config.authChecker),
				"command.invariant_count": config.invariants?.length ?? 0,
			}),
		)
}
```

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 4: Write domain invariant tests

Create test/DomainInvariant.test.ts testing invariants WITHOUT combinators:

```typescript
import { describe, it, expect } from "vitest"
import { Effect } from "effect"
import { EventStore } from "../src/EventStore.js"
import { makeQuery, makeFilter } from "../src/Event.js"
import { MemoryEventStoreLayer } from "../src/Memory.js"
import { makeCommandSlice } from "../src/CommandSlice.js"
import { makeInvariant, InvariantViolationError } from "../src/DomainInvariant.js"

describe("DomainInvariant", () => {
	type TestEvents =
		| { eventType: "CoursePublished"; payload: { courseId: string; capacity: number } }
		| { eventType: "StudentEnrolled"; payload: { courseId: string; studentId: string } }

	interface EnrollCommand {
		courseId: string
		studentId: string
	}

	it.effect("should enforce invariant: course capacity not exceeded", () =>
		Effect.gen(function* () {
			const store = yield* EventStore

			// Arrange: Create course with capacity 2
			yield* store.append([
				{ eventType: "CoursePublished", payload: { courseId: "course-1", capacity: 2 } },
			])

			// Define invariant factory
			const courseCapacityNotExceeded = makeInvariant<EnrollCommand>(
				"CourseCapacityNotExceeded",
				"The number of enrolled students must not exceed course capacity",
				(cmd, context) =>
					Effect.succeed(() => {
						const course = context.events.find(
							(e) =>
								e.eventType === "CoursePublished" && e.payload.courseId === cmd.courseId,
						)
						const enrollments = context.events.filter(
							(e) =>
								e.eventType === "StudentEnrolled" && e.payload.courseId === cmd.courseId,
						)
						if (!course) return false
						return enrollments.length < course.payload.capacity
					}),
			)

			// Define command slice with invariant
			const enrollStudent = makeCommandSlice<EnrollCommand, void>({
				contextQuery: (cmd) =>
					makeQuery(
						makeFilter<TestEvents>()(["CoursePublished", "StudentEnrolled"], [
							{ courseId: cmd.courseId },
						]),
					),
				invariants: [courseCapacityNotExceeded],
				handler: (cmd) =>
					Effect.succeed({
						events: [
							{
								eventType: "StudentEnrolled",
								payload: { courseId: cmd.courseId, studentId: cmd.studentId },
							},
						],
						result: undefined,
					}),
			})

			// Act: Enroll 2 students successfully
			yield* enrollStudent({ courseId: "course-1", studentId: "student-1" })
			yield* enrollStudent({ courseId: "course-1", studentId: "student-2" })

			// Act: Try to enroll 3rd student
			const result = yield* Effect.either(
				enrollStudent({ courseId: "course-1", studentId: "student-3" }),
			)

			// Assert: Should fail with invariant violation
			expect(result._tag).toBe("Left")
			if (result._tag === "Left") {
				expect(result.left).toBeInstanceOf(InvariantViolationError)
				expect(result.left.invariantName).toBe("CourseCapacityNotExceeded")
				expect(result.left.description).toContain("capacity")
			}
		}).pipe(Effect.provide(MemoryEventStoreLayer)),
	)

	it.effect("should support invariant with internal OR logic", () =>
		Effect.gen(function* () {
			const store = yield* EventStore

			type AgeEvents = { eventType: "UserRegistered"; payload: { userId: string; age: number } }

			interface RegisterCommand {
				userId: string
				age: number
			}

			// This is ONE invariant that internally checks OR condition
			const ageIs10Or20 = makeInvariant<RegisterCommand>(
				"AgeIs10Or20",
				"User age must be either 10 or 20 years old",
				(cmd, context) =>
					Effect.succeed(() => {
						// The OR logic is INSIDE the invariant, not composed externally
						return cmd.age === 10 || cmd.age === 20
					}),
			)

			const registerUser = makeCommandSlice<RegisterCommand, void>({
				contextQuery: (cmd) =>
					makeQuery(makeFilter<AgeEvents>()(["UserRegistered"], [{ userId: cmd.userId }])),
				invariants: [ageIs10Or20],
				handler: (cmd) =>
					Effect.succeed({
						events: [
							{
								eventType: "UserRegistered",
								payload: { userId: cmd.userId, age: cmd.age },
							},
						],
						result: undefined,
					}),
			})

			// Valid ages
			yield* registerUser({ userId: "user-1", age: 10 })
			yield* registerUser({ userId: "user-2", age: 20 })

			// Invalid age
			const result = yield* Effect.either(registerUser({ userId: "user-3", age: 15 }))
			expect(result._tag).toBe("Left")
		}).pipe(Effect.provide(MemoryEventStoreLayer)),
	)

	it.effect("should check multiple independent invariants", () =>
		Effect.gen(function* () {
			const store = yield* EventStore

			yield* store.append([
				{ eventType: "CoursePublished", payload: { courseId: "course-1", capacity: 10 } },
			])

			const courseCapacityNotExceeded = makeInvariant<EnrollCommand>(
				"CourseCapacityNotExceeded",
				"Course must have available capacity",
				(cmd, context) =>
					Effect.succeed(() => {
						const course = context.events.find(
							(e) =>
								e.eventType === "CoursePublished" && e.payload.courseId === cmd.courseId,
						)
						const enrollments = context.events.filter(
							(e) =>
								e.eventType === "StudentEnrolled" && e.payload.courseId === cmd.courseId,
						)
						return course && enrollments.length < course.payload.capacity
					}),
			)

			const studentNotAlreadyEnrolled = makeInvariant<EnrollCommand>(
				"StudentNotAlreadyEnrolled",
				"Student must not be already enrolled in the course",
				(cmd, context) =>
					Effect.succeed(() => {
						const existing = context.events.find(
							(e) =>
								e.eventType === "StudentEnrolled" &&
								e.payload.courseId === cmd.courseId &&
								e.payload.studentId === cmd.studentId,
						)
						return !existing
					}),
			)

			// Both invariants are REQUIRED (not combined with allOf, just both present)
			const enrollStudent = makeCommandSlice<EnrollCommand, void>({
				contextQuery: (cmd) =>
					makeQuery(
						makeFilter<TestEvents>()(["CoursePublished", "StudentEnrolled"], [
							{ courseId: cmd.courseId },
						]),
					),
				invariants: [courseCapacityNotExceeded, studentNotAlreadyEnrolled],
				handler: (cmd) =>
					Effect.succeed({
						events: [
							{
								eventType: "StudentEnrolled",
								payload: { courseId: cmd.courseId, studentId: cmd.studentId },
							},
						],
						result: undefined,
					}),
			})

			// First enrollment succeeds
			yield* enrollStudent({ courseId: "course-1", studentId: "student-1" })

			// Duplicate enrollment fails (second invariant violated)
			const result = yield* Effect.either(
				enrollStudent({ courseId: "course-1", studentId: "student-1" }),
			)
			expect(result._tag).toBe("Left")
			if (result._tag === "Left") {
				expect(result.left.invariantName).toBe("StudentNotAlreadyEnrolled")
			}
		}).pipe(Effect.provide(MemoryEventStoreLayer)),
	)
})
```

**Run:** `pnpm test -- DomainInvariant.test.ts`
**Expected:** 3/3 tests pass

### Step 5: Update exports

Export domain invariant utilities:

```typescript
// Domain Invariants
export {
	makeInvariant,
	checkInvariant,
	checkAllInvariants,
	InvariantViolationError,
	type DomainInvariant,
} from "./DomainInvariant.js"
```

**Run:** `pnpm build`
**Expected:** Builds successfully

### Step 6: Commit domain invariants

```bash
git add packages/eventstore-effect/src/DomainInvariant.ts \
        packages/eventstore-effect/src/CommandSlice.ts \
        packages/eventstore-effect/src/index.ts \
        packages/eventstore-effect/test/DomainInvariant.test.ts
git commit -m "feat(eventstore-effect): add domain invariants as explicit objects

- Create DomainInvariant as Effect-based objects with descriptions
- No combinators: each invariant encapsulates its own logic
- Invariants are self-documenting with name and description
- Multiple invariants are all REQUIRED when specified
- Integrate invariant checking into CommandSlice before handler
- Add InvariantViolationError with invariant metadata
- Add tests for single invariants, internal OR logic, and multiple invariants"
```

---

## Task 4: EventStore Proxy Server

**Files:**
- Create: `packages/eventstore-effect/src/server/RpcSchema.ts`
- Create: `packages/eventstore-effect/src/server/RpcHandlers.ts`
- Create: `packages/eventstore-effect/src/server/ProxyServer.ts`
- Create: `packages/eventstore-effect/src/client/ProxyClient.ts`
- Modify: `packages/eventstore-effect/package.json`
- Test: `packages/eventstore-effect/test/ProxyServer.test.ts`

### Step 1: Add RPC dependencies to package.json

Add `@effect/rpc`, `@effect/rpc-http`, `@effect/platform`, `@effect/platform-node` to dependencies.

**Run:** `pnpm install`
**Expected:** Dependencies installed

### Step 2: Create RpcSchema.ts with query and append schemas

Define QueryRequest, QueryResponse, AppendRequest, AppendResponse using Effect Schema and @effect/rpc Router.

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 3: Create RpcHandlers.ts implementing EventStore operations

Implement handlers that delegate to EventStore service with instrumentation.

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 4: Create ProxyServer.ts with HTTP endpoint

Create HTTP server using @effect/platform with /rpc endpoint and /health check.

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 5: Create ProxyClient.ts for remote access

Implement EventStoreService interface backed by HTTP RPC client.

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 6: Write proxy server tests

Test query and append operations over HTTP, verify CCC works remotely.

**Run:** `pnpm test -- ProxyServer.test.ts`
**Expected:** Tests pass

### Step 7: Update exports

Export server and client modules from index.ts.

**Run:** `pnpm build`
**Expected:** Builds successfully

### Step 8: Commit proxy server

```bash
git add packages/eventstore-effect/src/server/ \
        packages/eventstore-effect/src/client/ \
        packages/eventstore-effect/src/index.ts \
        packages/eventstore-effect/test/ProxyServer.test.ts \
        packages/eventstore-effect/package.json
git commit -m "feat(eventstore-effect): add EventStore proxy server and client

- Create RPC schema with query and append operations
- Implement RPC handlers backed by EventStore service
- Create HTTP proxy server using @effect/rpc-http
- Create proxy client for remote EventStore access
- Support CCC operations over network with automatic retry
- Add health check endpoint for server monitoring"
```

---

## Task 5: Network Subscriptions with Arbitrary Starting Points

**Files:**
- Modify: `packages/eventstore-effect/src/server/RpcSchema.ts`
- Create: `packages/eventstore-effect/src/server/SubscriptionServer.ts`
- Modify: `packages/eventstore-effect/src/server/RpcHandlers.ts`
- Create: `packages/eventstore-effect/src/client/SubscriptionClient.ts`
- Modify: `packages/eventstore-effect/src/server/ProxyServer.ts`
- Test: `packages/eventstore-effect/test/Subscription.test.ts`

### Step 1: Add subscription types to RpcSchema.ts

Add SubscribeRequest, SubscriptionEvent, UnsubscribeRequest schemas and extend EventStoreRpc with subscribe/unsubscribe operations.

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 2: Create SubscriptionServer.ts with SubscriptionManager

Implement service managing active subscriptions with in-memory metadata (subscriptionId, query, fromSequence).

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 3: Implement subscribe method with filtering

Create filtered event stream starting from requested sequence number, applying query predicates.

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 4: Update RpcHandlers.ts with subscription handlers

Add subscribe and unsubscribe handlers to RPC layer.

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 5: Create SubscriptionClient.ts for remote subscriptions

Implement client API for subscribing to remote EventStore streams.

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 6: Integrate subscriptions with ProxyServer

Add SubscriptionManagerLayer to ProxyServer dependencies.

**Run:** `pnpm build`
**Expected:** Compiles successfully

### Step 7: Write subscription tests

Test subscribing from sequence 0, arbitrary sequence numbers, and query-based filtering.

**Run:** `pnpm test -- Subscription.test.ts`
**Expected:** Tests pass

### Step 8: Update exports

Export subscription server and client modules from index.ts.

**Run:** `pnpm build`
**Expected:** Builds successfully

### Step 9: Commit subscription support

```bash
git add packages/eventstore-effect/src/server/SubscriptionServer.ts \
        packages/eventstore-effect/src/server/RpcSchema.ts \
        packages/eventstore-effect/src/server/RpcHandlers.ts \
        packages/eventstore-effect/src/client/SubscriptionClient.ts \
        packages/eventstore-effect/src/server/ProxyServer.ts \
        packages/eventstore-effect/src/index.ts \
        packages/eventstore-effect/test/Subscription.test.ts
git commit -m "feat(eventstore-effect): add network subscriptions with arbitrary starting points

- Create SubscriptionManager for managing active subscriptions
- Add subscribe/unsubscribe RPC operations
- Support subscribing from arbitrary sequence numbers
- Apply event query filters to subscription streams
- Create subscription client for remote event streaming
- Integrate subscriptions with proxy server
- Add in-memory subscription metadata (not persisted)
- Add tests for subscription filtering and replay"
```

---

## Summary

This plan implements five major enhancements to `@routelab/eventstore-effect`:

1. **Authorization Support** - Extends CommandSlice with optional auth queries and checkers, following the CCC pattern for permission verification
2. **Instrumentation** - Adds Effect tracing with span attributes for queries, appends, CCC operations, and authorization
3. **Domain Invariants** - Creates composable invariant objects that execute before command handlers, with allOf/anyOf/not combinators
4. **Proxy Server** - Enables remote EventStore access via HTTP RPC, supporting query, append, and CCC operations over the network
5. **Network Subscriptions** - Allows clients to subscribe to event streams from arbitrary starting points with query-based filtering

**Testing Strategy:**
- Each feature has dedicated tests
- Tests use MemoryEventStore for fast, isolated execution
- Integration tests verify RPC server/client communication
- All tests follow Effect.gen patterns

**Dependencies Added:**
- `@effect/rpc` and `@effect/rpc-http` for RPC operations
- `@effect/platform` and `@effect/platform-node` for HTTP server

**Documentation:**
After completing implementation, update README.md with:
- Authorization examples
- Instrumentation setup guide
- Domain invariant patterns
- Proxy server deployment
- Subscription client usage

---

**Total Implementation:** 5 major tasks, 38 steps
**Estimated Complexity:** Medium-High (requires understanding Effect RPC, streams, and distributed systems)
**Prerequisites:** Completed Phases 1, 2, 4 from original implementation

**Next Steps After Implementation:**
1. Update main README with new features
2. Create examples demonstrating each enhancement
3. Add performance benchmarks for proxy vs. direct access
4. Document deployment patterns for production use
