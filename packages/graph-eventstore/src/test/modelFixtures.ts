/**
 * Two domains and their company (MD01), as `docs/architecture/target-api.md`
 * §2–3 names them. Assets owns devices; Shipping shares `DeviceIssued` (the
 * same entry) and owns packages. A domain's kit is a kit over the domain's
 * own registry; the company's registry holds every tag (the R04 pattern of
 * `CommandRegistry.test.ts`: sub-registries are R06, later).
 */
import { Schema as S } from "effect"

import { EventRegistry } from "../EventRegistry.js"
import * as Model from "../Model.js"

export const assets = new EventRegistry()
	.add("DeviceRegistered", {
		identity: { key: ["serial"] },
		domain: "Assets",
		payload: S.Struct({ serial: S.String }),
		backlinks: {},
	})
	.add("DeviceIssued", {
		identity: { key: ["device"] },
		domain: "Assets",
		payload: S.Struct({}),
		backlinks: { device: "DeviceRegistered" },
	})
	.add("DeviceReturned", {
		identity: { key: ["issue"] },
		domain: "Assets",
		payload: S.Struct({}),
		backlinks: { issue: "DeviceIssued" },
	})
	.seal()

export const shipping = new EventRegistry({ DeviceIssued: assets.events.DeviceIssued })
	.add("PackageRegistered", {
		identity: { key: ["ref"] },
		domain: "Shipping",
		payload: S.Struct({ ref: S.String }),
		backlinks: {},
	})
	.add("PackageScanned", {
		identity: { key: ["pkg", "at"] },
		domain: "Shipping",
		payload: S.Struct({ at: S.String }),
		backlinks: { pkg: "PackageRegistered", deviceIssue: "DeviceIssued" },
	})
	.seal()

/** The model's registry: every tag of both domains. */
export const company = new EventRegistry({ ...assets.events, ...shipping.events }).seal()

export const assetsKit = Model.kit(assets)
export const shippingKit = Model.kit(shipping)
