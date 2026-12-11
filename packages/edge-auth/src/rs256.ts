import { type FetchLike, keyFor, type KeyResolver, lookupKey } from "./jwks.js";
import { type Claims, checkHeader, checkTime, decodeJwt, readClock, validClockSkew, verifyRs256 } from "./jwt.js";

export const defaultJwtClockSkewSeconds = 30;

/** Keys from `jwksUrl` through the shared cache, or from `keys`. */
export type Rs256JwtConfig = {
  /** Leeway for `nbf`, in seconds (default `defaultJwtClockSkewSeconds`); `exp` has none. Anything but a finite number of at least 0 refuses every token. */
  readonly clockSkewSeconds?: number;
  /** How the JWKS is fetched (default `globalThis.fetch`). */
  readonly fetch?: FetchLike;
  /** Deadline of a JWKS fetch including its body, in ms (default `defaultJwksTimeoutMs`). */
  readonly timeoutMs?: number;
  /** The current time in ms (default `Date.now`). A JWKS cache period also ends after its length on `performance.now()`. */
  readonly now?: () => number;
} & (
  | { readonly jwksUrl: string; readonly keys?: KeyResolver }
  | { readonly jwksUrl?: string; readonly keys: KeyResolver }
);

export type JwtFailureReason =
  | "not_configured"
  | "malformed"
  | "unsupported_algorithm"
  | "unknown_key"
  | "bad_signature"
  | "expired"
  | "not_yet_valid"
  | "keys_unavailable";

export interface JwtFailure {
  readonly ok: false;
  /** `keys_unavailable` is a 503 (retry); every other reason is a 401. */
  readonly reason: JwtFailureReason;
  readonly message: string;
}

export type JwtResult = { readonly ok: true; readonly header: Claims; readonly claims: Claims } | JwtFailure;

const fail = (reason: JwtFailureReason, message: string): JwtFailure => ({ ok: false, reason, message });

/**
 * Any RS256 JWT: the header, a key for its `kid`, the signature, then `exp` (no leeway) and `nbf` when present. Checking
 * the issuer, audience and subject is the caller's: every claim is returned unchecked.
 */
export const verifyRs256Jwt = async (token: string, config: Rs256JwtConfig): Promise<JwtResult> => {
  const skew = config.clockSkewSeconds ?? defaultJwtClockSkewSeconds;
  const now = config.now ?? (() => Date.now());
  const jwksUrl = config.jwksUrl;
  const resolve: KeyResolver | undefined =
    config.keys ??
    (typeof jwksUrl === "string" && jwksUrl !== ""
      ? (kid) => keyFor({ url: jwksUrl, fetch: config.fetch, timeoutMs: config.timeoutMs, now }, kid)
      : undefined);
  if (resolve === undefined || !validClockSkew(skew))
    return fail("not_configured", "Token verification is not configured");
  const jwt = decodeJwt(token);
  if (jwt === undefined) return fail("malformed", "Malformed token");
  const headerCheck = checkHeader(jwt.header);
  if (headerCheck === "unsupported_algorithm") return fail("unsupported_algorithm", "Unsupported token algorithm");
  if (headerCheck === "malformed") return fail("malformed", "Token has no usable key id or an unsupported header");
  const lookup = await lookupKey(resolve, jwt.header.kid as string);
  if (lookup.kind === "unavailable") return fail("keys_unavailable", "The signing keys could not be fetched");
  if (lookup.kind === "unknown") return fail("unknown_key", "Token signed by an unknown key");
  if (!(await verifyRs256(lookup.key, jwt))) return fail("bad_signature", "Invalid token signature");
  const time = checkTime(jwt.claims, readClock(now), skew, 0);
  if (time === "expired") return fail("expired", "Token expired");
  if (time === "not_yet_valid") return fail("not_yet_valid", "Token not valid yet");
  return { ok: true, header: jwt.header, claims: jwt.claims };
};
