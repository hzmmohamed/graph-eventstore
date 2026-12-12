/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for `Registry.define` (AE02; `docs/architecture/api-ergonomics/probes.ts`, P1): each
// `@ts-expect-error` is a mistake the literal refuses at compile time, and each assignment a type it infers.
// Checked by `pnpm typecheck`.

import { Effect, Option, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import type { EmittableTag, OptionalBacklink, SealedEventRegistry } from "../EventRegistry.js"
import type { EventIdBrand } from "../GraphNode.js"
import * as Model from "../Model.js"
import { define, optional } from "../RegistryDefine.js"

// @ts-expect-error `oneFactPer` is required: an event without it does not compile
define({ Org: { DepotOpened: { payload: { name: S.String } } } })
// @ts-expect-error `payload` is required, `{}` for none
define({ Org: { DepotOpened: { oneFactPer: "occurrence" } } })
// @ts-expect-error a `oneFactPer` key that names neither a payload field nor a backlink
define({ Org: { DepotOpened: { payload: { name: S.String }, oneFactPer: ["nmae"] } } })
// @ts-expect-error "content" needs an actor backlink (the chain's `seal()` throws at run time)
define({ Org: { DepotOpened: { payload: { name: S.String }, oneFactPer: "content" } } })
// @ts-expect-error so does "content-per-run"
define({ Org: { DepotOpened: { payload: { name: S.String }, oneFactPer: "content-per-run" } } })
// @ts-expect-error a backlink to a tag no domain defines
define({ Org: { CourierOnboarded: { payload: {}, backlinks: { depot: "DepotOpend" }, oneFactPer: "occurrence" } } })
define({
	// @ts-expect-error a union member no domain defines
	Org: { DepotOpened: { payload: {}, oneFactPer: "occurrence" }, CourierOnboarded: { payload: {}, backlinks: { base: ["DepotOpened", "Hub"] }, oneFactPer: "occurrence" } },
})
// @ts-expect-error an optional backlink to a tag no domain defines
define({ Org: { CourierOnboarded: { payload: {}, backlinks: { mentor: optional("Mentor") }, oneFactPer: "occurrence" } } })
// @ts-expect-error an actor that is not one of the event's backlinks
define({ Org: { DepotOpened: { payload: {}, actor: ["openedBy"], oneFactPer: "occurrence" } } })
define({
	// @ts-expect-error a tag defined in two domains
	Org: { DepotOpened: { payload: {}, oneFactPer: "occurrence" } },
	// @ts-expect-error (both definitions are refused)
	Shipping: { DepotOpened: { payload: {}, oneFactPer: "occurrence" } },
})
// @ts-expect-error a payload field that is not a schema
define({ Org: { DepotOpened: { payload: { name: "text" }, oneFactPer: ["name"] } } })

// "content" with an actor backlink is allowed, a key may name a backlink, and a backlink may cross domains.
export const company = define({
	Identity: { AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] } },
	Org: {
		DepotOpened: {
			payload: { name: S.String },
			backlinks: { openedBy: "AccountOpened" },
			actor: ["openedBy"],
			oneFactPer: "content",
		},
		CourierOnboarded: {
			payload: { name: S.String },
			backlinks: { depot: "DepotOpened", mentor: optional("AccountOpened"), base: ["DepotOpened", "AccountOpened"] },
			oneFactPer: ["name", "depot"],
		},
	},
})

// It is a sealed registry, typed per tag: domain, payload and backlinks.
export const sealed: SealedEventRegistry = company
export const domain: "Org" = company.events.CourierOnboarded.domain
export const depot: "DepotOpened" = company.events.CourierOnboarded.backlinks.depot
export const mentor: OptionalBacklink<"AccountOpened"> = company.events.CourierOnboarded.backlinks.mentor
export const base: Array<"DepotOpened" | "AccountOpened"> = company.events.CourierOnboarded.backlinks.base
export const name: string = S.decodeUnknownSync(company.events.CourierOnboarded.payload)({ name: "Amira" }).name

// Chains and the kit take it unchanged.
DraftEventChain.create(company).add("depot", { tag: "DepotOpened", payload: { name: "Cairo" }, backlinks: {} as never })
DraftEventChain.create(company)
	// @ts-expect-error a payload field the tag does not have
	.add("depot", { tag: "AccountOpened", payload: { mail: "a@b" }, backlinks: {} })
const { Filter } = Model.kit(company)
Filter.tag("CourierOnboarded").tracesTo(null as unknown as EventIdBrand<"DepotOpened">, { via: "depot" })
// @ts-expect-error the role paths are typed by the registry (AE03)
Filter.tag("CourierOnboarded").tracesTo(null as unknown as EventIdBrand<"DepotOpened">, { via: "dpot" })

// Evolution, typed by the finished registry.
const evolved = company
	.revisePayload("AccountOpened", {
		payload: S.Struct({ email: S.String, verified: S.Boolean }),
		upcast: (old) => ({ ...old, verified: false }),
	})
	.addBacklink("CourierOnboarded", {
		key: "invitedBy",
		target: "AccountOpened",
		migrate: () => Effect.succeed(Option.none()),
	})
	.deprecate("DepotOpened", { reason: "renamed", supersededBy: ["CourierOnboarded"] })
export const verified: boolean = S.decodeUnknownSync(evolved.events.AccountOpened.currentPayload)({ email: "", verified: true })
	.verified
export const emittable: "AccountOpened" | "CourierOnboarded" = null as unknown as EmittableTag<typeof evolved>
// @ts-expect-error a tag the registry does not hold
company.deprecate("DepotClosed", { reason: "" })
// @ts-expect-error a backlink to a tag the registry does not hold
company.addBacklink("DepotOpened", { key: "hub", target: "HubOpened", migrate: () => Effect.succeed(Option.none()) })
// @ts-expect-error `upcast` must give the new shape
company.revisePayload("AccountOpened", { payload: S.Struct({ email: S.String, verified: S.Boolean }), upcast: (old) => old })
// @ts-expect-error a supersededBy tag the registry does not hold
company.deprecate("DepotOpened", { reason: "", supersededBy: ["HubOpened"] })
// @ts-expect-error there is no `.seal()` to call
company.seal()
