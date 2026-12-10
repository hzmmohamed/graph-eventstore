> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/architecture/event-sourcing/02-authorization.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Extension: Authorization as a Reachability Problem in the Event Graph

> **Current status (2026-10-11):** An early concept note, superseded. The main authorization doc is [`../authorization.md`](../authorization.md); read that for what is enforced today and for the design. The core idea here — authorization as reachability over backlinks — survives in roadmap item **W5 (Graph authorization)**: path-algebra policies over the DAG, an Authorizer, a command guard and an RLS reconciler ([`../roadmap.md`](../roadmap.md)); W5 depends on set-valued `many()` backlinks from W1 Phase B ([`../../plans/2026-10-11-one-replication-api-implementation.md`](../../plans/2026-10-11-one-replication-api-implementation.md)). What this note proposes that does **not** exist: no Apache AGE graph and no `cypher(...)` RLS policies anywhere in the repo, and no session-scoped `app.authorized_scopes` cache. Two facts from the code that the note's mechanics should be read against: every stored event already carries its ancestor closure (`flat_ids`, GIN-indexed in Postgres), so "does X trace to Y" is a containment check, not a graph walk; and the generic `ProjectCreated` used below is now one of the typed `NetworkSurveyProjectCreated` / `TrafficCountProjectCreated` / `CensusSurveyProjectCreated`.

This markdown document serves as an extension to [`01-event-sourcing-distilled.md`](./01-event-sourcing-distilled.md). It codifies the insights regarding **Relationship-Based Access Control (ReBAC)** within an aggregateless, entity-less event-sourced system.

---

While traditional architectures treat authorization as a separate "Security Layer," an aggregateless event-sourced system treats it as a **projection of the event graph**. Authorization is not a state to be managed, but a proof to be derived from the causal history of the stream.

## 1. The Event Graph as a Semantic Network

In this model, every event is a fact that potentially establishes a relationship. We categorize these relationships not by "entity type," but by their **Reachability Logic**:

* **Implicit Relationships**: A `TeamMemberAdded` event is simultaneously a domain fact and a "Grant" link in the authorization graph.
* **Structural Backlinks**: Following the **Event Scoping** pattern, events link to their parent scopes (e.g., `DocumentCreated` → `FolderCreated` → `OrgCreated`; in RouteLab, `TerminalDocumented` → `NetworkModelCreated` → `OrganizationCreated`). These form the "skeleton" of the graph.
* **Policy Constraints**: Negative facts (e.g., `UserSuspended`) act as "Blockers" that prune or invalidate paths in the graph.

## 2. Authorization as Reachability

Authorization is defined as a **Path-finding operation**: *Can we find a path between the Actor and the Resource across the event DAG?*

Unlike traditional Graph DBs that query the *current* state of edges, this approach queries the **Causal Path**. A user is authorized if:

1. A path exists through any "Granting" event (membership, ownership, or explicit grant).
2. **AND** no "Blocking" event exists on that path with a higher sequence number or timestamp.

## 3. Implementation: The "Undirected" Query Strategy

Although the event stream is a Directed Acyclic Graph (DAG), the authorization check must often be **undirected**.

* **The "V" Path**: A User and a Document may not link to each other directly; instead, they both link "up" to a common ancestor (e.g., a `NetworkSurveyProjectCreated` event).
* **Symmetry**: Treating the graph as undirected allows the system to answer "What can this user see?" and "Who can see this document?" using the same reachability logic.

## 4. The Read-Side Projection: RLS and Apache AGE

To maintain the performance required for the Read Model (PostgreSQL + PostGraphile), we project the event "links" into a graph extension like **Apache AGE**.

### Recursive Path-finding in SQL

Authorization logic is implemented via **Recursive Common Table Expressions (CTEs)** or **Cypher queries** inside **Row-Level Security (RLS)** policies.

```sql
-- Conceptual RLS Policy using a Graph Reachability Check
CREATE POLICY graph_auth_policy ON document_projections
USING (
  EXISTS (
    SELECT 1 FROM cypher('event_dag', $$
      MATCH (u:Event {userId: $user_id})
      MATCH (r:Event {resourceId: $doc_id})
      MATCH (u)-[:WITHIN_SCOPE*]-(r) -- Undirected reachability
      RETURN u
    $$, jsonb_build_object('user_id', current_user_id(), 'doc_id', scope_id))
  )
);

```

### Performance via Session Caching

To avoid running graph traversals for every row, we utilize **Session-Scoped Caching**:

1. At the start of a request, the Authorization Slice calculates the set of all reachable Scope IDs for the current user.
2. The RLS policy checks against this pre-calculated set: `WHERE scope_id = ANY(current_setting('app.authorized_scopes'))`.

## 5. Summary of Benefits

* **Atomic Consistency**: Authorization changes are as atomic as the events that cause them.
* **Temporal Authorization**: By adding a sequence number constraint to the graph walk, we can instantly determine permissions at any point in history.
* **Zero Drift**: Because the "Security Model" is just a different view of the "Domain Model" (the event stream), the two can never be out of sync.