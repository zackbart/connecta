import { asRecord, asArray } from "../json.js";
// Google Workspace on the provider kit (decision 0010; C.7 step 1 under 0011).
// Shared by every Workspace product; never its own export. `workspace.ts`
// keeps shared options, connection parsing and subject resolution;
// `service-account.ts` keeps the private token exchange and cache.
// This module adds what every product needs: the Google error
// table, the delegated machine grant, a value-safety resolver over the
// product's own operations, a request adapter that keeps the legacy request
// bytes, and failure phases for product recovery.

import { Effect, Option } from "effect";
import { deriveContext } from "../../../derived-context.js";
import { ConnectorCallError, tokenPrefix } from "../../../errors.js";
import {
  Refusal,
  StatusFailure,
  toConnectorCallError,
  type HttpFailure,
  type VendorErrors,
} from "../../../http/errors.js";
import type { GrantRenewal } from "../../../http/oauth.js";
import type { SafetyOptions } from "../../../http/safety.js";
import { Classification, Dispatches, Signal, type CallServices, type Dispatch } from "../../../http/services.js";
import type { Connection, Operation as VendorOperation } from "../../../http/vendor.js";
import { callMemo, Operation } from "../../../runtime/call.js";
import type { ConnectorContext } from "../../../types.js";
import { providerFailureMessage } from "../../../write-outcome.js";
import { delegatedToken, forgetDelegatedToken, type DelegatedTokenRequest } from "./service-account.js";
import {
  isOAuthMode,
  subjectFor,
  workspaceConnection,
  type GoogleConnectionMode,
  type GoogleWorkspaceOptions,
  type WorkspaceConnection,
} from "./workspace.js";
import type { ApiOAuthConfig } from "../../../connectors/api-connector.js";
import { tagWorkspaceSubject } from "../../../workspace-subject.js";
import { googleNamedOperation, requireGoogleIndex } from "./hatch.js";
import { GOOGLE_ACCOUNT_SCOPES, googleAccountIdentity } from "./account.js";
import type { OperationIndex } from "../rest/operation-index.js";

// --- Errors ------------------------------------------------------------------------

/** How a product reads an HTTP 404 (H11): absence, or possibly a permission gap. */
type NotFoundMeaning = "absent" | "ambiguous";

/** What one product's failures name: its display name, its console API name, its scopes. */
export interface GoogleProduct {
  /** Product name in messages: "Gmail", "Google Forms". */
  readonly provider: string;
  /** The API's console name, for an "enable the … API" message. */
  readonly api: string;
  /** Exactly the scopes this product requests; the delegation grant must list them. */
  readonly scopes: readonly string[];
  readonly notFound: NotFoundMeaning;
}

/** Google's machine-readable reasons: `errors[].reason`, `details[].reason`, then `status`. */
export interface GoogleFacts extends Record<string, readonly string[]> {
  readonly reasons: readonly string[];
}

function reasonsOf(tokens: unknown): string[] {
  const error = asRecord(asRecord(tokens)["error"]);
  const reasons = new Set<string>();
  for (const entry of [...asArray(error["errors"]), ...asArray(error["details"])]) {
    const reason = asRecord(entry)["reason"];
    if (typeof reason === "string") reasons.add(reason);
  }
  if (typeof error["status"] === "string") reasons.add(error["status"]);
  return [...reasons];
}

/** Public reason spellings shared by classification and the pre-redaction vocabulary. */
const REASONS = {
  disabled: ["accessNotConfigured", "SERVICE_DISABLED"],
  rateLimited: ["rateLimitExceeded", "userRateLimitExceeded", "RATE_LIMIT_EXCEEDED"],
  insufficientScope: ["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"],
  exportSize: ["exportSizeLimitExceeded"],
  domainPolicy: ["domainPolicy"],
  filePermission: ["insufficientFilePermissions", "forbidden"],
  precondition: ["FAILED_PRECONDITION", "failedPrecondition"],
  aborted: ["ABORTED", "aborted"],
} as const;

/**
 * Google's failure table, in the legacy client's order: Google's own
 * specific reasons decide first, whatever the status; only a refused
 * precondition or an abort with nothing more specific to say is left for
 * the revision guard (the `revisionGuarded` request flag), then the status.
 * Each verdict's words are the legacy client's, so the messages stay.
 */
export function googleErrors(
  product: GoogleProduct,
  options: {
    readonly standard?: boolean;
    readonly revisionConflicts?: boolean;
    /** The product sends ETag-guarded writes (`If-Match`), whose HTTP 412 means the item changed. */
    readonly etagConflicts?: boolean;
    /** Which access mode the advice describes; delegation unless OAuth mode says otherwise. */
    readonly auth?: "delegation" | "oauth";
  } = {},
): VendorErrors<GoogleFacts> {
  const { provider, api, scopes, notFound } = product;
  const oauth = options.auth === "oauth";
  const has = (facts: GoogleFacts, names: readonly string[]) => names.some((name) => facts.reasons.includes(name));
  return {
    provider,
    facts: (tokens) => ({ reasons: reasonsOf(tokens) }),
    factVocabulary: { reasons: Object.values(REASONS).flat() },
    numericFacts: {
      retryAfterMs: {
        header: "retry-after",
        format: "retry-after",
        review: "HTTP Retry-After delay for failure recovery.",
      },
    },
    detail: ({ status, body }) => {
      const message = asRecord(asRecord(body)["error"])["message"];
      // The body arrives redacted whole, before anything here cuts it.
      const said = typeof message === "string" ? tokenPrefix(message.trim(), 500) : "";
      return said ? `${provider}: ${said}${/[.!?]$/.test(said) ? "" : "."}` : `${provider} returned HTTP ${status}.`;
    },
    classify: [
      // Every 3xx the transport lets through (300, 304, 305, 306) is a redirect first.
      ({ status }) =>
        status >= 300 && status < 400
          ? {
              code: "connector_call_failed",
              retryable: false,
              words: () =>
                `${provider} answered HTTP ${status} with a redirect; this connection talks to exactly one origin and never forwards its credential to another.`,
            }
          : undefined,
      ({ status }) =>
        status === 401
          ? {
              code: "auth_required",
              words: (detail) =>
                oauth
                  ? `${detail} Google rejected the connected account's token. The person may have removed this app's access in their Google Account; connect the account again.`
                  : `${detail} Google rejected a freshly minted delegated token. The domain-wide delegation grant or the service account may have been revoked.`,
            }
          : undefined,
      ({ facts }) =>
        has(facts, REASONS.disabled)
          ? {
              code: "connector_call_failed",
              retryable: false,
              words: (detail) =>
                `${detail} The ${api} is not enabled in the ${oauth ? "OAuth client's" : "service account's"} Google Cloud project; an operator enables it there.`,
            }
          : undefined,
      ({ status, facts, retryAfterMs }) =>
        (status === 429 && !options.standard) || has(facts, REASONS.rateLimited)
          ? {
              code: "rate_limited",
              retryAfterMs,
              words: (detail) => `${detail} Google meters this API per user and per project.`,
              advice: "; wait before retrying",
            }
          : undefined,
      ({ facts }) =>
        has(facts, REASONS.insufficientScope)
          ? {
              code: "provider_permission_denied",
              words: (detail) =>
                oauth
                  ? `${detail} The connected Google account did not grant a scope this call needs. Connect the account again and allow every requested permission; the OAuth client must request: ${scopes.join(" ")}.`
                  : `${detail} The delegated token lacks a scope this call needs. The Admin console's domain-wide delegation entry must list exactly: ${scopes.join(",")}.`,
            }
          : undefined,
      ({ facts }) =>
        has(facts, REASONS.exportSize)
          ? {
              code: "connector_call_failed",
              retryable: false,
              words: (detail) =>
                `${detail} The item is larger than Google will export in this format. Download the original file instead, or export a smaller part.`,
            }
          : undefined,
      ({ facts }) =>
        has(facts, REASONS.domainPolicy)
          ? {
              code: "provider_permission_denied",
              retryable: false,
              words: (detail) =>
                `${detail} A Workspace domain policy forbids this action for this account; only a Workspace administrator can change that.`,
            }
          : undefined,
      ({ facts }) =>
        has(facts, REASONS.filePermission)
          ? {
              code: "provider_permission_denied",
              retryable: false,
              words: (detail) =>
                `${detail} This account does not have the permission on this item that the action needs — it may be shared view-only, or not shared with this user. Its owner can grant more.`,
            }
          : undefined,
      // A write that named the revision it was made against hears "the item
      // moved on" as a refused precondition or an abort. Fixed words, so no
      // provider ever matches on Google's prose.
      ({ status, facts, operation }) =>
        operation.flags?.["revisionGuarded"] === true &&
        (status === 400 || status === 409) &&
        has(facts, [...REASONS.precondition, ...REASONS.aborted])
          ? {
              code: "conflict",
              words: () => `${provider} refused the write because the item changed after the revision it named.`,
              advice: " Re-read it for the current revision, reapply the change, and retry.",
            }
          : undefined,
      ({ status, operation }) =>
        operation.flags?.["etagGuarded"] === true && status === 412
          ? {
              code: "conflict",
              words: () => `${provider} refused the write because the item changed after it was read.`,
              advice: " Re-read it, reapply the change to the current version, and retry.",
            }
          : undefined,
      // Google uses the same reason for a product switched off for this user
      // and for a stale write, so the classification asserts neither.
      ({ status, facts }) =>
        status === 400 && has(facts, REASONS.precondition)
          ? {
              code: "connector_call_failed",
              retryable: false,
              words: (detail) => `${detail} Google refused the request's precondition; its message says which.`,
            }
          : undefined,
    ],
    statuses: {
      401: () => ({ code: "auth_required" }),
      403: () => ({
        code: "provider_permission_denied",
        retryable: false,
        words: (detail) =>
          `${detail} Google refused the request; the account may lack access to this item, or a Workspace policy may block it. Google does not say which. Ask the item owner to grant access or a Workspace administrator to review the policy.`,
      }),
      404: () =>
        notFound === "absent"
          ? { code: "not_found", words: (detail) => `${detail} Re-read the id from a list or search tool.` }
          : {
              code: "connector_call_failed",
              retryable: false,
              words: (detail) =>
                `${detail} The id is unknown or not visible to this account; Google does not distinguish them.`,
            },
      400: () => ({ code: "invalid_args" }),
      422: () => ({ code: "invalid_args" }),
      serverError: ({ retryAfterMs }) => ({
        code: "unavailable",
        retryAfterMs,
        words: (detail) => `${detail} Google is failing upstream.`,
      }),
      otherwise: () => ({ code: "connector_call_failed", retryable: false }),
    },
    unreadable: `${provider} returned a successful response that is not JSON.`,
    ...(options.standard
      ? {
          meanings: {
            unknownId: notFound === "absent" ? ("not_found" as const) : ("connector_call_failed" as const),
            provesAbsence: notFound === "absent",
            conflicts: [
              ...(options.revisionConflicts
                ? ["A revision-guarded batch update returned ABORTED or FAILED_PRECONDITION with HTTP 400 or 409"]
                : []),
              ...(options.etagConflicts ? ["An If-Match write returned HTTP 412 because the item changed"] : []),
            ],
          },
          bodyFailures: {
            review:
              "An incomplete Google response cannot establish the requested result, including named binary reads.",
            statusOnly: [],
            readFailed: `${provider}'s response could not be read completely.`,
          },
          statuses: {
            401: () => ({ code: "auth_required" as const }),
            403: () => ({
              code: "provider_permission_denied" as const,
              retryable: false,
              words: (detail: string) =>
                `${detail} The account may lack access, or a Workspace policy may block this request.`,
            }),
            404: () =>
              notFound === "absent"
                ? { code: "not_found" as const }
                : {
                    code: "connector_call_failed" as const,
                    retryable: false,
                    words: (detail: string) =>
                      `${detail} The id is unknown or not visible to this account; Google does not distinguish them.`,
                  },
          },
        }
      : {}),
  };
}

// --- Value safety ------------------------------------------------------------------

/** One declared operation as a matcher over actual paths: `:name` matches one encoded segment. */
function templateMatcher(template: string): RegExp {
  const segments = template.split("/").map((segment) => {
    const parameter = /^:([A-Za-z0-9_]+)(.*)$/.exec(segment);
    const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return parameter ? `[^/]+${literal(parameter[2]!)}` : literal(segment);
  });
  return new RegExp(`^${segments.join("/")}$`);
}

/**
 * Google's value safety. Workspace answers are the user's own documents and
 * mail, returned to the user who can open them; no response carries a
 * credential or a stored secret, and the token a request sent is redacted by
 * the kit's sent-secret pass before anything reads a body. So no field is
 * rewritten and failures keep Google's (redacted) message, as they did on the
 * legacy client. Every request resolves to one of the product's declared
 * operations, so a path no tool declares never reaches the network.
 */
export function googleSafety(provider: string, operations: readonly VendorOperation[]): SafetyOptions {
  const declared = operations.map((operation) => {
    const { method, path } = operation as unknown as { readonly method: string; readonly path: string };
    return { method, template: path, matcher: templateMatcher(path) };
  });
  return {
    reviewed: {
      resolve: (method, path) => {
        const found = declared.find((entry) => entry.method === method && entry.matcher.test(path));
        if (!found)
          throw new ConnectorCallError(
            "invalid_args",
            `This ${provider} operation is not one the connection declares.`,
          );
        return { method: found.method, template: found.template };
      },
      redact: (data) => data,
      withholdsErrors: () => false,
    },
    sensitiveFields: { names: [], choice: "drop" },
  };
}

// --- The delegated grant -----------------------------------------------------------

const connections = new WeakMap<object, GoogleConnectionMode>();

/**
 * The checked shared options, parsed once per construction: every definition
 * callback receives the same validated options object, and the key is
 * decoded and checked only the first time.
 */
function workspaceOf(factory: string, options: Readonly<GoogleWorkspaceOptions>): GoogleConnectionMode {
  let connection = connections.get(options);
  if (!connection) {
    connection = workspaceConnection(factory, options as GoogleWorkspaceOptions);
    connections.set(options, connection);
  }
  return connection;
}

/** True when this connection's options select OAuth mode; validates them on first use. */
function googleOAuthMode(factory: string, options: Readonly<GoogleWorkspaceOptions>): boolean {
  return isOAuthMode(workspaceOf(factory, options));
}

/** The delegated machine grant in delegation mode; undefined in OAuth mode, whose grant core owns. */
export function googleDelegatedGrant(
  product: GoogleProduct,
  factory: string,
  options: Readonly<GoogleWorkspaceOptions>,
) {
  const connection = workspaceOf(factory, options);
  return isOAuthMode(connection) ? undefined : googleGrant(product, connection);
}

/** Google's OAuth 2.0 endpoints for web-server applications. */
const GOOGLE_AUTHORIZATION_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUER = "https://accounts.google.com";

/**
 * OAuth mode's downstream grant: the product's exact scopes, its API origins
 * and nothing else; undefined in delegation mode. No revocation endpoint:
 * revoking at Google ends every grant the person gave the Google Cloud project,
 * including its other OAuth clients and other connectors, so Disconnect
 * removes only Connecta's own grant.
 */
export function googleOAuth(
  product: GoogleProduct,
  factory: string,
  options: Readonly<GoogleWorkspaceOptions>,
  baseUrls: readonly string[],
): ApiOAuthConfig | undefined {
  const connection = workspaceOf(factory, options);
  if (!isOAuthMode(connection)) return undefined;
  const { accounts } = connection;
  return {
    authorizationEndpoint: GOOGLE_AUTHORIZATION_ENDPOINT,
    tokenEndpoint: GOOGLE_TOKEN_ENDPOINT,
    issuer: GOOGLE_ISSUER,
    clientId: connection.client.clientId,
    clientSecret: connection.client.clientSecret,
    // Google documents client credentials in the token request body.
    tokenEndpointAuthMethod: "client_secret_post",
    // The account check reads a verified ID token, which needs openid and
    // email; nothing else is added to the product's own scopes.
    scope: [...product.scopes, ...(accounts !== undefined ? GOOGLE_ACCOUNT_SCOPES : [])].join(" "),
    apiOrigins: [...new Set(baseUrls.map((url) => new URL(url).origin))],
    ...(accounts !== undefined
      ? {
          // Offer Google's account chooser, so a person signed in to several
          // accounts picks the allowed one, and keep consent for offline access.
          authorizationParams: { prompt: "select_account consent" },
          account: { identify: googleAccountIdentity(connection.client.clientId), allow: accounts },
        }
      : {}),
  };
}

/** Grant ownership in OAuth mode; delegation leaves the connector's default. */
export function googleAuthScope(factory: string) {
  return (options: Readonly<GoogleWorkspaceOptions>): "personal" | "shared" | undefined => {
    const connection = workspaceOf(factory, options);
    return isOAuthMode(connection) ? connection.authScope : undefined;
  };
}

/** Whose account a connection's description names, by access mode. */
export function googleActor(factory: string, options: Readonly<GoogleWorkspaceOptions>): string {
  const connection = workspaceOf(factory, options);
  if (!isOAuthMode(connection)) return "the signed-in Workspace user";
  return connection.authScope === "personal"
    ? "each person's own connected Google account"
    : "one connected Google account";
}

/**
 * OAuth mode's connection context line: whose Google account every call uses.
 * Undefined in delegation mode, whose products keep their own wording.
 */
export function googleOAuthContext(factory: string, options: Readonly<GoogleWorkspaceOptions>): string | undefined {
  const connection = workspaceOf(factory, options);
  if (!isOAuthMode(connection)) return undefined;
  return connection.authScope === "personal"
    ? "Each signed-in person uses the Google account they connected themselves; agents cannot use this connection. No argument selects an account. A person who has not connected yet gets an authorization link from the failed call."
    : "Every caller uses the one Google account a maintainer connected for this connection. No argument selects an account. After an authorization failure, a maintainer reconnects it.";
}

export function googleAccountContext(purpose: string, { subject }: Readonly<GoogleWorkspaceOptions>) {
  return typeof subject === "string"
    ? {
        account: purpose,
        rule: "Each account acts as one Workspace user the deployment fixed, whoever calls. That is its mapped user.",
        text: purpose,
      }
    : { account: purpose };
}

/**
 * A product's failure table worded for this connection's access mode. The
 * product's own table (its meanings included) stands in delegation mode; OAuth
 * mode keeps everything but the advice that names delegation.
 */
export function googleConnectionErrors(
  product: GoogleProduct,
  factory: string,
  errors: VendorErrors<GoogleFacts>,
  flags: { readonly revisionConflicts?: boolean; readonly etagConflicts?: boolean } = {},
) {
  const oauth = googleErrors(product, { standard: true, ...flags, auth: "oauth" });
  const worded: VendorErrors<GoogleFacts> = { ...errors, classify: oauth.classify ?? [] };
  return (options: Readonly<GoogleWorkspaceOptions>): VendorErrors<GoogleFacts> =>
    googleOAuthMode(factory, options) ? worded : errors;
}

/**
 * A machine grant over the service account's delegated tokens. Built at
 * construction, outside every caller context (INV-7); each send evaluates it
 * with that call's services. The subject resolves once per call, from
 * deployment config and the admitted caller only, before any token is
 * minted. Tokens are the shared in-memory cache's: only token strings and
 * expiries cross requests.
 */
export function googleGrant(product: GoogleProduct, connection: WorkspaceConnection) {
  const { provider, scopes } = product;
  const errors = googleErrors(product);
  const subjectKey = {};
  return Effect.gen(function* () {
    const operation = yield* Effect.serviceOption(Operation);
    const ctx = Option.isSome(operation) ? operation.value : undefined;
    if (!ctx)
      return yield* Effect.die(new Error(`${provider} needs the call's connector context to resolve its subject.`));
    const callSignal = yield* Signal;
    // One resolution per call: a tool that sends several requests acts as one account throughout.
    const tokenRequest = async (): Promise<DelegatedTokenRequest> => ({
      account: connection.account,
      subject: await callMemo(ctx, subjectKey, () => subjectFor(provider, connection.subject, ctx)),
      scopes,
    });
    const use = <A>(work: (view: ConnectorContext) => Promise<A>): Effect.Effect<A, HttpFailure> =>
      Effect.tryPromise({
        try: (interrupted) =>
          work(deriveContext(ctx, { signal: callSignal ? AbortSignal.any([callSignal, interrupted]) : interrupted })),
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) =>
          error instanceof ConnectorCallError ? Effect.fail(new Refusal({ error })) : Effect.die(error),
        ),
      );
    return {
      token: use(async (view) => delegatedToken(await tokenRequest(), view)),
      // The token a 401 refused is forgotten, never a newer one, then minted anew.
      refresh: (stale: string) =>
        use(async (view) => {
          const request = await tokenRequest();
          await forgetDelegatedToken(request, stale);
          return delegatedToken(request, view);
        }),
      // Unreachable with GOOGLE_GRANT_RENEWAL, which answers a replay's 401 from its body.
      rejected: Effect.suspend(() =>
        Effect.fail(
          new Refusal({
            error: toConnectorCallError(
              new StatusFailure({
                status: 401,
                headers: new Headers(),
                body: undefined,
                operation: { method: "GET", template: "" },
              }),
              errors,
              { classification: "read", dispatches: [] },
            ),
          }),
        ),
      ),
      discard: (rejected: string) =>
        use(async () => forgetDelegatedToken(await tokenRequest(), rejected)).pipe(Effect.ignore),
    };
  });
}

/**
 * Renewal as the legacy client did it: a read's 401 earns one fresh token
 * and one replay, and a second 401 is answered from its own body; a write's
 * 401 forgets its token and is never sent again, and the next call mints.
 */
export const GOOGLE_GRANT_RENEWAL: GrantRenewal = { replayRejection: "answer", writeRenewal: "discard" };

/**
 * Tag the built connector with whose account it acts as (#837, decisions/0006).
 * OAuth mode has no subject: core's grant ownership decides whose account.
 */
export function tagWorkspace(factory: string) {
  return (connector: object, options: Readonly<GoogleWorkspaceOptions>): void => {
    const connection = workspaceOf(factory, options);
    if (!isOAuthMode(connection)) tagWorkspaceSubject(connector, connection.subject);
  };
}

// --- Requests ----------------------------------------------------------------------

type QueryValue = string | number | boolean | readonly (string | number | boolean)[] | undefined;

/** A request as the legacy client spelled it: provider-relative path, query, JSON or raw body. */
export interface GoogleRequest {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  /** Canonical pinned template for index confinement. */
  readonly template?: string;
  readonly query?: Readonly<Record<string, QueryValue>>;
  /** JSON body, serialized as the legacy transport did. */
  readonly body?: unknown;
  /** A pre-framed body with its own Content-Type header, such as a multipart upload. */
  readonly rawBody?: string | Uint8Array<ArrayBuffer>;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface GoogleRequestOptions {
  /**
   * The write names the revision it was made against (Docs, Slides, Forms
   * `writeControl.requiredRevisionId`): a stale one maps to `conflict`.
   */
  readonly revisionGuarded?: boolean;
  /** The ETag the write was made against, sent as `If-Match`: Google's HTTP 412 maps to `conflict`. */
  readonly ifMatch?: string;
  /** A lookup inside a write tool, which consumes no write step (the kit's auxiliary read). */
  readonly effect?: "read";
  /** One of the tool's declared write steps, for a tool that sends more than one write. */
  readonly step?: string;
}

/**
 * How far a failed request got, as the legacy client reported it, so a
 * product can tell a refusal or a request that never left from one whose
 * write may have applied.
 */
export interface GoogleOutcome {
  readonly dispatched: boolean;
  readonly status?: number;
  readonly phase:
    | "before-send"
    | "awaiting-response"
    | "reading-body"
    | "redirected"
    | "server-error"
    | "refused"
    | "unauthorized";
}

const outcomes = new WeakMap<object, GoogleOutcome>();

/** The phase of a failure a Google request returned; undefined for anything else. */
export function googleOutcomeOf(failure: unknown): GoogleOutcome | undefined {
  return failure !== null && typeof failure === "object" ? outcomes.get(failure) : undefined;
}

function noted<T extends object>(failure: T, outcome: GoogleOutcome): T {
  outcomes.set(failure, Object.freeze({ ...outcome }));
  return failure;
}

/** Query pairs as the legacy transport encoded them: undefined dropped, arrays repeated, values stringified. */
function queryPairs(query: GoogleRequest["query"]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) pairs.push([key, String(item)]);
    else pairs.push([key, String(value)]);
  }
  return pairs;
}

/** A product's request path over its kit connection, keeping the legacy request and failure shapes. */
export interface GoogleClient {
  /** One JSON request; the parsed body, `undefined` for an empty one. */
  readonly json: (
    request: GoogleRequest,
    options?: GoogleRequestOptions,
  ) => Effect.Effect<unknown, HttpFailure, CallServices>;
  /**
   * A reviewed binary answer, after the connection's byte ceiling, sent-secret
   * pass, result hook and value safety. `data` is the safe binary envelope
   * (or the product result hook's projection), never the transport's raw bytes.
   * A product selects `googleBytes` in its vendor's `binaryBodies` review.
   */
  readonly bytes: (
    request: GoogleRequest,
    accept?: string,
    options?: GoogleRequestOptions & { readonly maxBytes?: number },
  ) => ReturnType<Connection["sendPath"]>;
}

export function googleClient(connection: Connection, index: OperationIndex): GoogleClient {
  requireGoogleIndex(index);
  const send = (
    request: GoogleRequest,
    accept: string,
    options: (GoogleRequestOptions & { readonly maxBytes?: number }) | undefined,
    binary = false,
  ) =>
    Effect.gen(function* () {
      yield* Effect.try({
        try: () => {
          if (!request.template)
            throw new ConnectorCallError(
              "invalid_args",
              "This indexed Google named request needs its declared operation template.",
            );
          googleNamedOperation(index, request.method, request.path, request.template);
        },
        catch: (error) => new Refusal({ error: error as ConnectorCallError }),
      });
      const dispatches = yield* Dispatches;
      const operation = yield* connection.safety.resolve(request.method, request.path);
      return yield* connection
        .sendPath(
          {
            method: request.method,
            path: request.path,
            template: operation.template,
            query: queryPairs(request.query),
            headers: { accept, ...request.headers, ...(options?.ifMatch ? { "if-match": options.ifMatch } : {}) },
            ...(request.body !== undefined ? { json: JSON.stringify(request.body) } : {}),
            ...(request.rawBody !== undefined ? { rawBody: request.rawBody } : {}),
          },
          {
            ...(options?.revisionGuarded || options?.ifMatch || binary
              ? {
                  flags: {
                    ...(options?.revisionGuarded ? { revisionGuarded: true as const } : {}),
                    ...(options?.ifMatch ? { etagGuarded: true as const } : {}),
                    ...(binary ? { googleBytes: true as const } : {}),
                  },
                }
              : {}),
            ...(binary && options?.maxBytes !== undefined ? { prefix: { maxBytes: options.maxBytes } } : {}),
            ...(options?.effect ? { effect: options.effect } : {}),
            ...(options?.step ? { step: options.step } : {}),
          },
        )
        .pipe(
          Effect.catch((failure) =>
            Effect.fail(
              settled(
                failure,
                dispatches.find((entry) => entry.failure === failure),
              ),
            ),
          ),
        );
    });

  function settled(failure: HttpFailure, own: Dispatch | undefined): HttpFailure {
    const status = own?.status;
    const dispatched = own?.request?.dispatched === true;
    if (!dispatched) return noted(failure, { dispatched: false, phase: "before-send" });
    // Preserve phase evidence for partial-create recovery; settlement and
    // reconciliation wording belong to the kit.
    const phase: GoogleOutcome["phase"] =
      failure._tag === "TransportFailure"
        ? "awaiting-response"
        : failure._tag === "UnreadableBody" || failure._tag === "ResponseTooLarge"
          ? "reading-body"
          : failure._tag === "RedirectRefused" || (status !== undefined && status >= 300 && status < 400)
            ? "redirected"
            : status === 401
              ? "unauthorized"
              : status !== undefined && status >= 500
                ? "server-error"
                : "refused";
    return noted(failure, { dispatched, phase, ...(status === undefined ? {} : { status }) });
  }

  return {
    json: (request, options) => Effect.map(send(request, "application/json", options), (answer) => answer.data),
    bytes: (request, accept = "*/*", options) => send(request, accept, options, true),
  };
}

/**
 * Reword a failure a Google request returned, keeping its verdict, its
 * provenance and its phase: what a product adds after an uncertain create.
 */
export function googleFailureMessage(
  connection: Connection,
  failure: HttpFailure,
  message: (current: string) => string,
): Effect.Effect<never, HttpFailure, CallServices> {
  return Effect.gen(function* () {
    const error = toConnectorCallError(failure, connection.errors, {
      classification: yield* Classification,
      dispatches: yield* Dispatches,
      withholds: connection.safety.withholdsErrors,
      signal: yield* Signal,
    });
    const reworded = new Refusal({ error: providerFailureMessage(error, message(error.message)) });
    const outcome = googleOutcomeOf(failure);
    return yield* Effect.fail(outcome ? noted(reworded, outcome) : reworded);
  });
}
