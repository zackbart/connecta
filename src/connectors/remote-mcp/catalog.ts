import { authCatch, authFlow, authCall, authInvoke, authMethod } from "../../auth/native.js";
import { Client, SdkHttpError, specTypeSchemas, UnauthorizedError } from "@modelcontextprotocol/client";
import type {
  CacheableRequestOptions,
  ListResourcesResult,
  ListResourceTemplatesResult,
  ListToolsResult,
  RequestOptions,
  StandardSchemaV1,
  Tool,
} from "@modelcontextprotocol/client";
import { Effect } from "effect";
import { redactCatalog, sentSecretsForRequest, reuseCleanScans } from "../../sent-secrets.js";
import { MAX_CATALOG_TOOLS, MAX_SERIALIZED_CATALOG_BYTES } from "../../catalog-limits.js";
import {
  catalogClientOptions,
  catalogItems,
  observeCompletedCatalogRefresh,
  type CatalogMethod,
  type CompletedCatalogRefresh,
  type CatalogResult,
  observeCatalogFetch,
  observeCatalogExpiry,
  type CatalogPeekEntry,
} from "../../catalog-cache.js";
import { listsCatalogLive } from "../../catalog-policy.js";
import { carryRankedPeek } from "../../stored-search.js";
import { ConnectorCallError, isAccessRefusal, msg } from "../../errors.js";
import { carryFailureFacts, failureRecord, logFailure } from "../../operator-record.js";
import { isImmutable } from "../../immutable-data.js";
import { assertDownstreamOutputSafe } from "../../downstream-input-context.js";
import type { ConnectorCatalogPeek, ConnectorContext, ToolDef } from "../../types.js";
import type { RemoteMcpRuntime, RemoteMcpShared } from "./runtime.js";
import type { Preread } from "./connection.js";
import { hasSdkPayload, ownAbortReason, requiresAuthorization } from "./errors.js";

/** SDK aggregation cap; intake also refuses loops and non-progress (INV-8). */
export const MAX_TOOL_PAGES = 10_000;

const CompatibleListToolsResultSchema: StandardSchemaV1<unknown, ListToolsResult> = {
  "~standard": {
    version: 1,
    vendor: "connecta",
    validate(value) {
      const normalized =
        typeof value === "object" && value !== null && "nextCursor" in value && value.nextCursor === null
          ? (() => {
              const copy = { ...value };
              delete copy.nextCursor;
              return copy;
            })()
          : value;
      return specTypeSchemas.ListToolsResult["~standard"].validate(normalized);
    },
  },
};

function isCursorShapeError(err: unknown): boolean {
  // Upstream: https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/packages/core-internal/src/shared/protocol.ts#L1570-L1574 a result that fails its schema rejects with an SdkError whose message is `Invalid result for <method>: <validator error>`
  // Upstream: https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/packages/core-internal/src/util/standardSchema.ts#L276-L291 the validator error names each issue as `path: message`
  return msg(err).startsWith("Invalid result for tools/list: nextCursor:");
}

/** One connector's catalog intake and listTools operation. */
export function remoteMcpCatalog(
  rt: RemoteMcpRuntime,
): Pick<
  RemoteMcpShared,
  "installCatalogIntake" | "listingContexts" | "liveListings" | "listToolsOperation" | "peekCatalogOperation"
> {
  const { id } = rt;
  const liveListings = new WeakSet<ConnectorContext>();

  const listingContexts = new WeakMap<RequestOptions, ConnectorContext>();
  const installCatalogIntake = (
    client: Client,
    ctx: ConnectorContext,
    cache: Awaited<ReturnType<typeof catalogClientOptions>>,
  ): void => {
    let toolPages = 0;
    const listingContext = (options?: RequestOptions) => {
      const { signal: _signal, timeoutMs: _timeout, ...base } = ctx;
      return (
        (options && listingContexts.get(options)) ?? {
          ...base,
          requestScope: ctx.requestScope ?? ctx,
          ...(options?.signal ? { signal: options.signal } : {}),
          ...(options?.timeout ? { timeoutMs: options.timeout } : {}),
        }
      );
    };
    const listTools = client.listTools.bind(client);
    client.listTools = authMethod(
      (
        params:
          | {
              _meta?:
                | {
                    [x: string]: unknown;
                    progressToken?: string | number | undefined;
                    "io.modelcontextprotocol/related-task"?:
                      | {
                          taskId: string;
                        }
                      | undefined;
                  }
                | undefined;
              cursor?: string | undefined;
            }
          | undefined,
        options: CacheableRequestOptions | undefined,
      ) =>
        authInvoke(cache, "withListing", [
          listingContext(options),
          authMethod(() =>
            authFlow<ListToolsResult>(function* () {
              const before = toolPages;
              if (options?.cacheMode === "refresh") (yield authInvoke(cache, "captureFence", [])) as void;
              else if (
                options?.cacheMode !== "bypass" &&
                params?.cursor === undefined &&
                client.getServerCapabilities()?.tools
              ) {
                const fresh = (yield authCatch(authInvoke(cache, "freshTools", []), () => undefined)) as
                  | ListToolsResult
                  | undefined;
                if (fresh) return fresh;
              }
              let result: ListToolsResult;
              try {
                result = (yield authCall(listTools, [params, options])) as ListToolsResult;
              } catch (error) {
                const bounded = rt.atMcpBoundary(cache.currentContext(), error, "tools/list", client.transport, [
                  cache.currentContext().signal,
                ]);
                if (requiresAuthorization(bounded) || isAccessRefusal(bounded))
                  (yield authInvoke(cache, "fenceListing", [])) as void;
                const transient =
                  (error instanceof SdkHttpError && [502, 503, 504].includes(error.status)) ||
                  (bounded instanceof ConnectorCallError && bounded.code === "unavailable");
                const fallback =
                  transient && toolPages === before
                    ? ((yield authInvoke(cache, "fallbackTools", [])) as ListToolsResult | undefined)
                    : undefined;
                if (!fallback) throw error;
                return fallback;
              }
              if (toolPages !== before && params?.cursor === undefined) {
                const refresh = (yield authInvoke(cache, "completeCatalogRefresh", [result])) as
                  | CompletedCatalogRefresh
                  | undefined;
                if (refresh) {
                  try {
                    (yield authCall(observeCompletedCatalogRefresh, [cache.currentContext(), refresh])) as void;
                  } catch (error) {
                    logFailure(
                      cache.currentContext().logger,
                      "catalog refresh observation failed",
                      failureRecord({ connector: id }, error),
                    );
                  }
                }
              }
              return result;
            }),
          ),
        ]) as Effect.Effect<ListToolsResult, unknown>,
    );
    const listResources = client.listResources.bind(client);
    client.listResources = authMethod(
      (
        params:
          | {
              _meta?:
                | {
                    [x: string]: unknown;
                    progressToken?: string | number | undefined;
                    "io.modelcontextprotocol/related-task"?:
                      | {
                          taskId: string;
                        }
                      | undefined;
                  }
                | undefined;
              cursor?: string | undefined;
            }
          | undefined,
        options: CacheableRequestOptions | undefined,
      ) =>
        authInvoke(cache, "withListing", [
          listingContext(options),
          authMethod(() => authCall(listResources, [params, options]) as Effect.Effect<ListResourcesResult, unknown>),
        ]) as Effect.Effect<ListResourcesResult, unknown>,
    );
    const listResourceTemplates = client.listResourceTemplates.bind(client);
    client.listResourceTemplates = authMethod(
      (
        params:
          | {
              _meta?:
                | {
                    [x: string]: unknown;
                    progressToken?: string | number | undefined;
                    "io.modelcontextprotocol/related-task"?:
                      | {
                          taskId: string;
                        }
                      | undefined;
                  }
                | undefined;
              cursor?: string | undefined;
            }
          | undefined,
        options: CacheableRequestOptions | undefined,
      ) =>
        authInvoke(cache, "withListing", [
          listingContext(options),
          authMethod(
            () =>
              authCall(listResourceTemplates, [params, options]) as Effect.Effect<ListResourceTemplatesResult, unknown>,
          ),
        ]) as Effect.Effect<ListResourceTemplatesResult, unknown>,
    );
    const request = client.request.bind(client);
    const walks = new WeakMap<
      object,
      {
        names: Set<string>;
        cursors: Set<string>;
        barren: number;
        bytes: number;
        first?: CatalogResult & { ttlMs: number; cacheScope: "public" | "private" };
      }
    >();
    client.request = authMethod((...args: unknown[]) =>
      authFlow<any>(function* () {
        const message = args[0] as {
          method: string;
          params?: {
            cursor?: string;
          };
        };
        if (
          message.method !== "tools/list" &&
          message.method !== "resources/list" &&
          message.method !== "resources/templates/list"
        )
          return yield authCall(request, args, client);
        const method: CatalogMethod = message.method;
        const ctx = cache.currentContext();
        const options = (args.length === 3 ? args[2] : args[1]) as RequestOptions | undefined;
        if (rt.isClosed(rt.entryFor(ctx))) throw rt.scopeEndedError();
        if (options?.signal?.aborted) throw options.signal.reason;
        const key = options ?? message;
        let walk = walks.get(key);
        if (message.params?.cursor === undefined || !walk) {
          walk = { names: new Set(), cursors: new Set(), barren: 0, bytes: 0 };
          walks.set(key, walk);
        }
        let page: CatalogResult;
        try {
          page = (yield authCall(request, [
            message as Parameters<Client["request"]>[0],
            method === "tools/list"
              ? CompatibleListToolsResultSchema
              : method === "resources/list"
                ? specTypeSchemas.ListResourcesResult
                : specTypeSchemas.ListResourceTemplatesResult,
            options,
          ])) as ListToolsResult | ListResourcesResult | ListResourceTemplatesResult;
        } catch (error) {
          if (isCursorShapeError(error))
            throw new ConnectorCallError(
              "connector_call_failed",
              "Downstream catalog nextCursor must be a string, null, or absent.",
              { retryable: false },
            );
          throw error;
        }
        assertDownstreamOutputSafe(ctx.requestScope ?? ctx, page);
        const clean = cache.intake(ctx, method, page);
        if (method === "tools/list") toolPages++;
        if (message.params?.cursor === undefined) observeCatalogFetch(ctx, Date.now(), method);
        const tools = catalogItems(method, clean).filter(
          (
            item:
              | Tool
              | ListResourcesResult["resources"][number]
              | {
                  uriTemplate: string;
                  name: string;
                  description?: string | undefined;
                  mimeType?: string | undefined;
                  annotations?:
                    | {
                        audience?: ("user" | "assistant")[] | undefined;
                        priority?: number | undefined;
                        lastModified?: string | undefined;
                      }
                    | undefined;
                  _meta?:
                    | {
                        [x: string]: unknown;
                      }
                    | undefined;
                  icons?:
                    | {
                        src: string;
                        mimeType?: string | undefined;
                        sizes?: string[] | undefined;
                        theme?: "light" | "dark" | undefined;
                      }[]
                    | undefined;
                  title?: string | undefined;
                },
          ) => {
            const name =
              method === "tools/list"
                ? item.name
                : method === "resources/list"
                  ? (
                      item as {
                        uri: string;
                      }
                    ).uri
                  : (
                      item as {
                        uriTemplate: string;
                      }
                    ).uriTemplate;
            if (walk.names.has(name)) return false;
            walk.names.add(name);
            return true;
          },
        );
        walk.bytes += new TextEncoder().encode(JSON.stringify(tools)).byteLength;
        if (walk.names.size > MAX_CATALOG_TOOLS || walk.bytes > MAX_SERIALIZED_CATALOG_BYTES) {
          throw new ConnectorCallError(
            "connector_call_failed",
            "Downstream catalog exceeds the complete-catalog ceiling.",
            { retryable: false },
          );
        }
        if (clean.nextCursor !== undefined) {
          // Upstream: https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/packages/client/src/client/client.ts#L1791 a page repeating the previous page's cursor and items ends the listing as complete
          if (walk.cursors.has(clean.nextCursor))
            throw new ConnectorCallError("connector_call_failed", "Downstream catalog pagination chain loops.", {
              retryable: false,
            });
          if (tools.length === 0 && ++walk.barren > 1)
            throw new ConnectorCallError("connector_call_failed", "Downstream catalog pagination is not advancing.", {
              retryable: false,
            });
          if (tools.length > 0) walk.barren = 0;
          walk.cursors.add(clean.nextCursor);
        }
        const field =
          method === "tools/list" ? "tools" : method === "resources/list" ? "resources" : "resourceTemplates";
        const result = { ...clean, [field]: tools };
        if (!walk.first) walk.first = result;
        else {
          walk.first.ttlMs = Math.min(walk.first.ttlMs, clean.ttlMs);
          if (clean.cacheScope !== "public") walk.first.cacheScope = "private";
        }
        observeCatalogExpiry(ctx, method, walk.first.ttlMs);
        return result;
      }),
    ) as Client["request"];
  };

  const listToolsOperation = authMethod((ctx: ConnectorContext) =>
    authFlow<ToolDef[]>(function* () {
      const state = rt.stateFor(ctx);
      const live = liveListings.has(ctx) || listsCatalogLive(ctx);
      const cached =
        state.client || state.connecting || state.authRequired || live
          ? {}
          : ((yield authCall(rt.cachedCatalog, [ctx])) as Preread & { tools?: Tool[] });
      let clean: ListToolsResult["tools"];
      if (cached.tools) clean = redactCatalog(ctx, cached.tools, "freeze");
      else {
        const client = (yield authCall(rt.ensureConnected, [ctx, state, cached])) as Client;
        const options: CacheableRequestOptions = {
          ...rt.requestOptions(ctx),
          ...(live ? { cacheMode: "bypass" as const } : {}),
        };
        listingContexts.set(options, ctx);
        try {
          const result = (yield authInvoke(client, "listTools", [undefined, options])) as ListToolsResult;
          clean = redactCatalog(ctx, result.tools, "freeze");
        } catch (err) {
          if (ownAbortReason(err, [ctx.signal]) && !hasSdkPayload(err)) throw err;
          const bounded = rt.atMcpBoundary(ctx, err, "tools/list", client.transport, [ctx.signal]);
          if (requiresAuthorization(bounded)) {
            if (state.client === client) state.authRequired = true;
            if (bounded instanceof UnauthorizedError) throw carryFailureFacts(bounded, rt.authRequiredError(ctx));
          }
          throw bounded;
        } finally {
          listingContexts.delete(options);
        }
      }
      if (!rt.isClosed(state)) state.toolDefinitions = new Map(clean.map((tool: Tool) => [tool.name, tool]));
      yield authInvoke(sentSecretsForRequest(ctx.requestScope ?? ctx), "identify", []);
      return cached.tools ? storedDefinitions(clean) : toolDefinitions(clean);
    }),
  );
  const peekCatalogOperation = authMethod((ctx: ConnectorContext) =>
    authFlow<ConnectorCatalogPeek | undefined>(function* () {
      const entry = (yield authCall(rt.peekCatalog, [ctx])) as CatalogPeekEntry | undefined;
      if (!entry) return undefined;
      if (entry.search) return carryRankedPeek({ ...entry, tools: entry.search });
      yield authInvoke(sentSecretsForRequest(ctx.requestScope ?? ctx), "identify", []);
      return peekOf(storedDefinitions(redactCatalog(ctx, entry.result.tools, "freeze")), entry);
    }),
  );
  return { installCatalogIntake, listingContexts, liveListings, listToolsOperation, peekCatalogOperation };
}

const peeksOfFrozenCatalog = new WeakMap<readonly ToolDef[], ConnectorCatalogPeek>();

function peekOf(tools: ToolDef[], { fetchedAt, expiresAt }: CatalogPeekEntry): ConnectorCatalogPeek {
  const shared = peeksOfFrozenCatalog.get(tools);
  if (shared && shared.fetchedAt === fetchedAt && shared.expiresAt === expiresAt) return shared;
  const peek = { tools, fetchedAt, expiresAt };
  if (!Object.isFrozen(tools)) return peek;
  reuseCleanScans(Object.freeze(peek));
  peeksOfFrozenCatalog.set(tools, peek);
  return peek;
}

const definitionsOfFrozenCatalog = new WeakMap<readonly Tool[], ToolDef[]>();

function storedDefinitions(tools: Tool[]): ToolDef[] {
  if (!isImmutable(tools) || !tools.every(isDefinition)) return toolDefinitions(tools);
  reuseCleanScans(tools);
  return tools as unknown as ToolDef[];
}

function toolDefinitions(tools: readonly Tool[]): ToolDef[] {
  const shared = definitionsOfFrozenCatalog.get(tools);
  if (shared) return shared;
  const definitions = definitionsOf(tools);
  const fixed =
    Object.isFrozen(tools) &&
    tools.every(
      (tool) =>
        Object.isFrozen(tool) &&
        (!tool.icons || (Object.isFrozen(tool.icons) && tool.icons.every((icon) => Object.isFrozen(icon)))),
    );
  if (!fixed) return definitions;
  for (const definition of definitions) {
    if (definition.icons) Object.freeze(definition.icons);
    Object.freeze(definition);
  }
  reuseCleanScans(Object.freeze(definitions));
  definitionsOfFrozenCatalog.set(tools, definitions);
  return definitions;
}

const DEFINITION_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "title",
  "icons",
  "execution",
  "description",
  "inputSchema",
  "outputSchema",
  "annotations",
]);

function isDefinition(tool: Tool): boolean {
  return (
    Object.entries(tool).every(([field, value]) => value !== undefined && DEFINITION_FIELDS.has(field)) &&
    !tool.icons?.some((icon) => /^data:/i.test(icon.src))
  );
}

function definitionsOf(tools: readonly Tool[]): ToolDef[] {
  return tools.map((t: Tool) => ({
    name: t.name,
    ...(t.title !== undefined ? { title: t.title } : {}),
    ...(t.icons !== undefined
      ? {
          icons: t.icons.filter((icon) => !/^data:/i.test(icon.src)) as NonNullable<ToolDef["icons"]>,
        }
      : {}),
    ...(t.execution !== undefined ? { execution: t.execution as NonNullable<ToolDef["execution"]> } : {}),
    ...(t.description !== undefined ? { description: t.description } : {}),
    ...(t.inputSchema !== undefined
      ? {
          inputSchema: t.inputSchema as NonNullable<ToolDef["inputSchema"]>,
        }
      : {}),
    ...(t.outputSchema !== undefined
      ? {
          outputSchema: t.outputSchema as NonNullable<ToolDef["outputSchema"]>,
        }
      : {}),
    ...(t.annotations !== undefined
      ? {
          annotations: t.annotations as NonNullable<ToolDef["annotations"]>,
        }
      : {}),
  }));
}
