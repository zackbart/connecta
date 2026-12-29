import { Effect } from "effect";
import { configuredAppOrigins, returnToApp, returnUrl } from "../app-origin.js";
import { htmlSecurityHeaders } from "../html-security.js";
import { authorizationCredential } from "../inbound-credential.js";
import { closeConnectorScope } from "../connector-scope.js";
import { OAuthCallbackClaimedError, oauthStateDigest } from "../auth/downstream-oauth.js";
import { failureRecord, logFailure } from "../operator-record.js";
import { oauthFlowKeys } from "../storage/keys.js";
import type { ConnectorContext } from "../types.js";
import { escapeHtml, renderPage, resolveBranding, STATUS_ICONS } from "../branding.js";
import { attachCaller } from "../connector-caller.js";
import { accountRefusalOf, accountRestrictionOf, OAuthAccountUnverifiedError } from "../oauth-account.js";
import { oauthCallbackOutcome, providerErrorReason, type OAuthCallbackReason } from "../oauth-callback-outcome.js";
import {
  authorizeUiIdentity,
  withSessionCookies,
  mayManageConnector,
  loggableValue,
  type RouteContext,
} from "./shared.js";

const TONE_MARKS = {
  ok: { className: " ok", icon: STATUS_ICONS.ok, label: "Connected" },
  declined: { className: "", icon: STATUS_ICONS.declined, label: "Not connected" },
  problem: { className: " danger", icon: STATUS_ICONS.problem, label: "Not connected" },
} as const;

function html(
  reason: OAuthCallbackReason,
  opts: Pick<RouteContext["opts"], "config">,
  connector?: { id: string; title?: string | undefined },
  expected?: string,
): Response {
  const brand = resolveBranding(opts.config.ui?.branding);
  const outcome = oauthCallbackOutcome(reason, connector, brand.productName, expected);
  const mark = TONE_MARKS[outcome.tone];
  const uiMounted = Boolean(opts.config.ui);
  const home = uiMounted
    ? `<div class="status-actions"><a class="btn${outcome.tone === "ok" ? "" : " primary"}" href="/">Return to ${escapeHtml(brand.productName)}</a></div>`
    : "";
  const details = outcome.fixPrompt
    ? `<details class="status-details">
      <summary>Details for the operator</summary>
      <p>If this keeps happening, send this to whoever runs ${escapeHtml(brand.productName)}. It is for a coding agent and holds nothing from the provider.</p>
      <pre>${escapeHtml(outcome.fixPrompt)}</pre>
    </details>`
    : "";
  const body = `<main class="page shell" data-oauth-callback="${outcome.reason}">
  <section class="status-page">
    <div class="status-head">
      <span class="status-mark${mark.className}" aria-hidden="true">${mark.icon}</span>
      <p class="status-label${mark.className}">${mark.label}</p>
    </div>
    <h1>${escapeHtml(outcome.heading)}</h1>
    <p class="status-copy">${escapeHtml(outcome.message)}</p>
    ${home}
    ${details}
  </section>
</main>`;
  return new Response(
    renderPage(opts.config.ui?.branding, {
      title: `${outcome.heading} · ${brand.pageTitle}`,
      uiMounted,
      body,
    }),
    { status: outcome.status, headers: htmlSecurityHeaders({ "Content-Type": "text/html; charset=utf-8" }) },
  );
}

async function equalizeRefusalCost(context: ConnectorContext, state: string | null): Promise<void> {
  try {
    await context.storage.get(oauthFlowKeys.flow(await oauthStateDigest(state ?? "")));
  } catch {}
}

/**
 * The callback route as a step of the request's fiber, and the one step that
 * the request's signal does not interrupt.
 *
 * An authorization code is single-use. Once a browser has delivered one, the
 * handoff it consumes, the exchange, and the catalog invalidation after it are
 * one commitment: abandoned halfway, a connector could hold fresh tokens
 * behind a catalog still cached as unauthorized, or a consumed handoff with no
 * exchange behind it. A caller that hangs up mid-exchange loses only the page.
 */
export function routeOAuthCallback(context: RouteContext): Effect.Effect<Response | null> {
  if (!context.path.startsWith("/oauth/callback/")) return Effect.succeed(null);
  if (context.request.method !== "GET")
    return Effect.succeed(
      new Response(null, {
        status: 405,
        headers: { Allow: "GET" },
      }),
    );
  return Effect.uninterruptible(Effect.promise(() => finishOAuthCallback(context)));
}

const TOKEN_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "invalid_target",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
]);

function exchangeErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && TOKEN_ERROR_CODES.has(code) ? ` with OAuth error ${code}` : "";
}

function claimedByAnotherCallback(err: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current = err; current instanceof Error && !seen.has(current); current = current.cause) {
    if (current instanceof OAuthCallbackClaimedError) return true;
    seen.add(current);
  }
  return false;
}

async function finishOAuthCallback(context: RouteContext): Promise<Response> {
  const { path, url, baseUrl, opts } = context;
  const error = url.searchParams.get("error");
  const code = url.searchParams.get("code");
  const id = path.slice("/oauth/callback/".length);
  const state = url.searchParams.get("state");
  const callbackTarget = await opts.registry.oauthCallbackView(id, state);
  const callbackRegistry = callbackTarget?.registry;
  const connector = callbackRegistry?.getConnector(id);
  const connectorContext = callbackRegistry
    ? callbackRegistry.contextFor(id, baseUrl, {}, context.defer ? { defer: context.defer } : {})
    : opts.registry.contextFor(id, baseUrl, {}, context.defer ? { defer: context.defer } : {});
  const refused = () => html("invalid_callback", opts);
  const refusedBecause = (reason: string) => {
    opts.config.logger.warn(
      `[connecta] refused an OAuth callback for connector ${loggableValue(id)} with 400: ${reason}. ` +
        "No authorization code was exchanged.",
    );
    return refused();
  };
  if (!connector || !connector.finishAuth) {
    await equalizeRefusalCost(connectorContext, state);
    return refused();
  }
  let returnTo: string | undefined;
  const finish = (reason: OAuthCallbackReason, expected?: string) =>
    returnTo ? returnToApp(returnTo, id, reason) : html(reason, opts, connector, expected);
  try {
    const expectedPrincipalKey = callbackTarget?.principalKey;
    const browserIdentity = await authorizeUiIdentity(
      context.request,
      baseUrl,
      opts.config.auth,
      "OAuth callback",
      context.runtimeContext,
      opts.config.logger,
    );
    if (!browserIdentity.ok) {
      if (browserIdentity.response.status === 503) return browserIdentity.response;
      if (browserIdentity.response.status === 401 && authorizationCredential(context.request).kind !== "absent")
        return browserIdentity.response;
      if (browserIdentity.response.status === 307 && browserIdentity.response.headers.has("location"))
        return browserIdentity.response;
      return refused();
    }
    if (!expectedPrincipalKey) return refusedBecause("unknown state");
    if (browserIdentity.principalKey !== expectedPrincipalKey) return refusedBecause("another person started it");
    if (!mayManageConnector(opts, browserIdentity, connector))
      return refusedBecause("this person may not manage the connector");
    if (!connector.verifyState) {
      await equalizeRefusalCost(connectorContext, state);
      opts.config.logger.warn(
        `[connecta] refused an OAuth callback for connector ` +
          `${loggableValue(id)} with 400: it implements finishAuth but no ` +
          "verifyState, so connecta cannot establish that it started this flow. " +
          "No authorization code was exchanged. Implement verifyState before " +
          "trying again.",
      );
      return refused();
    }
    let stateMatches: boolean;
    try {
      stateMatches = await connector.verifyState(state, connectorContext);
    } catch (err) {
      logFailure(
        opts.config.logger,
        "OAuth callback verifyState threw; no authorization code was exchanged",
        failureRecord({ connector: id }, err),
      );
      return refused();
    }
    if (!stateMatches) {
      opts.config.logger.warn(
        `[connecta] refused an OAuth callback for connector ` +
          `${loggableValue(id)} with 400: ` +
          (state === null
            ? "the state parameter was missing"
            : "the state did not match the pending authorization flow") +
          ". No authorization code was exchanged. Re-run authorization from " +
          "connecta and try again.",
      );
      return refused();
    }
    if (["state", "iss", "code", "error"].some((name) => url.searchParams.getAll(name).length > 1))
      return refusedBecause("repeated OAuth parameter");
    let parametersMatch: boolean;
    try {
      parametersMatch =
        !connector.verifyCallbackParameters ||
        (await connector.verifyCallbackParameters(url.searchParams, connectorContext));
    } catch {
      parametersMatch = false;
    }
    if (!parametersMatch) return refusedBecause("configured parameter mismatch");
    const issuer = url.searchParams.get("iss");
    let issuerMatches: boolean;
    try {
      issuerMatches = connector.verifyCallbackIssuer
        ? await connector.verifyCallbackIssuer(issuer, connectorContext)
        : issuer === null;
    } catch {
      issuerMatches = false;
    }
    if (!issuerMatches) return refusedBecause(issuer === null ? "missing iss" : "iss mismatch");
    if (error === null && !code) return refused();
    if (error !== null && !connector.consumeAuthError) return refused();
    {
      try {
        const appOrigins = configuredAppOrigins(opts.config.auth);
        if (state !== null && appOrigins.length > 0)
          returnTo = returnUrl(await opts.registry.oauthReturnTo(id, state, expectedPrincipalKey), appOrigins);
        if (!(await opts.registry.consumeOAuthHandoff(id, state, expectedPrincipalKey)))
          return refusedBecause("handoff missing, expired or used");
      } catch (err) {
        logFailure(
          opts.config.logger,
          "OAuth callback handoff could not be consumed; no authorization code was exchanged",
          failureRecord({ connector: id }, err),
        );
        return finish("handoff_failed");
      }
    }
    if (error !== null) {
      try {
        await connector.consumeAuthError!(connectorContext);
      } catch (err) {
        if (claimedByAnotherCallback(err)) return refused();
        logFailure(
          opts.config.logger,
          "OAuth error callback consent could not be consumed; no authorization code was exchanged",
          failureRecord({ connector: id }, err),
        );
        return withSessionCookies(finish("handoff_failed"), browserIdentity.sessionCookies);
      }
      return withSessionCookies(
        returnTo ? finish(providerErrorReason(error)) : html(providerErrorReason(error), opts),
        browserIdentity.sessionCookies,
      );
    }
    if (accountRestrictionOf(connector))
      attachCaller(connectorContext, { identity: browserIdentity.identity, authenticated: true });
    try {
      await connector.finishAuth(code!, connectorContext, url.searchParams);
      await callbackRegistry!.invalidateStored(id);
      return withSessionCookies(finish("connected"), browserIdentity.sessionCookies);
    } catch (err) {
      if (claimedByAnotherCallback(err)) {
        opts.config.logger.warn(
          `[connecta] refused an OAuth callback for connector ` +
            `${loggableValue(id)} with 400: another callback had already ` +
            "claimed its state. No authorization code was exchanged.",
        );
        return refused();
      }
      const refusal = accountRefusalOf(err);
      if (refusal) {
        const expected = refusal instanceof OAuthAccountUnverifiedError ? undefined : refusal.expected;
        const reason =
          refusal instanceof OAuthAccountUnverifiedError
            ? "account_unverified"
            : expected === undefined
              ? "account_not_listed"
              : "account_not_allowed";
        opts.config.logger.warn(
          `[connecta] refused an OAuth callback for connector ${loggableValue(id)}: ${reason}. Nothing was stored.`,
        );
        return withSessionCookies(finish(reason, expected), browserIdentity.sessionCookies);
      }
      opts.config.logger.warn(
        `[connecta] OAuth callback for connector ${loggableValue(id)} failed ` +
          `with 500: the authorization code exchange failed${exchangeErrorCode(err)}. ` +
          "Check the connector's client configuration and re-run authorization.",
      );
      return withSessionCookies(finish("exchange_failed"), browserIdentity.sessionCookies);
    }
  } finally {
    await closeConnectorScope(connector, connectorContext, context.defer);
  }
}
