import { Effect } from "effect";
import { operationActivity } from "./operation-activity.js";
import { SkillLookupError, SkillRequestError } from "./skills.js";
import { skillLookupRecovery, utilityRecovery } from "./utility-recovery.js";
import { META_ROUTES } from "./agent-routes.js";
import type { AgentRouteNames } from "./types.js";
import { toolError } from "./tool-error.js";
import { upwardStep } from "./upward.js";
import { utf8Length } from "./bytes.js";
import type { InputRequiredResult } from "@modelcontextprotocol/server";
import type { InvocationOutcome } from "./invocation.js";
import type { CatalogSearchPage, CatalogSearchResult } from "./catalog-service.js";
import type { DownstreamInputResult } from "./downstream-input-context.js";
import type { AuthorizeConnectorResult } from "./authorization-handoff.js";
import { authCall, authInvoke, authFlow, authMethod, authStorage, registerAuth } from "./auth/native.js";
import { registryProgram } from "./runtime/registry.js";
import { directResultCap, resultSizeMeta, toolMeta } from "./host-tool-meta.js";
import { runEdge, withDeadlineEffect } from "./runtime/run.js";
import { authorizationHandoff, authorizeConnector, bindAuthorizationHandoffs } from "./authorization-handoff.js";
import { bindMcpClient, type McpClientContext } from "./mcp-client-context.js";
import type { AuthElicitation } from "./auth-elicitation.js";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { CONFIG_DEFAULTS } from "./config-defaults.js";
import * as z from "zod";
import type { ActivityCallSource, ActivityRequestContext } from "./activity.js";
import { advertisedInputSchema } from "./advertised-schema.js";
import {
  boundedDiscoveryText,
  CatalogService,
  DiscoveryPolicyError,
  flatSearchResult,
  MAX_DESCRIBE_ADDRESSES,
  MAX_DISCOVERY_RESULT_BYTES,
  MAX_INLINE_DISCOVERY_BYTES,
  MAX_SEARCH_LIMIT,
} from "./catalog-service.js";
import type { DeferredWork } from "./connector-scope.js";
import { resolveDiscoveryConcurrency } from "./concurrency.js";
import {
  boundedEchoText,
  clipText,
  ConnectorCallError,
  MAX_TOOL_ERROR_BYTES,
  msg,
  type CallErrorDetails,
} from "./errors.js";
import { failureRecord, logFailure } from "./operator-record.js";
import { RESULT_ENVELOPE_V4, type HeldResults } from "./result-seal.js";
import { guardExecuteResultValue, MAX_EXECUTE_RESULT_CHARS, serializeResultText } from "./executor-result.js";
import { InvocationService, type InvocationTiming } from "./invocation.js";
import {
  isValidMaxResultBytes,
  MIN_MAX_RESULT_BYTES,
  resolveMaxResultBytes,
  type ProgramResultDependency,
  type RegistryView,
  type ResultIdentity,
} from "./registry.js";
import { connectorAccount, connectorList, hasConnectorGuides, SkillsRegistry } from "./skills.js";
import { DEFAULT_PROBE_TIMEOUT_MS, dispatchFloorMs, normalizeTimeoutMs } from "./timeout.js";
import { isWriteLike } from "./tool-safety.js";
import { AUTHORIZE_OUTPUT, SEARCH_OUTPUT, withinOutputSchema } from "./meta-output.js";
import { RESULT_TTL_SECONDS, resultKeys } from "./storage/keys.js";
import { agentOutputOperations, sentSecretsForRequest, type SentSecrets } from "./sent-secrets.js";
import { captureDownstreamInput } from "./downstream-input.js";
import type { ResolvedCatalogTool } from "./catalog-service.js";
import type { ConnectorAccount, Logger, ToolDef } from "./types.js";
import {
  PROGRAM_RESULT_INLINE_BYTES,
  PROGRAM_RESULT_PAGE_BYTES,
  PROGRAM_RESULT_WIRE_BYTES,
  type ProgramResultHandle,
} from "./program-result.js";
import { previewResult, type ResultPreview } from "./result-preview.js";
import type { NativeCallRoute } from "./native-tools.js";

export { MAX_DESCRIBE_ADDRESSES, MAX_DISCOVERY_RESULT_BYTES, MAX_INLINE_DISCOVERY_BYTES, MAX_SEARCH_LIMIT };

interface TextContent {
  type: "text";
  text: string;
}
export interface ToolResult {
  // See documentation/meta-tools.md#result-representation for why both forms
  // travel together and when text may differ from structuredContent.
  content: TextContent[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  [x: string]: unknown;
}

const enc = new TextEncoder();
// Each page is a slice of payload bytes, so a leading U+FEFF is data.
const dec = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });

export function jsonResult(obj: unknown, text = JSON.stringify(obj)): ToolResult {
  return {
    content: [{ type: "text", text }],
    ...(obj !== null && typeof obj === "object" && !Array.isArray(obj)
      ? { structuredContent: obj as Record<string, unknown> }
      : {}),
  };
}

function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function resultError(message: string): ToolResult {
  return toolError(utilityRecovery("invalid_args", message));
}

function discoveryErrorResult(error: DiscoveryPolicyError): ToolResult {
  return toolError({ code: error.code, message: error.message, retryable: false });
}

const discoveryResult = function (operation: () => unknown | Promise<unknown>, hint: string) {
  return authFlow<ToolResult>(function* () {
    try {
      const value = yield* upwardStep(authCall<unknown>(operation, []));
      const text = boundedDiscoveryText(value, hint);
      const result = jsonResult(value, text);
      const bytes = enc.encode(JSON.stringify(result)).length;
      if (bytes > MAX_DISCOVERY_RESULT_BYTES) {
        throw new DiscoveryPolicyError(
          "result_too_large",
          `Discovery result is ${bytes} UTF-8 bytes, over the ${MAX_DISCOVERY_RESULT_BYTES}-byte ceiling. ${hint}`,
        );
      }
      return result;
    } catch (err) {
      if (err instanceof DiscoveryPolicyError) {
        return discoveryErrorResult(err);
      }
      throw err;
    }
  });
};

/** True if `b` is a UTF-8 continuation byte (0b10xxxxxx). */
function isContinuationByte(b: number | undefined): boolean {
  return b !== undefined && (b & 0xc0) === 0x80;
}

/** Smallest accepted `connecta.result` byte offset. */
const MIN_RESULT_OFFSET = 0;

/** Whole-byte offset accepted by the result representation documented in
 * documentation/meta-tools.md#result-representation. */
function isValidResultOffset(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_RESULT_OFFSET;
}

/**
 * Move a byte `offset` back to the nearest UTF-8 codepoint boundary in
 * `[0, offset]`, so decoding from it never starts mid-character (which emits
 * U+FFFD for the severed tail).
 *
 * Backwards, never forwards: re-serving a few bytes the caller already has is
 * recoverable, silently skipping the rest of a character is not. Offsets the
 * server itself produced (`nextOffset`) are already boundaries and come back
 * unchanged, so this only moves an offset a client computed on its own.
 * An offset at or past `bytes.length` is left alone — there is no
 * character there to split.
 */
function alignStartToCharBoundary(bytes: Uint8Array, offset: number): number {
  let o = offset;
  while (o > 0 && isContinuationByte(bytes[o])) o--;
  return o;
}

/** End boundary for UTF-8-safe, forward-progressing result pages. See
 * documentation/meta-tools.md#result-representation. */
function alignEndToCharBoundary(bytes: Uint8Array, offset: number, end: number, total: number): number {
  if (end >= total) return total;
  // A window that reaches no further than `offset` yields no bytes and no
  // progress; widen it to one byte and let the codepoint walk below finish it.
  const wanted = Math.max(end, offset + 1);
  let e = wanted;
  while (e > offset && isContinuationByte(bytes[e])) e--;
  if (e === offset) {
    // Window is narrower than the codepoint at `offset`; take the whole thing.
    e = wanted;
    while (e < total && isContinuationByte(bytes[e])) e++;
  }
  return e;
}

/** Every readable stash carries host-admitted bindings; older entries fail closed. */
const RESULT_ENVELOPE_V4_HEADER = /^connecta-result-v4:([A-Za-z0-9+/=]+):(\d+):(\d+):(\d+):/;
const RESULT_REFUSED_V4_HEADER = /^connecta-result-refused-v4:([A-Za-z0-9+/=]+):$/;

export type { ProgramResultDependency } from "./registry.js";

export type ResultReadStage = "result storage" | "access validation";

interface ResultBinding {
  identity: ResultIdentity;
  baseUrl: string;
  connector?: string;
  tool?: string;
  classification: "read" | "write";
  program?: ProgramResultDependency[];
}

/**
 * Smallest chunk of result text stored under one key. A multiple of three so
 * every chunk's base64 stands alone and a byte offset inside it lands on a
 * whole quad, and about twice the 24,000-byte default page so a default page
 * reads one or two chunks rather than dozens.
 */
const RESULT_CHUNK_BYTES = 49_152;

/**
 * Keys one stashed result may occupy. Chunking trades write count for read
 * count, and both are real: every chunk is a storage write at stash time, and
 * a SQL store commits one row per write. Above roughly 1.5 MB the
 * chunks widen instead of multiplying, so a result costs a bounded number of
 * writes and a page still reads a small fraction of it.
 */
const RESULT_MAX_CHUNKS = 32;

/** Chunk width for a result of `totalBytes`, always a multiple of three. */
function resultChunkBytes(totalBytes: number): number {
  return Math.max(RESULT_CHUNK_BYTES, Math.ceil(totalBytes / RESULT_MAX_CHUNKS / 3) * 3);
}

const isBinary = (item: unknown) => ArrayBuffer.isView(item) || item instanceof ArrayBuffer;

/**
 * JSON text, and whether a binary value went into it: as written (the holder's value, before
 * any toJSON) or as a toJSON returned it. Whatever JSON makes of one, redaction checks its bytes
 * only while they are binary. Text results have no binary values to lose.
 */
function serializedWithBinary(value: unknown): { text: string; binary: boolean } {
  let binary = false;
  const text = JSON.stringify(value, function (this: Record<string, unknown>, key: string, item: unknown) {
    binary ||= isBinary(this[key]) || isBinary(item);
    return item;
  });
  return { text: text === undefined ? String(value) : text, binary };
}

/**
 * Give back a stash nothing can name any more; its layout follows from its size. Sealing
 * writes a header for whatever the ledger still holds, so the id leaves the ledger first.
 * Once sealing has begun it owns the entry, which keeps its charge until it expires.
 */
export function releaseStashedResult(
  registry: RegistryView,
  held: HeldResults | undefined,
  id: string,
  totalBytes: number,
): Effect.Effect<void, unknown> {
  return Effect.suspend(() =>
    held && !held.discard(id)
      ? Effect.void
      : registryProgram(
          registry,
          "releaseResult",
          id,
          Math.max(1, Math.ceil(totalBytes / resultChunkBytes(totalBytes))),
        ),
  );
}

/**
 * Base64 of `bytes`, in three-byte-aligned batches so the argument list of one
 * spread never grows with the result. Alignment matters: an unaligned batch
 * would pad mid-stream and the concatenation would no longer decode.
 */
function base64Of(bytes: Uint8Array): string {
  let out = "";
  for (let offset = 0; offset < bytes.length; offset += 12_288) {
    out += btoa(String.fromCharCode(...bytes.subarray(offset, offset + 12_288)));
  }
  return out;
}

// --- result-size guard + connecta.result (feature 1) ---------------------------

/**
 * The one serialization every result guard measures, stashes, and pages: JSON
 * text for whatever JSON can represent, and `String(value)` for the returns
 * JSON renders as `undefined` — a handler that returns nothing, a function, or
 * a Symbol. `null` needs no special case; JSON renders it as `"null"`.
 *
 * Shared by `guardText`, `guardValue`, and execute_code's `guardResultValue` so
 * the three give one answer to the same question. A value JSON cannot serialize
 * at all (a BigInt) still throws, as before, and is reported as a failure.
 */
interface ResultStash {
  secrets?: SentSecrets;
  /** Route names the notice's text uses: the request's surface. */
  routes: AgentRouteNames;
  set: RegistryView["stashResult"];
  binding: ResultBinding;
  warn: () => void;
  /**
   * The call was not explicitly read-only, so it may have changed something
   * downstream. Its notice says the call already ran: an agent that cannot see
   * a write's result must page it, never repeat the write to look again.
   */
  write: boolean;
  /** The call's effective inline cap; recorded so its pages obey it too. */
  cap: number;
  /**
   * A native endpoint without execute_code pages through its `read_result`
   * tool; everywhere else paging is `connecta.result` inside execute_code.
   */
  pagingTool?: "read_result";
  /** `execute.maxResultChars` of the program that runs nextAction. Default 24_000. */
  programChars?: number;
  /** `execute.maxHostCalls` of a program that loops over this result. Default 20. */
  programHostCalls?: number;
  /**
   * A program's result: the run seals it at its end, so its header waits in `results`.
   * `passed` is the secret set's revision from before the bytes were checked.
   */
  held?: { results: HeldResults; passed: number; format: "json" | "text"; binary: boolean };
  /** A program return no larger than this is offered whole, to reduce, in nextAction. */
  readBytes?: number;
  /**
   * The tool that runs a preview's program on this surface; without one a read
   * past its cap keeps its first bytes. A paging tool does not stand in: the rows
   * a preview leaves out could only be read a page at a time, the route that lost
   * the answer in documentation/meta-tools.md#result-representation.
   */
  programTool?: string;
}

/** Calls a whole-result loop leaves the program, so it can also act on what it finds. */
const LOOP_SPARE_HOST_CALLS = 2;

/** A running program's `execute.maxHostCalls`, and how many of them remain. */
interface ProgramHostCalls {
  max: number;
  left: number;
}

/**
 * Host calls to read every page of a retained result at the default page size.
 * A page can stop up to three bytes short to keep a character whole, so the
 * count assumes every one does.
 */
const resultPages = (cap: number, totalBytes: number) =>
  Math.ceil(totalBytes / Math.max(1, Math.min(cap, PROGRAM_RESULT_PAGE_BYTES) - 3));

/** Whether a program with this many calls left can walk every page of a retained result. */
const loopFits = (cap: number, totalBytes: number, calls: number) =>
  resultPages(cap, totalBytes) + LOOP_SPARE_HOST_CALLS <= calls;

/**
 * A read handle's advice, sized to the calls its program has left. Overrunning
 * them ends the run and discards everything it read, so a result that can't fit
 * pages across programs, which carry the offset and reduction between them.
 */
function readHandleHint(id: string, cap: number, totalBytes: number, calls: ProgramHostCalls): string {
  if (loopFits(cap, totalBytes, calls.left))
    return "Loop connecta.result(handle, { offset }) until !hasMore, setting offset to nextOffset.";
  return `Needs up to ${resultPages(cap, totalBytes)} host calls; this program has ${calls.left} left, and overrunning returns nothing. Call connecta.result(${JSON.stringify(id)}, { offset }) at most ${Math.max(0, calls.left - LOOP_SPARE_HOST_CALLS)} times here and ${Math.max(1, calls.max - LOOP_SPARE_HOST_CALLS)} per new program, return your reduction and nextOffset, and continue from both within ${RESULT_TTL_SECONDS / 60} minutes.`;
}

/**
 * The page a notice's nextAction asks a program to read: it fits the program's
 * return even if every byte escapes to six JSON characters, with room for the
 * page envelope, and never asks for more than the stash or bridge will serve.
 */
function programPageBytes(results: ResultStash): number {
  const fits = Math.floor(((results.programChars ?? MAX_EXECUTE_RESULT_CHARS) - 1024) / 6);
  return Math.max(4, Math.min(fits, results.cap, PROGRAM_RESULT_PAGE_BYTES));
}

/** A retained result its run could not seal: a typed answer, and repeating this page cannot help. */
function resultNotRetained(write: boolean, id: string): CallErrorDetails {
  const label = `"${boundedEchoText(id, 96)}"`;
  return write
    ? {
        code: "result_not_retained",
        message: `Result ${label} is not retrievable: it was not retained past the run that produced it. ${WRITE_ALREADY_RAN}`,
        retryable: false,
        nextAction: {
          action: "recover_result",
          purpose: "Read the write's target for its outcome, or report the missing output. Never repeat the write.",
        },
      }
    : {
        code: "result_not_retained",
        message: `Result ${label} was not retained past the run that produced it. Rerun the read for a fresh result.`,
        retryable: false,
        nextAction: { action: "recover_result", purpose: "Rerun the read in a new call or program." },
      };
}

/** nextAction for a whole read: runs as written, and is meant to be edited first. */
const reduceWhole = (id: string, results: ResultStash) =>
  `async () => { const { data } = await connecta.result(${JSON.stringify(id)}, { all: true }); return /* reduce data to what you need */ JSON.stringify(data).slice(0, ${programPageBytes(results)}); }`;

/** Opens a write's notice, ahead of any paging instruction. */
const WRITE_ALREADY_RAN = "This write already ran: do not call it again to see its result.";

/** UTF-8 cannot represent lone UTF-16 surrogates without changing them. */
function isWellFormedText(text: string): boolean {
  const native = (String.prototype as { isWellFormed?: (this: string) => boolean }).isWellFormed;
  if (native) return native.call(text);
  for (let at = 0; at < text.length; at++) {
    const unit = text.charCodeAt(at);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++at);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

/**
 * How the inline preview relates to what `connecta.result` pages: a byte prefix of
 * it, so paging continues where the preview stops; a readable rendering of a
 * different stashed text (several text blocks, whose envelope pages from 0);
 * or no preview at all.
 */
type PreviewShape = { kind: "prefix"; bytes: number } | { kind: "text-of-envelope" } | { kind: "none" };

/**
 * Offers a read the route meta-tools.md prefers for finding something in it:
 * repeat the call inside a program and reduce it there. Paging comes second,
 * for reading the whole thing. Led by paging alone, the eval's weakest model
 * read a 185 KB log in eight pages, skipped the range holding the answer, and
 * reported the decoy near the top instead. A write never gets this: repeating
 * it is the one thing its notice forbids.
 */
const readReduceFirst = (routes: AgentRouteNames) =>
  `To find something specific, repeat this read inside ${routes.program} with connecta.call and filter or search the result there, returning only what matters`;

function pagingHint(results: ResultStash, id: string, totalBytes: number, preview: PreviewShape): string {
  if (results.readBytes !== undefined && totalBytes <= results.readBytes)
    return `${results.write ? WRITE_ALREADY_RAN + " " : ""}Read this completed return with connecta.result(id, { all: true }) inside ${results.routes.program} and reduce it, as nextAction does.`;
  if (results.pagingTool === "read_result") {
    const shown =
      preview.kind === "prefix"
        ? `Bytes 0-${preview.bytes} of ${totalBytes} follow; page the rest`
        : preview.kind === "text-of-envelope"
          ? `Its text follows; page the full ${totalBytes}-byte content array as JSON`
          : `Page all ${totalBytes} bytes`;
    return `${results.write ? WRITE_ALREADY_RAN + " " : ""}${shown} with read_result using nextAction.`;
  }
  if (!results.write) {
    if (results.binding.program)
      return `filter/map/slice data inside ${results.routes.program} and return only what you need; page this completed return with connecta.result using nextAction.`;
    const [shown, full] =
      preview.kind === "prefix"
        ? [`Bytes 0-${preview.bytes} of ${totalBytes} follow.`, "to read it in full, page the rest"]
        : preview.kind === "text-of-envelope"
          ? ["Its text follows.", `to read the full ${totalBytes}-byte content array as JSON, page it`]
          : [`The result is ${totalBytes} bytes.`, "to read it in full, page it"];
    // Stop fetching again when one program can reach every retained byte: the reduction
    // still sees the whole value, and the downstream is asked only once. Beyond that the
    // loop would end in budget_exceeded with nothing returned, so a program repeats the read.
    if (loopFits(results.cap, totalBytes, results.programHostCalls ?? CONFIG_DEFAULTS.execute.maxHostCalls))
      return `${shown} The full result is retained for ${RESULT_TTL_SECONDS / 60} minutes. To find something in it, loop connecta.result(${JSON.stringify(id)}, { offset }) from offset 0 until !hasMore, setting offset to nextOffset, in one ${results.routes.program} program; filter there and return the matches. To read on, run nextAction.`;
    return `${shown} ${readReduceFirst(results.routes)}; ${full} with connecta.result using nextAction.`;
  }
  const body =
    preview.kind === "prefix"
      ? `Bytes 0-${preview.bytes} of ${totalBytes} follow; page the rest with connecta.result using nextAction.`
      : preview.kind === "text-of-envelope"
        ? `Its text follows; page the full ${totalBytes}-byte content array as JSON with connecta.result using nextAction.`
        : `Page all ${totalBytes} bytes with connecta.result using nextAction.`;
  return `${WRITE_ALREADY_RAN} ${body}`;
}

/**
 * Stash a completed result and describe it with a notice that leads whatever
 * the caller returns, or a notice without a paging route when stashing fails.
 *
 * The notice goes first because clients cut oversized results from the end:
 * Claude Code keeps the first 2,000 characters of a result it spills to disk,
 * and a notice at the tail never reached the agent (see
 * documentation/meta-tools.md#result-representation). It is one compact JSON
 * line with no raw newline, so the preview starts after the first `\n`.
 */

const stashResult = function (bytes: Uint8Array, results: ResultStash, preview: PreviewShape, rawText?: string) {
  return authFlow<
    | {
        truncated: boolean;
        totalBytes: number;
        hint: string;
        resultId?: never;
        nextOffset?: never;
        nextAction?: never;
      }
    | {
        truncated: boolean;
        resultId: string;
        totalBytes: number;
        hint: string;
        nextOffset: number;
        nextAction:
          | { tool: string; arguments: { id: string; offset: number; code?: never } }
          | { tool: string; arguments: { code: string; id?: never; offset?: never } };
      }
  >(function* () {
    const totalBytes = bytes.length;
    // Direct pages promise offsets into the original UTF-8 text. JSON-escaping
    // raw text would change that contract; never stash the encoder's replacement
    // characters as if they were the completed call's output.
    if (rawText !== undefined && !isWellFormedText(rawText))
      return {
        truncated: true,
        totalBytes,
        hint: `${results.write ? WRITE_ALREADY_RAN + " " : ""}Paging is unavailable: text contains unpaired surrogates and can't be paged as text; request the value as JSON (value mode or a JSON-returning call) to recover it.`,
      };
    const id = crypto.randomUUID();
    try {
      // Base64 permits byte-range decoding, and splitting the envelope across
      // keys keeps a page's storage read proportional to the page instead of to
      // the whole result. Chunk 0 carries the header; the connecta.result
      // reader below maps a byte offset back to chunk index and base64 quad.
      const chunkBytes = resultChunkBytes(totalBytes);
      const binding = base64Of(enc.encode(JSON.stringify(results.binding)));
      const head = `${RESULT_ENVELOPE_V4}${binding}:${totalBytes}:${chunkBytes}:${results.cap}:`;
      const chunks = [head];
      for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        const chunk = base64Of(bytes.subarray(offset, offset + chunkBytes));
        if (offset === 0) chunks[0] += chunk;
        else chunks.push(chunk);
      }
      const held = results.held;
      // Taken before the booking, so a held header can never outlive the chunks it describes.
      const expiresAtMs = Date.now() + RESULT_TTL_SECONDS * 1000;
      if (held && !held.results.accepts()) throw new Error("The run already sealed its results");
      const stashed = yield* upwardStep(
        authInvoke<boolean>(results, "set", [id, chunks, RESULT_TTL_SECONDS, ...(held ? [{ holdFirst: true }] : [])]),
      );
      if (!stashed) throw new Error("Result stash capacity exhausted");
      if (
        held &&
        !held.results.add({
          id,
          binding,
          total: totalBytes,
          chunkBytes,
          cap: results.cap,
          first: chunks[0]!.slice(head.length),
          chunks: chunks.length,
          passed: held.passed,
          format: held.format,
          binary: held.binary,
          write: results.binding.classification === "write",
          expiresAtMs,
        })
      )
        throw new Error("The run already sealed its results");
    } catch {
      // Paging is advisory after a completed call, including an approved write.
      // Neither backend prose nor a retry hint belongs in this successful result.
      try {
        results.warn();
      } catch {
        // Logging cannot change the call either.
      }
      return {
        truncated: true,
        totalBytes,
        hint: results.write
          ? `Paging is unavailable. ${WRITE_ALREADY_RAN}`
          : results.pagingTool
            ? "Paging is unavailable."
            : `Paging is unavailable. Use ${results.routes.program} to reduce read-only results before returning them.`,
      };
    }
    return {
      truncated: true,
      resultId: id,
      totalBytes,
      hint: pagingHint(results, id, totalBytes, preview),
      nextOffset: preview.kind === "prefix" ? preview.bytes : 0,
      nextAction:
        results.pagingTool === "read_result"
          ? {
              tool: "read_result",
              arguments: { id, offset: preview.kind === "prefix" ? preview.bytes : 0 },
            }
          : {
              tool: results.routes.program,
              // A byte may cost six JSON characters when escaped. Leave room for the
              // result id, page counters, and continuation metadata in the returned page.
              arguments: {
                code:
                  results.readBytes !== undefined && totalBytes <= results.readBytes
                    ? reduceWhole(id, results)
                    : `async () => await connecta.result(${JSON.stringify(id)}, { offset: ${preview.kind === "prefix" ? preview.bytes : 0}, maxBytes: ${programPageBytes(results)} })`,
              },
            },
    };
  });
};

/**
 * Takes the redacted bytes of a value the guest will reconstruct whole in this request,
 * and returns the handle to present for them; undefined stashes them instead.
 */
export type KeepTransfer = (bytes: Uint8Array, format: "json" | "text") => ProgramResultHandle | undefined;

/** Program calls use the direct-call envelope, ledger, expiry and authority. */
export function pageProgramResult(
  registry: RegistryView,
  baseUrl: string,
  resolved: ResolvedCatalogTool,
  value: unknown,
  format: "json" | "text",
  secrets: SentSecrets,
  requestScope: object,
  hostCalls: ProgramHostCalls,
  wireBytes = PROGRAM_RESULT_WIRE_BYTES,
  routes: AgentRouteNames = META_ROUTES,
  held?: HeldResults,
  readBytes?: number,
  keep?: KeepTransfer,
): Promise<{ data: unknown; format: "json" | "text" } | ProgramResultHandle> {
  return runEdge(
    pageProgramResultNative(
      registry,
      baseUrl,
      resolved,
      value,
      format,
      secrets,
      requestScope,
      hostCalls,
      wireBytes,
      routes,
      held,
      readBytes,
      keep,
    ),
  );
}
const pageProgramResultNative = /* @__PURE__ */ registerAuth(
  pageProgramResult,
  function (
    registry: RegistryView,
    baseUrl: string,
    resolved: ResolvedCatalogTool,
    value: unknown,
    format: "json" | "text",
    secrets: SentSecrets,
    requestScope: object,
    hostCalls: ProgramHostCalls,
    wireBytes: number = PROGRAM_RESULT_WIRE_BYTES,
    routes: AgentRouteNames = META_ROUTES,
    held?: HeldResults,
    readBytes?: number,
    keep?: KeepTransfer,
  ) {
    return authFlow<{ data: unknown; format: "json" | "text" } | ProgramResultHandle>(function* () {
      const passed = held?.secrets.revision ?? 0;
      const data = secrets.redact(value);
      const wire = JSON.stringify({ data, format, ...connectorAccount(resolved.connector) });
      // Count, never encode: an oversized result would be copied whole just to measure it.
      if (utf8Length(wire, wireBytes) <= wireBytes) return Object.freeze({ data, format });
      const serialized = format === "text" ? { text: String(data), binary: false } : serializedWithBinary(data);
      const text = secrets.text(serialized.text);
      const bytes = enc.encode(text);
      const rebuildable = text === serialized.text && (format === "json" || isWellFormedText(text));
      const kept = keep && rebuildable && bytes.length <= PROGRAM_RESULT_INLINE_BYTES ? keep(bytes, format) : undefined;
      if (kept) return kept;
      const write = resolved.definition.classification !== "read";
      const cap = resolveMaxResultBytes(resolved.connector.maxResultBytes, registry.maxResultBytes);
      const notice = yield* upwardStep(
        stashResult(
          bytes,
          {
            // Pages name the program route the run is on, listed wherever it runs.
            routes,
            binding: {
              identity: registry.resultIdentity(),
              baseUrl,
              connector: resolved.connector.id,
              tool: resolved.definition.name,
              classification: write ? "write" : "read",
            },
            write,
            cap,
            ...(held ? { held: { results: held, passed, format, binary: serialized.binary } } : {}),
            set: authMethod((id: string, chunks: string[], ttl: number, options?: { holdFirst?: boolean }) =>
              registryProgram(registry, "stashResult", id, chunks, ttl, options),
            ),
            warn: () =>
              logFailure(
                registry.contextFor(resolved.connector.id, baseUrl, requestScope).logger,
                "result paging unavailable",
                failureRecord({ connector: resolved.connector.id, tool: resolved.definition }),
              ),
          },
          { kind: "none" },
          format === "text" ? text : undefined,
        ),
      );
      return {
        format: "paged",
        valueFormat: format,
        ...(notice.resultId ? { resultId: notice.resultId } : {}),
        totalBytes: bytes.length,
        truncated: true,
        hint: notice.resultId
          ? readBytes !== undefined && bytes.length <= readBytes
            ? `${write ? `${WRITE_ALREADY_RAN} ` : ""}Read it whole with connecta.result(handle, { all: true }), then reduce it.`
            : write
              ? `${WRITE_ALREADY_RAN} Page this result with connecta.result(handle); do not repeat the call for output.`
              : readHandleHint(notice.resultId, cap, bytes.length, hostCalls)
          : notice.hint,
      };
    });
  },
);

/** Program returns share the direct stash, with all host-admitted call dependencies. */
export function guardProgramReturn(
  value: unknown,
  registry: RegistryView,
  baseUrl: string,
  dependencies: ProgramResultDependency[],
  secrets: SentSecrets,
  logger: Logger,
  maxChars: number,
  completedWrite: boolean,
  programChars?: number,
  held?: HeldResults,
  storeBy?: number,
  readBytes?: number,
  routes?: AgentRouteNames,
  program?: string,
): Promise<unknown> {
  return runEdge(
    guardProgramReturnNative(
      value,
      registry,
      baseUrl,
      dependencies,
      secrets,
      logger,
      maxChars,
      completedWrite,
      programChars,
      held,
      storeBy,
      readBytes,
      routes,
      program,
    ),
  );
}
const guardProgramReturnNative = /* @__PURE__ */ registerAuth(
  guardProgramReturn,
  function (
    value: unknown,
    registry: RegistryView,
    baseUrl: string,
    dependencies: ProgramResultDependency[],
    secrets: SentSecrets,
    logger: Logger,
    maxChars: number,
    completedWrite: boolean,
    programChars?: number,
    held?: HeldResults,
    // Stalled storage costs the paging, never the answer.
    storeBy?: number,
    readBytes?: number,
    routes: AgentRouteNames = META_ROUTES,
    program?: string,
  ) {
    return authFlow<unknown>(function* () {
      if (serializeResultText(value).length <= maxChars) return value;
      const passed = held?.secrets.revision ?? 0;
      const serialized = serializedWithBinary(value);
      const text = secrets.text(serialized.text);
      const bytes = enc.encode(text);
      const write = dependencies.some((dependency) => dependency.classification === "write");
      const cap = Math.min(
        registry.maxResultBytes,
        ...dependencies.map((dependency) =>
          resolveMaxResultBytes(
            dependency.access === "skill-source"
              ? undefined
              : registry.getConnector(dependency.connector)?.maxResultBytes,
            registry.maxResultBytes,
          ),
        ),
      );
      const results: ResultStash = {
        secrets,
        // A return names the program route the run is on, listed wherever it runs.
        routes,
        binding: {
          identity: registry.resultIdentity(),
          baseUrl,
          classification: write ? "write" : "read",
          program: dependencies,
        },
        write: completedWrite,
        cap,
        ...(programChars !== undefined ? { programChars } : {}),
        ...(readBytes !== undefined ? { readBytes } : {}),
        ...(held ? { held: { results: held, passed, format: "json" as const, binary: serialized.binary } } : {}),
        set: authMethod((id: string, chunks: string[], ttl: number, options?: { holdFirst?: boolean }) =>
          storeBy === undefined
            ? registryProgram(registry, "stashResult", id, chunks, ttl, options)
            : withDeadlineEffect(() => registryProgram(registry, "stashResult", id, chunks, ttl, options), {
                timeoutMs: Math.max(1, storeBy - Date.now()),
                timeoutError: new Error("Result storage did not answer."),
              }),
        ),
        warn: () => logFailure(logger, "result paging unavailable", failureRecord({})),
      };
      const notice = yield* upwardStep(stashResult(bytes, results, { kind: "none" }, text));
      // Put the entire recovery route ahead of the preview in both response forms.
      // A client retaining only the first 2,000 characters still sees the action.
      if (notice.resultId) {
        const base = { ...notice, totalChars: text.length, preview: "" };
        const budget = Math.max(0, maxChars - JSON.stringify(base).length);
        return { ...base, preview: escapedHeadOf(bytes, Math.min(512, budget)) };
      }
      const fallback = guardExecuteResultValue(secrets.redact(value), maxChars, notice.hint, program) as {
        truncated: true;
        preview: string;
        totalChars: number;
        hint: string;
      };
      return { truncated: true, totalChars: fallback.totalChars, hint: fallback.hint, preview: fallback.preview };
    });
  },
);

interface GuardedResult<T> {
  result: T;
  truncated: boolean;
}

/** The first `cap` bytes of `bytes`, ending on a character boundary. */
function headOf(bytes: Uint8Array, cap: number): Uint8Array {
  return bytes.subarray(0, alignEndToCharBoundary(bytes, 0, cap, bytes.length));
}

/** One text block: the notice line, then the preview. */
function noticeFirst(notice: object, preview: string): ToolResult {
  return {
    content: [{ type: "text", text: `${JSON.stringify(notice)}\n${preview}` }],
  };
}

/**
 * The view of a read past its cap, or undefined for its first bytes. A call that
 * may have written is never reshaped, whatever a deployment override calls it: its
 * result is its only copy, and repeating it to look again is forbidden (INV-9).
 */
function previewOf(text: string, bytes: Uint8Array, results: ResultStash, format: "json" | "text") {
  if (!results.programTool || results.write) return undefined;
  // The program this offers has to reach every byte within the run's host calls.
  if (!loopFits(results.cap, bytes.length, results.programHostCalls ?? CONFIG_DEFAULTS.execute.maxHostCalls))
    return undefined;
  return previewResult(text, format, results.cap);
}

/**
 * A preview's notice. It says what the body holds and what it leaves out, and
 * since a host may prompt for or refuse the program, what to do without it.
 */
function previewNotice(view: ResultPreview, id: string, totalBytes: number, tool: string) {
  return {
    truncated: true,
    resultId: id,
    totalBytes,
    ...view.fields,
    hint: `${view.shown} All of it is retained for ${RESULT_TTL_SECONDS / 60} minutes: run nextAction in ${tool}, editing its last line to ${view.noun === "rows" ? "filter, join or count the rows" : "search for what you need"}, instead of reading pages by hand. If ${tool} is refused or unavailable, the rest can't be read here: narrow this read with its own filter, limit or fields arguments, or say what was not read.`,
    nextOffset: 0,
    nextAction: {
      tool,
      arguments: {
        code: `async () => { let text = "", offset = 0, page; do { page = await connecta.result(${JSON.stringify(id)}, { offset }); text += page.text; offset = page.nextOffset; } while (page.hasMore); ${view.reduce} }`,
      },
    },
  };
}

/**
 * Return `text` as a single content block; if it exceeds `cap` bytes, stash the
 * full text and return a JSON truncation notice pointing at connecta.result,
 * followed by the first `cap` bytes. The preview is a byte prefix of what
 * pages, so the notice's next action continues where it stops. `bytes` is
 * `text` already encoded, so a caller that had to measure it to make this
 * decision doesn't encode it twice.
 */

const guardEncoded = function (
  text: string,
  bytes: Uint8Array,
  results: ResultStash,
  cap: number,
  format: "json" | "text",
) {
  return authFlow<GuardedResult<ToolResult>>(function* () {
    if (bytes.length <= cap) {
      return {
        result: { content: [{ type: "text", text }] },
        truncated: false,
      };
    }
    if (!isWellFormedText(text)) {
      const notice = yield* upwardStep(stashResult(bytes, results, { kind: "none" }, text));
      return { result: noticeFirst(notice, ""), truncated: true };
    }
    const head = headOf(bytes, cap);
    const notice = yield* upwardStep(
      stashResult(bytes, results, {
        kind: "prefix",
        bytes: head.length,
      }),
    );
    // A preview needs the retained copy its program reads, so a failed stash keeps the first bytes.
    const view = notice.resultId === undefined ? undefined : previewOf(text, bytes, results, format);
    if (view && notice.resultId !== undefined) {
      const shown = previewNotice(view, notice.resultId, bytes.length, results.programTool!);
      return { result: noticeFirst(shown, view.body), truncated: true };
    }
    return { result: noticeFirst(notice, dec.decode(head)), truncated: true };
  });
};

/** {@link guardEncoded} over a string that has not been measured yet. */

const guardText = function (text: string, results: ResultStash, cap: number, format: "json" | "text") {
  return authFlow<GuardedResult<ToolResult>>(function* () {
    // `JSON.stringify`'s type says `string` where its behavior says `string |
    // undefined`, so TypeScript alone does not keep a non-string out of here.
    // Normalizing at the door means the size check below always measures exactly
    // the text that is emitted, and no future caller can launder a non-string
    // through it the way issue #42 describes.
    const serialized: string = typeof text === "string" ? text : serializeResultText(text);
    const body = results.secrets?.text(serialized) ?? serialized;
    return yield* upwardStep(guardEncoded(body, enc.encode(body), results, cap, format));
  });
};

/** Store an oversized JSON value and replace it with a page handle. */

const guardValue = function (value: unknown, results: ResultStash, cap: number) {
  return authFlow<GuardedResult<unknown>>(function* () {
    const serialized = serializeResultText(value);
    const text = results.secrets?.text(serialized) ?? serialized;
    const bytes = enc.encode(text);
    if (bytes.length <= cap) return { result: results.secrets?.redact(value) ?? value, truncated: false };
    const notice = yield* upwardStep(stashResult(bytes, results, { kind: "none" }));
    return {
      result: notice.resultId
        ? notice
        : {
            ...notice,
            preview: escapedHeadOf(bytes, cap),
          },
      truncated: true,
    };
  });
};

/**
 * The longest head of `bytes` whose JSON string form fits `cap` bytes. Value
 * mode carries an unpageable preview inside its JSON envelope, where escaping
 * could double a quote-heavy head cut at `cap` bytes; a response that only
 * exists because paging failed must not be the one that breaks the cap.
 */
function escapedHeadOf(bytes: Uint8Array, cap: number): string {
  let limit = cap;
  for (;;) {
    const head = limit === 0 ? "" : dec.decode(headOf(bytes, limit));
    const escaped = enc.encode(JSON.stringify(head)).length;
    if (escaped <= cap || limit === 0) return head;
    limit = Math.max(0, Math.min(limit - 1, Math.floor((limit * cap) / escaped)));
  }
}

/**
 * Bound a downstream MCP `content` array by `cap`.
 *
 * A lone text block is measured, stashed, previewed, and paged as its text:
 * its envelope adds nothing but a wrapper and a second layer of JSON escaping.
 *
 * Anything else is measured as the serialized envelope — the same string that
 * gets stashed and paged, and the one that counts every block rather than only
 * the text ones. Measure the same representation that gets truncated and paged.
 *
 * Over the cap, what a client gets depends on whether a preview is usable.
 * Several text blocks preview as their text joined by newlines, while
 * connecta.result pages the envelope from offset 0, where the block boundaries
 * live. An envelope carrying non-text blocks is replaced by the notice alone:
 * the head of a half-written base64 image is of no use to anyone. Either way
 * the full envelope is stashed and pages through `connecta.result`.
 */

const guardContent = function (content: TextContent[], results: ResultStash, cap: number, format: "json" | "text") {
  return authFlow<GuardedResult<ToolResult>>(function* () {
    content = results.secrets?.redact({ content }).content ?? content;
    const only = content.length === 1 ? content[0] : undefined;
    if (only?.type === "text" && typeof only.text === "string") {
      const bytes = enc.encode(only.text);
      // Under the cap the block passes through untouched, annotations included.
      if (bytes.length <= cap) return { result: { content }, truncated: false };
      return yield* upwardStep(guardEncoded(only.text, bytes, results, cap, format));
    }
    let text: string;
    try {
      const serialized = JSON.stringify(content);
      text = results.secrets?.text(serialized) ?? serialized;
    } catch {
      // A block carrying a BigInt or a cycle cannot be serialized, so it cannot
      // be measured, stashed, or paged either — there is nothing this guard could
      // do with it. Pass it through as the old text-only measure did, rather than
      // turning a call that used to succeed into result_processing_failed.
      return { result: { content }, truncated: false };
    }
    const bytes = enc.encode(text);
    // Under the cap the downstream blocks pass through untouched, non-text ones
    // included, in their original order.
    if (bytes.length <= cap) {
      return { result: { content }, truncated: false };
    }
    if (content.every((b) => b.type === "text")) {
      const joined = enc.encode(content.map((b) => b.text).join("\n"));
      const notice = yield* upwardStep(stashResult(bytes, results, { kind: "text-of-envelope" }));
      return {
        result: noticeFirst(notice, dec.decode(headOf(joined, cap))),
        truncated: true,
      };
    }
    const notice = yield* upwardStep(stashResult(bytes, results, { kind: "none" }));
    return {
      result: { content: [{ type: "text", text: JSON.stringify(notice) }] },
      truncated: true,
    };
  });
};

// --- compact schema rendering (feature 3a) --------------------------------

// --- argument shapes -------------------------------------------------------

interface SearchArgs {
  query?: string;
  connector?: string;
  safety?: "readOnly" | "approvalRequired" | "all";
  limit?: number;
  offset?: number;
  fullDescriptions?: boolean;
  includeSchemas?: "compact" | "json" | "typescript";
}
type ResultMode = "mcp" | "value";
interface CallArgs {
  address: string;
  args?: Record<string, unknown>;
  resultMode?: ResultMode;
  timeoutMs?: number;
  /** Include connector/catalog/result-processing timing segments. */
  diagnostics?: boolean;
}
interface DestructiveCallArgs extends CallArgs {
  /** Short model-authored context for the host's approval UI; never downstream input. */
  reason?: string;
}
interface GetResultArgs {
  id: string;
  /** Zero-based fixed-width page; mutually exclusive with offset. */
  page?: number;
  /**
   * Byte offset to page from; a whole number >= 0, aligned back to the nearest
   * character boundary and reported as the response's `offset`. Defaults to 0.
   */
  offset?: number;
  /** Page size in bytes; a whole number >= 1. Defaults to the deployment cap. */
  maxBytes?: number;
}
interface AuthorizeArgs {
  connector: string;
  force?: boolean;
}
interface SkillArgs {
  name?: string;
  file?: string;
}

/**
 * Every meta-tool handler over a registry, one per registered tool. Exported for
 * direct testing; registerMetaTools() wires the six explicit tools onto an
 * McpServer. `opts.defaultToolTimeoutMs` supplies a deadline for calls that
 * don't carry one. (execute_code is registered separately by
 * registerExecuteTool, and builds its own services over the same registry.)
 *
 * What execute_code shares with these handlers is the services layer beneath
 * them — `CatalogService` and `InvocationService` — not the handlers, which no
 * in-program path calls.
 *
 * Deployment-wide result-size caps are read off the registry view rather than
 * passed in: `ConnectaConfig.calls.maxResultBytes` and its per-connector
 * override each have one runtime source of truth.
 */
export function createMetaTools(
  registry: RegistryView,
  baseUrl: string,
  opts: Parameters<typeof metaToolsForRequest>[2] = {},
) {
  return agentOutputOperations(
    (requestScope) => metaToolsForRequest(registry, baseUrl, { ...opts, requestScope }),
    opts.requestScope,
  );
}

function metaToolsForRequest(
  registry: RegistryView,
  baseUrl: string,
  opts: {
    /** Deadline applied when a call passes no `timeoutMs`. Off when unset. */
    defaultToolTimeoutMs?: number | undefined;
    /** `execute.watchdogMs`: no call's deadline runs past this, counted from `requestStartedAt`. */
    responseCeilingMs?: number | undefined;
    /** When the inbound request arrived. Otherwise the ceiling counts from each call. */
    requestStartedAt?: number | undefined;
    /** The endpoint refuses every write call and write page; search and describe list writes with `callable: false`. */
    readOnly?: boolean | undefined;
    /** Per-connector deadline for the search/describe probe fan-out. Default 30_000. */
    probeTimeoutMs?: number | undefined;
    /** Maximum simultaneous connector discovery operations. Default 4. */
    discoveryConcurrency?: number | undefined;
    activity?: ActivityRequestContext | undefined;
    client?: McpClientContext | undefined;
    canManageAuth?: ((id: string) => boolean) | undefined;
    credentialHandoffUrl?: string | undefined;
    oauthConnectUrl?: ((id: string, force?: boolean) => Promise<string>) | undefined;
    oauthConnectUnavailable?: string | undefined;
    /** Inbound request cancellation shared by every call this request makes. */
    requestSignal?: AbortSignal | undefined;
    /** Runtime-owned tail for stale catalog refreshes. */
    defer?: DeferredWork | undefined;
    /** Request identity shared by credential redaction, paging, and downstream invocation. */
    requestScope?: object | undefined;
    /** The running program's unsealed results, which only its own pages may read. */
    heldResults?: HeldResults | undefined;
    onResultRead?: (dependencies: ProgramResultDependency[]) => void;
    downstreamInput?: boolean;
    /** A native endpoint without execute_code: truncation notices page with read_result. */
    pagingTool?: "read_result" | undefined;
    /** The tool on this request's surface that runs programs, which a read past its cap may offer. */
    programTool?: string | undefined;
    /** Route names this request's text uses; meta by default. */
    routes?: AgentRouteNames | undefined;
    /** `execute.maxResultChars`, which sizes the pages truncation notices ask programs to read. */
    maxProgramResultChars?: number | undefined;
    /** `execute.maxHostCalls`, which decides whether a notice can offer a whole-result loop. */
    maxProgramHostCalls?: number | undefined;
    activitySource?: "native" | undefined;
  } = {},
) {
  // Already normalized and warned about at registry construction.
  const globalCap = registry.maxResultBytes;
  const defaultToolTimeoutMs =
    normalizeTimeoutMs(opts.defaultToolTimeoutMs) ?? CONFIG_DEFAULTS.execute.hostCallTimeoutMs;
  const responseCeilingMs = normalizeTimeoutMs(opts.responseCeilingMs) ?? CONFIG_DEFAULTS.execute.watchdogMs;
  const probeTimeoutMs = normalizeTimeoutMs(opts.probeTimeoutMs) ?? DEFAULT_PROBE_TIMEOUT_MS;
  const discoveryConcurrency = resolveDiscoveryConcurrency(opts.discoveryConcurrency);
  // createMetaTools() is called once per inbound MCP request. Sharing this
  // identity lets remote connectors reuse one downstream client inside that
  // request without leaking request-bound I/O into the next one.
  const requestScope = opts.requestScope ?? {};
  const routes = opts.routes ?? META_ROUTES;
  if (opts.canManageAuth || opts.oauthConnectUrl || opts.credentialHandoffUrl || opts.oauthConnectUnavailable) {
    bindAuthorizationHandoffs(
      requestScope,
      authMethod((connector: string) =>
        authCall<import("./errors.js").AuthorizationHandoff>(authorizationHandoff, [
          registry,
          baseUrl,
          requestScope,
          { ...opts, routes },
          { connector },
        ]),
      ),
    );
  }
  const sentSecrets = sentSecretsForRequest(requestScope);
  const skills = new SkillsRegistry(registry, baseUrl, {
    readOnly: opts.readOnly,
    requestScope,
    requestSignal: opts.requestSignal,
    probeTimeoutMs,
    defer: opts.defer,
  });
  const catalog = new CatalogService(registry, baseUrl, {
    requestScope,
    readOnly: opts.readOnly,
    probeTimeoutMs,
    concurrency: discoveryConcurrency,
    defer: opts.defer,
    requestSignal: opts.requestSignal,
    // searchRoute keeps its top-level default. In-program callers use a
    // separate CatalogService configured for connecta.search.
    routes,
  });
  const invocation = new InvocationService(registry, catalog, opts.activity);

  interface RunCallOutcome {
    toolResult: ToolResult;
    durationMs: number;
    attempts: number;
    timing: InvocationTiming;
    value?: unknown;
    error?: CallErrorDetails;
  }

  interface ProcessedCallResult {
    toolResult: ToolResult;
    value?: unknown;
    /**
     * Friction on a call that *succeeded*. It travels as a friction class, not
     * as an `errorCode`, so persistence keyed on "this row has an error code"
     * keeps counting failures rather than truncations.
     */
    friction?: "result_too_large";
  }

  /** MCP adapter: shared invocation semantics plus MCP-only result shaping. */
  function runCall(call: CallArgs, source: ActivityCallSource): Promise<RunCallOutcome> {
    return runEdge(runCallNative(call, source));
  }
  const runCallNative = /* @__PURE__ */ registerAuth(runCall, function (call: CallArgs, source: ActivityCallSource) {
    return authFlow<RunCallOutcome>(function* () {
      // A deadline past the client's would trade a typed result for its transport timeout.
      const now = Date.now();
      const ceilingAt = (opts.requestStartedAt ?? now) + responseCeilingMs;
      const remainingMs = ceilingAt - now;
      const timeoutMs = Math.min(normalizeTimeoutMs(call.timeoutMs) ?? defaultToolTimeoutMs, Math.max(1, remainingMs));
      // No more than this left could not cover one round trip (L3).
      const floorMs = Math.max(1, dispatchFloorMs(responseCeilingMs));
      const pastCeiling = (): CallErrorDetails => ({
        code: "timeout",
        message: `This request had ${Math.max(0, ceilingAt - Date.now())}ms of its ${responseCeilingMs}ms response ceiling left when ${boundedEchoText(call.address, 512)} was to start, too little to finish, so it was not sent. Send it again.`,
        retryable: true,
        details: {
          operation: boundedEchoText(call.address, 512),
          stage: "response ceiling",
          elapsedMs: responseCeilingMs - (ceilingAt - Date.now()),
          deadlineMs: responseCeilingMs,
        },
      });
      const outcome = yield* upwardStep(
        authInvoke<InvocationOutcome<ProcessedCallResult>>(invocation, "invoke", [
          call.address,
          call.args ?? {},
          {
            source,
            activitySource: opts.activitySource,
            sentSecrets,
            readOnly: opts.readOnly,
            routes,
            timeoutMs,
            // Auth or queueing spent the time, and a 1 ms deadline could still lose
            // to a dispatch. A known "not sent" beats an answer the client won't hear.
            ...(remainingMs <= floorMs ? { refusal: pastCeiling() } : {}),
            dispatchDeadline: { at: ceilingAt - floorMs, refusal: pastCeiling },
            ...(opts.requestSignal !== undefined ? { requestSignal: opts.requestSignal } : {}),
            unwrapResult: call.resultMode === "value",
            ...(opts.downstreamInput
              ? {
                  processInputRequired: authMethod(
                    (result: DownstreamInputResult, resolved: ResolvedCatalogTool, secrets: SentSecrets) =>
                      authFlow<{ toolResult: { content: never[] } }>(function* () {
                        yield* upwardStep(
                          authCall<void>(captureDownstreamInput, [
                            requestScope,
                            resolved.connector.id,
                            `${resolved.connector.id}.${resolved.toolName}`,
                            result,
                            secrets,
                            resolved.definition.classification !== "read",
                          ]),
                        );
                        return { toolResult: { content: [] } };
                      }),
                  ),
                }
              : {}),
            processResult: authMethod(
              (result: unknown, resolved: ResolvedCatalogTool, secrets: SentSecrets, format: "text" | "json") =>
                authFlow<ProcessedCallResult>(function* () {
                  // Result-size cap for THIS call: the connector's own override wins,
                  // then the deployment-wide value, then the built-in default (already
                  // folded into `globalCap`). Resolved per call so one request can
                  // mix a tight-capped connector with siblings on the global cap. An
                  // override the registry already warned about at startup is dropped
                  // here, so the connector simply inherits `globalCap`.
                  const cap = resolveMaxResultBytes(resolved.connector.maxResultBytes, globalCap);
                  const results: ResultStash = {
                    secrets,
                    routes,
                    binding: {
                      identity: registry.resultIdentity(),
                      baseUrl,
                      connector: resolved.connector.id,
                      tool: resolved.definition.name,
                      classification: resolved.definition.classification === "read" ? "read" : "write",
                    },
                    write: isWriteLike(resolved.definition),
                    cap,
                    ...(opts.pagingTool ? { pagingTool: opts.pagingTool } : {}),
                    ...(opts.programTool ? { programTool: opts.programTool } : {}),
                    ...(opts.maxProgramResultChars !== undefined ? { programChars: opts.maxProgramResultChars } : {}),
                    ...(opts.maxProgramHostCalls !== undefined ? { programHostCalls: opts.maxProgramHostCalls } : {}),
                    set: authMethod((id: string, value: string[], ttlSeconds: number) =>
                      registryProgram(registry, "stashResult", id, value, ttlSeconds),
                    ),
                    // The catalog entry, never `toolName`: a record names a tool
                    // only through the grammar check (src/operator-record.ts).
                    warn: () =>
                      logFailure(
                        registry.contextFor(resolved.connector.id, baseUrl, requestScope).logger,
                        "result paging unavailable",
                        failureRecord({ connector: resolved.connector.id, tool: resolved.definition }),
                      ),
                  };
                  const processed = (
                    toolResult: ToolResult,
                    truncated: boolean,
                    value?: { value: unknown },
                  ): ProcessedCallResult => ({
                    toolResult,
                    ...value,
                    ...(truncated ? { friction: "result_too_large" } : {}),
                  });
                  const account = connectorAccount(resolved.connector);
                  const meta = {
                    "dev.connecta/format": format,
                    ...(account.account ? { "dev.connecta/account": account.account } : {}),
                  };
                  if (call.resultMode === "value") {
                    let value = result;
                    const guarded = yield* upwardStep(guardValue(value, results, cap));
                    value = guarded.result;
                    return processed(jsonResult({ ok: true, data: value, format, ...account }), guarded.truncated, {
                      value,
                    });
                  }
                  if (resolved.connector.kind === "mcp") {
                    const mcpResult = result as {
                      content?: TextContent[];
                      structuredContent?: unknown;
                    };
                    let content = mcpResult?.content ?? [];
                    if (!content.some((block) => block.type === "text") && mcpResult?.structuredContent !== undefined) {
                      content = [
                        ...content,
                        {
                          type: "text",
                          text: JSON.stringify(mcpResult.structuredContent),
                        },
                      ];
                    }
                    const guarded = yield* upwardStep(guardContent(content, results, cap, format));
                    // Native blocks and bounded previews are the result. A format-only
                    // structuredContent hides them in clients that prefer that field.
                    guarded.result._meta = meta;
                    return processed(guarded.result, guarded.truncated);
                  }
                  const value = result;
                  const guarded = yield* upwardStep(guardText(serializeResultText(value), results, cap, format));
                  guarded.result._meta = meta;
                  return processed(guarded.result, guarded.truncated, { value });
                }),
            ),
            activityFriction: (processed: ProcessedCallResult) => processed.friction,
          },
        ]),
      );
      if (!outcome.ok) {
        const structuredRecovery = outcome.error.nextAction !== undefined;
        const recoveryRequired =
          structuredRecovery ||
          // Sanitized `unavailable` diagnostics ride the structured shape too;
          // the plain-text path would drop them.
          outcome.error.details !== undefined ||
          // So does a conflict's `current`: where things stand is the retry.
          outcome.error.current !== undefined ||
          ["auth_required", "invalid_args", "input_required_unsupported"].includes(outcome.error.code);
        // Every mode carries the complete repair envelope in both MCP forms.
        const declared = outcome.resolved && connectorAccount(outcome.resolved.connector).account;
        let account = declared;
        let accountInText = true;
        const makeFailedResult = () => {
          const envelope = (named: ConnectorAccount | undefined) => ({
            ok: false,
            error: outcome.error,
            ...(named ? { account: named } : {}),
            durationMs: outcome.durationMs,
            attempts: outcome.attempts,
            ...(call.diagnostics ? { timing: outcome.timing } : {}),
          });
          const result = jsonResult(envelope(account));
          return accountInText ? result : { ...result, content: jsonResult(envelope(undefined)).content };
        };
        let failedResult = makeFailedResult();
        const cap = resolveMaxResultBytes(outcome.resolved?.connector.maxResultBytes, globalCap);
        const overCap = () =>
          enc.encode(JSON.stringify(declared ? { ...failedResult, isError: true } : failedResult)).length > cap;
        if (account?.address !== undefined && overCap()) {
          const { product, label } = account;
          account = { product, label };
          failedResult = makeFailedResult();
        }
        if (account && overCap()) {
          accountInText = false;
          failedResult = makeFailedResult();
        }
        // Errors repeat in text and structuredContent. Account for
        // both copies and JSON escaping when the bounded provider reason is large.
        if (!recoveryRequired) {
          const { message } = outcome.error;
          const clipMessage = () => {
            let budget = 2 * MAX_TOOL_ERROR_BYTES;
            while (overCap() && budget > 0) {
              budget = Math.floor(budget / 2);
              outcome.error.message = clipText(message, budget);
              failedResult = makeFailedResult();
            }
            return budget > 0;
          };
          if (!clipMessage() && account) {
            account = undefined;
            outcome.error.message = message;
            failedResult = makeFailedResult();
            clipMessage();
          }
        }
        failedResult.isError = true;
        return {
          toolResult: failedResult,
          durationMs: outcome.durationMs,
          attempts: outcome.attempts,
          timing: outcome.timing,
          error: outcome.error,
        };
      }
      const valueModeResult =
        call.resultMode === "value"
          ? jsonResult({
              ok: true,
              data: outcome.value.value,
              format: outcome.format,
              ...connectorAccount(outcome.resolved.connector),
              durationMs: outcome.durationMs,
              attempts: outcome.attempts,
              ...(call.diagnostics ? { timing: outcome.timing } : {}),
            })
          : outcome.value.toolResult;
      return {
        toolResult: valueModeResult,
        durationMs: outcome.durationMs,
        attempts: outcome.attempts,
        timing: outcome.timing,
        ...(Object.prototype.hasOwnProperty.call(outcome.value, "value") ? { value: outcome.value.value } : {}),
      };
    });
  });

  const methods = {
    skills: authMethod((args: SkillArgs = {}) =>
      authFlow<ToolResult>(function* () {
        try {
          if (!args.name && args.file !== undefined)
            return toolError(utilityRecovery("invalid_args", "file needs the name of the skill that lists it."));
          if (!args.name) {
            const listing = yield* upwardStep(
              authInvoke<{ name: string; uri: string; description: string }[]>(skills, "summaries", []),
            );
            return {
              structuredContent: { skills: listing },
              content: [
                {
                  type: "text",
                  text:
                    "Available skills. Fetch one by exact name with this tool.\n\n" +
                    listing.map((skill) => `- \`${skill.name}\` — ${skill.description}`).join("\n"),
                },
              ],
            };
          }
          const text = yield* upwardStep(authInvoke<string>(skills, "text", [args.name, args.file]));
          // Guidance is text-only: a structured copy would double every fetch on the wire (result-representation).
          return { content: [{ type: "text", text }] };
        } catch (error) {
          if (error instanceof SkillLookupError) return toolError(skillLookupRecovery(error.message));
          if (error instanceof SkillRequestError) return toolError(utilityRecovery(error.code, error.message));
          return toolError(
            utilityRecovery(
              error instanceof ConnectorCallError ? error.code : "unavailable",
              "Skills are unavailable.",
              error instanceof ConnectorCallError && error.retryable,
            ),
          );
        }
      }),
    ),

    searchTools: authMethod((args: SearchArgs) =>
      authFlow<ToolResult>(function* () {
        if (args.connector !== undefined && enc.encode(args.connector).length > 512) {
          return discoveryErrorResult(
            new DiscoveryPolicyError("invalid_args", "connector must be at most 512 UTF-8 bytes."),
          );
        }
        return yield* upwardStep(
          discoveryResult(
            authMethod(() =>
              authFlow<CatalogSearchResult>(function* () {
                return yield* upwardStep(
                  authCall<CatalogSearchResult>(flatSearchResult, [
                    yield* upwardStep(
                      authInvoke<CatalogSearchPage>(catalog, "search", [
                        {
                          ...args,
                          includeSchemaKeys: args.includeSchemas !== undefined,
                          maxTextBytes: MAX_INLINE_DISCOVERY_BYTES,
                        },
                      ]),
                    ),
                  ]),
                );
              }),
            ),
            "One row exceeds it alone: use compact schemas, omit includeSchemas, or omit fullDescriptions.",
          ),
        );
      }),
    ),

    callTool: authMethod((args: CallArgs) =>
      authFlow<ToolResult>(function* () {
        return (yield* upwardStep(authCall<RunCallOutcome>(runCall, [args, "call_tool"]))).toolResult;
      }),
    ),

    callDestructiveTool: authMethod((args: DestructiveCallArgs) =>
      authFlow<ToolResult>(function* () {
        // `reason` is read by the host's approval view and stops there — runCall
        // forwards only the call arguments, so it never reaches the connector.
        return (yield* upwardStep(authCall<RunCallOutcome>(runCall, [args, "call_destructive_tool"]))).toolResult;
      }),
    ),

    readResult: authMethod(
      (
        args: GetResultArgs,
        options: { signal?: AbortSignal | undefined; onStage?: (stage: ResultReadStage) => void } = {},
      ) =>
        authFlow<ToolResult>(function* () {
          // Defense for in-process callers too: guest paging validates these domains
          // before calling here, while internal consumers may call readResult directly.
          if (args.maxBytes !== undefined && !isValidMaxResultBytes(args.maxBytes)) {
            return resultError(
              `Invalid maxBytes ${args.maxBytes}: must be a whole number of bytes ` +
                `>= ${MIN_MAX_RESULT_BYTES}. Omit it to use the deployment default.`,
            );
          }
          if (args.offset !== undefined && !isValidResultOffset(args.offset)) {
            return resultError(
              `Invalid offset ${args.offset}: must be a whole number of bytes ` +
                `>= ${MIN_RESULT_OFFSET}. Omit it to start at the beginning.`,
            );
          }
          if (
            args.page !== undefined &&
            (!Number.isSafeInteger(args.page) || args.page < 0 || args.offset !== undefined)
          ) {
            return resultError("Use a whole page >= 0, without offset.");
          }
          const results = registry.resultsStorage();
          const unavailableResult = () => ({
            ...jsonResult({
              error: utilityRecovery("unavailable", "Result paging storage is unavailable.", true),
            }),
            isError: true,
          });
          // `false` is a storage failure — retryable, and distinct from an id that
          // is simply gone. Every key a page touches answers the same way, so a
          // backend that dies halfway through a multi-chunk page says so.
          const read = authMethod((key: string) =>
            authFlow<string | false | null>(function* () {
              options.onStage?.("result storage");
              options.signal?.throwIfAborted();
              let value: string | null | false;
              try {
                value = (yield* upwardStep(authStorage<string | null>(results, "get", [key]))) ?? null;
              } catch {
                value = false;
              }
              // A storage driver may finish its pending read after cancellation. No
              // subsequent chunk read or decode may start when that happens (INV-7).
              options.signal?.throwIfAborted();
              return value;
            }),
          );
          const stored =
            opts.heldResults?.stored(args.id) ??
            (yield* upwardStep(authCall<string | false | null>(read, [resultKeys.chunk(args.id, 0)])));
          if (stored === false) return unavailableResult();
          if (stored === null) {
            return toolError(
              utilityRecovery("not_found", `Unknown or expired result id "${boundedEchoText(args.id, 96)}"`),
            );
          }
          const denied = () =>
            toolError(utilityRecovery("not_found", `Unknown or expired result id "${boundedEchoText(args.id, 96)}"`));
          const refused = RESULT_REFUSED_V4_HEADER.exec(stored);
          const header = refused ?? RESULT_ENVELOPE_V4_HEADER.exec(stored);
          if (!header) return denied();
          let binding: ResultBinding;
          try {
            binding = JSON.parse(dec.decode(Uint8Array.from(atob(header[1]!), (char) => char.charCodeAt(0))));
          } catch {
            return denied();
          }
          const identity = registry.resultIdentity();
          if (
            !binding ||
            binding.baseUrl !== baseUrl ||
            !binding.identity ||
            binding.identity.subject !== identity.subject ||
            binding.identity.principal !== identity.principal ||
            binding.identity.endpoint !== identity.endpoint ||
            binding.identity.pool !== identity.pool ||
            binding.identity.origin !== identity.origin ||
            (binding.program === undefined
              ? typeof binding.connector !== "string" || typeof binding.tool !== "string"
              : !Array.isArray(binding.program) ||
                binding.program.some(
                  (dependency) =>
                    !dependency ||
                    typeof dependency.connector !== "string" ||
                    (dependency.tool !== undefined && typeof dependency.tool !== "string") ||
                    (dependency.access !== undefined &&
                      ((dependency.access !== "catalog" && dependency.access !== "skill-source") ||
                        dependency.classification !== "read" ||
                        (dependency.access === "skill-source" && dependency.tool !== undefined))) ||
                    !["read", "write"].includes(dependency.classification),
                )) ||
            !["read", "write"].includes(binding.classification)
          )
            return denied();
          if (refused) return toolError(resultNotRetained(binding.classification === "write", args.id));
          const allowed = authMethod(() =>
            authFlow<boolean>(function* () {
              options.onStage?.("access validation");
              options.signal?.throwIfAborted();
              try {
                const dependencies = binding.program ?? [binding as ProgramResultDependency];
                if (
                  !(yield* upwardStep(
                    registryProgram(
                      registry,
                      "recheckResultAccess",
                      dependencies,
                      binding.classification,
                      options.signal,
                    ),
                  ))
                )
                  return false;
                options.signal?.throwIfAborted();
                if (binding.classification === "write" && opts.readOnly === true) return false;
                const catalogs = new Map<string, ToolDef[]>();
                for (const dependency of dependencies) {
                  options.signal?.throwIfAborted();
                  if (dependency.tool === undefined) {
                    if (
                      dependency.access === "skill-source"
                        ? !registry.listSkillSources().some((source) => source.id === dependency.connector)
                        : dependency.access === "catalog"
                          ? !registry.getConnector(dependency.connector)
                          : !registry.getResourceConnector(dependency.connector)
                    )
                      return false;
                    continue;
                  }
                  const connector = registry.getConnector(dependency.connector);
                  if (!connector) return false;
                  let tools = catalogs.get(dependency.connector);
                  if (!tools) {
                    tools = yield* upwardStep(
                      registryProgram(
                        registry,
                        "getTools",
                        dependency.connector,
                        baseUrl,
                        requestScope,
                        options.signal ? { signal: options.signal } : {},
                      ),
                    );
                    catalogs.set(dependency.connector, tools);
                  }
                  options.signal?.throwIfAborted();
                  const tool = tools.find((tool) => tool.name === dependency.tool);
                  if (
                    !tool ||
                    !(
                      dependency.access === "catalog" ||
                      (dependency.classification === "read" && tool.classification === "read") ||
                      (opts.readOnly !== true && !registry.refusesWrite(connector, tool.name))
                    )
                  )
                    return false;
                }
                return true;
              } catch {
                options.signal?.throwIfAborted();
                return false;
              }
            }),
          );
          if (!(yield* upwardStep(authCall<boolean>(allowed, [])))) return denied();
          options.onStage?.("result storage");
          opts.onResultRead?.(binding.program ?? [binding as ProgramResultDependency]);
          let requestedOffset = args.offset ?? 0;
          const cap = Number(header[4]);
          if (!isValidMaxResultBytes(cap)) return denied();
          const maxBytes = Math.min(args.maxBytes ?? cap, cap);
          let bytes: Uint8Array;
          let total: number;
          let start = 0;
          {
            total = Number(header[2]);
            const chunkBytes = Number(header[3]);
            if (
              !Number.isSafeInteger(total) ||
              total < 0 ||
              !Number.isSafeInteger(chunkBytes) ||
              chunkBytes < 3 ||
              chunkBytes % 3 !== 0
            )
              return denied();
            if (args.page !== undefined) {
              // At least one complete UTF-8 codepoint per nominal window. Adjacent
              // pages align both edges backwards, so no character repeats or vanishes.
              const width = Math.max(4, maxBytes);
              requestedOffset = Math.min(total, Math.min(args.page, Math.ceil(total / width)) * width);
            }
            start = Math.floor(Math.max(0, Math.min(requestedOffset, total) - 3) / 3) * 3;
            const end = Math.min(total, requestedOffset + maxBytes + 4);
            bytes = new Uint8Array(Math.max(0, end - start));
            const lastChunk = Math.floor(Math.max(end - 1, start) / chunkBytes);
            for (let index = Math.floor(start / chunkBytes); index <= lastChunk; index++) {
              const encoded =
                index === 0
                  ? stored.slice(header[0].length)
                  : yield* upwardStep(authCall<string | false | null>(read, [resultKeys.chunk(args.id, index)]));
              if (encoded === false) return unavailableResult();
              if (encoded === null) {
                // A chunk expired or was evicted under its own header; the id can no
                // longer serve this range, and inventing U+0000 filler would be worse.
                return toolError(
                  utilityRecovery("not_found", `Unknown or expired result id "${boundedEchoText(args.id, 96)}"`),
                );
              }
              const chunkStart = index * chunkBytes;
              // Both bounds are chunk-local. `from` inherits `start`'s three-byte
              // alignment because every chunk boundary is a multiple of three.
              const from = Math.max(start, chunkStart) - chunkStart;
              const to = Math.min(end, chunkStart + chunkBytes, total) - chunkStart;
              const binary = atob(encoded.slice((from / 3) * 4, Math.ceil(to / 3) * 4));
              for (let at = from; at < to; at++) {
                bytes[chunkStart + at - start] = binary.charCodeAt(at - from);
              }
            }
          }
          // Validated above, so no coercion is needed here — only alignment. A
          // client that computes its own offsets can land inside a multi-byte
          // character, which would decode as U+FFFD; the offset actually served is
          // the boundary at or before it, and it is what the response reports back
          // as `offset`.
          const offset = start + alignStartToCharBoundary(bytes, requestedOffset - start);
          // Both sides of `maxBytes` are validated by now — the argument above, the
          // cap at intake — so `offset + maxBytes` always reaches past `offset`.
          // Align the slice end to a codepoint boundary so a multi-byte char is
          // never split across pages (which would emit U+FFFD on both sides).
          // `nextOffset` is this aligned end, so it is a valid boundary for the
          // next call and paging reassembles the original byte-for-byte.
          const end =
            args.page === undefined
              ? start + alignEndToCharBoundary(bytes, offset - start, offset - start + maxBytes, total - start)
              : start +
                alignStartToCharBoundary(
                  bytes,
                  Math.min(total - start, requestedOffset - start + Math.max(4, maxBytes)),
                );
          const slice = dec.decode(bytes.subarray(offset - start, end - start));
          const hasMore = end < total;
          // The same notice-first shape as a truncated call: one line of header,
          // then the page as raw text. A JSON `text` field escaped every quote and
          // newline in the page — a second layer over JSON payloads — which
          // inflated pages past the size clients accept and made them hard to read.
          const pageHeader = {
            resultId: args.id,
            offset,
            bytes: Math.max(0, end - offset),
            totalBytes: total,
            hasMore,
            ...(hasMore ? { nextOffset: end } : {}),
          };
          if (!(yield* upwardStep(authCall<boolean>(allowed, [])))) return denied();
          const page = noticeFirst(pageHeader, slice);
          page.structuredContent = { ...pageHeader, text: slice, format: "text" };
          return page;
        }),
    ),

    authorizeConnector: authMethod((args: AuthorizeArgs) =>
      authFlow<ToolResult>(function* () {
        try {
          return jsonResult(
            yield* upwardStep(
              authCall<AuthorizeConnectorResult>(authorizeConnector, [registry, baseUrl, requestScope, opts, args]),
            ),
          );
        } catch (err) {
          return errorResult(msg(err));
        }
      }),
    ),
  };
  if (!opts.activity?.recordOperation) return methods;
  const track = <P extends unknown[], A>(
    name: "search" | "skill" | "result" | "authorize",
    method: (...args: P) => Promise<A>,
  ) => authMethod((...args: P) => operationActivity(opts.activity, registry, name, authCall<A>(method, args)));
  return {
    ...methods,
    skills: track("skill", methods.skills),
    searchTools: track("search", methods.searchTools),
    readResult: track("result", methods.readResult),
    authorizeConnector: track("authorize", methods.authorizeConnector),
  };
}

// opencode's code mode shows only a description's first line, cut at 120
// characters (https://github.com/anomalyco/opencode/issues/63603).
const SEARCH_DESC = (readOnly: boolean, program: string) =>
  `${readOnly ? `Find a tool's address and schema in this read-only catalog; for read work, search inside one ${program} program.` : `Find a tool's address and schema in the catalog, mainly a write for ${META_ROUTES.write}; read work: ${program}.`}
${readOnly ? "Writes show callable: false; this endpoint refuses them. " : "A program searches, calls and returns the answer in one step. "}Use 2–4 action/object terms and includeSchemas="compact"; set connector when known; an empty query browses. safety filters by classification and grants nothing. Read catalogErrors and any absence before choosing a tool.`;
const CALL_DESC = (readOnly: boolean, program: string) =>
  `Call one read-only tool whose connector.tool address you already know; other read work: ${program}.
${readOnly ? "It must be annotated readOnlyHint: true; this endpoint refuses every write." : `Tools not annotated readOnlyHint: true fail closed to ${META_ROUTES.write}.`} A truncated result carries nextAction.`;
const CALL_DESTRUCTIVE_DESC = `Run one write (any tool not annotated readOnlyHint: true) at a known connector.tool address, exactly once.
Check the tool's schema and consequences, then include a short reason for the human reviewer; it grants nothing and is not sent downstream. Never resend a write to see its output.`;
/** A read-only endpoint keeps the six-tool surface, so this tool says why it never writes here. */
const CALL_DESTRUCTIVE_READ_ONLY_DESC = `This read-only endpoint refuses every write sent here; run reads with ${META_ROUTES.read} or ${META_ROUTES.program} instead.
Search and describe list writes with callable: false; a read sent here still runs.`;
const AUTHORIZE_DESC = `Request a connector's sign-in or credential handoff after auth_required, when the error carries no link to pass on.
Also for a fresh link; an error's authorizationUrl or operatorUrl needs no call. Returns an OAuth or operator-credential handoff, or required deployment configuration. A configured credential reports presence only: if a call just failed on authentication or configuration, give the retained handoff to the operator; otherwise proceed with the call. force=true restarts OAuth when the verified user opens the /connect URL. Never accepts credentials.`;
const NATIVE_GRANTED_MAX_BYTES = 1_024;
/** Source ids and descriptions in the `skills` description; configuration only. */
const SKILL_SOURCES_MAX_BYTES = 600;
const SKILLS_DESC = (connectorGuides: boolean, sources: readonly { id: string; description: string | undefined }[]) =>
  (connectorGuides
    ? "List or read guidance by name, including connector guides; fetch usage only when guidance is missing or a program fails."
    : "List or read guidance by name; fetch usage only when guidance is missing or a program needs repair.") +
  (sources.length === 0
    ? ""
    : `\nDeployment skills are named <source>:<skill>; file reads one supporting file a skill lists. Sources: ${connectorList(
        sources.map((source) => (source.description ? `${source.id} (${source.description})` : source.id)),
        SKILL_SOURCES_MAX_BYTES,
      )}.`);

/**
 * Sentences appended to a meta-tool description only when this connection
 * actually has connector guides. Tool descriptions are always-loaded context,
 * so a deployment with no guides gets every base description unchanged rather
 * than paying for text about a feature it does not use.
 *
 * Registration is per connection and reads the configured connector set.
 */
const GUIDE_NOTES = {
  search: " guideRequired: true is advisory: fetch its named guide first.",
  destructive: " Fetch any connector guide discovery names first.",
} as const;

/** `base`, plus its guide note when any VISIBLE connector carries a guide. */
function describedFor(registry: RegistryView, base: string, note: keyof typeof GUIDE_NOTES): string {
  return hasConnectorGuides(registry.listConnectors()) ? base + GUIDE_NOTES[note] : base;
}

/**
 * Connecta refuses downstream tools that are not explicitly annotated
 * read-only, so its own meta-tools must carry the same hints — otherwise a
 * host that gates on annotations prompts for every search, and a connecta
 * aggregated behind another connecta would be refused by its own policy.
 */
const READ_ONLY_REMOTE = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
} as const;

/** Read-only and served entirely from connecta's own storage. */
const READ_ONLY_LOCAL = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const CALL_INPUT_SCHEMA = {
  // Error text only: neither message reaches the advertised schema or widens what is accepted.
  address: z
    .string({ error: 'expected a string such as "connector.tool". Send { address, args }.' })
    .meta({ "x-mcp-header": "Address" }),
  args: z.record(z.string(), z.unknown()).optional(),
  resultMode: z.enum(["mcp", "value"]).optional(),
  timeoutMs: z.number().int().positive().optional(),
  diagnostics: z.boolean().optional(),
};

// The six input schemas, built once at module scope so their JSON Schema is
// derived once per process (see advertisedSchema). Nothing here may read
// deployment configuration or the request's identity: anything that varies
// belongs in the per-registration description instead.
const SKILLS_INPUT = advertisedInputSchema(z.object({ name: z.string().optional(), file: z.string().optional() }));

const SEARCH_INPUT = advertisedInputSchema(
  z.object({
    query: z.string().optional(),
    connector: z.string().optional(),
    safety: z.enum(["readOnly", "approvalRequired", "all"]).optional(),
    limit: z.number().int().positive().max(MAX_SEARCH_LIMIT).optional(),
    offset: z.number().int().nonnegative().optional(),
    fullDescriptions: z.boolean().optional(),
    includeSchemas: z.enum(["compact", "json", "typescript"]).optional(),
  }),
);

/** MCP's own `tools/call` spells these `name` and `arguments`; say so at the point of failure. */
const CALL_SHAPE = {
  error: (issue: { code?: string | undefined; keys?: readonly string[] | undefined }) =>
    issue.code === "unrecognized_keys"
      ? `Unrecognized key${issue.keys?.length === 1 ? "" : "s"}: ${issue.keys?.map((key) => JSON.stringify(key)).join(", ")}. Send { address, args }, with the tool's arguments in args.`
      : undefined,
};

const CALL_INPUT = advertisedInputSchema(z.strictObject(CALL_INPUT_SCHEMA, CALL_SHAPE));

const CALL_DESTRUCTIVE_INPUT = advertisedInputSchema(
  z.strictObject(
    {
      ...CALL_INPUT_SCHEMA,
      // Bounded above, but with no lower bound: a model that sends `""` or
      // whitespace has written no reason, and failing an entire consequential
      // call over a cosmetic field the host merely displays is the wrong
      // trade. It is normalized to absent in the handler instead.
      reason: z.string().max(500).optional(),
    },
    CALL_SHAPE,
  ),
);

const READ_RESULT_DESC =
  "Page a truncated result: run nextAction, then continue from nextOffset while hasMore. Never repeat a write for output.";

const READ_RESULT_INPUT = advertisedInputSchema(
  z.strictObject({
    id: z.string(),
    offset: z.number().int().nonnegative().optional(),
    page: z.number().int().nonnegative().optional(),
    maxBytes: z.number().int().positive().optional(),
  }),
);

const AUTHORIZE_INPUT = advertisedInputSchema(
  z.object({
    connector: z.string(),
    force: z.boolean().optional(),
  }),
);

/**
 * Register the five explicit meta-tools onto an McpServer instance.
 * `registerExecuteTool` adds the sixth, `execute_code`. Broad discovery and
 * multi-call work uses discovery and ordinary JavaScript promises inside a
 * program, which `execute_code` builds over the same
 * `CatalogService` and `InvocationService` these handlers use — one shared
 * services layer, two adapters above it.
 */
export function registerMetaTools(
  server: McpServer,
  registry: RegistryView,
  ctx: {
    authElicitation?: AuthElicitation | undefined;
    baseUrl: string;
    readOnly?: boolean | undefined;
    defaultToolTimeoutMs?: number | undefined;
    responseCeilingMs?: number | undefined;
    requestStartedAt?: number | undefined;
    probeTimeoutMs?: number | undefined;
    discoveryConcurrency?: number | undefined;
    activity?: ActivityRequestContext | undefined;
    client?: McpClientContext | undefined;
    canManageAuth?: ((id: string) => boolean) | undefined;
    credentialHandoffUrl?: string | undefined;
    oauthConnectUrl?: ((id: string, force?: boolean) => Promise<string>) | undefined;
    oauthConnectUnavailable?: string | undefined;
    requestSignal?: AbortSignal | undefined;
    defer?: DeferredWork | undefined;
    requestScope?: object | undefined;
    /** `execute.maxResultChars`: sizes the pages truncation notices ask programs to read. */
    maxProgramResultChars?: number | undefined;
    /** `execute.maxHostCalls`: decides whether a notice can offer a whole-result loop. */
    maxProgramHostCalls?: number | undefined;
    /**
     * A native pool: register `authorize_connector` and `skills`, plus `read_result` when the pool
     * has no execute_code, and return the route native tool calls take.
     */
    native?: { executeCode: boolean; catalogErrors: string[]; staleCatalogs: string[] } | undefined;
    /** The tool this request lists for programs, which a read past its cap may offer. */
    programTool?: string | undefined;
    /** Route names this request's text uses; meta by default. */
    routes?: AgentRouteNames | undefined;
  },
): NativeCallRoute | undefined {
  const mt = createMetaTools(registry, ctx.baseUrl, {
    maxProgramResultChars: ctx.maxProgramResultChars,
    maxProgramHostCalls: ctx.maxProgramHostCalls,
    programTool: ctx.programTool,
    routes: ctx.routes,
    ...(ctx.native && !ctx.native.executeCode ? { pagingTool: "read_result" as const } : {}),
    ...(ctx.native ? { activitySource: "native" as const } : {}),
    downstreamInput: Boolean(ctx.authElicitation),
    requestScope: ctx.requestScope,
    readOnly: ctx.readOnly,
    defaultToolTimeoutMs: ctx.defaultToolTimeoutMs,
    responseCeilingMs: ctx.responseCeilingMs,
    requestStartedAt: ctx.requestStartedAt,
    probeTimeoutMs: ctx.probeTimeoutMs,
    discoveryConcurrency: ctx.discoveryConcurrency,
    activity: ctx.activity,
    client: ctx.client,
    canManageAuth: ctx.canManageAuth,
    credentialHandoffUrl: ctx.credentialHandoffUrl,
    oauthConnectUrl: ctx.oauthConnectUrl,
    oauthConnectUnavailable: ctx.oauthConnectUnavailable,
    requestSignal: ctx.requestSignal,
    defer: ctx.defer,
  });

  const routeProgram = ctx.routes?.program ?? META_ROUTES.program;
  const directResultMeta = toolMeta(resultSizeMeta(directResultCap(registry)));
  const bindRequest = (request: ServerContext): void => {
    if (ctx.client) bindMcpClient(request, ctx.client, ctx.activity);
  };

  server.registerTool(
    "skills",
    {
      description: SKILLS_DESC(hasConnectorGuides(registry.listConnectors()), registry.listSkillSources()),
      ...(ctx.native ? { _meta: { "dev.connecta/surface": { surface: "native", ...ctx.native } } } : {}),
      inputSchema: SKILLS_INPUT,
      annotations: READ_ONLY_LOCAL,
    },
    authMethod((args: { name?: string | undefined; file?: string | undefined }, request: ServerContext) =>
      authFlow<ToolResult>(function* () {
        bindRequest(request);
        return yield* upwardStep(authInvoke<ToolResult>(mt, "skills", [args as SkillArgs]));
      }),
    ),
  );

  server.registerTool(
    "authorize_connector",
    {
      description: ctx.native
        ? `${AUTHORIZE_DESC} Use when a connector’s tools are missing. Granted: ${connectorList(
            registry.listConnectors().map((connector) => connector.id),
            NATIVE_GRANTED_MAX_BYTES,
          )}.`
        : AUTHORIZE_DESC,
      inputSchema: AUTHORIZE_INPUT,
      outputSchema: AUTHORIZE_OUTPUT,
      // Starts (or with force, resets) a downstream OAuth flow — it changes
      // stored connector auth state, so it is deliberately not read-only.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    authMethod((args: { connector: string; force?: boolean | undefined }, request: ServerContext) =>
      authFlow<InputRequiredResult | ToolResult>(function* () {
        bindRequest(request);
        const run = authMethod(() => authInvoke<ToolResult>(mt, "authorizeConnector", [args as AuthorizeArgs]));
        return withinOutputSchema(
          AUTHORIZE_OUTPUT,
          yield* upwardStep(
            ctx.authElicitation
              ? authInvoke<InputRequiredResult | ToolResult>(ctx.authElicitation, "run", [
                  "authorize_connector",
                  args,
                  request,
                  run,
                ])
              : authCall(run, []),
          ),
        );
      }),
    ),
  );

  if (ctx.native) {
    if (!ctx.native.executeCode) {
      server.registerTool(
        "read_result",
        {
          description: READ_RESULT_DESC,
          inputSchema: READ_RESULT_INPUT,
          ...directResultMeta,
          annotations: READ_ONLY_LOCAL,
        },
        authMethod(
          (
            args: { id: string; offset?: number | undefined; page?: number | undefined; maxBytes?: number | undefined },
            request: ServerContext,
          ) =>
            authFlow<ToolResult>(function* () {
              bindRequest(request);
              return yield* upwardStep(
                authInvoke<ToolResult>(mt, "readResult", [args as GetResultArgs, { signal: request.mcpReq.signal }]),
              );
            }),
        ),
      );
    }
    // A native call is the call_tool or call_destructive_tool call it names,
    // run exactly as those two tools run it below.
    return authMethod((route, call, request) => {
      bindRequest(request);
      const run = authMethod(() =>
        authInvoke<ToolResult>(mt, route === "call_tool" ? "callTool" : "callDestructiveTool", [call]),
      );
      return ctx.authElicitation
        ? authInvoke(ctx.authElicitation, "run", [route, call, request, run])
        : authCall(run, []);
    });
  }

  server.registerTool(
    "search_tools",
    {
      description: describedFor(registry, SEARCH_DESC(ctx.readOnly === true, routeProgram), "search"),
      inputSchema: SEARCH_INPUT,
      outputSchema: SEARCH_OUTPUT,
      annotations: READ_ONLY_REMOTE,
    },
    authMethod(
      (
        args: {
          query?: string | undefined;
          connector?: string | undefined;
          safety?: "readOnly" | "approvalRequired" | "all" | undefined;
          limit?: number | undefined;
          offset?: number | undefined;
          fullDescriptions?: boolean | undefined;
          includeSchemas?: "compact" | "json" | "typescript" | undefined;
        },
        request: ServerContext,
      ) =>
        authFlow<ToolResult>(function* () {
          bindRequest(request);
          return withinOutputSchema(
            SEARCH_OUTPUT,
            yield* upwardStep(authInvoke<ToolResult>(mt, "searchTools", [args as SearchArgs])),
          );
        }),
    ),
  );

  server.registerTool(
    "call_tool",
    {
      description: CALL_DESC(ctx.readOnly === true, routeProgram),
      inputSchema: CALL_INPUT,
      ...directResultMeta,
      // Default mode returns native content, so no structured result is promised.
      // call_tool admits only tools that are themselves explicitly read-only;
      // anything else is refused and routed to call_destructive_tool.
      annotations: READ_ONLY_REMOTE,
    },
    authMethod(
      (
        args: {
          address: string;
          args?: Record<string, unknown> | undefined;
          resultMode?: "value" | "mcp" | undefined;
          timeoutMs?: number | undefined;
          diagnostics?: boolean | undefined;
        },
        request: ServerContext,
      ) =>
        authFlow<InputRequiredResult | ToolResult>(function* () {
          bindRequest(request);
          return yield* upwardStep(
            ctx.authElicitation
              ? authInvoke<InputRequiredResult | ToolResult>(ctx.authElicitation, "run", [
                  "call_tool",
                  args,
                  request,
                  authMethod(() => authInvoke<ToolResult>(mt, "callTool", [args as CallArgs])),
                ])
              : authInvoke<ToolResult>(mt, "callTool", [args as CallArgs]),
          );
        }),
    ),
  );

  server.registerTool(
    "call_destructive_tool",
    {
      description:
        ctx.readOnly === true
          ? CALL_DESTRUCTIVE_READ_ONLY_DESC
          : describedFor(registry, CALL_DESTRUCTIVE_DESC, "destructive"),
      inputSchema: CALL_DESTRUCTIVE_INPUT,
      ...(ctx.readOnly === true ? {} : directResultMeta),
      annotations: {
        destructiveHint: true,
        readOnlyHint: false,
        openWorldHint: true,
      },
    },
    authMethod(
      (
        args: {
          address: string;
          reason?: string | undefined;
          args?: Record<string, unknown> | undefined;
          resultMode?: "value" | "mcp" | undefined;
          timeoutMs?: number | undefined;
          diagnostics?: boolean | undefined;
        },
        request: ServerContext,
      ) =>
        authFlow<InputRequiredResult | ToolResult>(function* () {
          bindRequest(request);
          // `reason` is the host's to display and connecta's to keep out of the
          // downstream call, so this destructuring is the whole of its handling:
          // nothing below reads it. Dropping it is also what makes an empty or
          // whitespace-only one "absent" rather than a validation failure — there
          // is no field left for it to be absent from.
          const { reason: _hostContext, ...call } = args as DestructiveCallArgs;
          return yield* upwardStep(
            ctx.authElicitation
              ? authInvoke<InputRequiredResult | ToolResult>(ctx.authElicitation, "run", [
                  "call_destructive_tool",
                  call,
                  request,
                  authMethod(() => authInvoke<ToolResult>(mt, "callDestructiveTool", [call])),
                ])
              : authInvoke<ToolResult>(mt, "callDestructiveTool", [call]),
          );
        }),
    ),
  );

  return undefined;
}
