/**
 * A small shipping registry for the fluent filter's tests (AE03): a package
 * reaches a scan through its assignment, a depot through the courier's shift,
 * and an account reaches a shift two ways (courier and supervisor).
 */
import { Schema as S } from "effect"

import { EventRegistry } from "../EventRegistry.js"
import { queryKit } from "../Query.js"

export const shipping = new EventRegistry()
	.add("AccountOpened", { identity: "occurrence", domain: "Org", payload: S.Struct({ email: S.String }), backlinks: {} })
	.add("DepotOpened", { identity: "occurrence", domain: "Org", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("CourierOnboarded", {
		identity: "occurrence",
		domain: "Org",
		payload: S.Struct({ name: S.String }),
		backlinks: { depot: "DepotOpened", account: "AccountOpened" },
	})
	.add("PackageRegistered", {
		identity: "occurrence",
		domain: "Shipping",
		payload: S.Struct({ ref: S.String, weight: S.Number }),
		backlinks: {},
	})
	.add("ShiftStarted", {
		identity: "occurrence",
		domain: "Shipping",
		payload: S.Struct({ day: S.String }),
		backlinks: { courier: "CourierOnboarded", supervisor: "AccountOpened" },
	})
	.add("PackageAssigned", {
		identity: "occurrence",
		domain: "Shipping",
		payload: S.Struct({}),
		backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" },
	})
	.add("PackageScanned", {
		identity: "occurrence",
		domain: "Shipping",
		payload: S.Struct({ at: S.String, by: S.String }),
		backlinks: { assignment: "PackageAssigned", shift: "ShiftStarted" },
	})
	// A note on a package or a depot: its subject is a union.
	.add("NoteAdded", {
		identity: "occurrence",
		domain: "Shipping",
		payload: S.Struct({ text: S.String }),
		backlinks: { subject: ["PackageRegistered", "DepotOpened"] },
	})
	.seal()

export const { Filter, Id } = queryKit(shipping)
