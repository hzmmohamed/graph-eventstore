# The same domain in both (DOC02)

The library-loans domain written with Alchemy's domain package (`alchemy/`) and with graph-eventstore
(`graph-eventstore/`), for the docs page `docs-site/side-by-side.md`, which shows these files region by region.

- `pnpm --filter side-by-side-example typecheck` type-checks both folders; `pnpm --filter side-by-side-example test`
  runs Alchemy's stories and this library's `Verify.model` (its report is a snapshot, and the page must quote it).
- `@alchemy.run/domain` is installed without `z3-solver` (a pnpm override in `pnpm-workspace.yaml`; DR-16, DR-64),
  so `alchemy/Library.verify.ts` is type-checked and not run.
- The core is loaded from source (`tsconfig.json` `paths`, `vitest.config.ts` aliases), as
  `graph-eventstore-testing` does, so `Verify` and the model share one copy of it.
- Private, never published.
