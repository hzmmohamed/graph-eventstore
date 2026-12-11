# The deployment boundary: ports and a manifest, never Alchemy in the core

Accepted by the owner on 2026-12-11 (DR-09), as written in
[`../architecture/alchemy-integration.md`](../architecture/alchemy-integration.md) §4.1. This note is todo L01. It
records the boundary and the port list (§3.1 there) before any code; it defines no API. The reasoning, the module
by module walk-through and the two worked deployments are in that document.

## 1. The boundary

The core is every package except `graph-eventstore-alchemy`: `graph-eventstore`, the store packages, `-api`,
`-identity` and `-testing`.

1. **No import of `alchemy` or `@alchemy.run/*` in the core.** Only `graph-eventstore-alchemy` names Alchemy, and
   inside it only one file, `internal/alchemy.ts`, imports it (L04). Alchemy is a dev dependency of that package
   and the example, and a peer of that package only (DR-16).
2. **No resource names, ARNs or URLs in core options.** Core Layers take clients and values. Only the Alchemy
   package turns a resource into a client.
3. **No platform event shapes in the core.** Mapping an SQS batch or a Cloudflare `Message` to a port
   (`Wake.fromSqs`, `Wake.toBatchResponse`) lives in the Alchemy package.
4. **Every deploy step is a core function first.** Applying the store schema, backfilling a materialised query,
   moving a storage class, applying access policies: each is a core function with its inputs as values
   (`Schema.apply`, `Materialiser.backfill`, `Mover.run`, `Reconcile.apply`). The `graph-eventstore` CLI (L16)
   calls it; an Alchemy resource or action is a thin wrapper that adds only the diff, the wait and the progress
   line. A user who rejects Alchemy loses nothing but the orchestration.
5. **The manifest is the boundary.** `Deployment.manifest(model)` (L02) is pure data computed with no service: the
   registry fingerprint, the store's DDL hash and layout, storage classes, materialised queries, wake classes,
   schedules, units, access hashes and the ports the model needs. The Alchemy package turns it into resources; any
   other tool can read the same data.
6. **Alchemy's `Platform` port is not implemented.**

## 2. Three Layers per port

Each port is a `Context.Service` with three ways to provide it:

| Layer | Takes | Lives in |
|---|---|---|
| plain Layer | values (clients, options) | the core |
| `layerConfig` | the same values read from `Config` | the core, as a separate, optional reader (T39: every option passable as a value) |
| resource Layer | resources and bindings, declaring the infrastructure it needs | `graph-eventstore-alchemy` |

"Without Alchemy" is always the first two.

## 3. The ports

From `alchemy-integration.md` §3.1. "Port owned by" is the todo that defines the port in the core; "Resource
Layer" is the todo of the Alchemy package that binds it to a platform.

| Port | Members | Port owned by | Resource Layer | New? |
|---|---|---|---|---|
| `SqlClient` | Effect's | Effect (`@effect/sql`); the stores take it | L05a (Worker over Neon), L05 (AWS) | no |
| `UnitStorage` | sync or transactional key-value storage for a unit | P16, C02 | L09, L10 | named here |
| `Wake` | `notify(appended): Effect<void>`; `Wake.Signal = { position, tags }`; never fails the append | L03 | L05, L06 (AWS) | **yes** |
| `Budget` | `remaining: Effect<Duration>` for the current invocation | L03 (today `DrainOptions.budget`) | L06 | **yes**, small |
| `SegmentArchive` | put, get, list by tag and range | SC09 | L11 | no |
| `BlobStore` | put, get, head, presign | the blob study (pending) | L11 | pending |
| `Delivery`, `RateLimit`, `DigestKey`, `CredentialStore` | as in authentication §3.3 | I08, I09, I15 | L12 | `DigestKey` named here |
| `UnitHost`, `PlacementMap`, `FeedTransport` | as in placement | P16, P11, P08 | L09, L10 | `FeedTransport` named here |

A port added later joins this table in the PR that adds it.

## 4. The lint

A CI check forbids importing `alchemy` or `@alchemy.run/*` from any package except `graph-eventstore-alchemy`, and
inside that package from any file except `internal/alchemy.ts`. It greps the built packages, so a re-export cannot
hide an import. L04 implements it, with the package skeleton and the weekly canary on `alchemy@latest`.

## 5. Who reads this note

- T39: options as values, with `layerConfig` a separate reader (§2).
- T44: the workspace packages; `graph-eventstore-alchemy` is added with no dependency from any other package on
  it (§1).
- T47: publishable packages; the core's peer ranges name no Alchemy package (§1).
- L02–L17: every Alchemy todo starts from §1 to §4.
