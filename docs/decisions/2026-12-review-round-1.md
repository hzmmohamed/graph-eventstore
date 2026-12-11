# Review round 1 decisions

Decided by the owner on 2026-12-11, from the four findings of review round 1
(reviewers A: consistency, B: soundness, C: gaps; reports in
`docs/reviews/round-1/`) that needed a call before fixes could be applied.

1. **Authoring classes per tag (B-01).** Each tag declares who may author it
   on a device. Observations, request events and acts within the device
   actor's own standing sync freely. Grants, admin acts and other acts that
   change authority can only be produced by a command run on the hub. The
   hub checks the tag's authoring class and the authenticated author, never
   the full policy. This refines decision 1 of
   `2026-12-identity-and-access.md`: synced events are still facts and are
   never re-authorized, but a device may only author tags of a class it is
   allowed to.
2. **Erasure by commitments, designed now (B-03).** Fields marked personal
   enter the content hash as salted commitments; their values live in a
   sidecar encrypted per subject, so erasure destroys a key without changing
   any id. The id spec and the design land before 0.1, because publication
   freezes the id format; the full implementation can come later.
3. **Release 0.1 is "the case, on one machine" (reviewer C).** The store
   contract on memory, SQLite and Postgres; queries without
   materialisation; `Verify` with rules under merge as the headline;
   generated RPC/HTTP/MCP surfaces; docs with a side-by-side against
   Alchemy's domain package; one deploy target (AWS Postgres plus a
   function, via Alchemy; **superseded 2026-12-11** by
   `2026-12-review-round-2.md` item 3: one Cloudflare Worker over Neon
   Postgres, via Alchemy). Later milestones: 0.2 sync and phones, 0.3
   materialisation and serverless, 0.4 identity, access and personal data,
   then placement, storage classes and blobs on evidence.
4. **Contract rule 1′ for copies.** Rule 1 (a missing parent is refused)
   holds for authoring stores. Copies and replicas cut at horizon tags may
   hold known stubs: a direct parent is present or a known stub, other
   ancestors are known ids, and reading a body past the horizon fails with
   a typed `BeyondHorizon`.
