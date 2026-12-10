import { redactSentSecrets } from "../../../sent-secrets.js";
import type { ConnectorContext } from "../../../types.js";

/** The size one Workspace result is built to stay under, in UTF-8 JSON bytes. */
export const RESULT_BUDGET_BYTES = 192 * 1024;

const encoder = new TextEncoder();

/** The UTF-8 length of a value's JSON — what both delivery routes measure. */
export function jsonBytes(value: unknown): number {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : encoder.encode(json).length;
}

/**
 * `text` cut so that its JSON string encoding — quotes and escapes included —
 * takes at most `maxBytes` UTF-8 bytes, with `marker(dropped)` appended when
 * anything was cut. The cut never splits a surrogate pair, and the marker is
 * counted inside the bound, so the result always fits. Text that must be cut
 * has every secret the call's request sent replaced first: a cut through an
 * echo would leave a fragment no later redaction can find.
 */
export function clampText(
  ctx: ConnectorContext,
  original: string,
  maxBytes: number,
  marker: (droppedCharacters: number) => string,
): string {
  if (jsonBytes(original) <= maxBytes) return original;
  return clampRedactedText(redactSentSecrets(ctx, original), maxBytes, marker);
}

/**
 * {@link clampText} for text whose sent secrets the caller already replaced,
 * whole, before cutting any of it: a reader that pages one text from offsets
 * must count every page in the same redacted text.
 */
export function clampRedactedText(
  text: string,
  maxBytes: number,
  marker: (droppedCharacters: number) => string,
): string {
  if (jsonBytes(text) <= maxBytes) return text;
  const fits = (length: number) => {
    const cut = safePrefix(text, length);
    return jsonBytes(cut + marker(text.length - cut.length)) <= maxBytes;
  };
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  const cut = safePrefix(text, low);
  const clamped = cut + marker(text.length - cut.length);
  return jsonBytes(clamped) <= maxBytes ? clamped : "";
}

function safePrefix(text: string, length: number): string {
  const cut = text.slice(0, length);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}
