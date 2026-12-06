import { META_ROUTES, routeNames } from "./agent-routes.js";
import { READ_PROGRAM_SOURCE } from "./tool-safety.js";
import { bytesToHex, encodeBase64, utf8Length } from "./bytes.js";
import { duringViewEffect } from "./runtime/call.js";
import { RequestScope, requestOwner } from "./runtime/request-scope.js";
import { upwardStep } from "./upward.js";
import {
  authCall,
  authInvoke,
  authFlow,
  authMethod,
  registerAuth,
  registerAuthMethod,
  authOwnMethod,
} from "./auth/native.js";
import { USAGE_SKILL } from "./usage-guide.js";
import { downstreamOrigin, labeledDownstreamDescription } from "./skill-origin.js";
import { boundedEchoText, ConnectorCallError } from "./errors.js";
import { Effect } from "effect";
import { runEdge, withDeadlineEffect } from "./runtime/run.js";
import { closeScopeOnExit } from "./runtime/connector-scope.js";
import { sentSecretsForRequest } from "./sent-secrets.js";
import type { RegistryView } from "./registry.js";
import type { DeferredWork } from "./connector-scope.js";
import { grantOwnerOf } from "./oauth-grant-owner.js";
import type { Connector, ConnectorContext, ConnectorSkill, ConnectorSkillResourceContents } from "./types.js";
import {
  MAX_SKILL_BYTES,
  MAX_SKILL_FILES,
  MAX_SKILLS,
  validSkillFilePath,
  validSkillName,
  readSkillFile,
  readSkillSource,
  type BoundSkillSource,
  type SkillSourceFile,
  type SkillSourceSnapshot,
} from "./skill-source-seam.js";
import { splitFrontmatter } from "./skill-frontmatter.js";
import { splitUsageGuide } from "./guide-parts.js";

/** Trusted diagnostics constructed from the caller-visible local registry. */
export class SkillLookupError extends ConnectorCallError {}

/** A refused skills request whose trusted message names only what the caller can see. */
export class SkillRequestError extends ConnectorCallError {}

// The meta instructions and built-in guides use the meta names: built-in guides
// are byte-identical across deployments, and the eval code arm replaces usage.
const WRITE_POLICY =
  "Writes need endpoint and connector access; host handles approval. Never resend a write to see its output. If its outcome is unknown, reconcile its target after recovery before a fresh write. Never rerun writing programs.";
const READ_ONLY_POLICY = "This endpoint can't perform writes; no write route exists here.";
const RECOVERY = "Follow nextAction when present. Pass auth links to the user or operator.";
/** A guide can name a write step, so its notice says what happens to one. */
const READ_ONLY_GUIDE_NOTICE =
  "This endpoint can't perform writes; guide steps that change data will be refused. No write route exists on this endpoint.";

const policy = (readOnly: boolean) => (readOnly ? READ_ONLY_POLICY : WRITE_POLICY);

/** Connector ids in instructions; execute_code's inventory carries the rest. */
const INSTRUCTION_CONNECTORS_MAX_BYTES = 120;

/** Entries in order, then an exact count once they pass the UTF-8 byte cap. */
export function connectorList(
  ids: readonly string[],
  maxBytes = INSTRUCTION_CONNECTORS_MAX_BYTES,
  separator = ", ",
): string {
  if (ids.length === 0) return "none";
  const separatorBytes = utf8Length(separator);
  let bytes = -separatorBytes;
  let shown = 0;
  for (let next = 0; next < ids.length; next++) {
    bytes += separatorBytes + utf8Length(ids[next]!);
    if (bytes > maxBytes) break;
    if (next === ids.length - 1) return ids.join(separator);
    if (bytes + separatorBytes + utf8Length(`+${ids.length - next - 1} more`) <= maxBytes) shown = next + 1;
  }
  return [...ids.slice(0, shown), `+${ids.length - shown} more`].join(separator);
}

/**
 * The instructions one endpoint serves: pool scope, what the endpoint reaches,
 * routing, write policy, recovery. The description comes from deployment config
 * for the pool the request was admitted through. `connectorIds` is that
 * request's admitted roster, the same one execute_code's inventory discloses:
 * configured ids only, in registry order, with no catalog, call or auth state.
 * A native pool omits them because its tool names already show them.
 */
export function endpointInstructions(
  description: string | undefined,
  native: { executeCode: boolean } | undefined,
  readOnly: boolean,
  connectorIds: readonly string[],
  readRoute = false,
  skillSources: readonly IndexedSource[] = [],
): string {
  const gateway = `Gateway to services: ${connectorList(connectorIds)}. One known read: ${META_ROUTES.read}. ${readOnly ? "" : `One known write: ${META_ROUTES.write}. `}`;
  const instructions = native
    ? nativeInstructions(native.executeCode, readOnly)
    : readRoute
      ? `${gateway}Other reads: ${READ_PROGRAM_SOURCE} needs no write approval. ${readOnly ? "" : `Programs that write: ${META_ROUTES.program}. ${META_ROUTES.search} finds a write's address. `}${policy(readOnly)} ${RECOVERY}`
      : `${gateway}Other work: ${META_ROUTES.program}. ${policy(readOnly)} ${RECOVERY}`;
  const scoped = description === undefined ? instructions : `${description} ${instructions}`;
  return scoped + skillIndexInstructions(skillSources);
}

/** Index entries in the instructions; the `skills` tool lists the rest. */
const SKILL_INDEX_MAX_BYTES = 1_024;

type IndexedSource = Pick<BoundSkillSource, "id" | "index">;

/** Rendered indexes by the first visible source, which belongs to one deployment, then by the sorted visible ids. */
const renderedIndexes = new WeakMap<IndexedSource, Map<string, string>>();

/** The configured index of every source the caller sees, so an agent reads a matching skill before the work. */
function skillIndexInstructions(sources: readonly IndexedSource[]): string {
  if (sources.length === 0) return "";
  let rendered = renderedIndexes.get(sources[0]!);
  if (!rendered) renderedIndexes.set(sources[0]!, (rendered = new Map()));
  const key = sources
    .map((source) => source.id)
    .sort()
    .join(",");
  let text = rendered.get(key);
  if (text === undefined) {
    const entries = sources.flatMap((source) =>
      source.index.map((entry) => `${source.id}:${entry.name} (${entry.when})`),
    );
    text =
      entries.length === 0
        ? ""
        : ` Skills: before work one covers, read it with the skills tool by this full name: ${connectorList(entries, SKILL_INDEX_MAX_BYTES, "; ")}.`;
    rendered.set(key, text);
  }
  return text;
}

/** Instructions for pools whose host searches the listed native tools. */
export function nativeInstructions(executeCode: boolean, readOnly = false): string {
  const routes = routeNames(executeCode ? "native-code" : "native");
  return `Call tools; ${executeCode ? `combine in ${routes.program} using Program addresses.` : "find others with host search."} ${policy(readOnly)} ${RECOVERY} For missing tools on an admitted connector, use authorize_connector. Refresh the host tool list after repair; reconnect if it stays stale.`;
}

/** The `capabilities.extensions` key carrying {@link endpointExtension}. */
export const ENDPOINT_EXTENSION = "dev.connecta/endpoint";

const inventoryWords = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** Text that only respells what its entry already shows ("Google Calendar" for google_calendar) adds nothing. */
function addsInformation(shown: string, text: string): boolean {
  const words = inventoryWords(text);
  const shownWords = inventoryWords(shown);
  return words.join("") !== shownWords.join("") && words.some((word) => !shownWords.includes(word));
}

const DANGLING_TAIL = /(?:[\s,;:.\-–—(/&+]+|\s(?:and|or|with|for|to|of|over|via|in|on|by|the|a|an))$/iu;

/** Cut before the outermost parenthesis a clip left open, then drop trailing separators and joining words. */
function wholeClauses(text: string): string {
  const open: number[] = [];
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "(") open.push(index);
    else if (text[index] === ")") open.pop();
  }
  let body = open.length > 0 ? text.slice(0, open[0]) : text;
  for (let trimmed = body.replace(DANGLING_TAIL, ""); trimmed !== body; trimmed = body.replace(DANGLING_TAIL, ""))
    body = trimmed;
  return body;
}

/** Clips on a whole token and a whole clause, so text with nothing that fits leaves nothing to show. */
const inventoryNote = (text: string, maxBytes: number) => {
  const clipped = boundedEchoText(text, maxBytes);
  if (clipped === text) return text;
  const body = wholeClauses(clipped.slice(0, -1));
  return body ? `${body}…` : undefined;
};

const normalizedLine = (text: string | undefined) => text?.replace(/\s+/g, " ").trim();

/** The configuration an inventory entry and its guide mark are rendered from. */
export type ConnectorInventoryFacts = Pick<Connector, "id" | "title" | "description" | "readOnly" | "usageGuide">;

export function connectorInventoryLabel(id: string, label: string): string | undefined {
  return addsInformation(id, label) ? inventoryNote(label, 45) : undefined;
}

export function connectorAccount(connector: Connector): {
  account?: { product: string; label: string; address?: string };
} {
  if (connector.account === undefined) return {};
  const { product, label, address } = connector.account;
  return { account: { product, label, ...(address === undefined ? {} : { address }) } };
}

export function grantOnlyConnectors(
  connectors: readonly Connector[],
  unlisted?: ReadonlySet<string>,
): ReadonlySet<Connector> {
  const owners = new Set(
    connectors.flatMap((connector) =>
      connector.account === undefined || unlisted?.has(connector.id) ? [] : [grantOwnerOf(connector)],
    ),
  );
  return new Set(
    connectors.filter(
      (connector) =>
        connector.account === undefined &&
        connector.staticTools?.length === 0 &&
        owners.has(connector.id) &&
        grantOwnerOf(connector) === connector.id,
    ),
  );
}

/** A connector's bounded title for inventories, or undefined when it adds nothing to the id or cannot fit. */
export function connectorInventoryTitle(connector: ConnectorInventoryFacts): string | undefined {
  const title = normalizedLine(connector.title);
  return title && addsInformation(connector.id, title) ? inventoryNote(title, 45) : undefined;
}

/** Leading words that repeat the start of `lead`, as "Billing v4 API" repeats the title "Billing", are dropped when they close every parenthesis they open. */
function withoutRepeatedLead(text: string, lead: string): string {
  const leadWords = inventoryWords(lead);
  const tokens = text.split(" ");
  let matched = 0;
  let repeated = 0;
  for (const token of tokens) {
    const words = inventoryWords(token);
    if (words.length === 0 || !words.every((word, index) => leadWords[matched + index] === word)) break;
    matched += words.length;
    repeated++;
  }
  const stripped = tokens.slice(0, repeated).join(" ");
  const balanced = stripped.split("(").length === stripped.split(")").length;
  return repeated === 0 || !balanced
    ? text
    : tokens
        .slice(repeated)
        .join(" ")
        .replace(/^[\s,;:.\-–—]+/u, "");
}

/** A connector's bounded one-line purpose for inventories, or undefined when it only respells the id and title. */
export function connectorInventoryPurpose(connector: ConnectorInventoryFacts, maxBytes: number): string | undefined {
  const purpose = normalizedLine(connector.description)?.replace(/\.$/, "");
  if (!purpose) return undefined;
  const title = normalizedLine(connector.title);
  const unrepeated = withoutRepeatedLead(purpose, title || connector.id);
  return unrepeated && addsInformation(`${connector.id} ${title ?? ""}`, unrepeated)
    ? inventoryNote(unrepeated, maxBytes)
    : undefined;
}

/**
 * Facts about the endpoint this request reached, for a client composing its own
 * host-specific guidance. Built only from the admitted scope and configuration:
 * `connectors` is the caller's registry view, the roster `execute_code` and
 * `authorize_connector` already describe, and nothing here loads a catalog.
 * A connector the pool lists in `unlisted`, or that only holds the grant of a
 * listed product connector, carries `unlisted: true`, telling the client to keep
 * it off its model's roster; it stays callable.
 */
export function endpointExtension(
  connectors: readonly Connector[],
  native: boolean,
  executeCode: boolean,
  readOnly: boolean,
  executeReadCode: boolean,
  unlisted?: ReadonlySet<string>,
) {
  const grantOnly = grantOnlyConnectors(connectors, unlisted);
  return {
    surface: native ? "native" : "meta",
    executeCode,
    executeReadCode,
    readOnly,
    connectors: connectors.map((connector) => {
      const title = connectorInventoryTitle(connector);
      return {
        id: connector.id,
        ...(title ? { title } : {}),
        ...connectorAccount(connector),
        ...(connectorGuideRequired(connector) ? { readFirst: connectorSkillName(connector.id) } : {}),
        ...(unlisted?.has(connector.id) || grantOnly.has(connector) ? { unlisted: true } : {}),
      };
    }),
  };
}

/** True when at least one of `connectors` carries a usage guide. */
export function hasConnectorGuides(connectors: readonly Connector[]): boolean {
  return connectors.some((connector) => connectorGuide(connector) !== undefined);
}

/**
 * The built-in usage guide is byte-identical across deployments, so an agent
 * that has read it once in a task never needs an equivalent deployment-local
 * copy. Guide-free deployments still pay no fixed tool-description cost: the
 * conditional notes in meta-tools.ts remain absent.
 */
function usageSkill(): string {
  return USAGE_SKILL;
}

const INVESTIGATE_DESCRIPTION =
  "Plan an investigation that spans several services; resolve scope, identities, and capability limits before querying, then return the answer with its evidence.";

const INVESTIGATE_SKILL = `---
name: investigate
description: ${INVESTIGATE_DESCRIPTION}
---

# Investigate across services

## Plan the investigation

Start from the user's question and the evidence that would answer it. Select the account, environment, and time window from connector titles, purposes, and relevant guides before looking up records. Reuse verified ids within the task; never carry an id across connectors just because its name matches.

- Resolve the same subject in each service separately. A record in one service does not prove the matching state in another, and a missing record in one does not prove failure elsewhere.
- Confirm the scope a comparison needs (which records, which window, which population) before comparing. Return the requested comparison and any missing evidence; do not expand into an unrelated audit.
- Locate the exact record first, then follow only the records needed to explain the reported symptom. Use provider links or ids so the answer can be checked.

Establish capability limits early. A partial search is not proof that a tool is absent, and an unavailable catalog is not an empty dataset. Narrow discovery to the connector through your host's tool search or connecta.search, as available. Inspect its guide when relevant, and distinguish unsupported work from missing data or authorization. If the required evidence is unavailable, return what was verified and the specific gap instead of approximating a different question through repeated calls.

A host transport error that requires reconnecting this MCP server cannot be repaired by a downstream tool. Reconnect in the host; do not repeatedly call \`${META_ROUTES.authorize}\` through the failed connection.

Return the answer first, then the evidence and any unresolved gap. Include the account or environment, time window, and source ids or links needed to check it. Separate observed facts from inferences. Stop when the requested evidence is sufficient.
`;

const AVAILABLE_SKILLS = [
  {
    name: "usage",
    description: "Choose call and result routes; recover programs where available.",
    content: usageSkill,
  },
  {
    name: "investigate",
    description: INVESTIGATE_DESCRIPTION,
    content: () => INVESTIGATE_SKILL,
  },
] as const;

/**
 * Namespace for operator-authored per-connector guides. Built-in skill names
 * are bare identifiers and never contain ":", so `connector:<id>` cannot
 * collide with one — not even when a connector's id is literally "usage".
 * Canonical skill URIs and the prefixed compatibility alias reach connector
 * guides. A bare connector id reaches its guide too, unless it is a built-in
 * skill name: built-ins always win, so nothing shadows them.
 */
const CONNECTOR_SKILL_PREFIX = "connector:";

/** The skill name that fetches `connector`'s guide. */
export function connectorSkillName(connectorId: string): string {
  return `${CONNECTOR_SKILL_PREFIX}${connectorId}`;
}

/** The guide as authored, or undefined when the connector declares none (or a blank one). */
function authoredGuide(connector: ConnectorInventoryFacts): string | undefined {
  const guide = connector.usageGuide;
  const content = typeof guide === "string" ? guide : guide?.content;
  return !content || content.trim() === "" ? undefined : content;
}

const READ_ONLY_CONNECTION_NOTICE =
  "This connection can't perform writes; guide steps that change data will be refused. No write route exists for this connection.";

/** The connector's guide with its connection's read-only notice, or undefined when it has none. */
export function connectorGuide(connector: ConnectorInventoryFacts): string | undefined {
  const content = authoredGuide(connector);
  if (content === undefined) return undefined;
  return connector.readOnly === true ? `${READ_ONLY_CONNECTION_NOTICE}\n\n${content}` : content;
}

/** Discovery budget for one connector-guide summary, including an ellipsis. */
export const GUIDE_SUMMARY_LENGTH = 120;

/** A `---`/`***`/`___` rule, which also opens and closes YAML frontmatter. */
const RULE_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;

/** A fenced code block's delimiter. */
const FENCE_RE = /^\s*(?:```|~~~)/;

/** Markdown blocks that end a paragraph without a blank physical line. */
const HEADING_RE = /^\s*#{1,6}/;
const LIST_ITEM_RE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)/;
const SETEXT_UNDERLINE_RE = /^\s*=+\s*$/;
const TABLE_DELIMITER_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const OPENS_CLAUSE_RE = /^(?:The|A|An)\b/u;
const ARTICLE_RE = /^(?:the|a|an)\b/u;

/**
 * Markup that carries no summary text of its own: horizontal rules, HTML
 * comments, and table rows. Skipped so a guide that opens with one is
 * summarized by its first real line instead of by punctuation.
 */
const NOT_SUMMARY_RE = /^\s*(?:<!--|\|)|^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;

/** A standard Markdown table starts with a pipe-bearing row and delimiter. */
function startsTable(lines: string[], index: number): boolean {
  const header = lines[index] ?? "";
  const delimiter = lines[index + 1] ?? "";
  return header.includes("|") && TABLE_DELIMITER_RE.test(delimiter);
}

/** True when a sentence-looking period belongs to an abbreviation. */
function isAbbreviation(text: string, end: number): boolean {
  const token = text.slice(0, end).match(/\S+$/u)?.[0] ?? "";
  // These introduce an example or restatement even before a capitalized word.
  if (/^(?:e\.g|i\.e)\.$/iu.test(token)) return true;
  // An initial or title belongs to the proper name that follows it.
  if (/^[A-Z]\.$/u.test(token)) return true;
  if (/^(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St)\.$/iu.test(token)) return true;

  if (!/^(?:[A-Za-z]\.){2,}$/u.test(token) && !/^(?:vs|etc|approx|dept|fig|no)\.$/iu.test(token)) {
    return false;
  }

  // Initialisms can end a sentence or extend a name ("U.S. East region").
  // The mistakes are asymmetric: a false ending presents a fragment as a
  // complete thought, while a missed ending gets an honest ellipsis. Count
  // the period only with narrow evidence of a new clause: an article in one
  // of its first two words. This is grammar evidence, not a starter-word list.
  const following = text.slice(end).match(/^[)\]}'"”’]*\s+(\S+)(?:\s+(\S+))?/u);
  if (!following) return false;
  const [, nextWord, afterNext] = following;
  const startsClause =
    nextWord !== undefined &&
    /^\p{Lu}/u.test(nextWord) &&
    (OPENS_CLAUSE_RE.test(nextWord) || (afterNext !== undefined && ARTICLE_RE.test(afterNext)));
  return !startsClause;
}

/** Drop a leading YAML frontmatter block — metadata, not summary text. */
function withoutFrontmatter(lines: string[]): string[] {
  let start = 0;
  while (start < lines.length && (lines[start] ?? "").trim() === "") start++;
  const openingRule = lines[start];
  if (openingRule === undefined || !RULE_RE.test(openingRule)) return lines;
  const close = lines.findIndex((line, i) => i > start && RULE_RE.test(line));
  return close === -1 ? lines : lines.slice(close + 1);
}

/** Normalize authored and derived summaries under one construction contract. */
export function normalizeGuideSummary(summary: string): string | undefined {
  const normalized = summary.replace(/\s+/g, " ").trim();
  return normalized === "" ? undefined : normalized;
}

/**
 * Shorten a normalized summary at the strongest readable boundary available.
 * A complete sentence needs no ellipsis; clause and word cuts do, so discovery
 * never presents an unfinished fragment as the guide's complete thought.
 */
function boundedSummary(summary: string): string | undefined {
  const normalized = normalizeGuideSummary(summary);
  if (!normalized) return undefined;
  if (normalized.length <= GUIDE_SUMMARY_LENGTH) return normalized;

  const contentBudget = GUIDE_SUMMARY_LENGTH - 1;
  let sentenceEnd = 0;
  const sentenceBoundary = /[.!?…。！？](?:[)\]}'"”’]+)?(?=\s|$)/gu;
  for (const match of normalized.matchAll(sentenceBoundary)) {
    const end = (match.index ?? 0) + match[0].length;
    if (end > GUIDE_SUMMARY_LENGTH) break;
    const punctuationEnd = (match.index ?? 0) + 1;
    if (match[0].startsWith(".") && isAbbreviation(normalized, punctuationEnd)) {
      continue;
    }
    // Do not mistake another short fragment for a useful complete thought.
    if (end >= 24) sentenceEnd = end;
  }
  if (sentenceEnd > 0) return normalized.slice(0, sentenceEnd);

  const available = normalized.slice(0, contentBudget);
  let clauseEnd = 0;
  const clauseBoundary = /[,;:](?=\s)|\s[—–-](?=\s)/g;
  for (const match of available.matchAll(clauseBoundary)) {
    const end = match.index ?? 0;
    // Prefer a clause only when it retains most of the discovery budget.
    if (end >= 80) clauseEnd = end;
  }
  if (clauseEnd > 0) {
    return `${available.slice(0, clauseEnd).trimEnd()}…`;
  }

  const wordEnd = available.search(/\s+\S*$/);
  if (wordEnd > 0) {
    const prefix = available
      .slice(0, wordEnd)
      .trimEnd()
      .replace(/[,;:([{—–-]+$/u, "")
      .trimEnd();
    if (prefix !== "") return `${prefix}…`;
  }

  let hardEnd = contentBudget;
  const code = normalized.charCodeAt(hardEnd - 1);
  if (code >= 0xd800 && code <= 0xdbff) hardEnd--;
  return `${normalized.slice(0, hardEnd)}…`;
}

/**
 * One thought describing a guide for the cheap list view: the first meaningful
 * paragraph, joined across physical lines, with headings and the connector
 * description as fallbacks when the guide opens with markup alone.
 */
/** Where an undecorated guide summary came from. */
type GuideSummarySource = "configured" | "paragraph" | "heading" | "fallback";

function summarizeGuide(connector: Connector, guide: string): { summary: string; source: GuideSummarySource } {
  const lines = withoutFrontmatter(guide.split("\n"));
  let inFence = false;
  let inComment = false;
  let headingFallback: string | undefined;
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index] ?? "";
    if (inComment) {
      if (raw.includes("-->")) inComment = false;
      continue;
    }
    if (FENCE_RE.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (raw.trimStart().startsWith("<!--")) {
      if (!raw.includes("-->")) inComment = true;
      continue;
    }
    if (startsTable(lines, index)) {
      index++;
      while (index + 1 < lines.length && (lines[index + 1] ?? "").includes("|")) {
        index++;
      }
      continue;
    }
    if (raw.trim() === "" || NOT_SUMMARY_RE.test(raw)) continue;
    const heading = HEADING_RE.test(raw);
    const line = raw
      // `\s*` (not `\s+`) so a bare `#` strips to nothing and is skipped, and
      // an unspaced `#Heading` is still read as a heading.
      .replace(/^\s*#{1,6}\s*/, "")
      .replace(/^\s*[-*+]\s+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (line === "") continue;
    if (heading) {
      headingFallback ??= boundedSummary(line);
      continue;
    }

    const paragraph = [line];
    while (index + 1 < lines.length) {
      const next = lines[index + 1] ?? "";
      if (
        next.trim() === "" ||
        startsTable(lines, index + 1) ||
        FENCE_RE.test(next) ||
        HEADING_RE.test(next) ||
        LIST_ITEM_RE.test(next) ||
        SETEXT_UNDERLINE_RE.test(next) ||
        NOT_SUMMARY_RE.test(next)
      ) {
        break;
      }
      paragraph.push(next.trim());
      index++;
      if (paragraph.join(" ").length > GUIDE_SUMMARY_LENGTH) break;
    }
    return { summary: boundedSummary(paragraph.join(" ")) ?? line, source: "paragraph" };
  }
  if (headingFallback) return { summary: headingFallback, source: "heading" };
  const fallback = connector.description ?? `Usage guide for "${connector.id}".`;
  return { summary: boundedSummary(fallback) ?? `Usage guide for "${connector.id}".`, source: "fallback" };
}

/**
 * A guide's summary before read-only decoration, and where it came from: the
 * configured `usageGuide.summary`, the guide's first paragraph, or, when the
 * guide has no paragraph, its first heading or a generic fallback.
 */
export function undecoratedGuideSummary(
  connector: Connector,
): { summary: string; source: GuideSummarySource } | undefined {
  const guide = connectorGuide(connector);
  if (!guide) return undefined;
  const configured =
    typeof connector.usageGuide === "object"
      ? // Registry construction rejects over-budget configured summaries. Keep
        // normalization here so direct Connector callers see the same text.
        boundedSummary(connector.usageGuide.summary ?? "")
      : undefined;
  if (configured !== undefined) return { summary: configured, source: "configured" };
  const original = typeof connector.usageGuide === "string" ? connector.usageGuide : connector.usageGuide?.content;
  return summarizeGuide(connector, original ?? guide);
}

/** Bounded, decision-useful discovery summary for a connector guide. */
export function connectorGuideSummary(connector: Connector): string | undefined {
  const summary = undecoratedGuideSummary(connector)?.summary;
  if (summary === undefined) return undefined;
  return connector.readOnly === true ? boundedSummary(`Read-only. ${summary}`) : summary;
}

/** Whether correct use always depends on conventions outside the tool schema. */
export function connectorGuideRequired(connector: ConnectorInventoryFacts): boolean {
  return (
    connectorGuide(connector) !== undefined &&
    typeof connector.usageGuide === "object" &&
    connector.usageGuide.required === true
  );
}

const SHARED_GUIDE_RESERVE_BYTES = 4_096;

export type SharedGuides = ReadonlyMap<string, readonly Connector[]>;

export function sharedGuides(connectors: readonly Connector[]): SharedGuides {
  const groups = new Map<string, Connector[]>();
  for (const connector of connectors) {
    if (connector.account === undefined || authoredGuide(connector) === undefined) continue;
    const key = JSON.stringify([
      connector.account.product,
      connector.readOnly === true,
      connectorGuideRequired(connector),
      splitUsageGuide(connector.usageGuide!).common,
    ]);
    const group = groups.get(key);
    if (group) group.push(connector);
    else groups.set(key, [connector]);
  }
  return new Map(
    [...groups.values()]
      .filter((accounts) => accounts.length > 1)
      .map((accounts) => accounts.sort((a, b) => (a.id < b.id ? -1 : 1)))
      .filter((accounts) => utf8Length(sharedGuideText(accounts)) <= MAX_SKILL_BYTES - SHARED_GUIDE_RESERVE_BYTES)
      .flatMap((accounts) => accounts.map((connector) => [connector.id, accounts] as const)),
  );
}

export function guideHolder(connector: Connector, shared: SharedGuides): Connector {
  return shared.get(connector.id)?.[0] ?? connector;
}

function sharedGuideText(accounts: readonly Connector[]): string {
  const { common } = splitUsageGuide(accounts[0]!.usageGuide!);
  const sections = accounts.map((connector) =>
    [`### \`${connector.id}\`: ${connector.account!.label}`, ...splitUsageGuide(connector.usageGuide!).context].join(
      "\n\n",
    ),
  );
  return `${common.trimEnd()}\n\n## Accounts\n\nThis guide covers these connectors, one account each. What a section says holds for that account only.\n\n${sections.join("\n\n")}\n`;
}

function sharedGuideSummary(accounts: readonly Connector[]): string {
  const summaries = new Set(accounts.map(connectorGuideSummary));
  const first = accounts[0]!;
  if (summaries.size === 1) return connectorGuideSummary(first)!;
  const { summary } = summarizeGuide(first, splitUsageGuide(first.usageGuide!).common);
  return first.readOnly === true ? boundedSummary(`Read-only. ${summary}`)! : summary;
}

/**
 * ChatGPT's importer accepts at most five skills, so the first page is exactly its budget; Claude Code reads at
 * most 20 pages, so five per page already reaches its 100-skill cap.
 */
const SKILL_PAGE_SIZE = 5;
const MAX_SKILL_CATALOG_BYTES = 8 * 1024 * 1024;
const SUPPORTING_FILES_MAX_BYTES = 1_000;
const SOURCE_ROOT = "skill://connecta/skills/";
/** Connector ids and former guide names keep their meaning as bare names; a source skill takes its qualified name. */
const LEGACY_GUIDE_NAME = /^connector-[0-9a-f]{48}$/;
const encoder = new TextEncoder();
const PRIVATE = { resultType: "complete" as const, ttlMs: 0, cacheScope: "private" as const };

interface SkillRecord {
  entry: ConnectorSkill;
  aliases: string[];
  content?: string;
  connector?: Connector;
  accounts?: { connector: Connector; name: string; uri: string }[];
  files?: Map<string, string>;
  source?: { id: string; name: string; files: Map<string, SkillSourceFile> };
}

/** A source file's URI: each path segment percent-encoded under the skill's root. */
function sourceFileUri(sourceId: string, skill: string, path: string): string {
  return `${SOURCE_ROOT}${sourceId}/${skill}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

const skillRoot = (record: SkillRecord) => record.entry.uri.slice(0, -"SKILL.md".length);

/**
 * A manifest's files by decoded path relative to the skill root, `SKILL.md`
 * included. A path two manifest entries decode to selects neither.
 */
function manifestFiles(record: SkillRecord): Map<string, string> {
  const files = new Map<string, string>([["SKILL.md", record.entry.uri]]);
  if (record.entry.resources === "dynamic") return files;
  const root = skillRoot(record);
  const ambiguous = new Set<string>();
  for (const file of record.entry.resources) {
    if (file.uri === record.entry.uri || !file.uri.startsWith(root)) continue;
    let path: string;
    try {
      path = file.uri.slice(root.length).split("/").map(decodeURIComponent).join("/");
    } catch {
      continue;
    }
    if (files.has(path)) ambiguous.add(path);
    else files.set(path, file.uri);
  }
  for (const path of ambiguous) files.delete(path);
  return files;
}

const SOURCE_UNAVAILABLE = () => new ConnectorCallError("unavailable", "Skill source is unavailable.");

/** Checks a source's complete snapshot and maps it to records in skill-name order. */
function sourceRecords(source: BoundSkillSource, snapshot: SkillSourceSnapshot): SkillRecord[] {
  const skills = snapshot?.skills;
  if (!Array.isArray(skills) || skills.length > MAX_SKILLS) throw SOURCE_UNAVAILABLE();
  const seen = new Set<string>();
  return [...skills]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((skill) => {
      const frontmatter = skill.frontmatter;
      if (
        typeof skill.name !== "string" ||
        !validSkillName(skill.name) ||
        seen.has(skill.name) ||
        !frontmatter ||
        typeof frontmatter !== "object" ||
        Array.isArray(frontmatter) ||
        frontmatter.name !== skill.name ||
        typeof frontmatter.description !== "string" ||
        !frontmatter.description ||
        frontmatter.description.length > 1024 ||
        !Array.isArray(skill.files) ||
        skill.files.length === 0 ||
        skill.files.length > MAX_SKILL_FILES
      )
        throw SOURCE_UNAVAILABLE();
      seen.add(skill.name);
      const files = new Map<string, SkillSourceFile>();
      let bytes = 0;
      const ordered = [...skill.files].sort((a, b) =>
        a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      );
      for (const file of ordered) {
        if (
          typeof file.path !== "string" ||
          !validSkillFilePath(file.path) ||
          typeof file.digest !== "string" ||
          !/^sha256:[a-f0-9]{64}$/.test(file.digest) ||
          !Number.isSafeInteger(file.size) ||
          file.size < 0
        )
          throw SOURCE_UNAVAILABLE();
        const uri = sourceFileUri(source.id, skill.name, file.path);
        if (files.has(uri)) throw SOURCE_UNAVAILABLE();
        files.set(uri, file);
        bytes += file.size;
      }
      const uri = sourceFileUri(source.id, skill.name, "SKILL.md");
      if (!files.has(uri) || bytes > MAX_SKILL_BYTES) throw SOURCE_UNAVAILABLE();
      return {
        entry: {
          uri,
          frontmatter: structuredClone(frontmatter) as ConnectorSkill["frontmatter"],
          resources: [...files].map(([uri, file]) => ({ uri, digest: file.digest, size: file.size })),
        },
        aliases: [`${source.id}:${skill.name}`, skill.name],
        source: { id: source.id, name: skill.name, files },
      };
    });
}

function localRecord(name: string, uri: string, description: string, content: string, aliases: string[]): SkillRecord {
  return { entry: { uri, frontmatter: { name, description }, resources: "dynamic" }, content, aliases };
}

/** A local record's text after the frontmatter block Connecta wrote ahead of it. */
function localSkillBody(text: string): string {
  const close = text.indexOf("\n---\n", 3);
  return close === -1 ? text : text.slice(close + "\n---\n".length).replace(/^\n/, "");
}

/** Resolve guide names once from the admitted connector roster, including collisions. */
export function resolvedConnectorGuides(
  connectors: readonly Connector[],
): Promise<{ connector: Connector; name: string; legacy: string; reference: string }[]> {
  return runEdge(resolvedConnectorGuidesNative(connectors));
}
const resolvedConnectorGuidesNative = /* @__PURE__ */ registerAuth(
  resolvedConnectorGuides,
  function (connectors: readonly Connector[]) {
    return authFlow<{ connector: Connector; name: string; legacy: string; reference: string }[]>(function* () {
      const allocated = new Set(connectors.map((connector) => connector.id));
      return yield* upwardStep(
        Effect.forEach(
          connectors
            .filter((connector) => connectorGuide(connector) !== undefined)
            .sort(
              (a, b) =>
                Number(connectorGuideRequired(b)) - Number(connectorGuideRequired(a)) ||
                (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
            ),
          (connector) =>
            authFlow<{ connector: Connector; name: string; legacy: string; reference: string }>(function* () {
              const digest = validSkillName(connector.id)
                ? ""
                : bytesToHex(
                    new Uint8Array(
                      yield* upwardStep(
                        authInvoke<ArrayBuffer>(crypto.subtle, "digest", ["SHA-256", encoder.encode(connector.id)]),
                      ),
                    ),
                  );
              const legacy = `connector-${digest.slice(0, 48)}`;
              const slug =
                connector.id
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, "-")
                  .replace(/^-|-$/g, "")
                  .slice(0, 42)
                  .replace(/-$/g, "") || "connector";
              let name = connector.id;
              if (!validSkillName(name)) {
                const base = `${slug}-${digest.slice(0, 12)}`;
                name = base;
                let suffix = 1;
                while (allocated.has(name)) name = `${base}-${suffix++}`;
                allocated.add(name);
              }
              return {
                connector,
                name,
                legacy,
                reference: AVAILABLE_SKILLS.some((skill) => skill.name === name)
                  ? `skill://connecta/connectors/${name}`
                  : name,
              };
            }),
          { concurrency: 1 },
        ),
      );
    });
  },
);

function localRecords(connectors: readonly Connector[], readOnly = false): Promise<SkillRecord[]> {
  return runEdge(localRecordsNative(connectors, readOnly));
}
const localRecordsNative = /* @__PURE__ */ registerAuth(
  localRecords,
  function (connectors: readonly Connector[], readOnly = false) {
    return authFlow<SkillRecord[]>(function* () {
      const builtIns = AVAILABLE_SKILLS.map((skill) =>
        localRecord(skill.name, `skill://connecta/${skill.name}/SKILL.md`, skill.description, skill.content(), [
          skill.name,
          `skill://connecta/${skill.name}`,
        ]),
      );
      const identities = yield* upwardStep(
        authCall<{ connector: Connector; name: string; legacy: string; reference: string }[]>(resolvedConnectorGuides, [
          connectors,
        ]),
      );
      const shared = sharedGuides(connectors);
      const rootOf = (name: string) => `skill://connecta/connectors/${encodeURIComponent(name)}`;
      const identityOf = new Map(identities.map((identity) => [identity.connector.id, identity]));
      const guides = identities.flatMap(({ connector, name }) => {
        if (guideHolder(connector, shared) !== connector) return [];
        const accounts = shared.get(connector.id);
        const covered = (accounts ?? [connector]).map(({ id }) => identityOf.get(id)!);
        const description = accounts ? sharedGuideSummary(accounts) : connectorGuideSummary(connector)!;
        const authored = accounts ? sharedGuideText(accounts) : authoredGuide(connector)!;
        // One read-only notice: the endpoint's already covers its connections.
        const notice = readOnly
          ? READ_ONLY_GUIDE_NOTICE
          : connector.readOnly === true
            ? READ_ONLY_CONNECTION_NOTICE
            : undefined;
        const guide = notice === undefined ? authored : `${notice}\n\n${authored}`;
        const content = `---\n${JSON.stringify({ name, description }, null, 2)}\n---\n\n${guide}`;
        const aliases = covered.flatMap(({ connector, name, legacy }) => [
          connectorSkillName(connector.id),
          ...(connector.id.includes(":") ? [] : [connector.id]),
          ...(name !== connector.id
            ? [legacy, `skill://connecta/connectors/${legacy}`, `skill://connecta/connectors/${legacy}/SKILL.md`]
            : []),
          rootOf(connector.id),
          rootOf(name),
        ]);
        return [
          {
            ...localRecord(name, `${rootOf(name)}/SKILL.md`, description, content, aliases),
            connector,
            ...(accounts
              ? {
                  accounts: covered
                    .slice(1)
                    .map(({ connector, name }) => ({ connector, name, uri: `${rootOf(name)}/SKILL.md` })),
                }
              : {}),
          },
        ];
      });
      if (new Set(identities.map(({ name }) => name)).size !== identities.length)
        throw new ConnectorCallError("unavailable", "Connector skill slugs collide.");
      return [builtIns[0]!, ...guides, ...builtIns.slice(1)];
    });
  },
);

/** Canonical identities win; an alias shared by different guides is ambiguous. */
function localLookup(records: readonly SkillRecord[], key: string): SkillRecord | undefined {
  const canonical = new Map<string, SkillRecord>();
  for (const record of records) {
    const own = { uri: record.entry.uri, name: record.entry.frontmatter.name as string };
    for (const { uri, name } of [own, ...(record.accounts ?? [])]) {
      canonical.set(uri, record);
      canonical.set(uri.slice(0, -"/SKILL.md".length), record);
      if (!record.connector || !AVAILABLE_SKILLS.some((skill) => skill.name === name)) canonical.set(name, record);
    }
  }
  const aliases = new Map<string, SkillRecord | null>();
  for (const record of records) {
    for (const alias of record.aliases) {
      if (canonical.has(alias)) continue;
      aliases.set(alias, aliases.has(alias) && aliases.get(alias) !== record ? null : record);
    }
  }
  const result = canonical.get(key) ?? aliases.get(key);
  if (result === null) throw new ConnectorCallError("invalid_args", "Ambiguous skill alias; use its canonical URI.");
  return result;
}

/** Keep the downstream path tree, so relative supporting-file references still resolve. */
export function downstreamSkillUri(connectorId: string, uri: string): string {
  if (uri.length > 32_768) throw new ConnectorCallError("unavailable", "Downstream skill URI exceeds its bound.");
  const match = /^([A-Za-z][A-Za-z0-9+.-]*:(?:\/\/[^/?#]*)?)(\/[^?#]+)$/.exec(uri);
  if (
    !match ||
    match[2]!
      .split("/")
      .slice(1)
      .some((segment) => {
        try {
          const decoded = decodeURIComponent(segment);
          return (
            !decoded ||
            decoded === "." ||
            decoded === ".." ||
            decoded.includes("\\") ||
            decoded.includes("/") ||
            decoded.includes("\u0000")
          );
        } catch {
          return true;
        }
      })
  )
    throw new ConnectorCallError("unavailable", "Downstream skill URI is not a supported file URI.");
  const authority = match[1]!.split("://")[1];
  // A skill may root at the authority, e.g. skill://review/SKILL.md.
  // Repeating it as a path segment preserves the Agent Skills directory name.
  const mapped = `skill://downstream/${encodeURIComponent(connectorId)}/${encodeURIComponent(match[1]!)}${authority ? `/${encodeURIComponent(authority)}` : ""}${match[2]}`;
  if (mapped.length > 32_768) throw new ConnectorCallError("unavailable", "Downstream skill URI exceeds its bound.");
  return mapped;
}

function validateEntry(entry: ConnectorSkill): void {
  if (
    !entry ||
    typeof entry.uri !== "string" ||
    entry.uri.length > 32_768 ||
    typeof entry.frontmatter !== "object" ||
    !entry.frontmatter ||
    Array.isArray(entry.frontmatter) ||
    typeof entry.frontmatter.name !== "string" ||
    !validSkillName(entry.frontmatter.name) ||
    typeof entry.frontmatter.description !== "string" ||
    !entry.frontmatter.description ||
    entry.frontmatter.description.length > 1024 ||
    (entry.resources !== "dynamic" && !Array.isArray(entry.resources))
  ) {
    throw new ConnectorCallError("unavailable", "Downstream skill entry is invalid.");
  }
  const root = entry.uri.slice(0, entry.uri.lastIndexOf("/") + 1);
  if (!entry.uri.endsWith("/SKILL.md") || decodeURIComponent(root.split("/").at(-2) ?? "") !== entry.frontmatter.name) {
    throw new ConnectorCallError("unavailable", "Downstream skill root does not match its name.");
  }
  if (entry.resources === "dynamic") return;
  if (!entry.resources.length || entry.resources.length > MAX_SKILL_FILES)
    throw new ConnectorCallError("unavailable", "Downstream skill manifest exceeds the file bound.");
  let bytes = 0;
  const files = new Set<string>();
  for (const file of entry.resources) {
    if (
      !file ||
      typeof file.uri !== "string" ||
      !file.uri.startsWith(root) ||
      files.has(file.uri) ||
      typeof file.digest !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(file.digest) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0
    ) {
      throw new ConnectorCallError("unavailable", "Downstream skill manifest is invalid.");
    }
    bytes += file.size;
    files.add(file.uri);
  }
  if (!files.has(entry.uri) || bytes > MAX_SKILL_BYTES)
    throw new ConnectorCallError("unavailable", "Downstream skill manifest is incomplete or oversized.");
}

function withManifest(record: SkillRecord): Promise<SkillRecord> {
  return runEdge(withManifestNative(record));
}
const withManifestNative = /* @__PURE__ */ registerAuth(withManifest, function (record: SkillRecord) {
  return authFlow<SkillRecord>(function* () {
    const bytes = encoder.encode(record.content!);
    if (bytes.length > MAX_SKILL_BYTES)
      throw new ConnectorCallError("unavailable", "Local skill exceeds the byte bound.");
    const digest = bytesToHex(
      new Uint8Array(yield* upwardStep(authInvoke<ArrayBuffer>(crypto.subtle, "digest", ["SHA-256", bytes]))),
    );
    return {
      ...record,
      entry: {
        ...record.entry,
        resources: [{ uri: record.entry.uri, digest: `sha256:${digest}`, size: bytes.length }],
      },
    };
  });
});

export interface SkillsRegistryOptions {
  readOnly?: boolean | undefined;
  onRead?: ((connector: Connector, source: "local" | "downstream") => void) | undefined;
  /** A text reader disclosed content or names from this skill source. */
  onSourceRead?: ((sourceId: string) => void) | undefined;
  requestScope?: object | undefined;
  requestSignal?: AbortSignal | undefined;
  probeTimeoutMs?: number | undefined;
  defer?: DeferredWork | undefined;
}

/**
 * One caller-view registry for native methods, the meta-tool and the guest API.
 * No content reaches storage or operator sinks. Downstream skills use uncached
 * list/read operations on the caller's request-scoped credential partition.
 * Only a complete snapshot lives in this request; a failed build is discarded.
 */
export class SkillsRegistry {
  private readonly scope: object;
  private readonly cacheHints: typeof PRIVATE;
  private readonly local: Effect.Effect<SkillRecord[], unknown>;
  private snapshot: Effect.Effect<SkillRecord[], unknown> | undefined;
  private readonly sourceLoads = new Map<string, Effect.Effect<SkillRecord[], unknown>>();

  constructor(
    private readonly registry: RegistryView,
    private readonly baseUrl: string,
    private readonly options: SkillsRegistryOptions = {},
  ) {
    void SkillsRegistry.nativePrograms;
    this.scope = options.requestScope ?? {};
    this.cacheHints = {
      ...PRIVATE,
      ttlMs: Math.min(
        registry.listConnectors().some((connector) => connector.downstreamSkills !== undefined) ? 0 : 300_000,
        ...registry.listSkillSources().map((source) => source.cacheTtlMs ?? Infinity),
      ),
    };
    this.local = authCall<SkillRecord[]>(localRecords, [registry.listConnectors(), options.readOnly === true]);
  }

  private deadline<A>(operation: (signal: AbortSignal) => Effect.Effect<A, unknown>): Effect.Effect<A, unknown> {
    return withDeadlineEffect(operation, {
      timeoutMs: this.options.probeTimeoutMs ?? 20_000,
      ...(this.options.requestSignal ? { signal: this.options.requestSignal } : {}),
      timeoutError: SOURCE_UNAVAILABLE(),
    }).pipe(Effect.mapError(SOURCE_UNAVAILABLE));
  }

  /** A visible source's records, loaded once per registry; a failed load is discarded. */
  private sourceLoad(source: BoundSkillSource): Effect.Effect<SkillRecord[], unknown> {
    return Effect.gen({ self: this }, function* () {
      const cached = this.sourceLoads.get(source.id);
      if (cached) return yield* cached;
      const secrets = sentSecretsForRequest(this.scope);
      const timeoutMs = this.options.probeTimeoutMs ?? 20_000;
      const load: Effect.Effect<SkillRecord[], unknown> = yield* Effect.cached(
        this.deadline<SkillSourceSnapshot>((signal) =>
          readSkillSource(source, {
            signal,
            deadlineAt: Date.now() + timeoutMs,
            secret: (value) => secrets.secret(value),
          }),
        ).pipe(
          Effect.flatMap((snapshot) =>
            Effect.try({ try: () => sourceRecords(source, snapshot), catch: SOURCE_UNAVAILABLE }),
          ),
          Effect.onError(() =>
            Effect.sync(() => {
              this.sourceLoads.delete(source.id);
            }),
          ),
        ),
      );
      this.sourceLoads.set(source.id, load);
      return yield* load;
    });
  }

  private sourceById(key: string): BoundSkillSource | undefined {
    const id = key.slice(0, key.search(/[:/]|$/));
    return this.registry.listSkillSources().find((source) => source.id === id);
  }

  /**
   * A source skill by URI, root, `<source>:<skill>` or a bare name exactly one
   * visible source serves. A source outside the view is never loaded.
   */
  private sourceLookup(key: string): Effect.Effect<SkillRecord | undefined, unknown> {
    return Effect.gen({ self: this }, function* () {
      if (key.startsWith(SOURCE_ROOT)) {
        const source = this.sourceById(key.slice(SOURCE_ROOT.length));
        if (!source) return undefined;
        return (yield* this.sourceLoad(source)).find(
          (record) => record.entry.uri === key || skillRoot(record).slice(0, -1) === key,
        );
      }
      if (key.includes(":")) {
        const source = this.sourceById(key);
        if (!source) return undefined;
        return (yield* this.sourceLoad(source)).find((record) => record.aliases[0] === key);
      }
      if (!validSkillName(key) || this.registry.getConnector(key) || LEGACY_GUIDE_NAME.test(key)) return undefined;
      const matches: SkillRecord[] = [];
      for (const source of this.registry.listSkillSources())
        matches.push(...(yield* this.sourceLoad(source)).filter((record) => record.source!.name === key));
      if (matches.length > 1) {
        for (const record of matches) this.options.onSourceRead?.(record.source!.id);
        return yield* Effect.fail(
          new SkillRequestError(
            "invalid_args",
            `Ambiguous skill name "${key}"; use one of ${matches.map((record) => record.aliases[0]).join(", ")}.`,
          ),
        );
      }
      return matches[0];
    });
  }

  /** One source file's bytes, checked against the size and digest its manifest lists. */
  private sourceFile(source: BoundSkillSource, file: SkillSourceFile): Effect.Effect<Uint8Array, unknown> {
    const secrets = sentSecretsForRequest(this.scope);
    const timeoutMs = this.options.probeTimeoutMs ?? 20_000;
    return this.deadline((signal) =>
      readSkillFile(source, file, {
        signal,
        deadlineAt: Date.now() + timeoutMs,
        secret: (value) => secrets.secret(value),
      }),
    ).pipe(
      Effect.flatMap((bytes) =>
        authFlow<Uint8Array>(function* () {
          if (!(bytes instanceof Uint8Array) || bytes.length !== file.size) throw SOURCE_UNAVAILABLE();
          const digest = bytesToHex(
            new Uint8Array(yield* upwardStep(authInvoke<ArrayBuffer>(crypto.subtle, "digest", ["SHA-256", bytes]))),
          );
          if (`sha256:${digest}` !== file.digest) throw SOURCE_UNAVAILABLE();
          return bytes;
        }),
      ),
    );
  }

  private operation<T>(connector: Connector, read: (ctx: ConnectorContext) => Promise<T>): Promise<T> {
    return runEdge(authOwnMethod<T>(SkillsRegistry.prototype, this, "operation", [connector, read]));
  }

  private records(): Promise<SkillRecord[]> {
    return runEdge(authOwnMethod<SkillRecord[]>(SkillsRegistry.prototype, this, "records", []));
  }

  /** Later catalog/read operations can add credentials to this request. */
  private assertSafe(records: readonly SkillRecord[]): void {
    const secrets = sentSecretsForRequest(this.scope);
    for (const record of records) {
      const uris = [record.entry.uri, ...(record.files?.values() ?? [])];
      if (record.entry.resources !== "dynamic") {
        for (const file of record.entry.resources) {
          uris.push(file.uri);
          if (secrets.contains(file.digest))
            throw new ConnectorCallError("unavailable", "Skill digest contains sent credentials.");
        }
      }
      if (
        record.aliases.some((alias) => secrets.contains(alias)) ||
        uris.some((uri) => secrets.containsUrl(uri) || secrets.contains(uri))
      ) {
        throw new ConnectorCallError("unavailable", "Skill URI contains sent credentials.");
      }
    }
  }

  private build(): Promise<SkillRecord[]> {
    return runEdge(authOwnMethod<SkillRecord[]>(SkillsRegistry.prototype, this, "build", []));
  }

  private lookup(uri: string): Promise<SkillRecord> {
    return runEdge(authOwnMethod<SkillRecord>(SkillsRegistry.prototype, this, "lookup", [uri]));
  }

  private hintsFor(records: readonly SkillRecord[]): typeof PRIVATE {
    return records.some((record) => record.accounts) ? PRIVATE : this.cacheHints;
  }

  private bindGuide(record: SkillRecord): void {
    if (!record.connector) return;
    this.options.onRead?.(record.connector, "local");
    for (const { connector } of record.accounts ?? []) this.options.onRead?.(connector, "local");
  }

  private missing(name: string): ConnectorCallError {
    const guides = this.registry.listConnectors().filter((connector) => connectorGuide(connector) !== undefined);
    // The recovery message exposes these guide names even though no skill was
    // read. Keep their visibility bindings if a guest catches and returns it.
    for (const connector of guides) this.options.onRead?.(connector, "local");
    const available = ["usage", ...guides.map((connector) => connectorSkillName(connector.id)), "investigate"].join(
      ", ",
    );
    // Caller-authored URI/error text never enters operator records. Preserve
    // legacy guidance without allowing a missing name to probe a hidden view.
    const id = name.startsWith(CONNECTOR_SKILL_PREFIX) ? name.slice(CONNECTOR_SKILL_PREFIX.length) : name;
    const connector = this.registry.getConnector(id);
    if (connector) this.options.onRead?.(connector, "local");
    // Skill names resolve a bare id with a guide before reaching here; a
    // resource URI read does not.
    const message = connector
      ? connectorGuide(connector) === undefined
        ? `Connector "${boundedEchoText(id)}" has no usage guide.`
        : `Connector "${boundedEchoText(id)}" has its guide at "${boundedEchoText(connectorSkillName(id))}".`
      : name.startsWith(CONNECTOR_SKILL_PREFIX)
        ? `Unknown connector "${boundedEchoText(id)}".`
        : `Unknown skill "${boundedEchoText(name)}".`;
    return new SkillLookupError(
      "not_found",
      `${message} Built-in skills and connector guides: ${available}. Use skills({}) for the available skill list.`,
    );
  }

  list(cursor?: string) {
    return runEdge(
      authOwnMethod<{
        nextCursor?: string;
        skills: ConnectorSkill[];
        resultType: "complete";
        ttlMs: number;
        cacheScope: "private";
      }>(SkillsRegistry.prototype, this, "list", [cursor]),
    );
  }

  get(uri: string) {
    return runEdge(
      authOwnMethod<{ skill: ConnectorSkill; resultType: "complete"; ttlMs: number; cacheScope: "private" }>(
        SkillsRegistry.prototype,
        this,
        "get",
        [uri],
      ),
    );
  }

  resources(cursor?: string) {
    return runEdge(
      authOwnMethod<{
        nextCursor?: string;
        resources: { size?: number; description?: string; mimeType?: string; uri: string; name: string }[];
        resultType: "complete";
        ttlMs: number;
        cacheScope: "private";
      }>(SkillsRegistry.prototype, this, "resources", [cursor]),
    );
  }

  read(uri: string) {
    return runEdge(
      authOwnMethod<{
        contents: ConnectorSkillResourceContents[];
        resultType: "complete";
        ttlMs: number;
        cacheScope: "private";
      }>(SkillsRegistry.prototype, this, "read", [uri]),
    );
  }

  /** A skill's instructions without frontmatter, or with `file`, one manifest file's text by relative path. */
  text(name: string, file?: string): Promise<string> {
    return runEdge(authOwnMethod<string>(SkillsRegistry.prototype, this, "text", [name, file]));
  }

  summaries() {
    return runEdge(
      authOwnMethod<{ name: string; uri: string; description: string }[]>(
        SkillsRegistry.prototype,
        this,
        "summaries",
        [],
      ),
    );
  }
  private static readonly nativePrograms = /* @__PURE__ */ (() => {
    registerAuthMethod(
      SkillsRegistry.prototype,
      "summaries",
      function () {
        const self = this as SkillsRegistry;
        return duringViewEffect(
          { requestScope: (this as SkillsRegistry).scope, signal: (this as SkillsRegistry).options.requestSignal },
          () =>
            authFlow<{ name: string; uri: string; description: string }[]>(function* () {
              return (yield* upwardStep(authInvoke<SkillRecord[]>(self, "records", []))).map((record) => ({
                name: record.aliases[0] ?? record.entry.uri,
                uri: record.entry.uri,
                description: record.files
                  ? labeledDownstreamDescription(record.connector!.id, String(record.entry.frontmatter.description))
                  : String(record.entry.frontmatter.description),
              }));
            }),
        ).pipe(Effect.provideService(RequestScope, requestOwner((this as SkillsRegistry).scope)));
      },
      SkillsRegistry.prototype.summaries,
    );
    registerAuthMethod(
      SkillsRegistry.prototype,
      "text",
      function (name: string, file?: string) {
        const self = this as SkillsRegistry;
        return duringViewEffect(
          { requestScope: (this as SkillsRegistry).scope, signal: (this as SkillsRegistry).options.requestSignal },
          () =>
            authFlow<string>(function* () {
              const record = yield* upwardStep(authInvoke<SkillRecord>(self, "lookup", [name]));
              if (record.source) self.options.onSourceRead?.(record.source.id);
              const shown = record.accounts ? name : (record.aliases[0] ?? record.entry.uri);
              const files = manifestFiles(record);
              if (file !== undefined) {
                const uri = file === "SKILL.md" || validSkillFilePath(file) ? files.get(file) : undefined;
                if (uri === undefined)
                  throw new SkillLookupError(
                    "not_found",
                    `Skill "${boundedEchoText(shown)}" has no file "${boundedEchoText(file)}". Fetch the skill by name to see its files.`,
                  );
                const content = (yield* upwardStep(
                  authInvoke<{ contents: ConnectorSkillResourceContents[] }>(self, "read", [uri]),
                )).contents[0]!;
                const origin = record.files ? `${downstreamOrigin(record.connector!.id)}\n\n` : "";
                if (typeof content.text === "string") return origin + content.text;
                try {
                  return (
                    origin +
                    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
                      Uint8Array.from(atob(content.blob!), (char) => char.charCodeAt(0)),
                    )
                  );
                } catch {
                  throw new SkillRequestError(
                    "unsupported_capability",
                    `Skill file "${boundedEchoText(file)}" is binary, not UTF-8 text. A host reads it with native resources/read at ${uri}.`,
                    { retryable: false },
                  );
                }
              }
              const listed = [...files.keys()].filter((path) => path !== "SKILL.md");
              const note =
                listed.length === 0
                  ? ""
                  : `\n\nSupporting paths (pass a UTF-8 path as file, or ask the host to read the file URI from the skill manifest): ${connectorList(listed, SUPPORTING_FILES_MAX_BYTES)}. The full manifest is available through skills/get.`;
              const content = (yield* upwardStep(
                authInvoke<{
                  contents: ConnectorSkillResourceContents[];
                  resultType: "complete";
                  ttlMs: number;
                  cacheScope: "private";
                }>(self, "read", [record.entry.uri]),
              )).contents[0]!;
              if (record.source) {
                if (typeof content.text !== "string") throw SOURCE_UNAVAILABLE();
                return (splitFrontmatter(content.text)?.body ?? content.text) + note;
              }
              // Connecta prepends frontmatter to local guides for native SKILL.md; a
              // tool reader wants only the body. Downstream files keep their bytes.
              if (!record.files && typeof content.text === "string") return localSkillBody(content.text);
              const origin = record.files ? `${downstreamOrigin(record.connector!.id)}\n\n` : "";
              if (typeof content.text === "string") return origin + content.text + note;
              try {
                return (
                  origin +
                  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
                    Uint8Array.from(atob(content.blob!), (char) => char.charCodeAt(0)),
                  ) +
                  note
                );
              } catch {
                throw new ConnectorCallError("unavailable", "Skill instructions are not UTF-8 text.");
              }
            }),
        ).pipe(Effect.provideService(RequestScope, requestOwner((this as SkillsRegistry).scope)));
      },
      SkillsRegistry.prototype.text,
    );
    registerAuthMethod(
      SkillsRegistry.prototype,
      "read",
      function (uri: string) {
        const self = this as SkillsRegistry;
        return duringViewEffect(
          { requestScope: (this as SkillsRegistry).scope, signal: (this as SkillsRegistry).options.requestSignal },
          () =>
            authFlow<{
              contents: ConnectorSkillResourceContents[];
              resultType: "complete";
              ttlMs: number;
              cacheScope: "private";
            }>(function* () {
              const local = localLookup(yield* upwardStep(self.local), uri);
              if (local) {
                self.bindGuide(local);
                const record = yield* upwardStep(authCall<SkillRecord>(withManifest, [local]));
                self.assertSafe([record]);
                // A connector guide is operator-authored payload, like a downstream file; built-in guides are Connecta's own.
                const text = record.connector
                  ? sentSecretsForRequest(self.scope).redact(record.content!)
                  : record.content!;
                return {
                  ...self.hintsFor([record]),
                  contents: [{ uri: record.entry.uri, mimeType: "text/markdown", text }],
                };
              }
              if (uri.startsWith(SOURCE_ROOT)) {
                const source = self.sourceById(uri.slice(SOURCE_ROOT.length));
                const owner = source
                  ? (yield* upwardStep(self.sourceLoad(source))).find((record) => record.source!.files.has(uri))
                  : undefined;
                if (!owner) throw self.missing(uri);
                const bytes = yield* upwardStep(self.sourceFile(source!, owner.source!.files.get(uri)!));
                let text: string | undefined;
                try {
                  text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
                } catch {
                  text = undefined;
                }
                const content: ConnectorSkillResourceContents =
                  text === undefined
                    ? { uri, blob: encodeBase64(bytes) }
                    : { uri, ...(uri.endsWith(".md") ? { mimeType: "text/markdown" } : {}), text };
                return { ...self.cacheHints, contents: [sentSecretsForRequest(self.scope).redact(content)] };
              }
              if (!uri.startsWith("skill://downstream/")) throw self.missing(uri);
              const record = (yield* upwardStep(authInvoke<SkillRecord[]>(self, "records", []))).find((record) =>
                record.files?.has(uri),
              );
              if (!record?.connector || !record.files || !self.registry.canReadConnectorSkills(record.connector.id))
                throw self.missing(uri);
              const originalUri = record.files.get(uri)!;
              const contents = yield* upwardStep(
                authInvoke<ConnectorSkillResourceContents[]>(self, "operation", [
                  record.connector,
                  authMethod((ctx: ConnectorContext) =>
                    authInvoke<ConnectorSkillResourceContents[]>(record.connector!.downstreamSkills!, "read", [
                      originalUri,
                      ctx,
                    ]),
                  ),
                ]),
              );
              // Structural fields and preserved digests cannot be repaired by the
              // output boundary after this read has sent another credential.
              yield* upwardStep(authInvoke<SkillRecord[]>(self, "records", []));
              if (!Array.isArray(contents) || contents.length !== 1 || contents[0]?.uri !== originalUri)
                throw new ConnectorCallError("unavailable", "Downstream skill read returned unexpected files.");
              const content = contents[0];
              if (!content || (typeof content.text === "string") === (typeof content.blob === "string"))
                throw new ConnectorCallError("unavailable", "Downstream skill read did not return one file.");
              let bytes: number;
              try {
                bytes =
                  typeof content.text === "string" ? encoder.encode(content.text).length : atob(content.blob!).length;
              } catch {
                throw new ConnectorCallError("unavailable", "Downstream skill file is not valid base64.");
              }
              if (bytes > MAX_SKILL_BYTES)
                throw new ConnectorCallError("unavailable", "Downstream skill file exceeds the byte bound.");
              self.options.onRead?.(record.connector, "downstream");
              // Downstream file contents take the request's full payload rules before any reader sees them.
              const clean = sentSecretsForRequest(self.scope).redact(content);
              return { ...self.cacheHints, contents: [{ ...clean, uri } as ConnectorSkillResourceContents] };
            }),
        ).pipe(Effect.provideService(RequestScope, requestOwner((this as SkillsRegistry).scope)));
      },
      SkillsRegistry.prototype.read,
    );
    registerAuthMethod(
      SkillsRegistry.prototype,
      "resources",
      function (cursor?: string) {
        const self = this as SkillsRegistry;
        return duringViewEffect(
          { requestScope: (this as SkillsRegistry).scope, signal: (this as SkillsRegistry).options.requestSignal },
          () =>
            authFlow<{
              nextCursor?: string;
              resources: { size?: number; description?: string; mimeType?: string; uri: string; name: string }[];
              resultType: "complete";
              ttlMs: number;
              cacheScope: "private";
            }>(function* () {
              const page = yield* upwardStep(
                authInvoke<{
                  nextCursor?: string;
                  skills: ConnectorSkill[];
                  resultType: "complete";
                  ttlMs: number;
                  cacheScope: "private";
                }>(self, "list", [cursor]),
              );
              return {
                ...self.cacheHints,
                ttlMs: page.ttlMs,
                resources: page.skills.flatMap((skill) =>
                  (skill.resources === "dynamic" ? [{ uri: skill.uri }] : skill.resources).map((file) => ({
                    uri: file.uri,
                    name:
                      file.uri === skill.uri
                        ? String(skill.frontmatter.name)
                        : file.uri.slice(file.uri.lastIndexOf("/") + 1),
                    ...(file.uri === skill.uri
                      ? { description: String(skill.frontmatter.description), mimeType: "text/markdown" }
                      : {}),
                    ...("size" in file ? { size: file.size } : {}),
                  })),
                ),
                ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
              };
            }),
        ).pipe(Effect.provideService(RequestScope, requestOwner((this as SkillsRegistry).scope)));
      },
      SkillsRegistry.prototype.resources,
    );
    registerAuthMethod(
      SkillsRegistry.prototype,
      "get",
      function (uri: string) {
        const self = this as SkillsRegistry;
        return duringViewEffect(
          { requestScope: (this as SkillsRegistry).scope, signal: (this as SkillsRegistry).options.requestSignal },
          () =>
            authFlow<{ skill: ConnectorSkill; resultType: "complete"; ttlMs: number; cacheScope: "private" }>(
              function* () {
                const record = yield* upwardStep(authInvoke<SkillRecord>(self, "lookup", [uri]));
                return { ...self.hintsFor([record]), skill: record.entry };
              },
            ),
        ).pipe(Effect.provideService(RequestScope, requestOwner((this as SkillsRegistry).scope)));
      },
      SkillsRegistry.prototype.get,
    );
    registerAuthMethod(
      SkillsRegistry.prototype,
      "list",
      function (cursor?: string) {
        const self = this as SkillsRegistry;
        return duringViewEffect(
          { requestScope: (this as SkillsRegistry).scope, signal: (this as SkillsRegistry).options.requestSignal },
          () =>
            authFlow<{
              nextCursor?: string;
              skills: ConnectorSkill[];
              resultType: "complete";
              ttlMs: number;
              cacheScope: "private";
            }>(function* () {
              const records = yield* upwardStep(authInvoke<SkillRecord[]>(self, "records", []));
              const offset =
                cursor === undefined ? 0 : /^skills:[1-9][0-9]*$/.test(cursor) ? Number(cursor.slice(7)) : NaN;
              if (!Number.isSafeInteger(offset) || offset % SKILL_PAGE_SIZE !== 0 || offset >= records.length)
                throw new ConnectorCallError("invalid_args", "Invalid skills cursor.");
              const page = records.slice(offset, offset + SKILL_PAGE_SIZE);
              return {
                ...self.hintsFor(page),
                skills: page.map((record) => record.entry),
                ...(offset + SKILL_PAGE_SIZE < records.length
                  ? { nextCursor: `skills:${offset + SKILL_PAGE_SIZE}` }
                  : {}),
              };
            }),
        ).pipe(Effect.provideService(RequestScope, requestOwner((this as SkillsRegistry).scope)));
      },
      SkillsRegistry.prototype.list,
    );
    registerAuthMethod(
      SkillsRegistry.prototype,
      "lookup",
      function (uri: string) {
        const self = this as SkillsRegistry;
        return duringViewEffect(
          { requestScope: (this as SkillsRegistry).scope, signal: (this as SkillsRegistry).options.requestSignal },
          () =>
            authFlow<SkillRecord>(function* () {
              const records = yield* upwardStep(self.local);
              const local = localLookup(records, uri);
              if (local) {
                self.bindGuide(local);
                const record = yield* upwardStep(authCall<SkillRecord>(withManifest, [local]));
                self.assertSafe([record]);
                return record;
              }
              // A non-skill URI never starts a downstream resource request or listing.
              if (!uri.startsWith("skill://downstream/")) {
                const sourced = yield* upwardStep(self.sourceLookup(uri));
                if (!sourced) throw self.missing(uri);
                self.assertSafe([sourced]);
                return sourced;
              }
              const record = (yield* upwardStep(authInvoke<SkillRecord[]>(self, "records", []))).find(
                (record) => record.entry.uri === uri,
              );
              if (!record) throw self.missing(uri);
              return record;
            }),
        ).pipe(Effect.provideService(RequestScope, requestOwner((this as SkillsRegistry).scope)));
      },
      SkillsRegistry.prototype.lookup,
    );
    registerAuthMethod(
      SkillsRegistry.prototype,
      "build",
      function () {
        const self = this as SkillsRegistry;
        return duringViewEffect(
          { requestScope: (this as SkillsRegistry).scope, signal: (this as SkillsRegistry).options.requestSignal },
          () =>
            authFlow<SkillRecord[]>(function* () {
              const records = yield* upwardStep(
                Effect.forEach(
                  yield* upwardStep(self.local),
                  (record) => authCall<SkillRecord>(withManifest, [record]),
                  {
                    concurrency: "unbounded",
                  },
                ),
              );
              for (const source of self.registry.listSkillSources())
                records.push(...(yield* upwardStep(self.sourceLoad(source))));
              if (records.length > MAX_SKILLS)
                throw new ConnectorCallError("unavailable", "Skills listing exceeds its byte or entry bound.");
              let catalogBytes = utf8Length(JSON.stringify(records.map((record) => record.entry)));
              // Bounded sequential connector reads avoid unbounded fan-out and finish
              // cleanup before a later connector's failure can end the whole listing.
              for (const connector of self.registry.listConnectors()) {
                if (!connector.downstreamSkills || !self.registry.canReadConnectorSkills(connector.id)) continue;
                const entries = yield* upwardStep(
                  authInvoke<ConnectorSkill[]>(self, "operation", [
                    connector,
                    authMethod((ctx: ConnectorContext) =>
                      authInvoke<ConnectorSkill[]>(connector.downstreamSkills!, "list", [ctx]),
                    ),
                  ]),
                );
                if (!Array.isArray(entries) || records.length + entries.length > MAX_SKILLS)
                  throw new ConnectorCallError("unavailable", "Downstream skills listing exceeds its bound.");
                for (const original of entries) {
                  if (catalogBytes + utf8Length(JSON.stringify(original)) + 1 > MAX_SKILL_CATALOG_BYTES)
                    throw new ConnectorCallError("unavailable", "Skills listing exceeds its byte bound.");
                  const entry = structuredClone(original);
                  validateEntry(entry);
                  const files = new Map<string, string>();
                  const uri = downstreamSkillUri(connector.id, entry.uri);
                  const secrets = sentSecretsForRequest(self.scope);
                  if (secrets.containsUrl(entry.uri))
                    throw new ConnectorCallError("unavailable", "Downstream skill URI contains sent credentials.");
                  files.set(uri, entry.uri);
                  const resources: ConnectorSkill["resources"] =
                    entry.resources === "dynamic"
                      ? "dynamic"
                      : entry.resources.map((file) => {
                          const uri = downstreamSkillUri(connector.id, file.uri);
                          if (secrets.containsUrl(file.uri))
                            throw new ConnectorCallError(
                              "unavailable",
                              "Downstream skill URI contains sent credentials.",
                            );
                          files.set(uri, file.uri);
                          return { ...file, uri };
                        });
                  if (records.some((record) => record.entry.uri === uri))
                    throw new ConnectorCallError(
                      "unavailable",
                      "Downstream skills listing contains duplicate entries.",
                    );
                  const mapped: ConnectorSkill = { ...entry, uri, resources };
                  catalogBytes += utf8Length(JSON.stringify(mapped)) + 1;
                  if (catalogBytes > MAX_SKILL_CATALOG_BYTES)
                    throw new ConnectorCallError("unavailable", "Skills listing exceeds its byte bound.");
                  records.push({ entry: mapped, aliases: [], connector, files });
                }
              }
              if (
                records.length > MAX_SKILLS ||
                utf8Length(JSON.stringify(records.map((record) => record.entry))) > MAX_SKILL_CATALOG_BYTES
              ) {
                throw new ConnectorCallError("unavailable", "Skills listing exceeds its byte or entry bound.");
              }
              // Keep the old investigation guide behind every connector and downstream
              // guide, where it cannot consume one of the first five import slots.
              const investigate = records.findIndex((record) => record.aliases.includes("investigate"));
              if (investigate >= 0) records.push(records.splice(investigate, 1)[0]!);
              self.assertSafe(records);
              return records;
            }),
        ).pipe(Effect.provideService(RequestScope, requestOwner((this as SkillsRegistry).scope)));
      },
      SkillsRegistry.prototype.build,
    );
    registerAuthMethod(
      SkillsRegistry.prototype,
      "records",
      function () {
        const instance = this as SkillsRegistry;
        return duringViewEffect(
          { requestScope: (this as SkillsRegistry).scope, signal: (this as SkillsRegistry).options.requestSignal },
          () =>
            Effect.gen(function* () {
              if (!instance.snapshot)
                instance.snapshot = yield* Effect.cached(
                  authInvoke<SkillRecord[]>(instance, "build", []).pipe(
                    Effect.onError(() =>
                      Effect.sync(() => {
                        instance.snapshot = undefined;
                      }),
                    ),
                  ),
                );
              const records = yield* instance.snapshot;
              instance.assertSafe(records);
              return records;
            }),
        ).pipe(Effect.provideService(RequestScope, requestOwner((this as SkillsRegistry).scope)));
      },
      SkillsRegistry.prototype.records,
    );
    registerAuthMethod(
      SkillsRegistry.prototype,
      "operation",
      function <T>(this: SkillsRegistry, connector: Connector, read: (ctx: ConnectorContext) => Promise<T>) {
        const self = this as SkillsRegistry;
        const timeoutMs = self.options.probeTimeoutMs ?? 20_000;
        const operationScope = {};
        sentSecretsForRequest(self.scope).include(sentSecretsForRequest(operationScope));
        return duringViewEffect(
          { requestScope: (this as SkillsRegistry).scope, signal: (this as SkillsRegistry).options.requestSignal },
          () =>
            withDeadlineEffect(
              (signal) =>
                Effect.scoped(
                  Effect.gen(function* () {
                    const ctx = self.registry.contextFor(connector.id, self.baseUrl, operationScope, {
                      signal,
                      timeoutMs,
                      ...(self.options.defer ? { defer: self.options.defer } : {}),
                    });
                    yield* closeScopeOnExit(connector, ctx, self.options.defer);
                    return yield* authCall<T>(read, [ctx]).pipe(
                      Effect.mapError((error) =>
                        error instanceof ConnectorCallError && error.code === "unsupported_capability"
                          ? new ConnectorCallError(
                              "unsupported_capability",
                              "Downstream Skills capability is not supported.",
                              { retryable: false },
                            )
                          : error instanceof ConnectorCallError && error.code === "auth_required"
                            ? new ConnectorCallError("auth_required", "Downstream skills require authorization.")
                            : new ConnectorCallError("unavailable", "Downstream skills are unavailable."),
                      ),
                    );
                  }),
                ),
              {
                timeoutMs,
                ...(self.options.requestSignal ? { signal: self.options.requestSignal } : {}),
                timeoutError: new ConnectorCallError("unavailable", "Downstream skills timed out."),
              },
            ),
        ).pipe(Effect.provideService(RequestScope, requestOwner((this as SkillsRegistry).scope)));
      },
      SkillsRegistry.prototype.operation,
    );
  })();
}
