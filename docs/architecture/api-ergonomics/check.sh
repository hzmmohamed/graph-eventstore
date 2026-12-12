#!/usr/bin/env bash
# Type-checks and runs the sketches of this folder against the library as it is built in this repository.
# They import `graph-eventstore`, `effect` and the company example (`../src/…`), so they are checked from a
# temporary directory laid out like `examples/company`: links to its `node_modules`, `src` and `tsconfig.json`,
# and a copy of this folder as `sketch/`. Nothing is written inside the repository, and the temporary directory
# is left for the system to clear (its path is printed). From the repository root, after `pnpm build`:
#
#   bash docs/architecture/api-ergonomics/check.sh            # types (tsgo and tsc 5.9) and tests
#   bash docs/architecture/api-ergonomics/check.sh bench      # also the type-cost comparison (100, 300, 600 events)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
company="$root/examples/company"
work="$(mktemp -d)/company"
mkdir -p "$work/sketch"
ln -s "$company/node_modules" "$company/src" "$company/tsconfig.json" "$work/"
cp -r "$here"/*.ts "$here/bench" "$work/sketch/"
printf '{ "extends": "../tsconfig.json", "include": ["./*.ts"] }\n' > "$work/sketch/tsconfig.json"
printf 'import { defineConfig } from "vitest/config"\nexport default defineConfig({ test: { environment: "node", include: ["./sketch/*.test.ts"] } })\n' > "$work/vitest.config.mts"
cd "$work"
echo "checking in $work"
echo "tsgo:" && "$root/node_modules/.bin/tsgo" --noEmit -p sketch/tsconfig.json && echo "  no errors"
echo "tsc 5.9:" && "$root/node_modules/.bin/tsc" --noEmit -p sketch/tsconfig.json && echo "  no errors"
node node_modules/vitest/vitest.mjs run --config vitest.config.mts
if [ "${1:-}" = "bench" ]; then TSGO="$root/node_modules/.bin/tsgo" node sketch/bench/run.mjs 100 300 600; fi
