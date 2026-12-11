---
"graph-eventstore": minor
---

The error catalogue (ER01): `ErrorCatalogue` (new) lists every error the library can return, keyed by its tag, with its layer, `kind` (`expected` or `defect`), `retryable`, `public`, `legacy` (leaves the published entries in T43) and wire mapping (`http` status, `mcp` result form, `sync` verdict). `api/errors.md` is generated from it by `pnpm error-catalogue`; `pnpm error-catalogue:check` fails when an exported error class has no entry. New exports: `ErrorCatalogue`, `ErrorCatalogueEntry`, `ErrorLayer`.
