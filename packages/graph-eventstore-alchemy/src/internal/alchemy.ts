/**
 * The one file of graph-eventstore that imports Alchemy (DR-09, `docs/decisions/2026-12-deployment-boundary.md`
 * §1 and §4; L04). Every other module of this package takes Alchemy's symbols from here, so a change in Alchemy's
 * surface is this file's diff. `pnpm alchemy-imports` fails on an Alchemy import anywhere else in the repository.
 *
 * The pinned list (`docs/architecture/alchemy-integration.md` §4.2), with where each lives at 2.0.0-beta.88:
 *
 * | Symbol           | Module                          |
 * |------------------|---------------------------------|
 * | `Action`         | `alchemy`                       |
 * | `Binding`        | `alchemy/Binding` (namespace)   |
 * | `Hyperdrive`     | `@alchemy.run/cloudflare/Hyperdrive` (namespace: `Connect`, `ConnectBinding`, `Connection`) |
 * | `Callbacks`      | `alchemy`                       |
 * | `ObjectHost`     | `alchemy/Workers/ObjectHost`    |
 * | `Output`         | `alchemy/Output` (namespace)    |
 * | `Provider`       | `alchemy/Provider` (namespace: `Provider`, `succeed`, `effect`; L07) |
 * | `ProviderLayer`  | `alchemy/Local/ProviderLayer` (namespace: `dual`) |
 * | `Resource`       | `alchemy`                       |
 * | `RuntimeContext` | `alchemy`                       |
 * | `Stack`          | `alchemy`                       |
 *
 * Running a stack in-process, as `alchemy dev` does, without the CLI (the tests of L07; `GraphTest.stack`, L14):
 *
 * | Symbol           | Module                          |
 * |------------------|---------------------------------|
 * | `AlchemyContext` | `alchemy/AlchemyContext`        |
 * | `Apply`          | `alchemy/Apply` (namespace: `apply`) |
 * | `InMemoryState`  | `alchemy/State/InMemoryState` (namespace: `inMemoryState`) |
 * | `Plan`           | `alchemy/Plan` (namespace: `make`) |
 * | `Stage`          | `alchemy/Stage`                 |
 *
 * Types only: `Input` (`alchemy/Input`), a prop that may be another resource's output.
 *
 * The weekly canary (`.github/workflows/alchemy-canary.yml`) type-checks this file against `alchemy@latest` and runs
 * `src/test/alchemy.test.ts`, which checks every name in `PINNED` is a value here.
 */
export { Action, Callbacks, Resource, RuntimeContext, Stack } from "alchemy"
export * as Binding from "alchemy/Binding"
export * as Hyperdrive from "@alchemy.run/cloudflare/Hyperdrive"
export * as Output from "alchemy/Output"
export * as Provider from "alchemy/Provider"
export * as ProviderLayer from "alchemy/Local/ProviderLayer"
export { ObjectHost } from "alchemy/Workers/ObjectHost"
export { AlchemyContext } from "alchemy/AlchemyContext"
export * as Apply from "alchemy/Apply"
export * as InMemoryState from "alchemy/State/InMemoryState"
export * as Plan from "alchemy/Plan"
export { Stage } from "alchemy/Stage"
export type { Input } from "alchemy/Input"

/** The Alchemy symbols this package may use; adding one is an edit here, to this list and to the test. */
export const PINNED = [
	"Action",
	"AlchemyContext",
	"Apply",
	"Binding",
	"Callbacks",
	"Hyperdrive",
	"InMemoryState",
	"ObjectHost",
	"Output",
	"Plan",
	"Provider",
	"ProviderLayer",
	"Resource",
	"RuntimeContext",
	"Stack",
	"Stage",
] as const
