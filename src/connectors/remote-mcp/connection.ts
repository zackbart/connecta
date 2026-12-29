import { routePhrases } from "../../agent-routes.js";
import { authView } from "../../auth/native-call.js";
import { authFlow, authCall, authInvoke, authMethod } from "../../auth/native.js";
import { openRequest, viewServices, viewSignal } from "../../runtime/call.js";
import { secretDigest } from "../../storage-digest.js";
import {
  downstreamClientMetadata,
  downstreamRedirectUri,
  remoteClientAuthMethod,
  selfHostedClientUrl,
} from "../../auth/downstream-client-metadata.js";
import { Client, SdkErrorCode, SdkHttpError, UnauthorizedError } from "@modelcontextprotocol/client";
import type { OAuthTokens, PriorDiscovery, ListToolsResult, Tool, Transport } from "@modelcontextprotocol/client";
import { Deferred, Effect, Exit, Scope } from "effect";
import { KvOAuthProvider, refreshCoordinatorsByPartition } from "../../auth/downstream-oauth.js";
import { trackOAuthStartReset } from "../../auth/oauth-start-reset.js";
import { sentSecretsFor } from "../../sent-secrets.js";
import {
  catalogClientOptions,
  type CredentialIdentity,
  observeCatalogChange,
  observeCatalogExpiry,
  observeCatalogFetch,
  prefetchCatalog,
  retainedCatalogIdentity,
  type CatalogPeekEntry,
  type ListingBinding,
} from "../../catalog-cache.js";
import { ConnectorCallError, isAccessRefusal, resendAdvice } from "../../errors.js";
import { deriveContext } from "../../derived-context.js";
import { carryFailureFacts, failureRecord, logFailure } from "../../operator-record.js";
import { CONNECTA_VERSION } from "../../version.js";
import { oauthSealerFor } from "../../oauth-sealing.js";
import { requestReads, RequestScope } from "../../runtime/request-scope.js";
import { Context } from "effect";
import { downstreamInputCapabilities } from "../../downstream-input-context.js";
import { detach, runEdge } from "../../runtime/run.js";
import type { RequestPrincipal } from "../../request-token.js";
import { requestPrincipalFor } from "../../request-principal.js";
import { callerOf } from "../../connector-caller.js";
import { negotiationKeys, oauthGrantKeys } from "../../storage/keys.js";
import { forgetNegotiation, readNegotiation, storeNegotiation } from "../negotiation-cache.js";
import type { ConnectorContext } from "../../types.js";
import type { CallDispatch } from "./transport.js";
import type { RemoteMcpRuntime, RemoteMcpShared } from "./runtime.js";
import { carriesIllegalHeaderChar, credentialHeaderValue } from "./config.js";
import { AUTH_OR_THROTTLE, promised, recordWireErrors, requiresAuthorization } from "./errors.js";
import { MAX_TOOL_PAGES } from "./catalog.js";
import { SKILLS_EXTENSION } from "./resources.js";
import { bestEffort } from "../../failure.js";

type ObservedGrant = { epoch: string; identity?: string };

export interface Preread {
  credential?: string;
  negotiation?: { digest: string; prior: PriorDiscovery | undefined };
  oauth?: { epoch: string; identity: string };
}

export interface ConnectionState {
  scope: Scope.Closeable;
  closing: Promise<void> | null;
  readonly cleanup: Set<Promise<void>>;
  defer: ConnectorContext["defer"];
  lease: Scope.Closeable | null;
  client: Client | null;
  transport: Transport | null;
  toolDefinitions: Map<string, Tool>;
  dispatches: Map<CallDispatch, string>;
  connecting: Deferred.Deferred<Client, unknown> | null;
  authRequired: boolean;
  provider: KvOAuthProvider | null;
  connectedGeneration: string | null;
  admittedEpoch: string | null;
  attemptProvider: KvOAuthProvider | null;
  credentialDigest: string | null;
}

export function retainCleanup(state: ConnectionState, release: Effect.Effect<unknown, unknown>): Promise<void> {
  const pending = detach(release);
  state.cleanup.add(pending);
  if (state.closing) state.closing = Promise.all([state.closing, pending]).then(() => {});
  bestEffort(() => state.defer?.(pending));
  void pending.then(() => state.cleanup.delete(pending));
  return pending;
}

export function closeConnectionScope(state: ConnectionState): Promise<void> {
  if (!state.closing) {
    // Upstream: https://github.com/Effect-TS/effect/blob/effect%404.1.7/packages/effect/src/internal/effect.ts#L3988-L3991 closeUnsafe marks the scope Closed before its finalizers run, and returns nothing on a second close
    const release = Scope.closeUnsafe(state.scope, Exit.void);
    if (release) retainCleanup(state, release);
    state.closing = (async () => {
      while (state.cleanup.size) await Promise.all(state.cleanup);
    })();
  }
  return state.closing;
}

export function remoteMcpConnection(
  rt: RemoteMcpRuntime,
): Pick<
  RemoteMcpShared,
  | "entryFor"
  | "newProvider"
  | "isClosed"
  | "refreshCoordinatorFor"
  | "closeHalf"
  | "connectedProviders"
  | "stateFor"
  | "ensureConnected"
  | "requestOptions"
  | "cachedCatalog"
  | "peekCatalog"
  | "readStoredCredential"
  | "cacheOwner"
  | "retire"
  | "states"
> {
  const {
    requestAuth,
    forwarding,
    id,
    staticClient,
    clientMetadataUrl,
    opts,
    oauthScope,
    authorizationParams,
    destination,
    isOauth,
    extraHeaders,
    credentialHeader,
    credentialScheme,
    skillsEnabled,
    principalPolicy,
    credentialAuth,
  } = rt;
  const states = new WeakMap<object, ConnectionState>();
  const connectedProviders = new WeakMap<Client, KvOAuthProvider>();
  const cacheOwner = {};
  const connectingWaiters = new WeakMap<Deferred.Deferred<Client, unknown>, number>();
  const refreshCoordinatorFor = refreshCoordinatorsByPartition();

  const readCredential = authMethod((ctx: ConnectorContext, principal?: RequestPrincipal) =>
    authFlow<string>(function* () {
      if (requestAuth) {
        let value: string;
        try {
          value = (yield authInvoke(
            forwarding ?? requestAuth,
            "token",
            principal ? [ctx, Object.freeze({ principal })] : [ctx],
          )) as string;
        } catch (error) {
          if (error instanceof ConnectorCallError) throw error;
          throw new rt.UnresolvedTokenError();
        }
        ctx.signal?.throwIfAborted();
        if (
          typeof value !== "string" ||
          !value.trim() ||
          Array.from(value).some((char: string) => {
            const code = char.charCodeAt(0);
            return code <= 32 || (code >= 127 && code <= 159);
          })
        ) {
          throw new ConnectorCallError(
            "auth_required",
            "The request token is empty or cannot be sent as a Bearer header.",
          );
        }
        return value;
      }
      if (!ctx.credential) {
        throw new rt.CredentialRequiredError(
          `Connector "${id}" needs an operator-managed credential, but ` +
            `credential storage is not configured. Configure vault in deployment code and redeploy. ${routePhrases(ctx).authorizeFor("recovery options")}.`,
        );
      }
      const value = ((yield authInvoke(ctx.credential, "get", [])) as string | null)?.trim();
      if (!value) {
        throw new rt.CredentialRequiredError(
          `Connector "${id}" has no stored credential — ${routePhrases(ctx).authorizeAndFollow(id)}.`,
        );
      }
      if (carriesIllegalHeaderChar(value)) {
        throw new rt.CredentialRequiredError(
          `Connector "${id}"'s stored credential contains a character a header ` +
            "cannot carry (a line break or other control character). " +
            `${routePhrases(ctx).authorizeFor("recovery options")}. When available, re-enter ` +
            "it in this connection in the operator UI. The value is not shown or logged.",
        );
      }
      return value;
    }),
  );

  const requestOptions = (ctx: ConnectorContext) =>
    ctx.timeoutMs || ctx.signal
      ? {
          ...(ctx.timeoutMs ? { timeout: ctx.timeoutMs } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        }
      : undefined;

  const entryFor = (ctx: ConnectorContext): ConnectionState => {
    const owner = Context.get(viewServices(ctx), RequestScope);
    const key = owner;
    let state = states.get(key);
    if (!state) {
      state = {
        scope: Scope.makeUnsafe(),
        closing: null,
        cleanup: new Set(),
        defer: undefined,
        lease: null,
        client: null,
        transport: null,
        toolDefinitions: new Map(),
        dispatches: new Map(),
        connecting: null,
        authRequired: false,
        provider: null,
        connectedGeneration: null,
        admittedEpoch: null,
        attemptProvider: null,
        credentialDigest: null,
      };
      states.set(key, state);
      const owned = state;
      owner.own(() => {
        void closeConnectionScope(owned);
        retire(owned);
      });
    }
    state.defer ??= ctx.defer;
    return state;
  };

  const isClosed = (state: ConnectionState): boolean => state.scope.state._tag === "Closed";

  const stateFor = (ctx: ConnectorContext): ConnectionState => {
    const state = entryFor(ctx);
    if (isClosed(state)) throw rt.scopeEndedError();
    return state;
  };

  const newProvider = (
    ctx: ConnectorContext,
    state?: ConnectionState,
    signal: AbortSignal | undefined = viewSignal(ctx, true),
  ): KvOAuthProvider => {
    if (state?.provider) return state.provider;
    const metadataUrl = staticClient ? undefined : (clientMetadataUrl ?? selfHostedClientUrl(ctx.publicUrl, id));
    const redirectUri = downstreamRedirectUri(ctx.baseUrl, ctx.publicUrl, id);
    const provider = new KvOAuthProvider(
      id,
      ctx.storage,
      redirectUri,
      refreshCoordinatorFor(ctx),
      ctx.allowAuthorization === true,
      oauthSealerFor(ctx),
      signal,
      JSON.stringify({
        url: new URL(opts.url).href,
        redirectUri,
        clientMetadata: downstreamClientMetadata(
          redirectUri,
          oauthScope,
          ctx.oauthClientName,
          staticClient ? remoteClientAuthMethod(staticClient) : "none",
        ),
        ...(authorizationParams.length ? { authorizationParams } : {}),
        authScope: opts.authScope ?? "shared",
        versionNegotiation: opts.versionNegotiation ?? "auto",
        redirects: opts.redirects ?? "none",
        clientMetadataUrl: metadataUrl,
        ...(staticClient
          ? {
              client: {
                issuer: staticClient.issuer,
                clientId: staticClient.clientId,
                tokenEndpointAuthMethod: staticClient.tokenEndpointAuthMethod,
              },
            }
          : {}),
      }),
      (reset) => trackOAuthStartReset(ctx.requestScope ?? ctx, reset),
      metadataUrl,
      oauthScope,
      undefined,
      {
        name: ctx.oauthClientName,
        client: staticClient,
        secrets: sentSecretsFor(ctx),
        authorizationParams,
        resourceOrigin: destination.origin,
      },
    );
    if (state && !isClosed(state)) state.provider = provider;
    return provider;
  };

  const reset = (state: ConnectionState) => {
    state.lease = null;
    state.client = null;
    state.transport = null;
    state.toolDefinitions.clear();
    state.connecting = null;
    state.authRequired = false;
    state.provider = null;
    state.connectedGeneration = null;
    state.admittedEpoch = null;
    state.credentialDigest = null;
  };

  const retire = (state: ConnectionState) => {
    reset(state);
    state.attemptProvider = null;
  };

  const closeHalf = (state: ConnectionState): void => {
    const lease = state.lease;
    reset(state);
    const release = lease && Scope.closeUnsafe(lease, Exit.void);
    if (release) retainCleanup(state, release);
  };

  const waitForConnection = (attempt: Deferred.Deferred<Client, unknown>, signal?: AbortSignal): Promise<Client> =>
    runEdge(Deferred.await(attempt), signal ? { signal } : {});

  const oauthConfigFor = (ctx: ConnectorContext) =>
    isOauth
      ? {
          client: staticClient,
          clientMetadataUrl: staticClient ? undefined : (clientMetadataUrl ?? selfHostedClientUrl(ctx.publicUrl, id)),
          redirectUri: downstreamRedirectUri(ctx.baseUrl, ctx.publicUrl, id),
          clientName: ctx.oauthClientName,
        }
      : undefined;
  const catalogConfigFor = (ctx: ConnectorContext) =>
    secretDigest(
      ctx,
      JSON.stringify({
        url: new URL(opts.url).href,
        auth: opts.auth?.type ?? null,
        headers: opts.auth?.type === "headers" ? opts.auth.headers : requestAuth?.headers,
        ...(extraHeaders ? { extraHeaders } : {}),
        credentialHeader,
        credentialScheme,
        authScope: opts.authScope ?? "shared",
        redirects: opts.redirects ?? "none",
        versionNegotiation: opts.versionNegotiation ?? "auto",
        oauthConfig: oauthConfigFor(ctx),
        oauthScope,
      }),
    );
  const catalogSharing: "private" | "shared" = requestAuth || opts.authScope === "personal" ? "private" : "shared";
  const catalogIdentityFor = (ctx: ConnectorContext, provider: KvOAuthProvider): CredentialIdentity =>
    Object.assign(
      authMethod((supplied?: { raw: string | null }) =>
        authFlow<string>(function* () {
          const tokens = yield authInvoke(provider, "tokens", [undefined, supplied]);
          return yield authCall<string>(secretDigest, [ctx, JSON.stringify(tokens)]);
        }),
      ),
      { source: { storage: provider.storage, key: oauthGrantKeys.grant } },
    );

  const negotiationKey = (ctx: ConnectorContext, credentialDigest: string | null, epoch: string) =>
    secretDigest(
      ctx,
      JSON.stringify([
        opts.url,
        opts.versionNegotiation ?? "auto",
        opts.auth?.type,
        opts.auth?.type === "headers" ? opts.auth.headers : requestAuth?.headers,
        ...(extraHeaders ? [extraHeaders] : []),
        credentialHeader,
        credentialScheme,
        opts.authScope ?? "shared",
        opts.redirects ?? "none",
        oauthConfigFor(ctx),
        oauthScope,
        credentialDigest,
        epoch,
        callerOf(ctx),
        skillsEnabled === true,
      ]),
    );

  const readGrant = authMethod((ctx: ConnectorContext, provider: KvOAuthProvider) =>
    authInvoke(provider, "peekGrant", [
      undefined,
      () => requestReads(ctx.requestScope ?? ctx).readTogether(ctx.storage, oauthGrantKeys.grant),
    ]),
  );
  const readCatalog = authMethod((ctx: ConnectorContext, use: "list" | "peek") =>
    authFlow<Preread & { tools?: Tool[]; peek?: CatalogPeekEntry }>(function* () {
      const principal = principalPolicy
        ? requestPrincipalFor(
            principalPolicy,
            ctx,
            (reason) => new rt.CredentialRequiredError(`Connector "${id}" ${reason}.`),
          )
        : undefined;
      const preread: Preread = {};
      let credentialDigest: string | null = null;
      if (credentialAuth || requestAuth) {
        preread.credential = (yield authCall(readCredential, [ctx, principal])) as string;
        credentialDigest = (yield authCall(secretDigest, [
          ctx,
          principal ? JSON.stringify([principal, preread.credential]) : preread.credential,
        ])) as string;
      }
      try {
        let epoch = "";
        let identity: CredentialIdentity | undefined;
        let pinnedIdentity: string | undefined;
        if (isOauth) {
          const provider = newProvider(ctx);
          const snapshot = (yield authCall(readGrant, [ctx, provider])) as { epoch: string; tokens?: OAuthTokens };
          epoch = snapshot.epoch;
          if (provider.isOperatorDisconnectedEpoch(epoch) || !snapshot.tokens) return preread;
          const snapshotIdentity = (yield authCall<string>(secretDigest, [
            ctx,
            JSON.stringify(snapshot.tokens),
          ])) as string;
          pinnedIdentity = snapshotIdentity;
          preread.oauth = { epoch, identity: snapshotIdentity };
          const bound = epoch;
          identity = Object.assign(
            authMethod((supplied?: { raw: string | null }) =>
              authFlow<string>(function* () {
                const current = (yield authInvoke(provider, "peekGrant", [supplied])) as {
                  epoch: string;
                  tokens?: OAuthTokens;
                };
                const digest =
                  current.epoch === bound && current.tokens
                    ? ((yield authCall<string>(secretDigest, [ctx, JSON.stringify(current.tokens)])) as string)
                    : undefined;
                if (digest !== snapshotIdentity) delete preread.oauth;
                return digest ?? `superseded:${crypto.randomUUID()}`;
              }),
            ),
            { source: { storage: provider.storage, key: oauthGrantKeys.grant } },
          );
        }
        if (opts.versionNegotiation !== "legacy") {
          const digest = (yield authCall(negotiationKey, [ctx, credentialDigest, epoch])) as string;
          yield authCall(prefetchCatalog, [
            ctx,
            id,
            (yield authCall(catalogConfigFor, [ctx])) as string,
            JSON.stringify([epoch, credentialDigest]),
            catalogSharing,
            pinnedIdentity,
            negotiationKeys.verdict(digest),
          ]);
          const prior = (yield authCall(readNegotiation, [ctx, digest])) as PriorDiscovery | undefined;
          preread.negotiation = { digest, prior };
          if (prior?.kind === "modern" && use === "list") return preread;
        }
        const cache = (yield authCall(catalogClientOptions, [
          ctx,
          id,
          (yield authCall(catalogConfigFor, [ctx])) as string,
          JSON.stringify([epoch, credentialDigest]),
          undefined,
          cacheOwner,
          catalogSharing,
          identity,
          true,
          pinnedIdentity,
        ])) as Awaited<ReturnType<typeof catalogClientOptions>>;
        if (use === "peek") {
          const entry = (yield authInvoke(cache, "peekTools", [ctx])) as CatalogPeekEntry | undefined;
          return entry ? { ...preread, peek: entry } : preread;
        }
        const result = (yield authInvoke(cache, "cachedTools", [ctx])) as ListToolsResult | undefined;
        if (result) return { tools: result.tools };
      } catch (error) {
        if (viewSignal(ctx).aborted) throw error;
        logFailure(ctx.logger, "catalog read failed", failureRecord({ connector: id }, error));
      }
      return preread;
    }),
  );

  const peeks = new WeakMap<object, { identity: string; read: Preread & { peek?: CatalogPeekEntry } }>();
  const peekCatalog = authMethod((ctx: ConnectorContext) =>
    authFlow<CatalogPeekEntry | undefined>(function* () {
      if (stateFor(ctx).authRequired) return undefined;
      const read = (yield authCall(readCatalog, [ctx, "peek"])) as Preread & { peek?: CatalogPeekEntry };
      if (read.peek?.search) return read.peek;
      peeks.set(ctx.requestScope ?? ctx, { identity: retainedCatalogIdentity(ctx), read });
      return read.peek;
    }),
  );
  const readStoredCredential = authMethod((ctx: ConnectorContext) =>
    authFlow<void>(function* () {
      if (credentialAuth && ctx.credential) yield authInvoke(ctx.credential, "get", []);
      else if (isOauth) yield authCall(readGrant, [ctx, newProvider(ctx)]);
    }),
  );
  const cachedCatalog = authMethod((ctx: ConnectorContext) =>
    authFlow<Preread & { tools?: Tool[] }>(function* () {
      const scope = ctx.requestScope ?? ctx;
      const handed = peeks.get(scope);
      peeks.delete(scope);
      if (!handed || handed.identity !== retainedCatalogIdentity(ctx))
        return (yield authCall(readCatalog, [ctx, "list"])) as Preread & { tools?: Tool[] };
      const { peek, ...preread } = handed.read;
      if (!peek || peek.expiresAt <= Date.now()) return preread;
      observeCatalogFetch(ctx, peek.fetchedAt);
      observeCatalogExpiry(
        ctx,
        "tools/list",
        typeof peek.result.ttlMs === "number" ? peek.result.ttlMs : peek.expiresAt - peek.fetchedAt,
        peek.expiresAt,
      );
      return { tools: peek.result.tools };
    }),
  );

  const ensureConnected = authMethod((ctx: ConnectorContext, state: ConnectionState, preread?: Preread) =>
    authFlow<Client>(function* () {
      let joined = state.connecting;
      if (joined) connectingWaiters.set(joined, (connectingWaiters.get(joined) ?? 0) + 1);
      const leave = () => {
        if (!joined) return;
        const remaining = (connectingWaiters.get(joined) ?? 1) - 1;
        if (remaining > 0) connectingWaiters.set(joined, remaining);
        else {
          connectingWaiters.delete(joined);
          if (ctx.signal?.aborted && state.connecting === joined) closeHalf(state);
        }
      };
      try {
        if (state.authRequired) {
          throw rt.authRequiredError(ctx);
        }
        const admitted = state.admittedEpoch;
        state.admittedEpoch = null;
        let oauthGeneration: string | undefined;
        if (isOauth && (state.client || state.connecting)) {
          const provider = newProvider(ctx, state, openRequest(ctx.requestScope ?? ctx).signal);
          oauthGeneration =
            admitted ??
            ((yield authView(
              ctx,
              authMethod(() => authInvoke(provider, "liveEpoch", []) as Effect.Effect<string, unknown>),
            )) as string);
          if (provider.isOperatorDisconnectedEpoch(oauthGeneration)) {
            closeHalf(state);
            throw rt.operatorDisconnectedError();
          }
        }
        if (state.client && oauthGeneration !== undefined && state.connectedGeneration !== null) {
          if (isClosed(state)) throw rt.scopeEndedError();
          if (oauthGeneration !== state.connectedGeneration) {
            closeHalf(state);
          }
        }
        let credentialValue: string | null = null;
        let credentialFramed: string | null = null;
        let credentialDigest: string | null = null;
        const principal = principalPolicy
          ? requestPrincipalFor(
              principalPolicy,
              ctx,
              (reason) => new rt.CredentialRequiredError(`Connector "${id}" ${reason}.`),
            )
          : undefined;
        if (credentialAuth || requestAuth) {
          credentialValue = preread?.credential ?? ((yield authCall(readCredential, [ctx, principal])) as string);
          credentialFramed = credentialHeaderValue(rt.framingFor(principal).scheme, credentialValue);
          credentialDigest = (yield authCall(secretDigest, [
            ctx,
            principal ? JSON.stringify([principal, credentialValue]) : credentialValue,
          ])) as string;
          if (
            (state.client || state.connecting) &&
            state.credentialDigest !== null &&
            state.credentialDigest !== credentialDigest
          ) {
            const observedConnection = state.client ?? state.connecting;
            const currentCredential = (yield authCall(readCredential, [ctx, principal])) as string;
            if (isClosed(state)) throw rt.scopeEndedError();
            if (currentCredential !== credentialValue || (state.client ?? state.connecting) !== observedConnection) {
              throw resendAdvice(
                new ConnectorCallError("connector_call_failed", "The downstream credential changed while connecting.", {
                  retryable: true,
                }),
                "; retry the operation",
              );
            }
            closeHalf(state);
          }
        }
        viewSignal(ctx).throwIfAborted();
        if (isClosed(state)) throw rt.scopeEndedError();
        if (state.client && rt.eraRefused.has(state.client)) closeHalf(state);
        if (state.client) return state.client;
        const attempt =
          state.connecting ??
          startConnect(
            ctx,
            state,
            credentialValue,
            credentialFramed,
            credentialDigest,
            principal,
            preread?.negotiation,
            preread?.oauth ?? (admitted === null ? undefined : { epoch: admitted }),
          );
        if (joined !== attempt) {
          leave();
          joined = attempt;
          connectingWaiters.set(attempt, (connectingWaiters.get(attempt) ?? 0) + 1);
        }
        const client = (yield authCall(waitForConnection, [attempt, ctx.signal])) as Client;
        if (isClosed(state)) throw rt.scopeEndedError();
        return client;
      } finally {
        leave();
      }
    }),
  );

  const startConnect = (
    ctx: ConnectorContext,
    state: ConnectionState,
    credentialValue: string | null,
    credentialFramed: string | null,
    credentialDigest: string | null,
    principal: RequestPrincipal | undefined,
    negotiation: Preread["negotiation"],
    observed: ObservedGrant | undefined,
  ): Deferred.Deferred<Client, unknown> => {
    const attempt = Deferred.makeUnsafe<Client, unknown>();
    state.connecting = attempt;
    state.credentialDigest = credentialDigest;
    detach(
      connect(ctx, state, attempt, credentialValue, credentialFramed, principal, negotiation, observed).pipe(
        Effect.provideService(RequestScope, Context.get(viewServices(ctx), RequestScope)),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (state.connecting === attempt) state.connecting = null;
            Deferred.doneUnsafe(attempt, exit);
          }),
        ),
      ),
    );
    return attempt;
  };

  const connect = (
    ctx: ConnectorContext,
    state: ConnectionState,
    attempt: Deferred.Deferred<Client, unknown>,
    credentialValue: string | null,
    credentialFramed: string | null,
    principal: RequestPrincipal | undefined,
    negotiation: Preread["negotiation"],
    observed: ObservedGrant | undefined,
  ): Effect.Effect<Client, unknown> => {
    const handshakeAbort = new AbortController();
    ctx = deriveContext(ctx, { signal: handshakeAbort.signal });
    const owned = () => state.connecting === attempt && !isClosed(state);
    return Effect.gen(function* () {
      const connectionAbort = new AbortController();
      const lease = Scope.forkUnsafe(state.scope);
      const held: { client: Client | null; transport: Transport | null } = {
        client: null,
        transport: null,
      };
      yield* Scope.addFinalizer(
        lease,
        Effect.sync(() => handshakeAbort.abort()).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (!held.transport) connectionAbort.abort();
              return rt.closeConnection(held.client, held.transport, ctx.logger);
            }),
          ),
          Effect.ensuring(Effect.sync(() => connectionAbort.abort())),
        ),
      );
      state.lease = lease;
      return yield* Effect.gen(function* () {
        const provider = isOauth ? newProvider(ctx, undefined, connectionAbort.signal) : null;
        const genAtStart = provider
          ? observed
            ? provider.bindObservedEpoch(observed.epoch)
            : yield* promised(authMethod(() => authInvoke(provider, "beginFlow", []) as Effect.Effect<string, unknown>))
          : "";
        if (!owned()) return yield* Effect.fail(rt.scopeEndedError());
        if (provider) state.attemptProvider = provider;
        if (provider?.isOperatorDisconnectedEpoch(genAtStart)) {
          return yield* Effect.fail(rt.operatorDisconnectedError());
        }
        const negotiationDigest = yield* promised(
          authMethod(
            () => authCall(negotiationKey, [ctx, state.credentialDigest, genAtStart]) as Effect.Effect<string, unknown>,
          ),
        );
        let prior =
          opts.versionNegotiation === "legacy"
            ? undefined
            : negotiation?.digest === negotiationDigest
              ? negotiation.prior
              : yield* promised(
                  authMethod(
                    () =>
                      authCall(readNegotiation, [ctx, negotiationDigest]) as Effect.Effect<
                        PriorDiscovery | undefined,
                        unknown
                      >,
                  ),
                );
        if (!owned()) return yield* Effect.fail(rt.scopeEndedError());
        const catalogConfig = yield* promised(
          authMethod(() => authCall(catalogConfigFor, [ctx]) as Effect.Effect<string, unknown>),
        );
        const cacheOptions = yield* promised(
          authMethod(
            () =>
              authCall(catalogClientOptions, [
                ctx,
                id,
                catalogConfig,
                JSON.stringify([genAtStart, state.credentialDigest]),
                connectionAbort.signal,
                cacheOwner,
                catalogSharing,
                provider ? catalogIdentityFor(ctx, provider) : undefined,
                false,
                observed?.identity,
              ]) as Effect.Effect<Awaited<ReturnType<typeof catalogClientOptions>>, unknown>,
          ),
        );
        if (!owned()) return yield* Effect.fail(rt.scopeEndedError());
        const handshakeBinding = yield* promised(
          authMethod(() => authInvoke(cacheOptions, "bindListing", [ctx, { credentialIdentity: undefined }])),
        ).pipe(Effect.catch(() => Effect.succeed(undefined)));
        if (!owned()) return yield* Effect.fail(rt.scopeEndedError());
        const fenceHandshake = authMethod(() =>
          authFlow<void>(function* () {
            let credentialIdentity: string | undefined;
            if (provider) {
              if (!provider.observedTokens || provider.observed?.epoch !== genAtStart) return;
              credentialIdentity = yield authCall<string>(secretDigest, [ctx, JSON.stringify(provider.observedTokens)]);
            }
            (yield authInvoke(cacheOptions, "fenceTools", [
              ctx,
              { ...(handshakeBinding as ListingBinding), credentialIdentity },
            ])) as void;
          }),
        );
        const makeClient = () => {
          const {
            intake: _intake,
            completeCatalogRefresh: _refresh,
            withListing: _listing,
            currentContext: _context,
            cachedTools: _cached,
            ...clientOptions
          } = cacheOptions;
          const client = new Client(
            { name: "connecta", version: CONNECTA_VERSION },
            {
              ...clientOptions,
              listMaxPages: MAX_TOOL_PAGES,
              versionNegotiation: {
                mode: opts.versionNegotiation ?? "auto",
              },
              capabilities: {
                ...downstreamInputCapabilities(ctx.requestScope ?? ctx),
                ...(skillsEnabled ? { extensions: { [SKILLS_EXTENSION]: {} } } : {}),
              },
              inputRequired: { autoFulfill: false },
            },
          );
          rt.installCatalogIntake(client, ctx, cacheOptions);
          return client;
        };
        let c = makeClient();
        let sentMessage = false;
        const countSends = (transport: Transport): Transport => {
          const send = transport.send.bind(transport);
          transport.send = (...args) => {
            sentMessage = true;
            return send(...args);
          };
          return transport;
        };
        let t = countSends(
          rt.buildTransport(ctx, provider, credentialFramed, connectionAbort.signal, credentialValue, false, principal),
        );
        if (!owned()) {
          held.transport = t;
          return yield* Effect.fail(rt.scopeEndedError());
        }
        state.transport = t;
        held.transport = t;
        recordWireErrors(t, () => observeCatalogChange(ctx, id, connectionAbort.signal, cacheOwner));
        yield* promised(
          authMethod(() =>
            authFlow<void>(function* () {
              try {
                (yield authInvoke(c, "connect", [
                  t,
                  { signal: handshakeAbort.signal, ...(prior ? { prior } : {}) },
                ])) as void;
              } catch (error) {
                const refused =
                  prior?.kind === "legacy" &&
                  error instanceof SdkHttpError &&
                  error.status >= 400 &&
                  error.status < 500 &&
                  !AUTH_OR_THROTTLE.includes(error.status);
                if (
                  !owned() ||
                  handshakeAbort.signal.aborted ||
                  (!refused &&
                    (prior ||
                      opts.versionNegotiation === "legacy" ||
                      !(error instanceof SdkHttpError) ||
                      error.code !== SdkErrorCode.EraNegotiationFailed ||
                      error.status < 500 ||
                      error.status >= 600))
                )
                  throw error;
                c = makeClient();
                t = countSends(
                  rt.buildTransport(
                    ctx,
                    provider,
                    credentialFramed,
                    connectionAbort.signal,
                    credentialValue,
                    false,
                    principal,
                  ),
                );
                state.transport = held.transport = t;
                recordWireErrors(t, () => observeCatalogChange(ctx, id, connectionAbort.signal, cacheOwner));
                if (refused) prior = undefined;
                (yield authInvoke(c, "connect", [
                  t,
                  { signal: handshakeAbort.signal, ...(refused ? {} : { prior: { kind: "legacy" } }) },
                ])) as void;
              }
            }),
          ),
        ).pipe(
          Effect.mapError((err) =>
            rt.atMcpBoundary(
              ctx,
              rt.withoutCredential(ctx, err, credentialValue, credentialFramed),
              "MCP handshake",
              t,
              [connectionAbort.signal, handshakeAbort.signal],
            ),
          ),
          Effect.tapError((error) =>
            handshakeBinding && (requiresAuthorization(error) || isAccessRefusal(error))
              ? promised(fenceHandshake).pipe(Effect.catch(() => Effect.void))
              : Effect.void,
          ),
        );
        held.client = c;
        if (!owned()) return yield* Effect.fail(rt.scopeEndedError());
        if (provider && sentMessage) {
          const generation = yield* promised(
            authMethod(() => authInvoke(provider, "liveEpoch", []) as Effect.Effect<string, unknown>),
          ).pipe(Effect.mapError((error) => (owned() ? error : rt.scopeEndedError())));
          if (!owned()) return yield* Effect.fail(rt.scopeEndedError());
          if (generation !== genAtStart) {
            return yield* Effect.fail(
              new UnauthorizedError("Connector was re-authorized during connect; reconnect required."),
            );
          }
        }
        state.client = c;
        if (provider) connectedProviders.set(c, provider);
        state.connectedGeneration = genAtStart;
        state.authRequired = false;
        const discover = c.getDiscoverResult();
        const era = discover ? rt.eraRefusals.get(t) : undefined;
        if (era)
          era.refused = () => {
            era.refused = undefined;
            rt.eraRefused.add(c);
            return forgetNegotiation(ctx, negotiationDigest);
          };
        if (!prior)
          yield* promised(
            authMethod(
              () =>
                authCall(storeNegotiation, [
                  ctx,
                  negotiationDigest,
                  discover ? { kind: "modern", discover } : { kind: "legacy" },
                ]) as Effect.Effect<void, unknown>,
            ),
          );
        if (!owned()) return yield* Effect.fail(rt.scopeEndedError());
        return c;
      }).pipe(
        Effect.catchDefect(Effect.fail),
        Effect.catch((err) => {
          if (owned()) {
            state.lease = null;
            state.transport = null;
            if (requiresAuthorization(err)) state.authRequired = true;
            const release = Scope.closeUnsafe(lease, Exit.void);
            if (release) retainCleanup(state, release);
          } else {
            retainCleanup(state, rt.closeConnection(held.client, held.transport, ctx.logger));
          }
          if (err instanceof UnauthorizedError) {
            return Effect.fail(carryFailureFacts(err, rt.authRequiredError(ctx)));
          }
          return Effect.fail(rt.withoutCredential(ctx, err, credentialValue, credentialFramed));
        }),
      );
    });
  };
  return {
    entryFor,
    newProvider,
    isClosed,
    refreshCoordinatorFor,
    closeHalf,
    connectedProviders,
    stateFor,
    ensureConnected,
    requestOptions,
    cachedCatalog,
    peekCatalog,
    readStoredCredential,
    cacheOwner,
    retire,
    states,
  };
}
