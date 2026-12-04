import { routePhrases } from "../../agent-routes.js";
import { asRecord, asArray, compact } from "../_shared/json.js";
import { decodeBase64url } from "../../bytes.js";
// Curated Gmail workflows over real Effect declarations and the standard kit boundary.
import { Effect, Option } from "effect";
import { defined, type ApiTool } from "../../connectors/api-connector.js";
import { ConnectorCallError } from "../../errors.js";
import { Refusal, toConnectorCallError, type HttpFailure } from "../../http/errors.js";
import type { ArgumentProblems } from "../../http/argument-problems.js";
import type { CallServices } from "../../http/services.js";
import type { Connection } from "../../http/vendor.js";
import type { ConnectorContext } from "../../types.js";
import { googleClient, type GoogleClient } from "../_shared/google/kit.js";
import { RESULT_BUDGET_BYTES, clampText, jsonBytes } from "../_shared/google/result-size.js";
import { encodeForAgent, redactBeforeCut, redactSentSecrets } from "../../sent-secrets.js";
import { errors, gmailBodyProvenance, gmailRawProvenance } from "./api.js";
import { read, write } from "../../http/tools.js";
import { boundCursor } from "../../http/paging.js";
import { selectFields } from "../../http/fields.js";
import { Operation } from "../../runtime/call.js";
import { index } from "./lib/index.js";
import { fieldContracts, inputs, outputs, type GmailToolName } from "./lib/schemas.js";
import { threadingIds } from "./lib/threading.js";
import { refuseWithheldRaw } from "./lib/raw.js";

interface GmailToolProgram {
  readonly name: GmailToolName;
  readonly description: string;
  readonly annotations: NonNullable<ApiTool["annotations"]>;
  readonly writeSteps?: Readonly<Record<string, "once">>;
  readonly check?: (args: JsonRecord, problems: ArgumentProblems) => void;
  readonly run: (args: JsonRecord, ctx: ConnectorContext) => Effect.Effect<unknown, HttpFailure, CallServices>;
}

/**
 * Each summary row costs one metadata read, so a page stays small. Gmail's
 * own list maximum is 500.
 */
const MAX_PAGE_SIZE = 25;
const DEFAULT_PAGE_SIZE = 10;
/** Bodies are capped per message; a thread multiplies this. */
const DEFAULT_THREAD_BODY_CHARS = 3000;
const DEFAULT_MESSAGE_BODY_CHARS = 12000;
/** Summary reads in flight at once for one page. */
const SUMMARY_CONCURRENCY = 5;
/** A full thread without attachment bodies; Gmail's message cap is 25 MB. */

const MAX_RECIPIENTS = 100;
/**
 * Connecta's own bound on a forwarded original: its raw bytes travel base64url
 * inside one JSON send request, so a larger message is forwarded in Gmail.
 */
const MAX_FORWARD_BYTES = 3 * 1024 * 1024;
/** Gmail cannot range-read attachment JSON, so text and binary downloads are bounded. */
const MAX_ATTACHMENT_BYTES = 1024 * 1024;
/** Same direct-call ceiling and minimum result budget as Drive content reads. */
const MAX_ATTACHMENT_RESULT_BYTES = 4 * 1024 * 1024;
type JsonRecord = Record<string, any>;
function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}
// --- Reading messages -------------------------------------------------------------
interface Header {
  name?: string;
  value?: string;
}
function header(payload: JsonRecord, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const entry of asArray(payload["headers"]) as Header[]) {
    if (entry?.name?.toLowerCase() === wanted) return text(entry.value);
  }
  return undefined;
}
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};
function decodeEntities(ctx: ConnectorContext, value: string): string {
  const safe = redactBeforeCut(ctx, value);
  const decoded = safe.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return ENTITIES[name.toLowerCase()] ?? entity;
  });
  return redactBeforeCut(ctx, decoded);
}
/** Readable text from an HTML part that has no plain-text sibling. */
function htmlToText(ctx: ConnectorContext, html: string): string {
  html = redactBeforeCut(ctx, html);
  return decodeEntities(
    ctx,
    html
      .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "\n- ")
      .replace(/<\/(p|div|tr|li|h[1-6]|blockquote|table)\s*>/gi, "\n")
      .replace(/<[^>]*>/g, ""),
  )
    .replace(/[ \t\u00a0]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
function charsetOf(ctx: ConnectorContext, part: JsonRecord): string {
  const type = header(part, "Content-Type") ?? "";
  if (redactBeforeCut(ctx, type) !== type) return "[redacted]";
  // Consume complete parameters so a semicolon inside another quoted value
  // cannot masquerade as a charset. MIME allows whitespace between tokens.
  const parameters = /;\s*([^=;\s]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]*))/g;
  for (const match of type.matchAll(parameters)) {
    if (match[1]!.toLowerCase() === "charset") {
      const source = match[2] ?? match[3] ?? "";
      if (redactBeforeCut(ctx, source) !== source) return "[redacted]";
      return redactBeforeCut(ctx, source.replace(/\\(.)/g, "$1")).trim();
    }
  }
  return "utf-8";
}
/** Bytes as text, with an explicit notice when the declared charset is unsupported. */
function decodeIn(
  ctx: ConnectorContext,
  part: JsonRecord,
  data: string,
): {
  text: string;
  note?: string;
} {
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64url(data, true);
  } catch {
    return { text: "" };
  }
  return decodeBytes(ctx, part, bytes);
}
function decodeBytes(
  ctx: ConnectorContext,
  part: JsonRecord,
  bytes: Uint8Array,
): {
  text: string;
  note?: string;
} {
  const charset = charsetOf(ctx, part);
  try {
    return { text: new TextDecoder(charset).decode(bytes) };
  } catch {
    return {
      text: new TextDecoder().decode(bytes),
      note: `Gmail declared unsupported charset "${clipped(ctx, charset, FIELD_BYTES)}"; decoded as UTF-8.`,
    };
  }
}
function mimeOf(part: JsonRecord): string {
  return String(part["mimeType"] ?? "").toLowerCase();
}
/**
 * Where the message's own content ends and something it carries begins: a
 * named file, a part disposed as an attachment, or a whole forwarded message.
 * Everything beneath such a part belongs to it — an attached email's text is
 * not the message's body.
 */
function isAttachment(part: JsonRecord): boolean {
  const mime = mimeOf(part);
  return (
    Boolean(text(part["filename"])) ||
    /^\s*attachment\b/i.test(header(part, "Content-Disposition") ?? "") ||
    mime === "message/rfc822" ||
    // Any leaf that is not body text — an unnamed inline image, a calendar
    // invitation — is carried content, listed rather than dropped. A text
    // body Gmail stored apart (an attachmentId, no filename) stays a body.
    (mime !== "" && !mime.startsWith("multipart/") && !BODY_TYPES.has(mime))
  );
}
/** The only parts that can be a message's own body. */
const BODY_TYPES = new Set(["text/plain", "text/html"]);
/** How deep a payload is walked; deeper than this is refused, not guessed. */
const MAX_PART_DEPTH = 20;
/**
 * Walk a payload keeping ancestry: the message's own parts, in order, and the
 * attachment roots, whose subtrees are entered only for a resolved forwarded root.
 */
function walk(
  root: JsonRecord,
  enterAttachmentRoot = false,
): {
  own: JsonRecord[];
  attachments: JsonRecord[];
} {
  const own: JsonRecord[] = [];
  const attachments: JsonRecord[] = [];
  const visit = (part: JsonRecord, depth: number) => {
    if (isAttachment(part) && !(enterAttachmentRoot && depth === 0)) {
      attachments.push(part);
      return;
    }
    own.push(part);
    if (depth >= MAX_PART_DEPTH) return;
    for (const child of asArray(part["parts"])) visit(asRecord(child), depth + 1);
  };
  visit(root, 0);
  return { own, attachments };
}
/** The same plain-first selection for messages and parsed forwarded attachments. */
function ownBody(own: JsonRecord[]): JsonRecord | undefined {
  return own.find((part) => mimeOf(part) === "text/plain") ?? own.find((part) => mimeOf(part) === "text/html");
}
/** Gmail stores a large body apart from the message, behind an attachment id. */
const MAX_STORED_BODY_BYTES = 1024 * 1024;
type BodyFormat = "text" | "html" | "none" | "unavailable";
interface MessageBody {
  body: string;
  bodyTruncated: boolean;
  bodyFormat: BodyFormat;
  bodyNote?: string;
}
/**
 * The message's own text: its first plain part, else its first HTML part as
 * text. A body Gmail stored apart from the message is fetched from the
 * attachments endpoint when it is small enough to read; otherwise the result
 * says so in `bodyFormat` and in the text, never as a silent empty body.
 */
function readBody(
  client: GoogleClient,
  ctx: ConnectorContext,
  messageId: string | undefined,
  payload: JsonRecord,
  max: number,
  step: string,
): Effect.Effect<
  | MessageBody
  | {
      text: string;
      bodyFormat: "text" | "html";
      bodyNote?: string;
    },
  HttpFailure,
  CallServices
> {
  return Effect.gen(function* () {
    const own = walk(payload).own;
    const chosen = ownBody(own);
    if (!chosen) return { body: "", bodyTruncated: false, bodyFormat: "none" };
    const format: BodyFormat = mimeOf(chosen) === "text/plain" ? "text" : "html";
    const stored = asRecord(chosen["body"]);
    let data = text(stored["data"]);
    const attachmentId = text(stored["attachmentId"]);
    if (!data && attachmentId) {
      const size = typeof stored["size"] === "number" ? stored["size"] : undefined;
      if (max === 0) {
        return {
          body: "[… body not read; raise maxBodyChars to read it]",
          bodyTruncated: true,
          bodyFormat: format,
        };
      }
      if (!messageId || size === undefined || size > MAX_STORED_BODY_BYTES) {
        return {
          body: `[Body of ${size ?? "unknown"} bytes is stored apart from the message and is larger than this connection reads (${MAX_STORED_BODY_BYTES} bytes); open it in Gmail.]`,
          bodyTruncated: true,
          bodyFormat: "unavailable",
        };
      }
      const fetched = asRecord(
        yield* client.json(
          {
            method: "GET",
            path: `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
            template: "/messages/{messageId}/attachments/{id}",
          },
          { step },
        ),
      );
      data = text(fetched["data"]);
    }
    const decoded = data ? decodeIn(ctx, chosen, data) : { text: "" };
    // Uncut: the caller caps it, by characters and by the result's bytes.
    return {
      text: format === "html" ? htmlToText(ctx, decoded.text) : decoded.text,
      bodyFormat: format,
      ...(decoded.note ? { bodyNote: decoded.note } : {}),
    };
  });
}
/**
 * Gmail's ids are short opaque tokens — message and thread ids are sixteen
 * hex digits, label ids `INBOX` or `Label_123`, attachment ids a few hundred
 * characters. One far past that is not an id this connection can use. It is
 * dropped, never cut — a cut id names nothing — and the drop is said out loud:
 * an object lists the fields it omitted in `omittedIds`, and a list counts
 * what it left out, so a missing id is never mistaken for an absent one.
 */
const ID_BYTES = 256;
const LABEL_ID_BYTES = 128;
const ATTACHMENT_ID_BYTES = 1024;
function idOf(value: unknown, maxBytes = ID_BYTES): string | undefined {
  const id = text(value);
  return id !== undefined && jsonBytes(id) <= maxBytes ? id : undefined;
}
/**
 * The usable ids among `fields`, plus `omittedIds` naming each field Gmail
 * sent an id for that was too long to return.
 */
function ids(fields: Record<string, [value: unknown, maxBytes?: number]>): JsonRecord {
  const kept: JsonRecord = {};
  const omitted: string[] = [];
  for (const [name, [value, maxBytes]] of Object.entries(fields)) {
    const id = name === "partId" ? partIdOf(value) : idOf(value, maxBytes);
    if (id !== undefined) kept[name] = id;
    else if (text(value) !== undefined) omitted.push(name);
  }
  return omitted.length > 0 ? { ...kept, omittedIds: omitted } : kept;
}
/** At most this many label ids per message; the rest are counted. */
const MAX_LISTED_LABELS = 20;
/** Usable label ids, at most twenty, and how many were left out either way. */
function labelsOf(labelIds: readonly string[]): {
  labelIds: string[];
  labelIdsOmitted?: number;
} {
  const usable = labelIds.filter((id) => idOf(id, LABEL_ID_BYTES) !== undefined);
  const listed = usable.slice(0, MAX_LISTED_LABELS);
  const omitted = labelIds.length - listed.length;
  return omitted > 0 ? { labelIds: listed, labelIdsOmitted: omitted } : { labelIds: listed };
}
/** Attachment rows listed per message; the rest are counted, not listed. */
const MAX_LISTED_ATTACHMENTS = 20;
function attachmentsOf(
  ctx: ConnectorContext,
  payload: JsonRecord,
): {
  listed: JsonRecord[];
  omitted: number;
} {
  const all = walk(payload).attachments;
  return {
    listed: all.slice(0, MAX_LISTED_ATTACHMENTS).map((part) => {
      const truncated: string[] = [];
      const clip = clipper(ctx, truncated);
      return compact({
        filename: clip(text(part["filename"]) ?? "", FIELD_BYTES, "filename"),
        mimeType: clip(text(part["mimeType"]), FIELD_BYTES, "mimeType"),
        truncated,
        size: typeof asRecord(part["body"])["size"] === "number" ? asRecord(part["body"])["size"] : undefined,
        ...ids({
          attachmentId: [asRecord(part["body"])["attachmentId"], ATTACHMENT_ID_BYTES],
          partId: [part["partId"]],
        }),
      });
    }),
    omitted: Math.max(0, all.length - MAX_LISTED_ATTACHMENTS),
  };
}
/** Unlike opaque ids, Gmail's root part id may be empty. */
function partIdOf(value: unknown): string | undefined {
  return typeof value === "string" && jsonBytes(value) <= ID_BYTES ? value : undefined;
}
function declaredSize(body: JsonRecord): number | undefined {
  const size = body["size"];
  return typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : undefined;
}
/** Include every descendant, even carried files that body selection will skip. */
function forwardedSize(part: JsonRecord, depth = 0): number | undefined {
  if (depth > MAX_PART_DEPTH) return undefined;
  const body = asRecord(part["body"]);
  const children = asArray(part["parts"]);
  let total = declaredSize(body);
  if (total === undefined) {
    if (children.length === 0 || body["size"] !== undefined || body["attachmentId"] || body["data"]) return undefined;
    total = 0;
  }
  for (const child of children) {
    const size = forwardedSize(asRecord(child), depth + 1);
    if (size === undefined) return undefined;
    total += size;
    if (!Number.isSafeInteger(total)) return undefined;
  }
  return total;
}
/** Validate both Gmail byte counts before content can be returned as complete. */
function attachmentBytes(
  client: GoogleClient,
  ctx: ConnectorContext,
  messageId: string,
  part: JsonRecord,
): Effect.Effect<{ bytes: Uint8Array; changed: boolean } | undefined, HttpFailure, CallServices> {
  return Effect.gen(function* () {
    const stored = asRecord(part["body"]);
    let source = stored;
    const freshId = text(stored["attachmentId"]);
    if (freshId) {
      source = asRecord(
        yield* client.json(
          {
            method: "GET",
            path: `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(freshId)}`,
            template: "/messages/{messageId}/attachments/{id}",
          },
          { step: "attachment" },
        ),
      );
    }
    const data = source["data"];
    if (typeof data !== "string") return undefined;
    const provenance = gmailBodyProvenance(source);
    const validateSize = (length: number) => {
      if (
        provenance?.sizeValid === false ||
        length !== declaredSize(stored) ||
        (source["size"] !== undefined && length !== declaredSize(source))
      )
        throw new ConnectorCallError(
          "connector_call_failed",
          "Gmail attachment data does not match its declared byte size.",
          { retryable: false },
        );
    };
    // Check the original bytes before decoding data that the privacy boundary may have changed.
    if (provenance) validateSize(provenance.originalLength);
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64url(data, true);
    } catch {
      throw new ConnectorCallError("connector_call_failed", "Gmail returned invalid base64url attachment data.", {
        retryable: false,
      });
    }
    if (!provenance) validateSize(bytes.length);
    return { bytes, changed: provenance?.changed === true };
  });
}
/** Read only a carried part of a fresh message, never an arbitrary download id. */
function readAttachment(
  client: GoogleClient,
  ctx: ConnectorContext,
  args: JsonRecord,
): Effect.Effect<JsonRecord, HttpFailure, CallServices> {
  return Effect.gen(function* () {
    const messageId = String(args["messageId"]);
    const partId = args["partId"];
    const attachmentId = text(args["attachmentId"]);
    if (partId === undefined && attachmentId === undefined) {
      throw new ConnectorCallError("invalid_args", "Supply partId from the attachment listing, or attachmentId.");
    }
    const message = asRecord(
      yield* client.json(
        {
          method: "GET",
          path: `/messages/${encodeURIComponent(messageId)}`,
          template: "/messages/{id}",
          query: { format: "full" },
        },
        { step: "message" },
      ),
    );
    const attachments = walk(asRecord(message["payload"])).attachments;
    // partId is immutable and authoritative when supplied. An attachmentId
    // from the previous listing may have rotated since that messages.get.
    const part = attachments.find((entry) =>
      partId !== undefined ? entry["partId"] === partId : asRecord(entry["body"])["attachmentId"] === attachmentId,
    );
    if (!part) {
      throw new ConnectorCallError(
        "not_found",
        "This attachment is not among the message's carried parts. Read get_message again and use its immutable partId.",
      );
    }
    const stored = asRecord(part["body"]);
    const mime = mimeOf(part).split(";")[0]!.trim();
    const parsedForward =
      mime === "message/rfc822" &&
      !text(stored["attachmentId"]) &&
      !text(stored["data"]) &&
      asArray(part["parts"]).length > 0;
    const size = parsedForward ? forwardedSize(part) : declaredSize(stored);
    const maxBytes = typeof args["maxBytes"] === "number" ? args["maxBytes"] : RESULT_BUDGET_BYTES;
    const maxChars = typeof args["maxChars"] === "number" ? args["maxChars"] : DEFAULT_MESSAGE_BODY_CHARS;
    const truncated: string[] = [];
    const clip = clipper(ctx, truncated);
    const base = compact({
      truncated,
      messageId,
      ...ids({ partId: [part["partId"]] }),
      filename: clip(text(part["filename"]) ?? "", FIELD_BYTES, "filename"),
      mimeType: clip(text(part["mimeType"]) ?? "application/octet-stream", FIELD_BYTES, "mimeType"),
      size,
    });
    const unavailable = (note: string) => ({
      ...base,
      format: "unavailable",
      contentTruncated: false,
      note,
    });
    const isText =
      mime.startsWith("text/") ||
      ["application/json", "application/xml", "message/rfc822"].includes(mime) ||
      mime.endsWith("+json") ||
      mime.endsWith("+xml");
    let envelope = {
      ...base,
      format: isText ? "text" : "base64",
      content: "",
      contentTruncated: false,
    };
    const fitting = Math.floor(Math.max(0, maxBytes - jsonBytes(envelope)) / 4) * 3;
    const limit = isText ? MAX_ATTACHMENT_BYTES : Math.min(MAX_ATTACHMENT_BYTES, fitting);
    const tooLarge = () =>
      unavailable(
        limit < MAX_ATTACHMENT_BYTES
          ? `This binary attachment does not fit maxBytes (${maxBytes}), which holds ${limit} attachment bytes. Raise maxBytes, up to ${MAX_ATTACHMENT_RESULT_BYTES} ${routePhrases(ctx).directOnly}, to read up to ${MAX_ATTACHMENT_BYTES} bytes. No content is returned.`
          : `This attachment exceeds the ${MAX_ATTACHMENT_BYTES}-byte download and inline cap. No content is returned; open it in Gmail.`,
      );
    // Declared size is checked before downloading, but actual bytes are checked
    // too: inconsistent metadata must never bypass the cap or whole-result budget.
    if (size === undefined)
      return unavailable("Gmail did not declare a valid attachment size; no content is downloaded. Open it in Gmail.");
    if (size > limit) return tooLarge();
    let decoded: string;
    if (parsedForward) {
      const own = walk(part, true).own;
      const chosen = ownBody(own);
      if (!chosen) return unavailable("This forwarded message has no readable text body; open it in Gmail.");
      const content = yield* attachmentBytes(client, ctx, messageId, chosen);
      if (!content) return unavailable("Gmail returned no readable forwarded message body data; open it in Gmail.");
      const { bytes } = content;
      const rendered = decodeBytes(ctx, chosen, bytes);
      if (!rendered.text.trim())
        return unavailable("This forwarded message has no readable text body; open it in Gmail.");
      const headers = ["From", "To", "Date", "Subject"].flatMap((name) => {
        const value = own.map((entry) => header(entry, name)).find((entry) => entry !== undefined);
        return value === undefined ? [] : [`${name}: ${value}`];
      });
      const body = mimeOf(chosen) === "text/html" ? htmlToText(ctx, rendered.text) : rendered.text;
      if (!body.trim()) return unavailable("This forwarded message has no readable text body; open it in Gmail.");
      decoded = headers.length > 0 ? `${headers.join("\n")}\n\n${body}` : body;
      envelope = { ...envelope, ...compact({ note: rendered.note }) };
    } else {
      const content = yield* attachmentBytes(client, ctx, messageId, part);
      if (!content) return unavailable("Gmail returned no attachment data; open it in Gmail.");
      const { bytes, changed } = content;
      if (bytes.length > limit) return tooLarge();
      if (!isText)
        return {
          ...envelope,
          content: encodeForAgent(ctx, changed ? new TextEncoder().encode("[redacted]") : bytes),
        };
      const rendered = decodeBytes(ctx, part, bytes);
      decoded = rendered.text;
      if (mime === "message/rfc822" && !decoded.trim()) {
        return unavailable("This forwarded message has no readable text body; open it in Gmail.");
      }
      envelope = { ...envelope, ...compact({ note: rendered.note }) };
    }
    // Every secret the request sent is replaced before either cut below.
    if (decoded.length > maxChars || jsonBytes(decoded) > maxBytes) decoded = redactBeforeCut(ctx, decoded);
    const characters = Array.from(decoded);
    const marker = (dropped: number) =>
      `\n[… ${dropped} more characters truncated; raise maxChars or maxBytes ${routePhrases(ctx).forDirect}, or open it in Gmail]`;
    const byChars =
      characters.length > maxChars
        ? characters.slice(0, maxChars).join("") + marker(characters.length - maxChars)
        : decoded;
    if (jsonBytes({ ...envelope, content: byChars }) <= maxBytes) {
      return {
        ...envelope,
        content: byChars,
        contentTruncated: characters.length > maxChars,
      };
    }
    // Reserve the longest marker, then clamp only the original prefix. A text
    // cut by both limits still has one marker, counted in the result's budget.
    const prefix = characters.slice(0, maxChars).join("");
    const contentBudget = maxBytes - jsonBytes(envelope) + jsonBytes("");
    const kept = clampText(ctx, prefix, contentBudget - jsonBytes(marker(characters.length)) + 2, () => "");
    const content = kept + marker(characters.length - Array.from(kept).length);
    return { ...envelope, content, contentTruncated: true };
  });
}
/**
 * Per-field byte bounds, so every result is bounded by construction: a page
 * of 25 summaries, or one message beside its body, stays under
 * `RESULT_BUDGET_BYTES` however long and however encoded Google's strings are.
 */
const FIELD_BYTES = 512;
const HEADER_BYTES = 4 * 1024;
/** A string cut to `maxBytes` of JSON, ending in "…" when it was cut. */
function clipped<T extends string | undefined>(ctx: ConnectorContext, value: T, maxBytes: number): T {
  return (value === undefined ? value : clampText(ctx, value, maxBytes, () => "…")) as T;
}
/** Per-record clipping provenance; redaction is not a size truncation. */
function clipper(ctx: ConnectorContext, cuts: string[]) {
  return <T extends string | undefined>(value: T, max: number, path: string): T => {
    const result = clipped(ctx, value, max);
    if (value !== undefined && result !== redactBeforeCut(ctx, value)) cuts.push(path);
    return result;
  };
}
/** Cut a body at `max` characters and say so in the text itself, after replacing every
 * secret the request sent: a cut through an echo leaves a fragment nothing redacts. */
function capped(
  ctx: ConnectorContext,
  whole: string,
  max: number,
): {
  body: string;
  bodyTruncated: boolean;
} {
  if (whole.length <= max) return { body: whole, bodyTruncated: false };
  const body = redactBeforeCut(ctx, whole);
  if (body.length <= max) return { body, bodyTruncated: false };
  const rest = body.length - max;
  return {
    body: `${body.slice(0, max)}\n[… ${rest} more characters truncated; raise maxBodyChars to read them]`,
    bodyTruncated: true,
  };
}
function isoFromMillis(value: unknown): string | undefined {
  const millis = typeof value === "string" ? Number(value) : value;
  if (typeof millis !== "number" || !Number.isFinite(millis)) return undefined;
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
function labelIdsOf(message: JsonRecord): string[] {
  return asArray(message["labelIds"]).filter((id): id is string => typeof id === "string");
}
/**
 * One message, projected and finished into the result it belongs to, with
 * its body cut so that the finished result — measured as it will be sent, not
 * estimated — fits `budget`. `finish` shapes the message into what the tool
 * returns (a draft's wrapper, say); the identity for a bare message.
 */
function projectMessage(
  client: GoogleClient,
  ctx: ConnectorContext,
  value: unknown,
  maxBodyChars: number,
  budget: number = RESULT_BUDGET_BYTES,
  finish: (message: JsonRecord) => JsonRecord = (message) => message,
  bodyStep = "body",
): Effect.Effect<JsonRecord, HttpFailure, CallServices> {
  return Effect.gen(function* () {
    const message = asRecord(value);
    const payload = asRecord(message["payload"]);
    const read = yield* readBody(client, ctx, idOf(message["id"]), payload, maxBodyChars, bodyStep);
    const attachments = attachmentsOf(ctx, payload);
    const truncated: string[] = [];
    const clip = clipper(ctx, truncated);
    const headerOf = (name: string, field = name.toLowerCase()) => clip(header(payload, name), HEADER_BYTES, field);
    const { omittedIds, ...messageIds } = ids({
      id: [message["id"]],
      threadId: [message["threadId"]],
    });
    const projected = compact({
      truncated,
      ...messageIds,
      ...labelsOf(labelIdsOf(message)),
      date: isoFromMillis(message["internalDate"]),
      from: headerOf("From"),
      to: headerOf("To"),
      cc: headerOf("Cc"),
      bcc: headerOf("Bcc"),
      replyTo: headerOf("Reply-To", "replyTo"),
      subject: headerOf("Subject"),
      messageIdHeader: headerOf("Message-ID", "messageIdHeader"),
      inReplyTo: headerOf("In-Reply-To", "inReplyTo"),
      snippet: text(message["snippet"])
        ? clip(decodeEntities(ctx, message["snippet"]), HEADER_BYTES, "snippet")
        : undefined,
      body: "",
      bodyTruncated: false,
      bodyFormat: read.bodyFormat,
      bodyNote: read.bodyNote,
      attachments: attachments.listed.length > 0 ? attachments.listed : undefined,
      attachmentsOmitted: attachments.omitted > 0 ? attachments.omitted : undefined,
      omittedIds,
    });
    if (!("text" in read))
      return finish({
        ...projected,
        body: read.body,
        bodyTruncated: read.bodyTruncated,
      });
    // Cap by the caller's characters, then by bytes: cut, measure the finished
    // result, and cut again by exactly what it is over, until it fits. Every
    // field is counted as sent — `false` is a byte longer than `true` — so a
    // body at the exact boundary is not a byte over.
    const byCharacters = capped(ctx, read.text, maxBodyChars);
    const build = (body: string) =>
      finish({
        ...projected,
        body,
        bodyTruncated: byCharacters.bodyTruncated || body !== byCharacters.body,
      });
    let body = byCharacters.body;
    let result = build(body);
    for (let round = 0; round < 8; round += 1) {
      const over = jsonBytes(result) - budget;
      if (over <= 0) return result;
      const target = Math.max(2, jsonBytes(body) - over);
      const shorter = clampText(ctx, byCharacters.body, target, resultLimitMarker);
      if (shorter === body) break;
      body = shorter;
      result = build(body);
    }
    // Nothing left to cut: the metadata alone is past the budget, and the
    // tool's final size check refuses it rather than sending it.
    return result;
  });
}
// --- Cursors -------------------------------------------------------------------------
/**
 * A page cursor is bound to the call that issued it: its tool and the
 * arguments that shape the result, as a digest. Handed to another tool,
 * thread, query, or page size it is refused, never reinterpreted.
 *
 * Gmail pages its own lists (threads, drafts) with page tokens, which ride
 * inside. Connecta pages a thread's messages and the label list itself, and
 * resumes those by identity rather than position: the cursor carries how many
 * items came before and a fingerprint of their ids, in order. A message or
 * label added or removed before that point changes the fingerprint, and the
 * call answers `conflict` rather than repeating or skipping one; items added
 * after it page on normally. Every page returns at least one item, so paging
 * always ends.
 */
interface CursorClaims {
  v: 1;
  /** The tool that issued it. */
  t: string;
  /** Digest of the arguments that shaped the result. */
  c: string;
  /** Items already returned, and the fingerprint of their ids in order. */
  n?: number;
  f?: string;
  /** Gmail's own page token. */
  p?: string;
}
/** Longest cursor this connection issues; the schemas accept no longer. */
const MAX_CURSOR_LENGTH = 2048;
async function digest(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(bytes.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
/** The digest naming one call: its tool and the arguments that shape its pages. */
function callKey(tool: string, shape: Record<string, unknown>): Promise<string> {
  return digest(JSON.stringify([tool, shape]));
}
/** A cursor of connecta's own claims; Gmail's page token, its only downstream text, arrives redacted. */
function encodeCursor(ctx: ConnectorContext, claims: CursorClaims): string {
  return encodeForAgent(ctx, JSON.stringify(claims), {
    url: true,
    claims: true,
  });
}
/** The claims of a cursor this call may resume, or a refusal saying why not. */
function openCursor(cursor: unknown, tool: string, call: string): CursorClaims | undefined {
  if (cursor === undefined) return undefined;
  let claims: CursorClaims | undefined;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(decodeBase64url(String(cursor), true))) as unknown;
    if (parsed && typeof parsed === "object" && (parsed as CursorClaims).v === 1) claims = parsed as CursorClaims;
  } catch {
    claims = undefined;
  }
  if (!claims || typeof claims.t !== "string" || typeof claims.c !== "string") {
    throw new ConnectorCallError(
      "invalid_args",
      "That is not a cursor this connection issued. Start again without one.",
    );
  }
  if (claims.t !== tool || claims.c !== call) {
    throw new ConnectorCallError(
      "invalid_args",
      "That cursor came from a different call — another tool, thread, query, or page size. Pass the cursor this same call returned, or start again without one.",
    );
  }
  return claims;
}
/** Where to resume in `ids`, checked against what the earlier pages saw. */
async function resumeAt(ids: readonly string[], claims: CursorClaims | undefined, what: string): Promise<number> {
  if (!claims) return 0;
  const seen = claims.n;
  if (
    typeof seen !== "number" ||
    !Number.isInteger(seen) ||
    seen < 1 ||
    seen > ids.length ||
    claims.f !== (await digest(JSON.stringify(ids.slice(0, seen))))
  ) {
    throw new ConnectorCallError(
      "conflict",
      `The ${what} changed before the previous page ended. Read it again from the start, without a cursor.`,
    );
  }
  return seen;
}
async function cursorAfter(
  ctx: ConnectorContext,
  ids: readonly string[],
  seen: number,
  tool: string,
  call: string,
): Promise<string> {
  return encodeCursor(ctx, {
    v: 1,
    t: tool,
    c: call,
    n: seen,
    f: await digest(JSON.stringify(ids.slice(0, seen))),
  });
}
/** A page object whose cursor is as long as any this connection issues. */
const RESERVED_PAGE = { hasMore: true, nextCursor: "x".repeat(4096) };
function resultLimitMarker(dropped: number): string {
  return `\n[… ${dropped} more characters truncated at connecta's ${RESULT_BUDGET_BYTES / 1024} KiB per-result limit; read the rest in Gmail]`;
}
/**
 * Every Gmail result's last check: its whole serialized size, wrapper and
 * all, against the budget. The bounds above make a refusal here a
 * should-not-happen; it exists so nothing oversized is ever handed on.
 */
function deliverable(tool: string, result: unknown, budget = RESULT_BUDGET_BYTES): unknown {
  const size = jsonBytes(result);
  if (size > budget) {
    throw new ConnectorCallError(
      "connector_call_failed",
      `Gmail's answer to ${tool} is ${size} bytes even after cutting, past connecta's ${budget / 1024} KiB result limit. Open it in Gmail.`,
      { retryable: false },
    );
  }
  return result;
}
function projectThreadSummary(ctx: ConnectorContext, value: unknown, listedSnippet: unknown): JsonRecord {
  const truncated: string[] = [];
  const clip = clipper(ctx, truncated);
  const thread = asRecord(value);
  const messages = asArray(thread["messages"]).map(asRecord);
  const first = asRecord(messages[0]?.["payload"]);
  const last = asRecord(messages[messages.length - 1]?.["payload"]);
  const labels = new Set<string>();
  let latest: number | undefined;
  for (const message of messages) {
    for (const id of labelIdsOf(message)) labels.add(id);
    const at = Number(message["internalDate"]);
    if (Number.isFinite(at) && (latest === undefined || at > latest)) latest = at;
  }
  const snippet = text(listedSnippet) ?? text(messages[messages.length - 1]?.["snippet"]);
  return compact({
    truncated,
    ...ids({ id: [thread["id"]] }),
    subject: clip(header(first, "Subject"), FIELD_BYTES, "subject"),
    from: clip(header(first, "From"), FIELD_BYTES, "from"),
    lastFrom: messages.length > 1 ? clip(header(last, "From"), FIELD_BYTES, "lastFrom") : undefined,
    messageCount: messages.length,
    lastMessageAt: isoFromMillis(latest),
    unread: labels.has("UNREAD"),
    ...labelsOf([...labels]),
    snippet: snippet ? clip(decodeEntities(ctx, snippet), FIELD_BYTES, "snippet") : undefined,
  });
}
function projectDraftSummary(ctx: ConnectorContext, value: unknown): JsonRecord {
  const truncated: string[] = [];
  const clip = clipper(ctx, truncated);
  const draft = asRecord(value);
  const message = asRecord(draft["message"]);
  const payload = asRecord(message["payload"]);
  return compact({
    truncated,
    ...ids({
      draftId: [draft["id"]],
      messageId: [message["id"]],
      threadId: [message["threadId"]],
    }),
    subject: clip(header(payload, "Subject"), FIELD_BYTES, "subject"),
    to: clip(header(payload, "To"), FIELD_BYTES, "to"),
    updatedAt: isoFromMillis(message["internalDate"]),
    snippet: text(message["snippet"])
      ? clip(decodeEntities(ctx, message["snippet"]), FIELD_BYTES, "snippet")
      : undefined,
  });
}
/** Run `work` over `items`, at most `limit` at a time, keeping order. */
function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Effect.Effect<R, HttpFailure, CallServices>,
): Effect.Effect<R[], HttpFailure, CallServices> {
  return Effect.all(items.map(work), { concurrency: limit });
}

/** A summary lost between listing and reading is omitted, as on the legacy client. */
function unlessGone<T>(
  read: () => Effect.Effect<T, HttpFailure, CallServices>,
): Effect.Effect<T | undefined, HttpFailure, CallServices> {
  return Effect.suspend(read).pipe(
    Effect.catch((failure) =>
      (failure._tag === "StatusFailure" &&
        toConnectorCallError(failure, errors, {
          classification: "read",
          dispatches: [],
        }).code === "not_found") ||
      (failure._tag === "Refusal" && failure.error.code === "not_found")
        ? Effect.succeed(undefined)
        : Effect.fail(failure),
    ),
  );
}

// --- Writing drafts ---------------------------------------------------------------
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const MAILBOX = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+$/;
function refuseLineBreaks(name: string, value: string): void {
  if (/[\r\n]/.test(value) || value.includes("\u0000")) {
    throw new ConnectorCallError("invalid_args", `${name} may not contain a line break.`);
  }
}
/**
 * RFC 2047 encoded words for header text that is not plain ASCII. Each word
 * carries at most 45 UTF-8 bytes (60 base64 characters, 72 with its armor),
 * split only between code points, and words fold onto continuation lines.
 */
function encodedWords(value: string): string {
  if (PRINTABLE_ASCII.test(value)) return value;
  const encoder = new TextEncoder();
  const words: string[] = [];
  let chunk = "";
  let size = 0;
  for (const character of value) {
    const bytes = encoder.encode(character).length;
    if (size + bytes > 45 && chunk) {
      words.push(chunk);
      chunk = "";
      size = 0;
    }
    chunk += character;
    size += bytes;
  }
  if (chunk) words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${base64(encoder.encode(word))}?=`).join("\r\n ");
}
/** `Name <addr>` or `addr`, display name encoded or quoted as needed. */
function formatAddress(field: string, raw: string): string {
  refuseLineBreaks(field, raw);
  const trimmed = raw.trim();
  const named = /^(.*?)\s*<([^<>]+)>$/.exec(trimmed);
  const address = (named ? named[2]! : trimmed).trim();
  if (!MAILBOX.test(address) || !PRINTABLE_ASCII.test(address)) {
    throw new ConnectorCallError(
      "invalid_args",
      `${field} has an entry that is not an email address; use "name@example.com" or "Name <name@example.com>".`,
    );
  }
  const display = named?.[1]?.trim() ?? "";
  const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(display);
  const name = (quoted ? quoted[1]!.replace(/\\(.)/g, "$1") : display).trim();
  if (!name) return address;
  if (!PRINTABLE_ASCII.test(name)) return `${encodedWords(name)} <${address}>`;
  return /^[A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~]+$/.test(name)
    ? `${name} <${address}>`
    : `"${name.replace(/(["\\])/g, "\\$1")}" <${address}>`;
}
function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}
/** Base64 body lines of 76 characters, as RFC 2045 requires. */
function base64Lines(value: string): string {
  return (base64(new TextEncoder().encode(value)).match(/.{1,76}/g) ?? []).join("\r\n");
}
/**
 * Split an address header into its mailboxes, as RFC 5322 reads it: commas
 * inside a quoted display name, an angle address, or a comment do not
 * separate, comments are dropped, and a group (`Team: a@x, b@y;`) contributes
 * its members. Each mailbox is then checked; a header that does not parse is
 * refused rather than guessed at, because a wrong split sends mail to the
 * wrong people.
 */
function addressEntries(field: string, value: string | undefined): string[] {
  if (!value) return [];
  const entries: string[] = [];
  let current = "";
  let quoted = false;
  let escaped = false;
  let angle = 0;
  let comment = 0;
  let group = false;
  const flush = () => {
    const entry = current.replace(/\s+/g, " ").trim();
    if (entry) entries.push(entry);
    current = "";
  };
  for (const character of value) {
    if (escaped) {
      current += character;
      escaped = false;
    } else if (quoted) {
      if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
      current += character;
    } else if (comment > 0) {
      if (character === "(") comment += 1;
      else if (character === ")") comment -= 1;
    } else if (character === '"') {
      quoted = true;
      current += character;
    } else if (character === "(") {
      comment = 1;
    } else if (character === "<") {
      angle += 1;
      current += character;
    } else if (character === ">") {
      angle -= 1;
      current += character;
    } else if (angle === 0 && character === ":" && !group) {
      // A group's display name names nobody; its members follow.
      group = true;
      current = "";
    } else if (angle === 0 && character === ";" && group) {
      group = false;
      flush();
    } else if (angle === 0 && character === ",") {
      flush();
    } else {
      current += character;
    }
    if (angle < 0 || angle > 1) break;
  }
  if (quoted || escaped || angle !== 0 || comment !== 0 || group) {
    throw new ConnectorCallError("invalid_args", `${field} is not a well-formed address list.`);
  }
  flush();
  // Validate each one now, with this field's name, before anything is built.
  for (const entry of entries) formatAddress(field, entry);
  return entries;
}
interface Composition {
  /** Only ever the draft's own existing sender, kept on update. */
  from: readonly string[];
  to: readonly string[];
  cc: readonly string[];
  bcc: readonly string[];
  replyTo: readonly string[];
  subject: string | undefined;
  body: string;
  htmlBody: string | undefined;
  inReplyTo: string | undefined;
  references: string | undefined;
}
/**
 * One RFC 5322 message, base64url-encoded as Gmail's `raw` field wants it.
 * `Date` and `Message-ID` are Gmail's to set, and so is `From` on a new draft:
 * Gmail fills it with the mailbox's own address. An update keeps the `From`
 * the draft already had — a send-as alias the user chose in Gmail — and no
 * argument can set one, so an agent cannot forge a sender.
 */
function headerLines(message: Composition): string[] {
  const lines: string[] = [];
  for (const [name, list] of [
    ["From", message.from],
    ["To", message.to],
    ["Cc", message.cc],
    ["Bcc", message.bcc],
    ["Reply-To", message.replyTo],
  ] as const) {
    if (list.length === 0) continue;
    if (list.length > MAX_RECIPIENTS) {
      throw new ConnectorCallError("invalid_args", `${name} lists more than ${MAX_RECIPIENTS} recipients.`);
    }
    lines.push(`${name}: ${list.map((entry) => formatAddress(name.toLowerCase(), entry)).join(",\r\n ")}`);
  }
  if (message.subject !== undefined) {
    refuseLineBreaks("subject", message.subject);
    lines.push(`Subject: ${encodedWords(message.subject)}`);
  }
  if (message.inReplyTo) lines.push(`In-Reply-To: ${message.inReplyTo}`);
  if (message.references) lines.push(`References: ${message.references}`);
  lines.push("MIME-Version: 1.0");
  return lines;
}
/** The text entity: plain text alone, or plain and HTML as multipart/alternative. */
function textEntity(message: Composition): string[] {
  const plain = [
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(message.body),
  ];
  if (message.htmlBody === undefined) return plain;
  const boundary = `connecta-${crypto.randomUUID()}`;
  return [
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    ...plain,
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(message.htmlBody),
    `--${boundary}--`,
  ];
}
function base64url(bytes: Uint8Array): string {
  return base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function buildRawMessage(message: Composition): string {
  const lines = [...headerLines(message), ...textEntity(message)];
  return base64url(new TextEncoder().encode(`${lines.join("\r\n")}\r\n`));
}
function refuseWithheldComposition(raw: string): void {
  const refusal = refuseWithheldRaw({ raw });
  if (refusal) throw new ConnectorCallError("invalid_args", refusal);
}
/**
 * A forward: the note as the first entity, then the original's exact RFC 5322
 * bytes as a `message/rfc822` attachment, so every header, body and file it
 * carried arrives unchanged. RFC 2046 section 5.2.1 permits only identity
 * encodings for that entity, so the bytes are embedded as they are.
 */
function buildForwardMessage(message: Composition, original: Uint8Array, filename: string): string {
  let binary = "";
  for (let at = 0; at < original.length; at += 0x8000)
    binary += String.fromCharCode(...original.subarray(at, at + 0x8000));
  let boundary: string;
  do boundary = `connecta-${crypto.randomUUID()}`;
  while (binary.includes(boundary));
  const eightBit = original.some((byte) => byte > 0x7f);
  const head = [
    ...headerLines(message),
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    ...textEntity(message),
    `--${boundary}`,
    `Content-Type: message/rfc822; name="${filename}"`,
    `Content-Disposition: attachment; filename="${filename}"`,
    `Content-Transfer-Encoding: ${eightBit ? "8bit" : "7bit"}`,
    "",
    "",
  ].join("\r\n");
  const tail = `${binary.endsWith("\r\n") ? "" : "\r\n"}--${boundary}--\r\n`;
  const encoder = new TextEncoder();
  const parts = [encoder.encode(head), original, encoder.encode(tail)];
  const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return base64url(bytes);
}
/**
 * The original's header block without `Bcc` or `Resent-Bcc` fields and their
 * folded continuations; every other byte, the body included, is kept as it
 * was. Blind copies are private to the sender and never travel in a forward.
 */
function withoutBlindCopies(original: Uint8Array): Uint8Array {
  const kept: Uint8Array[] = [];
  let at = 0;
  let dropping = false;
  while (at < original.length) {
    const newline = original.indexOf(0x0a, at);
    const end = newline < 0 ? original.length : newline + 1;
    const line = original.subarray(at, end);
    if (line[0] === 0x0a || (line[0] === 0x0d && line[1] === 0x0a)) {
      kept.push(original.subarray(at));
      break;
    }
    const carriageReturn = line.indexOf(0x0d);
    if (carriageReturn >= 0 && carriageReturn !== line.length - 2)
      throw new ConnectorCallError(
        "invalid_args",
        "This message's headers break a line with a bare carriage return, so its blind copies cannot be removed exactly. Nothing was sent; forward it in Gmail.",
      );
    if (line[0] !== 0x20 && line[0] !== 0x09) dropping = isBlindCopyField(line);
    if (!dropping) kept.push(line);
    at = end;
  }
  const bytes = new Uint8Array(kept.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of kept) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}
const BLIND_COPY_FIELDS = ["bcc", "resent-bcc"];
/** A field name is every byte before the first colon, less trailing whitespace (RFC 5322 obs-optional). */
function isBlindCopyField(line: Uint8Array): boolean {
  const colon = line.indexOf(0x3a);
  if (colon < 0) return false;
  let end = colon;
  while (end > 0 && (line[end - 1] === 0x20 || line[end - 1] === 0x09)) end--;
  return BLIND_COPY_FIELDS.some(
    (name) =>
      name.length === end &&
      [...name].every((character, index) => asciiLower(line[index]!) === character.charCodeAt(0)),
  );
}
function asciiLower(byte: number): number {
  return byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte;
}
/** An ASCII attachment name from a subject; quoting never needs an escape. */
function emlName(subject: string | undefined): string {
  const name = (subject ?? "")
    .replace(/[^A-Za-z0-9 ._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return `${name || "Forwarded message"}.eml`;
}
/** At most this many ancestors ride in References; the newest are kept. */
const MAX_REFERENCES = 20;
interface Threading {
  threadId: string | undefined;
  inReplyTo: string | undefined;
  references: string | undefined;
  /** Defaults a reply takes from the message it answers. */
  subject?: string | undefined;
  recipients?: () => string[];
  /** Gmail's estimate of the answered message's size, for a forward's bound. */
  size?: number | undefined;
}
/** What update_draft keeps from the draft it replaces, unless restated. */
interface Kept extends Threading {
  from?: string[];
  to?: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string[];
}
/** Threading for a reply: the answered message's thread, ids, and sender. */
function replyThreading(
  client: GoogleClient,
  messageId: string,
  prefix: "Re" | "Fwd" = "Re",
  step = "reply",
): Effect.Effect<Threading, HttpFailure, CallServices> {
  return Effect.gen(function* () {
    const message = asRecord(
      yield* client.json(
        {
          method: "GET",
          path: `/messages/${encodeURIComponent(messageId)}`,
          template: "/messages/{id}",
          query: {
            format: "metadata",
            metadataHeaders: ["Message-ID", "References", "Subject", "From", "Reply-To"],
          },
        },
        { effect: "read", step },
      ),
    );
    const payload = asRecord(message["payload"]);
    const id = threadingIds(header(payload, "Message-ID"))[0];
    const chain = [...threadingIds(header(payload, "References"), true), ...(id ? [id] : [])].slice(-MAX_REFERENCES);
    const subject = oneLine(header(payload, "Subject"));
    const replyTo = header(payload, "Reply-To");
    return {
      threadId: text(message["threadId"]),
      inReplyTo: id,
      references: chain.length > 0 ? chain.join("\r\n ") : undefined,
      subject:
        subject === undefined
          ? undefined
          : new RegExp(`^${prefix}:`, "i").test(subject)
            ? subject
            : `${prefix}: ${subject}`,
      size: typeof message["sizeEstimate"] === "number" ? message["sizeEstimate"] : undefined,
      // Parsed only when the caller did not name recipients, so a sender header
      // this connection cannot read never blocks a reply addressed explicitly.
      recipients: () =>
        addressEntries(
          `The replied-to message's ${replyTo ? "Reply-To" : "From"} (pass to explicitly)`,
          oneLine(replyTo ?? header(payload, "From")),
        ),
    };
  });
}
/** A header value read back from Gmail, unfolded before it is written again. */
function oneLine(value: string | undefined): string | undefined {
  return value?.replace(/[\r\n]+\s*/g, " ").trim();
}
/**
 * A draft's id, its message id, and the thread Gmail placed it in. Gmail
 * answered 2xx, so the draft was saved whatever its answer looks like: an id
 * it sent that cannot be returned, or none at all, still reads as saved —
 * with `draftId` absent, `omittedIds` or `note` saying why, and where to find
 * it — never as a failure that invites saving it again.
 */
function projectSavedDraft(value: unknown): JsonRecord {
  const draft = asRecord(value);
  const message = asRecord(draft["message"]);
  const saved = ids({
    draftId: [draft["id"]],
    messageId: [message["id"]],
    threadId: [message["threadId"]],
  });
  return compact({
    ...saved,
    saved: true,
    sent: false,
    note:
      saved["draftId"] === undefined
        ? "Gmail saved the draft but returned no id this connection can carry. Find it with list_drafts before changing it; do not create it again."
        : undefined,
  });
}
function addressList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.map(String) : undefined;
}
/** The MIME types update_draft can rebuild: text, in any multipart shape. */
const REBUILDABLE = new Set(["text/plain", "text/html", "multipart/alternative", "multipart/mixed"]);
/**
 * What in an existing draft update_draft could not carry over, by name.
 * Gmail's update replaces the whole message, so anything the rebuilt message
 * would not contain — an attachment, an inline image, a forwarded message, a
 * calendar invitation — would be deleted for good. Such a draft is refused
 * instead.
 */
function unrebuildable(payload: JsonRecord): string[] {
  const found: string[] = [];
  const visit = (part: JsonRecord, depth: number) => {
    const mime = mimeOf(part);
    // A disposition the request's redaction rewrote can no longer prove the part is not carried,
    // nor can a header whose name it rewrote: that header may be the Content-Disposition or Content-ID.
    const disposition = header(part, "Content-Disposition");
    if (
      isAttachment(part) ||
      header(part, "Content-ID") ||
      (mime && !REBUILDABLE.has(mime)) ||
      disposition?.includes("[redacted]") ||
      (asArray(part["headers"]) as Header[]).some((entry) => text(entry?.name)?.includes("[redacted]"))
    ) {
      found.push(text(part["filename"]) ?? (mime || "an unnamed part"));
      return;
    }
    const children = asArray(part["parts"]);
    // Past the depth this inspects, what lies below is unknown, and unknown
    // content is content the update could delete: refuse rather than assume.
    if (depth >= MAX_PART_DEPTH && children.length > 0) {
      found.push(`parts nested more than ${MAX_PART_DEPTH} levels deep`);
      return;
    }
    for (const child of children) visit(asRecord(child), depth + 1);
  };
  visit(payload, 0);
  return found;
}
/**
 * The message Gmail sent. Gmail answered 2xx, so the mail left whatever the
 * answer looks like: an id that cannot be carried still reads as sent, never
 * as a failure that invites sending it again.
 */
function projectSent(value: unknown): JsonRecord {
  const message = asRecord(value);
  const sent = ids({
    messageId: [message["id"]],
    threadId: [message["threadId"]],
  });
  return compact({
    ...sent,
    ...labelsOf(labelIdsOf(message)),
    sent: true,
    note:
      sent["messageId"] === undefined
        ? "Gmail sent the message but returned no id this connection can carry. Find it with search_threads (in:sent); do not send it again."
        : undefined,
  });
}
/** One message's labels after a change Gmail applied. */
function projectRelabeled(value: unknown): JsonRecord {
  const message = asRecord(value);
  return compact({
    ...ids({ messageId: [message["id"]], threadId: [message["threadId"]] }),
    ...labelsOf(labelIdsOf(message)),
  });
}
/** A thread's labels after a change: the union across its messages. */
function projectThreadLabels(value: unknown, threadId: string): JsonRecord {
  const thread = asRecord(value);
  const messages = asArray(thread["messages"]).map(asRecord);
  const labels = new Set<string>();
  for (const message of messages) for (const id of labelIdsOf(message)) labels.add(id);
  return compact({
    threadId: idOf(thread["id"]) ?? threadId,
    messageCount: messages.length,
    ...labelsOf([...labels]),
  });
}
function projectLabel(ctx: ConnectorContext, value: unknown): JsonRecord {
  const label = asRecord(value);
  const truncated: string[] = [];
  const color = asRecord(label["color"]);
  return compact({
    truncated,
    ...ids({ id: [label["id"], LABEL_ID_BYTES] }),
    name: clipper(ctx, truncated)(text(label["name"]), FIELD_BYTES, "name"),
    type: label["type"] === "system" ? "system" : label["type"] === "user" ? "user" : undefined,
    messageListVisibility: text(label["messageListVisibility"]),
    labelListVisibility: text(label["labelListVisibility"]),
    color:
      text(color["backgroundColor"]) || text(color["textColor"])
        ? compact({
            backgroundColor: text(color["backgroundColor"]),
            textColor: text(color["textColor"]),
          })
        : undefined,
  });
}
function projectFilter(value: unknown): JsonRecord {
  const filter = asRecord(value);
  return compact({
    ...ids({ id: [filter["id"]] }),
    criteria: asRecord(filter["criteria"]),
    action: asRecord(filter["action"]),
  });
}
const VACATION_FIELDS = [
  "enableAutoReply",
  "responseSubject",
  "responseBodyPlainText",
  "responseBodyHtml",
  "restrictToContacts",
  "restrictToDomain",
] as const;
/** Gmail's vacation times are epoch milliseconds; agents read and write ISO 8601. */
function projectVacation(value: unknown): JsonRecord {
  const settings = asRecord(value);
  return compact({
    ...Object.fromEntries(VACATION_FIELDS.map((name) => [name, settings[name]])),
    startTime: isoFromMillis(settings["startTime"]),
    endTime: isoFromMillis(settings["endTime"]),
  });
}
function millisFromIso(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const millis = Date.parse(value);
  if (!Number.isFinite(millis))
    throw new ConnectorCallError("invalid_args", "A vacation time is not a valid ISO 8601 time.");
  return String(millis);
}
/** At least one of the named arguments, for a write that would otherwise change nothing. */
function requireOne(args: JsonRecord, problems: ArgumentProblems, names: readonly string[], expected: string): void {
  const present = names.some((name) =>
    Array.isArray(args[name]) ? (args[name] as unknown[]).length > 0 : args[name] !== undefined,
  );
  if (!present) problems.add(`/${names[0]}`, expected);
}
const unique = (values: unknown): string[] => [...new Set(asArray(values).map(String))];
// --- Tools ------------------------------------------------------------------------
/** Each request a read sends names a step, so a deployment serving it as a write sends each once. */
const indexedSteps = (prefix: string, count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}${index}`, "once" as const]));
/** Gmail splits a conversation into a new thread past 100 messages. */
const MAX_THREAD_MESSAGES = 100;
function declarations(client: GoogleClient): GmailToolProgram[] {
  const readOnly = { readOnlyHint: true } as const;
  const bodyChars = (args: JsonRecord, fallback: number): number =>
    typeof args["maxBodyChars"] === "number" ? args["maxBodyChars"] : fallback;
  // Gmail's own page token, carried inside a cursor bound to this call. It is redacted first:
  // an agent decodes the cursor, and no later pass reads through its encoding.
  const gmailPage = (ctx: ConnectorContext, listing: JsonRecord, tool: string, call: string) => {
    const rawToken = listing["nextPageToken"];
    if (rawToken === undefined || rawToken === "") return { hasMore: false, nextCursor: null };
    if (
      typeof rawToken !== "string" ||
      rawToken.includes("[redacted]") ||
      /^[a-z][a-z0-9+.-]*:/i.test(rawToken) ||
      [...rawToken].some((character) => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127)
    )
      throw new ConnectorCallError("connector_call_failed", "Gmail returned invalid paging metadata.", {
        retryable: false,
      });
    const token = rawToken;
    const cursor = encodeCursor(ctx, {
      v: 1,
      t: tool,
      c: call,
      p: redactSentSecrets(ctx, token),
    });
    if (cursor.length > MAX_CURSOR_LENGTH) {
      throw new ConnectorCallError(
        "connector_call_failed",
        "Gmail answered with a page token too long to carry in a cursor; narrow the query to fit one page.",
        { retryable: false },
      );
    }
    return { hasMore: true, nextCursor: cursor };
  };
  const compose = (args: JsonRecord, ctx: ConnectorContext, kept: Kept) =>
    Effect.gen(function* () {
      const reply = args["replyToMessageId"] ? yield* replyThreading(client, String(args["replyToMessageId"])) : kept;
      // What the caller states wins; then what the draft already had; then
      // what a reply defaults to. A new draft has nothing kept.
      const to = addressList(args["to"]);
      const raw = buildRawMessage({
        from: kept.from ?? [],
        to: (to?.length ? to : undefined) ?? (kept.to?.length ? kept.to : reply.recipients?.()) ?? [],
        cc: addressList(args["cc"]) ?? kept.cc ?? [],
        bcc: addressList(args["bcc"]) ?? kept.bcc ?? [],
        replyTo: kept.replyTo ?? [],
        subject: args["subject"] ?? kept.subject ?? reply.subject,
        body: String(args["body"] ?? ""),
        htmlBody: typeof args["htmlBody"] === "string" ? args["htmlBody"] : undefined,
        inReplyTo: reply.inReplyTo,
        references: reply.references,
      });
      refuseWithheldComposition(raw);
      return { message: compact({ raw, threadId: reply.threadId }) };
    });
  return [
    {
      name: "search_threads",
      writeSteps: { list: "once", ...indexedSteps("row", MAX_PAGE_SIZE) },
      description:
        "Search Gmail threads with conversation ids, newest first, using Gmail query syntax; returns subject, senders and snippet. Read each thread with get_thread for message ids and bodies.",
      annotations: readOnly,
      run: (args, ctx) =>
        Effect.gen(function* () {
          const limit = args["limit"] ?? DEFAULT_PAGE_SIZE;
          const call = yield* Effect.promise(() =>
            callKey("search_threads", {
              query: args["query"] ?? null,
              includeSpamTrash: args["includeSpamTrash"] === true,
              limit,
            }),
          );
          const claims = openCursor(args["cursor"], "search_threads", call);
          const listing = asRecord(
            yield* client.json(
              {
                method: "GET",
                path: "/threads",
                template: "/threads",
                query: {
                  q: args["query"],
                  includeSpamTrash: args["includeSpamTrash"],
                  maxResults: limit,
                  pageToken: claims?.p,
                },
              },
              { step: "list" },
            ),
          );
          const rows = asArray(listing["threads"]).map(asRecord);
          const threads = yield* mapLimited(
            rows.map((row, index) => ({ row, index })),
            SUMMARY_CONCURRENCY,
            ({ row, index }) =>
              unlessGone(() =>
                Effect.gen(function* () {
                  return projectThreadSummary(
                    ctx,
                    yield* client.json(
                      {
                        method: "GET",
                        path: `/threads/${encodeURIComponent(String(row["id"]))}`,
                        template: "/threads/{id}",
                        query: {
                          format: "metadata",
                          metadataHeaders: ["Subject", "From", "Date"],
                        },
                      },
                      { step: `row${index}` },
                    ),
                    row["snippet"],
                  );
                }),
              ),
          );
          return compact({
            threads: threads.filter((thread) => thread !== undefined),
            page: gmailPage(ctx, listing, "search_threads", call),
          });
        }),
    },
    {
      name: "get_thread",
      writeSteps: {
        thread: "once",
        ...indexedSteps("body", MAX_THREAD_MESSAGES),
      },
      description:
        "Read a Gmail thread's messages and follow page.nextCursor until page.hasMore is false. Returns headers, capped plain-text bodies and attachment metadata; use get_attachment for attachment content.",
      annotations: readOnly,
      run: (args, ctx) =>
        Effect.gen(function* () {
          const thread = asRecord(
            yield* client.json(
              {
                method: "GET",
                path: `/threads/${encodeURIComponent(args["threadId"])}`,
                template: "/threads/{id}",
                query: { format: "full" },
              },
              { step: "thread" },
            ),
          );
          const max = bodyChars(args, DEFAULT_THREAD_BODY_CHARS);
          const call = yield* Effect.promise(() =>
            callKey("get_thread", {
              threadId: args["threadId"],
              maxBodyChars: max,
            }),
          );
          const claims = openCursor(args["cursor"], "get_thread", call);
          const all = asArray(thread["messages"]);
          const ids = all.map((message) => JSON.stringify(message));
          const start = yield* Effect.promise(() => resumeAt(ids, claims, "thread"));
          // The whole result is budgeted: the wrapper (with the longest cursor
          // this connection issues) first, then messages and their separators
          // until the next would not fit. A message alone is projected to fit
          // beside the wrapper, so a page holds at least one and paging ends.
          const threadId = idOf(thread["id"]) ?? args["threadId"];
          let bytes = jsonBytes({
            id: threadId,
            messageCount: all.length,
            messages: [],
            page: RESERVED_PAGE,
          });
          const room = RESULT_BUDGET_BYTES - bytes;
          const messages: JsonRecord[] = [];
          let next = start;
          while (next < all.length) {
            const projected = yield* projectMessage(client, ctx, all[next], max, room, undefined, `body${next}`);
            const size = jsonBytes(projected) + (messages.length > 0 ? 1 : 0);
            if (messages.length > 0 && bytes + size > RESULT_BUDGET_BYTES) break;
            messages.push(projected);
            bytes += size;
            next += 1;
          }
          const hasMore = next < all.length;
          return {
            id: threadId,
            messageCount: all.length,
            messages,
            page: {
              hasMore,
              nextCursor: hasMore ? yield* Effect.promise(() => cursorAfter(ctx, ids, next, "get_thread", call)) : null,
            },
          };
        }),
    },
    {
      name: "get_message",
      writeSteps: { message: "once", body: "once" },
      description:
        "Get one Gmail message with headers, its plain-text body (HTML converted only when no text part exists), and attachment metadata. Read attachments with get_attachment using partId.",
      annotations: readOnly,
      run: (args, ctx) =>
        Effect.gen(function* () {
          const message = yield* client.json(
            {
              method: "GET",
              path: `/messages/${encodeURIComponent(args["messageId"])}`,
              template: "/messages/{id}",
              query: { format: "full" },
            },
            { step: "message" },
          );
          return yield* projectMessage(client, ctx, message, bodyChars(args, DEFAULT_MESSAGE_BODY_CHARS));
        }),
    },
    {
      name: "get_attachment",
      writeSteps: { message: "once", attachment: "once" },
      description:
        "Read a carried Gmail attachment by partId. Text is decoded and bounded by maxChars, and small binaries return standard base64. Oversized data returns format: unavailable with a reason. maxBytes bounds the result but cannot raise the 1 MiB download and inline cap.",
      annotations: readOnly,
      run: (args, ctx) =>
        Effect.gen(function* () {
          return yield* readAttachment(client, ctx, args);
        }),
    },
    {
      name: "list_labels",
      description:
        "List all Gmail labels in one bounded reply with the ids messages carry; truncated reports omitted labels. Uses one mailbox read and no continuation. Search by name with label: in search_threads.",
      annotations: readOnly,
      run: (args, ctx) =>
        Effect.gen(function* () {
          const listing = asRecord(
            yield* client.json({
              method: "GET",
              path: "/labels",
              template: "/labels",
            }),
          );
          const all = asArray(listing["labels"]);
          // Gmail's labels endpoint is unpaged. Return that list once rather
          // than re-downloading it to serve artificial ten-row pages. The
          // ordinary result bound still applies, with explicit omissions.
          const labels: JsonRecord[] = [];
          // A label whose id is too long to use is left out and counted, never
          // returned with a cut id that would name nothing.
          let omitted = 0;
          let bytes = jsonBytes({
            labels: [],
            labelsOmitted: all.length,
            page: { hasMore: false },
          });
          let next = 0;
          while (next < all.length) {
            const label = asRecord(all[next]);
            const id = idOf(label["id"], LABEL_ID_BYTES);
            if (id === undefined) {
              omitted += 1;
              next += 1;
              continue;
            }
            const truncated: string[] = [];
            const row = compact({
              truncated,
              id,
              name: clipper(ctx, truncated)(text(label["name"]), FIELD_BYTES, "name"),
              type: label["type"] === "system" ? "system" : label["type"] === "user" ? "user" : undefined,
            });
            const size = jsonBytes(row) + (labels.length > 0 ? 1 : 0);
            if (bytes + size > RESULT_BUDGET_BYTES) {
              omitted += all.length - next;
              break;
            }
            labels.push(row);
            bytes += size;
            next += 1;
          }
          return compact({
            labels,
            labelsOmitted: omitted > 0 ? omitted : undefined,
            page: { hasMore: false },
          });
        }),
    },
    {
      name: "list_drafts",
      writeSteps: { list: "once", ...indexedSteps("row", MAX_PAGE_SIZE) },
      description:
        "List the user's Gmail drafts, newest first, with subject, recipients, and snippet. Use get_draft for a body.",
      annotations: readOnly,
      run: (args, ctx) =>
        Effect.gen(function* () {
          const limit = args["limit"] ?? DEFAULT_PAGE_SIZE;
          const call = yield* Effect.promise(() => callKey("list_drafts", { query: args["query"] ?? null, limit }));
          const claims = openCursor(args["cursor"], "list_drafts", call);
          const listing = asRecord(
            yield* client.json(
              {
                method: "GET",
                path: "/drafts",
                template: "/drafts",
                query: {
                  q: args["query"],
                  maxResults: limit,
                  pageToken: claims?.p,
                },
              },
              { step: "list" },
            ),
          );
          const rows = asArray(listing["drafts"]).map((row, index) => ({
            row: asRecord(row),
            index,
          }));
          const drafts = yield* mapLimited(rows, SUMMARY_CONCURRENCY, ({ row, index }) =>
            unlessGone(() =>
              Effect.gen(function* () {
                return projectDraftSummary(
                  ctx,
                  yield* client.json(
                    {
                      method: "GET",
                      path: `/drafts/${encodeURIComponent(String(row["id"]))}`,
                      template: "/drafts/{id}",
                      query: { format: "metadata" },
                    },
                    { step: `row${index}` },
                  ),
                );
              }),
            ),
          );
          return {
            drafts: drafts.filter((draft) => draft !== undefined),
            page: gmailPage(ctx, listing, "list_drafts", call),
          };
        }),
    },
    {
      name: "get_draft",
      writeSteps: { draft: "once", body: "once" },
      description: "Get one Gmail draft's headers and plain-text body by draft id. Reading it never sends it.",
      annotations: readOnly,
      run: (args, ctx) =>
        Effect.gen(function* () {
          const draft = asRecord(
            yield* client.json(
              {
                method: "GET",
                path: `/drafts/${encodeURIComponent(args["draftId"])}`,
                template: "/drafts/{id}",
                query: { format: "full" },
              },
              { step: "draft" },
            ),
          );
          // The draft was read by the id the caller passed, so that is its id
          // whatever Gmail echoed back.
          const draftId = idOf(draft["id"]) ?? args["draftId"];
          // A draft's message id changes on every update; the draft id does not.
          // The body is fitted against this finished shape, wrapper and all.
          return yield* projectMessage(
            client,
            ctx,
            draft["message"],
            bodyChars(args, DEFAULT_MESSAGE_BODY_CHARS),
            RESULT_BUDGET_BYTES,
            // Omissions name the public field: here the message's `id` is
            // returned as `messageId`.
            ({ id, omittedIds, ...message }) =>
              compact({
                draftId,
                messageId: id,
                ...message,
                omittedIds: Array.isArray(omittedIds)
                  ? omittedIds.map((name: string) => (name === "id" ? "messageId" : name))
                  : undefined,
              }),
          );
        }),
    },
    {
      name: "create_draft",
      writeSteps: { reply: "once", write: "once" },
      description:
        "Create a Gmail draft, optionally as a reply in an existing thread. It is saved, never sent: the user reviews and sends it in Gmail.",
      // Additive: a new draft changes nothing that existed. Not read-only, so
      // program calls require a writable endpoint; other writes use
      // call_destructive_tool. The host controls approval.
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (args, ctx) =>
        Effect.gen(function* () {
          const draft = yield* client.json({
            method: "POST",
            path: "/drafts",
            template: "/drafts",
            body: yield* compose(args, ctx, {
              threadId: undefined,
              inReplyTo: undefined,
              references: undefined,
            }),
          });
          return projectSavedDraft(draft);
        }),
    },
    {
      name: "update_draft",
      writeSteps: { existing: "once", reply: "once", write: "once" },
      description:
        "Replace a Gmail draft's body, keeping its sender, recipients, subject, Reply-To, and thread unless restated. Refuses a draft with attachments. Never sends it.",
      // Destructive: Gmail replaces the draft's whole message, so the body it
      // held — possibly typed by the user — is gone. Still a draft, never sent.
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (args, ctx) =>
        Effect.gen(function* () {
          const draftPath = `/drafts/${encodeURIComponent(args["draftId"])}`;
          // Read the whole draft before replacing it: Gmail's update takes a
          // whole message, so whatever the rebuilt one leaves out is deleted.
          // Kept unless restated: From, To, Cc, Bcc, Reply-To, Subject, the
          // thread, In-Reply-To, and References. Any other header is not.
          const existing = asRecord(
            yield* client.json(
              {
                method: "GET",
                path: draftPath,
                template: "/drafts/{id}",
                query: { format: "full" },
              },
              { effect: "read", step: "existing" },
            ),
          );
          const message = asRecord(existing["message"]);
          const payload = asRecord(message["payload"]);
          const lost = unrebuildable(payload);
          if (lost.length > 0) {
            throw new ConnectorCallError(
              "invalid_args",
              `This draft carries content update_draft cannot rebuild (${lost.slice(0, 5).join(", ")}${lost.length > 5 ? ", …" : ""}), and Gmail's update replaces the whole message, so it would be deleted. Nothing was changed. Edit this draft in Gmail, or write a new one with create_draft.`,
            );
          }
          const keep = (name: string, argument: string) =>
            args[argument] === undefined
              ? addressEntries(`The draft's ${name} (pass ${argument} explicitly)`, oneLine(header(payload, name)))
              : undefined;
          const references = threadingIds(header(payload, "References"), true);
          const inReplyTo = threadingIds(header(payload, "In-Reply-To"), true);
          const kept: Kept = {
            threadId: text(message["threadId"]),
            inReplyTo: inReplyTo.length > 0 ? inReplyTo.join("\r\n ") : undefined,
            references: references.length > 0 ? references.join("\r\n ") : undefined,
            subject: oneLine(header(payload, "Subject")),
            from: addressEntries("The draft's From", oneLine(header(payload, "From"))),
            replyTo: addressEntries("The draft's Reply-To", oneLine(header(payload, "Reply-To"))),
            ...defined({
              to: keep("To", "to"),
              cc: keep("Cc", "cc"),
              bcc: keep("Bcc", "bcc"),
            }),
          };
          const draft = yield* client.json({
            method: "PUT",
            path: draftPath,
            template: "/drafts/{id}",
            body: yield* compose(args, ctx, kept),
          });
          return projectSavedDraft(draft);
        }),
    },
    {
      name: "send_message",
      writeSteps: { reply: "once", write: "once" },
      description:
        "Send an email now, new or as a threaded reply (replyToMessageId sets threadId, In-Reply-To, References and Re: subject). In a reply, omission or an empty to list uses Reply-To or From even when cc or bcc is supplied. Irreversible: a sent message cannot be recalled.",
      // Destructive: the mail leaves the mailbox at once and cannot be unsent.
      annotations: { readOnlyHint: false, destructiveHint: true },
      check: (args, problems) =>
        requireOne(
          args,
          problems,
          ["to", "cc", "bcc", "replyToMessageId"],
          "at least one recipient in to, cc or bcc, or replyToMessageId",
        ),
      run: (args, ctx) =>
        Effect.gen(function* () {
          const { message } = yield* compose(args, ctx, {
            threadId: undefined,
            inReplyTo: undefined,
            references: undefined,
          });
          const sent = yield* client.json({
            method: "POST",
            path: "/messages/send",
            template: "/messages/send",
            body: message,
          });
          return projectSent(sent);
        }),
    },
    {
      name: "forward_message",
      writeSteps: { original: "once", raw: "once", write: "once" },
      description:
        "Forward a Gmail message now, in its thread, with the original attached as an .eml carrying all its attachments. In a reply, omission or an empty to list uses Reply-To or From even when cc or bcc is supplied. Irreversible: a sent message cannot be recalled.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (args) =>
        Effect.gen(function* () {
          const messageId = String(args["messageId"]);
          const original = yield* replyThreading(client, messageId, "Fwd", "original");
          const tooLarge = () =>
            new ConnectorCallError(
              "invalid_args",
              `This message is larger than the ${MAX_FORWARD_BYTES} bytes this connection forwards in one request. Nothing was sent; forward it in Gmail.`,
            );
          if (original.size !== undefined && original.size > MAX_FORWARD_BYTES) throw tooLarge();
          const fetched = asRecord(
            yield* client.json(
              {
                method: "GET",
                path: `/messages/${encodeURIComponent(messageId)}`,
                template: "/messages/{id}",
                query: { format: "raw" },
              },
              { effect: "read", step: "raw" },
            ),
          );
          const raw = fetched["raw"];
          if (typeof raw !== "string")
            throw new ConnectorCallError("connector_call_failed", "Gmail returned no raw message to forward.", {
              retryable: false,
            });
          // A forward must carry exactly what was received: a value the sent-secret
          // boundary replaced would leave the original altered, so nothing is sent.
          if (gmailRawProvenance(fetched)?.changed || raw.includes("[redacted]"))
            throw new ConnectorCallError(
              "invalid_args",
              "This message contains a value this connection withholds, so it cannot be forwarded unchanged. Nothing was sent; forward it in Gmail.",
            );
          let bytes: Uint8Array;
          try {
            bytes = decodeBase64url(raw, true);
          } catch {
            throw new ConnectorCallError("connector_call_failed", "Gmail returned an invalid raw message.", {
              retryable: false,
            });
          }
          if (bytes.length > MAX_FORWARD_BYTES) throw tooLarge();
          const note: Composition = {
            from: [],
            to: addressList(args["to"]) ?? [],
            cc: addressList(args["cc"]) ?? [],
            bcc: addressList(args["bcc"]) ?? [],
            replyTo: [],
            subject: args["subject"] ?? original.subject,
            body: String(args["body"] ?? ""),
            htmlBody: typeof args["htmlBody"] === "string" ? args["htmlBody"] : undefined,
            inReplyTo: original.inReplyTo,
            references: original.references,
          };
          refuseWithheldComposition(buildRawMessage(note));
          const forwarded = buildForwardMessage(
            note,
            withoutBlindCopies(bytes),
            emlName(oneLine(original.subject?.replace(/^fwd:\s*/i, ""))),
          );
          const sent = yield* client.json({
            method: "POST",
            path: "/messages/send",
            template: "/messages/send",
            body: compact({ raw: forwarded, threadId: original.threadId }),
          });
          return projectSent(sent);
        }),
    },
    {
      name: "send_draft",
      description:
        "Send a saved Gmail draft now by its stable draft id, exactly as saved; Gmail then removes the draft. In a reply, omission or an empty to list uses Reply-To or From even when cc or bcc is supplied. Irreversible: a sent message cannot be recalled.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (args) =>
        Effect.gen(function* () {
          return projectSent(
            yield* client.json({
              method: "POST",
              path: "/drafts/send",
              template: "/drafts/send",
              body: { id: args["draftId"] },
            }),
          );
        }),
    },
    {
      name: "delete_draft",
      description: "Delete a Gmail draft permanently; it skips the trash and cannot be recovered. Never sends it.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (args) =>
        Effect.gen(function* () {
          yield* client.json({
            method: "DELETE",
            path: `/drafts/${encodeURIComponent(args["draftId"])}`,
            template: "/drafts/{id}",
          });
          return { draftId: args["draftId"], deleted: true };
        }),
    },
    {
      name: "update_message_labels",
      description:
        "Add or remove label ids on one Gmail message: remove INBOX to archive, UNREAD to mark read; add STARRED to star. Never trashes or deletes.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      check: (args, problems) =>
        requireOne(args, problems, ["addLabelIds", "removeLabelIds"], "a label id in addLabelIds or removeLabelIds"),
      run: (args) =>
        Effect.gen(function* () {
          return projectRelabeled(
            yield* client.json({
              method: "POST",
              path: `/messages/${encodeURIComponent(args["messageId"])}/modify`,
              template: "/messages/{id}/modify",
              body: compact({
                addLabelIds: args["addLabelIds"],
                removeLabelIds: args["removeLabelIds"],
              }),
            }),
          );
        }),
    },
    {
      name: "update_thread_labels",
      description:
        "Add or remove label ids on every message in a Gmail thread: remove INBOX to archive, UNREAD to mark read; add STARRED to star. Never trashes or deletes.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      check: (args, problems) =>
        requireOne(args, problems, ["addLabelIds", "removeLabelIds"], "a label id in addLabelIds or removeLabelIds"),
      run: (args) =>
        Effect.gen(function* () {
          return projectThreadLabels(
            yield* client.json({
              method: "POST",
              path: `/threads/${encodeURIComponent(args["threadId"])}/modify`,
              template: "/threads/{id}/modify",
              body: compact({
                addLabelIds: args["addLabelIds"],
                removeLabelIds: args["removeLabelIds"],
              }),
            }),
            args["threadId"],
          );
        }),
    },
    {
      name: "batch_update_message_labels",
      description:
        "Add or remove the same label ids on up to 1,000 Gmail messages at once. Gmail returns no per-message result, only success; read messages back to confirm.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      check: (args, problems) =>
        requireOne(args, problems, ["addLabelIds", "removeLabelIds"], "a label id in addLabelIds or removeLabelIds"),
      run: (args) =>
        Effect.gen(function* () {
          const messageIds = unique(args["messageIds"]);
          yield* client.json({
            method: "POST",
            path: "/messages/batchModify",
            template: "/messages/batchModify",
            body: compact({
              ids: messageIds,
              addLabelIds: args["addLabelIds"],
              removeLabelIds: args["removeLabelIds"],
            }),
          });
          return { updated: messageIds.length };
        }),
    },
    {
      name: "trash_message",
      description:
        "Move a Gmail message to the trash, where Gmail deletes it for good after 30 days; restore_message undoes it. Never deletes permanently itself.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (args) =>
        Effect.gen(function* () {
          return projectRelabeled(
            yield* client.json({
              method: "POST",
              path: `/messages/${encodeURIComponent(args["messageId"])}/trash`,
              template: "/messages/{id}/trash",
            }),
          );
        }),
    },
    {
      name: "restore_message",
      description:
        "Restore (untrash) a trashed Gmail message with its labels. Cannot recover a message already deleted permanently.",
      // Additive: brings back exactly what was there, losing nothing.
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (args) =>
        Effect.gen(function* () {
          return projectRelabeled(
            yield* client.json({
              method: "POST",
              path: `/messages/${encodeURIComponent(args["messageId"])}/untrash`,
              template: "/messages/{id}/untrash",
            }),
          );
        }),
    },
    {
      name: "trash_thread",
      description:
        "Move every message in a Gmail thread to the trash, where Gmail deletes them for good after 30 days; restore_thread undoes it. Never deletes permanently itself.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (args) =>
        Effect.gen(function* () {
          return projectThreadLabels(
            yield* client.json({
              method: "POST",
              path: `/threads/${encodeURIComponent(args["threadId"])}/trash`,
              template: "/threads/{id}/trash",
            }),
            args["threadId"],
          );
        }),
    },
    {
      name: "restore_thread",
      description:
        "Restore (untrash) every message in a trashed Gmail thread. Cannot recover messages already deleted permanently.",
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (args) =>
        Effect.gen(function* () {
          return projectThreadLabels(
            yield* client.json({
              method: "POST",
              path: `/threads/${encodeURIComponent(args["threadId"])}/untrash`,
              template: "/threads/{id}/untrash",
            }),
            args["threadId"],
          );
        }),
    },
    {
      name: "delete_message",
      description:
        "Permanently delete a Gmail message, skipping the trash. Irreversible and unrecoverable; trash_message keeps it recoverable for 30 days.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (args) =>
        Effect.gen(function* () {
          yield* client.json({
            method: "DELETE",
            path: `/messages/${encodeURIComponent(args["messageId"])}`,
            template: "/messages/{id}",
          });
          return { messageId: args["messageId"], deleted: true };
        }),
    },
    {
      name: "delete_thread",
      description:
        "Permanently delete every message in a Gmail thread, skipping the trash. Irreversible and unrecoverable; trash_thread keeps it recoverable for 30 days.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (args) =>
        Effect.gen(function* () {
          yield* client.json({
            method: "DELETE",
            path: `/threads/${encodeURIComponent(args["threadId"])}`,
            template: "/threads/{id}",
          });
          return { threadId: args["threadId"], deleted: true };
        }),
    },
    {
      name: "batch_delete_messages",
      description:
        "Permanently delete up to 1,000 Gmail messages, skipping the trash. Irreversible and unrecoverable; trash_message keeps a message recoverable instead. The deleted count is the number of distinct IDs submitted on a successful request. Gmail does not confirm that each message existed or was newly removed.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (args) =>
        Effect.gen(function* () {
          const messageIds = unique(args["messageIds"]);
          yield* client.json({
            method: "POST",
            path: "/messages/batchDelete",
            template: "/messages/batchDelete",
            body: { ids: messageIds },
          });
          return { deleted: messageIds.length };
        }),
    },
    {
      name: "create_label",
      description:
        "Create a Gmail user label; a slash in its name nests it. Applies it to nothing: use update_message_labels or update_thread_labels.",
      // Additive: a new label changes no message.
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (args, ctx) =>
        Effect.gen(function* () {
          return projectLabel(
            ctx,
            yield* client.json({
              method: "POST",
              path: "/labels",
              template: "/labels",
              body: compact({
                name: args["name"],
                messageListVisibility: args["messageListVisibility"],
                labelListVisibility: args["labelListVisibility"],
                color: args["color"],
              }),
            }),
          );
        }),
    },
    {
      name: "update_label",
      description:
        "Rename or restyle a Gmail user label; every message keeps it. System labels such as INBOX cannot change.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      check: (args, problems) =>
        requireOne(
          args,
          problems,
          ["name", "messageListVisibility", "labelListVisibility", "color"],
          "name, a visibility or color to change",
        ),
      run: (args, ctx) =>
        Effect.gen(function* () {
          return projectLabel(
            ctx,
            yield* client.json({
              method: "PATCH",
              path: `/labels/${encodeURIComponent(args["labelId"])}`,
              template: "/labels/{id}",
              body: compact({
                name: args["name"],
                messageListVisibility: args["messageListVisibility"],
                labelListVisibility: args["labelListVisibility"],
                color: args["color"],
              }),
            }),
          );
        }),
    },
    {
      name: "delete_label",
      description: "Delete a Gmail user label and remove it from every message; the messages stay. Irreversible.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (args) =>
        Effect.gen(function* () {
          yield* client.json({
            method: "DELETE",
            path: `/labels/${encodeURIComponent(args["labelId"])}`,
            template: "/labels/{id}",
          });
          return { labelId: args["labelId"], deleted: true };
        }),
    },
    {
      name: "list_filters",
      description:
        "List the mailbox's Gmail filters with their match criteria and actions in one bounded reply; truncated reports any omitted.",
      annotations: readOnly,
      run: () =>
        Effect.gen(function* () {
          const listing = asRecord(
            yield* client.json({
              method: "GET",
              path: "/settings/filters",
              template: "/settings/filters",
            }),
          );
          const all = asArray(listing["filter"]);
          const filters: JsonRecord[] = [];
          let bytes = jsonBytes({
            filters: [],
            filtersOmitted: all.length,
            page: { hasMore: false },
          });
          let next = 0;
          while (next < all.length) {
            const row = projectFilter(all[next]);
            const size = jsonBytes(row) + (filters.length > 0 ? 1 : 0);
            if (bytes + size > RESULT_BUDGET_BYTES) break;
            filters.push(row);
            bytes += size;
            next += 1;
          }
          return compact({
            filters,
            filtersOmitted: next < all.length ? all.length - next : undefined,
            page: { hasMore: false },
          });
        }),
    },
    {
      name: "create_filter",
      description:
        "Create a Gmail filter that labels, archives, marks read, forwards or trashes future matching messages. Never changes messages already received.",
      // Destructive: it acts on every future match, including forwarding it out.
      annotations: { readOnlyHint: false, destructiveHint: true },
      check: (args, problems) => {
        if (!Object.values(asRecord(args["criteria"])).some((value) => value !== undefined))
          problems.add("/criteria", "at least one criterion");
        requireOne(
          asRecord(args["action"]),
          problems,
          ["addLabelIds", "removeLabelIds", "forward"],
          "at least one action in action",
        );
      },
      run: (args) =>
        Effect.gen(function* () {
          return projectFilter(
            yield* client.json({
              method: "POST",
              path: "/settings/filters",
              template: "/settings/filters",
              body: { criteria: args["criteria"], action: args["action"] },
            }),
          );
        }),
    },
    {
      name: "delete_filter",
      description: "Delete a Gmail filter permanently; messages it already changed stay changed.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (args) =>
        Effect.gen(function* () {
          yield* client.json({
            method: "DELETE",
            path: `/settings/filters/${encodeURIComponent(args["filterId"])}`,
            template: "/settings/filters/{id}",
          });
          return { filterId: args["filterId"], deleted: true };
        }),
    },
    {
      name: "get_vacation",
      description:
        "Read the Gmail vacation auto-reply: whether it is on, its subject and message, who it answers, and its ISO 8601 start and end times.",
      annotations: readOnly,
      run: () =>
        Effect.gen(function* () {
          return projectVacation(
            yield* client.json({
              method: "GET",
              path: "/settings/vacation",
              template: "/settings/vacation",
            }),
          );
        }),
    },
    {
      name: "update_vacation",
      writeSteps: { existing: "once", write: "once" },
      description:
        "Change the Gmail vacation auto-reply, keeping every setting not stated. While on, Gmail answers incoming messages automatically on the person's behalf.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      check: (args, problems) =>
        requireOne(args, problems, [...VACATION_FIELDS, "startTime", "endTime"], "at least one setting to change"),
      run: (args) =>
        Effect.gen(function* () {
          // Gmail's update replaces every setting, so unstated ones are read first and kept.
          const existing = asRecord(
            yield* client.json(
              {
                method: "GET",
                path: "/settings/vacation",
                template: "/settings/vacation",
              },
              { effect: "read", step: "existing" },
            ),
          );
          const merged = compact({
            ...Object.fromEntries(
              VACATION_FIELDS.map((name) => [name, args[name] !== undefined ? args[name] : existing[name]]),
            ),
            startTime: args["startTime"] !== undefined ? millisFromIso(args["startTime"]) : existing["startTime"],
            endTime: args["endTime"] !== undefined ? millisFromIso(args["endTime"]) : existing["endTime"],
          });
          return projectVacation(
            yield* client.json({
              method: "PUT",
              path: "/settings/vacation",
              template: "/settings/vacation",
              body: merged,
            }),
          );
        }),
    },
  ];
}

/** Internal size provenance becomes one top-level standard report, before fields narrow it. */
function standardResult(value: unknown, tool: GmailToolName): JsonRecord {
  const cuts = new Set<string>();
  const visit = (value: unknown, path: string): unknown => {
    if (Array.isArray(value)) return value.map((item) => visit(item, `${path}[]`));
    if (value === null || typeof value !== "object") return value;
    const out: JsonRecord = {};
    for (const [key, child] of Object.entries(value)) {
      const target = (name: string) => (path ? `${path}.${name}` : name);
      if (key === "truncated") {
        for (const field of asArray(child)) cuts.add(target(String(field)));
      } else if (key === "bodyTruncated" || key === "contentTruncated") {
        if (child === true) cuts.add(target(key === "bodyTruncated" ? "body" : "content"));
      } else if (key === "omittedIds") {
        for (const name of asArray(child)) cuts.add(target(String(name)));
      } else if (["labelIdsOmitted", "attachmentsOmitted", "labelsOmitted", "filtersOmitted"].includes(key)) {
        if (Number(child) > 0)
          cuts.add(
            target(
              (key === "labelsOmitted" && tool === "list_labels") || key === "filtersOmitted"
                ? "items[]"
                : key.replace("Omitted", "") + "[]",
            ),
          );
      } else if (key === "nextCursor" && child === null) {
        // A terminal page has no cursor.
      } else out[key] = visit(child, target(key));
    }
    return out;
  };
  const raw = asRecord(value);
  const key =
    tool === "search_threads"
      ? "threads"
      : tool === "list_drafts"
        ? "drafts"
        : tool === "list_labels"
          ? "labels"
          : tool === "list_filters"
            ? "filters"
            : undefined;
  const shaped = key ? { ...raw, items: raw[key] } : raw;
  if (key) delete shaped[key];
  const result = asRecord(visit(shaped, ""));
  if (cuts.size) result["truncated"] = [...cuts];
  return result;
}

/** Gmail's curated reads and writes, each a kit read or write over the indexed client. */
export function gmailTools({ connection }: { connection: Connection }): ApiTool[] {
  return declarations(googleClient(connection, index)).map((declaration) => {
    const name = declaration.name;
    const isList = ["search_threads", "list_labels", "list_drafts", "list_filters"].includes(name);
    const spec = {
      name,
      description: declaration.description,
      input: inputs[name],
      output: outputs[name],
      ...(declaration.writeSteps ? { writeSteps: declaration.writeSteps } : {}),
      ...(declaration.check ? { check: declaration.check } : {}),
      run: (supplied: JsonRecord) =>
        Effect.gen(function* () {
          const active = yield* Effect.serviceOption(Operation);
          if (Option.isNone(active) || !active.value)
            return yield* Effect.die(new Error("Gmail needs its call context."));
          const ctx = active.value;
          const { fields, ...args } = supplied;
          const contract = fieldContracts[name as keyof typeof fieldContracts];
          const problem = contract?.problem(fields as readonly string[] | undefined);
          if (problem) return yield* Effect.fail(new Refusal({ error: problem }));
          if (args["cursor"] !== undefined) args["cursor"] = yield* boundCursor.decode(name, args, args["cursor"]);
          let result = standardResult(yield* declaration.run(args, ctx), name);
          if (result["page"]?.nextCursor)
            result["page"].nextCursor = yield* boundCursor.encode(name, args, result["page"].nextCursor, (json) =>
              encodeForAgent(ctx, json, { url: true, claims: true }),
            );
          if (isList) result["items"] = selectFields(result["items"], fields);
          else {
            const { truncated, page } = result;
            result = asRecord(selectFields(result, fields));
            if (page !== undefined) result["page"] = page;
            // Size provenance describes the full projection even when fields omit the cut value.
            if (truncated !== undefined) result["truncated"] = truncated;
          }
          return deliverable(
            name,
            result,
            name === "get_attachment" && typeof args["maxBytes"] === "number" ? args["maxBytes"] : RESULT_BUDGET_BYTES,
          ) as JsonRecord;
        }).pipe(
          Effect.catchDefect((defect) =>
            defect instanceof ConnectorCallError ? Effect.fail(new Refusal({ error: defect })) : Effect.die(defect),
          ),
        ),
    };
    return declaration.annotations.readOnlyHint === true
      ? read(connection, spec)
      : write(connection, {
          ...spec,
          destructive: declaration.annotations.destructiveHint !== false,
        });
  });
}
