/**
 * The Lending domain: loans and returns. It continues the Catalog file's
 * chain, so the tags it links across the seam (`BookAdded`,
 * `MemberRegistered`) are already in the registry it adds to.
 *
 * The seam events are `BookLoaned`'s two backlinks into Catalog: they live
 * here, with the domain that links, never in the domain that is linked.
 */
// A copy of packages/graph-eventstore/examples/library/lending.ts, owned here so the published package reaches the
// core by its package name only (T47); keep the two in step.
import { Schema as S } from "effect"

import { withCatalog } from "./catalog.js"

export const withLending = withCatalog
	.add("BookLoaned", {
		identity: { key: ["book", "member"] },
		domain: "Lending",
		payload: S.Struct({}),
		backlinks: { book: "BookAdded", member: "MemberRegistered" },
	})
	.add("BookReturned", {
		identity: { key: ["loan"] },
		domain: "Lending",
		payload: S.Struct({}),
		backlinks: { loan: "BookLoaned" },
	})
