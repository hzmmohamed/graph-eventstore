/** @effect-diagnostics floatingEffect:skip-file */
/**
 * Type tests for commutativity paths over union backlinks and for union-target
 * `addBacklink` (checked by tsc, not run).
 */
import { Effect, Option, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import * as Registry from "../Registry.js"

import type { EventIdBrand } from "../GraphNode.js"
import type { StoredEventSingle } from "../Event.js"
import { withAncestors } from "../Ancestors.js"

const P = S.Struct({})
const DIRECTION = ["RouteDocumented", "RouteReturnDirectionDocumented"] as const

const base = Registry.define({
	Test: {
		Org: { payload: P.fields, oneFactPer: [] },
		Stop: { payload: P.fields, backlinks: { org: "Org" }, oneFactPer: ["org"] },
		RouteDocumented: { payload: P.fields, backlinks: { org: "Org" }, oneFactPer: ["org"] },
		RouteReturnDirectionDocumented: { payload: P.fields, backlinks: { route: "RouteDocumented" }, oneFactPer: ["route"] },
		Scheduled: {
			payload: P.fields,
			backlinks: { direction: DIRECTION, place: ["Org", "Stop"] as const, stop: "Stop" },
			oneFactPer: ["direction", "place", "stop"],
		},
		Reassigned: {
			payload: P.fields,
			backlinks: {
				scheduling: "Scheduled",
				direction: DIRECTION,
				place: ["Org", "Stop"] as const,
				route: "RouteDocumented",
			},
			oneFactPer: ["scheduling"],
		},
		Legacy: { payload: P.fields, backlinks: { route: "RouteDocumented" }, oneFactPer: ["route"] },
		Child: {
			payload: P.fields,
			backlinks: { legacy: "Legacy", direction: DIRECTION, org: "Org" },
			oneFactPer: ["legacy"],
		},
	},
})

// ============================================================================
// Union-path rules
// ============================================================================

base.addRules("Reassigned", (path, rule) => [
		// Two paths ending on the same union backlink type compare by id.
		rule(path.scheduling.direction, path.direction),
		rule(path.direction, path.scheduling.direction),
		rule(path.scheduling.place, path.place),
		// `.narrow()` still walks through a branch.
		rule(path.direction.narrow("RouteDocumented").org, path.scheduling.stop.org),
		rule(path.direction.narrow("RouteDocumented"), path.route),

		// @ts-expect-error -- a union compares only with the same union
		rule(path.direction, path.place),
		// @ts-expect-error -- a union never compares with one of its members
		rule(path.direction, path.scheduling.direction.narrow("RouteDocumented")),
		// @ts-expect-error -- nor a member with a union
		rule(path.route, path.direction),
		// @ts-expect-error -- nothing follows an un-narrowed union: the branch is unknown
		rule(path.direction.org, path.route.org),
])

// ============================================================================
// Union-target addBacklink
// ============================================================================

const legacy = base

const evolved = legacy
	.addBacklink("Legacy", {
		key: "direction",
		target: DIRECTION,
		required: true,
		migrate: (event) => Effect.succeed(event.parents.route),
	})
	.addBacklink("Legacy", {
		key: "maybeDirection",
		target: DIRECTION,
		migrate: (event) => Effect.succeed(Option.some(event.parents.direction)),
	})

// The added unions flow into path builders like a union declared in `define`.
evolved.addRules("Child", (path, rule) => [
		rule(path.legacy.direction, path.direction),
		rule(path.legacy.maybeDirection, path.direction),
		rule(path.legacy.direction.narrow("RouteDocumented").org, path.org),
		rule(path.legacy.maybeDirection.narrow("RouteDocumented").org, path.org),
		// @ts-expect-error -- an added union is a union: no step without `.narrow()`
		rule(path.legacy.maybeDirection.org, path.org),
		// @ts-expect-error -- and it compares only with the same union
		rule(path.legacy.maybeDirection, path.legacy.route),
])

legacy.addBacklink("Legacy", {
	key: "direction",
	target: DIRECTION,
	required: true,
	migrate: (event) =>
		// @ts-expect-error -- migrate returns an id of a member, not of another tag
		event.backlinks.route.pipe(Effect.map((route) => route.parents.org)),
})

legacy.addBacklink("Legacy", {
	key: "direction",
	target: DIRECTION,
	// @ts-expect-error -- an optional union migration returns an Option
	migrate: (event) => Effect.succeed(event.parents.route),
})

// Readers get a polymorphic ghost (`narrow`, `match`), writers may link any member.
declare const node: StoredEventSingle<typeof evolved, "Legacy">
withAncestors(evolved, node).backlinks.direction.narrow("RouteReturnDirectionDocumented")
withAncestors(evolved, node).backlinks.maybeDirection.pipe(
	Effect.flatMap(
		Option.match({ onNone: () => Effect.void, onSome: (ghost) => ghost.narrow("RouteDocumented") })
	)
)
const required: EventIdBrand<"RouteDocumented"> | EventIdBrand<"RouteReturnDirectionDocumented"> =
	node.parents.direction
const optional: EventIdBrand<"RouteDocumented"> | EventIdBrand<"RouteReturnDirectionDocumented"> | undefined =
	node.parents.maybeDirection

declare const route: EventIdBrand<"RouteDocumented">
declare const returnDirection: EventIdBrand<"RouteReturnDirectionDocumented">
declare const org: EventIdBrand<"Org">
DraftEventChain.create(evolved).add({
	tag: "Legacy",
	payload: {},
	backlinks: { route, direction: returnDirection, maybeDirection: route },
})
DraftEventChain.create(evolved).add({
	tag: "Legacy",
	payload: {},
	// @ts-expect-error -- not a member of the union
	backlinks: { route, direction: org },
})

export { optional, required }
