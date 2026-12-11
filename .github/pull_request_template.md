<!-- One PR per row of the plan's "0.1 PR sequence"; see docs/plans/threads/0.1/. -->

**Todos:** <!-- e.g. T05 -->
**Thread file:** <!-- docs/plans/threads/0.1/PRnn-….md -->

## What changed

<!-- A few lines: what and why. -->

## Checks run

<!-- Paste the summary line of each. SQL PRs: the Postgres 16 and 17 lines too. -->

- `pnpm install --frozen-lockfile`:
- `pnpm build`:
- `pnpm typecheck`:
- `pnpm lint`:
- `pnpm test`:
- `pnpm plan-graph`:
- Postgres 16 / 17 (SQL PRs):

## Upkeep

- Plan updated (`docs/plans/2026-12-11-rebuild-plan.md`): yes / not needed
- Changeset: yes / empty / `no-changeset` label / not needed (required when `api/*.api.md` changed; see RELEASING.md)
- Progress row in `docs/plans/threads/0.1/README.md`: set

## Defaults taken and anything left undone

<!-- Every default taken from the thread file's "Risks and defaults"; out-of-scope defects found. -->
