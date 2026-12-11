import { META_ROUTES } from "./route-names.js";
import type { ExecuteResult } from "./types.js";
import { CONFIG_DEFAULTS } from "./config-defaults.js";
import { msg, tokenPrefix } from "./errors.js";

/** ~6k tokens. Sandbox code should filter data down before returning. */
export const MAX_EXECUTE_RESULT_CHARS: number = CONFIG_DEFAULTS.execute.maxResultChars;
export const MAX_EXECUTE_LOG_CHARS = 4_000;

export function serializeResultText(value: unknown): string {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? String(value) : serialized;
}

const truncationHint = (program: string) => `filter/map/slice data inside ${program} and return only what you need`;

function truncationEnvelope(
  text: string,
  maxChars: number,
  totalChars = text.length,
  hint = truncationHint(META_ROUTES.program),
): {
  truncated: true;
  preview: string;
  totalChars: number;
  hint: string;
} {
  const base = {
    truncated: true as const,
    preview: "",
    totalChars,
    hint,
  };
  const room = maxChars - JSON.stringify(base).length;
  const fits = (end: number) => JSON.stringify(text.slice(0, end)).length - 2 <= room;
  let low = 0;
  let high = Math.min(text.length, room);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(pairSafeEnd(text, mid))) low = mid;
    else high = mid - 1;
  }
  return { ...base, preview: text.slice(0, pairSafeEnd(text, low)) };
}

function pairSafeEnd(text: string, end: number): number {
  const splitsPair = isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end));
  return splitsPair ? end - 1 : end;
}

const isHighSurrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;

export function guardExecuteResultValue(
  value: unknown,
  maxChars = MAX_EXECUTE_RESULT_CHARS,
  hintPrefix?: string,
  program: string = META_ROUTES.program,
): unknown {
  const ownHint = truncationHint(program);
  const hint = hintPrefix ? `${hintPrefix} ${ownHint}` : ownHint;
  const text = serializeResultText(value);
  if (text.length <= maxChars) return value;
  if (value !== null && typeof value === "object") {
    const prior = value as { truncated?: unknown; preview?: unknown; totalChars?: unknown; hint?: unknown };
    if (
      prior.truncated === true &&
      prior.hint === ownHint &&
      typeof prior.preview === "string" &&
      typeof prior.totalChars === "number" &&
      Number.isSafeInteger(prior.totalChars) &&
      prior.totalChars >= prior.preview.length &&
      Object.keys(value).length === 4
    ) {
      return truncationEnvelope(prior.preview, maxChars, prior.totalChars, hint);
    }
  }
  return truncationEnvelope(text, maxChars, text.length, hint);
}

/** Clamp text so its JSON string, escapes and truncation marker included, fits `max` characters. */
export function truncateExecuteText(text: string, max: number): string {
  if (JSON.stringify(text).length <= max) return text;
  const marker = `\n--- TRUNCATED (${text.length} chars total) — log fewer entries or log a shorter summary ---`;
  let low = 0;
  let high = Math.min(text.length, max);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (JSON.stringify(text.slice(0, mid) + marker).length <= max) low = mid;
    else high = mid - 1;
  }
  return `${tokenPrefix(text, low)}${marker}`;
}

/**
 * Validate serialization before IPC without discarding the program return.
 * The host applies the presentation cap after it can stash the full value.
 */
export function prepareExecuteResultForTransport(outcome: ExecuteResult): ExecuteResult {
  const logs = outcome.logs && outcome.logs.length > 0 ? outcome.logs : undefined;
  if (outcome.error !== undefined) {
    return {
      result: undefined,
      error: outcome.error,
      ...(outcome.failure ? { failure: outcome.failure } : {}),
      ...(logs ? { logs } : {}),
    };
  }
  try {
    serializeResultText(outcome.result);
    return {
      result: outcome.result,
      ...(logs ? { logs } : {}),
    };
  } catch (err) {
    return {
      result: undefined,
      error: `result is not JSON-serializable: ${msg(err)}`,
      ...(logs ? { logs } : {}),
    };
  }
}
