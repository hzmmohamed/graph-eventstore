/** @effect-diagnostics floatingEffect:skip-file */

import { DraftEventChain } from "../DraftEventChain.js"

import type { EventRegistry, SchemaNoContext } from "../EventRegistry.js"
import type { EventStore } from "../GraphEventStoreClient.js"
import type { EventIdBrand } from "../GraphNode.js"
import type { Schema } from "effect"

// Assume we have a registry with these events defined
declare const registry: EventRegistry<
	{ Core: { label: "Core"; description: "Core events" } },
	{
		OrganizationCreated: {
			tag: "OrganizationCreated"
			payload: SchemaNoContext
			backlinks: {}
			description: string
		}
		ProjectCreated: {
			tag: "ProjectCreated"
			payload: SchemaNoContext
			backlinks: {
				organization: "OrganizationCreated"
				createdBy: "UserAccountCreated"
			}
			description: string
		}
		ZoneCreated: {
			tag: "ZoneCreated"
			payload: SchemaNoContext
			backlinks: {
				project: "ProjectCreated"
				createdBy: "UserAccountCreated"
			}
			description: string
		}
		SegmentAdded: {
			tag: "SegmentAdded"
			payload: SchemaNoContext
			backlinks: { zone: "ZoneCreated"; addedBy: "UserAccountCreated" }
			description: string
		}
	}
>

// Declare a mock store for type testing
declare const store: typeof EventStore.Service

// ============================================================================
// Example 1: Self-contained chain (no external inputs)
// ============================================================================
declare const existingUserId: EventIdBrand<"UserAccountCreated">

const selfContainedChain = DraftEventChain.create(registry)
	.add("org", {
		tag: "OrganizationCreated",
		payload: { name: "Acme Corp" },
		backlinks: {},
	})
	.add((ctx) => ({
		tag: "ProjectCreated",

		payload: { name: "Traffic Study" },
		backlinks: {
			organization: ctx.refs.org, // References the "org" node above
			createdBy: existingUserId,
		},
	}))

// Append directly - no inputs required
store.append(selfContainedChain)
// result.namedIds.org: EventIdBrand<"OrganizationCreated">

// ============================================================================
// Example 2: Chain with input requirements (cannot append alone)
// ============================================================================

// This chain REQUIRES a project to exist - it declares an input slot
const zoneChain = DraftEventChain.create(registry)
	.add("zone", (ctx) => ({
		tag: "ZoneCreated",
		payload: { name: "Downtown Zone" },
		backlinks: {
			project: ctx.input("projectId", "ProjectCreated"), // INPUT SLOT
			createdBy: ctx.input("user", "UserAccountCreated"),
		},
	}))
	.add("segment", (ctx) => ({
		tag: "SegmentAdded",
		payload: { name: "North Segment" },
		backlinks: {
			zone: ctx.refs.zone, // References the zone we just added
			addedBy: ctx.input("user", "UserAccountCreated"),
		},
	}))

// Check what inputs are needed
console.log(zoneChain.getRequiredInputs())
// => [{ name: "projectId", tag: "ProjectCreated" }, { name: "user", tag: "UserAccountCreated" }]

// This does NOT compile - zoneChain has unsatisfied inputs:
// The return type is `never` when Required has keys
// @ts-expect-error -- append returns never for chains with unsatisfied inputs
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- type-level test, expression validates compile-time type error
store.append(zoneChain).pipe

// ============================================================================
// Example 3: Satisfying inputs with provide()
// ============================================================================

// If you already have an existing project ID
declare const existingProjectId: EventIdBrand<"ProjectCreated">

const satisfiedChain = zoneChain.provide({
	projectId: existingProjectId,
	user: existingUserId,
})

// Now it can be appended
store.append(satisfiedChain)
// result.namedIds.zone: EventIdBrand<"ZoneCreated">
// result.namedIds.segment: EventIdBrand<"SegmentAdded">

// ============================================================================
// Example 4: Composing chains to satisfy inputs
// ============================================================================

// Chain that creates org + project
const projectChain = DraftEventChain.create(registry)
	.add("org", {
		tag: "OrganizationCreated",
		payload: { name: "City Transit" },
		backlinks: {},
	})
	.add("project", (ctx) => ({
		tag: "ProjectCreated",
		payload: { name: "2024 Survey" },
		backlinks: {
			organization: ctx.refs.org,
			createdBy: ctx.input("user", "UserAccountCreated"),
		},
	}))

// Compose: projectChain's "project" output satisfies zoneChain's "projectId" input
// userId is still open — provide it directly
const fullChain = projectChain
	.compose(zoneChain, { projectId: "project" })
	.provide({ user: existingUserId })

// fullChain has NO unsatisfied inputs - it can be appended
store.append(fullChain)
// result.namedIds.org: EventIdBrand<"OrganizationCreated">
// result.namedIds.project: EventIdBrand<"ProjectCreated">
// result.namedIds.zone: EventIdBrand<"ZoneCreated">
// result.namedIds.segment: EventIdBrand<"SegmentAdded">

// ============================================================================
// Example 5: Reusable "template" chains
// ============================================================================

// Define a reusable chain template that creates zones with segments
const makeZoneWithSegments = (zoneName: string, segmentNames: string[]) =>
	DraftEventChain.create(registry)
		.add("zone", (ctx) => ({
			tag: "ZoneCreated",
			payload: { name: zoneName },
			backlinks: {
				project: ctx.input("project", "ProjectCreated"),
				createdBy: ctx.input("user", "UserAccountCreated"),
			},
		}))
		// Add multiple segments referencing the zone
		.add("segment1", (ctx) => ({
			tag: "SegmentAdded",
			payload: { name: segmentNames[0] ?? "Segment 1" },
			backlinks: {
				zone: ctx.refs.zone,
				addedBy: ctx.input("user", "UserAccountCreated"),
			},
		}))

// Create multiple zone chains
const zone1 = makeZoneWithSegments("Zone A", ["North", "South"])
const zone2 = makeZoneWithSegments("Zone B", ["East", "West"])

// Both require { project, user } inputs
// Compose with a project chain and provide the user
const seededProject = projectChain
	.compose(zone1, { project: "project" })
	.provide({ user: existingUserId })

store.append(seededProject)

// Both instances define "zone" and "segment1", so composing the second would
// throw at runtime; it is a compile error instead
// @ts-expect-error -- node name "zone" is defined in both chains
projectChain.compose(zone1, { project: "project" }).compose(zone2, { project: "project" })

// ============================================================================
// Honest composition types: naming mistakes are compile errors
// ============================================================================

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const orgChain = DraftEventChain.create(registry).add("org", {
	tag: "OrganizationCreated",
	payload: { name: "Org" },
	backlinks: {},
})
const otherOrgChain = DraftEventChain.create(registry).add("other", {
	tag: "OrganizationCreated",
	payload: { name: "Other" },
	backlinks: {},
})
const anonymousOrg = DraftEventChain.create(registry).add({
	tag: "OrganizationCreated",
	payload: { name: "Anonymous" },
	backlinks: {},
})
const anonymousProject = DraftEventChain.create(registry).add({
	tag: "ProjectCreated",
	payload: { name: "Anonymous" },
	backlinks: { organization: existingOrgId, createdBy: existingUserId },
})
declare const existingOrgId: EventIdBrand<"OrganizationCreated">
declare const namedChains: ReadonlyArray<typeof orgChain>
declare const anonymousChains: ReadonlyArray<typeof anonymousOrg>

// concat([a, b]) exposes both names (F1)
const concatenated = DraftEventChain.concat([orgChain, otherOrgChain])
export type ConcatDefined = Expect<
	Equal<
		DraftEventChain.InferDefined<typeof concatenated>,
		{ org: "OrganizationCreated"; other: "OrganizationCreated" }
	>
>
store.append(concatenated).pipe((effect) => effect)
export type ConcatAppended = Expect<
	Equal<
		DraftEventChain.InferAppended<typeof concatHybrid>,
		"OrganizationCreated" | "ProjectCreated"
	>
>
const concatHybrid = DraftEventChain.concat([orgChain, anonymousOrg, anonymousProject])

// concat rejects a name defined by two chains (F2)
// @ts-expect-error -- node name "org" is defined by more than one chain
DraftEventChain.concat([orgChain, orgChain])
// ... and says so explicitly with names: "keep"
// @ts-expect-error -- node name "org" is defined by more than one chain
DraftEventChain.concat([orgChain, orgChain], { names: "keep" })
// a list built at runtime keeps no names: named chains in it do not compile (F2)
// @ts-expect-error -- a list built at runtime keeps no names
DraftEventChain.concat(namedChains)
// @ts-expect-error -- a list built at runtime keeps no names
DraftEventChain.concat([...anonymousChains, otherOrgChain])
// @ts-expect-error -- concat requires at least one chain
DraftEventChain.concat([])
// concat rejects a chain with unsatisfied inputs
// @ts-expect-error -- zoneChain still requires projectId and user
DraftEventChain.concat([orgChain, zoneChain])
// @ts-expect-error -- names is "keep" or "indexed"
DraftEventChain.concat([orgChain], { names: "scoped" })

// concat of a list built at runtime of anonymous chains; the result has no names
const batch = DraftEventChain.concat([...anonymousChains, anonymousProject])
export type ConcatAllDefined = Expect<Equal<DraftEventChain.InferDefined<typeof batch>, {}>>
export type ConcatAllAppended = Expect<
	Equal<DraftEventChain.InferAppended<typeof batch>, "OrganizationCreated" | "ProjectCreated">
>
store.append(batch)
store.append(DraftEventChain.concat(anonymousChains))
// an indexed concat takes named chains built at runtime
store.append(DraftEventChain.concat(namedChains, { names: "indexed" }))
// @ts-expect-error -- concat takes satisfied chains
DraftEventChain.concat([orgChain, zoneChain], { names: "indexed" })

// add(name, …) rejects a name already defined in the chain (F3) ...
orgChain.add(
	// @ts-expect-error -- node name "org" is already defined in this chain
	"org",
	{ tag: "OrganizationCreated", payload: { name: "Again" }, backlinks: {} }
)
// ... while a fresh name still infers its literal
const twoOrgs = orgChain.add("second", {
	tag: "OrganizationCreated",
	payload: { name: "Second" },
	backlinks: {},
})
export type FreshNameInfers = Expect<
	Equal<keyof DraftEventChain.InferDefined<typeof twoOrgs>, "org" | "second">
>

// compose: a mapping can only name a node of the slot's tag (F4b)
projectChain.compose(zoneChain, {
	// @ts-expect-error -- "org" is an OrganizationCreated node, the slot wants ProjectCreated
	projectId: "org",
})
// compose: a mapping can only name a slot the other chain requires
projectChain.compose(
	zoneChain,
	// @ts-expect-error -- "bogus" is not an input slot of zoneChain
	{ projectId: "project", bogus: "project" }
)
// compose: node names defined in both chains are rejected (F4a)
// @ts-expect-error -- node name "org" is defined in both chains
projectChain.compose(orgChain, {})

// compose: one slot name required with two different tags is rejected (F4c)
const needsUserAsOrg = DraftEventChain.create(registry).add("lone", (ctx) => ({
	tag: "ProjectCreated",
	payload: { name: "Lone" },
	backlinks: {
		organization: ctx.input("user", "OrganizationCreated"),
		createdBy: existingUserId,
	},
}))
// @ts-expect-error -- slot "user" is required as UserAccountCreated and as OrganizationCreated
projectChain.compose(needsUserAsOrg, {})

// compose: a shared slot with the same tag stays legal and merges
const sharedUser = projectChain.compose(zoneChain, { projectId: "project" })
export type SharedSlotMerges = Expect<
	Equal<DraftEventChain.InferRequired<typeof sharedUser>, { user: "UserAccountCreated" }>
>
export type ComposedDefined = Expect<
	Equal<
		DraftEventChain.InferDefined<typeof sharedUser>,
		{
			org: "OrganizationCreated"
			project: "ProjectCreated"
			zone: "ZoneCreated"
			segment: "SegmentAdded"
		}
	>
>

// F5: a named chain still widens to an anonymous-looking type, which is why
// concat checks `keyof Defined` explicitly for a list built at runtime
export const widened: DraftEventChain<typeof registry, {}, {}, never> = orgChain

// B23: provide with an undefined value leaves the slot required
const providedUndefined = zoneChain.provide({ projectId: undefined, user: existingUserId })
export type ProvideUndefinedKeepsSlot = Expect<
	Equal<DraftEventChain.InferRequired<typeof providedUndefined>, { projectId: "ProjectCreated" }>
>
// @ts-expect-error -- the chain still requires "projectId"
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- type-level test
store.append(providedUndefined).pipe

// B23: compose with an undefined mapping leaves the slot required
const composedUndefined = projectChain.compose(zoneChain, { projectId: undefined })
export type ComposeUndefinedKeepsSlot = Expect<
	Equal<
		DraftEventChain.InferRequired<typeof composedUndefined>,
		{ user: "UserAccountCreated"; projectId: "ProjectCreated" }
	>
>

// B29: an indexed concat's names are the "i:name" keys the stores' namedIds carry
const indexedBatch = DraftEventChain.concat(
	[projectChain.provide({ user: existingUserId }), projectChain.provide({ user: existingUserId })],
	{ names: "indexed" }
)
export type IndexedDefined = Expect<
	Equal<
		DraftEventChain.InferDefined<typeof indexedBatch>,
		{ [K: `${number}:org`]: "OrganizationCreated"; [K: `${number}:project`]: "ProjectCreated" }
	>
>
export type IndexedNamedIds = Expect<
	Equal<
		DraftEventChain.ExecutionResult<typeof indexedBatch>["0:project"],
		EventIdBrand<"ProjectCreated">
	>
>
