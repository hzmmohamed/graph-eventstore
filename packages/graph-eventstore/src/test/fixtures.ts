// Store-neutral fixtures: nothing here loads `@effect/sql-pg`; the Postgres
// ones are in `postgresFixtures.ts`.
// --- 1. DEFINE THE STRESS REGISTRY ---
import { Schema as S } from "effect"

import * as Registry from "../Registry.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"

// Simulating a realistic 5-level domain hierarchy
export const stressRegistry = Registry.define({
	Test: {
		Organization: { payload: {}, oneFactPer: [] },
		Project: { payload: {}, backlinks: { org: "Organization" }, oneFactPer: ["org"] },
		Trip: { payload: {}, backlinks: { project: "Project" }, oneFactPer: ["project"] },
		Survey: { payload: {}, backlinks: { trip: "Trip" }, oneFactPer: ["trip"] },
		Validation: { payload: {}, backlinks: { survey: "Survey" }, oneFactPer: ["survey"] },
		Post: { payload: { title: S.String }, backlinks: { org: "Organization" }, oneFactPer: ["title", "org"] },
		Video: { payload: { url: S.String }, backlinks: { org: "Organization" }, oneFactPer: ["url", "org"] },
		Comment: {
			payload: { text: S.String },
			backlinks: {
				// POLYMORPHIC BACKLINK
				parent: ["Post", "Video"],
			},
			oneFactPer: ["text", "parent"],
		},
	},
})

// MemoryTestLayer is a fresh in-memory store per build — store-agnostic tests
// (e.g. CommandBuilder) use this to avoid a DB dependency. A fresh layer per
// test replaces a per-test truncate.
export const MemoryTestLayer = () => InMemoryStoreLayer(stressRegistry)
