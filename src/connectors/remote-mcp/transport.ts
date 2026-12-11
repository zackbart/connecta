import { authView } from "../../auth/native-call.js";
import { authFlow, authCall, authInvoke, authValue, authMethod, authCatch } from "../../auth/native.js";
import { isOAuthCredentialRequest } from "../../auth/oauth-token-response.js";
import { deriveContext } from "../../derived-context.js";
import { DownstreamResponseBytes, operationContext, viewServices, viewSignal } from "../../runtime/call.js";
import { trackRemoteClientRequest } from "../../auth/downstream-client-metadata.js";
import { Client, SdkHttpError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { FetchLike, JSONRPCMessage, Transport } from "@modelcontextprotocol/client";
import { Deferred, Duration, Effect, Exit } from "effect";
import {
  codeExchangeResponse,
  earlyRenewalFetch,
  KvOAuthProvider,
  OAuthRequestNotSentError,
} from "../../auth/downstream-oauth.js";
import { byteReadResponse } from "../../byte-read-response.js";
import { sentSecretsFor } from "../../sent-secrets.js";
import { MAX_SERIALIZED_CATALOG_BYTES } from "../../catalog-limits.js";
import { ConnectorCallError } from "../../errors.js";
import { attachFailureFacts, failureRecord, labelErrorClass, logFailure } from "../../operator-record.js";
import { learnedUrlRefusal } from "../../url-safety.js";
import { RequestScope } from "../../runtime/request-scope.js";
import { boundedMcpBody } from "./bounded-body.js";
import { Context } from "effect";
import { downstreamWriteContinuation } from "../../downstream-input-context.js";
import type { RequestPrincipal } from "../../request-token.js";
import {
  learnedDestination,
  type LearnedRequestInit,
  guardedTransport,
  sendGuarded,
  sendCredentialPost,
} from "../../guarded-transport.js";
import {
  assertDispatchTime,
  dispatchProviderRequest,
  recordCallRequestSent,
  recordProviderResponse,
  knownProviderFailure,
  providerRequest,
  renewedAfterUnauthorized,
  type ProviderRequest,
} from "../../provider-call.js";
import { recordRequestField } from "../../provider-call-facts.js";
import type { ConnectorContext, Logger } from "../../types.js";
import { AUTH_OR_THROTTLE, errorBodyText, jsonRpcErrorBody, keepsModernVerdict, promised } from "./errors.js";
import type { RemoteMcpRuntime, RemoteMcpShared } from "./runtime.js";
import { MAX_SKILL_READ_RPC_BYTES, boundedSkillResponse, skillObject } from "./resources.js";
import { redirectSafeFetch } from "../remote-mcp.js";
import { bestEffort } from "../../failure.js";

const TERMINATE_SESSION_BUDGET_MS = 1_000;

/**
 * How long the local close gets after the DELETE: the second of the two
 * seconds the core's deferred scope-close tail allows (see
 * `src/runtime/connector-scope.ts`). The SDK's own transports close at once;
 * this bounds one that never does.
 */
export const LOCAL_CLOSE_BUDGET_MS = 1_000;

function terminateSession(transport: Transport, logger: Logger, connectorId: string): Effect.Effect<void> {
  const terminate = (transport as Transport & { terminateSession?: () => Promise<void> }).terminateSession;
  if (typeof terminate !== "function") return Effect.void;
  const warn = (log: () => void) =>
    Effect.sync(() => {
      bestEffort(log);
    });
  return Effect.raceAllFirst([
    promised(
      authMethod(() => authInvoke(Reflect, "apply", [terminate, transport, []]) as Effect.Effect<void, unknown>),
    ).pipe(
      Effect.catch((error) =>
        warn(() =>
          logFailure(
            logger,
            "session termination refused or failed; the downstream session may remain until its provider timeout",
            failureRecord(
              { connector: connectorId },
              error instanceof SdkHttpError ? attachFailureFacts(error, { httpStatus: error.status }) : error,
            ),
          ),
        ),
      ),
    ),
    Effect.sleep(Duration.millis(TERMINATE_SESSION_BUDGET_MS)).pipe(
      Effect.andThen(
        warn(() =>
          logger.warn(
            `[connecta] connector "${connectorId}" session termination was not ` +
              `acknowledged within ${TERMINATE_SESSION_BUDGET_MS} ms; the ` +
              "downstream may still finish the headers-only DELETE, otherwise " +
              "the session will remain until its provider timeout.",
          ),
        ),
      ),
    ),
  ]);
}

function closeLocally(client: Client | null, transport: Transport | null): Effect.Effect<void> {
  if (!client && !transport) return Effect.void;
  return Effect.raceAllFirst([
    promised(
      authMethod(
        () =>
          (client ? authInvoke(client, "close", []) : authValue(() => transport?.close())) as Effect.Effect<
            void | undefined,
            unknown
          >,
      ),
    ).pipe(Effect.ignore),
    Effect.sleep(Duration.millis(LOCAL_CLOSE_BUDGET_MS)),
  ]);
}
export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class RemoteMcpDestinationError extends OAuthRequestNotSentError {
  constructor(connectorId: string, reason: string) {
    super(
      "connector_call_failed",
      `Connector "${connectorId}" refused an OAuth URL the downstream advertised: ${reason}.`,
    );
    this.name = "RemoteMcpDestinationError";
  }
}
labelErrorClass(RemoteMcpDestinationError, "RemoteMcpDestinationError");

/**
 * Refuse, before any request leaves, a URL the downstream taught the OAuth
 * flow that points somewhere connecta must not go (see `url-safety.ts`).
 *
 * The SDK learns authorization-server, token, and registration URLs from the
 * downstream's own metadata and fetches them through the transport's fetch,
 * so this sits below the refresh coordinator on both send paths. Resource
 * redirects stay same-origin; credential-bearing token requests bypass the
 * redirect wrapper. The typed local refusal proves that this guard sent nothing;
 * failures after an HTTP dispatch keep their permanent ambiguous verdict.
 */
export function learnedUrlSafeFetch(connectorId: string, configured: URL, baseFetch: FetchLike): FetchLike {
  return authMethod((input: string | URL, init: RequestInit | undefined) =>
    authFlow<Response>(function* () {
      let target = new URL(input);
      for (let hop = 0; hop < 10; hop++) {
        const reason = learnedUrlRefusal(configured, target);
        if (reason !== undefined) throw new RemoteMcpDestinationError(connectorId, reason);
        const marked: LearnedRequestInit = { ...init, redirect: "manual", [learnedDestination]: configured };
        const response = (yield authCall(baseFetch, [target, marked])) as Response;
        if (
          !REDIRECT_STATUSES.has(response.status) ||
          !response.headers.has("location") ||
          (init?.method ?? "GET").toUpperCase() !== "GET"
        )
          return byteReadResponse(response);
        const location = response.headers.get("location")!;
        void response.body?.cancel().catch(() => {});
        const redirected = new URL(location, target);
        if (redirected.origin !== target.origin)
          throw new RemoteMcpDestinationError(connectorId, "cross-origin redirect refused");
        target = redirected;
      }
      throw new RemoteMcpDestinationError(connectorId, "redirect limit exceeded");
    }),
  );
}

/** Set while a connection rests on a modern verdict; see `eraRefusals`. */
export interface EraRefusal {
  refused?: (() => Promise<void>) | undefined;
}
/**
 * One logical `tools/call` as its requests meet the wire. The pinned SDK can
 * send one call more than once: after a 401 it renews the grant and resends
 * the message, a redirect hop sends its body again, and a `HeaderMismatch`
 * answer makes `callTool` relist and send the call again under a new JSON-RPC
 * id. So a write is held to one send by its call, never by any one message
 * (INV-9). Reads keep the SDK's recoveries.
 */
export interface CallDispatch {
  /** At most one request for this call may leave connecta. */
  write: boolean;
  /** Source policy requires write outcome accounting even when served as a read. */
  sourceWrite: boolean;
  /** A request for this call was handed to fetch; no other one may be. */
  sent: boolean;
  /** The answer was a 401, so the SDK renews the grant and resends. */
  unauthorized: boolean;
  /** The answer was a redirect, whose next hop would send the write again. */
  redirected: boolean;
  /** An HTTP refusal without a JSON-RPC error body, perhaps a gateway's after the server acted. */
  ambiguous?: boolean;
  /** A further send of this call was stopped before it left. */
  resendRefused: boolean;
  /** Its answer passed the response byte bound and was not read; the call fails with this. */
  tooLarge?: DownstreamResponseTooLargeError;
  /**
   * Its entry in the call's ledger and logical call, recorded as it leaves
   * and is answered, with the context it was called under. A read is
   * auxiliary there: it cannot be the write.
   */
  request?: { entry: ProviderRequest; ctx: ConnectorContext };
  /** The `Authorization` its one send carried, for a renewal to be compared with. */
  authorization?: string | null;
}

const DISPATCH = Symbol("connecta.dispatch");

export function newDispatch(write: boolean, sourceWrite: boolean): CallDispatch {
  return { write, sourceWrite, sent: false, unauthorized: false, redirected: false, resendRefused: false };
}

export function withDispatch<T extends object>(params: T, dispatch: CallDispatch): T {
  Object.defineProperty(params, DISPATCH, { value: dispatch, enumerable: true });
  return params;
}

function dispatchOf(params: unknown): CallDispatch | undefined {
  return params !== null && typeof params === "object"
    ? (params as { [DISPATCH]?: CallDispatch })[DISPATCH]
    : undefined;
}

function resendRefused(dispatch: CallDispatch): ConnectorCallError {
  dispatch.resendRefused = true;
  return new ConnectorCallError("connector_call_failed", "This write was already sent once; it was not sent again.", {
    retryable: false,
    writeOutcome: "unknown",
  });
}

/**
 * An MCP answer past its byte bound, never read further. A `tools/call` was
 * sent and answered, so a write's outcome is unknown.
 */
class DownstreamResponseTooLargeError extends ConnectorCallError {
  constructor(connectorId: string, answered: string, limit: number, call: "read" | "write" | undefined) {
    super(
      "connector_call_failed",
      `Connector "${connectorId}"'s MCP server answered ${answered} with more than ${limit} bytes; connecta stopped reading.` +
        (call === "write"
          ? " The write was sent, so whether it took effect is unknown: check the target before repeating it."
          : call
            ? " Narrow the call (filters, fields, pagination or a smaller range) and call again."
            : ""),
      { retryable: false, ...(call === "write" ? { writeOutcome: "unknown" as const } : {}) },
    );
  }
}
labelErrorClass(DownstreamResponseTooLargeError, "DownstreamResponseTooLargeError");

interface PendingRequest {
  rpcId: string | number;
  answered: string;
  limit: number;
  call: "read" | "write" | undefined;
  flight: CallDispatch | undefined;
  eventId?: string;
}

function missingDispatch(): ConnectorCallError {
  return new ConnectorCallError(
    "connector_call_failed",
    "The downstream call lost its dispatch record and cannot be proven read-only. It was not sent; whether an earlier write took effect is unknown. Check the target before repeating it.",
    { retryable: false, writeOutcome: "unknown" },
  );
}

/** One connector's transports, sent-secret tracking and session close. */
export function remoteMcpTransport(
  rt: RemoteMcpRuntime,
): Pick<
  RemoteMcpShared,
  "trackSentRequest" | "eraRefused" | "closeConnection" | "buildTransport" | "eraRefusals" | "earlyRenewals"
> {
  const {
    extraHeaders,
    opts,
    isOauth,
    customFetch,
    id,
    customSender,
    requestToken,
    skillsEnabled,
    credentialAuth,
    requestAuth,
  } = rt;
  const earlyRenewals = new WeakMap<Transport, (due: string, signal: AbortSignal | undefined) => Promise<void>>();
  const resourceValues = new Set(Object.values(extraHeaders ?? {}));
  const withoutResourceHeaders = (input: RequestInfo | URL, init?: RequestInit): RequestInit | undefined => {
    if (!extraHeaders) return init;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    for (const [name, value] of Object.entries(extraHeaders)) if (headers.get(name) === value) headers.delete(name);
    const mirrored: string[] = [];
    for (const [name, value] of headers)
      if (name.startsWith("mcp-param-") && resourceValues.has(value)) mirrored.push(name);
    for (const name of mirrored) headers.delete(name);
    return { ...init, headers };
  };
  const trackSentRequest = (ctx: ConnectorContext, input: RequestInfo | URL, init?: RequestInit): void => {
    init?.signal?.throwIfAborted();
    const secrets = sentSecretsFor(ctx);
    const tracked = withoutResourceHeaders(input, init);
    if (opts.auth?.type === "oauth") trackRemoteClientRequest(secrets, input, tracked);
    else secrets.request(input, tracked);
  };

  const buildTransport = (
    ctx: ConnectorContext,
    provider: KvOAuthProvider | null,
    credentialFramed: string | null = null,
    signal: AbortSignal | undefined = viewSignal(ctx, true),
    credentialValue: string | null = null,
    codeExchangeStaysWithRequest = false,
    principal: RequestPrincipal | undefined = undefined,
  ): Transport => {
    const resourceInit = (input: RequestInfo | URL, init?: RequestInit): RequestInit | undefined => {
      if (!extraHeaders) return init;
      const target = new URL(input instanceof Request ? input.url : String(input));
      const resource = new URL(opts.url);
      if (target.origin !== resource.origin || target.pathname !== resource.pathname) return init;
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
      return { ...init, headers };
    };
    const responseOwner = Context.get(viewServices(ctx), RequestScope);
    const responseBytes = Context.get(viewServices(ctx), DownstreamResponseBytes);
    const initiatingSignal = ctx.signal;
    ctx = deriveContext(operationContext(ctx), signal ? { signal } : {});
    if (opts._transportFactory) return opts._transportFactory(ctx);
    const url = new URL(opts.url);
    const untrackedRead = (params: unknown): boolean => {
      if (!skillObject(params) || typeof params.name !== "string") return false;
      let read = false;
      for (const [dispatch, name] of rt.entryFor(ctx).dispatches) {
        if (name !== params.name) continue;
        if (dispatch.write) return false;
        read = true;
      }
      return read;
    };
    const flights = new Map<string | number, CallDispatch>();
    const pending = new Map<string | number, PendingRequest>();
    const byEventId = new Map<string, PendingRequest>();
    const answered = (rpcId: unknown) => {
      const request = pending.get(rpcId as string | number);
      if (!request) return;
      pending.delete(request.rpcId);
      if (request.eventId !== undefined) byEventId.delete(request.eventId);
    };
    let fenced = false;
    const era: EraRefusal = {};
    const trackedFetch: FetchLike = authMethod((input: string | URL, init: RequestInit | undefined) =>
      authFlow<Response>(function* () {
        let rpc: unknown;
        if (typeof init?.body === "string") {
          try {
            rpc = JSON.parse(init.body);
          } catch {}
        }
        const toolCall = init?.method === "POST" && skillObject(rpc) && rpc.method === "tools/call" ? rpc : undefined;
        const writeContinuation = downstreamWriteContinuation(ctx.requestScope ?? ctx) && toolCall !== undefined;
        const flight =
          toolCall && (typeof toolCall.id === "string" || typeof toolCall.id === "number")
            ? flights.get(toolCall.id)
            : undefined;
        if (toolCall && !flight && !untrackedRead(toolCall.params)) throw missingDispatch();
        const credentialPost =
          isOauth && (init?.method ?? "GET").toUpperCase() === "POST" && (!skillObject(rpc) || rpc.jsonrpc !== "2.0");
        const transportRequest =
          !credentialPost && new Headers(init?.headers).get("accept")?.includes("text/event-stream") === true;
        const lastEventId = init?.method === "GET" ? new Headers(init.headers).get("last-event-id") : null;
        const resumedRequest = lastEventId === null ? undefined : byEventId.get(lastEventId);
        // Upstream: https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/packages/client/src/client/streamableHttp.ts#L666-L677 the client takes a 405 to its standing GET as no stream, without an error and with nothing to reopen
        if (fenced && transportRequest && init?.method === "GET" && !resumedRequest)
          return new Response(null, { status: 405 });
        if (isOauth && !credentialPost && new URL(input).href === url.href) {
          const authorization = new Headers(init?.headers).get("authorization");
          if ((provider?.allowAuthorization !== true || toolCall) && !authorization)
            throw knownProviderFailure(
              rt.authRequiredError(ctx),
              flight?.sent ? undefined : (flight?.request?.entry ?? providerRequest(ctx, true, id)),
            );
        }
        const sender = flight?.write
          ? (customSender ?? guardedTransport(true))
          : (init as LearnedRequestInit | undefined)?.[learnedDestination]
            ? guardedTransport(false)
            : undefined;
        if (flight?.write) {
          if (flight.sent) {
            if (flight.request && flight.authorization)
              renewedAfterUnauthorized(
                flight.request.entry,
                flight.authorization,
                new Headers(init?.headers).get("authorization") ?? flight.authorization,
              );
            throw resendRefused(flight);
          }
          flight.authorization = new Headers(init?.headers).get("authorization");
        }
        const request = flight?.request;
        if (request?.entry.dispatched)
          request.entry = providerRequest(request.ctx, !flight?.write, request.entry.provider, {
            method: init?.method ?? "GET",
          });
        const entry = request?.entry;
        const dispatch = () => {
          if (request) assertDispatchTime(request.ctx, request.entry.provider);
          if (flight?.write) {
            if (flight.sent) throw resendRefused(flight);
            flight.sent = true;
          }
          if (request && entry) {
            if (flight?.sourceWrite) recordRequestField(entry, "sourceWrite", true);
            dispatchProviderRequest(request.ctx, entry, init?.headers, init?.method ?? "GET");
            recordCallRequestSent(request.ctx);
          }
        };
        trackSentRequest(ctx, input, init);
        let response = (yield authValue(() => {
          const pending = credentialPost
            ? sendCredentialPost(input, init ?? {}, dispatch)
            : sender
              ? sendGuarded(
                  sender,
                  new URL(input instanceof Request ? input.url : String(input)),
                  { ...init, redirect: "manual" },
                  dispatch,
                )
              : (() => {
                  dispatch();
                  const send = customFetch ?? fetch;
                  return writeContinuation ? send(input, { ...init, redirect: "manual" }) : send(input, init);
                })();
          return pending.then((response) => {
            const dispose = (response as Response & Partial<Disposable>)[Symbol.dispose];
            if (dispose) responseOwner.own(() => dispose.call(response));
            if (entry) recordProviderResponse(entry, response.status);
            if (flight?.write) {
              if (response.status === 401) flight.unauthorized = true;
              else if (REDIRECT_STATUSES.has(response.status)) flight.redirected = true;
            }
            if (init?.signal?.aborted || request?.ctx.signal?.aborted) void response.body?.cancel().catch(() => {});
            return response;
          });
        })) as Response;
        if (
          transportRequest &&
          !(skillsEnabled && skillObject(rpc) && (rpc.method === "skills/list" || rpc.method === "resources/read"))
        ) {
          let request = resumedRequest;
          if (
            !request &&
            skillObject(rpc) &&
            typeof rpc.method === "string" &&
            (typeof rpc.id === "string" || typeof rpc.id === "number")
          ) {
            const tool = toolCall && skillObject(toolCall.params) ? `"${String(toolCall.params.name)}"` : undefined;
            const created: PendingRequest = {
              rpcId: rpc.id,
              answered: tool ?? rpc.method,
              limit: rpc.method.endsWith("/list")
                ? Math.max(responseBytes, MAX_SERIALIZED_CATALOG_BYTES)
                : responseBytes,
              call: tool === undefined ? undefined : flight?.write ? "write" : "read",
              flight,
            };
            request = created;
            const answerCanCarryResponse = response.ok && response.status !== 202 && response.status !== 204;
            if (answerCanCarryResponse) {
              pending.set(created.rpcId, created);
              if (pending.size > 1024) answered(pending.keys().next().value);
            }
          }
          const limit = request?.limit ?? responseBytes;
          response = boundedMcpBody(response, {
            limit,
            rpcId: request?.rpcId,
            exceeded: () => {
              if (!request) {
                if (!fenced)
                  logFailure(
                    ctx.logger,
                    "downstream standing stream passed its byte bound and is closed for this connection",
                    failureRecord({ connector: id }),
                  );
                fenced = true;
                return new DownstreamResponseTooLargeError(id, "its standing stream", limit, undefined);
              }
              answered(request.rpcId);
              const error = new DownstreamResponseTooLargeError(id, request.answered, limit, request.call);
              if (request.flight) request.flight.tooLarge = error;
              return error;
            },
            onEventId:
              request &&
              ((eventId) => {
                if (request.eventId !== undefined) byEventId.delete(request.eventId);
                request.eventId = eventId;
                if (pending.get(request.rpcId) === request) byEventId.set(eventId, request);
              }),
          });
        }
        const refused = response.status === 400 ? era.refused : undefined;
        if (
          (flight?.write || refused) &&
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 408 &&
          !AUTH_OR_THROTTLE.includes(response.status)
        ) {
          const lifetimes = [init?.signal ?? undefined, request?.ctx.signal, signal];
          const text = (yield authCall(errorBodyText, [response, lifetimes])) as string | undefined;
          const ended = lifetimes.find((lifetime) => lifetime?.aborted);
          if (ended) {
            void response.body?.cancel().catch(() => {});
            throw ended.reason;
          }
          const error = jsonRpcErrorBody(text);
          if (flight?.write && !error) flight.ambiguous = true;
          if (
            refused &&
            text !== undefined &&
            !keepsModernVerdict(error, new Headers(init?.headers).get("mcp-protocol-version"))
          )
            (yield authCall(refused, [])) as void;
        }
        if (response.status === 401 && requestToken?.invalidate && credentialValue !== null) {
          (yield authCatch(
            authInvoke(
              requestToken,
              "invalidate",
              principal ? [credentialValue, ctx, Object.freeze({ principal })] : [credentialValue, ctx],
            ),
            () => {},
          )) as void;
        }
        if (credentialPost && !isOAuthCredentialRequest(init) && REDIRECT_STATUSES.has(response.status)) {
          (yield authCatch(
            authValue(() => response.body?.cancel()),
            () => {},
          )) as void | undefined;
          throw new ConnectorCallError(
            "connector_call_failed",
            "OAuth registration endpoint redirected; the request was not repeated.",
            { retryable: false },
          );
        }
        if (writeContinuation && (response.status === 401 || (response.status >= 300 && response.status < 400))) {
          (yield authCatch(
            authValue(() => response.body?.cancel()),
            () => {},
          )) as void | undefined;
          if (response.status === 401) throw rt.authRequiredError(ctx);
          throw new ConnectorCallError(
            "connector_call_failed",
            "The downstream redirected a write continuation; it was not repeated.",
            { retryable: false, writeOutcome: "unknown" },
          );
        }
        if (flight?.redirected) {
          (yield authCatch(
            authValue(() => response.body?.cancel()),
            () => {},
          )) as void | undefined;
          throw new ConnectorCallError(
            "connector_call_failed",
            "The downstream answered this write with a redirect; it was not sent again.",
            { retryable: false, writeOutcome: "unknown" },
          );
        }
        if (skillsEnabled && skillObject(rpc) && (rpc.method === "skills/list" || rpc.method === "resources/read")) {
          return (yield authCall(boundedSkillResponse, [
            response,
            rpc.method === "skills/list" ? MAX_SERIALIZED_CATALOG_BYTES : MAX_SKILL_READ_RPC_BYTES,
            rpc.id,
            init?.signal,
          ])) as Response;
        }
        return response;
      }),
    );
    const guardedFetch = redirectSafeFetch(
      id,
      opts.redirects,
      credentialFramed === null
        ? trackedFetch
        : authMethod((input: string | URL, init: RequestInit | undefined) =>
            authFlow<Response>(function* () {
              try {
                return (yield authCall(trackedFetch, [input, init])) as Response;
              } catch (err) {
                throw rt.withoutCredential(ctx, err, credentialValue, credentialFramed);
              }
            }),
          ),
    );
    if (opts.auth?.type === "oauth") {
      const oauthProvider = (provider ??= rt.newProvider(ctx, undefined, signal));
      const renewalSignals = new WeakMap<Response, AbortSignal>();
      const exchangeFetch = (send: FetchLike): FetchLike =>
        codeExchangeStaysWithRequest
          ? authMethod(
              (input: string | URL, init: RequestInit | undefined) =>
                authView(
                  ctx,
                  authMethod((requestSignal: AbortSignal) =>
                    authFlow<Response>(function* () {
                      const response = (yield authCall(send, [
                        input,
                        {
                          ...init,
                          signal: init?.signal ? AbortSignal.any([requestSignal, init.signal]) : requestSignal,
                        },
                      ])) as Response;
                      if (requestSignal.aborted) {
                        void response.body?.cancel().catch(() => {});
                        throw requestSignal.reason;
                      }
                      return codeExchangeResponse(response, requestSignal);
                    }),
                  ),
                  true,
                ) as Effect.Effect<Response, unknown>,
            )
          : send;
      const coordinatedFetch = rt.refreshCoordinatorFor(ctx).coordinatedFetch(
        oauthProvider,
        exchangeFetch(learnedUrlSafeFetch(id, url, trackedFetch)),
        signal,
        ctx.defer,
        exchangeFetch(
          learnedUrlSafeFetch(
            id,
            url,
            authMethod(
              (input: string | URL, init: RequestInit | undefined) =>
                authCall(guardedFetch, [input, resourceInit(input, init)]) as Effect.Effect<Response, unknown>,
            ),
          ),
        ),
        () => {
          guardedTransport(true);
        },
      );
      const transport = new StreamableHTTPClientTransport(url, {
        authProvider: oauthProvider,
        onInsufficientScope: "throw",
        fetch: authMethod((input: string | URL, init: RequestInit | undefined) =>
          authFlow<Response>(function* () {
            const response = (yield authCall(coordinatedFetch, [input, init])) as Response;
            if (response.status === 401) {
              let owner: AbortSignal | undefined;
              if (typeof init?.body === "string") {
                try {
                  const rpc: unknown = JSON.parse(init.body);
                  if (skillObject(rpc)) {
                    if (rpc.method === "initialize" || rpc.method === "server/discover") owner = initiatingSignal;
                    else if (typeof rpc.id === "string" || typeof rpc.id === "number")
                      owner = flights.get(rpc.id)?.request?.ctx.signal;
                  }
                } catch {}
              }
              const ownedSignal =
                owner && init?.signal ? AbortSignal.any([owner, init.signal]) : (owner ?? init?.signal);
              if (ownedSignal) renewalSignals.set(response, ownedSignal);
            }
            return response;
          }),
        ),
      });
      rt.boundOAuthFlows(ctx, transport, [signal, ctx.signal], (response) => renewalSignals.get(response));
      earlyRenewals.set(
        transport,
        authMethod((due: string, owner: AbortSignal | undefined) => {
          const internals = transport as unknown as {
            _authProvider: {
              onUnauthorized: (flow: { response: Response; serverUrl: URL; fetchFn: FetchLike }) => Promise<void>;
            };
            _fetchWithInit: FetchLike;
          };
          const response = new Response(null, { status: 401 });
          if (owner) renewalSignals.set(response, owner);
          return authInvoke(internals._authProvider, "onUnauthorized", [
            { response, serverUrl: url, fetchFn: earlyRenewalFetch(internals._fetchWithInit, due) },
          ]) as Effect.Effect<void, unknown>;
        }),
      );
      return sendingEachWriteOnce(transport, flights, untrackedRead, era, answered);
    }
    const headers =
      opts.auth?.type === "headers"
        ? opts.auth.headers
        : (credentialAuth || requestAuth) && credentialFramed !== null
          ? { ...requestAuth?.headers, [rt.framingFor(principal).header]: credentialFramed }
          : undefined;
    return sendingEachWriteOnce(
      new StreamableHTTPClientTransport(url, {
        ...(headers ? { requestInit: { headers } } : {}),
        fetch: authMethod(
          (input: string | URL, init: RequestInit | undefined) =>
            authCall(guardedFetch, [input, resourceInit(input, init)]) as Effect.Effect<Response, unknown>,
        ),
      }),
      flights,
      untrackedRead,
      era,
      answered,
    );
  };

  const sendingEachWriteOnce = (
    transport: StreamableHTTPClientTransport,
    flights: Map<string | number, CallDispatch>,
    untrackedRead: (params: unknown) => boolean,
    era: EraRefusal,
    answered: (rpcId: unknown) => void,
  ): StreamableHTTPClientTransport => {
    eraRefusals.set(transport, era);
    // Upstream: https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/packages/core-internal/src/shared/protocol.ts#L811-L813 the client chains the transport's prior onmessage, so this observer sees every answer
    transport.onmessage = (message) => {
      if ("id" in message && ("result" in message || "error" in message)) answered(message.id);
    };
    const send = transport.send.bind(transport);
    transport.send = authMethod(
      (
        message: JSONRPCMessage | JSONRPCMessage[],
        options:
          | {
              resumptionToken?: string;
              onresumptiontoken?: (token: string) => void;
              requestSignal?: AbortSignal;
              onRequestStreamEnd?: () => void;
              headers?: Readonly<Record<string, string>>;
            }
          | undefined,
      ) =>
        authFlow<void>(function* () {
          const request =
            !Array.isArray(message) && "method" in message && message.method === "tools/call" && "id" in message
              ? message
              : undefined;
          if (!request) return (yield authCall(send, [message, options])) as void;
          const dispatch = dispatchOf(request.params);
          if (!dispatch) {
            if (!untrackedRead(request.params)) throw missingDispatch();
            return (yield authCall(send, [message, options])) as void;
          }
          flights.set(request.id, dispatch);
          try {
            return (yield authCall(send, [message, options])) as void;
          } finally {
            flights.delete(request.id);
          }
        }),
    );
    return transport;
  };

  const closingSessions = new WeakMap<Transport, Deferred.Deferred<void>>();
  const eraRefusals = new WeakMap<Transport, EraRefusal>();
  const eraRefused = new WeakSet<Client>();
  const closeConnection = (client: Client | null, transport: Transport | null, logger: Logger): Effect.Effect<void> =>
    Effect.suspend(() => {
      const previous = transport && closingSessions.get(transport);
      if (previous) return Deferred.await(previous);
      const closed = Deferred.makeUnsafe<void>();
      if (transport?.sessionId) closingSessions.set(transport, closed);
      // Upstream: https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/packages/client/src/client/streamableHttp.ts#L1249-L1264 terminateSession sends nothing without a session id, and sends its DELETE on the transport's abort signal
      return (transport ? terminateSession(transport, logger, id) : Effect.void).pipe(
        Effect.andThen(closeLocally(client, transport)),
        Effect.ensuring(Deferred.done(closed, Exit.void)),
      );
    });
  return { trackSentRequest, eraRefused, closeConnection, buildTransport, eraRefusals, earlyRenewals };
}
