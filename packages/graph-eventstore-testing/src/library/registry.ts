/**
 * The library's whole event registry: every domain's block, defined together,
 * so a backlink from one domain to another is checked here. Everything that
 * needs every tag (the conformance suite, the laws,
 * the differential test) imports it from here, never from a domain file.
 */
// A copy of packages/graph-eventstore/examples/library/registry.ts, owned here so the published package reaches the
// core by its package name only (T47); keep the two in step.
import { Registry } from "graph-eventstore"

import { catalog } from "./catalog.js"
import { lending } from "./lending.js"

/** The domains, by name: a test that needs one more domain defines `{ ...libraryDomains, More: { … } }`. */
export const libraryDomains = { Catalog: catalog, Lending: lending } as const

export const libraryRegistry = Registry.define(libraryDomains)

export type LibraryRegistry = typeof libraryRegistry
