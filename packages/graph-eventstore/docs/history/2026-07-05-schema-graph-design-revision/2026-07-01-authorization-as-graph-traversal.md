> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-07-01-authorization-as-graph-traversal.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Authorization as Graph Traversal (WIP)

**Status:** superseded by [2026-08-06-identity-authz-pii-seams.md](../2026-08-06-identity-authz-pii-seams.md) — extended by later authz seam design

> Authentication and authorization in the event graph. Why ReBAC requires the actor to be a graph node, and how authorization reduces to reachability.

---

## 1. Authentication Must Be in the Graph for ReBAC

Relationship-Based Access Control (ReBAC) answers: "can this actor do this action on this entity?" by traversing relationships in the graph. If the actor (`UserAccountCreated`) isn't a node in the graph, there's nothing to traverse.

The identity chain in the current event registry:

```
UserAccountCreated
  ↑
OrganizationMemberJoined  (backlinks: organization, user)
  ↑
ProjectRoleAssignedToOrganizationMember  (backlinks: project, member)
```

Every authorization check walks this chain: "is the actor reachable from the target entity through the expected membership/role events?"

This means the `actorAccountCreation` backlink on every event isn't just for audit — it's the **entry point** for authorization checks. Without it, ReBAC is impossible.

---

## 2. Authorization Reduces to Graph Reachability

Every authorization rule in the domain can be expressed as: "does a path exist from the actor's identity events to the target entity through the expected relationship events?"

Three levels of authorization emerge from the command analysis:

### Org-level: "Actor is a member of the target organization"

**Traversal:** actor → `OrganizationMemberJoined` → `organization` == target's organization

**Commands (~10):**
- `CreateProjectWithNewNetwork` (input: `organizationId`)
- `CreateNetworkModel` (input: `organizationId`)
- Org questionnaire schema preset management: `CreateOrgQuestionnaireSchemaPreset`, `PublishOrgQuestionnaireSchemaPresetVersion`, `UpdateOrgQuestionnaireSchemaPresetMetadata`, `MakeOrgQuestionnaireSchemaPresetPublic/Private`, `ArchiveOrgQuestionnaireSchemaPreset`, `UnarchiveOrgQuestionnaireSchemaPreset`

These commands create or manage resources scoped to an organization with no narrower project-level scope.

### Project-level: "Actor has a role in the target project"

**Traversal:** actor → `ProjectRoleAssignedToOrganizationMember` → `project` == target's project

For deeply nested entities, the target project is found by walking backlinks upward:
- `coverageSlotId` → `CoverageSlotDefined` → `coverageSchedule` → `CoverageScheduleCreated` → `segment` → `SegmentCreated` → `trafficCountModule` → `TrafficCountsEnabledInProject` → `project`

**Commands (~90+, the vast majority):**

| Domain | Commands |
|---|---|
| Project lifecycle | `UpdateProjectName`, `ArchiveProject`, `PauseProject`, `ResumeProject` |
| Module enablement | `EnableIdentificationModule`, `EnableOnboardModule`, `EnableFrequencyModule`, `EnableTrafficCountsModule` |
| Time windows & sampling | `DefineFieldResearchTimeWindow`, `SetSamplingTarget` |
| Traffic count categories | `CreateTrafficCountCategory`, `UpdateTrafficCountCategoryMetadata`, `ReviseTrafficCountCategory`, `RetireTrafficCountCategory` |
| Traffic count segments | `CreateTrafficCountSegment`, `CreateTrafficCountSegmentFromOSM`, `EditTrafficCountSegmentBuffer`, `ArchiveTrafficCountSegment` |
| Traffic count tags | `CreateTrafficCountTag`, `UpdateTrafficCountTag`, `DeleteTrafficCountTag`, `AssignTagToSegment`, `RemoveTagFromSegment` |
| Coverage schedules & slots | `CreateTrafficCountSegmentCoverageSchedule`, `UpdateTrafficCountCoverageScheduleTolerances`, `UpdateTrafficCountCoverageScheduleDayGroup`, `CancelTrafficCountSegmentCoverageSchedule`, `DefineTrafficCountCoverageSlot`, `GenerateTrafficCountCoverageSlots`, `UpdateTrafficCountCoverageSlot`, `CancelTrafficCountCoverageSlot`, `RequireTrafficCountCategoryObservation`, `CancelTrafficCountCategoryObservation` |
| Traffic count assignments | `CreateTrafficCountAssignment`, `AssignFieldResearcherToTrafficCountAssignment`, `AssignCategoryToTrafficCountFieldResearcher`, `ReassignCategoryToTrafficCountFieldResearcher`, `PublishTrafficCountAssignment`, `UnpublishTrafficCountAssignment`, `CancelTrafficCountAssignment` |
| Survey assignments | `CreateOnboardSurveyAssignment`, `CreateFrequencySurveyAssignment`, `CreateIdentificationSurveyAssignment`, `CreateQuestionnaireSurveyAssignment`, `CreateSectionCountAssignment` |
| Generic assignment ops | `RecordAssignmentExternalOrigin`, `AssignAssignee`, `CancelAssignment`, `DiscardAssignment`, `PublishAssignment`, `RemoveAssignee`, `AssignBackupAssignees` |
| Survey data validation | `ValidateOnboardSurvey`, `AcceptOnboardSurvey`, `RejectOnboardSurvey`, `ReassignSurveyToTrip`, `SaveMapMatchingDraft`, `CompleteMapMatching`, `SetTripTraceFromSurvey`, `SetTripTraceManually`, `AcceptFrequencySurvey`, `RejectFrequencySurvey`, `LinkObservationOriginToTerminal`, `LinkObservationDestinationToTerminal`, `RejectIdentificationObservation` |
| Network model entities | `AddOrCorrectTerminal`, `InvalidateTerminal`, `AddOrCorrectAgency`, `InvalidateAgency`, `AddOrCorrectVehicleType`, `InvalidateVehicleType`, `AddOrCorrectTrip`, `InvalidateTrip`, `AddOrCorrectStop`, `InvalidateStopArea` |
| Questionnaire campaigns | `CreateQuestionnaireCampaign`, `RenameQuestionnaireCampaign`, `ArchiveQuestionnaireCampaign`, `UnarchiveQuestionnaireCampaign`, `EnableCampaignOfflineCollection`, `DisableCampaignOfflineCollection` |
| Questionnaire zones | `CreateQuestionnaireCampaignZone`, `RenameQuestionnaireCampaignZone`, `UpdateQuestionnaireCampaignZoneGeometry`, `EnableZoneOfflineCollection`, `DisableZoneOfflineCollection`, `ArchiveQuestionnaireCampaignZone`, `UnarchiveQuestionnaireCampaignZone` |
| Questionnaire schemas | `CreateQuestionnaireCampaignSchema`, `SetCampaignSchemaFromPreset`, `UpdateCampaignSchemaDraft`, `PublishCampaignSchemaVersion` |
| Questionnaire quotas | `DefineQuestionnaireCampaignQuotaCategory`, `RenameQuotaCategory`, `ArchiveQuotaCategory`, `UnarchiveQuotaCategory`, `SetZoneTotalQuota`, `SetZoneQuotaDistribution` |
| Team management | `BulkAssignProjectRolesByEmail`, `BulkPlanProjectMembers` |
| Frequency config | `UpdateFrequencySurveyDuration`, `OverrideFrequencySurveyDurationForTrip`, `RemoveFrequencySurveyDurationOverrideForTrip`, `ConfigurePassengerQuestionnaire`, `ConfigureVehicleQuestionnaire` |
| Onboard config | `EnableGenderDisaggregatedOnboardCounting`, `DisableGenderDisaggregatedOnboardCounting` |
| Evidence | `AttachEvidenceFromSurveyData`, `DetachEvidenceFromSurvey` |

### Project-level + identity: "Actor must be the specific assignee"

**Traversal:** actor → `ProjectRoleAssignedToOrganizationMember` → `project` (project check), AND actor → `OrganizationMemberJoined` → `user` == assignment's `assignee` → `OrganizationMemberJoined` → `user` (identity check)

**Commands (1):**
- `StartSurvey` — the actor must be the FR assigned to this assignment. Currently unenforced (the codebase comments note this as a gap at lines 7590–7615).

---

## 3. ReBAC vs. RBAC

| | RBAC | ReBAC |
|---|---|---|
| What it checks | User's role (admin, supervisor, FR) | User's relationship to the target entity in the graph |
| Where it lives | Auth middleware / command precondition | Graph traversal — same infrastructure as domain queries |
| Domain coupling | None — roles are independent of domain events | Deep — the authorization model IS the domain model |
| Example | "Only admins can archive projects" | "Only members of the project's org can archive it" |
| Flexibility | Coarse — all admins everywhere have the same power | Fine — per-entity, per-relationship |

The current domain is almost entirely **ReBAC**. The authorization question is always "does this actor have a relationship to this entity?" — not "does this actor have a role?" The role (`ProjectRoleAssignedToOrganizationMember`) is itself a domain event in the graph, not an external attribute.

RBAC would be: "is this user an admin?" (check a role table outside the graph).
ReBAC is: "does this user have a `ProjectRoleAssigned` event tracing to this project?" (walk the graph).

---

## 4. Authorization as a Reachability Primitive

The codebase comments (lines 7600–7615 in commands.ts) already articulate this insight: `tracesTo` (the lineage query used by invariants) is a special case of reachability. A general reachability predicate between two event IDs could unify:

- **Authorization**: "can actor A reach entity E through membership/role events?"
- **Domain invariants**: "does event X trace to ancestor Y?"
- **Commutativity**: "do paths from A and B converge at ancestor C?"

All three are graph traversal problems. The underlying primitive is the same: **does a path exist between two nodes in the DAG, optionally constrained by which edge types (backlink keys) can be followed?**

### Authorization as `.require()`

Given that authorization is graph reachability and `.require()` already accepts filter+count preconditions based on `LineageEventFilter`, authorization checks could be expressed as command preconditions:

```typescript
// "Actor must have a role in this project"
.require("authorized", (input) => ({
  rule: "count",
  expected: { gt: 0 },
  filter: makeLineageEventFilter(registry, "ProjectRoleAssignedToOrganizationMember", {
    tracesTo: {
      ProjectCreated: [input.projectId],
      OrganizationMemberJoined: [/* actor's membership — but how to reference actor? */]
    }
  })
}))
```

The challenge: the actor's identity comes from `userData`, not from `input`. The current `.require()` callback receives `input` only. Authorization needs both `input` (the target entity) and `userData` (the actor). This is exactly what `UserScopedInvariant` was built for — it receives both `input` and `userData`.

So authorization checks are **user-scoped preconditions**: they combine the actor's identity with the target entity's ID to construct a reachability query.

---

## 5. Where Authorization Lives

Authorization is a **transient governance rule** — permissions change, roles are granted and revoked. It is NOT structural (removing authorization doesn't make events nonsensical).

Per the design principles:
- **Structural** (store enforces): backlink existence, commutativity
- **Governance** (commands enforce): invariants, authorization

Authorization lives on commands via `.require()` (or a user-scoped variant). It's a precondition — if the actor isn't authorized, the handler never runs.

This is consistent with the pipeline order: parse → `.require()` (including auth) → `.query()` → handler → append. Authorization runs pre-handler alongside all other preconditions.

---

## 6. The Spectrum Revisited

```
Pure infrastructure ←───────────────────────────────────→ Pure domain

  Timestamps     RBAC     Authentication     ReBAC        Business rules
  Sequence #     (role    (actor identity    (graph        (invariants on
  Event IDs       table)   as backlink)       traversal)    commands)
                    ↑           ↑                ↑
                    │           │                │
              Not in graph   IN the graph    Uses the graph
              (metadata)     (backlink)      (reachability)
```

Authentication (the actor backlink) sits between infrastructure and domain because it serves both:
- **Infrastructure need**: every event needs an actor for audit
- **Domain need**: ReBAC requires the actor to be traversable in the graph
- **The clincher**: referential integrity + graph traversal make it a backlink, not metadata

---

## 7. Summary of Authorization Patterns

| Pattern | Count | Graph traversal | Level |
|---|---|---|---|
| Org member | ~10 | actor → `OrgMemberJoined` → `organization` == target's org | Org |
| Project role | ~90+ | actor → `ProjectRoleAssigned` → `project` == target's project | Project |
| Specific assignee | 1 | actor's user == assignment's assignee's user | Identity |
| System (any authenticated) | 0 | — | None currently |

All three patterns are expressible as graph reachability queries via user-scoped `.require()` preconditions.

---

## 8. `.authorize()` — Separate Method from `.require()`

Authorization preconditions live on a **separate method** from domain preconditions:

```typescript
cmdRegistry.defineCommand("ArchiveProject", { ... })
  .withInput(S.Struct({ projectId: registry.eventId("ProjectCreated") }))
  .withUserData(S.Struct({ id: registry.eventId("UserAccountCreated") }))

  // Domain precondition — receives input only
  .require("projectActive", (input) => ({
    rule: "count",
    expected: 0,
    filter: makeLineageEventFilter(registry, "ProjectArchived", {
      tracesTo: { ProjectCreated: [input.projectId] }
    })
  }))

  // Authorization — receives input AND userData
  .authorize("projectAccess", (input, userData) => ({
    // actor-to-entity reachability check
  }))

  .handler(...)
```

**Why separate methods:**
- `.require(input)` — domain preconditions. Cannot accidentally depend on the actor. The invariant is about the domain state ("is the project active?"), not about who is asking.
- `.authorize(input, userData)` — authorization preconditions. Always involve the actor. The check is about the relationship between the actor and the target entity ("can this user access this project?").

Both run pre-handler. Both are governance (transient). The separation prevents domain logic from leaking actor awareness and keeps authorization explicit.

### Shared authorization factories

The org-level and project-level checks are reused across many commands. They become shared factory functions:

```typescript
// Shared — used by ~90 commands
const actorHasProjectRole = (projectId: EventIdBrand<"ProjectCreated">, userData: { id: EventIdBrand<"UserAccountCreated"> }) => ({
  // reachability query: actor → ProjectRoleAssigned → project
})

// Shared — used by ~10 commands
const actorIsOrgMember = (organizationId: EventIdBrand<"OrganizationCreated">, userData: { id: EventIdBrand<"UserAccountCreated"> }) => ({
  // reachability query: actor → OrgMemberJoined → organization
})

// Usage
.authorize("projectAccess", (input, userData) => actorHasProjectRole(input.projectId, userData))
```

---

## 9. Read-Side Authorization — PostGraphile ReBAC Plugin

### The problem

Projector schemas are fully isolated (no cross-schema foreign keys, independent writes). Authorization needs relationship data (membership, roles) to filter query results. Three approaches were considered:

| Approach | Mechanism | Problem |
|---|---|---|
| External ReBAC service (OpenFGA) | Per-resource authorization calls | N+1 for list queries — doesn't scale |
| Cross-schema RLS | Shared auth tables, Postgres RLS | Breaks projector independence — if membership projector is behind, other projectors' RLS fails |
| Redundant auth data per schema | Each projector subscribes to auth events, defines RLS locally | Every projector must be updated when the access model evolves (18 projectors × each change) |

### The solution: PostGraphile plugin

Authorization lives in the **API layer** (PostGraphile plugin), not in projectors or the database.

```
Projectors (18)              PostGraphile              Client
┌──────────────┐             ┌──────────────┐
│ Pure domain  │──schemas──▶│ Stitch +     │──GraphQL──▶ queries
│ No auth      │             │ ReBAC plugin │
│ No RLS       │             │ (injects     │
└──────────────┘             │  WHERE       │
                             │  clauses)    │
Auth Projector               │              │
┌──────────────┐             │              │
│ Memberships  │──schema───▶│              │
│ Roles        │             └──────────────┘
│ Access grants│
└──────────────┘
```

**How it works:**
1. A dedicated **auth projector** projects membership/role events (`OrganizationMemberJoined`, `ProjectRoleAssignedToOrganizationMember`, `NetworkModelMadePublic`, `NetworkModelAccessPermitted`) into its own isolated schema
2. The PostGraphile plugin reads the auth schema to determine the current user's accessible organizations, projects, and network models
3. The plugin **injects WHERE clauses** into the SQL queries PostGraphile generates for every other schema — filtering results to only what the user can access
4. Projectors remain pure — they project domain events into read models with zero authorization awareness

### Why this works

- **Projector independence preserved** — no auth tables, no RLS policies, no auth event subscriptions in domain projectors
- **Single source of truth** — one plugin owns all authorization rules
- **Evolution is centralized** — when `NetworkModelMadePublic` is introduced, only the auth projector (new event subscription) and the plugin (new access rule) change. No domain projectors touched.
- **SQL-level filtering** — the plugin modifies PostGraphile's SQL generation, injecting WHERE conditions. This is equivalent to RLS in effect but defined in the application layer. The DB engine still filters at query time (index-friendly), not post-query.
- **Works with existing stitching** — PostGraphile already stitches multiple schemas. The plugin adds authorization as another concern at the stitching layer.

### Authorization rule evolution

When the access model changes (e.g., network models can be public or access-granted):

| What changes | Where | Impact on projectors |
|---|---|---|
| New event type (`NetworkModelMadePublic`) | Event registry | None |
| New event handler | Auth projector (adds `network_model_public` table) | None — only auth projector |
| New access rule | PostGraphile plugin (adds OR condition to WHERE clauses) | None — only the plugin |

Compare with the redundant-per-schema approach: the same change would require updating every projector that queries network-model-scoped data (potentially 5+ projectors).

### The auth projector

A single projector dedicated to authorization data:

```typescript
const AuthProjector = defineProjector({
  schema: "authorization",
  events: [
    "OrganizationMemberJoined",
    "ProjectRoleAssignedToOrganizationMember",
    "ProjectCreated",              // for project → org mapping
    "NetworkModelCreated",         // for network → org mapping
    "NetworkModelMadePublic",      // future: public access
    "NetworkModelAccessPermitted", // future: cross-org access
  ],
  setup: (sql) => {
    // Tables: user_org_memberships, user_project_roles, public_network_models, access_grants
  },
  handlers: {
    // Project each event into the appropriate auth table
  }
})
```

This projector is just another projector — it follows the same patterns as `FrequencySurveyProjector` or `NetworkModelProjector`. Its schema is stitched into PostGraphile alongside the domain schemas. The ReBAC plugin reads from it.

### Trade-offs

**vs. Postgres RLS:**
- RLS pushes filtering to the DB engine natively. The plugin approach achieves the same by injecting WHERE clauses, but the mechanism is application-level rather than DB-level.
- RLS is enforced even for direct DB access (psql, admin tools). Plugin-based filtering only applies through the GraphQL API. Direct DB access bypasses it.
- For this system, all read access goes through PostGraphile, so the bypass risk is acceptable.

**vs. per-projector redundancy:**
- The plugin approach is strictly better for evolution — one place to change vs. N projectors.
- The per-projector approach is more resilient (each schema is fully self-contained). The plugin approach introduces a runtime dependency between the auth projector's data and the plugin's filtering logic.

---

## 10. Open Questions

### Q1. Role granularity

The current `ProjectRoleAssignedToOrganizationMember` event doesn't specify a role type (supervisor, data manager, field researcher). Should role types be part of the event payload, enabling finer-grained authorization? E.g., "only supervisors can archive projects" vs. "any project member can archive."

### Q2. Reachability query complexity

The graph traversal for authorization can be complex — walking from the actor through `OrganizationMemberJoined` to the member, then through `ProjectRoleAssigned` to the project, then matching the project to the target entity's project ancestor. The current `LineageEventFilter` / `tracesTo` may need extension to express multi-hop actor-to-entity paths. This will be discovered during implementation.

### Q3. The `StartSurvey` gap

The codebase explicitly notes (lines 7590–7615) that `StartSurvey` lacks authorization — any authenticated user can start a survey with someone else's assignment. The identity-level check (actor must be the specific assignee) is a concrete first use case for `.authorize()`.
