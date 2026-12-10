> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-10-command-pipeline-open-questions.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Command pipeline — open questions (from StartSurvey)

**Status:** proposed — open questions 1,4,5 still open

Moved verbatim from the comment above the `StartSurvey` command in
`packages/commands/src/commands.ts` when that command was removed
(2026-10-10). It had no caller: the Observer starts surveys locally and syncs
the events through the sync server, never through gql-api. The questions
below are about the command pipeline in general and outlive it.

Two consequences of the removal, for whoever picks this up:

- **Billing.** gql-api's billing gate (`apps/gql-api/src/write/billing-gate.ts`)
  listed `StartSurvey` as its only gated command, so it never gated a real
  survey start. Billing has to be enforced where survey starts actually
  arrive: the sync server's append of `IdentificationSurveyStartedAtTerminal`,
  `OnboardSurveyStarted` and `FrequencyObservationStartedForRoute`.
- **Preconditions.** `UserHasNoActiveSurvey` (no FR with two active surveys)
  went with it. On the phone it holds through the session state
  (`frSessionStateAtom`: a start is offered only outside `IN_SURVEY`), not an
  explicit precondition; nothing enforces it on the server.

Status of each question as of the removal: 1, 4 and 5 are open; 2 and 3 are
partly answered by `.queryById` (one event by an id in the input — not yet a
hop through its backlinks); 6 is an event-model change still to make.

---

PENDING WORK — Survey Command Infrastructure

1. **NoActiveSurveyOnLocation precondition.**
   No other user should have an active survey on the same terminal
   (identification/frequency) or route (onboard). This requires querying
   the route/terminal that the assignment points to, which is not directly
   available in the command input.

2. **Backlink traversal in filters/preconditions.**
   The current `tracesTo` filter walks ancestors (upward in the DAG).
   We also need the inverse: given a parent event, find child events
   that backlink to it ("incoming backlinks" / "pointed-to-by" queries).
   For example: given an ScheduledSurveyAssignedToMember, find the
   OnboardSurveyScheduled it backlinks to, then find the
   RouteDocumented that assignment creation backlinks to.
   This would allow filters to express: "find the terminal/route reachable
   from this assignment" without needing it as explicit command input.

3. **Handler backlink walking vs. staged command pipeline.**
   The handler currently uses `store.getById` + `Effect.orDie` to walk
   backlinks and determine the assignment type. This works but bypasses
   the staged pipeline (input → filters → preconditions → handler).
   The original handlerEffect pattern allowed arbitrary EventStore access,
   but breaking the command into stages (filters, preconditions, handler)
   makes the types more honest — each stage declares its own error types
   rather than a single big Effect with many error channels.
   Ideas to explore:
   a) A `resolve` stage between input parsing and filters for effectful
      lookups (e.g., fetch assignment → extract terminal ID), making
      resolved data available to both filters and handler.
   b) "Incoming backlink" / "backlinkOf" queries in the filter DSL
      so the event DAG can be traversed in both directions declaratively.
   c) Accept the denormalization: pass route/terminal as command input.
      The DAG still enforces correctness via the emitted event's backlinks.

4. **User-scoped preconditions and domain composition.**
   `UserHasNoActiveSurvey` uses the new user-scoped precondition API
   (defineUserScopedPrecondition / userFilters). This is a special case of
   a more general pattern: scoping precondition filters by a parent event
   that is known at execution time. The user is special because it comes
   from authentication — it's not part of the domain payload, it's
   infrastructure-level context injected by the server. This asymmetry
   justifies dedicated API support.

   More broadly, the user/identity domain is not really part of the core
   domain. We haven't thought through the concepts and APIs needed for
   domain composition, where the authentication domain would compose with
   the core domain. StartSurvey is a prime example of a command where the
   domain rule ("a user must not have two active surveys") inherently
   mentions the user — the precondition cannot be expressed without it.
   Whether user-scoped preconditions are the right long-term abstraction or
   whether a more general "execution-context-scoped filters" pattern
   would subsume them is an open question.

5. **Caller identity verification and graph reachability.**
   The FR executing StartSurvey must be the same person referenced by
   the `assignee` backlink on the `ScheduledSurveyAssignedToMember` event. Currently
   nothing enforces this — any authenticated user could submit a
   StartSurvey with someone else's assignment.

   This is arguably authorization rather than a domain precondition: it's
   about whether the actor has the right to perform the action, not about
   the state of the domain. Domain preconditions express business rules
   (e.g., "no concurrent active surveys"); authorization checks match
   credentials to resources.

   However, in an event-sourced DAG, authorization checks always reduce
   to the same primitive: graph reachability. "Is this user the assignee?"
   is really "is there a path from the `scheduledSurveyAssignment` event to the same
   OrganizationMemberJoined that userData.memberId identifies?"
   More generally: "does the graph walk from A reach the same node as
   the graph walk from B?"

   This is the same primitive needed by the location precondition (#1),
   the backlink traversal problem (#2), and the identity check here.
   All converge on: given two event IDs, is there a path between them
   in the DAG? The current `tracesTo` is a special case of this — it
   checks reachability from an event type to an ancestor ID. A more
   general reachability predicate between two known event IDs could
   unify authorization, domain preconditions, and location checks.

6. **Assignment backlinks and project membership.**
   `ScheduledSurveyAssignedToMember` currently backlinks its `assignee` to
   `OrganizationMemberJoined`. This only proves the assignee is an
   org member, not that they're part of the project team. The backlink
   should instead point to `ProjectRoleAssignedToOrganizationMember`,
   so the DAG itself enforces that the assignee has a role in the
   project. This is a structural change to the assignment event
   definitions, not to the command infrastructure.
