import { type FetchLike, keyFor, type KeyResolver, lookupKey } from "./jwks.js";
import { bindsTo, type Claims, checkHeader, checkTime, decodeJwt, readClock, verifyRs256 } from "./jwt.js";

export const defaultClerkClockSkewSeconds = 5;

export interface ClerkKeysConfig {
  /** The Clerk Frontend API origin the tokens are issued by (`iss`), e.g. `https://clerk.seraphim.studio`. */
  readonly issuer: string;
  /** Where the signing keys are: `<issuer>/.well-known/jwks.json`. Configuration, never the token. */
  readonly jwksUrl: string;
  /** Leeway for `exp` and `nbf`, in seconds (default `defaultClerkClockSkewSeconds`). */
  readonly clockSkewSeconds?: number;
  /** How the JWKS is fetched (default `globalThis.fetch`). */
  readonly fetch?: FetchLike;
  /** Deadline of a JWKS fetch including its body, in ms (default `defaultJwksTimeoutMs`). */
  readonly timeoutMs?: number;
  /** The current time in ms (default `Date.now`). A JWKS cache period also ends after its length on `performance.now()`. */
  readonly now?: () => number;
  /** Where verification keys come from, in place of the shared cache of `jwksUrl`; `fetch` and `timeoutMs` then go unused. */
  readonly keys?: KeyResolver;
}

export interface ClerkSessionConfig extends ClerkKeysConfig {
  /** Allowed `azp` (the origins that may present a session). Empty: `azp` is not checked. */
  readonly authorizedParties: ReadonlyArray<string>;
}

export interface ClerkOAuthConfig extends ClerkKeysConfig {
  /** The endpoint's canonical URL (its protected-resource metadata's `resource`): `aud` must contain exactly this. */
  readonly resource: string;
}

export type ClerkFailureReason =
  | "malformed"
  | "wrong_token_kind"
  | "unsupported_algorithm"
  | "unknown_key"
  | "bad_signature"
  | "wrong_issuer"
  | "expired"
  | "not_yet_valid"
  | "wrong_party"
  | "wrong_audience"
  | "no_user"
  | "keys_unavailable";

export interface ClerkFailure {
  readonly ok: false;
  /** `keys_unavailable` is a 503 (retry); every other reason is a 401. */
  readonly reason: ClerkFailureReason;
  readonly message: string;
}

export interface ClerkSession {
  readonly userId: string;
  readonly sessionId?: string;
  readonly claims: Claims;
}

export interface ClerkOAuthUser {
  readonly userId: string;
  readonly clientId?: string;
  readonly claims: Claims;
}

export type ClerkSessionResult = ({ readonly ok: true } & ClerkSession) | ClerkFailure;
export type ClerkOAuthResult = ({ readonly ok: true } & ClerkOAuthUser) | ClerkFailure;

export const clerkKeysUnavailableMessage = "The session signing keys could not be fetched";

const fail = (reason: ClerkFailureReason, message: string): ClerkFailure => ({ ok: false, reason, message });

const userIdPattern = /^user_[A-Za-z0-9]{1,64}$/;

// Upstream: https://www.rfc-editor.org/rfc/rfc9068#section-2.1 a JWT access token's typ is at+jwt or application/at+jwt, compared ignoring case; Clerk's SDK identifies its OAuth access tokens the same way.
const isOAuthType = (typ: unknown): boolean =>
  typeof typ === "string" && ["at+jwt", "application/at+jwt"].includes(typ.toLowerCase());

const keySource = (config: ClerkKeysConfig) => {
  const source = {
    url: config.jwksUrl,
    fetch: config.fetch,
    timeoutMs: config.timeoutMs,
    now: config.now ?? (() => Date.now()),
  };
  const resolve: KeyResolver = config.keys ?? ((kid) => keyFor(source, kid));
  return { now: source.now, resolve };
};

/**
 * A Clerk session token: RS256 against the configured JWKS, `iss`, `exp`/`nbf`, `azp` when parties are configured,
 * and a `user_` subject. An OAuth access token (`typ: at+jwt`, or a `client_id` claim) is never a session.
 */
export const verifyClerkSessionToken = async (
  token: string,
  config: ClerkSessionConfig,
): Promise<ClerkSessionResult> => {
  const jwt = decodeJwt(token);
  if (jwt === undefined) return fail("malformed", "Malformed session token");
  const { header, claims } = jwt;
  const headerCheck = checkHeader(header);
  if (headerCheck === "unsupported_algorithm")
    return fail("unsupported_algorithm", "Unsupported session token algorithm");
  if (isOAuthType(header.typ) || "client_id" in claims)
    return fail("wrong_token_kind", "An OAuth access token is not a session");
  if (headerCheck === "malformed")
    return fail("malformed", "Session token has no usable key id or an unsupported header");
  const source = keySource(config);
  const lookup = await lookupKey(source.resolve, header.kid as string);
  if (lookup.kind === "unavailable") return fail("keys_unavailable", clerkKeysUnavailableMessage);
  if (lookup.kind === "unknown") return fail("unknown_key", "Session token signed by an unknown key");
  if (!(await verifyRs256(lookup.key, jwt))) return fail("bad_signature", "Invalid session token signature");
  if (claims.iss !== config.issuer) return fail("wrong_issuer", "Session token from another issuer");
  const time = checkTime(claims, readClock(source.now), config.clockSkewSeconds ?? defaultClerkClockSkewSeconds);
  if (time === "expired") return fail("expired", "Session token expired");
  if (time === "not_yet_valid") return fail("not_yet_valid", "Session token not valid yet");
  if (
    config.authorizedParties.length > 0 &&
    (typeof claims.azp !== "string" || !config.authorizedParties.includes(claims.azp))
  ) {
    return fail("wrong_party", "Session token for another origin");
  }
  if (typeof claims.sub !== "string" || !userIdPattern.test(claims.sub))
    return fail("no_user", "Session token has no user");
  return { ok: true, userId: claims.sub, ...(typeof claims.sid === "string" ? { sessionId: claims.sid } : {}), claims };
};

/**
 * A Clerk OAuth JWT access token for one endpoint: `typ` an access token's, the session keys and issuer, and `aud`
 * containing the endpoint's exact URL (and `resource` too, if the token has one). Never normalised. Sessions,
 * opaque `oat_` tokens and M2M tokens are refused.
 */
export const verifyClerkOAuthToken = async (token: string, config: ClerkOAuthConfig): Promise<ClerkOAuthResult> => {
  const jwt = decodeJwt(token);
  if (jwt === undefined) return fail("malformed", "Not an OAuth access token");
  const { header, claims } = jwt;
  if (!isOAuthType(header.typ)) return fail("wrong_token_kind", "Not an OAuth access token");
  const headerCheck = checkHeader(header);
  if (headerCheck === "unsupported_algorithm")
    return fail("unsupported_algorithm", "Unsupported access token algorithm");
  if (headerCheck === "malformed")
    return fail("malformed", "Access token has no usable key id or an unsupported header");
  const source = keySource(config);
  const lookup = await lookupKey(source.resolve, header.kid as string);
  if (lookup.kind === "unavailable") return fail("keys_unavailable", clerkKeysUnavailableMessage);
  if (lookup.kind === "unknown") return fail("unknown_key", "Access token signed by an unknown key");
  if (!(await verifyRs256(lookup.key, jwt))) return fail("bad_signature", "Invalid access token signature");
  if (claims.iss !== config.issuer) return fail("wrong_issuer", "Access token from another issuer");
  const time = checkTime(claims, readClock(source.now), config.clockSkewSeconds ?? defaultClerkClockSkewSeconds);
  if (time === "expired") return fail("expired", "Access token expired");
  if (time === "not_yet_valid") return fail("not_yet_valid", "Access token not valid yet");
  if (!bindsTo(claims.aud, [config.resource])) return fail("wrong_audience", "Access token for another resource");
  if ("resource" in claims && !bindsTo(claims.resource, [config.resource]))
    return fail("wrong_audience", "Access token for another resource");
  if (typeof claims.sub !== "string" || !userIdPattern.test(claims.sub))
    return fail("no_user", "Access token has no user");
  return {
    ok: true,
    userId: claims.sub,
    ...(typeof claims.client_id === "string" ? { clientId: claims.client_id } : {}),
    claims,
  };
};
