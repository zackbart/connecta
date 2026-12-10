import { confinementBase, REDIRECT_STATUSES, BODILESS_STATUSES } from "../http-policy.js";
export { retryAfterMs } from "../http-policy.js";
import { callerSignal, duringViewCall, settleOnClose, viewSignal } from "../runtime/call.js";
import { ConnectorCallError, unavailableCallError } from "../errors.js";
import {
  assertProviderCallOpen,
  dispatchProviderRequest,
  handoffProviderRequest,
  isRecordingFetch,
  recordProviderResponse,
  providerRequest,
  responseProviderRequest,
  vendorRefusal,
} from "../provider-call.js";
import { providerCallFailure, providerCallResult } from "../write-outcome.js";
import { sentSecretsFor } from "../sent-secrets.js";
import type { ConnectorContext } from "../types.js";
import type { ApiHandlerContext } from "./api-connector.js";

type GuardedMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface GuardedRequest {
  method: GuardedMethod;
  /**
   * Provider-relative path beginning with one `/`, resolved against the base
   * URL's own path. Never an absolute URL, and never carrying `?` or `#` —
   * query parameters go in `query`, where they are encoded rather than parsed.
   */
  path: string;
  /**
   * Search parameters; `undefined` values are dropped, others stringified. An
   * array repeats its key once per element, in order — the spelling of the key
   * itself (`ids` or `ids[]`) is the provider's convention, not the helper's.
   */
  query?: Record<string, string | number | boolean | readonly (string | number | boolean)[] | undefined>;
  /**
   * Per-request headers. `undefined` values are dropped, and a header that
   * collides with an authentication header is refused rather than allowed to
   * shadow it.
   */
  headers?: Record<string, string | undefined>;
  /**
   * Headers whose values the tool returns to its caller by contract, such as
   * an idempotency key. They are added after the request's sent secrets are
   * registered, so a name like `Idempotency-Key` does not mark the value a
   * credential and redact it from the result that must carry it. They may not
   * collide with any other header.
   */
  visibleHeaders?: Record<string, string>;
  /** JSON request body. Serialized here, with the `Content-Type` to match. */
  body?: unknown;
  /**
   * A pre-framed body — `FormData`, text, bytes. Mutually exclusive with
   * `body`, and no `Content-Type` is supplied: multipart needs `fetch` to pick
   * the boundary, and anything else knows its own type.
   */
  rawBody?: BodyInit;
  /**
   * The mapper reads only a bounded prefix of a successful body, with
   * `response.prefix()`, so a declared length past the ceiling is not refused
   * up front: the ceiling still bounds what is read, never what is sent.
   */
  prefixOnly?: boolean;
  /** Trusted per-operation evidence (e.g. Breeze writes use GET); otherwise the tool's verdict applies. */
  classification?: "read" | "write";
  /** Provider-declared request that cannot perform the logical resource write. */
  auxiliary?: boolean;
  /**
   * Replay proof for direct transport users: the genuine, legal idempotency
   * key its vendor honors that this request carries (among `visibleHeaders`),
   * set only then. An operation hint (a PUT, a content address) is never
   * this proof. Never overrides a served write, and recorded on the logical
   * call so key-reuse advice can name it (`keyProtectsCall`).
   */
  idempotencyKey?: string;
}

interface GuardedResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  cancel(): Promise<void>;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
  json(): Promise<unknown>;
  jsonResult(): Promise<{ value: unknown } | { parseError: unknown }>;
  prefix(maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }>;
}

type GuardedResponseMapper<T> = (response: GuardedResponse, ctx: ConnectorContext) => T | Promise<T>;

export interface GuardedFetchOptions {
  /**
   * Provider name as it appears in normalized failure prose — "Cloudflare",
   * "Vercel". Used for messages only; it is never parsed.
   */
  provider: string;
  /** Provider-declared auth/metadata work that cannot perform the logical write. */
  auxiliary?: boolean;
  /**
   * Absolute base URL. Its origin and path prefix are the confinement: every
   * request resolves beneath it or is refused.
   */
  baseUrl: string;
  /**
   * Headers proving the caller's identity, resolved once per request. Throwing
   * a typed `auth_required` from here is the documented way to report a
   * missing credential — the helper has no opinion about what a credential is.
   */
  authenticate: (ctx: ConnectorContext) => Record<string, string> | Promise<Record<string, string>>;
  /**
   * What actually sends a request, after confinement, framing, and
   * authentication. Defaults to the global `fetch`. A connector that declares
   * `oauth` supplies {@link oauthBearer}'s, so the calling owner's grant — not
   * a header this helper assembled — authenticates the request. A rejection
   * that is already a `ConnectorCallError` passes through unchanged; any other
   * is normalized to `unavailable`, exactly as a global `fetch` failure is.
   */
  fetch?: GuardedFetcher;
  /** Constant headers sent with every request — `Accept`, an API version. */
  headers?: Record<string, string>;
  /**
   * Ceiling on the response body, in bytes. Required, because a default here
   * would be the helper guessing on a provider's behalf: what counts as an
   * absurd response is a fact about the API, not about HTTP.
   */
  maxResponseBytes: number;
  /**
   * Inspect the exact URL about to be fetched — confined, normalized, with its
   * query encoded — and throw to refuse it. A policy that reads this URL reads
   * what the downstream server will route, not a spelling of it. Runs before
   * authentication, so a refused request never resolves a credential.
   */
  admit?: (url: URL, request: GuardedRequest) => void;
  /**
   * Reviewed vendor evidence that the vendor authenticates a request before
   * it acts on it. Without it, a write answered 401 has an unknown outcome:
   * a server may act on a request before it rejects the credential. With it,
   * a 401 that `matches` is that write's refusal. Declare it only where the
   * vendor's documentation says so, cite that documentation in `evidence` and
   * in the provider's evidence review, and keep `matches` narrow. Of the
   * maintained providers only Stripe declares it. Checked at construction.
   */
  authBeforeExecution?: AuthBeforeExecution;
}

interface AuthBeforeExecution {
  evidence: string;
  matches: (answer: { status: 401; headers: Headers; method: string; path: string }) => boolean;
}

type GuardedFetcher = (url: string, init: RequestInit, ctx: ConnectorContext) => Promise<Response>;

const oauthSenders = new WeakSet<GuardedFetcher>();

/**
 * The transport half of a guarded connector that authenticates through its
 * own `api()` OAuth grant: no header of the helper's making, and every request
 * sent through `ctx.oauth.fetch`, which adds the calling owner's bearer token,
 * refuses any origin outside the grant's `apiOrigins`, and spends one
 * coordinated refresh on a 401: a read is replayed once before answering
 * `auth_required`, and a write is never sent again (INV-9). Spread it into
 * the options:
 * `guardedFetch({ provider, baseUrl, maxResponseBytes, ...oauthBearer(provider) })`.
 *
 * Confinement still happens here first, so a request reaches the grant only
 * once it is provably beneath `baseUrl`; the grant's origin check is the second
 * fence, not the only one.
 */
export function oauthBearer(provider: string): Pick<GuardedFetchOptions, "authenticate" | "fetch"> {
  const send: GuardedFetcher = (url, init, ctx) => {
    const grant = (ctx as ApiHandlerContext).oauth;
    if (!grant) {
      throw new ConnectorCallError(
        "connector_call_failed",
        `The ${provider} transport authenticates through the connector's OAuth grant, and this call's context carries none.`,
        { retryable: false },
      );
    }
    return grant.fetch(url, init);
  };
  oauthSenders.add(send);
  return { authenticate: () => ({}), fetch: send };
}

/** Send one guarded request and map its response with provider knowledge. */
export type GuardedTransport = <T>(
  request: GuardedRequest,
  ctx: ConnectorContext,
  map: GuardedResponseMapper<T>,
) => Promise<T>;

const decoder = new TextDecoder();

function confinedUrl(provider: string, base: URL, basePath: string, request: GuardedRequest): URL {
  const path = request.path;
  if (!path.startsWith("/")) {
    throw new ConnectorCallError(
      "invalid_args",
      `A ${provider} request path is provider-relative and must begin with "/".`,
    );
  }
  if (path.includes("?") || path.includes("#")) {
    throw new ConnectorCallError(
      "invalid_args",
      `A ${provider} request path carries no query or fragment; put query parameters in the query argument.`,
    );
  }
  let url: URL;
  try {
    url = new URL(`${base.origin}${basePath}${path}`);
  } catch {
    throw new ConnectorCallError("invalid_args", `A ${provider} request path did not resolve to a valid URL.`);
  }
  if (url.origin !== base.origin || !`${url.pathname}/`.startsWith(`${basePath}/`)) {
    throw new ConnectorCallError("invalid_args", `A ${provider} request path escaped the connector's base URL.`);
  }
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      url.searchParams.delete(key);
      for (const item of value) url.searchParams.append(key, String(item));
      continue;
    }
    url.searchParams.set(key, String(value));
  }
  return url;
}

function oversized(provider: string, limit: number, detail: string): ConnectorCallError {
  return new ConnectorCallError(
    "connector_call_failed",
    `${provider} returned ${detail}, past this connector's ${limit}-byte response ceiling.`,
    { retryable: false },
  );
}

function readableBody(response: Response): ReadableStream<Uint8Array> | null {
  const body: unknown = response.body;
  return body && typeof (body as ReadableStream).getReader === "function" ? (body as ReadableStream<Uint8Array>) : null;
}

function ownedReader(stream: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = stream.getReader();
  void reader.closed.catch(() => {});
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  return {
    reader,
    close: () => {
      signal.removeEventListener("abort", abort);
      reader.releaseLock();
    },
  };
}

async function drain(
  provider: string,
  stream: ReadableStream<Uint8Array>,
  limit: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const { reader, close } = ownedReader(stream, signal);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw signal.reason;
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw oversized(provider, limit, "more bytes than it may");
      }
      chunks.push(value);
    }
  } finally {
    close();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function boundedResponse(provider: string, response: Response, limit: number, signal: AbortSignal): GuardedResponse {
  if (BODILESS_STATUSES.has(response.status)) {
    const emptyJson = async (): Promise<unknown> => undefined;
    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      cancel: async () => {
        await response.body?.cancel();
      },
      bytes: async () => new Uint8Array(),
      text: async () => "",
      json: emptyJson,
      jsonResult: () => jsonResult(emptyJson),
      prefix: async () => ({ bytes: new Uint8Array(), truncated: false }),
    };
  }
  const stream = readableBody(response);
  const prefix = async (maxBytes: number) => {
    const keep = Math.min(Math.max(0, Math.trunc(maxBytes)), limit);
    if (stream) return await readPrefix(stream, keep, signal);
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > limit && keep === limit) {
      throw oversized(provider, limit, `${buffer.byteLength} bytes`);
    }
    return { bytes: buffer.slice(0, keep), truncated: buffer.byteLength > keep };
  };
  let read: Promise<Uint8Array> | undefined;
  const bytes = (): Promise<Uint8Array> => {
    read ??= stream
      ? drain(provider, stream, limit, signal)
      : response.arrayBuffer().then((buffer) => {
          if (buffer.byteLength > limit) {
            throw oversized(provider, limit, `${buffer.byteLength} bytes`);
          }
          return new Uint8Array(buffer);
        });
    return read;
  };
  let readText: Promise<string> | undefined;
  const text = (): Promise<string> => {
    // Upstream: https://github.com/cloudflare/workerd/blob/7127da5994bc2c9b457da7e32d92924b3fce446c/src/workerd/api/util.c%2B%2B#L262-L275 workerd logs a non-text Content-Type on .text()
    readText ??= bytes().then((body) => decoder.decode(body));
    return readText;
  };
  const json = async (): Promise<unknown> => {
    const body = await text();
    return body.trim() === "" ? undefined : JSON.parse(body);
  };
  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    cancel: async () => {
      await (stream ?? response.body)?.cancel();
    },
    bytes,
    text,
    json,
    jsonResult: () => jsonResult(json),
    prefix,
  };
}

async function readPrefix(
  stream: ReadableStream<Uint8Array>,
  keep: number,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const { reader, close } = ownedReader(stream, signal);
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw signal.reason;
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > keep) {
        chunks.push(value.subarray(0, keep - total));
        total = keep;
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
    if (truncated) await reader.cancel().catch(() => {});
  } finally {
    close();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated };
}

async function jsonResult(read: () => Promise<unknown>): Promise<{ value: unknown } | { parseError: unknown }> {
  try {
    return { value: await read() };
  } catch (cause) {
    if (cause instanceof ConnectorCallError) throw cause;
    return { parseError: cause };
  }
}

/**
 * Build the transport a connector sends every request through. `maxResponseBytes`
 * is required rather than defaulted: what counts as an absurd response is a fact
 * about the API, not about HTTP.
 */
export function guardedFetch(options: GuardedFetchOptions): GuardedTransport {
  const { provider, maxResponseBytes: limit } = options;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`${provider} maxResponseBytes must be a whole number of bytes >= 1; received ${String(limit)}.`);
  }
  const authFirst = options.authBeforeExecution;
  if (
    authFirst &&
    (typeof authFirst.evidence !== "string" || !authFirst.evidence.trim() || typeof authFirst.matches !== "function")
  ) {
    throw new Error(`${provider} authBeforeExecution needs nonempty evidence and a narrow matches predicate.`);
  }
  const base = confinementBase(provider, options.baseUrl);
  const basePath = base.pathname.replace(/\/+$/, "");
  const constantHeaders = { ...options.headers };
  const send = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));

  const authenticatedFirst = (response: Response, request: GuardedRequest): boolean => {
    try {
      return (
        authFirst?.matches({ status: 401, headers: response.headers, method: request.method, path: request.path }) ===
        true
      );
    } catch {
      return false;
    }
  };

  return async function guarded<T>(request: GuardedRequest, ctx: ConnectorContext, map: GuardedResponseMapper<T>) {
    const auxiliary = options.auxiliary === true || request.auxiliary === true;
    assertProviderCallOpen(ctx, provider, auxiliary);
    const signal = viewSignal(ctx, auxiliary);
    let dispatch = providerRequest(ctx, auxiliary, provider, {
      method: request.method,
      ...(request.classification ? { classification: request.classification } : {}),
      ...(request.idempotencyKey === undefined ? {} : { key: request.idempotencyKey }),
    });
    let response: Response | undefined;
    let result: T;
    try {
      result = await settleOnClose(ctx, () => requestOnce(request, ctx, map), auxiliary);
    } catch (error) {
      const source = callerSignal(ctx);
      if (auxiliary || !(source?.aborted && error === source.reason)) assertProviderCallOpen(ctx, provider, auxiliary);
      // Upstream: https://www.rfc-editor.org/rfc/rfc9110#section-15.5.20 a client may resend even a non-idempotent request after a 421
      throw providerCallFailure(ctx, { title: provider }, vendorRefusal(error, dispatch), {
        dispatched: dispatch.dispatched && !auxiliary,
        ...(response ? { status: response.status } : {}),
        fallback: dispatch.classification ?? "write",
        repeatable: request.idempotencyKey !== undefined,
        authBeforeExecution: dispatch.authBeforeExecution === true,
        ...(auxiliary ? {} : { request: dispatch }),
      });
    }
    const unknown = providerCallResult(ctx, dispatch.classification ?? "write", dispatch);
    if (unknown) throw unknown;
    return result;

    async function requestOnce<T>(
      request: GuardedRequest,
      ctx: ConnectorContext,
      map: GuardedResponseMapper<T>,
    ): Promise<T> {
      if (request.body !== undefined && request.rawBody !== undefined) {
        throw new Error(`A ${provider} request cannot carry both a JSON body and a raw body.`);
      }
      const url = confinedUrl(provider, base, basePath, request);
      options.admit?.(url, request);

      const headers: Record<string, string> = { ...constantHeaders };
      for (const [name, value] of Object.entries(request.headers ?? {})) {
        if (value !== undefined) {
          const previous = hasHeader(headers, name);
          if (previous) delete headers[previous];
          headers[name] = value;
        }
      }
      if (request.body !== undefined && !hasHeader(headers, "content-type")) {
        headers["Content-Type"] = "application/json";
      }
      let authentication: Record<string, string>;
      try {
        authentication = await duringViewCall(ctx, () => Promise.resolve(options.authenticate(ctx)), auxiliary);
      } catch (error) {
        assertProviderCallOpen(ctx, provider, auxiliary);
        throw error;
      }
      for (const [name, value] of Object.entries(authentication)) {
        const shadow = hasHeader(headers, name);
        if (shadow) {
          throw new ConnectorCallError(
            "invalid_args",
            `A ${provider} request may not set the ${shadow.toLowerCase()} header; authentication is connector-owned.`,
          );
        }
        headers[name] = value;
        sentSecretsFor(ctx).header(value);
      }

      try {
        const body = request.body !== undefined ? JSON.stringify(request.body) : request.rawBody;
        const init: RequestInit = {
          method: request.method,
          headers,
          ...(body !== undefined ? { body } : {}),
          redirect: "manual",
          signal,
        };
        sentSecretsFor(ctx).request(url, init);
        for (const [name, value] of Object.entries(request.visibleHeaders ?? {})) {
          const shadow = hasHeader(headers, name);
          if (shadow) {
            throw new ConnectorCallError(
              "invalid_args",
              `A ${provider} request sets the ${shadow.toLowerCase()} header twice.`,
            );
          }
          headers[name] = value;
        }
        if (oauthSenders.has(send) && isRecordingFetch((ctx as ApiHandlerContext).oauth?.fetch))
          handoffProviderRequest(init, dispatch);
        else dispatchProviderRequest(ctx, dispatch, headers, init.method);
        response = await duringViewCall(
          ctx,
          async () => {
            const answer = await send(url.toString(), init, ctx);
            if (signal.aborted) {
              void answer.body?.cancel().catch(() => {});
              throw signal.reason;
            }
            return answer;
          },
          auxiliary,
        );
        const answered = responseProviderRequest(response, dispatch);
        if (answered) dispatch = answered;
        else recordProviderResponse(dispatch, response.status);
      } catch (cause) {
        if (signal.aborted && cause === signal.reason) throw cause;
        if (cause instanceof ConnectorCallError) throw cause;
        throw unavailableCallError(cause, url.href, `Could not reach the ${provider} API.`, signal);
      }
      if (response.status === 401 && authenticatedFirst(response, request)) dispatch.authBeforeExecution = true;
      if (REDIRECT_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => {});
        throw new ConnectorCallError(
          "connector_call_failed",
          `${provider} answered HTTP ${response.status} with a redirect; this connector talks to exactly one origin and never forwards its credential to another.`,
          { retryable: false },
        );
      }
      const declared = Number(response.headers.get("content-length"));
      // Upstream: https://www.rfc-editor.org/rfc/rfc9110#section-8.6 a HEAD response's Content-Length sizes the GET content it does not carry
      if (
        Number.isFinite(declared) &&
        declared > limit &&
        request.method !== "HEAD" &&
        !(request.prefixOnly && response.ok)
      ) {
        await response.body?.cancel().catch(() => {});
        throw oversized(provider, limit, `a declared ${declared} bytes`);
      }
      const answer = boundedResponse(provider, response, limit, signal);
      const abort = () => {
        void response?.body?.cancel().catch(() => {});
      };
      signal.addEventListener("abort", abort, { once: true });
      try {
        return await duringViewCall(ctx, () => Promise.resolve(map(answer, ctx)), auxiliary);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    }
  };
}

function hasHeader(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  return Object.keys(headers).find((key) => key.toLowerCase() === wanted);
}
