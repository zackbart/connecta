import type { FetchLike, OAuthTokens } from "@modelcontextprotocol/client";
import { UnauthorizedError } from "@modelcontextprotocol/client";
import { Effect, Exit } from "effect";
import { oauthPartitionFor, retainOAuthPartition } from "../../oauth-partition.js";
import { fromSignal, runEdge } from "../../runtime/run.js";
import { Settlement } from "../../runtime/settlement.js";
import type { ConnectorContext } from "../../types.js";
import {
  authCall,
  authCatch,
  authDetached,
  authFlow,
  authInvoke,
  authMethod,
  authProgram,
  authThen,
  registerAuth,
  authMethods,
} from "../native.js";
import {
  isOAuthCredentialRequest,
  isOversizedTokenResponse,
  isRefreshTokenRequest,
  MAX_TOKEN_RESPONSE_BYTES,
  OAuthResponseTooLargeError,
  refreshResponseOutcome,
  sdkSafeTokenResponse,
  type SdkSafeTokenResponse,
  tokenGrantType,
  type RefreshFailure,
  type RefreshResponseOutcome,
} from "../oauth-token-response.js";
import { oauthStateDigest } from "./consent.js";
import type { KvOAuthProvider } from "../downstream-oauth.js";
import type { RefreshLease } from "./refresh-records.js";

type RefreshFlightOutcome =
  | { status: "refreshed"; tokens: OAuthTokens }
  | { status: "retired" }
  | { status: "failed"; error: unknown; verdict?: RefreshFailure };

const REFRESH_REQUEST_DEADLINE_MS = 20_000;
const REFRESH_COMMIT_DEADLINE_MS = 20_000;
const REFRESH_WAIT_DEADLINE_MS = 35_000;

const EARLY_RENEWAL: unique symbol = Symbol("connecta.oauth.earlyRenewal");

/**
 * The token endpoint as an early renewal of `due` reaches it: the coordinator
 * hands back a token another request already rotated in instead of redeeming
 * the refresh token again (`OAuthRefreshCoordinator.refresh`).
 */
export function earlyRenewalFetch(send: FetchLike, due: string): FetchLike {
  return (input, init) => send(input, { ...init, [EARLY_RENEWAL]: due } as RequestInit);
}

/**
 * Access tokens one request's early renewals replaced or produced, so a
 * check later in the request does not renew a produced token again while it
 * is within its stored expiry. One already expired when produced (a zero
 * lifetime) is spared the next check only. A replaced token stands for its
 * replacement; any other token, another isolate's rotation included, is
 * checked as usual.
 */
export class EarlyRenewals {
  /** A replaced token's replacement, or a produced token's expiry (0: the next check only). */
  private readonly scopes = new WeakMap<object, Map<string, string | number>>();

  record(scope: object, due: string, fresh: string, expiresAt: number | undefined): void {
    let tokens = this.scopes.get(scope);
    if (!tokens) this.scopes.set(scope, (tokens = new Map()));
    if (fresh !== due) tokens.set(due, fresh);
    tokens.set(fresh, expiresAt !== undefined && expiresAt > Date.now() ? expiresAt : 0);
  }

  /** Whether `due` needs no renewal now; spends a next-check-only exemption. */
  settled(scope: object, due: string): boolean {
    const tokens = this.scopes.get(scope);
    const replacement = tokens?.get(due);
    const token = typeof replacement === "string" ? replacement : due;
    const until = tokens?.get(token);
    if (until === 0) tokens!.delete(token);
    return until === 0 || (typeof until === "number" && Date.now() < until);
  }
}

function earlyRenewalOf(init: RequestInit | undefined): string | undefined {
  const due: unknown = (init as { [EARLY_RENEWAL]?: unknown } | undefined)?.[EARLY_RENEWAL];
  return typeof due === "string" ? due : undefined;
}

/** Caller-owned reads become coordinator-owned at the first submitted durable write. */
export interface RefreshWait {
  signal: AbortSignal;
  readonly requestStarted: boolean;
  run<T>(operation: () => Promise<T>): Promise<T>;
  transfer(): void;
  beginRequest(): void;
  close(): void;
}

export function refreshWait(signal?: AbortSignal, timeoutMs = REFRESH_WAIT_DEADLINE_MS): RefreshWait {
  const deadline = new AbortController();
  let timer = setTimeout(() => deadline.abort(), timeoutMs);
  let closed = false;
  let transferred = false;
  let requestStarted = false;
  const abort = () => deadline.abort(aborted(signal));
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  return {
    signal: deadline.signal,
    get requestStarted() {
      return requestStarted;
    },
    run: authMethod(<T>(operation: () => Promise<T>) => {
      return authFlow<T | T>(function* () {
        if (deadline.signal.aborted) return (yield Effect.fail(aborted(deadline.signal))) as Awaited<T>;
        return (yield authThen(
          Effect.raceAllFirst<Effect.Effect<T, unknown>>([fromSignal(deadline.signal), authCall<T>(operation, [])]),
          (value: T) => {
            if (deadline.signal.aborted) throw aborted(deadline.signal);
            return value;
          },
        )) as Awaited<T> | Awaited<T>;
      });
    }),
    transfer: () => {
      if (deadline.signal.aborted) throw aborted(deadline.signal);
      if (transferred) return;
      signal?.removeEventListener("abort", abort);
      transferred = true;
    },
    beginRequest: () => {
      if (deadline.signal.aborted) throw aborted(deadline.signal);
      requestStarted = true;
      clearTimeout(timer);
      timer = setTimeout(() => {
        deadline.abort(new DOMException("OAuth refresh timed out", "TimeoutError"));
      }, REFRESH_REQUEST_DEADLINE_MS);
    },
    close: () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    },
  };
}

interface RefreshFlight {
  outcome: Settlement<RefreshFlightOutcome>;
}

export function aborted(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException("This operation was aborted", "AbortError");
}

function waitForRefreshFlight(
  flight: RefreshFlight,
  signal?: AbortSignal,
  deadline?: AbortSignal,
): Promise<RefreshFlightOutcome> {
  const settled = flight.outcome.wait();
  return runEdge(
    Effect.raceAllFirst<Effect.Effect<RefreshFlightOutcome, unknown>>([
      ...(signal ? [fromSignal(signal)] : []),
      ...(deadline ? [fromSignal(deadline)] : []),
      settled,
    ]),
  );
}

/** Tokens as a token response the SDK parses: only the client stamps an issuer. */
export function tokenResponse(tokens: OAuthTokens): Response {
  const { issuer: _issuer, ...answer } = tokens as OAuthTokens & { issuer?: unknown };
  return Response.json(answer);
}

export function refreshTokensDigest(tokens: OAuthTokens): Promise<string> {
  return runEdge(authProgram<string>(refreshTokensDigestNative, [tokens]));
}
const refreshTokensDigestNative = /* @__PURE__ */ registerAuth(refreshTokensDigest, function (tokens: OAuthTokens) {
  return authFlow<string>(function* () {
    const { issuer: _issuer, ...answer } = tokens as OAuthTokens & {
      issuer?: unknown;
    };
    return (yield authCall(oauthStateDigest, [
      JSON.stringify(
        Object.fromEntries(
          Object.entries(answer).sort(
            ([a]: [string, string | number | undefined], [b]: [string, string | number | undefined]) =>
              a.localeCompare(b),
          ),
        ),
      ),
    ])) as string;
  });
});

function requestedRefreshToken(init: RequestInit | undefined): string | null {
  return init?.body instanceof URLSearchParams
    ? init.body.get("refresh_token")
    : new URLSearchParams(String(init?.body ?? "")).get("refresh_token");
}

/**
 * The token endpoint as one connector runtime's OAuth flows reach it.
 *
 * A refresh generation is redeemed once per owner partition: the first request
 * owns the fetch, classifies the answer, and stores an accepted rotation, by
 * compare-and-set, before anyone is released, so a cancelled owner or an SDK
 * that redirects instead of saving cannot strand a spent refresh token.
 * Requests that arrive meanwhile join its outcome; a request whose token read
 * predates a stored refresh is handed that refresh instead of redeeming again.
 * A shared-storage lease prevents concurrent redemption across isolates;
 * the grant CAS also fences stale rotations.
 *
 * A code exchange claims its consent's flow record and re-checks the epoch in
 * the turn that dispatches it (`KvOAuthProvider.claimCodeExchange`,
 * `dispatchCodeExchange`). Every token answer the SDK parses is rebuilt from
 * the OAuth `error` code alone unless it is a token response.
 */
export class OAuthRefreshCoordinator {
  private readonly flights = new Map<string, RefreshFlight>();

  constructor(private readonly retainPartition: () => () => void = () => () => {}) {}

  coordinatedFetch(
    provider: KvOAuthProvider,
    baseFetch: FetchLike,
    requestSignal?: AbortSignal,
    defer?: ConnectorContext["defer"],
    resourceFetch: FetchLike = baseFetch,
    prepareCredentialRequest?: (input: string | URL, init: RequestInit | undefined) => void,
  ): FetchLike {
    return authMethod((input: string | URL, init: RequestInit | undefined) => {
      return authFlow<Response>(
        function* (this: OAuthRefreshCoordinator) {
          const early = earlyRenewalOf(init);
          init = init
            ? { ...init, ...(init.body instanceof URLSearchParams ? { body: new URLSearchParams(init.body) } : {}) }
            : undefined;
          if (early !== undefined) delete (init as { [EARLY_RENEWAL]?: string })[EARLY_RENEWAL];
          if (isOAuthCredentialRequest(init)) prepareCredentialRequest?.(input, init);
          if (isRefreshTokenRequest(init)) {
            const signal =
              requestSignal && init?.signal
                ? AbortSignal.any([requestSignal, init.signal])
                : (requestSignal ?? init?.signal ?? undefined);
            return (yield authInvoke(this, "refresh", [
              provider,
              input,
              init,
              baseFetch,
              signal,
              defer,
              early,
            ])) as Response;
          }
          const grantType = tokenGrantType(init);
          const tokenRequest = isOAuthCredentialRequest(init);
          const exchange = grantType === "authorization_code";
          if (exchange) {
            const answered = (yield authInvoke(provider, "claimCodeExchange", [])) as Response | undefined;
            if (answered) return answered;
          }
          const dispatch = authMethod(() => {
            return authFlow<Response>(
              function* (this: OAuthRefreshCoordinator) {
                if (requestSignal?.aborted) throw aborted(requestSignal);
                const signal = requestSignal
                  ? init?.signal
                    ? AbortSignal.any([requestSignal, init.signal])
                    : requestSignal
                  : init?.signal;
                if (grantType !== undefined) provider.tokenRequestSent = Date.now();
                return (yield tokenRequest
                  ? authCall(baseFetch, [input, { ...init, redirect: "manual", ...(signal ? { signal } : {}) }])
                  : authCall(resourceFetch, [input, { ...init, ...(signal ? { signal } : {}) }])) as Response;
              }.bind(this),
            );
          });
          const response = (yield exchange
            ? authInvoke(provider, "dispatchCodeExchange", [dispatch, input])
            : authCall(dispatch, [])) as Response;
          if (!tokenRequest) return response;
          let answer: SdkSafeTokenResponse;
          try {
            answer = (yield authCall(sdkSafeTokenResponse, [
              response,
              exchange
                ? authMethod((tokens: OAuthTokens) => {
                    return authInvoke(provider, "recordCodeExchangeTokens", [tokens]) as Effect.Effect<void, unknown>;
                  })
                : undefined,
            ])) as SdkSafeTokenResponse;
          } catch (error) {
            if (isOversizedTokenResponse(error))
              throw new OAuthResponseTooLargeError(provider.connectorId, "token request", MAX_TOKEN_RESPONSE_BYTES);
            throw error;
          }
          if (exchange && answer.refused) provider.recordCodeExchangeRefusal(answer.forSdk);
          return answer.forSdk;
        }.bind(this),
      );
    });
  }

  declare private refresh: (
    provider: KvOAuthProvider,
    input: string | URL,
    init: RequestInit | undefined,
    baseFetch: FetchLike,
    signal: AbortSignal | undefined,
    defer: ConnectorContext["defer"],
    early?: string,
  ) => Promise<Response>;

  declare private redeem: (
    provider: KvOAuthProvider,
    epoch: string,
    requested: string | null,
    input: string | URL,
    init: RequestInit | undefined,
    baseFetch: FetchLike,
    waiting: RefreshWait,
  ) => Promise<Response>;

  /** A reset fenced `epoch`: wake its joiners now rather than at the answer. */
  retire(epoch: string): void {
    const flight = this.flights.get(epoch);
    if (!flight) return;
    this.flights.delete(epoch);
    flight.outcome.settle(Exit.succeed({ status: "retired" }));
  }

  static {
    authMethods(OAuthRefreshCoordinator.prototype, {
      refresh: function (
        this: OAuthRefreshCoordinator,
        provider: KvOAuthProvider,
        input: string | URL,
        init: RequestInit | undefined,
        baseFetch: FetchLike,
        signal: AbortSignal | undefined,
        defer: ConnectorContext["defer"],
        early: string | undefined,
      ) {
        return authFlow<Response>(
          function* (this: OAuthRefreshCoordinator) {
            if (signal?.aborted) throw aborted(signal);
            const waiting = refreshWait(signal);
            let redeeming = false;
            try {
              provider.recordRefreshFailure(undefined);
              const epoch = (yield authInvoke(waiting, "run", [
                authMethod(() => {
                  return authInvoke(provider, "flowEpoch", []) as Effect.Effect<string, unknown>;
                }),
              ])) as string;
              const requested = requestedRefreshToken(init);
              for (let attempt = 0; attempt < 8; attempt++) {
                if (signal?.aborted) throw aborted(signal);
                const joined = this.flights.get(epoch);
                if (joined) {
                  const outcome = (yield authCall(waitForRefreshFlight, [
                    joined,
                    signal,
                    waiting.signal,
                  ])) as RefreshFlightOutcome;
                  if (signal?.aborted) throw aborted(signal);
                  if (outcome.status === "failed") {
                    provider.recordRefreshFailure(outcome.verdict);
                    throw outcome.error;
                  }
                  if (outcome.status === "refreshed") return provider.adoptRefresh(outcome.tokens);
                  continue;
                }
                const current = (yield authInvoke(waiting, "run", [
                  authMethod(() => {
                    return authInvoke(provider, "storedTokens", [waiting.signal]) as Effect.Effect<
                      OAuthTokens | undefined,
                      unknown
                    >;
                  }),
                ])) as OAuthTokens | undefined;
                if (this.flights.has(epoch)) continue;
                if (
                  current?.refresh_token &&
                  (current.refresh_token !== requested ||
                    provider.refreshedSinceRead(current, epoch) ||
                    (early !== undefined && current.access_token !== early))
                ) {
                  return provider.adoptRefresh(current);
                }
                if (current?.refresh_token !== requested) {
                  provider.recordRefreshFailure({ kind: "dead" });
                  return Response.json(
                    { error: "invalid_grant", error_description: "Refresh token is no longer active." },
                    { status: 400 },
                  );
                }
                redeeming = true;
                const redemption = authDetached(
                  authInvoke<Response>(this, "redeem", [
                    provider,
                    epoch,
                    requested,
                    input,
                    init,
                    baseFetch,
                    waiting,
                  ]).pipe(Effect.ensuring(Effect.sync(() => waiting.close()))),
                  defer,
                );
                return (yield signal ? Effect.raceFirst(redemption, fromSignal(signal)) : redemption) as Response;
              }
              throw provider.refreshContended();
            } catch (error) {
              if (signal?.aborted) throw aborted(signal);
              if (waiting.signal.aborted && !waiting.requestStarted) throw provider.refreshContended();
              throw error;
            } finally {
              if (!redeeming) waiting.close();
            }
          }.bind(this),
        );
      },
      redeem: function (
        this: OAuthRefreshCoordinator,
        provider: KvOAuthProvider,
        epoch: string,
        requested: string | null,
        input: string | URL,
        init: RequestInit | undefined,
        baseFetch: FetchLike,
        waiting: RefreshWait,
      ) {
        return authFlow<Response>(
          function* (this: OAuthRefreshCoordinator) {
            const flight: RefreshFlight = { outcome: new Settlement() };
            this.flights.set(epoch, flight);
            const release = this.retainPartition();
            let settled = false;
            const settle = (outcome: RefreshFlightOutcome) => {
              if (settled) return;
              settled = true;
              if (this.flights.get(epoch) === flight) this.flights.delete(epoch);
              release();
              flight.outcome.settle(Exit.succeed(outcome));
            };
            const fail = (error: unknown, verdict?: RefreshFailure) => {
              if (verdict) provider.recordRefreshFailure(verdict);
              settle({ status: "failed", error, ...(verdict ? { verdict } : {}) });
            };
            let dispatched = false;
            let issuedAt = 0;
            const unknownOutcome = () =>
              new UnauthorizedError("OAuth refresh outcome is unknown; authorization required.");
            const complete = authMethod(<A>(operation: () => Promise<A>) => {
              const completion = refreshWait(undefined, REFRESH_COMMIT_DEADLINE_MS);
              return authInvoke<A>(completion, "run", [operation]).pipe(
                Effect.catch((error) => Effect.fail(completion.signal.aborted ? unknownOutcome() : error)),
                Effect.ensuring(Effect.sync(() => completion.close())),
              );
            });
            try {
              const issuer = provider.refreshIssuer(epoch);
              let lease: RefreshLease;
              try {
                const claim = (yield authInvoke(provider, "claimRefresh", [epoch, requested, undefined, waiting])) as
                  | Response
                  | RefreshLease;
                if (claim instanceof Response) {
                  const tokens = (yield authInvoke(waiting, "run", [
                    authMethod(() => {
                      return authInvoke(provider, "storedTokens", [waiting.signal]) as Effect.Effect<
                        OAuthTokens | undefined,
                        unknown
                      >;
                    }),
                  ])) as OAuthTokens | undefined;
                  if (tokens) settle({ status: "refreshed", tokens });
                  else settle({ status: "retired" });
                  return claim;
                }
                lease = claim;
              } catch (error) {
                fail(error, provider.refreshVerdict());
                throw error;
              }
              const releaseLease = authMethod(
                (verdict?: RefreshFailure, resolution: "resolved" | "ambiguous" = "ambiguous") => {
                  return authFlow<void>(
                    function* (this: OAuthRefreshCoordinator) {
                      (yield authInvoke(provider, "releaseRefresh", [lease, verdict, undefined, resolution])) as void;
                    }.bind(this),
                  );
                },
              );
              let outcome: RefreshResponseOutcome;
              const deadline = waiting.signal;
              try {
                const read = authFlow<RefreshResponseOutcome>(
                  function* (this: OAuthRefreshCoordinator) {
                    const response = (yield authInvoke(provider, "dispatchRefresh", [
                      lease,
                      authMethod(() =>
                        authFlow<Response>(
                          function* (this: OAuthRefreshCoordinator) {
                            waiting.beginRequest();
                            dispatched = true;
                            issuedAt = Date.now();
                            return (yield authCall(baseFetch, [
                              input,
                              { ...init, redirect: "manual", signal: deadline },
                            ])) as Response;
                          }.bind(this),
                        ),
                      ),
                      waiting,
                    ])) as Response;
                    if (deadline.aborted) {
                      void response.body?.cancel().catch(() => {});
                      throw aborted(deadline);
                    }
                    return (yield authCall(refreshResponseOutcome, [response, deadline])) as RefreshResponseOutcome;
                  }.bind(this),
                );
                outcome = (yield Effect.raceFirst(read, fromSignal(deadline))) as RefreshResponseOutcome;
                if (deadline.aborted) throw aborted(deadline);
              } catch (error) {
                if (!dispatched) {
                  if (!waiting.signal.aborted) {
                    (yield authCatch(
                      authInvoke(waiting, "run", [
                        authMethod(() => {
                          return authCall(releaseLease, []) as Effect.Effect<void, unknown>;
                        }),
                      ]),
                      () => {},
                    )) as void;
                    if (provider.refreshVerdict()?.kind === "dead") {
                      (yield authCatch(
                        authInvoke(waiting, "run", [
                          authMethod(() => {
                            return authInvoke(provider, "discardRefusedGrant", [requested, epoch]) as Effect.Effect<
                              void,
                              unknown
                            >;
                          }),
                        ]),
                        () => {},
                      )) as void;
                    }
                  }
                  const failure = waiting.signal.aborted ? provider.refreshContended() : error;
                  fail(failure, provider.refreshVerdict());
                  throw failure;
                }
                const failure = new UnauthorizedError("OAuth refresh outcome is unknown; authorization required.");
                (yield authCall(complete, [
                  authMethod(() =>
                    authFlow<void>(function* () {
                      (yield authCall(releaseLease, [{ kind: "dead" }])) as void;
                      (yield authInvoke(provider, "discardRefusedGrant", [requested, epoch])) as void;
                    }),
                  ),
                ])) as void;
                fail(failure, { kind: "dead" });
                throw failure;
              } finally {
                waiting.close();
              }
              return (yield authCall(complete, [
                authMethod(() =>
                  authFlow<Response>(function* () {
                    if (outcome.failure) {
                      (yield authInvoke(provider, "discardRefusedGrant", [requested, epoch])) as void;
                      (yield authCall(releaseLease, [outcome.verdict, "resolved"])) as void;
                      fail(outcome.failure, outcome.verdict);
                      return outcome.forSdk;
                    }
                    const accepted: OAuthTokens = {
                      ...outcome.tokens,
                      ...(outcome.tokens.refresh_token === undefined && requested !== null
                        ? { refresh_token: requested }
                        : {}),
                    };
                    let committed: OAuthTokens | undefined;
                    try {
                      committed = (yield authInvoke(provider, "storeRefresh", [
                        epoch,
                        requested,
                        accepted,
                        issuer,
                        issuedAt,
                      ])) as OAuthTokens | undefined;
                    } catch {
                      const failure = new UnauthorizedError(
                        "OAuth refresh could not be committed; authorization required.",
                      );
                      (yield authCall(releaseLease, [{ kind: "dead" }, "resolved"])) as void;
                      (yield authInvoke(provider, "discardRefusedGrant", [requested, epoch])) as void;
                      fail(failure, { kind: "dead" });
                      throw failure;
                    }
                    if (!committed) {
                      (yield authCall(releaseLease, [{ kind: "dead" }, "resolved"])) as void;
                      const failure = new UnauthorizedError("OAuth refresh grant is no longer active.");
                      fail(failure, { kind: "dead" });
                      throw failure;
                    }
                    (yield authInvoke(provider, "releaseRefresh", [lease, undefined, committed, "resolved"])) as void;
                    settle({ status: "refreshed", tokens: committed });
                    return provider.adoptRefresh(committed);
                  }),
                ),
              ])) as Response;
            } catch (error) {
              fail(error, dispatched ? { kind: "dead" } : provider.refreshVerdict());
              throw error;
            } finally {
              waiting.close();
              if (!settled) fail(unknownOutcome(), dispatched ? { kind: "dead" } : provider.refreshVerdict());
            }
          }.bind(this),
        );
      },
    });
  }
}

/**
 * One refresh coordinator per owner partition, for one connector runtime.
 * Long-lived enough for distinct request scopes to join one token redemption;
 * it owns no client, transport, or request state. Production contexts carry a
 * stable registry partition; hand-written contexts coordinate by their shared
 * storage object instead.
 */
export function refreshCoordinatorsByPartition(): (ctx: ConnectorContext) => OAuthRefreshCoordinator {
  const coordinators = new WeakMap<object, OAuthRefreshCoordinator>();
  return (ctx) => {
    const partition = oauthPartitionFor(ctx) ?? ctx.storage;
    let coordinator = coordinators.get(partition);
    if (!coordinator) {
      coordinator = new OAuthRefreshCoordinator(() => retainOAuthPartition(partition));
      coordinators.set(partition, coordinator);
    }
    return coordinator;
  };
}
