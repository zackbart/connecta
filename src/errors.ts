// Typed failure contract for connector tool calls. Web-API only — no node:
// imports here.

import type { ExecutorAdmissionErrorCode } from "./executor-admission.js";
import type { JsonSchema } from "./types.js";
import { redactCallArguments } from "./argument-redaction.js";
import { followRedactedCopies } from "./redaction-identity.js";
import { orAbsent } from "./failure.js";

/**
 * Machine-readable classification of a failed connector tool call.
 *
 * A code earns its place by changing what the caller does next, never by
 * naming a cause — the rule provider conventions call H11, defined in
 * `test/provider-conventions.test.ts`.
 */
export type ConnectorCallErrorCode =
  | "timeout"
  | "auth_required"
  | "downstream_oauth_required"
  | "oauth_revocation_failed"
  | "provider_permission_denied"
  | "rate_limited"
  | "unavailable"
  | "invalid_args"
  /**
   * Provider-owned absence: the caller re-addresses rather than waiting,
   * re-authorizing, or repairing arguments, and a program looping over ids can
   * continue past it where `connector_call_failed` would abort. Map a status
   * here only where the provider distinguishes absence from a permission gap —
   * where one status covers both, the honest
   * code stays `connector_call_failed` or `auth_required` with a message that
   * states the ambiguity (H11).
   */
  | "not_found"
  /**
   * The write named a base version or revision that is no longer current:
   * someone else changed the thing first. The caller re-reads, reapplies its
   * change, and retries with the base `current` reports — repeating the same
   * call can never succeed, and waiting will not help either.
   */
  | "conflict"
  | "resource_template_ambiguous"
  | "resource_match_budget_exceeded"
  | "unsupported_capability"
  | "input_required_unsupported"
  | "input_required_invalid"
  | "input_required_limit"
  | "connector_call_failed";

/**
 * Every classification code connecta assigns: a connector's typed codes, the
 * executor's admission codes, and the refusals connecta frames itself.
 * Operator records and activity rows carry a code only when it is one of
 * these (INV-6), so a code forwarded from a downstream is never recorded.
 * Adding a member fails typecheck until {@link CLASSIFICATION_CODE_TABLE}
 * lists it.
 */
export type ClassificationCode =
  | ConnectorCallErrorCode
  | ExecutorAdmissionErrorCode
  | "cancelled"
  | "unknown_address"
  | "unknown_tool"
  | "ambiguous_tool_alias"
  | "catalog_lookup_failed"
  | "result_too_large"
  | "result_not_retained"
  | "destructive_tool_requires_approval"
  | "read_only_endpoint"
  | "auth_replay_refused"
  | "write_outcome_unknown"
  | "result_processing_failed"
  | "budget_exceeded"
  | "executor_failed"
  | "program_error";

const CLASSIFICATION_CODE_TABLE = {
  timeout: true,
  auth_required: true,
  downstream_oauth_required: true,
  oauth_revocation_failed: true,
  provider_permission_denied: true,
  rate_limited: true,
  unavailable: true,
  invalid_args: true,
  not_found: true,
  conflict: true,
  resource_template_ambiguous: true,
  resource_match_budget_exceeded: true,
  unsupported_capability: true,
  input_required_unsupported: true,
  input_required_invalid: true,
  input_required_limit: true,
  connector_call_failed: true,
  executor_overloaded: true,
  executor_cancelled: true,
  executor_closed: true,
  cancelled: true,
  unknown_address: true,
  unknown_tool: true,
  ambiguous_tool_alias: true,
  catalog_lookup_failed: true,
  result_too_large: true,
  result_not_retained: true,
  destructive_tool_requires_approval: true,
  read_only_endpoint: true,
  auth_replay_refused: true,
  write_outcome_unknown: true,
  result_processing_failed: true,
  budget_exceeded: true,
  executor_failed: true,
  program_error: true,
} as const satisfies Record<ClassificationCode, true>;

/** `value` when it is a code connecta assigns, else undefined. */
export function classificationCode(value: unknown): ClassificationCode | undefined {
  return typeof value === "string" && Object.hasOwn(CLASSIFICATION_CODE_TABLE, value)
    ? (value as ClassificationCode)
    : undefined;
}

/**
 * One bounded fix for an argument. `expected` states the actual bound, allowed
 * values or shape; `received` is the submitted JSON type, or a submitted number
 * when its schema position is not writeOnly. Never a submitted string.
 */
export interface ArgumentValidationIssue {
  /** JSON Pointer into the submitted arguments; "/" means the root value. */
  path: string;
  /** What the argument must be, e.g. `at least 5` or `one of "fast", "slow"`. */
  expected: string;
  /** What arrived, e.g. `string`, `missing` or `4`. */
  received?: string;
  /**
   * @deprecated Accepted from custom connectors for compatibility and no longer
   * returned; `expected` carries the constraint.
   */
  code?: string;
}

/** A conditional requirement read from the published schema. */
export interface ArgumentConditionalRequirement {
  path: string;
  condition: unknown;
  required: string[];
}

/** Every bounded argument finding and one corrected example call. */
export interface ArgumentValidationDetails {
  issues: ArgumentValidationIssue[];
  /** The tool's top-level argument names. */
  acceptedKeys?: string[];
  conditionalRequirements?: ArgumentConditionalRequirement[];
  /**
   * One complete corrected call. Placeholder values look like `<owner>/<repo>`;
   * an example is omitted rather than guessed.
   */
  example?: unknown;
  /** Why no example accompanies these findings. */
  exampleUnavailable?: string;
  /** More findings or detail existed but were omitted from the bounded response. */
  truncated?: true;
}

/**
 * @deprecated Pass these facts in `validation`, which connecta now returns as
 * the single argument-recovery envelope. A `repair` passed to
 * {@link ConnectorCallError} is folded into `validation`.
 */
export interface ArgumentRepairDetails {
  acceptedKeys?: string[];
  issues: Array<{
    path: string;
    receivedType: string;
    acceptedKeys?: string[];
    enumValues?: unknown[];
    bounds?: Record<string, number>;
  }>;
  conditionalRequirements?: ArgumentConditionalRequirement[];
  example?: unknown;
  exampleUnavailable?: string;
  truncated?: true;
}

/**
 * Up to eight findings per refusal: enough for every argument of a maintained
 * tool (the widest declare fewer than eight top-level arguments) while each
 * finding stays a few hundred bytes inside the 4 KiB envelope below.
 */
export const MAX_ARGUMENT_VALIDATION_ISSUES = 8;
const MAX_ARGUMENT_ISSUE_PATH_CHARS = 256;
const MAX_ARGUMENT_ISSUE_EXPECTED_CHARS = 256;
const MAX_ARGUMENT_ISSUE_RECEIVED_CHARS = 64;
const MAX_ARGUMENT_VALIDATION_BYTES = 4096;

function boundedIssueText(value: string, maxChars: number): { value: string; truncated: boolean } {
  if (value.length <= maxChars) return { value, truncated: false };
  return {
    value: `${tokenPrefix(value, maxChars - 1)}…`,
    truncated: true,
  };
}

/**
 * How many bytes of the caller's own arguments an error envelope will echo
 * back to it. Small on purpose: an error result is not size-guarded the way a
 * *result* is, so an unbounded echo turns a 50 KB argument object into a 100 KB
 * refusal against a deployment that capped results at 1 KB — twice over, since
 * the payload lands in both the text content and `structuredContent`. The agent
 * already holds what it sent; the echo is a convenience, never the record.
 */
// One budget shared by the argument and text echoes, so a caller cannot make a
// refusal larger by splitting what it sent across the two.
const MAX_ECHOED_BYTES = 512;

/**
 * The same budget spent on caller-authored *text* — the address it mistyped,
 * the discovery query derived from it — rather than on its arguments.
 *
 * Text is clamped where {@link echoedCallArgs} drops: an address is the thing
 * the refusal exists to correct, so a refusal that named nothing would be
 * useless, while a clipped one still carries the prefix that identifies the
 * mistake. The marker says it was clipped, so nothing reads a clamped address
 * as the address that was sent. Arguments get the opposite rule because they
 * end at a human approving one specific call.
 *
 * The number is not cosmetic. An error result is not size-guarded the way a
 * result is, and every echoed byte lands twice (text content *and*
 * `structuredContent`), so an unbounded address turned a 50 KB typo into a
 * 200 KB refusal against a deployment that capped results at 1 KB.
 */
const echoEncoder = new TextEncoder();
const echoDecoder = new TextDecoder();

/** Whitespace and the quotes and brackets that delimit a link in text, HTML and JSON. Each is
 * ASCII, so a cut before one splits no codepoint in UTF-8 or UTF-16. */
export const TOKEN_END = new Set([0x09, 0x0a, 0x0d, 0x20, 0x22, 0x3c, 0x3e, 0x60]);

/**
 * The first `units` UTF-16 units of `value`, less any unfinished token. Every cut of text
 * that output redaction reads later goes through this or a sibling below: a remnant shorter
 * than a fragment matches nothing, so a credential registered after the cut must not leave
 * its opening behind. A whole token is the only tail a cut can prove finished.
 */
export function tokenPrefix(value: string, units: number): string {
  if (units >= value.length) return value;
  let end = Math.max(0, units);
  while (end > 0 && !TOKEN_END.has(value.charCodeAt(end))) end--;
  return value.slice(0, end).trimEnd();
}

/**
 * Clamp a string to a UTF-8 byte budget without cutting a token, appending `…` when it
 * clipped. Short strings — the common case, and the one that has to stay exact — are
 * returned unchanged and untagged.
 */
export function boundedEchoText(value: string, maxBytes: number = MAX_ECHOED_BYTES): string {
  const bytes = echoEncoder.encode(value);
  if (bytes.length <= maxBytes) return value;
  let end = Math.max(0, maxBytes);
  while (end > 0 && !TOKEN_END.has(bytes[end]!)) end--;
  return `${echoDecoder.decode(bytes.slice(0, end)).trimEnd()}…`;
}

/**
 * Clamp a name for an operator's record, which no agent reads and no output redaction
 * follows, to a UTF-8 byte budget. Its prefix is what identifies it, so it may end inside a
 * token; agent-facing text goes through {@link boundedEchoText}.
 */
export function clampedRecordName(value: string, maxBytes: number): string {
  const bytes = echoEncoder.encode(value);
  if (bytes.length <= maxBytes) return value;
  // Never split a codepoint: walk back off UTF-8 continuation bytes (10xxxxxx)
  // so the clamp cannot manufacture a replacement character.
  let end = Math.max(0, maxBytes);
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return `${echoDecoder.decode(bytes.slice(0, end))}…`;
}

/**
 * How much of a tool's own `isError` text reaches the agent. A refusal can be the
 * only copy of what to do next: a paragraph of instructions, a request id and a
 * signed approval URL, which alone commonly run to a couple of kilobytes. Four
 * kilobytes holds those, and in a direct result's two copies stays well inside the
 * default result cap; a tighter cap shrinks it further.
 */
export const MAX_TOOL_ERROR_BYTES = 4_096;

const CLIPPED = "… [truncated]";
const CLIPPED_BYTES = echoEncoder.encode(CLIPPED).length;

/**
 * Clamp downstream prose to a UTF-8 byte budget, marker included, without cutting
 * a token. The cut backs off to a byte no URL or credential holds, so a link arrives
 * whole or not at all, and no prefix of a credential registered later stays behind.
 * Each such byte is ASCII, so no codepoint is split.
 */
export function clipText(value: string, maxBytes: number = MAX_TOOL_ERROR_BYTES): string {
  const bytes = echoEncoder.encode(value);
  if (bytes.length <= maxBytes) return value;
  let end = Math.max(0, maxBytes - CLIPPED_BYTES);
  while (end > 0 && !TOKEN_END.has(bytes[end]!)) end--;
  return `${echoDecoder.decode(bytes.slice(0, end)).trimEnd()}${end > 0 ? " " : ""}${CLIPPED}`;
}

/**
 * Clamp text so its JSON string fits `maxChars` serialized characters, quotes and marker
 * included, without cutting a token. Escapes make a character cost up to six.
 */
export function clipSerialized(value: string, maxChars: number): string {
  if (JSON.stringify(value).length <= maxChars) return value;
  const marked = (kept: string) => `${kept}${kept ? " " : ""}${CLIPPED}`;
  let low = 0;
  let high = Math.min(value.length, maxChars);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (JSON.stringify(marked(value.slice(0, mid))).length <= maxChars) low = mid;
    else high = mid - 1;
  }
  return marked(tokenPrefix(value, low));
}

/**
 * Snapshot the caller's arguments after bounded schema-aware writeOnly omission,
 * then apply the shared byte budget without clipping. Unresolved sensitivity
 * omits the entire echo. argsRedacted marks partial or withheld arguments as
 * reconciliation context; any retry must use the caller's original arguments.
 */
export function echoedCallArgs(args: unknown, schema?: JsonSchema): { args?: unknown; argsRedacted?: true } {
  if (args === undefined) return {};
  let text: string | undefined;
  let redacted = false;
  try {
    const filtered = schema ? redactCallArguments(args, schema) : { value: args, redacted: false };
    redacted = filtered.redacted;
    if (!("value" in filtered)) return { argsRedacted: true };
    const safeArgs = filtered.value;
    text = JSON.stringify(safeArgs);
  } catch {
    return redacted ? { argsRedacted: true } : {};
  }
  if (text === undefined) return {};
  return echoEncoder.encode(text).length <= MAX_ECHOED_BYTES
    ? { args: JSON.parse(text) as unknown, ...(redacted ? { argsRedacted: true as const } : {}) }
    : redacted
      ? { argsRedacted: true }
      : {};
}

function plainJson(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return undefined;
  }
}

const BOUND_WORDS: Record<string, string> = {
  minimum: "at least",
  maximum: "at most",
  exclusiveMinimum: "greater than",
  exclusiveMaximum: "less than",
  multipleOf: "a multiple of",
};

/** A JSON Schema bound keyword as an agent-readable constraint with its number. */
export function boundText(keyword: string, bound: unknown): string | undefined {
  const [, side, unit] = /^(min|max)(Length|Items|Properties)$/.exec(keyword) ?? [];
  const words = side ? `at ${side === "min" ? "least" : "most"}` : BOUND_WORDS[keyword];
  return typeof bound === "number" && words
    ? `${words} ${bound}${unit ? ` ${unit === "Length" ? "characters" : unit.toLowerCase()}` : ""}`
    : undefined;
}

const LISTED_ITEMS_BEFORE_COUNT = 12;

export function listed(items: readonly string[]): string {
  return items.length > LISTED_ITEMS_BEFORE_COUNT
    ? `${items.slice(0, LISTED_ITEMS_BEFORE_COUNT).join(", ")}, … (${items.length} in all)`
    : items.join(", ");
}

/** One agent-readable clause per finding, for the error message. */
export function issueSummary(issues: readonly ArgumentValidationIssue[]): string {
  return issues
    .map((issue) => `${issue.path}: expected ${issue.expected}${issue.received ? `, received ${issue.received}` : ""}`)
    .join("; ");
}

/**
 * Bound argument findings into the one recovery envelope. A legacy `repair`
 * contributes its received types and schema facts. The envelope is capped at
 * 4 KiB: optional detail goes first, then the example, then trailing findings,
 * so what remains is always whole.
 */
function boundedValidation(
  details: ArgumentValidationDetails | undefined,
  repair: ArgumentRepairDetails | undefined,
): ArgumentValidationDetails | undefined {
  if (!details && !repair) return undefined;
  const source = { ...repair, ...details };
  const all = (details?.issues ?? []).filter(
    (issue, index, list) =>
      typeof issue?.path === "string" &&
      typeof issue.expected === "string" &&
      list.findIndex((other) => other.path === issue.path && other.expected === issue.expected) === index,
  );
  let truncated = source.truncated === true || all.length > MAX_ARGUMENT_VALIDATION_ISSUES;
  const clip = (value: string, max: number) => {
    const bounded = boundedIssueText(value, max);
    truncated ||= bounded.truncated;
    return bounded.value;
  };
  const issues = all.slice(0, MAX_ARGUMENT_VALIDATION_ISSUES).map(({ path, expected, received }) => {
    received ??= repair?.issues?.find((legacy) => legacy?.path === path)?.receivedType;
    return {
      path: clip(path, MAX_ARGUMENT_ISSUE_PATH_CHARS),
      expected: clip(expected, MAX_ARGUMENT_ISSUE_EXPECTED_CHARS),
      ...(typeof received === "string" ? { received: clip(received, MAX_ARGUMENT_ISSUE_RECEIVED_CHARS) } : {}),
    };
  });
  const result: ArgumentValidationDetails = { issues };
  if (Array.isArray(source.acceptedKeys) && source.acceptedKeys.length)
    result.acceptedKeys = source.acceptedKeys.filter((key) => typeof key === "string");
  if (Array.isArray(source.conditionalRequirements) && source.conditionalRequirements.length)
    result.conditionalRequirements = plainJson(source.conditionalRequirements) as ArgumentConditionalRequirement[];
  const example = Object.hasOwn(source, "example") ? plainJson(source.example) : undefined;
  if (example !== undefined) result.example = example;
  else if (typeof source.exampleUnavailable === "string")
    result.exampleUnavailable = clip(source.exampleUnavailable, MAX_ARGUMENT_ISSUE_EXPECTED_CHARS);
  const fits = () => echoEncoder.encode(JSON.stringify(result)).length <= MAX_ARGUMENT_VALIDATION_BYTES - 20;
  if (!fits()) {
    truncated = true;
    delete result.conditionalRequirements;
    delete result.acceptedKeys;
    if (result.example !== undefined && !fits()) {
      delete result.example;
      result.exampleUnavailable = "The example exceeds the response budget. Inspect the published inputSchema.";
    }
  }
  while (!fits() && issues.length > 1) issues.pop();
  if (truncated) result.truncated = true;
  return result;
}

/** Optional transport diagnostics; never a URL path or raw runtime message. */
interface UnavailableDetails {
  /**
   * An error class label: a guest program's, or the class of the caller's own
   * abort reason behind a direct write whose outcome is unknown. Returned to
   * the agent, never operator records.
   */
  name?: string;
  line?: number | null;
  hint?: string;
  /** Host-measured call deadline diagnostics; operation may contain caller text. */
  operation?: string;
  stage?: string;
  elapsedMs?: number;
  deadlineMs?: number;
  /** A call refused unsent for want of time: what was left, and the least it needed. */
  remainingMs?: number;
  minimumMs?: number;
  /** HTTP(S) origin only, at most 253 UTF-8 bytes. */
  host?: string;
  /** Validated network errno or `timeout`, at most 32 bytes. */
  code?: string;
}

/** The network errnos `networkErrorCode` reports, and `timeout`. */
export const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EAI_FAIL",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "ECONNABORTED",
  "EPIPE",
  "EACCES",
  "EPERM",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "timeout",
]);

function networkCode(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 32 && NETWORK_ERROR_CODES.has(value) ? value : undefined;
}

/** An error class label, as `errorLabel` reports one. */
const ERROR_CLASS = /^[A-Z][A-Za-z]{0,63}$/;

function sanitizedUnavailableDetails(details: UnavailableDetails | undefined): UnavailableDetails | undefined {
  if (!details) return undefined;
  const declaredHost = details.host;
  const url = typeof declaredHost === "string" ? orAbsent(() => new URL(declaredHost)) : undefined;
  const host =
    url && (url.protocol === "https:" || url.protocol === "http:") && echoEncoder.encode(url.origin).length <= 253
      ? url.origin
      : undefined;
  const code = networkCode(details.code);
  const name = typeof details.name === "string" && ERROR_CLASS.test(details.name) ? details.name : undefined;
  return host || code || name
    ? { ...(name ? { name } : {}), ...(host ? { host } : {}), ...(code ? { code } : {}) }
    : undefined;
}

/** Runtime fields only: provider prose cannot supply an errno or a deadline. */
export function networkErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return "timeout";
  }
  const runtime = error as { code?: unknown; cause?: unknown };
  const cause = runtime.cause;
  return (
    networkCode(runtime.code) ??
    (cause && typeof cause === "object" ? networkCode((cause as { code?: unknown }).code) : undefined)
  );
}

/**
 * Use at a fetch boundary where the destination and transport failure are
 * known. The runtime's error is read for its errno and dropped, never kept as
 * `cause`: its message and cause chain can quote the URL, headers, or body of
 * the request that failed, and a logger that renders an error renders its
 * cause. The origin and errno in `details` are what survives.
 *
 * The one failure kept is the request's own abort reason, when that is what
 * the fetch rejected with: the caller wrote it, not the downstream, and it is
 * how a cancelled request tells its reason from a network failure.
 */
export function unavailableCallError(
  failure: unknown,
  host?: string,
  message = "Could not reach the downstream service.",
  signal?: AbortSignal,
): ConnectorCallError {
  const code = networkErrorCode(failure);
  const ownReason = signal?.aborted === true && failure === signal.reason;
  return new ConnectorCallError("unavailable", message, {
    ...(ownReason ? { cause: failure } : {}),
    details: { ...(host ? { host } : {}), ...(code ? { code } : {}) },
  });
}

/**
 * A failure told in connecta's words because the original's text came from a
 * downstream or authorization server, which can echo what the request carried
 * or plant whatever it likes. There is no `cause`: the original is dropped
 * whole, never masked.
 *
 * It is classified exactly as the original would have been. That verdict is
 * read from the original once, here, and kept as two flags, so withholding
 * the text moves no failure between `timeout`, retryable, and the caller's
 * fallback code. Never wrap a `ConnectorCallError`: it already speaks in
 * connecta's words and carries its own code.
 */
export class WithheldTextError extends Error {
  /** The original read as a timeout. */
  readonly timeout: boolean;
  readonly retryable: boolean;

  constructor(message: string, original: unknown) {
    super(message);
    this.name = "WithheldTextError";
    const verdict = classifyCallError(original);
    this.timeout = verdict.code === "timeout";
    this.retryable = verdict.retryable;
  }
}

/** Agent-visible recovery class for downstream credential failures. */
export type AuthRecoveryMode = "oauth" | "operator_config" | "unavailable";

const RETRYABLE_BY_CODE: Record<ConnectorCallErrorCode, boolean> = {
  timeout: true,
  rate_limited: true,
  unavailable: true,
  auth_required: false,
  downstream_oauth_required: false,
  oauth_revocation_failed: false,
  provider_permission_denied: false,
  invalid_args: false,
  not_found: false,
  conflict: false,
  resource_template_ambiguous: false,
  resource_match_budget_exceeded: false,
  unsupported_capability: false,
  input_required_unsupported: false,
  input_required_invalid: false,
  input_required_limit: false,
  connector_call_failed: false,
};

/** The downstream said this caller has no access: affirmative evidence, unlike a failure to answer. */
export function isAccessRefusal(error: unknown): boolean {
  return (
    error instanceof ConnectorCallError &&
    (error.code === "auth_required" ||
      error.code === "downstream_oauth_required" ||
      error.code === "provider_permission_denied")
  );
}

/** Runtime membership in the closed connector taxonomy, checked against its exhaustive table. */
export function isConnectorCallErrorCode(value: unknown): value is ConnectorCallErrorCode {
  return typeof value === "string" && Object.hasOwn(RETRYABLE_BY_CODE, value);
}

/** Entries a conflict's `current` map may carry. */
const MAX_CURRENT_ENTRIES = 20;
const MAX_CURRENT_KEY_CHARS = 128;

/**
 * Where each thing a conflicting write touched stands now: short names to
 * whole non-negative numbers, at most 20 of them. Anything else is dropped
 * whole rather than clipped, because a truncated key names a different thing.
 */
function boundedCurrent(
  current: Readonly<Record<string, number>> | undefined,
): Readonly<Record<string, number>> | undefined {
  if (!current || typeof current !== "object") return undefined;
  const entries = Object.entries(current).filter(
    ([key, value]) =>
      key.length > 0 &&
      key.length <= MAX_CURRENT_KEY_CHARS &&
      key !== "__proto__" &&
      Number.isSafeInteger(value) &&
      value >= 0,
  );
  if (entries.length === 0) return undefined;
  return Object.freeze(Object.fromEntries(entries.slice(0, MAX_CURRENT_ENTRIES)));
}

/** Non-negative integer milliseconds, or undefined for anything else. */
function normalizeRetryAfterMs(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

/**
 * Throw from `Connector.callTool` (or anything beneath it) to classify a
 * failure exactly. Untyped errors are non-retryable unless a runtime errno
 * or abort identifies a transport failure. This class supplies the connector's
 * reviewed verdict. `retryable` defaults per
 * code (timeout, rate_limited, and unavailable retry; the rest do not) and may
 * be overridden.
 *
 * `retryAfterMs` carries a wait window the connector already knows — a
 * `Retry-After` header, say — so the engine can wait that long instead of
 * guessing, and so an agent that receives the failure can decide when to
 * re-issue.
 */
export class ConnectorCallError extends Error {
  readonly code: ConnectorCallErrorCode;
  readonly retryable: boolean;
  /**
   * Connector-known wait window in ms before this call is worth repeating,
   * or undefined when the connector reported none. Always an own property —
   * under ES2022 class fields the declaration itself defines it, so guarding
   * the assignment would not keep it off the instance. Keeping the window out
   * of the wire format is `classifyCallError`'s job, not this constructor's.
   */
  readonly retryAfterMs: number | undefined;
  /**
   * Every bounded argument finding for `invalid_args`, with one corrected
   * example call when it can be built without guessing.
   */
  readonly validation: ArgumentValidationDetails | undefined;
  /**
   * Sanitized transport diagnostics, for `unavailable` and for a write whose
   * outcome is unknown (a timeout's errno, an abort's class).
   */
  readonly details: UnavailableDetails | undefined;
  /**
   * For `conflict` only: where each thing the write touched stands now, e.g.
   * `{ revision: 12, view: 7 }`. Bounded to 20 whole-number entries.
   */
  readonly current: Readonly<Record<string, number>> | undefined;
  /**
   * `"unknown"` when the write this call sent may have taken effect, whatever
   * `code` says: an authorization verdict reached after the downstream already
   * had the write (a 401, unless the vendor's reviewed evidence says it
   * authenticates first, or a renewal that failed after one) is still an
   * unknown outcome (INV-9). Undefined when the code alone tells the outcome.
   */
  readonly writeOutcome: "unknown" | undefined;

  constructor(
    code: ConnectorCallErrorCode,
    message: string,
    opts: RetryVerdict & {
      retryAfterMs?: number;
      cause?: unknown;
      validation?: ArgumentValidationDetails;
      /** @deprecated Pass these facts in `validation`; they are folded into it. */
      repair?: ArgumentRepairDetails;
      details?: UnavailableDetails;
      current?: Readonly<Record<string, number>>;
    } = {},
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "ConnectorCallError";
    this.code = code;
    this.retryable = opts.retryable ?? RETRYABLE_BY_CODE[code];
    this.retryAfterMs = normalizeRetryAfterMs(opts.retryAfterMs);
    this.details =
      code === "unavailable" || opts.writeOutcome === "unknown" ? sanitizedUnavailableDetails(opts.details) : undefined;
    this.validation = code === "invalid_args" ? boundedValidation(opts.validation, opts.repair) : undefined;
    this.current = code === "conflict" ? boundedCurrent(opts.current) : undefined;
    this.writeOutcome = opts.writeOutcome === "unknown" ? "unknown" : undefined;
  }
}

type RetryVerdict = { retryable?: boolean; writeOutcome?: undefined } | { retryable: false; writeOutcome: "unknown" };

export function retryVerdictOf(error: ConnectorCallError): RetryVerdict & { retryable: boolean } {
  return error.writeOutcome === "unknown"
    ? { retryable: false, writeOutcome: "unknown" }
    : { retryable: error.retryable };
}

/** Secret-free payload returned by authorize_connector and auth failures. */
export interface AuthorizationHandoff {
  connector: string;
  recovery: AuthRecoveryMode;
  message?: string;
  status?: "auth_required";
  authorizationUrl?: string;
  operatorUrl?: string;
  instructions?: string;
  credential?: { label: string; fields: { name: string; guidance?: string }[] };
}

/** The `error` object surfaced in value-mode call results and rejected promises. */
export interface CallErrorDetails extends Partial<AuthorizationHandoff> {
  /** Sanitized transport diagnostics, absent when the runtime supplies none. */
  details?: UnavailableDetails;
  code: string;
  message: string;
  retryable: boolean;
  /** Connector-known wait window; see {@link ConnectorCallError.retryAfterMs}. */
  retryAfterMs?: number;
  /** Every bounded argument finding and one corrected example call. */
  validation?: ArgumentValidationDetails;
  /** On a `conflict`: where each thing the write touched stands now. */
  current?: Readonly<Record<string, number>>;
  /** Connector whose failed operation needs recovery. */
  connector?: string;
  /** Canonical downstream address the agent may retry after recovery. */
  operation?: string;
  /** Safe recovery path for this authentication failure. */
  recovery?: AuthRecoveryMode;
  /** An auth failure followed a write's downstream send. Reconcile before retry. */
  reconciliationRequired?: true;
  /**
   * The write this call sent may have taken effect, whatever `code` says (see
   * {@link ConnectorCallError.writeOutcome}). Check its target before repeating it.
   */
  writeOutcome?: "unknown";
  /**
   * A write's downstream tool answered `isError` itself, so `message` holds its
   * words. They do not prove the write unapplied: its handler ran before it answered.
   */
  toolAnswered?: true;
  /** On `unknown_tool`: nearby canonical addresses on the same connector. */
  suggestions?: string[];
  /** The single model-facing entry point for every credential class. */
  nextAction?:
    | { tool: "skills"; arguments: Record<string, never>; purpose: string }
    | {
        action: "reconnect_host" | "contact_operator" | "inspect_capabilities" | "recover_result";
        purpose: string;
      }
    | {
        tool: "authorize_connector";
        arguments: { connector: string };
        operatorHandoff: string;
      }
    | {
        /** An error that carries its handoff: pass this link on; no tool call is needed. */
        url: string;
        purpose: string;
      }
    | {
        tool: "search_tools";
        arguments: {
          query: string;
          connector?: string;
          includeSchemas: "compact";
        };
        purpose: string;
      }
    | {
        tool: "call_tool" | "call_destructive_tool";
        arguments: {
          address: string;
          /**
           * A schema-filtered snapshot within the shared byte budget, never
           * clipped. With argsRedacted, this is partial reconciliation context.
           * If absent or redacted, retry only with the original arguments.
           */
          args?: unknown;
          /** Sensitive fields were omitted, or sensitivity could not be resolved. */
          argsRedacted?: true;
        };
        purpose: string;
      }
    | {
        /**
         * The same scoped discovery as the `search_tools` route above, addressed to
         * a caller inside `execute_code`, which cannot call a tool. Which of the two
         * a routing failure emits follows the route the caller took, not the
         * deployment's advertised surface.
         */
        function: "connecta.search";
        arguments: {
          query: string;
          connector?: string;
          includeSchemas: "compact";
        };
        purpose: string;
      }
    | {
        function: "connecta.call";
        addresses: string[];
        purpose: string;
      };
  /** Configured connectors in this request's registry view only. */
  configuredConnectors?: string[];
  /**
   * Agent-only uncertain write, never copied to an operator record. argsRedacted
   * marks partial or withheld schema-filtered arguments; argsOmitted means args
   * is absent. Reconciliation and any explicit retry require the original input.
   */
  uncertainCall?: {
    address: string;
    args?: unknown;
    argsOmitted?: true;
    argsRedacted?: true;
    /**
     * Facts the connector recorded before dispatch, such as a generated
     * `idempotencyKey`: diagnostics. `retry` says when reusing the key is safe.
     */
    recovery?: Readonly<Record<string, string>>;
  };
  /** Explicit retry guidance; recovery never retries or mutates by itself. */
  retry?: string;
}

/** Retryability of connecta framing depends only on its code. */
export function framingError(code: ClassificationCode, message: string): CallErrorDetails {
  return {
    code,
    message,
    retryable: code === "timeout" || code === "unavailable" || code === "rate_limited",
  };
}

// Advice to send a call again, kept beside its failure and never inside the
// failure's message. See resendAdvice.
const resendAdvices = followRedactedCopies(new WeakMap<object, string>());

/**
 * Attach advice to send the call again (a rate limit's " Back off before
 * retrying.", a token error's ", then retry authorization") to `error` as a
 * segment of its own: `error.message` never contains it. It holds for a read
 * and a known refusal, so output composes it ({@link withResendAdvice}) only
 * there, after the outcome is decided. No redaction or rewording of the
 * message can then hide it from removal on a write whose outcome is unknown
 * (INV-9). A segment that opens a sentence (" Wait…") follows the message;
 * any other is a clause, placed before the message's closing period.
 */
export function resendAdvice<T extends object>(error: T, advice: string): T {
  resendAdvices.set(error, advice);
  return error;
}

/** The resend advice attached to `from`, if any. */
export function resendAdviceOf(from: unknown): string | undefined {
  return from !== null && typeof from === "object" ? resendAdvices.get(from) : undefined;
}

// Advice that reusing an idempotency key cannot repeat the write, kept apart
// from the failure's message and its other resend advice. See keyResendAdvice.
const keyAdvices = followRedactedCopies(new WeakMap<object, KeyResendAdvice>());
export interface KeyResendAdvice {
  /** The key the advice names, as it was sent. */
  key: string;
  advice: string;
}

/**
 * Attach advice that reusing `key` with the same arguments cannot repeat the
 * write, a segment of its own like {@link resendAdvice}. It holds only where
 * that key protects the whole logical call (`keyProtectsCall`): one
 * boundary entered, one write sent, carrying `key`. Attach it only once the
 * call's ledger shows a dispatched request carrying `key`: a key generated
 * but never sent protects nothing. Two places compose it. The invocation
 * sees the whole call and composes it for a served call once
 * `keyProtectsCall` holds. {@link classifyCallError} composes it for a
 * dispatched direct call, which has no invocation: only the one boundary that
 * sent the keyed request attaches it, and any boundary above that one
 * finalizes the write as unknown, which drops it. Either way the key stays in
 * the message as a diagnostic.
 */
export function keyResendAdvice<T extends object>(error: T, key: string, advice: string): T {
  keyAdvices.set(error, { key, advice });
  return error;
}

/** The key-reuse advice attached to `from`, if any. */
export function keyResendAdviceOf(from: unknown): KeyResendAdvice | undefined {
  return from !== null && typeof from === "object" ? keyAdvices.get(from) : undefined;
}

/**
 * Keep `from`'s resend advice, key-reuse advice included, on `to`, a copy or
 * rewording of it (redaction, a provider's recovery words). A write already
 * marked unknown never takes it.
 */
export function carryResendAdvice(from: unknown, to: unknown): void {
  if (!(to instanceof Error) || (to as { writeOutcome?: unknown }).writeOutcome === "unknown") return;
  const advice = resendAdviceOf(from);
  const keyed = keyResendAdviceOf(from);
  if (advice !== undefined && !resendAdvices.has(to)) resendAdvices.set(to, advice);
  if (keyed !== undefined && !keyAdvices.has(to)) keyAdvices.set(to, keyed);
}

/** `message` with resend `advice` composed in. Only output calls this. */
export function withResendAdvice(message: string, advice: string | undefined): string {
  if (advice === undefined) return message;
  return /^ [A-Z]/.test(advice) || !message.endsWith(".") ? message + advice : `${message.slice(0, -1)}${advice}.`;
}

/**
 * Typed connector verdicts and runtime facts only. Prose never changes a
 * verdict. The message carries the error's resend advice unless its write's
 * outcome is unknown. This is a direct caller's view, outside any logical
 * call: key-reuse advice is here only because the one boundary that sent the
 * keyed request attached it to its own failure, and any boundary above it
 * finalizes the write as unknown. An invocation composes advice itself.
 */
export function classifyCallError(
  err: unknown,
  fallbackCode: ClassificationCode = "connector_call_failed",
): CallErrorDetails {
  const details = classifyWithoutAdvice(err, fallbackCode);
  if (details.writeOutcome !== "unknown") {
    details.message = withResendAdvice(details.message, keyResendAdviceOf(err)?.advice);
    details.message = withResendAdvice(details.message, resendAdviceOf(err));
  }
  return details;
}

/**
 * {@link classifyCallError} without the resend advice, for a caller that
 * decides the outcome first and composes the advice only where it holds.
 */
export function classifyWithoutAdvice(
  err: unknown,
  fallbackCode: ClassificationCode = "connector_call_failed",
): CallErrorDetails {
  if (err instanceof ConnectorCallError) {
    return {
      code: err.code,
      message: err.message,
      retryable: err.retryable,
      ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
      ...(err.validation ? { validation: err.validation } : {}),
      ...(err.details ? { details: err.details } : {}),
      ...(err.current ? { current: err.current } : {}),
      ...(err.writeOutcome ? { writeOutcome: err.writeOutcome } : {}),
    };
  }
  if (err instanceof WithheldTextError) {
    return {
      code: err.timeout ? "timeout" : fallbackCode,
      message: err.message,
      retryable: err.retryable,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  const network = networkErrorCode(err);
  return {
    code:
      network === "timeout" || network === "ETIMEDOUT" || network?.endsWith("_TIMEOUT")
        ? "timeout"
        : network
          ? "unavailable"
          : fallbackCode,
    message,
    retryable: network !== undefined,
  };
}

export function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
