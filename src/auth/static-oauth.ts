import { routePhrases } from "../agent-routes.js";
import { withStoredAuth } from "./stored-observation.js";
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationContext,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
} from "@modelcontextprotocol/client";
import { auth, OAuthError, UnauthorizedError, type AuthResult } from "@modelcontextprotocol/client";
import { Effect } from "effect";
import { byteReadResponse } from "../byte-read-response.js";
import type { ApiOAuthClientAuthentication, ApiOAuthConfig, ApiOAuthHooks } from "../connectors/api-connector.js";
import { deriveContext } from "../derived-context.js";
import { ConnectorCallError, msg, resendAdviceOf, withResendAdvice } from "../errors.js";
import { guardedTransport, sendCredentialPost } from "../guarded-transport.js";
import { oauthPartitionFor, retainOAuthPartition } from "../oauth-partition.js";
import { oauthSealerFor } from "../oauth-sealing.js";
import { describeFailure } from "../operator-record.js";
import {
  assertProviderCallOpen,
  bindProviderResponse,
  dispatchProviderRequest,
  providerRequest,
  readRequest,
  recordingFetch,
  recordProviderResponse,
  renewedAfterUnauthorized,
  takeProviderHandoff,
  vendorRefusal,
  type ProviderRequest,
} from "../provider-call.js";
import { viewSignal } from "../runtime/call.js";
import { runEdge } from "../runtime/run.js";
import { SharedRead } from "../runtime/shared-read.js";
import type { SentSecrets } from "../sent-secrets.js";
import { sentSecretsFetch, sentSecretsFor, shortSecretWarning } from "../sent-secrets.js";
import type { ConnectorContext, ConnectorStatus } from "../types.js";
import { unsentAfterUnauthorized } from "../write-outcome.js";
import { trackRemoteClientRequest } from "./downstream-client-metadata.js";
import type { OAuthRefreshCoordinator } from "./downstream-oauth.js";
import {
  assertOAuthScope,
  authorizingContext,
  codeExchangeResponse,
  EarlyRenewals,
  earlyRenewalFetch,
  KvOAuthProvider,
  refreshCoordinatorsByPartition,
} from "./downstream-oauth.js";
import type { FlowBinding } from "./downstream-oauth/consent.js";
import { authView } from "./native-call.js";
import {
  authCall,
  authFlow,
  authInvoke,
  authMethod,
  authProgram,
  authValue,
  registerAuth,
  authMethods,
} from "./native.js";
import { trackOAuthStartReset } from "./oauth-start-reset.js";
import { callerOf } from "../connector-caller.js";
import {
  accountRestriction,
  admitAccount,
  OAuthAccountUnverifiedError,
  type AccountRestriction,
  type OAuthAccount,
} from "../oauth-account.js";
import { ownStatus } from "../operator-record.js";
import type { OAuthGrantBody } from "./oauth-grant.js";
import { bindRenewableGrant, OAUTH_CHALLENGE_MAX_BYTES, type RenewableGrant } from "./renewable-grant.js";
import { orAbsent } from "../failure.js";

export const PUBLIC_TOKEN_REQUEST_HEADERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["accept", new Set(["application/json", "application/vnd.ccbchurch.v2+json"])],
]);

const RESERVED_AUTHORIZATION_PARAMS: ReadonlySet<string> = new Set([
  "response_type",
  "client_id",
  "redirect_uri",
  "state",
  "scope",
  "code_challenge",
  "code_challenge_method",
  "resource",
]);

const RESERVED_CALLBACK_PARAMS: ReadonlySet<string> = new Set([
  "code",
  "state",
  "iss",
  "error",
  "error_description",
  "error_uri",
]);

const RESERVED_TOKEN_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "content-type",
  "content-length",
  "cookie",
  "host",
]);

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const CLIENT_AUTHENTICATION: ReadonlySet<string> = new Set(["client_secret_basic", "client_secret_post", "none"]);

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function configuredUrl(id: string, option: string, value: unknown): URL {
  const url = orAbsent(() => new URL(String(value)));
  if (
    !url ||
    !(url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname))) ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error(
      `[connecta] connector "${id}" oauth.${option} must be an absolute https URL ` +
        "(http only on loopback), without credentials or a fragment.",
    );
  }
  return url;
}

interface StaticOAuthSettings {
  authorizationEndpoint: URL;
  tokenEndpoint: URL;
  revocationEndpoint?: URL;
  revocationRequestFormat: "form" | "json";
  clientId: string;
  clientSecret?: string;
  clientAuthentication: ApiOAuthClientAuthentication;
  scope?: string;
  pkce: boolean;
  authorizationParams: ReadonlyArray<readonly [string, string]>;
  expectedCallbackParameters: ReadonlyArray<readonly [string, string]>;
  tokenRequestHeaders: ReadonlyArray<readonly [string, string]>;
  apiOrigins: ReadonlySet<string>;
  serverUrl: URL;
  account?: AccountRestriction;
  identity: string;
  callbackIssuer?: string;
}

function settingsFor(id: string, config: ApiOAuthConfig, authScope: "shared" | "personal"): StaticOAuthSettings {
  if (!config || typeof config !== "object") {
    throw new Error(`[connecta] connector "${id}" oauth must be an object.`);
  }
  const invalid = (detail: string): never => {
    throw new Error(`[connecta] connector "${id}" oauth.${detail}`);
  };
  const authorizationEndpoint = configuredUrl(id, "authorizationEndpoint", config.authorizationEndpoint);
  const tokenEndpoint = configuredUrl(id, "tokenEndpoint", config.tokenEndpoint);
  const revocationEndpoint =
    config.revocationEndpoint === undefined
      ? undefined
      : configuredUrl(id, "revocationEndpoint", config.revocationEndpoint);
  if (revocationEndpoint?.search) invalid(`revocationEndpoint must not carry a query.`);
  const revocationRequestFormat = config.revocationRequestFormat ?? "form";
  if (
    (revocationRequestFormat !== "form" && revocationRequestFormat !== "json") ||
    (config.revocationRequestFormat !== undefined && !revocationEndpoint)
  )
    invalid(`revocationRequestFormat requires an endpoint and form or json.`);
  if (tokenEndpoint.search) {
    invalid(`tokenEndpoint must not carry a query.`);
  }
  if (config.issuer !== undefined) {
    if (typeof config.issuer !== "string" || configuredUrl(id, "issuer", config.issuer).search)
      invalid(`issuer must be an absolute https URL without a query or fragment.`);
  }
  if (typeof config.clientId !== "string" || config.clientId.trim() === "") {
    invalid(`clientId must be a non-empty string.`);
  }
  if (config.clientSecret !== undefined && (typeof config.clientSecret !== "string" || config.clientSecret === "")) {
    invalid(`clientSecret must be a non-empty string when set.`);
  }
  const clientAuthentication =
    config.tokenEndpointAuthMethod ?? (config.clientSecret !== undefined ? "client_secret_basic" : "none");
  if (!CLIENT_AUTHENTICATION.has(clientAuthentication)) {
    invalid('tokenEndpointAuthMethod must be "client_secret_basic", "client_secret_post", or "none".');
  }
  if (clientAuthentication === "none" && config.clientSecret !== undefined) {
    throw new Error(
      `[connecta] connector "${id}" oauth declares a clientSecret with ` +
        'tokenEndpointAuthMethod "none"; a public client sends no secret.',
    );
  }
  if (clientAuthentication !== "none" && config.clientSecret === undefined) {
    invalid(`tokenEndpointAuthMethod "${clientAuthentication}" needs a clientSecret.`);
  }
  assertOAuthScope(id, config.scope);
  const authorizationParams: Array<readonly [string, string]> = [];
  for (const [name, value] of Object.entries(config.authorizationParams ?? {})) {
    if (RESERVED_AUTHORIZATION_PARAMS.has(name)) {
      invalid(`authorizationParams may not set "${name}"; the authorization request owns it.`);
    }
    if (typeof value !== "string") {
      invalid(`authorizationParams.${name} must be a string.`);
    }
    authorizationParams.push([name, value]);
  }
  const expectedCallbackParameters: Array<readonly [string, string]> = [];
  if (
    config.expectedCallbackParameters !== undefined &&
    (!config.expectedCallbackParameters ||
      typeof config.expectedCallbackParameters !== "object" ||
      Array.isArray(config.expectedCallbackParameters))
  ) {
    invalid(`expectedCallbackParameters must be a string record.`);
  }
  for (const [name, value] of Object.entries(config.expectedCallbackParameters ?? {})) {
    if (
      !/^[A-Za-z0-9_.-]+$/.test(name) ||
      RESERVED_CALLBACK_PARAMS.has(name) ||
      typeof value !== "string" ||
      value === ""
    ) {
      invalid(
        `expectedCallbackParameters must use nonempty parameter names ` +
          "(ASCII letters, digits, dots, underscores or hyphens), nonempty string values, and no OAuth response fields.",
      );
    }
    expectedCallbackParameters.push([name, value]);
  }
  const tokenRequestHeaders: Array<readonly [string, string]> = [];
  for (const [name, value] of Object.entries(config.tokenRequestHeaders ?? {})) {
    if (!HEADER_NAME.test(name)) {
      invalid(`tokenRequestHeaders has an invalid header name.`);
    }
    if (RESERVED_TOKEN_HEADERS.has(name.toLowerCase())) {
      invalid(`tokenRequestHeaders may not set "${name}"; the token request owns it.`);
    }
    if (typeof value !== "string" || value.includes("\r") || value.includes("\n") || value.includes("\0")) {
      invalid(`tokenRequestHeaders.${name} must be a single-line string.`);
    }
    tokenRequestHeaders.push([name, value]);
  }
  const origins = Array.isArray(config.apiOrigins) ? config.apiOrigins : [];
  if (origins.length === 0) {
    invalid("apiOrigins must name at least one origin; ctx.oauth.fetch sends the access token nowhere else.");
  }
  const apiOrigins = new Set<string>();
  for (const origin of origins) {
    const url = configuredUrl(id, "apiOrigins", origin);
    if (url.origin !== origin) {
      invalid(
        `apiOrigins entries must be exact ` +
          'origins, like "https://api.example.com", with no path or trailing slash.',
      );
    }
    apiOrigins.add(url.origin);
  }
  return {
    authorizationEndpoint,
    tokenEndpoint,
    ...(revocationEndpoint ? { revocationEndpoint } : {}),
    revocationRequestFormat,
    clientId: config.clientId,
    ...(config.clientSecret !== undefined ? { clientSecret: config.clientSecret } : {}),
    clientAuthentication,
    ...(config.scope !== undefined ? { scope: config.scope } : {}),
    pkce: config.pkce ?? true,
    authorizationParams,
    expectedCallbackParameters,
    tokenRequestHeaders,
    apiOrigins,
    serverUrl: new URL(origins[0]!),
    identity: tokenEndpoint.href,
    ...(config.issuer !== undefined ? { callbackIssuer: config.issuer } : {}),
    ...(config.account !== undefined
      ? { account: accountRestriction(config.account, authScope, `[connecta] connector "${id}" oauth.account`) }
      : {}),
  };
}

class StaticOAuthProvider extends KvOAuthProvider {
  private exchangeCode: string | undefined;
  accountCheck: ((tokens: { access_token: string; id_token?: string }) => Promise<string>) | undefined;
  consentOnly = false;

  constructor(
    connectorId: string,
    ctx: ConnectorContext,
    coordinator: OAuthRefreshCoordinator,
    private readonly settings: StaticOAuthSettings,
    requestOwned = false,
    grantOwner = connectorId,
  ) {
    super(
      connectorId,
      ctx.storage,
      `${ctx.baseUrl}/oauth/callback/${grantOwner}`,
      coordinator,
      ctx.allowAuthorization === true,
      oauthSealerFor(ctx),
      viewSignal(ctx, requestOwned),
      undefined,
      (reset) => trackOAuthStartReset(ctx.requestScope ?? ctx, reset),
      undefined,
      settings.scope,
      undefined,
      { secrets: sentSecretsFor(ctx), authorizationParams: settings.authorizationParams },
    );
  }

  declare clientInformation: () => Promise<StoredOAuthClientInformation>;

  protected override configuredAuthorizationBinding() {
    return {
      issuer: this.settings.identity,
      clientId: this.settings.clientId,
      tokenEndpoint: this.settings.tokenEndpoint.href,
    };
  }

  protected override callbackIssuerMatches(issuer: string | null, binding: FlowBinding | undefined): boolean {
    const declared = this.settings.callbackIssuer;
    return declared === undefined ? super.callbackIssuerMatches(issuer, binding) : issuer === declared;
  }

  private configuredClientInformation(): StoredOAuthClientInformation {
    const { settings } = this;
    return {
      client_id: settings.clientId,
      ...(settings.clientSecret !== undefined ? { client_secret: settings.clientSecret } : {}),
      redirect_uris: [this.redirectUrl],
      token_endpoint_auth_method: settings.clientAuthentication,
      issuer: settings.identity,
    };
  }

  protected override revocationSnapshot(body: OAuthGrantBody) {
    const { settings } = this;
    return {
      body: {
        ...body,
        client: { value: this.configuredClientInformation() },
        discovery: {
          authorizationServerUrl: settings.identity,
          authorizationServerMetadata: { revocation_endpoint: settings.revocationEndpoint!.href },
        } as OAuthDiscoveryState,
      },
    };
  }

  declare saveClientInformation: () => Promise<void>;

  declare discoveryState: () => Promise<OAuthDiscoveryState>;

  declare saveDiscoveryState: () => Promise<void>;

  declare validateResourceURL: () => Promise<URL | undefined>;

  prepareTokenRequest(): URLSearchParams | undefined {
    if (this.settings.pkce || this.exchangeCode === undefined) return undefined;
    return new URLSearchParams({
      grant_type: "authorization_code",
      code: this.exchangeCode,
      redirect_uri: this.redirectUrl,
    });
  }

  exchanging(code: string): void {
    this.exchangeCode = code;
  }

  declare redirectToAuthorization: (authorizationUrl: URL) => Promise<void>;

  declare saveTokens: KvOAuthProvider["saveTokens"];
  declare tokens: KvOAuthProvider["tokens"];

  static {
    authMethods(StaticOAuthProvider.prototype, {
      tokens: function (this: StaticOAuthProvider, ...args: Parameters<KvOAuthProvider["tokens"]>) {
        return this.consentOnly ? Effect.succeed(undefined) : authCall(KvOAuthProvider.prototype.tokens, args, this);
      },
      saveTokens: function (this: StaticOAuthProvider, ...args: Parameters<KvOAuthProvider["saveTokens"]>) {
        return authFlow<void>(
          function* (this: StaticOAuthProvider) {
            const check = this.accountCheck;
            if (check) {
              this.accountCheck = undefined;
              this.exchangeAccount = (yield authCall(check, [args[0]])) as string;
            }
            (yield authCall(KvOAuthProvider.prototype.saveTokens, args, this)) as void;
          }.bind(this),
        );
      },
      clientInformation: function (this: StaticOAuthProvider) {
        return authValue(() => this.configuredClientInformation());
      },
      saveClientInformation: function (this: StaticOAuthProvider) {
        return Effect.void;
      },
      discoveryState: function (this: StaticOAuthProvider) {
        return authValue<OAuthDiscoveryState>(() => {
          const { settings } = this;
          const metadata = {
            authorization_endpoint: settings.authorizationEndpoint.href,
            token_endpoint: settings.tokenEndpoint.href,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: [settings.clientAuthentication],
          } as unknown as AuthorizationServerMetadata;
          return {
            authorizationServerUrl: settings.identity,
            authorizationServerMetadata: metadata,
            resourceMetadata: { resource: settings.serverUrl.origin },
          };
        });
      },
      saveDiscoveryState: function (this: StaticOAuthProvider) {
        return Effect.void;
      },
      validateResourceURL: function (this: StaticOAuthProvider) {
        return authValue<URL | undefined>(() => {
          return undefined;
        });
      },
      redirectToAuthorization: function (this: StaticOAuthProvider, authorizationUrl: URL) {
        return authFlow<void>(
          function* (this: StaticOAuthProvider) {
            if (!this.settings.pkce) {
              authorizationUrl.searchParams.delete("code_challenge");
              authorizationUrl.searchParams.delete("code_challenge_method");
            }
            (yield authCall(KvOAuthProvider.prototype.redirectToAuthorization, [authorizationUrl], this)) as void;
          }.bind(this),
        );
      },
    });
  }
}

const AUTH_REQUIRED_MESSAGE = "Authorization required — open the URL to connect.";

function readChallenge(response: Response, signal: AbortSignal, method: string | undefined): Promise<void> {
  return runEdge(authProgram<void>(readChallengeNative, [response, signal, method]));
}
const readChallengeNative = /* @__PURE__ */ registerAuth(
  readChallenge,
  function (response: Response, signal: AbortSignal, method: string | undefined) {
    return authFlow<void>(function* () {
      if (method?.toUpperCase() === "HEAD") {
        void response.body?.cancel().catch(() => {});
        return;
      }
      const oversized = () =>
        new ConnectorCallError("connector_call_failed", "The OAuth challenge exceeded its response ceiling.", {
          retryable: false,
        });
      if (Number(response.headers.get("content-length")) > OAUTH_CHALLENGE_MAX_BYTES) {
        void response.body?.cancel().catch(() => {});
        throw oversized();
      }
      if (!response.body) return;
      const reader = response.body.getReader();
      const cancel = () => {
        void reader.cancel().catch(() => {});
      };
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      let total = 0;
      try {
        while (true) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = (yield authInvoke(reader, "read", [])) as ReadableStreamReadResult<any>;
          } catch {
            break;
          }
          if (signal.aborted) throw signal.reason;
          if (chunk.done) break;
          total += chunk.value.byteLength;
          if (total > OAUTH_CHALLENGE_MAX_BYTES) {
            cancel();
            throw oversized();
          }
        }
      } finally {
        signal.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
    });
  },
);

export interface SharedOAuthGrant {
  readonly owner: string;
  readonly coordinators: (ctx: ConnectorContext) => OAuthRefreshCoordinator;
}

export function sharedOAuthGrant(owner: string): SharedOAuthGrant {
  return { owner, coordinators: refreshCoordinatorsByPartition() };
}

export function staticOAuth(
  id: string,
  config: ApiOAuthConfig,
  authScope: "shared" | "personal" = "shared",
  grant?: SharedOAuthGrant,
): ApiOAuthHooks {
  const settings = settingsFor(id, config, authScope);
  const callbackParametersMatch = (params?: URLSearchParams): boolean =>
    settings.expectedCallbackParameters.every(([name, expected]) => {
      const values = params?.getAll(name);
      return values?.length === 1 && values[0] === expected;
    });
  const issuerContext: OAuthClientInformationContext = { issuer: settings.identity };
  const coordinatorFor = grant?.coordinators ?? refreshCoordinatorsByPartition();
  const callbackProviders = new WeakMap<object, StaticOAuthProvider>();
  const rejectedScopes = new WeakSet<object>();
  const scopeOf = (ctx: ConnectorContext): object => ctx.requestScope ?? ctx;

  const warnShortSecret = shortSecretWarning();
  const providerFor = (ctx: ConnectorContext, requestOwned = false) => {
    warnShortSecret(settings.clientSecret, ctx.logger);
    return new StaticOAuthProvider(id, ctx, coordinatorFor(ctx), settings, requestOwned, grant?.owner);
  };

  const registeredTokenRequest = (secrets: SentSecrets, input: string | URL, init: RequestInit = {}): RequestInit => {
    const url = new URL(input);
    const request: RequestInit = { ...init, redirect: "manual" };
    if (settings.tokenRequestHeaders.length && `${url.origin}${url.pathname}` === settings.identity) {
      const headers = new Headers(init.headers);
      for (const [name, value] of settings.tokenRequestHeaders) headers.set(name, value);
      for (const [name, value] of settings.tokenRequestHeaders)
        if (!PUBLIC_TOKEN_REQUEST_HEADERS.get(name.toLowerCase())?.has(value)) secrets.header(value);
      request.headers = headers;
    }
    trackRemoteClientRequest(secrets, input, request);
    return request;
  };

  const tokenEndpointFetch = authMethod((secrets: SentSecrets, input: string | URL, init: RequestInit = {}) => {
    return authFlow<Response>(function* () {
      const request = registeredTokenRequest(secrets, input, init);
      const dispatch: ProviderRequest = {
        dispatched: false,
        auxiliary: true,
        provider: id,
        method: request.method ?? "GET",
      };
      const response = (yield authCall(sendCredentialPost, [
        input,
        request,
        () => dispatchProviderRequest(undefined, dispatch, request.headers),
      ])) as Response;
      recordProviderResponse(dispatch, response.status);
      return byteReadResponse(response);
    });
  });

  const runAuth = authMethod(
    (
      provider: StaticOAuthProvider,
      ctx: ConnectorContext,
      exchange?: {
        authorizationCode: string;
        iss?: string;
      },
      requestOwned: boolean = false,
      early?: string,
    ) => {
      return authFlow<AuthResult>(function* () {
        const secrets = sentSecretsFor(ctx);
        const owner = viewSignal(ctx, requestOwned || exchange !== undefined);
        const coordinated = coordinatorFor(ctx).coordinatedFetch(
          provider,
          authMethod((input: string | URL, init: RequestInit | undefined) => {
            return authFlow<Response>(function* () {
              if (exchange) {
                return (yield authView(
                  ctx,
                  authMethod((signal: AbortSignal) => {
                    return authFlow<Response>(function* () {
                      assertProviderCallOpen(ctx, id, true);
                      const response = (yield authCall(tokenEndpointFetch, [
                        secrets,
                        input,
                        {
                          ...init,
                          signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
                        },
                      ])) as Response;
                      if (signal.aborted) {
                        void response.body?.cancel().catch(() => {});
                        throw signal.reason;
                      }
                      return codeExchangeResponse(response, signal);
                    });
                  }),
                  true,
                )) as Response;
              }
              return (yield authCall(tokenEndpointFetch, [secrets, input, init])) as Response;
            });
          }),
          owner,
          ctx.defer,
          undefined,
          (input, init) => {
            guardedTransport(true);
            if (!owner.aborted) registeredTokenRequest(secrets, input, init);
          },
        );
        return (yield authCall(auth, [
          provider,
          {
            serverUrl: settings.serverUrl,
            ...exchange,
            fetchFn: early === undefined ? coordinated : earlyRenewalFetch(coordinated, early),
          },
        ])) as AuthResult;
      });
    },
  );

  const authRequiredError = (ctx: ConnectorContext) =>
    new ConnectorCallError(
      "downstream_oauth_required",
      `Connector "${id}" requires authorization — ${routePhrases(ctx).authorizeAndOpen(id)}.`,
    );
  const disconnectedMessage = `Connector "${id}" was disconnected by an operator — explicitly start authorization to reconnect it.`;

  const renewedToken = authMethod(
    (
      provider: StaticOAuthProvider,
      ctx: ConnectorContext,
      spent: string,
      requestOwned: boolean = false,
      early: boolean = false,
    ) => {
      return authFlow<string>(function* () {
        const live = authMethod(<A>(work: () => Promise<A>) => {
          return authFlow<A>(function* () {
            if (ctx.signal?.aborted) throw ctx.signal.reason;
            const value = (yield authView(ctx, work, requestOwned)) as Awaited<A>;
            if (ctx.signal?.aborted) throw ctx.signal.reason;
            return value;
          });
        });
        const current = (yield authCall(live, [
          authMethod(() => {
            return authInvoke(provider, "tokens", [issuerContext]) as Effect.Effect<
              | {
                  access_token: string;
                  token_type: string;
                  id_token?: string | undefined;
                  expires_in?: number | undefined;
                  scope?: string | undefined;
                  refresh_token?: string | undefined;
                  issuer?: string | undefined;
                }
              | undefined,
              unknown
            >;
          }),
        ])) as
          | {
              access_token: string;
              token_type: string;
              id_token?: string | undefined;
              expires_in?: number | undefined;
              scope?: string | undefined;
              refresh_token?: string | undefined;
              issuer?: string | undefined;
            }
          | undefined;
        if (current && current.access_token !== spent) return current.access_token;
        if (
          ((yield authCall(live, [
            authMethod(() => {
              return authCall(runAuth, [
                provider,
                ctx,
                undefined,
                requestOwned,
                early ? spent : undefined,
              ]) as Effect.Effect<AuthResult, unknown>;
            }),
          ])) as AuthResult) !== "AUTHORIZED"
        )
          throw authRequiredError(ctx);
        const refreshed = (yield authCall(live, [
          authMethod(() => {
            return authInvoke(provider, "tokens", [issuerContext]) as Effect.Effect<
              | {
                  access_token: string;
                  token_type: string;
                  id_token?: string | undefined;
                  expires_in?: number | undefined;
                  scope?: string | undefined;
                  refresh_token?: string | undefined;
                  issuer?: string | undefined;
                }
              | undefined,
              unknown
            >;
          }),
        ])) as
          | {
              access_token: string;
              token_type: string;
              id_token?: string | undefined;
              expires_in?: number | undefined;
              scope?: string | undefined;
              refresh_token?: string | undefined;
              issuer?: string | undefined;
            }
          | undefined;
        if (!refreshed) throw authRequiredError(ctx);
        return refreshed.access_token;
      });
    },
  );

  const earlyRenewed = new EarlyRenewals();

  type ApiGrant = RenewableGrant & { observe(token: string, outcome: "accepted" | "refused"): Promise<void> };
  const grantFor = (ctx: ConnectorContext, requestOwned = false, renewAgain = false): ApiGrant => {
    const observations = new Map<string, { epoch: string; revision: number }>();
    const capture = (provider: StaticOAuthProvider, token: string) => {
      const seen = provider.observed;
      if (seen?.accessToken === token) observations.set(token, { epoch: seen.epoch, revision: seen.revision });
      return token;
    };
    let provider: SharedRead<StaticOAuthProvider> | undefined;
    const use = authMethod(<A>(work: (provider: StaticOAuthProvider, live: ConnectorContext) => Promise<A>) => {
      return authView(
        ctx,
        authMethod((signal: AbortSignal) => {
          return authFlow<A>(function* () {
            assertProviderCallOpen(ctx, id, requestOwned);
            if (rejectedScopes.has(scopeOf(ctx))) throw authRequiredError(ctx);
            const live = deriveContext(ctx, { signal });
            const release = retainOAuthPartition(oauthPartitionFor(live));
            try {
              provider ??= new SharedRead(
                () =>
                  authView(
                    live,
                    authMethod(() => {
                      return authFlow<StaticOAuthProvider>(function* () {
                        const value = providerFor(live, requestOwned);
                        const epoch = (yield authInvoke(value, "beginFlow", [])) as string;
                        if (value.isOperatorDisconnectedEpoch(epoch)) {
                          throw new ConnectorCallError("downstream_oauth_required", disconnectedMessage);
                        }
                        return value;
                      });
                    }),
                    requestOwned,
                  ),
                undefined,
                ctx.requestScope ?? ctx,
              );
              return (yield authCall(work, [(yield provider.join(signal)) as StaticOAuthProvider, live])) as Awaited<A>;
            } catch (error) {
              if (signal.aborted) throw signal.reason;
              if (error instanceof UnauthorizedError) {
                rejectedScopes.add(scopeOf(ctx));
                throw authRequiredError(ctx);
              }
              throw error;
            } finally {
              release();
            }
          });
        }),
        requestOwned,
      ) as Effect.Effect<A, unknown>;
    });
    return {
      token: authMethod(() => {
        return authCall(use, [
          authMethod((provider: StaticOAuthProvider, live: ConnectorContext) => {
            return authFlow<string>(function* () {
              const tokens = (yield authInvoke(provider, "tokens", [issuerContext])) as
                | {
                    access_token: string;
                    token_type: string;
                    id_token?: string | undefined;
                    expires_in?: number | undefined;
                    scope?: string | undefined;
                    refresh_token?: string | undefined;
                    issuer?: string | undefined;
                  }
                | undefined;
              if (!tokens) throw authRequiredError(ctx);
              const scope = scopeOf(ctx);
              if (
                provider.renewalDue() === tokens.access_token &&
                (renewAgain || !earlyRenewed.settled(scope, tokens.access_token))
              ) {
                const fresh = (yield authCall(renewedToken, [
                  provider,
                  live,
                  tokens.access_token,
                  requestOwned,
                  true,
                ])) as string;
                earlyRenewed.record(scope, tokens.access_token, fresh, provider.observedExpiry(fresh));
                return capture(provider, fresh);
              }
              return capture(provider, tokens.access_token);
            });
          }),
        ]) as Effect.Effect<string, unknown>;
      }),
      refresh: authMethod((stale: string) => {
        return authCall(use, [
          authMethod((provider: StaticOAuthProvider, live: ConnectorContext) => {
            return authFlow<string>(function* () {
              const token = (yield authCall(renewedToken, [provider, live, stale, requestOwned])) as string;
              return capture(provider, token);
            });
          }),
        ]) as Effect.Effect<string, unknown>;
      }),
      observe: authMethod((token: string, outcome: "accepted" | "refused") => {
        const snapshot = observations.get(token);
        if (!snapshot) return Effect.void;
        return authCall(use, [
          authMethod((provider: StaticOAuthProvider) =>
            authInvoke(provider, "recordTokenOutcome", [snapshot, outcome]),
          ),
        ]).pipe(
          Effect.asVoid,
          Effect.catch(() => Effect.void),
        );
      }),
      rejected: authMethod(() => {
        return authView(
          ctx,
          authMethod(() => {
            return authValue<never>(() => {
              rejectedScopes.add(scopeOf(ctx));
              throw authRequiredError(ctx);
            });
          }),
          requestOwned,
        ) as Effect.Effect<never, unknown>;
      }),
    };
  };

  const authorizedFetch = authMethod((ctx: ConnectorContext, input: string | URL, init: RequestInit = {}) => {
    return authFlow<Response>(function* () {
      let prepared = takeProviderHandoff(init);
      const auxiliary = prepared?.auxiliary === true;
      return (yield authView(
        ctx,
        authMethod((owned: AbortSignal) => {
          return authFlow<Response>(function* () {
            assertProviderCallOpen(ctx, id, auxiliary);
            const owner = prepared;
            const url = new URL(input);
            if (!settings.apiOrigins.has(url.origin)) {
              throw new ConnectorCallError(
                "connector_call_failed",
                `Connector "${id}" sends its OAuth access token only to its declared ` +
                  `apiOrigins, and ${url.origin} is not one of them.`,
                { retryable: false },
              );
            }
            if (init.body instanceof ReadableStream) {
              throw new TypeError(
                `Connector "${id}": ctx.oauth.fetch may replay a request once after a ` +
                  "refresh, so it cannot send a stream body. Buffer the body first.",
              );
            }
            const headers = new Headers(init.headers);
            if (headers.has("authorization")) {
              throw new ConnectorCallError(
                "connector_call_failed",
                `Connector "${id}": a request through ctx.oauth.fetch may not set ` +
                  "Authorization; the connector's grant owns it.",
                { retryable: false },
              );
            }
            const signal = init.signal ? AbortSignal.any([init.signal, owned]) : owned;
            ctx = deriveContext(ctx, { signal });
            const detachAnswers: Array<() => void> = [];
            const send = authMethod((accessToken: string) => {
              return authFlow<{
                response: Response;
                dispatch: ProviderRequest;
              }>(function* () {
                if (signal?.aborted) throw signal.reason;
                sentSecretsFor(ctx).add(accessToken);
                const sent = new Headers(headers);
                sent.set("Authorization", `Bearer ${accessToken}`);
                const request: RequestInit = {
                  ...init,
                  headers: sent,
                  redirect: "manual",
                  ...(signal ? { signal } : {}),
                };
                const dispatch = prepared ?? providerRequest(ctx, auxiliary, id);
                prepared = undefined;
                dispatchProviderRequest(ctx, dispatch, sent, request.method ?? "GET");
                const pending = sentSecretsFetch(ctx)(url, request).then((response) => {
                  recordProviderResponse(dispatch, response.status);
                  if (response.status === 401) {
                    const abandoned = () => {
                      vendorRefusal(
                        unsentAfterUnauthorized(`Connector "${id}"'s API`, signal.reason, "downstream_oauth_required"),
                        dispatch,
                      );
                    };
                    if (signal.aborted) abandoned();
                    else {
                      signal.addEventListener("abort", abandoned, { once: true });
                      detachAnswers.push(() => signal.removeEventListener("abort", abandoned));
                    }
                  }
                  if (signal.aborted) void response.body?.cancel().catch(() => {});
                  return response;
                });
                const response = (yield authValue(() => pending)) as Response;
                if (signal.aborted) throw signal.reason;
                const answer = byteReadResponse(response);
                bindProviderResponse(answer, dispatch, owner);
                return { response: answer, dispatch };
              });
            });
            const release = retainOAuthPartition(oauthPartitionFor(ctx));
            try {
              if (signal?.aborted) throw signal.reason;
              const grant = grantFor(ctx, auxiliary);
              const stale = (yield authInvoke(grant, "token", [])) as string;
              const { response: first, dispatch } = (yield authCall(send, [stale])) as {
                response: Response;
                dispatch: ProviderRequest;
              };
              if (first.status === 401 || (first.status >= 200 && first.status < 300))
                yield authInvoke(grant, "observe", [stale, first.status === 401 ? "refused" : "accepted"]);
              if (signal.aborted) throw signal.reason;
              if (first.status !== 401) return first;
              try {
                (yield authCall(readChallenge, [first, signal, init.method])) as void;
              } catch (error) {
                if (signal.aborted) throw signal.reason;
                if (!readRequest(dispatch)) {
                  throw vendorRefusal(
                    unsentAfterUnauthorized(`Connector "${id}"'s API`, error, "downstream_oauth_required"),
                    dispatch,
                  );
                }
                throw error;
              }
              if (!readRequest(dispatch)) {
                let renewal: unknown;
                try {
                  const fresh = (yield authInvoke(grant, "refresh", [stale])) as string;
                  if (signal?.aborted) throw signal.reason;
                  renewedAfterUnauthorized(dispatch, stale, fresh);
                  if (fresh === stale) renewal = authRequiredError(ctx);
                } catch (error) {
                  if (error instanceof UnauthorizedError) rejectedScopes.add(scopeOf(ctx));
                  renewal = error instanceof UnauthorizedError ? authRequiredError(ctx) : error;
                }
                throw vendorRefusal(
                  unsentAfterUnauthorized(`Connector "${id}"'s API`, renewal, "downstream_oauth_required"),
                  dispatch,
                );
              }
              const accessToken = (yield authInvoke(grant, "refresh", [stale])) as string;
              if (signal?.aborted) throw signal.reason;
              renewedAfterUnauthorized(dispatch, stale, accessToken);
              const { response: second } = (yield authCall(send, [accessToken])) as {
                response: Response;
                dispatch: ProviderRequest;
              };
              if (second.status === 401 || (second.status >= 200 && second.status < 300))
                yield authInvoke(grant, "observe", [accessToken, second.status === 401 ? "refused" : "accepted"]);
              if (signal.aborted) throw signal.reason;
              if (second.status !== 401) return second;
              void second.body?.cancel().catch(() => {});
              return (yield authInvoke(grant, "rejected", [])) as never;
            } catch (error) {
              if (signal?.aborted) throw signal.reason;
              if (error instanceof UnauthorizedError) {
                rejectedScopes.add(scopeOf(ctx));
                throw authRequiredError(ctx);
              }
              throw error;
            } finally {
              for (const detach of detachAnswers) detach();
              release();
            }
          });
        }),
        auxiliary,
      )) as Response;
    });
  });

  const statusOf = authMethod((ctx: ConnectorContext, provider: StaticOAuthProvider, forCall = false) => {
    return authFlow<ConnectorStatus>(function* () {
      if (rejectedScopes.has(scopeOf(ctx))) {
        return {
          state: "auth_required",
          message: "Authorization required \u2014 the downstream rejected this connector's OAuth grant.",
        };
      }
      const grant = (yield authInvoke(provider, "peekGrant", [])) as Awaited<
        ReturnType<StaticOAuthProvider["peekGrant"]>
      >;
      if (provider.isOperatorDisconnectedEpoch(grant.epoch))
        return { state: "auth_required", message: disconnectedMessage };
      if (!grant.tokens || grant.issuer !== settings.identity)
        return { state: "auth_required", message: AUTH_REQUIRED_MESSAGE };
      return !forCall && grant.observation?.outcome === "refused"
        ? {
            state: "auth_required",
            message: "Authorization required — the downstream rejected this connector's OAuth grant.",
          }
        : settings.account && grant.account !== undefined
          ? ownStatus({ state: "ok", account: grant.account })
          : { state: "ok" };
    });
  });
  const status = authMethod((ctx: ConnectorContext) => {
    return authCall(statusOf, [ctx, providerFor(ctx)]) as Effect.Effect<ConnectorStatus, unknown>;
  });

  const prepareCall = authMethod((ctx: ConnectorContext) => {
    return authFlow<ConnectorStatus>(function* () {
      const provider = providerFor(ctx);
      const state = (yield authCall(statusOf, [ctx, provider, true])) as ConnectorStatus;
      if (state.state === "ok" && provider.renewalDue() !== undefined)
        (yield authInvoke(grantFor(ctx, false, true), "token", [])) as string;
      return state;
    });
  });

  const startAuth = authMethod(
    (
      original: ConnectorContext,
      opts?: {
        force?: boolean;
      },
    ) => {
      return authFlow<ConnectorStatus>(function* () {
        const ctx = authorizingContext(original);
        const provider = providerFor(ctx);
        if (ctx.signal?.aborted) throw ctx.signal.reason;
        const disconnected = opts?.force
          ? false
          : ((yield authInvoke(provider, "operatorDisconnected", [])) as boolean);
        if (ctx.signal?.aborted) throw ctx.signal.reason;
        const observed = (yield authInvoke(provider, "peekGrant", [])) as Awaited<
          ReturnType<StaticOAuthProvider["peekGrant"]>
        >;
        const refused = observed.observation?.outcome === "refused";
        const keepGrant =
          opts?.force === true &&
          settings.account !== undefined &&
          observed.tokens !== undefined &&
          observed.issuer === settings.identity &&
          !refused &&
          !rejectedScopes.has(scopeOf(original)) &&
          !provider.isOperatorDisconnectedEpoch(observed.epoch);
        if (keepGrant) provider.consentOnly = true;
        else if (opts?.force || disconnected || refused || rejectedScopes.has(scopeOf(original))) {
          const fence =
            !opts?.force && !disconnected && refused
              ? { epoch: observed.epoch, revision: observed.observation!.revision }
              : undefined;
          (yield authInvoke(provider, "resetAuthorization", [false, false, fence])) as void;
          rejectedScopes.delete(scopeOf(original));
        } else {
          const pending = (yield authInvoke(provider, "reusablePendingAuthorizationUrl", [])) as string | undefined;
          if (pending) {
            return {
              state: "auth_required",
              authorizationUrl: pending,
              authorizationReused: true,
              message: AUTH_REQUIRED_MESSAGE,
            };
          }
        }
        if (ctx.signal?.aborted) throw ctx.signal.reason;
        try {
          (yield authInvoke(provider, "beginFlow", keepGrant ? [observed.epoch] : [])) as string;
          if (
            (yield authInvoke(provider, "tokens", [issuerContext])) as
              | {
                  access_token: string;
                  token_type: string;
                  id_token?: string | undefined;
                  expires_in?: number | undefined;
                  scope?: string | undefined;
                  refresh_token?: string | undefined;
                  issuer?: string | undefined;
                }
              | undefined
          ) {
            return { state: "ok", message: "Already authorized \u2014 connection is healthy." };
          }
          if (((yield authCall(runAuth, [provider, ctx])) as AuthResult) === "AUTHORIZED") {
            return { state: "ok", message: "Already authorized \u2014 connection is healthy." };
          }
          const authorizationUrl = (yield authInvoke(provider, "consentUrl", [])) as string | undefined;
          return {
            state: "auth_required",
            ...(authorizationUrl !== undefined ? { authorizationUrl } : {}),
            message: AUTH_REQUIRED_MESSAGE,
          };
        } catch (error) {
          if (error instanceof UnauthorizedError) {
            return { state: "auth_required", message: AUTH_REQUIRED_MESSAGE };
          }
          return {
            state: "error",
            message:
              error instanceof ConnectorCallError || error instanceof OAuthError
                ? withResendAdvice(msg(error), resendAdviceOf(error))
                : describeFailure(id, error),
          };
        }
      });
    },
  );

  const disconnectAuth = authMethod((ctx: ConnectorContext) => {
    return authFlow<void>(function* () {
      rejectedScopes.delete(scopeOf(ctx));
      if (!settings.revocationEndpoint) {
        (yield authInvoke(providerFor(ctx), "resetAuthorization", [true])) as void;
        return;
      }
      (yield authInvoke(providerFor(ctx), "disconnectAuthorization", [
        authMethod((input: string | URL, init: RequestInit = {}) => {
          trackRemoteClientRequest(sentSecretsFor(ctx), input, init);
          if (settings.revocationRequestFormat === "json" && init.body instanceof URLSearchParams) {
            const params = new URLSearchParams(init.body);
            params.delete("token_type_hint");
            const headers = new Headers(init.headers);
            headers.set("Content-Type", "application/json");
            headers.set("Accept", "application/json");
            init = { ...init, headers, body: JSON.stringify(Object.fromEntries(params)) };
          }
          return authCall(tokenEndpointFetch, [sentSecretsFor(ctx), input, init]);
        }),
      ])) as void;
    });
  });

  const verifyState = authMethod((state: string | null, ctx: ConnectorContext) => {
    return authFlow<boolean>(function* () {
      const provider = providerFor(ctx);
      callbackProviders.set(scopeOf(ctx), provider);
      return (yield authInvoke(provider, "verifyState", [state])) as boolean;
    });
  });

  const finishAuth = authMethod((code: string, ctx: ConnectorContext, callbackParams?: URLSearchParams) => {
    return authView(
      ctx,
      authMethod(() => {
        return authFlow<void>(function* () {
          const provider = callbackProviders.get(scopeOf(ctx)) ?? providerFor(ctx);
          callbackProviders.delete(scopeOf(ctx));
          const authorizationCode = callbackParams?.get("code") ?? code;
          const iss = callbackParams?.get("iss") ?? undefined;
          const consent = callbackParams?.get("state") ?? null;
          if (!consent || !((yield authInvoke(provider, "verifyCallbackState", [consent])) as boolean)) {
            throw new ConnectorCallError(
              "connector_call_failed",
              `Connector "${id}" authorization callback matches no pending consent; nothing was exchanged.`,
            );
          }
          if (!callbackParametersMatch(callbackParams)) {
            throw new ConnectorCallError(
              "connector_call_failed",
              `Connector "${id}" authorization callback did not match its configured parameters; nothing was exchanged.`,
            );
          }
          provider.validateCallbackIssuer(callbackParams?.get("iss") ?? null);
          provider.exchanging(authorizationCode);
          provider.exchangeAccount = null;
          const restriction = settings.account;
          if (restriction) {
            const identity = callerOf(ctx)?.identity;
            const signal = ctx.signal ?? AbortSignal.timeout(30_000);
            provider.accountCheck = async (tokens) => {
              let account: OAuthAccount;
              try {
                account = await restriction.identify(
                  {
                    accessToken: tokens.access_token,
                    ...(typeof tokens.id_token === "string" ? { idToken: tokens.id_token } : {}),
                  },
                  { signal },
                );
              } catch (cause) {
                throw new OAuthAccountUnverifiedError(cause);
              }
              return admitAccount(restriction, identity, account);
            };
          }
          (yield authInvoke(provider, "bindFlow", [])) as void;
          if (restriction) {
            provider.seen = { ...provider.seen, tokens: undefined };
            provider.exchangeNewEpoch = true;
          }
          const result = (yield authCall(runAuth, [
            provider,
            ctx,
            {
              authorizationCode,
              ...(iss !== undefined ? { iss } : {}),
            },
          ])) as AuthResult;
          if (result !== "AUTHORIZED") {
            throw new UnauthorizedError("Failed to authorize");
          }
          rejectedScopes.delete(scopeOf(ctx));
        });
      }),
      true,
    ) as Effect.Effect<void, unknown>;
  });

  return withStoredAuth(
    {
      ...(settings.account ? { account: settings.account } : {}),
      status: retainAuthPartition(status, 0),
      prepareCall: retainAuthPartition(prepareCall, 0),
      startAuth: retainAuthPartition(startAuth, 0),
      disconnectAuth: retainAuthPartition(disconnectAuth, 0),
      verifyState: retainAuthPartition(verifyState, 1),
      verifyCallbackParameters: retainAuthPartition(
        authMethod((params: URLSearchParams, _ctx: ConnectorContext) =>
          authValue(() => callbackParametersMatch(params)),
        ),
        1,
      ),
      verifyCallbackIssuer: retainAuthPartition(
        authMethod((issuer: string | null, ctx: ConnectorContext) => {
          return authValue<boolean>(() => {
            const provider = callbackProviders.get(scopeOf(ctx));
            if (!provider) return false;
            provider.validateCallbackIssuer(issuer);
            return true;
          });
        }),
        1,
      ),
      consumeAuthError: retainAuthPartition(
        authMethod((ctx: ConnectorContext) => {
          return authFlow<void>(function* () {
            const provider = callbackProviders.get(scopeOf(ctx));
            callbackProviders.delete(scopeOf(ctx));
            if (!provider)
              throw new ConnectorCallError("connector_call_failed", "OAuth error callback matches no pending consent.");
            (yield authInvoke(provider, "consumeAuthError", [])) as void;
          });
        }),
        0,
      ),
      finishAuth: retainAuthPartition(finishAuth, 1),
      access: (ctx) =>
        bindRenewableGrant(
          {
            fetch: recordingFetch(
              authMethod((input: string | URL, init?: RequestInit) => {
                return authCall(authorizedFetch, [ctx, input, init]) as Effect.Effect<Response, unknown>;
              }),
            ),
          },
          grantFor(ctx),
        ),
    },
    (ctx) => providerFor(ctx).storedAuthorization(settings.identity),
  );
}

function retainAuthPartition<F extends (...args: any[]) => Promise<any>>(operation: F, contextIndex = 0): F {
  return authMethod((...args: Parameters<F>) =>
    authFlow<Awaited<ReturnType<F>>>(function* () {
      const release = retainOAuthPartition(oauthPartitionFor(args[contextIndex]));
      try {
        return (yield authCall(operation, args)) as Awaited<ReturnType<F>>;
      } finally {
        release();
      }
    }),
  ) as F;
}
