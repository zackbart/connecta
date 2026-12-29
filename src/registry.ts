import { wrapViewCredentials } from "./runtime/call.js";
import { META_ROUTES } from "./agent-routes.js";
import { sha256Hex } from "./bytes.js";
import { catalogRevision } from "./catalog-revision.js";
import { authCall, authInvoke } from "./auth/native.js";
import { Clock, Duration, Effect, Random } from "effect";
import { activityRequest } from "./activity-request.js";
import type { CatalogDriftActivityContext } from "./activity.js";
import {
  aggregateCallAdmissionSnapshots,
  ConnectorCallAdmissionController,
  type CallAdmissionPermit,
  type ConnectorCallAdmissionSnapshot,
} from "./call-admission.js";
import {
  attachCatalogCache,
  catalogExpiry,
  catalogFetchedAt,
  bindCustomCatalogListing,
  customCatalogFallback,
  customCatalogPeek,
  fenceCustomCatalog,
  invalidateCatalogCache,
  observeUncachedCatalogRefresh,
  retainedCatalogIdentity,
  STALE_FALLBACK_MS,
  storeCustomCatalogFallback,
  type CatalogToolFingerprint,
  type CustomCatalogListing,
} from "./catalog-cache.js";
import {
  carryCatalogFreshness,
  markCatalogFallback,
  markCatalogFreshness,
  markCatalogStale,
} from "./catalog-freshness.js";
import { LiveCatalogListing, SearchRecordRead } from "./catalog-policy.js";
import { rankedPeekOf } from "./stored-search.js";
import { foldedName } from "./catalog.js";
import { MAX_CATALOG_TOOLS, MAX_SERIALIZED_CATALOG_BYTES } from "./catalog-limits.js";
import { CONFIG_DEFAULTS } from "./config-defaults.js";
import { usesCallerIdentity, type ConnectorCaller } from "./connector-caller.js";
import { ConfigError } from "./config-schema.js";
import { ACCOUNT } from "./provider.js";
import { connectorAdmits, type Member } from "./membership.js";
import { grantGroups, grantOwnerOf } from "./oauth-grant-owner.js";
import { forwardsPrincipal } from "./request-principal.js";
import { attachForwardedCredential, forwardedCredentialFor, validForwardableKind } from "./forwarded-credential.js";
import { canonicalJson } from "./canonical-json.js";
import type { CredentialVault } from "./credential-contract.js";
import { storedCredentialShape } from "./credential-rules.js";
import { ConnectorCallError, isAccessRefusal } from "./errors.js";
import { attachOAuthPartition, oauthPartitionIdle } from "./oauth-partition.js";
import { attachOAuthSealer, vaultOAuthSealer } from "./oauth-sealing.js";
import { boundedStatus, failureRecord, failureStatus, logFailure, ownStatus } from "./operator-record.js";
import { ObservedOutputSchemas } from "./result-shapes.js";
import {
  ContinuationBinding,
  OperationCredentials,
  ContinuationStorage,
  DownstreamResponseBytes,
  operationView,
  setViewService,
  duringViewEffect,
} from "./runtime/call.js";
import { getNativeStorage, hasNativeStorage, registerNativeStorage } from "./runtime/native-storage.js";
import { observeStorageWrites } from "./runtime/request-reads.js";
import { attachStorageDigestKey, hasStorageDigestKey } from "./storage-digest.js";
import { requestReads } from "./runtime/request-scope.js";
import { candidateIn, readStoredCredential, storedFields } from "./credential-reads.js";
import { resolveCredential, unresolvableBinding } from "./secret-resolution.js";
import type { SecretSources } from "./secret-source.js";
import { provideRegistryPrograms, registryEdgeProgram, registryProgram } from "./runtime/registry.js";
import { causeError, runEdge } from "./runtime/run.js";
import { Storage } from "./runtime/services.js";
import { SharedRead } from "./runtime/shared-read.js";
import {
  runOnPartition,
  storageCompareAndSet,
  storageDelete,
  storageGet,
  storageGetMany,
  storageSet,
  storageList,
} from "./runtime/storage.js";
import { redactCatalog, sentSecretsFor, sentSecretsForRequest } from "./sent-secrets.js";
import { GUIDE_SUMMARY_LENGTH, normalizeGuideSummary, connectorGuide, undecoratedGuideSummary } from "./skills.js";
import {
  CATALOG_REFRESH_COOLDOWN_MS,
  catalogRefreshKeys,
  jsonCodec,
  OAUTH_HANDOFF_TTL_SECONDS,
  oauthHandoffKeys,
  resultKeys,
  scopes,
  stashExpiryKeys,
  stashLedgerKeys,
} from "./storage/keys.js";
import { assertStaticToolNames, hasControlCharacters, keyPath, quotedForLogLine } from "./tool-name.js";
import { deepFreeze, isImmutable, sameData } from "./immutable-data.js";
import { assertListedHeaderDeclarations, hasInvalidHeaderDeclaration } from "./header-declarations.js";
import {
  carryToolClassification,
  classifyTool,
  snapshotTool,
  sourceClassification,
  sourceDeclaresWrite,
  type ClassificationOverride,
} from "./tool-safety.js";
import type {
  AuthenticatedIdentity,
  CatalogAccessObservation,
  Connector,
  ConnectorCatalogPeek,
  ConnectorContext,
  ConnectorStatus,
  KVStorage,
  Logger,
  ToolDef,
} from "./types.js";
import { isWorkspaceAddress } from "./workspace-address.js";
import { workspaceSubjectOf } from "./workspace-subject.js";
import { bindSkillSources } from "./skill-source-seam.js";
import type { SkillIndexEntry, SkillSource } from "./skill-sources.js";

/** A skill source as a registry view lists it. */
export interface SkillSourceHandle extends Pick<SkillSource, "id" | "description"> {
  /** The longest a reader may cache this source's content, in milliseconds; undefined imposes no limit. */
  readonly cacheTtlMs: number | undefined;
  readonly index: readonly SkillIndexEntry[];
}

const ID_RE = /^[a-z0-9_-]+$/;

const GUIDE_TASK_RE =
  /\b(load|use|when|read|reads|write|writes|search|query|inspect|resolve|list|review|edit|create|update|deploy|paging|reconciliation|accounting)\b/i;

const GUIDE_ACCESS_RE =
  /\b(key|keys|token|tokens|credential|credentials|secret|secrets|scope|scopes|scoped|configured|authenticated|authorized|access|permission|permissions|oauth)\b/i;

function weakGuideSummary(connector: Connector): boolean {
  const derived = undecoratedGuideSummary(connector);
  if (!derived) return false;
  if (derived.source === "heading" || derived.source === "fallback") return true;
  return GUIDE_ACCESS_RE.test(derived.summary) && !GUIDE_TASK_RE.test(derived.summary);
}

const DEFAULT_MAX_RESULT_BYTES = CONFIG_DEFAULTS.calls.maxResultBytes;
const encoder = new TextEncoder();

/**
 * Split `"<connectorId>.<toolName>"` on the first dot. Connector ids contain
 * no dots, so a downstream tool name may. Exported because an address that
 * resolves to nothing is still an address the invocation path has to record
 * activity for — a connector id an agent invented is the most common address
 * mistake, and the one an operator most needs to see.
 */
export function splitAddress(address: string): { connectorId: string; toolName: string } | null {
  const dot = address.indexOf(".");
  if (dot <= 0 || dot === address.length - 1) return null;
  return {
    connectorId: address.slice(0, dot),
    toolName: address.slice(dot + 1),
  };
}

/**
 * Smallest accepted inline-result cap. One byte is pathological but harmless:
 * `alignEndToCharBoundary` widens a window narrower than the codepoint at the
 * offset, so even a 1-byte cap still truncates sanely and still pages. Caps
 * that small already ship in the test suite (4 and 5), so the floor is placed
 * where it excludes only values that are *broken* rather than merely tiny.
 */
export const MIN_MAX_RESULT_BYTES = 1;

/**
 * The one definition of a usable `maxResultBytes`: a finite whole number of at
 * least {@link MIN_MAX_RESULT_BYTES} bytes. Shared by all three intake points
 * — `calls.maxResultBytes`, the per-connector override, and `connecta.result`'s
 * `maxBytes` argument — so a value that is valid at one is valid at all.
 *
 * Everything else is rejected rather than coerced, because each rejected shape
 * silently does something *worse* than the default: `0`/`NaN` serve an empty
 * head (`slice(0, 0)`) and make paging fail to advance, negatives serve a
 * LARGER head than asked for (`slice(0, -1)` counts from the end) while still
 * claiming truncation, and `Infinity` disables the guard with no notice.
 */
export function isValidMaxResultBytes(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_MAX_RESULT_BYTES;
}

/**
 * Resolve a configured cap against the value it inherits, dropping anything
 * `isValidMaxResultBytes` rejects. Construction already refuses an unusable
 * cap (`Registry.assertResultCaps`); the resolution stays total so no call
 * site has to cope with a broken one.
 */
export function resolveMaxResultBytes(value: number | undefined, inherited: number): number {
  return value !== undefined && isValidMaxResultBytes(value) ? value : inherited;
}

const staticCatalogs = new WeakMap<readonly ToolDef[], ToolDef[]>();

function sameTools(live: readonly ToolDef[], copy: readonly ToolDef[]): boolean {
  return (
    sameData(live, copy) &&
    live.every(
      (tool, index) =>
        sourceClassification(tool) === sourceClassification(copy[index]!) &&
        sourceDeclaresWrite(tool) === sourceDeclaresWrite(copy[index]!),
    )
  );
}

function staticFacts(tools: readonly ToolDef[]): ToolDef[] {
  const known = staticCatalogs.get(tools);
  if (known && (isImmutable(tools) || sameTools(tools, known))) return known;
  const facts = tools.map((tool) => deepFreeze(snapshotTool(tool)));
  staticCatalogs.set(tools, markCatalogFreshness(facts, Infinity));
  return facts;
}

const acceptedCatalogs = new WeakMap<readonly ToolDef[], readonly ToolDef[]>();

function acceptedFacts(listed: readonly ToolDef[], redacted: readonly ToolDef[]): ToolDef[] {
  const shared = redacted === listed;
  const known = shared ? acceptedCatalogs.get(listed) : undefined;
  if (known) return [...known];
  const facts = redacted.map(({ classification: _ignored, ...fact }): ToolDef => fact);
  if (
    facts.length > MAX_CATALOG_TOOLS ||
    encoder.encode(JSON.stringify(facts)).byteLength > MAX_SERIALIZED_CATALOG_BYTES
  )
    throw new ConnectorCallError("connector_call_failed", "Downstream catalog exceeds the complete-catalog ceiling.", {
      retryable: false,
    });
  assertListedHeaderDeclarations(facts);
  const accepted = facts.map((fact) => deepFreeze(snapshotTool(fact)));
  if (shared && isImmutable(listed)) acceptedCatalogs.set(listed, accepted);
  return accepted;
}

export interface RegistryOptions {
  /**
   * Each connector's resolved `members` (#1377), keyed by connector id. A
   * connector that declares `members` with no entry here is visible to nobody
   * but management, so an unresolved list never fails open.
   */
  connectorMembers?: ReadonlyMap<string, readonly Member[]> | undefined;
  publicUrl?: string | undefined;
  oauthClientName?: string | undefined;
  classification?: Readonly<Record<string, Readonly<Record<string, ClassificationOverride>>>> | undefined;
  storage: KVStorage;
  /** Internal deployment root, preserved when a personal registry partitions storage. */
  rootStorage?: KVStorage;
  catalogStorage?: KVStorage;
  logger: Logger;
  credentialVault?: CredentialVault | undefined;
  credentialUi?: boolean | undefined;
  /** Internal owner partition used by a personal registry. */
  credentialOwner?: string | undefined;
  /** Internal child registries skip deployment-wide construction warnings. */
  constructionChecks?: boolean | undefined;
  catalogDriftActivity?: Omit<CatalogDriftActivityContext, "logger"> | undefined;
  toolCacheTtlSeconds?: number | undefined;
  catalogMinTtlSeconds?: number | undefined;
  catalogZeroTtlSeconds?: number | undefined;
  catalogMaxTtlSeconds?: number | undefined;
  /**
   * Cap on inline result size before truncation + connecta.result paging. Must be a
   * whole number of bytes >= 1; anything else throws at construction. Default
   * 24_000.
   */
  maxResultBytes?: number | undefined;
  results?: { maxStashBytes?: number; maxStashEntries?: number; downloads?: boolean } | undefined;
  /** Route names every context carries unless a call names its own; meta by default. */
  routes?: import("./types.js").AgentRouteNames | undefined;
  /** The deployment's skill sources, in configuration order. */
  skillSources?: readonly SkillSource[] | undefined;
  /** The deployment's secret sources, by id. */
  secretSources?: SecretSources | undefined;
}

function namespaced(storage: KVStorage, prefix: string): KVStorage {
  const edge: KVStorage = {
    capabilities: storage.capabilities,
    get: (k) => storage.get(prefix + k),
    set: (k, v, o) => storage.set(prefix + k, v, o),
    delete: (k) => storage.delete(prefix + k),
    list: async (keyPrefix) => (await storage.list(prefix + keyPrefix)).map((key) => key.slice(prefix.length)),
    compareAndSet: (k, expected, next, o) => storage.compareAndSet(prefix + k, expected, next, o),
  };
  observeStorageWrites(edge, { storage, prefix });
  return hasNativeStorage(storage)
    ? registerNativeStorage(edge, {
        get: (key) => storageGet(prefix + key).pipe(Effect.provideService(Storage, storage)),
        ...(getNativeStorage(storage)?.getMany
          ? {
              getMany: (keys: readonly string[]) =>
                storageGetMany(keys.map((key) => prefix + key)).pipe(Effect.provideService(Storage, storage)),
            }
          : {}),
        set: (key, value, options) =>
          storageSet(prefix + key, value, options).pipe(Effect.provideService(Storage, storage)),
        delete: (key) => storageDelete(prefix + key).pipe(Effect.provideService(Storage, storage)),
        list: (keyPrefix) =>
          storageList(prefix + keyPrefix).pipe(
            Effect.provideService(Storage, storage),
            Effect.map((keys) => keys.map((key) => key.slice(prefix.length))),
          ),
        compareAndSet: (key, expected, next, options) =>
          storageCompareAndSet(prefix + key, expected, next, options).pipe(Effect.provideService(Storage, storage)),
      })
    : edge;
}

export type ConnectorOperationOptions = Pick<ConnectorContext, "signal" | "timeoutMs" | "defer" | "routes">;

/** `ranksOnly` accepts a catalog's search record, whose tools carry no schemas. */
export type CatalogPeekOptions = ConnectorOperationOptions & { ranksOnly?: boolean };

/**
 * The registry surface a per-connection MCP server consumes: every meta-tool
 * (`src/meta-tools.ts`) and the `execute_code` sandbox bridge (`src/execute.ts`)
 * is typed against THIS, never against the concrete `Registry`.
 *
 * The read-only seam remains useful even without scoped views: meta-tools can
 * consume registry behavior without depending on the concrete implementation
 * or its construction-only methods.
 */
/** Host-admitted identity and endpoint bindings for result paging. */
export interface ResultIdentity {
  pool: string | null;
  subject: string | null;
  principal: string | null;
  endpoint: string;
  origin: string | null;
}

export interface ProgramResultDependency {
  /**
   * Catalog metadata needs visibility, not permission to invoke a write.
   * `"skill-source"` names a skill source in `connector` that must stay visible.
   */
  access?: "catalog" | "skill-source";
  connector: string;
  tool?: string;
  classification: "read" | "write";
}

/** A cached catalog as discovery may list it. */
export interface CatalogPeek {
  /** The catalog as a listing would show it, built on first use; undefined when it cannot be listed. */
  tools: () => ToolDef[] | undefined;
  fetchedAt: number;
  expiresAt: number;
  /** Whether the connector's own cache would serve this now, with no failure to report. */
  fresh: boolean;
  /** Its tools carry no schemas: rank with them, then read the catalog for what is returned. */
  ranksOnly?: boolean;
}

export type CatalogRefresh =
  | { status: "static" }
  | { status: "cooldown"; lastRefreshAgoMs: number; retryAfterMs: number }
  | { status: "refreshed"; tools: ToolDef[]; previous?: ToolDef[] };

async function oauthReturnKey(connectorId: string, state: string, principalKey: string) {
  return oauthHandoffKeys.returnTo(connectorId, await sha256Hex(state), await sha256Hex(principalKey));
}

function claimCatalogRefresh(
  id: string,
): Effect.Effect<Extract<CatalogRefresh, { status: "cooldown" }> | undefined, unknown, Storage> {
  return Effect.gen(function* () {
    const key = catalogRefreshKeys.startedAt(id);
    for (let attempt = 0; attempt < 4; attempt++) {
      const now = Date.now();
      if (yield* storageCompareAndSet(key, null, String(now), { ttlSeconds: CATALOG_REFRESH_COOLDOWN_MS / 1000 }))
        return undefined;
      const held = yield* storageGet(key);
      if (held === null) continue;
      const startedAt = Number(held);
      const lastRefreshAgoMs = Number.isSafeInteger(startedAt)
        ? Math.min(Math.max(0, now - startedAt), CATALOG_REFRESH_COOLDOWN_MS)
        : 0;
      return {
        status: "cooldown" as const,
        lastRefreshAgoMs,
        retryAfterMs: CATALOG_REFRESH_COOLDOWN_MS - lastRefreshAgoMs,
      };
    }
    throw new Error("Catalog refresh claim is busy.");
  });
}

export interface RegistryView {
  credentialUiAvailable(): boolean;
  /** Deployment-wide result-size cap threaded to the meta-tools. */
  readonly maxResultBytes: number;
  /** Whether a stored result can be saved as a file through `download_result`. */
  readonly resultDownloads: boolean;
  listConnectors(): Connector[];
  /** The skill sources this view sees, in configuration order. */
  listSkillSources(): readonly SkillSourceHandle[];
  /** Whole-connector permission for downstream skill files, which have no tool grants. */
  canReadConnectorSkills(id: string): boolean;
  getConnector(id: string): Connector | undefined;
  /** Only whole-connector grants authorize resource reads. */
  getResourceConnector(id: string): Connector | undefined;
  /**
   * Whether this view refuses a write to `toolName` on `connector` before the
   * endpoint's own `readOnly`: the connector is read-only, or the pool serves
   * it read-only (a read-only pool that grants writes, or a pool whose
   * `readOnly` lists it) and the pool's exact `writes` omit the tool. A caller
   * ORs this with the endpoint policy.
   */
  refusesWrite(connector: Connector, toolName: string): boolean;
  resolveAddress(address: string): { connector: Connector; toolName: string } | null;
  getTools(
    id: string,
    baseUrl: string,
    requestScope?: object,
    callOptions?: ConnectorOperationOptions,
  ): Promise<ToolDef[]>;
  /**
   * The newest complete catalog this caller could be listed, classified and
   * filtered as a listing is, from storage alone. For discovery; a call never
   * resolves through it. Undefined for a static catalog or a miss.
   */
  peekCatalog(
    id: string,
    baseUrl: string,
    requestScope?: object,
    callOptions?: CatalogPeekOptions,
  ): Promise<CatalogPeek | undefined>;
  refreshCatalog(
    id: string,
    baseUrl: string,
    requestScope?: object,
    callOptions?: ConnectorOperationOptions,
  ): Promise<CatalogRefresh>;
  contextFor(
    id: string,
    baseUrl: string,
    requestScope?: object,
    callOptions?: ConnectorOperationOptions,
  ): ConnectorContext;
  /** Acquire the connector's shared downstream-call permit. */
  admitCall(id: string, input: { toolName: string; args: unknown; signal?: AbortSignal }): Promise<CallAdmissionPermit>;
  resultsStorage(): KVStorage;
  resultIdentity(): ResultIdentity;
  /** One validation pass: admit once, then check every dependency under that scope. */
  recheckResultAccess(
    dependencies: readonly ProgramResultDependency[],
    classification: "read" | "write",
    signal?: AbortSignal,
  ): Promise<boolean>;
  /**
   * Reserve deployment-wide capacity before writing a paging envelope's chunks.
   * `holdFirst` charges the whole envelope but leaves chunk 0, which makes the
   * result readable, for the caller to write once the result is sealed.
   * `share` books only while the stash holds less than that fraction of its
   * capacity, so a failed run's kept reads never crowd out an oversized result.
   */
  stashResult(
    id: string,
    chunks: readonly string[],
    ttlSeconds: number,
    options?: { readonly holdFirst?: boolean; readonly share?: number },
  ): Promise<boolean>;
  /**
   * Give back a stashed result nobody can name any more. Best effort: a failure
   * leaves it charged until its expiry.
   */
  releaseResult(id: string, chunkCount: number): Promise<void>;
  /**
   * Local declared-vs-stored credential mismatch, with no downstream I/O. With
   * `requestScope`, the read joins that request's read memo.
   */
  credentialDriftFor(id: string, requestScope?: object): Promise<string | undefined>;
  /**
   * Whether the stored credential holds every declared field, a binding
   * counting as present when it could be resolved here. No secret source is
   * asked and no downstream is called.
   */
  credentialReadyFor(id: string, requestScope?: object): Promise<boolean>;
  /** Value-free shape learned from successful calls, never a provider declaration. */
  observedOutputSchema(connectorId: string, definition: ToolDef): ToolDef["outputSchema"] | undefined;
  /** Passively learn one successful unwrapped result; failures stay isolated. */
  observeOutputShape(connectorId: string, definition: ToolDef, value: unknown): void;
  /** Age of the complete cached catalog; null for static or unobserved catalogs. */
  catalogAgeMs(id: string): number | null;
  statusFor(
    id: string,
    baseUrl: string,
    requestScope?: object,
    callOptions?: ConnectorOperationOptions,
  ): Promise<ConnectorStatus>;
  /** Rebuild a status with this partition's latest bounded observations, without probing. */
  withCatalogObservations(id: string, baseUrl: string, status: ConnectorStatus): ConnectorStatus;
  invalidateStored(id: string): Promise<void>;
  /**
   * Bind returned OAuth state to its initiating user for either owner scope.
   * A provider may reuse a pending state, so `returnTo: null` clears the page an earlier start left on it.
   */
  bindOAuthHandoff(
    id: string,
    authorizationUrl: string,
    principalKey?: string,
    returnTo?: string | null,
  ): Promise<void>;
}

/**
 * Connector id → the only tool names this view may see on it. A connector
 * absent from the map is visible whole. Derived from a pool's `tools`
 * addresses at construction; never from caller input.
 */
export type ToolAccess = ReadonlyMap<string, ReadonlySet<string>>;

export interface RegistryScope {
  connectorIds: "all" | readonly string[];
  toolAccess?: ToolAccess;
  writes?: ToolAccess;
  readOnlyConnectors?: ReadonlySet<string>;
  subjectKey?: string;
  principalKey?: string;
  endpoint?: string;
  origin?: string | null;
  currentResultAccess?: RegistryView["recheckResultAccess"];
  /** The admitted caller, readable only by built-in connectors; see connector-caller.ts. */
  caller?: ConnectorCaller;
  /** Operator admission, forwarded only to principal-forwarding remote MCP connectors. */
  operatorCaller?: ConnectorCaller;
  /** Skill source ids this view sees; absent sees none. */
  skillSources?: "all" | readonly string[];
  /**
   * Whom connector `members` are matched against (#1377). Absent, a
   * connector that lists members is hidden. `"management"` keeps every
   * connector, for a maintainer's operator routes and for continuations a
   * member-checked start already admitted; it never reaches an MCP endpoint.
   */
  viewer?: Readonly<AuthenticatedIdentity> | "management";
}

const MAX_PERSONAL_REGISTRIES = 1_024;
const MAX_ABSENT_GRANT_WARNINGS = 1_024;
const STASH_LEDGER_ATTEMPTS = 32;
const STASH_LEDGER_BACKOFF_MS = 4;
const STASH_LEDGER_BACKOFF_CAP_MS = 250;
const STASH_WRITE_TIMEOUT_MS = 30_000;
const STASH_COMPLETION_TIMEOUT_MS = 15_000;
const STASH_TIMEOUT_MS = STASH_WRITE_TIMEOUT_MS + STASH_COMPLETION_TIMEOUT_MS;

const STASH_RELEASE_CONCURRENCY = 16;

function completeStash(effect: Effect.Effect<unknown, unknown, Storage>): Effect.Effect<void, unknown, Storage> {
  return effect.pipe(
    Effect.asVoid,
    Effect.timeoutOrElse({ duration: Duration.millis(STASH_COMPLETION_TIMEOUT_MS), orElse: () => Effect.void }),
    Effect.interruptible,
  );
}

type StashCharge = readonly [reservation: string, bytes: number, expiresAt: number];

function stashCharge(id: string): Effect.Effect<string, unknown> {
  return Effect.tryPromise({ try: () => sha256Hex(id), catch: (error) => error });
}

function stashCharges(raw: string | null): StashCharge[] {
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = jsonCodec.decode(raw);
  } catch {
    return [];
  }
  const entries = (parsed as { v?: unknown; entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) return [];
  return entries.filter(
    (entry): entry is StashCharge =>
      Array.isArray(entry) &&
      entry.length === 3 &&
      typeof entry[0] === "string" &&
      Number.isSafeInteger(entry[1]) &&
      entry[1] >= 0 &&
      Number.isSafeInteger(entry[2]),
  );
}

function liveStashCharges(raw: string | null, now: number): Effect.Effect<StashCharge[], unknown, Storage> {
  return Effect.gen(function* () {
    const live: StashCharge[] = [];
    const expired = new Map<number, boolean>();
    for (const entry of stashCharges(raw)) {
      const deadline = entry[2];
      if (deadline > now) {
        live.push(entry);
        continue;
      }
      let proven = expired.get(deadline);
      if (proven === undefined) {
        const key = stashExpiryKeys.deadline(deadline);
        yield* storageSet(key, "live", { expiresAtMs: deadline });
        proven = (yield* storageGet(key)) === null;
        expired.set(deadline, proven);
      }
      if (!proven) live.push(entry);
    }
    return live;
  });
}

type StashSwap<A> =
  | { readonly status: "applied"; readonly result: A; readonly written?: string | null }
  | { readonly status: "exhausted" };

function swapStashLedger<A>(
  plan: (live: StashCharge[], now: number) => { readonly entries?: StashCharge[]; readonly result: A },
  lastWritten?: string | null,
): Effect.Effect<StashSwap<A>, never, Storage> {
  return Effect.gen(function* () {
    const ledger = stashLedgerKeys.ledger;
    const firstContended = lastWritten === undefined ? 1 : 2;
    for (let attempt = 0; attempt < STASH_LEDGER_ATTEMPTS; attempt++) {
      if (attempt >= firstContended) {
        const window = Math.min(STASH_LEDGER_BACKOFF_CAP_MS, STASH_LEDGER_BACKOFF_MS * 2 ** (attempt - firstContended));
        yield* Effect.sleep(Duration.millis(Math.floor((yield* Random.next) * window) + 1));
      }
      const outcome = yield* Effect.gen(function* () {
        const raw = attempt === 0 && lastWritten !== undefined ? lastWritten : yield* storageGet(ledger);
        const now = yield* Clock.currentTimeMillis;
        const planned = plan(yield* liveStashCharges(raw, now), now);
        if (planned.entries !== undefined) {
          const entries = planned.entries;
          const next = entries.length ? jsonCodec.encode({ v: 1, entries }) : null;
          const expiresAtMs = entries.reduce((latest, entry) => Math.max(latest, entry[2]), entries[0]?.[2] ?? now);
          if (!(yield* storageCompareAndSet(ledger, raw, next, { expiresAtMs }))) return undefined;
          return { status: "applied", result: planned.result, written: next } as const;
        }
        return { status: "applied", result: planned.result } as const;
      }).pipe(Effect.catch(() => Effect.succeed(undefined)));
      if (outcome !== undefined) return outcome;
    }
    return yield* Effect.gen(function* () {
      const raw = yield* storageGet(ledger);
      const now = yield* Clock.currentTimeMillis;
      const planned = plan(yield* liveStashCharges(raw, now), now);
      return planned.entries === undefined
        ? ({ status: "applied", result: planned.result } as const)
        : ({ status: "exhausted" } as const);
    }).pipe(Effect.catch(() => Effect.succeed({ status: "exhausted" } as const)));
  });
}

/**
 * Holds the connector set, resolves addresses, and coalesces tool listings
 * within one request. Remote MCP clients own persisted response caching. Connector failures are isolated: a broken
 * connector surfaces status "error"; the rest keep working.
 */
export class Registry implements RegistryView {
  private readonly connectors = new Map<string, Connector>();
  private readonly callAdmission = new Map<string, ConnectorCallAdmissionController>();
  /** Coalesce listings only within one request and authorization partition. */
  private readonly requestCatalogLoads = new WeakMap<object, Map<string, SharedRead<ToolDef[]>>>();
  private readonly catalogObservedAt = new Map<string, number>();
  /** Last payload-free agent catalog access in this runtime. */
  private readonly catalogAccess = new Map<string, CatalogAccessObservation>();
  /**
   * The override warnings each connector's runtime catalog last produced in
   * this runtime, shared with every personal registry, so one catalog change
   * logs once however many callers and principals read it.
   */
  private overrideReports = new Map<string, string>();
  private readonly observedOutputSchemas: ObservedOutputSchemas;
  /** Result-size guard cap threaded to the meta-tools. */
  readonly maxResultBytes: number;
  readonly resultDownloads: boolean;
  private readonly classification: Readonly<Record<string, Readonly<Record<string, ClassificationOverride>>>>;
  private readonly configuredConnectors: Connector[];
  private readonly personalRegistries = new Map<string, Registry>();
  private readonly grants: ReadonlyMap<string, readonly string[]>;
  private readonly oauthPartition = {};
  private callAdmissionClosed = false;
  /** Bounded FIFO of absent grants already warned about. */
  private readonly warnedAbsentGrants = new Set<string>();
  private readonly skillSources: readonly SkillSourceHandle[];

  constructor(
    connectors: Connector[],
    private readonly opts: RegistryOptions,
  ) {
    this.skillSources = bindSkillSources(
      opts.skillSources ?? [],
      opts.rootStorage ?? opts.storage,
      opts.logger,
      opts.credentialVault,
    );
    this.configuredConnectors = [...connectors];
    const accounts = new Map<string, string>();
    this.observedOutputSchemas = new ObservedOutputSchemas();
    this.maxResultBytes = resolveMaxResultBytes(opts.maxResultBytes, DEFAULT_MAX_RESULT_BYTES);
    this.resultDownloads = opts.results?.downloads ?? CONFIG_DEFAULTS.results.downloads;
    for (const c of connectors) {
      assertStaticToolNames(c.staticTools ?? [], `Connector(${quotedForLogLine(c.id)}).staticTools`);
      for (const tool of c.staticTools ?? []) {
        if (hasInvalidHeaderDeclaration(tool.inputSchema))
          throw new Error(
            `Connector ${quotedForLogLine(c.id)} tool ${quotedForLogLine(tool.name)} has an invalid x-mcp-header declaration: ` +
              "use one per header name, on a string, integer or boolean property of inputSchema.",
          );
      }
      if ("handleRequest" in c) {
        throw new Error(
          `Connector ${quotedForLogLine(c.id)} declares removed handleRequest. ` +
            "Move custom HTTP routes into the deployment's fetch handler.",
        );
      }
      if (!ID_RE.test(c.id)) {
        throw new Error(`Invalid connector id ${quotedForLogLine(c.id)}: must match ${ID_RE.source}`);
      }
      if (this.connectors.has(c.id)) {
        throw new Error(`Duplicate connector id "${c.id}"`);
      }
      if (c.readOnly !== undefined && typeof c.readOnly !== "boolean") {
        throw new Error(`Connector "${c.id}" readOnly must be a boolean.`);
      }
      if (c.authScope !== undefined && c.authScope !== "shared" && c.authScope !== "personal") {
        throw new Error(`Invalid authScope on connector "${c.id}": expected "shared" or "personal"`);
      }
      if (c.account !== undefined) {
        ACCOUNT.parse(c.account, `Connector(${JSON.stringify(c.id)}).account`);
        const { product, label } = c.account;
        const key = JSON.stringify([product, foldedName(label)]);
        const holder = accounts.get(key);
        if (holder !== undefined) {
          throw new ConfigError(
            `Connector(${JSON.stringify(c.id)}).account.label "${label}" is already the ${product} account of connector "${holder}".`,
          );
        }
        accounts.set(key, c.id);
      }
      if (
        c.forwardCaller !== undefined &&
        (typeof c.forwardCaller !== "object" ||
          c.forwardCaller === null ||
          Object.keys(c.forwardCaller).join() !== "kind" ||
          !validForwardableKind(c.forwardCaller.kind))
      ) {
        throw new Error(
          `Connector "${c.id}" forwardCaller must be { kind } naming an inbound credential kind, such as "cloudflare-access".`,
        );
      }
      const configuredGuideSummary =
        typeof c.usageGuide === "object" ? normalizeGuideSummary(c.usageGuide.summary ?? "") : undefined;
      if (configuredGuideSummary !== undefined && configuredGuideSummary.length > GUIDE_SUMMARY_LENGTH) {
        throw new Error(
          `Connector "${c.id}" usageGuide.summary is ` +
            `${configuredGuideSummary.length} characters after whitespace ` +
            `normalization; the discovery bound is ${GUIDE_SUMMARY_LENGTH}. ` +
            "Shorten it or omit it to derive one.",
        );
      }
      if (opts.constructionChecks !== false && connectorGuide(c) !== undefined && weakGuideSummary(c)) {
        opts.logger.warn(
          `Connector "${c.id}" guide needs an actionable summary; say when to load it with usageGuide.summary.`,
        );
      }
      this.connectors.set(c.id, c);
      if (c.callAdmission !== undefined) {
        this.callAdmission.set(c.id, new ConnectorCallAdmissionController(c.id, c.callAdmission));
      }
    }
    this.grants = grantGroups(this.connectors.values());
    this.classification = Object.assign(
      Object.create(null),
      Object.fromEntries(
        Object.entries(opts.classification ?? {}).map(([id, tools]) => [
          id,
          Object.freeze(Object.assign(Object.create(null), tools)),
        ]),
      ),
    );
    Object.freeze(this.classification);
    for (const [id, overrides] of Object.entries(this.classification)) {
      for (const [name, verdict] of Object.entries(overrides)) {
        if (!name || !["read", "read-repeatable", "write", "hidden"].includes(verdict)) {
          throw new Error(
            `${keyPath(keyPath("ConnectaConfig.classification", id), name)}: expected "read", "read-repeatable", "write", or "hidden"`,
          );
        }
      }
      const connector = this.connectors.get(id);
      if (!connector) throw new Error(`ConnectaConfig.classification: unknown connector ${quotedForLogLine(id)}`);
      if (connector.staticTools) this.validateClassification(id, connector.staticTools, overrides);
    }
    this.assertResultCaps(opts.maxResultBytes);
    if (opts.constructionChecks !== false) {
      this.checkConventions(opts.logger);
    }
  }

  personalRegistry(principalKey: string): Registry {
    const existing = this.personalRegistries.get(principalKey);
    if (existing) {
      this.personalRegistries.delete(principalKey);
      this.personalRegistries.set(principalKey, existing);
      return existing;
    }
    if (this.personalRegistries.size >= MAX_PERSONAL_REGISTRIES) {
      const idle = [...this.personalRegistries].find(
        ([, candidate]) =>
          [...candidate.callAdmission.values()].every((admission) => admission.isIdle()) &&
          oauthPartitionIdle(candidate.oauthPartition),
      );
      if (!idle) {
        throw new Error(
          "Personal connector capacity is exhausted; retry after calls, rolling budgets, and catalog refreshes drain.",
        );
      }
      idle[1].closeCallAdmission();
      this.personalRegistries.delete(idle[0]);
    }
    const registry = new Registry(
      this.configuredConnectors.filter((connector) => connector.authScope === "personal"),
      {
        ...this.opts,
        classification: Object.fromEntries(
          Object.entries(this.classification).filter(([id]) => this.connectors.get(id)?.authScope === "personal"),
        ),
        storage: namespaced(this.opts.storage, scopes.principal(principalKey)),
        rootStorage: this.opts.rootStorage ?? this.opts.storage,
        credentialOwner: principalKey,
        catalogStorage: this.opts.catalogStorage ?? this.opts.storage,
        constructionChecks: false,
        skillSources: undefined,
      },
    );
    registry.overrideReports = this.overrideReports;
    if (this.callAdmissionClosed) registry.closeCallAdmission();
    this.personalRegistries.set(principalKey, registry);
    return registry;
  }

  /** Build the only connector view an authenticated request receives. */
  scoped(scope: RegistryScope): RegistryView {
    const requested = scope.connectorIds === "all" ? new Set(this.connectors.keys()) : new Set(scope.connectorIds);
    for (const id of requested) {
      if (!this.connectors.has(id)) {
        throw new Error(`Registry scope names unknown connector "${id}"`);
      }
    }
    return new ScopedRegistryView(this, requested, scope);
  }

  scopedStorage(subjectKey: string): KVStorage {
    return namespaced(this.opts.storage, scopes.subject(subjectKey));
  }

  /**
   * A granted `connector.tool` address the live catalog does not contain is
   * unreachable, which is the fail-closed outcome; this only makes the
   * misconfiguration visible. Remote catalogs load lazily, so construction
   * cannot check it, and a catalog that drifts later cannot widen a grant.
   */
  noteAbsentGrant(connectorId: string, toolName: string): void {
    const key = `${connectorId}.${toolName}`;
    if (this.warnedAbsentGrants.has(key)) return;
    this.warnedAbsentGrants.add(key);
    if (this.warnedAbsentGrants.size > MAX_ABSENT_GRANT_WARNINGS) {
      const oldest = this.warnedAbsentGrants.values().next().value;
      if (oldest !== undefined) this.warnedAbsentGrants.delete(oldest);
    }
    if (hasControlCharacters(toolName)) {
      logFailure(this.opts.logger, "pool tool grant is unreachable", failureRecord({ connector: connectorId }));
      return;
    }
    this.opts.logger.warn(
      `a pool grants ${quotedForLogLine(key)} but connector "${connectorId}" lists no such tool; the grant is unreachable`,
    );
  }

  storeOAuthHandoff(connectorId: string, state: string, principalKey: string): Promise<void> {
    return runEdge(
      registryEdgeProgram(Registry.prototype, this, "storeOAuthHandoff", connectorId, state, principalKey),
    );
  }

  oauthCallbackView(
    connectorId: string,
    state: string | null,
  ): Promise<{
    registry: RegistryView;
    principalKey?: string;
  } | null> {
    return runEdge(registryEdgeProgram(Registry.prototype, this, "oauthCallbackView", connectorId, state));
  }

  oauthReturnTo(connectorId: string, state: string, principalKey: string): Promise<string | null> {
    return runEdge(registryEdgeProgram(Registry.prototype, this, "oauthReturnTo", connectorId, state, principalKey));
  }

  consumeOAuthHandoff(connectorId: string, state: string | null, principalKey: string): Promise<boolean> {
    return runEdge(
      registryEdgeProgram(Registry.prototype, this, "consumeOAuthHandoff", connectorId, state, principalKey),
    );
  }

  /**
   * Refuse an unusable result cap at construction, like every other
   * structural mistake (INV-11). A rejected cap can't be honoured, and
   * honouring it *approximately* is exactly the inversion issue #32 is about;
   * falling back with a warning let a deployment boot on a value nobody
   * chose.
   */
  private assertResultCaps(configured: number | undefined): void {
    if (configured !== undefined && !isValidMaxResultBytes(configured)) {
      throw new Error(
        `ConnectaConfig.calls.maxResultBytes must be a whole number of bytes >= ${MIN_MAX_RESULT_BYTES}.`,
      );
    }
    for (const c of this.connectors.values()) {
      if (c.maxResultBytes !== undefined && !isValidMaxResultBytes(c.maxResultBytes)) {
        throw new Error(
          `Connector "${c.id}" maxResultBytes must be a whole number of bytes >= ` +
            `${MIN_MAX_RESULT_BYTES}; omit it to inherit the deployment-wide cap.`,
        );
      }
    }
  }

  /**
   * Warn once per convention violation at construction time. Static only —
   * never calls listTools() (remote connectors are lazy/network); tool-level
   * checks apply to connectors that expose `staticTools` (i.e. api()).
   */
  private checkConventions(logger: Logger): void {
    for (const c of this.connectors.values()) {
      if (!c.description) {
        logger.warn(
          `[connecta] connector "${c.id}" has no description — add one (convention: "<Service> — <top capabilities>")`,
        );
      }
      for (const t of c.staticTools ?? []) {
        const address = quotedForLogLine(`${c.id}.${t.name}`);
        if (!t.description) {
          logger.warn(
            `[connecta] tool ${address} has no description — add one (convention: imperative one-liner, e.g. "Send an email via Resend")`,
          );
        }
        if (!t.inputSchema) {
          logger.warn(
            `[connecta] tool ${address} has no inputSchema — add one (convention: { type: "object" } with a description on every property)`,
          );
        }
      }
    }
  }

  listConnectors(): Connector[] {
    return [...this.connectors.values()];
  }

  listSkillSources(): readonly SkillSourceHandle[] {
    return this.skillSources;
  }

  /** A connector's resolved `members`, or undefined when it lists none. */
  connectorMembers(id: string): readonly Member[] | undefined {
    if (this.connectors.get(id)?.members === undefined) return undefined;
    return this.opts.connectorMembers?.get(id) ?? [];
  }

  /**
   * Whether a connector's `members` let this viewer see it (#1377). A
   * connector without members is visible to whoever its endpoint admits.
   */
  connectorAdmits(id: string, viewer: RegistryScope["viewer"]): boolean {
    if (viewer === "management") return true;
    return connectorAdmits(this.connectorMembers(id), viewer);
  }

  getConnector(id: string): Connector | undefined {
    return this.connectors.get(id);
  }

  /** The connector whose downstream OAuth grant `id` uses: itself unless another owns it. */
  grantOwner(id: string): string {
    const connector = this.connectors.get(id);
    return (connector && grantOwnerOf(connector)) ?? id;
  }

  /** The other connectors that use the grant `id` owns. */
  grantMembers(id: string): readonly string[] {
    return this.grants.get(id) ?? [];
  }

  getResourceConnector(id: string): Connector | undefined {
    return this.getConnector(id);
  }

  refusesWrite(connector: Connector): boolean {
    return connector.readOnly === true;
  }

  canReadConnectorSkills(id: string): boolean {
    return this.connectors.has(id);
  }

  contextFor(
    id: string,
    baseUrl: string,
    requestScope: object = {},
    callOptions: ConnectorOperationOptions = {},
    scope?: RegistryScope,
  ): ConnectorContext {
    const connector = this.connectors.get(id);
    if (!scope?.caller && scope?.operatorCaller && connector && forwardsPrincipal(connector)) {
      scope = { ...scope, caller: scope.operatorCaller };
    }
    const credentialConfig = connector?.credential;
    let credentialAccess: ConnectorContext["credential"];
    let credentialProgram: Effect.Effect<import("./types.js").ConnectorCredentialValues | null, unknown> | undefined;
    if (this.opts.credentialVault && credentialConfig) {
      const vault = this.opts.credentialVault;
      const owner = this.opts.credentialOwner;
      const sources = this.opts.secretSources;
      const personal = connector?.authScope === "personal";
      const candidate = candidateIn(requestScope);
      credentialProgram = Effect.tryPromise({
        try: () =>
          candidate
            ? Promise.resolve(candidate)
            : readStoredCredential(vault, requestReads(requestScope), id, owner, true),
        catch: (error) => error,
      }).pipe(
        Effect.flatMap((stored) => {
          const shape = storedCredentialShape(credentialConfig, storedFields(stored));
          if (shape.state === "mismatch") return Effect.fail(new ConnectorCallError("auth_required", shape.message));
          return stored
            ? resolveCredential(sources, stored, {
                request: requestScope,
                signal: callOptions.signal,
                personal,
                config: credentialConfig,
              })
            : Effect.succeed(null);
        }),
      );
      const readValues = () => runEdge(credentialProgram!);
      credentialAccess = {
        get: async (field = "value") => {
          const values = await readValues();
          return values && Object.hasOwn(values, field) ? values[field]! : null;
        },
        getAll: readValues,
      };
    }
    const grantOwner = this.grantOwner(id);
    const context = operationView(
      {
        storage: namespaced(this.opts.storage, scopes.connector(grantOwner)),
        logger: this.opts.logger,
        baseUrl,
        ...(this.opts.publicUrl !== undefined ? { publicUrl: this.opts.publicUrl } : {}),
        ...(this.opts.oauthClientName !== undefined ? { oauthClientName: this.opts.oauthClientName } : {}),
        ...(credentialAccess ? { credential: credentialAccess } : {}),
        requestScope,
        routes: this.opts.routes ?? META_ROUTES,
        ...callOptions,
      },
      scope?.caller,
    );
    setViewService(context, OperationCredentials, credentialProgram);
    setViewService(context, ContinuationStorage, this.opts.rootStorage ?? this.opts.storage);
    setViewService(
      context,
      DownstreamResponseBytes,
      Math.max(this.opts.results?.maxStashBytes ?? 0, CONFIG_DEFAULTS.results.maxStashBytes),
    );
    const owner = this.opts.credentialOwner ?? null;
    setViewService(context, ContinuationBinding, {
      connection: id,
      principal: connector && usesCallerIdentity(connector) ? canonicalJson([owner, scope?.caller ?? null]) : owner,
    });
    attachCatalogCache(context, {
      storage: this.opts.catalogStorage ?? this.opts.storage,
      partition: this.catalogPartition(scope),
      credentialRevision: () => catalogRevision(this.opts.credentialVault),
      sharedPartition: JSON.stringify([
        baseUrl,
        this.opts.publicUrl ?? null,
        (scope?.caller ?? scope?.operatorCaller)?.pool ?? null,
      ]),
      defaultTtlMs: (this.opts.toolCacheTtlSeconds ?? CONFIG_DEFAULTS.discovery.catalogTtlSeconds) * 1000,
      minTtlMs: (this.opts.catalogMinTtlSeconds ?? CONFIG_DEFAULTS.discovery.catalogMinTtlSeconds) * 1000,
      zeroTtlMs: (this.opts.catalogZeroTtlSeconds ?? CONFIG_DEFAULTS.discovery.catalogZeroTtlSeconds) * 1000,
      maxTtlMs: (this.opts.catalogMaxTtlSeconds ?? CONFIG_DEFAULTS.discovery.catalogMaxTtlSeconds) * 1000,
      ...(this.opts.catalogDriftActivity?.recordChange
        ? {
            onCompletedCatalogRefresh: (refresh, ctx) =>
              this.recordCatalogDrift(refresh.previous, refresh.next, {
                id,
                connector: this.connectors.get(id)!,
                ctx,
                privateCatalog: refresh.private,
              }),
          }
        : {}),
    });
    attachStorageDigestKey(context, this.opts.credentialVault);
    const secrets = sentSecretsFor(context);
    const forwarded = connector?.forwardCaller && forwardedCredentialFor(context, connector.forwardCaller.kind);
    if (forwarded) {
      secrets.secret(forwarded.token);
      context.forwardedCredential = forwarded;
    }
    wrapViewCredentials(context);
    attachOAuthPartition(context, this.oauthPartition);
    return this.opts.credentialVault
      ? attachOAuthSealer(
          context,
          vaultOAuthSealer(this.opts.credentialVault, grantOwner, this.opts.credentialOwner, this.opts.logger),
        )
      : context;
  }

  admitCall(
    id: string,
    input: { toolName: string; args: unknown; signal?: AbortSignal },
  ): Promise<CallAdmissionPermit> {
    const admission = this.callAdmission.get(id);
    if (admission) return admission.acquire(input);
    return Promise.resolve({ waitMs: 0, release() {} });
  }

  /** Connector totals across root and personal controllers; health removes ids. */
  callAdmissionSnapshot(): Record<string, ConnectorCallAdmissionSnapshot> {
    const snapshots = new Map<string, ConnectorCallAdmissionSnapshot[]>();
    for (const [id, admission] of this.callAdmission) {
      snapshots.set(id, [admission.snapshot()]);
    }
    for (const registry of this.personalRegistries.values()) {
      for (const [id, admission] of registry.callAdmission) {
        snapshots.get(id)?.push(admission.snapshot());
      }
    }
    return Object.fromEntries([...snapshots].map(([id, values]) => [id, aggregateCallAdmissionSnapshots(values)]));
  }

  /** The admitted identity fields used by both catalog caching and reporting. */
  private catalogPartition(scope?: RegistryScope): string {
    const caller = scope?.caller ?? scope?.operatorCaller;
    return JSON.stringify([
      scope?.principalKey ?? this.opts.credentialOwner ?? null,
      scope?.subjectKey ?? null,
      caller?.identity ?? null,
      caller?.authenticated ?? false,
      caller?.pool ?? null,
    ]);
  }

  /** Reject queued/future downstream admission; active permits release safely. */
  closeCallAdmission(): void {
    this.callAdmissionClosed = true;
    for (const admission of this.callAdmission.values()) admission.close();
    for (const registry of this.personalRegistries.values()) registry.closeCallAdmission();
  }

  /**
   * Reserve capacity and write one ASCII paging envelope.
   *
   * `chunks[n]` lands on `resultKeys.chunk(id, n)` inside `partition` — the
   * layout connecta.result reads back, so a page fetches only the chunks it covers
   * instead of the whole stored result. Chunking is a read-cost
   * decision, not a capacity one: however many keys an envelope occupies, it
   * is one stash entry charged its total ASCII length.
   *
   * The bounds are the deployment's, not this isolate's. Every charge is a
   * row in one ledger record in storage, booked by compare-and-set before any
   * chunk is written, so every isolate and process sharing the store sees the
   * same entries and bytes. A pending write keeps its finite charge reserved.
   * The whole operation, including reservation, stops after 45 seconds.
   * Writes stop after 30 seconds; absolute chunk expiries cannot pass the
   * booked deadline even on late commit. Rejected responses leave writes
   * unconfirmed and retain their charge. Cleanup/release and settlement each
   * stop waiting after 15 seconds. Storage TTL reclaims the rows.
   */
  stashResult(
    id: string,
    chunks: readonly string[],
    ttlSeconds: number,
    options: { readonly partition?: string; readonly holdFirst?: boolean; readonly share?: number } = {},
  ): Promise<boolean> {
    return runOnPartition(
      registryEdgeProgram(Registry.prototype, this, "stashResult", id, chunks, ttlSeconds, options),
      this.opts,
    );
  }

  releaseResult(id: string, chunkCount: number, partition: string = scopes.results): Promise<void> {
    return runOnPartition(
      registryEdgeProgram(Registry.prototype, this, "releaseResult", id, chunkCount, partition),
      this.opts,
    );
  }

  resultIdentity(): ResultIdentity {
    return { pool: null, subject: null, principal: null, endpoint: "/mcp", origin: null };
  }

  recheckResultAccess(
    _dependencies: readonly ProgramResultDependency[],
    _classification: "read" | "write",
    _signal?: AbortSignal,
  ): Promise<boolean> {
    return Promise.resolve(true);
  }

  /**
   * Storage namespaced to the root result partition, kept separate from any
   * connector's namespace. Backs connecta.result.
   */
  resultsStorage(): KVStorage {
    return namespaced(this.opts.storage, scopes.results);
  }

  credentialUiAvailable(): boolean {
    return Boolean(this.opts.credentialUi);
  }

  bindOAuthHandoff(
    id: string,
    authorizationUrl: string,
    principalKey?: string,
    returnTo?: string | null,
  ): Promise<void> {
    return runEdge(
      registryEdgeProgram(Registry.prototype, this, "bindOAuthHandoff", id, authorizationUrl, principalKey, returnTo),
    );
  }

  observedOutputSchema(connectorId: string, definition: ToolDef): ToolDef["outputSchema"] | undefined {
    return this.observedOutputSchemas.get(connectorId, definition);
  }

  observeOutputShape(connectorId: string, definition: ToolDef, value: unknown): void {
    this.observedOutputSchemas.observe(connectorId, definition, value);
  }

  /** Resolve "<connectorId>.<toolName>" → connector + tool name. */
  resolveAddress(address: string): { connector: Connector; toolName: string } | null {
    const parts = splitAddress(address);
    if (!parts) return null;
    const connector = this.connectors.get(parts.connectorId);
    if (!connector) return null;
    return { connector, toolName: parts.toolName };
  }

  /** Compare only the fingerprints accepted in this exact cache partition. */
  private recordCatalogDrift(
    previous: readonly CatalogToolFingerprint[] | undefined,
    next: readonly CatalogToolFingerprint[],
    attribution: { id: string; connector: Connector; ctx: ConnectorContext; privateCatalog: boolean },
  ): void {
    if (!previous) return;
    const { id, connector, ctx, privateCatalog } = attribution;
    const before = new Map(previous.map((tool) => [tool.name, tool.fact]));
    const after = new Map(next.map((tool) => [tool.name, tool.fact]));
    const addedTools = [...after.keys()].filter((name) => !before.has(name)).length;
    const removedTools = [...before.keys()].filter((name) => !after.has(name)).length;
    const changedTools = [...after].filter(([name, fact]) => before.has(name) && before.get(name) !== fact).length;
    if (addedTools || removedTools || changedTools)
      this.opts.catalogDriftActivity?.recordChange?.(
        { ...this.opts.catalogDriftActivity, logger: this.opts.logger, ...(ctx.defer ? { defer: ctx.defer } : {}) },
        {
          connectorId: id,
          drift: { kind: "catalog_changed", addedTools, removedTools, changedTools },
          privateCatalog,
          ...(connector.authScope === "personal" ? { personal: true } : {}),
        },
        activityRequest(ctx.requestScope),
      );
  }

  private loadDownstreamTools(
    id: string,
    baseUrl: string,
    requestScope?: object,
    callOptions: ConnectorOperationOptions = {},
    scope?: RegistryScope,
    live = false,
  ): Effect.Effect<ToolDef[], unknown> {
    return Effect.gen({ self: this }, function* () {
      const connector = this.connectors.get(id);
      if (!connector) throw new Error(`Unknown connector "${id}"`);
      if (connector.staticTools) return staticFacts(connector.staticTools);
      const ctx = this.contextFor(id, baseUrl, requestScope, callOptions, scope);
      if (live) setViewService(ctx, LiveCatalogListing, true);
      yield* attachForwardedCredential(ctx, connector);
      const retains = !connector.forwardCaller || ctx.forwardedCredential !== undefined;
      const customListing =
        connector.peekCatalog || !retains
          ? undefined
          : yield* authCall<CustomCatalogListing | undefined>(bindCustomCatalogListing, [ctx, id]).pipe(
              Effect.catch((failure) =>
                Effect.sync(() => {
                  logFailure(this.opts.logger, "catalog read failed", failureRecord({ connector: id }, failure));
                  return undefined;
                }),
              ),
            );
      const listed = yield* authInvoke<ToolDef[]>(connector, "listTools", [ctx]).pipe(
        Effect.catch((error) =>
          Effect.gen({ self: this }, function* () {
            if (customListing && isAccessRefusal(error))
              yield* authCall<void>(fenceCustomCatalog, [ctx, id, customListing]).pipe(
                Effect.catch((failure) =>
                  Effect.sync(() =>
                    logFailure(this.opts.logger, "catalog fence failed", failureRecord({ connector: id }, failure)),
                  ),
                ),
              );
            const fallback =
              retains && !live && error instanceof ConnectorCallError && error.code === "unavailable"
                ? yield* authCall<ToolDef[] | undefined>(customCatalogFallback, [ctx, id]).pipe(
                    Effect.catch(() => Effect.succeed(undefined)),
                  )
                : undefined;
            return fallback
              ? fallback
              : yield* Effect.fail(sentSecretsForRequest(ctx.requestScope ?? ctx).redact(error));
          }),
        ),
      );
      const stored = catalogFetchedAt(ctx) === undefined;
      yield* authInvoke(sentSecretsForRequest(ctx.requestScope ?? ctx), "identify", []);
      const facts = acceptedFacts(listed, redactCatalog(ctx, listed, stored ? "store" : "reuse"));
      const accepted = this.acceptToolNames(facts);
      if (stored) {
        for (const observe of [
          authCall<void>(storeCustomCatalogFallback, [ctx, facts, customListing]),
          authCall<void>(observeUncachedCatalogRefresh, [ctx, id, facts]),
        ]) {
          yield* observe.pipe(
            Effect.catch((error) =>
              Effect.sync(() =>
                logFailure(
                  this.opts.logger,
                  "catalog refresh observation failed",
                  failureRecord({ connector: id }, error),
                ),
              ),
            ),
          );
        }
      }
      const provenance = catalogExpiry(ctx);
      const freshUntil = provenance && !provenance.staleFallback ? provenance.expiresAt : 0;
      if (provenance?.staleFallback) {
        markCatalogStale(accepted, { code: "unavailable", ageMs: Math.max(0, Date.now() - provenance.fetchedAt) });
        markCatalogFallback(accepted, {
          fetchedAt: provenance.fetchedAt,
          usableUntil: provenance.expiresAt + STALE_FALLBACK_MS,
        });
      }
      if (!forwardsPrincipal(connector)) {
        this.catalogObservedAt.set(id, catalogFetchedAt(ctx) ?? Date.now());
        this.catalogAccess.set(id, {
          state: freshUntil > Date.now() ? "fresh" : "stale",
          observedAt: new Date().toISOString(),
        });
      }
      return markCatalogFreshness(accepted, freshUntil);
    });
  }

  /**
   * The stored credential's shape, and whether its declared bindings could
   * be resolved here, from the request's memoized read and without asking
   * any secret source. A valid credential is `ready` when every declared
   * field is bound or holds a nonempty value. Undefined for a connector
   * without a credential slot.
   */
  private storedCredentialState(
    id: string,
    requestScope: object | undefined,
  ): Effect.Effect<
    | { state: "missing" }
    | { state: "valid"; ready: boolean }
    | { state: "mismatch" | "unresolvable"; message: string }
    | undefined,
    unknown
  > {
    const connector = this.connectors.get(id);
    const credential = connector?.credential;
    if (!credential) return Effect.succeed(undefined);
    const vault = this.opts.credentialVault;
    if (!vault) return Effect.succeed({ state: "missing" as const });
    return Effect.tryPromise({
      try: () => readStoredCredential(vault, requestReads(requestScope ?? {}), id, this.opts.credentialOwner),
      catch: (error) => error,
    }).pipe(
      Effect.map((stored) => {
        const shape = storedCredentialShape(credential, storedFields(stored));
        if (shape.state === "missing") return { state: "missing" as const };
        if (shape.state === "mismatch") return { state: "mismatch" as const, message: shape.message };
        const refused = unresolvableBinding(this.opts.secretSources, stored!, {
          config: credential,
          personal: connector.authScope === "personal",
          operator: true,
        });
        if (refused) return { state: "unresolvable" as const, message: refused.message };
        const declared = credential.fields?.length ? credential.fields.map((field) => field.name) : ["value"];
        const ready = declared.every(
          (field) =>
            Object.hasOwn(stored!.bindings, field) ||
            (typeof stored!.values[field] === "string" && stored!.values[field]!.length > 0),
        );
        return { state: "valid" as const, ready };
      }),
    );
  }

  /** See {@link RegistryView.peekCatalog}. Same classification and filtering as `loadTools`. */
  private loadPeek(
    id: string,
    baseUrl: string,
    requestScope?: object,
    { ranksOnly = false, ...callOptions }: CatalogPeekOptions = {},
    scope?: RegistryScope,
  ): Effect.Effect<CatalogPeek | undefined, unknown> {
    return Effect.gen({ self: this }, function* () {
      const connector = this.connectors.get(id);
      if (!connector || connector.staticTools) return undefined;
      const ctx = this.contextFor(id, baseUrl, requestScope, callOptions, scope);
      if (ranksOnly && hasStorageDigestKey(ctx)) setViewService(ctx, SearchRecordRead, true);
      yield* attachForwardedCredential(ctx, connector);
      const peek = connector.peekCatalog
        ? yield* authInvoke<ConnectorCatalogPeek | undefined>(connector, "peekCatalog", [ctx])
        : connector.forwardCaller && ctx.forwardedCredential === undefined
          ? undefined
          : yield* authCall<ConnectorCatalogPeek | undefined>(customCatalogPeek, [ctx, id]);
      if (!peek) return undefined;
      const ranked = rankedPeekOf(peek);
      if (ranked) {
        const { tools, fetchedAt, expiresAt } = ranked;
        const fresh = connector.peekCatalog !== undefined && expiresAt > Date.now();
        return {
          tools: () => this.servedForSearch(connector, tools, fetchedAt, fresh),
          fetchedAt,
          expiresAt,
          fresh,
          ranksOnly: true,
        };
      }
      yield* authInvoke(sentSecretsForRequest(ctx.requestScope ?? ctx), "identify", []);
      const listing = () => {
        if (
          !acceptedCatalogs.has(peek.tools) &&
          peek.tools.some((tool) => hasInvalidHeaderDeclaration(tool.inputSchema))
        )
          return undefined;
        const facts = acceptedFacts(peek.tools, redactCatalog(ctx, peek.tools));
        const overrides = this.classification[id];
        return this.acceptToolNames(facts)
          .filter((tool) => overrides?.[tool.name] !== "hidden")
          .map((tool) => this.publishTool(id, tool));
      };
      return {
        tools: listing,
        fetchedAt: peek.fetchedAt,
        expiresAt: peek.expiresAt,
        fresh: connector.peekCatalog !== undefined && peek.expiresAt > Date.now(),
      };
    });
  }

  private servedForSearch(
    connector: Connector,
    search: readonly ToolDef[],
    fetchedAt: number,
    fresh: boolean,
  ): ToolDef[] {
    const { id } = connector;
    const accepted = this.acceptToolNames([...search]);
    const overrides = this.classification[id];
    if (fresh) {
      this.validateClassification(id, accepted, overrides, true);
      if (!forwardsPrincipal(connector)) {
        this.catalogObservedAt.set(id, fetchedAt);
        this.catalogAccess.set(id, { state: "fresh", observedAt: new Date().toISOString() });
      }
    }
    return accepted.filter((tool) => overrides?.[tool.name] !== "hidden").map((tool) => this.publishTool(id, tool));
  }

  /** The served catalog excludes control-character names; raw caches stay complete. */
  private acceptToolNames(tools: ToolDef[]): ToolDef[] {
    const accepted = tools.filter((tool) => !hasControlCharacters(tool.name));
    return accepted.length === tools.length ? tools : accepted;
  }

  /**
   * One connector's catalog as served: the cached downstream facts, classified
   * on every read by annotations and deployment overrides, into fresh objects.
   * No cache or caller mutation can carry a stale verdict into the next read.
   */
  private loadTools(
    id: string,
    baseUrl: string,
    requestScope?: object,
    callOptions: ConnectorOperationOptions = {},
    scope?: RegistryScope,
    live = false,
  ): Effect.Effect<ToolDef[], unknown> {
    return Effect.gen({ self: this }, function* () {
      const tools = yield* this.loadDownstreamTools(id, baseUrl, requestScope, callOptions, scope, live);
      const connector = this.connectors.get(id);
      if (!connector) throw new Error(`Unknown connector "${id}"`);
      const accepted = this.acceptToolNames(tools);
      const overrides = this.classification[id];
      this.validateClassification(id, accepted, overrides, true);
      const visible = accepted.filter((tool) => overrides?.[tool.name] !== "hidden");
      const served = visible.map((tool) => this.publishTool(id, tool));
      return carryCatalogFreshness(tools, served);
    });
  }

  private publishTool(id: string, tool: ToolDef): ToolDef {
    const override = this.classification[id]?.[tool.name];
    const classification = classifyTool(tool, override === "hidden" ? undefined : override);
    return carryToolClassification(
      tool,
      {
        ...snapshotTool(tool),
        classification,
        ...(override !== undefined
          ? {
              annotations: {
                ...tool.annotations,
                readOnlyHint: override !== "hidden" && classification === "read",
                destructiveHint: override !== "hidden" && classification === "write",
              },
            }
          : {}),
      },
      override === "read-repeatable" || undefined,
    );
  }

  /** Construction-only view for the secret-free static config description. */
  describeStaticTools(id: string): ToolDef[] | undefined {
    const tools = this.connectors.get(id)?.staticTools;
    return tools
      ?.filter((tool) => this.classification[id]?.[tool.name] !== "hidden")
      .map((tool) => this.publishTool(id, tool));
  }

  private validateClassification(
    id: string,
    tools: readonly ToolDef[],
    overrides?: Readonly<Record<string, ClassificationOverride>>,
    runtime = false,
  ): void {
    if (!overrides) return;
    const known = new Map(tools.map((tool) => [tool.name, tool]));
    const staticCatalog = this.connectors.get(id)?.staticTools !== undefined;
    const warnings: string[] = [];
    for (const [name, override] of Object.entries(overrides ?? {})) {
      const tool = known.get(name);
      if (!tool && staticCatalog) {
        throw new Error(`ConnectaConfig.classification: connector "${id}" has no tool ${quotedForLogLine(name)}`);
      }
      const quoted = quotedForLogLine(`${id}.${name}`);
      if (tool) {
        const reports = staticCatalog ? !runtime && this.opts.constructionChecks !== false : true;
        if (override === "read" && reports && sourceDeclaresWrite(tool)) {
          warnings.push(
            `classification override ${quoted} to "read" is not applied because the connector declares this tool a write; it stays a write. "read-repeatable" serves it as a read and accepts that hosts may repeat it`,
          );
        }
        continue;
      }
      warnings.push(`classification override ${quoted} is dormant because the runtime catalog lists no such tool`);
    }
    if (runtime) {
      const report = warnings.join("\n");
      if (this.overrideReports.get(id) === report) return;
      this.overrideReports.set(id, report);
    }
    for (const warning of warnings) this.opts.logger.warn(warning);
  }

  peekCatalog(
    id: string,
    baseUrl: string,
    requestScope?: object,
    callOptions: CatalogPeekOptions = {},
    scope?: RegistryScope,
  ): Promise<CatalogPeek | undefined> {
    return runEdge(
      registryEdgeProgram(Registry.prototype, this, "peekCatalog", id, baseUrl, requestScope, callOptions, scope),
    );
  }

  getTools(
    id: string,
    baseUrl: string,
    requestScope?: object,
    callOptions: ConnectorOperationOptions = {},
    scope?: RegistryScope,
  ): Promise<ToolDef[]> {
    return runEdge(
      registryEdgeProgram(Registry.prototype, this, "getTools", id, baseUrl, requestScope, callOptions, scope),
    );
  }

  refreshCatalog(
    id: string,
    baseUrl: string,
    requestScope?: object,
    callOptions: ConnectorOperationOptions = {},
    scope?: RegistryScope,
  ): Promise<CatalogRefresh> {
    return runEdge(
      registryEdgeProgram(Registry.prototype, this, "refreshCatalog", id, baseUrl, requestScope, callOptions, scope),
    );
  }

  credentialDriftFor(id: string, requestScope?: object): Promise<string | undefined> {
    return runEdge(registryEdgeProgram(Registry.prototype, this, "credentialDriftFor", id, requestScope));
  }

  credentialReadyFor(id: string, requestScope?: object): Promise<boolean> {
    return runEdge(registryEdgeProgram(Registry.prototype, this, "credentialReadyFor", id, requestScope));
  }

  /** Age of a complete cache entry; reads never refresh it. */
  catalogAgeMs(id: string): number | null {
    const observedAt = this.catalogObservedAt.get(id);
    return observedAt === undefined ? null : Math.max(0, Date.now() - observedAt);
  }

  /** Pure lookup shared by status probes and operator catalog refreshes. */
  withCatalogObservations(
    id: string,
    _baseUrl: string,
    status: ConnectorStatus,
    _scope?: RegistryScope,
  ): ConnectorStatus {
    const connector = this.connectors.get(id);
    if (!connector) return ownStatus({ state: "error", message: "Unknown connector" });
    const access = this.catalogAccess.get(id);
    return Object.assign(boundedStatus(status), access ? { catalogAccess: { ...access } } : {});
  }

  /** Best-effort connector status for the operator UI. */
  statusFor(
    id: string,
    baseUrl: string,
    requestScope: object = {},
    callOptions: ConnectorOperationOptions = {},
    scope?: RegistryScope,
  ): Promise<ConnectorStatus> {
    return runEdge(
      registryEdgeProgram(Registry.prototype, this, "statusFor", id, baseUrl, requestScope, callOptions, scope),
    );
  }

  /** Rotate the storage generation; in-flight old readers cannot republish it. */
  invalidate(id: string): void {
    void this.invalidateStored(id);
  }

  invalidateStored(id: string): Promise<void> {
    return runEdge(registryEdgeProgram(Registry.prototype, this, "invalidateStored", id));
  }

  static {
    provideRegistryPrograms(Registry.prototype, {
      stashResult: (self, id, chunks, ttlSeconds, options = {}) =>
        Effect.gen({ self }, function* () {
          const partition = options.partition ?? scopes.results;
          const share = options.share ?? 1;
          const maxBytes = (this.opts.results?.maxStashBytes ?? CONFIG_DEFAULTS.results.maxStashBytes) * share;
          const maxEntries = Math.floor(
            (this.opts.results?.maxStashEntries ?? CONFIG_DEFAULTS.results.maxStashEntries) * share,
          );
          const bytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
          if (bytes > maxBytes || maxEntries === 0) return false;
          const keys = chunks.map((_, index) => partition + resultKeys.chunk(id, index));
          const charge = yield* stashCharge(id);
          const ttlMs = ttlSeconds * 1000;
          if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) return false;
          const booking = yield* swapStashLedger((live, now) => {
            const own = live.find((entry) => entry[0] === charge);
            if (own) return { result: own[2] };
            const used = live.reduce((sum, entry) => sum + entry[1], 0);
            if (live.length >= maxEntries || used + bytes > maxBytes) return { result: undefined };
            const deadline = now + STASH_WRITE_TIMEOUT_MS + ttlMs;
            if (!Number.isSafeInteger(deadline)) return { result: undefined };
            return { entries: [...live, [charge, bytes, deadline]], result: deadline };
          });
          if (booking.status === "exhausted" || booking.result === undefined) return false;
          const deadline = booking.result;
          const writeDeadline = deadline - ttlMs;
          const chunkExpiry = deadline - STASH_WRITE_TIMEOUT_MS;
          const owns = (entry: StashCharge) => entry[0] === charge;
          const settle = (lastWritten?: string | null) =>
            swapStashLedger(
              (live) =>
                live.some((entry) => owns(entry) && entry[2] > chunkExpiry)
                  ? {
                      entries: live.map((entry) =>
                        owns(entry) ? [charge, bytes, Math.min(entry[2], chunkExpiry)] : entry,
                      ),
                      result: undefined,
                    }
                  : { result: undefined },
              lastWritten,
            );
          let pendingWrite = false;
          const release = completeStash(
            Effect.gen(function* () {
              const deleted = yield* Effect.gen(function* () {
                for (const key of keys) yield* storageDelete(key);
                return true;
              }).pipe(Effect.catch(() => Effect.succeed(false)));
              if (pendingWrite) return;
              if (deleted) {
                const released = yield* swapStashLedger((live) =>
                  live.some(owns)
                    ? { entries: live.filter((entry) => !owns(entry)), result: undefined }
                    : { result: undefined },
                );
                if (released.status === "applied") return;
              }
              yield* settle();
            }),
          );
          const remaining = Math.max(0, writeDeadline - (yield* Clock.currentTimeMillis));
          const written = yield* Effect.gen(function* () {
            const multi = getNativeStorage(self.opts.storage)?.setMany;
            const lowest = options.holdFirst ? 1 : 0;
            for (let index = keys.length - 1; index >= lowest;) {
              const first = multi && index > 0 ? Math.max(1, index - 63) : index;
              const before = yield* Clock.currentTimeMillis;
              if (before >= writeDeadline || before >= chunkExpiry) return false;
              pendingWrite = true;
              yield* (
                multi && index > 0
                  ? multi(
                      Array.from(
                        { length: index - first + 1 },
                        (_, offset) => [keys[index - offset]!, chunks[index - offset]!] as const,
                      ),
                      { expiresAtMs: chunkExpiry },
                    )
                  : storageSet(keys[index]!, chunks[index]!, { expiresAtMs: chunkExpiry })
              ).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    pendingWrite = false;
                  }),
                ),
              );
              if ((yield* Clock.currentTimeMillis) >= writeDeadline) return false;
              index = first - 1;
            }
            return true;
          }).pipe(
            Effect.timeoutOrElse({ duration: Duration.millis(remaining), orElse: () => Effect.succeed(false) }),
            Effect.onError(() => release.pipe(Effect.ignore)),
          );
          if (!written) yield* release;
          else yield* completeStash(settle(booking.written));
          return written;
        }).pipe(
          Effect.timeoutOrElse({ duration: Duration.millis(STASH_TIMEOUT_MS), orElse: () => Effect.succeed(false) }),
          Effect.provideService(Storage, self.opts.storage),
        ),
      releaseResult: (self, id, chunkCount, partition = scopes.results) =>
        completeStash(
          Effect.gen(function* () {
            const charge = yield* stashCharge(id);
            yield* Effect.forEach(
              Array.from({ length: chunkCount }, (_, index) => partition + resultKeys.chunk(id, index)),
              (key) => storageDelete(key),
              { concurrency: STASH_RELEASE_CONCURRENCY, discard: true },
            );
            yield* swapStashLedger((live) =>
              live.some((entry) => entry[0] === charge)
                ? { entries: live.filter((entry) => entry[0] !== charge), result: undefined }
                : { result: undefined },
            );
          }),
        ).pipe(Effect.ignore, Effect.provideService(Storage, self.opts.storage)),
      recheckResultAccess: () => Effect.succeed(true),
      storeOAuthHandoff: (self, connectorId, state, principalKey) =>
        Effect.gen(function* () {
          const key = oauthHandoffKeys.handoff(
            connectorId,
            yield* Effect.tryPromise({ try: () => sha256Hex(state), catch: (error) => error }),
          );
          for (let attempt = 0; attempt < 32; attempt++) {
            const existing = yield* storageGet(key);
            if (existing && existing !== principalKey)
              throw new Error(`Connector "${connectorId}" reused one OAuth state across principals`);
            if (yield* storageCompareAndSet(key, existing, principalKey, { ttlSeconds: OAUTH_HANDOFF_TTL_SECONDS }))
              return;
          }
          throw new Error(`OAuth handoff for "${connectorId}" is busy; retry authorization`);
        }).pipe(Effect.provideService(Storage, self.opts.storage)),
      oauthCallbackView: (self, connectorId, state) =>
        Effect.gen(function* () {
          if (!state) return null;
          const digest = yield* Effect.tryPromise({ try: () => sha256Hex(state), catch: (error) => error });
          const principalKey = yield* storageGet(oauthHandoffKeys.handoff(connectorId, digest));
          const connector = self.connectors.get(connectorId);
          if (!connector || !principalKey) return null;
          return {
            registry:
              connector.authScope === "personal"
                ? self.scoped({
                    connectorIds: [connectorId],
                    subjectKey: principalKey,
                    principalKey,
                    viewer: "management",
                  })
                : self,
            principalKey,
          };
        }).pipe(Effect.provideService(Storage, self.opts.storage)),
      oauthReturnTo: (self, connectorId, state, principalKey) =>
        Effect.gen(function* () {
          const key = yield* Effect.tryPromise({
            try: () => oauthReturnKey(connectorId, state, principalKey),
            catch: (error) => error,
          });
          return yield* storageGet(key);
        }).pipe(Effect.provideService(Storage, self.opts.storage)),
      consumeOAuthHandoff: (self, connectorId, state, principalKey) =>
        Effect.gen(function* () {
          if (!state) return false;
          const digest = yield* Effect.tryPromise({ try: () => sha256Hex(state), catch: (error) => error });
          return yield* storageCompareAndSet(oauthHandoffKeys.handoff(connectorId, digest), principalKey, null);
        }).pipe(Effect.provideService(Storage, self.opts.storage)),
      bindOAuthHandoff: (self, id, authorizationUrl, principalKey, returnTo) =>
        Effect.gen(function* () {
          const state = new URL(authorizationUrl).searchParams.get("state");
          if (!state || !principalKey) throw new Error("OAuth requires state and an initiating user");
          if (returnTo !== undefined) {
            const key = yield* Effect.tryPromise({
              try: () => oauthReturnKey(id, state, principalKey),
              catch: (error) => error,
            });
            yield* (
              returnTo === null
                ? storageDelete(key)
                : storageSet(key, returnTo, { ttlSeconds: OAUTH_HANDOFF_TTL_SECONDS })
            ).pipe(Effect.provideService(Storage, self.opts.storage));
          }
          yield* registryProgram(self, "storeOAuthHandoff", id, state, principalKey);
        }),
      getTools: (self, id, baseUrl, requestScope, callOptions = {}, scope) =>
        Effect.suspend(() => {
          if (!self.connectors.has(id)) return Effect.fail(new Error(`Unknown connector "${id}"`));
          const owner = self.contextFor(id, baseUrl, requestScope, callOptions, scope);
          return duringViewEffect(owner, (signal) =>
            Effect.gen(function* () {
              if (!requestScope)
                return yield* self.loadTools(id, baseUrl, owner.requestScope, { ...callOptions, signal }, scope);
              const identity = self.connectors.get(id)?.staticTools ? "static" : retainedCatalogIdentity(owner);
              let loads = self.requestCatalogLoads.get(requestScope);
              if (!loads) {
                loads = new Map();
                self.requestCatalogLoads.set(requestScope, loads);
              }
              const requestLoads = loads;
              const key = JSON.stringify([id, scope?.principalKey, scope?.subjectKey, scope?.caller, identity]);
              let load = requestLoads.get(key);
              if (!load) {
                const started = new SharedRead(
                  (signal) => self.loadTools(id, baseUrl, requestScope, { ...callOptions, signal }, scope),
                  () => {
                    if (requestLoads.get(key) === started) requestLoads.delete(key);
                    if (requestLoads.size === 0) self.requestCatalogLoads.delete(requestScope);
                  },
                  requestScope,
                );
                requestLoads.set(key, started);
                load = started;
              }
              return yield* load.join(signal);
            }),
          );
        }),
      peekCatalog: (self, id, baseUrl, requestScope, callOptions = {}, scope) =>
        Effect.suspend(() => {
          if (!self.connectors.has(id)) return Effect.succeed(undefined);
          const owner = self.contextFor(id, baseUrl, requestScope, callOptions, scope);
          return duringViewEffect(owner, (signal) =>
            self.loadPeek(id, baseUrl, owner.requestScope, { ...callOptions, signal }, scope),
          );
        }),
      refreshCatalog: (self, id, baseUrl, requestScope, callOptions = {}, scope) =>
        Effect.gen(function* () {
          const connector = self.connectors.get(id);
          if (!connector) throw new Error(`Unknown connector "${id}"`);
          if (connector.staticTools) return { status: "static" } as const;
          const storage = self.opts.catalogStorage ?? self.opts.storage;
          const held = yield* claimCatalogRefresh(id).pipe(Effect.provideService(Storage, storage));
          if (held) return held;
          const owner = self.contextFor(id, baseUrl, requestScope, callOptions, scope);
          const { previous, tools } = yield* duringViewEffect(owner, (signal) =>
            Effect.gen(function* () {
              const operation = { ...callOptions, signal };
              const peek = yield* self
                .loadPeek(id, baseUrl, owner.requestScope, operation, scope)
                .pipe(Effect.catch(() => Effect.succeed(undefined)));
              return {
                previous: peek?.tools(),
                tools: yield* self.loadTools(id, baseUrl, owner.requestScope, operation, scope, true),
              };
            }),
          );
          yield* Effect.uninterruptible(
            Effect.suspend(() => {
              self.catalogObservedAt.delete(id);
              return Effect.tryPromise({ try: () => invalidateCatalogCache(storage, id), catch: (error) => error });
            }),
          );
          return { status: "refreshed", tools, ...(previous ? { previous } : {}) } as const;
        }),
      credentialDriftFor: (self, id, requestScope) =>
        self.storedCredentialState(id, requestScope).pipe(
          Effect.map((stored) =>
            stored?.state === "mismatch" || stored?.state === "unresolvable" ? stored.message : undefined,
          ),
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              logFailure(
                self.opts.logger,
                "credential shape read failed",
                failureRecord({ connector: id }, causeError(cause)),
              );
              return undefined;
            }),
          ),
        ),
      credentialReadyFor: (self, id, requestScope) =>
        self.storedCredentialState(id, requestScope).pipe(
          Effect.map((stored) => stored?.state === "valid" && stored.ready),
          Effect.orElseSucceed(() => false),
        ),
      statusFor: (self, id, baseUrl, requestScope = {}, callOptions = {}, scope) =>
        Effect.suspend(() => {
          const connector = self.connectors.get(id);
          if (!connector)
            return Effect.succeed<ConnectorStatus>(ownStatus({ state: "error", message: "Unknown connector" }));
          const ctx = self.contextFor(id, baseUrl, requestScope, callOptions, scope);
          const withObservations = (status: ConnectorStatus) =>
            self.withCatalogObservations(id, baseUrl, status, scope);
          return duringViewEffect(ctx, () =>
            Effect.gen(function* () {
              const stored = yield* self.storedCredentialState(id, requestScope);
              if (stored?.state === "missing") return withObservations(ownStatus({ state: "credential_required" }));
              if (stored?.state === "mismatch") return withObservations(ownStatus({ state: "auth_required" }));
              if (stored?.state === "unresolvable")
                return withObservations(ownStatus({ state: "auth_required", message: stored.message }));
              if (connector.status) {
                yield* attachForwardedCredential(ctx, connector);
                return withObservations(yield* authInvoke<ConnectorStatus>(connector, "status", [ctx]));
              }
              yield* registryProgram(self, "getTools", id, baseUrl, requestScope, callOptions, scope);
              return withObservations({ state: "ok" });
            }),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.succeed(withObservations(failureStatus(id, causeError(cause, ctx.signal)))),
            ),
          );
        }),
      invalidateStored: (self, id) => {
        const owner = self.grantOwner(id);
        const ids = self.connectors.has(owner) ? [owner, ...self.grantMembers(owner)] : [id];
        return Effect.forEach(
          ids,
          (each) =>
            Effect.suspend(() => {
              self.catalogObservedAt.delete(each);
              return Effect.tryPromise({
                try: () => invalidateCatalogCache(self.opts.catalogStorage ?? self.opts.storage, each),
                catch: (error) => error,
              }).pipe(
                Effect.catch((error) =>
                  Effect.sync(() =>
                    logFailure(
                      self.opts.logger,
                      "catalog invalidation failed",
                      failureRecord({ connector: each }, error),
                    ),
                  ),
                ),
              );
            }),
          { discard: true },
        );
      },
    });
  }
}

class ScopedRegistryView implements RegistryView {
  readonly maxResultBytes: number;
  readonly resultDownloads: boolean;
  private readonly admissionPersonal: Registry | undefined;

  private get personal(): Registry | undefined {
    return this.scope.principalKey ? this.root.personalRegistry(this.scope.principalKey) : undefined;
  }

  constructor(
    private readonly root: Registry,
    private readonly allowed: ReadonlySet<string>,
    private readonly scope: RegistryScope,
  ) {
    this.maxResultBytes = root.maxResultBytes;
    this.resultDownloads = root.resultDownloads;
    this.admissionPersonal = scope.principalKey ? root.personalRegistry(scope.principalKey) : undefined;
  }

  private registryFor(id: string, admission = false): Registry | undefined {
    if (!this.allowed.has(id)) return undefined;
    const connector = this.root.getConnector(id);
    if (!connector) return undefined;
    if (!this.root.connectorAdmits(id, this.scope.viewer)) return undefined;
    if (this.agentWithoutOwner && workspaceSubjectOf(connector)?.kind === "mapping") return undefined;
    if (connector.authScope !== "personal") return this.root;
    return admission ? this.admissionPersonal : this.personal;
  }

  private get agentWithoutOwner(): boolean {
    const caller = this.scope.caller;
    if (caller?.identity.agent === undefined) return false;
    return caller.pool === undefined || !isWorkspaceAddress(caller.poolOwner);
  }

  private grantedTools(id: string, tools: ToolDef[]): ToolDef[] {
    const granted = this.scope.toolAccess?.get(id);
    const expected = granted ?? this.scope.writes?.get(id);
    if (expected) {
      const present = new Set(tools.map((tool) => tool.name));
      for (const name of expected) if (!present.has(name)) this.root.noteAbsentGrant(id, name);
    }
    return granted ? tools.filter((tool) => granted.has(tool.name)) : tools;
  }

  listConnectors(): Connector[] {
    return this.root.listConnectors().filter((connector) => this.registryFor(connector.id) !== undefined);
  }

  canReadConnectorSkills(id: string): boolean {
    return this.registryFor(id) !== undefined && !this.scope.toolAccess?.has(id);
  }

  listSkillSources(): readonly SkillSourceHandle[] {
    const visible = this.scope.skillSources;
    if (visible === undefined) return [];
    const all = this.root.listSkillSources();
    return visible === "all" ? all : all.filter((source) => visible.includes(source.id));
  }

  getConnector(id: string): Connector | undefined {
    return this.registryFor(id)?.getConnector(id);
  }

  getResourceConnector(id: string): Connector | undefined {
    if (this.scope.toolAccess?.has(id)) return undefined;
    return this.getConnector(id);
  }

  refusesWrite(connector: Connector, toolName: string): boolean {
    if (connector.readOnly === true) return true;
    const { writes, readOnlyConnectors } = this.scope;
    const servedReadOnly = readOnlyConnectors ? readOnlyConnectors.has(connector.id) : writes !== undefined;
    return servedReadOnly && writes?.get(connector.id)?.has(toolName) !== true;
  }

  resolveAddress(address: string): { connector: Connector; toolName: string } | null {
    const parsed = splitAddress(address);
    if (!parsed) return null;
    const connector = this.getConnector(parsed.connectorId);
    return connector ? { connector, toolName: parsed.toolName } : null;
  }

  getTools(...args: Parameters<RegistryView["getTools"]>): Promise<ToolDef[]> {
    return runEdge(registryEdgeProgram(ScopedRegistryView.prototype, this, "getTools", ...args));
  }

  peekCatalog(...args: Parameters<RegistryView["peekCatalog"]>): Promise<CatalogPeek | undefined> {
    return runEdge(registryEdgeProgram(ScopedRegistryView.prototype, this, "peekCatalog", ...args));
  }

  refreshCatalog(...args: Parameters<RegistryView["refreshCatalog"]>): Promise<CatalogRefresh> {
    return runEdge(registryEdgeProgram(ScopedRegistryView.prototype, this, "refreshCatalog", ...args));
  }

  contextFor(...args: Parameters<RegistryView["contextFor"]>): ConnectorContext {
    const registry = this.registryFor(args[0]);
    if (!registry) throw new Error(`Unknown connector "${args[0]}"`);
    return registry.contextFor(args[0], args[1], args[2], args[3], this.scope);
  }

  admitCall(...args: Parameters<RegistryView["admitCall"]>): Promise<CallAdmissionPermit> {
    const registry = this.registryFor(args[0], true);
    if (!registry) {
      return Promise.reject(new Error(`Unknown connector "${args[0]}"`));
    }
    return registry.admitCall(...args);
  }

  stashResult(
    id: string,
    chunks: readonly string[],
    ttlSeconds: number,
    options: { readonly holdFirst?: boolean; readonly share?: number } = {},
  ): Promise<boolean> {
    return this.root.stashResult(id, chunks, ttlSeconds, {
      ...options,
      partition: this.scope.subjectKey ? scopes.subject(this.scope.subjectKey) : scopes.results,
    });
  }

  releaseResult(id: string, chunkCount: number): Promise<void> {
    return this.root.releaseResult(
      id,
      chunkCount,
      this.scope.subjectKey ? scopes.subject(this.scope.subjectKey) : scopes.results,
    );
  }

  resultIdentity(): ResultIdentity {
    return {
      subject: this.scope.subjectKey ?? null,
      principal: this.scope.principalKey ?? null,
      pool: this.scope.caller?.pool ?? null,
      endpoint: this.scope.endpoint ?? "/mcp",
      origin: this.scope.origin ?? null,
    };
  }

  recheckResultAccess(
    dependencies: readonly ProgramResultDependency[],
    classification: "read" | "write",
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.scope.currentResultAccess?.(dependencies, classification, signal) ?? Promise.resolve(true);
  }

  resultsStorage(): KVStorage {
    return this.scope.subjectKey ? this.root.scopedStorage(this.scope.subjectKey) : this.root.resultsStorage();
  }

  credentialDriftFor(id: string, requestScope?: object): Promise<string | undefined> {
    return runEdge(registryEdgeProgram(ScopedRegistryView.prototype, this, "credentialDriftFor", id, requestScope));
  }

  credentialReadyFor(id: string, requestScope?: object): Promise<boolean> {
    return runEdge(registryEdgeProgram(ScopedRegistryView.prototype, this, "credentialReadyFor", id, requestScope));
  }

  observedOutputSchema(connectorId: string, definition: ToolDef): ToolDef["outputSchema"] | undefined {
    return this.registryFor(connectorId)?.observedOutputSchema(connectorId, definition);
  }

  observeOutputShape(connectorId: string, definition: ToolDef, value: unknown): void {
    this.registryFor(connectorId)?.observeOutputShape(connectorId, definition, value);
  }

  catalogAgeMs(id: string): number | null {
    return this.registryFor(id)?.catalogAgeMs(id) ?? null;
  }

  statusFor(...args: Parameters<RegistryView["statusFor"]>): Promise<ConnectorStatus> {
    return runEdge(registryEdgeProgram(ScopedRegistryView.prototype, this, "statusFor", ...args));
  }

  withCatalogObservations(id: string, baseUrl: string, status: ConnectorStatus): ConnectorStatus {
    return (
      this.registryFor(id)?.withCatalogObservations(id, baseUrl, status, this.scope) ??
      ownStatus({ state: "error", message: "Unknown connector" })
    );
  }

  invalidateStored(id: string): Promise<void> {
    return runEdge(registryEdgeProgram(ScopedRegistryView.prototype, this, "invalidateStored", id));
  }

  credentialUiAvailable(): boolean {
    return this.root.credentialUiAvailable();
  }

  async bindOAuthHandoff(
    id: string,
    authorizationUrl: string,
    principalKey?: string,
    returnTo?: string | null,
  ): Promise<void> {
    return runEdge(
      registryEdgeProgram(
        ScopedRegistryView.prototype,
        this,
        "bindOAuthHandoff",
        id,
        authorizationUrl,
        principalKey,
        returnTo,
      ),
    );
  }
  static {
    provideRegistryPrograms(ScopedRegistryView.prototype, {
      releaseResult: (self, id, chunkCount) =>
        registryProgram(
          self.root,
          "releaseResult",
          id,
          chunkCount,
          self.scope.subjectKey ? scopes.subject(self.scope.subjectKey) : scopes.results,
        ),
      stashResult: (self, id, chunks, ttlSeconds, options = {}) =>
        registryProgram(self.root, "stashResult", id, chunks, ttlSeconds, {
          ...options,
          partition: self.scope.subjectKey ? scopes.subject(self.scope.subjectKey) : scopes.results,
        }),
      recheckResultAccess: (self, dependencies, classification, signal) =>
        Effect.tryPromise({
          try: () => self.scope.currentResultAccess?.(dependencies, classification, signal) ?? Promise.resolve(true),
          catch: (error) => error,
        }),
      getTools: (self, ...args) =>
        Effect.gen(function* () {
          const registry = self.registryFor(args[0]);
          if (!registry) {
            throw new Error(`Unknown connector "${args[0]}"`);
          }
          const tools = yield* registryProgram(registry, "getTools", args[0], args[1], args[2], args[3], self.scope);
          const visible = self.grantedTools(args[0], tools);
          return visible === tools ? tools : carryCatalogFreshness(tools, visible);
        }),
      peekCatalog: (self, ...args) =>
        Effect.gen(function* () {
          const registry = self.registryFor(args[0]);
          if (!registry) return undefined;
          const peek = yield* registryProgram(registry, "peekCatalog", args[0], args[1], args[2], args[3], self.scope);
          if (peek?.ranksOnly && peek.fresh)
            return { ...peek, tools: () => self.grantedTools(args[0], peek.tools() ?? []) };
          const granted = self.scope.toolAccess?.get(args[0]);
          return peek && granted
            ? { ...peek, tools: () => peek.tools()?.filter((tool) => granted.has(tool.name)) }
            : peek;
        }),
      refreshCatalog: (self, ...args) =>
        Effect.gen(function* () {
          const registry = self.registryFor(args[0]);
          if (!registry) throw new Error(`Unknown connector "${args[0]}"`);
          const refresh = yield* registryProgram(
            registry,
            "refreshCatalog",
            args[0],
            args[1],
            args[2],
            args[3],
            self.scope,
          );
          const granted = self.scope.toolAccess?.get(args[0]);
          if (refresh.status !== "refreshed" || !granted) return refresh;
          const visible = (tools: ToolDef[]) => tools.filter((tool) => granted.has(tool.name));
          return {
            status: refresh.status,
            tools: visible(refresh.tools),
            ...(refresh.previous ? { previous: visible(refresh.previous) } : {}),
          };
        }),
      credentialDriftFor: (self, id, requestScope) =>
        Effect.suspend(() => {
          const registry = self.registryFor(id);
          return registry
            ? registryProgram(registry, "credentialDriftFor", id, requestScope)
            : Effect.succeed(undefined);
        }),
      credentialReadyFor: (self, id, requestScope) =>
        Effect.suspend(() => {
          const registry = self.registryFor(id);
          return registry ? registryProgram(registry, "credentialReadyFor", id, requestScope) : Effect.succeed(false);
        }),
      statusFor: (self, ...args) =>
        Effect.suspend(() => {
          const registry = self.registryFor(args[0]);
          return registry
            ? registryProgram(registry, "statusFor", args[0], args[1], args[2], args[3], self.scope)
            : Effect.succeed({ state: "error", message: "Unknown connector" });
        }),
      invalidateStored: (self, id) =>
        Effect.suspend(() => {
          const registry = self.registryFor(id);
          return registry ? registryProgram(registry, "invalidateStored", id) : Effect.succeed(undefined);
        }),
      bindOAuthHandoff: (self, id, authorizationUrl, principalKey, returnTo) =>
        registryProgram(
          self.root,
          "bindOAuthHandoff",
          id,
          authorizationUrl,
          principalKey ?? self.scope.principalKey,
          returnTo,
        ),
    });
  }
}
