# graph-eventstore-alchemy

Alchemy resources and Layers for graph-eventstore. It is the only package of the repository that imports
[Alchemy](https://alchemy.run), and inside it only `src/internal/alchemy.ts` does (DR-09,
[`docs/decisions/2026-12-deployment-boundary.md`](../../docs/decisions/2026-12-deployment-boundary.md));
`pnpm alchemy-imports` enforces both.

Entries (0.1): `.` (deploy-time constructs, L07), `./Cloudflare` (the Worker's Postgres Layer, L05a, and `serve`,
L13), `./Testing` (`GraphTest`, L14). All three are empty in the skeleton (L04). Peers: `graph-eventstore`,
`effect` and `alchemy` in the range [`COMPATIBILITY.md`](COMPATIBILITY.md) lists as tested.
