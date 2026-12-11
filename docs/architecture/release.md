# Packaging, releases, documentation, and the path from install to deployed

**Status:** design, 2026-12-11, written for review round 1 (findings C-05, C-16, C-18, C-25, C-28). Decision
register DR-11 (release policy), DR-12 (licence holder and npm names, needs the owner). Todos REL01–REL03,
DOC01–DOC04, DX01, T43–T49. Amended by review round 2 (R2A-03, R2A-16, R2A-20, R2A-26, R2C-05, R2C-06, R2C-20,
R2C-27) and the owner's round-2 decisions.

## 1. Releases

| Milestone | Content (owner decision, `2026-12-review-round-1.md` item 3) | Packages published |
|---|---|---|
| **0.1** the case, on one machine | the store contract on memory, SQLite and Postgres; queries without materialisation; `Verify` with rules under merge; generated RPC, HTTP and MCP surfaces; docs with a side-by-side against Alchemy's domain package; one deploy target, a Cloudflare Worker serving the generated API over Neon Postgres, through Alchemy (round-2 decision 3; AWS is a later target) | `graph-eventstore` (core, the memory store, `Actor`), `-postgres`, `-sqlite`, `-api`, `-testing`, `-alchemy`, `json-logic-effect` |
| **0.2** sync and phones | the key-value store (rebuilt on the 0.1 contract); sync with a written, versioned protocol; admission, authoring classes and quarantine; registry skew; the actor value, the authentication port and a bearer-token adapter (DR-27); client atoms | `-kv`, `-sync`, `-auth-oidc`, `-atom` |
| **0.3** materialisation and serverless | fold caches, materialisation policies, projectors as queries, the drain, reactions, backups, one object-host path | `-projection`, `-projection-postgres`, `-projection-postgraphile`, `-projection-hosting`, `-do` |
| **0.4** identity, access and personal data | identity facts, credentials, devices and sign-in; relations, permissions and the policy (`Access`, exported by the core); personal fields and erasure; the Yielded adapter | `-identity`, `-auth-yielded` |
| later | placement, storage classes, blobs, domain modules, on evidence | as built |

**Before 0.1 there are no compatibility shims.** The library has no consumer it owes compatibility: RouteLab
keeps its own copy of the package until its migration milestone (round-2 decision 1). Todos that said "keep an
alias for one release" (T17, T20, T29, T43) drop the alias. Today's key-value store leaves the build in 0.1 and
today's sync and projector code stays unpublished until 0.2 and 0.3 replace it (DR-15).

**Where `Actor` and `Access` live** (finding R2A-20). Both are exported by the core package: `Actor` from 0.1 (a
service whose value the application declares until I02, DR-29), `Access`, `Relation` and `Permission` from 0.4.
`-identity` holds identity facts, credentials, devices and sign-in, and depends on the core, never the reverse.

**1.0** when the query API and the sync protocol have been stable for one minor release. RouteLab's migration
milestone starts once the APIs have settled, and its findings may still change 1.x.

## 2. Versioning policy (REL01)

- **0.x:** a breaking change bumps the minor (0.1 → 0.2); a patch never breaks. After 1.0, semver.
- **What is API:** every export in the API report (T49), the error catalogue's public tags, the id format
  (`spec/event-id.md`, never changed within a format version), the sync protocol (versioned on its own, with the
  support window of `evolution.md` §3), store layouts (versioned on their own, migrated forward only).
- **Changesets** record every user-visible change; the changelog is generated from them. A pull request that
  changes an API report without a changeset fails CI.
- **Deprecation:** after 0.1, a removed export is deprecated for one minor first, with the replacement named in
  the deprecation message and the changelog.
- **Peer ranges:** `effect` and `@effect/*` as peers at the tested floor (`^4.2.1` today), widened only when a
  CI job tests the new minor; Effect 4 moves fortnightly, so a weekly job runs the suite against the latest Effect
  and opens an issue on failure. `alchemy` is a peer of the Alchemy package only, pinned to a beta range with a
  canary (L04), and a dev dependency of that package and the example (DR-16).
- **Provenance:** published from CI with npm provenance; tags signed.
- **Licences:** a CI check of the dependency tree's licences against an allowlist (MIT, Apache-2.0, ISC, BSD);
  `effect-wide-event` is the known question (DR-31).

## 3. Supported runtimes (REL01)

| Runtime | Packages | Tested by |
|---|---|---|
| Node 22 and 24 | all | CI matrix |
| Bun (latest) | core, memory, sqlite, api, testing | CI job |
| Hermes (React Native) | core, memory, kv, sync device | smoke job under the Hermes CLI (0.2) |
| workerd | core, memory, sqlite (DO), api, sync hub | C12 (0.3) |
| Deno | core, memory | best effort, not in CI |
| Postgres 16 and 17 | postgres, projection-postgres | CI service matrix |

## 4. Package names (REL02)

Unscoped names in the `graph-eventstore-*` pattern are reserved on npm before 0.1, with placeholder
`0.0.0` packages that point to the repository: `graph-eventstore`, `-postgres`, `-sqlite`, `-kv`, `-sync`,
`-api`, `-atom`, `-testing`, `-alchemy`, `-projection`, `-projection-postgres`, `-projection-postgraphile`,
`-projection-hosting`, `-do`, `-identity`, `-auth-oidc`, `-auth-yielded`, and the template `create-graph-eventstore`.
This is owner action OA-2 from the owner's npm account (DR-12). If a name is taken, the fallback is one scope for
all of them.

## 5. Documentation (DOC01–DOC04)

A static docs site in the repository (`docs-site/`), built in CI, with:

- **Getting started** (DOC03), one page per step and each page a test: install; define a domain; a command with a
  requirement; a query; test with `Verify.model`; serve the `Api`; deploy. The pages' code is type-checked and
  run in CI, so the guide cannot rot.
- **Why entity-less**: the model, what the DAG buys and what it costs, honestly ("checked, not proved").
- **The same domain in both** (DOC02): the library fixture written in Alchemy's domain package and in this
  library, side by side, with both verification reports (Alchemy's domain package is a dev dependency, DR-16).
- **Reference**: generated from the API reports (T49) and doc comments; the error catalogue; the id format and
  sync protocol specs.
- **Guides**: registry by domain (R03); offline answers and request events (UI02); deploying with Alchemy (DOC03
  owns the "Deploying" page; the path without Alchemy joins it with L16 in 0.3); cost per target (DOC04, 0.3).
- **Developer tools** (DX01, 0.3): `graph-eventstore inspect` renders a query's sources, the events it folded and
  a counterexample DAG from `Verify` (V08's Mermaid output), and the footprint report.

`docs/architecture/module-restructure.html` is the one visual of the package layout; the plan links it and T44a's
pull request updates it.

## 6. From `npm install` to deployed (the 0.1 path)

```
npm create graph-eventstore@latest my-app      # DOC03's template: a domain, a command, a query, a test, an Api, a stack
cd my-app
npm test                                        # Verify.model on the memory store
npm run dev                                     # alchemy dev: the Worker in workerd and a local Postgres
npm run deploy                                  # alchemy deploy: a Cloudflare Worker over Neon Postgres, schema applied by Graph.StoreSchema
```

What each step needs: the template (DOC03 ships it as `create-graph-eventstore`, a small package); `Verify`
(V08); the `Api` and `serve` (U01, U02, L13); the Worker's Postgres Layer and the schema resource (L05a, L07);
the manifest and gate (L02, L07); proven once by deploying, smoke-testing and destroying it (DEP01). Without
Alchemy, the same path is four CLI commands against any Postgres (L16, 0.3). AWS (RDS and a function) is a later
target (L05b, L06).
