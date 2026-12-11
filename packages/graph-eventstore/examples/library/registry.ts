/**
 * The library's whole event registry: the last domain file's chain. Everything
 * that needs every tag (the store layer, command files, the conformance
 * fixture in `src/test/conformance/libraryRegistry.ts`) imports it from here,
 * never from a domain file in the middle of the chain.
 */
import { withLending } from "./lending.js"

export const libraryRegistry = withLending

export type LibraryRegistry = typeof libraryRegistry
