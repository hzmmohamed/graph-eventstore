/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for T35 (first half) and R04: the command registry's type
// records each command's name, input, errors, emitted tags and reply; a
// duplicate name does not compile; a command may `.require` a requirement
// defined against another registry, and its context is typed by that
// registry. Checked by `pnpm typecheck`.

import { Effect, Schema as S, Stream } from "effect"

import { CommandRegistry } from "../CommandRegistry.js"
import * as Requirement from "../Requirement.js"
import * as Registry from "../Registry.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { stressRegistry } from "./fixtures.js"

import type {
	CommandName,
	EmitsOf,
	ErrorsOf,
	InputEncodedOf,
	InputOf,
	ReplyOf,
} from "../CommandRegistry.js"
import type { EventIdBrand } from "../GraphNode.js"
import type { StoredEvent } from "../Event.js"

/** `true` only when `A` and `B` are the same type. */
type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

// --- A registry that records its commands -------------------------------------

const library = new CommandRegistry(stressRegistry)

const NotOnLoan = Requirement.make(library, {
		name: "Not on loan",
		description: "The copy is on the shelf.",
		errorTypeName: "BookOnLoan",
		defaultMessage: "This copy is on loan.",
		alsoRefusesWith: [{ errorTypeName: "MemberSuspended", defaultMessage: "Suspended." }],
	})
	.input(S.Struct({ title: S.String }))
	.validate(() => Effect.succeed(true))

const loanBook = library
	.defineCommand("LoanBook", { version: "1.0.0" })
	.withInput(S.Struct({ member: S.String, title: S.String, days: S.NumberFromString }))
	.emits(["Organization"])
	.require("free", NotOnLoan, (p) => ({ title: p.title }))
	.reply(S.Struct({ due: S.String }))
	.handler((_input, chain) => ({
		chain: chain.add("loan", { tag: "Organization", payload: {}, backlinks: {} }),
		reply: { due: "2026-12-25" },
	}))
	.build()

const openProject = library
	.defineCommand("OpenProject", {})
	.withInput(S.Struct({}))
	.emits(["Organization", "Project"])
	.handler((_input, chain) =>
		chain
			.add("org", { tag: "Organization", payload: {}, backlinks: {} })
			.add((c) => ({ tag: "Project", payload: {}, backlinks: { org: c.refs.org } }))
	)
	.build()

const commands = library.add(loanBook).add(openProject)
type Commands = typeof commands

const names: Equals<CommandName<Commands>, "LoanBook" | "OpenProject"> = true
const input: Equals<
	InputOf<Commands, "LoanBook">,
	{ readonly member: string; readonly title: string; readonly days: number }
> = true
const encoded: Equals<
	InputEncodedOf<Commands, "LoanBook">,
	{ readonly member: string; readonly title: string; readonly days: string }
> = true
const errors: Equals<ErrorsOf<Commands, "LoanBook">, "BookOnLoan" | "MemberSuspended"> = true
const noErrors: Equals<ErrorsOf<Commands, "OpenProject">, never> = true
const emits: Equals<EmitsOf<Commands, "OpenProject">, "Organization" | "Project"> = true
const reply: Equals<ReplyOf<Commands, "LoanBook">, { readonly due: string }> = true
const noReply: Equals<ReplyOf<Commands, "OpenProject">, undefined> = true
// The registry it was added to is unchanged.
const empty: Equals<CommandName<typeof library>, never> = true
void [names, input, encoded, errors, noErrors, emits, reply, noReply, empty]

// @ts-expect-error -- "Nope" is not a command of this registry
type _Missing = InputOf<Commands, "Nope">

// A command is looked up by name, typed.
const looked: typeof loanBook = commands.commands.LoanBook
void looked

// A duplicate name does not compile.
// @ts-expect-error -- "LoanBook" is already registered
commands.add(loanBook)

// A name that is not a literal does not compile: the registry could not record it.
declare const anyName: string
const wide = library
	.defineCommand(anyName, {})
	.withInput(S.Struct({}))
	.emits(["Organization"])
	.handler((_input, chain) => chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }))
	.build()
// @ts-expect-error -- the name is `string`
library.add(wide)

// --- R04: a requirement of another registry -----------------------------------
// The refused case of composable-registries §3.2: Assets owns the rule over its
// own tags; Shipping's registry shares `DeviceIssued` with it (the same entry,
// by reference) and does not hold `DeviceReturned`, yet requires the rule.

const company = Registry.define({
	Assets: {
		DeviceRegistered: { payload: { serial: S.String }, oneFactPer: ["serial"] },
		DeviceIssued: { payload: {}, backlinks: { device: "DeviceRegistered" }, oneFactPer: ["device"] },
		DeviceReturned: { payload: {}, backlinks: { issue: "DeviceIssued" }, oneFactPer: ["issue"] },
	},
	Shipping: {
		PackageRegistered: { payload: { code: S.String }, oneFactPer: ["code"] },
		PackageScanned: {
			payload: { at: S.String },
			backlinks: { package: "PackageRegistered", deviceIssue: "DeviceIssued" },
			oneFactPer: ["at", "package", "deviceIssue"],
		},
	},
})

const assets = {
	events: {
		DeviceRegistered: company.events.DeviceRegistered,
		DeviceIssued: company.events.DeviceIssued,
		DeviceReturned: company.events.DeviceReturned,
	},
}

const shipping = {
	events: {
		DeviceRegistered: company.events.DeviceRegistered,
		DeviceIssued: company.events.DeviceIssued,
		PackageRegistered: company.events.PackageRegistered,
		PackageScanned: company.events.PackageScanned,
	},
}

const shared: Equals<
	(typeof shipping)["events"]["DeviceIssued"],
	(typeof assets)["events"]["DeviceIssued"]
> = true
void shared

// @ts-expect-error -- Shipping does not hold DeviceReturned
makeLineageEventFilter(shipping, "DeviceReturned", {})

// A rule Assets owns and offers to others: typed by Assets' own registry.
const DeviceStillHeld = Requirement.make(new CommandRegistry(assets), {
		name: "Device still held",
		description: "The issue has no return.",
		errorTypeName: "DeviceReturned",
		defaultMessage: "This device was returned.",
	})
	.input(S.Struct({ issue: S.String }))
	.filters(({ issue }) => ({
		returns: makeLineageEventFilter(assets, "DeviceReturned", {
			lineage: { DeviceIssued: [issue as EventIdBrand<"DeviceIssued">] },
		}),
	}))
	.validate((_input, context) =>
		Effect.map(Stream.runCollect(context.returns), (rows) => rows.length === 0)
	)

const shippingCommands = new CommandRegistry(shipping)
const scan = shippingCommands
	.defineCommand("ScanPackage", { version: "1.0.0" })
	.withInput(S.Struct({ package: S.String, deviceIssue: S.String, at: S.String }))
	.emits(["PackageScanned"])
	.require("held", DeviceStillHeld, (p) => ({ issue: p.deviceIssue }))
	.handler(({ payload, filterResults }, chain) => {
		// The requirement's context is typed by Assets' registry, not Shipping's.
		const returns: Stream.Stream<StoredEvent<typeof assets, "DeviceReturned">> =
			filterResults.requirements.held.returns
		void returns
		return chain.add("scan", {
			tag: "PackageScanned",
			payload: { at: payload.at },
			backlinks: {
				package: payload.package as EventIdBrand<"PackageRegistered">,
				deviceIssue: payload.deviceIssue as EventIdBrand<"DeviceIssued">,
			},
		})
	})
	.build()

const scanErrors: Equals<
	ErrorsOf<CommandRegistry<typeof shipping, { ScanPackage: typeof scan }>, "ScanPackage">,
	"DeviceReturned"
> = true
void scanErrors

// The command is still typed by Shipping: it cannot emit an Assets tag.
shippingCommands
	.defineCommand("ReturnFromShipping", {})
	.withInput(S.Struct({}))
	// @ts-expect-error -- DeviceReturned is not a Shipping tag
	.emits(["DeviceReturned"])
