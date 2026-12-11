// Store-neutral fixtures: nothing here loads `@effect/sql-pg`; the Postgres
// ones are in `postgresFixtures.ts`.
// --- 1. DEFINE THE STRESS REGISTRY ---
import { Schema as S } from "effect"

import { EventRegistry } from "../EventRegistry.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"

// Simulating a realistic 5-level domain hierarchy
export const stressRegistry = new EventRegistry()
	.defineGroups({})
	.add("Organization", { payload: S.Struct({}), backlinks: {} })
	.add("Project", {
		payload: S.Struct({}),
		backlinks: { org: "Organization" },
	})
	.add("Trip", {
		payload: S.Struct({}),
		backlinks: { project: "Project" },
	})
	.add("Survey", { payload: S.Struct({}), backlinks: { trip: "Trip" } })
	.add("Validation", {
		payload: S.Struct({}),
		backlinks: { survey: "Survey" },
	})
	.add("Post", {
		payload: S.Struct({ title: S.String }),
		backlinks: { org: "Organization" },
	})
	.add("Video", {
		payload: S.Struct({ url: S.String }),
		backlinks: { org: "Organization" },
	})
	.add("Comment", {
		payload: S.Struct({ text: S.String }),
		backlinks: {
			// POLYMORPHIC BACKLINK
			parent: ["Post", "Video"],
		},
	})

// MemoryTestLayer is a fresh in-memory store per build — store-agnostic tests
// (e.g. CommandBuilder) use this to avoid a DB dependency. A fresh layer per
// test replaces a per-test truncate.
export const MemoryTestLayer = () => InMemoryStoreLayer(stressRegistry)
