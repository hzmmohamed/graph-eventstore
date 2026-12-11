/**
 * The library's whole event registry: the last domain file's chain. Everything
 * that needs every tag (the conformance suite, the laws,
 * the differential test) imports it from here,
 * never from a domain file in the middle of the chain.
 */
// A copy of packages/graph-eventstore/examples/library/registry.ts, owned here so the published package reaches the
// core by its package name only (T47); keep the two in step.
import { withLending } from "./lending.js"

export const libraryRegistry = withLending

export type LibraryRegistry = typeof libraryRegistry
