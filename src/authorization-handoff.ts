import { handoffInHand, routePhrases } from "./agent-routes.js";
import type { AgentRouteNames } from "./types.js";
import { upwardStep } from "./upward.js";
import type { ConnectorCredentialValues } from "./types.js";
import { authCall, authInvoke, authFlow, registerAuth } from "./auth/native.js";
import { Context, Deferred, Effect, Scheduler } from "effect";
import { forkRequest, fromSignal, runEdge } from "./runtime/run.js";
import { RequestScope, requestOwner, type RequestHandoffs } from "./runtime/request-scope.js";
import type { AuthorizationHandoff, CallErrorDetails } from "./errors.js";
import { boundedEchoText } from "./errors.js";
import type { RegistryView } from "./registry.js";

interface HandoffOptions {
  canManageAuth?: ((id: string) => boolean) | undefined;
  credentialHandoffUrl?: string | undefined;
  oauthConnectUrl?: ((id: string, force?: boolean) => Promise<string>) | undefined;
  oauthConnectUnavailable?: string | undefined;
  /** Route names the handoff's text uses: the request's surface. */
  routes?: AgentRouteNames | undefined;
}

// A write whose outcome is unknown is never told to retry after recovery: it
// re-reads its target first (INV-9). Each handoff keeps that variant beside
// it, since one handoff per connector serves every call in a request.
const RECONCILE = "re-read the target of the write that failed to check whether it took effect before any fresh call";
const afterUnknownWrite = new WeakMap<AuthorizationHandoff, AuthorizationHandoff>();

function outcomeAware(build: (unknownWrite: boolean) => AuthorizationHandoff): AuthorizationHandoff {
  const handoff = build(false);
  afterUnknownWrite.set(handoff, build(true));
  return handoff;
}

/**
 * What to do with a handoff the error already carries. Passing it on is the
 * whole step: calling authorize_connector would only return the same thing.
 * After a write of unknown outcome the follow-up reconciles, never retries.
 */
function handoffAction(
  handoff: Pick<AuthorizationHandoff, "authorizationUrl" | "operatorUrl">,
  unknownWrite: boolean,
): NonNullable<CallErrorDetails["nextAction"]> {
  const then = unknownWrite
    ? "After they confirm, re-read the write's target before any fresh call."
    : "Retry after they confirm.";
  const url = handoff.authorizationUrl ?? handoff.operatorUrl;
  if (!url)
    return {
      action: "contact_operator",
      purpose: `Tell the user the operator must fix this connector, then stop. ${then}`,
    };
  return {
    url,
    purpose: `Give this link to the user, unchanged, ${handoff.authorizationUrl ? "" : "for the operator to open, "}then stop. ${then}`,
  };
}

const unknownWriteError = (error: { writeOutcome?: unknown; reconciliationRequired?: unknown }): boolean =>
  error.writeOutcome === "unknown" || error.reconciliationRequired === true;

export function carriedLinkAction(
  error: Record<string, unknown>,
): NonNullable<CallErrorDetails["nextAction"]> | undefined {
  const authorizationUrl = typeof error.authorizationUrl === "string" ? error.authorizationUrl : undefined;
  const operatorUrl = typeof error.operatorUrl === "string" ? error.operatorUrl : undefined;
  if (!authorizationUrl && !operatorUrl) return undefined;
  return handoffAction(
    { ...(authorizationUrl ? { authorizationUrl } : {}), ...(operatorUrl ? { operatorUrl } : {}) },
    unknownWriteError(error),
  );
}

/**
 * The fields for an auth error given only a connect link, where a capable host's
 * prompt could not carry it: the same direct step as a full handoff.
 */
export function connectLinkFields(error: Record<string, unknown>, connector: string, authorizationUrl: string) {
  return {
    ...(typeof error.message === "string" ? { message: handoffInHand(error.message, connector) } : {}),
    authorizationUrl,
    nextAction: handoffAction({ authorizationUrl }, unknownWriteError(error)),
  };
}

function oauthFollowUp(connectorId: string, unknownWrite: boolean, opts: HandoffOptions): string {
  const then = `Then ${unknownWrite ? RECONCILE : "retry the original call"}`;
  // Without programs, no connecta.search can confirm the catalog.
  const { program } = routePhrases(opts.routes);
  return program
    ? `${then}; connecta.search({ connector: ${JSON.stringify(connectorId)} }) inside ${program} confirms the catalog now loads.`
    : `${then}.`;
}

/** Shared with explicit authorization; errors never request a forced restart. */
export function authorizationHandoff(
  registry: RegistryView,
  baseUrl: string,
  requestScope: object,
  opts: HandoffOptions,
  args: { connector: string; force?: boolean },
): Promise<AuthorizationHandoff> {
  return runEdge(authorizationHandoffNative(registry, baseUrl, requestScope, opts, args));
}
const authorizationHandoffNative = /* @__PURE__ */ registerAuth(
  authorizationHandoff,
  function (
    registry: RegistryView,
    baseUrl: string,
    requestScope: object,
    opts: HandoffOptions,
    args: { connector: string; force?: boolean },
  ) {
    return authFlow<AuthorizationHandoff>(function* () {
      const connector = registry.getConnector(args.connector);
      if (!connector) {
        throw new Error(`Unknown connector "${boundedEchoText(args.connector)}"`);
      }
      if (!connector.startAuth) {
        if (!connector.credential) {
          return outcomeAware((unknownWrite) => ({
            connector: connector.id,
            recovery: "unavailable",
            message:
              `Connector "${connector.id}" declares neither downstream OAuth ` +
              "nor an operator-managed credential slot. Update the connector " +
              `or deployment configuration${unknownWrite ? `, then ${RECONCILE}` : " before retrying"}.`,
          }));
        }
        const ctx = registry.contextFor(connector.id, baseUrl, requestScope);
        if (!ctx.credential || !opts.credentialHandoffUrl) {
          return {
            connector: connector.id,
            recovery: "unavailable",
            message:
              "Credential recovery needs both a vault and the optional UI. Ask the operator to configure " +
              "vault and ui in deployment code, then " +
              `${routePhrases(opts.routes).authorizeAgain}.`,
          };
        }
        const fields = connector.credential.fields?.map((field) => ({
          name: field.name,
          guidance: field.description ?? field.label,
        })) ?? [
          {
            name: "value",
            guidance: connector.credential.description ?? connector.credential.label,
          },
        ];
        const operatorUrl = opts.credentialHandoffUrl;
        const label = connector.credential.label;
        return outcomeAware((unknownWrite) => ({
          connector: connector.id,
          recovery: "operator_config",
          credential: { label, fields },
          operatorUrl,
          instructions:
            "Have the appropriate person open operatorUrl and save the credential. Test it if the connection offers a test. " +
            `${unknownWrite ? `Then ${RECONCILE}` : "If the original error requires reconciliation or the write outcome is unknown, re-read the target before any fresh call. Otherwise, retry only a failed read or a write proven unapplied"}. No redeploy is needed. ` +
            (connector.authScope === "personal"
              ? "Credential mutation requires the signed-in principal who owns this connection."
              : "A signed-in maintainer must update a shared credential."),
        }));
      }
      if (opts.oauthConnectUnavailable || !opts.oauthConnectUrl)
        return {
          connector: connector.id,
          recovery: "unavailable",
          message:
            opts.oauthConnectUnavailable ??
            "OAuth connection requires an interactive provider and a credential vault with a handoff signing key.",
        };
      if (!opts.canManageAuth?.(connector.id))
        return {
          connector: connector.id,
          recovery: "unavailable",
          message: "Your identity is not permitted to manage authentication for this connection.",
        };
      const authorizationUrl = yield* upwardStep(
        authInvoke<string>(opts, "oauthConnectUrl", [connector.id, args.force]),
      );
      return outcomeAware((unknownWrite) => ({
        connector: connector.id,
        recovery: "oauth",
        status: "auth_required",
        authorizationUrl,
        instructions:
          "For the person opening this link: sign in as the user who requested this connection; Connecta verifies identity and permission before starting consent. For the agent: pass authorizationUrl on exactly as returned. " +
          oauthFollowUp(connector.id, unknownWrite, opts),
      }));
    });
  },
);

/** Explicit authorization can report presence; an error's recovery never does. */
export type AuthorizeConnectorResult = Omit<AuthorizationHandoff, "recovery"> & {
  recovery: AuthorizationHandoff["recovery"] | "ready";
};

export function authorizeConnector(
  ...args: Parameters<typeof authorizationHandoff>
): Promise<AuthorizeConnectorResult> {
  return runEdge(authorizeConnectorNative(...args));
}
const authorizeConnectorNative = /* @__PURE__ */ registerAuth(
  authorizeConnector,
  function (...args: Parameters<typeof authorizationHandoff>) {
    return authFlow<AuthorizeConnectorResult>(function* () {
      const [registry, baseUrl, requestScope, , input] = args;
      const handoff = yield* upwardStep(authCall<AuthorizationHandoff>(authorizationHandoff, [...args]));
      const connector = registry.getConnector(input.connector)!;
      if (connector.startAuth || !connector.credential) return handoff;
      const ctx = registry.contextFor(connector.id, baseUrl, requestScope);
      try {
        const values = yield* upwardStep(
          authCall<ConnectorCredentialValues | null | undefined>(ctx.credential?.getAll, [], ctx.credential),
        );
        const fields = connector.credential.fields?.map((field) => field.name) ?? ["value"];
        if (values && fields.every((field) => typeof values[field] === "string" && values[field]!.length > 0)) {
          // A later HTTP request cannot know whether a previous call rejected this
          // key. Keep its recovery fields and state the condition, without probing.
          return {
            ...handoff,
            recovery: "ready",
            message:
              "This connector's credential is configured. If a call to it just failed with an authentication or operator-configuration error, give this handoff to the operator; otherwise proceed with the call." +
              (handoff.message ? ` If recovery is needed: ${handoff.message}` : ""),
          };
        }
      } catch {
        // An unreadable or declaration-mismatched slot needs operator repair.
      }
      return handoff;
    });
  },
);

/** Retain the admitted route's factory when program utilities share its scope. */
export function bindAuthorizationHandoffs(scope: object, create: RequestHandoffs["create"]): void {
  const retained = requestOwner(scope).retained;
  retained.handoffs ??= { create, enabled: true, handoffs: new Map() };
}

export function enableAuthorizationHandoffs(scope: object, enabled: boolean): void {
  const request = requestOwner(scope).retained.handoffs;
  if (request) request.enabled = enabled;
}

/** One request-owned producer per connector bounds concurrent errors in a program. */
export function withAuthorizationHandoff<T extends CallErrorDetails>(scope: object, error: T): Promise<T> {
  return runEdge(withAuthorizationHandoffNative(scope, error));
}
export function withAuthorizationHandoffEffect<T extends CallErrorDetails>(scope: object, error: T): Effect.Effect<T> {
  return Effect.gen(function* () {
    const owner = requestOwner(scope);
    const request = owner.retained.handoffs;
    if (
      !owner.open ||
      !request ||
      !error.nextAction ||
      !("tool" in error.nextAction) ||
      error.nextAction.tool !== "authorize_connector" ||
      !request.enabled
    )
      return error;
    const connector = error.nextAction.arguments.connector;
    const handoff = yield* Effect.uninterruptibleMask(() =>
      Effect.gen(function* () {
        const existing = request.handoffs.get(connector);
        if (existing) return existing;
        const outcome = Deferred.makeUnsafe<AuthorizationHandoff, unknown>();
        const answer = Deferred.await(outcome);
        request.handoffs.set(connector, answer);
        const scheduler = yield* Scheduler.Scheduler;
        // Only canonical request ownership and the scheduler enter the producer.
        // A waiting call's budget, credentials and cancellation cannot own it.
        const services = Context.make(RequestScope, owner).pipe(Context.add(Scheduler.Scheduler, scheduler));
        yield* forkRequest(
          Effect.interruptible(
            Effect.raceFirst(
              authCall<AuthorizationHandoff>(request.create, [connector]),
              fromSignal(owner.controller.signal),
            ),
          ).pipe(
            Effect.setContext(services),
            Effect.onExit((exit) =>
              Effect.sync(() => {
                Deferred.doneUnsafe(outcome, exit);
              }),
            ),
          ),
          owner.scope,
        );
        return answer;
      }),
    );
    return yield* handoff.pipe(
      Effect.map((shared) => (owner.open ? attachHandoff(error, shared, connector) : error)),
      // A signing/configuration failure cannot replace the original failure.
      Effect.catch(() => Effect.succeed(error)),
    );
  });
}

function attachHandoff<T extends CallErrorDetails>(error: T, shared: AuthorizationHandoff, connector: string): T {
  const unknownWrite = unknownWriteError(error);
  const value = (unknownWrite && afterUnknownWrite.get(shared)) || shared;
  return {
    ...error,
    ...value,
    message: handoffInHand(error.message, connector),
    nextAction: handoffAction(value, unknownWrite),
    ...(value.message ? { instructions: value.message } : {}),
  };
}

export function withReconciliationEffect<T extends CallErrorDetails>(
  scope: object,
  error: T,
): Effect.Effect<T & { reconciliationRequired: true }> {
  const marked = { ...error, reconciliationRequired: true as const };
  const owner = requestOwner(scope);
  const attached = owner.open && error.nextAction && !("tool" in error.nextAction) && error.connector !== undefined;
  const shared = attached ? owner.retained.handoffs?.handoffs.get(error.connector!) : undefined;
  if (!shared) return Effect.succeed(marked);
  return shared.pipe(
    Effect.map((handoff) => attachHandoff(marked, handoff, error.connector!)),
    Effect.catch(() => Effect.succeed(marked)),
  );
}

const withAuthorizationHandoffNative = /* @__PURE__ */ registerAuth(
  withAuthorizationHandoff,
  withAuthorizationHandoffEffect,
);
