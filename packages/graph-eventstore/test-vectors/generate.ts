/**
 * Regenerates `event-id-v1.json` from `cases.ts`: `pnpm --filter graph-eventstore vectors`
 * (or `node test-vectors/generate.ts` in `packages/graph-eventstore`). Regenerating must produce no diff;
 * `eventIdVectors.test.ts` fails when the file is stale.
 */
import { writeFileSync } from "node:fs"

import { renderVectors } from "./cases.ts"

const target = new URL("./event-id-v1.json", import.meta.url)
writeFileSync(target, renderVectors())
console.log(`wrote ${target.pathname}`)
