import { isRecord } from "../json.js";
import { asRecord } from "../json.js";
import { encodeBase64url } from "../../../bytes.js";
import { guardedFetch, retryAfterMs, type GuardedTransport } from "../../../connectors/guarded-fetch.js";
import { ConnectorCallError, resendAdvice, resendAdviceOf, type ConnectorCallErrorCode } from "../../../errors.js";
import type { ConnectorContext } from "../../../types.js";

const GOOGLE_TOKEN_ORIGIN = "https://oauth2.googleapis.com";
const GOOGLE_TOKEN_URL = `${GOOGLE_TOKEN_ORIGIN}/token`;
const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";

// Upstream: https://developers.google.com/identity/protocols/oauth2/service-account#jwtcontents Google refuses an assertion whose exp is more than an hour after iat
const ASSERTION_LIFETIME_SECONDS = 3600;
const REFRESH_MARGIN_MS = 60_000;
const MAX_CACHED_TOKENS = 512;
const TOKEN_RESPONSE_BYTES = 64 * 1024;

/**
 * The two fields of a Google service-account JSON key that delegation needs.
 * Copy them from the downloaded key file, or pass the file's whole JSON text
 * instead and let the provider read it.
 */
export interface GoogleServiceAccount {
  /** The key's `client_email`, `name@project.iam.gserviceaccount.com`. */
  clientEmail: string;
  /**
   * The key's `private_key`: a PKCS#8 PEM, `-----BEGIN PRIVATE KEY-----`. An
   * environment variable that kept the JSON's `\n` escapes literally is
   * accepted as written.
   */
  privateKey: string;
  /**
   * The key's `client_id`, the number the Admin console's domain-wide
   * delegation page asks for. Optional; when known, a refused grant names it.
   */
  clientId?: string;
}

/** A parsed, construction-checked key. Its fields never reach a message. */
export interface ServiceAccountKey {
  readonly clientEmail: string;
  readonly clientId: string | undefined;
  /** PKCS#8 DER of an RSA key, decoded and checked once at construction. */
  readonly der: Uint8Array<ArrayBuffer>;
}

const PEM = /-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/;

function decodedKey(owner: string, pem: string): Uint8Array<ArrayBuffer> {
  const normalized = pem.replace(/\\n/g, "\n").trim();
  if (/-----BEGIN RSA PRIVATE KEY-----/.test(normalized)) {
    throw new Error(
      `${owner} serviceAccount.privateKey is a PKCS#1 RSA key. Google's JSON keys carry PKCS#8 ("BEGIN PRIVATE KEY"); paste the private_key field of the downloaded JSON key.`,
    );
  }
  const body = PEM.exec(normalized)?.[1]?.replace(/\s+/g, "");
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) {
    throw new Error(
      `${owner} serviceAccount.privateKey is not a PEM private key; paste the private_key field of the service account's JSON key.`,
    );
  }
  let binary: string;
  try {
    binary = atob(body);
  } catch {
    throw new Error(`${owner} serviceAccount.privateKey is not valid base64 inside its PEM armor.`);
  }
  const der = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    der[index] = binary.charCodeAt(index);
  }
  const modulusBits = rsaPkcs8ModulusBits(der);
  if (modulusBits === undefined) {
    throw new Error(
      `${owner} serviceAccount.privateKey does not decode to a PKCS#8 RSA private key; paste the private_key field of the service account's JSON key.`,
    );
  }
  if (modulusBits < MIN_RSA_BITS) {
    throw new Error(
      `${owner} serviceAccount.privateKey is a ${modulusBits}-bit RSA key; Google signs service-account assertions with ${MIN_RSA_BITS}-bit keys or larger.`,
    );
  }
  return der;
}

// Upstream: https://www.rfc-editor.org/rfc/rfc7518.html#section-3.3 RS256 requires an RSA key of 2048 bits or larger
const MIN_RSA_BITS = 2048;
const RSA_ENCRYPTION_OID = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];

interface Tlv {
  tag: number;
  start: number;
  end: number;
}

function tlv(der: Uint8Array, offset: number, limit = der.length): Tlv | undefined {
  if (offset + 2 > limit) return undefined;
  const tag = der[offset]!;
  let length = der[offset + 1]!;
  let start = offset + 2;
  if (length & 0x80) {
    const octets = length & 0x7f;
    if (octets === 0 || octets > 4 || start + octets > limit) return undefined;
    length = 0;
    for (let index = 0; index < octets; index += 1) length = length * 256 + der[start + index]!;
    start += octets;
  }
  const end = start + length;
  return end > limit ? undefined : { tag, start, end };
}

function rsaPkcs8ModulusBits(der: Uint8Array): number | undefined {
  const info = tlv(der, 0);
  if (!info || info.tag !== 0x30 || info.end !== der.length) return undefined;
  const version = tlv(der, info.start, info.end);
  if (!version || version.tag !== 0x02 || version.end - version.start !== 1 || der[version.start] !== 0) {
    return undefined;
  }
  const algorithm = tlv(der, version.end, info.end);
  if (!algorithm || algorithm.tag !== 0x30) return undefined;
  const oid = tlv(der, algorithm.start, algorithm.end);
  if (
    !oid ||
    oid.tag !== 0x06 ||
    oid.end - oid.start !== RSA_ENCRYPTION_OID.length ||
    RSA_ENCRYPTION_OID.some((octet, index) => der[oid.start + index] !== octet)
  ) {
    return undefined;
  }
  const parameters = tlv(der, oid.end, algorithm.end);
  if (
    !parameters ||
    parameters.tag !== 0x05 ||
    parameters.end !== parameters.start ||
    parameters.end !== algorithm.end
  ) {
    return undefined;
  }
  const wrapped = tlv(der, algorithm.end, info.end);
  if (!wrapped || wrapped.tag !== 0x04) return undefined;
  let tail = wrapped.end;
  if (tail < info.end) {
    const attributes = tlv(der, tail, info.end);
    if (!attributes || attributes.tag !== 0xa0) return undefined;
    tail = attributes.end;
  }
  if (tail !== info.end) return undefined;
  const key = tlv(der, wrapped.start, wrapped.end);
  if (!key || key.tag !== 0x30 || key.end !== wrapped.end) return undefined;
  const integers: Tlv[] = [];
  let at = key.start;
  for (let index = 0; index < 9; index += 1) {
    const integer = tlv(der, at, key.end);
    if (!integer || integer.tag !== 0x02 || integer.end === integer.start) return undefined;
    integers.push(integer);
    at = integer.end;
  }
  const rsaVersion = integers[0]!;
  if (at !== key.end || rsaVersion.end - rsaVersion.start !== 1 || der[rsaVersion.start] !== 0) {
    return undefined;
  }
  const modulus = integers[1]!;
  let first = modulus.start;
  while (first < modulus.end - 1 && der[first] === 0) first += 1;
  const leading = der[first]!;
  return leading === 0 ? undefined : (modulus.end - first - 1) * 8 + (32 - Math.clz32(leading));
}

function field(record: Record<string, unknown>, name: string): string | undefined {
  const value = record[name];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * Check a service account at construction: the object form, or the JSON key
 * file's text. Structural mistakes throw here, so a deployment never boots into
 * a connector whose every call would fail.
 */
export function parseServiceAccount(owner: string, input: unknown): ServiceAccountKey {
  let record: Record<string, unknown>;
  let fromFile = false;
  if (typeof input === "string") {
    try {
      record = JSON.parse(input) as Record<string, unknown>;
    } catch {
      throw new Error(
        `${owner} serviceAccount must be { clientEmail, privateKey } or the JSON key file's text; the string given is not JSON.`,
      );
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      throw new Error(`${owner} serviceAccount JSON is not a key object.`);
    }
    if (record["type"] !== undefined && record["type"] !== "service_account") {
      throw new Error(
        `${owner} serviceAccount JSON is a "${String(record["type"])}" credential, not a service_account key.`,
      );
    }
    fromFile = true;
  } else if (isRecord(input)) {
    record = input;
  } else {
    throw new Error(`${owner} requires serviceAccount: { clientEmail, privateKey } or the JSON key file's text.`);
  }
  const clientEmail = field(record, fromFile ? "client_email" : "clientEmail");
  const privateKey = field(record, fromFile ? "private_key" : "privateKey");
  const clientId = field(record, fromFile ? "client_id" : "clientId");
  if (!clientEmail || !/^[^\s@]+@[^\s@]+$/.test(clientEmail)) {
    throw new Error(
      `${owner} serviceAccount needs ${fromFile ? "client_email" : "clientEmail"}: the service account's email address.`,
    );
  }
  if (!privateKey) {
    throw new Error(
      `${owner} serviceAccount needs ${fromFile ? "private_key" : "privateKey"}: the PEM private key from the JSON key file.`,
    );
  }
  if (clientId !== undefined && !/^\d+$/.test(clientId)) {
    throw new Error(`${owner} serviceAccount clientId must be the numeric client ID.`);
  }
  return { clientEmail, clientId, der: decodedKey(owner, privateKey) };
}

const encoder = new TextEncoder();

const signingKeys = new WeakMap<ServiceAccountKey, Promise<CryptoKey>>();

function signingKey(account: ServiceAccountKey): Promise<CryptoKey> {
  let key = signingKeys.get(account);
  if (!key) {
    key = crypto.subtle
      .importKey("pkcs8", account.der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"])
      .catch((cause: unknown) => {
        signingKeys.delete(account);
        throw new ConnectorCallError(
          "auth_required",
          `The private key for service account ${account.clientEmail} could not be imported as an RSA signing key. Replace it with the private_key of a current JSON key for that account.`,
          { cause },
        );
      });
    signingKeys.set(account, key);
  }
  return key;
}

async function signAssertion(
  account: ServiceAccountKey,
  subject: string | undefined,
  scopes: readonly string[],
  nowSeconds: number,
): Promise<string> {
  const header = encodeBase64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = encodeBase64url(
    encoder.encode(
      JSON.stringify({
        iss: account.clientEmail,
        sub: subject,
        scope: scopes.join(" "),
        aud: GOOGLE_TOKEN_URL,
        iat: nowSeconds,
        exp: nowSeconds + ASSERTION_LIFETIME_SECONDS,
      }),
    ),
  );
  const input = `${header}.${claims}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await signingKey(account), encoder.encode(input));
  return `${input}.${encodeBase64url(new Uint8Array(signature))}`;
}

const tokenTransport: GuardedTransport = guardedFetch({
  auxiliary: true,
  provider: "Google OAuth",
  baseUrl: GOOGLE_TOKEN_ORIGIN,
  headers: { Accept: "application/json" },
  maxResponseBytes: TOKEN_RESPONSE_BYTES,
  authenticate: () => ({}),
});

const TOKEN_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "invalid_scope",
  "unauthorized_client",
  "unsupported_grant_type",
  "access_denied",
  "disabled_client",
  "rate_limit_exceeded",
  "server_error",
  "temporarily_unavailable",
]);

function tokenAnswer(status: number, code: unknown): string {
  const named = typeof code === "string" && TOKEN_ERROR_CODES.has(code) ? ` with OAuth error ${code}` : "";
  return ` The token request to ${GOOGLE_TOKEN_ORIGIN} was answered HTTP ${status}${named}; its description is withheld.`;
}

function tokenFailure(
  account: ServiceAccountKey,
  scopes: readonly string[],
  status: number,
  headers: Headers,
  payload: unknown,
  subject: string | undefined,
): ConnectorCallError {
  const code = asRecord(payload)["error"];
  const said = tokenAnswer(status, code);
  if (subject === undefined) {
    if (code === "unauthorized_client" || code === "access_denied" || code === "invalid_scope" || status === 403) {
      return new ConnectorCallError(
        "provider_permission_denied",
        `Google refused a service-account token.${said} Check the requested OAuth scopes and the service account's IAM permissions for the target API and resources.`,
      );
    }
    if (code === "invalid_grant") {
      return resendAdvice(
        new ConnectorCallError(
          "auth_required",
          `Google refused the service-account assertion.${said} The key may be deleted or disabled, or this host's clock may be minutes off. Check the key and clock.`,
        ),
        " before retrying",
      );
    }
  }
  const client = account.clientId
    ? `client ID ${account.clientId} (${account.clientEmail})`
    : `the client ID of ${account.clientEmail}`;
  if (code === "unauthorized_client" || code === "access_denied" || code === "invalid_scope") {
    return new ConnectorCallError(
      "provider_permission_denied",
      `Google refused domain-wide delegation for ${account.clientEmail}.${said} A Workspace super admin must authorize ${client} in the Admin console (Security → Access and data control → API controls → Manage Domain Wide Delegation) with exactly these scopes: ${scopes.join(",")}. A new or changed grant can take up to 24 hours to apply.`,
    );
  }
  if (code === "invalid_grant") {
    return resendAdvice(
      new ConnectorCallError(
        "auth_required",
        `Google refused the delegated token.${said} The mapped Workspace user may not exist, may be suspended, or may be outside the domain that granted delegation; the service account key may have been deleted or disabled; or this host's clock may be minutes off. Check the deployment's subject mapping and the key.`,
      ),
      " before retrying",
    );
  }
  if (code === "invalid_client" || code === "disabled_client") {
    return new ConnectorCallError(
      "auth_required",
      `Google rejected service account ${account.clientEmail} itself.${said} The account or its key may be disabled or deleted; create a new JSON key and redeploy.`,
    );
  }
  if (status === 429) {
    const wait = retryAfterMs(headers);
    return new ConnectorCallError(
      "rate_limited",
      `Google's token endpoint is rate limiting ${account.clientEmail}.${said}`,
      wait === undefined ? {} : { retryAfterMs: wait },
    );
  }
  if (status >= 500) {
    return new ConnectorCallError("unavailable", `Google's token endpoint answered HTTP ${status}.${said}`);
  }
  if (status === 403) {
    return new ConnectorCallError(
      "provider_permission_denied",
      `Google refused domain-wide delegation.${said} Ask a Workspace super admin to review ${client} in the Admin console's Manage Domain Wide Delegation entry and grant exactly these scopes: ${scopes.join(",")}.`,
    );
  }
  return new ConnectorCallError(
    "connector_call_failed",
    `Google's token endpoint refused the ${subject === undefined ? "service-account" : "delegated"} assertion with HTTP ${status}.${said}`,
    { retryable: false },
  );
}

interface Minted {
  accessToken: string;
  expiresAt: number;
}

async function mint(
  account: ServiceAccountKey,
  subject: string | undefined,
  scopes: readonly string[],
  ctx: ConnectorContext,
): Promise<Minted> {
  const issuedAt = Date.now();
  const assertion = await signAssertion(account, subject, scopes, Math.floor(issuedAt / 1000));
  return await tokenTransport(
    {
      method: "POST",
      path: "/token",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      rawBody: new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion }).toString(),
    },
    ctx,
    async (response) => {
      const parsed = await response.jsonResult();
      const payload = "value" in parsed ? parsed.value : undefined;
      if (!response.ok) {
        throw verdict(tokenFailure(account, scopes, response.status, response.headers, payload, subject));
      }
      const body = asRecord(payload);
      const accessToken = body["access_token"];
      const expiresIn = Number(body["expires_in"] ?? ASSERTION_LIFETIME_SECONDS);
      if (typeof accessToken !== "string" || accessToken === "" || !Number.isFinite(expiresIn)) {
        throw verdict(
          new ConnectorCallError("connector_call_failed", "Google's token endpoint answered without an access token.", {
            retryable: false,
          }),
        );
      }
      return { accessToken, expiresAt: issuedAt + expiresIn * 1000 };
    },
  );
}

type FlightOutcome =
  | { kind: "token"; minted: Minted }
  | {
      kind: "refused";
      code: ConnectorCallErrorCode;
      message: string;
      retryAfterMs: number | undefined;
      advice: string | undefined;
    }
  | { kind: "abandoned" };

interface Flight {
  outcome: Promise<FlightOutcome>;
  deadline: number;
}

const FLIGHT_WAIT_MS = 30_000;

const verdicts = new WeakSet<ConnectorCallError>();

function verdict(error: ConnectorCallError): ConnectorCallError {
  verdicts.add(error);
  return error;
}

const tokens = new Map<string, Minted>();
const flights = new Map<string, Flight>();

/** One delegated token request: whose account, acting as whom, for what. */
export interface DelegatedTokenRequest {
  account: ServiceAccountKey;
  subject?: string | undefined;
  scopes: readonly string[];
}

const keyIdentities = new WeakMap<ServiceAccountKey, Promise<string>>();

function keyIdentity(account: ServiceAccountKey): Promise<string> {
  let identity = keyIdentities.get(account);
  if (!identity) {
    identity = crypto.subtle
      .digest("SHA-256", account.der)
      .then((digest) => Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""));
    keyIdentities.set(account, identity);
  }
  return identity;
}

async function cacheKey({ account, subject, scopes }: DelegatedTokenRequest): Promise<string> {
  return JSON.stringify([
    account.clientEmail,
    await keyIdentity(account),
    subject?.toLowerCase() ?? null,
    [...new Set(scopes)].sort(),
  ]);
}

function remember(key: string, minted: Minted): void {
  tokens.delete(key);
  tokens.set(key, minted);
  while (tokens.size > MAX_CACHED_TOKENS) {
    const oldest = tokens.keys().next().value;
    if (oldest === undefined) break;
    tokens.delete(oldest);
  }
}

function follow(flight: Flight, signal: AbortSignal | undefined): Promise<FlightOutcome> {
  return new Promise<FlightOutcome>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    let done = false;
    const finish = (outcome: FlightOutcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => finish({ kind: "abandoned" }), Math.max(0, flight.deadline - Date.now()));
    signal?.addEventListener("abort", onAbort, { once: true });
    void flight.outcome.then(finish);
  });
}

/**
 * An access token for this subject and scope set: the cached one while it has
 * more than a minute left, otherwise one fresh mint shared by every concurrent
 * caller asking for the same key.
 *
 * Followers share only a scalar outcome and a deadline. The owner records
 * what happened inside its own request — a token, Google's refusal, or
 * `abandoned` for anything else — and a follower that hears `abandoned`, or
 * reaches the deadline first, mints for itself. A refusal is rebuilt for each
 * follower from its code, message and resend advice, never handed over as the
 * owner's object.
 */
export async function delegatedToken(request: DelegatedTokenRequest, ctx: ConnectorContext): Promise<string> {
  const key = await cacheKey(request);
  for (;;) {
    const cached = tokens.get(key);
    if (cached && cached.expiresAt - REFRESH_MARGIN_MS > Date.now()) {
      return cached.accessToken;
    }
    const flight = flights.get(key);
    if (flight && flight.deadline > Date.now()) {
      const outcome = await follow(flight, ctx.signal);
      if (outcome.kind === "token") return outcome.minted.accessToken;
      if (outcome.kind === "refused") {
        const refused = new ConnectorCallError(
          outcome.code,
          outcome.message,
          outcome.retryAfterMs === undefined ? {} : { retryAfterMs: outcome.retryAfterMs },
        );
        throw outcome.advice === undefined ? refused : resendAdvice(refused, outcome.advice);
      }
      if (flights.get(key) === flight) flights.delete(key);
      continue;
    }
    let settle!: (outcome: FlightOutcome) => void;
    const own: Flight = {
      outcome: new Promise<FlightOutcome>((resolve) => {
        settle = resolve;
      }),
      deadline: Date.now() + Math.min(ctx.timeoutMs ?? FLIGHT_WAIT_MS, FLIGHT_WAIT_MS),
    };
    flights.set(key, own);
    try {
      const minted = await mint(request.account, request.subject, request.scopes, ctx);
      remember(key, minted);
      settle({ kind: "token", minted });
      return minted.accessToken;
    } catch (error) {
      settle(
        error instanceof ConnectorCallError && verdicts.has(error)
          ? {
              kind: "refused",
              code: error.code,
              message: error.message,
              retryAfterMs: error.retryAfterMs,
              advice: resendAdviceOf(error),
            }
          : { kind: "abandoned" },
      );
      throw error;
    } finally {
      if (flights.get(key) === own) flights.delete(key);
    }
  }
}

/**
 * Drop a token the API has just rejected, so the next request mints anew —
 * but only that token. A 401 that arrives after a newer token replaced it
 * leaves the newer one alone.
 */
export async function forgetDelegatedToken(request: DelegatedTokenRequest, rejected: string): Promise<void> {
  const key = await cacheKey(request);
  if (tokens.get(key)?.accessToken === rejected) tokens.delete(key);
}
