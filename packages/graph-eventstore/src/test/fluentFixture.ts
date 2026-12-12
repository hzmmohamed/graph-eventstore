/**
 * A small shipping registry for the fluent filter's tests (AE03): a package
 * reaches a scan through its assignment, a depot through the courier's shift,
 * and an account reaches a shift two ways (courier and supervisor).
 */
import { Schema as S } from "effect"

import * as Registry from "../Registry.js"
import { queryKit } from "../Query.js"

export const shipping = Registry.define({
	Org: {
		AccountOpened: { payload: { email: S.String }, oneFactPer: "occurrence" },
		DepotOpened: { payload: { name: S.String }, oneFactPer: "occurrence" },
		CourierOnboarded: {
			payload: { name: S.String },
			backlinks: { depot: "DepotOpened", account: "AccountOpened" },
			oneFactPer: "occurrence",
		},
	},
	Shipping: {
		PackageRegistered: { payload: { ref: S.String, weight: S.Number }, oneFactPer: "occurrence" },
		ShiftStarted: {
			payload: { day: S.String },
			backlinks: { courier: "CourierOnboarded", supervisor: "AccountOpened" },
			oneFactPer: "occurrence",
		},
		PackageAssigned: {
			payload: {},
			backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" },
			oneFactPer: "occurrence",
		},
		PackageScanned: {
			payload: { at: S.String, by: S.String },
			backlinks: { assignment: "PackageAssigned", shift: "ShiftStarted" },
			oneFactPer: "occurrence",
		},
		// A note on a package or a depot: its subject is a union.
		NoteAdded: {
			payload: { text: S.String },
			backlinks: { subject: ["PackageRegistered", "DepotOpened"] },
			oneFactPer: "occurrence",
		},
	},
})

export const { Filter, Id } = queryKit(shipping)
