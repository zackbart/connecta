import { Effect } from "effect";
import { authenticationSnapshot } from "./auth-admission.js";
import { aggregateCallAdmissionSnapshots } from "./call-admission.js";
import { isAdmittingExecutor } from "./executor-admission.js";
import { createMcpRoute } from "./routes/mcp.js";
import { routeDownload } from "./routes/download.js";
import { createRouteDispatcher } from "./routes/dispatch.js";
import { runEdge } from "./runtime/run.js";
import {
  authMetadata,
  withSecurityHeaders,
  type RouteContext,
  type RuntimeExecutionContext,
  type ServerOptions,
} from "./routes/shared.js";

export type { ServerOptions } from "./routes/shared.js";

/**
 * Build the Web-standard fetch handler.
 *
 * Route ordering is the contract: private mutation routes precede wildcard
 * OPTIONS, and the security wrapper is applied to every response, including 404s.
 *
 * Each request is one fiber tied to `request.signal`: when its caller leaves,
 * the request stops waiting on whatever it was waiting on, and what it holds
 * is released (routes/mcp.ts). It runs on no Connecta runtime, because
 * `/health` and a closed deployment's 503 must keep answering after
 * `close()` has disposed that runtime.
 */
export function createFetchHandler(
  opts: ServerOptions,
): (request: Request, runtimeContext?: RuntimeExecutionContext) => Promise<Response> {
  const { registry } = opts;
  const { auth, publicUrl } = opts.config;
  const routeMcp = createMcpRoute(opts);

  const metadata = (request: Request, baseUrl: string): Effect.Effect<Response | null> =>
    Effect.promise(async () => (await authMetadata(request, baseUrl, auth))?.response ?? null);

  const health = async (): Promise<Response> => {
    const codeAdmission = isAdmittingExecutor(opts.executor) ? opts.executor.admissionSnapshot?.() : undefined;
    const unrestricted = (id: string) => registry.connectorMembers(id) === undefined;
    return Response.json({
      status: "ok",
      connectors: registry.listConnectors().filter((connector) => unrestricted(connector.id)).length,
      server: opts.config.serverInfo,
      ...(opts.executorName !== undefined ? { executor: { name: opts.executorName } } : {}),
      admission: {
        policy: "global-fifo",
        requests: opts.requestAdmission.snapshot(),
        authentication: authenticationSnapshot(),
        code: codeAdmission ?? { managedByExecutor: true },
        downstreamCalls: {
          policy: "connector-partitioned-per-runtime",
          aggregate: aggregateCallAdmissionSnapshots(
            Object.entries(registry.callAdmissionSnapshot()).flatMap(([id, snapshot]) =>
              unrestricted(id) ? [snapshot] : [],
            ),
          ),
        },
        reservedRoutes: [
          "/health",
          ...(opts.config.ui?.reservedPaths ?? []),
          ...(opts.config.ui && opts.config.activity?.store.list ? ["/activity"] : []),
          ...(opts.config.ui && opts.config.accessTokens ? ["/tokens"] : []),
        ],
      },
      ...(opts.config.deploymentInfo ? { deployment: opts.config.deploymentInfo } : {}),
    });
  };

  const route = createRouteDispatcher(
    routeMcp.handle,
    metadata,
    health,
    registry.resultDownloads ? routeDownload : undefined,
  );

  const serve = (
    request: Request,
    runtimeContext: RuntimeExecutionContext | undefined,
  ): Effect.Effect<Response, unknown> =>
    Effect.suspend(() => {
      const url = new URL(request.url);
      const baseUrl = publicUrl ?? url.origin;
      const path = url.pathname;
      const defer = runtimeContext ? runtimeContext.waitUntil.bind(runtimeContext) : undefined;

      const originRefusal = routeMcp.rejectOrigin(request);
      if (originRefusal) {
        return Effect.succeed(withSecurityHeaders(originRefusal, url));
      }

      if (publicUrl && path !== "/health" && new URL(publicUrl).protocol === "https:" && url.protocol === "http:") {
        const target = new URL(publicUrl);
        target.pathname = path === "/ui" ? "/" : url.pathname;
        target.search = url.search;
        target.hash = "";
        return Effect.succeed(
          withSecurityHeaders(
            new Response(null, {
              status: 308,
              headers: { Location: target.toString() },
            }),
            url,
          ),
        );
      }

      const context: RouteContext = {
        request,
        url,
        path,
        baseUrl,
        opts,
        defer,
        runtimeContext,
      };
      return Effect.map(route(context), (response) => withSecurityHeaders(response, url));
    });

  return function fetch(request: Request, runtimeContext?: RuntimeExecutionContext): Promise<Response> {
    return runEdge(serve(request, runtimeContext), { signal: request.signal });
  };
}
