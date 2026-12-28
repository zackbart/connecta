import { boundedEchoText } from "./errors.js";
import type { Connector } from "./types.js";

interface McpishResult {
  content?: { type?: string; text?: string }[];
  isError?: boolean;
  structuredContent?: unknown;
  toolResult?: unknown;
}

/**
 * Unwrap an MCP CallToolResult into an ordinary JavaScript value:
 * `toolResult` wins when present, then `structuredContent`; all-text content is
 * JSON-parsed when possible. Downstream `isError` results become exceptions.
 * Non-MCP connectors already return plain values.
 */
export function downstreamValue(kind: Connector["kind"], result: unknown): { data: unknown; format: "json" | "text" } {
  if (kind !== "mcp" || result == null || typeof result !== "object") {
    return { data: result, format: typeof result === "string" ? "text" : "json" };
  }
  const r = result as McpishResult;
  if ("toolResult" in r) return { data: r.toolResult, format: "json" };
  const content = Array.isArray(r.content) ? r.content : [];
  if (r.isError) {
    const text = content
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("\n");
    throw new Error(boundedEchoText(text || "Tool call failed"));
  }
  if (r.structuredContent !== undefined) return { data: r.structuredContent, format: "json" };
  if (content.length > 0 && content.every((c) => c.type === "text")) {
    const text = content.map((c) => c.text ?? "").join("\n");
    try {
      return { data: JSON.parse(text), format: "json" };
    } catch {
      return { data: text, format: "text" };
    }
  }
  return { data: result, format: "json" };
}

const MAX_ENCLOSING_TEXT = 4_096;
const LINE_OPENING_JSON = /\n[{[]/;
const OPENING_TAG_LINE = /(?:^|\n)<([A-Za-z][\w:.-]*)(?:[ \t][^<>\n]*)?>$/;
const UNTRUSTED_NOTICE = /^[^\n]*\buntrusted\b/i;
const JSON_OR_CODE_SAMPLE = /[{[]\s*(?:["{[\]}\d-]|true|false|null)|```|~~~/;

/**
 * The one JSON object or array a server enclosed in text about it: a leading notice whose first
 * line says "untrusted", a tag wrapping the whole value, or both. Any other text is undefined.
 */
export function enclosedJson(text: string): { data: unknown; surroundingText: string } | undefined {
  const lineBreak = text.slice(0, MAX_ENCLOSING_TEXT + 2).search(LINE_OPENING_JSON);
  if (lineBreak < 0) return undefined;
  const before = text.slice(0, lineBreak).trim();
  const tag = OPENING_TAG_LINE.exec(before);
  const notice = tag ? before.slice(0, tag.index).trim() : before;
  if (notice ? !UNTRUSTED_NOTICE.test(notice) : !tag) return undefined;
  if (JSON_OR_CODE_SAMPLE.test(before)) return undefined;
  let json = text.slice(lineBreak + 1);
  let surroundingText = before;
  if (tag) {
    const closing = `</${tag[1]}>`;
    json = json.trimEnd();
    if (!json.endsWith(`\n${closing}`)) return undefined;
    json = json.slice(0, -closing.length);
    surroundingText += `\n${closing}`;
  }
  try {
    return { data: JSON.parse(json), surroundingText };
  } catch {
    return undefined;
  }
}
