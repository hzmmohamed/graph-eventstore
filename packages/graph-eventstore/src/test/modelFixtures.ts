/**
 * Two domains and their company (MD01), as `docs/architecture/target-api.md`
 * §2–3 names them. Assets owns devices; Shipping shares `DeviceIssued` (the
 * same entry) and owns packages. A domain's kit is a kit over the domain's
 * own registry; the company's registry holds every tag (the R04 pattern of
 * `CommandRegistry.test.ts`: sub-registries are R06, later).
 */
import { Schema as S } from "effect"

import * as Registry from "../Registry.js"
import * as Model from "../Model.js"

/** The model's domains, as `Registry.define` takes them (a test that grows the model spreads them). */
export const companyDomains = {
	Assets: {
		DeviceRegistered: { payload: { serial: S.String }, oneFactPer: ["serial"] },
		DeviceIssued: { payload: {}, backlinks: { device: "DeviceRegistered" }, oneFactPer: ["device"] },
		DeviceReturned: { payload: {}, backlinks: { issue: "DeviceIssued" }, oneFactPer: ["issue"] },
	},
	Shipping: {
		PackageRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] },
		PackageScanned: {
			payload: { at: S.String },
			backlinks: { pkg: "PackageRegistered", deviceIssue: "DeviceIssued" },
			oneFactPer: ["pkg", "at"],
		},
	},
} as const

/** The model's registry: every tag of both domains. */
export const company = Registry.define(companyDomains)

/** Assets' registry: its own tags. */
export const assets = {
	events: {
		DeviceRegistered: company.events.DeviceRegistered,
		DeviceIssued: company.events.DeviceIssued,
		DeviceReturned: company.events.DeviceReturned,
	},
}

/** Shipping's registry: its own tags and the `DeviceIssued` it shares (the same entry). */
export const shipping = {
	events: {
		DeviceIssued: company.events.DeviceIssued,
		PackageRegistered: company.events.PackageRegistered,
		PackageScanned: company.events.PackageScanned,
	},
}

export const assetsKit = Model.kit(assets)
export const shippingKit = Model.kit(shipping)
