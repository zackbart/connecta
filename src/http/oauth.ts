import { Routes } from "../agent-routes.js";
import type { AgentRouteNames } from "../types.js";
import { Cause, Context, Effect, Option } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { readRequest, renewedAfterUnauthorized, type ProviderRequest } from "../provider-call.js";
import { renewableGrantFor } from "../auth/renewable-grant.js";
import type { ApiOAuthAccess } from "../connectors/api-connector.js";
import { ConnectorCallError } from "../errors.js";
import { failedResponseRequest, responseRequest, type GuardedClient } from "./client.js";
import { Refusal, RequestRefused, type HttpFailure } from "./errors.js";
import { Dispatches, Signal, duringCall, type CallServices } from "./services.js";

/** The calling owner's renewable token, as the operations a transport needs from it. */
export class Grant extends Context.Service<
  Grant,
  {
    /** The current access token. */
    readonly token: Effect.Effect<string, HttpFailure>;
    /**
     * Renew because `stale` was refused: the token another call already
     * rotated in, else one coordinated refresh.
     */
    readonly refresh: (stale: string) => Effect.Effect<string, HttpFailure>;
    /** Record a response for the epoch and revision captured when this token was issued. */
    readonly observe?: (token: string, outcome: "accepted" | "refused") => Effect.Effect<void, HttpFailure>;
    /** The renewed token was refused too: latch the request scope and fail with the grant's own verdict. */
    readonly rejected: Effect.Effect<never, HttpFailure>;
    /**
     * Forget exactly this refused token without renewing, so the next call
     * obtains a fresh one. Only the opt-in renewal modes of
     * {@link refreshOnce} call it; a newer token stays.
     */
    readonly discard?: (rejected: string) => Effect.Effect<void>;
  }
>()("connecta/http/Grant") {}

/** Bridge a production static OAuth facade without adding anything to its public interface. */
export function grantFromOAuth(oauth: ApiOAuthAccess): Context.Service.Shape<typeof Grant> {
  const grant = renewableGrantFor(oauth);
  const use = <A>(work: () => Promise<A>): Effect.Effect<A, HttpFailure> =>
    Effect.tryPromise({
      try: work,
      catch: (error) =>
        new Refusal({
          error:
            error instanceof ConnectorCallError
              ? error
              : new ConnectorCallError("connector_call_failed", "The OAuth grant could not be used.", {
                  retryable: false,
                }),
        }),
    });
  const missing = () =>
    Promise.reject(new ConnectorCallError("connector_call_failed", "This OAuth facade has no renewable grant."));
  return {
    token: use(grant ? () => grant.token() : missing),
    refresh: (stale) => use(grant ? () => grant.refresh(stale) : missing),
    ...(grant?.observe
      ? { observe: (token: string, outcome: "accepted" | "refused") => use(() => grant.observe!(token, outcome)) }
      : {}),
    rejected: use(grant ? () => grant.rejected() : missing),
  };
}

/** Headers for `GuardedOptions.authenticate`: the grant's bearer token. */
export const bearer: Effect.Effect<Readonly<Record<string, string>>, HttpFailure, Grant> = Grant.use((grant) =>
  Effect.map(grant.token, (token) => ({ Authorization: `Bearer ${token}` })),
);

type Write401Renewal =
  | { readonly _tag: "Renewed" }
  | { readonly _tag: "Unchanged" }
  | { readonly _tag: "Failed"; readonly failure: unknown };

/**
 * Opt-in renewal modes for a grant whose provider answers its own 401s.
 * `replayRejection: "answer"` discards the token a replayed read was refused
 * with and hands that 401 to the vendor's status table, so its message comes
 * from the redacted body rather than `rejected`. `writeRenewal: "discard"`
 * discards a write's refused token without renewing: no token request is
 * sent, nothing is recorded as renewed, and the write's 401 is answered as
 * usual. Neither mode resends a write; settleWrite still decides it.
 */
export interface GrantRenewal {
  readonly replayRejection?: "answer";
  readonly writeRenewal?: "discard";
}

function sentToken(request: HttpClientRequest.HttpClientRequest): string {
  return (request.headers["authorization"] ?? "").replace(/^Bearer /, "");
}

/** Wrap a guarded client whose `authenticate` is {@link bearer}. */
export function refreshOnce(
  guarded: GuardedClient<CallServices | Grant>,
  options?: GrantRenewal & {
    /** Words a write's unanswered 401 with the call's route names; it runs during the call. */
    readonly writeUnauthorized?: (renewal: Write401Renewal, routes: AgentRouteNames) => ConnectorCallError;
    readonly challengeMaxBytes?: number;
  },
): GuardedClient<CallServices | Grant> {
  if (options?.writeRenewal === "discard" && options.writeUnauthorized)
    throw new Error("A write that is not renewed has no renewal facts to map.");
  const inner = guarded.client;
  const challengeFailure = (entry: ProviderRequest | undefined): Effect.Effect<never, HttpFailure, CallServices> =>
    Effect.gen(function* () {
      const error = new ConnectorCallError(
        "connector_call_failed",
        "The OAuth challenge exceeded its response ceiling.",
        { retryable: false },
      );
      const refusal = new Refusal({
        error:
          !readRequest(entry ?? {}) && options?.writeUnauthorized
            ? options.writeUnauthorized({ _tag: "Failed", failure: error }, yield* Routes)
            : error,
      });
      const dispatch = entry ? (yield* Dispatches).find((item) => item.request === entry) : undefined;
      if (dispatch) dispatch.failure = refusal;
      return yield* Effect.fail(refusal);
    });
  const execute = (request: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* () {
      const grant = yield* Grant;
      const observeOversized = (failure: object) => {
        const sent = failedResponseRequest(failure);
        return responseRequest(failure)?.status === 401 && sent && grant.observe
          ? grant.observe(sentToken(sent), "refused")
          : Effect.void;
      };
      const response = yield* inner.execute(request).pipe(
        Effect.tapErrorTag("ResponseTooLarge", observeOversized),
        Effect.catchTag("ResponseTooLarge", (failure): Effect.Effect<never, HttpFailure, CallServices> => {
          const entry = responseRequest(failure);
          return options?.challengeMaxBytes !== undefined && entry?.status === 401
            ? challengeFailure(entry)
            : Effect.fail(failure);
        }),
      );
      if (grant.observe && (response.status === 401 || (response.status >= 200 && response.status < 300)))
        yield* grant.observe(sentToken(response.request), response.status === 401 ? "refused" : "accepted");
      if (response.status !== 401) return response;
      const reply = yield* guarded
        .read(response, options?.challengeMaxBytes)
        .pipe(
          Effect.catchTag("ResponseTooLarge", (failure): Effect.Effect<never, HttpFailure, CallServices> =>
            options?.challengeMaxBytes !== undefined
              ? challengeFailure(responseRequest(response))
              : Effect.fail(failure),
          ),
        );
      const stale = sentToken(response.request);
      const entry = responseRequest(response);
      if (!readRequest(entry ?? {}) && options?.writeRenewal === "discard") {
        if (grant.discard) yield* grant.discard(stale);
        return HttpClientResponse.fromWeb(
          request,
          new Response(reply.text ?? "", { status: reply.status, headers: reply.headers }),
        );
      }
      if (!readRequest(entry ?? {})) {
        const renewal = yield* Effect.exit(grant.refresh(stale));
        if (renewal._tag === "Success" && !(yield* Signal)?.aborted)
          renewedAfterUnauthorized(entry, stale, renewal.value);
        if (options?.writeUnauthorized) {
          const cause = renewal._tag === "Failure" ? Cause.findErrorOption(renewal.cause) : Option.none();
          const failure = Option.isSome(cause) ? cause.value : undefined;
          const facts: Write401Renewal =
            renewal._tag === "Success"
              ? { _tag: renewal.value === stale ? "Unchanged" : "Renewed" }
              : {
                  _tag: "Failed",
                  failure:
                    failure?._tag === "Refusal"
                      ? failure.error
                      : (failure ?? new Error("OAuth renewal did not complete.")),
                };
          return yield* Effect.fail(new Refusal({ error: options.writeUnauthorized(facts, yield* Routes) }));
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response(reply.text ?? "", { status: reply.status, headers: reply.headers }),
        );
      }
      // Upstream: https://www.rfc-editor.org/rfc/rfc6750#section-3.1 a 401 invalid_token lets the client renew its token and retry the request
      const fresh = yield* grant.refresh(stale);
      if ((yield* Signal)?.aborted)
        return yield* Effect.fail(
          new RequestRefused({ message: "This call has ended; no renewal work may continue." }),
        );
      renewedAfterUnauthorized(entry, stale, fresh);
      const replay = yield* inner.execute(request).pipe(
        Effect.tapErrorTag("ResponseTooLarge", observeOversized),
        Effect.catchTag("ResponseTooLarge", (failure) =>
          options?.challengeMaxBytes !== undefined && responseRequest(failure)?.status === 401
            ? grant.rejected
            : Effect.fail(failure),
        ),
      );
      if (grant.observe && (replay.status === 401 || (replay.status >= 200 && replay.status < 300)))
        yield* grant.observe(sentToken(replay.request), replay.status === 401 ? "refused" : "accepted");
      if (replay.status !== 401) return replay;
      if (options?.replayRejection === "answer") {
        if (grant.discard) yield* grant.discard(sentToken(replay.request));
        return replay;
      }
      yield* Effect.ignore(guarded.read(replay));
      return yield* grant.rejected;
    }).pipe(
      duringCall,
      Effect.catchTag("RequestRefused", (failure) =>
        Signal.use((signal) =>
          Effect.fail(
            signal?.aborted
              ? new Refusal({
                  error: new ConnectorCallError(
                    "connector_call_failed",
                    "This call has ended; no renewal work may continue.",
                  ),
                })
              : failure,
          ),
        ),
      ),
    );
  return {
    provider: guarded.provider,
    client: HttpClient.makeWith(
      (request: Effect.Effect<HttpClientRequest.HttpClientRequest, HttpFailure, CallServices | Grant>) =>
        Effect.flatMap(request, execute),
      (request: HttpClientRequest.HttpClientRequest) => Effect.succeed(request),
    ),
    read: guarded.read,
  };
}
