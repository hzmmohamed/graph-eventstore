> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/architecture/event-sourcing/04-sampling-target-deprecation-case-study.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Case Study: "Deprecate" Is Not an Event — Wind-Down as a Decrease

> **Current status (2026-10-11):** The reasoning still stands; the model it was written about does not. `SamplingTargetSet`, `SamplingTargetIncreased` and `SamplingTargetDecreased` (and the `RouteSamplingTargetOverride*` events) are still registered in `packages/events/src/events.ts` but are marked with `.deprecate(...)` — readable, no longer emittable — and superseded by the coverage assertions `OnboardCoverageAsserted`, `FrequencyCoverageAsserted`, `OnboardCoverageAssertedForRoute` and `FrequencyCoverageAssertedForRoute` (design: [`2026-07-26-sampling-coverage-timeline-design.md`](../../plans/2026-07-26-sampling-coverage-timeline-design.md)). In that model "silence means zero" and a claim is withdrawn with `CoverageAssertionRetracted`, so "stop collecting" is still not a lifecycle event on a target. `SamplingTargetExtended`, proposed below, was never added. Note that "deprecate" now also names a *registry* operation (`registry.deprecate(tag, { reason, supersededBy })` on what `Registry.define` returns), which retires an event *type* — unrelated to the domain "deprecation" this essay rejects. Where the architecture goes next: [`../roadmap.md`](../roadmap.md).

**Date:** 2026-07-21
**Companion to:** [`01-event-sourcing-distilled.md`](./01-event-sourcing-distilled.md), [`DAG-ARCHITECTURE.md`](./DAG-ARCHITECTURE.md)
**Origin:** A concrete modeling decision on RouteLab sampling targets (see the design at [`docs/plans/2026-07-21-research-plan-target-planner-design.md`](../../plans/2026-07-21-research-plan-target-planner-design.md), decision **D6**).

---

## Why this is worth writing down

This is a small decision with a clean answer, and that is exactly what makes it a good case study. The pull toward adding a `SamplingTargetDeprecated` event is *strong and reasonable* — it feels like it captures something true. The discipline of entity-less event sourcing is what tells you not to. The reasoning generalizes to a recurring question: **"the user did something that feels like a distinct intent — does it deserve its own event, or is it an existing event with a note?"**

The short answer developed here: **an event earns its existence by changing what the world does, not by naming an intent.** If a proposed event produces the same operational outcome as an event you already have, the thing you actually want to preserve is *editorial intent*, and editorial intent belongs in an annotation and a derived timeline — not in the event DAG.

---

## The domain in one paragraph

A **sampling target** is a demand signal for fieldwork: *"how many surveys of this kind do we still want, in this time range, on these days?"* It is set by a `SamplingTargetSet` event carrying its own frozen `(module, daysOfWeek, startTime, endTime, targetCount)`. Its count is adjusted over time by `SamplingTargetIncreased` / `SamplingTargetDecreased` (each carrying an optional `note`). Its entire operational job is to drive one number: `remaining = target − finished`, which the field consumes as "send people here this many more times."

The target is **not an entity with a lifecycle.** It is a snapshot of demand. That framing is the whole game.

---

## The scenario

A user set a target of 100 onboard surveys for the morning peak. They've collected 50. The hypothesis has since shifted and they want to **stop collecting against this target.** They reach for a "deprecate" button that doesn't exist. Should we build it?

---

## The case *for* a distinct deprecation event

There is a real argument, and it should be stated at full strength before it's answered.

"Decreased to 50" and "deprecated at 50" can encode different **intent**:

- *Decrease* = "I still want this target, just fewer surveys." A refinement.
- *Deprecate* = "I've stopped caring about this target as a thing." An abandonment.

The count alone can't tell you which happened. If you decrease from 100 → 50 because 50 is genuinely enough, versus decrease 100 → 50 because you're bailing out, the read side sees the same number. A `SamplingTargetDeprecated` event would preserve that intent explicitly.

This is not a strawman. Intent *is* information, and the two situations *are* different in the user's head.

---

## Why decrease is still the more honest primitive

But look at what a target actually *means* operationally. A target is **"how many surveys we still want here."** Its entire job is to drive `remaining = target − finished`. It's a demand signal to the field, nothing more.

Now ask: what does "we stopped caring" *do* to the world? It means **stop sending people here.** And "stop sending people" is *exactly* `remaining = 0`, which is *exactly* decrease-to-finished. There is no operational difference between "deprecated" and "satisfied" — in both cases the field behavior is identical: no more surveys requested. **A deprecation event would create a distinction that changes no downstream behavior.**

And crucially — decreasing is the *truthful* statement. "We already collected 50, and we don't want more" is a precise, defensible fact about the target's current demand. "This target is deprecated" is a **judgment about the past** ("this was never really what we wanted"), which:

- retroactively colors data that was collected in good faith against a real target, and
- is exactly the entity-thinking the domain already rejected (it treats the target as a first-class *thing* with a lifecycle, rather than as a demand snapshot).

A "satisfied" target and a "deprecated" target are indistinguishable in every way that the field cares about. Forcing the system to distinguish them is asking it to record a story about the past rather than a fact about the present.

---

## Where the "intent" genuinely belongs

The intent worth preserving — *why* the count dropped — is **already captured**: `SamplingTargetDecreased` carries an optional **`note`**. That's the honest home for "stopping — hypothesis changed" vs. "50 is enough." Intent lives as a human annotation on the decrease, not as a structural claim in the DAG.

And the **evolution timeline** (a derived, read-side narrative) is where that note becomes story:

> *"Jul 14 — decreased 100 → 50, note: 'wound down, demand hypothesis revised.'"*

So the decision: **no deprecation event.** Wind-down is a decrease with `remaining → 0`, optionally carrying a note. The distinction being chased is real, but it's *editorial intent*, and the right container for editorial intent is the note plus the timeline — not a new event that would fork "satisfied" from "abandoned" while changing nothing operational.

---

## The corollary: "supersession" is not a real relationship either

The same scenario invites a second entity-thinking artifact. If the user winds down the 100-target and then creates a fresh target for a revised time band, it is tempting to add a `supersededBy` backlink from the old target to the new one.

Resist it. A `supersededBy` edge asserts a **causal claim the system cannot honestly know**: that the new target *is the successor of* the old one. But the user might create a new target for a dozen reasons — a refined hypothesis, a split into two bands, or something entirely unrelated. The system only knows *when* each target was set and *what shape* it has. Any "supersession" is an **interpretation over the timeline**, not a structural fact.

So supersession, like deprecation, is a *derived reading* — something the evolution timeline can suggest by correlating times and shapes ("you wound one down and set another the same afternoon") — never an edge baked into the DAG. Baking it in would re-introduce exactly the lifecycle-of-a-thing modeling that entity-less event sourcing exists to avoid.

---

## Making the honest primitive feel deliberate (the UI move)

The objection that remains is experiential, not architectural: "wind down" *feels* like a decision, and offering only a generic "decrease" button under-serves that feeling.

The resolution keeps one event and adds one affordance. When a decrease would set `newTarget = finished_count` (zeroing `remaining`), the UI surfaces it as a distinct **"Wind down"** action — the *same* `SamplingTargetDecreased` event underneath, but framed as a deliberate stop and prompting for a note:

> *"Stop requesting surveys for this target? You've collected {finished}. Add a note explaining why (optional)."*

This gives the user the *feeling* of a deliberate stop, captures the *why* as data, and keeps the domain a single honest primitive. **Intent is expressed in the interface and the annotation; the event stays behaviorally minimal.**

---

## The generalizable test

When tempted to add an event that names an intent, ask three questions in order:

1. **Does it change what the world does?** Compare the downstream/operational effect to the event you'd otherwise emit. If the effect is identical (here: `remaining → 0`, "stop sending people"), the new event is behaviorally redundant.
2. **Is the difference editorial intent?** If what's really different is *why* the user acted, that is an annotation (`note`) plus a derived narrative (the timeline) — not a structural event.
3. **Would it re-introduce a lifecycle?** If the event exists to mark a *thing* as entering a state ("deprecated", "retired", "superseded by"), you are modeling an entity with a lifecycle. In entity-less event sourcing, that is the smell to reject.

Passing all three (changes behavior, not merely intent, not a lifecycle marker) is what earns an event its place in the DAG. `SamplingTargetDeprecated` and a `supersededBy` backlink fail all three. `SamplingTargetExtended` (widening a target's time range — a genuinely different operational effect on `remaining`'s scope) passes, which is why *it* was proposed as a real new event in the same design (it was never built; the coverage-assertion model replaced sampling targets first).

---

## Summary

| Proposed | Verdict | Because |
|---|---|---|
| `SamplingTargetDeprecated` event | ❌ Reject | Same operational effect as decrease-to-finished; intent belongs in the `note` |
| `supersededBy` backlink | ❌ Reject | Asserts causality the system can't know; a derived timeline reading, not a DAG edge |
| `note` on decrease | ✅ Keep | The honest home for *why* the count changed |
| Derived evolution timeline | ✅ Build | Where intent becomes narrative, and where "supersession" is *suggested*, never asserted |
| **"Wind down"** UI affordance | ✅ Build | Makes the honest primitive feel deliberate without forking the domain |
| `SamplingTargetExtended` event | ✅ Build (never built — superseded by coverage assertions) | Genuinely different operational effect — passes the three-question test |

**The principle:** *an event earns its existence by changing what the world does, not by naming a feeling. Editorial intent lives in annotations and derived narratives — never in the shape of the DAG.*
