import { Effect } from "effect";
import type { ActivityRequestContext } from "../activity.js";
import { closeConnectorScope } from "../connector-scope.js";
import type { ClassificationCode } from "../errors.js";
import { ExecutorAdmissionError, type AdmissionLease } from "../executor-admission.js";
import { operationActivity } from "../operation-activity.js";
import { failureRecord, logFailure } from "../operator-record.js";
import type { RegistryView } from "../registry.js";
import { readResultHeader, resultAccessAllowed, resultDependencies, type ResultBinding } from "../result-access.js";
import {
  agentTokenRevision,
  DOWNLOAD_PATH,
  isDownloadToken,
  openDownloadBody,
  PagingRequiredError,
  SelectionBusyError,
  startDownload,
  type DownloadBody,
  type DownloadCaller,
  type ResultLink,
  type StartedDownload,
} from "../result-download.js";
import { requestOwner } from "../runtime/request-scope.js";
import { detach } from "../runtime/run.js";
import { sentSecretsForRequest } from "../sent-secrets.js";
import { resultKeys } from "../storage/keys.js";
import { routeActivityContext } from "./activity-context.js";
import { agentEndpointPool, isAgentPath } from "./agent-path.js";
import { endpointScope, scopeForCaller, type RouteContext } from "./shared.js";

const TRANSFER_MS = 120_000;
const BUSY_RETRY_MS = 5_000;

const SAFE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const plain = (status: number, text: string, headers: Record<string, string> = {}) =>
  new Response(text, { status, headers: { ...SAFE_HEADERS, "Content-Type": "text/plain; charset=utf-8", ...headers } });

const missing = () => plain(404, "Not found.\n");
const unavailable = (retryAfterMs?: number) =>
  plain(
    503,
    "Unavailable. Retry shortly.\n",
    retryAfterMs === undefined ? {} : { "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))) },
  );

const isPrefetch = ({ headers }: Request) =>
  ["Sec-Purpose", "Purpose", "X-Purpose", "X-Moz"].some((name) =>
    /prefetch|prerender|preview/i.test(headers.get(name) ?? ""),
  );

export function routeDownload(context: RouteContext): Effect.Effect<Response> {
  if (context.request.method !== "GET") return Effect.succeed(plain(405, "Method not allowed.\n", { Allow: "GET" }));
  const token = context.path.startsWith(DOWNLOAD_PATH) ? context.path.slice(DOWNLOAD_PATH.length) : "";
  if (isPrefetch(context.request) || !isDownloadToken(token)) return Effect.succeed(missing());
  return Effect.promise(() => download(context, token));
}

interface Transfer {
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  onEnd(cleanup: () => void): void;
  end(): void;
}

function startTransfer(request: Request, maxMs: number): Transfer {
  const abort = new AbortController();
  const deadlineMs = Date.now() + maxMs;
  const cleanups: (() => void)[] = [];
  const onAbort = () => abort.abort(request.signal.reason);
  const timer = setTimeout(() => abort.abort(new Error("The download took too long.")), maxMs);
  request.signal.addEventListener("abort", onAbort, { once: true });
  if (request.signal.aborted) onAbort();
  cleanups.push(() => {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", onAbort);
  });
  return {
    signal: abort.signal,
    deadlineMs,
    onEnd: (cleanup) => void cleanups.push(cleanup),
    end: () => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
  };
}

async function download(context: RouteContext, token: string): Promise<Response> {
  const { opts } = context;
  const transfer = startTransfer(
    context.request,
    Math.min(TRANSFER_MS, opts.requestAdmission.maxDurationMs ?? TRANSFER_MS),
  );
  const logDownloadFailure = (error: unknown) =>
    logFailure(opts.config.logger, "result download failed", failureRecord({}, error));
  let streaming = false;
  let record: DownloadRecorder | undefined;
  let started: StartedDownload | undefined;
  try {
    const admitted = await admitStart(context, token, transfer);
    if (admitted instanceof Response) return admitted;
    started = admitted;
    const { link } = started;
    record = recordDownload(context, link.caller);
    const current = await currentView(context, link.caller);
    if (!current) return refuse(record);
    record = recordDownload(context, link.caller, current.view);
    const body = await openAllowedBody(context, link, current, transfer);
    if (!body) return refuse(record);
    streaming = true;
    return new Response(withLength(streamBody(body, started, transfer, record, logDownloadFailure), body.bytes), {
      headers: {
        ...SAFE_HEADERS,
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="result.${link.base64 ? "bin" : "txt"}"`,
        "Content-Length": String(body.bytes),
      },
    });
  } catch (error) {
    const cancelled = context.request.signal.aborted;
    record?.(Promise.resolve(ended(cancelled ? "cancelled" : "unavailable")));
    if (error instanceof SelectionBusyError) {
      await started?.returnStart().catch(() => {});
      return unavailable(BUSY_RETRY_MS);
    }
    if (!cancelled || error !== transfer.signal.reason) logDownloadFailure(error);
    return unavailable();
  } finally {
    if (!streaming) transfer.end();
  }
}

const refuse = (record: DownloadRecorder): Response => {
  record(Promise.resolve(ended("not_found")));
  return missing();
};

async function openAllowedBody(
  context: RouteContext,
  link: ResultLink,
  { view, readOnly }: CurrentAccess,
  transfer: Transfer,
): Promise<DownloadBody | undefined> {
  const requestScope = {};
  transfer.onEnd(() => requestOwner(requestScope).close());
  const storage = view.resultsStorage();
  const stored = await storage.get(resultKeys.chunk(link.resultId, 0));
  const header = stored === null ? undefined : readResultHeader(stored, view.resultIdentity(), context.baseUrl);
  if (stored === null || !header || header.refused) return undefined;
  if (!(await stillAllowed(context, view, readOnly, header.binding, requestScope, transfer.signal))) return undefined;
  try {
    const { resultId, field, base64 } = link;
    const secrets = sentSecretsForRequest(requestScope);
    const heldUntilMs = transfer.deadlineMs;
    const body = await openDownloadBody({ storage, resultId, field, base64, stored, header, secrets, heldUntilMs });
    transfer.onEnd(body.release);
    return body.bytes === link.bytes ? body : undefined;
  } catch (error) {
    if (error instanceof PagingRequiredError) return undefined;
    throw error;
  }
}

async function admitStart(
  { opts, defer }: RouteContext,
  token: string,
  transfer: Transfer,
): Promise<StartedDownload | Response> {
  let lease: AdmissionLease;
  try {
    lease = await opts.requestAdmission.acquire({ signal: transfer.signal });
  } catch (error) {
    if (error instanceof ExecutorAdmissionError) return unavailable(error.retryAfterMs);
    throw error;
  }
  transfer.onEnd(() => lease.release());
  const started = await startDownload(opts.config.storage, token, transfer.deadlineMs);
  if (started === undefined) return missing();
  if (started === "busy") return unavailable(BUSY_RETRY_MS);
  transfer.onEnd(() => {
    const released = started.release().catch(() => {});
    defer?.(released);
  });
  return started;
}

interface CurrentAccess {
  readonly view: RegistryView;
  readonly readOnly: boolean;
}

async function currentView({ opts }: RouteContext, caller: DownloadCaller): Promise<CurrentAccess | undefined> {
  const { identity, authenticated, owner, tokenRevision } = caller;
  if (authenticated !== opts.config.auth.length > 0) return undefined;
  if (authenticated && !opts.config.auth.some((provider) => provider.kind === identity.actor.kind)) return undefined;
  if (identity.agent !== undefined && !opts.config.agents.includes(identity.agent)) return undefined;
  if ((await agentTokenRevision(opts.config.accessTokens, identity)) !== tokenRevision) return undefined;
  const agentPool = isAgentPath(owner.endpoint) ? agentEndpointPool(owner.endpoint) : undefined;
  const scope = endpointScope(opts, agentPool, { identity });
  if (!scope || (scope.pool ?? null) !== owner.pool) return undefined;
  const keys = {
    ...(owner.subject !== null ? { subjectKey: owner.subject } : {}),
    ...(owner.principal !== null ? { principalKey: owner.principal } : {}),
  };
  const view = opts.registry.scoped({
    ...scopeForCaller(opts, { identity, ...keys }, scope),
    endpoint: owner.endpoint,
    origin: owner.origin,
  });
  return { view, readOnly: scope.readOnly };
}

async function stillAllowed(
  { baseUrl, defer }: RouteContext,
  registry: RegistryView,
  readOnly: boolean,
  binding: ResultBinding,
  requestScope: object,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    return await resultAccessAllowed({ registry, binding, baseUrl, requestScope, readOnly, signal });
  } finally {
    for (const id of new Set(resultDependencies(binding).map(({ connector }) => connector))) {
      const connector = registry.getConnector(id);
      if (connector) await closeConnectorScope(connector, registry.contextFor(id, baseUrl, requestScope), defer);
    }
  }
}

type TransferOutcome =
  | { readonly bytes: number }
  | {
      readonly isError: true;
      readonly bytes?: number;
      readonly structuredContent: { readonly error: { readonly code: ClassificationCode } };
    };
type DownloadRecorder = (outcome: Promise<TransferOutcome>) => void;

const ended = (code: ClassificationCode, bytes?: number): TransferOutcome => ({
  isError: true,
  ...(bytes !== undefined ? { bytes } : {}),
  structuredContent: { error: { code } },
});

function recordDownload(
  context: RouteContext,
  { identity, owner }: DownloadCaller,
  view?: RegistryView,
): DownloadRecorder {
  const activity: ActivityRequestContext | undefined = routeActivityContext(context, {
    actor: identity.actor,
    identity,
  });
  return (outcome) => {
    const recorded = detach(
      operationActivity(
        activity && owner.pool !== null ? { ...activity, pool: owner.pool } : activity,
        view ?? { listConnectors: () => [] },
        "download",
        Effect.promise(() => outcome),
        { personal: view === undefined },
      ),
    );
    context.defer?.(recorded);
  };
}

// Upstream: https://developers.cloudflare.com/workers/runtime-apis/streams/transformstream/#fixedlengthstream workerd drops a Content-Length header unless the body is a FixedLengthStream
function withLength(stream: ReadableStream<Uint8Array>, bytes: number): ReadableStream<Uint8Array> {
  const { FixedLengthStream } = globalThis as {
    FixedLengthStream?: new (bytes: number) => TransformStream<Uint8Array, Uint8Array>;
  };
  return FixedLengthStream ? stream.pipeThrough(new FixedLengthStream(bytes)) : stream;
}

function streamBody(
  body: DownloadBody,
  started: StartedDownload,
  transfer: Transfer,
  record: DownloadRecorder,
  logDownloadFailure: (error: unknown) => void,
): ReadableStream<Uint8Array> {
  let next = 0;
  let sent = 0;
  let settle!: (outcome: TransferOutcome) => void;
  record(new Promise((resolve) => (settle = resolve)));
  let over = false;
  const finish = (outcome: TransferOutcome) => {
    over = true;
    settle(outcome);
    transfer.end();
  };
  let onAbort: () => void;
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        onAbort = () => {
          finish(ended("cancelled", sent));
          controller.error(transfer.signal.reason);
        };
        if (transfer.signal.aborted) return onAbort();
        transfer.signal.addEventListener("abort", onAbort, { once: true });
        transfer.onEnd(() => transfer.signal.removeEventListener("abort", onAbort));
      },
      async pull(controller) {
        try {
          const piece = await body.piece(next++);
          if (over) return;
          const last = next === body.pieces;
          const superseded = last && !(await started.finish());
          if (over) return;
          if (superseded) {
            finish(ended("unavailable", sent));
            return controller.error(new Error("The download link was already used."));
          }
          if (piece.length) controller.enqueue(piece);
          sent += piece.length;
          if (!last) return;
          controller.close();
          finish({ bytes: body.bytes });
        } catch (error) {
          logDownloadFailure(error);
          if (over) return;
          finish(ended("unavailable", sent));
          controller.error(error);
        }
      },
      cancel: () => finish(ended("cancelled", sent)),
    },
    { highWaterMark: 0 },
  );
}
