import type { AccessTokensModule } from "./module-contracts.js";
import { decodeBase64, encodeBase64url, sha256Hex } from "./bytes.js";
import type { ResultBinding, StoredResultHeader } from "./result-access.js";
import { RESULT_LINK_TTL_SECONDS, resultKeys, resultLinkKeys } from "./storage/keys.js";
import type { ResultIdentity } from "./registry.js";
import { passesStashChecks } from "./result-seal.js";
import type { SentSecrets } from "./sent-secrets.js";
import type { AuthenticatedIdentity, KVStorage } from "./types.js";
import { isWellFormedText } from "./well-formed-text.js";

export const DOWNLOAD_TOOL = "download_result";
export const DOWNLOAD_PATH = "/download/";
export const MAX_FIELD_POINTER_CHARS = 1_024;

const TOKEN_BYTES = 32;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MAX_STARTS = 5;
const MAX_ACTIVE_TRANSFERS = 2;
const MAX_RETURNED_STARTS = 24;
const CLAIM_ATTEMPTS = 8;
const SLICE_BYTES = 64 * 1024;
const SELECTION_BUDGET_BYTES = 16 * 1024 * 1024;
const BASE64_SLICE_CHARS = 32 * 1024;

type RetainedResult = Extract<StoredResultHeader, { refused: false }>;

interface DownloadSelection {
  readonly field?: string | undefined;
  readonly base64?: boolean | undefined;
}

export interface DownloadCaller {
  readonly identity: AuthenticatedIdentity;
  readonly authenticated: boolean;
  readonly owner: ResultIdentity;
  readonly tokenRevision?: string | undefined;
}

interface TransferLease {
  readonly id: string;
  readonly untilMs: number;
}

export interface ResultLink extends DownloadSelection {
  readonly version: 1;
  readonly resultId: string;
  readonly bytes: number;
  readonly starts: number;
  readonly returned: number;
  readonly active: readonly TransferLease[];
  readonly expiresAtMs: number;
  readonly resultExpiresAtMs: number;
  readonly caller: DownloadCaller;
}

export class SelectionError extends Error {}
export class SelectionBusyError extends Error {}
export class PagingRequiredError extends Error {}

const selections = new Map<symbol, { bytes: number; until: number }>();

function reserveSelection(bytes: number, until: number): () => void {
  const now = Date.now();
  let held = 0;
  for (const [key, entry] of selections) {
    if (entry.until <= now) selections.delete(key);
    else held += entry.bytes;
  }
  if (held + bytes > SELECTION_BUDGET_BYTES) throw new SelectionBusyError("Other downloads are using the memory.");
  const key = Symbol();
  selections.set(key, { bytes, until });
  return () => void selections.delete(key);
}

const chunkCount = ({ total, chunkBytes }: RetainedResult) => Math.max(1, Math.ceil(total / chunkBytes));

async function readChunk(
  storage: KVStorage,
  id: string,
  header: RetainedResult,
  first: string,
  index: number,
): Promise<Uint8Array> {
  const encoded = index === 0 ? first : await storage.get(resultKeys.chunk(id, index));
  const expected = Math.min(header.chunkBytes, header.total - index * header.chunkBytes);
  const bytes = encoded === null ? undefined : decodeBase64(encoded);
  if (bytes?.length !== expected) throw new Error("A stored result chunk is missing or damaged.");
  return bytes;
}

function resolvePointer(document: unknown, pointer: string): unknown {
  if (pointer === "") return document;
  if (!pointer.startsWith("/") || /~(?![01])/.test(pointer))
    throw new SelectionError('field must be a JSON Pointer such as "/0/data".');
  let value = document;
  for (const token of pointer.slice(1).split("/")) {
    const key = token.replace(/~1/g, "/").replace(/~0/g, "~");
    const present =
      value !== null &&
      typeof value === "object" &&
      (!Array.isArray(value) || /^(?:0|[1-9]\d*)$/.test(key)) &&
      Object.hasOwn(value, key);
    if (!present) throw new SelectionError("field names nothing in this result.");
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function decodeOneBase64Value(text: string): Uint8Array {
  const body = text.replace(/={1,2}$/, "");
  const padding = text.length - body.length;
  const urlAlphabet = /[-_]/.test(body);
  if (
    /[^A-Za-z0-9+/_-]/.test(body) ||
    (urlAlphabet && /[+/]/.test(body)) ||
    body.length % 4 === 1 ||
    (padding > 0 && text.length % 4 !== 0)
  )
    throw new SelectionError(
      "This is not one unbroken base64 value. Line breaks, data: prefixes and other text are not decoded; download it without base64 and decode the file.",
    );
  const bytes = new Uint8Array(Math.floor((body.length * 3) / 4));
  let at = 0;
  for (let offset = 0; offset < body.length; offset += BASE64_SLICE_CHARS) {
    const slice = body.slice(offset, offset + BASE64_SLICE_CHARS);
    const binary = atob(urlAlphabet ? slice.replace(/-/g, "+").replace(/_/g, "/") : slice);
    for (let index = 0; index < binary.length; index++) bytes[at++] = binary.charCodeAt(index);
  }
  return bytes;
}

function select(stored: Uint8Array, { field, base64 }: DownloadSelection): Uint8Array {
  let text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stored);
  if (field !== undefined) {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      throw new SelectionError("This result is not JSON, so it has no fields. Download it without field.");
    }
    const value = resolvePointer(document, field);
    if (typeof value !== "string" || !isWellFormedText(value))
      throw new SelectionError("field must name a string value in this result.");
    text = value;
  }
  return base64 ? decodeOneBase64Value(text) : new TextEncoder().encode(text);
}

export interface DownloadBody {
  readonly bytes: number;
  readonly pieces: number;
  piece(index: number): Promise<Uint8Array>;
  release(): void;
}

export interface DownloadSource extends DownloadSelection {
  readonly storage: KVStorage;
  readonly resultId: string;
  readonly stored: string;
  readonly header: RetainedResult;
  readonly secrets: SentSecrets;
  readonly heldUntilMs: number;
}

export async function openDownloadBody(source: DownloadSource): Promise<DownloadBody> {
  const { storage, resultId, stored, header, secrets, heldUntilMs } = source;
  const first = stored.slice(header.bodyAt);
  const chunks = chunkCount(header);
  const whole: DownloadBody = {
    bytes: header.total,
    pieces: chunks,
    piece: (index) => readChunk(storage, resultId, header, first, index),
    release: () => {},
  };
  const selects = source.field !== undefined || source.base64 === true;
  if (!selects && secrets.idle()) return whole;
  if (header.total > SELECTION_BUDGET_BYTES) {
    const size = `This result is ${header.total} bytes, over the ${SELECTION_BUDGET_BYTES}-byte limit for`;
    throw selects
      ? new SelectionError(`${size} field and base64. Download it whole instead.`)
      : new PagingRequiredError(`${size} a download that must be checked for credentials. Page it instead.`);
  }
  const release = reserveSelection(header.total, heldUntilMs);
  try {
    const text = new Uint8Array(header.total);
    for (let index = 0; index < chunks; index++) text.set(await whole.piece(index), index * header.chunkBytes);
    if (
      !secrets.idle() &&
      !passesStashChecks(secrets, new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(text), "json")
    )
      throw new PagingRequiredError("This result contains a value that is now hidden. Page it instead.");
    if (!selects) {
      release();
      return whole;
    }
    const output = select(text, source);
    return {
      bytes: output.length,
      pieces: Math.max(1, Math.ceil(output.length / SLICE_BYTES)),
      piece: async (index) => output.slice(index * SLICE_BYTES, (index + 1) * SLICE_BYTES),
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

export function linkExpiry(binding: ResultBinding, now: number): number {
  return Math.min(now + RESULT_LINK_TTL_SECONDS * 1000, binding.expiresAtMs ?? 0);
}

export async function issueResultLink(
  storage: KVStorage,
  link: Omit<ResultLink, "version" | "starts" | "returned" | "active">,
): Promise<string> {
  const token = encodeBase64url(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
  const record: ResultLink = { version: 1, starts: 0, returned: 0, active: [], ...link };
  await storage.set(resultLinkKeys.link(await sha256Hex(token)), JSON.stringify(record), {
    expiresAtMs: link.expiresAtMs,
  });
  return token;
}

export interface StartedDownload {
  readonly link: ResultLink;
  finish(): Promise<boolean>;
  release(): Promise<void>;
  /** Releases a transfer that read nothing and gives its start back, a bounded number of times per link. */
  returnStart(): Promise<void>;
}

/** The revision of the agent token this caller holds; undefined for every other credential, null once it is not issued. */
export async function agentTokenRevision(
  accessTokens: Pick<AccessTokensModule, "slots"> | undefined,
  { agent, actor }: AuthenticatedIdentity,
): Promise<string | null | undefined> {
  if (agent === undefined || actor.kind !== "access_token") return undefined;
  const slot = (await accessTokens?.slots())?.find((candidate) => candidate.name === agent);
  return slot?.state === "issued" ? slot.revision : null;
}

export const isDownloadToken = (token: string): boolean => TOKEN.test(token);

/** Claims one start until `untilMs`; "busy" leaves the link as it was, and undefined means no such usable link. */
export async function startDownload(
  storage: KVStorage,
  token: string,
  untilMs: number,
): Promise<StartedDownload | "busy" | undefined> {
  const key = resultLinkKeys.link(await sha256Hex(token));
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
    const raw = await storage.get(key);
    if (raw === null) return undefined;
    const link = JSON.parse(raw) as ResultLink;
    if (link.version !== 1 || link.starts >= MAX_STARTS || Date.now() >= link.expiresAtMs) return undefined;
    const active = link.active.filter((lease) => lease.untilMs > Date.now());
    if (active.length >= MAX_ACTIVE_TRANSFERS) return "busy";
    const lease: TransferLease = { id: crypto.randomUUID(), untilMs };
    const started = JSON.stringify({
      ...link,
      starts: link.starts + 1,
      active: [...active, lease],
    } satisfies ResultLink);
    if (await storage.compareAndSet(key, raw, started, { expiresAtMs: link.resultExpiresAtMs }))
      return {
        link,
        finish: () => consumeLink(storage, key),
        release: () => releaseLease(storage, key, lease.id, false),
        returnStart: () => releaseLease(storage, key, lease.id, true),
      };
  }
  throw new Error("The download link is busy.");
}

async function releaseLease(storage: KVStorage, key: string, id: string, unused: boolean): Promise<void> {
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
    const raw = await storage.get(key);
    if (raw === null) return;
    const link = JSON.parse(raw) as ResultLink;
    const active = link.active.filter((lease) => lease.id !== id);
    if (active.length === link.active.length) return;
    const released = JSON.stringify({
      ...link,
      ...(unused && link.returned < MAX_RETURNED_STARTS
        ? { starts: link.starts - 1, returned: link.returned + 1 }
        : {}),
      active,
    } satisfies ResultLink);
    if (await storage.compareAndSet(key, raw, released, { expiresAtMs: link.resultExpiresAtMs })) return;
  }
}

async function consumeLink(storage: KVStorage, key: string): Promise<boolean> {
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
    const raw = await storage.get(key);
    if (raw === null) return false;
    if (await storage.compareAndSet(key, raw, null)) return true;
  }
  return false;
}
