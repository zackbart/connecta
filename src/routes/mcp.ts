import { startTimingTrace } from "../timing-trace.js";
import { META_ROUTES, routeNames } from "../agent-routes.js";
import { upwardStep } from "../upward.js";
import { bindDiscoveryEndpoint } from "../discovery-health.js";
import { authCall, authInvoke, authFlow, authMethod } from "../auth/native.js";
import { registryProgram } from "../runtime/registry.js";
import { requestOwner, RequestScope } from "../runtime/request-scope.js";
import { observeAgentAdmission } from "../agent-observation.js";
import { bindActivityRequest } from "../activity-request.js";
import { closeScope } from "../runtime/connector-scope.js";
import { executeLimits } from "../config.js";
import {
  oauthConnectUrl,
  oauthConnectLink,
  oauthConnectLinkStarted,
  claimAuthRetry,
  oauthConnectUnavailable,
} from "../oauth-handoff.js";
import { AuthElicitation } from "../auth-elicitation.js";
import {
  classifyInboundRequest,
  createMcpHandler,
  isJSONRPCErrorResponse,
  isLegacyRequest,
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { Duration, Effect, Exit, Option, Result, Scope } from "effect";
import type { ActivityActor, ActivityRequestContext } from "../activity.js";
import { userAgentClient, type McpClientContext } from "../mcp-client-context.js";
import { registerExecuteTool } from "../execute.js";
import { ExecutorAdmissionError, type AdmissionController, type AdmissionLease } from "../executor-admission.js";
import { registerMetaTools } from "../meta-tools.js";
import type { RegistryView } from "../registry.js";
import type { ConnectorAccess } from "../connector-access.js";
import { presentsReadOnly } from "../membership.js";
import type { ConnectorCaller } from "../connector-caller.js";
import { ENDPOINT_EXTENSION, endpointExtension, endpointInstructions } from "../skills.js";
import {
  NATIVE_DEGRADED_TOOLS_LIST_TTL_MS,
  NATIVE_TOOLS_LIST_TTL_MS,
  NativeSurface,
  nativeRequestHint,
  type NativeRequestHint,
} from "../native-tools.js";
import { registerSkills } from "./skills.js";
import { failureRecord, logFailure } from "../operator-record.js";
import { redactAgentOutput, sentSecretsForRequest, type SentSecrets } from "../sent-secrets.js";
import { detach } from "../runtime/run.js";
import type { Connector, Logger, ToolDef } from "../types.js";
import { agentEndpointPool, isAgentPath } from "./agent-path.js";
import {
  admitsMaintainer,
  agentPool,
  authorize,
  authorizeAgent,
  mayManageConnector,
  personPool,
  type RouteContext,
  type RuntimeExecutionContext,
  type ServerOptions,
} from "./shared.js";

const SDK_BODY_BOUND = { maxRequestBodySize: Number.MAX_SAFE_INTEGER };

const deadlineResponses = new WeakSet<Response>();

/**
 * The most a `subscriptions/listen` classification reads. A listen is a small
 * JSON-RPC request; this read happens before request admission, so it is
 * bounded by this fixed cap rather than by the host's body limit.
 */
export const MAX_LISTEN_CLASSIFICATION_BYTES = 64 * 1024;

type BodyInspection = { listen: boolean; requestIds: ReadonlySet<string | number> };

function jsonRpcIds(body: unknown): ReadonlySet<string | number> {
  const ids = new Set<string | number>();
  for (const message of Array.isArray(body) ? body : [body]) {
    const id = message !== null && typeof message === "object" ? (message as { id?: unknown }).id : undefined;
    if (typeof id === "string" || typeof id === "number") ids.add(id);
  }
  return ids;
}

async function inspectRequestBody(
  request: Request,
  signal: AbortSignal,
  maxBytes: number,
  listen: boolean,
): Promise<BodyInspection | "too_large" | "aborted"> {
  let requestIds: ReadonlySet<string | number> = new Set();
  const reader = request.clone().body?.getReader();
  if (!reader) return { listen: false, requestIds };
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => {});
    void request.body?.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => {});
        void request.body?.cancel().catch(() => {});
        return "too_large";
      }
      text += decoder.decode(value, { stream: true });
    }
    if (signal.aborted) return "aborted";
    const body: unknown = JSON.parse(text + decoder.decode());
    requestIds = jsonRpcIds(body);
    if (!listen) return { listen: false, requestIds };
    const protocolVersion = request.headers.get("MCP-Protocol-Version");
    const method = request.headers.get("Mcp-Method");
    const route = classifyInboundRequest({
      httpMethod: request.method,
      ...(protocolVersion !== null ? { protocolVersionHeader: protocolVersion } : {}),
      ...(method !== null ? { mcpMethodHeader: method } : {}),
      body,
    });
    return {
      listen:
        route.kind === "modern" && route.messageKind === "request" && route.message.method === "subscriptions/listen",
      requestIds,
    };
  } catch {
    if (signal.aborted) return "aborted";
    return { listen: false, requestIds };
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

export const MCP_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name",
};

function withMcpCors(response: Response, request: Request, allowedOrigin: string | null): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(MCP_CORS_HEADERS)) {
    headers.set(name, value);
  }
  headers.delete("Access-Control-Allow-Origin");
  if (allowedOrigin !== null) headers.set("Access-Control-Allow-Origin", allowedOrigin);
  headers.append("Vary", "Origin");
  if (request.method === "OPTIONS") {
    const paramHeaders = (request.headers.get("Access-Control-Request-Headers") ?? "")
      .toLowerCase()
      .split(",")
      .map((name) => name.trim())
      .filter((name) => /^mcp-param-[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name));
    if (paramHeaders.length) {
      headers.append("Access-Control-Allow-Headers", [...new Set(paramHeaders)].join(", "));
    }
    headers.append("Vary", "Access-Control-Request-Headers");
  }
  headers.set(
    "Access-Control-Expose-Headers",
    "WWW-Authenticate, Retry-After, mcp-session-id, mcp-protocol-version, Connecta-Error-Code, Connecta-Recovery, Connecta-Next-Action",
  );
  const wrapped = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  if (deadlineResponses.has(response)) deadlineResponses.add(wrapped);
  return wrapped;
}

function mcpRefusal(sentSecrets: SentSecrets, status: number, code: number, message: string): Response {
  const response = Response.json(redactAgentOutput(sentSecrets, { jsonrpc: "2.0", error: { code, message } }), {
    status,
    headers: { "Cache-Control": "no-store" },
  });
  if (status === 504 && code === -33003) deadlineResponses.add(response);
  return response;
}

function requestAdmissionFailure(sentSecrets: SentSecrets, error: ExecutorAdmissionError): Response {
  const overloaded = error.code === "executor_overloaded";
  const data = {
    code: overloaded ? "server_overloaded" : "server_shutting_down",
    retryable: overloaded,
    ...(overloaded && error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
  };
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  if (overloaded && error.retryAfterMs !== undefined) {
    headers.set("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1_000))));
  }
  return new Response(
    JSON.stringify(
      redactAgentOutput(sentSecrets, {
        jsonrpc: "2.0",
        error: {
          // Upstream: https://modelcontextprotocol.io/specification/2026-07-28/basic#error-codes forbids new allocations in -32000..-32019, so capacity codes sit outside the JSON-RPC reserved range
          code: overloaded ? -33001 : -33002,
          message: overloaded ? "Server capacity is exhausted. Retry later." : "Server is shutting down.",
          data,
        },
      }),
    ),
    { status: 503, headers },
  );
}

function closeWithBody(response: Response, signal: AbortSignal, close: () => void): Response {
  let released = false;
  let onAbort = () => {};
  const release = () => {
    if (released) return;
    released = true;
    signal.removeEventListener("abort", onAbort);
    close();
  };
  if (!response.body) {
    release();
    return response;
  }
  const reader = response.body.getReader();
  onAbort = () => {
    release();
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          release();
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function scopedToBody(
  handler: Effect.Effect<Response, unknown, Scope.Scope>,
  signal: AbortSignal,
): Effect.Effect<Response, unknown> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const exit = yield* Effect.exit(restore(Scope.provide(scope)(handler)));
      if (Exit.isFailure(exit)) {
        yield* Scope.close(scope, exit);
        return yield* exit;
      }
      if (signal.aborted && deadlineResponses.has(exit.value)) {
        yield* Scope.close(scope, Exit.void);
        return exit.value;
      }
      return closeWithBody(exit.value, signal, () => {
        void detach(Scope.close(scope, Exit.void));
      });
    }),
  );
}

// Upstream: https://developers.cloudflare.com/workers/observability/errors/ workerd refuses I/O on behalf of a different request, so a queued request resumes on its own acquire() Promise, never inside the request that released its permit
function admitted(
  controller: AdmissionController,
  signal: AbortSignal,
): Effect.Effect<AdmissionLease, unknown, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.suspend(() => {
      const pending = controller.acquire({ signal });
      return Effect.tryPromise({ try: () => pending, catch: (error) => error }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            pending.then(
              (lease) => lease.release(),
              () => {},
            );
          }),
        ),
      );
    }),
    (lease) => Effect.sync(() => lease.release()),
    { interruptible: true },
  );
}

function toolkitRetired(logger: Logger, sentSecrets: SentSecrets): Response {
  logger.warn(
    "[connecta] rejected an /mcp connection carrying ?toolkit= with 404: " +
      "toolkits were retired in issue #178 (see PRINCIPLES.md) — one deployment " +
      "serves one audience. The client sees a transport-level failure and " +
      "never the reason, so remove the ?toolkit= value from its MCP endpoint " +
      "URL, or point it at the deployment for its audience.",
  );
  return new Response(
    JSON.stringify(
      redactAgentOutput(sentSecrets, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message:
            "This deployment does not accept ?toolkit=. Toolkits were retired " +
            "in issue #178 — remove the ?toolkit= value from the MCP endpoint " +
            "URL, or ask the operator for the deployment serving this audience.",
        },
      }),
    ),
    {
      status: 404,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    },
  );
}

function serveMcp(
  request: Request,
  requestIds: ReadonlySet<string | number>,
  requestSignal: AbortSignal,
  requestStartedAt: number,
  requestScope: object,
  opts: ServerOptions,
  baseUrl: string,
  actor: ActivityActor,
  registry: RegistryView,
  canManageAuth: (connectorId: string) => boolean,
  principalKey: string | undefined,
  runtimeContext?: Pick<RuntimeExecutionContext, "waitUntil">,
  readOnly = false,
  pool?: string,
  principalActor?: ActivityActor,
): Effect.Effect<Response, unknown, Scope.Scope> {
  const sentSecrets = sentSecretsForRequest(requestScope);
  const keepMintedLink = (url: string) => {
    if (opts.config.publicUrl) sentSecrets.mintedState(url);
  };
  const credentialHandoffUrl = opts.config.ui?.credentialHandoffUrl(baseUrl);
  if (credentialHandoffUrl) keepMintedLink(credentialHandoffUrl);
  const servers: McpServer[] = [];
  const native = pool !== undefined ? opts.pools.get(pool)?.native : undefined;
  const readRoute = opts.config.execute.readRoute && !native && !readOnly && opts.routes === META_ROUTES;
  const createServer = authMethod((hint?: NativeRequestHint) =>
    authFlow<McpServer>(function* () {
      const routes = native ? routeNames(native.executeCode ? "native-code" : "native") : opts.routes;
      const directRoutes = readRoute ? routeNames("read-route") : routes;
      const authElicitation = new AuthElicitation({
        vault: opts.config.vault,
        publicUrl: opts.config.publicUrl,
        endpoint: new URL(new URL(request.url).pathname, baseUrl).href,
        principal: principalKey,
        registry,
        canManage: canManageAuth,
        urlElicitation:
          (pool !== undefined ? opts.pools.get(pool)?.authElicitation : undefined) ?? opts.config.authElicitation,
        connectLink: authMethod((id: string, force?: boolean, flow?: string) =>
          authCall<{ url: string; nonce: string }>(oauthConnectLink, [
            opts,
            opts.config.publicUrl ?? baseUrl,
            id,
            principalKey,
            force,
            Boolean(opts.config.vault?.seal && opts.config.vault.open),
            flow,
          ]).pipe(Effect.tap((link) => Effect.sync(() => keepMintedLink(link.url)))),
        ),
        linkStarted: authMethod((id: string, nonce: string) =>
          authCall<boolean>(oauthConnectLinkStarted, [opts, baseUrl, id, nonce]),
        ),
        claimRetry: authMethod((id: string, nonce: string) =>
          authCall<boolean>(claimAuthRetry, [opts, baseUrl, id, nonce]),
        ),
        unavailable: oauthConnectUnavailable(opts),
        credentialUi: Boolean(opts.config.ui && opts.config.vault),
        credentialHandoffUrl,
        routes: directRoutes,
        requestSignal,
        requestScope,
        defer: runtimeContext?.waitUntil?.bind(runtimeContext),
      });
      const toolsListHint = { ttlMs: native ? NATIVE_TOOLS_LIST_TTL_MS : 3_600_000, cacheScope: "private" as const };
      const connectors = registry.listConnectors();
      const effectiveReadOnly =
        readOnly || (connectors.length > 0 && connectors.every((connector) => connector.readOnly === true));
      const server = new McpServer(opts.config.serverInfo, {
        capabilities: {
          tools: { listChanged: false },
          extensions: {
            "io.modelcontextprotocol/skills": {},
            [ENDPOINT_EXTENSION]: endpointExtension(
              connectors,
              native !== undefined,
              native?.executeCode ?? true,
              effectiveReadOnly,
              readRoute,
              pool !== undefined ? opts.pools.get(pool)?.unlisted : undefined,
            ),
          },
        },
        instructions: endpointInstructions(
          pool !== undefined ? opts.pools.get(pool)?.description : undefined,
          native,
          effectiveReadOnly,
          connectors.map((connector) => connector.id),
          readRoute,
          registry.listSkillSources(),
        ),
        inputRequired: { legacyShim: false },
        requestState: { verify: (state, context) => authElicitation.verify(state, context) },
        cacheHints: {
          "server/discover": { ttlMs: 3_600_000, cacheScope: "private" },
          "tools/list": toolsListHint,
        },
      });
      servers.push(server);
      const userAgent = userAgentClient(request.headers.get("User-Agent"));
      const activity: ActivityRequestContext | undefined = opts.config.activity?.store
        ? {
            sink: opts.config.activity?.store,
            recordTool: opts.config.activity?.recordTool,
            recordOperation: opts.config.activity?.recordOperation,
            actor,
            ...(principalActor ? { principalActor } : {}),
            requestId: crypto.randomUUID(),
            ...(pool !== undefined ? { pool } : {}),
            serverInfo: opts.config.serverInfo,
            ...(userAgent ? { userAgent } : {}),
            ...(opts.config.activity?.deploymentId ? { deploymentId: opts.config.activity?.deploymentId } : {}),
            ...(runtimeContext?.waitUntil ? { defer: runtimeContext.waitUntil.bind(runtimeContext) } : {}),
            logger: opts.config.logger,
          }
        : undefined;
      if (activity) bindActivityRequest(requestScope, activity);
      const client: McpClientContext = {};
      registerSkills(server, registry, baseUrl, {
        readOnly,
        requestScope,
        requestSignal,
        probeTimeoutMs: opts.config.discovery.probeTimeoutMs,
        ...(runtimeContext?.waitUntil ? { defer: runtimeContext.waitUntil.bind(runtimeContext) } : {}),
      });
      const diagnostics = native
        ? { ...native, catalogErrors: [] as string[], staleCatalogs: [] as string[] }
        : undefined;
      const programTool = !native || native.executeCode ? directRoutes.program : undefined;
      const nativeRoute = registerMetaTools(server, registry, {
        native: diagnostics,
        programTool,
        routes: directRoutes,
        authElicitation,
        client,
        baseUrl,
        requestScope,
        readOnly,
        canManageAuth,
        oauthConnectUrl: authMethod((id: string, force?: boolean) =>
          authCall<string>(oauthConnectUrl, [
            opts,
            baseUrl,
            id,
            principalKey,
            force,
            Boolean(opts.config.vault?.seal && opts.config.vault.open),
          ]).pipe(Effect.tap((url) => Effect.sync(() => keepMintedLink(url)))),
        ),
        oauthConnectUnavailable: oauthConnectUnavailable(opts),
        credentialHandoffUrl,
        ...(activity ? { activity } : {}),
        defaultToolTimeoutMs: opts.config.calls.defaultTimeoutMs ?? opts.config.execute.hostCallTimeoutMs,
        responseCeilingMs: opts.config.execute.watchdogMs,
        requestStartedAt,
        maxProgramResultChars: opts.config.execute.maxResultChars,
        maxProgramHostCalls: opts.config.execute.maxHostCalls,
        probeTimeoutMs: opts.config.discovery.probeTimeoutMs,
        discoveryConcurrency: opts.config.discovery.concurrency,
        requestSignal,
        ...(runtimeContext?.waitUntil ? { defer: runtimeContext.waitUntil.bind(runtimeContext) } : {}),
      });
      if (programTool) {
        registerExecuteTool(server, registry, {
          authElicitation,
          client,
          baseUrl,
          requestScope,
          executor: opts.executor,
          requestStartedAt,
          defaultToolTimeoutMs: opts.config.calls.defaultTimeoutMs ?? opts.config.execute.hostCallTimeoutMs,
          logger: opts.config.logger,
          ...(activity ? { activity } : {}),
          requestSignal,
          ...(runtimeContext?.waitUntil ? { defer: runtimeContext.waitUntil.bind(runtimeContext) } : {}),
          ...executeLimits(opts.config),
          readOnly,
          native: native !== undefined,
          routes,
          readRoute,
        });
      }
      if (native && nativeRoute && hint) {
        yield* upwardStep(
          authInvoke<void>(
            new NativeSurface(registry, {
              baseUrl,
              executeCode: native.executeCode,
              route: nativeRoute,
              bind: (context) => authElicitation.bind(context),
              catalogErrors: diagnostics!.catalogErrors,
              staleCatalogs: diagnostics!.staleCatalogs,
              onDegradedListing: () => {
                toolsListHint.ttlMs = NATIVE_DEGRADED_TOOLS_LIST_TTL_MS;
              },
              logger: opts.config.logger,
              requestScope,
              requestSignal,
              probeTimeoutMs: opts.config.discovery.probeTimeoutMs,
              discoveryConcurrency: opts.config.discovery.concurrency,
              readOnly,
              ...(runtimeContext?.waitUntil ? { defer: runtimeContext.waitUntil.bind(runtimeContext) } : {}),
            }),
            "register",
            [server, hint],
          ),
        );
      }
      return server;
    }),
  );

  const exchange = authFlow<Response>(function* () {
    if (!(yield* upwardStep(authCall<boolean>(isLegacyRequest, [request, undefined, SDK_BODY_BOUND])))) {
      const response = yield* upwardStep(
        authInvoke<Response>(
          createMcpHandler(
            authMethod(() =>
              authFlow<McpServer>(function* () {
                const hint = native
                  ? yield* upwardStep(authCall<NativeRequestHint>(nativeRequestHint, [request, true]))
                  : undefined;
                return yield* upwardStep(authCall<McpServer>(createServer, [hint]));
              }),
            ),
            {
              ...SDK_BODY_BOUND,
              legacy: "reject",
              maxSubscriptions: 0,
              onerror: (error) =>
                logFailure(opts.config.logger, "MCP handler error", failureRecord({}, error), "error"),
            },
          ),
          "fetch",
          [request],
        ),
      );
      if (request.headers.get("Mcp-Method") === "subscriptions/listen" && response.status === 200) {
        const body = yield* upwardStep(authInvoke<unknown>(response.clone(), "json", []));
        if (
          isJSONRPCErrorResponse(body) &&
          body.error.code === -32603 &&
          body.error.message === "Subscription limit reached"
        ) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              error: { code: -32601, message: "Method not found: subscriptions/listen" },
            }),
            { status: 404, headers: response.headers },
          );
        }
      }
      return response;
    }

    const hint = native
      ? yield* upwardStep(authCall<NativeRequestHint>(nativeRequestHint, [request, false]))
      : undefined;
    const server = yield* upwardStep(authCall<McpServer>(createServer, [hint]));
    const transport = new WebStandardStreamableHTTPServerTransport({
      ...SDK_BODY_BOUND,
      enableJsonResponse: true,
    });
    yield* upwardStep(authInvoke<void>(server, "connect", [transport]));
    return yield* upwardStep(authInvoke<Response>(transport, "handleRequest", [request]));
  });

  return Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const server of servers) void server.close().catch(() => {});
    }),
  ).pipe(
    Effect.andThen(
      authFlow<Response>(function* () {
        const response = yield* upwardStep(exchange);
        if (!response.body) return response;
        const body = yield* upwardStep(authInvoke<string>(response, "text", []));
        const text = sentSecrets.serializedAgentOutput(
          body,
          response.headers.get("Content-Type")?.includes("application/json") ?? false,
          requestIds,
        );
        const headers = new Headers(response.headers);
        headers.delete("Content-Length");
        return new Response(text, { status: response.status, statusText: response.statusText, headers });
      }),
    ),
  );
}

type McpEndpoint = { kind: "default" } | { kind: "agent"; pool: string } | { kind: "refused" };

function mcpEndpoint(path: string): McpEndpoint | null {
  if (isAgentPath(path)) {
    const pool = agentEndpointPool(path);
    return pool === undefined ? { kind: "refused" } : { kind: "agent", pool };
  }
  if (path === "/mcp") return { kind: "default" };
  if (path.startsWith("/mcp/")) return { kind: "refused" };
  return null;
}

function isMcpPath(path: string): boolean {
  return mcpEndpoint(path) !== null;
}

export function createMcpRoute(opts: ServerOptions): {
  handle(context: RouteContext): Effect.Effect<Response | null, unknown>;
  rejectOrigin(request: Request): Response | null;
} {
  const configuredOrigins = opts.config.allowedOrigins;
  const isExactOrigin = (value: unknown): value is string => {
    if (typeof value !== "string") return false;
    try {
      const url = new URL(value);
      return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
    } catch {
      return false;
    }
  };
  const origins = new Set(
    configuredOrigins === undefined
      ? opts.config.publicUrl
        ? [new URL(opts.config.publicUrl).origin]
        : []
      : configuredOrigins === "*"
        ? []
        : configuredOrigins,
  );
  const allowsOrigin = (origin: string): boolean => {
    if (configuredOrigins === "*") return true;
    if (!isExactOrigin(origin)) return false;
    if (origins.has(origin)) return true;
    if (configuredOrigins !== undefined) return false;
    const hostname = new URL(origin).hostname;
    return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
  };
  const rejectOrigin = (request: Request): Response | null => {
    if (!isMcpPath(new URL(request.url).pathname)) return null;
    const origin = request.headers.get("Origin");
    if (origin === null || allowsOrigin(origin)) return null;
    return withMcpCors(
      mcpRefusal(sentSecretsForRequest(request), 403, -33005, "MCP access is forbidden."),
      request,
      null,
    );
  };
  let lastAdmissionWarningAt = 0;
  let suppressedAdmissionWarnings = 0;
  const warnAdmissionRejected = (error: ExecutorAdmissionError): void => {
    const now = Date.now();
    if (now - lastAdmissionWarningAt < 1_000) {
      suppressedAdmissionWarnings++;
      return;
    }
    opts.config.logger.warn("[connecta] MCP request admission rejected", {
      retryAfterMs: error.retryAfterMs,
      active: opts.requestAdmission.activeCount,
      queued: opts.requestAdmission.queuedCount,
      suppressedSinceLastWarning: suppressedAdmissionWarnings,
    });
    lastAdmissionWarningAt = now;
    suppressedAdmissionWarnings = 0;
  };

  function routeMcp(context: RouteContext): Effect.Effect<Response | null, unknown> {
    const { path, request, baseUrl } = context;
    const endpoint = mcpEndpoint(path);
    if (!endpoint) return Effect.succeed(null);
    const requestScope = {};
    const sentSecrets = sentSecretsForRequest(requestScope, sentSecretsForRequest(request));
    const poolName = endpoint.kind === "agent" ? endpoint.pool : undefined;
    bindDiscoveryEndpoint(requestScope, JSON.stringify([endpoint.kind, poolName ?? null]));
    const agentEndpoint = endpoint.kind === "agent";
    const runtimeContext =
      agentEndpoint && context.runtimeContext
        ? { waitUntil: context.runtimeContext.waitUntil.bind(context.runtimeContext) }
        : context.runtimeContext;
    const origin = request.headers.get("Origin");
    const allowed = origin === null || allowsOrigin(origin);
    const cors = (response: Response): Response =>
      withMcpCors(response, request, configuredOrigins === "*" ? "*" : allowed ? origin : null);
    const notFound = (): Response => cors(mcpRefusal(sentSecrets, 404, -33004, "MCP endpoint not found."));
    const refusal = rejectOrigin(request);
    if (refusal) return Effect.succeed(refusal);
    if (endpoint.kind === "refused") return Effect.succeed(notFound());
    if (request.method === "OPTIONS") {
      return Effect.succeed(cors(new Response(null, { status: 204 })));
    }
    const localAbort = new AbortController();
    const onCallerAbort = () => localAbort.abort(request.signal.reason);
    request.signal.addEventListener("abort", onCallerAbort, { once: true });
    if (request.signal.aborted) onCallerAbort();
    const finishTiming = startTimingTrace(requestScope, opts.config.timingTraceSampleRate, opts.config.logger);
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const lifetimeExceeded = new Error("MCP request lifetime exceeded.");
    return scopedToBody(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              requestOwner(requestScope).close();
            } finally {
              finishTiming?.();
              if (!localAbort.signal.aborted) {
                localAbort.abort(request.signal.reason ?? new Error("MCP request ended."));
              }
              request.signal.removeEventListener("abort", onCallerAbort);
              if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
            }
          }),
        );
        const startedAt = Date.now();
        const arrivedAt = Math.min(context.runtimeContext?.requestArrivedAt ?? startedAt, startedAt);
        const maxDurationMs = opts.requestAdmission.maxDurationMs;
        const listenHeader = request.method === "POST" && request.headers.get("Mcp-Method") === "subscriptions/listen";
        const refuseAdmission = (error: unknown): Effect.Effect<Response, unknown> => {
          if (!(error instanceof ExecutorAdmissionError)) return Effect.fail(error);
          if (error.code === "executor_cancelled") {
            if (localAbort.signal.aborted && !request.signal.aborted) {
              return Effect.succeed(cors(mcpRefusal(sentSecrets, 504, -33003, "MCP request lifetime exceeded.")));
            }
            return Effect.fail(request.signal.reason ?? error);
          }
          if (error.code === "executor_overloaded") warnAdmissionRejected(error);
          return Effect.succeed(cors(requestAdmissionFailure(sentSecrets, error)));
        };
        const admission = listenHeader
          ? Result.succeed(undefined)
          : yield* Effect.result(admitted(opts.requestAdmission, localAbort.signal));
        if (Result.isFailure(admission)) return yield* refuseAdmission(admission.failure);
        const remainingMs = admission.success
          ? admission.success.remainingMs()
          : maxDurationMs === undefined
            ? undefined
            : maxDurationMs - (Date.now() - startedAt);
        if (remainingMs !== undefined && remainingMs <= 0) {
          admission.success?.release();
          return cors(mcpRefusal(sentSecrets, 504, -33003, "MCP request lifetime exceeded."));
        }
        if (remainingMs !== undefined) {
          deadlineTimer = setTimeout(() => {
            localAbort.abort(lifetimeExceeded);
          }, remainingMs);
        }
        const localRequest = new Request(request, {
          signal: localAbort.signal,
          ...(request.body ? { body: request.body, duplex: "half", keepalive: false } : {}),
          ...(request.body && (request as { mode?: string }).mode === "no-cors" ? { mode: "cors" as const } : {}),
        });
        if (admission.success && admission.success.waitMs > 0) {
          opts.config.logger.debug("[connecta] MCP request admitted after queue wait", {
            waitMs: admission.success.waitMs,
            active: opts.requestAdmission.activeCount,
            queued: opts.requestAdmission.queuedCount,
          });
        }
        const admit = authMethod(() =>
          agentEndpoint
            ? authCall<Awaited<ReturnType<typeof authorizeAgent>>>(authorizeAgent, [
                localRequest,
                baseUrl,
                opts.config.auth,
                opts.config.logger,
                runtimeContext?.waitUntil.bind(runtimeContext),
              ])
            : authCall<Awaited<ReturnType<typeof authorize>>>(authorize, [
                localRequest,
                baseUrl,
                opts.config.auth,
                runtimeContext,
                true,
                false,
                opts.config.logger,
              ]),
        );
        const scopeFor = (
          admitted: Extract<Awaited<ReturnType<typeof authorize>>, { ok: true }>,
        ):
          | Readonly<{
              pool?: string;
              access: ConnectorAccess;
              readOnly: boolean;
              poolOwner?: string;
              skillSources: "all" | readonly string[];
            }>
          | undefined => {
          if (poolName === undefined && admitsMaintainer(opts, admitted))
            return { access: { connectorIds: "all" }, readOnly: opts.config.readOnly, skillSources: "all" };
          const match =
            poolName === undefined ? personPool(opts, admitted.identity) : agentPool(opts, poolName, admitted.identity);
          return match
            ? {
                pool: match.name,
                access: match.pool.access,
                readOnly: presentsReadOnly(match.pool),
                skillSources: match.pool.skills ?? [],
                ...(match.pool.owner !== undefined ? { poolOwner: match.pool.owner } : {}),
              }
            : undefined;
        };
        const handled = Effect.gen(function* () {
          const authz = yield* authCall<Awaited<ReturnType<typeof authorize>>>(admit, []);
          if (!authz.ok) {
            const response = authz.response;
            if (response.status !== 401 && response.status !== 403) return cors(response);
            const headers = new Headers(response.headers);
            headers.set("Connecta-Error-Code", "host_auth_required");
            headers.set("Connecta-Recovery", "host_connection");
            headers.set(
              "Connecta-Next-Action",
              JSON.stringify({
                action: "reconnect_host",
                purpose:
                  "Reconnect the host with valid inbound credentials and endpoint grants; downstream OAuth cannot repair this connection.",
              }),
            );
            if (!response.headers.get("Content-Type")?.includes("application/json")) {
              return cors(new Response(response.body, { status: response.status, headers }));
            }
            headers.set("Content-Type", "application/json");
            headers.delete("Content-Length");
            void response.body?.cancel().catch(() => {});
            return cors(
              new Response(
                JSON.stringify(
                  redactAgentOutput(sentSecrets, {
                    error: {
                      code: "host_auth_required",
                      message:
                        "The host is not authorized to connect to this endpoint. Sign in or update the host's connecta access token and endpoint grants.",
                      retryable: false,
                      recovery: "host_connection",
                      nextAction: {
                        action: "reconnect_host",
                        purpose:
                          "Reconnect this host to Connecta with valid inbound credentials and endpoint grants. Downstream connector authorization cannot repair the host connection.",
                      },
                    },
                  }),
                ),
                { status: response.status, headers },
              ),
            );
          }
          const scope = scopeFor(authz);
          if (!scope) {
            logFailure(
              opts.config.logger,
              poolName === undefined ? "MCP default endpoint request denied" : "MCP agent endpoint request denied",
              failureRecord({
                reason:
                  poolName === undefined
                    ? "not_maintainer"
                    : opts.pools.has(poolName)
                      ? "not_pool_member"
                      : "pool_not_declared",
              }),
            );
            return notFound();
          }
          const { access, readOnly } = scope;
          if (agentEndpoint && authz.identity.agent && opts.config.agents.includes(authz.identity.agent)) {
            yield* observeAgentAdmission(
              opts.config.storage,
              authz.identity.agent,
              new Date().toISOString(),
              opts.config.discovery.probeTimeoutMs,
            );
          }
          let requestIds: ReadonlySet<string | number>;
          {
            const maxBodyBytes = opts.config.admission.requests.maxBodyBytes;
            const bound = listenHeader ? Math.min(maxBodyBytes, MAX_LISTEN_CLASSIFICATION_BYTES) : maxBodyBytes;
            const verdict = yield* Effect.promise(() =>
              inspectRequestBody(localRequest, localAbort.signal, bound, listenHeader),
            );
            if (verdict === "aborted") {
              return cors(mcpRefusal(sentSecrets, 504, -33003, "MCP request lifetime exceeded."));
            }
            if (verdict === "too_large") {
              return cors(mcpRefusal(sentSecrets, 413, -33006, "MCP request body too large."));
            }
            if (listenHeader && !verdict.listen) {
              const late = yield* Effect.result(admitted(opts.requestAdmission, localAbort.signal));
              if (Result.isFailure(late)) return yield* refuseAdmission(late.failure);
            }
            requestIds = verdict.requestIds;
          }
          const callerFor = (
            identity: typeof authz.identity,
            admittedScope: NonNullable<ReturnType<typeof scopeFor>>,
          ): ConnectorCaller => ({
            identity,
            authenticated: opts.config.auth.length > 0,
            ...(admittedScope.pool !== undefined ? { pool: admittedScope.pool } : {}),
            ...(admittedScope.poolOwner !== undefined ? { poolOwner: admittedScope.poolOwner } : {}),
          });
          let scopedRegistry: RegistryView;
          try {
            scopedRegistry = opts.registry.scoped({
              connectorIds: access.connectorIds,
              skillSources: scope.skillSources,
              viewer: authz.identity,
              ...(access.toolAccess ? { toolAccess: access.toolAccess } : {}),
              ...(access.writes ? { writes: access.writes } : {}),
              ...(authz.subjectKey ? { subjectKey: authz.subjectKey } : {}),
              ...(authz.principalKey ? { principalKey: authz.principalKey } : {}),
              endpoint: new URL(request.url).pathname,
              origin: request.headers.get("Origin"),
              currentResultAccess: authMethod(
                (
                  dependencies: readonly import("../registry.js").ProgramResultDependency[],
                  classification: "read" | "write",
                  signal?: AbortSignal,
                ) =>
                  authFlow<boolean>(function* () {
                    signal?.throwIfAborted();
                    const current = yield* upwardStep(authCall<Awaited<ReturnType<typeof authorize>>>(admit, []));
                    if (!current.ok) {
                      yield* upwardStep(authCall(() => current.response.body?.cancel().catch(() => {}), []));
                      signal?.throwIfAborted();
                      return false;
                    }
                    signal?.throwIfAborted();
                    if (current.subjectKey !== authz.subjectKey || current.principalKey !== authz.principalKey)
                      return false;
                    const currentScope = scopeFor(current);
                    if (!currentScope || currentScope.pool !== scope.pool) return false;
                    const { access: currentAccess, readOnly: currentReadOnly } = currentScope;
                    const view = opts.registry.scoped({
                      ...currentAccess,
                      skillSources: currentScope.skillSources,
                      ...(current.subjectKey ? { subjectKey: current.subjectKey } : {}),
                      ...(current.principalKey ? { principalKey: current.principalKey } : {}),
                      caller: callerFor(current.identity, currentScope),
                      viewer: current.identity,
                    });
                    if (classification === "write" && currentReadOnly) return false;
                    const requestScope = {};
                    const catalogs = new Map<string, { connector: Connector; tools: ToolDef[] }>();
                    try {
                      for (const dependency of dependencies) {
                        signal?.throwIfAborted();
                        if (dependency.classification === "write" && currentReadOnly) return false;
                        if (dependency.tool === undefined) {
                          if (
                            !(dependency.access === "skill-source"
                              ? view.listSkillSources().some((source) => source.id === dependency.connector)
                              : dependency.access === "catalog"
                                ? view.getConnector(dependency.connector)
                                : view.getResourceConnector(dependency.connector))
                          )
                            return false;
                          continue;
                        }
                        const resolved = view.resolveAddress(`${dependency.connector}.${dependency.tool}`);
                        if (!resolved) return false;
                        let catalog = catalogs.get(resolved.connector.id);
                        if (!catalog) {
                          catalog = { connector: resolved.connector, tools: [] };
                          catalogs.set(resolved.connector.id, catalog);
                          catalog.tools = yield* upwardStep(
                            registryProgram(
                              view,
                              "getTools",
                              resolved.connector.id,
                              baseUrl,
                              requestScope,
                              signal ? { signal } : {},
                            ),
                          );
                        }
                        signal?.throwIfAborted();
                        const tool = catalog.tools.find((tool) => tool.name === resolved.toolName);
                        if (
                          !(
                            tool &&
                            (dependency.access === "catalog" ||
                              (dependency.classification === "read" && tool.classification === "read") ||
                              (!currentReadOnly && !view.refusesWrite(resolved.connector, tool.name)))
                          )
                        )
                          return false;
                      }
                      return true;
                    } finally {
                      for (const [id, { connector }] of catalogs) {
                        yield* upwardStep(
                          closeScope(
                            connector,
                            view.contextFor(id, baseUrl, requestScope),
                            runtimeContext?.waitUntil?.bind(runtimeContext),
                          ),
                        );
                      }
                    }
                  }),
              ),
              caller: callerFor(authz.identity, scope),
            });
          } catch {
            return cors(mcpRefusal(sentSecrets, 403, -33005, "MCP access is forbidden."));
          }
          if (new URL(request.url).searchParams.has("toolkit")) {
            return cors(toolkitRetired(opts.config.logger, sentSecrets));
          }
          return cors(
            yield* serveMcp(
              localRequest,
              requestIds,
              localAbort.signal,
              arrivedAt,
              requestScope,
              opts,
              baseUrl,
              authz.actor,
              scopedRegistry,
              (id) => {
                const connector = scopedRegistry.getConnector(id);
                return Boolean(connector && mayManageConnector(opts, authz, connector));
              },
              authz.principalKey,
              runtimeContext,
              readOnly,
              scope.pool,
              authz.identity.principal
                ? {
                    kind: authz.actor.kind,
                    id: authz.identity.principal.id,
                    namespace: authz.identity.principal.namespace,
                  }
                : undefined,
            ),
          );
        });
        if (remainingMs === undefined) return yield* handled;
        const outcome = yield* Effect.exit(handled.pipe(Effect.timeoutOption(Duration.millis(remainingMs))));
        const timedOut = Exit.isSuccess(outcome) && Option.isNone(outcome.value);
        if (!timedOut && localAbort.signal.reason !== lifetimeExceeded) return Option.getOrThrow(yield* outcome);
        if (Exit.isSuccess(outcome) && Option.isSome(outcome.value)) {
          void outcome.value.value.body?.cancel().catch(() => {});
        }
        return cors(mcpRefusal(sentSecrets, 504, -33003, "MCP request lifetime exceeded."));
      }).pipe(Effect.provideService(RequestScope, requestOwner(requestScope))),
      localAbort.signal,
    );
  }
  return { handle: routeMcp, rejectOrigin };
}
