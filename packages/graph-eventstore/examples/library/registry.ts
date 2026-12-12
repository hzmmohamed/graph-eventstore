/**
 * The library's whole event registry: every domain's block, defined together,
 * so a backlink from one domain to another is checked here. Everything that
 * needs every tag (the store layer, command files, the conformance
 * fixture in `src/test/libraryFixture.ts`, which graph-eventstore-testing re-exports) imports it from here, never from a domain file.
 */
import * as Registry from "../../src/Registry.js"

import { catalog } from "./catalog.js"
import { lending } from "./lending.js"

/** The domains, by name: a test that needs one more domain defines `{ ...libraryDomains, More: { … } }`. */
export const libraryDomains = { Catalog: catalog, Lending: lending } as const

export const libraryRegistry = Registry.define(libraryDomains)

export type LibraryRegistry = typeof libraryRegistry
