import type { JsonSchema, ToolDef } from "./types.js";
import { orAbsent } from "./failure.js";
import { searchToolFacts } from "./tool-safety.js";

const DISCOVERY_DESCRIPTION_LENGTH = 160;
const DISCOVERY_DESCRIPTION_MINIMUM = 40;
export const MAX_COMPACT_DISCOVERY_SCHEMA_BYTES = 1_024;
const MAX_COMPACT_DISCOVERY_ENUM_BYTES = MAX_COMPACT_DISCOVERY_SCHEMA_BYTES / 4;
const MAX_COMPACT_DISCOVERY_CONSTRAINT_BYTES = MAX_COMPACT_DISCOVERY_SCHEMA_BYTES / 4;
const schemaEncoder = new TextEncoder();
const COMPACT_DISCOVERY_TRUNCATION = " /* truncated */";
const MAX_COMPACT_DESCRIPTION_SCHEMA_BYTES = 8_192;
const MAX_SCHEMA_WORK = 2_000;
const schemaWorkExceeded = Symbol("schema work budget exceeded");
const schemaSizeExceeded = Symbol("schema byte budget exceeded");

class SchemaWork {
  private remaining = MAX_SCHEMA_WORK;
  truncated = false;
  readonly refs = new Map<string, string>();
  readonly ungrouped = new Set<string>();

  constructor(readonly byteLimit = MAX_COMPACT_DISCOVERY_SCHEMA_BYTES) {}

  visit(): void {
    if (this.remaining-- <= 0) throw schemaWorkExceeded;
  }

  text(value: string): string {
    if (value.length > this.byteLimit || schemaEncoder.encode(value).length > this.byteLimit) {
      throw schemaSizeExceeded;
    }
    return value;
  }

  json(value: unknown): string {
    const visit = this.visit.bind(this);
    const text = this.text.bind(this);
    const ancestors: object[] = [];
    let serializedBytes = 0;
    const addSerialized = (value: string): void => {
      serializedBytes += schemaEncoder.encode(value).length;
      if (serializedBytes > this.byteLimit) throw schemaSizeExceeded;
    };
    return this.text(
      JSON.stringify(value, function (key, item: unknown) {
        visit();
        text(key);
        if (typeof item === "string") text(item);
        const omitted = item === undefined || typeof item === "function" || typeof item === "symbol";
        const root = key === "" && ancestors.length === 0;
        if (!omitted) {
          if (!root && !Array.isArray(this)) addSerialized(JSON.stringify(key));
          if (typeof item !== "object" || item === null) {
            addSerialized(JSON.stringify(item));
          }
        }
        if (item !== null && typeof item === "object") {
          while (ancestors.length && ancestors[ancestors.length - 1] !== this) {
            ancestors.pop();
          }
          if (ancestors.length > 32) throw schemaWorkExceeded;
          ancestors.push(item);
        }
        return item;
      }),
    );
  }
}

const SENTENCE_END = /[.!?]["'`)\]]*(?= |\n|$)|\n/g;
const ABBREVIATED = /(?:^|[\s(.])(?:e\.g|i\.e|etc|vs|cf|approx|[a-z])\.$/i;

/**
 * What search shows of a description: the first complete sentence, joined to
 * the next ones until it reaches 40 characters, within 160. Text with no such
 * boundary is cut at a word. `truncated` says text was left out.
 */
export function discoverySummary(text: string): { text: string; truncated: boolean } {
  const marked = text
    .trim()
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  const whole = marked.replaceAll("\n", " ");
  let end: number | undefined;
  for (const match of marked.matchAll(SENTENCE_END)) {
    const candidate = match[0] === "\n" ? match.index : match.index + match[0].length;
    if (candidate < DISCOVERY_DESCRIPTION_MINIMUM) continue;
    if (candidate > DISCOVERY_DESCRIPTION_LENGTH) break;
    if (ABBREVIATED.test(marked.slice(Math.max(0, candidate - 8), candidate))) continue;
    end = candidate;
    break;
  }
  if (end !== undefined) return { text: whole.slice(0, end), truncated: end < whole.length };
  if (whole.length <= DISCOVERY_DESCRIPTION_LENGTH) return { text: whole, truncated: false };
  let cut = DISCOVERY_DESCRIPTION_LENGTH - 1;
  const space = whole.lastIndexOf(" ", cut);
  if (space >= DISCOVERY_DESCRIPTION_MINIMUM) cut = space;
  else if (/[\uD800-\uDBFF]/.test(whole.charAt(cut - 1))) cut -= 1;
  return { text: `${whole.slice(0, cut).trimEnd()}…`, truncated: true };
}

function lexicalTokens(text: string): string[] {
  return (
    text
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? []
  );
}

function normalized(text: string): string {
  return lexicalTokens(text).join(" ");
}

export function foldedName(text: string): string {
  return text.normalize("NFKC").toUpperCase().toLowerCase().normalize("NFKC").replace(/\s+/g, " ").trim();
}

/** Distinct normalized terms in query order, shared by ranking and feedback. */
export function lexicalQueryTerms(query: string): string[] {
  return [...new Set(lexicalTokens(query))];
}

const CONVERSATIONAL_QUERY_WORDS = new Set([
  "a",
  "all",
  "an",
  "and",
  "are",
  "can",
  "could",
  "current",
  "for",
  "from",
  "i",
  "in",
  "into",
  "it",
  "latest",
  "let",
  "me",
  "most",
  "of",
  "on",
  "our",
  "please",
  "right",
  "show",
  "that",
  "the",
  "this",
  "to",
  "up",
  "want",
  "when",
  "which",
  "with",
  "you",
]);

/**
 * Remove conversational framing before the all-term/partial decision. If
 * every term is framing, retain the original query rather than turning a
 * search into an unfiltered catalog browse.
 */
export function lexicalSearchQuery(query: string): string {
  return lexicalSearchContent(query) || query;
}

/** Normalized content only; empty means every query word was framing. */
export function lexicalSearchContent(query: string): string {
  const terms = normalized(query).split(/\s+/).filter(Boolean);
  const contentTerms = terms.filter((term) => !CONVERSATIONAL_QUERY_WORDS.has(term));
  return contentTerms.join(" ");
}

interface SearchDocument {
  name: string;
  nameTokens: readonly string[];
  titleTokens: readonly string[];
  summaryTokens: readonly string[];
  tailTokens: readonly string[];
  inputTokens: readonly string[];
}

const ZONES = ["nameTokens", "titleTokens", "summaryTokens", "tailTokens", "inputTokens"] as const;

interface SearchIndex {
  documents: readonly SearchDocument[];
  postings: readonly ReadonlyMap<string, readonly number[]>[];
}

export type LexicalMatchMode = "all" | "partial";
export interface RankedTool {
  tool: ToolDef;
  score: number;
  order: number;
  exactName: boolean;
  matchedTermCount: number;
  /** Terms met in the name, title or summary, not only the description's tail. */
  headTerms: readonly string[];
  /** Terms the name itself states. */
  nameTerms: readonly string[];
  /** The name states a query term at least as rare as the query's average. */
  namesDistinctiveTerm: boolean;
}

interface SearchView {
  index: SearchIndex;
  tools: ReadonlyMap<number, ToolDef>;
}
const searchIndexes = new WeakMap<ToolDef[], SearchView>();
const retainedIndexes = new Map<string, { index: SearchIndex; bytes: number }>();
const INDEX_BYTES = 8 * 1024 * 1024;
const EMPTY_INDEX_BYTES = 1024;
let retainedBytes = 0;

function toolTitle(tool: ToolDef): string {
  const title = tool.title ?? tool.annotations?.title;
  return typeof title === "string" ? title : "";
}

export const MAX_INPUT_TEXT_PER_TOOL = 512;
export const MAX_INPUT_TEXT_PER_CATALOG = 128 * 1024;

function* inputWords(tool: ToolDef): Iterable<string> {
  const search = searchToolFacts(tool);
  if (search) return yield* search.input;
  const properties: unknown = tool.inputSchema?.properties;
  if (properties === null || typeof properties !== "object" || Array.isArray(properties)) return;
  for (const name in properties) {
    if (!Object.hasOwn(properties, name)) continue;
    const description = ((properties as Record<string, unknown>)[name] as { description?: unknown } | null)
      ?.description;
    yield name;
    if (typeof description === "string") yield description;
  }
}

/** The input texts a tool's index reads from, each whole. Only the index cuts the last one: a
 * credential the cut would split is still there to find. */
export function indexedInput(tool: ToolDef, limit = MAX_INPUT_TEXT_PER_TOOL): string[] {
  let left = limit;
  const texts: string[] = [];
  for (const text of inputWords(tool)) {
    texts.push(text);
    left -= text.length + 1;
    if (left <= 0) break;
  }
  return texts;
}

function inputTexts(tools: ToolDef[]): string[] {
  let catalogLeft = MAX_INPUT_TEXT_PER_CATALOG;
  return tools.map((tool) => {
    const limit = Math.max(0, Math.min(MAX_INPUT_TEXT_PER_TOOL, catalogLeft));
    const text = indexedInput(tool, limit).join(" ").slice(0, limit);
    catalogLeft -= text.length;
    return text;
  });
}

function buildIndex(tools: ToolDef[], inputs = inputTexts(tools)): SearchIndex {
  const postings = ZONES.map(() => new Map<string, number[]>());
  const documents = tools.map((tool, position) => {
    const description = tool.description ?? "";
    const nameTokens = lexicalTokens(tool.name);
    const summary = new Set(lexicalTokens(discoverySummary(description).text));
    const doc: SearchDocument = {
      name: nameTokens.join(" "),
      nameTokens,
      titleTokens: [...new Set(lexicalTokens(toolTitle(tool)))],
      summaryTokens: [...summary],
      tailTokens: [...new Set(lexicalTokens(description))].filter((token) => !summary.has(token)),
      inputTokens: [...new Set(lexicalTokens(inputs[position]!))],
    };
    ZONES.forEach((zone, index) => {
      Object.freeze(doc[zone]);
      const posted = postings[index]!;
      for (const token of zone === "nameTokens" ? new Set(nameTokens) : doc[zone]) {
        const positions = posted.get(token);
        if (positions) positions.push(position);
        else posted.set(token, [position]);
      }
    });
    return Object.freeze(doc);
  });
  for (const map of postings) for (const positions of map.values()) Object.freeze(positions);
  return Object.freeze({ documents: Object.freeze(documents), postings: Object.freeze(postings) });
}

function bindIndex(tools: ToolDef[], index: SearchIndex): SearchView {
  const view = { index, tools: new Map(tools.map((tool, position) => [position, tool])) };
  searchIndexes.set(tools, view);
  return view;
}

/** Only call after complete catalog acceptance, redaction and classification. */
export function prepareLexicalCatalog(tools: ToolDef[], partition: string): void {
  if (searchIndexes.has(tools)) return;
  const inputs = inputTexts(tools);
  const key = JSON.stringify([
    partition,
    tools.map((tool, position) => [tool.name, tool.description ?? "", toolTitle(tool), inputs[position]!]),
  ]);
  const retained = retainedIndexes.get(key);
  if (retained) {
    retainedIndexes.delete(key);
    retainedIndexes.set(key, retained);
    bindIndex(tools, retained.index);
    return;
  }
  const index = buildIndex(tools, inputs);
  bindIndex(tools, index);
  let bytes = key.length * 2 + EMPTY_INDEX_BYTES;
  for (const doc of index.documents) {
    bytes += 128 + doc.name.length * 2;
    for (const zone of ZONES) for (const token of doc[zone]) bytes += 32 + token.length * 2;
  }
  for (const map of index.postings)
    for (const [token, positions] of map) bytes += 96 + token.length * 2 + positions.length * 8;
  if (bytes > INDEX_BYTES) return;
  for (const [oldest, entry] of retainedIndexes) {
    if (retainedBytes + bytes <= INDEX_BYTES) break;
    retainedBytes -= entry.bytes;
    retainedIndexes.delete(oldest);
  }
  retainedIndexes.set(key, { index, bytes });
  retainedBytes += bytes;
}

/** Project immutable positions onto this request's currently visible objects. */
export function carryLexicalCatalog(source: ToolDef[], visible: ToolDef[]): void {
  const view = searchIndexes.get(source);
  if (!view || source === visible) return;
  const allowed = new Set(visible);
  searchIndexes.set(visible, {
    index: view.index,
    tools: new Map([...view.tools].filter(([, tool]) => allowed.has(tool))),
  });
}

function indexFor(tools: ToolDef[]): SearchView {
  return searchIndexes.get(tools) ?? bindIndex(tools, buildIndex(tools));
}

function inflectionVariants(base: string): string[] {
  return [
    `${base}s`,
    `${base}es`,
    `${base}ed`,
    ...(base.endsWith("e") ? [`${base}d`] : []),
    ...(base.endsWith("y") ? [`${base.slice(0, -1)}ies`, `${base.slice(0, -1)}ied`] : []),
  ];
}

const ABBREVIATIONS = new Map(
  [
    "config configuration",
    "db database",
    "doc document",
    "env environment",
    "org organization",
    "repo repository",
    "var variable",
  ]
    .map((pair) => pair.split(" ") as [string, string])
    .flatMap(([short, long]) => [
      [short, long],
      [long, short],
    ]) as [string, string][],
);

function matchingTokenCandidates(term: string): Set<string> {
  const candidates = new Set([term, ...inflectionVariants(term)]);
  const possibleBases = [
    ...(term.endsWith("s") ? [term.slice(0, -1)] : []),
    ...(term.endsWith("es") ? [term.slice(0, -2)] : []),
    ...(term.endsWith("ed") ? [term.slice(0, -2)] : []),
    ...(term.endsWith("d") ? [term.slice(0, -1)] : []),
    ...(term.endsWith("ies") ? [`${term.slice(0, -3)}y`] : []),
    ...(term.endsWith("ied") ? [`${term.slice(0, -3)}y`] : []),
  ];
  for (const base of possibleBases) {
    if (base && inflectionVariants(base).includes(term)) {
      candidates.add(base);
    }
  }
  for (const candidate of candidates) {
    const other = ABBREVIATIONS.get(candidate);
    if (other) for (const variant of [other, ...inflectionVariants(other)]) candidates.add(variant);
  }
  return candidates;
}

/**
 * Whether one query term matches a whole token of arbitrary text, under the
 * same inflection rules the tool index uses. The no-match analysis asks it of
 * connector identity to tell "nothing like this exists here" from "that word
 * is a connector".
 */
export function matchesLexicalTerm(text: string, term: string): boolean {
  const tokens = new Set(lexicalTokens(text));
  if (tokens.size === 0) return false;
  for (const candidate of matchingTokenCandidates(term)) {
    if (tokens.has(candidate)) return true;
  }
  return false;
}

export interface LexicalCorpusStatistics {
  documentCount: number;
  documentFrequency: ReadonlyMap<string, number>;
  nameMatches: ReadonlyMap<string, ReadonlySet<ToolDef>>;
  /** Every zone other than the name: title, summary and tail. */
  descriptionMatches: ReadonlyMap<string, ReadonlySet<ToolDef>>;
  /** The zones a tool can be complete on: name, title and summary. */
  headMatches: ReadonlyMap<string, ReadonlySet<ToolDef>>;
  /** Every tool of a connector whose title or description has the term: coverage, never completeness. */
  connectorMatches: ReadonlyMap<string, ReadonlySet<ToolDef>>;
  /** Tools whose input property names or descriptions alone have the term. */
  inputMatches: ReadonlyMap<string, ReadonlySet<ToolDef>>;
}

/**
 * Compute query-specific document frequencies across every available catalog.
 * The caller does this once per search and shares the result with each
 * connector rank, so ubiquitous words contribute less than discriminative
 * ones without making any action word a stopword.
 */
/**
 * Words people and services use for the same thing across connectors. Each
 * group widens a query word to the others as an ordinary whole-token match,
 * ranked below the word itself.
 */
export const SEARCH_SYNONYMS: readonly (readonly string[])[] = [
  ["email", "mail", "gmail"],
  ["schedule", "calendar", "agenda"],
  ["meeting", "event"],
  ["money", "finance", "financial", "payment"],
  ["spend", "spending", "expense", "transaction"],
  ["bill", "invoice"],
  ["file", "document"],
  ["changed", "modified", "updated"],
  ["task", "todo"],
  ["workout", "exercise"],
  ["revenue", "mrr", "income", "sales"],
  ["subscriber", "subscription"],
  ["deploy", "deployment"],
  ["contact", "person", "people"],
  ["feed", "timeline"],
];

const searchSynonymGroups = new Map<string, string[]>();
for (const group of SEARCH_SYNONYMS)
  for (const word of group)
    searchSynonymGroups.set(word, [
      ...new Set([...(searchSynonymGroups.get(word) ?? []), ...group.filter((other) => other !== word)]),
    ]);

function synonymCandidates(
  term: string,
  synonyms: ((word: string) => readonly string[]) | undefined,
): { literal: Set<string>; shared: Set<string> } {
  const own = matchingTokenCandidates(term);
  const literal = new Set(own);
  for (const candidate of own)
    for (const synonym of synonyms?.(candidate) ?? [])
      for (const variant of matchingTokenCandidates(synonym)) literal.add(variant);
  const shared = new Set<string>();
  for (const candidate of own)
    for (const synonym of searchSynonymGroups.get(candidate) ?? [])
      for (const variant of matchingTokenCandidates(synonym)) if (!literal.has(variant)) shared.add(variant);
  return { literal, shared };
}

/**
 * `synonymsFor` gives a catalog's lexical synonyms, word to equivalent words:
 * a term then matches a tool through any of them, as plain whole tokens.
 * `connectorTextFor` gives the title and description of the connector that
 * owns a catalog: a term there matches each of its tools.
 */
export function lexicalCorpusStatistics(
  toolSets: ToolDef[][],
  query: string,
  synonymsFor?: (tools: ToolDef[]) => ((word: string) => readonly string[]) | undefined,
  connectorTextFor?: (tools: ToolDef[]) => string | undefined,
): LexicalCorpusStatistics {
  const terms = lexicalQueryTerms(query);
  if (terms.length === 0) {
    return {
      documentCount: toolSets.reduce((total, tools) => total + tools.length, 0),
      documentFrequency: new Map(),
      nameMatches: new Map(),
      descriptionMatches: new Map(),
      headMatches: new Map(),
      connectorMatches: new Map(),
      inputMatches: new Map(),
    };
  }
  const nameMatches = new Map<string, Set<ToolDef>>();
  const descriptionMatches = new Map<string, Set<ToolDef>>();
  const headMatches = new Map<string, Set<ToolDef>>();
  const connectorMatches = new Map<string, Set<ToolDef>>();
  const inputMatches = new Map<string, Set<ToolDef>>();
  const connectorTokens = new Map(
    toolSets.map((tools) => [tools, new Set(lexicalTokens(connectorTextFor?.(tools) ?? ""))]),
  );
  for (const term of terms) {
    const termNameMatches = new Set<ToolDef>();
    const termDescriptionMatches = new Set<ToolDef>();
    const termHeadMatches = new Set<ToolDef>();
    const termSharedHeadMatches = new Set<ToolDef>();
    const termConnectorMatches = new Set<ToolDef>();
    const termInputMatches = new Set<ToolDef>();
    for (const tools of toolSets) {
      const index = indexFor(tools);
      const { literal, shared } = synonymCandidates(term, synonymsFor?.(tools));
      const identity = connectorTokens.get(tools)!;
      if ([...literal, ...shared].some((candidate) => identity.has(candidate)))
        for (const tool of index.tools.values()) termConnectorMatches.add(tool);
      for (const [candidates, head] of [
        [literal, termHeadMatches],
        [shared, termSharedHeadMatches],
      ] as const)
        for (const candidate of candidates) {
          [
            [termNameMatches, head],
            [termDescriptionMatches, head],
            [termDescriptionMatches, head],
            [termDescriptionMatches],
            [termInputMatches],
          ].forEach((targets, zone) => {
            for (const position of index.index.postings[zone]!.get(candidate) ?? []) {
              const tool = index.tools.get(position);
              if (tool) for (const target of targets) target.add(tool);
            }
          });
        }
    }
    nameMatches.set(term, termNameMatches);
    descriptionMatches.set(term, termDescriptionMatches);
    headMatches.set(term, termHeadMatches.size > 0 ? termHeadMatches : termSharedHeadMatches);
    connectorMatches.set(term, termConnectorMatches);
    inputMatches.set(term, termInputMatches);
  }
  const documentFrequency = new Map(
    terms.map((term) => [
      term,
      new Set([
        ...(nameMatches.get(term) ?? []),
        ...(descriptionMatches.get(term) ?? []),
        ...(inputMatches.get(term) ?? []),
      ]).size,
    ]),
  );
  return {
    documentCount: toolSets.reduce((total, tools) => total + tools.length, 0),
    documentFrequency,
    nameMatches,
    descriptionMatches,
    headMatches,
    connectorMatches,
    inputMatches,
  };
}

/** A hatch's standing when one operation states every term: coverage, without a named tool's name evidence. */
export function vocabularyScore(terms: readonly string[], statistics: LexicalCorpusStatistics): number {
  return terms.reduce((total, term) => total + 5 * inverseDocumentFrequency(term, statistics), 0);
}

function inverseDocumentFrequency(term: string, statistics: LexicalCorpusStatistics): number {
  const frequency = statistics.documentFrequency.get(term) ?? 0;
  return Math.log(1 + (statistics.documentCount - frequency + 0.5) / (frequency + 0.5));
}

function scoreDocument(
  doc: SearchDocument & { tool: ToolDef },
  phrase: string,
  terms: string[],
  mode: LexicalMatchMode,
  statistics: LexicalCorpusStatistics,
): Pick<RankedTool, "score" | "matchedTermCount" | "headTerms" | "nameTerms" | "namesDistinctiveTerm"> | null {
  if (!phrase) return { score: 0, matchedTermCount: 0, headTerms: [], nameTerms: [], namesDistinctiveTerm: false };
  const inName = (term: string) => statistics.nameMatches.get(term)?.has(doc.tool) === true;
  const inDescription = (term: string) => statistics.descriptionMatches.get(term)?.has(doc.tool) === true;
  const inConnector = (term: string) => statistics.connectorMatches.get(term)?.has(doc.tool) === true;
  const inInput = (term: string) => statistics.inputMatches.get(term)?.has(doc.tool) === true;
  const matchedTerms = terms.filter(
    (term) => inName(term) || inDescription(term) || inConnector(term) || inInput(term),
  );
  if (mode === "all" && matchedTerms.length !== terms.length) return null;
  if (matchedTerms.length === 0) return null;

  const inHead = (term: string) => statistics.headMatches.get(term)?.has(doc.tool) === true;
  let score = matchedTerms.reduce(
    (total, term) => total + (inHead(term) ? 4 : 1) * inverseDocumentFrequency(term, statistics),
    0,
  );
  const phraseWeight = terms.reduce((total, term) => total + inverseDocumentFrequency(term, statistics), 0);
  if (doc.name === phrase) score += 40 * phraseWeight;
  else if (doc.name.startsWith(`${phrase} `)) score += 24 * phraseWeight;
  else if (` ${doc.name} `.includes(` ${phrase} `)) {
    score += 16 * phraseWeight;
  }

  for (const term of matchedTerms) {
    const weight = inverseDocumentFrequency(term, statistics);
    if (doc.nameTokens.includes(term)) score += 12 * weight;
    else if (statistics.nameMatches.get(term)?.has(doc.tool)) {
      score += 8 * weight;
    }
    if (doc.summaryTokens.includes(term)) score += 3 * weight;
    else if (doc.titleTokens.includes(term)) score += 2 * weight;
    else if (doc.tailTokens.includes(term)) score += 0.5 * weight;
    else if (inHead(term)) score += 1.5 * weight;
    else if (inDescription(term)) score += 0.25 * weight;
    if (inConnector(term) && !inName(term)) score += weight;
    if (inInput(term) && !inName(term) && !inDescription(term)) score += 0.5 * weight;
  }
  const covered = matchedTerms.reduce((total, term) => total + inverseDocumentFrequency(term, statistics), 0);
  score *= (covered / phraseWeight) ** 2;
  const averageWeight = phraseWeight / terms.length;
  const nameTerms = matchedTerms.filter(inName);
  return {
    score,
    matchedTermCount: matchedTerms.length,
    headTerms: matchedTerms.filter(inHead),
    nameTerms,
    namesDistinctiveTerm: nameTerms.some((term) => inverseDocumentFrequency(term, statistics) >= averageWeight),
  };
}

function queryContainsExactName(doc: SearchDocument, phrase: string): boolean {
  if (!doc.name || !phrase) return false;
  return ` ${phrase} `.includes(` ${doc.name} `);
}

/**
 * Rank a connector's tools while caching its normalized plain-data index.
 * `exactNameQuery` may retain framing removed from the scoring query: those
 * words are weak term evidence, but remain part of a real tool-name phrase.
 */
export function rankTools(
  tools: ToolDef[],
  query: string,
  mode: LexicalMatchMode = "all",
  statistics: LexicalCorpusStatistics = lexicalCorpusStatistics([tools], query),
  exactNameQuery: string = query,
): RankedTool[] {
  const phrase = normalized(query);
  const exactNamePhrase = normalized(exactNameQuery);
  const terms = [...new Set(phrase.split(/\s+/).filter(Boolean))];
  const ranked: RankedTool[] = [];
  const view = indexFor(tools);
  let order = 0;
  view.index.documents.forEach((doc, position) => {
    const tool = view.tools.get(position);
    if (!tool) return;
    const visibleOrder = order++;
    const scored = scoreDocument({ ...doc, tool }, phrase, terms, mode, statistics);
    if (scored !== null) {
      ranked.push({
        tool,
        score: scored.score,
        order: visibleOrder,
        exactName: queryContainsExactName(doc, exactNamePhrase),
        matchedTermCount: scored.matchedTermCount,
        headTerms: scored.headTerms,
        nameTerms: scored.nameTerms,
        namesDistinctiveTerm: scored.namesDistinctiveTerm,
      });
    }
  });
  return ranked;
}

function refName(ref: string): string {
  return ref.split("/").pop() ?? ref;
}

function declaresShape(s: Record<string, unknown>): boolean {
  return (
    typeof s.$ref === "string" ||
    typeof s.$dynamicRef === "string" ||
    Array.isArray(s.allOf) ||
    Array.isArray(s.prefixItems) ||
    s.dependentSchemas !== undefined ||
    s.if !== undefined ||
    s.then !== undefined ||
    s.else !== undefined ||
    Array.isArray(s.oneOf) ||
    Array.isArray(s.anyOf) ||
    Array.isArray(s.enum) ||
    s.const !== undefined ||
    s.items !== undefined ||
    s.properties !== undefined ||
    s.type !== undefined ||
    constraintEntries(s).length > 0
  );
}

function grouped(part: string): string {
  let nesting = 0;
  for (let i = 0; i < part.length; i += 1) {
    const char = part[i];
    if (char === "{" || char === "(" || char === "[") nesting += 1;
    else if (char === "}" || char === ")" || char === "]") nesting -= 1;
    else if (nesting === 0 && part.startsWith(" | ", i)) return `(${part})`;
  }
  return part;
}

function renderEnum(
  values: unknown[],
  work: SchemaWork,
  byteLimit: number | undefined,
  onTruncated: (() => void) | undefined,
): string {
  if (values.length === 0) return "never";
  const limit = byteLimit ?? MAX_COMPACT_DISCOVERY_ENUM_BYTES;
  const marker = (omitted: number) => `unknown /* ${omitted} enum ${omitted === 1 ? "value" : "values"} omitted */`;
  let rendered = `(${marker(values.length)})`;
  const prefix: string[] = [];
  for (let index = 0; index < values.length; index += 1) {
    let value: string;
    try {
      value = work.json(values[index]);
    } catch (error) {
      if (error !== schemaSizeExceeded) throw error;
      break;
    }
    prefix.push(value);
    const full = prefix.join(" | ");
    if (schemaEncoder.encode(full).length > limit) break;
    if (index === values.length - 1) {
      if (index > 0) work.ungrouped.add(full);
      return full;
    }
    const omitted = values.length - prefix.length;
    const candidate = `(${full} | ${marker(omitted)})`;
    if (schemaEncoder.encode(candidate).length <= limit) rendered = candidate;
  }
  onTruncated?.();
  return rendered;
}

function safeConstraintValue(value: string): string {
  if (value.length > MAX_COMPACT_DESCRIPTION_SCHEMA_BYTES) {
    return "x".repeat(MAX_COMPACT_DESCRIPTION_SCHEMA_BYTES + 1);
  }
  return JSON.stringify(value).replaceAll("*/", "*\\/");
}

function constraintEntries(schema: Record<string, unknown>): string[] {
  const entries: string[] = [];
  const number = (keyword: string, label: string) => {
    const value = schema[keyword];
    if (typeof value === "number" && Number.isFinite(value)) {
      entries.push(`${label} ${value}`);
    }
  };
  const integer = (keyword: string, label: string) => {
    const value = schema[keyword];
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
      entries.push(`${label} ${value}`);
    }
  };

  number("minimum", ">=");
  number("exclusiveMinimum", ">");
  number("maximum", "<=");
  number("exclusiveMaximum", "<");
  number("multipleOf", "multiple of");
  integer("minLength", "length >=");
  integer("maxLength", "length <=");
  if (typeof schema.format === "string") {
    entries.push(`format ${safeConstraintValue(schema.format)}`);
  }
  if (typeof schema.pattern === "string") {
    entries.push(`pattern ${safeConstraintValue(schema.pattern)}`);
  }
  return entries;
}

function renderConstraints(
  base: string,
  schema: Record<string, unknown>,
  byteLimit: number | undefined,
  onTruncated: (() => void) | undefined,
): string {
  const entries = constraintEntries(schema);
  if (entries.length === 0) return base;

  const kept: string[] = [];
  for (const entry of entries) {
    const candidate = ` /* ${[...kept, entry].join("; ")} */`;
    if (byteLimit !== undefined && schemaEncoder.encode(candidate).length > byteLimit) {
      onTruncated?.();
      continue;
    }
    kept.push(entry);
  }
  return kept.length === 0 ? base : `${grouped(base)} /* ${kept.join("; ")} */`;
}

function groupedType(part: string): string {
  let nesting = 0;
  for (let i = 0; i < part.length; i += 1) {
    const char = part[i];
    if (part.startsWith("/*", i)) {
      const end = part.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
    } else if (char === '"') {
      for (i += 1; i < part.length && part[i] !== '"'; i += 1) {
        if (part[i] === "\\") i += 1;
      }
    } else if (char === "{" || char === "(" || char === "[" || char === "<") {
      nesting += 1;
    } else if (char === "}" || char === ")" || char === "]" || char === ">") {
      nesting -= 1;
    } else if (nesting === 0 && (part.startsWith(" | ", i) || part.startsWith(" & ", i))) {
      return `(${part})`;
    }
  }
  return part;
}

const TYPESCRIPT_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function typescriptKey(key: string): string {
  return TYPESCRIPT_IDENTIFIER.test(key) ? key : JSON.stringify(key);
}

function typescriptDoc(text: string): string {
  return text.replace(/\s+/g, " ").trim().replaceAll("*/", "*\\/");
}

function typescriptPrimitive(type: string): string {
  if (type === "integer") return "number";
  if (type === "array") return "unknown[]";
  if (type === "object") return "Record<string, unknown>";
  return ["string", "number", "boolean", "null"].includes(type) ? type : "unknown";
}

interface RenderOptions {
  work: SchemaWork;
  typescript?: boolean;
  propertyDescriptions: boolean;
  requiredFirst: boolean;
  enumByteLimit?: number;
  onEnumTruncated?: () => void;
  renderConstraints: boolean;
  constraintByteLimit?: number;
  onConstraintTruncated?: () => void;
}

function boundedParts(
  work: SchemaWork,
  separator: string,
  prefix: string,
  suffix: string,
): { add(part: string): void; finish(): string; readonly length: number } {
  const parts: string[] = [];
  let bytes = schemaEncoder.encode(prefix).length + schemaEncoder.encode(suffix).length;
  const separatorBytes = schemaEncoder.encode(separator).length;
  return {
    get length() {
      return parts.length;
    },
    add(part) {
      const partBytes = schemaEncoder.encode(part).length;
      const added = partBytes + (parts.length > 0 ? separatorBytes : 0);
      if (bytes + added > work.byteLimit) throw schemaSizeExceeded;
      parts.push(part);
      bytes += added;
    },
    finish() {
      return `${prefix}${parts.join(separator)}${suffix}`;
    },
  };
}

function renderSchema(
  schema: unknown,
  defs: JsonSchema,
  seen: Set<string>,
  depth: number,
  options: RenderOptions,
): string {
  options.work.visit();
  return options.work.text(renderSchemaNode(schema, defs, seen, depth, options));
}

function renderSchemaNode(
  schema: unknown,
  defs: JsonSchema,
  seen: Set<string>,
  depth: number,
  options: RenderOptions,
): string {
  const ts = options.typescript === true;
  const group = ts ? groupedType : grouped;
  const ungrouped = options.work.ungrouped;
  const element = (rendered: string) =>
    ts ? groupedType(rendered) : ungrouped.has(rendered) ? `(${rendered})` : rendered;
  if (depth > 4) {
    if (!ts) return "…";
    options.work.truncated = true;
    return `unknown${COMPACT_DISCOVERY_TRUNCATION}`;
  }
  if (schema === null || typeof schema !== "object") {
    if (ts) return schema === false ? "never" : "unknown";
    return options.work.json(schema);
  }
  const s = schema as Record<string, unknown>;

  if (ts && s.nullable === true) {
    const base: Record<string, unknown> = Object.create(null);
    for (const key of propertyNames(s, options.work)) {
      if (key !== "nullable") base[key] = s[key];
    }
    const rendered = declaresShape(base) ? renderSchema(base, defs, seen, depth, options) : "unknown";
    return rendered === "unknown" ? rendered : `${rendered} | null`;
  }

  const constrain = (rendered: string) => {
    if (!options.renderConstraints) return rendered;
    const result = renderConstraints(rendered, s, options.constraintByteLimit, options.onConstraintTruncated);
    if (ungrouped.has(rendered) && !result.startsWith(`(${rendered})`)) {
      ungrouped.add(result);
    }
    return result;
  };

  if (s.dependentSchemas !== undefined || s.if !== undefined || s.then !== undefined || s.else !== undefined) {
    options.work.truncated = true;
    const base: Record<string, unknown> = Object.create(null);
    for (const key of propertyNames(s, options.work)) {
      if (!["dependentSchemas", "if", "then", "else"].includes(key)) base[key] = s[key];
    }
    const rendered = declaresShape(base) ? renderSchema(base, defs, seen, depth, options) : "unknown";
    const result = `${rendered} /* conditional */`;
    if (ungrouped.has(rendered)) ungrouped.add(result);
    return result;
  }

  if (Array.isArray(s.allOf)) {
    const own: Record<string, unknown> = Object.create(null);
    for (const key of propertyNames(s, options.work)) {
      if (key !== "allOf") own[key] = s[key];
    }
    const parts = boundedParts(options.work, " & ", "", "");
    const groupParts = declaresShape(own) ? s.allOf.length > 0 : s.allOf.length > 1;
    if (declaresShape(own)) {
      const rendered = renderSchema(own, defs, seen, depth, options);
      parts.add(groupParts ? group(rendered) : rendered);
    }
    for (const member of s.allOf) {
      const rendered = renderSchema(member, defs, seen, depth + 1, options);
      parts.add(groupParts ? group(rendered) : rendered);
    }
    if (parts.length === 0) return "unknown";
    const rendered = parts.finish();
    if (parts.length > 1) ungrouped.add(rendered);
    return rendered;
  }

  const reference = s.$ref ?? s.$dynamicRef;
  if (typeof reference === "string") {
    const dynamic = s.$ref === undefined;
    const rawName = refName(options.work.text(reference));
    const name = dynamic ? rawName.replace(/^#/, "") : rawName;
    if (seen.has(name)) {
      if (!ts) return name;
      options.work.truncated = true;
      return "unknown /* recursive */";
    }
    const target = resolveDefinition(defs, name);
    if (target === undefined) {
      if (dynamic || ts) options.work.truncated = true;
      if (ts) return "unknown /* unresolved */";
      return dynamic ? "unknown" : name;
    }
    const cacheKey = JSON.stringify([name, depth, [...seen]]);
    let rendered = options.work.refs.get(cacheKey);
    if (rendered === undefined) {
      seen.add(name);
      rendered = renderSchema(target, defs, seen, depth, options);
      seen.delete(name);
      options.work.refs.set(cacheKey, rendered);
    }
    return constrain(rendered);
  }

  const union = (s.oneOf ?? s.anyOf) as unknown[] | undefined;
  if (Array.isArray(union)) {
    const parts = boundedParts(options.work, " | ", "", "");
    for (const member of union) {
      parts.add(renderSchema(member, defs, seen, depth + 1, options));
    }
    const rendered = parts.finish() || "unknown";
    if (parts.length > 1) ungrouped.add(rendered);
    return constrain(rendered);
  }
  if (Array.isArray(s.enum)) {
    const rendered = renderEnum(s.enum, options.work, options.enumByteLimit, options.onEnumTruncated);
    return constrain(rendered);
  }
  if (s.const !== undefined) {
    const rendered = options.work.json(s.const);
    return constrain(rendered);
  }

  const type = s.type;
  if (ts && Array.isArray(type) && type.length > 0) {
    const members = new Set<string>();
    const parts = boundedParts(options.work, " | ", "", "");
    for (const item of type) {
      options.work.visit();
      if (typeof item !== "string") continue;
      let rendered = "null";
      if (item !== "null") {
        const member: Record<string, unknown> = Object.create(null);
        for (const key of propertyNames(s, options.work)) {
          if (key !== "type") member[key] = s[key];
        }
        member.type = item;
        rendered = renderSchema(member, defs, seen, depth, options);
      }
      if (members.has(rendered)) continue;
      members.add(rendered);
      parts.add(rendered);
    }
    return parts.length === 0 ? "unknown" : parts.finish();
  }
  if (Array.isArray(s.prefixItems)) {
    const parts = boundedParts(options.work, ", ", "[", "]");
    for (const item of s.prefixItems) {
      parts.add(renderSchema(item, defs, seen, depth + 1, options));
    }
    if (s.items !== false) {
      const rest =
        s.items === undefined || s.items === true ? "unknown" : renderSchema(s.items, defs, seen, depth + 1, options);
      parts.add(`...${element(rest)}[]`);
    }
    return parts.finish();
  }
  if (type === "array" || s.items) {
    const items = s.items ? renderSchema(s.items, defs, seen, depth + 1, options) : "unknown";
    return `${element(items)}[]`;
  }
  if (type === "object" || s.properties) {
    const props = (s.properties ?? {}) as Record<string, unknown>;
    const required = new Set(schemaRequired(s, options.work));
    const declaredKeys = propertyNames(props, options.work);
    const keys = options.requiredFirst
      ? [...declaredKeys.filter((key) => required.has(key)), ...declaredKeys.filter((key) => !required.has(key))]
      : declaredKeys;
    const additional = s.additionalProperties;
    const index =
      ts && additional !== null && typeof additional === "object"
        ? renderSchema(additional, defs, seen, depth + 1, options)
        : undefined;
    if (keys.length === 0 && index === undefined) {
      return ts && additional !== false ? "Record<string, unknown>" : "{}";
    }
    const parts = boundedParts(options.work, ts ? "; " : ", ", "{ ", " }");
    for (const key of keys) {
      const optional = required.has(key) ? "" : "?";
      const rendered = renderSchema(props[key], defs, seen, depth + 1, options);
      const description = (props[key] as Record<string, unknown> | null)?.description;
      if (options.propertyDescriptions && typeof description === "string") {
        options.work.text(description);
      }
      options.work.text(key);
      if (ts) {
        const doc =
          options.propertyDescriptions && typeof description === "string" && description.trim()
            ? `/** ${typescriptDoc(description)} */ `
            : "";
        parts.add(`${doc}${typescriptKey(key)}${optional}: ${rendered}`);
        continue;
      }
      const comment = options.propertyDescriptions && typeof description === "string" ? ` // ${description}` : "";
      parts.add(`${key}${optional}: ${rendered}${comment}`);
    }
    if (index !== undefined) parts.add(`[key: string]: ${index}`);
    return parts.finish();
  }
  if (typeof type === "string") {
    const text = options.work.text(type);
    return constrain(ts ? typescriptPrimitive(text) : text);
  }
  if (Array.isArray(type)) {
    const parts = boundedParts(options.work, " | ", "", "");
    for (const item of type) {
      options.work.visit();
      parts.add(options.work.text(String(item)));
    }
    const rendered = parts.finish();
    if (parts.length > 1) ungrouped.add(rendered);
    return constrain(rendered);
  }
  if (options.renderConstraints && constraintEntries(s).length > 0) {
    return renderConstraints("unknown", s, options.constraintByteLimit, options.onConstraintTruncated);
  }
  return ts ? "unknown" : options.work.json(schema);
}

const compactSchemas = new WeakMap<JsonSchema, CompactDiscoverySchema>();

function resolveDefinition(schema: JsonSchema, name: string): unknown {
  const definitions = schema.definitions as Record<string, unknown> | undefined;
  const defs = schema.$defs as Record<string, unknown> | undefined;
  return definitions && Object.hasOwn(definitions, name)
    ? definitions[name]
    : defs && Object.hasOwn(defs, name)
      ? defs[name]
      : undefined;
}

/** Render and cache a compact TypeScript-like representation of JSON Schema. */
export function compactSchema(schema: JsonSchema): string {
  return compactDescriptionSchema(schema).text;
}

/** Describe allows 8 KiB for property prose, with the same work cap as search. */
export function compactDescriptionSchema(schema: JsonSchema): CompactDiscoverySchema {
  const cached = compactSchemas.get(schema);
  if (cached) return cached;
  const result = boundedCompactSchema(schema, true);
  compactSchemas.set(schema, result);
  return result;
}

export interface CompactDiscoverySchema {
  text: string;
  truncated: boolean;
}

const compactDiscoverySchemas = new WeakMap<JsonSchema, CompactDiscoverySchema>();

function truncatedDiscoverySchema(schema: JsonSchema, work: SchemaWork): string {
  const keys = orAbsent(() => objectKeys(schema, schema, new Set(), 0, work));
  if (!keys) return `unknown${COMPACT_DISCOVERY_TRUNCATION}`;
  const required = new Set(keys.required);
  const ordered = [
    ...keys.properties.filter((key) => required.has(key)),
    ...keys.properties.filter((key) => !required.has(key)),
  ];
  const parts: string[] = [];
  for (const key of ordered) {
    const part = `${JSON.stringify(key)}${required.has(key) ? "" : "?"}: unknown`;
    const candidate = `{ ${[...parts, part].join(", ")} }${COMPACT_DISCOVERY_TRUNCATION}`;
    if (schemaEncoder.encode(candidate).length > MAX_COMPACT_DISCOVERY_SCHEMA_BYTES) {
      break;
    }
    parts.push(part);
  }
  if (parts.length === 0 && ordered.length > 0) {
    return `unknown${COMPACT_DISCOVERY_TRUNCATION}`;
  }
  return `{ ${parts.join(", ")} }${COMPACT_DISCOVERY_TRUNCATION}`;
}

/**
 * Render the schema shape carried by search results.
 *
 * Search is a routing step, so repeated property prose does not earn its
 * context cost there. Required inputs render first, and the result has a hard
 * UTF-8 budget; exact JSON and the prose-rich compact rendering remain
 * available through the existing full retrieval paths.
 */
export function compactDiscoverySchema(schema: JsonSchema): CompactDiscoverySchema {
  const cached = compactDiscoverySchemas.get(schema);
  if (cached) return cached;
  const result = boundedCompactSchema(schema, false);
  compactDiscoverySchemas.set(schema, result);
  return result;
}

const typescriptDiscoveryTypes = new WeakMap<JsonSchema, CompactDiscoverySchema>();
const typescriptDescriptionTypes = new WeakMap<JsonSchema, CompactDiscoverySchema>();

function typescriptType(schema: JsonSchema, description: boolean): CompactDiscoverySchema {
  const cache = description ? typescriptDescriptionTypes : typescriptDiscoveryTypes;
  const cached = cache.get(schema);
  if (cached) return cached;
  const result = boundedCompactSchema(schema, description, true);
  cache.set(schema, result);
  return result;
}

export interface TypeScriptSignature {
  text: string;
  inputTruncated: boolean;
  outputTruncated: boolean;
}

const OBSERVED_OUTPUT_MARKER = "/* observed, not declared */ ";

/**
 * Render a tool as the function `connecta.call(address, args)` resolves to,
 * for an agent to read — never to execute: code mode still runs JavaScript.
 *
 * The input half comes from the declared input schema. The output half is the
 * declared output schema, else a passively observed shape carrying a leading
 * marker (runtime evidence is never presented as a contract), else `unknown`.
 * A zero-field input renders as the optional `args?: {}` that call accepts:
 * an MCP tool with no parameters rarely closes its schema, and reading its
 * open `Record<string, unknown>` as "pass anything" would invite guessing.
 */
export function typescriptSignature(
  input: JsonSchema,
  output: JsonSchema | undefined,
  options: { observed: boolean; description: boolean },
): TypeScriptSignature {
  const renderedInput = typescriptType(input, options.description);
  const renderedOutput = output ? typescriptType(output, options.description) : undefined;
  const args =
    renderedInput.text === "{}" || renderedInput.text === "Record<string, unknown>"
      ? "args?: {}"
      : `args: ${renderedInput.text}`;
  const result = renderedOutput ? `${options.observed ? OBSERVED_OUTPUT_MARKER : ""}${renderedOutput.text}` : "unknown";
  return {
    text: `(${args}) => Promise<${result}>`,
    inputTruncated: renderedInput.truncated,
    outputTruncated: renderedOutput?.truncated === true,
  };
}

function boundedCompactSchema(schema: JsonSchema, description: boolean, typescript = false): CompactDiscoverySchema {
  const work = new SchemaWork(description ? MAX_COMPACT_DESCRIPTION_SCHEMA_BYTES : MAX_COMPACT_DISCOVERY_SCHEMA_BYTES);
  const options: RenderOptions = {
    work,
    typescript,
    propertyDescriptions: description,
    requiredFirst: !description,
    enumByteLimit: description ? work.byteLimit : MAX_COMPACT_DISCOVERY_ENUM_BYTES,
    onEnumTruncated: () => {
      work.truncated = true;
    },
    renderConstraints: true,
    constraintByteLimit: description ? work.byteLimit : MAX_COMPACT_DISCOVERY_CONSTRAINT_BYTES,
    onConstraintTruncated: () => {
      work.truncated = true;
    },
  };
  try {
    const text = renderSchema(schema, schema, new Set(), 0, options);
    return { text, truncated: work.truncated };
  } catch (error) {
    if (error === schemaSizeExceeded && !description) {
      work.refs.clear();
      work.ungrouped.clear();
      try {
        return {
          text: renderSchema(schema, schema, new Set(), 0, {
            ...options,
            renderConstraints: false,
          }),
          truncated: true,
        };
      } catch {}
    }
    return { text: truncatedDiscoverySchema(schema, work), truncated: true };
  }
}

/** The property and required names a schema resolves to, or undefined. */
export interface SchemaObjectKeys {
  properties: string[];
  required: string[];
}

/**
 * Walk a schema the way renderSchema does — composing `allOf` and resolving
 * `$ref` against the root's `$defs`/`definitions` — and collect the top-level
 * property names it would render. A shallow `Object.keys(schema.properties)`
 * disagrees with the rendered compact schema for exactly the shapes real
 * connectors emit (a top-level `$ref` to a `$defs` entry, or the OpenAPI
 * "extend this base" `allOf`), which is worse than no metadata at all: it
 * reports an empty field list for a tool that plainly has fields.
 *
 * Returns undefined when the schema is not an object shape at all — a union,
 * array, enum, or unresolvable `$ref`. Absent metadata tells a caller to read
 * the rendered schema instead; an empty array would claim the tool takes no
 * fields.
 */
export function schemaObjectKeys(schema: JsonSchema | undefined): SchemaObjectKeys | undefined {
  if (!schema) return undefined;
  try {
    return objectKeys(schema, schema, new Set(), 0, new SchemaWork());
  } catch {
    return undefined;
  }
}

function mergedKeys(parts: readonly SchemaObjectKeys[]): SchemaObjectKeys | undefined {
  if (parts.length === 0) return undefined;
  return {
    properties: [...new Set(parts.flatMap((part) => part.properties))],
    required: [...new Set(parts.flatMap((part) => part.required))],
  };
}

function objectKeys(
  schema: unknown,
  defs: JsonSchema,
  seen: Set<string>,
  depth: number,
  work: SchemaWork,
): SchemaObjectKeys | undefined {
  work.visit();
  if (depth > 4) return undefined;
  if (schema === null || typeof schema !== "object") return undefined;
  const s = schema as Record<string, unknown>;

  if (Array.isArray(s.allOf)) {
    const own: Record<string, unknown> = Object.create(null);
    for (const key of propertyNames(s, work)) {
      if (key !== "allOf") own[key] = s[key];
    }
    const parts = declaresShape(own) ? [objectKeys(own, defs, seen, depth, work)] : [];
    for (const member of s.allOf) {
      const keys = objectKeys(member, defs, seen, depth + 1, work);
      if (!keys) return undefined;
      parts.push(keys);
    }
    return parts.every((part) => part !== undefined) ? mergedKeys(parts as SchemaObjectKeys[]) : undefined;
  }

  const reference = s.$ref ?? s.$dynamicRef;
  if (typeof reference === "string") {
    const rawName = refName(work.text(reference));
    const name = s.$ref === undefined ? rawName.replace(/^#/, "") : rawName;
    if (seen.has(name)) return undefined;
    const target = resolveDefinition(defs, name);
    if (target === undefined) return undefined;
    seen.add(name);
    const resolved = objectKeys(target, defs, seen, depth, work);
    seen.delete(name);
    return resolved;
  }

  if (Array.isArray(s.oneOf ?? s.anyOf)) return undefined;
  if (Array.isArray(s.enum)) return undefined;
  if (s.const !== undefined) return undefined;
  if (s.type === "array" || s.items || Array.isArray(s.prefixItems)) return undefined;
  if (s.type === "object" || s.properties) {
    const props = s.properties;
    if (props === null || Array.isArray(props) || typeof props !== "object") {
      return { properties: [], required: [] };
    }
    const properties = propertyNames(props as Record<string, unknown>, work);
    const declared = new Set(properties);
    return {
      properties,
      required: schemaRequired(s, work).filter((key) => declared.has(key)),
    };
  }
  return undefined;
}

function propertyNames(props: Record<string, unknown>, work: SchemaWork): string[] {
  const names: string[] = [];
  for (const name in props) {
    work.visit();
    if (Object.hasOwn(props, name)) names.push(work.text(name));
  }
  return names;
}

function schemaRequired(schema: Record<string, unknown>, work: SchemaWork): string[] {
  if (!Array.isArray(schema.required)) return [];
  const names: string[] = [];
  for (const key of schema.required) {
    work.visit();
    if (typeof key === "string") names.push(work.text(key));
  }
  return names;
}
