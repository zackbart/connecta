import { utilityRecovery } from "./utility-recovery.js";
import { traceFor } from "./timing-trace.js";
import { utf8Length } from "./bytes.js";
import { catalogOwnerPartition } from "./catalog-policy.js";
import { registerAuthMethod } from "./auth/native.js";
import { META_ROUTES, routeToolInPlace } from "./agent-routes.js";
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
import { cloneTool } from "./tool-safety.js";
import { hasControlCharacters } from "./tool-name.js";
import { Effect, Result, Semaphore } from "effect";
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
import { responseCacheKeys } from "./storage/keys.js";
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
  readDiscoveryHealth,
  settleDiscoveryHealth,
  type HealthVerdict,
} from "./discovery-health.js";
import type { Connector, ConnectorAccount, JsonSchema, ToolDef } from "./types.js";
import { keepErrorName } from "./redaction-identity.js";
import { operationVocabularyMatches, searchSynonyms } from "./operation-vocabulary.js";

/** One search probe's outcome, and what its health record settles from. */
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

/** The slice of an unscoped search's budget kept for recording what its probes saw. */
const SETTLE_RESERVE_MS = 500;
/** Cached reads running at once in one discovery. Storage only, so they never wait for a probe slot. */
const CATALOG_PEEK_CONCURRENCY = 16;
/** The longest a stale catalog's read holds up a finished probe, and the least any peek gets. */
const STALE_READ_TIMEOUT_MS = 1_000;
/**
 * One deferred refresh's whole tail, from being scheduled to the end of its
 * cleanup: queueing, claim, listing, settlement and close. Inside the 30 seconds
 * Workers keeps `waitUntil` alive.
 */
const CATALOG_REFRESH_TIMEOUT_MS = 20_000;
/** The end of that tail no listing may use: the record's settlement, then connector cleanup. */
const REFRESH_SETTLE_MS = 1_000;
const REFRESH_CLOSE_MS = 2_000;
/**
 * Failures that say the connector did not answer, so its last complete catalog
 * can stand in for the listing. Auth and permission failures, refusals and
 * malformed catalogs are answers, and stay failures.
 */
const STALE_LISTING_CODES: ReadonlySet<string> = new Set(["timeout", "unavailable", "rate_limited"]);
/** A retryable downstream failure (HTTP 502, 503 or 504); a refusal under this code is not retryable. */
const staleListingAllowed = (code: string, retryable: boolean) =>
  STALE_LISTING_CODES.has(code) || (code === "connector_call_failed" && retryable);
const lexicalStores = new WeakMap<object, number>();
let nextLexicalStore = 0;
/** How long a probe claim outlives its request's discovery budget, for settlement and clock skew. */
const CLAIM_MARGIN_MS = 2_000;

/** The code of a connector an unscoped search did not ask: its budget ran out, or its expired catalog is listed while it refreshes. */
const NOT_ASKED = "not_asked";
/** Workers allow six simultaneous outbound connections per invocation; storage needs the rest. */
const MAX_STALE_REFRESHES = 4;
const MAX_REFRESH_ATTEMPTS_KEPT = 1_024;
const staleRefreshAttempts = new Map<string, number>();

/** A connector unscoped search never asked: its budget ran out, or another search holds its refresh. */
class DiscoveryNotAsked extends Error {
  constructor(
    readonly reason: "budget" | "refreshing",
    readonly retryAfterMs?: number,
  ) {
    super("Connector discovery did not ask this connector");
  }
}

/** A connector unscoped search skipped because its discovery failed recently. */
class DiscoverySkipped extends Error {
  constructor(
    readonly code: string,
    readonly retryAfterMs: number,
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
/**
 * Connector IDs a no-match search will name back. Three is enough to point at
 * the connector the query already named without turning a miss into a listing
 * of the deployment.
 */
const MAX_IDENTITY_CONNECTORS = 3;
const MAX_DESCRIBE_SUGGESTIONS = 3;
const MAX_API_SEARCH_POINTERS = 3;
const MAX_API_SEARCH_ADDRESS_BYTES = 256;
/** Fully determined operation reads one search page offers: one per connector, three connectors. */
const MAX_READY_CALLS = 3;

/** Recognize the visible standard family without importing provider implementations or indexes. */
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

// Recognized service names are query vocabulary, never a deployment inventory.
// This includes generic hosted connections such as Notion and Mixpanel.
// Unknown/custom services use the explicit connector scope. Keep this independent
// of provider implementations so discovery cannot pull them into root imports.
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

/**
 * Leading verbs that ask to read. A query led by one, or with no word that
 * `statesWrite`, ranks read rows above write rows within each relevance
 * tier; writes stay on the page.
 */
const READ_INTENT = /^(?:list|get|find|search|show|read|fetch|count)$/;
const WRITE_VERBS = new Set(
  "create send post delete remove update add archive cancel log share reply draft write mark publish set move upload edit rename trash complete schedule forward like follow retweet invite merge deploy pause restore apply tag categorize save submit transfer convert refund approve book put insert append assign copy duplicate revoke disable enable close reopen import replace accept decline respond rsvp unarchive".split(
    " ",
  ),
);

/**
 * A write verb or its present-tense inflection: updates, copies, updating, logging.
 * Past participles describe records ("files uploaded today"), so they never count.
 */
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
/** Name words that state an action, never a resource. */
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

/** Clip one echoed query term without splitting a non-BMP code point. */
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

/** Validate before ranking so a huge page request does no proportional work. */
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

/** Normalize the single-address convenience form, then validate the bounded list. */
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

/**
 * Search terms derived from an address the catalog could not resolve. Bounded
 * because the address is entirely caller-authored: an invented one can be any
 * length, and this string is copied into a recovery record that is itself
 * copied into both halves of the result envelope.
 */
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

/** Nearby names only; descriptions never influence describe-miss recovery. */
function describeSuggestions(connectorId: string, attemptedName: string, tools: ToolDef[]): string[] {
  const attempted = attemptedName.toLowerCase();
  return (
    tools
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
      // A clipped address would no longer be canonical. Omit an implausibly
      // large catalog name instead of letting one suggestion erase the page.
      .filter((address) => boundedEchoText(address) === address)
      .slice(0, MAX_DESCRIBE_SUGGESTIONS)
  );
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
  includeSchemaKeys?: boolean;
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

/**
 * Reasons discovery can determine without reading arguments or guessing at a
 * task. Summary-only conventions remain an agent decision; hard requirements
 * are explicit and machine-readable.
 */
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

/**
 * Code-mode key metadata for one match. Each half is omitted when its schema
 * does not resolve to an object shape, so a program reads "no metadata, use the
 * rendered schema" rather than "this tool has no fields".
 */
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
  /** Nearby canonical addresses, ranked deterministically by tool name. */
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

/** Fixed text and typed facts only: nothing here comes from the connector. */
function staleCatalogFailure(connector: string, stale: CatalogStaleness): CatalogSearchFailure {
  // A downstream that asked for time gets it: asking now would only be refused again.
  const advice =
    stale.code === "rate_limited" || stale.downstreamWait
      ? `Wait${stale.retryAfterMs === undefined ? "" : ` ${stale.retryAfterMs} ms`} before searching with connector "${connector}".`
      : `Search with connector "${connector}" to try it now.`;
  return {
    connector,
    code: stale.code,
    message:
      stale.code === NOT_ASKED
        ? `Connector "${connector}" was not asked in this search, so its tools are listed from its last complete catalog. Calls still check the live catalog. ${advice}`
        : `Connector "${connector}" did not answer discovery (${stale.code}), so its tools are listed from its last complete catalog. Calls still check the live catalog. ${advice}`,
    retryable: true,
    ...(stale.retryAfterMs === undefined ? {} : { retryAfterMs: stale.retryAfterMs }),
    stale: true,
    ageMs: stale.ageMs,
  };
}

const staleListedText = (count: number) =>
  `${count} connector catalog${count === 1 ? " is" : "s are"} listed from an older complete catalog; inspect catalogErrors.`;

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
// The reasons enum is stated once under `$defs` and referenced from each field.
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
  // Handoff fields above carry the detailed authorization contract. Keep
  // additive action advice compact in the always-loaded search schema.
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

/** The one typed failure (and auth handoff) both failure fields reference. */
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
    // `allOf` rather than a `$ref` sibling keeps `required` enforced by
    // validators that predate 2020-12 sibling semantics.
    catalogErrors: { type: "array", items: { allOf: [FAILURE_REF], required: ["connector"] } },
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
  // The request-scoped catalog cache: one shared read per connector asked
  // about, started by the first asker and joined by every later one. A
  // success stays while its in-process invalidation fence matches, so a search
  // and the call after it see one current catalog. The cache owns a deep copy;
  // each asker receives another at public boundaries. Search keeps private, stable safety views
  // so its lexical index can be reused without exposing cached definitions.
  // A failure, or a read cancelled because every asker
  // left it, is dropped so the next ask reads again. The service lives and
  // dies with one request, so no read here is ever awaited from another.
  //
  // Registry.getTools also joins concurrent reads in one request scope, which
  // the operator UI and status reads rely on. This map overlaps it only for
  // reads still in flight and is kept for what the registry's cannot do: hold
  // the success for the rest of the request, recorded by the read itself
  // rather than by an asker, whose probe deadline may have ended its wait.
  private readonly catalogs = new Map<string, RetainedCatalog>();
  private readonly revalidations = new Map<
    string,
    { identity: string; read: SharedRead<ToolDef[]>; failure?: { error: unknown } }
  >();
  // Key by the private source array, never connector id: a replacement read
  // gets new views and indexes. Each service belongs to one request and one
  // registry visibility view (caller/pool, hidden tools and classification).
  private readonly searchViews = new WeakMap<ToolDef[], Map<string, ToolDef[]>>();
  // This request's discovery-health verdicts, read once per connector and kept
  // current by its own probes, so repeated searches read no storage.
  private readonly health = new Map<string, HealthVerdict>();
  private readonly routes: AgentRouteNames;
  // This request's peeks: a stale listing is kept here, never in `catalogs`,
  // because resolve reads `catalogs` and a call must never resolve through it.
  private readonly peeks = new Map<string, { identity: string; read: SharedRead<CatalogPeek | undefined> }>();
  // At most one deferred refresh per connector per request.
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

  // One connector's catalog from the request-scoped cache, reading it through
  // the registry when this request has not yet. No asker's options govern the
  // read: it carries its own signal and the catalog deadline, the probe
  // timeout, whichever asker starts it. Each asker waits under its own signal
  // and deadline, so a short-deadline call that starts the read and a search
  // that joins it each end on their own terms, and the read is cancelled only
  // once every asker has gone.
  private catalog(
    id: string,
    callOptions: ConnectorOperationOptions,
    revalidateExpired = false,
  ): Effect.Effect<ToolDef[], unknown> {
    return Effect.suspend(() => {
      // Authored static definitions never depend on a downstream cache or
      // credentials. Keep their discovery independent of credential reads.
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

  private storedCatalogSince(
    id: string,
    changed: (stored: CatalogPeek | undefined) => boolean,
    callerSignal: AbortSignal | undefined,
  ): Effect.Effect<boolean> {
    const signal = callerSignal ?? this.requestSignal;
    return Effect.suspend(() => {
      requestReads(this.requestScope).forget(
        catalogOwnerPartition(this.registry.contextFor(id, this.baseUrl, this.requestScope)).storage,
        responseCacheKeys.prefix(id),
      );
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
            // An authored catalog lists its declared descriptions for this request's surface.
            const connector = this.registry.getConnector(id);
            return carryCatalogFreshness(
              tools,
              tools.map((tool) => {
                // The request's own copy, which keeps the source classification.
                const copy = cloneTool(tool);
                routeToolInPlace(connector, copy, this.routes);
                return copy;
              }),
            );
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
        // Evicted before the read resumes anyone, so an asker that
        // retries on hearing of the failure starts a fresh read.
        if (!succeeded) this.catalogs.delete(id);
      },
      this.requestScope,
    );
    const retained = { identity, read: started, settled: false };
    this.catalogs.set(id, retained);
    return retained;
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

  // One connector's cached catalog, read at most once per request and identity.
  // Storage only (INV-10), under its own deadline and the request's signal. A
  // read that fails or runs out of time is a miss: discovery never fails on it.
  private peek(id: string, timeoutMs: number): Effect.Effect<CatalogPeek | undefined> {
    return withDeadlineEffect((signal) => this.joinPeek(id, signal), {
      ...(this.requestSignal ? { signal: this.requestSignal } : {}),
      timeoutMs,
      timeoutError: new ConnectorCallError("timeout", `catalog peek of "${id}" timed out`),
    }).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
  }

  private joinPeek(id: string, signal: AbortSignal): Effect.Effect<CatalogPeek | undefined, unknown> {
    return Effect.suspend(() => {
      const identity = retainedCatalogIdentity(this.registry.contextFor(id, this.baseUrl, this.requestScope));
      let retained = this.peeks.get(id);
      if (!retained || retained.identity !== identity) {
        const started: SharedRead<CatalogPeek | undefined> = new SharedRead(
          (signal) => registryProgram(this.registry, "peekCatalog", id, this.baseUrl, this.requestScope, { signal }),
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
    const connector = this.registry.getConnector(id);
    for (const tool of tools) routeToolInPlace(connector, tool, this.routes);
    return this.searchView(
      markCatalogStale(tools, { ...failure, ageMs: Math.max(0, Date.now() - peek.fetchedAt) }),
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
      // Only what the claim left: a claim that spent it all dispatches nothing,
      // and its lease lapses by itself.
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

  // Every named catalog under its own probe deadline, `concurrency` at a time,
  // each settling in its input slot: an unavailable catalog is a Failure
  // there, not a failed discovery. `route` names the surface in a timeout.
  // A probe also ends with its request, so no listing outlives the caller
  // that asked for it. A write the scope refuses stays in the catalog; search
  // and describe mark it `callable: false`.
  private discoveryCatalogs(
    ids: readonly string[],
    route: SearchRoute | "connecta.describe" | "tools/list",
  ): Effect.Effect<Array<Result.Result<ToolDef[], unknown>>> {
    return Effect.forEach(
      ids,
      (id) =>
        Effect.result(
          this.probe(
            id,
            this.probeTimeoutMs,
            new ConnectorCallError("timeout", `${route} probe of "${id}" timed out after ${this.probeTimeoutMs}ms`),
          ),
        ),
      { concurrency: this.concurrency },
    );
  }

  // Search's catalogs. A scoped search probes its connector under the full
  // probe deadline, reads its health record beside the probe, and settles it
  // after. An unscoped search reads health first, skips a connector whose
  // discovery failed recently, probes the rest under a shorter deadline, and
  // settles each record as its probe ends. One discovery budget bounds all of
  // it, health storage included: a probe that starts late gets only what
  // remains less a slice kept for settling, and health I/O starts only within
  // it, then runs to its end. A lapsed record is claimed as its probe is
  // dispatched, leased to the end of this budget plus a margin.
  // Caller cancellation and a probe the budget cut short leave health as it was.
  //
  // Unscoped search and a native listing also serve a connector's last complete
  // catalog, marked stale, when it did not answer in time; with a runtime tail,
  // unscoped search serves an expired one without asking and refreshes it after. A cached or authored
  // catalog is read without a probe slot, so only a connector that must actually
  // be asked waits for one. A native listing has no budget and gives a connector
  // with nothing to fall back on its full deadline, since it would otherwise vanish.
  private searchCatalogs(
    ids: readonly string[],
    mode: "scoped" | "unscoped" | "native",
  ): Effect.Effect<Array<Result.Result<ToolDef[], unknown>>> {
    return Effect.gen({ self: this }, function* () {
      const scoped = mode === "scoped";
      const shortDeadline = Math.min(this.probeTimeoutMs, this.unscopedProbeTimeoutMs);
      const budgeted = mode === "unscoped";
      const route = mode === "native" ? "tools/list" : this.searchRoute;
      const budgetEnd = budgeted ? Date.now() + this.discoveryBudgetMs : Infinity;
      const settleReserve = budgeted ? Math.min(SETTLE_RESERVE_MS, Math.floor(this.discoveryBudgetMs / 10)) : 0;
      const slots = yield* Semaphore.make(this.concurrency);
      const peekSlots = yield* Semaphore.make(CATALOG_PEEK_CONCURRENCY);
      // Health storage starts only while budget remains and the caller is
      // here; running out is not a failure, health is then unknown. Once
      // started, an operation is awaited to its end, never raced or detached:
      // a storage write cannot be withdrawn once sent (INV-7). The budget
      // bounds when health work may start, not when it finishes.
      const withinBudget = <A>(io: Effect.Effect<A>, unknown: A): Effect.Effect<A> =>
        Effect.suspend(() =>
          Date.now() >= budgetEnd || this.requestSignal?.aborted ? Effect.succeed(unknown) : Effect.uninterruptible(io),
        );
      // A skip that has lapsed is read again, so this request can claim the probe.
      const unread = ids.filter((id) => {
        const known = this.health.get(id);
        return !known || (!scoped && known.skip !== undefined && known.skip.retryAt <= Date.now());
      });
      const readHealth = Effect.map(
        withinBudget(
          readDiscoveryHealth(this.registry, unread, this.baseUrl, this.requestScope, { skip: !scoped }),
          unread.map((): HealthVerdict => ({})),
        ),
        (read) => unread.forEach((id, index) => this.health.set(id, read[index]!)),
      );
      // Record what one probe saw, unless the caller left.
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
          // An authored catalog answers from configuration: no slot, no budget, no health.
          if (!scoped && connector?.staticTools)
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
          // Storage only, so a connector with a current catalog never queues
          // behind one that must be asked. A custom connector is always listed
          // anew and starts no cache I/O here; it peeks only if that fails.
          let peek =
            !scoped && connector?.peekCatalog && Date.now() < budgetEnd
              ? yield* peekSlots.withPermits(1)(this.peek(id, Math.max(shortDeadline, STALE_READ_TIMEOUT_MS)))
              : undefined;
          const verdict = scoped ? undefined : this.health.get(id);
          const skip = verdict?.skip;
          // A peek is only as good as the moment it was read. After any wait for
          // a slot or a probe it is read again, through every acceptance fence,
          // so an invalidation, a rotated credential or a refusal in the
          // meantime retires it, in this isolate or another.
          const staleAnswer = (failure: Omit<CatalogStaleness, "ageMs">, waited = true) =>
            Effect.gen({ self: this }, function* () {
              // Caller cancellation is not a connector that failed to answer.
              if (scoped || this.requestSignal?.aborted) return undefined;
              if (waited) this.peeks.delete(id);
              if (waited || !peek) peek = yield* this.peek(id, STALE_READ_TIMEOUT_MS);
              return peek ? this.staleListing(id, peek, failure) : undefined;
            });
          const leasedForRefresh = mode === "native" && skip?.refresh === true && skip.retryAt > Date.now();
          if (leasedForRefresh) this.health.set(id, {});
          if (skip && skip.retryAt > Date.now() && !peek?.fresh && !leasedForRefresh) {
            const retryAfterMs = Math.ceil(skip.retryAt - Date.now());
            // Discovery health records only timeouts and retryable failures.
            if (staleListingAllowed(skip.code, true)) {
              const stale = yield* staleAnswer({ code: skip.refresh ? NOT_ASKED : skip.code, retryAfterMs }, false);
              if (stale) return { id, result: Result.succeed(stale) };
            }
            // A native listing has no search to come back through: it still asks.
            if (mode !== "native")
              return {
                id,
                result: Result.fail(
                  skip.refresh
                    ? new DiscoveryNotAsked("refreshing", retryAfterMs)
                    : new DiscoverySkipped(skip.code, retryAfterMs),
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
            const stale = this.staleListing(id, peek, { code: NOT_ASKED });
            if (stale) {
              const triedAt = Math.max(staleRefreshAttempts.get(verdict.slot.key) ?? 0, skip?.retryAt ?? 0);
              this.queueStaleRefresh(id, verdict.slot, Math.max(peek.fetchedAt, triedAt), ids.indexOf(id));
              return { id, result: Result.succeed(stale) };
            }
          }
          // With something to fall back on a short deadline is enough. Without
          // it, a native listing waits its full deadline, as the connector
          // would otherwise be absent; unscoped search keeps its short one.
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
            // A current catalog is a storage read in hand, not a probe the budget has to bound.
            const remaining = () => (peek?.fresh ? Infinity : Math.ceil(budgetEnd - settleReserve - Date.now()));
            let plan = timeoutFor(remaining());
            if (plan.timeoutMs <= 0)
              return {
                result: Result.fail(new DiscoveryNotAsked("budget")) as Result.Result<ToolDef[], unknown>,
                plan,
              };
            // A lapsed record: claim this probe now, as it is dispatched. The
            // lease runs to an absolute time, the end of this request's
            // discovery budget plus a margin, so however long the claim write
            // takes, the probe the budget still allows ends inside it.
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
            const result = yield* Effect.result(this.probe(id, plan.timeoutMs, plan.timeoutError));
            // Elapsed time is this probe's own, measured as it settles.
            return { result, plan, elapsedMs: Date.now() - started };
          });
          // A current catalog's read takes no slot: it hands the peek to the listing.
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
                        code: NOT_ASKED,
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
          // A catalog served from cache says nothing about a recorded failure.
          if (!(skip && peek?.fresh)) yield* settleOne(outcome);
          if (Result.isSuccess(result)) return { id, result };
          const failure = result.failure;
          // A probe that ran out of time: its abort left nothing cached, so ask
          // again past this request, under the longer deadline the runtime's tail allows.
          if (failure === plan.timeoutError && !plan.budgetCut) {
            // Only the request whose settlement recorded this: anyone else lost
            // to a record that already has an owner, or wrote nothing at all.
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
        yield* readHealth;
        const probed = yield* Effect.forEach(ids, probeOne, { concurrency: "unbounded" });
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
          allowStale ? this.searchCatalogs(ids, "native") : this.discoveryCatalogs(ids, "tools/list"),
          (results) =>
            results.map((result, index) => {
              const connector = visible[index]!;
              return Result.isSuccess(result)
                ? { connector, tools: carryCatalogFreshness(result.success, result.success.map(cloneTool)) }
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
    const suggestions = hasControlCharacters(toolName) ? [] : describeSuggestions(connector.id, toolName, tools);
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

  // resolveTool without the Promise, for InvocationService's pipeline, which
  // yields it inside the call's deadline rather than crossing an edge. Never
  // fails: an unloadable catalog is a resolution like any other refusal.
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
      if (failure instanceof DiscoverySkipped) {
        return {
          connector: connector.id,
          code: failure.code,
          message: `Connector "${connector.id}" was skipped because its catalog lookup failed recently (${failure.code}). Search with connector "${connector.id}" to try it now.`,
          retryable: true,
          retryAfterMs: failure.retryAfterMs,
          ...(["unavailable", "catalog_lookup_failed", "unsupported_capability"].includes(failure.code)
            ? { nextAction: utilityRecovery(failure.code, "Catalog lookup is unavailable.").nextAction }
            : {}),
        };
      }
      const classified = classifyCallError(failure, "catalog_lookup_failed");
      const error: CatalogSearchFailure = {
        connector: connector.id,
        code: classified.code,
        // Catalog discovery reports recovery facts, never connector-authored
        // error text. Clipping a downstream message does not make it safe.
        message:
          classified.code === "downstream_oauth_required"
            ? `Connector "${connector.id}" requires downstream OAuth authorization. When an auth error includes a handoff, give it to the user or operator.`
            : classified.code === "auth_required"
              ? `Connector "${connector.id}" requires operator-managed credentials or configuration. When an auth error includes a handoff, give it to the user or operator.`
              : classified.code === "provider_permission_denied"
                ? `Connector "${connector.id}" requires permission from the provider's resource owner or administrator. Reconnecting alone will not grant access.`
                : `Connector "${connector.id}" catalog lookup failed (${classified.code}).`,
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

  private searchPage(
    args: CatalogSearchArgs,
    onCatalogReference?: (connector: string, tool?: string) => void,
  ): Effect.Effect<CatalogSearchPage, unknown> {
    return Effect.gen({ self: this }, function* () {
      if (args.query !== undefined && typeof args.query !== "string") {
        throw new DiscoveryPolicyError(
          "invalid_args",
          "query must be a string. Omit it or use an empty string to browse the catalog.",
        );
      }
      if (args.connector !== undefined && boundedEchoText(args.connector) !== args.connector) {
        // The scope is echoed back as `queryAnalysis.connectorScope`; a clipped
        // copy could name a different connector, so refuse instead of clamping.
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
      // Timeout messages name the route the caller used.
      const catalogs = yield* this.searchCatalogs(
        connectors.map((connector) => connector.id),
        args.connector !== undefined ? "scoped" : "unscoped",
      );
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
        /** Every term met in the name, title or summary. */
        complete: boolean;
        /** Every term met somewhere: in the description's tail, or an operation. */
        covered: boolean;
        vocabulary: boolean;
        /** The name states a query word other than an action or the connector. */
        namesSubject: boolean;
        namesDistinctiveTerm: boolean;
      }> = [];
      let matchMode: "all" | "partial" = "all";
      // Provider-declared synonyms widen term matching within their own catalog only.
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
            // An exact identity is a browse even when one tool repeats that
            // identity in its name or description. Action queries still keep
            // identity terms that also name an actual capability.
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
              // At most one ready call per connector: its first hatch's top operation.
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
            // A tool on the named connector need not repeat that connector's name.
            const statedTerms =
              args.connector || exactConnector ? toolTerms.filter((term) => !connectorTerms.has(term)) : toolTerms;
            const requiredTerms = statedTerms.length > 0 ? statedTerms : toolTerms;
            for (const ranked of rankedTools) {
              const complete = isBrowse || requiredTerms.every((term) => ranked.headTerms.includes(term));
              const vocabulary = vocabularyTools.has(ranked.tool);
              // Discovery pointers follow every tool that answers lexically.
              const vocabularyRank = complete ? 0 : vocabularyScore(requiredTerms, statistics);
              collected.push({
                connector,
                tool: ranked.tool,
                score: vocabulary && !ranked.exactName ? vocabularyRank : ranked.score,
                order: orderBase + ranked.order,
                // A tool named just `search` is not what a longer query containing that verb names.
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
      // A non-empty query that normalizes to no lexical terms is not a browse.
      // Ranking an empty phrase would otherwise return every tool as an
      // unrelated zero-score match, with no coverage to explain the result.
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
      // Exact tool names precede connector identity and lexical scoring. A
      // longer name such as get_issue_status cannot beat an exact get_issue
      // merely because its description repeats rare query terms. Within a
      // tier, reads precede writes unless the query states a write.
      // A hatch with a matching operation stays above partial matches, as does a
      // tool that names the query's subject and states the rest in its tail. A
      // tail alone earns no tier: long prose can mention anything.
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
        tool.inputSchema ?? null,
        tool.outputSchema ?? null,
        connectorGuide(connector) !== undefined,
        connectorGuideRequired(connector),
        readProgramRefuses(tool),
        this.uncallable(connector, tool),
        connector.account ? (namedFailures.get(connector.account.product) ?? null) : null,
      ];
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
      const entries: CatalogSearchEntry[] = pageMatches.map((selected) => {
        const match = { ...selected, tool: cloneTool(selected.tool) };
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
        const schemaKeys = withSchemas && args.includeSchemaKeys ? schemaKeyMetadata(input, output.schema) : undefined;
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
      // An exact name already answers the query, and so does a complete match
      // on an authored tool (not the hatch's own) whose name adds nothing to
      // the query: each name word is an action, or a query word up to
      // plural/singular and declared synonyms. `list_teams` answers "list
      // teams"; `list_project_env_vars` does not answer "list projects".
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
      const staleCatalogs = catalogs.filter(
        (catalog) => Result.isSuccess(catalog) && catalogStaleness(catalog.success),
      ).length;
      const catalogErrors = (yield* Effect.forEach(
        catalogs,
        (catalog, index) => {
          if (Result.isFailure(catalog))
            return this.catalogFailure(connectors[index]!, catalog.failure).pipe(Effect.map((error) => [error]));
          const stale = catalogStaleness(catalog.success);
          return Effect.succeed(stale ? [staleCatalogFailure(connectors[index]!.id, stale)] : []);
        },
        { concurrency: "unbounded" },
      )).flat();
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
      // A stale row beside listed tools is not this scoped search's failure.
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
      // Identity words can still explain a miss when no tool of the connector
      // they name matched the rest of the query.
      const identityConnectorIds =
        matches.length === 0 && !isBrowse && !unsearchableQuery && !scopedConnector
          ? connectors
              // The full query, not `analyzedTerms`: that cap exists to bound
              // the serialized term fields, and ranking already reads every
              // term. A ninth term is a real search term, and a search that
              // ranked against it must not deny the connector it names.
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
      // Bounded vocabulary is not an exhaustive operation search. Keep the
      // fallback to already-loaded visible tools, in stable connector order.
      // The caller's safety filter is not a visibility boundary: a read search
      // tool is also how one discovers indexed writes for approvalRequired.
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
            (staleCatalogs ? ` ${staleListedText(staleCatalogs)}` : "") +
            filterRecovery;
      // A scope that resolved to nothing is the same silence one step earlier in
      // the lookup: no connector resolved, so no catalog was even attempted, so
      // no catalog failed and the unavailable path below never fires. Name
      // only configured connectors in the current identity/pool registry view.
      const unknownConnectorGuidance =
        args.connector && !scopedConnector
          ? `Connector "${args.connector}" is not configured in this deployment. Omit connector to search all configured tools. Configured connectors for this endpoint: ${
              this.registry
                .listConnectors()
                .map((connector) => connector.id)
                .join(", ") || "none"
            }.`
          : undefined;
      // Searchable queries report analysis when the scorer had to degrade. A
      // non-empty query with no searchable terms reports the bounded raw input
      // as unmatched instead of silently becoming a browse. A real browse has
      // no terms to analyse and normally reports none at all. Scope failures are
      // the exception, because an empty result alone looks like a connector that
      // correctly exposes no tools.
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
          if (unavailableCatalogs === 0) return staleCatalogs ? staleListedText(staleCatalogs) : undefined;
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
          if (unavailableCatalogs === 0 && staleCatalogs)
            return `No matching ${safetyLabel}capability was found. ${staleListedText(staleCatalogs)} Refine terms, scope by connector, or browse with an empty query.${filterRecovery}`;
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
      // Counts, ranking, and term analysis use the whole searched corpus, not
      // just this page's tools. Bind every searched connector, including failed
      // catalogs and off-page matches, so paging cannot reveal a hidden
      // connector's contribution. Keep provenance host-only.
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
      // An unknown scope's guidance lists the visible roster without searching it.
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
      const loaded = yield* this.discoveryCatalogs(connectorIds, "connecta.describe");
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

      // Full prose shares one budget in address order, so a large batch keeps its
      // schemas and a repeated describe renders the same text. A fallback summary
      // spends none of it: every entry keeps its purpose, within 480 bytes each.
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
          const message = boundedEchoText(classified.message);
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
  // fromEntries keeps an id such as "__proto__" an own key.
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
    ...(page.absence ? { absence: page.absence } : {}),
    tools: page.entries.map((entry) => entry.tool),
    ...(page.readyCalls ? { readyCalls: page.readyCalls.map((ready) => ready.call) } : {}),
    ...(connectors.size ? { connectors: Object.fromEntries(connectors) } : {}),
    ...pageTail(page),
  };
}
