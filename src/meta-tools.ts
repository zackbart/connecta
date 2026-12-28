import { isRecord } from "./json-record.js";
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
import type { CatalogRefreshResult, CatalogSearchPage, CatalogSearchResult } from "./catalog-service.js";
import type { DownstreamInputResult } from "./downstream-input-context.js";
import type { AuthorizeConnectorResult } from "./authorization-handoff.js";
import {
  authCall,
  authInvoke,
  authFlow,
  authMethod,
  authStorage,
  authStorageMany,
  registerAuth,
} from "./auth/native.js";
import { getNativeStorage } from "./runtime/native-storage.js";
import { registryProgram } from "./runtime/registry.js";
import { ALWAYS_LOAD_META, directResultCap, resultSizeMeta, toolMeta } from "./host-tool-meta.js";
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
import { RESULT_ENVELOPE_V4, surroundingField, type HeldResults } from "./result-seal.js";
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
import { AUTHORIZE_OUTPUT, REFRESH_OUTPUT, SEARCH_OUTPUT, withinOutputSchema } from "./meta-output.js";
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
import { bestEffort } from "./failure.js";

export { MAX_DESCRIBE_ADDRESSES, MAX_DISCOVERY_RESULT_BYTES, MAX_INLINE_DISCOVERY_BYTES, MAX_SEARCH_LIMIT };

interface TextContent {
  type: "text";
  text: string;
}
export interface ToolResult {
  content: TextContent[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  [x: string]: unknown;
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });

export function jsonResult(obj: unknown, text = JSON.stringify(obj)): ToolResult {
  return {
    content: [{ type: "text", text }],
    ...(isRecord(obj) ? { structuredContent: obj } : {}),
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

function isContinuationByte(b: number | undefined): boolean {
  return b !== undefined && (b & 0xc0) === 0x80;
}

const MIN_RESULT_OFFSET = 0;

function isValidResultOffset(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_RESULT_OFFSET;
}

function alignStartToCharBoundary(bytes: Uint8Array, offset: number): number {
  let o = offset;
  while (o > 0 && isContinuationByte(bytes[o])) o--;
  return o;
}

function alignEndToCharBoundary(bytes: Uint8Array, offset: number, end: number, total: number): number {
  if (end >= total) return total;
  const wanted = Math.max(end, offset + 1);
  let e = wanted;
  while (e > offset && isContinuationByte(bytes[e])) e--;
  if (e === offset) {
    e = wanted;
    while (e < total && isContinuationByte(bytes[e])) e++;
  }
  return e;
}

const RESULT_ENVELOPE_V4_HEADER = /^connecta-result-v4:([A-Za-z0-9+/=]+):(\d+):(\d+):(\d+):(?:~([A-Za-z0-9+/=]+):)?/;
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

const BASE64_GROUP_BYTES = 3;
const BASE64_GROUP_CHARS = 4;

const RESULT_CHUNK_BYTES = BASE64_GROUP_BYTES * 16_384;

const RESULT_MAX_CHUNKS = 32;

const RESULT_CHUNKS_READ_AHEAD = 2;

function likelyBodyChunks(offset: number, bytes: number): number[] {
  if (offset >= RESULT_CHUNK_BYTES * RESULT_MAX_CHUNKS) return [];
  const first = Math.floor(Math.max(0, offset - BASE64_GROUP_BYTES) / RESULT_CHUNK_BYTES);
  const last = Math.floor((offset + bytes + BASE64_GROUP_BYTES) / RESULT_CHUNK_BYTES);
  return Array.from({ length: Math.min(last - first + 1, RESULT_CHUNKS_READ_AHEAD + 1) }, (_, at) => first + at)
    .filter((index) => index > 0)
    .slice(0, RESULT_CHUNKS_READ_AHEAD);
}

function resultChunkBytes(totalBytes: number): number {
  return Math.max(
    RESULT_CHUNK_BYTES,
    Math.ceil(totalBytes / RESULT_MAX_CHUNKS / BASE64_GROUP_BYTES) * BASE64_GROUP_BYTES,
  );
}

const isBinary = (item: unknown) => ArrayBuffer.isView(item) || item instanceof ArrayBuffer;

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

function base64Of(bytes: Uint8Array): string {
  let out = "";
  for (let offset = 0; offset < bytes.length; offset += 12_288) {
    out += btoa(String.fromCharCode(...bytes.subarray(offset, offset + 12_288)));
  }
  return out;
}

interface ResultStash {
  secrets?: SentSecrets;
  routes: AgentRouteNames;
  set: RegistryView["stashResult"];
  binding: ResultBinding;
  warn: () => void;
  write: boolean;
  cap: number;
  pagingTool?: "read_result";
  programChars?: number;
  programHostCalls?: number;
  held?: { results: HeldResults; passed: number; format: "json" | "text"; binary: boolean };
  readBytes?: number;
  programTool?: string;
  surroundingText?: string;
}

const LOOP_SPARE_HOST_CALLS = 2;

interface ProgramHostCalls {
  max: number;
  left: number;
}

const resultPages = (cap: number, totalBytes: number) =>
  Math.ceil(totalBytes / Math.max(1, Math.min(cap, PROGRAM_RESULT_PAGE_BYTES) - 3));

const loopFits = (cap: number, totalBytes: number, calls: number) =>
  resultPages(cap, totalBytes) + LOOP_SPARE_HOST_CALLS <= calls;

function readHandleHint(id: string, cap: number, totalBytes: number, calls: ProgramHostCalls): string {
  if (loopFits(cap, totalBytes, calls.left))
    return "Loop connecta.result(handle, { offset }) until !hasMore, setting offset to nextOffset.";
  return `Needs up to ${resultPages(cap, totalBytes)} host calls; this program has ${calls.left} left, and overrunning returns nothing. Call connecta.result(${JSON.stringify(id)}, { offset }) at most ${Math.max(0, calls.left - LOOP_SPARE_HOST_CALLS)} times here and ${Math.max(1, calls.max - LOOP_SPARE_HOST_CALLS)} per new program, return your reduction and nextOffset, and continue from both within ${RESULT_TTL_SECONDS / 60} minutes.`;
}

function programPageBytes(results: ResultStash): number {
  const fits = Math.floor(((results.programChars ?? MAX_EXECUTE_RESULT_CHARS) - 1024) / 6);
  return Math.max(4, Math.min(fits, results.cap, PROGRAM_RESULT_PAGE_BYTES));
}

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

const reduceWhole = (id: string, results: ResultStash) =>
  `async () => { const { data } = await connecta.result(${JSON.stringify(id)}, { all: true }); return /* reduce data to what you need */ JSON.stringify(data).slice(0, ${programPageBytes(results)}); }`;

const WRITE_ALREADY_RAN = "This write already ran: do not call it again to see its result.";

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

type PreviewShape = { kind: "prefix"; bytes: number } | { kind: "text-of-envelope" } | { kind: "none" };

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
    if (rawText !== undefined && !isWellFormedText(rawText))
      return {
        truncated: true,
        totalBytes,
        hint: `${results.write ? WRITE_ALREADY_RAN + " Read its target to verify its state, or report unavailable output. " : "For a read, confirm the downstream operation is safe to repeat before requesting JSON output. Never repeat a write for output. "}Paging is unavailable: text contains unpaired surrogates and cannot be paged as text.`,
      };
    const id = crypto.randomUUID();
    try {
      const chunkBytes = resultChunkBytes(totalBytes);
      const binding = base64Of(enc.encode(JSON.stringify(results.binding)));
      const head = `${RESULT_ENVELOPE_V4}${binding}:${totalBytes}:${chunkBytes}:${results.cap}:${surroundingField(results.surroundingText)}`;
      const chunks = [head];
      for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        const chunk = base64Of(bytes.subarray(offset, offset + chunkBytes));
        if (offset === 0) chunks[0] += chunk;
        else chunks.push(chunk);
      }
      const held = results.held;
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
          ...(results.surroundingText === undefined ? {} : { surroundingText: results.surroundingText }),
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
      bestEffort(() => results.warn());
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
export type KeepTransfer = (
  bytes: Uint8Array,
  format: "json" | "text",
  surroundingText?: string,
) => ProgramResultHandle | undefined;

type InlineProgramResult = { data: unknown; format: "json" | "text"; surroundingText?: string };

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
  surroundingText?: string,
): Promise<InlineProgramResult | ProgramResultHandle> {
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
      surroundingText,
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
    surroundingText?: string,
  ) {
    return authFlow<InlineProgramResult | ProgramResultHandle>(function* () {
      const passed = held?.secrets.revision ?? 0;
      const data = secrets.redact(value);
      const beside = surroundingText === undefined ? {} : { surroundingText: secrets.text(surroundingText) };
      const wire = JSON.stringify({ data, format, ...beside, ...connectorAccount(resolved.connector) });
      if (utf8Length(wire, wireBytes) <= wireBytes) return Object.freeze({ data, format, ...beside });
      const serialized = format === "text" ? { text: String(data), binary: false } : serializedWithBinary(data);
      const text = secrets.text(serialized.text);
      const bytes = enc.encode(text);
      const rebuildable = text === serialized.text && (format === "json" || isWellFormedText(text));
      const kept =
        keep && rebuildable && bytes.length <= PROGRAM_RESULT_INLINE_BYTES
          ? keep(bytes, format, beside.surroundingText)
          : undefined;
      if (kept) return kept;
      const write = resolved.definition.classification !== "read";
      const cap = resolveMaxResultBytes(resolved.connector.maxResultBytes, registry.maxResultBytes);
      const notice = yield* upwardStep(
        stashResult(
          bytes,
          {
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
            ...beside,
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
        ...beside,
        ...(notice.resultId ? { resultId: notice.resultId } : {}),
        totalBytes: bytes.length,
        truncated: true,
        hint: notice.resultId
          ? readBytes !== undefined && bytes.length <= readBytes
            ? `${write ? `${WRITE_ALREADY_RAN} ` : ""}Read it whole with connecta.result(handle, { all: true }), then reduce it.`
            : write
              ? `${WRITE_ALREADY_RAN} Start with connecta.result(handle, { offset: 0 }). While hasMore, pass nextOffset as offset. Check connecta.budget() and return your reduction and offset before the run limit.`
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

function headOf(bytes: Uint8Array, cap: number): Uint8Array {
  return bytes.subarray(0, alignEndToCharBoundary(bytes, 0, cap, bytes.length));
}

function noticeFirst(notice: object, preview: string): ToolResult {
  return {
    content: [{ type: "text", text: `${JSON.stringify(notice)}\n${preview}` }],
  };
}

function previewOf(text: string, bytes: Uint8Array, results: ResultStash, format: "json" | "text") {
  if (!results.programTool || results.write) return undefined;
  if (!loopFits(results.cap, bytes.length, results.programHostCalls ?? CONFIG_DEFAULTS.execute.maxHostCalls))
    return undefined;
  return previewResult(text, format, results.cap);
}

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
    const view = notice.resultId === undefined ? undefined : previewOf(text, bytes, results, format);
    if (view && notice.resultId !== undefined) {
      const shown = previewNotice(view, notice.resultId, bytes.length, results.programTool!);
      return { result: noticeFirst(shown, view.body), truncated: true };
    }
    return { result: noticeFirst(notice, dec.decode(head)), truncated: true };
  });
};

const guardText = function (text: string, results: ResultStash, cap: number, format: "json" | "text") {
  return authFlow<GuardedResult<ToolResult>>(function* () {
    const serialized: string = typeof text === "string" ? text : serializeResultText(text);
    const body = results.secrets?.text(serialized) ?? serialized;
    return yield* upwardStep(guardEncoded(body, enc.encode(body), results, cap, format));
  });
};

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

function escapedHeadOf(bytes: Uint8Array, cap: number): string {
  let limit = cap;
  for (;;) {
    const head = limit === 0 ? "" : dec.decode(headOf(bytes, limit));
    const escaped = enc.encode(JSON.stringify(head)).length;
    if (escaped <= cap || limit === 0) return head;
    limit = Math.max(0, Math.min(limit - 1, Math.floor((limit * cap) / escaped)));
  }
}

const guardContent = function (content: TextContent[], results: ResultStash, cap: number, format: "json" | "text") {
  return authFlow<GuardedResult<ToolResult>>(function* () {
    content = results.secrets?.redact({ content }).content ?? content;
    const only = content.length === 1 ? content[0] : undefined;
    if (only?.type === "text" && typeof only.text === "string") {
      const bytes = enc.encode(only.text);
      if (bytes.length <= cap) return { result: { content }, truncated: false };
      return yield* upwardStep(guardEncoded(only.text, bytes, results, cap, format));
    }
    let text: string;
    try {
      const serialized = JSON.stringify(content);
      text = results.secrets?.text(serialized) ?? serialized;
    } catch {
      return { result: { content }, truncated: false };
    }
    const bytes = enc.encode(text);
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
  diagnostics?: boolean;
}
interface DestructiveCallArgs extends CallArgs {
  reason?: string;
}
interface GetResultArgs {
  id: string;
  page?: number;
  offset?: number;
  maxBytes?: number;
}
interface AuthorizeArgs {
  connector: string;
  force?: boolean;
}
interface RefreshArgs {
  connector: string;
}
interface SkillArgs {
  name?: string;
  file?: string;
}

/**
 * Every meta-tool handler over a registry, one per registered tool. Exported for
 * direct testing; registerMetaTools() wires the explicit tools onto an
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
    defaultToolTimeoutMs?: number | undefined;
    responseCeilingMs?: number | undefined;
    requestStartedAt?: number | undefined;
    readOnly?: boolean | undefined;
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
    heldResults?: HeldResults | undefined;
    onResultRead?: (dependencies: ProgramResultDependency[]) => void;
    downstreamInput?: boolean;
    pagingTool?: "read_result" | undefined;
    programTool?: string | undefined;
    routes?: AgentRouteNames | undefined;
    maxProgramResultChars?: number | undefined;
    maxProgramHostCalls?: number | undefined;
    activitySource?: "native" | undefined;
  } = {},
) {
  const globalCap = registry.maxResultBytes;
  const defaultToolTimeoutMs =
    normalizeTimeoutMs(opts.defaultToolTimeoutMs) ?? CONFIG_DEFAULTS.execute.hostCallTimeoutMs;
  const responseCeilingMs = normalizeTimeoutMs(opts.responseCeilingMs) ?? CONFIG_DEFAULTS.execute.watchdogMs;
  const probeTimeoutMs = normalizeTimeoutMs(opts.probeTimeoutMs) ?? DEFAULT_PROBE_TIMEOUT_MS;
  const discoveryConcurrency = resolveDiscoveryConcurrency(opts.discoveryConcurrency);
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
    friction?: "result_too_large";
  }

  function runCall(call: CallArgs, source: ActivityCallSource): Promise<RunCallOutcome> {
    return runEdge(runCallNative(call, source));
  }
  const runCallNative = /* @__PURE__ */ registerAuth(runCall, function (call: CallArgs, source: ActivityCallSource) {
    return authFlow<RunCallOutcome>(function* () {
      const now = Date.now();
      const ceilingAt = (opts.requestStartedAt ?? now) + responseCeilingMs;
      const remainingMs = ceilingAt - now;
      const timeoutMs = Math.min(normalizeTimeoutMs(call.timeoutMs) ?? defaultToolTimeoutMs, Math.max(1, remainingMs));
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
          outcome.error.details !== undefined ||
          outcome.error.current !== undefined ||
          ["auth_required", "invalid_args", "input_required_unsupported"].includes(outcome.error.code);
        const makeFailedResult = (account?: ConnectorAccount) =>
          jsonResult({
            ok: false,
            error: outcome.error,
            ...(account ? { account } : {}),
            durationMs: outcome.durationMs,
            attempts: outcome.attempts,
            ...(call.diagnostics ? { timing: outcome.timing } : {}),
          });
        const cap = resolveMaxResultBytes(outcome.resolved?.connector.maxResultBytes, globalCap);
        const overCap = (result: ToolResult) => enc.encode(JSON.stringify(result)).length > cap;
        const { account } = outcome.resolved ? connectorAccount(outcome.resolved.connector) : {};
        const withAccount = () => {
          if (!account) return undefined;
          const named = { product: account.product, label: account.label };
          return [
            makeFailedResult(account),
            makeFailedResult(named),
            { ...makeFailedResult(named), content: makeFailedResult().content },
          ].find((result) => !overCap({ ...result, isError: true }));
        };
        let failedResult = withAccount() ?? makeFailedResult();
        if (!recoveryRequired) {
          const { message } = outcome.error;
          let budget = 2 * MAX_TOOL_ERROR_BYTES;
          while (overCap(failedResult) && budget > 0) {
            budget = Math.floor(budget / 2);
            outcome.error.message = clipText(message, budget);
            failedResult = makeFailedResult();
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
                          includeSchemaKeys: args.includeSchemas === "json" || "unlessPlain",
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
        return (yield* upwardStep(authCall<RunCallOutcome>(runCall, [args, "call_destructive_tool"]))).toolResult;
      }),
    ),

    readResult: authMethod(
      (
        args: GetResultArgs,
        options: { signal?: AbortSignal | undefined; onStage?: (stage: ResultReadStage) => void } = {},
      ) =>
        authFlow<ToolResult>(function* () {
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
              options.signal?.throwIfAborted();
              return value;
            }),
          );
          const bodies = new Map<number, string | null>();
          const batches = getNativeStorage(results)?.getMany !== undefined;
          const readChunks = authMethod((indexes: readonly number[]) =>
            authFlow<boolean>(function* () {
              options.onStage?.("result storage");
              options.signal?.throwIfAborted();
              const keys = indexes.map((index) => resultKeys.chunk(args.id, index));
              let readable = true;
              try {
                const values = yield* upwardStep(authStorageMany(results, keys));
                indexes.forEach((index, at) => bodies.set(index, values[at] ?? null));
              } catch {
                readable = false;
              }
              options.signal?.throwIfAborted();
              return readable;
            }),
          );
          const readFirstChunks = authMethod(() =>
            authFlow<string | false | null>(function* () {
              if (!batches)
                return yield* upwardStep(authCall<string | false | null>(read, [resultKeys.chunk(args.id, 0)]));
              const likelyBytes = Math.min(args.maxBytes ?? globalCap, globalCap);
              const likelyOffset = args.offset ?? (args.page ?? 0) * Math.max(4, likelyBytes);
              const readable = yield* upwardStep(
                authCall<boolean>(readChunks, [[0, ...likelyBodyChunks(likelyOffset, likelyBytes)]]),
              );
              return readable && (bodies.get(0) ?? null);
            }),
          );
          const stored =
            opts.heldResults?.stored(args.id) ??
            (yield* upwardStep(authCall<string | false | null>(readFirstChunks, [])));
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
          const surroundingText =
            header[5] === undefined
              ? undefined
              : dec.decode(Uint8Array.from(atob(header[5]), (char) => char.charCodeAt(0)));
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
              chunkBytes < BASE64_GROUP_BYTES ||
              chunkBytes % BASE64_GROUP_BYTES !== 0
            )
              return denied();
            if (args.page !== undefined) {
              const width = Math.max(4, maxBytes);
              requestedOffset = Math.min(total, Math.min(args.page, Math.ceil(total / width)) * width);
            }
            start =
              Math.floor(Math.max(0, Math.min(requestedOffset, total) - 3) / BASE64_GROUP_BYTES) * BASE64_GROUP_BYTES;
            const end = Math.min(total, requestedOffset + maxBytes + 4);
            bytes = new Uint8Array(Math.max(0, end - start));
            const firstChunk = Math.floor(start / chunkBytes);
            const lastChunk = Math.floor(Math.max(end - 1, start) / chunkBytes);
            const missing = Array.from({ length: lastChunk - firstChunk + 1 }, (_, at) => firstChunk + at).filter(
              (index) => index > 0 && !bodies.has(index),
            );
            if (batches && missing.length && !(yield* upwardStep(authCall<boolean>(readChunks, [missing]))))
              return unavailableResult();
            for (let index = firstChunk; index <= lastChunk; index++) {
              const encoded =
                index === 0
                  ? stored.slice(header[0].length)
                  : bodies.has(index)
                    ? (bodies.get(index) ?? null)
                    : yield* upwardStep(authCall<string | false | null>(read, [resultKeys.chunk(args.id, index)]));
              if (encoded === false) return unavailableResult();
              if (encoded === null) {
                return toolError(
                  utilityRecovery("not_found", `Unknown or expired result id "${boundedEchoText(args.id, 96)}"`),
                );
              }
              const chunkStart = index * chunkBytes;
              const from = Math.max(start, chunkStart) - chunkStart;
              const to = Math.min(end, chunkStart + chunkBytes, total) - chunkStart;
              const binary = atob(
                encoded.slice(
                  (from / BASE64_GROUP_BYTES) * BASE64_GROUP_CHARS,
                  Math.ceil(to / BASE64_GROUP_BYTES) * BASE64_GROUP_CHARS,
                ),
              );
              for (let at = from; at < to; at++) {
                bytes[chunkStart + at - start] = binary.charCodeAt(at - from);
              }
            }
          }
          const offset = start + alignStartToCharBoundary(bytes, requestedOffset - start);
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
          const pageHeader = {
            resultId: args.id,
            offset,
            bytes: Math.max(0, end - offset),
            totalBytes: total,
            hasMore,
            ...(hasMore ? { nextOffset: end } : {}),
            ...(surroundingText === undefined ? {} : { surroundingText }),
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

    refreshCatalog: authMethod((args: RefreshArgs) =>
      authFlow<ToolResult>(function* () {
        let refresh: CatalogRefreshResult;
        try {
          refresh = yield* upwardStep(authInvoke<CatalogRefreshResult>(catalog, "refreshConnector", [args.connector]));
        } catch (err) {
          return errorResult(msg(err));
        }
        return refresh.error ? { ...jsonResult(refresh), isError: true } : jsonResult(refresh);
      }),
    ),
  };
  if (!opts.activity?.recordOperation) return methods;
  const track = <P extends unknown[], A>(
    name: "search" | "skill" | "result" | "authorize" | "refresh",
    method: (...args: P) => Promise<A>,
  ) => authMethod((...args: P) => operationActivity(opts.activity, registry, name, authCall<A>(method, args)));
  return {
    ...methods,
    skills: track("skill", methods.skills),
    searchTools: track("search", methods.searchTools),
    readResult: track("result", methods.readResult),
    authorizeConnector: track("authorize", methods.authorizeConnector),
    refreshCatalog: track("refresh", methods.refreshCatalog),
  };
}

// Upstream: https://github.com/anomalyco/opencode/issues/63603 opencode's code mode shows only a description's first line, cut at 120 characters
const SEARCH_DESC = (readOnly: boolean, program: string) =>
  `${readOnly ? `Find an address and schema in this read-only catalog; search reads inside ${program}.` : `Find a tool's address and schema in the catalog, mainly a write for ${META_ROUTES.write}; read work: ${program}.`}
${readOnly ? "Writes show callable: false; this endpoint refuses them. " : ""}Use 2–4 action/object terms and includeSchemas="compact"; set connector when known. Empty query browses. safety filters classification. Read catalogErrors and any absence before choosing a tool. While hasMore is true, repeat with the same filters and offset: nextOffset.`;
const CALL_DESC = (readOnly: boolean, program: string) =>
  `Read connector.tool; other reads: ${program}.
Use the catalog classification. call_tool accepts reads. Unclassified tools default to writes unless reviewed by the deployment.${readOnly ? " Writes are refused here." : ""} Retained output may have nextAction.`;
const CALL_DESTRUCTIVE_DESC = `Run one permitted write at a known connector.tool address.
Check the tool's schema and consequences, then optionally include a short reason for the human reviewer; it grants nothing and is not sent downstream. Never resend a write to see its output.`;
const CALL_DESTRUCTIVE_READ_ONLY_DESC = `This read-only endpoint refuses every write sent here; run reads with ${META_ROUTES.read} or ${META_ROUTES.program} instead.
Search and describe list writes with callable: false; a read sent here still runs.`;
const AUTHORIZE_DESC = `Request a connector's sign-in or credential handoff.
Use after auth_required or downstream_oauth_required when the error carries no link, or for a fresh link; an error's authorizationUrl or operatorUrl needs no call. Returns an OAuth or credential handoff, or required configuration. A configured credential reports presence only: if a call just failed on authentication or configuration, give the retained handoff to the operator; otherwise proceed with the call. force=true restarts OAuth when the verified user opens the /connect URL. Never accepts credentials.`;
const REFRESH_DESC = `Reload one connector's tool catalog from its server now; only when its tools just changed.
Use only with a specific reason: the user just deployed or changed a tool there, or a tool they say exists is missing. Never a routine step before search or after an error; catalogs refresh on their own. Each connector reloads at most once a minute for all callers; a sooner call returns refreshed: false and contacts nothing.`;
const NATIVE_GRANTED_MAX_BYTES = 1_024;
const SKILL_SOURCES_MAX_BYTES = 600;
const SKILLS_DESC = (connectorGuides: boolean, sources: readonly { id: string; description: string | undefined }[]) =>
  (connectorGuides
    ? "Omit name to list. Pass a listed name to read it, and file for a UTF-8 path. Includes connector guides."
    : "Omit name to list. Pass a listed name to read it, and file for a UTF-8 path. Read usage for guidance.") +
  (sources.length === 0
    ? ""
    : `\nDeployment skills are named <source>:<skill>. Sources: ${connectorList(
        sources.map((source) => (source.description ? `${source.id} (${source.description})` : source.id)),
        SKILL_SOURCES_MAX_BYTES,
      )}.`);

const GUIDE_NOTES = {
  search: " guideRequired: true is advisory: fetch its named guide first.",
  destructive: " Fetch any connector guide discovery names first.",
} as const;

function describedFor(registry: RegistryView, base: string, note: keyof typeof GUIDE_NOTES): string {
  return hasConnectorGuides(registry.listConnectors()) ? base + GUIDE_NOTES[note] : base;
}

const READ_ONLY_REMOTE = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
} as const;

const READ_ONLY_LOCAL = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const CALL_INPUT_SCHEMA = {
  address: z
    .string({ error: 'expected a string such as "connector.tool". Send { address, args }.' })
    .meta({ "x-mcp-header": "Address" }),
  args: z.record(z.string(), z.unknown()).optional(),
  resultMode: z.enum(["mcp", "value"]).optional(),
  timeoutMs: z.number().int().positive().optional(),
  diagnostics: z.boolean().optional(),
};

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
      reason: z.string().max(500).optional(),
    },
    CALL_SHAPE,
  ),
);

const READ_RESULT_DESC =
  "Read a retained result by id.\nContinue with offset: nextOffset while hasMore, or use a zero-based page with fixed maxBytes. Never repeat a write for output.";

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

const REFRESH_INPUT = advertisedInputSchema(z.object({ connector: z.string() }));

/**
 * Register the six explicit meta-tools onto an McpServer instance.
 * `registerExecuteTool` adds the seventh, `execute_code`. Broad discovery and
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
      ...toolMeta(
        ctx.native ? { "dev.connecta/surface": { surface: "native", ...ctx.native } } : {},
        registry.listSkillSources().length > 0 ? ALWAYS_LOAD_META : {},
      ),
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

  server.registerTool(
    "refresh_catalog",
    {
      description: REFRESH_DESC,
      inputSchema: REFRESH_INPUT,
      outputSchema: REFRESH_OUTPUT,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    authMethod((args: { connector: string }, request: ServerContext) =>
      authFlow<ToolResult>(function* () {
        bindRequest(request);
        return withinOutputSchema(
          REFRESH_OUTPUT,
          yield* upwardStep(authInvoke<ToolResult>(mt, "refreshCatalog", [args as RefreshArgs])),
        );
      }),
    ),
  );

  return undefined;
}
