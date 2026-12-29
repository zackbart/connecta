import { utilityRecovery } from "./utility-recovery.js";
import { traceFor } from "./timing-trace.js";
import { utf8Length } from "./bytes.js";
import { catalogOwnerPartition } from "./catalog-policy.js";
import { registerAuthMethod } from "./auth/native.js";
import { readStoredCredentialEffect } from "./invocation-auth.js";
import { META_ROUTES, rewordsTools, routeToolInPlace } from "./agent-routes.js";
import { readProgramRefuses } from "./tool-safety.js";
import type { AgentRouteNames } from "./types.js";
import { withAuthorizationHandoffEffect } from "./authorization-handoff.js";
import {
  carryCatalogFreshness,
  catalogGenerationFor,
  catalogFallback,
  catalogIsFresh,
  catalogStaleness,
  markCatalogStale,
  type CatalogStaleness,
} from "./catalog-freshness.js";
import { retainedCatalogIdentity, STALE_FALLBACK_MS } from "./catalog-cache.js";
import { carryToolClassification, cloneTool, searchToolFacts, snapshotTool } from "./tool-safety.js";
import { schemasDigest, takePendingStoredSearches, writeStoredSearch } from "./stored-search.js";
import { REDACTED } from "./redaction-marker.js";
import { hasControlCharacters } from "./tool-name.js";
import { Deferred, Effect, Result, Semaphore } from "effect";
import {
  prepareLexicalCatalog,
  carryLexicalCatalog,
  compactDiscoverySchema,
  compactDescriptionSchema,
  lexicalCorpusStatistics,
  foldedName,
  lexicalQueryTerms,
  lexicalSearchQuery,
  matchesLexicalTerm,
  rankTools,
  schemaObjectKeys,
  discoverySummary,
  vocabularyScore,
  typescriptSignature,
} from "./catalog.js";
import { resolveDiscoveryConcurrency } from "./concurrency.js";
import { boundedEchoText, classifyCallError, ConnectorCallError, framingError } from "./errors.js";
import type { CallErrorDetails } from "./errors.js";
import { namesShownWhole, sentSecretsForRequest, type AgentOutputRules, type SentSecrets } from "./sent-secrets.js";
import type { CatalogPeek, ConnectorOperationOptions, RegistryView } from "./registry.js";
import type { DeferredWork } from "./connector-scope.js";
import {
  connectorAccount,
  connectorGuide,
  connectorGuideRequired,
  connectorGuideSummary,
  connectorSkillName,
  guideHolder,
  sharedGuides,
  type SharedGuides,
} from "./skills.js";
import { detach, runEdge, withDeadlineEffect } from "./runtime/run.js";
import { registryProgram } from "./runtime/registry.js";
import { requestOwner, requestReads } from "./runtime/request-scope.js";
import { SharedRead } from "./runtime/shared-read.js";
import { CATALOG_REFRESH_COOLDOWN_MS, responseCacheKeys } from "./storage/keys.js";
import { closeScope } from "./runtime/connector-scope.js";
import { duringViewEffect } from "./runtime/call.js";
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  normalizeTimeoutMs,
  UNSCOPED_DISCOVERY_BUDGET_MS,
  UNSCOPED_PROBE_TIMEOUT_MS,
} from "./timeout.js";
import {
  claimDiscoveryProbe,
  type HealthSlot,
  needsSignIn,
  readDiscoveryHealth,
  settleDiscoveryHealth,
  type HealthVerdict,
} from "./discovery-health.js";
import type { Connector, ConnectorAccount, JsonSchema, ToolDef } from "./types.js";
import { keepErrorName } from "./redaction-identity.js";
import { operationVocabularyMatches, searchSynonyms } from "./operation-vocabulary.js";

interface RetainedCatalog {
  identity: string;
  read: SharedRead<ToolDef[]>;
  settled: boolean;
}

interface SearchProbe {
  id: string;
  result: Result.Result<ToolDef[], unknown>;
  settle?: { timeoutError: Error; elapsedMs: number };
}

const rankedFromRecord = (catalog: Result.Result<ToolDef[], unknown>): catalog is Result.Success<ToolDef[], unknown> =>
  Result.isSuccess(catalog) && catalog.success.some(searchToolFacts);

const SETTLE_RESERVE_MS = 500;
const CATALOG_PEEK_CONCURRENCY = 16;
const STALE_READ_TIMEOUT_MS = 1_000;
const CREDENTIALS_FIRST_MS = 500;
// Upstream: https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil waitUntil work is cancelled 30 s after the response, so a refresh's whole tail stays under it
const CATALOG_REFRESH_TIMEOUT_MS = 20_000;
const REFRESH_SETTLE_MS = 1_000;
const REFRESH_CLOSE_MS = 2_000;
const STALE_LISTING_CODES: ReadonlySet<string> = new Set(["timeout", "unavailable", "rate_limited"]);
const staleListingAllowed = (code: string, retryable: boolean) =>
  STALE_LISTING_CODES.has(code) || (code === "connector_call_failed" && retryable);
const lexicalStores = new WeakMap<object, number>();
let nextLexicalStore = 0;
const CLAIM_MARGIN_MS = 2_000;
const PEEK_KEPT_WAITING_FOR_HEALTH_MS = 1_000;

const schemasHoldMarker = ({ inputSchema, outputSchema }: ToolDef) =>
  JSON.stringify([inputSchema, outputSchema]).includes(REDACTED);

const NOT_ASKED = "not_asked";
// Upstream: https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections an invocation has at most six connections waiting for headers, so stale refreshes leave storage the rest
const MAX_STALE_REFRESHES = 4;
const MAX_REFRESH_ATTEMPTS_KEPT = 1_024;
const staleRefreshAttempts = new Map<string, number>();

class DiscoveryNotAsked extends Error {
  constructor(
    readonly reason: "budget" | "refreshing",
    readonly retryAfterMs?: number,
  ) {
    super("Connector discovery did not ask this connector");
  }
}

class DiscoverySkipped extends Error {
  constructor(
    readonly code: string,
    readonly retryAfterMs: number,
    readonly downstreamWait = false,
  ) {
    super("Connector discovery skipped after a recent failure");
  }
}

const DEFAULT_SEARCH_LIMIT = 8;
export const MAX_SEARCH_LIMIT = 100;
export const MAX_DESCRIBE_ADDRESSES = 100;
export const MAX_DISCOVERY_RESULT_BYTES = 256_000;
export const MAX_INLINE_DISCOVERY_BYTES = 36_000;
/**
 * UTF-8 bytes of full tool purposes one describe call returns, and of full
 * write purposes one search page returns; fallback summaries have their own bound.
 */
export const MAX_DESCRIBE_DESCRIPTION_BYTES = 32 * 1024;
const MAX_QUERY_TERMS = 8;
const MAX_QUERY_TERM_LENGTH = 64;
const MAX_IDENTITY_CONNECTORS = 3;
const MAX_DESCRIBE_SUGGESTIONS = 3;
const MAX_API_SEARCH_POINTERS = 3;
const MAX_API_SEARCH_ADDRESS_BYTES = 256;
const MAX_READY_CALLS = 3;

function apiSearchTools(tools: readonly ToolDef[]): ToolDef[] {
  const names = new Set(tools.map((tool) => tool.name));
  return tools.filter((tool) => {
    if (!tool.name.endsWith("_api_search") || tool.classification !== "read") return false;
    const prefix = tool.name.slice(0, -"search".length);
    return (
      names.has(`${prefix}details`) &&
      names.has(`${prefix}read`) &&
      schemaObjectKeys(tool.inputSchema)?.properties.includes("query") === true
    );
  });
}

const SERVICE_NAMES = [
  "GitHub",
  "GitLab",
  "Supabase",
  "PostHog",
  "Linear",
  "Mixpanel",
  "RevenueCat",
  "Stripe",
  "Notion",
  "Slack",
  "Vercel",
  "Cloudflare",
  "Basecamp",
  "Breeze",
  "Tithely",
  "Planning Center",
  "Google Drive",
  "Google Docs",
  "Google Sheets",
  "Google Slides",
  "Gmail",
];

const READ_INTENT = /^(?:list|get|find|search|show|read|fetch|count)$/;
const WRITE_VERBS = new Set(
  "create send post delete remove update add archive cancel log share reply draft write mark publish set move upload edit rename trash complete schedule forward like follow retweet invite merge deploy pause restore apply tag categorize save submit transfer convert refund approve book put insert append assign copy duplicate revoke disable enable close reopen import replace accept decline respond rsvp unarchive".split(
    " ",
  ),
);

function statesWrite(term: string): boolean {
  if (WRITE_VERBS.has(term)) return true;
  const bases: string[] = [];
  for (const [suffix, ending] of [
    ["ies", "y"],
    ["es", ""],
    ["s", ""],
    ["ing", ""],
    ["ing", "e"],
  ] as const)
    if (term.length > suffix.length + 2 && term.endsWith(suffix)) bases.push(term.slice(0, -suffix.length) + ending);
  return bases.some(
    (base) => WRITE_VERBS.has(base) || (/([b-df-hj-np-tv-z])\1$/.test(base) && WRITE_VERBS.has(base.slice(0, -1))),
  );
}
const ACTION_WORD = /^(?:list|get|find|search|show|read|fetch|count|create|update|delete)$/;

function normalizedPhrase(text: string): string {
  return lexicalQueryTerms(text.toLowerCase()).join(" ");
}

function containsPhrase(query: string, phrase: string): boolean {
  const normalized = normalizedPhrase(phrase);
  return normalized.length > 0 && ` ${normalizedPhrase(query)} `.includes(` ${normalized} `);
}

function searchTitle(connector: Connector): string | undefined {
  return connector.title || connector.account?.product;
}

function connectorNames(connector: Connector): string[] {
  const title = searchTitle(connector);
  return [connector.id, ...(title ? [title] : [])];
}

function namedIdWords(query: string, connector: Connector): number {
  const named = new Set(lexicalQueryTerms(query));
  const words = lexicalQueryTerms(connector.id);
  return words.length > 0 && words.every((word) => named.has(word)) ? words.length : 0;
}

function connectorMatchRank(query: string, connector: Connector): number {
  if (connectorNames(connector).some((name) => containsPhrase(query, name)) || namedIdWords(query, connector) > 0)
    return 2;
  return SERVICE_NAMES.some(
    (service) =>
      containsPhrase(query, service) && connectorNames(connector).some((name) => containsPhrase(name, service)),
  )
    ? 1
    : 0;
}

const encoder = new TextEncoder();

function boundedQueryTerm(term: string): {
  text: string;
  truncated: boolean;
} {
  const characters: string[] = [];
  for (const character of term) {
    characters.push(character);
    if (characters.length > MAX_QUERY_TERM_LENGTH) {
      return {
        text: `${characters.slice(0, MAX_QUERY_TERM_LENGTH - 1).join("")}…`,
        truncated: true,
      };
    }
  }
  return { text: characters.join(""), truncated: false };
}

/**
 * The discovery route a routing failure should send a caller back through. Same
 * catalog logic serves both the top-level `search_tools` path and the
 * in-program `connecta.search` path, so callers pass the route they own.
 */
export type SearchRoute = "search_tools" | "connecta.search";

export class DiscoveryPolicyError extends Error {
  constructor(
    readonly code: "invalid_args" | "result_too_large",
    message: string,
  ) {
    super(message);
    this.name = "DiscoveryPolicyError";
  }
}
keepErrorName(DiscoveryPolicyError, "DiscoveryPolicyError");

function discoverySearchLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_SEARCH_LIMIT;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_SEARCH_LIMIT) {
    throw new DiscoveryPolicyError(
      "invalid_args",
      `limit must be a whole number from 1 through ${MAX_SEARCH_LIMIT}. Page through larger catalogs with offset.`,
    );
  }
  return value;
}

function discoveryAddresses(args: CatalogDescribeArgs): unknown[] {
  if (args.address !== undefined && args.addresses !== undefined) {
    throw new DiscoveryPolicyError("invalid_args", "describe takes either address or addresses, not both.");
  }
  const value =
    args.address !== undefined ? (typeof args.address === "string" ? [args.address] : undefined) : args.addresses;
  if (!Array.isArray(value)) {
    throw new DiscoveryPolicyError(
      "invalid_args",
      'describe takes { address: "<connectorId>.<toolName>" } or { addresses: ["<connectorId>.<toolName>", ...] }.',
    );
  }
  if (value.length > MAX_DESCRIBE_ADDRESSES) {
    throw new DiscoveryPolicyError(
      "invalid_args",
      `addresses must contain at most ${MAX_DESCRIBE_ADDRESSES} entries. Split a larger list across connecta.describe calls.`,
    );
  }
  return value;
}

function recoveryQuery(address: string): string {
  const separator = address.indexOf(".");
  const candidate = separator >= 0 ? address.slice(separator + 1) : address;
  return boundedEchoText(candidate.replaceAll(/[._-]+/g, " ").trim() || address);
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
    const current = [leftIndex + 1];
    for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
      current.push(
        Math.min(
          previous[rightIndex + 1]! + 1,
          current[rightIndex]! + 1,
          previous[rightIndex]! + (left[leftIndex] === right[rightIndex] ? 0 : 1),
        ),
      );
    }
    previous = current;
  }
  return previous[right.length]!;
}

function describeSuggestions(connectorId: string, attemptedName: string, tools: ToolDef[]): string[] {
  const attempted = attemptedName.toLowerCase();
  return tools
    .map((tool, order) => {
      const name = tool.name.toLowerCase();
      return { tool, order, distance: editDistance(attempted, name) };
    })
    .filter(({ tool, distance }) => {
      const longest = Math.max(attempted.length, tool.name.length);
      return (
        attempted.includes(tool.name.toLowerCase()) ||
        tool.name.toLowerCase().includes(attempted) ||
        distance <= Math.max(2, Math.floor(longest * 0.4))
      );
    })
    .sort((left, right) => left.distance - right.distance || left.order - right.order)
    .map(({ tool }) => `${connectorId}.${tool.name}`)
    .filter((address) => boundedEchoText(address) === address)
    .slice(0, MAX_DESCRIBE_SUGGESTIONS);
}

/** Serialize once and count the exact bytes the MCP adapter would emit. */
export function boundedDiscoveryText(value: unknown, hint: string): string {
  const text = JSON.stringify(value);
  if (text === undefined) {
    throw new TypeError("Discovery result is not JSON-serializable.");
  }
  const bytes = encoder.encode(text).length;
  if (bytes > MAX_DISCOVERY_RESULT_BYTES) {
    throw new DiscoveryPolicyError(
      "result_too_large",
      `Discovery result is ${bytes} UTF-8 bytes, over the ${MAX_DISCOVERY_RESULT_BYTES}-byte ceiling. ${hint}`,
    );
  }
  return text;
}

/**
 * How discovery renders a schema: the compact routing notation, the exact
 * JSON, or a TypeScript `signature` replacing both schema fields.
 */
type SchemaFormat = "compact" | "json" | "typescript";

export interface CatalogSearchArgs {
  query?: string;
  connector?: string;
  /**
   * Result classification only; never changes which tools exist or what may
   * execute. Omitted and "all" preserve the complete configured catalog.
   */
  safety?: "readOnly" | "approvalRequired" | "all";
  limit?: number;
  offset?: number;
  fullDescriptions?: boolean;
  includeSchemas?: SchemaFormat;
  /** Code-mode helper metadata; never exposed by the public search_tools schema. */
  includeSchemaKeys?: boolean | "unlessPlain";
  maxTextBytes?: number;
}

function discoverySafety(value: unknown): "readOnly" | "approvalRequired" | "all" {
  if (value === undefined) return "all";
  if (value !== "readOnly" && value !== "approvalRequired" && value !== "all") {
    throw new DiscoveryPolicyError("invalid_args", 'safety must be "readOnly", "approvalRequired", or "all".');
  }
  return value;
}

function toolsForSafety(tools: ToolDef[], safety: "readOnly" | "approvalRequired" | "all"): ToolDef[] {
  if (safety === "all") return tools;
  return tools.filter((tool) =>
    safety === "readOnly" ? tool.classification === "read" : tool.classification !== "read",
  );
}

export interface CatalogDescribeArgs {
  address?: unknown;
  addresses?: unknown;
  format?: SchemaFormat;
  fullDescriptions?: boolean;
}

interface CatalogSearchConnectorFacts {
  connector: Connector;
  guide?: string;
  guideSummary?: string;
}

interface CatalogSearchEntry extends CatalogSearchConnectorFacts {
  alsoOn?: CatalogSearchConnectorFacts[];
  tool: {
    name: string;
    address: string;
    alsoOn?: string[];
    accountUnspecified?: true;
    namedAccountUnavailable?: { connector: string; code: string; retryAfterMs?: number };
    description?: string;
    descriptionTruncated?: true;
    inputSchema?: unknown;
    outputSchema?: unknown;
    signature?: string;
    schemaFormat?: "json" | "text";
    outputSchemaSource?: "observed";
    inputSchemaTruncated?: true;
    outputSchemaTruncated?: true;
    inputKeys?: string[];
    requiredInputKeys?: string[];
    outputKeys?: string[];
    classification?: ToolDef["classification"];
    /** This scope or read program refuses the tool. See `uncallable`. */
    callable?: false;
    guideRequired?: true;
    guideRequiredReasons?: GuideRequiredReason[];
  };
}

type GuideRequiredReason = "connector_required" | "approval_required" | "schema_truncated";

function namedAccounts(query: string, connectors: readonly Connector[]): Set<Connector> {
  const text = foldedName(query);
  const mentions = connectors.flatMap((connector) => {
    if (!connector.account) return [];
    const { product, label, address = "" } = connector.account;
    return [connector.id, label, address].flatMap((name) => {
      const phrase = foldedName(name);
      if (!phrase || ` ${foldedName(product)} `.includes(` ${phrase} `)) return [];
      const literal = phrase.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
      const whole = new RegExp(`(?<=^|[\\s"'\`(<])${literal}(?=[.,;:!?]*(?:$|[\\s"'\`)>]))`, "gu");
      return Array.from(text.matchAll(whole), ({ index }) => ({
        connector,
        product,
        start: index,
        end: index + phrase.length,
      }));
    });
  });
  const longest = mentions.filter(
    ({ product, start, end }) =>
      !mentions.some(
        (other) =>
          other.product === product &&
          other.start <= start &&
          other.end >= end &&
          other.end - other.start > end - start,
      ),
  );
  return new Set(
    longest
      .filter(({ connector, product }) =>
        longest.every((other) => other.product !== product || other.connector === connector),
      )
      .map(({ connector }) => connector),
  );
}

function collapseIdentical<Row extends { connector: Connector; tool: ToolDef }>(
  rows: Row[],
  query: string,
  isExactAddress: (row: Row) => boolean,
  namesAccount: (row: Row) => boolean,
  identity: (row: Row) => unknown,
): Map<Row, Row[]> {
  const named = new Set(lexicalQueryTerms(query));
  const namedWords = (connector: Connector) =>
    [...new Set(connectorNames(connector).flatMap(lexicalQueryTerms))].filter((word) => named.has(word)).length;
  const sameName = new Map<string, number>();
  for (const { tool } of rows) sameName.set(tool.name, (sameName.get(tool.name) ?? 0) + 1);
  const kept = new Map<string, { row: Row; index: number }>();
  const groups = new Map<Row, Row[]>();
  let length = 0;
  for (const row of rows) {
    if (sameName.get(row.tool.name)! > 1) {
      const key = JSON.stringify(identity(row));
      const first = kept.get(key);
      if (first) {
        groups.get(first.row)!.push(row);
        continue;
      }
      kept.set(key, { row, index: length });
      groups.set(row, [row]);
    }
    rows[length++] = row;
  }
  rows.length = length;
  const folded = new Map<Row, Row[]>();
  for (const { row, index } of kept.values()) {
    const group = groups.get(row)!;
    if (group.length === 1) continue;
    const representative =
      group.find(isExactAddress) ??
      group.find(namesAccount) ??
      group.reduce((best, candidate) =>
        namedWords(candidate.connector) > namedWords(best.connector) ? candidate : best,
      );
    rows[index] = representative;
    folded.set(
      representative,
      group.filter((other) => other !== representative),
    );
  }
  return folded;
}

function guideRequiredReasons(
  connector: Connector,
  tool: ToolDef,
  schemaTruncated: boolean,
): GuideRequiredReason[] | undefined {
  if (!connectorGuide(connector)) return undefined;
  const reasons: GuideRequiredReason[] = [];
  if (connectorGuideRequired(connector)) reasons.push("connector_required");
  if (tool.classification !== "read") reasons.push("approval_required");
  if (schemaTruncated) reasons.push("schema_truncated");
  return reasons.length > 0 ? reasons : undefined;
}

const PLAIN_FIELD_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*(?![\s\S])/;

const everyNamePlain = (keys: ReturnType<typeof schemaKeyMetadata>) =>
  [...(keys.inputKeys ?? []), ...(keys.outputKeys ?? [])].every((name) => PLAIN_FIELD_NAME.test(name));

function schemaKeyMetadata(
  input: JsonSchema,
  output: JsonSchema | undefined,
): {
  inputKeys?: string[];
  requiredInputKeys?: string[];
  outputKeys?: string[];
} {
  const inputKeys = schemaObjectKeys(input);
  const outputKeys = schemaObjectKeys(output);
  return {
    ...(inputKeys
      ? {
          inputKeys: inputKeys.properties,
          requiredInputKeys: inputKeys.required,
        }
      : {}),
    ...(outputKeys && outputKeys.properties.length > 0 ? { outputKeys: outputKeys.properties } : {}),
  };
}

/**
 * The classified-failure subset a scoped search may echo: enough to tell a
 * transient outage from one an operator must clear, and nothing more. Kept as
 * its own type rather than `CallErrorDetails` so widening the call-path
 * classifier cannot widen this discovery-surface field by accident.
 */
interface CatalogFailureDetail extends Partial<import("./errors.js").AuthorizationHandoff> {
  nextAction?: NonNullable<CallErrorDetails["nextAction"]>;
  retry?: string;
  code: string;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
}

interface CatalogDescriptionFailureDetail extends CatalogFailureDetail {
  configuredConnectors?: string[];
  nextAction?: NonNullable<CallErrorDetails["nextAction"]>;
  /** Nearby canonical addresses, closest tool name by edit distance first, ties in catalog order. */
  suggestions?: string[];
}

interface CatalogSearchFailure extends CatalogFailureDetail {
  connector: string;
  nextAction?: NonNullable<CallErrorDetails["nextAction"]>;
  retry?: string;
  /** This connector's tools are listed, from its last complete catalog. A call still checks the live one. */
  stale?: true;
  /** With `stale`: milliseconds since the downstream last confirmed that catalog. */
  ageMs?: number;
}

interface StaleListings {
  message: string;
  connectors: string[];
}

const STALE_LISTINGS_MESSAGE =
  "Not asked in this search: their tools are listed from each connector's last complete catalog. Calls still check the live catalog. Search with connector set to one of them to ask it now.";

interface StaleCatalog {
  connector: string;
  stale: CatalogStaleness;
  tools: readonly ToolDef[];
}

const isRoutineStaleListing = ({ stale, tools }: StaleCatalog) => stale.code === NOT_ASKED && tools.length > 0;

function staleCatalogFailure({ connector, stale, tools }: StaleCatalog): CatalogSearchFailure {
  const reason = stale.code === NOT_ASKED ? "was not asked in this search" : `did not answer discovery (${stale.code})`;
  const listing = tools.length
    ? "so its tools are listed from its last complete catalog"
    : "and its last complete catalog has no tools to list";
  const advice =
    stale.code === "rate_limited" || stale.downstreamWait
      ? `Wait${stale.retryAfterMs === undefined ? "" : ` ${stale.retryAfterMs} ms`} before searching with connector "${connector}".`
      : `Search with connector "${connector}" to try it now.`;
  return {
    connector,
    code: stale.code,
    message: `Connector "${connector}" ${reason}, ${listing}. Calls still check the live catalog. ${advice}`,
    retryable: true,
    ...(stale.retryAfterMs === undefined ? {} : { retryAfterMs: stale.retryAfterMs }),
    ...(tools.length ? { stale: true as const, ageMs: stale.ageMs } : {}),
  };
}

function catalogFailureText(connector: string, code: string): string {
  return code === "downstream_oauth_required"
    ? `Connector "${connector}" requires downstream OAuth authorization. When an auth error includes a handoff, give it to the user or operator.`
    : code === "auth_required"
      ? `Connector "${connector}" requires operator-managed credentials or configuration. When an auth error includes a handoff, give it to the user or operator.`
      : code === "provider_permission_denied"
        ? `Connector "${connector}" requires permission from the provider's resource owner or administrator. Reconnecting alone will not grant access.`
        : `Connector "${connector}" catalog lookup failed (${code}).`;
}

const MAX_REFRESH_DIFF_NAMES = 50;
const MAX_REFRESH_DIFF_NAME_BYTES = 8_000;
const ACCESS_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "auth_required",
  "downstream_oauth_required",
  "provider_permission_denied",
]);

export interface CatalogRefreshResult {
  connector: string;
  refreshed: boolean;
  reason?: "cooldown" | "static_catalog" | "listing_failed";
  message?: string;
  toolCount?: number;
  added?: string[];
  addedOmitted?: number;
  removed?: string[];
  removedOmitted?: number;
  lastRefreshAgoMs?: number;
  retryAfterMs?: number;
  error?: CatalogSearchFailure;
}

function boundedNames(key: "added" | "removed", names: string[]) {
  const kept: string[] = [];
  let bytes = 0;
  for (const name of names) {
    bytes += utf8Length(name);
    if (kept.length === MAX_REFRESH_DIFF_NAMES || bytes > MAX_REFRESH_DIFF_NAME_BYTES) break;
    kept.push(name);
  }
  const omitted = names.length - kept.length;
  return {
    [key]: kept,
    ...(omitted > 0 ? { [`${key}Omitted`]: omitted } : {}),
  };
}

const staleListedText = (count: number, fields: string) =>
  `${count} connector catalog${count === 1 ? " is" : "s are"} listed from an older complete catalog; inspect ${fields}.`;

/** A complete read call search found in offline operation vocabulary. */
interface CatalogReadyCall {
  connector: Connector;
  call: {
    address: string;
    args: { path: string };
    classification: "read";
    summary: string;
    guideRequired?: true;
    guideRequiredReasons?: GuideRequiredReason[];
  };
  guide?: string;
  guideSummary?: string;
}

export interface CatalogSearchPage {
  entries: CatalogSearchEntry[];
  /** First page only: fully determined operation reads, at most three. */
  readyCalls?: CatalogReadyCall[];
  /** Failures from visible catalogs, with credential failures first. */
  catalogErrors: CatalogSearchFailure[];
  /** Connectors this search did not ask, whose tools come from a saved catalog. Routine, not a failure. */
  staleListings?: StaleListings;
  absence?: {
    service: string;
    message: string;
    configuredConnectors: string[];
  };
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset?: number;
  matchMode?: "partial";
  queryAnalysis?: {
    representedTerms: string[];
    otherResultTerms: string[];
    unmatchedTerms: string[];
    truncated?: true;
    connectorScope?: string;
    unknownConnector?: true;
    configuredConnectors?: string[];
    unavailableConnectorCount?: number;
    /** Bounded typed failure for an explicitly scoped unavailable catalog. */
    catalogError?: CatalogFailureDetail;
    guide?: string;
    guideSummary?: string;
    guideRequired?: true;
    guideRequiredReasons?: GuideRequiredReason[];
    guidance?: string;
  };
}

/** Connector facts shared by every row of one connector, stated once per page. */
interface CatalogSearchConnector {
  title?: string;
  account?: ConnectorAccount;
  guide?: string;
  guideSummary?: string;
}

/**
 * The flat wire page shared by search_tools and connecta.search. Per-connector
 * facts sit once in `connectors`, keyed by the connector id that prefixes each
 * row's address; rows keep only what varies by tool.
 */
export type CatalogSearchResult = Omit<CatalogSearchPage, "entries" | "readyCalls"> & {
  tools: Array<CatalogSearchEntry["tool"]>;
  readyCalls?: Array<CatalogReadyCall["call"]>;
  connectors?: Record<string, CatalogSearchConnector>;
};

const stringListSchema = { type: "array", items: { type: "string" } } as const;
const STRING = { type: "string" } as const;
const guideRequiredProperties = {
  guideRequired: { const: true },
  guideRequiredReasons: { $ref: "#/$defs/reasons" },
};
const guideProperties = { guide: STRING, guideSummary: STRING, ...guideRequiredProperties };
const catalogFailureProperties = {
  code: { type: "string" },
  message: { type: "string" },
  retryable: { type: "boolean" },
  retryAfterMs: { type: "integer", minimum: 0 },
  stale: { const: true },
  ageMs: { type: "integer" },
  connector: { type: "string" },
  recovery: { enum: ["oauth", "operator_config", "unavailable"] },
  status: { const: "auth_required" },
  authorizationUrl: { type: "string" },
  operatorUrl: { type: "string" },
  instructions: { type: "string" },
  credential: {
    type: "object",
    required: ["label", "fields"],
    additionalProperties: false,
    properties: {
      label: { type: "string" },
      fields: {
        type: "array",
        items: {
          type: "object",
          required: ["name"],
          additionalProperties: false,
          properties: { name: { type: "string" }, guidance: { type: "string" } },
        },
      },
    },
  },
  retry: { type: "string" },
  nextAction: {
    type: "object",
    anyOf: [{ required: ["url"] }, { required: ["tool"] }, { required: ["action"] }],
    properties: {
      url: STRING,
      tool: { const: "authorize_connector" },
      action: { enum: ["contact_operator", "inspect_capabilities"] },
      purpose: STRING,
      arguments: { type: "object", properties: { connector: STRING } },
    },
  },
};

const FAILURE_REF = { $ref: "#/$defs/failure" } as const;

/**
 * The full page contract for either search adapter, which the server validates
 * every page against. `tools/list` advertises the open summary in `meta-output.ts`
 * instead. Every failure field references one local `$defs` entry, so the typed
 * auth handoff is stated once.
 */
export const CATALOG_SEARCH_RESULT_SCHEMA: JsonSchema = {
  type: "object",
  required: ["catalogErrors", "tools", "total", "offset", "limit", "hasMore"],
  additionalProperties: false,
  $defs: {
    reasons: { type: "array", items: { enum: ["connector_required", "approval_required", "schema_truncated"] } },
    failure: {
      type: "object",
      required: ["code", "message", "retryable"],
      additionalProperties: false,
      properties: catalogFailureProperties,
    },
  },
  properties: {
    catalogErrors: { type: "array", items: { allOf: [FAILURE_REF], required: ["connector"] } },
    staleListings: {
      type: "object",
      required: ["message", "connectors"],
      additionalProperties: false,
      properties: { message: STRING, connectors: { ...stringListSchema, minItems: 1 } },
    },
    absence: {
      type: "object",
      required: ["service", "message", "configuredConnectors"],
      additionalProperties: false,
      properties: {
        service: { type: "string" },
        message: { type: "string" },
        configuredConnectors: stringListSchema,
      },
    },
    tools: {
      type: "array",
      items: {
        type: "object",
        required: ["name", "address"],
        additionalProperties: false,
        properties: {
          name: { type: "string" },
          address: { type: "string" },
          alsoOn: stringListSchema,
          accountUnspecified: { const: true },
          namedAccountUnavailable: {
            type: "object",
            required: ["connector", "code"],
            additionalProperties: false,
            properties: { connector: STRING, code: STRING, retryAfterMs: { type: "integer", minimum: 0 } },
          },
          description: { type: "string" },
          descriptionTruncated: { const: true },
          inputSchema: {},
          outputSchema: {},
          signature: { type: "string" },
          schemaFormat: { enum: ["json", "text"] },
          outputSchemaSource: { const: "observed" },
          inputSchemaTruncated: { const: true },
          outputSchemaTruncated: { const: true },
          inputKeys: stringListSchema,
          requiredInputKeys: stringListSchema,
          outputKeys: stringListSchema,
          classification: { enum: ["read", "write"] },
          callable: { const: false },
          ...guideRequiredProperties,
        },
      },
    },
    readyCalls: {
      type: "array",
      maxItems: MAX_READY_CALLS,
      items: {
        type: "object",
        required: ["address", "args", "classification", "summary"],
        properties: {
          address: STRING,
          args: { type: "object", required: ["path"], additionalProperties: false, properties: { path: STRING } },
          classification: { const: "read" },
          summary: STRING,
          ...guideRequiredProperties,
        },
      },
    },
    connectors: {
      type: "object",
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: STRING,
          account: {
            type: "object",
            required: ["product", "label"],
            additionalProperties: false,
            properties: { product: STRING, label: STRING, address: STRING },
          },
          guide: STRING,
          guideSummary: STRING,
        },
      },
    },
    total: { type: "integer", minimum: 0 },
    offset: { type: "integer", minimum: 0 },
    limit: { type: "integer", minimum: 1, maximum: MAX_SEARCH_LIMIT },
    hasMore: { type: "boolean" },
    nextOffset: { type: "integer", minimum: 0 },
    matchMode: { const: "partial" },
    queryAnalysis: {
      type: "object",
      required: ["representedTerms", "otherResultTerms", "unmatchedTerms"],
      additionalProperties: false,
      properties: {
        representedTerms: stringListSchema,
        otherResultTerms: stringListSchema,
        unmatchedTerms: stringListSchema,
        truncated: { const: true },
        connectorScope: { type: "string" },
        unknownConnector: { const: true },
        configuredConnectors: stringListSchema,
        unavailableConnectorCount: { type: "integer", minimum: 0 },
        catalogError: FAILURE_REF,
        ...guideProperties,
        guidance: { type: "string" },
      },
    },
  },
};

export interface CatalogDescription {
  address: string;
  schemaFormat?: "json" | "text";
  name?: string;
  description?: string;
  descriptionTruncated?: true;
  account?: ConnectorAccount;
  guide?: string;
  guideSummary?: string;
  guideRequired?: true;
  guideRequiredReasons?: GuideRequiredReason[];
  inputSchema?: unknown;
  outputSchema?: unknown;
  signature?: string;
  outputSchemaSource?: "observed";
  inputSchemaTruncated?: true;
  outputSchemaTruncated?: true;
  annotations?: ToolDef["annotations"];
  error?: string;
  errorDetails?: CatalogDescriptionFailureDetail;
}

export interface ResolvedCatalogTool {
  connector: Connector;
  toolName: string;
  definition: ToolDef;
  /** Registry provenance at classification, private to the host. */
  classificationFresh?: boolean;
}

interface OutputSchemaResolution {
  schema?: JsonSchema;
  source?: "observed";
}

export type CatalogResolution =
  | {
      ok: true;
      resolved: ResolvedCatalogTool;
      catalogMs: number;
    }
  | {
      ok: false;
      error: CallErrorDetails;
      catalogMs: number;
      connector?: Connector;
      toolName?: string;
      cause?: unknown;
    };

function namesAsShown(connectorId: string, tool: ToolDef): unknown[] {
  const input = tool.inputSchema ?? { type: "object" };
  const keys = schemaKeyMetadata(input, tool.outputSchema);
  return [
    `${connectorId}.${tool.name}`,
    keys.inputKeys ?? [],
    keys.requiredInputKeys ?? [],
    keys.outputKeys ?? [],
    typescriptSignature(input, tool.outputSchema, { observed: false, description: false }).text,
    compactDiscoverySchema(input).text,
  ];
}

function renderSearchSchema(schema: JsonSchema, format: "compact" | "json"): { schema: unknown; truncated: boolean } {
  if (format === "json") return { schema, truncated: false };
  const compact = compactDiscoverySchema(schema);
  return { schema: compact.text, truncated: compact.truncated };
}

/**
 * Request-local catalog operations shared by MCP meta-tools and code mode.
 * Successful catalogs may be reused inside this request; failures are not
 * retained, and the service itself never escapes its request adapter.
 */
export class CatalogService {
  readonly requestScope: object;
  readonly defer: DeferredWork | undefined;
  private readonly probeTimeoutMs: number;
  private readonly discoveryBudgetMs: number;
  private readonly concurrency: number;
  private readonly searchRoute: SearchRoute;
  private readonly requestSignal: AbortSignal | undefined;
  private readonly readOnly: boolean;
  private readonly markUncallableWrites: boolean;
  private readonly discoveryOutputRules: AgentOutputRules;
  private readonly namesShown = new WeakMap<
    ToolDef[],
    { connectorId: string; secrets: SentSecrets; revision: number; shown: boolean }
  >();
  private readonly catalogs = new Map<string, RetainedCatalog>();
  private readonly revalidations = new Map<
    string,
    { identity: string; read: SharedRead<ToolDef[]>; failure?: { error: unknown } }
  >();
  private readonly searchViews = new WeakMap<ToolDef[], Map<string, ToolDef[]>>();
  private readonly health = new Map<string, HealthVerdict>();
  private readonly routes: AgentRouteNames;
  private readonly peeks = new Map<string, { identity: string; read: SharedRead<CatalogPeek | undefined> }>();
  private readonly refreshed = new Set<string>();
  private readonly staleCandidates = new Map<string, { slot: HealthSlot; order: number; position: number }>();
  private readonly closesWithRequest: boolean;
  private sharedGuides: SharedGuides | undefined;
  private refreshSlots: Semaphore.Semaphore | undefined;
  private readonly unscopedProbeTimeoutMs: number;

  constructor(
    private readonly registry: RegistryView,
    readonly baseUrl: string,
    options: {
      requestScope?: object | undefined;
      probeTimeoutMs?: number | undefined;
      /** Unscoped search's whole fan-out budget. Default `UNSCOPED_DISCOVERY_BUDGET_MS`. */
      discoveryBudgetMs?: number | undefined;
      /** Each unscoped probe's deadline. Default `UNSCOPED_PROBE_TIMEOUT_MS`. */
      unscopedProbeTimeoutMs?: number | undefined;
      concurrency?: number | undefined;
      /** The discovery route recovery records name. Default `search_tools`. */
      searchRoute?: SearchRoute | undefined;
      /** Runtime-owned tail: connector teardown, and catalog refreshes past a probe deadline. */
      defer?: DeferredWork | undefined;
      /** The request's cancellation; discovery probes end with it. */
      requestSignal?: AbortSignal | undefined;
      /**
       * A read-only endpoint: search and describe list its writes with `callable: false`.
       * Resolution still finds a write, so the call that names one is refused by code.
       */
      readOnly?: boolean | undefined;
      /**
       * A read program lists writes instead of omitting them, marked `callable: false`.
       * Omission would read as absence, and a program can drop a page-level note but
       * keeps the marker on the entry it selects.
       */
      markUncallableWrites?: boolean | undefined;
      discoveryOutputRules?: AgentOutputRules | undefined;
      /** The serving surface's names: declared schema descriptions are listed in its wording. */
      routes?: AgentRouteNames | undefined;
    } = {},
  ) {
    void CatalogService.nativePrograms;
    this.routes = options.routes ?? META_ROUTES;
    this.requestScope = options.requestScope ?? {};
    this.closesWithRequest = options.requestScope !== undefined;
    this.probeTimeoutMs = normalizeTimeoutMs(options.probeTimeoutMs) ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.discoveryBudgetMs = normalizeTimeoutMs(options.discoveryBudgetMs) ?? UNSCOPED_DISCOVERY_BUDGET_MS;
    this.unscopedProbeTimeoutMs = normalizeTimeoutMs(options.unscopedProbeTimeoutMs) ?? UNSCOPED_PROBE_TIMEOUT_MS;
    this.concurrency = resolveDiscoveryConcurrency(options.concurrency);
    this.searchRoute = options.searchRoute ?? "search_tools";
    this.requestSignal = options.requestSignal;
    this.defer = options.defer;
    this.readOnly = options.readOnly === true;
    this.markUncallableWrites = options.markUncallableWrites === true;
    this.discoveryOutputRules = options.discoveryOutputRules ?? "envelope";
  }

  /**
   * Send a caller back to discovery through the surface it can actually reach.
   * Both variants carry the same scoping arguments because `connecta.search`
   * takes the same ones `search_tools` does; only the key naming the callable
   * differs, the way the ambiguous-alias record already names a function.
   *
   * Not private: `InvocationService` builds the same class of record when a
   * call fails schema validation, and it is this catalog's route that decides
   * which key that record carries. Duplicating the branch there would let the
   * two drift.
   */
  searchRecovery(
    args: { query: string; connector?: string },
    purpose: string,
  ): NonNullable<CallErrorDetails["nextAction"]> {
    const searchArgs = {
      query: args.query,
      ...(args.connector !== undefined ? { connector: args.connector } : {}),
      includeSchemas: "compact" as const,
    };
    return this.searchRoute === "connecta.search"
      ? { function: "connecta.search", arguments: searchArgs, purpose }
      : { tool: "search_tools", arguments: searchArgs, purpose };
  }

  loadConnector(id: string, callOptions: ConnectorOperationOptions = {}): Promise<ToolDef[]> {
    return runEdge(this.loadConnectorEffect(id, callOptions));
  }

  loadConnectorEffect(id: string, callOptions: ConnectorOperationOptions = {}): Effect.Effect<ToolDef[], unknown> {
    return Effect.suspend(() =>
      duringViewEffect(
        { requestScope: this.requestScope, signal: callOptions.signal ?? this.requestSignal },
        (signal) =>
          Effect.map(this.catalog(id, { ...callOptions, signal }), (tools) =>
            carryCatalogFreshness(tools, tools.map(cloneTool)),
          ),
      ),
    ).pipe(Effect.catchDefect((error) => Effect.fail(error)));
  }

  private catalog(
    id: string,
    callOptions: ConnectorOperationOptions,
    revalidateExpired = false,
  ): Effect.Effect<ToolDef[], unknown> {
    return Effect.suspend(() => {
      const identity = this.registry.getConnector(id)?.staticTools
        ? "static"
        : retainedCatalogIdentity(this.registry.contextFor(id, this.baseUrl, this.requestScope, callOptions));
      let retained = this.catalogs.get(id);
      if (!retained || retained.identity !== identity) {
        const failed = revalidateExpired ? this.revalidations.get(id) : undefined;
        if (failed?.identity === identity && failed.failure) {
          const { error } = failed.failure;
          return Effect.flatMap(
            this.storedCatalogSince(
              id,
              (stored) => stored !== undefined && (stored.fresh || stored.expiresAt + STALE_FALLBACK_MS > Date.now()),
              callOptions.signal,
            ),
            (changed) => (changed ? this.relistForRevalidation(id, identity, callOptions) : Effect.fail(error)),
          );
        }
        retained = this.retainCatalog(id, identity);
      }
      if (!revalidateExpired) return retained.read.join(callOptions.signal);
      const joined = retained;
      const listedForThisCall = !joined.settled;
      return Effect.flatMap(joined.read.join(callOptions.signal), (tools) => {
        if (listedForThisCall || catalogIsFresh(tools)) return Effect.succeed(tools);
        const relist = () => {
          if (this.catalogs.get(id) === joined) this.catalogs.delete(id);
          return this.relistForRevalidation(id, identity, callOptions);
        };
        const fallback = catalogFallback(tools);
        if (
          !fallback ||
          fallback.usableUntil <= Date.now() ||
          catalogStaleness(tools) === undefined ||
          this.revalidations.get(id)?.read !== joined.read
        )
          return relist();
        return Effect.flatMap(
          this.storedCatalogSince(
            id,
            (stored) => stored === undefined || stored.fresh || stored.fetchedAt !== fallback.fetchedAt,
            callOptions.signal,
          ),
          (changed) => (changed ? relist() : Effect.succeed(tools)),
        );
      });
    });
  }

  private relistForRevalidation(
    id: string,
    identity: string,
    callOptions: ConnectorOperationOptions,
  ): Effect.Effect<ToolDef[], unknown> {
    const current = this.catalogs.get(id);
    if (!current || current.identity !== identity)
      this.revalidations.set(id, { identity, read: this.retainCatalog(id, identity).read });
    return this.catalog(id, callOptions);
  }

  private forgetStoredCatalog(id: string): void {
    requestReads(this.requestScope).forget(
      catalogOwnerPartition(this.registry.contextFor(id, this.baseUrl, this.requestScope)).storage,
      responseCacheKeys.prefix(id),
    );
  }

  private storedCatalogSince(
    id: string,
    changed: (stored: CatalogPeek | undefined) => boolean,
    callerSignal: AbortSignal | undefined,
  ): Effect.Effect<boolean> {
    const signal = callerSignal ?? this.requestSignal;
    return Effect.suspend(() => {
      this.forgetStoredCatalog(id);
      return withDeadlineEffect<CatalogPeek | undefined, unknown, never>(
        (peekSignal) =>
          registryProgram(this.registry, "peekCatalog", id, this.baseUrl, this.requestScope, { signal: peekSignal }),
        {
          ...(signal ? { signal } : {}),
          timeoutMs: STALE_READ_TIMEOUT_MS,
          timeoutError: new ConnectorCallError("timeout", `catalog peek of "${id}" timed out`),
        },
      );
    }).pipe(
      Effect.map((stored) => changed(stored)),
      Effect.catchCause(() => Effect.succeed(true)),
    );
  }

  private retainCatalog(id: string, identity: string): RetainedCatalog {
    const started: SharedRead<ToolDef[]> = new SharedRead(
      (signal) =>
        registryProgram(this.registry, "getTools", id, this.baseUrl, this.requestScope, {
          signal,
          timeoutMs: this.probeTimeoutMs,
          ...(this.defer ? { defer: this.defer } : {}),
        }).pipe(
          Effect.map((tools) => {
            traceFor(this.requestScope)?.record(
              "catalog.accepted",
              0,
              utf8Length(JSON.stringify(tools)),
              0,
              0,
              tools.length,
            );
            return carryCatalogFreshness(tools, this.routedTools(this.registry.getConnector(id), tools));
          }),
          Effect.tapError((failure) =>
            Effect.sync(() => {
              const revalidation = this.revalidations.get(id);
              if (revalidation?.read === started && !signal.aborted) revalidation.failure = { error: failure };
            }),
          ),
        ),
      (succeeded) => {
        const kept = this.catalogs.get(id);
        if (kept?.read !== started) return;
        kept.settled = true;
        if (!succeeded) this.catalogs.delete(id);
      },
      this.requestScope,
    );
    const retained = { identity, read: started, settled: false };
    this.catalogs.set(id, retained);
    return retained;
  }

  private routedTools(connector: Connector | undefined, tools: readonly ToolDef[]): ToolDef[] {
    if (!rewordsTools(connector, this.routes)) return tools.map(snapshotTool);
    return tools.map((tool) => {
      const copy = cloneTool(tool);
      routeToolInPlace(connector, copy, this.routes);
      return copy;
    });
  }

  private servesWrite(connector: Connector | undefined, toolName: string): boolean {
    return !this.readOnly && connector !== undefined && !this.registry.refusesWrite(connector, toolName);
  }

  /** A write no route of this scope can run. */
  private scopeRefuses(connector: Connector, tool: ToolDef): boolean {
    return tool.classification !== "read" && !this.servesWrite(connector, tool.name);
  }

  /** Discovery's `callable: false`: this scope refuses the write, or this read program refuses it. */
  private uncallable(connector: Connector, tool: ToolDef): boolean {
    return this.scopeRefuses(connector, tool) || (this.markUncallableWrites && readProgramRefuses(tool));
  }

  private searchView(tools: ToolDef[], safety: CatalogSearchArgs["safety"]): ToolDef[] {
    const key = safety ?? "all";
    let views = this.searchViews.get(tools);
    if (!views) {
      views = new Map();
      this.searchViews.set(tools, views);
    }
    let view = views.get(key);
    if (!view) {
      view = toolsForSafety(tools, safety ?? "all");
      carryLexicalCatalog(tools, view);
      const stale = catalogStaleness(tools);
      if (stale) markCatalogStale(view, stale);
      views.set(key, view);
    }
    return view;
  }

  private peek(id: string, timeoutMs: number, ranksOnly = false): Effect.Effect<CatalogPeek | undefined> {
    return withDeadlineEffect((signal) => this.joinPeek(id, signal, ranksOnly), {
      ...(this.requestSignal ? { signal: this.requestSignal } : {}),
      timeoutMs,
      timeoutError: new ConnectorCallError("timeout", `catalog peek of "${id}" timed out`),
    }).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
  }

  private joinPeek(
    id: string,
    signal: AbortSignal,
    ranksOnly: boolean,
  ): Effect.Effect<CatalogPeek | undefined, unknown> {
    return Effect.suspend(() => {
      const identity = JSON.stringify([
        ranksOnly,
        retainedCatalogIdentity(this.registry.contextFor(id, this.baseUrl, this.requestScope)),
      ]);
      let retained = this.peeks.get(id);
      if (!retained || retained.identity !== identity) {
        const started: SharedRead<CatalogPeek | undefined> = new SharedRead(
          (signal) =>
            registryProgram(this.registry, "peekCatalog", id, this.baseUrl, this.requestScope, { signal, ranksOnly }),
          (succeeded) => {
            if (!succeeded && this.peeks.get(id)?.read === started) this.peeks.delete(id);
          },
          this.requestScope,
        );
        retained = { identity, read: started };
        this.peeks.set(id, retained);
      }
      return retained.read.join(signal);
    });
  }

  /**
   * A peek as this discovery's answer for a connector that did not. Whatever a
   * listing would hide stays hidden: the view is filtered like a live one, and
   * the mark is what makes search and native listing report it.
   */
  private staleListing(id: string, peek: CatalogPeek, failure: Omit<CatalogStaleness, "ageMs">): ToolDef[] | undefined {
    let tools: ToolDef[] | undefined;
    try {
      tools = peek.tools();
    } catch {
      return undefined;
    }
    if (!tools) return undefined;
    return this.searchView(
      markCatalogStale(this.routedTools(this.registry.getConnector(id), tools), {
        ...failure,
        ageMs: Math.max(0, Date.now() - peek.fetchedAt),
      }),
      "all",
    );
  }

  /**
   * Refresh a catalog whose probe ran out of time, or whose expired catalog an
   * unscoped search listed, in a request scope of its own under `defer`, the runtime's tail. Nothing here shares this request's
   * signal, transports or reads, so nothing request-bound outlives the request
   * (INV-7); the refresh owns its transport and closes it within its own
   * deadline, which Workers `waitUntil` covers. It lists like any discovery:
   * a partial walk publishes nothing (INV-8) and no authorization starts
   * (INV-10). The health record's lease keeps other requests from starting
   * another while this one runs, and its result settles that record.
   *
   * Every step answers to one clock, started as it is scheduled, so queueing,
   * a slow claim and a slow settlement spend the same tail. Waiting on storage
   * stops at its limit; a write already sent is left to land or to lapse.
   */
  private queueStaleRefresh(id: string, slot: HealthSlot, order: number, position: number): void {
    if (this.staleCandidates.has(id)) return;
    this.staleCandidates.set(id, { slot, order, position });
    if (this.staleCandidates.size === 1) requestOwner(this.requestScope).own(() => this.startStaleRefreshes());
  }

  private startStaleRefreshes(): void {
    const chosen = [...this.staleCandidates]
      .sort(([, a], [, b]) => a.order - b.order || a.position - b.position)
      .slice(0, Math.min(this.concurrency, MAX_STALE_REFRESHES));
    this.staleCandidates.clear();
    for (const [id, { slot }] of chosen) {
      this.refreshLater(id, slot, 0, { refresh: true });
      if (!this.refreshed.has(id)) continue;
      staleRefreshAttempts.delete(slot.key);
      staleRefreshAttempts.set(slot.key, Date.now());
      if (staleRefreshAttempts.size > MAX_REFRESH_ATTEMPTS_KEPT)
        staleRefreshAttempts.delete(staleRefreshAttempts.keys().next().value!);
    }
  }

  private refreshLater(id: string, slot: HealthSlot, spentMs: number, lease: { refresh?: boolean } = {}): void {
    const tailMs = Math.min(this.probeTimeoutMs, CATALOG_REFRESH_TIMEOUT_MS);
    const closeMs = Math.min(REFRESH_CLOSE_MS, Math.floor(tailMs / 4));
    const settleMs = Math.min(REFRESH_SETTLE_MS, Math.floor(tailMs / 4));
    if (!this.defer || this.refreshed.has(id) || tailMs - closeMs - settleMs <= spentMs) return;
    this.refreshed.add(id);
    const scope = {};
    const connector = this.registry.getConnector(id);
    const endsAt = Date.now() + tailMs;
    const listEnd = endsAt - closeMs - settleMs;
    const timeoutError = new ConnectorCallError("timeout", `catalog refresh of "${id}" timed out`);
    const until = <A>(limit: number, storage: Effect.Effect<A>, otherwise: A): Effect.Effect<A> =>
      Effect.suspend(() =>
        limit <= Date.now()
          ? Effect.succeed(otherwise)
          : withDeadlineEffect(() => storage, { timeoutMs: limit - Date.now(), timeoutError }).pipe(
              Effect.catchCause(() => Effect.succeed(otherwise)),
            ),
      );
    const refresh = Effect.gen({ self: this }, function* () {
      const claimed = yield* until(listEnd, claimDiscoveryProbe(slot, endsAt + CLAIM_MARGIN_MS, lease), false);
      const timeoutMs = listEnd - Date.now();
      if (!claimed || !connector || timeoutMs <= 0) return;
      const started = Date.now();
      const result = yield* Effect.result(
        withDeadlineEffect(
          (signal) =>
            registryProgram(this.registry, "getTools", id, this.baseUrl, scope, {
              signal,
              timeoutMs,
              ...(this.defer ? { defer: this.defer } : {}),
            }),
          { timeoutMs, timeoutError },
        ),
      );
      yield* until(
        endsAt - closeMs,
        settleDiscoveryHealth(
          slot,
          Result.isSuccess(result)
            ? { ok: true }
            : {
                ok: false,
                failure: result.failure,
                timedOut: result.failure === timeoutError,
                elapsedMs: Date.now() - started,
              },
          { refresh: true },
        ),
        undefined,
      );
    });
    this.refreshSlots ??= Semaphore.makeUnsafe(this.concurrency);
    detach(
      this.refreshSlots
        .withPermits(1)(refresh)
        .pipe(
          Effect.ensuring(
            Effect.suspend(() =>
              connector
                ? closeScope(connector, this.registry.contextFor(id, this.baseUrl, scope), this.defer)
                : Effect.void,
            ),
          ),
        ),
      { waitUntil: this.defer },
    );
  }

  private discoveryCatalogs(
    ids: readonly string[],
    route: SearchRoute | "connecta.describe" | "tools/list",
    probeTimeouts = new Map<string, Error>(),
  ): Effect.Effect<Array<Result.Result<ToolDef[], unknown>>> {
    return Effect.forEach(
      ids,
      (id) =>
        Effect.suspend(() => {
          const timeoutError = new ConnectorCallError(
            "timeout",
            `${route} probe of "${id}" timed out after ${this.probeTimeoutMs}ms`,
          );
          probeTimeouts.set(id, timeoutError);
          return Effect.result(this.probe(id, this.probeTimeoutMs, timeoutError));
        }),
      { concurrency: this.concurrency },
    );
  }

  private shownWhole(
    ids: readonly string[],
    catalogs: Array<Result.Result<ToolDef[], unknown>>,
  ): Array<Result.Result<ToolDef[], unknown>> {
    const secrets = sentSecretsForRequest(this.requestScope);
    if (!secrets.holdsPrivate()) return catalogs;
    return catalogs.map((catalog, index) =>
      Result.isSuccess(catalog) && !this.listedNamesShown(secrets, ids[index]!, catalog.success)
        ? Result.fail(
            new ConnectorCallError(
              "connector_call_failed",
              "This connector's catalog holds a tool or schema name that matches a value sent in this request, so it is not listed in this request.",
              { retryable: false },
            ),
          )
        : catalog,
    );
  }

  private listedNamesShown(secrets: SentSecrets, connectorId: string, tools: ToolDef[]): boolean {
    if (!secrets.holdsPrivate()) return true;
    const known = this.namesShown.get(tools);
    if (known?.connectorId === connectorId && known.secrets === secrets && known.revision === secrets.revision)
      return known.shown;
    const shown = namesShownWhole(
      secrets,
      tools,
      this.discoveryOutputRules,
      tools.map((tool) => namesAsShown(connectorId, tool)),
    );
    this.namesShown.set(tools, { connectorId, secrets, revision: secrets.revision, shown });
    return shown;
  }

  /** Only `CATALOG_PEEK_CONCURRENCY` peeks run at once, and a credential registered after a catalog
   * was scanned has it scanned again, so every peek's credential is read beside the first of them. */
  private readStoredCredentials(ids: readonly string[], budgetEnd: number): Effect.Effect<void> {
    return Effect.suspend(() => {
      const unread = ids.flatMap((id) => {
        const connector = this.registry.getConnector(id);
        return connector?.peekCatalog && !connector.staticTools && !this.holdsCatalog(id) ? [connector] : [];
      });
      if (unread.length < 2) return Effect.void;
      return Effect.forEach(
        unread,
        (connector) =>
          readStoredCredentialEffect(
            connector,
            this.registry.contextFor(
              connector.id,
              this.baseUrl,
              this.requestScope,
              this.requestSignal ? { signal: this.requestSignal } : {},
            ),
          ),
        { concurrency: "unbounded", discard: true },
      ).pipe(
        Effect.timeoutOrElse({
          duration: Math.max(0, Math.min(CREDENTIALS_FIRST_MS, budgetEnd - Date.now())),
          orElse: () => Effect.void,
        }),
      );
    });
  }

  private searchCatalogs(
    ids: readonly string[],
    mode: "scoped" | "unscoped" | "native",
    { budgetEnd = Infinity, ranksOnly = false, again = false } = {},
  ): Effect.Effect<Array<Result.Result<ToolDef[], unknown>>> {
    return Effect.gen({ self: this }, function* () {
      const scoped = mode === "scoped";
      const ranks = (id: string) => ranksOnly && !rewordsTools(this.registry.getConnector(id), this.routes);
      const shortDeadline = Math.min(this.probeTimeoutMs, this.unscopedProbeTimeoutMs);
      const budgeted = mode === "unscoped";
      const route = mode === "native" ? "tools/list" : this.searchRoute;
      const settleReserve =
        budgeted && !again ? Math.min(SETTLE_RESERVE_MS, Math.floor(this.discoveryBudgetMs / 10)) : 0;
      const slots = yield* Semaphore.make(this.concurrency);
      const peekSlots = yield* Semaphore.make(CATALOG_PEEK_CONCURRENCY);
      const withinBudget = <A>(io: Effect.Effect<A>, unknown: A): Effect.Effect<A> =>
        Effect.suspend(() =>
          Date.now() >= budgetEnd || this.requestSignal?.aborted ? Effect.succeed(unknown) : Effect.uninterruptible(io),
        );
      const unread = ids.filter((id) => {
        const known = this.health.get(id);
        return (
          !known ||
          (!scoped && known.skip !== undefined && (known.skip.retryAt <= Date.now() || needsSignIn(known.skip.code)))
        );
      });
      const readHealth = Effect.map(
        withinBudget(
          readDiscoveryHealth(this.registry, unread, this.baseUrl, this.requestScope, { skip: !scoped }),
          unread.map((): HealthVerdict => ({})),
        ),
        (read) => unread.forEach((id, index) => this.health.set(id, read[index]!)),
      );
      const healthRead = yield* Deferred.make<void>();
      const settleOne = (outcome: SearchProbe): Effect.Effect<void> => {
        const slot = this.health.get(outcome.id)?.slot;
        const { result, settle } = outcome;
        if (!settle || !slot || this.requestSignal?.aborted) return Effect.void;
        return Effect.map(
          withinBudget(
            settleDiscoveryHealth(
              slot,
              Result.isSuccess(result)
                ? { ok: true }
                : {
                    ok: false,
                    failure: result.failure,
                    timedOut: result.failure === settle.timeoutError,
                    elapsedMs: settle.elapsedMs,
                  },
            ),
            undefined,
          ),
          (settled) => {
            if (settled) this.health.set(outcome.id, settled);
          },
        );
      };
      const probeOne = (id: string): Effect.Effect<SearchProbe> =>
        Effect.gen({ self: this }, function* () {
          const connector = this.registry.getConnector(id);
          if (!scoped && (connector?.staticTools || this.holdsCatalog(id)))
            return {
              id,
              result: yield* Effect.result(
                this.probe(
                  id,
                  this.probeTimeoutMs,
                  new ConnectorCallError(
                    "timeout",
                    `${route} probe of "${id}" timed out after ${this.probeTimeoutMs}ms`,
                  ),
                ),
              ),
            };
          const peekWithinBudget = Effect.suspend(() =>
            !scoped && connector?.peekCatalog && Date.now() < budgetEnd
              ? peekSlots.withPermits(1)(this.peek(id, this.storedReadMs(), ranks(id)))
              : Effect.succeed(undefined),
          );
          let peek = yield* peekWithinBudget;
          if (!scoped) {
            const peekedAt = Date.now();
            yield* Deferred.await(healthRead);
            if (peek && Date.now() - peekedAt > PEEK_KEPT_WAITING_FOR_HEALTH_MS) {
              this.peeks.delete(id);
              this.forgetStoredCatalog(id);
              peek = yield* peekWithinBudget;
            }
          }
          const verdict = scoped ? undefined : this.health.get(id);
          const skip = verdict?.skip;
          const notAskedCode = () => {
            const failure = verdict?.failure;
            return failure && !(peek && peek.fetchedAt >= failure.observedAt) ? failure.code : NOT_ASKED;
          };
          const staleAnswer = (failure: Omit<CatalogStaleness, "ageMs">, waited = true) =>
            Effect.gen({ self: this }, function* () {
              if (scoped || this.requestSignal?.aborted) return undefined;
              if (waited) this.peeks.delete(id);
              if (waited || !peek) peek = yield* this.peek(id, STALE_READ_TIMEOUT_MS, ranks(id));
              return peek ? this.staleListing(id, peek, failure) : undefined;
            });
          const leasedForRefresh = mode === "native" && skip?.refresh === true && skip.retryAt > Date.now();
          if (leasedForRefresh) this.health.set(id, {});
          if (skip && skip.retryAt > Date.now() && !peek?.fresh && !leasedForRefresh) {
            const retryAfterMs = Math.ceil(skip.retryAt - Date.now());
            if (staleListingAllowed(skip.code, true) || (skip.refresh && verdict?.failure)) {
              const stale = yield* staleAnswer(
                skip.refresh
                  ? { code: notAskedCode(), retryAfterMs }
                  : {
                      code: skip.code,
                      retryAfterMs,
                      ...(skip.downstreamWait ? { downstreamWait: true as const } : {}),
                    },
                false,
              );
              if (stale) return { id, result: Result.succeed(stale) };
            }
            if (mode !== "native")
              return {
                id,
                result: Result.fail(
                  skip.refresh
                    ? new DiscoveryNotAsked("refreshing", retryAfterMs)
                    : new DiscoverySkipped(skip.code, retryAfterMs, skip.downstreamWait === true),
                ),
              };
          }
          if (
            budgeted &&
            peek &&
            !peek.fresh &&
            this.defer &&
            this.closesWithRequest &&
            verdict?.slot &&
            !this.requestSignal?.aborted
          ) {
            const stale = this.staleListing(id, peek, { code: notAskedCode() });
            if (stale) {
              const triedAt = Math.max(staleRefreshAttempts.get(verdict.slot.key) ?? 0, skip?.retryAt ?? 0);
              this.queueStaleRefresh(id, verdict.slot, Math.max(peek.fetchedAt, triedAt), ids.indexOf(id));
              return { id, result: Result.succeed(stale) };
            }
          }
          const deadline = scoped || (mode === "native" && !peek) ? this.probeTimeoutMs : shortDeadline;
          const timeoutFor = (remaining: number) => {
            const budgetCut = remaining < deadline;
            return {
              budgetCut,
              timeoutMs: budgetCut ? remaining : deadline,
              timeoutError: budgetCut
                ? new ConnectorCallError(
                    "timeout",
                    `${route} stopped probing "${id}" at the ${this.discoveryBudgetMs}ms discovery budget`,
                  )
                : new ConnectorCallError("timeout", `${route} probe of "${id}" timed out after ${deadline}ms`),
            };
          };
          const asked = Effect.gen({ self: this }, function* () {
            const remaining = () => (peek?.fresh ? Infinity : Math.ceil(budgetEnd - settleReserve - Date.now()));
            let plan = timeoutFor(remaining());
            if (plan.timeoutMs <= 0)
              return {
                result: Result.fail(new DiscoveryNotAsked("budget")) as Result.Result<ToolDef[], unknown>,
                plan,
              };
            if (budgeted && skip && verdict?.slot && !peek?.fresh) {
              const leaseUntil = budgetEnd + CLAIM_MARGIN_MS;
              const claimed = yield* withinBudget(claimDiscoveryProbe(verdict.slot, leaseUntil), false);
              if (!claimed) {
                this.health.set(id, { slot: verdict.slot, skip: { code: skip.code, retryAt: leaseUntil } });
                const retryAfterMs = Math.max(1, Math.ceil(leaseUntil - Date.now()));
                return {
                  result: Result.fail(
                    skip.refresh
                      ? new DiscoveryNotAsked("refreshing", retryAfterMs)
                      : new DiscoverySkipped(skip.code, retryAfterMs),
                  ) as Result.Result<ToolDef[], unknown>,
                  plan,
                };
              }
              this.health.set(id, { slot: verdict.slot });
              plan = timeoutFor(remaining());
              if (plan.timeoutMs <= 0)
                return {
                  result: Result.fail(new DiscoveryNotAsked("budget")) as Result.Result<ToolDef[], unknown>,
                  plan,
                };
            }
            const started = Date.now();
            const ranked = peek?.ranksOnly && peek.fresh ? peek.tools() : undefined;
            const result = ranked
              ? Result.succeed(this.searchView(this.routedTools(connector, ranked), "all"))
              : yield* Effect.result(this.probe(id, plan.timeoutMs, plan.timeoutError));
            return { result, plan, elapsedMs: Date.now() - started };
          });
          const { result, plan, elapsedMs } = (peek?.fresh ? yield* asked : yield* slots.withPermits(1)(asked)) as {
            result: Result.Result<ToolDef[], unknown>;
            plan: ReturnType<typeof timeoutFor>;
            elapsedMs?: number;
          };
          if (elapsedMs === undefined) {
            if (Result.isFailure(result)) {
              const failure = result.failure;
              const stale = yield* staleAnswer(
                failure instanceof DiscoverySkipped
                  ? { code: failure.code, retryAfterMs: failure.retryAfterMs }
                  : failure instanceof DiscoveryNotAsked
                    ? {
                        code: notAskedCode(),
                        ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
                      }
                    : { code: "timeout" },
              );
              if (stale) return { id, result: Result.succeed(stale) };
            }
            return { id, result };
          }
          const outcome: SearchProbe =
            plan.budgetCut && Result.isFailure(result) && result.failure === plan.timeoutError
              ? { id, result }
              : { id, result, settle: { timeoutError: plan.timeoutError, elapsedMs } };
          if (scoped) return outcome;
          if (!((skip || verdict?.failure) && peek?.fresh)) yield* settleOne(outcome);
          if (Result.isSuccess(result)) return { id, result };
          const failure = result.failure;
          if (failure === plan.timeoutError && !plan.budgetCut) {
            const recorded = this.health.get(id);
            if (recorded?.slot && recorded.recorded) this.refreshLater(id, recorded.slot, plan.timeoutMs);
          }
          const classified: Pick<CallErrorDetails, "code" | "retryable" | "retryAfterMs"> =
            failure === plan.timeoutError
              ? { code: "timeout", retryable: true }
              : classifyCallError(failure, "catalog_lookup_failed");
          if (staleListingAllowed(classified.code, classified.retryable)) {
            const stale = yield* staleAnswer({
              code: classified.code,
              ...(classified.retryAfterMs === undefined
                ? {}
                : { retryAfterMs: classified.retryAfterMs, downstreamWait: true as const }),
            });
            if (stale) return { id, result: Result.succeed(stale) };
          }
          return { id, result };
        });
      if (!scoped) {
        const [, , probed] = yield* Effect.all(
          [
            Effect.ensuring(readHealth, Deferred.succeed(healthRead, undefined)),
            this.readStoredCredentials(ids, budgetEnd),
            Effect.forEach(
              ids,
              (id) =>
                again
                  ? Effect.timeoutOrElse(probeOne(id), {
                      duration: Math.max(0, budgetEnd - Date.now()),
                      orElse: () => Effect.succeed({ id, result: Result.fail(new DiscoveryNotAsked("budget")) }),
                    })
                  : probeOne(id),
              { concurrency: "unbounded" },
            ),
          ],
          { concurrency: 3 },
        );
        return probed.map((outcome) => outcome.result);
      }
      const [, probed] = yield* Effect.all(
        [readHealth, Effect.forEach(ids, probeOne, { concurrency: this.concurrency })],
        { concurrency: 2 },
      );
      yield* Effect.forEach(probed, settleOne, { concurrency: "unbounded" });
      return probed.map((outcome) => outcome.result);
    });
  }

  /** What a search found, with the catalogs it ranked from records, or only those of `chosen`, read
   * whole from storage in the time a first read has. Only one that storage cannot give is asked for,
   * and within the budget. */
  private readRankedWhole(
    ids: readonly string[],
    found: ReadonlyArray<Result.Result<ToolDef[], unknown>>,
    budgetEnd: number,
    chosen: ReadonlySet<string> = new Set(ids),
  ): Effect.Effect<Array<Result.Result<ToolDef[], unknown>>> {
    return Effect.gen({ self: this }, function* () {
      const whole = new Map<string, Result.Result<ToolDef[], unknown>>();
      const unread: string[] = [];
      const readOne = (id: string, ranked: ToolDef[]) =>
        Effect.gen({ self: this }, function* () {
          const peek = yield* this.peek(id, this.storedReadMs());
          const staleness = catalogStaleness(ranked);
          const stale = peek && staleness && this.staleListing(id, peek, staleness);
          if (stale) whole.set(id, Result.succeed(stale));
          else if (staleness && staleness.code !== NOT_ASKED)
            whole.set(id, Result.fail(new ConnectorCallError(staleness.code as "timeout", "Catalog lookup failed")));
          else {
            const listing = peek && !staleness ? this.storedListing(id, peek) : undefined;
            if (listing) whole.set(id, listing);
            else unread.push(id);
          }
        });
      yield* Effect.forEach(
        ids.flatMap((id, index) => {
          const catalog = found[index]!;
          return chosen.has(id) && rankedFromRecord(catalog) ? [[id, catalog.success] as const] : [];
        }),
        ([id, ranked]) => readOne(id, ranked),
        { concurrency: CATALOG_PEEK_CONCURRENCY, discard: true },
      );
      if (unread.length > 0) {
        const asked = yield* this.searchCatalogs(unread, "unscoped", { budgetEnd, again: true });
        unread.forEach((id, index) => whole.set(id, asked[index]!));
      }
      return ids.map((id, index) => whole.get(id) ?? found[index]!);
    });
  }

  private storedListing(id: string, peek: CatalogPeek): Result.Result<ToolDef[], unknown> | undefined {
    try {
      const tools = peek.tools();
      return tools && Result.succeed(this.searchView(this.routedTools(this.registry.getConnector(id), tools), "all"));
    } catch (error) {
      return Result.fail(error);
    }
  }

  /** What a search's read of one stored catalog may take. */
  private storedReadMs(): number {
    return Math.max(Math.min(this.probeTimeoutMs, this.unscopedProbeTimeoutMs), STALE_READ_TIMEOUT_MS);
  }

  /** What reading ranked tools' schemas from storage may take, however little of the budget is left. */
  private storedRowsMs(budgetEnd: number): number {
    return Math.max(STALE_READ_TIMEOUT_MS, Math.min(this.storedReadMs(), budgetEnd - Date.now()));
  }

  private holdsCatalog(id: string): boolean {
    const held = this.catalogs.get(id);
    return (
      held?.settled === true &&
      held.identity === retainedCatalogIdentity(this.registry.contextFor(id, this.baseUrl, this.requestScope))
    );
  }

  private probe(id: string, timeoutMs: number, timeoutError: Error): Effect.Effect<ToolDef[], unknown> {
    return withDeadlineEffect(
      (signal) => Effect.map(this.catalog(id, { signal }), (tools) => this.searchView(tools, "all")),
      { ...(this.requestSignal ? { signal: this.requestSignal } : {}), timeoutMs, timeoutError },
    );
  }

  /**
   * Every visible catalog, writes included, for a native `tools/list`, which
   * omits the writes this scope refuses. Each catalog settles on its own, so
   * one unavailable connector is an `error` entry beside the others rather
   * than a failed listing.
   */
  listCatalogs(
    connectors = this.registry.listConnectors(),
    allowStale = false,
  ): Promise<Array<{ connector: Connector; tools: ToolDef[] } | { connector: Connector; error: unknown }>> {
    return runEdge(this.listCatalogsEffect(connectors, allowStale));
  }

  /**
   * `allowStale` is for a listing only. Resolving a native call must not pass
   * it: uniqueness and authority come from a catalog that answered.
   */
  listCatalogsEffect(connectors?: Connector[], allowStale = false) {
    return duringViewEffect({ requestScope: this.requestScope, signal: this.requestSignal }, () =>
      Effect.suspend(() => {
        const visible = connectors ?? this.registry.listConnectors();
        const ids = visible.map((connector) => connector.id);
        return Effect.map(
          allowStale
            ? Effect.map(this.searchCatalogs(ids, "native"), (catalogs) => this.shownWhole(ids, catalogs))
            : this.discoveryCatalogs(ids, "tools/list"),
          (results) =>
            results.map((result, index) => {
              const connector = visible[index]!;
              return Result.isSuccess(result)
                ? { connector, tools: carryCatalogFreshness(result.success, result.success.map(snapshotTool)) }
                : { connector, error: result.failure };
            }),
        );
      }),
    ).pipe(Effect.catchDefect((error) => Effect.fail(error)));
  }

  private outputSchema(connectorId: string, tool: ToolDef): OutputSchemaResolution {
    if (tool.outputSchema) return { schema: tool.outputSchema };
    const observed = this.registry.observedOutputSchema(connectorId, tool);
    return observed ? { schema: observed, source: "observed" } : {};
  }

  private unknownAddressFailure(address: string, query: string): CatalogResolution {
    return {
      ok: false,
      error: {
        ...framingError("unknown_address", `Unknown address "${boundedEchoText(address)}"`),
        configuredConnectors: this.registry.listConnectors().map((connector) => connector.id),
        nextAction: this.searchRecovery(
          { query: recoveryQuery(query) },
          "Find the configured canonical address before retrying.",
        ),
      },
      catalogMs: 0,
    };
  }

  private catalogLoadFailure(
    cause: unknown,
    started: number,
    connector: Connector,
    toolName: string,
  ): CatalogResolution {
    return {
      ok: false,
      error: classifyCallError(cause, "catalog_lookup_failed"),
      catalogMs: Date.now() - started,
      connector,
      toolName,
      cause,
    };
  }

  private unknownToolFailure(
    toolName: string,
    connector: Connector,
    started: number,
    tools: ToolDef[],
  ): CatalogResolution {
    const suggestions =
      hasControlCharacters(toolName) ||
      !this.listedNamesShown(sentSecretsForRequest(this.requestScope), connector.id, tools)
        ? []
        : describeSuggestions(connector.id, toolName, tools);
    const unknown = hasControlCharacters(toolName)
      ? `Unknown tool on connector "${connector.id}"`
      : `Unknown tool "${boundedEchoText(toolName)}" on connector "${connector.id}"`;
    return {
      ok: false,
      error: {
        ...framingError(
          "unknown_tool",
          this.servesWrite(connector, toolName)
            ? unknown
            : `${unknown}. Writes refused here are listed by search with callable: false.`,
        ),
        nextAction: this.searchRecovery(
          { query: hasControlCharacters(toolName) ? "" : recoveryQuery(toolName), connector: connector.id },
          "Find the connector's current canonical tool address.",
        ),
        ...(suggestions.length > 0 ? { suggestions } : {}),
      },
      catalogMs: Date.now() - started,
      connector,
      toolName,
    };
  }

  resolveTool(address: string, callOptions: ConnectorOperationOptions = {}): Promise<CatalogResolution> {
    return runEdge(
      duringViewEffect(
        { requestScope: this.requestScope, signal: callOptions.signal ?? this.requestSignal },
        (signal) => this.resolve(address, { ...callOptions, signal }),
      ),
    );
  }

  resolve(
    address: string,
    callOptions: ConnectorOperationOptions = {},
    revalidateExpired = false,
  ): Effect.Effect<CatalogResolution> {
    return Effect.suspend(() => {
      const resolved = this.registry.resolveAddress(address);
      if (!resolved) {
        return Effect.succeed(this.unknownAddressFailure(address, address));
      }
      const { connector, toolName } = resolved;
      const started = Date.now();
      return Effect.match(this.catalog(connector.id, callOptions, revalidateExpired), {
        onFailure: (cause) => this.catalogLoadFailure(cause, started, connector, toolName),
        onSuccess: (tools): CatalogResolution => {
          const definition = tools.find((tool) => tool.name === toolName);
          if (!definition) {
            return this.unknownToolFailure(toolName, connector, started, tools);
          }
          return {
            ok: true,
            resolved: {
              connector,
              toolName,
              definition: cloneTool(definition),
              classificationFresh: catalogIsFresh(tools),
            },
            catalogMs: Date.now() - started,
          };
        },
      });
    });
  }

  private catalogFailure(connector: Connector, failure: unknown): Effect.Effect<CatalogSearchFailure> {
    return Effect.gen({ self: this }, function* () {
      if (failure instanceof DiscoveryNotAsked)
        return {
          connector: connector.id,
          code: NOT_ASKED,
          message: `Connector "${connector.id}" was not asked: ${
            failure.reason === "budget"
              ? "this search's discovery budget ran out first"
              : "another search is refreshing its catalog"
          }. Search with connector "${connector.id}" to try it now.`,
          retryable: true,
          ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
        };
      const signInSkip = failure instanceof DiscoverySkipped && needsSignIn(failure.code) ? failure : undefined;
      if (failure instanceof DiscoverySkipped && !signInSkip) {
        return {
          connector: connector.id,
          code: failure.code,
          message: `Connector "${connector.id}" was skipped because its catalog lookup failed recently (${failure.code}). ${
            failure.downstreamWait
              ? `Wait ${failure.retryAfterMs} ms before searching with connector "${connector.id}".`
              : `Search with connector "${connector.id}" to try it now.`
          }`,
          retryable: true,
          retryAfterMs: failure.retryAfterMs,
          ...(["unavailable", "catalog_lookup_failed", "unsupported_capability"].includes(failure.code)
            ? { nextAction: utilityRecovery(failure.code, "Catalog lookup is unavailable.").nextAction }
            : {}),
        };
      }
      const classified: Pick<CallErrorDetails, "code" | "retryable" | "retryAfterMs"> = signInSkip
        ? { code: signInSkip.code, retryable: false }
        : classifyCallError(failure, "catalog_lookup_failed");
      const error: CatalogSearchFailure = {
        connector: connector.id,
        code: classified.code,
        message:
          (signInSkip
            ? `Connector "${connector.id}" was skipped because it needed sign-in when last asked. Search with connector "${connector.id}" to ask it again. `
            : "") + catalogFailureText(connector.id, classified.code),
        retryable: classified.retryable,
        ...(classified.retryAfterMs === undefined ? {} : { retryAfterMs: classified.retryAfterMs }),
      };
      if (error.code === "auth_required" || error.code === "downstream_oauth_required") {
        error.recovery = connector.startAuth
          ? "oauth"
          : this.registry.credentialUiAvailable() &&
              connector.credential &&
              this.registry.contextFor(connector.id, this.baseUrl, this.requestScope).credential
            ? "operator_config"
            : "unavailable";
        error.nextAction = {
          tool: "authorize_connector",
          arguments: { connector: connector.id },
          operatorHandoff: "Give the URL and instructions it returns to the operator.",
        };
        error.retry = `Retry discovery after the operator completes recovery for "${connector.id}".`;
      } else if (error.code === "provider_permission_denied") {
        error.retry =
          "Ask the provider's resource owner or administrator to grant the required permission or scope, then retry. Reconnecting alone will not grant access.";
      }
      if (["unavailable", "catalog_lookup_failed", "unsupported_capability"].includes(error.code)) {
        error.nextAction = utilityRecovery(error.code, error.message).nextAction;
      }
      return yield* withAuthorizationHandoffEffect(this.requestScope, error);
    });
  }

  refreshConnector(id: string): Promise<CatalogRefreshResult> {
    return runEdge(this.refreshConnectorEffect(id));
  }

  refreshConnectorEffect(id: string): Effect.Effect<CatalogRefreshResult, unknown> {
    return duringViewEffect({ requestScope: this.requestScope, signal: this.requestSignal }, () =>
      Effect.gen({ self: this }, function* () {
        const connector = this.registry.getConnector(id);
        if (!connector) throw new Error(`Unknown connector "${boundedEchoText(id)}"`);
        const started = Date.now();
        const outcome = yield* Effect.result(
          withDeadlineEffect(
            (signal) =>
              registryProgram(this.registry, "refreshCatalog", connector.id, this.baseUrl, this.requestScope, {
                signal,
                timeoutMs: this.probeTimeoutMs,
                ...(this.defer ? { defer: this.defer } : {}),
              }),
            {
              ...(this.requestSignal ? { signal: this.requestSignal } : {}),
              timeoutMs: this.probeTimeoutMs,
              timeoutError: new ConnectorCallError(
                "timeout",
                `refresh_catalog listing of "${connector.id}" timed out after ${this.probeTimeoutMs}ms`,
              ),
            },
          ),
        );
        if (Result.isFailure(outcome)) {
          if (this.requestSignal?.aborted) return yield* Effect.fail(outcome.failure);
          const error = yield* this.catalogFailure(connector, outcome.failure);
          return {
            connector: connector.id,
            refreshed: false,
            reason: "listing_failed" as const,
            message: ACCESS_REFUSAL_CODES.has(error.code)
              ? `Connector "${connector.id}" did not allow the listing. A refusal from the downstream retires that credential's cached catalog until a listing succeeds. Inspect error for the typed reason.`
              : `Connector "${connector.id}" could not be refreshed, so its cached catalog is unchanged. Inspect error for the typed reason.`,
            retryAfterMs: Math.max(0, CATALOG_REFRESH_COOLDOWN_MS - (Date.now() - started)),
            error,
          };
        }
        const refresh = outcome.success;
        if (refresh.status === "static")
          return {
            connector: connector.id,
            refreshed: false,
            reason: "static_catalog" as const,
            message: `Connector "${connector.id}" declares its tools in deployment code, so there is no downstream catalog to refresh.`,
          };
        if (refresh.status === "cooldown")
          return {
            connector: connector.id,
            refreshed: false,
            reason: "cooldown" as const,
            message: `A refresh of connector "${connector.id}" started ${Math.round(refresh.lastRefreshAgoMs / 1000)} s ago and may not have succeeded; another is allowed in ${Math.ceil(refresh.retryAfterMs / 1000)} s. Nothing was sent downstream.`,
            lastRefreshAgoMs: refresh.lastRefreshAgoMs,
            retryAfterMs: refresh.retryAfterMs,
          };
        const now = new Set(refresh.tools.map((tool) => tool.name));
        const before = refresh.previous && new Set(refresh.previous.map((tool) => tool.name));
        return {
          connector: connector.id,
          refreshed: true,
          toolCount: now.size,
          ...(before
            ? {
                ...boundedNames(
                  "added",
                  [...now].filter((name) => !before.has(name)),
                ),
                ...boundedNames(
                  "removed",
                  [...before].filter((name) => !now.has(name)),
                ),
              }
            : {}),
        };
      }),
    ).pipe(Effect.catchDefect((error) => Effect.fail(error)));
  }

  search(
    args: CatalogSearchArgs,
    onCatalogReference?: (connector: string, tool?: string) => void,
  ): Promise<CatalogSearchPage> {
    return runEdge(this.searchEffect(args, onCatalogReference));
  }

  searchEffect(
    args: CatalogSearchArgs,
    onCatalogReference?: (connector: string, tool?: string) => void,
  ): Effect.Effect<CatalogSearchPage, unknown> {
    return duringViewEffect({ requestScope: this.requestScope, signal: this.requestSignal }, () =>
      this.searchPage(args, onCatalogReference),
    ).pipe(Effect.catchDefect((error) => Effect.fail(error)));
  }

  /** What tells two tools of one name apart, for names a search record shares with another catalog.
   * A catalog read whole may show redacted schemas, so a record's are then read and compared redacted. */
  private schemasOfRepeatedNames(
    matches: readonly { tool: ToolDef }[],
    catalogs: ReadonlyArray<Result.Result<ToolDef[], unknown>>,
    budgetEnd: number,
  ): Effect.Effect<Map<ToolDef, string>> {
    const matched = new Set(matches.map(({ tool }) => tool.name));
    const named = new Map<string, ToolDef[]>();
    for (const catalog of catalogs)
      for (const tool of Result.isSuccess(catalog) ? catalog.success : [])
        if (matched.has(tool.name)) named.set(tool.name, [...(named.get(tool.name) ?? []), tool]);
    const secrets = sentSecretsForRequest(this.requestScope);
    const schemas = new Map<ToolDef, string>();
    const redacted: Array<() => Promise<void>> = [];
    const digests: Array<Promise<void>> = [];
    for (const tools of named.values()) {
      if (tools.length < 2 || !tools.some(searchToolFacts)) continue;
      const showsRedacted = tools.some((tool) => !searchToolFacts(tool) && schemasHoldMarker(tool));
      for (const tool of tools) {
        const facts = searchToolFacts(tool);
        if (!facts) digests.push(schemasDigest(tool).then((digest) => void schemas.set(tool, digest)));
        else {
          schemas.set(tool, facts.schemas);
          if (showsRedacted)
            redacted.push(async () => {
              const read = await facts.readSchemas();
              if (read) schemas.set(tool, await schemasDigest(secrets.redactCredentials({ ...tool, ...read })));
            });
        }
      }
    }
    return Effect.andThen(
      Effect.promise(() => Promise.all(digests)),
      Effect.as(
        redacted.length === 0
          ? Effect.void
          : Effect.timeoutOrElse(
              Effect.promise(() => Promise.allSettled(redacted.map((read) => read()))),
              { duration: this.storedRowsMs(budgetEnd), orElse: () => Effect.void },
            ),
        schemas,
      ),
    );
  }

  /** Each ranked row's tool, with its stored schemas when the page shows them, and the connectors of
   * rows left out: their catalog left storage since it ranked or was not read in time, or the tool now
   * holds what this request withholds. */
  private listedRows(
    rows: readonly { connector: Connector; tool: ToolDef }[],
    withSchemas: boolean,
    budgetEnd: number,
  ): Effect.Effect<{ listed: Map<ToolDef, ToolDef>; leftOut: Set<string> }> {
    const secrets = sentSecretsForRequest(this.requestScope);
    const listed = new Map<ToolDef, ToolDef>();
    const read = async ({ tool }: { tool: ToolDef }) => {
      const facts = searchToolFacts(tool);
      const schemas = facts && withSchemas ? await facts.readSchemas() : {};
      if (!schemas) return;
      const row = facts ? carryToolClassification(tool, { ...tool, ...schemas }) : tool;
      if (!facts || JSON.stringify(secrets.redactCredentials(row)) === JSON.stringify(row)) listed.set(tool, row);
    };
    const readAll = Effect.promise(() => Promise.allSettled(rows.map(read)));
    return Effect.map(
      withSchemas
        ? Effect.timeoutOrElse(readAll, {
            duration: this.storedRowsMs(budgetEnd),
            orElse: () => Effect.void,
          })
        : readAll,
      () => ({
        listed,
        leftOut: new Set(rows.flatMap(({ connector, tool }) => (listed.has(tool) ? [] : [connector.id]))),
      }),
    );
  }

  private storeSearchRecords(): void {
    const { defer } = this;
    const queued = takePendingStoredSearches(this.requestScope);
    if (!defer || queued.length === 0) return;
    const endsAt = Date.now() + CATALOG_REFRESH_TIMEOUT_MS;
    const store = Effect.forEach(
      queued,
      (entry) =>
        Effect.suspend(() =>
          Date.now() >= endsAt
            ? Effect.void
            : Effect.andThen(
                Effect.sleep(0),
                Effect.tryPromise(() => writeStoredSearch(entry)),
              ),
        ).pipe(Effect.catch(() => Effect.void)),
      { discard: true },
    );
    requestOwner(this.requestScope).own(() => detach(store, { waitUntil: defer }));
  }

  private searchPage(
    args: CatalogSearchArgs,
    onCatalogReference?: (connector: string, tool?: string) => void,
    earlier?: { found: Array<Result.Result<ToolDef[], unknown>>; budgetEnd: number; rowsReread?: boolean },
  ): Effect.Effect<CatalogSearchPage, unknown> {
    return Effect.gen({ self: this }, function* () {
      if (args.query !== undefined && typeof args.query !== "string") {
        throw new DiscoveryPolicyError(
          "invalid_args",
          "query must be a string. Omit it or use an empty string to browse the catalog.",
        );
      }
      if (args.connector !== undefined && boundedEchoText(args.connector) !== args.connector) {
        throw new DiscoveryPolicyError("invalid_args", "connector must be at most 512 UTF-8 bytes.");
      }
      const query = args.query ?? "";
      const retrievalQuery = lexicalSearchQuery(query);
      const safety = discoverySafety(args.safety);
      const limit = discoverySearchLimit(args.limit);
      if (
        args.offset !== undefined &&
        (typeof args.offset !== "number" || !Number.isInteger(args.offset) || args.offset < 0)
      ) {
        throw new DiscoveryPolicyError(
          "invalid_args",
          "offset must be a non-negative whole number. Start at 0 or use the previous page's nextOffset.",
        );
      }
      const offset = args.offset ?? 0;
      const scopedConnector = args.connector ? this.registry.getConnector(args.connector) : undefined;
      const visibleConnectors = this.registry.listConnectors();
      const namedService = !args.connector ? SERVICE_NAMES.find((name) => containsPhrase(query, name)) : undefined;
      const absentService =
        args.connector && !scopedConnector
          ? args.connector
          : namedService &&
              !visibleConnectors.some((connector) =>
                connectorNames(connector).some((name) => containsPhrase(name, namedService)),
              )
            ? namedService
            : undefined;
      const absence = absentService
        ? {
            service: absentService,
            message: `No connector for "${absentService}" is configured for this endpoint.`,
            configuredConnectors: visibleConnectors.map((connector) => connector.id),
          }
        : undefined;
      const connectors = absence ? [] : args.connector ? (scopedConnector ? [scopedConnector] : []) : visibleConnectors;
      const connectorIds = connectors.map((connector) => connector.id);
      const unscoped = args.connector === undefined;
      const budgetEnd = earlier?.budgetEnd ?? (unscoped ? Date.now() + this.discoveryBudgetMs : Infinity);
      const found =
        earlier?.found ??
        (yield* this.searchCatalogs(connectorIds, unscoped ? "unscoped" : "scoped", {
          budgetEnd,
          ranksOnly: unscoped && this.defer !== undefined && !sentSecretsForRequest(this.requestScope).holdsPrivate(),
        }));
      const pageReadingWhole = (chosen?: ReadonlySet<string>) =>
        Effect.flatMap(this.readRankedWhole(connectorIds, found, budgetEnd, chosen), (found) =>
          this.searchPage(args, onCatalogReference, {
            found,
            budgetEnd,
            rowsReread: chosen !== undefined,
          }),
        );
      this.storeSearchRecords();
      const ranked = found.some(rankedFromRecord);
      if (ranked && sentSecretsForRequest(this.requestScope).holdsPrivate()) return yield* pageReadingWhole();
      const catalogs = this.shownWhole(connectorIds, found);
      const searchableCatalogs = catalogs.map((catalog, index) =>
        Result.map(catalog, (tools) => {
          const id = connectors[index]!.id;
          const ctx = this.registry.contextFor(id, this.baseUrl, this.requestScope);
          const { storage, partition } = catalogOwnerPartition(ctx);
          let store = lexicalStores.get(storage);
          if (store === undefined) lexicalStores.set(storage, (store = ++nextLexicalStore));
          prepareLexicalCatalog(
            tools,
            JSON.stringify([
              store,
              id,
              partition,
              retainedCatalogIdentity(ctx),
              catalogGenerationFor(this.requestScope, id),
            ]),
          );
          return this.searchView(tools, safety);
        }),
      );
      const matches: Array<{
        connector: Connector;
        tool: ToolDef;
        score: number;
        order: number;
        exactName: boolean;
        exactLookup: boolean;
        connectorRank: number;
        idWords: number;
        matchedTermCount: number;
        complete: boolean;
        covered: boolean;
        vocabulary: boolean;
        namesSubject: boolean;
        namesDistinctiveTerm: boolean;
      }> = [];
      let matchMode: "all" | "partial" = "all";
      const synonymsFor = (tools: ToolDef[]) => {
        const index = searchableCatalogs.findIndex((catalog) => Result.isSuccess(catalog) && catalog.success === tools);
        return index < 0 ? undefined : searchSynonyms(connectors[index]!);
      };
      const connectorTextFor = (tools: ToolDef[]) => {
        const index = searchableCatalogs.findIndex((catalog) => Result.isSuccess(catalog) && catalog.success === tools);
        const connector = connectors[index];
        return connector && `${searchTitle(connector) ?? ""} ${connector.description ?? ""}`;
      };
      const statistics = lexicalCorpusStatistics(
        searchableCatalogs.flatMap((catalog) => (Result.isSuccess(catalog) ? [catalog.success] : [])),
        retrievalQuery,
        synonymsFor,
        connectorTextFor,
      );
      const trimmedQuery = query.trim();
      const isBrowse = trimmedQuery.length === 0;
      const queryTerms = lexicalQueryTerms(retrievalQuery);
      const rawPhrase = lexicalQueryTerms(query).join(" ");
      const queryTermCount = queryTerms.length;
      const unsearchableQuery = !isBrowse && queryTermCount === 0;
      const analysisTerms = unsearchableQuery ? [trimmedQuery] : queryTerms;
      const analyzedTerms = analysisTerms.slice(0, MAX_QUERY_TERMS);
      const displayTerm = (term: string) => boundedQueryTerm(term).text;
      const queryMetadataTruncated =
        analysisTerms.length > analyzedTerms.length || analyzedTerms.some((term) => boundedQueryTerm(term).truncated);
      const vocabularyTools = new Set<ToolDef>();
      const readyFound: Array<{ connector: Connector; tool: ToolDef; path: string; summary: string }> = [];
      const collectMatches = (mode: "all" | "partial") => {
        const collected: typeof matches = [];
        readyFound.length = 0;
        let orderBase = 0;
        searchableCatalogs.forEach((catalog, connectorIndex) => {
          const connector = connectors[connectorIndex];
          if (!connector) {
            throw new Error("Catalog result has no corresponding connector");
          }
          if (Result.isSuccess(catalog)) {
            const connectorRank = args.connector ? 0 : connectorMatchRank(query, connector);
            const idWords = args.connector ? 0 : namedIdWords(query, connector);
            const exactConnector = connectorRank > 0;
            const connectorTerms = new Set([
              ...connectorNames(connector).flatMap(lexicalQueryTerms),
              ...(namedService && connectorNames(connector).some((name) => containsPhrase(name, namedService))
                ? lexicalQueryTerms(namedService)
                : []),
            ]);
            const localStatistics = exactConnector
              ? lexicalCorpusStatistics([catalog.success], retrievalQuery, synonymsFor, connectorTextFor)
              : undefined;
            const identityBrowse = connectorNames(connector).some(
              (name) => normalizedPhrase(query) === normalizedPhrase(name),
            );
            const toolQuery = identityBrowse
              ? ""
              : exactConnector
                ? queryTerms
                    .filter(
                      (term) =>
                        !connectorTerms.has(term) ||
                        (localStatistics?.nameMatches.get(term)?.size ?? 0) > 0 ||
                        (localStatistics?.descriptionMatches.get(term)?.size ?? 0) > 0,
                    )
                    .join(" ")
                : retrievalQuery;
            const toolTerms = lexicalQueryTerms(toolQuery);
            const toolTermCount = toolTerms.length;
            const rankedTools = rankTools(catalog.success, toolQuery, mode, statistics, query);
            const original = catalogs[connectorIndex]!;
            if (!isBrowse && query.length <= 200 && queryTerms.length <= 8 && Result.isSuccess(original)) {
              const vocabulary = operationVocabularyMatches(
                connector,
                original.success,
                toolTerms.filter((term) => !connectorTerms.has(term)).join(" "),
                safety,
                (toolName) => !this.servesWrite(connector, toolName),
              );
              const ready = vocabulary.ready[0];
              if (ready && !readyFound.some((found) => found.connector === connector))
                readyFound.push({ connector, ...ready });
              for (const tool of vocabulary.tools) {
                vocabularyTools.add(tool);
                if (!rankedTools.some((match) => match.tool === tool))
                  rankedTools.push({
                    tool,
                    score: 0,
                    order: original.success.indexOf(tool),
                    exactName: false,
                    matchedTermCount: toolTermCount,
                    headTerms: [],
                    nameTerms: [],
                    namesDistinctiveTerm: false,
                  });
              }
            }
            const statedTerms =
              args.connector || exactConnector ? toolTerms.filter((term) => !connectorTerms.has(term)) : toolTerms;
            const requiredTerms = statedTerms.length > 0 ? statedTerms : toolTerms;
            for (const ranked of rankedTools) {
              const complete = isBrowse || requiredTerms.every((term) => ranked.headTerms.includes(term));
              const vocabulary = vocabularyTools.has(ranked.tool);
              const vocabularyRank = complete ? 0 : vocabularyScore(requiredTerms, statistics);
              collected.push({
                connector,
                tool: ranked.tool,
                score: vocabulary && !ranked.exactName ? vocabularyRank : ranked.score,
                order: orderBase + ranked.order,
                exactName: ranked.exactName && !ACTION_WORD.test(ranked.tool.name.toLowerCase()),
                exactLookup:
                  rawPhrase === lexicalQueryTerms(ranked.tool.name).join(" ") ||
                  rawPhrase === lexicalQueryTerms(`${connector.id}.${ranked.tool.name}`).join(" "),
                connectorRank,
                idWords,
                matchedTermCount: vocabularyTools.has(ranked.tool) ? toolTermCount : ranked.matchedTermCount,
                complete,
                covered: isBrowse || vocabulary || ranked.matchedTermCount === toolTermCount,
                vocabulary,
                namesSubject: ranked.nameTerms.some((term) => !ACTION_WORD.test(term) && !connectorTerms.has(term)),
                namesDistinctiveTerm: ranked.namesDistinctiveTerm,
              });
            }
          }
          orderBase += Result.isSuccess(catalog) ? catalog.success.length : 1;
        });
        return collected;
      };
      const rankedMatches = unsearchableQuery ? [] : collectMatches(isBrowse ? "all" : "partial");
      const completeMatchCount = rankedMatches.filter((match) => match.complete).length;
      matches.push(
        ...rankedMatches.filter(
          (match) =>
            match.covered ||
            match.namesDistinctiveTerm ||
            completeMatchCount === 0 ||
            match.exactName ||
            match.connectorRank > 0 ||
            match.matchedTermCount >= 2,
        ),
      );
      if (!isBrowse && !unsearchableQuery && !rankedMatches.some((match) => match.covered)) {
        matchMode = "partial";
      }
      const identityTerms = new Set(connectors.flatMap(connectorNames).flatMap(lexicalQueryTerms));
      const terms = lexicalQueryTerms(query);
      const readIntent =
        this.markUncallableWrites ||
        READ_INTENT.test(terms.find((term) => !identityTerms.has(term)) ?? "") ||
        !terms.some(statesWrite);
      const readFirst = (match: (typeof matches)[number]) =>
        Number(
          readIntent &&
            (this.markUncallableWrites ? !readProgramRefuses(match.tool) : match.tool.classification === "read"),
        );
      const tier = (match: (typeof matches)[number]) =>
        match.complete || match.exactName ? 2 : match.vocabulary || (match.covered && match.namesSubject) ? 1 : 0;
      matches.sort((a, b) => {
        return (
          Number(b.exactLookup) - Number(a.exactLookup) ||
          Number(b.exactName) - Number(a.exactName) ||
          b.connectorRank - a.connectorRank ||
          b.idWords - a.idWords ||
          tier(b) - tier(a) ||
          readFirst(b) - readFirst(a) ||
          b.score - a.score ||
          a.order - b.order
        );
      });
      const identity = ({ connector, tool }: Pick<(typeof matches)[number], "connector" | "tool">) => [
        tool.name,
        tool.classification,
        tool.description ?? "",
        tool.annotations ?? null,
        schemas.get(tool) ?? [tool.inputSchema ?? null, tool.outputSchema ?? null],
        connectorGuide(connector) !== undefined,
        connectorGuideRequired(connector),
        readProgramRefuses(tool),
        this.uncallable(connector, tool),
        connector.account ? (namedFailures.get(connector.account.product) ?? null) : null,
      ];
      const schemas = ranked ? yield* this.schemasOfRepeatedNames(matches, searchableCatalogs, budgetEnd) : new Map();
      const named = namedAccounts(query, connectors);
      const namedFailures = new Map<string, string>();
      connectors.forEach((connector, index) => {
        if (connector.account && named.has(connector) && Result.isFailure(catalogs[index]!))
          namedFailures.set(connector.account.product, connector.id);
      });
      const besideNamedFailure = (connector: Connector) =>
        connector.account !== undefined && namedFailures.has(connector.account.product);
      const atAddress = ({ connector, tool }: (typeof matches)[number]) =>
        trimmedQuery === `${connector.id}.${tool.name}`;
      const alsoOn = isBrowse
        ? new Map<(typeof matches)[number], typeof matches>()
        : collapseIdentical(matches, query, atAddress, (match) => named.has(match.connector), identity);
      const onAnotherAccount = (match: (typeof matches)[number]) =>
        connectors.some((connector, index) => {
          const catalog = searchableCatalogs[index]!;
          return (
            connector !== match.connector &&
            connector.account !== undefined &&
            connector.account.product === match.connector.account?.product &&
            Result.isSuccess(catalog) &&
            catalog.success.some(
              (tool) =>
                tool.name === match.tool.name &&
                JSON.stringify(identity({ connector, tool })) === JSON.stringify(identity(match)),
            )
          );
        });
      const accountUnspecified = (match: (typeof matches)[number]) =>
        !atAddress(match) &&
        !(match.tool.classification === "read" && named.has(match.connector)) &&
        [match, ...(alsoOn.get(match) ?? [])].some(onAnotherAccount);
      const summarized = ({ connector, tool }: (typeof matches)[number]) =>
        tool.classification === "read" || this.scopeRefuses(connector, tool);
      const fullWriteBytes = (match: (typeof matches)[number]) =>
        args.fullDescriptions !== true && !summarized(match) && match.tool.description
          ? encoder.encode(match.tool.description).length
          : 0;
      const pageMatches: typeof matches = [];
      let writeDescriptionBytes = 0;
      for (const match of matches.slice(offset, offset + limit)) {
        const bytes = fullWriteBytes(match);
        if (pageMatches.length > 0 && writeDescriptionBytes + bytes > MAX_DESCRIBE_DESCRIPTION_BYTES) break;
        pageMatches.push(match);
        writeDescriptionBytes += bytes;
        if (writeDescriptionBytes > MAX_DESCRIBE_DESCRIPTION_BYTES) break;
      }
      const withSchemas = args.includeSchemas;
      const { listed, leftOut } = yield* this.listedRows(pageMatches, withSchemas !== undefined, budgetEnd);
      if (leftOut.size > 0) return yield* pageReadingWhole(earlier?.rowsReread ? undefined : leftOut);
      const entries: CatalogSearchEntry[] = pageMatches.map((selected) => {
        const match = { ...selected, tool: cloneTool(listed.get(selected.tool) ?? selected.tool) };
        const others = alsoOn.get(selected);
        const output = !withSchemas
          ? {}
          : others
            ? match.tool.outputSchema
              ? { schema: match.tool.outputSchema }
              : {}
            : this.outputSchema(match.connector.id, match.tool);
        const input = match.tool.inputSchema ?? { type: "object" };
        const signature =
          withSchemas === "typescript"
            ? typescriptSignature(input, output.schema, {
                observed: output.source === "observed",
                description: false,
              })
            : undefined;
        const schemaFormat = withSchemas === "typescript" ? undefined : withSchemas;
        const renderedInput = signature
          ? { schema: undefined, truncated: signature.inputTruncated }
          : schemaFormat
            ? renderSearchSchema(input, schemaFormat)
            : undefined;
        const renderedOutput = signature
          ? { schema: undefined, truncated: signature.outputTruncated }
          : schemaFormat && output.schema
            ? renderSearchSchema(output.schema, schemaFormat)
            : undefined;
        const listedKeys = withSchemas && args.includeSchemaKeys ? schemaKeyMetadata(input, output.schema) : undefined;
        const schemaKeys =
          listedKeys && args.includeSchemaKeys === "unlessPlain" && everyNamePlain(listedKeys) ? undefined : listedKeys;
        const summary =
          match.tool.description && args.fullDescriptions !== true && summarized(selected)
            ? discoverySummary(match.tool.description)
            : undefined;
        const description = summary ? summary.text : match.tool.description || undefined;
        const requiredReasons = guideRequiredReasons(
          match.connector,
          match.tool,
          renderedInput?.truncated === true || renderedOutput?.truncated === true,
        );
        return {
          connector: match.connector,
          ...this.guideFacts(match.connector),
          ...(others ? { alsoOn: others.map(({ connector }) => ({ connector, ...this.guideFacts(connector) })) } : {}),
          tool: {
            name: match.tool.name,
            address: `${match.connector.id}.${match.tool.name}`,
            ...(others ? { alsoOn: others.map((other) => `${other.connector.id}.${other.tool.name}`) } : {}),
            ...(accountUnspecified(selected) ? { accountUnspecified: true as const } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(summary?.truncated ? { descriptionTruncated: true as const } : {}),
            ...(schemaFormat
              ? {
                  inputSchema: renderedInput?.schema,
                }
              : {}),
            ...(withSchemas ? { schemaFormat: withSchemas === "json" ? ("json" as const) : ("text" as const) } : {}),
            ...(signature ? { signature: signature.text } : {}),
            ...(renderedInput?.truncated ? { inputSchemaTruncated: true as const } : {}),
            ...(schemaFormat && output.schema
              ? {
                  outputSchema: renderedOutput?.schema,
                }
              : {}),
            ...(withSchemas && output.source ? { outputSchemaSource: output.source } : {}),
            ...(renderedOutput?.truncated ? { outputSchemaTruncated: true as const } : {}),
            ...(schemaKeys && !renderedInput?.truncated
              ? {
                  ...(schemaKeys.inputKeys ? { inputKeys: schemaKeys.inputKeys } : {}),
                  ...(schemaKeys.requiredInputKeys ? { requiredInputKeys: schemaKeys.requiredInputKeys } : {}),
                }
              : {}),
            ...(schemaKeys?.outputKeys && !renderedOutput?.truncated ? { outputKeys: schemaKeys.outputKeys } : {}),
            classification: match.tool.classification,
            ...(this.uncallable(match.connector, match.tool) ? { callable: false as const } : {}),
            ...(requiredReasons
              ? {
                  guideRequired: true as const,
                  guideRequiredReasons: requiredReasons,
                }
              : {}),
          },
        };
      });
      const top = matches[0];
      const synonymsOfTop = top && searchSynonyms(top.connector);
      const asked = queryTerms.flatMap((term) => [term, ...(synonymsOfTop?.(term) ?? [])]);
      const answered =
        top !== undefined &&
        (top.exactLookup ||
          top.exactName ||
          (top.complete &&
            !vocabularyTools.has(top.tool) &&
            !readyFound.some((ready) => ready.tool === top.tool) &&
            lexicalQueryTerms(top.tool.name).every(
              (word) => ACTION_WORD.test(word) || asked.some((term) => matchesLexicalTerm(word, term)),
            )));
      const readyCalls =
        offset === 0 && !answered
          ? readyFound
              .filter(({ connector }) => !besideNamedFailure(connector))
              .slice(0, MAX_READY_CALLS)
              .map(({ connector, tool, path, summary }): CatalogReadyCall => {
                const reasons = guideRequiredReasons(connector, tool, false);
                return {
                  connector,
                  call: {
                    address: `${connector.id}.${tool.name}`,
                    args: { path },
                    classification: "read",
                    summary,
                    ...(reasons ? { guideRequired: true as const, guideRequiredReasons: reasons } : {}),
                  },
                  ...this.guideFacts(connector),
                };
              })
          : [];
      const matchingTools = (term: string) =>
        new Set([
          ...(statistics.nameMatches.get(term) ?? []),
          ...(statistics.descriptionMatches.get(term) ?? []),
          ...(statistics.connectorMatches.get(term) ?? []),
          ...(statistics.inputMatches.get(term) ?? []),
          ...vocabularyTools,
        ]);
      const termsOnPage = (kept: typeof pageMatches) => {
        const pageTools = new Set(
          kept.flatMap((match) => [match.tool, ...(alsoOn.get(match) ?? []).map((other) => other.tool)]),
        );
        const representedTerms: string[] = [];
        const otherResultTerms: string[] = [];
        const unmatchedTerms: string[] = [];
        for (const term of analyzedTerms) {
          const termTools = matchingTools(term);
          if ([...termTools].some((tool) => pageTools.has(tool))) {
            representedTerms.push(displayTerm(term));
          } else if (termTools.size > 0) {
            otherResultTerms.push(displayTerm(term));
          } else {
            unmatchedTerms.push(displayTerm(term));
          }
        }
        return { representedTerms, otherResultTerms, unmatchedTerms };
      };
      const unavailableCatalogs = catalogs.filter(Result.isFailure).length;
      const staleCatalogs = catalogs.map((catalog, index): StaleCatalog | undefined => {
        const stale = Result.isSuccess(catalog) ? catalogStaleness(catalog.success) : undefined;
        return stale && Result.isSuccess(catalog)
          ? { connector: connectors[index]!.id, stale, tools: catalog.success }
          : undefined;
      });
      const listedStaleCatalogs = staleCatalogs.flatMap((catalog) => (catalog?.tools.length ? [catalog] : []));
      const routineConnectors = listedStaleCatalogs.filter(isRoutineStaleListing).map(({ connector }) => connector);
      const catalogErrors = (yield* Effect.forEach(
        catalogs,
        (catalog, index) => {
          if (Result.isFailure(catalog))
            return this.catalogFailure(connectors[index]!, catalog.failure).pipe(Effect.map((error) => [error]));
          const stale = staleCatalogs[index];
          return Effect.succeed(stale && !isRoutineStaleListing(stale) ? [staleCatalogFailure(stale)] : []);
        },
        { concurrency: "unbounded" },
      )).flat();
      const staleNotice = listedStaleCatalogs.length
        ? staleListedText(
            listedStaleCatalogs.length,
            [
              ...(routineConnectors.length ? ["staleListings"] : []),
              ...(listedStaleCatalogs.length > routineConnectors.length ? ["catalogErrors"] : []),
            ].join(" and "),
          )
        : undefined;
      const needsAuth = (error: CatalogSearchFailure) =>
        error.code === "auth_required" ||
        error.code === "downstream_oauth_required" ||
        error.code === "provider_permission_denied";
      const namedUnavailable = new Map(
        [...namedFailures].flatMap(([product, id]) => {
          const error = catalogErrors.find((candidate) => candidate.connector === id && !candidate.stale);
          return error ? [[product, error] as const] : [];
        }),
      );
      const namesUnavailable = (error: CatalogSearchFailure) => [...namedUnavailable.values()].includes(error);
      catalogErrors.sort(
        (a, b) =>
          Number(namesUnavailable(b)) - Number(namesUnavailable(a)) || Number(needsAuth(b)) - Number(needsAuth(a)),
      );
      for (const entry of entries) {
        const product = entry.connector.account?.product;
        const failure = product === undefined ? undefined : namedUnavailable.get(product);
        if (!failure) continue;
        const { name, address, alsoOn: elsewhere, accountUnspecified: _unspecified, ...rest } = entry.tool;
        entry.tool = {
          name,
          address,
          ...(elsewhere ? { alsoOn: elsewhere } : {}),
          accountUnspecified: true,
          namedAccountUnavailable: {
            connector: failure.connector,
            code: failure.code,
            ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
          },
          ...rest,
        };
      }
      const scopedFailure = args.connector ? catalogErrors.find((error) => !error.stale) : undefined;
      const scopedCatalogError: CatalogFailureDetail | undefined = scopedFailure
        ? scopedFailure.code === "auth_required" || scopedFailure.code === "downstream_oauth_required"
          ? scopedFailure
          : {
              code: scopedFailure.code,
              message: scopedFailure.message,
              retryable: scopedFailure.retryable,
              ...(scopedFailure.retryAfterMs === undefined ? {} : { retryAfterMs: scopedFailure.retryAfterMs }),
            }
        : undefined;
      const safetyLabel =
        safety === "readOnly" ? "read-only " : safety === "approvalRequired" ? "approval-required " : "";
      const filterRecovery = safety === "all" ? "" : " Change safety to inspect the other tools.";
      const scopedGuide =
        matches.length === 0 && scopedConnector && connectorGuide(scopedConnector)
          ? {
              ...this.guideFacts(scopedConnector),
              required: connectorGuideRequired(scopedConnector),
            }
          : undefined;
      const identityConnectorIds =
        matches.length === 0 && !isBrowse && !unsearchableQuery && !scopedConnector
          ? connectors
              .filter((connector) =>
                queryTerms.some((term) => connectorNames(connector).some((name) => matchesLexicalTerm(name, term))),
              )
              .map((connector) => connector.id)
          : [];
      const namedIdentityConnectors = identityConnectorIds
        .slice(0, MAX_IDENTITY_CONNECTORS)
        .map((id) => `"${id}"`)
        .join(", ");
      const unnamedIdentityConnectors = identityConnectorIds.length - MAX_IDENTITY_CONNECTORS;
      const identityGuidance =
        identityConnectorIds.length === 0
          ? undefined
          : `No matching ${safetyLabel}capability was found${
              unavailableCatalogs === 0 ? "" : " in the catalogs that answered"
            }, but the query names configured connector${
              identityConnectorIds.length === 1 ? "" : "s"
            } ${namedIdentityConnectors}${
              unnamedIdentityConnectors > 0 ? ` and ${unnamedIdentityConnectors} more` : ""
            }. Scope by connector and browse with an empty query to list the tools there.`;
      const apiSearchPointers =
        matches.length === 0 && !isBrowse && !unsearchableQuery && !(this.readOnly && safety === "approvalRequired")
          ? catalogs.flatMap((catalog, index) =>
              Result.isSuccess(catalog) && !(safety === "approvalRequired" && connectors[index]!.readOnly === true)
                ? apiSearchTools(catalog.success).map((tool) => ({ connector: connectors[index]!.id, tool: tool.name }))
                : [],
            )
          : [];
      const namedApiSearchPointers = apiSearchPointers
        .filter(({ connector, tool }) => encoder.encode(`${connector}.${tool}`).length <= MAX_API_SEARCH_ADDRESS_BYTES)
        .slice(0, MAX_API_SEARCH_POINTERS);
      const omittedApiSearchPointers = apiSearchPointers.length - namedApiSearchPointers.length;
      const apiSearchGuidance =
        apiSearchPointers.length === 0
          ? undefined
          : "No catalog tool matched this query. Bounded API operation vocabulary was consulted; full API operation indexes have not been searched." +
            (namedApiSearchPointers.length
              ? ` Search operations with ${namedApiSearchPointers.map(({ connector, tool }) => `\`${connector}.${tool}\``).join(", ")}.`
              : "") +
            (omittedApiSearchPointers
              ? ` ${omittedApiSearchPointers} API search tool${omittedApiSearchPointers === 1 ? " was" : "s were"} omitted.`
              : "") +
            ' To list every API search tool, browse with an empty query and follow all pages, or search for "_api_search".' +
            (scopedGuide?.required
              ? " Fetch queryAnalysis.guide before calling."
              : " Read the connector guide before calling when discovery requires it.") +
            (unavailableCatalogs
              ? ` ${unavailableCatalogs} connector catalog${unavailableCatalogs === 1 ? " was" : "s were"} unavailable; inspect catalogErrors.`
              : "") +
            (staleNotice ? ` ${staleNotice}` : "") +
            filterRecovery;
      const unknownConnectorGuidance =
        args.connector && !scopedConnector
          ? `Connector "${args.connector}" is not configured in this deployment. Omit connector to search all configured tools. Configured connectors for this endpoint: ${
              this.registry
                .listConnectors()
                .map((connector) => connector.id)
                .join(", ") || "none"
            }.`
          : undefined;
      const reportsQueryAnalysis =
        absence !== undefined ||
        unsearchableQuery ||
        (queryTerms.length > 0
          ? matchMode === "partial"
          : unknownConnectorGuidance !== undefined || unavailableCatalogs > 0);
      const searchGuidance = (): string | undefined => {
        if (unknownConnectorGuidance) return unknownConnectorGuidance;
        if (absence) return absence.message;
        if (unsearchableQuery) {
          return scopedConnector && unavailableCatalogs > 0
            ? `Connector "${scopedConnector.id}" could not be searched because its catalog was unavailable. Inspect catalogError for the typed reason and recovery detail.`
            : "The query contained no searchable lexical terms. Use 2–4 ASCII action/object terms, or browse with an empty query.";
        }
        if (queryTerms.length === 0) {
          if (unavailableCatalogs === 0) return staleNotice;
          return scopedConnector
            ? `Connector "${scopedConnector.id}" could not be browsed because its catalog was unavailable. Inspect catalogError for the typed reason and recovery detail.`
            : `${unavailableCatalogs} connector catalog${unavailableCatalogs === 1 ? " was" : "s were"} unavailable, so this browse is incomplete. Inspect catalogErrors for the typed reasons and recovery actions.`;
        }
        if (matches.length === 0) {
          if (scopedConnector) {
            if (unavailableCatalogs > 0) {
              return `Connector "${scopedConnector.id}" could not be searched because its catalog was unavailable. Inspect catalogError for the typed reason and recovery detail.`;
            }
            if (apiSearchGuidance) return apiSearchGuidance;
            return scopedGuide?.required
              ? `No matching ${safetyLabel}capability was found on connector "${scopedConnector.id}". Fetch queryAnalysis.guide before calling, then refine terms or browse with an empty query.${filterRecovery}`
              : `No matching ${safetyLabel}capability was found on connector "${scopedConnector.id}". Refine terms or browse it with an empty query.${filterRecovery}`;
          }
          if (identityGuidance || apiSearchGuidance)
            return (
              [identityGuidance, apiSearchGuidance].filter(Boolean).join(" ") +
              (apiSearchGuidance ? "" : filterRecovery)
            );
          if (unavailableCatalogs === 0 && staleNotice)
            return `No matching ${safetyLabel}capability was found. ${staleNotice} Refine terms, scope by connector, or browse with an empty query.${filterRecovery}`;
          return unavailableCatalogs === 0
            ? `No ${safetyLabel}tool matched these terms. Try other terms, scope by connector, or browse with an empty query.${filterRecovery}`
            : `No matching ${safetyLabel}capability was found in the catalogs that answered; ${unavailableCatalogs} connector catalog${unavailableCatalogs === 1 ? " was" : "s were"} unavailable. Refine terms, scope by connector, or browse with an empty query.${filterRecovery}`;
        }
        if (matchMode !== "partial") return undefined;
        if (scopedConnector) {
          return `No single tool on connector "${scopedConnector.id}" matched every term. Split distinct intents into separate searches.`;
        }
        return unavailableCatalogs === 0
          ? "No single tool matched every term. Split distinct intents into separate searches."
          : "No single tool matched every term in the catalogs that answered. Split distinct intents into separate searches.";
      };
      const guidance = searchGuidance();
      const pageOf = (count: number): CatalogSearchPage => {
        const nextOffset = offset + count < matches.length ? offset + count : undefined;
        const { representedTerms, otherResultTerms, unmatchedTerms } = termsOnPage(pageMatches.slice(0, count));
        return {
          catalogErrors,
          ...(routineConnectors.length
            ? { staleListings: { message: STALE_LISTINGS_MESSAGE, connectors: routineConnectors } }
            : {}),
          ...(absence ? { absence } : {}),
          entries: entries.slice(0, count),
          ...(readyCalls.length ? { readyCalls } : {}),
          total: matches.length,
          offset,
          limit,
          hasMore: nextOffset !== undefined,
          ...(nextOffset !== undefined ? { nextOffset } : {}),
          ...(matchMode === "partial" && matches.length > 0 ? { matchMode } : {}),
          ...(reportsQueryAnalysis
            ? {
                queryAnalysis: {
                  representedTerms,
                  otherResultTerms,
                  unmatchedTerms,
                  ...(queryMetadataTruncated ? { truncated: true as const } : {}),
                  ...(args.connector ? { connectorScope: args.connector } : {}),
                  ...(args.connector && !scopedConnector
                    ? {
                        unknownConnector: true as const,
                        configuredConnectors: this.registry.listConnectors().map((connector) => connector.id),
                      }
                    : {}),
                  ...(unavailableCatalogs > 0 ? { unavailableConnectorCount: unavailableCatalogs } : {}),
                  ...(scopedCatalogError ? { catalogError: scopedCatalogError } : {}),
                  ...(scopedGuide
                    ? {
                        guide: scopedGuide.guide,
                        ...(scopedGuide.guideSummary ? { guideSummary: scopedGuide.guideSummary } : {}),
                        ...(scopedGuide.required
                          ? {
                              guideRequired: true as const,
                              guideRequiredReasons: ["connector_required" as const],
                            }
                          : {}),
                      }
                    : {}),
                  ...(guidance ? { guidance } : {}),
                },
              }
            : {}),
        };
      };
      const page = pageOf(fittedRowCount(entries.length, args.maxTextBytes, pageOf));
      for (const connector of connectors) {
        onCatalogReference?.(connector.id);
        const holder = this.guideHolder(connector);
        if (holder !== connector) onCatalogReference?.(holder.id);
      }
      for (const entry of page.entries) {
        onCatalogReference?.(entry.connector.id, entry.tool.name);
        for (const other of entry.alsoOn ?? []) onCatalogReference?.(other.connector.id, entry.tool.name);
      }
      for (const { connector, call } of readyCalls)
        onCatalogReference?.(connector.id, call.address.slice(connector.id.length + 1));
      for (const pointer of apiSearchPointers) onCatalogReference?.(pointer.connector, pointer.tool);
      for (const connector of absence?.configuredConnectors ?? []) onCatalogReference?.(connector);
      if (reportsQueryAnalysis && args.connector && !scopedConnector)
        for (const connector of visibleConnectors) onCatalogReference?.(connector.id);
      return page;
    });
  }

  guideHolder(connector: Connector): Connector {
    this.sharedGuides ??= sharedGuides(this.registry.listConnectors());
    return guideHolder(connector, this.sharedGuides);
  }

  private guideFacts(connector: Connector): { guide?: string; guideSummary?: string } {
    if (!connectorGuide(connector)) return {};
    const guideSummary = connectorGuideSummary(connector);
    return {
      guide: connectorSkillName(this.guideHolder(connector).id),
      ...(guideSummary ? { guideSummary } : {}),
    };
  }

  describe(args: CatalogDescribeArgs): Promise<CatalogDescription[]> {
    return runEdge(this.describeEffect(args));
  }

  describeEffect(args: CatalogDescribeArgs): Effect.Effect<CatalogDescription[], unknown> {
    return duringViewEffect({ requestScope: this.requestScope, signal: this.requestSignal }, () =>
      this.describePage(args),
    ).pipe(Effect.catchDefect((error) => Effect.fail(error)));
  }

  private describePage(args: CatalogDescribeArgs): Effect.Effect<CatalogDescription[], unknown> {
    return Effect.gen({ self: this }, function* () {
      const addresses = discoveryAddresses(args);
      const format = args.format ?? "compact";
      const resolved = addresses.map((rawAddress) => {
        const address = String(rawAddress);
        return { address, resolved: this.registry.resolveAddress(address) };
      });
      const connectorIds = [
        ...new Set(resolved.map((entry) => entry.resolved?.connector.id).filter((id): id is string => Boolean(id))),
      ];
      const probeTimeouts = new Map<string, Error>();
      const loaded = this.shownWhole(
        connectorIds,
        yield* this.discoveryCatalogs(connectorIds, "connecta.describe", probeTimeouts),
      );
      const catalogs = new Map(connectorIds.map((id, index) => [id, loaded[index]]));
      const authFailures = new Map(
        yield* Effect.forEach(
          connectorIds,
          (id) =>
            Effect.gen({ self: this }, function* () {
              const catalog = catalogs.get(id);
              if (!catalog || !Result.isFailure(catalog)) return [id, undefined] as const;
              const classified = classifyCallError(catalog.failure, "catalog_lookup_failed");
              const connector = this.registry.getConnector(id)!;
              const error =
                classified.code === "auth_required" || classified.code === "downstream_oauth_required"
                  ? yield* this.catalogFailure(connector, catalog.failure)
                  : undefined;
              return [id, error] as const;
            }),
          { concurrency: "unbounded" },
        ),
      );

      let descriptionBytes = MAX_DESCRIBE_DESCRIPTION_BYTES;
      return resolved.map(({ address, resolved: addressResolution }) => {
        if (!addressResolution) {
          const message = `Unknown address "${boundedEchoText(address)}"`;
          return {
            address: boundedEchoText(address),
            error: message,
            errorDetails: {
              ...framingError("unknown_address", message),
              configuredConnectors: this.registry.listConnectors().map((connector) => connector.id),
              nextAction: this.searchRecovery(
                { query: recoveryQuery(address) },
                "Find the configured canonical address before retrying.",
              ),
            },
          };
        }
        const catalog = catalogs.get(addressResolution.connector.id);
        if (catalog && Result.isFailure(catalog)) {
          const authFailure = authFailures.get(addressResolution.connector.id);
          if (authFailure)
            return { address: boundedEchoText(address), error: authFailure.message, errorDetails: authFailure };

          const classified = classifyCallError(catalog.failure, "catalog_lookup_failed");
          const connectorId = addressResolution.connector.id;
          const probeTimeout = probeTimeouts.get(connectorId);
          const message =
            probeTimeout !== undefined && catalog.failure === probeTimeout
              ? probeTimeout.message
              : catalogFailureText(connectorId, classified.code);
          return {
            address: boundedEchoText(address),
            error: message,
            errorDetails: {
              code: classified.code,
              message,
              retryable: classified.retryable,
              ...(classified.retryAfterMs === undefined ? {} : { retryAfterMs: classified.retryAfterMs }),
            },
          };
        }
        const tools = catalog?.success ?? [];
        const selected = tools.find((item) => item.name === addressResolution.toolName);
        if (!selected) {
          const message = `Unknown tool "${boundedEchoText(addressResolution.toolName)}" on connector "${addressResolution.connector.id}"`;
          const suggestions = describeSuggestions(addressResolution.connector.id, addressResolution.toolName, tools);
          return {
            address: boundedEchoText(address),
            error: message,
            errorDetails: {
              ...framingError("unknown_tool", message),
              nextAction: this.searchRecovery(
                {
                  query: recoveryQuery(addressResolution.toolName),
                  connector: addressResolution.connector.id,
                },
                "Find the connector's current canonical tool address.",
              ),
              ...(suggestions.length > 0 ? { suggestions } : {}),
            },
          };
        }
        const tool = cloneTool(selected);
        const input = tool.inputSchema ?? { type: "object" };
        const output = this.outputSchema(addressResolution.connector.id, tool);
        const bytes = tool.description ? encoder.encode(tool.description).length : 0;
        const withinBudget = args.fullDescriptions === true || bytes <= descriptionBytes;
        if (withinBudget) descriptionBytes -= bytes;
        const summary = withinBudget || !tool.description ? undefined : discoverySummary(tool.description);
        const description = summary ? summary.text : tool.description || undefined;
        const signature =
          format === "typescript"
            ? typescriptSignature(input, output.schema, {
                observed: output.source === "observed",
                description: true,
              })
            : undefined;
        const compactInput = format === "compact" ? compactDescriptionSchema(input) : undefined;
        const compactOutput =
          format === "compact" && output.schema ? compactDescriptionSchema(output.schema) : undefined;
        const inputTruncated = compactInput?.truncated === true || signature?.inputTruncated === true;
        const outputTruncated = compactOutput?.truncated === true || signature?.outputTruncated === true;
        const requiredReasons = guideRequiredReasons(
          addressResolution.connector,
          tool,
          inputTruncated || outputTruncated,
        );
        return {
          address,
          schemaFormat: format === "json" ? "json" : "text",
          name: tool.name,
          ...(description !== undefined ? { description } : {}),
          ...(summary?.truncated ? { descriptionTruncated: true as const } : {}),
          ...connectorAccount(addressResolution.connector),
          ...this.guideFacts(addressResolution.connector),
          ...(requiredReasons
            ? {
                guideRequired: true as const,
                guideRequiredReasons: requiredReasons,
              }
            : {}),
          ...(signature ? { signature: signature.text } : { inputSchema: compactInput?.text ?? input }),
          ...(inputTruncated ? { inputSchemaTruncated: true as const } : {}),
          ...(outputTruncated ? { outputSchemaTruncated: true as const } : {}),
          ...(output.schema && !signature
            ? {
                outputSchema: compactOutput?.text ?? output.schema,
              }
            : {}),
          ...(output.source ? { outputSchemaSource: output.source } : {}),
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
          classification: tool.classification,
          ...(this.uncallable(addressResolution.connector, tool) ? { callable: false as const } : {}),
        };
      });
    });
  }
  private static readonly nativePrograms = /* @__PURE__ */ (() => {
    for (const [key, native] of [
      ["search", "searchEffect"],
      ["describe", "describeEffect"],
      ["listCatalogs", "listCatalogsEffect"],
      ["loadConnector", "loadConnectorEffect"],
      ["refreshConnector", "refreshConnectorEffect"],
      ["resolveTool", "resolve"],
    ] as const) {
      registerAuthMethod(
        CatalogService.prototype,
        key,
        function (...args: any[]) {
          return Reflect.apply(this[native], this, args);
        },
        CatalogService.prototype[key],
      );
    }
  })();
}

function pageTail(page: CatalogSearchPage) {
  return {
    total: page.total,
    offset: page.offset,
    limit: page.limit,
    hasMore: page.hasMore,
    ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
    ...(page.matchMode ? { matchMode: page.matchMode } : {}),
    ...(page.queryAnalysis ? { queryAnalysis: page.queryAnalysis } : {}),
  };
}

function fittedRowCount(rows: number, budget: number | undefined, pageOf: (count: number) => CatalogSearchPage) {
  const fits = (count: number) =>
    budget === undefined || encoder.encode(JSON.stringify(flatSearchResult(pageOf(count)))).length <= budget;
  if (rows <= 1 || fits(rows)) return rows;
  let low = 1;
  let high = rows - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

export function flatSearchResult(page: CatalogSearchPage): CatalogSearchResult {
  const connectors = new Map<string, CatalogSearchConnector>();
  for (const { connector, guide, guideSummary } of [
    ...page.entries.flatMap((entry) => [entry, ...(entry.alsoOn ?? [])]),
    ...(page.readyCalls ?? []),
  ]) {
    const title = connector.title && boundedEchoText(connector.title.replace(/\s+/g, " ").trim(), 117);
    if (title || guide || connector.account)
      connectors.set(connector.id, {
        ...(title ? { title } : {}),
        ...connectorAccount(connector),
        ...(guide ? { guide } : {}),
        ...(guideSummary ? { guideSummary } : {}),
      });
  }
  return {
    catalogErrors: page.catalogErrors,
    ...(page.staleListings ? { staleListings: page.staleListings } : {}),
    ...(page.absence ? { absence: page.absence } : {}),
    tools: page.entries.map((entry) => entry.tool),
    ...(page.readyCalls ? { readyCalls: page.readyCalls.map((ready) => ready.call) } : {}),
    ...(connectors.size ? { connectors: Object.fromEntries(connectors) } : {}),
    ...pageTail(page),
  };
}
