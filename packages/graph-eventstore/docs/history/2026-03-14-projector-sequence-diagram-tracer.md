> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-03-14-projector-sequence-diagram-tracer.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Projector Sequence Diagram Tracer

**Status:** done — renderMermaidSequenceDiagram in ProjectorTrace.ts

## Context

The concurrent behavior of the projector system is tricky to debug. Each projector spawns multiple fibers (producer, handler, gap-filler) that interact through queues, mailboxes, latches, and PubSub signals. When something goes wrong — a race condition, a stuck gap-filler, an unexpected interrupt — there's no way to visualize what actually happened at runtime.

This design adds a dev-time tracing tool that intercepts structured logs from projectors and produces a Mermaid sequence diagram on shutdown, showing the actual concurrent interactions between components.

## Design

### Component Model — 5 lanes per projector

| Lane | Represents | Lifecycle |
|---|---|---|
| **EventStore** | Source of events (duplicated per projector box) | External |
| **Producer** | Daemon fiber consuming filtered subscription stream | `forkDaemon` |
| **Queue** | TQueue bridging Producer → Handler | Passive |
| **Handler** | Main processing loop / developer's stream handler | Daemon / blocking |
| **Checkpoint** | Ref + Mailbox + DB write | Passive coordination |

### Trace Events

```typescript
interface TraceEvent {
  readonly timestamp: number
  readonly projector: string
  readonly from: Lane
  readonly to: Lane
  readonly action: string
  readonly data?: {
    readonly tag?: string
    readonly seq?: number
    readonly count?: number
  }
}

type Lane = "EventStore" | "Producer" | "Queue" | "Handler" | "Checkpoint"
```

### 12 Trace Points

| Location | from → to | action |
|---|---|---|
| Subscription delivers event | EventStore → Producer | `deliver` |
| Producer enqueues to TQueue | Producer → Queue | `offer` |
| Handler polls from TQueue | Queue → Handler | `take` |
| Handler runs user handler | Handler → Handler | `handle` |
| Handler updates checkpoint | Handler → Checkpoint | `advance` |
| Gap-filler subscribes | Handler → EventStore | `gap-subscribe` |
| Gap-filler receives ignored event | EventStore → Handler | `gap-event` |
| Gap-filler advances checkpoint | Handler → Checkpoint | `gap-advance` |
| New event interrupts gap-filler | Producer → Handler | `gap-interrupt` |
| Handler error | Handler → Handler | `error` |
| Latch open (Free only) | Handler → Handler | `latch-open` |
| Latch close (Free only) | Producer → Handler | `latch-close` |

### Capture: Structured Log Interceptor

Existing `Effect.logDebug` calls get a `trace` annotation appended:

```typescript
// Existing code stays unchanged for human readability:
yield* Effect.logDebug(
  `Projector ${projectorName}: Producer enqueued ${event.tag} seq=${event.sequenceNumber}`
).pipe(Effect.annotateLogs("trace", JSON.stringify({
  p: projectorName, f: "Producer", t: "Queue", a: "offer",
  d: { tag: event.tag, seq: event.sequenceNumber }
})))
```

A custom `Logger` filters for the `trace` annotation, ignoring all other logs.

### Mermaid Output

- Participants grouped per projector using Mermaid `box` syntax
- Arrow types: `->>` normal, `-->>` async/interrupt, `-x` error
- Capped at 500 events (configurable) for readability
- Written to disk on process shutdown via `Effect.addFinalizer`
- Gated behind `PROJECTOR_TRACE=1` env var

### Example Output

```mermaid
sequenceDiagram
  box rgb(30,41,59) NetworkModel
    participant NM_ES as EventStore
    participant NM_P as Producer
    participant NM_Q as Queue
    participant NM_H as Handler
    participant NM_C as Checkpoint
  end

  NM_ES->>NM_P: deliver(NetworkModelCreated_v1, 42)
  NM_P->>NM_Q: offer(42)
  NM_Q->>NM_H: take(42)
  NM_H->>NM_H: handle(NetworkModelCreated_v1)
  NM_H->>NM_C: advance(42)
  NM_H->>NM_ES: gap-subscribe(43)
  NM_ES-->>NM_H: gap-event(43)
  NM_ES-->>NM_H: gap-event(44)
  NM_H->>NM_C: gap-advance(44, 2)
  NM_P-->>NM_H: gap-interrupt
```

## Files

| File | Action | Purpose |
|---|---|---|
| `packages/graph-eventstore/src/ProjectorTrace.ts` | Create | Types, renderer, logger factory |
| `packages/graph-eventstore/src/RelationalProjector.ts` | Modify | Add `trace` annotations to ~12 log calls |
| `packages/graph-eventstore/src/index.ts` | Modify | Export ProjectorTrace |
| `apps/projectors-runner/src/index.ts` | Modify | Wire logger + finalizer behind env flag |

## Usage

```bash
PROJECTOR_TRACE=1 pnpm --filter projectors-runner dev
# Run for a while, then Ctrl+C
# -> trace.mmd written to disk
```
