# Review round 2 decisions

Decided by the owner on 2026-12-11, from review round 2 (reports in
`docs/reviews/round-2/`: A fixes and consistency, B soundness, C
executability).

1. **RouteLab is not migrated until the library has reached its mature form
   and APIs** (answers R2C-03, R2C-05, DR-15). RouteLab keeps its own copy of
   the package in its monorepo and runs on it unchanged. Consequences:
   - No RouteLab checkpoint (RL01–RL06) and no production audit (RL02) gates
     any milestone. They move to a "RouteLab migration" milestone after the
     library's APIs are settled, and the migration plan is kept as the plan
     for that milestone.
   - The library owes today's code no compatibility. Today's sync, key-value,
     leases and relational projector code is replaced or removed as the new
     modules land; it is not kept in private packages for RouteLab.
   - Nothing in 0.1–0.4 waits on RouteLab production data or matches its
     existing ids; the migration tool translates ids when that milestone comes.
2. **RouteLab's domain stays out of this repository** (DR-17). The public repo
   tests against the synthetic shipping-company model only; any consumer
   canary against RouteLab runs in RouteLab's repository.
3. **The 0.1 deploy is Cloudflare plus Neon, on the owner's personal
   accounts** (R2C-06, DR-18). One Worker serving the generated API through
   Alchemy, with Postgres on Neon (serverless driver or Hyperdrive, decided
   in the deploy todo), deployed once, smoke-tested over HTTP and MCP, and
   destroyed. This replaces "AWS Postgres plus a function" in decision 3 of
   `2026-12-review-round-1.md`. Credentials are provided by the owner through
   a secret prompt and stored as GitHub secrets, never in the repository or a
   chat. `alchemy` is a dev dependency of the integration package and the
   example (DR-16).
4. **Admission judges standing as of the device's last acknowledged sync,
   and quarantines the rest** (R2A-01). An act a device authored is admitted
   if its author had standing as of that device's last acknowledged sync.
   Events outside it are kept in quarantine, never dropped, until an
   authorized command accepts or rejects them. This keeps work recorded
   offline before a removal (catalogue item AC32).
