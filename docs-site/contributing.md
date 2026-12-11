---
title: Contributing to the docs
---

# Contributing to the docs

The site is [VitePress](https://vitepress.dev), built statically from `docs-site/`.

| Command | What it does |
|---|---|
| `pnpm docs:build` | Generates the reference pages, then builds the site into `docs-site/.vitepress/dist`. |
| `pnpm docs:dev` | The same pages, served locally with live reload. |
| `pnpm docs:examples` | Extracts every example from the pages and type-checks it (needs `pnpm build` first). |

CI runs `pnpm docs:examples` and `pnpm docs:build` on every pull request (the `docs` job).

## Reference pages are generated

`docs-site/reference/` is written by `node scripts/docs-site.ts reference` from `api/*.api.md` (one page per
package), `api/errors.md` and `docs/spec/*.md`. It is git-ignored: change the source (the code, then
`pnpm api-report`; `ErrorCatalogue.ts`, then `pnpm error-catalogue`; or the spec), never the page.

## Examples are type-checked

A code block whose info string is `ts example` is an example:

````md
```ts example
import { EventRegistry } from "graph-eventstore"

export const registry = new EventRegistry()
```
````

`pnpm docs:examples` writes each one to `packages/graph-eventstore/examples/docs/<page>.<n>.ts` and runs
`tsgo -p examples.tsconfig.json` over them. An example is a whole module: it imports what it uses, by the
package's published name (`graph-eventstore`, `graph-eventstore/memory`, …), exactly as a reader would write it.
A block without the marker (plain `ts`) is not checked; use it for fragments.
