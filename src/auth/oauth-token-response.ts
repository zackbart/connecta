import type { OAuthTokens } from "@modelcontextprotocol/client";
import { ConnectorCallError } from "../errors.js";
import { labelErrorClass } from "../operator-record.js";
import { runEdge } from "../runtime/run.js";
import { authCall, authFlow, authInvoke, authProgram, registerAuth } from "./native.js";

/** The `grant_type` of a token request, or undefined for any other request. */
export function tokenGrantType(init: RequestInit | undefined): string | undefined {
  if ((init?.method ?? "GET").toUpperCase() !== "POST") return undefined;
  const body = init?.body;
  if (body instanceof URLSearchParams) return body.get("grant_type") ?? undefined;
  if (typeof body !== "string") return undefined;
  return new URLSearchParams(body).get("grant_type") ?? undefined;
}

export function isRefreshTokenRequest(init: RequestInit | undefined): boolean {
  return tokenGrantType(init) === "refresh_token";
}

/** Grant exchanges and revocation forms carry credentials that must not be replayed. */
export function isOAuthCredentialRequest(init: RequestInit | undefined): boolean {
  if (tokenGrantType(init) !== undefined) return true;
  if ((init?.method ?? "GET").toUpperCase() !== "POST") return false;
  const body = init?.body;
  const form =
    body instanceof URLSearchParams ? body : typeof body === "string" ? new URLSearchParams(body) : undefined;
  return form?.has("token") === true;
}

function sdkAcceptsOAuthTokens(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.access_token !== "string" || typeof candidate.token_type !== "string") {
    return false;
  }
  for (const key of ["id_token", "scope", "refresh_token"] as const) {
    if (candidate[key] !== undefined && typeof candidate[key] !== "string") {
      return false;
    }
  }
  if (candidate.expires_in !== undefined) {
    try {
      if (!Number.isFinite(Number(candidate.expires_in))) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function tokenLifetimeSeconds(value: unknown): number | undefined {
  const wholeSeconds = typeof value === "string" ? /^(\d+)(?:\.\d+)?$/.exec(value)?.[1] : undefined;
  const seconds = wholeSeconds === undefined ? value : Number(wholeSeconds);
  return typeof seconds === "number" && seconds >= 0 && seconds * 1000 <= Number.MAX_SAFE_INTEGER
    ? Math.floor(seconds)
    : undefined;
}

function withWholeSecondLifetime(sent: OAuthTokens): OAuthTokens {
  const { expires_in, ...tokens } = sent;
  const lifetime = tokenLifetimeSeconds(expires_in);
  return lifetime === undefined ? tokens : { ...tokens, expires_in: lifetime };
}

/**
 * A token response's byte bound, for a code exchange and a refresh alike. A
 * token response carries a few tokens and their metadata, a few KiB even with
 * a large ID token, so 64 KiB is ample and bounds what one answer can hold.
 */
export const MAX_TOKEN_RESPONSE_BYTES = 65_536;

class OversizedTokenResponse extends Error {
  constructor() {
    super(`OAuth token response exceeded ${MAX_TOKEN_RESPONSE_BYTES} bytes.`);
  }
}

/**
 * A downstream OAuth step's answer past its byte bound: the source is
 * cancelled, nothing past the bound is read, and none of it is quoted. Not
 * retryable: the server would send the same answer again.
 */
export class OAuthResponseTooLargeError extends ConnectorCallError {
  constructor(connectorId: string, step: string, limit: number) {
    super(
      "connector_call_failed",
      `Connector "${connectorId}" OAuth ${step} answered with more than ${limit} bytes; connecta stopped ` +
        "reading and quotes none of it. Check the server's OAuth metadata and endpoints.",
      { retryable: false },
    );
    this.name = "OAuthResponseTooLargeError";
  }
}
labelErrorClass(OAuthResponseTooLargeError, "OAuthResponseTooLargeError");

/** Whether `error` is a token response's bounded read refusing it. */
export function isOversizedTokenResponse(error: unknown): boolean {
  return error instanceof OversizedTokenResponse;
}

function readRefreshResponse(response: Response, signal?: AbortSignal, clone = true): Promise<unknown> {
  return runEdge(authProgram<unknown>(readRefreshResponseNative, [response, signal, clone]));
}
const readRefreshResponseNative = /* @__PURE__ */ registerAuth(
  readRefreshResponse,
  function (response: Response, signal?: AbortSignal, clone: boolean = true) {
    return authFlow<unknown>(function* () {
      if (Number(response.headers.get("content-length")) > MAX_TOKEN_RESPONSE_BYTES) {
        void response.body?.cancel().catch(() => {});
        throw new OversizedTokenResponse();
      }
      const reader = (clone ? response.clone() : response).body?.getReader();
      if (!reader) return undefined;
      void reader.closed.catch(() => {});
      const cancel = () => {
        void reader.cancel().catch(() => {});
        void response.body?.cancel().catch(() => {});
      };
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      const decoder = new TextDecoder();
      let size = 0;
      let text = "";
      try {
        while (true) {
          const { done, value } = (yield authInvoke(reader, "read", [])) as ReadableStreamReadResult<any>;
          if (done) break;
          size += value.byteLength;
          if (size > MAX_TOKEN_RESPONSE_BYTES) {
            void reader.cancel().catch(() => {});
            void response.body?.cancel().catch(() => {});
            throw new OversizedTokenResponse();
          }
          text += decoder.decode(value, { stream: true });
        }
        return JSON.parse(text + decoder.decode());
      } finally {
        if (signal?.aborted) cancel();
        signal?.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
    });
  },
);

/** A dispatched fingerprint has only a committed outcome or a re-consent verdict. */
export type RefreshFailure = { kind: "dead" } | { kind: "contended" };

function oauthErrorCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const code = (body as { error?: unknown }).error;
  return typeof code === "string" ? code : undefined;
}

const SDK_TOKEN_ERROR_DESCRIPTIONS: Readonly<Record<string, string>> = {
  invalid_request: "The authorization server refused the token request.",
  invalid_client: "The authorization server refused the client.",
  invalid_grant: "The authorization server refused the grant.",
  unauthorized_client: "The authorization server refused the client for this grant.",
  unsupported_grant_type: "The authorization server refused the grant type.",
  invalid_scope: "The authorization server refused the requested scope.",
  invalid_target: "The authorization server refused the requested resource.",
  server_error: "The authorization server is temporarily unavailable.",
  temporarily_unavailable: "The authorization server is temporarily unavailable.",
  invalid_dpop_proof: "The authorization server refused the DPoP proof.",
  use_dpop_nonce: "The authorization server requires a DPoP nonce.",
};

function sdkTokenFailure(original: Response, code: string, status = original.status): Response {
  void original.body?.cancel().catch(() => {});
  const retryAfter = original.headers.get("retry-after");
  const known = code in SDK_TOKEN_ERROR_DESCRIPTIONS ? code : "invalid_request";
  return Response.json(
    { error: known, error_description: SDK_TOKEN_ERROR_DESCRIPTIONS[known] },
    {
      status,
      ...(retryAfter !== null ? { headers: { "retry-after": retryAfter } } : {}),
    },
  );
}

export interface SdkSafeTokenResponse {
  forSdk: Response;
  refused: boolean;
}
const refused = (forSdk: Response): SdkSafeTokenResponse => ({ forSdk, refused: true });

/**
 * Rebuild a code exchange's answer (or any token request's but a refresh,
 * which `refreshResponseOutcome` classifies) before the SDK parses it, unless
 * it is a token response the SDK accepts whose lifetime is already in whole
 * seconds. Whatever the SDK would not accept is a failure, and the SDK puts a
 * failure's body in its error message whole — a 200 whose `error` is `null`, a
 * number, or an object included. A code outside
 * the registered set becomes `invalid_request`, and a body without a string
 * code becomes `server_error`, the classes the SDK already gave them.
 */
export function sdkSafeTokenResponse(
  response: Response,
  accept?: (tokens: OAuthTokens) => Promise<void>,
): Promise<SdkSafeTokenResponse> {
  return runEdge(authProgram<SdkSafeTokenResponse>(sdkSafeTokenResponseNative, [response, accept]));
}
const sdkSafeTokenResponseNative = /* @__PURE__ */ registerAuth(
  sdkSafeTokenResponse,
  function (response: Response, accept?: (tokens: OAuthTokens) => Promise<void>) {
    return authFlow<SdkSafeTokenResponse>(function* () {
      if (response.status >= 300 && response.status < 400) {
        return refused(sdkTokenFailure(response, "invalid_request", 400));
      }
      let parsed: unknown;
      try {
        parsed = (yield authCall(readRefreshResponse, [response])) as unknown;
      } catch (error) {
        if (error instanceof OversizedTokenResponse) throw error;
        return refused(sdkTokenFailure(response, "server_error"));
      }
      if (response.ok && sdkAcceptsOAuthTokens(parsed)) {
        const sent = parsed as OAuthTokens;
        const tokens = withWholeSecondLifetime(sent);
        (yield authCall(accept, [tokens])) as void | undefined;
        if (tokens.expires_in === sent.expires_in) return { forSdk: response, refused: false };
        void response.body?.cancel().catch(() => {});
        return { forSdk: Response.json(tokens, { status: response.status }), refused: false };
      }
      return refused(sdkTokenFailure(response, oauthErrorCode(parsed) ?? "server_error"));
    });
  },
);

export type RefreshResponseOutcome =
  | {
      failure: Error;
      verdict: RefreshFailure;
      /** The answer the SDK parses: the original unless it would misread it. */
      forSdk: Response;
      tokens?: undefined;
    }
  | { failure?: undefined; tokens: OAuthTokens };

/**
 * Classify the token endpoint's answer once with a bounded read, and keep the parsed
 * tokens: a valid response has already consumed the rotating refresh token, so
 * the coordinator stores it before releasing anyone, rather than trusting the
 * SDK's later `saveTokens` to arrive on a request that may already be cancelled.
 *
 * A failure also decides what the SDK gets to parse. Pinned against
 * `@modelcontextprotocol/client` 2.3.1, `src/client/auth.ts`: `authInternal()`
 * swallows a refresh failure that is not an `OAuthError`, or is `server_error`,
 * and falls through to `startAuthorization`. All dispatched failures reach the
 * SDK as `invalid_grant`, except client refusals that also clear registration.
 * Provider hooks preserve the re-consent verdict for passive calls. Rebuilding
 * the response keeps provider text out of SDK output.
 */
export function refreshResponseOutcome(response: Response, signal?: AbortSignal): Promise<RefreshResponseOutcome> {
  return runEdge(authProgram<RefreshResponseOutcome>(refreshResponseOutcomeNative, [response, signal]));
}
const refreshResponseOutcomeNative = /* @__PURE__ */ registerAuth(
  refreshResponseOutcome,
  function (response: Response, signal?: AbortSignal) {
    return authFlow<RefreshResponseOutcome>(function* () {
      if (response.status >= 300 && response.status < 400) {
        return {
          failure: new Error("OAuth token endpoint redirected; authorization required."),
          verdict: { kind: "dead" },
          forSdk: sdkTokenFailure(response, "invalid_grant", 400),
        };
      }
      if (!response.ok) {
        let code: string | undefined;
        try {
          const body = (yield authCall(readRefreshResponse, [response, signal, false])) as unknown;
          if (body && typeof body === "object" && ("access_token" in body || "refresh_token" in body)) {
            throw new Error("OAuth refresh failure response may contain a rotation.");
          }
          code = oauthErrorCode(body);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
        const failure = new Error(`OAuth refresh failed with HTTP ${response.status}.`);
        return {
          failure,
          verdict: { kind: "dead" },
          forSdk: sdkTokenFailure(
            response,
            code === "invalid_client" || code === "unauthorized_client" ? code : "invalid_grant",
            400,
          ),
        };
      }
      const parsed = (yield authCall(readRefreshResponse, [response, signal, false])) as unknown;
      if (sdkAcceptsOAuthTokens(parsed)) {
        const { issuer: _ignored, ...tokens } = withWholeSecondLifetime(parsed as OAuthTokens);
        return { tokens };
      }
      if (oauthErrorCode(parsed) !== undefined) {
        return {
          failure: new Error("OAuth refresh was refused by the authorization server."),
          verdict: { kind: "dead" },
          forSdk: sdkTokenFailure(response, "invalid_grant", 400),
        };
      }
      throw new Error("OAuth refresh response did not match the token schema.");
    });
  },
);
