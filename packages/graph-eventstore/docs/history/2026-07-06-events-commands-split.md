> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-06-events-commands-split.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Events/Commands Package Split Plan

**Status:** done — packages/commands exists separately from packages/events

**Goal:** Split `@routelab/events` into two packages — `@routelab/events` (event registry + schemas) and `@routelab/commands` (command registry + preconditions).

**Architecture:** Events are domain facts, commands are write-path logic. They have a clear dependency: commands depend on events, never the reverse. Splitting makes this dependency explicit and lets read-side consumers (projectors, domain-docs) avoid pulling in command code.

---

## Current state

`packages/events/src/` contains:
- `events.ts` — `routeLabEventsRegistry` + shared schemas (GpsReadingSchema, CalendarDateSchema, etc.)
- `commands.ts` — `cmdRegistry` + preconditions + command-specific schemas
- `index.ts` — re-exports both

## Proposed split

### `packages/events` (keeps current name, `@routelab/events`)
- `events.ts` — unchanged
- `index.ts` — exports only from `events.ts` (remove `cmdRegistry` re-export)

### `packages/commands` (new, `@routelab/commands`)
- `commands.ts` — moved from `packages/events/src/commands.ts`
- `index.ts` — exports `cmdRegistry` and command-specific schemas
- `package.json` — depends on `@routelab/events` and `graph-eventstore`
- `tsconfig.json` — same as events package

## Consumer updates

| Consumer | Currently imports | After split |
|---|---|---|
| `apps/projectors-runner` | `@routelab/events` (uses only registry) | `@routelab/events` (no change) |
| `apps/domain-docs` | `@routelab/events` (uses only registry) | `@routelab/events` (no change) |
| `apps/observer` (mobile) | `@routelab/events` (uses registry + some schemas) | `@routelab/events` (no change for read side) |
| `apps/observer` (commands) | `@routelab/events` (uses cmdRegistry) | `@routelab/commands` |
| `apps/observer-write-api` | `@routelab/events` (uses cmdRegistry) | `@routelab/commands` |
| `apps/event-sync-server` | `@routelab/events` (uses registry for validation) | `@routelab/events` (no change) |
| `packages/seed-eventstore` | `@routelab/events` (uses registry for chains) | `@routelab/events` (no change) |
| `packages/legacy-import-tool` | `@routelab/events` (uses registry for chains) | `@routelab/events` (no change) |
| `packages/billing` | `@routelab/events` (uses registry for projector) | `@routelab/events` (no change) |
| `packages/auth` | `@routelab/events` (uses registry) | `@routelab/events` (no change) |

Only 2-3 consumers need to update: `observer-write-api`, `observer` (command files), and possibly `react-tanstarter`.

## Steps

1. Create `packages/commands/` directory with `package.json`, `tsconfig.json`, `tsup.config.ts`
2. Move `packages/events/src/commands.ts` → `packages/commands/src/commands.ts`
3. Update `packages/commands/src/commands.ts` imports: `from "@routelab/events"` instead of `"./events.js"`
4. Create `packages/commands/src/index.ts` exporting `cmdRegistry` and command-specific schemas
5. Update `packages/events/src/index.ts` — remove `cmdRegistry` re-export
6. Add `@routelab/events` as dependency in `packages/commands/package.json`
7. Update consumer `package.json` files to add `@routelab/commands` where needed
8. Update consumer imports: `cmdRegistry` from `@routelab/commands`
9. Build and typecheck all packages
