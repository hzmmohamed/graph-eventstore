# The recommended shape, end to end

Code for [`../api-ergonomics.md`](../api-ergonomics.md). **Sketches, not library source:** nothing here is
published or imported by a package. The files import `graph-eventstore`, `effect` and the company example, so they
are checked from outside this folder:

```sh
pnpm build
bash docs/architecture/api-ergonomics/check.sh          # types (tsgo, tsc 5.9) and 10 tests
bash docs/architecture/api-ergonomics/check.sh bench    # also the type-cost comparison of section 5.6
```

| File | What it is |
|---|---|
| [`Company.ts`](Company.ts) | `examples/company/src/Company.ts` rewritten in the recommended shape, annotated; `was:` comments quote today's code |
| [`Checks.ts`](Checks.ts) | `examples/company/src/Checks.ts` rewritten: the setup as commands, the budget named, the model with the demo's mistake |
| [`zoom.ts`](zoom.ts) | Section 4: a courier's onboarding as one fact, then as a fact made of three, with the same ids and the same caller input |
| [`sketch.ts`](sketch.ts) | The proposed API as a layer over today's public API (graph-eventstore 0.1.0, Effect 4.2.1). Its types are the proposal; its run-time half shows each proposal lands on today's internals |
| [`probes.ts`](probes.ts) | Mistakes that must not compile, and types that must be inferred |
| [`infer.ts`](infer.ts) | The three ways to bind a requirement to a command's input, and which of them TypeScript infers (section 1.3) |
| [`day.test.ts`](day.test.ts) | The demo's day on the rewritten model beside today's: the same ids, refusal and answers; the generated surfaces; `Verify.model` |
| [`zoom.test.ts`](zoom.test.ts) | Zooming in: a compatible registry change, a stored id that does not move, an input that does not change |
| [`bench/`](bench/) | The generator and runner of the type-cost comparison |

The names in `sketch.ts` map to the study's as follows: `define` is `Registry.define`; `Model.kit`, `Model.make`,
`Rule.always`, `Rule.stable` and `Commands.run` are what they would be in the library; `namesOf(commands)` stands
in for `Api.make` exposing by value.

Where the layer falls short of the proposal, the study says so: `addedLater` is today's optional backlink (P12
needs the library), a leaf is wrapped because today's leaf has a data field named `tracesTo` (section 1.4), and
`reply`, `limits`, `.query`, optional and union backlinks, the result rename (P8) and the entry points (P10) are
not sketched.
