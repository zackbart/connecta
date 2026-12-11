import { routePhrases } from "../../agent-routes.js";
import { authFlow, authCall, authMethod } from "../../auth/native.js";
import {
  AuthorizationServerMismatchError,
  InsecureTokenEndpointError,
  InsufficientScopeError,
  IssuerMismatchError,
  MissingRequiredClientCapabilityError,
  OAuthClientFlowError,
  OAuthError,
  ProtocolError,
  RegistrationRejectedError,
  ResourceNotFoundError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SseError,
  UnsupportedProtocolVersionError,
  UrlElicitationRequiredError,
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import type { Transport } from "@modelcontextprotocol/client";
import { Effect } from "effect";
import { redactSentSecrets, requestSentSecrets, type SentSecrets } from "../../sent-secrets.js";
import {
  boundedEchoText,
  ConnectorCallError,
  msg,
  networkErrorCode,
  resendAdviceOf,
  retryVerdictOf,
  unavailableCallError,
  WithheldTextError,
  withResendAdvice,
} from "../../errors.js";
import {
  attachFailureFacts,
  carryFailureFacts,
  errorLabel,
  failureRecord,
  labelErrorClass,
  OAUTH_ERROR_CODES,
} from "../../operator-record.js";
import type { ConnectorContext } from "../../types.js";
import type { OAuthStep } from "./oauth.js";
import type { RemoteMcpRuntime, RemoteMcpShared } from "./runtime.js";

/**
 * An `authorize_connector` start message for a failure: its text, which has
 * passed the MCP and OAuth boundaries, and the origin and errno connecta
 * derived for it, which a message alone would drop.
 */
/** An authorization start's failure for authorize_connector: no write's, so its advice stays. */
export function startMessage(err: unknown): string {
  const details = err instanceof ConnectorCallError ? err.details : undefined;
  const facts = [details?.host, details?.code].filter(Boolean).join(", ");
  return withResendAdvice(facts ? `${msg(err)} (${facts})` : msg(err), resendAdviceOf(err));
}

/**
 * One Promise step of an Effect program. It fails with exactly what the
 * promise rejected with, never a wrapper, because callers check the SDK's and
 * connecta's own error classes. `evaluate` takes no signal, so the step
 * allocates no AbortController.
 */
export function promised<A>(evaluate: () => PromiseLike<A>): Effect.Effect<A, unknown> {
  return authCall(evaluate, []);
}

/** A retained cause chain must not smuggle an SDK payload past the boundary. */
export function hasSdkPayload(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    if (current instanceof ProtocolError || current instanceof SdkError) return true;
    seen.add(current);
  }
  return false;
}

/** Cancellation can bypass an inner SDK catch and return the signal's reason. */
export function payloadFree<A extends unknown[], R>(run: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return authMethod((...args: A) =>
    authFlow<R>(function* () {
      try {
        return (yield authCall(run, [...args])) as Awaited<R>;
      } catch (error) {
        throw hasSdkPayload(error) ? carryFailureFacts(error, downstreamCallError(error)) : error;
      }
    }),
  );
}

/** Both the SDK's auth signal and its classified form invalidate a live client. */
export function requiresAuthorization(error: unknown): boolean {
  return (
    error instanceof UnauthorizedError ||
    (error instanceof ConnectorCallError &&
      (error.code === "auth_required" || error.code === "downstream_oauth_required"))
  );
}

/** Connecta's own refusal, before dispatch, of a declared outputSchema the SDK's validator cannot compile. */
export class OutputSchemaCompileError extends ProtocolError {}

/** Classify SDK/runtime facts, dropping every SDK payload and cause chain. */
export function downstreamCallError(
  error: unknown,
  httpStatus?: number,
  wait?: number,
  oauthStep?: OAuthStep,
  secrets?: SentSecrets,
): unknown {
  if (error instanceof ConnectorCallError) {
    return hasSdkPayload(error.cause) ? carryFailureFacts(error, withheldAs(error.message, error)) : error;
  }
  if (error instanceof WithheldTextError || error instanceof UnauthorizedError) return error;
  const network =
    !(error instanceof SdkError) && !(error instanceof OAuthClientFlowError) ? networkErrorCode(error) : undefined;
  if (network) {
    return network === "timeout" || network === "ETIMEDOUT" || network.endsWith("_TIMEOUT")
      ? new ConnectorCallError("timeout", "The downstream request timed out.")
      : unavailableCallError(error);
  }
  const status =
    error instanceof SdkHttpError || error instanceof RegistrationRejectedError ? error.status : httpStatus;
  if (
    error instanceof InsufficientScopeError ||
    (status === 403 && !(error instanceof RegistrationRejectedError)) ||
    (error instanceof OAuthError && ["insufficient_scope", "invalid_scope", "access_denied"].includes(error.code))
  ) {
    return new ConnectorCallError(
      "provider_permission_denied",
      "The provider denied this operation. Check the account's permissions and the tool's required access with the provider or an administrator.",
    );
  }
  if (
    error instanceof OAuthError &&
    OAUTH_ERROR_CODES.has(error.code) &&
    (status === undefined || oauthStep === "token request")
  ) {
    return new ConnectorCallError(
      ["invalid_client", "invalid_grant", "invalid_token", "unauthorized_client"].includes(error.code)
        ? "downstream_oauth_required"
        : error.code === "too_many_requests"
          ? "rate_limited"
          : ["server_error", "temporarily_unavailable"].includes(error.code)
            ? "unavailable"
            : "connector_call_failed",
      `OAuth failed with error ${error.code}.`,
    );
  }
  if (status !== undefined && status >= 400) {
    let message = `The downstream service answered HTTP ${status}.`;
    if (error instanceof SdkHttpError && status < 500 && typeof error.data.text === "string") {
      message = error.message;
      try {
        const body = JSON.parse(error.data.text);
        const detail = body?.message ?? body?.error?.message ?? body?.error_description;
        if (typeof detail === "string") message = detail;
      } catch {}
    }
    return new ConnectorCallError(
      status === 401 && !(error instanceof RegistrationRejectedError)
        ? "auth_required"
        : status === 429
          ? "rate_limited"
          : status === 408 && !(error instanceof RegistrationRejectedError)
            ? "timeout"
            : "connector_call_failed",
      boundedEchoText(secrets?.text(message) ?? message),
      {
        retryable:
          [429, 502, 503, 504].includes(status) || (status === 408 && !(error instanceof RegistrationRejectedError)),
        ...(wait !== undefined ? { retryAfterMs: wait } : {}),
      },
    );
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) {
    return new ConnectorCallError("timeout", "The downstream request timed out.");
  }
  if (error instanceof ProtocolError) {
    return new ConnectorCallError(
      error.code === -32602 && !(error instanceof OutputSchemaCompileError) ? "invalid_args" : "connector_call_failed",
      boundedEchoText(secrets?.text(error.message) ?? error.message),
    );
  }
  return new ConnectorCallError("connector_call_failed", "The downstream operation failed.");
}

/** A connection whose request scope ended while it was being made. */
export class ScopeEndedError extends Error {
  override readonly name = "ScopeEndedError";
}
labelErrorClass(ScopeEndedError, "ScopeEndedError");

/** The MCP client's transport lacks the OAuth flow seams this release is pinned against. */
export class UnboundOAuthFlowsError extends Error {
  override readonly name = "UnboundOAuthFlowsError";
}
labelErrorClass(UnboundOAuthFlowsError, "UnboundOAuthFlowsError");

for (const [ctor, label] of [
  [SdkError, "SdkError"],
  [SdkHttpError, "SdkHttpError"],
  [ProtocolError, "ProtocolError"],
  [MissingRequiredClientCapabilityError, "MissingRequiredClientCapabilityError"],
  [ResourceNotFoundError, "ResourceNotFoundError"],
  [UnsupportedProtocolVersionError, "UnsupportedProtocolVersionError"],
  [UrlElicitationRequiredError, "UrlElicitationRequiredError"],
  [SseError, "SseError"],
  [OAuthError, "OAuthError"],
  [UnauthorizedError, "UnauthorizedError"],
  [OAuthClientFlowError, "OAuthClientFlowError"],
  [AuthorizationServerMismatchError, "AuthorizationServerMismatchError"],
  [InsecureTokenEndpointError, "InsecureTokenEndpointError"],
  [InsufficientScopeError, "InsufficientScopeError"],
  [IssuerMismatchError, "IssuerMismatchError"],
  [RegistrationRejectedError, "RegistrationRejectedError"],
] as const) {
  labelErrorClass(ctor, label);
}

const wireErrors = new WeakMap<Transport, Set<string>>();
const MAX_WIRE_ERRORS = 64;

function wireErrorKey(code: unknown, message: unknown): string {
  return `${String(code)}\u0000${String(message)}`;
}

/** The JSON-RPC error a response body is, when it is one. */
export function jsonRpcErrorBody(text: unknown): { code: number; data?: unknown } | undefined {
  if (typeof text !== "string") return undefined;
  try {
    const message = JSON.parse(text) as { jsonrpc?: unknown; error?: { code?: unknown } } | null;
    if (message?.jsonrpc === "2.0" && Number.isInteger(message.error?.code))
      return message.error as { code: number; data?: unknown };
  } catch {}
  return undefined;
}

/**
 * Whether a 400's recognized modern error leaves a modern verdict usable.
 * `HeaderMismatch` (-32020) and `MissingRequiredClientCapability` (-32021)
 * concern the request alone. `UnsupportedProtocolVersion` (-32022) keeps it
 * only while its `supported` list, the versions the server now accepts, still
 * names the version the request selected; a missing, malformed or other list
 * ends the verdict. Anything else is a legacy refusal.
 */
export function keepsModernVerdict(
  error: { code: number; data?: unknown } | undefined,
  selected: string | null,
): boolean {
  if (error?.code === -32020 || error?.code === -32021) return true;
  if (error?.code !== -32022 || selected === null) return false;
  const supported = (error.data as { supported?: unknown } | null | undefined)?.supported;
  return (
    Array.isArray(supported) &&
    supported.length <= 64 &&
    supported.every((version) => typeof version === "string") &&
    supported.includes(selected)
  );
}

/** HTTP refusals with their own accounting: authorization, scope and throttling. */
export const AUTH_OR_THROTTLE = [401, 403, 429];

/**
 * A bounded clone of an error answer's body, read before the SDK reads the
 * original: `""` when longer than the bound, `undefined` for an event stream,
 * an unreadable body, or a read one of `signals` ended. An abort cancels the
 * clone's reader at once, so no read outlives the request or its scope (INV-7).
 */
export async function errorBodyText(
  response: Response,
  signals: readonly (AbortSignal | undefined)[],
): Promise<string | undefined> {
  if (response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) return undefined;
  const reader = response.clone().body?.getReader();
  const stop = () => void reader?.cancel().catch(() => {});
  const ended = () => signals.some((signal) => signal?.aborted);
  for (const signal of signals) signal?.addEventListener("abort", stop, { once: true });
  try {
    const decoder = new TextDecoder();
    let text = "";
    for (let bytes = 0; reader && !ended();) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_ERROR_BODY_BYTES) {
        stop();
        return "";
      }
      text += decoder.decode(value, { stream: true });
    }
    if (ended()) {
      stop();
      return undefined;
    }
    return text + decoder.decode();
  } catch {
    stop();
    return undefined;
  } finally {
    for (const signal of signals) signal?.removeEventListener("abort", stop);
  }
}
const MAX_ERROR_BODY_BYTES = 16_384;

/**
 * Remember every JSON-RPC error response `transport` delivers, so that a
 * `ProtocolError` can be told apart as the downstream's own answer. The SDK
 * builds its local refusals (an output schema it cannot compile, a result
 * that fails it) from the same class, with its own text about what the
 * downstream sent; only one whose code and message arrived on the wire is
 * the answer. Installed before `Client.connect`, whose protocol calls the
 * `onmessage` it finds there ahead of its own for every message, and whose
 * version probe restores it when the probe is done.
 */
export function recordWireErrors(transport: Transport, catalogChanged: () => void): void {
  const seen = new Set<string>();
  wireErrors.set(transport, seen);
  const previous = transport.onmessage;
  transport.onmessage = (message, extra) => {
    previous?.(message, extra);
    if (
      isJSONRPCNotification(message) &&
      (message.method === "notifications/tools/list_changed" ||
        message.method === "notifications/resources/list_changed")
    )
      catalogChanged();
    if (isJSONRPCErrorResponse(message) && seen.size < MAX_WIRE_ERRORS) {
      seen.add(wireErrorKey(message.error.code, message.error.message));
    }
  };
}

function keepsItsText(err: unknown, transport: Transport | undefined): boolean {
  if (
    err instanceof ConnectorCallError ||
    err instanceof WithheldTextError ||
    err instanceof UnauthorizedError ||
    err instanceof OAuthError
  ) {
    return true;
  }
  if (err instanceof SdkHttpError) return err.status >= 400 && err.status < 500;
  if (err instanceof ProtocolError) {
    return transport !== undefined && wireErrors.get(transport)?.has(wireErrorKey(err.code, err.message)) === true;
  }
  return false;
}

const SDK_OUTPUT_SCHEMA_CHECKS: readonly (readonly [RegExp, string])[] = [
  [
    /^Structured content does not match the tool's output schema/,
    "the result did not match the tool's declared output schema",
  ],
  [
    /^Tool .* has an output schema but did not return structured content/s,
    "the result did not return structured content although the tool declares an output schema",
  ],
  [/^Tool .* has an invalid outputSchema/s, "the tool's declared output schema could not be compiled"],
];

function sdkCheckFailed(err: unknown): string {
  if (err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout) return ": the request timed out";
  if (err instanceof OutputSchemaCompileError)
    return (
      ": the tool's declared output schema could not be compiled, so its results cannot be checked. " +
      "Changing the arguments will not help: the operator must fix the downstream server's outputSchema"
    );
  if (!(err instanceof ProtocolError)) return "";
  const check = SDK_OUTPUT_SCHEMA_CHECKS.find(([pattern]) => pattern.test(err.message));
  return check ? `: ${check[1]}` : "";
}

function connectaErrorWithin(err: unknown): ConnectorCallError | WithheldTextError | undefined {
  const seen = new Set<unknown>();
  for (
    let current: unknown = err instanceof Error ? err.cause : undefined;
    current instanceof Error && !seen.has(current);
    current = current.cause
  ) {
    seen.add(current);
    if (current instanceof ConnectorCallError || current instanceof WithheldTextError) return current;
  }
  return undefined;
}

/** The request's own abort reason, by identity, never by name or class. */
export function ownAbortReason(err: unknown, signals: readonly (AbortSignal | undefined)[]): boolean {
  return signals.some((signal) => signal?.aborted === true && err === signal.reason);
}

// Upstream: https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/packages/core-internal/src/shared/protocol.ts#L1505 a request the client cancels rejects with SdkError(RequestTimeout, String(reason)) unless the reason already is an SdkError
function ownAbortReasonAsSdkReports(err: unknown, signals: readonly (AbortSignal | undefined)[]): boolean {
  return (
    err instanceof SdkError &&
    err.code === SdkErrorCode.RequestTimeout &&
    signals.some((signal) => signal?.aborted === true && err.message === String(signal.reason))
  );
}

/** An error's class name, when it is a plain identifier worth naming. */
export function errorKind(err: unknown): string {
  const label = errorLabel(err);
  return label && label !== "Error" ? ` (${label})` : "";
}

/**
 * Replace text while keeping a verdict already derived from structured facts.
 * Never retain the original SDK error as a cause.
 */
export function withheldAs(message: string, verdict: unknown): Error {
  if (verdict instanceof ConnectorCallError) {
    return new ConnectorCallError(verdict.code, message, {
      ...retryVerdictOf(verdict),
      ...(verdict.retryAfterMs !== undefined ? { retryAfterMs: verdict.retryAfterMs } : {}),
      ...(verdict.details ? { details: verdict.details } : {}),
      ...(verdict.validation ? { validation: verdict.validation } : {}),
      ...(verdict.current ? { current: verdict.current } : {}),
    });
  }
  return new WithheldTextError(message, verdict);
}

/** One connector's error classes and boundary mapping. */
export function remoteMcpErrors(
  rt: RemoteMcpRuntime,
): Pick<
  RemoteMcpShared,
  | "UnresolvedTokenError"
  | "CredentialRequiredError"
  | "atMcpBoundary"
  | "scopeEndedError"
  | "authRequiredError"
  | "withoutCredential"
  | "operatorDisconnectedError"
  | "OperatorDisconnectedError"
> {
  const { isOauth, id, endpointOrigin, requestAuth, callerAuth } = rt;

  const authRequiredError = (ctx: ConnectorContext) =>
    new ConnectorCallError(
      isOauth ? "downstream_oauth_required" : "auth_required",
      `Connector "${id}" requires authorization — ${routePhrases(ctx).authorizeAndOpen(id)}.`,
    );

  const atMcpBoundary = (
    ctx: ConnectorContext,
    err: unknown,
    step: "MCP handshake" | "tools/list" | "tools/call" | "skills/list" | "resources/read",
    transport: Transport | undefined,
    signals: readonly (AbortSignal | undefined)[],
  ): unknown => {
    if (failureRecord({}, err).step?.startsWith("OAuth ")) return downstreamCallError(err);
    const httpStatus = err instanceof SdkHttpError ? err.status : undefined;
    const facts = {
      ...(step === "skills/list" || step === "resources/read" ? {} : { step }),
      origin: endpointOrigin,
      ...(httpStatus ? { httpStatus } : {}),
    };
    const classified = downstreamCallError(
      redactSentSecrets(ctx, err),
      undefined,
      undefined,
      undefined,
      requestSentSecrets(ctx),
    );
    const verdict =
      isOauth && classified instanceof ConnectorCallError && classified.code === "auth_required"
        ? carryFailureFacts(err, authRequiredError(ctx))
        : classified;
    if (ownAbortReasonAsSdkReports(err, signals)) {
      return attachFailureFacts(carryFailureFacts(err, withheldAs(msg(err), verdict)), facts);
    }
    if (err instanceof InsufficientScopeError) {
      return attachFailureFacts(carryFailureFacts(err, verdict), facts);
    }
    if (requestAuth && httpStatus === 401) {
      return attachFailureFacts(
        new ConnectorCallError(
          "auth_required",
          callerAuth
            ? "The downstream rejected the credential forwarded for this caller."
            : "The downstream rejected this request's Bearer token.",
        ),
        facts,
      );
    }
    if (ownAbortReason(err, signals) || keepsItsText(err, transport)) {
      return attachFailureFacts(
        carryFailureFacts(
          err,
          redactSentSecrets(
            ctx,
            err instanceof UnauthorizedError || (ownAbortReason(err, signals) && !hasSdkPayload(err)) ? err : verdict,
          ),
        ),
        facts,
      );
    }
    const ours = connectaErrorWithin(err);
    if (ours) {
      return attachFailureFacts(carryFailureFacts(ours, withheldAs(ours.message, ours)), facts);
    }
    const status = httpStatus ? ` with HTTP ${httpStatus}` : "";
    return attachFailureFacts(
      carryFailureFacts(
        err,
        withheldAs(
          `Connector "${id}" ${step} with ${endpointOrigin} failed${status}` +
            `${errorKind(err)}${sdkCheckFailed(err)}. The error is withheld because ` +
            "its text can quote what the server sent.",
          verdict,
        ),
      ),
      facts,
    );
  };

  class OperatorDisconnectedError extends ConnectorCallError {
    constructor() {
      super(
        "downstream_oauth_required",
        `Connector "${id}" was disconnected by an operator — explicitly start authorization to reconnect it.`,
      );
    }
  }
  const operatorDisconnectedError = () => new OperatorDisconnectedError();

  class CredentialRequiredError extends ConnectorCallError {
    constructor(message: string) {
      super("auth_required", message);
    }
  }

  class UnresolvedTokenError extends ConnectorCallError {
    constructor() {
      super("auth_required", "The request token could not be resolved.");
    }
  }

  const withoutCredential = (ctx: ConnectorContext, err: unknown, ...secrets: (string | null)[]): unknown => {
    const quoted = secrets.filter((secret): secret is string => typeof secret === "string" && secret !== "");
    if (quoted.length === 0) return err;
    const seen = new Set<unknown>();
    let current: unknown = err;
    while (current instanceof Error && !seen.has(current)) {
      seen.add(current);
      if (current instanceof CredentialRequiredError) return current;
      if (quoted.some((secret) => current instanceof Error && current.message.includes(secret))) {
        return new CredentialRequiredError(
          `Connector "${id}" could not send its stored credential as a ` +
            `header. ${routePhrases(ctx).authorizeFor("recovery options")}. When available, ` +
            "re-enter it in this connection in the operator UI. " +
            "The value is not shown or logged.",
        );
      }
      current = current.cause;
    }
    return err;
  };

  const scopeEndedError = () => new ScopeEndedError(`Connector "${id}" scope ended during connection.`);
  return {
    UnresolvedTokenError,
    CredentialRequiredError,
    atMcpBoundary,
    scopeEndedError,
    authRequiredError,
    withoutCredential,
    operatorDisconnectedError,
    OperatorDisconnectedError,
  };
}
