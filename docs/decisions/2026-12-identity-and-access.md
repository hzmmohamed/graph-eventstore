# Identity and access decisions

Decided by the owner on 2026-12-11, from the open questions of
`docs/architecture/authentication.md` (section 10) and
`docs/architecture/authorization.md`.

1. **Authorization happens at command time; events are facts.** A permission
   is checked when a command decides, wherever it runs (on the server, or on
   a phone against its local store). An event that reaches the hub by sync
   is a fact that already happened: sync authenticates who recorded it (the
   device key, the actor marked on its acts) and checks what the device may
   *receive*, but never re-authorizes stored events as if they were commands.
   When an act needs approval it cannot get offline, the device records a
   *request* event (for example `ScanRequested`, `VerificationRequested`),
   which needs no authorization because it only states that someone asked;
   a later command, authorized at its own time, accepts or rejects it.
   This replaces the "as of receipt or as of occurrence" question for sync
   (authorization's open question 6, authentication's question 6). The
   authorization study's sync-acceptance part of todo A06 and step 6 of the
   authentication example change accordingly.
2. **The library ships basic sign-in, limited to emailed codes and magic
   links** (todo I15), with a rate-limit port and an outside review before
   release. Passwords, passkeys and OAuth come from a provider.
3. **The Yielded Auth adapter is built now, pinned to one beta** (todo I14),
   as an optional package upgraded by hand, since Yielded promises no
   stored-data compatibility between betas yet.
4. **Actor backlinks are role-named and only on acts.** "This person did this"
   is a declared actor backlink on act events. Observations (location pings)
   carry none; their actor is reachable by path. "This device recorded these
   bytes" is a signature outside the content address. RouteLab decides per
   tag before more production data exists, because dropping a backlink
   changes that tag's ids.

## Amendments (review round 1, 2026-12-11)

This file is the one record for identity and access. The decision notes that todos A01
(`2026-12-authorization.md`) and I01 (`2026-12-authentication.md`) would have created are not written; their
items land here, or in the decision register (`README.md` in this folder) while they wait for the owner.

5. **Authoring classes refine decision 1** (owner, `2026-12-review-round-1.md` item 1). Every tag declares who may
   author it on a device:

   | Class | Tags | On a synced chain the hub checks |
   |---|---|---|
   | `device` | observations, request events (`…Requested`), and acts within the author's own standing (a courier closing a scan on a package assigned to them) | the device is authenticated; each act's actor backlink is the authenticated actor; the tag's declared write relation holds at its declared anchor, and every backlink lies inside the author's standing, both as of the device's last acknowledged sync (item 11) |
   | `hub` (the default) | grants, revocations, admin acts, anything that changes authority | nothing to check: a `hub` tag in a device's chain is refused, and only a command run on the hub can append it |

   The hub never re-runs a command or evaluates the full policy for a synced event; it checks the class, the author
   and, for device acts, standing. This is **admission** (`docs/architecture/threat-model.md` §3). A device that
   needs a `hub` act offline records a request event instead. Declared on the tag (`authoring: "device"`); a lint
   lists every tag a device's command registry can emit that is still `hub`.
6. **The actor value is the one in `docs/architecture/authentication.md` §2.2**: principal ids (`account`, `person`,
   `device: Id("DevicePaired")`, `service`), `authentication: { method, strength, at, … }` with `strength` an
   ordered enum (`Actor.atLeast(actor, "MULTI")`), `presented`, `identity`, `actingFor`. The authorization study's
   sketch follows it. The service is called `Actor` everywhere.
7. **Authorization, requirements and authentication are three stages.** Authentication builds the `Actor`;
   authorization (`Access.policy`) checks it at command time; requirements are domain rules that never see it.
   Requirements are evaluated in a context from which the `Actor` service has been removed, so
   `Effect.serviceOption(Actor)` inside one finds nothing; a lint flags the attempt. A rule that compares people
   named in the data ("the reviewer is not the author") takes the acting person's id as an input field filled by
   the caller. This closes the authorization study's open question 4.
8. **Checks read at the command's position, and a context's age is bounded.** An unpinned permission can let a
   command through that a revocation interleaved with it would have refused; the bound on how stale that decision
   can be is the age of the context it was decided against, and a permission may declare `maxContextAge` (a
   phone's context older than that is refused for that permission). Pinning a permission makes an interleaved
   revocation a conflict.
9. **A revoking act backlinks the act it revokes**, and revocations are **negating events**: no store prunes or
   evicts one while the event it negates is held (`docs/architecture/authorization.md` §4.4). Without that a pruned
   revocation would bring a grant back to life on a device.
10. **Fail closed.** A tag, command or exposed query with no permission entry cannot be run or read, except under
   `Access.allowAll`, which exists for tests.

## Amendments (review round 2, 2026-12-11)

11. **Admission checks write authority, as of the device's last acknowledged sync, and quarantines the rest**
    (owner, `2026-12-review-round-2.md` item 4; findings R2A-01, R2B-01, R2B-07). Item 5's "object inside the
    author's standing" was read standing, which let anyone who can read an object author acts on it, and it was
    judged at receipt, which refused honest offline work recorded before a removal. The admission rule is now:

    - **A declared write relation per `device` tag.** `authoring: { device: { relation, at } }` names the one
      relation that lets a device author the tag and the backlink it is checked at (`{ relation: assignedCourier,
      at: (p) => p.assignment }`). Admission evaluates that one relation lookup in the relation index, never the
      permission's conditions or the requirements. Request tags declare one too, usually "may read the target".
    - **Every backlink inside standing.** Every backlink of every `device`-class event (acts, requests and
      observations) points inside the author's read standing or into the same submission. An observation with no
      actor backlink must trace, through its anchor, to an episode authored by the same actor or device (a
      `CourierLocationCaptured` under another courier's `ShiftStarted` fails).
    - **As of the last acknowledged sync.** Both checks are evaluated as of the hub position the device last
      acknowledged, a position the hub issued and the device cannot forge. A revocation after that position does
      not refuse acts the device decided before it could hear of it.
    - **Quarantine, never drop.** An event that fails the relation or standing check is kept on the hub in
      **quarantine**: stored, visible to a quarantine query, excluded from every other fold, last-writer-wins
      stamp and feed. An authorized hub command accepts it (it joins the log's folds) or rejects it (a rejection
      event backlinks it). Its descendants in the submission follow it into quarantine; the admitted prefix
      commits. The device marks quarantined events locally and stops re-offering them. Structural failures (bad
      hash, a `hub` tag, another actor, a broken path agreement, a non-canonical payload) are refused, reported to
      the device and kept on it, never stored at the hub.
    - **Shared phones.** "The actor backlink is the authenticated actor" reads the actor bound by the event's
      attestation (I13) once it exists, not the session that happens to sync.

    `threat-model.md` §3 is the admission table; `authorization.md` §5.7–5.8 and law:access-9 follow it. In 0.2,
    before relations exist (A03, 0.4), the write relation and standing are application-supplied functions of
    `(actor, asOf)` (todo SEC04); A06 derives both from the policy in 0.4.

