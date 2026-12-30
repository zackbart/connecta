import { isRecord } from "../json-record.js";
import type { ClerkGateClient, ClerkUser } from "./clerk-sdk/client.js";
import { Effect } from "effect";
import { appRequestOrigin, isAppOrigin } from "../app-origin.js";
import { authorizationCredential, authorizationRequest, isMachineCredential } from "../inbound-credential.js";
import { fromSignal, runEdge } from "../runtime/run.js";
import {
  authAll,
  authCall,
  authDetached,
  authFetch,
  authFlow,
  authInvoke,
  authMethod,
  authProgram,
  authValue,
  registerAuth,
} from "./native.js";

import { decodeJwt } from "@zackbart/edge-auth";
import { failureRecord, logFailure, type AuthDenialReason } from "../operator-record.js";
import { assertNoRetiredToolkitOptions } from "../retired-toolkits.js";
import type { AuthResult, InboundAuth } from "../types.js";
import { clerkSigningKeys } from "./clerk-signing-keys.js";
import { createByteReadingClerkClient } from "./clerk-transport.js";

export type { ClerkGateClient, ClerkUser } from "./clerk-sdk/client.js";

function logDenial(reason: AuthDenialReason, failure?: unknown): void {
  logFailure(console, "Clerk request denied", failureRecord({ reason }, failure));
}

export interface ClerkAuthOptions {
  publishableKey: string;
  secretKey: string;
  /**
   * Public base URL of this deployment: what tokens' resource and sessions'
   * `azp` are checked against. Defaults to `ConnectaConfig.publicUrl`. One of
   * the two is required; a request's Host never substitutes for it. A local
   * deployment names its loopback origin, such as `http://localhost:8787`.
   */
  publicUrl?: string;
  /**
   * OAuth client IDs dedicated to this deployment, used only when a verified
   * access token has no audience/resource claim. Omitted or `[]` requires
   * resource-bound tokens, both JWT and opaque. Enable Clerk's
   * `aud_claim_enabled` setting and request the endpoint URL as `resource`.
   * A present audience/resource must match
   * the canonical `/mcp` URL even for an allowlisted client.
   * Never share these clients with another resource server. Pool grants still
   * narrow access; the fallback client list applies to every pool.
   */
  allowedOAuthClientIds?: readonly string[];
  /**
   * The one Clerk Organization this deployment admits, as its `org_…` ID,
   * so one Clerk instance can serve many deployments. Every admitted Clerk
   * user must be a member: connecta asks Clerk's Backend API and caches the
   * answer per organization and user for 60 seconds from the start of the
   * lookup (30 for a non-member). Organization claims in tokens and sessions
   * are never read. A failed or timed-out lookup refuses admission. Requires
   * resource-bound tokens, so it cannot be
   * combined with a nonempty `allowedOAuthClientIds`. Organization roles grant
   * nothing; `maintainers` and pool `members` still decide what an admitted
   * user reaches.
   */
  organizationId?: string;
  /**
   * Exact origins of your own apps on this same Clerk instance, e.g.
   * `["https://app.example.com"]`. A person signed in to one may list, connect
   * and disconnect their own personal connections here from that app, by
   * sending its session token as a Bearer. Shared connections, operator data
   * and tokens stay refused. HTTPS, or HTTP on loopback.
   */
  appOrigins?: readonly string[];
  /**
   * Those of `appOrigins` where a maintainer may also connect, disconnect and
   * replace this deployment's shared connections. List only apps your own
   * staff use. Everyone else keeps to their personal connections there.
   */
  sharedAppOrigins?: readonly string[];
  /**
   * Email domains this deployment admits, e.g. `["acme.com"]`. An
   * authenticated user whose verified primary email is not on one of them is
   * rejected exactly like a `gate` rejection. Matching is exact on the whole
   * domain and case-insensitive: `acme.com` admits neither `evil-acme.com` nor
   * `mail.acme.com` — spell a subdomain out to allow it. Entries must be ASCII
   * (punycode for an internationalized domain) and are validated at
   * construction. Absent ⇒ every authenticated user passes this check, as
   * before the option existed. Governs Clerk sign-in only: a co-configured machine
   * access token has no email to read and is admitted without a domain check.
   */
  allowedDomains?: readonly string[];
  /**
   * Optional allow-list hook using Connecta's bundled user lookup client. It
   * admits only by returning or resolving to `true`; any other value refuses.
   * Its verdict, together with `allowedDomains`, is cached per user for 60
   * seconds from the start of the lookup (30 for a refusal).
   */
  gate?: (userId: string, clerk: ClerkGateClient) => boolean | Promise<boolean>;
  /** Advertised scopes in protected-resource metadata. */
  scopes?: string[];
  /** Optional hosted Account Portal sign-in URL for operator pages. Absolute https only. */
  signInUrl?: string;
  /** Optional hosted Account Portal sign-up URL for operator pages. Absolute https only. */
  signUpUrl?: string;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, mcp-protocol-version",
};

function fapiUrl(publishableKey: string): string {
  const shape =
    " Copy the publishable key from the Clerk dashboard: `pk_test_` or " +
    "`pk_live_` followed by the base64-encoded Frontend API domain.";
  if (typeof publishableKey !== "string" || publishableKey === "") {
    throw new Error("clerkAuth: `publishableKey` is missing or not a string." + shape);
  }
  const encoded = /^pk_(?:test|live)_([A-Za-z0-9+/=]+)$/.exec(publishableKey)?.[1];
  if (encoded === undefined) {
    throw new Error("clerkAuth: `publishableKey` is not a Clerk publishable key." + shape);
  }
  let decoded: string;
  try {
    decoded = atob(encoded);
  } catch {
    throw new Error("clerkAuth: `publishableKey` does not carry decodable base64." + shape);
  }
  // Upstream: https://github.com/clerk/javascript/blob/main/packages/shared/src/keys.ts a publishable key encodes its Frontend API domain followed by a `$` terminator
  const domain = decoded.replace(/\$$/, "");
  if (!isDomain(domain)) {
    throw new Error("clerkAuth: `publishableKey` does not decode to a Frontend API domain." + shape);
  }
  return `https://${domain}`;
}

function validatedAppOrigins({
  appOrigins: origins = [],
  sharedAppOrigins: shared,
  publicUrl,
}: ClerkAuthOptions): readonly string[] {
  if (!Array.isArray(origins) || !origins.every(isAppOrigin) || new Set(origins).size !== origins.length) {
    throw new Error("clerkAuth: `appOrigins` must be distinct exact HTTPS origins, or HTTP on loopback.");
  }
  if (publicUrl !== undefined && origins.includes(new URL(publicUrl).origin)) {
    throw new Error("clerkAuth: `appOrigins` must not list this deployment's own `publicUrl`.");
  }
  if (shared !== undefined && (!Array.isArray(shared) || !shared.every((origin) => origins.includes(origin)))) {
    throw new Error("clerkAuth: every `sharedAppOrigins` entry must also be in `appOrigins`.");
  }
  return [...origins];
}

const GATE_ALLOWED_TTL_MS = 60 * 1000;
const GATE_FORBIDDEN_TTL_MS = 30 * 1000;
const BACKEND_LOOKUP_TIMEOUT_MS = 10_000;
// Upstream: https://clerk.com/docs/guides/how-clerk-works/system-limits the Backend API quota is per Clerk instance, so these caps bound bursts, not rates
const ORGANIZATION_MAX_BACKEND_LOOKUPS = 16;
const ORGANIZATION_MAX_BACKEND_LOOKUPS_PER_IDENTITY = 2;
const BACKEND_RETRY_DEFAULT_MS = 10_000;
const BACKEND_RETRY_MAX_MS = 60_000;
const MAX_BACKEND_RESPONSE_BYTES = 65_536;
const ACTIVITY_LABEL_TTL_MS = 5 * 60 * 1000;
const ACTIVITY_LABEL_MISS_TTL_MS = 30 * 1000;
const ACTIVITY_LABEL_LOOKUP_TIMEOUT_MS = 1_250;
const ACTIVITY_LABEL_MAX_IN_FLIGHT = 8;
const GATE_CACHE_MAX_IDENTITIES = 1_024;
const ACTIVITY_LABEL_MAX_LENGTH = 160;

interface ClockReading {
  readonly wall: number;
  readonly monotonic: number;
}

function readClocks(): ClockReading {
  return { wall: Date.now(), monotonic: performance.now() };
}

function ageWithin(age: number, ttl: number): boolean {
  return age >= 0 && age < ttl;
}

function withinTtl(started: ClockReading, ttl: number): boolean {
  const now = readClocks();
  return ageWithin(now.wall - started.wall, ttl) && ageWithin(now.monotonic - started.monotonic, ttl);
}

interface VerdictLookup {
  readonly started: ClockReading;
  readonly sequence: number;
}

interface CachedVerdict extends VerdictLookup {
  readonly allowed?: boolean;
}

function verdictTtl(allowed: boolean): number {
  return allowed ? GATE_ALLOWED_TTL_MS : GATE_FORBIDDEN_TTL_MS;
}

function verdictCache() {
  const verdicts = new Map<string, CachedVerdict>();
  let lookupsStarted = 0;
  let evictedSequence = 0;
  return {
    begin: (): VerdictLookup => ({ started: readClocks(), sequence: ++lookupsStarted }),
    read(key: string): boolean | undefined {
      const verdict = verdicts.get(key);
      if (verdict?.allowed === undefined) return undefined;
      if (!withinTtl(verdict.started, verdictTtl(verdict.allowed))) {
        verdicts.set(key, { started: verdict.started, sequence: verdict.sequence });
        return undefined;
      }
      verdicts.delete(key);
      verdicts.set(key, verdict);
      return verdict.allowed;
    },
    write(key: string, lookup: VerdictLookup, allowed: boolean): void {
      const verdict: CachedVerdict = withinTtl(lookup.started, verdictTtl(allowed)) ? { ...lookup, allowed } : lookup;
      const current = verdicts.get(key);
      if (current && current.sequence > verdict.sequence) return;
      if (verdict.sequence <= evictedSequence) {
        if (current && current.sequence < verdict.sequence) verdicts.delete(key);
        return;
      }
      verdicts.delete(key);
      verdicts.set(key, verdict);
      if (verdicts.size <= GATE_CACHE_MAX_IDENTITIES) return;
      const [oldestKey, oldest] = verdicts.entries().next().value!;
      verdicts.delete(oldestKey);
      evictedSequence = Math.max(evictedSequence, oldest.sequence);
    },
  };
}

function readIdentityCache<K, V extends { started: ClockReading; ttl: number }>(
  cache: Map<K, V>,
  key: K,
): V | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  cache.delete(key);
  if (!withinTtl(hit.started, hit.ttl)) return undefined;
  cache.set(key, hit);
  return hit;
}

function writeIdentityCache<K, V>(cache: Map<K, V>, key: K, value: V): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size <= GATE_CACHE_MAX_IDENTITIES) return;
  const oldest = cache.keys().next();
  if (!oldest.done) cache.delete(oldest.value);
}

function cleanActivityLabel(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const compact = value.replace(/\s+/gu, " ").trim();
  if (!compact) return undefined;
  return Array.from(compact).slice(0, ACTIVITY_LABEL_MAX_LENGTH).join("");
}

function activityLabelForUser(user: ClerkUser): string | undefined {
  const fullName = user.fullName ?? [user.firstName, user.lastName].filter(Boolean).join(" ");
  const primary = user.emailAddresses?.find(
    (address) => address.id === user.primaryEmailAddressId && address.verification?.status === "verified",
  );
  return cleanActivityLabel(fullName) ?? cleanActivityLabel(primary?.emailAddress) ?? cleanActivityLabel(user.username);
}

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function isDomain(domain: string): boolean {
  return (
    domain.length > 0 &&
    domain.length <= 253 &&
    domain.includes(".") &&
    domain.split(".").every((label) => DOMAIN_LABEL_RE.test(label))
  );
}

function normalizeAllowedDomains(value: readonly string[] | undefined): ReadonlySet<string> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error("clerkAuth: `allowedDomains` must be an array of domains.");
  }
  if (value.length === 0) {
    throw new Error(
      "clerkAuth: `allowedDomains` is empty. List at least one domain, or " +
        "drop the option to admit every authenticated user.",
    );
  }
  const domains = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") {
      throw new Error(`clerkAuth: \`allowedDomains\` entry ${JSON.stringify(entry)} is not a string.`);
    }
    const domain = entry.trim();
    if (!isDomain(domain)) {
      const hint = domain.includes("@") ? " Write the domain alone, with no `@` and no local part." : "";
      throw new Error(
        `clerkAuth: \`allowedDomains\` entry ${JSON.stringify(entry)} is not a ` +
          `domain (expected something like "acme.com").${hint}`,
      );
    }
    domains.add(domain.toLowerCase());
  }
  return domains;
}

function normalizeOAuthClientIds(value: readonly string[] | undefined): ReadonlySet<string> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value)) {
    throw new Error(
      "clerkAuth: `allowedOAuthClientIds` must be an array of OAuth client IDs. " +
        "Omit it or use [] to require resource-bound OAuth tokens.",
    );
  }
  for (const id of value) {
    if (typeof id !== "string" || !/^[\x21-\x7e]+$/.test(id) || id === "*") {
      throw new Error(
        "clerkAuth: `allowedOAuthClientIds` entries must be nonempty, non-wildcard client IDs without whitespace.",
      );
    }
  }
  return new Set(value);
}

function normalizeOrganizationId(value: string | undefined, allowedOAuthClientIds: ReadonlySet<string>) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^org_[A-Za-z0-9_]{27}$/.test(value)) {
    throw new Error(
      "clerkAuth: `organizationId` is not a Clerk organization ID. Copy it from " +
        "the Clerk dashboard: `org_` followed by 27 letters and digits.",
    );
  }
  if (allowedOAuthClientIds.size > 0) {
    throw new Error(
      "clerkAuth: `organizationId` requires resource-bound OAuth tokens. Remove " +
        "`allowedOAuthClientIds` and enable Clerk's resource audiences.",
    );
  }
  return value;
}

function organizationMember(
  secretKey: string,
  organizationId: string,
  userId: string,
  signal: AbortSignal,
): Promise<boolean> {
  return runEdge(authProgram<boolean>(organizationMemberNative, [secretKey, organizationId, userId, signal]));
}
const organizationMemberNative = /* @__PURE__ */ registerAuth(
  organizationMember,
  function (secretKey: string, organizationId: string, userId: string, signal: AbortSignal) {
    return authFlow<boolean>(function* () {
      const url = new URL(`https://api.clerk.com/v1/organizations/${encodeURIComponent(organizationId)}/memberships`);
      url.searchParams.set("user_id", userId);
      const list = (yield authCall(backendJson, [
        url,
        { headers: { Authorization: `Bearer ${secretKey}`, "Clerk-API-Version": "2026-05-12" } },
        signal,
      ])) as unknown;
      if (!isRecord(list) || !Array.isArray(list.data)) {
        throw new Error("Organization membership response invalid");
      }
      return list.data.some(
        (membership: any) =>
          isRecord(membership) &&
          membership.object === "organization_membership" &&
          isRecord(membership.organization) &&
          membership.organization.id === organizationId &&
          isRecord(membership.public_user_data) &&
          membership.public_user_data.user_id === userId,
      );
    });
  },
);

function backendJson(url: URL | string, init: RequestInit, signal: AbortSignal): Promise<unknown> {
  return runEdge(authProgram<unknown>(backendJsonNative, [url, init, signal]));
}
const backendJsonNative = /* @__PURE__ */ registerAuth(
  backendJson,
  function (url: URL | string, init: RequestInit, signal: AbortSignal) {
    return authFlow<unknown>(function* () {
      const settled = new AbortController();
      const request = AbortSignal.any([signal, settled.signal, AbortSignal.timeout(BACKEND_LOOKUP_TIMEOUT_MS)]);
      let response: Response | undefined;
      try {
        // Upstream: https://developers.cloudflare.com/workers/configuration/compatibility-flags/#reject-redirects-in-fetch before 2026-12-22 without fetch_redirect_error, workerd throws on redirect: "error", so a redirect is refused from "manual"
        response = (yield authFetch(url, { ...init, redirect: "manual", signal: request })) as Response;
        if (response.status === 429) throw new BackendRateLimited(backendRetryMs(response.headers.get("Retry-After")));
        if (response.status >= 300 && response.status < 400) throw new Error("Clerk Backend API request redirected");
        if (!response.ok) throw new Error("Clerk Backend API request failed");
        return JSON.parse((yield authCall(boundedText, [response, request])) as string);
      } finally {
        settled.abort();
        void response?.body?.cancel().catch(() => {});
      }
    });
  },
);

class BackendRateLimited extends Error {
  constructor(readonly retryMs: number) {
    super("Clerk Backend API rate limited");
  }
}

class OrganizationLookupBusy extends Error {
  constructor(readonly retrySeconds: number) {
    super("Clerk organization lookup busy");
  }
}

function backendRetryMs(value: string | null): number {
  let delay = BACKEND_RETRY_DEFAULT_MS;
  if (value !== null) {
    const parsed = /^\d+$/.test(value)
      ? Number(value) * 1_000
      : /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)
        ? Date.parse(value) - Date.now()
        : NaN;
    if (!Number.isNaN(parsed)) delay = parsed;
  }
  return Math.max(1_000, Math.min(BACKEND_RETRY_MAX_MS, delay));
}

function boundedText(response: Response, signal: AbortSignal): Promise<string> {
  return runEdge(authProgram<string>(boundedTextNative, [response, signal]));
}
const boundedTextNative = /* @__PURE__ */ registerAuth(boundedText, function (response: Response, signal: AbortSignal) {
  return authFlow<string>(function* () {
    const reader = response.body?.getReader();
    if (!reader) return "";
    void reader.closed.catch(() => {});
    const cancel = () => void reader.cancel().catch(() => {});
    signal.addEventListener("abort", cancel, { once: true });
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    try {
      while (true) {
        signal.throwIfAborted();
        const { done, value } = (yield authInvoke(reader, "read", [])) as ReadableStreamReadResult<any>;
        signal.throwIfAborted();
        if (done) return text + decoder.decode();
        size += value.byteLength;
        if (size > MAX_BACKEND_RESPONSE_BYTES) throw new Error("Clerk Backend API response too large");
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      reader.releaseLock();
    }
  });
});

function oauthBindingRejection(
  claims: Readonly<Record<string, unknown>>,
  resource: string,
  clientId: string,
  allowedClientIds: ReadonlySet<string>,
): "oauth_client_not_allowed" | "oauth_binding_mismatch" | null {
  const bindings = ["aud", "resource"].filter((key) => Object.prototype.hasOwnProperty.call(claims, key));
  if (bindings.length === 0) {
    return allowedClientIds.has(clientId) ? null : "oauth_client_not_allowed";
  }
  const matches = bindings.every((key) => {
    const value = claims[key];
    const audiences = Array.isArray(value) ? value : [value];
    return (
      audiences.length > 0 &&
      audiences.every((audience) => typeof audience === "string" && audience.length > 0) &&
      audiences.includes(resource)
    );
  });
  return matches ? null : "oauth_binding_mismatch";
}

// Upstream: https://github.com/clerk/javascript/blob/@clerk%2Fbackend@3.12.0/packages/backend/src/api/resources/IdPOAuthAccessToken.ts @clerk/backend 3.12.0 drops `aud` when it deserializes an OAuth token, so the verification endpoint is read directly
function opaqueOAuthClaims(
  token: string,
  secretKey: string,
  userId: string | null,
  clientId: string,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  return runEdge(
    authProgram<Record<string, unknown>>(opaqueOAuthClaimsNative, [token, secretKey, userId, clientId, signal]),
  );
}
const opaqueOAuthClaimsNative = /* @__PURE__ */ registerAuth(
  opaqueOAuthClaims,
  function (token: string, secretKey: string, userId: string | null, clientId: string, signal: AbortSignal) {
    return authFlow<Record<string, unknown>>(function* () {
      const claims = (yield authCall(backendJson, [
        "https://api.clerk.com/v1/oauth_applications/access_tokens/verify",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${secretKey}`,
            "Content-Type": "application/json",
            "Clerk-API-Version": "2026-05-12",
          },
          body: JSON.stringify({ access_token: token }),
        },
        signal,
      ])) as unknown;
      if (
        !claims ||
        typeof claims !== "object" ||
        Array.isArray(claims) ||
        !("object" in claims) ||
        claims.object !== "clerk_idp_oauth_access_token" ||
        !("subject" in claims) ||
        claims.subject !== userId ||
        !("client_id" in claims) ||
        claims.client_id !== clientId ||
        !("revoked" in claims) ||
        claims.revoked !== false ||
        !("expired" in claims) ||
        claims.expired !== false
      ) {
        throw new Error("Opaque OAuth verification response invalid");
      }
      return claims as Record<string, unknown>;
    });
  },
);

function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  const domain = email.slice(at + 1);
  return isDomain(domain) ? domain.toLowerCase() : null;
}

function assertPublicUrl(value: unknown): void {
  if (value === undefined) return;
  let url: URL | undefined;
  try {
    url = typeof value === "string" ? new URL(value) : undefined;
  } catch {
    url = undefined;
  }
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new Error("clerkAuth: `publicUrl` must be an absolute http(s) URL without credentials.");
  }
}

/**
 * Clerk inbound auth.
 *
 * `organizationId`, `allowedDomains`, and `gate` decide who is admitted; each
 * configured check must pass.
 */
export function clerkAuth(opts: ClerkAuthOptions): InboundAuth {
  assertPublicUrl(opts.publicUrl);
  assertNoRetiredToolkitOptions("clerkAuth", opts);
  const frontendApiUrl = fapiUrl(opts.publishableKey);
  const signingKeys = clerkSigningKeys(
    authMethod((signal: AbortSignal) =>
      authCall(backendJson, [
        "https://api.clerk.com/v1/jwks",
        { headers: { Authorization: `Bearer ${opts.secretKey}`, "Clerk-API-Version": "2026-05-12" } },
        signal,
      ]),
    ),
  );
  const allowedDomains = normalizeAllowedDomains(opts.allowedDomains);
  const allowedOAuthClientIds = normalizeOAuthClientIds(opts.allowedOAuthClientIds);
  const organizationId = normalizeOrganizationId(opts.organizationId, allowedOAuthClientIds);
  const requestedScopes = opts.scopes ?? ["openid", "profile", "email"];
  if (
    !Array.isArray(requestedScopes) ||
    requestedScopes.some((scope) => typeof scope !== "string" || !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope))
  ) {
    throw new Error("clerkAuth: `scopes` must contain OAuth scope tokens without whitespace, quotes, or backslashes.");
  }
  const scopes = [...requestedScopes];
  const gateVerdicts = verdictCache();
  const memberships = verdictCache();
  let activeOrganizationLookups = 0;
  const organizationLookupsByIdentity = new Map<string, number>();
  let organizationRetryUntil: ClockReading | undefined;
  const organizationRetryMs = (now: ClockReading): number => {
    if (organizationRetryUntil === undefined) return 0;
    const remaining = Math.min(
      organizationRetryUntil.wall - now.wall,
      organizationRetryUntil.monotonic - now.monotonic,
    );
    return remaining > 0 ? remaining : 0;
  };

  const organizationLookup = authMethod(<T>(userId: string, signal: AbortSignal, lookup: () => Promise<T>) => {
    return authFlow<T>(function* () {
      const retryMs = organizationRetryMs(readClocks());
      if (retryMs > 0) throw new OrganizationLookupBusy(Math.ceil(retryMs / 1000));
      const activeForIdentity = organizationLookupsByIdentity.get(userId) ?? 0;
      if (
        activeOrganizationLookups >= ORGANIZATION_MAX_BACKEND_LOOKUPS ||
        activeForIdentity >= ORGANIZATION_MAX_BACKEND_LOOKUPS_PER_IDENTITY
      ) {
        throw new OrganizationLookupBusy(1);
      }
      signal.throwIfAborted();
      activeOrganizationLookups++;
      organizationLookupsByIdentity.set(userId, activeForIdentity + 1);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        activeOrganizationLookups--;
        const remaining = organizationLookupsByIdentity.get(userId)! - 1;
        if (remaining === 0) organizationLookupsByIdentity.delete(userId);
        else organizationLookupsByIdentity.set(userId, remaining);
      };
      signal.addEventListener("abort", release, { once: true });
      try {
        return (yield authCall(lookup, [])) as Awaited<T>;
      } catch (error) {
        if (error instanceof BackendRateLimited) {
          const now = readClocks();
          const wait = Math.max(organizationRetryMs(now), error.retryMs);
          organizationRetryUntil = { wall: now.wall + wait, monotonic: now.monotonic + wait };
          throw new OrganizationLookupBusy(Math.ceil(wait / 1000));
        }
        throw error;
      } finally {
        signal.removeEventListener("abort", release);
        release();
      }
    });
  });
  const activityLabelCache = new Map<string, { label?: string; started: ClockReading; ttl: number }>();
  const inFlightActivityLabelIds = new Set<string>();
  let activeActivityLabelLookups = 0;

  const appOrigins = validatedAppOrigins(opts);
  const resolveBase = (baseUrl: string) => opts.publicUrl ?? baseUrl;

  const cacheActivityLabel = (userId: string, label: string | undefined): void => {
    writeIdentityCache(activityLabelCache, userId, {
      ...(label ? { label } : {}),
      started: readClocks(),
      ttl: label ? ACTIVITY_LABEL_TTL_MS : ACTIVITY_LABEL_MISS_TTL_MS,
    });
  };

  const resolveActivityLabel = authMethod((userId: string, owner?: AbortSignal) => {
    return authFlow<string | undefined>(function* () {
      if (owner?.aborted) return undefined;
      const cached = readIdentityCache(activityLabelCache, userId);
      if (cached) return cached.label;
      if (inFlightActivityLabelIds.has(userId) || activeActivityLabelLookups >= ACTIVITY_LABEL_MAX_IN_FLIGHT) {
        return undefined;
      }
      const ended = new AbortController();
      const signal = owner ? AbortSignal.any([owner, ended.signal]) : ended.signal;
      activeActivityLabelLookups++;
      inFlightActivityLabelIds.add(userId);
      const lookup = authFlow<string | undefined>(function* () {
        try {
          signal.throwIfAborted();
          const user = (yield authInvoke(createByteReadingClerkClient(opts, signal).users, "getUser", [
            userId,
          ])) as ClerkUser;
          if (signal.aborted) return undefined;
          const label = activityLabelForUser(user);
          cacheActivityLabel(userId, label);
          return label;
        } catch {
          if (!signal.aborted) cacheActivityLabel(userId, undefined);
          return undefined;
        } finally {
          activeActivityLabelLookups--;
          inFlightActivityLabelIds.delete(userId);
        }
      });
      const timer = setTimeout(() => ended.abort(), ACTIVITY_LABEL_LOOKUP_TIMEOUT_MS);
      try {
        return (yield Effect.raceFirst(authDetached(lookup), fromSignal(signal))) as string | undefined;
      } catch {
        return undefined;
      } finally {
        clearTimeout(timer);
        ended.abort();
      }
    });
  });

  const challenge = (request: Request, baseUrl: string): string => {
    const tokenPresent = authorizationCredential(request).kind !== "absent";
    const error = tokenPresent ? `error="invalid_token", ` : "";
    const meta = `${resolveBase(baseUrl)}/.well-known/oauth-protected-resource`;
    const quote = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `Bearer ${error}resource_metadata="${quote(meta)}", scope="${scopes.join(" ")}"`;
  };
  const unauthorized = (baseUrl: string, _tokenPresent: boolean, request: Request): Response => {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate": challenge(request, baseUrl),
      },
    });
  };

  const forbidden = (): Response =>
    new Response(JSON.stringify({ error: "forbidden" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });

  const organizationBusy = (error: OrganizationLookupBusy): Response => {
    logDenial("organization_lookup_busy");
    return Response.json(
      {
        error: {
          code: "organization_lookup_busy",
          message: "Organization admission is temporarily busy. Retry later.",
          retryable: true,
        },
      },
      { status: 503, headers: { "Retry-After": String(error.retrySeconds) } },
    );
  };

  const checkDomain = authMethod((userId: string, clerk: ClerkGateClient) => {
    return authFlow<boolean | undefined>(function* () {
      if (!allowedDomains) return true;
      let email: string | undefined;
      try {
        const user = (yield authInvoke(clerk.users, "getUser", [userId])) as ClerkUser;
        const primary = user.emailAddresses?.find(
          (address: {
            readonly id: string;
            readonly emailAddress: string;
            readonly verification: {
              readonly status: string;
            } | null;
          }) => address.id === user.primaryEmailAddressId,
        );
        if (primary?.verification?.status === "verified") {
          email = primary.emailAddress;
        }
      } catch (error) {
        logDenial("email_lookup_failed", error);
        return undefined;
      }
      const domain = email ? emailDomain(email) : null;
      if (!domain) {
        logDenial("verified_email_invalid");
        return false;
      }
      if (!allowedDomains.has(domain)) {
        logDenial("email_domain_denied");
        return false;
      }
      return true;
    });
  });

  const checkOrganization = authMethod((userId: string, signal: AbortSignal) => {
    return authFlow<boolean | Response>(function* () {
      if (!organizationId) return true;
      const key = `${organizationId}/${userId}`;
      const cached = memberships.read(key);
      if (cached !== undefined) return cached;
      const lookup = memberships.begin();
      let member: boolean;
      try {
        member = (yield authCall(organizationLookup, [
          userId,
          signal,
          authMethod(() => {
            return authCall(organizationMember, [opts.secretKey, organizationId, userId, signal]) as Effect.Effect<
              boolean,
              unknown
            >;
          }),
        ])) as boolean;
      } catch (error) {
        if (error instanceof OrganizationLookupBusy) return organizationBusy(error);
        logDenial("organization_lookup_failed");
        return false;
      }
      memberships.write(key, lookup, member);
      if (!member) logDenial("organization_membership_denied");
      return member;
    });
  });

  const checkGate = authMethod((userId: string, clerk: ClerkGateClient, signal: AbortSignal) => {
    return authFlow<boolean>(function* () {
      if (!opts.gate && !allowedDomains) return true;
      const cached = gateVerdicts.read(userId);
      if (cached !== undefined) return cached;
      const lookup = gateVerdicts.begin();
      let allowed: boolean;
      try {
        const domainAllowed = (yield authCall(checkDomain, [userId, clerk])) as boolean | undefined;
        if (domainAllowed === undefined) return false;
        signal.throwIfAborted();
        allowed =
          domainAllowed && (opts.gate ? ((yield authInvoke(opts, "gate", [userId, clerk])) as unknown) === true : true);
        signal.throwIfAborted();
        if (domainAllowed && !allowed) logDenial("gate_denied");
      } catch {
        logDenial("gate_failed");
        return false;
      }
      gateVerdicts.write(userId, lookup, allowed);
      return allowed;
    });
  });

  return {
    kind: "clerk",
    interactiveOperator: true,
    ...(opts.publicUrl === undefined ? { requiresPublicUrl: true as const } : {}),
    ...(appOrigins.length ? { appOrigins } : {}),
    ...(opts.sharedAppOrigins?.length ? { sharedAppOrigins: [...opts.sharedAppOrigins] } : {}),
    recognizesCredential: (request) => {
      if (authorizationCredential(request).kind !== "absent") return !isMachineCredential(request);
      return (
        /(?:^|;\s*)__session(?:_[^=;]+)?=/.test(request.headers.get("cookie") ?? "") ||
        new URL(request.url).searchParams.has("__clerk_synced")
      );
    },
    challenge,
    activityActorNamespace: frontendApiUrl,
    activityActorLabel: resolveActivityLabel,
    uiAuth: {
      kind: "clerk",
      publishableKey: opts.publishableKey,
      frontendApiUrl,
      ...(opts.signInUrl ? { signInUrl: opts.signInUrl } : {}),
      ...(opts.signUpUrl ? { signUpUrl: opts.signUpUrl } : {}),
    },

    handleMetadata: authMethod(function (request: Request, baseUrl: string) {
      return authValue<Response | null>(() => {
        const { pathname } = new URL(request.url);
        const protectedResource =
          pathname === "/.well-known/oauth-protected-resource" ||
          pathname === "/.well-known/oauth-protected-resource/mcp";
        if (!protectedResource) return null;
        if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS") {
          return new Response(null, { status: 405, headers: { ...CORS_HEADERS, Allow: "GET, HEAD, OPTIONS" } });
        }
        if (request.method === "OPTIONS") {
          return new Response(null, { status: 204, headers: CORS_HEADERS });
        }
        return Response.json(
          {
            resource: `${resolveBase(baseUrl)}/mcp`,
            authorization_servers: [frontendApiUrl],
            bearer_methods_supported: ["header"],
            scopes_supported: scopes,
          },
          { headers: CORS_HEADERS },
        );
      });
    }),

    authorize: authMethod(function (request: Request, baseUrl: string) {
      return authFlow<AuthResult>(function* () {
        const credential = authorizationCredential(request);
        const tokenPresent = credential.kind !== "absent";
        if (credential.kind === "invalid" || isMachineCredential(request)) {
          logDenial("authorization_header_invalid");
          return { ok: false, response: unauthorized(baseUrl, tokenPresent, request) };
        }
        const finished = new AbortController();
        const signal = AbortSignal.any([request.signal, finished.signal]);
        const timer = setTimeout(
          () => finished.abort(new Error("Clerk authentication timed out")),
          BACKEND_LOOKUP_TIMEOUT_MS,
        );
        const pending = new Set<Promise<unknown>>();
        const clerk = createByteReadingClerkClient(opts, signal, pending, signingKeys);
        try {
          signal.throwIfAborted();
          const browserOAuthRoute = /^\/(?:connect|oauth\/callback)\//.test(new URL(request.url).pathname);
          let userId: string | undefined;
          let sessionCookies: string[] | undefined;
          try {
            const pathname = new URL(request.url).pathname;
            const isMcp = pathname === "/mcp";
            const state = (yield authInvoke(clerk, "authenticateRequest", [
              authorizationRequest(request),
              {
                acceptsToken: isMcp ? "oauth_token" : "session_token",
              },
            ])) as {
              status: "signed-in" | "signed-out" | "handshake";
              reason: string | null;
              headers: Headers;
              toAuth(): ClerkAuth | null;
            };
            const browserOAuth = !tokenPresent && browserOAuthRoute;
            if (browserOAuth && state.status === "handshake" && state.headers.has("location")) {
              return {
                ok: false,
                response: new Response(null, {
                  status: 307,
                  headers: state.headers,
                }),
              };
            }
            if (browserOAuth) sessionCookies = state.headers?.getSetCookie();
            const auth = state.toAuth();
            if (!auth?.isAuthenticated) {
              logDenial("authentication_failed");
              return {
                ok: false,
                response: unauthorized(baseUrl, tokenPresent, request),
              };
            }
            if (isMcp) {
              const resource = `${resolveBase(baseUrl)}/mcp`;
              if (auth.tokenType !== "oauth_token") {
                logDenial("token_type_mismatch");
                return { ok: false, response: unauthorized(baseUrl, tokenPresent, request) };
              }
              const token = (yield authInvoke(auth, "getToken", [])) as string;
              let claims: Readonly<Record<string, unknown>>;
              if (token.startsWith("oat_")) {
                try {
                  const verify = authMethod(() => {
                    return authCall(opaqueOAuthClaims, [
                      token,
                      opts.secretKey,
                      auth.userId,
                      auth.clientId,
                      signal,
                    ]) as Effect.Effect<Record<string, unknown>, unknown>;
                  });
                  claims = (yield organizationId
                    ? authCall(organizationLookup, [auth.userId ?? "", signal, verify])
                    : authCall(verify, [])) as Record<string, unknown>;
                } catch (error) {
                  if (error instanceof OrganizationLookupBusy) return { ok: false, response: organizationBusy(error) };
                  logDenial("oauth_verification_failed");
                  return { ok: false, response: unauthorized(baseUrl, tokenPresent, request) };
                }
              } else {
                const decoded = decodeJwt(token);
                if (!decoded) throw new Error("Clerk OAuth access token is not a JWT");
                claims = decoded.claims;
              }
              const rejection = oauthBindingRejection(claims, resource, auth.clientId, allowedOAuthClientIds);
              if (rejection) {
                logDenial(rejection);
                return { ok: false, response: unauthorized(baseUrl, tokenPresent, request) };
              }
              if (
                organizationId &&
                !token.startsWith("oat_") &&
                (claims.iss !== frontendApiUrl || claims.sub !== auth.userId)
              ) {
                logDenial("token_identity_mismatch");
                return { ok: false, response: unauthorized(baseUrl, tokenPresent, request) };
              }
            } else {
              if (auth.tokenType !== "session_token") {
                logDenial("token_type_mismatch");
                return { ok: false, response: unauthorized(baseUrl, tokenPresent, request) };
              }
              const azp = auth.sessionClaims?.azp;
              const origin = new URL(resolveBase(baseUrl)).origin;
              if (azp && azp !== origin && azp !== appRequestOrigin(request, appOrigins)) {
                logDenial("session_origin_mismatch");
                return { ok: false, response: unauthorized(baseUrl, tokenPresent, request) };
              }
              if (
                organizationId &&
                (auth.sessionClaims.iss !== frontendApiUrl || auth.sessionClaims.sub !== auth.userId)
              ) {
                logDenial("token_identity_mismatch");
                return { ok: false, response: unauthorized(baseUrl, tokenPresent, request) };
              }
            }
            userId = auth.userId ?? undefined;
          } catch {
            logDenial("authentication_failed");
            return { ok: false, response: unauthorized(baseUrl, true, request) };
          }
          if (!userId) {
            logDenial("user_missing");
            return { ok: false, response: unauthorized(baseUrl, true, request) };
          }
          const membership = (yield authCall(checkOrganization, [userId, signal])) as boolean | Response;
          if (membership instanceof Response) return { ok: false, response: membership };
          if (!membership || !((yield authCall(checkGate, [userId, clerk, signal])) as boolean)) {
            return { ok: false, response: forbidden() };
          }
          signal.throwIfAborted();
          return { ok: true, userId, ...(sessionCookies?.length ? { sessionCookies } : {}) };
        } finally {
          clearTimeout(timer);
          finished.abort();
          (yield authAll(pending, true)) as PromiseSettledResult<unknown>[];
        }
      });
    }),
  };
}

type ClerkAuth = ReturnType<
  Awaited<ReturnType<ReturnType<typeof createByteReadingClerkClient>["authenticateRequest"]>>["toAuth"]
>;
