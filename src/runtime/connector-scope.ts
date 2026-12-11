import { Duration, Effect, type Scope } from "effect";
import type { DeferredWork } from "../connector-scope.js";
import type { Connector, ConnectorContext } from "../types.js";
import { openRequest } from "./call.js";
import { requestOwner } from "./request-scope.js";
import { detach } from "./run.js";
import { bestEffort } from "../failure.js";

const CONNECTOR_SCOPE_CLOSE_BUDGET_MS = 100;

const CONNECTOR_SCOPE_DEFER_BUDGET_MS = 2_000;

const CONNECTOR_SCOPE_SEALING_WAIT_MS = CONNECTOR_SCOPE_DEFER_BUDGET_MS + 500;

function waitAtMost(work: Promise<void>, budgetMs: number): Effect.Effect<void> {
  return Effect.raceAllFirst([Effect.promise(() => work), Effect.sleep(Duration.millis(budgetMs))]);
}

/**
 * Tell a connector that a scope owned by the core has ended, with the contract
 * closeConnectorScope() documents: best-effort, never failing, waited on for a
 * small fixed window, with a bounded tail handed to `defer` when the runtime
 * has one. The hook is called when the effect runs, not when it is built.
 */
export function closeScope(connector: Connector, ctx: ConnectorContext, defer?: DeferredWork): Effect.Effect<void> {
  return Effect.suspend(() => {
    const request = ctx.requestScope ?? ctx;
    bestEffort(() => openRequest(request).close());
    let settled: Promise<void>;
    try {
      const closing = connector.closeScope?.(ctx);
      if (!closing) return Effect.void;
      settled = closing.then(
        () => {},
        () => {},
      );
    } catch {
      return Effect.void;
    }
    requestOwner(request).teardown.within(settled, CONNECTOR_SCOPE_SEALING_WAIT_MS);
    if (defer) {
      bestEffort(() => detach(waitAtMost(settled, CONNECTOR_SCOPE_DEFER_BUDGET_MS), { waitUntil: defer }));
    }
    return waitAtMost(settled, CONNECTOR_SCOPE_CLOSE_BUDGET_MS);
  });
}

/**
 * Close the connector scope when the enclosing Scope closes — on success,
 * failure, or interruption alike. Callers still own the at-most-once
 * guarantee: register the finalizer once per connector scope.
 */
export function closeScopeOnExit(
  connector: Connector,
  ctx: ConnectorContext,
  defer?: DeferredWork,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.addFinalizer(() => closeScope(connector, ctx, defer));
}
