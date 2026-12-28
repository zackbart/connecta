import { traceFor } from "./timing-trace.js";
import { markCatalogGeneration } from "./catalog-freshness.js";
import { detach, runEdge } from "./runtime/run.js";
import { Deferred, Effect } from "effect";
import {
  authFlow,
  authCall,
  authInvoke,
  authValue,
  authMethod,
  authProgram,
  registerAuth,
  authStorage,
  authStorageMany,
  authMap,
  authAwait,
  readsKeysAtomically,
} from "./auth/native.js";
import type {
  CacheKey,
  CacheEntry,
  StandardSchemaV1,
  ClientOptions,
  ListToolsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  ResponseCacheStore,
} from "@modelcontextprotocol/client";
import { MAX_CACHE_TTL_MS, specTypeSchemas } from "@modelcontextprotocol/client";
import { advanceCatalogRevision, catalogRevision } from "./catalog-revision.js";
import { callerOf } from "./connector-caller.js";
import { CONFIG_DEFAULTS } from "./config-defaults.js";
import { Context } from "effect";
import { ownerReads, RequestScope } from "./runtime/request-scope.js";
import type { RequestReads } from "./runtime/request-reads.js";
import { serviceFor, setViewService, viewServices } from "./runtime/call.js";
import { ConnectorCallError } from "./errors.js";
import { deepFreeze, isImmutable } from "./immutable-data.js";
import { assertListedHeaderDeclarations } from "./header-declarations.js";
import { carryRankedPeek, queueStoredSearch, readStoredSearch, wantStoredSearches } from "./stored-search.js";
import { fingerprintSerializedCatalog } from "./catalog-fingerprint.js";
import {
  CATALOG_CHUNKS_PER_READ as CHUNKS_PER_READ,
  MAX_CATALOG_CHUNK_BYTES,
  MAX_CATALOG_TOOLS,
  MAX_SERIALIZED_CATALOG_BYTES,
} from "./catalog-limits.js";
import { assertToolsKept, redactCatalog, sentSecretsForRequest } from "./sent-secrets.js";
import { failureRecord, logFailure } from "./operator-record.js";
import { secretDigest } from "./storage-digest.js";
import { responseCacheKeys } from "./storage/keys.js";
import { CatalogPolicy, readsSearchRecord, type CatalogCacheSettings } from "./catalog-policy.js";
import type { ConnectorCatalogPeek, ConnectorContext, ConnectorCredentialValues, KVStorage, ToolDef } from "./types.js";

export interface CompletedCatalogRefresh {
  connectorId: string;
  previousDigest?: string;
  digest: string;
  previous?: readonly CatalogToolFingerprint[];
  next: readonly CatalogToolFingerprint[];
  private: boolean;
}
export interface CatalogToolFingerprint {
  name: string;
  fact: string;
}
interface RefreshBaseline {
  digest: string;
  tools: CatalogToolFingerprint[];
}
interface RefreshManifest {
  digest: string;
  revision: string;
  chunkCount: number;
  fingerprint: string;
  writtenAt?: number;
}
const BASELINE_REWRITE_AGE_MS = 60 * 60 * 1000;
const refreshHash = (v: unknown) => typeof v === "string" && /^sha256:[0-9]+:[0-9a-f]{64}$/.test(v);
function refreshManifest(raw: string | null): RefreshManifest | undefined {
  if (!raw) return;
  try {
    const value = JSON.parse(raw) as RefreshManifest;
    if (
      refreshHash(value.digest) &&
      refreshHash(value.fingerprint) &&
      /^[0-9a-f-]{36}$/.test(value.revision) &&
      Number.isInteger(value.chunkCount) &&
      value.chunkCount >= 1 &&
      value.chunkCount <= Math.ceil(MAX_SERIALIZED_CATALOG_BYTES / MAX_CATALOG_CHUNK_BYTES)
    )
      return value;
  } catch {}
}
/** Publish one accepted catalog refresh, with its partitioned drift baseline. */
export function observeCompletedCatalogRefresh(ctx: ConnectorContext, refresh: CompletedCatalogRefresh): Promise<void> {
  return runEdge(authProgram<void>(observeCompletedCatalogRefreshNative, [ctx, refresh]));
}
const observeCompletedCatalogRefreshNative = /* @__PURE__ */ registerAuth(
  observeCompletedCatalogRefresh,
  (ctx: ConnectorContext, refresh: CompletedCatalogRefresh) =>
    authFlow<void>(function* () {
      (yield authValue(() => serviceFor(ctx, CatalogPolicy)?.onCompletedCatalogRefresh?.(refresh, ctx))) as
        | void
        | undefined;
    }),
);
function catalogFingerprints(
  tools: readonly {
    name: string;
  }[],
): Promise<CatalogToolFingerprint[]> {
  return runEdge(authProgram<CatalogToolFingerprint[]>(catalogFingerprintsNative, [tools]));
}
const catalogFingerprintsNative = /* @__PURE__ */ registerAuth(
  catalogFingerprints,
  (
    tools: readonly {
      name: string;
    }[],
  ) =>
    authFlow<CatalogToolFingerprint[]>(function* () {
      const facts: CatalogToolFingerprint[] = [];
      for (let offset = 0; offset < tools.length; offset += 128) {
        facts.push(
          ...((yield authMap(
            tools.slice(offset, offset + 128),
            (value) =>
              authCall(
                authMethod((tool: { name: string }) =>
                  authFlow<{
                    name: string;
                    fact: string;
                  }>(function* () {
                    return {
                      name: (
                        (yield authCall(fingerprintSerializedCatalog, [tool.name])) as {
                          fingerprint: string;
                          byteLength: number;
                        }
                      ).fingerprint,
                      fact: (
                        (yield authCall(fingerprintSerializedCatalog, [JSON.stringify(tool)])) as {
                          fingerprint: string;
                          byteLength: number;
                        }
                      ).fingerprint,
                    };
                  }),
                ),
                [value],
              ),
            false,
          )) as {
            name: string;
            fact: string;
          }[]),
        );
      }
      return facts;
    }),
);
function refreshBaseline(
  storage: KVStorage,
  key: string,
  raw: string | null,
  io: CacheOperation["io"],
): Promise<RefreshBaseline | undefined> {
  return runEdge(authProgram<RefreshBaseline | undefined>(refreshBaselineNative, [storage, key, raw, io]));
}
const refreshBaselineNative = /* @__PURE__ */ registerAuth(
  refreshBaseline,
  (storage: KVStorage, key: string, raw: string | null, io: CacheOperation["io"]) =>
    authFlow<RefreshBaseline | undefined>(function* () {
      const value = refreshManifest(raw);
      if (!value) return;
      try {
        const chunks: string[] = [];
        for (let index = 0; index < value.chunkCount; index++) {
          const chunk = (yield authCall(io, [
            authMethod(
              () =>
                authStorage(storage, "get", [responseCacheKeys.chunk(key, value.revision, index)]) as Effect.Effect<
                  string | null,
                  unknown
                >,
            ),
          ])) as string | null;
          if (chunk === null || new TextEncoder().encode(chunk).byteLength > MAX_CATALOG_CHUNK_BYTES) return;
          chunks.push(chunk);
        }
        const serialized = chunks.join("");
        if (
          (
            (yield authCall(fingerprintSerializedCatalog, [serialized])) as {
              fingerprint: string;
              byteLength: number;
            }
          ).fingerprint !== value.fingerprint
        )
          return;
        const tools = JSON.parse(serialized) as CatalogToolFingerprint[];
        if (
          Array.isArray(tools) &&
          tools.length <= MAX_CATALOG_TOOLS &&
          tools.every((tool: CatalogToolFingerprint) => tool && refreshHash(tool.name) && refreshHash(tool.fact))
        )
          return { digest: value.digest, tools };
      } catch {}
    }),
);
function acceptCatalogRefresh(
  storage: KVStorage,
  key: string,
  connectorId: string,
  digest: string,
  tools: readonly {
    name: string;
  }[],
  privateCatalog: boolean,
  current: () => Promise<boolean>,
  io: CacheOperation["io"],
): Promise<CompletedCatalogRefresh | undefined> {
  return runEdge(
    authProgram<CompletedCatalogRefresh | undefined>(acceptCatalogRefreshNative, [
      storage,
      key,
      connectorId,
      digest,
      tools,
      privateCatalog,
      current,
      io,
    ]),
  );
}
const acceptCatalogRefreshNative = /* @__PURE__ */ registerAuth(
  acceptCatalogRefresh,
  (
    storage: KVStorage,
    key: string,
    connectorId: string,
    digest: string,
    tools: readonly {
      name: string;
    }[],
    privateCatalog: boolean,
    current: () => Promise<boolean>,
    io: CacheOperation["io"],
  ) =>
    authFlow<CompletedCatalogRefresh | undefined>(function* () {
      const stored = (yield authCall(io, [
        authMethod(() => authStorage(storage, "get", [key]) as Effect.Effect<string | null, unknown>),
      ])) as string | null;
      const baseline = refreshManifest(stored);
      if (
        baseline?.digest === digest &&
        baseline.writtenAt !== undefined &&
        Date.now() - baseline.writtenAt < BASELINE_REWRITE_AGE_MS
      )
        return;
      const next = (yield authCall(catalogFingerprints, [tools])) as CatalogToolFingerprint[];
      const serialized = JSON.stringify(next);
      const revision = crypto.randomUUID();
      const fingerprint = (
        (yield authCall(fingerprintSerializedCatalog, [serialized])) as {
          fingerprint: string;
          byteLength: number;
        }
      ).fingerprint;
      const chunkCount = Math.ceil(serialized.length / MAX_CATALOG_CHUNK_BYTES);
      for (let index = 0; index < chunkCount; index++) {
        if (!((yield authCall(current, [])) as boolean)) return;
        const chunk = serialized.slice(index * MAX_CATALOG_CHUNK_BYTES, (index + 1) * MAX_CATALOG_CHUNK_BYTES);
        (yield authCall(io, [
          authMethod(
            () =>
              authStorage(storage, "set", [
                responseCacheKeys.chunk(key, revision, index),
                chunk,
                { ttlSeconds: GENERATION_TTL_SECONDS + 300 },
              ]) as Effect.Effect<void, unknown>,
          ),
        ])) as void;
      }
      const manifest: RefreshManifest = { digest, revision, chunkCount, fingerprint, writtenAt: Date.now() };
      for (let attempt = 0; attempt < 16; attempt++) {
        if (!((yield authCall(current, [])) as boolean)) return;
        const raw =
          attempt === 0
            ? stored
            : ((yield authCall(io, [
                authMethod(() => authStorage(storage, "get", [key]) as Effect.Effect<string | null, unknown>),
              ])) as string | null);
        const previous = (yield authCall(refreshBaseline, [storage, key, raw, io])) as RefreshBaseline | undefined;
        if (!((yield authCall(current, [])) as boolean)) return;
        const published = (yield authCall(io, [
          authMethod(
            () =>
              authStorage(storage, "compareAndSet", [
                key,
                raw,
                JSON.stringify(manifest),
                { ttlSeconds: GENERATION_TTL_SECONDS },
              ]) as Effect.Effect<boolean, unknown>,
          ),
        ])) as boolean;
        if (!((yield authCall(current, [])) as boolean)) return;
        if (published)
          return {
            connectorId,
            digest,
            next,
            private: privateCatalog,
            ...(previous ? { previousDigest: previous.digest, previous: previous.tools } : {}),
          };
      }
      throw new Error("Catalog refresh baseline is busy.");
    }),
);
/** Custom dynamic connectors have no SDK cache; publish their complete intake here. */
export function observeUncachedCatalogRefresh(
  ctx: ConnectorContext,
  connectorId: string,
  tools: readonly {
    name: string;
  }[],
): Promise<void> {
  return runEdge(authProgram<void>(observeUncachedCatalogRefreshNative, [ctx, connectorId, tools]));
}
const observeUncachedCatalogRefreshNative = /* @__PURE__ */ registerAuth(
  observeUncachedCatalogRefresh,
  (
    ctx: ConnectorContext,
    connectorId: string,
    tools: readonly {
      name: string;
    }[],
  ) =>
    authFlow<void>(function* () {
      const policy = serviceFor(ctx, CatalogPolicy);
      if (!policy?.onCompletedCatalogRefresh) return;
      const config = (
        (yield authCall(fingerprintSerializedCatalog, ["custom-connector"])) as {
          fingerprint: string;
          byteLength: number;
        }
      ).fingerprint;
      const partition = (
        (yield authCall(fingerprintSerializedCatalog, [
          JSON.stringify([policy.partition, ctx.baseUrl, ctx.publicUrl]),
        ])) as {
          fingerprint: string;
          byteLength: number;
        }
      ).fingerprint;
      const digest = (
        (yield authCall(fingerprintSerializedCatalog, [JSON.stringify(tools)])) as {
          fingerprint: string;
          byteLength: number;
        }
      ).fingerprint;
      const refresh = (yield authCall(acceptCatalogRefresh, [
        policy.storage,
        responseCacheKeys.refreshDigest(connectorId, config, partition),
        connectorId,
        digest,
        tools,
        true,
        authMethod(() => Effect.sync(() => !ctx.signal?.aborted)),
        authMethod(<T>(read: () => Promise<T>) => authCall(read, []) as Effect.Effect<T, unknown>),
      ])) as CompletedCatalogRefresh | undefined;
      if (refresh) (yield authCall(observeCompletedCatalogRefresh, [ctx, refresh])) as void;
    }),
);
/** One complete cached tools/list entry and the times its manifest recorded. */
export interface CatalogPeekEntry {
  result: ListToolsResult;
  /** Set when `result` was left in storage: its tools as ranking reads them. */
  search?: ToolDef[] | undefined;
  fetchedAt: number;
  expiresAt: number;
}
const toolsRead = (tools: ListToolsResult["tools"]) => async () => tools;
const toolsOf = (text: string) => async () => {
  const validated = await catalogSchema("tools/list")["~standard"].validate(JSON.parse(text));
  return validated.issues ? undefined : (validated.value as ListToolsResult).tools;
};
export type CatalogMethod = "tools/list" | "resources/list" | "resources/templates/list";
export type CatalogResult = ListToolsResult | ListResourcesResult | ListResourceTemplatesResult;
export function catalogItems(method: CatalogMethod, result: CatalogResult) {
  if (method === "tools/list") return (result as ListToolsResult).tools;
  if (method === "resources/list") return (result as ListResourcesResult).resources;
  return (result as ListResourceTemplatesResult).resourceTemplates;
}
function catalogSchema(method: CatalogMethod) {
  return method === "tools/list"
    ? specTypeSchemas.ListToolsResult
    : method === "resources/list"
      ? specTypeSchemas.ListResourcesResult
      : specTypeSchemas.ListResourceTemplatesResult;
}

export interface CatalogExpiry {
  fetchedAt: number;
  ttlMs: number;
  expiresAt: number;
  staleFallback: boolean;
}
class CatalogExpiryService extends Context.Service<CatalogExpiryService, Map<CatalogMethod, CatalogExpiry>>()(
  "connecta/operation/CatalogExpiryService",
) {}
class CatalogFetches extends Context.Service<CatalogFetches, Map<CatalogMethod, number>>()(
  "connecta/operation/CatalogFetches",
) {}
export function observeCatalogFetch(ctx: ConnectorContext, at: number, method: CatalogMethod = "tools/list"): void {
  const methods = serviceFor(ctx, CatalogFetches) ?? new Map();
  methods.set(method, at);
  setViewService(ctx, CatalogFetches, methods);
}
export function catalogFetchedAt(ctx: ConnectorContext, method: CatalogMethod = "tools/list"): number | undefined {
  return serviceFor(ctx, CatalogFetches)?.get(method);
}
export function catalogExpiry(ctx: ConnectorContext, method: CatalogMethod = "tools/list"): CatalogExpiry | undefined {
  return serviceFor(ctx, CatalogExpiryService)?.get(method);
}
export function observeCatalogExpiry(
  ctx: ConnectorContext,
  method: CatalogMethod,
  ttlMs: number,
  expiresAt?: number,
  staleFallback = false,
): void {
  const fetchedAt = catalogFetchedAt(ctx, method) ?? Date.now();
  const methods = serviceFor(ctx, CatalogExpiryService) ?? new Map();
  methods.set(method, {
    fetchedAt,
    ttlMs,
    expiresAt: Math.min(expiresAt ?? Infinity, fetchedAt + ttlMs),
    staleFallback,
  });
  setViewService(ctx, CatalogExpiryService, methods);
}
export const STALE_FALLBACK_MS = 300_000;
export const STALE_DISCOVERY_MS = 86_400_000;
const CATALOG_FENCE_TTL_SECONDS = (MAX_CACHE_TTL_MS + STALE_DISCOVERY_MS) / 1000;
const catalogFenceFingerprint = (
  sharing: "private" | "shared",
  partition: string,
  authPartition: string,
  credentialIdentity: string | undefined,
) =>
  authCall<{ fingerprint: string }>(fingerprintSerializedCatalog, [
    JSON.stringify(["fence", sharing === "shared" ? authPartition : partition, credentialIdentity ?? null]),
  ]);
export function attachCatalogCache(ctx: ConnectorContext, value: CatalogCacheSettings): void {
  setViewService(ctx, CatalogPolicy, value);
}

/** Revalidate retained reads without storage I/O or credential material. */
export function retainedCatalogIdentity(ctx: ConnectorContext): string {
  const policy = serviceFor(ctx, CatalogPolicy);
  return JSON.stringify([
    policy?.partition ?? JSON.stringify(callerOf(ctx) ?? null),
    ctx.baseUrl,
    ctx.publicUrl,
    catalogRevision(policy?.storage ?? ctx.storage),
    policy?.credentialRevision?.() ?? 0,
  ]);
}

interface CacheScope {
  closed: boolean;
  abort: AbortController;
  invalidating?: Deferred.Deferred<void, unknown>;
}
const defaultOwner = {};
const scopes = new WeakMap<object, Map<string, WeakMap<object, CacheScope>>>();
function cacheScope(ctx: ConnectorContext, connectorId: string, owner = defaultOwner): CacheScope {
  const request = Context.get(viewServices(ctx), RequestScope);
  const key = request;
  let connectors = scopes.get(key);
  if (!connectors) {
    connectors = new Map();
    scopes.set(key, connectors);
  }
  let owners = connectors.get(connectorId);
  if (!owners) {
    owners = new WeakMap();
    connectors.set(connectorId, owners);
  }
  let scope = owners.get(owner);
  if (!scope) {
    scope = { closed: false, abort: new AbortController() };
    owners.set(owner, scope);
    const owned = scope;
    request.own(() => {
      owned.closed = true;
      owned.abort.abort();
    });
  }
  return scope;
}
/** Start the fence before SDK eviction; teardown joins already-started I/O. */
export function observeCatalogChange(
  ctx: ConnectorContext,
  connectorId: string,
  connectionSignal?: AbortSignal,
  owner?: object,
): void {
  const scope = cacheScope(ctx, connectorId, owner);
  if (scope.closed || connectionSignal?.aborted) return;
  const previous = scope.invalidating;
  const settled = Deferred.makeUnsafe<void, unknown>();
  scope.invalidating = settled;
  const writing = authCall<void>(invalidateCatalogCache, [
    serviceFor(ctx, CatalogPolicy)?.storage ?? ctx.storage,
    connectorId,
  ]).pipe(
    Effect.catch((error) =>
      Effect.sync(() =>
        logFailure(ctx.logger, "catalog invalidation failed", failureRecord({ connector: connectorId }, error)),
      ),
    ),
  );
  // Upstream: https://developers.cloudflare.com/workers/observability/errors/ workerd refuses I/O on behalf of a different request, so the fence write starts in this SDK callback's request
  detach(
    Effect.all([previous ? Deferred.await(previous) : Effect.void, writing], { concurrency: "unbounded" }).pipe(
      Effect.asVoid,
      Effect.provideService(RequestScope, Context.get(viewServices(ctx), RequestScope)),
      Effect.onExit((exit) => Deferred.done(settled, exit)),
    ),
  );
}
export function closeCatalogCacheScope(
  ctx: ConnectorContext,
  connectorId: string,
  owner?: object,
): Promise<void> | undefined {
  const scope = cacheScope(ctx, connectorId, owner);
  scope.closed = true;
  scope.abort.abort();
  return scope.invalidating ? runEdge(Deferred.await(scope.invalidating)) : undefined;
}

function catalogTtlMs(ctx: ConnectorContext, hint: unknown, method: CatalogMethod = "tools/list"): number {
  const policy = serviceFor(ctx, CatalogPolicy);
  const ttl =
    hint === undefined
      ? Math.floor(policy?.defaultTtlMs ?? CONFIG_DEFAULTS.discovery.catalogTtlSeconds * 1000)
      : hint === 0 && method === "tools/list"
        ? Math.floor(policy?.zeroTtlMs ?? 0)
        : hint;
  if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl <= 0) return 0;
  return Math.floor(
    Math.min(Math.max(ttl, policy?.minTtlMs ?? 0), policy?.maxTtlMs ?? MAX_CACHE_TTL_MS, MAX_CACHE_TTL_MS),
  );
}

const boundedCatalogs = new WeakSet<object>();
/** Sanitize before SDK automatic writes and before its derived tool index. A stored
 * listing read back is taken with `freeze`: the same two walks, but over the very
 * objects storage gave this isolate, so a later pass of this request at the same
 * revision finds them walked. */
export function catalogIntake(
  ctx: ConnectorContext,
  result: ListToolsResult,
  use: "store" | "freeze" = "store",
): ListToolsResult & { ttlMs: number; cacheScope: "public" | "private" } {
  const walked = redactCatalog(ctx, result.tools, use);
  const tools = use === "freeze" && walked.every(isStoredTool) ? walked : walked.map(storedTool);
  if (tools.length > MAX_CATALOG_TOOLS) throw catalogCeiling();
  const clean = sentSecretsForRequest(ctx.requestScope ?? ctx).redactCredentials(
    tools === result.tools ? result : { ...result, tools },
    use,
  );
  assertToolsKept(tools, clean.tools);
  if (!boundedCatalogs.has(clean)) {
    if (new TextEncoder().encode(JSON.stringify(clean)).byteLength > MAX_SERIALIZED_CATALOG_BYTES)
      throw catalogCeiling();
    assertListedHeaderDeclarations(clean.tools);
    if (isImmutable(clean)) boundedCatalogs.add(clean);
  }
  return {
    ...clean,
    ttlMs: catalogTtlMs(ctx, result.ttlMs),
    cacheScope: result.cacheScope === "public" ? "public" : "private",
  };
}
const inlineIcon = (icon: { src: string }) => /^data:/i.test(icon.src);
function storedTool<T extends ListToolsResult["tools"][number]>({ _meta: _ignored, icons, ...tool }: T) {
  return { ...tool, ...(icons ? { icons: icons.filter((icon) => !inlineIcon(icon)) } : {}) };
}
function isStoredTool(tool: ListToolsResult["tools"][number]): boolean {
  if (Object.hasOwn(tool, "_meta")) return false;
  return !Object.hasOwn(tool, "icons") || (Array.isArray(tool.icons) && !tool.icons.some(inlineIcon));
}
function catalogCeiling(): ConnectorCallError {
  return new ConnectorCallError("connector_call_failed", "Downstream catalog exceeds the complete-catalog ceiling.", {
    retryable: false,
  });
}

const GENERATION_TTL_SECONDS = (MAX_CACHE_TTL_MS * 2) / 1000;
export function invalidateCatalogCache(storage: KVStorage, connectorId: string): Promise<void> {
  return runEdge(authProgram<void>(invalidateCatalogCacheNative, [storage, connectorId]));
}
const invalidateCatalogCacheNative = /* @__PURE__ */ registerAuth(
  invalidateCatalogCache,
  (storage: KVStorage, connectorId: string) =>
    authFlow<void>(function* () {
      advanceCatalogRevision(storage);
      try {
        (yield authStorage(storage, "set", [
          responseCacheKeys.generation(connectorId),
          crypto.randomUUID(),
          {
            ttlSeconds: GENERATION_TTL_SECONDS,
          },
        ])) as void;
      } finally {
        advanceCatalogRevision(storage);
      }
    }),
);
interface Manifest {
  stamp: number;
  expiresAt: number;
  fetchedAt: number;
  scope: "public" | "private";
  revision: string;
  chunkCount: number;
  fingerprint: string;
}

const privateBodies = new WeakMap<CatalogResult, CatalogResult>();
const catalogStores = new WeakMap<KVStorage, string>();
const validatedCatalogs = new Map<string, { value: CatalogResult; bytes: number }>();
let validatedBytes = 0;
const VALIDATED_BYTES = 16 * 1024 * 1024;
const [SLOT_BYTES, CONTAINER_BYTES, STRING_BYTES, NUMBER_BYTES, KEY_SHAPE_BYTES] = [8, 48, 32, 16, 120];
const INTERNED_UNITS = 10;
const twoByteText = /[\u0100-\uffff]/;
function validatedCatalog(key: string): CatalogResult | undefined {
  const retained = validatedCatalogs.get(key);
  if (!retained) return undefined;
  validatedCatalogs.delete(key);
  validatedCatalogs.set(key, retained);
  return retained.value;
}
function rememberValidated(key: string, value: CatalogResult, text: string): void {
  if (validatedCatalogs.has(key)) return;
  deepFreeze(value);
  const unitBytes = twoByteText.test(text) ? 2 : 1;
  const stringBytes = (item: string) => STRING_BYTES + item.length * unitBytes;
  const interned = new Set<string>();
  let bytes = key.length * 2 + 128;
  const pending: unknown[] = [value];
  while (pending.length) {
    const item = pending.pop();
    bytes += SLOT_BYTES;
    if (typeof item === "string") {
      if (item.length > INTERNED_UNITS) bytes += stringBytes(item);
      else if (!interned.has(item)) {
        interned.add(item);
        bytes += stringBytes(item);
      }
    } else if (typeof item === "number") {
      if (!Object.is(item | 0, item)) bytes += NUMBER_BYTES;
    } else if (item && typeof item === "object") {
      bytes += CONTAINER_BYTES;
      for (const name of Array.isArray(item) ? [] : Object.keys(item))
        if (!interned.has(name)) {
          interned.add(name);
          bytes += stringBytes(name) + KEY_SHAPE_BYTES;
        }
      for (const child of Object.values(item)) pending.push(child);
    }
    if (bytes > VALIDATED_BYTES) return;
  }
  for (const [oldest, entry] of validatedCatalogs) {
    if (validatedBytes + bytes <= VALIDATED_BYTES) break;
    validatedBytes -= entry.bytes;
    validatedCatalogs.delete(oldest);
  }
  validatedCatalogs.set(key, { value, bytes });
  validatedBytes += bytes;
}

const storeIdentityOf = (storage: KVStorage): string => {
  let identity = catalogStores.get(storage);
  if (!identity) catalogStores.set(storage, (identity = crypto.randomUUID()));
  return identity;
};

interface ChunkHint {
  revision: string;
  chunkCount: number;
  validatedAs?: string;
  recorded?: boolean;
}
const chunkHints = new Map<string, ChunkHint>();
const CHUNK_HINTS = 256;
const chunkHintKey = (storage: KVStorage, connectorId: string, configHash: string, digest: string) =>
  JSON.stringify([storeIdentityOf(storage), connectorId, configHash, digest]);
function rememberChunkHint(key: string, found: ChunkHint): void {
  const earlier = chunkHints.get(key);
  const hint = earlier?.revision === found.revision ? { ...earlier, ...found } : found;
  chunkHints.delete(key);
  if (chunkHints.size >= CHUNK_HINTS) chunkHints.delete(chunkHints.keys().next().value!);
  chunkHints.set(key, hint);
}
function hintedSuffixes(
  storage: KVStorage,
  connectorId: string,
  configHash: string,
  digests: readonly string[],
  ranksOnly = false,
): { chunks: string[]; records: string[] } {
  const suffixes: string[] = [];
  const records: string[] = [];
  for (const digest of digests) {
    const hint = chunkHints.get(chunkHintKey(storage, connectorId, configHash, digest));
    if (ranksOnly && !validatedCatalogs.has(hint?.validatedAs ?? "")) {
      records.push(responseCacheKeys.search(digest));
      continue;
    }
    for (let index = 0; hint && index < hint.chunkCount && suffixes.length < CHUNKS_PER_READ; index++)
      suffixes.push(responseCacheKeys.chunkSuffix(digest, hint.revision, index));
  }
  return { chunks: suffixes, records };
}
const hintedReads = new WeakMap<RequestReads, Map<string, Map<string, CatalogMethod>>>();
const hintedGroup = (storage: KVStorage, connectorId: string, configHash: string) =>
  JSON.stringify([storeIdentityOf(storage), connectorId, configHash]);
function trackHintedChunks(reads: RequestReads, group: string, keys: readonly string[], method: CatalogMethod): void {
  if (!keys.length) return;
  let groups = hintedReads.get(reads);
  if (!groups) hintedReads.set(reads, (groups = new Map()));
  let tracked = groups.get(group);
  if (!tracked) groups.set(group, (tracked = new Map()));
  for (const key of keys) tracked.set(key, method);
}
function releaseHintedChunks(
  reads: RequestReads,
  storage: KVStorage,
  group: string,
  method: string,
  root: string,
  served: boolean,
): void {
  const tracked = hintedReads.get(reads)?.get(group);
  if (!tracked) return;
  for (const [key, of] of tracked)
    if (served ? of === method : key.startsWith(`${root}:chunk:`)) {
      reads.discard(storage, key);
      tracked.delete(key);
    }
}

interface Listing {
  ctx: ConnectorContext;
  generation: { value?: string | undefined };
  ended: boolean;
  credentialIdentity?: string | undefined;
  generationStored?: boolean | undefined;
  manifests?: Map<string, string | null>;
  missed: Set<string>;
  fence?: string | null | undefined;
  ranksOnly?: boolean;
}
/**
 * What a downstream attempt was dispatched under, captured before it leaves.
 * Its outcome is about this credential and generation, whatever they are by the
 * time it answers, so nothing is resolved again to record that outcome.
 */
export type ListingBinding = Pick<Listing, "credentialIdentity" | "generationStored" | "fence"> & {
  generation?: string | undefined;
};
interface CacheOperation {
  ctx: ConnectorContext;
  generation: Listing["generation"];
  credentialIdentity?: string | undefined;
  listing?: Listing | undefined;
  stopped: () => boolean;
  io: <T>(read: () => Promise<T>) => Promise<T>;
}

interface BesideFence {
  readonly key: string;
  value?: string | null;
}

const catalogLocation = authMethod((ctx: ConnectorContext, config: string, authPartition: string) =>
  authFlow<{ partition: string; sharedPartition: string; configHash: string }>(function* () {
    const policy = serviceFor(ctx, CatalogPolicy);
    const partition = JSON.stringify([
      policy?.partition ?? JSON.stringify(callerOf(ctx) ?? null),
      ctx.baseUrl,
      ctx.publicUrl,
      authPartition,
    ]);
    const sharedPartition = JSON.stringify([
      "host-shared",
      policy?.sharedPartition ?? JSON.stringify([ctx.baseUrl, ctx.publicUrl, callerOf(ctx)?.pool]),
      authPartition,
    ]);
    const zeroTtlMs = Math.floor(policy?.zeroTtlMs ?? 0);
    const configHash = (
      (yield authCall(fingerprintSerializedCatalog, [
        JSON.stringify([
          config,
          policy?.defaultTtlMs ?? 300000,
          policy?.minTtlMs ?? 0,
          policy?.maxTtlMs ?? MAX_CACHE_TTL_MS,
          ...(zeroTtlMs > 0 ? [zeroTtlMs] : []),
        ]),
      ])) as {
        fingerprint: string;
        byteLength: number;
      }
    ).fingerprint;
    return { partition, sharedPartition, configHash };
  }),
);

/** Prefetch candidates only; authority, identity and acceptance stay fresh. */
export const prefetchCatalog = authMethod(
  (
    ctx: ConnectorContext,
    connectorId: string,
    config: string,
    authPartition: string,
    sharing: "private" | "shared",
    credentialIdentity: string | undefined,
    negotiationKey: string,
  ) =>
    authFlow<void>(function* () {
      const { partition, sharedPartition, configHash } = yield authCall<{
        partition: string;
        sharedPartition: string;
        configHash: string;
      }>(catalogLocation, [ctx, config, authPartition]);
      const slots = sharing === "shared" ? [partition, sharedPartition] : [partition];
      const digests: string[] = [];
      for (const slot of slots)
        digests.push(
          (yield authCall<{ fingerprint: string }>(fingerprintSerializedCatalog, [
            JSON.stringify(["tools/list", slot, credentialIdentity ?? null]),
          ])).fingerprint,
        );
      const storage = serviceFor(ctx, CatalogPolicy)?.storage ?? ctx.storage;
      const { chunks: hinted, records } = hintedSuffixes(
        storage,
        connectorId,
        configHash,
        digests,
        readsSearchRecord(ctx),
      );
      const suffixes: string[] = [
        (yield catalogFenceFingerprint(sharing, partition, authPartition, credentialIdentity)).fingerprint,
        ...digests,
        ...records,
        ...hinted,
      ];
      const reads = ownerReads(Context.get(viewServices(ctx), RequestScope));
      yield reads.prefetch(
        [
          { storage: ctx.storage, key: negotiationKey },
          { storage, key: responseCacheKeys.generation(connectorId) },
        ],
        (storage, keys) => authStorageMany(storage, keys),
        {
          storage,
          generationKey: responseCacheKeys.generation(connectorId),
          prefix: responseCacheKeys.locatorPrefix(connectorId, configHash),
          suffixes,
        },
      );
      const generation = reads.peek(storage, responseCacheKeys.generation(connectorId));
      if (typeof generation === "string")
        trackHintedChunks(
          reads,
          hintedGroup(storage, connectorId, configHash),
          hinted.map((suffix) =>
            responseCacheKeys.entry(responseCacheKeys.namespace(connectorId, configHash, generation), suffix),
          ),
          "tools/list",
        );
    }),
);

export interface CredentialIdentity {
  (supplied?: { raw: string | null }): Promise<string>;
  readonly source?: { storage: KVStorage; key: string };
}

/** Keys ignore self-reported serverInfo and bind the configured connector instead. */
export function catalogClientOptions(
  ctx: ConnectorContext,
  connectorId: string,
  config: string,
  authPartition: string,
  connectionSignal?: AbortSignal,
  owner?: object,
  sharing: "private" | "shared" = "private",
  resolveCredentialIdentity?: CredentialIdentity,
  connectionless = false,
  pinnedIdentity?: string,
): Promise<
  Pick<ClientOptions, "responseCacheStore" | "cachePartition" | "defaultCacheTtlMs"> & {
    intake: (
      ctx: ConnectorContext,
      method: CatalogMethod,
      result: CatalogResult,
    ) => CatalogResult & {
      ttlMs: number;
      cacheScope: "public" | "private";
    };
    completeCatalogRefresh: (result: ListToolsResult) => Promise<CompletedCatalogRefresh | undefined>;
    withListing: <T>(ctx: ConnectorContext, read: () => Promise<T>, bound?: Partial<ListingBinding>) => Promise<T>;
    currentContext: () => ConnectorContext;
    fallbackTools: (fresh?: CacheEntry) => Promise<ListToolsResult | undefined>;
    cachedTools: (ctx: ConnectorContext) => Promise<ListToolsResult | undefined>;
    freshTools: () => Promise<ListToolsResult | undefined>;
    peekTools: (ctx: ConnectorContext, serverIdentity?: string) => Promise<CatalogPeekEntry | undefined>;
    bindListing: (
      ctx: ConnectorContext,
      pinned?: Pick<ListingBinding, "credentialIdentity">,
      readFence?: boolean,
    ) => Promise<ListingBinding>;
    captureFence: () => Promise<void>;
    fenceListing: () => Promise<void>;
    fenceTools: (ctx: ConnectorContext, bound: ListingBinding) => Promise<void>;
  }
> {
  return runEdge(
    authProgram<Awaited<ReturnType<typeof catalogClientOptions>>>(catalogClientOptionsNative, [
      ctx,
      connectorId,
      config,
      authPartition,
      connectionSignal,
      owner,
      sharing,
      resolveCredentialIdentity,
      connectionless,
      pinnedIdentity,
    ]),
  );
}
const catalogClientOptionsNative = /* @__PURE__ */ registerAuth(
  catalogClientOptions,
  (
    ctx: ConnectorContext,
    connectorId: string,
    config: string,
    authPartition: string,
    connectionSignal?: AbortSignal,
    owner?: object,
    sharing: "private" | "shared" = "private",
    resolveCredentialIdentity?: CredentialIdentity,
    connectionless = false,
    pinnedIdentity?: string,
  ) =>
    authFlow<Awaited<ReturnType<typeof catalogClientOptions>>>(function* () {
      const request = Context.get(viewServices(ctx), RequestScope);
      const reads = ownerReads(request);
      const generationRead = (memoized: boolean) => {
        const key = responseCacheKeys.generation(connectorId);
        return reads.read(
          storage,
          key,
          authStorage(storage, "get", [key]) as Effect.Effect<string | null, unknown>,
          !memoized,
        );
      };
      const requestOwnerMethod = <Args extends unknown[], A>(program: (...args: Args) => Effect.Effect<A, unknown>) =>
        authMethod((...args: Args) => program(...args).pipe(Effect.provideService(RequestScope, request)));
      const policy = serviceFor(ctx, CatalogPolicy);
      const { partition, sharedPartition, configHash } = yield authCall<{
        partition: string;
        sharedPartition: string;
        configHash: string;
      }>(catalogLocation, [ctx, config, authPartition]);
      const storage = policy?.storage ?? ctx.storage;
      const validatedOwner = [
        storeIdentityOf(storage),
        policy?.partition ?? JSON.stringify(callerOf(ctx) ?? null),
        ctx.baseUrl,
        ctx.publicUrl,
      ];
      const hintKey = (root: string, generation: string) => {
        const namespace = responseCacheKeys.namespace(connectorId, configHash, generation);
        return root.startsWith(namespace)
          ? chunkHintKey(storage, connectorId, configHash, root.slice(namespace.length))
          : undefined;
      };
      const scope = cacheScope(ctx, connectorId, owner);
      let unavailable = false;
      const connectionGeneration: Listing["generation"] = {};
      let active: Listing | undefined;
      const capture = (listing: Listing | undefined = active): CacheOperation => {
        const signals = [scope.abort.signal, connectionSignal, listing?.ctx.signal].filter(
          (signal): signal is AbortSignal => signal !== undefined,
        );
        const ended = () => scope.closed || listing?.ended === true || signals.some((signal) => signal.aborted);
        const reason = () =>
          signals.find((signal) => signal.aborted)?.reason ??
          new ConnectorCallError("connector_call_failed", "Catalog cache operation ended.");
        return {
          ctx: listing?.ctx ?? ctx,
          generation: listing?.generation ?? { ...connectionGeneration },
          credentialIdentity: listing?.credentialIdentity,
          listing,
          stopped: () => unavailable || ended(),
          io: requestOwnerMethod(<T>(read: () => Promise<T>) =>
            authFlow<T>(function* () {
              if (ended()) throw reason();
              return yield authAwait(authCall<T>(read, []), AbortSignal.any(signals));
            }),
          ),
        };
      };
      let lastStamp = 0;
      const servedListings = new WeakMap<CacheEntry, ListToolsResult>();
      const searchTools = new WeakMap<ListToolsResult, ToolDef[]>();
      let staleTools:
        | {
            result: ListToolsResult;
            manifest: Manifest;
          }
        | undefined;
      const latestStaleTools = () => staleTools;
      const currentGeneration = requestOwnerMethod(
        ({ stopped, io, generation }: CacheOperation, memoized: boolean = false, supplied?: string | null) =>
          authFlow<string | undefined>(function* () {
            const key = responseCacheKeys.generation(connectorId);
            for (let attempt = 0; attempt < 16; attempt++) {
              if (stopped()) return undefined;
              const current =
                attempt === 0 && supplied !== undefined
                  ? supplied
                  : ((yield authCall(io, [requestOwnerMethod(() => generationRead(memoized && attempt === 0))])) as
                      | string
                      | null);
              if (stopped()) return undefined;
              if (current) return current;
              if (connectionless) return undefined;
              const next = generation.value ?? crypto.randomUUID();
              const claimed = (yield authCall(io, [
                requestOwnerMethod(
                  () =>
                    authStorage(storage, "compareAndSet", [
                      key,
                      null,
                      next,
                      { ttlSeconds: GENERATION_TTL_SECONDS },
                    ]) as Effect.Effect<boolean, unknown>,
                ),
              ])) as boolean;
              if (stopped()) return undefined;
              if (claimed) return next;
            }
            throw new Error("Catalog cache generation is busy.");
          }),
      );
      const namespace = requestOwnerMethod(
        (operation: CacheOperation, memoized: boolean = false, beside?: BesideFence) =>
          authFlow<string | undefined>(function* () {
            const { stopped, generation, io } = operation;
            let supplied: { raw: string | null } | undefined;
            let suppliedGeneration: string | null | undefined;
            const source = resolveCredentialIdentity?.source;
            if (!memoized && (source || (beside && !resolveCredentialIdentity))) {
              const values = (yield authCall(io, [
                requestOwnerMethod(() =>
                  reads.readFresh(
                    [
                      ...(source ? [source] : []),
                      { storage, key: responseCacheKeys.generation(connectorId) },
                      ...(beside ? [{ storage, key: beside.key }] : []),
                    ],
                    (storage, keys) => authStorageMany(storage, keys),
                  ),
                ),
              ])) as (string | null)[] | undefined;
              if (values) {
                if (source) supplied = { raw: values[0] ?? null };
                suppliedGeneration = values[source ? 1 : 0] ?? null;
                if (beside && suppliedGeneration !== null) beside.value = values.at(-1) ?? null;
              }
            }
            if (!memoized && resolveCredentialIdentity) {
              const identity = (yield authCall(io, [
                requestOwnerMethod(() => authCall<string>(resolveCredentialIdentity, [supplied])),
              ])) as string;
              if (identity !== operation.credentialIdentity) return undefined;
            }
            const current = (yield authCall(currentGeneration, [operation, memoized, suppliedGeneration])) as
              | string
              | undefined;
            if (!current || stopped()) return undefined;
            generation.value ??= current;
            return generation.value === current
              ? responseCacheKeys.namespace(connectorId, configHash, generation.value)
              : undefined;
          }),
      );
      const address = requestOwnerMethod((key: CacheKey, operation: CacheOperation) =>
        authFlow<string | undefined>(function* () {
          const { stopped } = operation;
          if (stopped() || !isCatalogMethod(key.method) || key.params) return undefined;
          let pair: unknown;
          try {
            pair = JSON.parse(key.partition ?? "");
          } catch {
            return undefined;
          }
          if (
            !Array.isArray(pair) ||
            pair.length !== 2 ||
            (pair[1] !== partition && (pair[1] !== "" || sharing !== "shared"))
          )
            return undefined;
          const prefix = (yield authCall(namespace, [operation, true])) as string | undefined;
          if (!prefix || stopped()) return undefined;
          const digest = (
            (yield authCall(fingerprintSerializedCatalog, [
              JSON.stringify([
                key.method,
                pair[1] === "" ? sharedPartition : partition,
                operation.credentialIdentity ?? null,
              ]),
            ])) as {
              fingerprint: string;
              byteLength: number;
            }
          ).fingerprint;
          return stopped() ? undefined : responseCacheKeys.entry(prefix, digest);
        }),
      );
      const fenceKey = requestOwnerMethod((operation: CacheOperation, generation: string) =>
        authFlow<string>(function* () {
          const { fingerprint } = (yield catalogFenceFingerprint(
            sharing,
            partition,
            authPartition,
            operation.credentialIdentity,
          )) as { fingerprint: string };
          return responseCacheKeys.entry(responseCacheKeys.namespace(connectorId, configHash, generation), fingerprint);
        }),
      );
      const staleAllowed = requestOwnerMethod((operation: CacheOperation) =>
        authFlow<boolean>(function* () {
          const generation = operation.generation.value;
          if (operation.stopped() || generation === undefined) return false;
          const refusal: BesideFence = { key: (yield authCall(fenceKey, [operation, generation])) as string };
          if (!((yield authCall(namespace, [operation, false, refusal])) as string | undefined)) return false;
          const fence =
            refusal.value !== undefined
              ? refusal.value
              : ((yield authCall(operation.io, [
                  requestOwnerMethod(() =>
                    reads.read(
                      storage,
                      refusal.key,
                      authStorage(storage, "get", [refusal.key]) as Effect.Effect<string | null, unknown>,
                      true,
                    ),
                  ),
                ])) as string | null);
          if (fence !== null) return false;
          if (refusal.value !== undefined && readsKeysAtomically(storage)) return !operation.stopped();
          const unretired = (yield authCall(namespace, [operation])) as string | undefined;
          return unretired !== undefined && !operation.stopped();
        }),
      );
      const readListingFence = requestOwnerMethod((operation: CacheOperation) =>
        authFlow<void>(function* () {
          const { listing, stopped, io } = operation;
          if (!listing || listing.fence !== undefined || stopped()) return;
          if (!listing.generationStored) {
            listing.fence = null;
            return;
          }
          const key = (yield authCall(fenceKey, [operation, listing.generation.value!])) as string;
          listing.fence = (yield authCall(io, [
            requestOwnerMethod(() =>
              reads.read(storage, key, authStorage(storage, "get", [key]) as Effect.Effect<string | null, unknown>),
            ),
          ])) as string | null;
        }),
      );
      const liftFence = requestOwnerMethod((operation: CacheOperation) =>
        authFlow<void>(function* () {
          const { listing, stopped, io } = operation;
          if (!listing?.fence || stopped()) return;
          try {
            const key = (yield authCall(fenceKey, [operation, operation.generation.value!])) as string;
            const lifted = (yield authCall(io, [
              requestOwnerMethod(
                () =>
                  authStorage(storage, "compareAndSet", [key, listing.fence, null]) as Effect.Effect<boolean, unknown>,
              ),
            ])) as boolean;
            if (lifted) listing.fence = null;
          } catch (error) {
            if (!stopped())
              logFailure(ctx.logger, "catalog fence failed", failureRecord({ connector: connectorId }, error));
          }
        }),
      );
      const manifest = (raw: string | null): Manifest | undefined => {
        if (!raw) return undefined;
        try {
          const m = JSON.parse(raw) as Manifest;
          return Number.isSafeInteger(m.stamp) &&
            m.stamp > 0 &&
            Number.isFinite(m.expiresAt) &&
            Number.isFinite(m.fetchedAt) &&
            m.fetchedAt >= 0 &&
            m.fetchedAt <= m.expiresAt &&
            (m.scope === "public" || m.scope === "private") &&
            typeof m.revision === "string" &&
            /^[0-9a-f-]{36}$/.test(m.revision) &&
            Number.isInteger(m.chunkCount) &&
            m.chunkCount > 0 &&
            m.chunkCount <= Math.ceil(MAX_SERIALIZED_CATALOG_BYTES / MAX_CATALOG_CHUNK_BYTES) + 1 &&
            /^sha256:[0-9]+:[0-9a-f]{64}$/.test(m.fingerprint)
            ? m
            : undefined;
        } catch {
          return undefined;
        }
      };
      const privateBody = (result: CatalogResult, reused: boolean) => {
        if (!reused) return { ...result, cacheScope: "private" as const };
        let body = privateBodies.get(result);
        if (!body) privateBodies.set(result, (body = Object.freeze({ ...result, cacheScope: "private" as const })));
        return body;
      };
      const intake = (ctx: ConnectorContext, method: CatalogMethod, result: CatalogResult, stored = false) => {
        const body = sharing === "private" ? privateBody(result, stored) : result;
        if (method === "tools/list") {
          if (stored)
            for (const reused of [body, body.tools as object])
              sentSecretsForRequest(ctx.requestScope ?? ctx).freezeForReuse(reused);
          return catalogIntake(ctx, body as ListToolsResult, stored ? "freeze" : "store");
        }
        const field = method === "resources/list" ? "resources" : "resourceTemplates";
        const items = catalogItems(method, body).map(({ _meta: _ignored, ...item }) => item);
        if (items.length > MAX_CATALOG_TOOLS) throw catalogCeiling();
        const clean = sentSecretsForRequest(ctx.requestScope ?? ctx).redactCredentials(
          { ...body, [field]: items },
          "store",
        );
        if (new TextEncoder().encode(JSON.stringify(clean)).byteLength > MAX_SERIALIZED_CATALOG_BYTES)
          throw catalogCeiling();
        return {
          ...clean,
          ttlMs: catalogTtlMs(ctx, body.ttlMs, method),
          cacheScope: body.cacheScope === "public" ? ("public" as const) : ("private" as const),
        };
      };
      const completeCatalogRefresh = requestOwnerMethod((result: ListToolsResult) =>
        authFlow<CompletedCatalogRefresh | undefined>(function* () {
          const listing = active;
          const operation = capture();
          const { stopped, io } = operation;
          if (!listing || stopped()) return;
          const clean = intake(listing.ctx, "tools/list", result);
          const digest = (
            (yield authCall(fingerprintSerializedCatalog, [JSON.stringify(clean)])) as {
              fingerprint: string;
              byteLength: number;
            }
          ).fingerprint;
          const partitionDigest = (
            (yield authCall(fingerprintSerializedCatalog, [
              JSON.stringify([
                clean.cacheScope === "public" ? sharedPartition : partition,
                operation.credentialIdentity ?? null,
              ]),
            ])) as {
              fingerprint: string;
              byteLength: number;
            }
          ).fingerprint;
          try {
            return (yield authCall(acceptCatalogRefresh, [
              storage,
              responseCacheKeys.refreshDigest(connectorId, configHash, partitionDigest),
              connectorId,
              digest,
              (clean as ListToolsResult).tools,
              clean.cacheScope !== "public",
              requestOwnerMethod(() =>
                authFlow<boolean>(function* () {
                  return !stopped() && !!((yield authCall(namespace, [operation])) as string | undefined) && !stopped();
                }),
              ),
              io,
            ])) as CompletedCatalogRefresh | undefined;
          } catch (error) {
            if (!stopped())
              logFailure(
                listing.ctx.logger,
                "catalog refresh observation failed",
                failureRecord({ connector: connectorId }, error),
              );
          }
        }),
      );
      const readRankedCatalog = requestOwnerMethod((ranked: CacheOperation, root: string, m: Manifest) =>
        authFlow<string | undefined>(function* () {
          const operation: CacheOperation = {
            ctx: ranked.ctx,
            generation: { value: ranked.generation.value },
            credentialIdentity: ranked.credentialIdentity,
            stopped: () => scope.closed,
            io: (read) => read(),
          };
          const [current, chunks] = (yield Effect.all(
            [
              authCall(namespace, [operation]) as Effect.Effect<string | undefined, unknown>,
              authStorageMany(
                storage,
                Array.from({ length: m.chunkCount }, (_, index) => responseCacheKeys.chunk(root, m.revision, index)),
              ),
            ],
            { concurrency: "unbounded" },
          )) as [string | undefined, (string | null)[]];
          return current === undefined ? undefined : chunks.join("");
        }),
      );
      const store: ResponseCacheStore = {
        get: requestOwnerMethod((key: CacheKey) => {
          const decided: { root?: string; served?: boolean; listing?: Listing | undefined } = {};
          return authFlow<
            | {
                value: string;
                stamp: number;
                expiresAt: number;
                scope: "private" | "public";
              }
            | undefined
          >(function* () {
            const operation = capture();
            const { ctx, stopped, io } = operation;
            const trace = traceFor(ctx.requestScope);
            const root = (yield authCall(address, [key, operation])) as string | undefined;
            const listing = operation.listing;
            if (root && listing?.missed.has(root)) return undefined;
            trace?.record("catalog.cache.lookup");
            if (!root || stopped()) return undefined;
            decided.root = root;
            decided.listing = listing;
            if (listing && !listing.manifests?.has(root)) {
              const slots = sharing === "shared" ? [partition, sharedPartition] : [partition];
              const namespace = responseCacheKeys.namespace(connectorId, configHash, operation.generation.value!);
              const digests: string[] = [];
              for (const slot of slots)
                digests.push(
                  (
                    (yield authCall(fingerprintSerializedCatalog, [
                      JSON.stringify([key.method, slot, operation.credentialIdentity ?? null]),
                    ])) as { fingerprint: string }
                  ).fingerprint,
                );
              const roots = digests.map((digest) => responseCacheKeys.entry(namespace, digest));
              const fence = (yield authCall(fenceKey, [operation, operation.generation.value!])) as string;
              const hinted = hintedSuffixes(storage, connectorId, configHash, digests, listing.ranksOnly);
              const located = (suffixes: string[]) =>
                suffixes.map((suffix) => responseCacheKeys.entry(namespace, suffix));
              const [chunks, records] = [located(hinted.chunks), located(hinted.records)];
              trackHintedChunks(
                reads,
                hintedGroup(storage, connectorId, configHash),
                chunks,
                key.method as CatalogMethod,
              );
              yield reads.prefetch(
                [...roots, fence, ...chunks, ...records].map((key) => ({ storage, key })),
                (storage, keys) => authStorageMany(storage, keys),
              );
              (yield authCall(readListingFence, [operation])) as void;
              const values: (string | null)[] = [];
              for (const root of roots)
                values.push(
                  yield reads.read(
                    storage,
                    root,
                    authStorage(storage, "get", [root]) as Effect.Effect<string | null, unknown>,
                  ),
                );
              listing.manifests ??= new Map();
              roots.forEach((root, i) => listing.manifests!.set(root, values[i] ?? null));
            }
            if (listing?.fence && key.method === "tools/list") return undefined;
            const m = manifest(
              listing?.manifests?.has(root)
                ? listing.manifests.get(root)!
                : ((yield authCall(io, [
                    requestOwnerMethod(
                      () => authStorage(storage, "get", [root]) as Effect.Effect<string | null, unknown>,
                    ),
                  ])) as string | null),
            );
            if (
              stopped() ||
              !m ||
              (m.expiresAt <= Date.now() &&
                (key.method !== "tools/list" || m.expiresAt + STALE_DISCOVERY_MS <= Date.now()))
            )
              return undefined;
            const method = key.method as CatalogMethod;
            const reuseKey = JSON.stringify([...validatedOwner, method, m.fingerprint]);
            const searchKey = responseCacheKeys.search(root);
            if (listing?.ranksOnly && method === "tools/list" && !validatedCatalogs.has(reuseKey)) {
              const held = reads.take(storage, searchKey);
              const raw =
                held !== undefined
                  ? held
                  : ((yield authCall(io, [
                      requestOwnerMethod(
                        () => authStorage(storage, "get", [searchKey]) as Effect.Effect<string | null, unknown>,
                      ),
                    ])) as string | null);
              const tools =
                raw === null
                  ? undefined
                  : ((yield authCall(readStoredSearch, [
                      ctx,
                      storage,
                      searchKey,
                      raw,
                      m.fingerprint,
                      () => readRankedCatalog(operation, root, m),
                    ])) as ToolDef[] | undefined);
              if (stopped()) return undefined;
              const hint = hintKey(root, operation.generation.value!);
              if (hint)
                rememberChunkHint(hint, {
                  revision: m.revision,
                  chunkCount: m.chunkCount,
                  recorded: tools !== undefined,
                });
              if (tools) {
                const expiredWhenRead = m.expiresAt <= Date.now();
                if (!(expiredWhenRead || ((yield authCall(namespace, [operation])) as string | undefined)) || stopped())
                  return undefined;
                trace?.record("catalog.search.hit", 0, raw!.length);
                const result: ListToolsResult = { tools: [], ttlMs: m.expiresAt - m.fetchedAt, cacheScope: m.scope };
                searchTools.set(result, tools);
                if (expiredWhenRead) {
                  if (!staleTools || staleTools.manifest.fetchedAt < m.fetchedAt) staleTools = { result, manifest: m };
                  return undefined;
                }
                observeCatalogFetch(ctx, m.fetchedAt, method);
                observeCatalogExpiry(ctx, method, m.expiresAt - m.fetchedAt, m.expiresAt);
                decided.served = true;
                const entry = { value: "", stamp: m.stamp, expiresAt: m.expiresAt, scope: m.scope };
                servedListings.set(entry, result);
                return entry;
              }
              trace?.record("catalog.search.miss");
            }
            const chunks: string[] = [];
            for (let first = 0; first < m.chunkCount; first += CHUNKS_PER_READ) {
              if (stopped()) return undefined;
              const keys = Array.from({ length: Math.min(CHUNKS_PER_READ, m.chunkCount - first) }, (_, i) =>
                responseCacheKeys.chunk(root, m.revision, first + i),
              );
              const located = keys.map((key) => reads.take(storage, key));
              const read = located.every((chunk) => typeof chunk === "string")
                ? located
                : ((yield authCall(io, [requestOwnerMethod(() => authStorageMany(storage, keys))])) as (
                    | string
                    | null
                  )[]);
              for (const chunk of read) {
                if (stopped() || chunk === null || new TextEncoder().encode(chunk).byteLength > MAX_CATALOG_CHUNK_BYTES)
                  return undefined;
                chunks.push(chunk);
              }
            }
            const value = chunks.join("");
            const fingerprint = (yield authCall(fingerprintSerializedCatalog, [value])) as {
              fingerprint: string;
              byteLength: number;
            };
            const expiredWhenRead = m.expiresAt <= Date.now();
            if (
              stopped() ||
              fingerprint.byteLength > MAX_SERIALIZED_CATALOG_BYTES ||
              fingerprint.fingerprint !== m.fingerprint ||
              !((listing && expiredWhenRead) || ((yield authCall(namespace, [operation])) as string | undefined)) ||
              stopped()
            )
              return undefined;
            const hint = hintKey(root, operation.generation.value!);
            if (hint)
              rememberChunkHint(hint, { revision: m.revision, chunkCount: m.chunkCount, validatedAs: reuseKey });
            let accepted = validatedCatalog(reuseKey);
            trace?.record(accepted ? "catalog.validated.hit" : "catalog.validated.miss");
            if (!accepted) {
              const result = JSON.parse(value) as CatalogResult;
              trace?.record("catalog.decode", 0, fingerprint.byteLength);
              const items = catalogItems(method, result);
              if (
                !Array.isArray(items) ||
                items.length > MAX_CATALOG_TOOLS ||
                "nextCursor" in result ||
                (result.resultType !== undefined && result.resultType !== "complete")
              )
                return undefined;
              const validated = (yield authInvoke(catalogSchema(method)["~standard"], "validate", [result])) as
                | StandardSchemaV1.FailureResult
                | StandardSchemaV1.SuccessResult<CatalogResult>;
              trace?.record("catalog.validate");
              if (stopped() || validated.issues) return undefined;
              accepted = validated.value;
              rememberValidated(reuseKey, accepted, value);
            }
            yield authInvoke(sentSecretsForRequest(ctx.requestScope ?? ctx), "identify", []);
            if (stopped()) return undefined;
            const body = sharing === "private" ? privateBody(accepted, true) : accepted;
            const clean = intake(ctx, method, accepted, true);
            if (
              method === "tools/list" &&
              (clean as ListToolsResult).tools === (body.tools as unknown) &&
              !(hint && chunkHints.get(hint)?.recorded) &&
              queueStoredSearch(ctx, storage, searchKey, {
                fingerprint: m.fingerprint,
                text: value,
                tools: toolsRead((body as ListToolsResult).tools),
              }) &&
              hint
            )
              rememberChunkHint(hint, { revision: m.revision, chunkCount: m.chunkCount, recorded: true });
            trace?.record("catalog.intake");
            trace?.record("catalog.chunks", 0, fingerprint.byteLength, 0, 0, m.chunkCount);
            if (expiredWhenRead || m.expiresAt <= Date.now()) {
              trace?.record("catalog.cache.expired");
              if (method === "tools/list" && (!staleTools || staleTools.manifest.fetchedAt < m.fetchedAt))
                staleTools = { result: clean as ListToolsResult, manifest: m };
              return undefined;
            }
            trace?.record("catalog.cache.hit");
            observeCatalogFetch(ctx, m.fetchedAt, method);
            observeCatalogExpiry(ctx, method, clean.ttlMs, m.expiresAt);
            decided.served = true;
            const entry = {
              get value() {
                return JSON.stringify(clean);
              },
              stamp: m.stamp,
              expiresAt: m.expiresAt,
              scope: m.scope,
            };
            if (method === "tools/list") servedListings.set(entry, clean as ListToolsResult);
            return entry;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (decided.root && !decided.served) decided.listing?.missed.add(decided.root);
                if (decided.root)
                  releaseHintedChunks(
                    reads,
                    storage,
                    hintedGroup(storage, connectorId, configHash),
                    key.method,
                    decided.root,
                    decided.served === true,
                  );
              }),
            ),
          );
        }),
        set: requestOwnerMethod(
          (
            key: CacheKey,
            entry: {
              value: string;
              expiresAt?: number;
              scope?: "public" | "private";
            },
          ) =>
            authFlow<number>(function* () {
              const operation = capture();
              const { ctx, stopped, io } = operation;
              const trace = traceFor(ctx.requestScope);
              const refuse = (reason: "zero_ttl" | "partial" | "expired" | "fenced" | "ended") => {
                trace?.record(`catalog.store.refused.${reason}`);
                return 0;
              };
              const root = (yield authCall(address, [key, operation])) as string | undefined;
              if (stopped()) return refuse("ended");
              if (!root) return refuse("fenced");
              operation.listing?.manifests?.delete(root);
              operation.listing?.missed.delete(root);
              const result = JSON.parse(entry.value) as CatalogResult;
              const method = key.method as CatalogMethod;
              if (catalogTtlMs(ctx, result.ttlMs, method) === 0) {
                if (!stopped() && ((yield authCall(namespace, [operation])) as string | undefined) && !stopped())
                  (yield authCall(io, [
                    requestOwnerMethod(() => authStorage(storage, "delete", [root]) as Effect.Effect<void, unknown>),
                  ])) as void;
                if (method === "tools/list") (yield authCall(liftFence, [operation])) as void;
                return refuse("zero_ttl");
              }
              if (
                !Array.isArray(catalogItems(method, result)) ||
                "nextCursor" in result ||
                (result.resultType !== undefined && result.resultType !== "complete")
              )
                return refuse("partial");
              const value = JSON.stringify(intake(ctx, method, result));
              const fingerprint = (yield authCall(fingerprintSerializedCatalog, [value])) as {
                fingerprint: string;
                byteLength: number;
              };
              const expiresAt = Math.min(
                entry.expiresAt ?? Date.now(),
                (catalogFetchedAt(ctx, method) ?? Date.now()) + catalogTtlMs(ctx, result.ttlMs, method),
              );
              if (stopped()) return refuse("ended");
              if (expiresAt <= Date.now()) return refuse("expired");
              if (!((yield authCall(namespace, [operation])) as string | undefined)) return refuse("fenced");
              if (stopped()) return refuse("ended");
              const revision = crypto.randomUUID();
              const bytes = new TextEncoder().encode(value);
              const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
              let offset = 0;
              let chunkCount = 0;
              const ttlSeconds = () =>
                Math.max(0.001, (expiresAt + (method === "tools/list" ? STALE_DISCOVERY_MS : 0) - Date.now()) / 1000);
              while (offset < bytes.length) {
                if (stopped()) return refuse("ended");
                if (expiresAt <= Date.now()) return refuse("expired");
                let end = Math.min(offset + MAX_CATALOG_CHUNK_BYTES, bytes.length);
                while (end < bytes.length && (bytes[end]! & 192) === 128) end--;
                const chunk = responseCacheKeys.chunk(root, revision, chunkCount++);
                (yield authCall(io, [
                  requestOwnerMethod(
                    () =>
                      authStorage(storage, "set", [
                        chunk,
                        decoder.decode(bytes.subarray(offset, end)),
                        { ttlSeconds: ttlSeconds() },
                      ]) as Effect.Effect<void, unknown>,
                  ),
                ])) as void;
                if (stopped()) return refuse("ended");
                offset = end;
              }
              for (let attempt = 0; attempt < 16; attempt++) {
                if (stopped()) return refuse("ended");
                if (expiresAt <= Date.now()) return refuse("expired");
                const current: BesideFence = { key: root };
                if (!((yield authCall(namespace, [operation, false, current])) as string | undefined))
                  return refuse("fenced");
                if (stopped()) return refuse("ended");
                const previous =
                  current.value !== undefined
                    ? current.value
                    : ((yield authCall(io, [
                        requestOwnerMethod(
                          () => authStorage(storage, "get", [root]) as Effect.Effect<string | null, unknown>,
                        ),
                      ])) as string | null);
                if (stopped()) return refuse("ended");
                if (expiresAt <= Date.now()) return refuse("expired");
                const stamp = Math.max(Date.now(), (manifest(previous)?.stamp ?? 0) + 1, lastStamp + 1);
                const m: Manifest = {
                  stamp,
                  expiresAt,
                  fetchedAt: catalogFetchedAt(ctx, method) ?? Date.now(),
                  scope: sharing === "shared" && result.cacheScope === "public" ? "public" : "private",
                  revision,
                  chunkCount,
                  fingerprint: fingerprint.fingerprint,
                };
                const published = (yield authCall(io, [
                  requestOwnerMethod(
                    () =>
                      authStorage(storage, "compareAndSet", [
                        root,
                        previous,
                        JSON.stringify(m),
                        { ttlSeconds: ttlSeconds() },
                      ]) as Effect.Effect<boolean, unknown>,
                  ),
                ])) as boolean;
                if (stopped()) return refuse("ended");
                if (published) {
                  lastStamp = stamp;
                  const hint = hintKey(root, operation.generation.value!);
                  if (hint) rememberChunkHint(hint, { revision, chunkCount });
                  const superseded = manifest(previous);
                  if (superseded && superseded.revision !== revision) {
                    try {
                      for (let index = 0; index < superseded.chunkCount && !stopped(); index++)
                        (yield authCall(io, [
                          requestOwnerMethod(
                            () =>
                              authStorage(storage, "delete", [
                                responseCacheKeys.chunk(root, superseded.revision, index),
                              ]) as Effect.Effect<void, unknown>,
                          ),
                        ])) as void;
                    } catch (error) {
                      if (!stopped())
                        logFailure(
                          ctx.logger,
                          "catalog chunk cleanup failed",
                          failureRecord({ connector: connectorId }, error),
                        );
                    }
                  }
                  if (method === "tools/list") (yield authCall(liftFence, [operation])) as void;
                  if (method === "tools/list")
                    queueStoredSearch(ctx, storage, responseCacheKeys.search(root), {
                      fingerprint: fingerprint.fingerprint,
                      text: value,
                      tools: toolsOf(value),
                    });
                  trace?.record("catalog.store", 0, bytes.length, 0, 0, chunkCount);
                  return stamp;
                }
              }
              throw new Error("Catalog cache publication is busy.");
            }),
        ),
        delete: requestOwnerMethod((key: CacheKey) =>
          authFlow<void>(function* () {
            const operation = capture();
            const root = (yield authCall(address, [key, operation])) as string | undefined;
            if (root && !operation.stopped()) {
              operation.listing?.manifests?.delete(root);
              (yield authInvoke(operation, "io", [
                requestOwnerMethod(() => authStorage(storage, "delete", [root]) as Effect.Effect<void, unknown>),
              ])) as void;
            }
          }),
        ),
        evict: requestOwnerMethod((method: string) =>
          authFlow<void>(function* () {
            if (isCatalogMethod(method)) (yield authInvoke(store, "clear", [])) as void;
          }),
        ),
        clear: requestOwnerMethod(() =>
          authFlow<void>(function* () {
            const operation = capture();
            if (!operation.stopped())
              (yield authInvoke(operation, "io", [
                requestOwnerMethod(
                  () => authCall(invalidateCatalogCache, [storage, connectorId]) as Effect.Effect<void, unknown>,
                ),
              ])) as void;
          }),
        ),
      };
      try {
        const { stopped, io } = capture({ ctx, generation: connectionGeneration, ended: false, missed: new Set() });
        if (!connectionless && !stopped()) {
          const current = (yield authCall(io, [requestOwnerMethod(() => generationRead(true))])) as string | null;
          if (!stopped()) connectionGeneration.value = current ?? crypto.randomUUID();
        }
      } catch (error) {
        unavailable = true;
        logFailure(ctx.logger, "catalog read failed", failureRecord({ connector: connectorId }, error));
      }
      // Upstream: https://developers.cloudflare.com/workers/observability/errors/ workerd refuses I/O on behalf of a different request, so a queued listing awaits a Promise turn in its own caller's request
      let tail = Promise.resolve();
      let pinned = pinnedIdentity;
      const withListing = requestOwnerMethod(
        <T>(listingCtx: ConnectorContext, read: () => Promise<T>, bound?: Partial<ListingBinding>) =>
          authFlow<T>(function* () {
            const previous = tail;
            let release!: () => void;
            tail = new Promise<void>((resolve) => {
              release = resolve;
            });
            let entered = false;
            try {
              yield authValue(() => previous);
              entered = true;
              if (scope.closed || connectionSignal?.aborted)
                throw new ConnectorCallError("connector_call_failed", "Catalog cache scope ended.");
              if (listingCtx.signal?.aborted) throw listingCtx.signal.reason;
              if (policy && serviceFor(listingCtx, CatalogPolicy) === undefined)
                setViewService(listingCtx, CatalogPolicy, policy);
              const listing: Listing = { ctx: listingCtx, generation: {}, ended: false, missed: new Set() };
              active = listing;
              staleTools = undefined;
              const operation = capture();
              try {
                if (bound && "credentialIdentity" in bound) listing.credentialIdentity = bound.credentialIdentity;
                else if (pinned !== undefined) {
                  listing.credentialIdentity = pinned;
                  pinned = undefined;
                } else if (resolveCredentialIdentity)
                  listing.credentialIdentity = yield authInvoke<string>(operation, "io", [resolveCredentialIdentity]);
                if (bound?.fence !== undefined) listing.fence = bound.fence;
                if (bound?.generationStored !== undefined) {
                  listing.generationStored = bound.generationStored;
                  listing.generation.value = bound.generation;
                } else if (!operation.stopped()) {
                  try {
                    const stored = (yield authInvoke<string | null>(operation, "io", [
                      requestOwnerMethod(() => generationRead(true)),
                    ])) as string | null;
                    const generation = stored ?? crypto.randomUUID();
                    listing.generationStored = stored !== null;
                    listing.generation.value = generation;
                    connectionGeneration.value = generation;
                  } catch (error) {
                    if (operation.stopped()) throw error;
                    unavailable = true;
                    logFailure(
                      listingCtx.logger,
                      "catalog read failed",
                      failureRecord({ connector: connectorId }, error),
                    );
                  }
                }
                const result = yield authCall<T>(read, []);
                markCatalogGeneration(listingCtx.requestScope, connectorId, listing.generation.value);
                return result;
              } finally {
                listing.ended = true;
                active = undefined;
              }
            } finally {
              if (entered) release();
              else void previous.then(release);
            }
          }),
      );
      const bindListing = requestOwnerMethod(
        (listingCtx: ConnectorContext, pinned?: Pick<ListingBinding, "credentialIdentity">, readFence = false) =>
          authCall<ListingBinding>(withListing, [
            listingCtx,
            requestOwnerMethod(() =>
              authFlow<ListingBinding>(function* () {
                const operation = capture();
                if (readFence) (yield authCall(readListingFence, [operation])) as void;
                const listing = operation.listing!;
                return {
                  credentialIdentity: listing.credentialIdentity,
                  generation: listing.generation.value,
                  generationStored: listing.generationStored ?? false,
                  fence: listing.fence,
                };
              }),
            ),
            pinned,
          ]),
      );
      const freshTools = requestOwnerMethod(() =>
        authFlow<ListToolsResult | undefined>(function* () {
          if (!active?.generationStored) return undefined;
          const read = (slot: string) =>
            authInvoke<CacheEntry | undefined>(store, "get", [
              { method: "tools/list", params: "", partition: JSON.stringify(["", slot]) },
            ]);
          let entry = (yield read(partition)) as CacheEntry | undefined;
          if (entry === undefined && sharing === "shared") {
            const shared = (yield read("")) as CacheEntry | undefined;
            entry = shared?.scope === "public" ? shared : undefined;
          }
          if (entry?.expiresAt === undefined || !(entry.expiresAt > Date.now())) return undefined;
          return servedListings.get(entry);
        }),
      );
      const cachedTools = requestOwnerMethod((listingCtx: ConnectorContext) =>
        authCall<ListToolsResult | undefined>(withListing, [listingCtx, freshTools]),
      );
      const peekTools = requestOwnerMethod((listingCtx: ConnectorContext, serverIdentity = "") =>
        authCall<CatalogPeekEntry | undefined>(withListing, [
          listingCtx,
          requestOwnerMethod(() =>
            authFlow<CatalogPeekEntry | undefined>(function* () {
              const ranksOnly = readsSearchRecord(listingCtx);
              if (ranksOnly) wantStoredSearches(listingCtx);
              if (!active?.generationStored) return undefined;
              active.ranksOnly = ranksOnly;
              const read = (slot: string) =>
                authInvoke<CacheEntry | undefined>(store, "get", [
                  { method: "tools/list", params: "", partition: JSON.stringify([serverIdentity, slot]) },
                ]);
              let entry = (yield read(partition)) as CacheEntry | undefined;
              let stale = staleTools;
              if (entry === undefined && sharing === "shared") {
                staleTools = undefined;
                const shared = (yield read("")) as CacheEntry | undefined;
                entry = shared?.scope === "public" ? shared : undefined;
                const sharedStale = latestStaleTools();
                if (
                  sharedStale?.manifest.scope === "public" &&
                  (!stale || stale.manifest.fetchedAt < sharedStale.manifest.fetchedAt)
                )
                  stale = sharedStale;
              }
              if (entry?.expiresAt !== undefined && entry.expiresAt > Date.now()) {
                const result = servedListings.get(entry);
                if (!result) return undefined;
                return {
                  result,
                  search: searchTools.get(result),
                  fetchedAt: catalogFetchedAt(listingCtx) ?? Date.now(),
                  expiresAt: entry.expiresAt,
                };
              }
              const operation = capture();
              if (
                !stale ||
                !((yield authCall(staleAllowed, [operation])) as boolean) ||
                stale.manifest.expiresAt + STALE_DISCOVERY_MS <= Date.now()
              )
                return undefined;
              return {
                result: stale.result,
                search: searchTools.get(stale.result),
                fetchedAt: stale.manifest.fetchedAt,
                expiresAt: stale.manifest.expiresAt,
              };
            }),
          ),
        ]),
      );
      const writeFence = requestOwnerMethod((operation: CacheOperation) =>
        authFlow<void>(function* () {
          const { listing, stopped, io } = operation;
          if (!listing || stopped()) return;
          try {
            const generation = listing.generationStored
              ? listing.generation.value
              : ((yield authCall(io, [requestOwnerMethod(() => generationRead(false))])) as string | null);
            if (!generation || stopped()) return;
            const key = (yield authCall(fenceKey, [operation, generation])) as string;
            (yield authCall(io, [
              requestOwnerMethod(
                () =>
                  authStorage(storage, "set", [
                    key,
                    crypto.randomUUID(),
                    { ttlSeconds: CATALOG_FENCE_TTL_SECONDS },
                  ]) as Effect.Effect<void, unknown>,
              ),
            ])) as void;
          } catch (error) {
            if (!stopped())
              logFailure(ctx.logger, "catalog fence failed", failureRecord({ connector: connectorId }, error));
          }
        }),
      );
      const fenceListing = requestOwnerMethod(() => authCall<void>(writeFence, [capture()]));
      const fenceTools = requestOwnerMethod((listingCtx: ConnectorContext, bound: ListingBinding) =>
        authCall<void>(withListing, [
          listingCtx,
          requestOwnerMethod(() => authCall<void>(writeFence, [capture()])),
          bound,
        ]),
      );
      const captureFence = requestOwnerMethod(() =>
        authFlow<void>(function* () {
          const operation = capture();
          try {
            (yield authCall(readListingFence, [operation])) as void;
          } catch (error) {
            if (!operation.stopped())
              logFailure(ctx.logger, "catalog fence failed", failureRecord({ connector: connectorId }, error));
          }
        }),
      );
      const fallbackTools = requestOwnerMethod((fresh?: CacheEntry) =>
        authFlow<ListToolsResult | undefined>(function* () {
          const operation = capture();
          const freshResult = fresh && servedListings.get(fresh);
          const retained =
            freshResult && fresh.expiresAt !== undefined
              ? {
                  result: freshResult,
                  fetchedAt: catalogFetchedAt(operation.ctx) ?? Date.now(),
                  expiresAt: fresh.expiresAt,
                }
              : staleTools && {
                  result: staleTools.result,
                  fetchedAt: staleTools.manifest.fetchedAt,
                  expiresAt: staleTools.manifest.expiresAt,
                };
          if (
            !retained ||
            !((yield authCall(staleAllowed, [operation])) as boolean) ||
            retained.expiresAt + STALE_FALLBACK_MS <= Date.now()
          )
            return;
          const { result, fetchedAt, expiresAt } = retained;
          observeCatalogFetch(operation.ctx, fetchedAt);
          observeCatalogExpiry(
            operation.ctx,
            "tools/list",
            typeof result.ttlMs === "number" ? result.ttlMs : 0,
            expiresAt,
            true,
          );
          return result;
        }),
      );
      return {
        intake,
        completeCatalogRefresh,
        fallbackTools,
        cachedTools,
        freshTools,
        peekTools,
        bindListing,
        captureFence,
        fenceListing,
        fenceTools,
        responseCacheStore: store,
        cachePartition: partition,
        defaultCacheTtlMs: policy?.defaultTtlMs ?? CONFIG_DEFAULTS.discovery.catalogTtlSeconds * 1000,
        withListing,
        currentContext: () => active?.ctx ?? ctx,
      };
    }),
);

function isCatalogMethod(method: string): method is CatalogMethod {
  return method === "tools/list" || method === "resources/list" || method === "resources/templates/list";
}

interface CustomCatalogCache {
  cache: Awaited<ReturnType<typeof catalogClientOptions>>;
  key: CacheKey;
  auth: string;
}
/** A custom listing's ticket: the slot and fence it was dispatched under. */
export interface CustomCatalogListing extends CustomCatalogCache {
  bound: ListingBinding;
}
function customCatalogCache(ctx: ConnectorContext, connectorId: string) {
  return runEdge(authProgram<CustomCatalogCache>(customCatalogCacheNative, [ctx, connectorId]));
}
const customCatalogAuth = authMethod((ctx: ConnectorContext) =>
  authFlow<string>(function* () {
    const credential = (yield authValue(() => ctx.credential?.getAll())) as
      | ConnectorCredentialValues
      | null
      | undefined;
    const forwarded = ctx.forwardedCredential;
    if (forwarded)
      return (yield authCall(secretDigest, [
        ctx,
        JSON.stringify([credential ?? null, forwarded.kind, forwarded.token]),
      ])) as string;
    return credential == null
      ? (
          (yield authCall(fingerprintSerializedCatalog, ["null"])) as {
            fingerprint: string;
            byteLength: number;
          }
        ).fingerprint
      : ((yield authCall(secretDigest, [ctx, JSON.stringify(credential)])) as string);
  }),
);
const customCatalogCacheNative = /* @__PURE__ */ registerAuth(
  customCatalogCache,
  (ctx: ConnectorContext, connectorId: string) =>
    authFlow<CustomCatalogCache>(function* () {
      const auth = (yield authCall(customCatalogAuth, [ctx])) as string;
      const cache = (yield authCall(catalogClientOptions, [ctx, connectorId, "custom-connector", auth])) as Awaited<
        ReturnType<typeof catalogClientOptions>
      >;
      const key: CacheKey = {
        method: "tools/list",
        partition: JSON.stringify(["custom-connector", cache.cachePartition]),
      };
      return { cache, key, auth };
    }),
);
/**
 * Before a custom listing dispatches: only an authenticated owner may retain a
 * complete private fallback, and unscoped/operator reads start no cache I/O.
 * Its answer is recorded against this ticket, never a later read of the store.
 */
export function bindCustomCatalogListing(
  ctx: ConnectorContext,
  connectorId: string,
): Promise<CustomCatalogListing | undefined> {
  return runEdge(authProgram<CustomCatalogListing | undefined>(bindCustomCatalogListingNative, [ctx, connectorId]));
}
const bindCustomCatalogListingNative = /* @__PURE__ */ registerAuth(
  bindCustomCatalogListing,
  (ctx: ConnectorContext, connectorId: string) =>
    authFlow<CustomCatalogListing | undefined>(function* () {
      if (!catalogTtlMs(ctx, undefined) || !callerOf(ctx)?.authenticated) return;
      const custom = (yield authCall(customCatalogCache, [ctx, connectorId])) as CustomCatalogCache;
      const bound = (yield authInvoke(custom.cache, "bindListing", [ctx, undefined, true])) as ListingBinding;
      return { ...custom, bound };
    }),
);
/** Custom listings always fetch; the ticket says whether and where one is retained. */
export function storeCustomCatalogFallback(
  ctx: ConnectorContext,
  tools: readonly ToolDef[],
  listing: CustomCatalogListing | undefined,
): Promise<void> {
  return runEdge(authProgram<void>(storeCustomCatalogFallbackNative, [ctx, tools, listing]));
}
const storeCustomCatalogFallbackNative = /* @__PURE__ */ registerAuth(
  storeCustomCatalogFallback,
  (ctx: ConnectorContext, tools: readonly ToolDef[], listing: CustomCatalogListing | undefined) =>
    authFlow<void>(function* () {
      const ttlMs = catalogTtlMs(ctx, undefined);
      observeCatalogFetch(ctx, Date.now());
      observeCatalogExpiry(ctx, "tools/list", ttlMs);
      if (!ttlMs || !listing) return;
      if (((yield authCall(customCatalogAuth, [ctx])) as string) !== listing.auth) return;
      const { cache, key, bound } = listing;
      (yield authInvoke(cache, "withListing", [
        ctx,
        authMethod(() =>
          authFlow<void>(function* () {
            const result = catalogIntake(ctx, {
              tools: tools.map((tool: ToolDef) => ({
                ...tool,
                inputSchema: tool.inputSchema ?? { type: "object" },
              })) as ListToolsResult["tools"],
              ttlMs,
              cacheScope: "private",
            });
            (yield authInvoke(cache.responseCacheStore!, "set", [
              key,
              {
                value: JSON.stringify(result),
                expiresAt: catalogExpiry(ctx)!.expiresAt,
                scope: "private",
              },
            ])) as number;
          }),
        ),
        bound,
      ])) as void;
    }),
);
/** A custom connector's retained catalog, for discovery only. Same owner rule as its fallback. */
export function customCatalogPeek(
  ctx: ConnectorContext,
  connectorId: string,
): Promise<ConnectorCatalogPeek | undefined> {
  return runEdge(authProgram<ConnectorCatalogPeek | undefined>(customCatalogPeekNative, [ctx, connectorId]));
}
const customCatalogPeekNative = /* @__PURE__ */ registerAuth(
  customCatalogPeek,
  (ctx: ConnectorContext, connectorId: string) =>
    authFlow<ConnectorCatalogPeek | undefined>(function* () {
      if (!callerOf(ctx)?.authenticated) return;
      const { cache } = (yield authCall(customCatalogCache, [ctx, connectorId])) as CustomCatalogCache;
      const entry = (yield authInvoke(cache, "peekTools", [ctx, "custom-connector"])) as CatalogPeekEntry | undefined;
      if (entry?.search) return carryRankedPeek({ ...entry, tools: entry.search });
      return entry
        ? { tools: entry.result.tools as ToolDef[], fetchedAt: entry.fetchedAt, expiresAt: entry.expiresAt }
        : undefined;
    }),
);
/**
 * A custom connector's refusal. It reads its own credential, by any route, so
 * only one unchanged since the ticket identifies what was refused: that
 * catalog stands in for nothing until a listing succeeds. A change, or a failed
 * read, leaves it unknown, so every catalog retained for this connector goes.
 */
export function fenceCustomCatalog(
  ctx: ConnectorContext,
  connectorId: string,
  listing: CustomCatalogListing,
): Promise<void> {
  return runEdge(authProgram<void>(fenceCustomCatalogNative, [ctx, connectorId, listing]));
}
const fenceCustomCatalogNative = /* @__PURE__ */ registerAuth(
  fenceCustomCatalog,
  (ctx: ConnectorContext, connectorId: string, listing: CustomCatalogListing) =>
    authFlow<void>(function* () {
      const current = (yield (authCall(customCatalogAuth, [ctx]) as Effect.Effect<string, unknown>).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      )) as string | undefined;
      if (current === listing.auth) (yield authInvoke(listing.cache, "fenceTools", [ctx, listing.bound])) as void;
      else
        (yield authCall(invalidateCatalogCache, [
          serviceFor(ctx, CatalogPolicy)?.storage ?? ctx.storage,
          connectorId,
        ])) as void;
    }),
);
export function customCatalogFallback(ctx: ConnectorContext, connectorId: string): Promise<ToolDef[] | undefined> {
  return runEdge(authProgram<ToolDef[] | undefined>(customCatalogFallbackNative, [ctx, connectorId]));
}
const customCatalogFallbackNative = /* @__PURE__ */ registerAuth(
  customCatalogFallback,
  (ctx: ConnectorContext, connectorId: string) =>
    authFlow<ToolDef[] | undefined>(function* () {
      if (!callerOf(ctx)?.authenticated) return;
      const { cache, key } = (yield authCall(customCatalogCache, [ctx, connectorId])) as CustomCatalogCache;
      return (yield authInvoke(cache, "withListing", [
        ctx,
        authMethod(() =>
          authFlow<ToolDef[] | undefined>(function* () {
            const fresh = (yield authInvoke(cache.responseCacheStore!, "get", [key])) as CacheEntry | undefined;
            return ((yield authInvoke(cache, "fallbackTools", [fresh])) as ListToolsResult | undefined)?.tools as
              | ToolDef[]
              | undefined;
          }),
        ),
      ])) as ToolDef[] | undefined;
    }),
);
