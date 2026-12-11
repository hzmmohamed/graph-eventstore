/**
 * The laws (V01–V07), checked over generated histories:
 *
 * - `History`: random history plans of a registry, realised as chains (payloads from `Arbitrary.schema`).
 * - `Orders`: the arrival orders of a plan (linear extensions, samples, adversarial ones, batchings).
 * - `OrderIndependence`: a fold's answer does not depend on the arrival order.
 * - `Explore`: every sequence of commands up to a depth, on fresh memory stores.
 * - `Rules`: a model's rules over the explorer's histories.
 * - `Replicas`: replicas of the memory store exchanging events; rules under merge.
 * - `StoreLaws`: idempotence, order, missing parents, filters, convergence, positions and evolution on a
 *   store layer.
 * - `Report`: the model report's sections and its machine-readable summary (`Verify.model`, V08).
 * - `Lock`: the rule lock (V09): each rule's name, kind, footprint, merge class and source, compared with a lock file.
 * - `Shrink`: a rule's counterexample made smaller: commands dropped with their dependents, staleness, payloads.
 */
export * as Explore from "./Explore.js"
export * as History from "./History.js"
export * as Lock from "./Lock.js"
export * as OrderIndependence from "./OrderIndependence.js"
export * as Orders from "./Orders.js"
export * as Replicas from "./Replicas.js"
export * as Report from "./Report.js"
export * as Rules from "./Rules.js"
export * as Shrink from "./Shrink.js"
export * as StoreLaws from "./StoreLaws.js"
