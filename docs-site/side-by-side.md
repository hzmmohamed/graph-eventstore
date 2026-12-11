---
title: The same domain in both
aside: false
pageClass: side-by-side-page
---

# The same domain in Alchemy's package and here

One small domain, a library lending books to members, written twice: with
[Alchemy's domain package](https://alchemy.run/domain) (`@alchemy.run/domain` 2.0.0-beta.88) and with this
library. Both versions live in the repository under
[`examples/side-by-side/`](https://github.com/hzmmohamed/graph-eventstore/tree/main/examples/side-by-side).
CI type-checks both and runs their tests on every pull request (`pnpm typecheck`, `pnpm test`). The code below is
pulled from those files, so the page shows exactly what is checked.

The domain is this library's own test fixture: books and members; a member borrows a book; a loan is returned.
Two rules matter: **a book has at most one open loan**, and **a returned loan stays returned**.

<style>
.side-by-side-page .VPDoc .container, .side-by-side-page .VPDoc .content, .side-by-side-page .VPDoc .content-container { max-width: none; }
.side-by-side { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 1rem; }
.side-by-side > div > p:first-child { margin: 0 0 0.25rem; font-weight: 600; }
@media (max-width: 960px) { .side-by-side { grid-template-columns: minmax(0, 1fr); } }
</style>

## How each one models it

| | Alchemy's domain package | graph-eventstore |
|---|---|---|
| Unit of consistency | An aggregate instance (`Book`, `Member`) with a state, folded by `evolve` | None: every fact is an event in one DAG |
| A loan | The book's state, `OnLoan`, under a `LoanId` the caller picks | A `BookLoaned` event; its id is its content hash |
| "The member exists" | A `Decision` reads the `Member` instance next to the `Book`, and refuses with `NoSuchMember` | `BookLoaned` backlinks a `MemberRegistered`; an event with a missing parent is refused by the store, and the command input `eventIdSchema(registry, "MemberRegistered")` decodes only an id the store holds |
| "One open loan" | `decide` refuses `LoanBook` on a book that is `OnLoan` | A requirement on the `OpenLoans` query, checked where `LoanBook` runs |
| Where rules live | `invariants` and `transitions` on an aggregate; `invariants`, `eventually`, `sometimes` on the model | `Rule.always`, `Rule.stable`, `Rule.sometimes`: each a condition on a query, for each event of a tag |
| Returning | `ReturnBook` names the book (it is routed to the `Book` instance) and the loan | `ReturnBook` names the loan |

## Events

<div class="side-by-side">
<div>

Alchemy: ids and event classes

<<< @/../examples/side-by-side/alchemy/Library.ts#events{ts}

</div>
<div>

graph-eventstore: the registry

<<< @/../examples/side-by-side/graph-eventstore/Library.ts#events{ts}

</div>
</div>

## Commands, and what each one checks

Alchemy decides a command against the state of the instance (or, for a `Decision`, the instances) it is sent to.
Here a command declares the queries it reads as requirements; the requirement's sources are also what a
concurrent command conflicts on.

<div class="side-by-side">
<div>

Alchemy: rejections, commands, aggregates and the lending decision

<<< @/../examples/side-by-side/alchemy/Library.ts#commands{ts}

</div>
<div>

graph-eventstore: queries, requirements and commands

<<< @/../examples/side-by-side/graph-eventstore/Library.ts#commands{ts}

</div>
</div>

## Rules, the model and its Api

<div class="side-by-side">
<div>

Alchemy: the model's rules and the Api (the `Book`'s transition is above)

<<< @/../examples/side-by-side/alchemy/Library.ts#model{ts}

</div>
<div>

graph-eventstore: rules, the model and the Api

<<< @/../examples/side-by-side/graph-eventstore/Library.ts#model{ts}

</div>
</div>

## Verifying it

<div class="side-by-side">
<div>

Alchemy: `Verify.model` (type-checked, not run here)

<<< @/../examples/side-by-side/alchemy/Library.verify.ts#verify{ts}

</div>
<div>

graph-eventstore: `Verify.model` (run in CI)

<<< @/../examples/side-by-side/graph-eventstore/Library.verify.test.ts#verify{ts}

</div>
</div>

### What runs here, and what does not

- **Alchemy's side runs as stories.** `alchemy/Library.story.test.ts` drives the real model in memory with
  `Story.make`: a book added, a loan and a refused second loan, a loan refused to a non-member, a return, a
  refused second return and a new loan, and the model's Layer built (which checks the declaration).
- **Alchemy's `Verify.model` is type-checked only.** It loads the Z3 solver (`z3-solver`) when it runs. This
  repository installs `@alchemy.run/domain` without it: the package is approved as a dev dependency (DR-16), the
  solver is not (it waits for the prover spike, V10). So the call above is checked against Alchemy's types, and
  its report is not reproduced on this page. What it would say is described from Alchemy's documentation below,
  not from a run.
- **This library's `Verify.model` runs in CI**, and its report is kept as a snapshot. The test also checks that
  the report printed below is the one the run prints.

### This library's report

The report of `graph-eventstore/Library.verify.test.ts`, as printed:

```text
Library: 4 commands, 2 queries, 3 rules; stores memory

By construction
  ✓ event sets converge  ids are content hashes; append is idempotent (checked on each store below)

Checked: every history of up to 3 commands from the setup, each snapshot up to 1 command stale (304 sequences, 24 distinct states)
  ✓ OneOpenLoanPerBook          always: on one store (516 checks, 22 distinct answers)
  ✓ AReturnedLoanStaysReturned  stable: on one store (301 checks, 21 distinct down-set pairs)
  ✓ OpenLoans                   order-independent at each BookAdded, as OneOpenLoanPerBook reads it: 9 checks (9 exhaustive, 0 sampled): ran 11 orders of 1214 possible, 11 fold runs with batchings
  ✓ LoanStatus                  order-independent at each BookLoaned, as AReturnedLoanStaysReturned reads it: 4 checks (4 exhaustive, 0 sampled): ran 5 orders of 1116 possible, 5 fold runs with batchings
  ✓ memory                      idempotence, order, missing parent, filters, convergence, positions on 6 generated histories (22 events)
      order: exhaustive on 6 histories (119 orders, up to 6 events), sampled on 0 (0 orders, 20 samples + 3 adversarial, seed 0)
      missing parent: 9 non-extension orders; 3 histories without a backlink
      filter algebra: 36 identities, 19 with a non-empty read
      convergence: 6 pairs of replicas converged
      positions: 78 subscriptions resumed, 28 of them before the tail arrived

Under merge: 10 pairs of branches of up to 1 command from the setup; 4 sampled schedules of 3 replicas (partition {r0, r1} | {r2}, healed) re-checked after convergence
  ✗ OneOpenLoanPerBook          always, coordinated: needs coordination
      common past   BookAdded ba1 · MemberRegistered mr1 · MemberRegistered mr2
      replica A     LoanBook {"book":ba1,"member":mr1}  → BookLoaned bl1    OpenLoans {"book":ba1} = 1
      replica B     LoanBook {"book":ba1,"member":mr2}  → BookLoaned bl2    OpenLoans {"book":ba1} = 1
      merged        OpenLoans {"book":ba1} = 2
      On one store, replica A's commands then replica B's: LoanBook {"book":ba1,"member":mr2} is refused (BookAlreadyLoaned).
  ✓ AReturnedLoanStaysReturned  stable, required: holds under merge

Reached
  ✓ ABookCanBeLoaned  LoanBook {book: #0, member: #0}
      at {"book":"bciqlfkkdpsjwoirfk7qb5rxdrmmswyrqlnzou7ym46udjzbjuxsdr5i"}: 1
  ✓ AddBook           1 of 1 declared outcomes reached
      emits BookAdded: AddBook {title: " ", isbn: ""}
  ✓ RegisterMember    1 of 1 declared outcomes reached
      emits MemberRegistered: RegisterMember {name: ""}
  ✓ LoanBook          2 of 2 declared outcomes reached
      emits BookLoaned: LoanBook {book: #0, member: #0}
      refuses BookAlreadyLoaned: LoanBook {book: #0, member: #0} → LoanBook {book: #0, member: #0}
  ✓ ReturnBook        2 of 2 declared outcomes reached
      emits BookReturned: LoanBook {book: #0, member: #0} → ReturnBook {loan: #0}
      refuses LoanAlreadyReturned: LoanBook {book: #0, member: #0} → ReturnBook {loan: #0} → ReturnBook {loan: #0}

Sampled: 8 walks of up to 5 commands, each snapshot up to 1 command stale (seed 1; 35 sequences)
  ✓ OneOpenLoanPerBook          always: in every walk (64 checks, 11 distinct answers)
  ✓ AReturnedLoanStaysReturned  stable: in every walk (39 checks, 11 distinct down-set pairs)

Left out
  - registry evolution  needs two registry revisions (StoreLaws.evolution)

Assumed
  - payload values are sampled from their schemas, not solved for: a boundary no sample hits is not tried
  - an event-id input ranges over the ids its snapshot holds; other fields over the given values and seeds
  - a command's time is fixed per command; clock skew between replicas is not explored
  - skipping and the unpinned-filter lint read tag-level footprints, probed over the setup
  - the store laws run on generated histories of the registry, not only those the commands reach

Passed: every check was done and held.
```

## What each one checks

**Alchemy's `Verify.model`**, as its documentation describes it (read for
[`docs/evaluation/2026-12-10-alchemy-domain-comparison.md`](https://github.com/hzmmohamed/graph-eventstore/blob/main/docs/evaluation/2026-12-10-alchemy-domain-comparison.md)
§1.3; not run here):

- **Proves** an aggregate's `invariants` and `transitions`: it reads the source of `decide` and `evolve`,
  executes it symbolically and asks Z3 whether any state and any input break the rule. A proved rule holds after
  any number of commands. Here that is `Book.ALoanIsNeverTakenOver`, and the call above requires it proved.
- **Searches** the rest: every sequence of up to `depth` commands (2 here) over up to `instances` instances per
  aggregate, with the solver picking the values, and with delivery faults (events delivered twice, reactions
  reordered); then seeded random walks. A rule across instances, like the model invariant
  `EveryLoanIsToAMember`, is only searched, never proved.
- Runs each sequence it finds on the real model through the `story` runner.

**This library's `Verify.model`**, as the report above shows:

- **Checks, does not prove.** Every history of up to 3 commands from the setup, with each command deciding
  against a snapshot up to 1 command stale, then seeded walks. Payload values are sampled from their schemas,
  not solved for; the report lists that under *Assumed*.
- **Under merge.** It decides commands on separate replicas, merges them, and re-checks each rule.
  `OneOpenLoanPerBook` breaks there, with the counterexample, and passes only because it is declared
  `merge: "coordinated"` (`LoanBook` is online-only). `AReturnedLoanStaysReturned` holds under merge, as its
  `merge: "required"` declares. Alchemy's verification has no counterpart: its manual declares local copies, and
  devices that decide offline, out of scope.
- **Order-independence** of each query a rule reads (`OpenLoans`, `LoanStatus`), over the legal orders of
  generated histories.
- **Store laws** on the memory store: idempotence, arrival order, missing parents, the filter algebra,
  convergence, positions.
- **Reached**: every declared outcome of every command, and the `sometimes` rule, each with the sequence that
  reaches it.

In short: Alchemy proves what one aggregate instance keeps, and searches the rest. This library checks
everything it can reach to a small depth, including what happens when replicas decide apart, and proves
nothing. A prover for this library is a later spike (V10).
