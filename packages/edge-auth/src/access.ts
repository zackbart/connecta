import { type FetchLike, keyFor, type KeyResolver, lookupKey } from "./jwks.js";
import {
  bindsTo,
  type Claims,
  checkHeader,
  checkTime,
  decodeJwt,
  readClock,
  validClockSkew,
  verifyRs256,
} from "./jwt.js";

export const defaultAccessClockSkewSeconds = 30;

export interface AccessVerifierOptions {
  /** The team domain, e.g. `seraphim-studio.cloudflareaccess.com`, with or without `https://`. Missing refuses every token. */
  readonly teamDomain: string | null | undefined;
  /**
   * The Access application AUD tag(s); a token passes when its `aud` contains any of them. Missing or empty, or a list
   * with any blank entry (`"a,,b".split(",")`), refuses every token.
   */
  readonly audience: string | ReadonlyArray<string> | null | undefined;
  /** Accept service-token JWTs (no email, a `common_name`) as `kind: "service"`. Default false: refused. */
  readonly allowServiceTokens?: boolean;
  /** Leeway for `nbf`, in seconds (default `defaultAccessClockSkewSeconds`); `exp` has none. Anything but a finite number of at least 0 refuses every token. */
  readonly clockSkewSeconds?: number;
  /** How the team's certs are fetched (default `globalThis.fetch`). */
  readonly fetch?: FetchLike;
  /** Deadline of a certs fetch including its body, in ms (default `defaultJwksTimeoutMs`). */
  readonly timeoutMs?: number;
  /** The current time in ms (default `Date.now`). A JWKS cache period also ends after its length on `performance.now()`. */
  readonly now?: () => number;
  /** Where verification keys come from, in place of the shared cache of the team's certs; `fetch` and `timeoutMs` then go unused. */
  readonly keys?: KeyResolver;
}

export interface AccessUser {
  readonly kind: "user";
  /** Unicode NFC, trimmed and lowercased (`normalizeEmail`). */
  readonly email: string;
  readonly sub: string;
  readonly name?: string;
  readonly claims: Claims;
}

export interface AccessService {
  readonly kind: "service";
  /** The service token's Client ID (`common_name`). */
  readonly commonName: string;
  readonly claims: Claims;
}

export type AccessIdentity = AccessUser | AccessService;

export type AccessFailureReason =
  | "not_configured"
  | "missing_token"
  | "malformed"
  | "unsupported_algorithm"
  | "unknown_key"
  | "bad_signature"
  | "wrong_issuer"
  | "expired"
  | "not_yet_valid"
  | "wrong_audience"
  | "wrong_type"
  | "no_email"
  | "no_subject"
  | "service_token"
  | "keys_unavailable";

export interface AccessFailure {
  readonly ok: false;
  /** `keys_unavailable` is a 503 (retry); every other reason is a 401. */
  readonly reason: AccessFailureReason;
  readonly message: string;
}

export type AccessResult = { readonly ok: true; readonly identity: AccessIdentity } | AccessFailure;

export interface AccessVerifier {
  readonly verify: (token: string | null | undefined) => Promise<AccessResult>;
}

export const accessCertsUrl = (teamDomain: string): string =>
  `https://${normalizeTeamDomain(teamDomain)}/cdn-cgi/access/certs`;

export const normalizeEmail = (email: string): string => email.normalize("NFC").trim().toLowerCase();

const normalizeTeamDomain = (teamDomain: string): string =>
  teamDomain
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const fail = (reason: AccessFailureReason, message: string): AccessFailure => ({ ok: false, reason, message });

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

export const createAccessVerifier = (options: AccessVerifierOptions): AccessVerifier => {
  const teamDomain = typeof options.teamDomain === "string" ? normalizeTeamDomain(options.teamDomain) : "";
  const audienceList: ReadonlyArray<unknown> =
    typeof options.audience === "string" ? [options.audience] : Array.isArray(options.audience) ? options.audience : [];
  const audiences = audienceList.flatMap((aud) => (typeof aud === "string" && aud.trim() !== "" ? [aud.trim()] : []));
  const skew = options.clockSkewSeconds ?? defaultAccessClockSkewSeconds;
  const configured =
    audiences.length > 0 &&
    audiences.length === audienceList.length &&
    /^[a-z0-9.-]+$/.test(teamDomain) &&
    teamDomain.includes(".") &&
    validClockSkew(skew);
  const issuer = `https://${teamDomain}`;
  const now = options.now ?? (() => Date.now());
  const source = { url: `${issuer}/cdn-cgi/access/certs`, fetch: options.fetch, timeoutMs: options.timeoutMs, now };
  const resolve: KeyResolver = options.keys ?? ((kid) => keyFor(source, kid));

  const verify = async (token: string | null | undefined): Promise<AccessResult> => {
    if (!configured) return fail("not_configured", "Access sign-in is not configured");
    if (token === null || token === undefined || token.trim() === "") return fail("missing_token", "No Access token");
    const jwt = decodeJwt(token.trim());
    if (jwt === undefined) return fail("malformed", "Malformed Access token");
    const { header, claims } = jwt;
    const headerCheck = checkHeader(header);
    if (headerCheck === "unsupported_algorithm")
      return fail("unsupported_algorithm", "Unsupported Access token algorithm");
    if (headerCheck === "malformed")
      return fail("malformed", "Access token has no usable key id or an unsupported header");
    const lookup = await lookupKey(resolve, header.kid as string);
    if (lookup.kind === "unavailable") return fail("keys_unavailable", "The Access signing keys could not be fetched");
    if (lookup.kind === "unknown") return fail("unknown_key", "Access token signed by an unknown key");
    if (!(await verifyRs256(lookup.key, jwt))) return fail("bad_signature", "Invalid Access token signature");
    if (claims.iss !== issuer) return fail("wrong_issuer", "Access token from another team");
    const time = checkTime(claims, readClock(now), skew, 0);
    if (time === "expired") return fail("expired", "Access token expired");
    if (time === "not_yet_valid") return fail("not_yet_valid", "Access token not valid yet");
    if (!bindsTo(claims.aud, audiences)) return fail("wrong_audience", "Access token for another application");
    if (claims.type !== "app") return fail("wrong_type", "Not an Access application token");
    if (nonEmpty(claims.email)) {
      if (!emailPattern.test(claims.email.trim())) return fail("no_email", "Access token has no valid email");
      if (!nonEmpty(claims.sub)) return fail("no_subject", "Access token has no subject");
      const name = nonEmpty(claims.name) ? claims.name.trim() : undefined;
      return {
        ok: true,
        identity: {
          kind: "user",
          email: normalizeEmail(claims.email),
          sub: claims.sub,
          ...(name === undefined ? {} : { name }),
          claims,
        },
      };
    }
    if (nonEmpty(claims.common_name)) {
      if (options.allowServiceTokens !== true) return fail("service_token", "A service token is not accepted here");
      return { ok: true, identity: { kind: "service", commonName: claims.common_name, claims } };
    }
    return fail("no_email", "Access token has no email");
  };

  return { verify };
};

const readCookie = (header: string | null, name: string): string | undefined => {
  for (const part of (header ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1 || part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    return value === "" ? undefined : value;
  }
  return undefined;
};

/**
 * The Access token of a request: the `Cf-Access-Jwt-Assertion` header, else (with `cookie: true`) the
 * `CF_Authorization` cookie, which browsers still send on paths Access bypasses.
 */
export const accessTokenFromRequest = (
  request: Request,
  options: { readonly cookie?: boolean } = {},
): string | undefined => {
  const header = request.headers.get("cf-access-jwt-assertion")?.trim();
  if (header !== undefined && header !== "") return header;
  return options.cookie === true ? readCookie(request.headers.get("cookie"), "CF_Authorization") : undefined;
};
