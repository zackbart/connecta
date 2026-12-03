import { declaresRouteDescriptions, routePhrases } from "../agent-routes.js";
import { wrapViewCredentials } from "../runtime/call.js";
import { storedAuthObservation, withStoredAuth } from "../auth/stored-observation.js";
import { Effect, Exit } from "effect";
import { registerConnectorVocabulary } from "../operation-vocabulary.js";
import { causeError, runEdge } from "../runtime/run.js";
import { credentialProbe } from "../runtime/credential-probe.js";
import { ContinuationBinding, serviceFor, setViewService, settleOnClose, duringViewEffect } from "../runtime/call.js";
import { registerCallEntry, toolEntry, type NativeCall } from "../runtime/call-entry.js";
import { ConnectorCallError, networkErrorCode, unavailableCallError, WithheldTextError } from "../errors.js";
import { attachFailureFacts, carryFailureFacts, errorLabel } from "../operator-record.js";
import { compileValidator, normalizeToolInput, validateCatalogToolInput } from "../validate.js";
import { array, assertKnownOptions, instance, keys, optionsOf, strings } from "../config-schema.js";
import { describedEndpoint, describedOrigin, describedTools } from "../described.js";
import { READ_ONLY, ACCOUNT, MEMBERS, CALL_ADMISSION, CREDENTIAL, USAGE_GUIDE } from "./option-shapes.js";
import { assertStaticToolNames } from "../tool-name.js";
import { registerInvocationAuth } from "../invocation-auth.js";
import {
  CALLER_HEADERS,
  exactHttpsOrigin,
  validCallerHeader,
  validForwardableKind,
  verifiedForwardedCredential,
} from "../forwarded-credential.js";
import { REDIRECT_STATUSES } from "../http-policy.js";
import { redactCatalog, redactSentSecrets, sentSecretsFetch, sentSecretsFor } from "../sent-secrets.js";
import { callClassification } from "../call-classification.js";
import { classifyTool } from "../tool-safety.js";
import {
  closeProviderCall,
  enterProviderBoundary,
  inLogicalCall,
  knownProviderFailure,
  nestedProviderRequests,
  providerBoundary,
  providerCallContext,
  providerFetch,
  providerRequests,
  tracksRequests,
} from "../provider-call.js";
import { providerCallFailure, providerCallResult } from "../write-outcome.js";
import { deriveContext } from "../derived-context.js";
import type { AccountRestriction, ApiOAuthAccountCheck } from "../oauth-account.js";
import type {
  Connector,
  ConnectorAccount,
  ConnectorAuthDescription,
  ConnectorCallAdmissionPolicy,
  ConnectorCredentialConfig,
  ConnectorCredentialValues,
  ConnectorContext,
  ConnectorStatus,
  ConnectorUsageGuide,
  CredentialTestResult,
  JsonSchema,
  ToolAnnotations,
  ToolDef,
} from "../types.js";

export function defined<T extends object>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

export interface ApiTool {
  name: string;
  /**
   * Required, non-empty. Discovery has nothing else to go on: a nameless
   * capability costs the agent a guess, and a guess costs a wrong call.
   */
  description: string;
  /**
   * A plain JSON Schema object describing the tool input. Optional, but what
   * you supply must be a schema the validator can compile — `api()` refuses to
   * construct otherwise.
   */
  inputSchema?: JsonSchema;
  /** A plain JSON Schema object describing the tool's structured output. */
  outputSchema?: JsonSchema;
  /**
   * Standard MCP-style behavior hints, with an explicit `readOnlyHint`
   * required: `true` declares a read and admits the tool to call_tool and
   * execute_code, `false` declares work that must cross
   * `call_destructive_tool` where a host can ask a human. Connecta never
   * infers the classification from a name, a description, a schema, or the
   * other annotations.
   */
  annotations: ToolAnnotations & { readOnlyHint: boolean };
  handler: (args: any, ctx: ApiHandlerContext) => Promise<unknown> | unknown;
}

/** How a pre-registered client authenticates at the token endpoint. */
export type ApiOAuthClientAuthentication = "client_secret_basic" | "client_secret_post" | "none";

/**
 * Downstream OAuth 2.0 authorization code grant for a hand-written API whose
 * provider issues clients by hand and publishes no discovery metadata. Every
 * endpoint is declared here; nothing is learned from the network.
 */
export interface ApiOAuthConfig {
  /** Where the operator's browser is sent for consent. Absolute https URL. */
  authorizationEndpoint: string;
  /** Where codes are exchanged and refresh tokens redeemed. Absolute https URL. */
  tokenEndpoint: string;
  /**
   * The authorization server's RFC 9207 issuer identifier, such as
   * `"https://accounts.google.com"`, for a provider that sends `iss` on its
   * authorization responses. Absolute https URL, without query or fragment,
   * compared byte for byte. Set, every callback must carry exactly this `iss`
   * and one without `iss` is refused, as RFC 9207 requires of a server known
   * to send it. Unset, no `iss` is required and one present must equal
   * `tokenEndpoint`. Either way the
   * grant stays bound to `tokenEndpoint`.
   */
  issuer?: string;
  /** Trusted RFC 7009 endpoint; disconnect removes the local grant then attempts revocation once. */
  revocationEndpoint?: string;
  /** Revocation body encoding, default form. JSON omits the RFC 7009 token_type_hint. */
  revocationRequestFormat?: "form" | "json";
  /** The client id the provider issued for this deployment. */
  clientId: string;
  /**
   * The client secret, from deployment configuration (an environment variable
   * or Worker secret), never a literal in source. Omit for a public client.
   * It is never written to storage.
   */
  clientSecret?: string;
  /**
   * Token-endpoint client authentication. Defaults to `client_secret_basic`
   * with a secret and `none` without one.
   */
  tokenEndpointAuthMethod?: ApiOAuthClientAuthentication;
  /** Space-separated scopes requested at consent. */
  scope?: string;
  /** PKCE with S256 (default true). Disable only for a server that rejects it. */
  pkce?: boolean;
  /**
   * Extra authorization-request parameters, such as a provider's
   * `access_type`. The grant's own parameters cannot be overridden. Google's
   * authorization server also gets `access_type=offline` and `prompt=consent`
   * unless set here.
   */
  authorizationParams?: Record<string, string>;
  /**
   * Fixed provider callback parameters, such as a configured company id.
   * After pending-state verification, each must occur exactly once with this
   * exact value, before issuer validation or code exchange. OAuth response
   * fields (code, state, iss, error, error_description, error_uri) are reserved.
   * Names must be nonempty ASCII letters, digits, dots, underscores or hyphens;
   * values must be nonempty strings. Values are never described or returned.
   */
  expectedCallbackParameters?: Readonly<Record<string, string>>;
  /**
   * Headers added to every token-endpoint request — the code exchange and
   * each refresh — for a provider whose token endpoint demands its own
   * framing, such as Church Community Builder's
   * `Accept: application/vnd.ccbchurch.v2+json`. They replace the grant's
   * defaults of the same name; `Authorization`, `Content-Type`,
   * `Content-Length`, `Cookie`, and `Host` stay the grant's.
   */
  tokenRequestHeaders?: Record<string, string>;
  /**
   * The exact origins `ctx.oauth.fetch` sends the access token to, such as
   * `"https://api.ccbchurch.com"`. A request anywhere else is refused before
   * it is sent, so an untrusted URL in a response cannot carry the token off.
   */
  apiOrigins: readonly string[];
  /**
   * Restrict which downstream account a consent may bind: `identify` learns
   * the signed-in account from a verified source, and `allow` lists the
   * accounts allowed (for a personal connector, per person). Checked in the
   * OAuth callback, after the code exchange and before the grant is stored; a
   * refused account stores nothing, revokes nothing, and its page names the
   * account(s) expected, never the one used. The verified address is kept
   * with the grant as its label (`ConnectorStatus.account`).
   */
  account?: ApiOAuthAccountCheck;
}

/** A handler's use of its connector's OAuth grant, never the grant itself. */
export interface ApiOAuthAccess {
  /**
   * `fetch` with the calling owner's access token as `Authorization: Bearer`.
   * Only to `apiOrigins`; redirects are returned unfollowed. A 401 earns one
   * coordinated refresh. Only a positively read-classified GET/HEAD without
   * method-override headers is sent once more; a write's never is, and the call fails with `connector_call_failed`
   * whose outcome is unknown, so the agent checks the target before
   * repeating it. A second 401, a refused refresh, or no grant at all throws
   * `auth_required`, and an authorization-server outage throws a retryable
   * `unavailable`.
   */
  fetch(input: string | URL, init?: RequestInit): Promise<Response>;
}

/** The context an `api()` handler receives. */
export interface ApiHandlerContext extends ConnectorContext {
  /** Fetch with final outgoing credential headers and query values registered. */
  fetch: typeof fetch;
  /**
   * Present exactly when the connector declares `forwardCaller`. Sends one
   * request with the admitted person's credential in the configured header,
   * through `forwardCaller.fetch` or only to `forwardCaller.trustedOrigin`,
   * and never follows a redirect: a 301, 302, 303, 307 or 308 answer fails
   * the call, while a 304 is returned like any other answer. A caller without
   * a proven credential of that kind, such as an agent, is refused with
   * `auth_required` before anything is sent. The token is registered as the
   * request's sent secret. A handler's context never carries
   * `forwardedCredential`, even when a connector that has one calls this
   * connector's `callTool` with its own context.
   */
  callerFetch?: typeof fetch;
  /** Present exactly when the connector declares `oauth`. */
  oauth?: ApiOAuthAccess;
}

/** Where an `api()` connector sends the admitted person's credential; see `ApiOptions.forwardCaller`. */
export interface ApiForwardCaller {
  /** The inbound credential kind to forward, such as `"cloudflare-access"`. */
  kind: string;
  /**
   * Where the credential rides: `"cf-access-jwt-assertion"` sends it verbatim
   * in `Cf-Access-Jwt-Assertion`; `"authorization"` sends `Bearer <token>`.
   * The handler's own value for that header is replaced.
   */
  header: "cf-access-jwt-assertion" | "authorization";
  /**
   * Sends every `callerFetch` request, such as a Workers service binding's
   * `(request) => env.NOTES.fetch(request)`. Required without `trustedOrigin`.
   */
  fetch?: (request: Request) => Promise<Response>;
  /**
   * The only HTTPS origin `callerFetch` sends to, exactly an origin such as
   * `"https://notes.example.com"`. Required without `fetch`; with it, also
   * confines that fetch's requests.
   */
  trustedOrigin?: string;
}

export interface ApiOptions {
  /** Human-readable display name; the connector id remains the address prefix. */
  title?: string;
  description?: string;
  /** Downstream auth ownership. Defaults to one shared deployment grant. */
  authScope?: "shared" | "personal";
  /**
   * Max inline result size (bytes) for this connector's tools before
   * call_tool truncates and stashes the full text for connecta.result
   * paging. Overrides the deployment's `calls.maxResultBytes`; omit to inherit
   * it. Must be a whole number of bytes >= 1; anything else refuses to
   * construct.
   */
  maxResultBytes?: number;
  /** Serve only read-classified tools on every endpoint. Defaults to false. */
  readOnly?: boolean;
  /** The account of a product this connector reaches, for display; see `Connector.account`. */
  account?: ConnectorAccount;
  /** Who may see this connector; see `Connector.members`. Omit for everyone its endpoints admit. */
  members?: NonNullable<Connector["members"]>;
  /** Optional per-runtime downstream call-admission policy. */
  callAdmission?: ConnectorCallAdmissionPolicy;
  /**
   * Optional agent-facing usage guide served by `skills` as
   * `connector:<id>`. A string is markdown; the structured form adds bounded
   * discovery metadata. See `Connector.usageGuide`.
   */
  usageGuide?: string | ConnectorUsageGuide;
  /**
   * Give handlers `ctx.callerFetch`, which sends the admitted person's own
   * inbound credential of this kind to one destination the deployment
   * controls. Handlers never see the token. Agents never carry one.
   */
  forwardCaller?: ApiForwardCaller;
  /** Optional operator-managed credential exposed through ctx.credential and the connection in the operator UI. */
  credential?: ConnectorCredentialConfig;
  /**
   * Optional downstream OAuth, exposed to handlers as `ctx.oauth` and managed
   * like a `remoteMcp()` grant: Connect in the operator UI, or
   * `authorize_connector`. Exclusive with `credential` — one connector, one
   * way to authenticate, so `auth_required` has one recovery.
   */
  oauth?: ApiOAuthConfig;
  /** Optional validation behind the connection's Test action in the operator UI. */
  testCredential?: (value: string, ctx: ConnectorContext) => Promise<CredentialTestResult>;
  /** Optional validation for named multi-field credentials. */
  testCredentials?: (values: ConnectorCredentialValues, ctx: ConnectorContext) => Promise<CredentialTestResult>;
  /**
   * Validate call arguments against each tool's `inputSchema` before invoking
   * the handler (default true). Mismatches fail with a non-retryable
   * `invalid_args` ConnectorCallError instead of reaching the handler. Set
   * false to restore the pre-validation pass-through for deployments relying
   * on loose coercion.
   */
  validateArgs?: boolean;
  tools: ApiTool[];
}

/**
 * Three things a hand-written surface is refused for at construction rather
 * than in production: no description (discovery has nothing to route on
 * and a guess costs a call), no explicit `readOnlyHint` (connecta never infers
 * the safety class, so an unclassified tool is a deployment bug), and an
 * `inputSchema` the validator cannot compile (declaring one is optional;
 * declaring an unenforceable one is not). None of this reaches a proxied
 * catalog — the contract binds the surfaces we write, not the ones we relay.
 */
function checkToolContract(id: string, tool: ApiTool): void {
  const address = `${id}.${tool.name}`;
  if (typeof tool.description !== "string" || tool.description.trim() === "") {
    throw new Error(
      `api() tool "${address}" needs a non-empty description — it is what an ` +
        "agent reads to choose the tool (convention: imperative one-liner, " +
        'e.g. "Send an email via Resend").',
    );
  }
  if (typeof tool.annotations?.readOnlyHint !== "boolean") {
    throw new Error(
      `api() tool "${address}" needs an explicit annotations.readOnlyHint: ` +
        "true for a read, false for work that must cross " +
        "call_destructive_tool. Connecta never infers the classification " +
        "from a tool name, description, schema, or other annotations.",
    );
  }
  if (typeof tool.handler !== "function") {
    throw new Error(`api() tool "${address}" needs a handler function.`);
  }
  if (tool.inputSchema) compileValidator(tool.inputSchema, { address });
}

/** The closed options api() accepts; see `assertKnownOptions`. */
export const API_OPTIONS = optionsOf<ApiOptions>()({
  ...keys("title", "description", "authScope", "maxResultBytes", "testCredential", "testCredentials", "validateArgs"),
  readOnly: READ_ONLY,
  account: ACCOUNT,
  members: MEMBERS,
  callAdmission: CALL_ADMISSION,
  usageGuide: USAGE_GUIDE,
  forwardCaller: optionsOf<ApiForwardCaller>()(keys("kind", "header", "fetch", "trustedOrigin")),
  credential: CREDENTIAL,
  oauth: optionsOf<ApiOAuthConfig>()({
    ...keys(
      "authorizationEndpoint",
      "tokenEndpoint",
      "issuer",
      "clientId",
      "clientSecret",
      "tokenEndpointAuthMethod",
      "scope",
      "pkce",
      "apiOrigins",
      "revocationEndpoint",
      "revocationRequestFormat",
    ),
    authorizationParams: strings(),
    expectedCallbackParameters: strings(),
    tokenRequestHeaders: strings(),
    account: optionsOf<ApiOAuthAccountCheck>()(keys("identify", "allow")),
  }),
  // A tool's annotations stay open: MCP lets a tool carry hints Connecta
  // does not interpret, and its schemas are JSON Schema, not options. A tool
  // carries its handler, so it is checked in place and kept, never copied.
  tools: array(
    instance(
      optionsOf<ApiTool>()(keys("name", "description", "inputSchema", "outputSchema", "annotations", "handler")),
    ),
  ),
});

/**
 * How an `api()` connector authenticates, as names and public endpoints. The
 * client id and secret, extra parameter values, and token-request header
 * values never leave the options.
 */
function describedApiAuth(opts: ApiOptions): ConnectorAuthDescription {
  const oauth = opts.oauth;
  if (!oauth) return { mode: opts.credential ? "credential" : "none" };
  const confidential = typeof oauth.clientSecret === "string" && oauth.clientSecret !== "";
  const authorizationEndpoint = describedEndpoint(oauth.authorizationEndpoint);
  const tokenEndpoint = describedEndpoint(oauth.tokenEndpoint);
  const apiOrigins = Array.isArray(oauth.apiOrigins)
    ? oauth.apiOrigins.flatMap((origin) => describedOrigin(origin) ?? [])
    : [];
  return {
    mode: "oauth",
    ...(authorizationEndpoint ? { authorizationEndpoint } : {}),
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
    apiOrigins,
    tokenEndpointAuthMethod: oauth.tokenEndpointAuthMethod ?? (confidential ? "client_secret_basic" : "none"),
    confidentialClient: confidential,
    pkce: oauth.pkce ?? true,
    ...(oauth.scope !== undefined ? { scope: oauth.scope } : {}),
    ...(oauth.authorizationParams ? { authorizationParamNames: Object.keys(oauth.authorizationParams) } : {}),
    ...(oauth.tokenRequestHeaders ? { tokenRequestHeaderNames: Object.keys(oauth.tokenRequestHeaders) } : {}),
  };
}

/**
 * The OAuth half of an `api()` connector: the hooks the callback route,
 * operator UI, and `authorize_connector` key on, and the handler accessor.
 * Supplied by `api()` from `src/auth/static-oauth.ts`; defined here so this
 * module never imports the grant machinery.
 */
export interface ApiOAuthHooks {
  /** The checked `oauth.account`, when the connector restricts accounts. */
  readonly account?: AccountRestriction;
  status(ctx: ConnectorContext): Promise<ConnectorStatus>;
  /**
   * `status` for a call about to enter a handler, which also renews a token
   * within a minute of its stored expiry. A failed renewal rejects.
   */
  prepareCall(ctx: ConnectorContext): Promise<ConnectorStatus>;
  startAuth(ctx: ConnectorContext, opts?: { force?: boolean }): Promise<ConnectorStatus>;
  disconnectAuth(ctx: ConnectorContext): Promise<void>;
  verifyState(state: string | null, ctx: ConnectorContext): Promise<boolean>;
  verifyCallbackParameters(params: URLSearchParams, ctx: ConnectorContext): Promise<boolean>;
  verifyCallbackIssuer(issuer: string | null, ctx: ConnectorContext): Promise<boolean>;
  consumeAuthError(ctx: ConnectorContext): Promise<void>;
  /** Requires callbackParams with a nonempty state, including without PKCE. */
  finishAuth(code: string, ctx: ConnectorContext, callbackParams: URLSearchParams): Promise<void>;
  /** The handler-facing accessor for one call's context; a write's request is never resent. */
  access(ctx: ConnectorContext, call: { write: boolean }): ApiOAuthAccess;
}

function callerForwardingFor(id: string, config: ApiForwardCaller): Readonly<ApiForwardCaller> {
  const path = `api(${JSON.stringify(id)}).forwardCaller`;
  if (!validForwardableKind(config.kind))
    throw new Error(`${path}.kind must name an inbound credential kind, such as "cloudflare-access".`);
  if (!validCallerHeader(config.header))
    throw new Error(`${path}.header must be "cf-access-jwt-assertion" or "authorization".`);
  if (config.fetch !== undefined && typeof config.fetch !== "function")
    throw new Error(`${path}.fetch must be a function.`);
  const trustedOrigin = config.trustedOrigin === undefined ? undefined : exactHttpsOrigin(config.trustedOrigin);
  if (config.trustedOrigin !== undefined && trustedOrigin === undefined)
    throw new Error(`${path}.trustedOrigin must be exactly an HTTPS origin, such as "https://notes.example.com".`);
  if (config.fetch === undefined && trustedOrigin === undefined)
    throw new Error(
      `${path} needs fetch (a service binding) or trustedOrigin naming an HTTPS origin before it forwards people's credentials.`,
    );
  return Object.freeze({ ...config, ...(trustedOrigin !== undefined ? { trustedOrigin } : {}) });
}

function callerFetch(
  id: string,
  config: Readonly<ApiForwardCaller>,
  ctx: ConnectorContext,
  callCtx: ConnectorContext,
  title: string,
): typeof fetch {
  const { kind, header, fetch: configured, trustedOrigin } = config;
  const framing = CALLER_HEADERS[header];
  const send: typeof fetch = configured
    ? (input, init) => configured(new Request(input, init))
    : (input, init) => fetch(input, init);
  const dispatch = providerFetch(callCtx, title, false, sentSecretsFetch(ctx, send));
  return async (input, init) => {
    const credential = await verifiedForwardedCredential(ctx, kind);
    if (!credential)
      throw new ConnectorCallError(
        "auth_required",
        `Connector "${id}" forwards the caller's ${kind} credential, and this request carries none.`,
      );
    const request = new Request(input, init);
    const origin = new URL(request.url).origin;
    if (trustedOrigin !== undefined && origin !== trustedOrigin)
      throw new ConnectorCallError(
        "connector_call_failed",
        `Connector "${id}" sends the caller's credential only to ${trustedOrigin}, not ${origin}.`,
        { retryable: false },
      );
    sentSecretsFor(ctx).secret(credential.token);
    const headers = new Headers(request.headers);
    headers.set(framing.header, framing.scheme ? `${framing.scheme} ${credential.token}` : credential.token);
    const response = await dispatch(new Request(request, { headers, redirect: "manual" }));
    if (REDIRECT_STATUSES.has(response.status)) {
      void response.body?.cancel().catch(() => {});
      throw new ConnectorCallError(
        "connector_call_failed",
        `Connector "${id}" refused a redirect while forwarding the caller's credential.`,
        { retryable: false },
      );
    }
    return response;
  };
}

/**
 * A static connector; every tool passes {@link checkToolContract} first.
 *
 * The builder behind `api()`, without the downstream OAuth machinery: credential-free
 * providers import this without paying for a grant they cannot declare.
 */
export function apiConnector(id: string, opts: ApiOptions, oauth?: ApiOAuthHooks): Connector {
  opts = assertKnownOptions(opts, `api(${JSON.stringify(id)})`, API_OPTIONS);
  if (opts.readOnly !== undefined) READ_ONLY.parse(opts.readOnly, `Connector(${JSON.stringify(id)}).readOnly`);
  if (opts.account !== undefined) ACCOUNT.parse(opts.account, `api(${JSON.stringify(id)}).account`);
  if (opts.members !== undefined) MEMBERS.parse(opts.members, `api(${JSON.stringify(id)}).members`);
  if (opts.callAdmission !== undefined)
    CALL_ADMISSION.parse(opts.callAdmission, `api(${JSON.stringify(id)}).callAdmission`);
  assertStaticToolNames(opts.tools, `api(${JSON.stringify(id)}).tools`);
  const forwardCaller = opts.forwardCaller === undefined ? undefined : callerForwardingFor(id, opts.forwardCaller);
  if (opts.oauth !== undefined && oauth === undefined) {
    throw new Error(`api() connector "${id}" declares oauth but was built without its grant; construct it with api().`);
  }
  const names = new Set<string>();
  for (const tool of opts.tools) {
    if (names.has(tool.name)) {
      throw new Error(
        `api() tool "${id}.${tool.name}" is declared more than once; discovery and dispatch must use one definition.`,
      );
    }
    names.add(tool.name);
    checkToolContract(id, tool);
  }
  const defs: ToolDef[] = opts.tools.map((t) => ({
    name: t.name,
    description: t.description,
    ...defined({
      inputSchema: t.inputSchema,
      outputSchema: t.outputSchema,
    }),
    annotations: t.annotations,
  }));
  const byName = new Map(opts.tools.map((t) => [t.name, t]));
  const validateArgs = opts.validateArgs ?? true;
  const auth = describedApiAuth(opts);
  const connector: Connector = {
    id,
    ...defined({ title: opts.title }),
    kind: "api",
    describe: () => ({ source: { kind: "api" }, auth, tools: describedTools(defs) }),
    ...defined({
      description: opts.description,
      authScope: opts.authScope,
      readOnly: opts.readOnly,
      account: opts.account === undefined ? undefined : Object.freeze({ ...opts.account }),
      members: opts.members === undefined ? undefined : Object.freeze([...opts.members]),
      maxResultBytes: opts.maxResultBytes,
      callAdmission: opts.callAdmission,
      usageGuide: opts.usageGuide,
      credential: opts.credential,
      testCredential: opts.testCredential
        ? (value: string, ctx: ConnectorContext) =>
            credentialProbe(ctx, { value }, (view) => settleOnClose(view, () => opts.testCredential!(value, view)))
        : undefined,
      testCredentials: opts.testCredentials
        ? (values: ConnectorCredentialValues, ctx: ConnectorContext) =>
            credentialProbe(ctx, values, (view) => settleOnClose(view, () => opts.testCredentials!(values, view)))
        : undefined,
    }),
    ...(oauth
      ? {
          status: (ctx: ConnectorContext) => settleOnClose(ctx, () => oauth.status(ctx)),
          startAuth: (ctx: ConnectorContext, options?: { force?: boolean }) =>
            settleOnClose(ctx, () => oauth.startAuth(ctx, options)),
          disconnectAuth: (ctx: ConnectorContext) => settleOnClose(ctx, () => oauth.disconnectAuth(ctx)),
          // Callback work belongs to its request, including the route's
          // uninterruptible exchange, rather than any resource call.
          verifyState: (state: string | null, ctx: ConnectorContext) =>
            settleOnClose(ctx, () => oauth.verifyState(state, ctx), true),
          verifyCallbackParameters: (params: URLSearchParams, ctx: ConnectorContext) =>
            settleOnClose(ctx, () => oauth.verifyCallbackParameters(params, ctx), true),
          verifyCallbackIssuer: (issuer: string | null, ctx: ConnectorContext) =>
            settleOnClose(ctx, () => oauth.verifyCallbackIssuer(issuer, ctx), true),
          consumeAuthError: (ctx: ConnectorContext) => settleOnClose(ctx, () => oauth.consumeAuthError(ctx), true),
          finishAuth: (code: string, ctx: ConnectorContext, callbackParams: URLSearchParams) =>
            settleOnClose(ctx, () => oauth.finishAuth(code, ctx, callbackParams), true),
        }
      : {}),
    staticTools: defs,
    async listTools(ctx) {
      return settleOnClose(ctx, async () => redactCatalog(ctx, defs));
    },
    callTool: (name, args, ctx, options) => runEdge(core(name, args, ctx, options)),
  };
  const core: NativeCall = (name, args, ctx) =>
    Effect.gen(function* () {
      wrapViewCredentials(ctx);
      enterProviderBoundary(ctx, connector);
      const tool = byName.get(name);
      // Refusals before the handler runs are known failures: nothing was sent.
      if (!tool) {
        throw knownProviderFailure(new Error(`Unknown tool "${name}" on connector "${id}"`));
      }
      // `await` (not a bare promise return) so a handler that throws before
      // its first await never sits handler-less for the thenable-adoption
      // microtask — workerd and vitest both report that gap as an unhandled
      // rejection even though the caller catches the failure.
      // Derived, never mutated: the registry's context stays as it was, and
      // the call state beside it (caller, admission permit, recovery facts,
      // sent secrets) resolves through the handler's copy. The grant sends a
      // write once: the registry's classification of this call decides, else
      // the rule the registry would apply to the tool (INV-1).
      const write = (callClassification(ctx) ?? classifyTool(tool)) === "write";
      const callCtx = providerCallContext(ctx, providerRequests(ctx) ? classifyTool(tool) : write ? "write" : "read");
      const handlerCtx = deriveContext<ApiHandlerContext>(callCtx, {
        fetch: providerFetch(callCtx, opts.title ?? id, false, sentSecretsFetch(ctx)),
        ...(oauth ? { oauth: oauth.access(callCtx, { write }) } : {}),
        ...(forwardCaller ? { callerFetch: callerFetch(id, forwardCaller, ctx, callCtx, opts.title ?? id) } : {}),
      });
      delete handlerCtx.forwardedCredential;
      setViewService(handlerCtx, ContinuationBinding, {
        connection: serviceFor(ctx, ContinuationBinding)?.connection || id,
        principal: serviceFor(ctx, ContinuationBinding)?.principal ?? null,
      });
      let handlerStarted = false;
      const handled = yield* Effect.exit(
        Effect.gen(function* () {
          const input = normalizeToolInput(args ?? {});
          if (validateArgs && tool.inputSchema) {
            const invalid = validateCatalogToolInput(
              tool.inputSchema,
              input,
              {
                address: `${id}.${name}`,
                logger: ctx.logger,
                // Always: the schema compiled at construction, so anything that
                // fails here is a schema that cannot be enforced, and a surface we
                // wrote ourselves does not get to admit unvalidated input quietly.
                failClosed: true,
              },
              { connector: id, tool },
            );
            if (invalid) throw knownProviderFailure(invalid);
          }
          handlerStarted = true;
          // The opaque handler may await a helper, swallow its rejection, or
          // wait elsewhere. Its boundary remains call-owned; auxiliary helpers
          // retain their separate request ownership. Ledger settlement below
          // must see the close reason before this call's Promise rejects.
          const native = toolEntry(tool);
          return yield* native
            ? duringViewEffect(callCtx, () => native(input, handlerCtx))
            : Effect.tryPromise({
                // Custom handlers retain their Promise revocation bridge and
                // synchronous entry, including their helpers' fact ordering.
                try: () => settleOnClose(callCtx, () => Promise.resolve(tool.handler(input, handlerCtx))),
                catch: (error) => error,
              });
        }),
      );
      if (Exit.isFailure(handled)) {
        const error = causeError(handled.cause, callCtx.signal);
        // Settled before anything is decided or reported: a request that has
        // not left by now (a sibling awaiting its credential) never will.
        closeProviderCall(callCtx);
        if (!handlerStarted) {
          throw knownProviderFailure(
            error instanceof ConnectorCallError
              ? error
              : new ConnectorCallError(
                  "invalid_args",
                  `Cannot validate arguments for "${id}.${name}": its inputSchema could not be evaluated`,
                ),
          );
        }
        // A handler owns its destinations. ctx.baseUrl is Connecta's inbound
        // URL, so it must never masquerade as the failed downstream host.
        const settle = (failure: unknown) =>
          redactSentSecrets(
            ctx,
            providerCallFailure(handlerCtx, { title: opts.title ?? id }, failure, {
              dispatched: true,
              fallback: write ? "write" : "read",
              finalize: true,
              // Only a declared provider's ledger can see every request.
              untracked: !tracksRequests(connector),
            }),
          );
        // The request's own abort reason, by identity, is the caller's. The
        // invocation reports it for its logical call; any other write's is
        // settled like any other failure: it may have left.
        if (ctx.signal?.aborted === true && error === ctx.signal.reason) {
          if (!write || inLogicalCall(ctx)) throw error;
          throw settle(error);
        }
        if (error instanceof ConnectorCallError) throw settle(error);
        if (!networkErrorCode(error)) {
          // Anything else is a runtime's, parser's, or stream's account of
          // what the handler read (a JSON parser quotes the reply it choked
          // on; a body stream rejects with whatever the runtime says), so it
          // is told in connecta's words, classified as the original would
          // have been, and rebuilt without its cause or nested errors. A
          // handler that means the agent to read its words throws a
          // ConnectorCallError. No host is named: connecta does not know
          // which destination the handler read.
          const kind = errorLabel(error);
          throw settle(
            attachFailureFacts(
              carryFailureFacts(
                error,
                new WithheldTextError(
                  `Connector "${id}" tool "${name}" handler failed` +
                    `${kind ? ` (${kind})` : ""}. Its text is withheld because it ` +
                    "can quote what the downstream sent.",
                  error,
                ),
              ),
              { step: "handler" },
            ),
          );
        }
        // A handler is opaque: by the time its fetch failed it may already
        // have sent the write, so no network code proves a write unsent.
        const unreachable = unavailableCallError(error, undefined, undefined, ctx.signal);
        // A raw handler with no tracked requests remains opaque, as before.
        // Once guarded requests exist, its own or a nested api() boundary's,
        // the ledgers supply the dispatch proof.
        if (providerRequests(handlerCtx)?.length || nestedProviderRequests(handlerCtx).length)
          throw settle(unreachable);
        throw providerCallFailure(ctx, { title: opts.title ?? id }, unreachable, {
          dispatched: true,
          fallback: classifyTool(tool),
        });
      }
      closeProviderCall(callCtx);
      // A write an undeclared 401 left unknown fails however its handler returned.
      const unknown = providerCallResult(handlerCtx, write ? "write" : "read");
      if (unknown) throw redactSentSecrets(ctx, unknown);
      return redactSentSecrets(ctx, handled.value);
    }).pipe(Effect.catchDefect((error) => Effect.fail(error)));
  // This boundary's identity in a logical call, fixed now: this object with
  // this function, never whatever the property or a copy holds by then.
  providerBoundary(connector);
  // Its catalog is authored here, so declared route descriptions follow each request's surface.
  declaresRouteDescriptions(connector);
  registerCallEntry(connector, core);
  if (oauth)
    registerInvocationAuth(connector, async (ctx) => {
      // The stored grant, as status reads it. Only a token about to expire is
      // renewed, before any handler runs; nothing is sent to the API.
      if ((await settleOnClose(ctx, () => oauth.prepareCall(ctx))).state === "auth_required") {
        throw new ConnectorCallError(
          "downstream_oauth_required",
          `Connector "${id}" requires authorization. ${routePhrases(ctx).authorizeCall()}`,
        );
      }
    });
  registerConnectorVocabulary(connector, opts.tools);
  const storedAuth = oauth && storedAuthObservation(oauth);
  if (storedAuth) withStoredAuth(connector, storedAuth);
  return connector;
}
