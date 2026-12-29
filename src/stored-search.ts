import type { ListToolsResult } from "@modelcontextprotocol/client";
import { hasInvalidHeaderDeclaration } from "./header-declarations.js";
import { indexedInput } from "./catalog.js";
import { MAX_CATALOG_CHUNK_BYTES, MAX_CATALOG_TOOLS } from "./catalog-limits.js";
import { sha256Hex } from "./bytes.js";
import { deepFreeze } from "./immutable-data.js";
import { secretDigester } from "./storage-digest.js";
import { type SentSecrets, sentSecretsForRequest } from "./sent-secrets.js";
import { markSearchTool, type ToolSchemas } from "./tool-safety.js";
import { CONNECTA_VERSION } from "./version.js";
import type { ConnectorCatalogPeek, ConnectorContext, KVStorage, ToolDef } from "./types.js";

const FORMAT = 1;
const TAG_START = "hmac:".length;
const TAG_UNITS = 24;
const MAX_KEPT_TAGS = 2_048;
const MAX_TAGGINGS = 16;
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;
const STORED_SEARCH_TTL_SECONDS = 48 * 60 * 60;

type ListedTool = ListToolsResult["tools"][number];

type StoredTool = [
  read: [
    name: string,
    title: string | 0,
    description: string | 0,
    annotations: ListedTool["annotations"] | 0,
    input: string[],
  ],
  schemas: string,
  start: number,
  end: number,
];

interface StoredSearch {
  fingerprint: string;
  tools: StoredTool[];
}

interface SealedSearch {
  mac: string;
  writtenAt: number;
  tags: string;
  body: string;
}

/** What checking or sealing a record needs of a request: its secret set and the deployment's key. */
interface Prover {
  secrets: SentSecrets;
  digest: (value: string) => Promise<string>;
}

/** A catalog as stored, and the tools a reader accepts from that text. */
interface ListedCatalog {
  fingerprint: string;
  text: string;
  tools: () => Promise<readonly ListedTool[] | undefined>;
}

export type PendingStoredSearch = { prover: Prover; storage: KVStorage; key: string } & (
  | { listed: ListedCatalog }
  | { tags: string; body: string }
);

const proverFor = (ctx: ConnectorContext): Prover => ({
  secrets: sentSecretsForRequest(ctx.requestScope ?? ctx),
  digest: secretDigester(ctx),
});

async function underTags<T>({ secrets, digest }: Prover, decide: (tags: string[]) => T): Promise<T | undefined> {
  const tag = async (credential: string) =>
    (await digest(JSON.stringify(["stored-search-credential", credential]))).slice(TAG_START, TAG_START + TAG_UNITS);
  for (let attempt = 0; attempt < MAX_TAGGINGS; attempt++) {
    const held = await secrets.credentialTags(tag);
    if (!held) return undefined;
    if (held.current()) return decide(held.tags);
  }
  return undefined;
}

const splitTags = (tags: string): string[] =>
  Array.from({ length: tags.length / TAG_UNITS }, (_, index) => tags.slice(index * TAG_UNITS, (index + 1) * TAG_UNITS));

function joinTags(held: readonly string[], earlier: readonly string[]): string {
  const now = new Set(held);
  const others = earlier.filter((tag) => !now.has(tag));
  return [...others.slice(Math.max(0, others.length + now.size - MAX_KEPT_TAGS)), ...now].join("");
}

const seal = ({ digest }: Prover, key: string, tags: string, body: string): Promise<string> =>
  digest(`${JSON.stringify(["stored-search", CONNECTA_VERSION, FORMAT, key])}\n${tags}\n${body}`);

function unframed(raw: string): SealedSearch | undefined {
  const parts: string[] = [];
  let from = 0;
  while (parts.length < 3) {
    const end = raw.indexOf("\n", from);
    if (end === -1) return undefined;
    parts.push(raw.slice(from, end));
    from = end + 1;
  }
  const [mac, writtenAt, tags] = parts as [string, string, string];
  return { mac, writtenAt: Number(writtenAt), tags, body: raw.slice(from) };
}

export const schemasDigest = async (tool: ToolSchemas): Promise<string> =>
  (await sha256Hex(JSON.stringify([tool.inputSchema ?? null, tool.outputSchema ?? null]))).slice(0, 40);

function searchTools({ tools }: StoredSearch, catalog: () => Promise<string | undefined>): ToolDef[] {
  let text: Promise<string | undefined> | undefined;
  return tools.map(([[name, title, description, annotations, input], schemas, start, end]) => {
    const tool = Object.freeze({
      name,
      ...(title === 0 ? {} : { title }),
      ...(description === 0 ? {} : { description }),
      ...(annotations === 0 || annotations === undefined ? {} : { annotations: Object.freeze(annotations) }),
    }) as ToolDef;
    const readSchemas = async (): Promise<ToolSchemas | undefined> => {
      const listed = (await (text ??= catalog()))?.slice(start, end);
      if (!listed) return undefined;
      const { inputSchema, outputSchema } = JSON.parse(listed) as ToolDef;
      const found = {
        ...(inputSchema === undefined ? {} : { inputSchema }),
        ...(outputSchema === undefined ? {} : { outputSchema }),
      };
      return (await schemasDigest(found)) === schemas ? deepFreeze(found) : undefined;
    };
    return markSearchTool(tool, { input, schemas, readSchemas });
  });
}

const readText = ({ tools }: StoredSearch): StoredTool[0][] => tools.map(([read]) => read);

/** The tools a stored record ranks, when this deployment and version sealed it for this catalog and
 * its text holds none of the request's credentials: those it names, or else as scanned now. Without
 * them, for any reason, the caller reads the catalog. */
export async function readStoredSearch(
  ctx: ConnectorContext,
  storage: KVStorage,
  key: string,
  raw: string,
  fingerprint: string,
  catalog: () => Promise<string | undefined>,
): Promise<ToolDef[] | undefined> {
  const prover = proverFor(ctx);
  const sealed = unframed(raw);
  if (!sealed || sealed.mac !== (await seal(prover, key, sealed.tags, sealed.body))) return undefined;
  const record = JSON.parse(sealed.body) as StoredSearch;
  if (record.fingerprint !== fingerprint) return undefined;
  const earlier = splitTags(sealed.tags);
  const named = new Set(earlier);
  const tags = await underTags(prover, (held) => {
    if (held.every((tag) => named.has(tag))) return sealed.tags;
    return prover.secrets.holdsNoneIn(readText(record)) ? joinTags(held, earlier) : undefined;
  });
  if (tags === undefined) return undefined;
  if (tags !== sealed.tags || !(Date.now() - sealed.writtenAt <= RENEW_AFTER_MS))
    wantStoredSearches(ctx).set(key, { prover, storage, key, tags, body: sealed.body });
  return searchTools(record, catalog);
}

const storable = (tools: readonly ListedTool[]): boolean =>
  tools.length <= MAX_CATALOG_TOOLS &&
  !tools.some((tool) => tool.name.endsWith("_api_search") || hasInvalidHeaderDeclaration(tool.inputSchema));

async function recordOf({ fingerprint, text, tools: accepted }: ListedCatalog): Promise<StoredSearch | undefined> {
  const listedTools = await accepted();
  if (!listedTools || !storable(listedTools)) return undefined;
  const tools: StoredTool[] = [];
  let end = 0;
  for (const tool of listedTools) {
    const listed = JSON.stringify(tool);
    const start = text.indexOf(listed, end);
    if (start === -1) return undefined;
    end = start + listed.length;
    const { name, title, description, annotations } = tool;
    tools.push([
      [name, title ?? 0, description ?? 0, annotations ?? 0, indexedInput(tool as ToolDef)],
      await schemasDigest(tool as ToolDef),
      start,
      end,
    ]);
  }
  return { fingerprint, tools };
}

export async function writeStoredSearch(entry: PendingStoredSearch): Promise<void> {
  const { prover, storage, key } = entry;
  let sealed: Pick<SealedSearch, "tags" | "body">;
  if ("listed" in entry) {
    const record = await recordOf(entry.listed);
    if (!record) return;
    const tags = await underTags(prover, (held) =>
      prover.secrets.holdsNoneIn(readText(record)) ? joinTags(held, []) : undefined,
    );
    if (tags === undefined) return;
    sealed = { tags, body: JSON.stringify(record) };
  } else sealed = entry;
  const { tags, body } = sealed;
  const raw = [await seal(prover, key, tags, body), Date.now(), tags, body].join("\n");
  if (new TextEncoder().encode(raw).byteLength > MAX_CATALOG_CHUNK_BYTES) return;
  await storage.set(key, raw, { ttlSeconds: STORED_SEARCH_TTL_SECONDS });
}

type RankedPeek = Pick<ConnectorCatalogPeek, "fetchedAt" | "expiresAt"> & { tools: readonly ToolDef[] };
const rankedPeeks = new WeakMap<ConnectorCatalogPeek, RankedPeek>();

/** Carries a ranked peek through a connector's `peekCatalog` as an expired one with no `tools` at
 * all, so whatever takes it, or a copy of it, for a listing fails instead of serving an empty one. */
export function carryRankedPeek(ranked: RankedPeek): ConnectorCatalogPeek {
  const peek = Object.freeze({ fetchedAt: 0, expiresAt: 0 }) as unknown as ConnectorCatalogPeek;
  rankedPeeks.set(peek, ranked);
  return peek;
}

export const rankedPeekOf = (peek: ConnectorCatalogPeek): RankedPeek | undefined => rankedPeeks.get(peek);

const pending = new WeakMap<object, Map<string, PendingStoredSearch>>();

/** An unscoped search asked for records here, so a catalog it goes on to read or publish whole gets one. */
export function wantStoredSearches(ctx: ConnectorContext): Map<string, PendingStoredSearch> {
  const identity = ctx.requestScope ?? ctx;
  let queued = pending.get(identity);
  if (!queued) pending.set(identity, (queued = new Map()));
  return queued;
}

export function queueStoredSearch(
  ctx: ConnectorContext,
  storage: KVStorage,
  key: string,
  listed: ListedCatalog,
): boolean {
  const queued = pending.get(ctx.requestScope ?? ctx);
  queued?.set(key, { prover: proverFor(ctx), storage, key, listed });
  return queued !== undefined;
}

export function takePendingStoredSearches(identity: object): PendingStoredSearch[] {
  const queued = [...(pending.get(identity)?.values() ?? [])];
  pending.delete(identity);
  return queued;
}
