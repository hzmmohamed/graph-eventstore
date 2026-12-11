/**
 * The shipping company's model, at the size of the 0.1 example (`docs/architecture/alchemy-integration.md` §3.4):
 * a package is registered, then scanned at places along its way.
 */
import { EventRegistry } from "graph-eventstore"
import { Schema as S } from "effect"

export const company = new EventRegistry()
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
		backlinks: { pkg: "PackageRegistered" },
	})
	.seal()

/** The store's table: the deploy step applies its schema (L07; `test/dev.test.ts` stands in for it until then). */
export const tableName = "company_events"
