import { operationActivity } from "./operation-activity.js";
import { SkillLookupError, SkillRequestError } from "./skills.js";
import { skillLookupRecovery, utilityRecovery } from "./utility-recovery.js";
import { META_ROUTES, routeNames } from "./agent-routes.js";
import { isWriteLike, READ_PROGRAM_SOURCE } from "./tool-safety.js";
import type { AgentRouteNames } from "./types.js";
import { authCall, authFlow, authInvoke, authMethod } from "./auth/native.js";
import { nativeCallAction, nativeRecovery } from "./native-recovery.js";
import { nativeToolName } from "./native-tools.js";
import type { GuestBlock, GuestNativeBlock } from "./guest-types.js";
import {
  GUEST_API_DECLARATION,
  GUEST_FUNCTIONS,
  UNCOUNTED_GUEST_FUNCTIONS,
  type GuestFunctionSpec,
} from "./guest-functions.js";
import { bindMcpClient, type McpClientContext } from "./mcp-client-context.js";
import type { AuthElicitation } from "./auth-elicitation.js";
import { CONFIG_DEFAULTS } from "./config-defaults.js";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { Cause, Deferred, Duration, Effect, Exit, type Scope } from "effect";
import * as z from "zod";
import type { ActivityRequestContext } from "./activity.js";
import { advertisedInputSchema } from "./advertised-schema.js";
import {
  boundedDiscoveryText,
  CatalogService,
  DiscoveryPolicyError,
  flatSearchResult,
  MAX_DISCOVERY_RESULT_BYTES,
  type ResolvedCatalogTool,
} from "./catalog-service.js";
import type { DeferredWork } from "./connector-scope.js";
import {
  createMetaTools,
  guardProgramReturn,
  jsonResult,
  pageProgramResult,
  releaseStashedResult,
  type KeepTransfer,
  type ProgramResultDependency,
  type ResultReadStage,
  type ToolResult,
} from "./meta-tools.js";
import {
  PROGRAM_RESULT_INLINE_BYTES,
  PROGRAM_RESULT_PAGE_BYTES,
  PROGRAM_RESULT_READ_BYTES,
  PROGRAM_RESULT_WIRE_BYTES,
  TransferMemory,
  type MemoryTransfer,
  type ProgramResultHandle,
} from "./program-result.js";
import { MAX_EXECUTE_LOG_CHARS, MAX_EXECUTE_RESULT_CHARS, truncateExecuteText } from "./executor-result.js";
import { ExecutorAdmissionError, ExecutorExecutionError, isAdmittingExecutor } from "./executor-admission.js";
import {
  boundedEchoText,
  clipSerialized,
  ConnectorCallError,
  MAX_TOOL_ERROR_BYTES,
  msg,
  type CallErrorDetails,
} from "./errors.js";
import { DEFAULT_MAX_WRITES, ProgramWrites, writeStateOf } from "./program-writes.js";
import { callOutcome, ProgramCalls, RETAINED_READS_NOTE, type RetainRead } from "./program-calls.js";
import { InvocationFailure, InvocationService, timed, type WriteDecision } from "./invocation.js";
import { guestPrelude, programError, wrapGuestProgram } from "./guest-runtime.js";
import { EXECUTE_OUTPUT, withinOutputSchema } from "./meta-output.js";
import { ALWAYS_LOAD_META, resultSizeMeta, toolMeta } from "./host-tool-meta.js";
import { normalizeProgramSource } from "./program-source.js";
import { readResource } from "./resource-read.js";
import { failureRecord, logFailure } from "./operator-record.js";
import { HeldResults, sealHeldResults } from "./result-seal.js";
import { redactAgentOutput, sentSecretsForRequest, type SentSecrets } from "./sent-secrets.js";
import type { RegistryView } from "./registry.js";
import { dispatchFloorMs, normalizeTimeoutMs } from "./timeout.js";
import { fromSignal, runEdge, withDeadlineEffect } from "./runtime/run.js";
import { closeScope } from "./runtime/connector-scope.js";
import { RequestScope, requestOwner } from "./runtime/request-scope.js";
import { executorProgram } from "./runtime/executor.js";
import {
  connectorGuide,
  connectorAccount,
  connectorGuideRequired,
  connectorInventoryLabel,
  connectorInventoryPurpose,
  connectorInventoryTitle,
  grantOnlyConnectors,
  hasConnectorGuides,
  SkillsRegistry,
} from "./skills.js";
import type { ConnectorInventoryFacts } from "./skills.js";
import type { AdmittingExecutor, ExecuteResult, Executor, ExecutorLease, ExecutorProvider, Logger } from "./types.js";

/** Keep one model-written program from amplifying into an unbounded fan-out. */
const EXECUTE_MAX_HOST_CALLS = CONFIG_DEFAULTS.execute.maxHostCalls;
const EXECUTE_HOST_CALL_TIMEOUT_MS = CONFIG_DEFAULTS.execute.hostCallTimeoutMs;
/** Above every program in the recorded evals, below the QuickJS IPC ceiling. */
const EXECUTE_MAX_CODE_BYTES = 64 * 1024;
const MAX_LOGGED_ADDRESS_BYTES = 256;
/** All of one run's stash reclaim, in milliseconds of waiting on storage. */
const RECLAIM_BUDGET_MS = 1_000;
/**
 * Reclaims per run. Each freed slot lets another read stash and page again, so unbounded
 * reclaim keeps a program spending storage queries that a full stash would have ended.
 */
const RECLAIM_MAX_PER_RUN = 3;
/**
 * The outer ceiling on one execution. It sits above both executors' own
 * deadlines (QuickJS 30s, the Dynamic Worker 60s), so a healthy executor
 * always reports its own timeout first and this fires only for one that
 * never settles at all.
 */
const EXECUTE_WATCHDOG_MS = CONFIG_DEFAULTS.execute.watchdogMs;
/**
 * How long before a deadline a program's reads stop: the time the guest gets
 * to receive their `timeout` and return what it has.
 */
const READ_DEADLINE_MARGIN_MS = 1_000;
const readMarginMs = (deadlineMs: number) => Math.min(READ_DEADLINE_MARGIN_MS, Math.floor(deadlineMs / 10));

/**
 * When a run's reads stop: before the executor's deadline, measured from now,
 * and before the response ceiling, which queueing may already have spent.
 */
function readDeadlineAt(executor: Executor, ceiling: ResponseCeiling): number {
  const beforeCeiling = ceiling.at - readMarginMs(ceiling.ms);
  const { deadlineMs } = executor;
  if (deadlineMs === undefined) return beforeCeiling;
  return Math.min(beforeCeiling, Date.now() + deadlineMs - readMarginMs(deadlineMs));
}

/** The least time before reads stop that a run's downstream call is sent with. */
function runDispatchFloorMs(executor: Executor, ceiling: ResponseCeiling): number {
  return dispatchFloorMs(Math.min(executor.deadlineMs ?? ceiling.ms, ceiling.ms));
}

type ProgramRoute = "execute_code" | typeof READ_PROGRAM_SOURCE;

const programRoute = (readProgram: boolean | undefined): ProgramRoute =>
  readProgram ? READ_PROGRAM_SOURCE : "execute_code";

/** The time by which a request must have its answer, counted from its arrival (`execute.watchdogMs`). */
interface ResponseCeiling {
  /** The program tool whose request this ceiling bounds; its messages name it. */
  route: ProgramRoute;
  ms: number;
  at: number;
  startedAt: number;
  /**
   * The absolute deadline for work after the run that may still hold its
   * response, such as storing what it leaves for recovery. Past `at`, because a
   * run the ceiling ended has this to do too; still short of the client's limit.
   */
  answerBy: number;
}

/** Past the ceiling, room to store what a run leaves behind. Default 57 s against a 60 s client. */
const RESPONSE_STORAGE_MARGIN_MS = 2_000;

function responseCeiling(route: ProgramRoute, startedAt: number, ms: number): ResponseCeiling {
  const at = startedAt + ms;
  return { route, ms, at, startedAt, answerBy: at + Math.min(RESPONSE_STORAGE_MARGIN_MS, Math.floor(ms / 10)) };
}

/** Refuse a run with no time left to start. Nothing has run, so running it again is safe. */
const startable = (ceiling: ResponseCeiling): Effect.Effect<void, InvocationFailure> =>
  Effect.suspend(() => {
    const elapsedMs = Date.now() - ceiling.startedAt;
    return elapsedMs < ceiling.ms
      ? Effect.void
      : Effect.fail(
          new InvocationFailure({
            code: "timeout",
            message: `Operation "${ceiling.route}" used its ${ceiling.ms}ms response ceiling before it started, so it did not run and sent nothing. Run it again.`,
            retryable: true,
            details: { operation: ceiling.route, stage: "response ceiling", elapsedMs, deadlineMs: ceiling.ms },
          }),
        );
  });
/**
 * Room to name every connector of a typical deployment. Past it, complete
 * entries plus an exact omission count stay inside this byte cap.
 */
export const CONNECTOR_INVENTORY_MAX_BYTES = 1_024;
const DESCRIPTION_CUTOFF_CHARS = 4_096;
/**
 * Default budgets for `connecta.emit`. The byte budget is a transport bound,
 * not a context bound — emitted image/audio blocks reach the model as media,
 * not base64 text — so it sits far above the 24k return-value guard: room for
 * two or three real screenshots after base64's 4/3 inflation, well short of a
 * file-hosting ambition (design record M5).
 */
export const EXECUTE_MAX_EMITTED_BYTES = CONFIG_DEFAULTS.execute.maxEmittedBytes;
export const EXECUTE_MAX_EMITTED_BLOCKS = CONFIG_DEFAULTS.execute.maxEmittedBlocks;
const CALL_SIGNATURE =
  "Use connecta.call(address, args?, { timeoutMs? }) or connecta.call({ address, args?, timeoutMs? }). address must be a canonical connector.tool string. timeoutMs must be a positive whole number of milliseconds.";
const diagnosticsEncoder = new TextEncoder();

type ExecuteDiagnosticOperation = "search" | "describe" | "call" | "read";

interface ExecuteOperationDiagnostics {
  operation: ExecuteDiagnosticOperation;
  count: number;
  failures: number;
  durationMs: number;
  resultBytes: number;
  catalogMs: number;
  connectorMs: number;
}

class ExecuteDiagnostics {
  private readonly started = Date.now();
  private readonly operations = new Map<ExecuteDiagnosticOperation, ExecuteOperationDiagnostics>();
  admissionMs = 0;
  setupMs = 0;
  executorWallMs = 0;
  private emitted?: { count: number; bytes: number };

  /** Numbers only, per R8 — and only once something was emitted, so a
   * non-emitting run's diagnostics stay byte-for-byte what they were. */
  recordEmitted(count: number, bytes: number): void {
    if (count > 0) this.emitted = { count, bytes };
  }

  private stats(operation: ExecuteDiagnosticOperation) {
    let stats = this.operations.get(operation);
    if (!stats) {
      stats = {
        operation,
        count: 0,
        failures: 0,
        durationMs: 0,
        resultBytes: 0,
        catalogMs: 0,
        connectorMs: 0,
      };
      this.operations.set(operation, stats);
    }
    return stats;
  }

  recordCatalog(operation: "search" | "describe", durationMs: number, ok: boolean, result?: unknown): void {
    const stats = this.stats(operation);
    stats.count++;
    stats.failures += ok ? 0 : 1;
    stats.durationMs += durationMs;
    stats.catalogMs += durationMs;
    if (ok) stats.resultBytes += serializedDiagnosticBytes(result);
  }

  recordCall(outcome: {
    ok: boolean;
    durationMs: number;
    timing: { catalogMs: number; connectorMs: number };
    value?: unknown;
  }): void {
    const stats = this.stats("call");
    stats.count++;
    if (outcome.ok) stats.resultBytes += serializedDiagnosticBytes(outcome.value);
    stats.failures += outcome.ok ? 0 : 1;
    stats.durationMs += outcome.durationMs;
    stats.catalogMs += outcome.timing.catalogMs;
    stats.connectorMs += outcome.timing.connectorMs;
  }

  recordRead(durationMs: number, connectorMs: number, ok: boolean, value?: unknown): void {
    const stats = this.stats("read");
    stats.count++;
    stats.failures += ok ? 0 : 1;
    stats.durationMs += durationMs;
    stats.connectorMs += connectorMs;
    if (ok) stats.resultBytes += serializedDiagnosticBytes(value);
  }

  finish(): {
    timing: {
      totalMs: number;
      admissionMs: number;
      setupMs: number;
      executorWallMs: number;
      catalogMs: number;
      connectorMs: number;
    };
    operations: ExecuteOperationDiagnostics[];
    emitted?: { count: number; bytes: number };
  } {
    const operations = [...this.operations.values()];
    return {
      timing: {
        totalMs: Date.now() - this.started,
        admissionMs: this.admissionMs,
        setupMs: this.setupMs,
        executorWallMs: this.executorWallMs,
        catalogMs: operations.reduce((sum, item) => sum + item.catalogMs, 0),
        connectorMs: operations.reduce((sum, item) => sum + item.connectorMs, 0),
      },
      operations,
      ...(this.emitted ? { emitted: this.emitted } : {}),
    };
  }
}

/**
 * Guest-authored blocks exclude pointers (INV-3). Native call blocks are
 * retained on the host and forwarded only through request-local references.
 */

const EMIT_SHAPE_HINT = '{ type: "text", text } or { type: "image" | "audio", data (base64), mimeType }';

/**
 * Strict M1 validation: required fields present and string-valued, nothing
 * else — no `annotations`, no `_meta`, no sugar forms. Rejected rather than
 * stripped, because silently deleting fields would deliver something the
 * program did not ask to emit.
 */
function requireEmittedBlock(raw: unknown): GuestBlock {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw guestFailure("invalid_args", `connecta.emit accepts exactly one content block: ${EMIT_SHAPE_HINT}`);
  }
  const block = raw as Record<string, unknown>;
  if (block.format === "paged" || ((block.format === "json" || block.format === "text") && "data" in block)) {
    const recovery =
      typeof block.resultId === "string"
        ? ` Retained output: use connecta.result(${JSON.stringify(block.resultId)}, { offset: 0 }) in a new program, then continue from nextOffset while hasMore. Do not repeat the write for output.`
        : "";
    throw guestFailure(
      "invalid_args",
      (block.format === "paged"
        ? "This paged result has no inline content to emit. If it has a resultId, read it with connecta.result and return a reduction or emit an authored block. For missing write output, read the target or report it unavailable. Never repeat the write for output."
        : "connecta.emit cannot forward a { format, data } result with no native content. Return the value (or reduce it first); emit accepts native call content or an authored text, image, or audio block.") +
        recovery,
    );
  }
  const fields =
    block.type === "text"
      ? ["type", "text"]
      : block.type === "image" || block.type === "audio"
        ? ["type", "data", "mimeType"]
        : undefined;
  if (!fields) {
    throw guestFailure(
      "invalid_args",
      `connecta.emit supports content types "text", "image", and "audio"; got ${JSON.stringify(block.type)}`,
    );
  }
  for (const field of fields) {
    if (typeof block[field] !== "string") {
      throw guestFailure("invalid_args", `connecta.emit block field "${field}" must be a string: ${EMIT_SHAPE_HINT}`);
    }
  }
  const extra = Object.keys(block).filter((key) => !fields.includes(key));
  if (extra.length > 0) {
    throw guestFailure(
      "invalid_args",
      `connecta.emit block carries unsupported field(s) ${extra.map((key) => JSON.stringify(key)).join(", ")}; a "${String(block.type)}" block is exactly { ${fields.join(", ")} }`,
    );
  }
  if (block.type === "image") {
    if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(block.mimeType as string)) {
      throw guestFailure(
        "invalid_args",
        "connecta.emit image mimeType must be image/png, image/jpeg, image/gif, or image/webp.",
      );
    }
    const data = block.data as string;
    // RFC 4648 alphabet, complete quads and canonical padding, including zero
    // pad bits. Decode only the last quad; validation does not copy the image.
    if (
      !data.length ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data) ||
      btoa(atob(data.slice(-4))) !== data.slice(-4)
    ) {
      throw guestFailure(
        "invalid_args",
        "connecta.emit image data must be nonempty, strict base64 with canonical padding.",
      );
    }
  }
  return raw as GuestBlock;
}

export class EmitCollector {
  readonly blocks: GuestNativeBlock[] = [];
  bytes = 0;
  textChars = 0;
  constructor(
    readonly maxBytes: number,
    readonly maxBlocks: number,
    private readonly diagnostics?: ExecuteDiagnostics,
    private readonly maxResultChars = MAX_EXECUTE_RESULT_CHARS,
  ) {}

  accept(raw: unknown): void {
    this.acceptNative([requireEmittedBlock(raw)]);
  }

  /** Only the host's retained downstream result may enter this path. */
  acceptNative(blocks: GuestNativeBlock[]): void {
    let bytes = this.bytes;
    let textChars = this.textChars;
    let count = this.blocks.length;
    for (const block of blocks) {
      if (count >= this.maxBlocks) {
        throw guestFailure(
          "budget_exceeded",
          `connecta.emit block-count budget exceeded: ${this.maxBlocks} block(s) maximum, 0 blocks remaining; ${this.maxBytes - bytes} of ${this.maxBytes} serialized bytes remaining`,
        );
      }
      const serialized = JSON.stringify(block);
      const size = diagnosticsEncoder.encode(serialized).byteLength;
      if (bytes + size > this.maxBytes) {
        throw guestFailure(
          "budget_exceeded",
          `connecta.emit byte budget exceeded: block is ${size} serialized bytes with ${this.maxBytes - bytes} of ${this.maxBytes} remaining`,
        );
      }
      textChars += block.type === "text" ? serialized.length : 0;
      // Embedded resource text shares the result cap too; binary blobs use
      // the transport budget, just like images and audio.
      if (block.type === "resource" && "text" in block.resource) textChars += serialized.length;
      if (textChars > this.maxResultChars - 512) {
        throw guestFailure(
          "result_too_large",
          `Emitted text shares the ${this.maxResultChars.toLocaleString("en-US")}-character program result limit. Reduce the text before emitting it.`,
        );
      }
      count++;
      bytes += size;
    }
    this.textChars = textChars;
    this.bytes = bytes;
    this.blocks.push(...blocks);
    this.diagnostics?.recordEmitted(this.blocks.length, this.bytes);
  }
}

/** Bound both JSON size and object amplification before retaining native blocks. */
class NativePresentationLimit extends Error {}

function boundedNativeValue<T>(value: T, maxBytes: number, copy: boolean): { value: T; bytes: number } {
  let bytes = 0;
  let nodes = 0;
  // Empty objects cost only two JSON bytes but much more heap. Derive the
  // allocation ceiling from the transport budget, with a fixed stack ceiling.
  const maxNodes = Math.floor(Math.min(maxBytes, PROGRAM_RESULT_INLINE_BYTES) / 32);
  const active = new Set<object>();
  const charge = (size: number) => {
    bytes += size;
    if (bytes > maxBytes) throw new NativePresentationLimit();
  };
  const string = (text: string) => {
    // Count JSON escapes and UTF-8 directly, without allocating a potentially
    // six-times-larger escaped string or byte buffer just to reject it.
    if (text.length > maxBytes - bytes) throw new NativePresentationLimit();
    charge(2);
    for (let i = 0; i < text.length; i++) {
      const unit = text.charCodeAt(i);
      if (unit === 34 || unit === 92 || unit === 8 || unit === 9 || unit === 10 || unit === 12 || unit === 13)
        charge(2);
      else if (unit < 32) charge(6);
      else if (unit < 128) charge(1);
      else if (unit < 2048) charge(2);
      else if (
        unit >= 0xd800 &&
        unit <= 0xdbff &&
        text.charCodeAt(i + 1) >= 0xdc00 &&
        text.charCodeAt(i + 1) <= 0xdfff
      ) {
        charge(4);
        i++;
      } else charge(unit >= 0xd800 && unit <= 0xdfff ? 6 : 3);
    }
  };
  const visit = (item: unknown, depth: number): unknown => {
    if (++nodes > maxNodes || depth > 64) throw new NativePresentationLimit();
    if (typeof item === "string") {
      string(item);
      return item;
    }
    if (item === null || typeof item === "boolean" || typeof item === "number") {
      charge(JSON.stringify(item).length);
      return item;
    }
    if (typeof item !== "object" || active.has(item)) throw new NativePresentationLimit();
    const array = Array.isArray(item);
    if (![array ? Array.prototype : Object.prototype, null].includes(Object.getPrototypeOf(item)))
      throw new NativePresentationLimit();
    const jsonHook = Object.getOwnPropertyDescriptor(item, "toJSON");
    if (jsonHook && (!("value" in jsonHook) || typeof jsonHook.value === "function"))
      throw new NativePresentationLimit();
    active.add(item);
    charge(2);
    if (array) {
      if (item.length > maxNodes - nodes) throw new NativePresentationLimit();
      const result: unknown[] | undefined = copy ? [] : undefined;
      for (let i = 0; i < item.length; i++) {
        if (i) charge(1);
        const descriptor = Object.getOwnPropertyDescriptor(item, String(i));
        if (descriptor && !("value" in descriptor)) throw new NativePresentationLimit();
        const child = visit(descriptor?.value ?? null, depth + 1);
        result?.push(child);
      }
      active.delete(item);
      return result;
    }
    const result: Record<string, unknown> | undefined = copy ? {} : undefined;
    let first = true;
    for (const key in item) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor?.enumerable) continue;
      if (!("value" in descriptor)) throw new NativePresentationLimit();
      if (descriptor.value === undefined) continue;
      if (!first) charge(1);
      first = false;
      string(key);
      charge(1);
      const child = visit(descriptor.value, depth + 1);
      if (result)
        Object.defineProperty(result, key, { value: child, enumerable: true, writable: true, configurable: true });
    }
    active.delete(item);
    return result;
  };
  return { value: visit(value, 0) as T, bytes };
}

/** A positive whole-number budget, or the default when the value is unusable. */
function resolveBudget(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.trunc(value) : fallback;
}

function serializedDiagnosticBytes(value: unknown): number {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? 0 : diagnosticsEncoder.encode(text).byteLength;
  } catch {
    // The executor's normal result guard owns the error. Diagnostics must
    // never turn measurement into a second failure path.
    return 0;
  }
}

function guestFailure(code: string, message: string, retryable = false): InvocationFailure {
  return new InvocationFailure(
    ["unavailable", "unsupported_capability", "input_required_unsupported"].includes(code)
      ? utilityRecovery(code, message, retryable)
      : { code, message, retryable },
  );
}

/**
 * E1/X11: bound typed host failure metadata, including JSON escapes, before transport.
 * The guest keeps this text, and may return it after a later call registers a credential it
 * holds, so the message is cut between tokens.
 * Keep optional recovery whole: clipping an address or echoed args could turn
 * recovery into a different call. Oversized metadata is omitted instead.
 */
function boundedGuestFailure(failure: InvocationFailure): InvocationFailure {
  let details: CallErrorDetails = {
    ...failure.details,
    code: clipSerialized(failure.details.code, 128),
    message: clipSerialized(failure.details.message, 2_000),
  };
  // Keep typed metadata below the executor bridge bound.
  if (JSON.stringify(details).length > 3_700) {
    details = {
      code: details.code,
      message: details.message,
      retryable: details.retryable,
      ...(details.retryAfterMs !== undefined ? { retryAfterMs: details.retryAfterMs } : {}),
    };
  }
  return new InvocationFailure(details);
}

/**
 * Expose one host provider and typed guest errors. Catalogs load only when
 * the program calls a tool or asks search/describe. Without a `transferMemory`
 * every oversized read takes the stash.
 */
export async function buildSandboxProviders(
  registry: RegistryView,
  baseUrl: string,
  _logger: Logger,
  activity?: ActivityRequestContext,
  limits: Partial<SandboxLimits> = {},
): Promise<ExecutorProvider[]> {
  return [
    sandboxProvider(registry, baseUrl, activity, {
      ...limits,
      transferMemory: limits.transferMemory ?? new TransferMemory(0),
    }),
  ];
}

interface SandboxLimits {
  /** Route names for text the program's calls write: the request's surface. */
  routes?: AgentRouteNames | undefined;
  /** A read-only program on a writable endpoint: refuse write-like calls, mark them in discovery. */
  readProgram?: boolean | undefined;
  /** Names paging and other read follow-ups from a program, whichever program route it ran on. */
  followUpRoutes?: AgentRouteNames | undefined;
  resultDependencies?: ProgramResultDependency[];
  sentSecrets?: SentSecrets;
  defaultToolTimeoutMs?: number | undefined;
  programDeadlineAt?: number | undefined;
  /** When reads stop, shortly before the executor's own deadline. Writes are exempt (W9). */
  readDeadlineAt?: number | undefined;
  /** No downstream call is sent with less than this left before reads stop. Default 0. */
  dispatchFloorMs?: number | undefined;
  signal?: AbortSignal | undefined;
  hostCalls?: HostCalls | undefined;
  maxHostCalls?: number | undefined;
  hostCallTimeoutMs?: number | undefined;
  discoveryConcurrency?: number | undefined;
  /** Per-connector deadline for in-program catalog probes. Default 30_000. */
  probeTimeoutMs?: number | undefined;
  /** Terminal host refusal, never delivered as a guest rejection. */
  onHostCallBudgetExceeded?: ((failure: InvocationFailure) => void) | undefined;
  diagnostics?: ExecuteDiagnostics | undefined;
  /**
   * Where `connecta.emit` collects. The handler that will deliver the
   * blocks owns it; without one, emit fails loudly rather than accept
   * blocks nobody will ever return.
   */
  emitCollector?: EmitCollector | undefined;
  /** Runtime-owned tail for stale catalog refreshes. */
  defer?: DeferredWork | undefined;
  /** The endpoint refuses every write. Resolved by the host route; default writable. */
  readOnly?: boolean | undefined;
  /** Writes one program may send on a writable endpoint. Default 10. */
  maxWrites?: number | undefined;
  /** The program's writes, for close and drain. */
  programWrites?: ProgramWrites | undefined;
  /** What `connecta.result(id, { all: true })` delivers. */
  readBytes?: number | undefined;
  /** The run's read bytes held for transfer, closed with the run; past its limit reads stash. */
  transferMemory: TransferMemory;
  /** Cancel calls still resolving or waiting for admission at run end. */
  dispatchController?: AbortController | undefined;
  /** Set when a program read a result field off an unawaited host call. */
  unawaited?: { read: boolean } | undefined;
  /** The run's retained results, which it seals when it ends. */
  heldResults?: HeldResults | undefined;
  programCalls?: ProgramCalls | undefined;
}

/** Numeric accounting only; no addresses, arguments, or results. */
class HostCallBudgetExceeded extends InvocationFailure {
  constructor(
    readonly hostCalls: {
      attempted: number;
      admitted: number;
      succeeded: number;
      failed: number;
    },
    maxHostCalls: number,
    route: ProgramRoute,
  ) {
    super({
      code: "budget_exceeded",
      message: `${route} host-call budget exceeded (${maxHostCalls} calls maximum); the run returned nothing. Split the rest across programs of at most ${maxHostCalls} calls each${route === READ_PROGRAM_SOURCE ? "." : "; do not resend any write it sent."}`,
      retryable: false,
    });
  }
}

interface HostCalls {
  attempted: number;
  admitted: number;
  succeeded: number;
  failed: number;
}

type SettleWrite = (state: ReturnType<typeof writeStateOf>) => void;

interface StashTransfer {
  kind: "stash";
  id: string;
  offset: number;
  reclaim?: { totalBytes: number };
  finished?: boolean;
}

const transferDecoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });

interface Sending {
  settle?: SettleWrite;
  rewritten: boolean;
  retain?: RetainRead;
  reuse?: string;
}

type GuestOperation = (...args: unknown[]) => Effect.Effect<unknown, unknown>;

/** The host implementation of each registry function; a missing or extra binding fails typecheck. */
type GuestBindings = {
  [F in GuestFunctionSpec as F["name"]]: F["budget"] extends "once" ? () => void : GuestOperation;
};

function nativeDirectStep(error: CallErrorDetails, resolved: ResolvedCatalogTool): Effect.Effect<CallErrorDetails> {
  const action = error.nextAction;
  if (!action || !("tool" in action) || (action.tool !== "call_tool" && action.tool !== "call_destructive_tool"))
    return Effect.succeed(error);
  return authCall<string>(nativeToolName, [
    resolved.connector.id,
    resolved.definition.name,
    action.tool === "call_tool" ? "read" : "write",
  ]).pipe(
    Effect.map(
      (wireName) => ({ ...error, nextAction: nativeCallAction(action, error.code, wireName) }) as CallErrorDetails,
    ),
    Effect.catch(() => Effect.succeed(error)),
  );
}

/**
 * The `connecta` provider for one execution.
 *
 * Building it is synchronous and loads nothing. Each function is a Promise
 * edge the executor awaits, and behind it one host call is one fiber: spend
 * the budget, do the operation, and retain a typed failure for the
 * executor bridge to rebuild inside the guest. Nothing is shared between those fibers
 * but the budget counters and this request's catalog. Budget exhaustion ends
 * the whole run, including calls the program never awaits.
 */
function sandboxProvider(
  registry: RegistryView,
  baseUrl: string,
  activity: ActivityRequestContext | undefined,
  limits: SandboxLimits,
  requestScope: object = {},
): ExecutorProvider {
  const sentSecrets = sentSecretsForRequest(requestScope, limits.sentSecrets);
  // All host calls made by one execute_code invocation share a downstream
  // connection, while a later invocation receives a fresh request scope.
  const hostAccessSignal = limits.dispatchController
    ? AbortSignal.any([limits.dispatchController.signal, ...(limits.signal ? [limits.signal] : [])])
    : limits.signal;
  const catalog = new CatalogService(registry, baseUrl, {
    requestScope,
    requestSignal: hostAccessSignal,
    readOnly: limits.readOnly,
    // A program that just missed an address cannot call search_tools.
    searchRoute: "connecta.search",
    markUncallableWrites: limits.readProgram,
    concurrency: limits.discoveryConcurrency,
    probeTimeoutMs: limits.probeTimeoutMs,
    defer: limits.defer,
    routes: limits.routes,
  });
  const invocation = new InvocationService(registry, catalog, activity);
  const route = programRoute(limits.readProgram);
  const maxHostCalls = Math.max(1, Math.trunc(limits.maxHostCalls ?? EXECUTE_MAX_HOST_CALLS));
  const hostCallTimeoutMs = Math.max(1, Math.trunc(limits.hostCallTimeoutMs ?? EXECUTE_HOST_CALL_TIMEOUT_MS));
  const { signal, diagnostics, programWrites } = limits;
  /** The part of `requestedMs` left before reads stop; never below one tick. */
  const readBudget = (requestedMs: number) =>
    Math.min(requestedMs, Math.max(1, (limits.readDeadlineAt ?? Infinity) - Date.now()));
  // With no more than this left, a call could not finish one round trip before
  // reads stop: it is refused unsent instead of dispatched on the last tick (L3).
  const floorMs = Math.max(1, Math.trunc(limits.dispatchFloorMs ?? 0));
  /** The run's time is spent for downstream calls: no more than the floor is left. */
  const outOfTime = (at = limits.readDeadlineAt) => at !== undefined && Date.now() >= at - floorMs;
  /** A call refused unsent because the run is out of time, and what the program does next. */
  const outOfTimeRefusal = (operation: string, stage: string, at = limits.readDeadlineAt): CallErrorDetails => {
    const remainingMs = Math.max(0, (at ?? Date.now()) - Date.now());
    return {
      code: "timeout",
      message: `This run has ${remainingMs}ms left before its calls stop, too little for ${operation} to finish, so it was not sent. Return the results you already have now, and do the rest in a new program, with fewer calls or smaller pages per run.`,
      retryable: true,
      details: { operation, stage, remainingMs, minimumMs: floorMs },
    };
  };
  const hostCalls = limits.hostCalls ?? { attempted: 0, admitted: 0, succeeded: 0, failed: 0 };
  let budgetFailure: InvocationFailure | undefined;
  let emitAttempts = 0;
  const maxEmitAttempts =
    Math.max(EXECUTE_MAX_EMITTED_BLOCKS, limits.emitCollector?.maxBlocks ?? EXECUTE_MAX_EMITTED_BLOCKS) * 4;
  // A rejected bridge promise is catchable in both sandboxes. End the host
  // run instead and leave that bridge pending: an awaiting guest cannot catch
  // the refusal and loop. Later calls, including emit, lose host access too.
  const stopped = new Promise<never>((_resolve, reject) => {
    const ended = () => reject(new Error("The host run ended."));
    if (signal?.aborted) ended();
    else signal?.addEventListener("abort", ended, { once: true });
  });
  // Stay pending until the lease has disposed the sandbox, then settle the
  // abandoned host RPC waits without retaining request resources forever.
  stopped.catch(() => {});
  const maxWrites = resolveBudget(limits.maxWrites, DEFAULT_MAX_WRITES);
  let writes = 0;
  // `reclaim` marks a read's stash only this transfer can name, because the guest never saw
  // its handle. A guest-supplied id stays readable until it expires; a write's stash expires too.
  const readBytes = limits.readBytes ?? PROGRAM_RESULT_READ_BYTES;
  const transfers = new Map<string, StashTransfer | MemoryTransfer>();
  const memoryHandles = new WeakMap<ProgramResultHandle, string>();
  const { transferMemory } = limits;
  const keepTransfer: KeepTransfer = (bytes, format) => {
    const held = transferMemory.hold(bytes);
    if (!held) return undefined;
    const transfer = `transfer:${crypto.randomUUID()}`;
    transfers.set(transfer, held);
    const handle: ProgramResultHandle = {
      format: "paged",
      valueFormat: format,
      totalBytes: bytes.length,
      truncated: true,
      hint: "This read could not be rebuilt here: its transfer ended early, or redacting a credential this run sent after the read left its JSON invalid. It is a read, so repeat it in a new program.",
    };
    memoryHandles.set(handle, transfer);
    return handle;
  };
  const memoryPage = (transfer: MemoryTransfer) =>
    Effect.suspend(() => {
      const { bytes, offset } = transfer;
      if (!bytes) return Effect.fail(guestFailure("cancelled", "connecta.result was cancelled because the run ended."));
      let end = Math.min(bytes.length, offset + PROGRAM_RESULT_PAGE_BYTES);
      while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
      const hasMore = end < bytes.length;
      const text = transferDecoder.decode(bytes.subarray(offset, end));
      if (hasMore) transfer.offset = end;
      else {
        transferMemory.release(transfer);
        transfer.finished = true;
      }
      return Effect.succeed({
        offset,
        bytes: end - offset,
        totalBytes: bytes.length,
        hasMore,
        ...(hasMore ? { nextOffset: end } : {}),
        format: "text",
        text,
      });
    });
  const nativeResults = new Map<string, GuestNativeBlock[]>();
  const transportResult = (value: { format: string }, write: boolean) => {
    if (value.format === "paged") {
      const handle = value as ProgramResultHandle;
      const kept = memoryHandles.get(handle);
      if (kept !== undefined) return { transfer: kept, handle, reclaim: true };
      if (handle.resultId && handle.totalBytes <= PROGRAM_RESULT_INLINE_BYTES) {
        const transfer = `transfer:${crypto.randomUUID()}`;
        transfers.set(transfer, {
          kind: "stash",
          id: handle.resultId,
          offset: 0,
          ...(write ? {} : { reclaim: { totalBytes: handle.totalBytes } }),
        });
        return { transfer, handle, ...(write ? {} : { reclaim: true }) };
      }
    }
    return value;
  };
  // Slow storage may cost a run its reclaim, never its answer: all of a run's reclaim shares
  // this much time, and once it's spent the rest of the run's entries just wait to expire.
  let reclaimLeftMs = RECLAIM_BUDGET_MS;
  let reclaimsLeft = RECLAIM_MAX_PER_RUN;
  const reclaim = (id: string, totalBytes: number) =>
    Effect.suspend(() => {
      if (reclaimLeftMs <= 0 || reclaimsLeft <= 0) return Effect.void;
      reclaimsLeft--;
      const started = Date.now();
      return releaseStashedResult(registry, limits.heldResults, id, totalBytes).pipe(
        Effect.timeoutOrElse({ duration: Duration.millis(reclaimLeftMs), orElse: () => Effect.void }),
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            reclaimLeftMs -= Date.now() - started;
          }),
        ),
      );
    });
  const dispatchDeadlineAt = limits.readDeadlineAt ?? limits.programDeadlineAt;
  /** Budget and account for writes a writable endpoint admits. */
  const invocationContext = (
    sending: Sending,
    timeoutMs: number,
    writeTimeoutMs: number,
    refusal?: CallErrorDetails,
  ) => ({
    source: route,
    sentSecrets,
    timeoutMs,
    writeTimeoutMs,
    // Nothing resolves: a call's classification would cost time the run no longer has.
    ...(refusal ? { refusal } : {}),
    ...(limits.routes ? { routes: limits.routes } : {}),
    ...(signal !== undefined ? { requestSignal: signal } : {}),
    ...(limits.dispatchController ? { dispatchSignal: limits.dispatchController.signal } : {}),
    ...(dispatchDeadlineAt !== undefined
      ? {
          // Past the gate's time, a call's answer could not reach the program either.
          dispatchDeadline: {
            at: dispatchDeadlineAt - floorMs,
            refusal: (address: string) => outOfTimeRefusal(address, "dispatch gate", dispatchDeadlineAt),
          },
        }
      : {}),
    unwrapResult: true,
    readOnly: limits.readOnly,
    processResult: authMethod(
      (value: unknown, resolved: ResolvedCatalogTool, secrets: SentSecrets, format: "json" | "text", raw: unknown) =>
        Effect.gen(function* () {
          // Dispatch succeeded before presentation began. Cancellation of paging
          // cannot turn this completed write into an unknown or failed write.
          sending.settle?.("ok");
          const write = resolved.definition.classification !== "read";
          const page = (data: unknown, valueFormat: "json" | "text", wireBytes?: number, keep?: KeepTransfer) =>
            authCall<Awaited<ReturnType<typeof pageProgramResult>>>(pageProgramResult, [
              registry,
              baseUrl,
              resolved,
              data,
              valueFormat,
              secrets,
              requestScope,
              { max: maxHostCalls, left: maxHostCalls - hostCalls.attempted },
              wireBytes,
              limits.followUpRoutes,
              limits.heldResults,
              readBytes,
              keep,
            ]);
          type Presented = Awaited<ReturnType<typeof pageProgramResult>>;
          const stashedId = (presented: Presented) => (presented.format === "paged" ? presented.resultId : undefined);
          const retainable = !isWriteLike(resolved.definition);
          const keep = retainable ? keepTransfer : undefined;
          if (retainable)
            sending.retain = (held) =>
              authCall<Presented>(pageProgramResult, [
                registry,
                baseUrl,
                resolved,
                value,
                format,
                secrets,
                requestScope,
                { max: maxHostCalls, left: maxHostCalls - hostCalls.attempted },
                0,
                limits.followUpRoutes,
                held,
                readBytes,
              ]).pipe(Effect.map(stashedId));
          const shown = (presented: Presented) => {
            const id = stashedId(presented);
            if (
              retainable &&
              id !== undefined &&
              presented.format === "paged" &&
              presented.totalBytes > PROGRAM_RESULT_INLINE_BYTES
            )
              sending.reuse = id;
            return presented;
          };
          const envelope =
            resolved.connector.kind === "mcp" && raw !== null && typeof raw === "object"
              ? (raw as Record<string, unknown>)
              : undefined;
          const dataKey = envelope
            ? "toolResult" in envelope
              ? "toolResult"
              : envelope.structuredContent !== undefined
                ? "structuredContent"
                : undefined
            : undefined;
          // Preserve #788 before even inspecting presentation. Paging serializes
          // the structured value synchronously; no native metadata is visited.
          if (
            dataKey !== undefined &&
            diagnosticsEncoder.encode(JSON.stringify(value)).byteLength > PROGRAM_RESULT_INLINE_BYTES
          ) {
            return shown(yield* page(value, format, PROGRAM_RESULT_WIRE_BYTES - 1024));
          }
          const content = envelope?.content;
          if (
            !Array.isArray(content) ||
            !content.some((block) => block && ["image", "audio", "resource", "resource_link"].includes(block.type))
          ) {
            return transportResult(shown(yield* page(value, format, undefined, keep)), write);
          }
          const unavailablePresentation = (): ProgramResultHandle => ({
            format: "paged",
            valueFormat: "json",
            totalBytes: 0,
            truncated: true,
            hint: "Paging is unavailable. Native presentation exceeds byte, node or depth limits, or is not acyclic JSON. Reduce the downstream presentation before forwarding it.",
          });
          let snapshot: Record<string, unknown>;
          let retained: GuestNativeBlock[] | undefined;
          try {
            // Oversized but bounded envelopes may still use the existing stash.
            // Measure without copying them; only inline native blocks are retained.
            const measured = boundedNativeValue(
              envelope,
              Math.max(EXECUTE_MAX_EMITTED_BYTES, limits.emitCollector?.maxBytes ?? 0),
              false,
            );
            if (measured.bytes <= PROGRAM_RESULT_INLINE_BYTES) {
              retained = boundedNativeValue(content, PROGRAM_RESULT_INLINE_BYTES, true).value;
              snapshot = { ...envelope, content: retained };
            } else {
              snapshot = envelope!;
            }
          } catch (error) {
            if (!(error instanceof NativePresentationLimit)) throw error;
            const result =
              dataKey === undefined ? undefined : transportResult(yield* page(value, format, undefined, keep), write);
            const notice = unavailablePresentation();
            return result ? { value: result, native: { value: notice } } : notice;
          }
          // Snapshot blocks before either stash operation yields. Start both
          // serializations now so an oversized presentation's pages also own the
          // original bytes even if the structured-data stash pauses.
          const resultPending =
            dataKey === undefined ? undefined : page(value, format, PROGRAM_RESULT_WIRE_BYTES - 1024);
          const nativePending = page(snapshot, "json");
          const [result, native] = yield* Effect.all([resultPending ?? Effect.succeed(undefined), nativePending], {
            concurrency: "unbounded",
          });
          shown(result ?? native);
          let valueResult: unknown;
          if (native.format === "paged") {
            valueResult = result ? transportResult(result, write) : undefined;
            if (!native.resultId || native.totalBytes > PROGRAM_RESULT_INLINE_BYTES) {
              return valueResult ? { value: valueResult, native: { value: native } } : native;
            }
          }
          // Redaction can shrink an oversized original below the inline cap. It
          // still has no retained snapshot: keep its handle, never mint a ref to
          // absent or connector-owned blocks.
          if (!retained) {
            const notice = native.format === "paged" ? native : unavailablePresentation();
            const valueResult = result ? transportResult(result, write) : undefined;
            return valueResult ? { value: valueResult, native: { value: notice } } : notice;
          }
          const ref = crypto.randomUUID();
          nativeResults.set(ref, retained);
          return {
            ...(valueResult ? { value: valueResult } : {}),
            native: { ref, value: transportResult(native, write), dataKey },
          };
        }),
    ),
    beforeWrite: (target: ResolvedCatalogTool): Effect.Effect<WriteDecision> =>
      Effect.sync((): WriteDecision => {
        if (programWrites?.isClosed) {
          return {
            kind: "refuse",
            error: {
              code: "cancelled",
              message: "The program had already returned, so this write was not sent.",
              retryable: false,
            },
            unrecorded: true,
          };
        }
        // A write is exactly what its program asked for, or it stays here. Reads
        // keep the filtered value: sending one changes nothing it could not repeat.
        if (sending.rewritten) {
          return {
            kind: "refuse",
            error: {
              code: "invalid_args",
              message: `${target.connector.id}.${target.toolName} was not sent: its arguments hold a credential this request sent, and a write is never sent altered. If the value is genuine, send it as its own direct call.`,
              retryable: false,
            },
          };
        }
        // Its answer could not reach the program, so refuse now while the outcome
        // is known. Earlier writes go out and drain past the deadline (W9).
        if (outOfTime()) {
          return {
            kind: "refuse",
            error: outOfTimeRefusal(`${target.connector.id}.${target.toolName}`, "write gate"),
          };
        }
        const budgeted = target.definition.classification !== "read";
        if (budgeted && writes >= maxWrites) {
          return {
            kind: "refuse",
            error: {
              code: "budget_exceeded",
              message: `${route} write budget exceeded (${maxWrites} writes per run); ${target.connector.id}.${target.toolName} was not sent. Use the run's call outcomes to identify unsent writes. Verify any unknown outcomes at their targets. Start a new program for the remaining writes without resending successful or unresolved writes.`,
              retryable: false,
            },
          };
        }
        if (budgeted) writes++;
        if (programWrites) sending.settle = programWrites.begin();
        return { kind: "dispatch" };
      }),
  });

  // A call brings its own cancellation: the invocation pipeline reads the
  // run's signal, refuses a call that starts after it, and records the
  // cancelled attempt in activity like any other outcome.
  const call = (address: unknown, args: unknown, options?: unknown) =>
    Effect.gen(function* () {
      let timeout: unknown;
      if (address !== null && typeof address === "object" && !Array.isArray(address)) {
        const request = address as Record<string, unknown>;
        if (
          args !== undefined ||
          options !== undefined ||
          Object.keys(request).some((key) => !["address", "args", "timeoutMs"].includes(key))
        ) {
          return yield* Effect.fail(guestFailure("invalid_args", CALL_SIGNATURE));
        }
        address = request.address;
        args = request.args;
        timeout = request.timeoutMs;
      } else if (options !== undefined) {
        if (
          !options ||
          typeof options !== "object" ||
          Array.isArray(options) ||
          Object.keys(options).some((key) => key !== "timeoutMs")
        ) {
          return yield* Effect.fail(guestFailure("invalid_args", CALL_SIGNATURE));
        }
        timeout = (options as { timeoutMs?: unknown }).timeoutMs;
      }
      if (typeof address !== "string") return yield* Effect.fail(guestFailure("invalid_args", CALL_SIGNATURE));
      const guestAddress = boundedEchoText(address, MAX_LOGGED_ADDRESS_BYTES);
      const logged = limits.programCalls?.begin(guestAddress);
      if (timeout !== undefined && (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 1)) {
        logged?.("refused");
        return yield* Effect.fail(guestFailure("invalid_args", CALL_SIGNATURE));
      }
      const requestedMs =
        normalizeTimeoutMs(timeout as number | undefined) ??
        normalizeTimeoutMs(limits.defaultToolTimeoutMs) ??
        hostCallTimeoutMs;
      const timeoutMs = readBudget(requestedMs);
      const writeTimeoutMs = Math.min(requestedMs, Math.max(1, (limits.programDeadlineAt ?? Infinity) - Date.now()));
      // A program write settles here — unknown if the call never returned an
      // outcome. Credentials are filtered from arguments; submitted private values are not.
      const filtered = sentSecrets.filterCredentials(args ?? {});
      const sending: Sending = { rewritten: filtered.changed };
      const refusal = outOfTime() ? outOfTimeRefusal(boundedEchoText(address, 512), "run deadline") : undefined;
      const outcome = yield* invocation
        .pipeline(address, filtered.value, invocationContext(sending, timeoutMs, writeTimeoutMs, refusal))
        .pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              sending.settle?.(Exit.isSuccess(exit) ? writeStateOf(exit.value) : "unknown");
              if (!logged) return;
              if (Exit.isFailure(exit)) return logged("unknown");
              const settled = exit.value;
              logged(callOutcome(settled), {
                ...(settled.resolved && (settled.ok || settled.dispatched)
                  ? { address: `${settled.resolved.connector.id}.${settled.resolved.toolName}` }
                  : {}),
                ...(settled.ok && sending.reuse !== undefined
                  ? { reuse: sending.reuse }
                  : settled.ok && sending.retain
                    ? { retain: sending.retain }
                    : {}),
              });
            }),
          ),
        );
      if (outcome.resolved) {
        const resolved = outcome.resolved;
        limits.resultDependencies?.push({
          connector: resolved.connector.id,
          tool: resolved.definition.name,
          classification: outcome.dispatched && resolved.definition.classification !== "read" ? "write" : "read",
          // A refusal exposes catalog metadata, not a completed write's result.
          ...(!outcome.dispatched ? { access: "catalog" as const } : {}),
        });
      } else {
        // Resolution failures can expose a catalog error or connector metadata
        // without ever finding a tool. Such bytes depend on connector visibility,
        // not on the existence of the requested (possibly unknown) tool.
        const target = registry.resolveAddress(address);
        if (target) catalogDependency(target.connector.id);
        if (!outcome.ok) for (const connector of outcome.error.configuredConnectors ?? []) catalogDependency(connector);
      }
      diagnostics?.recordCall(outcome);
      if (!outcome.ok)
        return yield* Effect.fail(
          new InvocationFailure(
            limits.routes === routeNames("native-code") && outcome.resolved
              ? yield* nativeDirectStep(outcome.error, outcome.resolved)
              : outcome.error,
          ),
        );
      const account = connectorAccount(outcome.resolved.connector);
      return account.account ? { ...(outcome.value as object), ...account } : outcome.value;
    });

  // Discovery gets the same treatment from here (L2): once the run has
  // ended no search or describe starts, and one still in flight fails
  // `cancelled` instead of holding the program until its probe deadline.
  // Policy failures use the same thrown vocabulary as calls and utilities;
  // the transport below reconstructs their code inside the guest.
  const discovery = <T>(
    operation: "search" | "describe",
    read: () => Effect.Effect<T, unknown>,
  ): Effect.Effect<unknown, unknown> =>
    Effect.suspend(() => {
      const started = Date.now();
      const cancelled = () => guestFailure("cancelled", `connecta.${operation} was cancelled because the run ended.`);
      // In the race itself, not behind a Promise: losing interrupts the catalog
      // work and aborts its listing before the program hears the outcome (L3).
      // The catalog hears the run's end as well, so its failure may arrive first.
      const reading = Effect.suspend(read).pipe(
        Effect.catchDefect((err) => Effect.fail(err)),
        Effect.mapError((err) =>
          hostAccessSignal?.aborted
            ? cancelled()
            : err instanceof DiscoveryPolicyError
              ? guestFailure(err.code, err.message)
              : err,
        ),
      );
      const contenders: Array<Effect.Effect<unknown, unknown>> = [reading];
      // A catalog probe may outlast the run; end it as a catchable timeout first.
      if (limits.readDeadlineAt !== undefined)
        contenders.push(
          Effect.suspend(() => {
            const deadlineMs = readBudget(Infinity);
            return Effect.sleep(Duration.millis(deadlineMs)).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  const elapsedMs = Date.now() - started;
                  const name = `connecta.${operation}`;
                  return Effect.fail(
                    new InvocationFailure({
                      code: "timeout",
                      message: `Operation "${name}" timed out during catalog after ${elapsedMs}ms (effective deadline ${deadlineMs}ms).`,
                      retryable: true,
                      details: { operation: name, stage: "catalog", elapsedMs, deadlineMs },
                    }),
                  );
                }),
              ),
            );
          }),
        );
      if (hostAccessSignal) contenders.push(fromSignal(hostAccessSignal).pipe(Effect.mapError(cancelled)));
      return (hostAccessSignal?.aborted ? Effect.fail(cancelled()) : Effect.raceAllFirst(contenders)).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() =>
            diagnostics?.recordCatalog(
              operation,
              Date.now() - started,
              Exit.isSuccess(exit),
              Exit.isSuccess(exit) ? exit.value : undefined,
            ),
          ),
        ),
      );
    });

  const meta = createMetaTools(registry, baseUrl, {
    readOnly: limits.readOnly,
    requestScope,
    heldResults: limits.heldResults,
    onResultRead: (dependencies) => limits.resultDependencies?.push(...dependencies),
  });
  const catalogDependency = (connector: string, tool?: string) => {
    if (registry.getConnector(connector))
      limits.resultDependencies?.push({
        connector,
        ...(tool ? { tool } : {}),
        classification: "read",
        access: "catalog",
      });
  };
  const catalogAddressDependency = (address: string) => {
    const resolved = registry.resolveAddress(address);
    if (resolved) catalogDependency(resolved.connector.id, resolved.toolName);
  };
  const operations: GuestBindings = {
    // Uncounted: a program read a result field off an unawaited host call.
    unawaited: () => {
      if (limits.unawaited) limits.unawaited.read = true;
    },
    call,
    // workerd runs no timer while a guest awaits back-to-back RPC replies, so a
    // polling loop would starve both deadlines; replying after a timer turn yields.
    budget: () =>
      Effect.sleep(Duration.millis(1)).pipe(
        Effect.map(() => ({
          hostCallsLeft: Math.max(0, maxHostCalls - hostCalls.attempted),
          writesLeft: limits.readOnly || limits.readProgram ? 0 : Math.max(0, maxWrites - writes),
          ...(limits.readDeadlineAt === undefined
            ? {}
            : { msLeft: Math.max(0, Math.trunc(limits.readDeadlineAt - floorMs - Date.now())) }),
        })),
      ),
    result: (id, options, signal, onStage) => {
      const current = typeof id === "string" ? transfers.get(id) : undefined;
      if (current?.finished) {
        // The prelude has the whole value, so a read gives its bytes back.
        transfers.delete(id as string);
        return current.kind === "stash" && current.reclaim
          ? reclaim(current.id, current.reclaim.totalBytes).pipe(Effect.as({}))
          : Effect.succeed({});
      }
      if (current?.kind === "memory") return memoryPage(current);
      return Effect.tryPromise({
        try: async () => {
          const transfer = current;
          const transferId = id;
          if (transfer) {
            id = transfer.id;
            options = { offset: transfer.offset, maxBytes: PROGRAM_RESULT_PAGE_BYTES };
          } else if (id !== null && typeof id === "object" && !Array.isArray(id)) {
            id = (id as { resultId?: unknown }).resultId;
          }
          if (
            typeof id !== "string" ||
            (!options && options !== undefined) ||
            (options !== undefined && (typeof options !== "object" || Array.isArray(options)))
          ) {
            throw new InvocationFailure(
              utilityRecovery("invalid_args", "Use connecta.result(handleOrId, { page?, offset?, maxBytes? })."),
            );
          }
          const args = { ...((options ?? {}) as Record<string, unknown>) };
          const whole = args.all === true;
          if (args.all === false) delete args.all;
          if ((whole && Object.keys(args).length > 1) || (args.all !== undefined && !whole)) {
            throw new InvocationFailure(
              utilityRecovery("invalid_args", "Use connecta.result(handleOrId, { all: true }) with no other options."),
            );
          }
          delete args.all;
          if (
            Object.keys(args).some((key) => !["page", "offset", "maxBytes"].includes(key)) ||
            (args.page !== undefined &&
              (typeof args.page !== "number" ||
                !Number.isSafeInteger(args.page) ||
                args.page < 0 ||
                args.offset !== undefined)) ||
            (args.offset !== undefined &&
              (typeof args.offset !== "number" || !Number.isSafeInteger(args.offset) || args.offset < 0)) ||
            (args.maxBytes !== undefined &&
              (typeof args.maxBytes !== "number" || !Number.isSafeInteger(args.maxBytes) || args.maxBytes < 1))
          ) {
            throw new InvocationFailure(
              utilityRecovery(
                "invalid_args",
                "Use connecta.result(handleOrId, { page?, offset?, maxBytes? }) with whole page/offset >= 0 and maxBytes >= 1; page and offset are mutually exclusive.",
              ),
            );
          }
          // A page must fit every shipped bridge even when the connector cap is raised.
          args.maxBytes = Math.min(
            (args.maxBytes as number | undefined) ?? PROGRAM_RESULT_PAGE_BYTES,
            PROGRAM_RESULT_PAGE_BYTES,
          );
          const page = await meta.readResult(
            { id, ...args },
            {
              signal: signal as AbortSignal | undefined,
              onStage: onStage as (stage: ResultReadStage) => void,
            },
          );
          if (page.isError)
            throw new InvocationFailure(
              (page.structuredContent?.error ?? {
                code: "not_found",
                message: page.content[0]?.text ?? "Result unavailable.",
                retryable: false,
              }) as CallErrorDetails,
            );
          if (transfer) {
            if (page.structuredContent?.hasMore) transfer.offset = page.structuredContent.nextOffset as number;
            else if (transfer.reclaim) transfer.finished = true;
            else transfers.delete(transferId as string);
          }
          if (whole) {
            const totalBytes = page.structuredContent?.totalBytes as number;
            if (totalBytes > readBytes) {
              throw guestFailure(
                "result_too_large",
                `This result is ${totalBytes} bytes and connecta.result(id, { all: true }) reads at most ${readBytes}. Page it with { offset } and keep only what you need from each page.`,
              );
            }
            if (!page.structuredContent?.hasMore) return page.structuredContent;
            const started = `transfer:${crypto.randomUUID()}`;
            transfers.set(started, { kind: "stash", id, offset: page.structuredContent.nextOffset as number });
            return { ...page.structuredContent, transfer: started };
          }
          return page.structuredContent;
        },
        catch: (err) => err,
      });
    },
    skill: (name, options, utilitySignal) =>
      Effect.tryPromise({
        try: async () => {
          // Accept the top-level skills tool's { name, file } shape too: models copy it into programs.
          const shape = name && typeof name === "object" ? (name as { name?: unknown; file?: unknown }) : undefined;
          const skillName = shape ? shape.name : name;
          if (typeof skillName !== "string")
            throw guestFailure(
              "invalid_args",
              'Use connecta.skill("usage") or connecta.skill("connector:<id>") with an exact skill name; the skills tool lists names.',
            );
          const file =
            shape?.file ??
            (options && typeof options === "object" && !Array.isArray(options)
              ? (options as { file?: unknown }).file
              : undefined);
          if (
            (options !== undefined && (options === null || typeof options !== "object")) ||
            (file !== undefined && typeof file !== "string")
          )
            throw guestFailure(
              "invalid_args",
              'Use connecta.skill(name, { file: "<relative path>" }) with a path the skill lists.',
            );
          const skills = new SkillsRegistry(registry, baseUrl, {
            readOnly: limits.readOnly,
            requestScope,
            requestSignal: (utilitySignal as AbortSignal | undefined) ?? hostAccessSignal,
            onRead: (connector, source) =>
              limits.resultDependencies?.push({
                connector: connector.id,
                classification: "read",
                ...(source === "local" ? { access: "catalog" as const } : {}),
              }),
            onSourceRead: (sourceId) =>
              limits.resultDependencies?.push({ connector: sourceId, classification: "read", access: "skill-source" }),
            probeTimeoutMs: limits.probeTimeoutMs,
            defer: limits.defer,
          });
          return { name: skillName, format: "text", text: await skills.text(skillName, file as string | undefined) };
        },
        catch: (err) =>
          err instanceof SkillLookupError
            ? new InvocationFailure(skillLookupRecovery(err.message))
            : err instanceof SkillRequestError
              ? guestFailure(err.code, err.message)
              : err instanceof ConnectorCallError
                ? guestFailure(err.code, "Skills are unavailable.", err.retryable)
                : err,
      }),
    read: (uri) =>
      Effect.suspend(() => {
        const started = Date.now();
        let connectorMs = 0;
        if (outOfTime()) {
          diagnostics?.recordRead(0, 0, false);
          return Effect.fail(new InvocationFailure(outOfTimeRefusal("connecta.read", "run deadline")));
        }
        return readResource(registry, uri, {
          baseUrl,
          requestScope,
          sentSecrets,
          timeoutMs: readBudget(hostCallTimeoutMs),
          onResolved: (connector) =>
            limits.resultDependencies?.push({ connector: connector.id, classification: "read" }),
          onConnectorTime: (elapsed) => {
            connectorMs += elapsed;
          },
          ...(hostAccessSignal ? { signal: hostAccessSignal } : {}),
        }).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() =>
              diagnostics?.recordRead(
                Date.now() - started,
                connectorMs,
                Exit.isSuccess(exit),
                Exit.isSuccess(exit) ? exit.value : undefined,
              ),
            ),
          ),
        );
      }),
    // Emission is a provider function, never an ExecuteResult field —
    // that is what keeps the Executor contract untouched and parity
    // structural (M8). It spends no host-call budget (M7); its own
    // budgets live in the collector.
    emit: (block) =>
      Effect.try({
        try: () => {
          if (!limits.emitCollector) {
            throw guestFailure(
              "unavailable",
              "connecta.emit is unavailable: no emission collector was configured for this execution",
              true,
            );
          }
          if (block !== null && typeof block === "object" && "contentResult" in block) {
            throw guestFailure(
              "result_too_large",
              "Native content is not inline. If result.contentResult has a resultId, read it with connecta.result and reduce it. Otherwise return the available data or report that native output is unavailable.",
            );
          }
          if (block !== null && typeof block === "object" && !Array.isArray(block) && "ref" in block) {
            const reference = block as { ref: unknown; index?: unknown };
            const native = typeof reference.ref === "string" ? nativeResults.get(reference.ref) : undefined;
            if (
              !native ||
              Object.keys(reference).some((key) => !["ref", "index"].includes(key)) ||
              (reference.index !== undefined &&
                (typeof reference.index !== "number" ||
                  !Number.isSafeInteger(reference.index) ||
                  reference.index < 0 ||
                  reference.index >= native.length))
            ) {
              throw guestFailure(
                "invalid_args",
                "connecta.emit requires a native result from this program's connecta.call.",
              );
            }
            const blocks = reference.index === undefined ? native : [native[reference.index as number]!];
            limits.emitCollector.acceptNative(sentSecrets.redact(blocks));
          } else limits.emitCollector.accept(sentSecrets.redact(block));
        },
        catch: (err) => err,
      }),
    search: (raw) =>
      discovery("search", () => {
        const args = (raw ?? {}) as {
          query?: string;
          connector?: string;
          safety?: "readOnly" | "approvalRequired" | "all";
          limit?: number;
          offset?: number;
          fullDescriptions?: boolean;
          includeSchemas?: "compact" | "json" | "typescript";
          includeSchemaKeys?: boolean;
        };
        return catalog
          .searchEffect(
            {
              ...args,
              includeSchemas: args.includeSchemas ?? "typescript",
              includeSchemaKeys: args.includeSchemaKeys !== false,
              maxTextBytes: MAX_DISCOVERY_RESULT_BYTES,
            },
            catalogDependency,
          )
          .pipe(
            Effect.map((page) => {
              const result = flatSearchResult(page);
              boundedDiscoveryText(
                result,
                "One row exceeds it alone: use compact schemas, omit fullDescriptions, or pass includeSchemaKeys: false.",
              );
              return result;
            }),
          );
      }),
    describe: (raw) =>
      discovery("describe", () => {
        const args = (raw ?? {}) as {
          address?: unknown;
          addresses?: unknown;
          format?: "compact" | "json" | "typescript";
          fullDescriptions?: boolean;
        };
        return catalog.describeEffect({ ...args, format: args.format ?? "json" }).pipe(
          Effect.map((tools) => {
            const result = { tools };
            boundedDiscoveryText(result, 'Split the address list, omit fullDescriptions, or use format: "compact".');
            for (const tool of result.tools) {
              if (!tool.error) {
                catalogAddressDependency(tool.address);
                const connector = registry.resolveAddress(tool.address)?.connector;
                const holder = connector && catalog.guideHolder(connector);
                if (holder && holder !== connector) catalogDependency(holder.id);
              } else {
                const resolved = registry.resolveAddress(tool.address);
                if (resolved) catalogDependency(resolved.connector.id);
                for (const connector of tool.errorDetails?.configuredConnectors ?? []) catalogDependency(connector);
                for (const suggestion of tool.errorDetails?.suggestions ?? []) catalogAddressDependency(suggestion);
              }
            }
            return result;
          }),
        );
      }),
  };
  // Recoverable failures remain typed at the host-owned executor bridge. Terminal host-budget exhaustion bypasses it.
  // Anything that is not an InvocationFailure crosses unchanged.
  const typedFailure = (err: unknown): Effect.Effect<never, unknown> =>
    Effect.suspend(() => {
      if (!(err instanceof InvocationFailure)) return Effect.fail(err);
      const failure = boundedGuestFailure(redactAgentOutput(sentSecrets, err));
      return Effect.fail(failure);
    });
  /** End the whole run: later bridge calls, including emit, lose host access. */
  const endRun = (failure: InvocationFailure) => {
    budgetFailure = failure;
    programWrites?.close();
    limits.dispatchController?.abort();
    limits.onHostCallBudgetExceeded?.(failure);
    return stopped;
  };
  return {
    name: "connecta",
    // Trusted host code the program runs after and cannot undo.
    prelude: guestPrelude(),
    // One bridge function per registry entry, admitted by its budget class.
    fns: Object.fromEntries(
      GUEST_FUNCTIONS.map((fn) => {
        const { name, budget } = fn;
        const operation = operations[name] as GuestOperation;
        const deadline = "deadline" in fn ? fn.deadline : undefined;
        let notices = 0;
        return [
          name,
          (...args: unknown[]) => {
            // Once sealing begins the run's secret set is final, so nothing new may start.
            if (budgetFailure || limits.heldResults?.accepts() === false) return stopped;
            // Uncounted: one per run; any further call through the bridge ends the run.
            if (budget === "once") {
              if (++notices > 1)
                return endRun(guestFailure("budget_exceeded", `${route} ${fn.label} is limited to one per run.`));
              operation();
              return Promise.resolve();
            }
            // Invalid emits still allocate guest promises and typed rejections.
            // Bound those attempts without consuming the invocation budget or discarding identities.
            if (budget === "emission" && ++emitAttempts > maxEmitAttempts)
              return endRun(
                guestFailure(
                  "budget_exceeded",
                  `${route} emission-attempt budget exceeded (${maxEmitAttempts} attempts maximum).`,
                ),
              );
            // L4/M7: spend on entry, before even invalid arguments are checked;
            // emission has a separate budget and never spends this one.
            // Transparent transfer pages consume the already-admitted call, not guest host calls.
            const counted =
              budget === "hostCall" && !(name === "result" && typeof args[0] === "string" && transfers.has(args[0]));
            if (counted && ++hostCalls.attempted > maxHostCalls) {
              hostCalls.failed++;
              return endRun(new HostCallBudgetExceeded(hostCalls, maxHostCalls, route));
            }
            if (counted) hostCalls.admitted++;
            const started = Date.now();
            const utilityDeadlineMs = readBudget(hostCallTimeoutMs);
            let stage = deadline ?? "";
            const invoke = Effect.suspend(() => operation(...args));
            const guarded = deadline
              ? withDeadlineEffect(
                  (utilitySignal) =>
                    Effect.suspend(() =>
                      operation(args[0], args[1], utilitySignal, (current: ResultReadStage) => {
                        stage = current;
                      }),
                    ),
                  {
                    timeoutMs: utilityDeadlineMs,
                    ...(hostAccessSignal ? { signal: hostAccessSignal } : {}),
                    timeoutError: guestFailure("timeout", `connecta.${name} timed out.`),
                  },
                )
              : invoke;
            const operationEffect =
              activity?.recordOperation && ["search", "describe", "result", "skill"].includes(name)
                ? operationActivity(activity, registry, name as "search" | "describe" | "result" | "skill", guarded, {
                    source: route === READ_PROGRAM_SOURCE ? route : undefined,
                  })
                : guarded;
            const running = runEdge(
              operationEffect.pipe(
                Effect.catch((error) => {
                  if (deadline && hostAccessSignal?.aborted)
                    return typedFailure(
                      guestFailure("cancelled", `connecta.${name} was cancelled because the run ended.`),
                    );
                  if (deadline && error instanceof InvocationFailure && error.code === "timeout") {
                    const elapsedMs = Date.now() - started;
                    const message = `Operation "connecta.${name}" timed out during ${stage} after ${elapsedMs}ms (effective deadline ${utilityDeadlineMs}ms).`;
                    return typedFailure(
                      new InvocationFailure({
                        code: "timeout",
                        message,
                        retryable: true,
                        details: {
                          operation: `connecta.${name}`,
                          stage,
                          elapsedMs,
                          deadlineMs: utilityDeadlineMs,
                        },
                      }),
                    );
                  }
                  return typedFailure(error);
                }),
              ),
            );
            limits.heldResults?.track(running);
            const settled = running.then(
              (value) => {
                if (counted) hostCalls.succeeded++;
                return budgetFailure ? stopped : redactAgentOutput(sentSecrets, value);
              },
              (err: unknown) => {
                if (counted) hostCalls.failed++;
                if (budgetFailure) return stopped;
                throw redactAgentOutput(sentSecrets, err);
              },
            );
            // The executor owns this promise, and a program may abandon a call
            // that the run's end then cancels before anyone has awaited it.
            // The rejection is still there for whoever does; it is just not an
            // unhandled rejection of the host's, which workerd reports as soon
            // as a microtask passes without a handler.
            settled.catch(() => {});
            return settled;
          },
        ];
      }),
    ),
  };
}

/**
 * Await executor work without trusting it to settle.
 *
 * An executor's deadline is its own business, and the Dynamic Worker's lives
 * inside the sandbox: a wedged isolate never fires it, so the call never
 * settles, the handler never returns, and the admission lease is held for
 * good. Two of those fill the default code pool and every later execute_code
 * queues behind them (executor hit this in production). An `acquire()` that
 * ignores its signal holds a cancelled request the same way.
 *
 * So the host races the promise against the request's signal and, for a run,
 * a ceiling of its own. Cancellation settles as the same `executor_cancelled`
 * the QuickJS pool reports, unless the executor reports its own first; the
 * ceiling as an untyped executor failure naming the key that sets it. Either
 * way the handler releases the lease. Losing native programs are interrupted
 * and their finalizers awaited, so native interruption cleanup must remain
 * synchronous or bounded to avoid delaying the watchdog or terminal response.
 * Custom Promise leaves may continue, with late settlements still observed;
 * lease release recycles the QuickJS child or disposes Worker handles without
 * waiting for the guest. A lease granted after its request gave up goes to
 * `late`. The result contract is untouched — this only decides when to stop
 * waiting for one.
 */
function awaitExecutor<A>(
  start: (() => A | Promise<A>) | Effect.Effect<A, unknown>,
  signal: AbortSignal,
  options: {
    late?: (value: A) => void;
    watchdog?: { ceiling: ResponseCeiling; executorDeadlineAt: number | undefined; logger: Logger };
    terminal?: Effect.Effect<never, unknown>;
  } = {},
): Effect.Effect<A, unknown> {
  const contenders: Array<Effect.Effect<A, unknown>> = [
    typeof start !== "function"
      ? start
      : Effect.suspend(() => {
          let pending: Promise<A> | undefined;
          const settling = Effect.tryPromise({
            try: () => (pending = Promise.resolve(start())),
            catch: (err) => err,
          });
          const { late } = options;
          return late
            ? settling.pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    pending?.then(late, () => {});
                  }),
                ),
              )
            : settling;
        }),
    // An executor that honors the signal rejects in the abort event itself,
    // with the logs it captured attached, and that report beats ours by one
    // timer turn. (A 1ms sleep, not 0: Effect.sleep(0) waits a microtask,
    // which the executor's promise chain can still lose to.)
    fromSignal(signal).pipe(
      Effect.catch(() => Effect.sleep(Duration.millis(1))),
      Effect.andThen(Effect.fail(new ExecutorAdmissionError("executor_cancelled", "Execution was cancelled."))),
    ),
  ];
  if (options.terminal) contenders.push(options.terminal);
  const { watchdog } = options;
  if (watchdog) {
    contenders.push(
      untilCeiling(watchdog.ceiling).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const { ms: deadlineMs, startedAt, route } = watchdog.ceiling;
            const elapsedMs = Date.now() - startedAt;
            // Time ran out before the executor's own deadline could: queueing
            // spent it, or that deadline is set past the ceiling. Nothing is wedged.
            if (watchdog.executorDeadlineAt !== undefined && Date.now() < watchdog.executorDeadlineAt) {
              return Effect.fail(
                new InvocationFailure({
                  code: "timeout",
                  message: `Operation "${route}" timed out during response ceiling after ${elapsedMs}ms (effective deadline ${deadlineMs}ms). Return sooner, or do less in one program.`,
                  retryable: true,
                  details: { operation: route, stage: "response ceiling", elapsedMs, deadlineMs },
                }),
              );
            }
            watchdog.logger.warn("[connecta] execute_code executor did not settle; run abandoned", {
              watchdogMs: deadlineMs,
            });
            return Effect.fail(
              new InvocationFailure({
                code: "timeout",
                message: `Operation "${route}" timed out during sandbox watchdog after ${elapsedMs}ms (effective deadline ${deadlineMs}ms); sandbox unresponsive.`,
                retryable: false,
                details: { operation: route, stage: "sandbox watchdog", elapsedMs, deadlineMs },
              }),
            );
          }),
        ),
      ),
    );
  }
  return Effect.raceAllFirst(contenders);
}

/** Waits until the ceiling; already past it, one timer turn. */
const untilCeiling = (ceiling: ResponseCeiling) =>
  Effect.suspend(() => Effect.sleep(Duration.millis(Math.max(1, ceiling.at - Date.now()))));

/**
 * The run's own signal, aborted however the run ends. It follows the
 * caller's, and aborting it on the way out is what releases outstanding host
 * waits and tells cooperative connectors to stop.
 */
function runSignal(caller: AbortSignal | undefined): Effect.Effect<AbortSignal, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const controller = new AbortController();
      const forward = () => controller.abort(caller?.reason);
      if (caller?.aborted) forward();
      else caller?.addEventListener("abort", forward, { once: true });
      return { controller, forward };
    }),
    ({ controller, forward }) =>
      Effect.sync(() => {
        controller.abort();
        caller?.removeEventListener("abort", forward);
      }),
  ).pipe(Effect.map(({ controller }) => controller.signal));
}

/**
 * An admitting executor's lease, released when the run's scope closes.
 *
 * A queued request is handed its lease from inside whichever request released
 * one. The built-in queues wake it through a Promise its own request created
 * (src/runtime/settlement.ts), and `acquire()` is awaited as a Promise for any
 * executor, so this request's providers and program run here, never in the
 * releasing request, which workerd refuses.
 */
function leased(
  executor: AdmittingExecutor,
  signal: AbortSignal,
  ceiling: ResponseCeiling,
): Effect.Effect<ExecutorLease, unknown, Scope.Scope> {
  return Effect.acquireRelease(
    awaitExecutor(() => executor.acquire({ signal, wait: true }), signal, {
      late: (lease) => lease.release(),
      // A queue configured to outwait the client still answers it.
      terminal: untilCeiling(ceiling).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            Effect.fail(
              new ExecutorAdmissionError(
                "executor_overloaded",
                `Executor admission timed out after ${Date.now() - ceiling.startedAt}ms.`,
              ),
            ),
          ),
        ),
      ),
    }),
    (lease) => Effect.sync(() => lease.release()),
  );
}

/** The execute_code configuration a runner enforces. */
interface RunnerConfig {
  /** An HTTP request shares its scope with every registered tool. */
  requestScope?: object | undefined;
  /** When the inbound request arrived; the response ceiling counts from it. Otherwise from the call. */
  requestStartedAt?: number | undefined;
  defaultToolTimeoutMs?: number | undefined;
  discoveryConcurrency?: number | undefined;
  probeTimeoutMs?: number | undefined;
  maxEmittedBytes?: number | undefined;
  maxEmittedBlocks?: number | undefined;
  maxHostCalls?: number | undefined;
  hostCallTimeoutMs?: number | undefined;
  watchdogMs?: number | undefined;
  defer?: DeferredWork | undefined;
  /** The endpoint refuses every write. Resolved by the host route; default writable. */
  readOnly?: boolean | undefined;
  /** Writes one program may send on a writable endpoint (`execute.maxWrites`). Default 10. */
  maxWrites?: number | undefined;
  /** Serialized characters a program may return, shared with emitted text. Default 24_000. */
  maxResultChars?: number | undefined;
  /** Route names for text the program's calls write: the request's surface. */
  routes?: AgentRouteNames | undefined;
  /** A read-only program on a writable endpoint. See `READ_PROGRAM_DESCRIPTION`. */
  readProgram?: boolean | undefined;
  /** Where the endpoint lists `execute_read_code`: paging a result needs no write approval. */
  followUpRoutes?: AgentRouteNames | undefined;
  /** Read bytes a run holds in memory for transfer at once. Default 4 MiB. */
  transferMemoryBytes?: number | undefined;
}

/** Runs one `execute_code` program and answers as the tool does. */
type ExecuteHandler = (
  args: { code: string; diagnostics?: boolean },
  options?: { signal?: AbortSignal },
) => Promise<ToolResult>;

/** The execute_code handler. Exported for direct testing. */
export function createExecuteTool(
  registry: RegistryView,
  baseUrl: string,
  executor: Executor,
  logger: Logger,
  activity?: ActivityRequestContext,
  config: RunnerConfig = {},
): ExecuteHandler {
  const watchdog = {
    ms: resolveBudget(config.watchdogMs, EXECUTE_WATCHDOG_MS),
    logger,
  };
  const hostCallTimeoutMs = resolveBudget(config.hostCallTimeoutMs, EXECUTE_HOST_CALL_TIMEOUT_MS);
  const maxResultChars = resolveBudget(config.maxResultChars, MAX_EXECUTE_RESULT_CHARS);
  const readBytes = resolveBudget(executor.maxReadBytes, PROGRAM_RESULT_READ_BYTES);

  const play = (
    program: string,
    diagnosticsRequested: boolean | undefined,
    callerSignal: AbortSignal | undefined,
    requestScope: object,
    hostCalls: HostCalls,
    programWrites: ProgramWrites,
    programCalls: ProgramCalls,
    unawaited: { read: boolean },
    retention: { note?: string },
    ceiling: ResponseCeiling,
    stop: { budget: boolean },
  ): Effect.Effect<ToolResult> =>
    Effect.suspend(() => {
      const sentSecrets = sentSecretsForRequest(requestScope);
      const heldResults = new HeldResults(sentSecrets, requestOwner(requestScope).credentialReads);
      const diagnostics = diagnosticsRequested ? new ExecuteDiagnostics() : undefined;
      const emitted = new EmitCollector(
        resolveBudget(config.maxEmittedBytes, EXECUTE_MAX_EMITTED_BYTES),
        resolveBudget(config.maxEmittedBlocks, EXECUTE_MAX_EMITTED_BLOCKS),
        diagnostics,
        maxResultChars,
      );
      const resultDependencies: ProgramResultDependency[] = [];
      const dispatchController = new AbortController();
      const terminal = Deferred.makeUnsafe<never, InvocationFailure>();
      let budgetFailure: InvocationFailure | undefined;
      let executorLogs: unknown;
      // The run's scope holds its signal and its lease. However the run
      // ends — a result, a thrown executor, the watchdog, cancellation —
      // closing it releases the lease and then aborts the signal, so
      // nothing the run started outlives the request.
      const run = Effect.gen(function* () {
        // Per-call signals cancel individual fetches, but do not close the
        // shared transport. Close its scope after the run's signal ends, on
        // every exit, using the existing bounded cleanup and deferred tail.
        yield* Effect.addFinalizer(() =>
          Effect.forEach(
            registry.listConnectors(),
            (connector) =>
              closeScope(connector, registry.contextFor(connector.id, baseUrl, requestScope), config.defer),
            { concurrency: "unbounded", discard: true },
          ),
        );
        const signal = yield* runSignal(callerSignal);
        yield* startable(ceiling);
        // Admission comes before provider construction: queued calls retain
        // no catalogs or provider closures.
        let lease: ExecutorLease | undefined;
        if (isAdmittingExecutor(executor)) {
          lease = yield* timed(
            (elapsed) => {
              if (diagnostics) diagnostics.admissionMs = elapsed;
            },
            leased(executor, signal, ceiling),
          );
          if ((lease.waitMs ?? 0) > 0) {
            logger.debug("[connecta] execute_code admitted after queue wait", {
              waitMs: lease.waitMs,
            });
          }
        }
        const provider = yield* timed(
          (elapsed) => {
            if (diagnostics) diagnostics.setupMs = elapsed;
          },
          Effect.sync(() =>
            sandboxProvider(
              registry,
              baseUrl,
              activity,
              {
                sentSecrets,
                signal,
                hostCalls,
                onHostCallBudgetExceeded: (failure) => {
                  budgetFailure = failure;
                  stop.budget = true;
                  Deferred.doneUnsafe(terminal, Effect.fail(failure));
                },
                emitCollector: emitted,
                ...(diagnostics ? { diagnostics } : {}),
                discoveryConcurrency: config.discoveryConcurrency,
                probeTimeoutMs: config.probeTimeoutMs,
                maxHostCalls: config.maxHostCalls,
                hostCallTimeoutMs,
                defaultToolTimeoutMs: config.defaultToolTimeoutMs,
                programDeadlineAt: ceiling.at,
                readDeadlineAt: readDeadlineAt(executor, ceiling),
                dispatchFloorMs: runDispatchFloorMs(executor, ceiling),
                defer: config.defer,
                readOnly: config.readOnly,
                maxWrites: config.maxWrites,
                routes: config.routes,
                readProgram: config.readProgram,
                followUpRoutes: config.followUpRoutes,
                programWrites,
                readBytes,
                transferMemory: new TransferMemory(config.transferMemoryBytes, signal),
                resultDependencies,
                dispatchController,
                unawaited,
                heldResults,
                programCalls,
              },
              requestScope,
            ),
          ),
        );
        if (signal.aborted) {
          return yield* Effect.fail(
            new ExecutorAdmissionError("executor_cancelled", "Execution was cancelled during sandbox setup."),
          );
        }
        yield* startable(ceiling);
        const admitted = lease;
        // A program write may still be on the wire when the program settles:
        // close, so a write gated after this is not sent, then let the ones
        // already dispatched finish before the scope aborts them — an
        // abandoned write would be one whose outcome nobody knows.
        return yield* timed(
          (elapsed) => {
            if (diagnostics) diagnostics.executorWallMs = elapsed;
          },
          awaitExecutor(
            executorProgram(admitted ?? executor, wrapGuestProgram(program), [provider], {
              result: (outcome) => {
                executorLogs = sentSecrets.redact(outcome?.logs);
              },
              error: (err) => {
                if (err !== null && typeof err === "object" && "logs" in err)
                  executorLogs = sentSecrets.redact(err.logs);
              },
              interrupted: (logs) => {
                executorLogs = sentSecrets.redact(logs);
              },
            }).pipe(
              Effect.map((outcome) => sentSecrets.redact(outcome)),
              Effect.mapError((error) => sentSecrets.redact(error)),
            ),
            signal,
            {
              watchdog: {
                ceiling,
                // With no published deadline, a run that queued has not shown it is wedged.
                executorDeadlineAt:
                  executor.deadlineMs !== undefined
                    ? Date.now() + executor.deadlineMs
                    : (admitted?.waitMs ?? 0) > 0
                      ? Infinity
                      : undefined,
                logger: watchdog.logger,
              },
              terminal: Deferred.await(terminal),
            },
          ).pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                programWrites.close();
                dispatchController.abort();
                // Finalizers are masked by default. The request must be able
                // to stop this wait as well as the invocations being drained.
                return programWrites.drain().pipe(Effect.interruptible);
              }),
            ),
          ),
        );
      });
      const reported = {
        route: ceiling.route,
        emitted,
        diagnostics,
        program,
        unawaited,
        // Emitted text shares the return cap; a follow-up page run gets all of it.
        guardResult: (value: unknown) =>
          authCall<unknown>(guardProgramReturn, [
            value,
            registry,
            baseUrl,
            [...new Map(resultDependencies.map((dependency) => [JSON.stringify(dependency), dependency])).values()],
            sentSecrets,
            logger,
            maxResultChars - emitted.textChars,
            programWrites.hasSucceeded,
            maxResultChars,
            heldResults,
            ceiling.answerBy,
            readBytes,
            config.followUpRoutes,
            ceiling.route,
          ]),
      };
      const exited = Effect.exit(Effect.scoped(run)).pipe(
        Effect.flatMap((exit) =>
          // Releasing a QuickJS lease ends its child and rejects execute() with
          // the retained log prefix. Give that report one timer turn, just as
          // cancellation does in awaitExecutor; never wait on a Worker isolate.
          budgetFailure ? Effect.sleep(Duration.millis(1)).pipe(Effect.as(exit)) : Effect.succeed(exit),
        ),
      );
      // Every way a run answers can carry a result id, so every one of them seals, by the
      // time the response must be on its way. A sealing cut short leaves entries unreadable.
      const sealRun = Effect.suspend(() =>
        sealHeldResults(heldResults, registry.resultsStorage(), ceiling.answerBy, callerSignal),
      ).pipe(
        Effect.tap(({ refused, refusedWrite, published }) =>
          Effect.sync(() => {
            programCalls.confirmReused(published);
            if (refused === 0) return;
            retention.note = refusedWrite ? RESULTS_REFUSED_WRITE_NOTE : RESULTS_REFUSED_NOTE;
            logFailure(logger, "result paging unavailable", failureRecord({}));
          }),
        ),
      );
      const answered = Effect.flatMap(exited, (exit) => {
        // A synchronous fire-and-forget burst can also settle its executor in
        // this turn. The host's terminal refusal always wins over that value.
        if (budgetFailure instanceof HostCallBudgetExceeded) {
          const failed = failureResponse(budgetFailure.details.message, {
            code: budgetFailure.details,
            logs: executeLogs(executorLogs),
            emitted,
            diagnostics,
          });
          return Effect.succeed(failed);
        }
        if (Exit.isFailure(exit)) {
          return Effect.succeed(failedRun(redactAgentOutput(sentSecrets, Cause.squash(exit.cause)), logger, reported));
        }
        // The executor lease is already released, but presenting its return
        // still belongs to the caller. Compose the registered stash program
        // here so cancellation interrupts storage waits and their continuations.
        const cancelled = new ExecutorAdmissionError(
          "executor_cancelled",
          "Execution was cancelled during result processing.",
        );
        return withDeadlineEffect(() => finishedRun(redactAgentOutput(sentSecrets, exit.value), reported), {
          ...(callerSignal ? { signal: callerSignal } : {}),
          timeoutError: cancelled,
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(failedRun(callerSignal?.aborted ? cancelled : error, logger, reported)),
          ),
        );
      });
      const retained = Effect.tap(answered, (result) => {
        if (budgetFailure || failureCode(result) === "budget_exceeded") return Effect.void;
        if (!result.isError && !programWrites.outcomeUnknown) return Effect.void;
        const recovered = new HeldResults(sentSecrets, requestOwner(requestScope).credentialReads);
        return programCalls.retainReads({
          answerBy: ceiling.answerBy,
          signal: callerSignal,
          ready: heldResults.settled,
          stash: (retain) => retain(recovered),
          seal: (deadlineAt) =>
            sealHeldResults(recovered, registry.resultsStorage(), deadlineAt, callerSignal).pipe(
              Effect.map(({ published }) => published),
            ),
        });
      });
      return Effect.tap(retained, () => sealRun);
    });

  return authMethod(
    ({ code, diagnostics }: { code: string; diagnostics?: boolean }, options: { signal?: AbortSignal } = {}) =>
      Effect.suspend(() => {
        const requestScope = config.requestScope ?? {};
        const sentSecrets = sentSecretsForRequest(requestScope);
        const owner = requestOwner(requestScope);
        if (!owner.open) return Effect.fail(owner.controller.signal.reason);
        const hostCalls: HostCalls = { attempted: 0, admitted: 0, succeeded: 0, failed: 0 };
        const programWrites = new ProgramWrites();
        const programCalls = new ProgramCalls();
        const unawaited = { read: false };
        const retention: { note?: string } = {};
        const stop = { budget: false };
        const ceiling = responseCeiling(
          programRoute(config.readProgram),
          config.requestStartedAt ?? Date.now(),
          watchdog.ms,
        );
        const response = Effect.suspend(() => {
          // A code-unit count above the cap is already too large in UTF-8. Check
          // that first so a huge direct-call string is never encoded in full.
          if (
            code.length > EXECUTE_MAX_CODE_BYTES ||
            new TextEncoder().encode(code).byteLength > EXECUTE_MAX_CODE_BYTES
          ) {
            const message = `${ceiling.route} code exceeds the ${EXECUTE_MAX_CODE_BYTES}-byte UTF-8 limit.`;
            return Effect.succeed(
              failureResponse(message, { code: { code: "invalid_args", message, retryable: false } }),
            );
          }
          return play(
            normalizeProgramSource(code),
            diagnostics,
            options.signal,
            requestScope,
            hostCalls,
            programWrites,
            programCalls,
            unawaited,
            retention,
            ceiling,
            stop,
          );
        });
        return operationActivity(
          activity,
          registry,
          "program",
          response.pipe(
            Effect.provideService(RequestScope, owner),
            Effect.map((unfinished) => {
              // Every response, including intake refusals, crosses accounting and
              // exactly one envelope check at this operation boundary.
              const result = redactAgentOutput(
                sentSecrets,
                programWrites.finish(unfinished, sentSecrets, maxResultChars),
              );
              // Calls abandoned by the guest are failed when the run cancels them.
              // Connecta attaches its own integers after the envelope check.
              const counts = { ...hostCalls, failed: hostCalls.attempted - hostCalls.succeeded };
              const note = [
                finishedRunNote(result, hostCalls.attempted, programWrites.sent, unawaited.read),
                result.isError && programCalls.retained ? RETAINED_READS_NOTE : undefined,
                retention.note,
              ]
                .filter(Boolean)
                .join(" ");
              result.structuredContent = {
                ...result.structuredContent,
                ...(note ? { note } : {}),
                hostCalls: counts,
                ...redactAgentOutput(sentSecrets, programCalls.report()),
              };
              if (result.content[0]?.type === "text") result.content[0].text = JSON.stringify(result.structuredContent);
              return result;
            }),
            Effect.catchDefect(Effect.fail),
            Effect.mapError((error) => redactAgentOutput(sentSecrets, error)),
          ),
          {
            counts: () => ({ ...hostCalls, failed: hostCalls.attempted - hostCalls.succeeded }),
            writes: () => programWrites.counts(),
            source: config.readProgram ? READ_PROGRAM_SOURCE : undefined,
            budgetStopped: () => stop.budget,
          },
        );
      }),
  );
}

const RESULTS_REFUSED_NOTE =
  "A result this run retained was not kept for later runs, so paging its id from a new program may fail. Rerun the read for a fresh result.";
const RESULTS_REFUSED_WRITE_NOTE =
  "Some retained output may be unavailable in a later run. For a write, read its target to verify the outcome. Repeat only confirmed reads for fresh output.";
const UNAWAITED_HINT =
  "Await the connecta call before reading its result fields, for example const result = await connecta.call(address, args).";
const SENT_NOTE =
  "Its writes were already sent. Do not rerun it, even with a fix: read their targets in a new program.";

/**
 * A completed run that gave the agent nothing to read looks like nothing
 * happened, and a write inside it is exactly what must not run again (INV-9).
 * Fixed text only: attached after the envelope check, like the counters.
 */
function finishedRunNote(
  result: ToolResult,
  attempted: number,
  wrote: boolean,
  unawaited: boolean,
): string | undefined {
  if (result.isError) return undefined;
  if (unawaited) return wrote ? `${UNAWAITED_HINT} ${SENT_NOTE}` : UNAWAITED_HINT;
  const body = result.structuredContent;
  if (body?.result !== undefined || body?.emitted !== undefined) return undefined;
  if (wrote) return `Program returned nothing. ${SENT_NOTE}`;
  return `Program returned nothing${attempted > 0 ? ", though its calls ran" : " and made no host calls"}. Add a return.`;
}

interface RunReport {
  route: ProgramRoute;
  emitted: EmitCollector;
  diagnostics: ExecuteDiagnostics | undefined;
  program: string;
  unawaited: { read: boolean };
  guardResult: (value: unknown) => Effect.Effect<unknown, unknown>;
}

function executorFailureOnRoute(failure: CallErrorDetails, route: ProgramRoute): CallErrorDetails {
  const executorPrefix = 'Operation "execute_code" ';
  if (route === "execute_code" || failure.details?.operation !== "execute_code") return failure;
  return {
    ...failure,
    message: failure.message.startsWith(executorPrefix)
      ? `Operation "${route}" ${failure.message.slice(executorPrefix.length)}`
      : failure.message,
    details: { ...failure.details, operation: route },
  };
}

/** An execution that never produced an ExecuteResult, as the model sees it. */
function failedRun(err: unknown, logger: Logger, { route, emitted, diagnostics, program }: RunReport): ToolResult {
  const logs = err !== null && typeof err === "object" && "logs" in err ? executeLogs(err.logs) : undefined;
  if (err instanceof InvocationFailure) {
    const details = executorFailureOnRoute(err.details, route);
    return failureResponse(details.message, { logs, emitted, diagnostics, code: details });
  }
  if (err instanceof SyntaxError)
    return failureResponse(err.message, {
      logs,
      emitted,
      diagnostics,
      code: programError({ name: "SyntaxError", message: err.message }, program),
    });
  if (err instanceof ExecutorAdmissionError) {
    if (err.code === "executor_overloaded") {
      logger.warn("[connecta] execute_code admission rejected", {
        code: err.code,
        retryAfterMs: err.retryAfterMs,
      });
    }
    return failureResponse(err.message, {
      logs,
      emitted: err instanceof ExecutorExecutionError ? emitted : undefined,
      diagnostics,
      code: {
        code: err.code,
        message: err.message,
        retryable: err.retryable,
        ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
      },
    });
  }
  return failureResponse(`Executor failed: ${msg(err)}`, {
    logs,
    emitted,
    diagnostics,
    code: "executor_failed",
  });
}

/** The response for an ExecuteResult: the program's error or its value. */
function finishedRun(
  outcome: ExecuteResult,
  { route, emitted, diagnostics, program, unawaited, guardResult }: RunReport,
): Effect.Effect<ToolResult, unknown> {
  return authFlow<ToolResult>(function* () {
    if (outcome === null || typeof outcome !== "object" || Array.isArray(outcome)) {
      return failureResponse("Executor failed: expected an ExecuteResult object.", {
        emitted,
        diagnostics,
        code: "executor_failed",
      });
    }
    const logs = executeLogs(outcome.logs);
    if (outcome.error !== undefined && typeof outcome.error !== "string") {
      return failureResponse("Executor failed: ExecuteResult.error must be a string.", {
        logs,
        emitted,
        diagnostics,
        code: "executor_failed",
      });
    }
    if (outcome.error !== undefined) {
      const failure = outcome.failure?.call;
      if (outcome.failure?.timeout) {
        const { elapsedMs, deadlineMs } = outcome.failure.timeout;
        const message = `Operation "${route}" timed out during sandbox after ${elapsedMs}ms (effective deadline ${deadlineMs}ms).`;
        return failureResponse(message, {
          logs,
          emitted,
          diagnostics,
          code: {
            code: "timeout",
            message,
            retryable: false,
            details: { operation: route, stage: "sandbox", elapsedMs, deadlineMs },
          },
        });
      }
      return failureResponse(failure?.message ?? outcome.error, {
        logs,
        emitted,
        diagnostics,
        code:
          failure ??
          programError(
            {
              name:
                outcome.failure?.name ?? /^(SyntaxError|ReferenceError|TypeError|RangeError):/.exec(outcome.error)?.[1],
              message: outcome.error || "Execution failed without an error message.",
              ...(outcome.failure?.line !== undefined ? { line: outcome.failure.line - 1 } : {}),
              unawaited: unawaited.read,
            },
            program,
          ),
      });
    }
    // A result crossing back as a host BigInt (or otherwise unserializable
    // value) makes JSON.stringify throw — keep that inside the structured
    // error path so captured logs survive instead of a raw SDK 500.
    let result: unknown;
    try {
      result = yield* guardResult(outcome.result);
    } catch (err) {
      const message = `Error: result is not JSON-serializable: ${msg(err)}`;
      return failureResponse(message, {
        logs,
        emitted,
        diagnostics,
        code: "executor_failed",
      });
    }
    const response = jsonResult({
      result,
      ...(emitted.blocks.length > 0 ? { emitted: emitted.blocks.length } : {}),
      ...(logs ? { logs } : {}),
      ...(diagnostics ? { diagnostics: diagnostics.finish() } : {}),
    });
    if (emitted.blocks.length > 0) {
      // Emitted image/audio blocks are valid MCP content that ToolResult's
      // text-only typing does not model — the same acknowledged gap
      // guardContent lives with for downstream block passthrough.
      response.content.push(...(emitted.blocks as unknown as typeof response.content));
    }
    return response;
  });
}

function failureCode(result: ToolResult): unknown {
  const error = result.structuredContent?.error;
  return error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
}

function executeLogs(value: unknown): string | undefined {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string")
    ? truncateExecuteText(value.join("\n"), MAX_EXECUTE_LOG_CHARS)
    : undefined;
}

function failureResponse(
  message: string,
  options: {
    logs?: string | undefined;
    emitted?: EmitCollector | undefined;
    diagnostics?: ExecuteDiagnostics | undefined;
    code: string | CallErrorDetails;
  },
): ToolResult {
  const { logs, emitted, diagnostics, code } = options;
  const error = typeof code === "string" ? { code, message, retryable: false } : code;
  const result = jsonResult({
    error: { ...error, message: clipSerialized(error.message, MAX_TOOL_ERROR_BYTES) },
    ...(logs ? { logs } : {}),
    ...(emitted ? discardedEmits(emitted) : {}),
    ...(diagnostics ? { diagnostics: diagnostics.finish() } : {}),
  });
  result.isError = true;
  return result;
}

/**
 * A failed program delivers no blocks and reports how many were discarded.
 */
function discardedEmits(emitted: EmitCollector): {
  emittedDiscarded?: number;
} {
  return emitted.blocks.length > 0 ? { emittedDiscarded: emitted.blocks.length } : {};
}

/** Follows the inventory only when an entry shown carries the mark; `*` cannot appear in an id. */
const REQUIRED_GUIDE_LEGEND = ' *Read connecta.skill("connector:<id>") before its first call.';

/** Deployment configuration, normalized and capped like a title: a one-line purpose, never a paragraph. */
const CONNECTOR_PURPOSE_MAX_BYTES = 57;

type InventoryConnector = ReturnType<RegistryView["listConnectors"]>[number];

interface InventoryLine {
  readonly bare: string;
  readonly titled: string;
  readonly described: string;
}

interface InventoryEntry extends InventoryLine {
  readonly inputs: readonly unknown[];
  readonly guideFirst: boolean;
  readonly product: string | undefined;
  readonly labeled: string;
}

const inventoryInputs = (connector: InventoryConnector): readonly unknown[] => {
  const guide = connector.usageGuide;
  return [
    connector.id,
    connector.title,
    connector.description,
    connector.readOnly,
    typeof guide === "object",
    typeof guide === "object" ? guide.content : guide,
    typeof guide === "object" ? guide.required : undefined,
    connector.account?.product,
    connector.account?.label,
  ];
};

/** The inputs as the connector they were read from, so an entry's text is a function of its key alone. */
const inventoryFacts = (
  connector: InventoryConnector,
): {
  inputs: readonly unknown[];
  facts: ConnectorInventoryFacts;
  product: string | undefined;
  label: string | undefined;
} => {
  const inputs = inventoryInputs(connector);
  const [id, title, description, readOnly, structured, content, required, product, label] = inputs as [
    string,
    string | undefined,
    string | undefined,
    boolean | undefined,
    boolean,
    string | undefined,
    boolean | undefined,
    string | undefined,
    string | undefined,
  ];
  const usageGuide =
    structured && content !== undefined ? { content, ...(required === undefined ? {} : { required }) } : content;
  return {
    inputs,
    product,
    label,
    facts: {
      id,
      ...(title === undefined ? {} : { title }),
      ...(description === undefined ? {} : { description }),
      ...(readOnly === undefined ? {} : { readOnly }),
      ...(usageGuide === undefined ? {} : { usageGuide }),
    },
  };
};

const inventoryEntries = new WeakMap<InventoryConnector, InventoryEntry>();

function inventoryEntry(connector: InventoryConnector): InventoryEntry {
  const { inputs, facts, product, label } = inventoryFacts(connector);
  const cached = inventoryEntries.get(connector);
  if (cached !== undefined && cached.inputs.every((input, index) => input === inputs[index])) return cached;
  const guideFirst = connectorGuide(facts) !== undefined && connectorGuideRequired(facts);
  const bare = guideFirst ? `${facts.id}*` : facts.id;
  const title = connectorInventoryTitle(facts);
  const purpose = connectorInventoryPurpose(facts, CONNECTOR_PURPOSE_MAX_BYTES);
  const noted = (notes: (string | undefined)[]) => {
    const present = notes.filter((note) => note !== undefined);
    return present.length > 0 ? `${bare} (${present.join("; ")})` : bare;
  };
  const entry = {
    inputs,
    guideFirst,
    bare,
    titled: noted([title]),
    described: noted([title, purpose]),
    product,
    labeled: label === undefined ? bare : noted([connectorInventoryLabel(facts.id, label)]),
  };
  inventoryEntries.set(connector, entry);
  return entry;
}

function inventoryLines(entries: readonly InventoryEntry[]): readonly InventoryLine[] {
  const products = new Map<string, InventoryEntry[]>();
  for (const entry of entries) {
    if (entry.product === undefined) continue;
    const accounts = products.get(entry.product);
    if (accounts) accounts.push(entry);
    else products.set(entry.product, [entry]);
  }
  return entries.flatMap((entry) => {
    const accounts = entry.product === undefined ? [] : products.get(entry.product)!;
    if (accounts.length < 2) return [entry];
    if (accounts[0] !== entry) return [];
    const grouped = (text: (account: InventoryEntry) => string) => `${entry.product}: ${accounts.map(text).join(", ")}`;
    const titled = grouped((account) => account.labeled);
    return [{ bare: grouped((account) => account.bare), titled, described: titled }];
  });
}

/**
 * Every connector the caller sees, from configuration alone. Detail degrades before
 * names do: purposes go first, from the end of registry order, then titles and
 * account labels, then product headings, and only past the byte cap do whole
 * entries give way to an exact omission count. Entries are separated by "; "
 * beside a product's own comma-separated accounts.
 * The cap is the smaller of CONNECTOR_INVENTORY_MAX_BYTES and the room the
 * longest program-tool description leaves under the host cut-off.
 * Search and describe name optional guides.
 */
function connectorInventory(connectors: readonly InventoryConnector[], maxBytes: number): string {
  const prefix = "Connectors: ";
  if (connectors.length === 0) return `${prefix}none.`;
  const grantOnly = grantOnlyConnectors(connectors);
  const entries = connectors.filter((connector) => !grantOnly.has(connector)).map(inventoryEntry);
  const lines = inventoryLines(entries);
  const separator = lines.length < entries.length ? "; " : ", ";
  const fits = (line: string) => boundedEchoText(line, maxBytes) === line;
  const legend = (shown: readonly InventoryEntry[]) =>
    shown.some((entry) => entry.guideFirst) ? REQUIRED_GUIDE_LEGEND : "";
  const fullLegend = legend(entries);
  const described = (purposes: number) =>
    `${prefix}${lines.map((line, index) => (index < purposes ? line.described : line.titled)).join(separator)}.${fullLegend}`;
  if (fits(described(0))) {
    // The most entries, in registry order, whose purposes still fit.
    let shown = 0;
    let over = lines.length + 1;
    while (over - shown > 1) {
      const middle = Math.floor((shown + over) / 2);
      if (fits(described(middle))) shown = middle;
      else over = middle;
    }
    return described(shown);
  }
  const untitled = `${prefix}${lines.map((line) => line.bare).join(separator)}.${fullLegend}`;
  if (fits(untitled)) return untitled;
  const ungrouped = `${prefix}${entries.map((entry) => entry.bare).join(", ")}.${fullLegend}`;
  if (fits(ungrouped)) return ungrouped;
  const truncated = (shown: number) => {
    const kept = entries.slice(0, shown);
    const names = kept.map((entry) => entry.bare).join(", ");
    return `${prefix}${names}${shown > 0 ? "; " : ""}+${entries.length - shown} more.${legend(kept)}`;
  };
  let shown = 0;
  while (fits(truncated(shown + 1))) shown++;
  return truncated(shown);
}

/**
 * Short by design: Codex carries every description in each turn's tool list and
 * `execute_code` already holds the full declaration. It still names the guest
 * calls and the connectors, so a host that loads only this tool can write a
 * program and tell similar connectors apart.
 */
const READ_PROGRAM_DESCRIPTION = (hostLimits: { maxHostCalls: number }, inventory: string) =>
  `Run a JavaScript program for reads with no write approval; programs that write: ${META_ROUTES.program}.
Same API as ${META_ROUTES.program}; ${hostLimits.maxHostCalls} host calls. Search and describe mark refused tools callable: false; refused calls remain unsent if caught. Read-repeatable tools can write at source: check an unknown write's target first; never rerun for output. Check search_tools for the exact address before ${META_ROUTES.write} or ${META_ROUTES.program}. Use async () => { ... }, connecta.search({ query }), connecta.describe({ address }), connecta.call(address, args), connecta.result(resultId, { offset }). Check await connecta.budget(); return partial results and nextOffset or provider cursor.
${inventory}`;

function programLead(routes: AgentRouteNames, readOnly: boolean, native: boolean, readRoute: boolean): string {
  if (native)
    return "Run a JavaScript program that combines several of this endpoint's tools by program address; call one tool directly.";
  if (routes === routeNames("code"))
    return `Run a JavaScript program for every operation: search, call and combine the connected services' tools.`;
  if (readOnly)
    return `Run a read-only JavaScript program to search, call and combine connected services' tools; one known read: ${routes.read}.`;
  if (readRoute) return `Run a program that can write; read-only programs belong in ${READ_PROGRAM_SOURCE}.`;
  return `Run a program to search, call and combine tools beyond one known call.`;
}

const executeDescription = (
  emitBudgets: { maxBytes: number; maxBlocks: number },
  hostLimits: { maxHostCalls: number; callTimeoutMs: number; hostCallTimeoutMs: number; runDeadlineMs?: number },
  connectorGuides: boolean,
  inventory: string,
  maxWrites: number,
  readOnly: boolean,
  native = false,
  routes: AgentRouteNames = META_ROUTES,
  readRoute = false,
) =>
  `${programLead(routes, readOnly, native, readRoute)}
${native || routes === routeNames("code") || readOnly ? "" : `One known read: ${routes.read}. One known write: ${routes.write}. ${readRoute ? `Read programs: ${READ_PROGRAM_SOURCE}. Programs that write: ${routes.program}.` : `Everything else: ${routes.program}.`} `}${readOnly ? (native ? "Read-only: classified writes are refused; served reads can have source side effects." : "Read-only: classified writes are refused; served reads can have source side effects.") : "Host may approve writes."} Limits: ${hostLimits.maxHostCalls} host calls, ${readOnly ? "" : `${maxWrites} writes, `}${hostLimits.callTimeoutMs === hostLimits.hostCallTimeoutMs ? `${hostLimits.callTimeoutMs / 1_000}s default call/result/skill/read` : `${hostLimits.callTimeoutMs / 1_000}s default call, ${hostLimits.hostCallTimeoutMs / 1_000}s result/skill/read`}${hostLimits.runDeadlineMs === undefined ? "" : `, ${hostLimits.runDeadlineMs / 1_000}s/run`}.
${inventory}

Use async () => { ... }. No imports, require, fetch, fs or timers. API:
\`\`\`ts
${GUEST_API_DECLARATION}
\`\`\`
${connectorGuides ? " Read guides for guideRequired rows." : ""} Search defaults to TypeScript; describe to JSON Schema. Page only with resultId. ${UNCOUNTED_GUEST_FUNCTIONS} spend no host call; over limit returns nothing. Check await connecta.budget(); return partial results with nextOffset or provider cursor.

${readOnly ? "Never repeat writes for output; read the target or report it unavailable. Reconcile unknown writes before fresh ones. " : "Never repeat writes for output; read the target or report it unavailable. Reconcile unknown writes before fresh ones. "}Emit native content or text, base64 image/audio: ${emitBudgets.maxBlocks} blocks/${emitBudgets.maxBytes} bytes; text shares return cap. connecta.skill("usage"): repair.`;

// Module scope, like the other five meta-tool inputs: its JSON Schema is
// derived once per process. Budgets and connectors vary by deployment and
// view, so they live in the description, never here.
const EXECUTE_INPUT = advertisedInputSchema(
  z.object({
    code: z
      .string()
      .describe(
        "Source text of one zero-argument JavaScript async arrow: async () => { ...; return answer; }. Pass a string, even from a JavaScript host. Use the connecta global. At most 65,536 UTF-8 bytes.",
      ),
    diagnostics: z.boolean().optional().describe("Add timing and result-size summaries."),
  }),
);

/** Register the execute_code meta-tool. Only called when an executor is configured. */
export function registerExecuteTool(
  server: McpServer,
  registry: RegistryView,
  ctx: {
    authElicitation?: AuthElicitation | undefined;
    baseUrl: string;
    executor: Executor;
    defaultToolTimeoutMs?: number | undefined;
    logger: Logger;
    activity?: ActivityRequestContext | undefined;
    client?: McpClientContext | undefined;
    requestSignal?: AbortSignal | undefined;
    requestScope?: object | undefined;
    requestStartedAt?: number | undefined;
    discoveryConcurrency?: number | undefined;
    /**
     * The deployment's configured per-connector probe deadline. Programs probe
     * the same downstream catalogs the top-level tools do, so an operator who
     * tightened `discovery.probeTimeoutMs` gets it honored inside the sandbox
     * too rather than silently falling back to the 30s default.
     */
    probeTimeoutMs?: number | undefined;
    /** Aggregate serialized-byte budget for connecta.emit. Default 4_000_000. */
    maxEmittedBytes?: number | undefined;
    /** Block-count budget for connecta.emit. Default 32. */
    maxEmittedBlocks?: number | undefined;
    /** Host calls one program may make. Default 20. */
    maxHostCalls?: number | undefined;
    /** Deadline per host call in milliseconds. Default 15_000. */
    hostCallTimeoutMs?: number | undefined;
    /** The response ceiling, enforced outside the sandbox. Default 55_000. */
    watchdogMs?: number | undefined;
    defer?: DeferredWork | undefined;
    /** The endpoint refuses every write. Resolved by the host route; default writable. */
    readOnly?: boolean | undefined;
    /** Writes one program may send on a writable endpoint. Default 10. */
    maxWrites?: number | undefined;
    /** Serialized characters a program may return. Default 24_000. */
    maxResultChars?: number | undefined;
    /** A native pool: the lead sentence names direct tool calls instead of call_tool. */
    native?: boolean | undefined;
    /** Route names for the description and program text: the request's surface. */
    routes?: AgentRouteNames | undefined;
    /** Also list `execute_read_code`. Resolved by the host route. */
    readRoute?: boolean | undefined;
  },
): void {
  // Resolved once so the description and the collector cannot disagree about
  // the budgets this deployment actually enforces.
  const emitBudgets = {
    maxBytes: resolveBudget(ctx.maxEmittedBytes, EXECUTE_MAX_EMITTED_BYTES),
    maxBlocks: resolveBudget(ctx.maxEmittedBlocks, EXECUTE_MAX_EMITTED_BLOCKS),
  };
  // Same rule for host-call limits: the description advertises exactly what
  // the sandbox enforces, so a raised deadline is visible to the model.
  const hostLimits = {
    maxHostCalls: resolveBudget(ctx.maxHostCalls, EXECUTE_MAX_HOST_CALLS),
    hostCallTimeoutMs: resolveBudget(ctx.hostCallTimeoutMs, EXECUTE_HOST_CALL_TIMEOUT_MS),
  };
  const connectors = registry.listConnectors();
  const maxWrites = resolveBudget(ctx.maxWrites, DEFAULT_MAX_WRITES);
  const programDescription = (inventory: string) =>
    executeDescription(
      emitBudgets,
      {
        ...hostLimits,
        // connecta.call falls back to calls.defaultTimeoutMs; result, skill and read always use hostCallTimeoutMs.
        callTimeoutMs: normalizeTimeoutMs(ctx.defaultToolTimeoutMs) ?? hostLimits.hostCallTimeoutMs,
        ...(ctx.executor.deadlineMs !== undefined
          ? { runDeadlineMs: Math.min(ctx.executor.deadlineMs, resolveBudget(ctx.watchdogMs, EXECUTE_WATCHDOG_MS)) }
          : {}),
      },
      hasConnectorGuides(connectors),
      inventory,
      maxWrites,
      ctx.readOnly === true,
      ctx.native === true,
      ctx.routes,
      ctx.readRoute === true,
    );
  const fixedChars = Math.max(
    programDescription("").length,
    ctx.readRoute ? READ_PROGRAM_DESCRIPTION(hostLimits, "").length : 0,
  );
  const inventory = connectorInventory(
    connectors,
    Math.min(CONNECTOR_INVENTORY_MAX_BYTES, DESCRIPTION_CUTOFF_CHARS - fixedChars),
  );
  const runnerConfig = {
    defaultToolTimeoutMs: ctx.defaultToolTimeoutMs,
    discoveryConcurrency: ctx.discoveryConcurrency,
    probeTimeoutMs: ctx.probeTimeoutMs,
    maxEmittedBytes: emitBudgets.maxBytes,
    maxEmittedBlocks: emitBudgets.maxBlocks,
    maxHostCalls: hostLimits.maxHostCalls,
    hostCallTimeoutMs: hostLimits.hostCallTimeoutMs,
    watchdogMs: ctx.watchdogMs,
    defer: ctx.defer,
    readOnly: ctx.readOnly,
    maxWrites,
    maxResultChars: ctx.maxResultChars,
    requestScope: ctx.requestScope,
    requestStartedAt: ctx.requestStartedAt,
    routes: ctx.routes,
    ...(ctx.readRoute ? { followUpRoutes: routeNames("read-route") } : {}),
  };
  const programHandler = (execute: ExecuteHandler, name: string) => (args: unknown, extra: ServerContext) =>
    Effect.gen(function* () {
      if (ctx.client) bindMcpClient(extra, ctx.client, ctx.activity);
      const run = authMethod(() =>
        Effect.suspend(() => {
          const controller = new AbortController();
          const forwarders = [extra.mcpReq.signal, ctx.requestSignal]
            .filter((signal): signal is AbortSignal => signal !== undefined)
            .map((signal) => {
              const forward = () => controller.abort(signal.reason);
              if (signal.aborted) forward();
              else signal.addEventListener("abort", forward, { once: true });
              return { signal, forward };
            });
          return authCall<ToolResult>(execute, [
            args as { code: string; diagnostics?: boolean },
            { signal: controller.signal },
          ]).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                for (const { signal, forward } of forwarders) signal.removeEventListener("abort", forward);
              }),
            ),
          );
        }),
      );
      const result = yield* ctx.authElicitation
        ? authInvoke<ToolResult | import("@modelcontextprotocol/server").InputRequiredResult>(
            ctx.authElicitation,
            "run",
            [name, args, extra, run],
          )
        : authCall(run, []);
      return withinOutputSchema(EXECUTE_OUTPUT, ctx.native ? (nativeRecovery(result) as typeof result) : result);
    });
  const programResultMeta = resultSizeMeta(
    resolveBudget(ctx.maxResultChars, MAX_EXECUTE_RESULT_CHARS) + MAX_EXECUTE_LOG_CHARS,
  );
  const newRunner = (config: RunnerConfig) =>
    createExecuteTool(registry, ctx.baseUrl, ctx.executor, ctx.logger, ctx.activity, config);
  server.registerTool(
    "execute_code",
    {
      description: programDescription(inventory),
      inputSchema: EXECUTE_INPUT,
      outputSchema: EXECUTE_OUTPUT,
      ...toolMeta(programResultMeta, ctx.native || ctx.readRoute ? {} : ALWAYS_LOAD_META),
      // The client sees execute_code as a write exactly when the endpoint writes.
      annotations: {
        readOnlyHint: ctx.readOnly === true,
        destructiveHint: ctx.readOnly !== true,
        openWorldHint: true,
      },
    },
    authMethod(programHandler(newRunner(runnerConfig), "execute_code")),
  );
  if (ctx.readRoute) {
    server.registerTool(
      READ_PROGRAM_SOURCE,
      {
        description: READ_PROGRAM_DESCRIPTION(hostLimits, inventory),
        inputSchema: EXECUTE_INPUT,
        outputSchema: EXECUTE_OUTPUT,
        ...toolMeta(programResultMeta, ALWAYS_LOAD_META),
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      },
      authMethod(
        programHandler(
          newRunner({ ...runnerConfig, readProgram: true, routes: routeNames("read-route") }),
          READ_PROGRAM_SOURCE,
        ),
      ),
    );
  }
}
