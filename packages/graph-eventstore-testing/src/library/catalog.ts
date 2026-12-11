/**
 * The Catalog domain: the books the library holds and the people who may
 * borrow them. It is first in the chain because it links nothing outside
 * itself (its tags are roots).
 *
 * One file per domain is described in `docs/guides/registry-by-domain.md`.
 */
// A copy of packages/graph-eventstore/examples/library/catalog.ts, owned here so the published package reaches the
// core by its package name only (T47); keep the two in step.
import { Schema as S } from "effect"

import { EventRegistry } from "graph-eventstore"

// Each tag declares its identity mode (`identity: { key: [...] }`): with no
// actor backlink, the key says what makes two recordings one fact, and
// `seal()` refuses a registry that leaves it out (docs/spec/event-id.md §5).
export const withCatalog = new EventRegistry()
	.add("BookAdded", {
		identity: { key: ["isbn"] },
		domain: "Catalog",
		payload: S.Struct({ title: S.String, isbn: S.String }),
		backlinks: {},
	})
	.add("MemberRegistered", {
		identity: { key: ["name"] },
		domain: "Catalog",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})
