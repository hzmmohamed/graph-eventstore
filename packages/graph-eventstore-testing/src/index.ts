/**
 * graph-eventstore-testing: what a store needs to prove itself, and what an application's tests reuse.
 *
 * - {@link runConformance}: every contract case on one store, from its layer and its capability flags
 *   (fixed by the layer's type, `CapabilitiesOf`); a case needing a capability the store lacks is skipped.
 * - {@link runDifferential} / {@link differential}: random histories on the store and on the memory store,
 *   compared.
 * - The library fixture (`libraryRegistry`, `seedLibrary`).
 * - The laws, from `graph-eventstore-testing/laws`.
 * - {@link Verify}: `Verify.model(model, options)`, every law over one model, with the report.
 * - {@link Story}: given a chain, when a command, then events or a refusal; every counterexample is printed as one.
 *
 * The suite imports nothing Node-only, so it also runs where vitest runs in a Worker.
 */
export {
	describeUnionCommutativityContract,
	everyCapability,
	noCapability,
	runConformance,
	type BugId,
	type Capabilities,
	type CapabilitiesOf,
	type Capability,
	type ConformanceLayerFactory,
	type ConformanceStore,
	type ConformanceViewsFactory,
	type KnownGap,
	type TodoId,
} from "./conformance/index.js"
export {
	compare,
	differential,
	DifferentialMismatch,
	runDifferential,
	type DifferentialLayer,
	type DifferentialOptions,
} from "./differential.js"
export { BOOK, libraryDomains, libraryRegistry, MARY, seedLibrary, type LibraryRegistry } from "./libraryRegistry.js"
export * as Story from "./Story.js"
export * as Verify from "./Verify.js"
