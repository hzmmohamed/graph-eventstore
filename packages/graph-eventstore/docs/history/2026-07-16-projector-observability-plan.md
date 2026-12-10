> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-16-projector-observability-plan.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Projector Observability — Implementation Plan

**Status:** done — dependencies and otel.ts landed in apps/projectors-runner

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add structured wide-event logging, OTEL integration, and dashboard enhancements to projectors-runner.

**Architecture:** Use `effect-wide-event` for canonical log lines at handler and checkpoint boundaries. The `RelationalProjector` framework sets common fields automatically; projector handlers only add domain-specific fields. Wire `@effect/opentelemetry` for traces/metrics export. Enhance the dashboard with error display, restart controls, and priority tiers.

**Tech Stack:** Effect-TS, effect-wide-event, @effect/opentelemetry, RelationalProjector framework

**Design doc:** `docs/plans/2026-07-16-projector-observability-design.md`

---

### Task 1: Add dependencies

**Files:**
- Modify: `apps/projectors-runner/package.json`

**Step 1: Add effect-wide-event and OTEL dependencies**

```bash
cd apps/projectors-runner
pnpm add effect-wide-event @effect/opentelemetry @opentelemetry/api @opentelemetry/sdk-trace-base @opentelemetry/sdk-trace-node @opentelemetry/exporter-trace-otlp-http @opentelemetry/resources @opentelemetry/semantic-conventions
```

**Step 2: Verify install**

Run: `pnpm --filter @routelab/projectors-runner build`
Expected: PASS (no code changes yet)

**Step 3: Commit**

```
feat(projectors-runner): add effect-wide-event and @effect/opentelemetry dependencies
```

---

### Task 2: Reclassify framework logs in RelationalProjector.ts

**Files:**
- Modify: `packages/graph-eventstore/src/RelationalProjector.ts:578-862`

Reclassify all ~35 log statements in the framework. The trace() helper calls remain (they add trace annotations) — only the log level changes.

**Step 1: Demote framework internals from DEBUG to TRACE**

These logs describe queue/subscription/loop mechanics. Change `Effect.logDebug` to `Effect.logTrace` for:

| Line | Current message | Action |
|------|----------------|--------|
| 578 | `Projector ${name}: eventTags=...` | Keep INFO (startup lifecycle) |
| 607-614 | `Subscription received ${tag} seq=${seq}` | → TRACE |
| 621-627 | `Producer enqueued ${tag} seq=${seq}, queueSize=${size}` | → TRACE |
| 657-662 | `Starting gap filler from checkpoint ${seq}` | → TRACE |
| 683-689 | `Gap filler advanced checkpoint to ${seq} (${count} events skipped)` | Keep INFO (lifecycle) |
| 704-711 | `Loop iteration { hasEvent, queueSize, ... }` | → TRACE |
| 729-735 | `No handler defined for event type: ${tag}` | Keep WARNING |
| 734-740 | `Skipped ${tag} seq=${seq} (no handler)` | → TRACE |
| 758-763 | `Handler starting for ${tag} seq=${seq}` | → TRACE |
| 766-772 | `Handling ${tag} seq=${seq}` | → TRACE (redundant with line above) |
| 784-786 | `Handler completed for ${tag} seq=${seq}` | → TRACE |
| 788-794 | `Checkpoint updated to ${seq}` | → TRACE (wide event will cover this) |
| 824-826 | `Queue empty, starting gap-filler race` | → TRACE |
| 829-832 | `Gap-filler completed` | → TRACE |
| 839-853 | `New event arrived during gap-filling, interrupting` | → TRACE |
| 859-861 | `Race completed, winner: ${result}` | → TRACE |

**Step 2: Build graph-eventstore**

Run: `pnpm --filter graph-eventstore build`
Expected: PASS

**Step 3: Commit**

```
refactor(graph-eventstore): demote framework-internal logs from DEBUG to TRACE
```

---

### Task 3: Critically audit and clean up projector-specific debug logs

**Files:**
- Modify: `apps/projectors-runner/src/SamplingTargetProgressProjector.ts`
- Modify: `apps/projectors-runner/src/OnboardSurveyProjector.ts`
- Modify: `apps/projectors-runner/src/StopSequencesProjector.ts`
- Modify: `apps/projectors-runner/src/FrequencySurveyAnalyticsProjector.ts`
- Modify: `apps/projectors-runner/src/ComponentsProjector.ts`

For each debug log, decide: remove, convert to wide event field later, keep as DEBUG, demote to TRACE, or improve the message.

**Step 1: Audit SamplingTargetProgressProjector (8 debug logs)**

Read each log and its surrounding context. Expected outcome: most are CRUD narration (`"Inserted project record"`, `"Querying RouteDocumented events"`) with no diagnostic value → remove.

**Step 2: Audit OnboardSurveyProjector (15 debug logs)**

Expected outcome: GPS batching and stop sequence logs may have value as wide event fields. Handler entry/exit logs are redundant with framework → remove. Branching decisions (e.g. "survey already completed, skipping") → keep as DEBUG with improved messages.

**Step 3: Audit StopSequencesProjector (13 debug logs)**

Expected outcome: worker state machine logs ("Queueing route for recomputation", "Recomputation starting") → keep as DEBUG. Per-stop processing logs → convert to wide event fields later or remove.

**Step 4: Audit remaining projectors**

`FrequencySurveyAnalyticsProjector` (1 log), `ComponentsProjector` (1 warning) — verify these are still accurate.

**Step 5: Typecheck**

Run: `pnpm tsc --noEmit -p apps/projectors-runner/tsconfig.json`

**Step 6: Commit**

```
refactor(projectors-runner): audit and clean up stale debug logs across projectors
```

---

### Task 4: Add structured log annotations to framework

**Files:**
- Modify: `packages/graph-eventstore/src/RelationalProjector.ts`

**Step 1: Add `Effect.annotateLogs` at the projector run boundary**

At the start of the projector's main Effect (around line 540, after schema setup), annotate all subsequent logs:

```typescript
Effect.annotateLogs({
  "projector.name": projectorName,
  "projector.schema": projectorSchema,
  "projector.id": projectorId,
})
```

This makes every log from this projector carry identity fields — no per-log annotation needed.

**Step 2: Add event context annotation in the handler block**

Around line 744 (inside the `onSome` handler branch), annotate with event context:

```typescript
Effect.annotateLogs({
  "event.tag": event.tag,
  "event.seq": event.sequenceNumber,
  "event.id": event.id,
})
```

**Step 3: Build graph-eventstore**

Run: `pnpm --filter graph-eventstore build`

**Step 4: Commit**

```
feat(graph-eventstore): add structured log annotations for projector and event identity
```

---

### Task 5: Integrate effect-wide-event into the handler boundary

**Files:**
- Modify: `packages/graph-eventstore/src/RelationalProjector.ts`

**Step 1: Add wide event wrapper around each handler invocation**

In the handler execution block (around line 743-803), wrap the handler call in `withWideEvent`. The framework sets common fields; the handler can optionally add domain-specific fields via `WideEvent.set()`.

```typescript
import { WideEvent, withWideEvent } from "effect-wide-event"

// Inside the onSome handler branch:
yield* Effect.gen(function* () {
  yield* WideEvent.set({
    "projector.name": projectorName,
    "projector.schema": projectorSchema,
    "event.tag": event.tag,
    "event.seq": event.sequenceNumber,
    "event.id": event.id,
  })

  yield* handler(eventWithDecodedPayload, sql, schemaSql, projectorSchema)

  yield* updateCheckpoint(event.sequenceNumber)
}).pipe(
  withWideEvent({ service: projectorName, operation: "handle" })
)
```

The `withWideEvent` envelope automatically adds: duration, status (ok/error), traceId, spanId.

**Step 2: Remove redundant standalone logs that the wide event replaces**

The following logs inside the handler block become redundant:
- "Handler starting for..." (TRACE)
- "Handling..." (TRACE)
- "Handler completed for..." (TRACE)
- "Checkpoint updated to..." (TRACE)

Remove them — the wide event covers all of this with richer context.

**Step 3: Build graph-eventstore**

Run: `pnpm --filter graph-eventstore build`

**Step 4: Commit**

```
feat(graph-eventstore): wrap handler execution in wide event boundary
```

---

### Task 6: Add checkpoint-level wide event

**Files:**
- Modify: `packages/graph-eventstore/src/RelationalProjector.ts`

**Step 1: Add batch-level wide event at checkpoint boundaries**

The main processing loop (line 698-862) runs `Effect.forever`. Add batch tracking: count events processed, track unique tags, count errors. Emit a wide event each time the checkpoint advances by a batch threshold (e.g. every N events or every M seconds).

The simplest approach: use `WideEvent.set()` to accumulate batch stats throughout the loop iteration, then emit at checkpoint advance.

This is more complex than the per-handler wide event and may require restructuring the loop. An alternative: emit the checkpoint wide event inside `updateCheckpoint()` since that's the natural batch boundary.

**Step 2: Build and test**

Run: `pnpm --filter graph-eventstore build`

**Step 3: Commit**

```
feat(graph-eventstore): add checkpoint-level wide event for batch observability
```

---

### Task 7: Wire OTEL into projectors-runner runtime

**Files:**
- Create: `apps/projectors-runner/src/otel.ts`
- Modify: `apps/projectors-runner/src/index.ts:957-974`

**Step 1: Create OTEL layer configuration**

Follow the same pattern as `apps/observer-write-api/src/runtime.ts`. Create `apps/projectors-runner/src/otel.ts`:

```typescript
import { NodeSdk } from "@effect/opentelemetry"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { BatchSpanProcessor, ConsoleSpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base"
import { Config, Effect, Layer, Option } from "effect"

export const OtelConfig = Config.all({
  serviceName: Config.string("OTEL_SERVICE_NAME").pipe(Config.withDefault("projectors-runner")),
  serviceVersion: Config.string("OTEL_SERVICE_VERSION").pipe(Config.withDefault("1.0.0")),
  environment: Config.string("NODE_ENV").pipe(Config.withDefault("development")),
  tracesEndpoint: Config.option(Config.string("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")),
  consoleExporter: Config.boolean("OTEL_CONSOLE_EXPORTER").pipe(Config.withDefault(false)),
})

export const OtelLayer = Layer.unwrapEffect(
  Effect.gen(function* () {
    const config = yield* OtelConfig
    const spanProcessor = Option.match(config.tracesEndpoint, {
      onNone: () => config.consoleExporter
        ? new SimpleSpanProcessor(new ConsoleSpanExporter())
        : undefined,
      onSome: (url) => new BatchSpanProcessor(new OTLPTraceExporter({ url })),
    })
    return NodeSdk.layer(() => ({
      resource: {
        serviceName: config.serviceName,
        serviceVersion: config.serviceVersion,
        "deployment.environment": config.environment,
      },
      ...(spanProcessor ? { spanProcessor } : {}),
    }))
  })
)
```

**Step 2: Add OtelLayer to the runtime layers in index.ts**

In `apps/projectors-runner/src/index.ts` around line 961, add `OtelLayer` to the layer merge:

```typescript
import { OtelLayer } from "./otel.js"

const layers = Layer.mergeAll(
  EventStoreLive,
  targetDbLayer,
  FlexPriceLive,
  OtelLayer,
  ...(tracer ? [Logger.add(tracer.logger)] : []),
  Logger.minimumLogLevel(logLevel)
)
```

**Step 3: Configure WideEventLogger based on environment**

Add `WideEventLogger.Json` for production (when `NODE_ENV=production`) and `WideEventLogger.Pretty` for development to the layer stack.

**Step 4: Build**

Run: `pnpm --filter @routelab/projectors-runner build`

**Step 5: Commit**

```
feat(projectors-runner): wire @effect/opentelemetry and wide event logger into runtime
```

---

### Task 8: Add ProjectorState with error tracking

**Files:**
- Modify: `packages/graph-eventstore/src/RelationalProjector.ts`

**Step 1: Define ProjectorState interface and store last error**

Add a `lastError` field to the projector's runtime state (alongside the existing checkpoint ref):

```typescript
interface ProjectorLastError {
  message: string
  stack: string
  eventTag: string
  eventSeq: number
  occurredAt: string
}
```

Create a `Ref<Option<ProjectorLastError>>` alongside `checkpointRef`. On handler error, store the error details. On successful handler completion, clear it.

**Step 2: Expose error state via the projector's public interface**

The projector builder's `run()` return value already includes `checkpointMailbox`. Add `lastError` as a readable ref.

**Step 3: Build graph-eventstore**

Run: `pnpm --filter graph-eventstore build`

**Step 4: Commit**

```
feat(graph-eventstore): track last handler error in projector state
```

---

### Task 9: Enhance dashboard with error display and restart

**Files:**
- Modify: `apps/projectors-runner/src/index.ts` (dashboard route handlers)

**Step 1: Add error state to dashboard data**

The dashboard endpoint currently reads checkpoint and lag. Add `lastError` from the projector state ref to the response.

**Step 2: Add priority tier grouping**

Define priority tiers as a constant map:

```typescript
const PROJECTOR_PRIORITY: Record<string, "critical" | "high" | "standard" | "background"> = {
  live_locations: "critical",
  project_memberships: "critical",
  network_models_and_projects: "high",
  sampling_target_progress: "high",
  components: "high",
  // ... all others default to "standard"
  frequency_survey_analytics: "background",
  stop_sequences: "background",
}
```

Include priority in the dashboard response. Update the HTML template to group projectors by tier.

**Step 3: Add restart endpoint**

Add `POST /projectors/:name/restart` route. This interrupts the projector's fiber (via `Fiber.interrupt`) and the `Effect.forever` loop's error handler restarts it from checkpoint.

**Step 4: Build and test**

Run: `pnpm --filter @routelab/projectors-runner build`

Test: Start the service locally, visit the dashboard, verify error display and restart button.

**Step 5: Commit**

```
feat(projectors-runner): dashboard error display, priority tiers, restart endpoint
```

---

### Task 10: Add OTEL metrics

**Files:**
- Modify: `packages/graph-eventstore/src/RelationalProjector.ts`

**Step 1: Add the 5 metrics from the design**

The framework already has `eventsProcessed`, `eventsFailed`, and `processingLatency` metrics (lines 505-530). Add:

- `projector.lag` (Gauge) — updated at each checkpoint advance
- `projector.status` (Gauge) — 0=stopped, 1=running, 2=error

Update existing metric names to use dot notation (`projector.events_processed` instead of `projector_${id}_events_processed`) with a `projector.name` tag attribute for consistency with OTEL conventions.

**Step 2: Build graph-eventstore**

Run: `pnpm --filter graph-eventstore build`

**Step 3: Commit**

```
feat(graph-eventstore): add OTEL-convention metrics for projector lag and status
```

---

## Dependency Graph

```
Task 1 (deps) → Task 2 (framework log levels) → Task 4 (structured annotations)
                                                       ↓
Task 3 (projector log audit) ←──────────────────── Task 5 (handler wide events)
                                                       ↓
                                                  Task 6 (checkpoint wide events)
                                                       ↓
Task 7 (OTEL runtime) ────────────────────────→ Task 10 (OTEL metrics)
     ↓
Task 8 (error state) → Task 9 (dashboard)
```

Tasks 1-2 are sequential prerequisites.
Task 3 (log audit) can run in parallel with Tasks 4-5.
Tasks 7-9 can run in parallel with Tasks 4-6.
Task 10 depends on Task 7.

---

## Files Modified (Summary)

| File | Changes |
|------|---------|
| `apps/projectors-runner/package.json` | Add dependencies |
| `apps/projectors-runner/src/otel.ts` | New OTEL layer config |
| `apps/projectors-runner/src/index.ts` | Wire OTEL + wide event logger, dashboard enhancements |
| `packages/graph-eventstore/src/RelationalProjector.ts` | Log reclassification, structured annotations, wide events, error state, metrics |
| `apps/projectors-runner/src/SamplingTargetProgressProjector.ts` | Prune stale debug logs |
| `apps/projectors-runner/src/OnboardSurveyProjector.ts` | Prune stale debug logs |
| `apps/projectors-runner/src/StopSequencesProjector.ts` | Prune stale debug logs |
| `apps/projectors-runner/src/FrequencySurveyAnalyticsProjector.ts` | Audit log |
| `apps/projectors-runner/src/ComponentsProjector.ts` | Audit log |
