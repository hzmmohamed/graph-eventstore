/**
 * A drain as a one-shot process (apps/projectors-drain's CLI: the backfill
 * task, `drain`, `jobs`): its layers' teardown is bounded, so a finalizer
 * that never completes (a pool waiting for a session, an exporter whose
 * endpoint went quiet) cannot keep the process, and with it the ECS task,
 * alive after the work has ended. The deploy waits for the task to stop and
 * reads its exit code; a task that never stops never fails the deploy.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Duration, Effect, Fiber, Layer, Option, Scope } from "effect"

/** How long a CLI run's teardown may take before the process exits without it. */
export const TEARDOWN_TIMEOUT = Duration.seconds(30)

/**
 * `self` with `layer`, as `Effect.provide(layer)`, except that closing the
 * layer's scope is bounded by `timeout`: the close runs on a detached fiber,
 * and when it has not finished in time the run ends anyway (one ERROR line)
 * with `self`'s own exit. The fiber left closing dies with the process.
 */
export const provideBounded =
	<ROut, E2, RIn>(layer: Layer.Layer<ROut, E2, RIn>, timeout: Duration.Input = TEARDOWN_TIMEOUT) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | E2, RIn | Exclude<R, ROut>> =>
		Effect.uninterruptibleMask((restore) =>
			Effect.gen(function* () {
				const scope = yield* Scope.make()
				const exit = yield* Effect.exit(
					restore(
						Effect.flatMap(Layer.buildWithScope(layer, scope), (context) =>
							Effect.provideContext(self, context)
						)
					)
				)
				const closing = yield* Effect.forkDetach(Scope.close(scope, exit))
				// Interruptible: the timeout must be able to give up the wait.
				const closed = yield* restore(Effect.timeoutOption(Fiber.await(closing), timeout))
				if (Option.isNone(closed))
					yield* Effect.logError(
						`teardown did not finish within ${Duration.format(Duration.fromInputUnsafe(timeout))}; ending without it`
					)
				return yield* exit
			})
		)
