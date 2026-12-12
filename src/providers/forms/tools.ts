import { asRecord, asArray, compact, text } from "../_shared/json.js";
import { Effect, Option, Schema } from "effect";
import type { ApiTool } from "../../connectors/api-connector.js";
import { ConnectorCallError } from "../../errors.js";
import type { Connection } from "../../http/vendor.js";
import type { ConnectorContext } from "../../types.js";
import { clampText, jsonBytes, RESULT_BUDGET_BYTES } from "../_shared/google/result-size.js";
import { googleClient, googleFailureMessage, googleOutcomeOf } from "../_shared/google/kit.js";
import { encodeForAgent, redactSentSecrets } from "../../sent-secrets.js";
import { Integer, isMaxChars, isMinChars } from "../../http/json-schema.js";
import { boundCursor, StandardPage } from "../../http/paging.js";
import { read, write } from "../../http/tools.js";
import { fieldsContract, selectFields } from "../../http/fields.js";
import { Refusal } from "../../http/errors.js";
import { Operation } from "../../runtime/call.js";
import { formsIndex, FORMS_REQUEST_KINDS } from "./lib/hatch.js";
import { googleBatchGuard } from "../_shared/google/hatch.js";

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 25;
const LIST_ANSWER_CHARS = 2_000;
const DESCRIPTION_CHARS = 2_000;
const DESCRIPTION_BYTES = 8 * 1024;
const MAX_OPTIONS = 100;
const MAX_LABEL_CHARS = 300;
const MAX_LABEL_BYTES = 1024;
const MAX_ANSWER_CHARS = 50_000;
const MAX_QUESTION_IDS = 100;
const MAX_REQUESTS = 100;
const PAGE_RESERVE_BYTES = 4 * 1024;

type JsonRecord = Record<string, any>;

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function capped(ctx: ConnectorContext, whole: string | undefined, max: number, remedy: string): string | undefined {
  if (whole === undefined || whole.length <= max) return whole;
  const value = redactSentSecrets(ctx, whole);
  if (value.length <= max) return value;
  let cut = value.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}\n[… ${value.length - cut.length} more characters truncated; ${remedy}]`;
}

function bounded(ctx: ConnectorContext, value: string | undefined, chars: number, bytes: number): string | undefined {
  const cut = capped(ctx, value, chars, "use forms_api_read to read it");
  if (cut === undefined || jsonBytes(cut) <= bytes) return cut;
  return clampText(
    ctx,
    value!,
    bytes,
    (dropped) => `\n[… ${dropped} more characters truncated; use forms_api_read to read it]`,
  );
}

function editUrl(formId: string): string {
  return `https://docs.google.com/forms/d/${encodeURIComponent(formId)}/edit`;
}

const encoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function digestOf(bound: readonly unknown[]): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(bound))));
  return base64Url(hash.subarray(0, 16));
}

function encodeCursor(
  ctx: ConnectorContext,
  tool: string,
  args: Readonly<Record<string, unknown>>,
  cursor: JsonRecord,
) {
  return boundCursor.encode(tool, args, JSON.stringify(cursor), (json) =>
    encodeForAgent(ctx, json, { url: true, claims: true }),
  );
}

async function claimOf(ctx: ConnectorContext, value: string): Promise<string> {
  return redactSentSecrets(ctx, value) === value ? value : `#${await digestOf(["claim", value])}`;
}

function decodeCursor(
  value: string,
  digest: string,
  keys: readonly string[],
  valid: (cursor: JsonRecord) => boolean,
  again: string,
): JsonRecord {
  let cursor: JsonRecord;
  try {
    cursor = asRecord(JSON.parse(value));
  } catch {
    cursor = {};
  }
  const shaped = Object.keys(cursor).length === keys.length && keys.every((key) => key in cursor);
  if (!shaped || cursor["d"] !== digest || !valid(cursor)) {
    throw new ConnectorCallError(
      "invalid_args",
      `cursor is not one this tool returned for these arguments. Pass page.nextCursor back unchanged, ${again}.`,
    );
  }
  return cursor;
}

function isIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

type QuestionType =
  | "short_text"
  | "paragraph"
  | "radio"
  | "checkbox"
  | "drop_down"
  | "scale"
  | "date"
  | "time"
  | "rating"
  | "file_upload"
  | "grid_row"
  | "unknown";

const CHOICE_TYPES: Readonly<Record<string, QuestionType>> = {
  RADIO: "radio",
  CHECKBOX: "checkbox",
  DROP_DOWN: "drop_down",
};

function choiceOptions(ctx: ConnectorContext, choice: JsonRecord): JsonRecord {
  const all = asArray(choice["options"]).map(asRecord);
  const hasOther = all.some((option) => option["isOther"] === true);
  const values = all
    .filter((option) => option["isOther"] !== true)
    .map((option) => bounded(ctx, String(option["value"] ?? ""), MAX_LABEL_CHARS, MAX_LABEL_BYTES) ?? "");
  return compact({
    options: values.slice(0, MAX_OPTIONS),
    moreOptions: values.length > MAX_OPTIONS ? values.length - MAX_OPTIONS : undefined,
    hasOther: hasOther || undefined,
  });
}

function projectQuestion(ctx: ConnectorContext, value: unknown, rowTitle?: string): JsonRecord {
  const question = asRecord(value);
  const grading = asRecord(question["grading"]);
  const base = {
    questionId: text(question["questionId"]),
    rowTitle,
    required: question["required"] === true,
    points: integer(grading["pointValue"]),
  };
  if (question["choiceQuestion"]) {
    const choice = asRecord(question["choiceQuestion"]);
    return compact({ ...base, type: CHOICE_TYPES[String(choice["type"])] ?? "unknown", ...choiceOptions(ctx, choice) });
  }
  if (question["textQuestion"]) {
    return compact({
      ...base,
      type: asRecord(question["textQuestion"])["paragraph"] === true ? "paragraph" : "short_text",
    });
  }
  if (question["scaleQuestion"]) {
    const scale = asRecord(question["scaleQuestion"]);
    return compact({
      ...base,
      type: "scale",
      scale: compact({
        low: integer(scale["low"]),
        high: integer(scale["high"]),
        lowLabel: text(scale["lowLabel"]),
        highLabel: text(scale["highLabel"]),
      }),
    });
  }
  if (question["dateQuestion"]) {
    const date = asRecord(question["dateQuestion"]);
    return compact({
      ...base,
      type: "date",
      includesYear: date["includeYear"] === true,
      includesTime: date["includeTime"] === true,
    });
  }
  if (question["timeQuestion"]) {
    return compact({ ...base, type: "time", duration: asRecord(question["timeQuestion"])["duration"] === true });
  }
  if (question["ratingQuestion"]) {
    const rating = asRecord(question["ratingQuestion"]);
    return compact({ ...base, type: "rating", scale: compact({ low: 1, high: integer(rating["ratingScaleLevel"]) }) });
  }
  if (question["fileUploadQuestion"]) return compact({ ...base, type: "file_upload" });
  if (question["rowQuestion"]) return compact({ ...base, type: "grid_row" });
  return compact({ ...base, type: "unknown" });
}

type ItemKind = "question" | "question_group" | "page_break" | "text" | "image" | "video" | "unknown";

function projectItem(ctx: ConnectorContext, value: unknown): JsonRecord {
  const item = asRecord(value);
  const base = {
    itemId: text(item["itemId"]),
    title: bounded(ctx, text(item["title"]), DESCRIPTION_CHARS, DESCRIPTION_BYTES),
    description: bounded(ctx, text(item["description"]), DESCRIPTION_CHARS, DESCRIPTION_BYTES),
  };
  if (item["questionItem"]) {
    return compact({
      ...base,
      kind: "question" satisfies ItemKind,
      questions: [projectQuestion(ctx, asRecord(item["questionItem"])["question"])],
    });
  }
  if (item["questionGroupItem"]) {
    const group = asRecord(item["questionGroupItem"]);
    const grid = asRecord(group["grid"]);
    const columns = asRecord(grid["columns"]);
    return compact({
      ...base,
      kind: "question_group" satisfies ItemKind,
      gridType: group["grid"] ? (CHOICE_TYPES[String(columns["type"])] ?? "unknown") : undefined,
      ...(group["grid"] ? choiceOptions(ctx, columns) : {}),
      questions: asArray(group["questions"]).map((question) =>
        projectQuestion(
          ctx,
          question,
          bounded(ctx, text(asRecord(asRecord(question)["rowQuestion"])["title"]), MAX_LABEL_CHARS, MAX_LABEL_BYTES),
        ),
      ),
    });
  }
  const kind: ItemKind = item["pageBreakItem"]
    ? "page_break"
    : item["textItem"]
      ? "text"
      : item["imageItem"]
        ? "image"
        : item["videoItem"]
          ? "video"
          : "unknown";
  return compact({ ...base, kind });
}

function projectForm(ctx: ConnectorContext, value: unknown): JsonRecord {
  const form = asRecord(value);
  const info = asRecord(form["info"]);
  const settings = asRecord(form["settings"]);
  const publish = asRecord(asRecord(form["publishSettings"])["publishState"]);
  const formId = text(form["formId"]);
  const items = asArray(form["items"]).map((item) => projectItem(ctx, item));
  return compact({
    formId,
    title: bounded(ctx, text(info["title"]), DESCRIPTION_CHARS, DESCRIPTION_BYTES),
    documentTitle: bounded(ctx, text(info["documentTitle"]), DESCRIPTION_CHARS, DESCRIPTION_BYTES),
    description: bounded(ctx, text(info["description"]), DESCRIPTION_CHARS, DESCRIPTION_BYTES),
    revisionId: text(form["revisionId"]),
    responderUri: text(form["responderUri"]),
    editUrl: formId ? editUrl(formId) : undefined,
    linkedSheetId: text(form["linkedSheetId"]),
    isQuiz: asRecord(settings["quizSettings"])["isQuiz"] === true,
    emailCollection: text(settings["emailCollectionType"]),
    published: form["publishSettings"] ? publish["isPublished"] === true : undefined,
    acceptingResponses: form["publishSettings"] ? publish["isAcceptingResponses"] === true : undefined,
    itemCount: items.length,
    questionCount: items.reduce((count, item) => count + asArray(item["questions"]).length, 0),
    items,
  });
}

function fitItem(item: JsonRecord, budget: number): JsonRecord {
  if (jsonBytes(item) <= budget) return item;
  const questions = asArray(item["questions"]);
  const kept: unknown[] = [];
  let used = jsonBytes({ ...item, questions: [], moreQuestions: questions.length });
  for (const question of questions) {
    const size = jsonBytes(question) + 1;
    if (used + size > budget) break;
    kept.push(question);
    used += size;
  }
  return { ...item, questions: kept, moreQuestions: questions.length - kept.length };
}

function continuedItem(item: JsonRecord, from: number): JsonRecord {
  if (from === 0) return item;
  return compact({
    itemId: item["itemId"],
    kind: item["kind"],
    title: item["title"],
    questionsFrom: from,
    questions: asArray(item["questions"]).slice(from),
  });
}

interface QuestionLabel {
  title: string | undefined;
  order: number;
}

function questionLabels(ctx: ConnectorContext, form: unknown): Map<string, QuestionLabel> {
  const labels = new Map<string, QuestionLabel>();
  for (const value of asArray(asRecord(form)["items"])) {
    const item = projectItem(ctx, value);
    for (const question of asArray(item["questions"]).map(asRecord)) {
      const id = text(question["questionId"]);
      if (!id) continue;
      const title = question["rowTitle"] ? `${item["title"] ?? ""} [${question["rowTitle"]}]`.trim() : item["title"];
      labels.set(id, { title, order: labels.size });
    }
  }
  return labels;
}

function projectFeedback(
  ctx: ConnectorContext,
  value: unknown,
  maxChars: number | undefined,
  remedy: string,
): JsonRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  const feedback = asRecord(value);
  const links = asArray(feedback["material"]).map((entry) => {
    const material = asRecord(entry);
    const link = asRecord(material["link"]);
    const video = asRecord(material["video"]);
    return compact({
      uri: text(link["uri"]) ?? text(video["youtubeUri"]),
      displayText: text(link["displayText"]) ?? text(video["displayText"]),
      video: material["video"] ? true : undefined,
    });
  });
  const said = text(feedback["text"]);
  return compact({
    text: maxChars === undefined ? said : capped(ctx, said, maxChars, remedy),
    links: links.length > 0 ? links : undefined,
  });
}

function projectResponse(
  ctx: ConnectorContext,
  value: unknown,
  labels: Map<string, QuestionLabel>,
  maxChars: number | undefined,
  remedy: string,
): JsonRecord {
  const response = asRecord(value);
  const answers = Object.entries(asRecord(response["answers"])).map(([key, raw]) => {
    const answer = asRecord(raw);
    const questionId = text(answer["questionId"]) ?? key;
    const grade = asRecord(answer["grade"]);
    const values = asArray(asRecord(answer["textAnswers"])["answers"]).map((entry) => {
      const value = String(asRecord(entry)["value"] ?? "");
      return maxChars === undefined ? value : capped(ctx, value, maxChars, remedy)!;
    });
    const files = asArray(asRecord(answer["fileUploadAnswers"])["answers"]).map((entry) => {
      const file = asRecord(entry);
      return compact({
        fileId: text(file["fileId"]),
        fileName: text(file["fileName"]),
        mimeType: text(file["mimeType"]),
      });
    });
    return compact({
      questionId,
      title: labels.get(questionId)?.title,
      values: files.length > 0 && values.length === 0 ? undefined : values,
      files: files.length > 0 ? files : undefined,
      score: typeof grade["score"] === "number" ? grade["score"] : undefined,
      correct: typeof grade["correct"] === "boolean" ? grade["correct"] : undefined,
      feedback: projectFeedback(ctx, grade["feedback"], maxChars, remedy),
    });
  });
  const rank = (id: string) => labels.get(id)?.order ?? Number.MAX_SAFE_INTEGER;
  answers.sort((a, b) => rank(a.questionId) - rank(b.questionId));
  return compact({
    responseId: text(response["responseId"]),
    createTime: text(response["createTime"]),
    lastSubmittedTime: text(response["lastSubmittedTime"]),
    respondentEmail: text(response["respondentEmail"]),
    totalScore: typeof response["totalScore"] === "number" ? response["totalScore"] : undefined,
    answers,
  });
}

function fitResponse(
  ctx: ConnectorContext,
  value: unknown,
  labels: Map<string, QuestionLabel>,
  caps: readonly (number | undefined)[],
  remedy: string,
  budget: number,
): JsonRecord {
  let projected: JsonRecord = {};
  for (const cap of caps) {
    projected = projectResponse(ctx, value, labels, cap, remedy);
    if (jsonBytes(projected) <= budget) return projected;
  }
  const answers = asArray(projected["answers"]).map(asRecord);
  const kept: JsonRecord[] = [];
  let used = jsonBytes({
    ...projected,
    answers: [],
    omittedQuestionIds: answers.map((answer) => answer["questionId"]),
  });
  for (const answer of answers) {
    const size = jsonBytes(answer) + 1;
    if (used + size > budget) break;
    kept.push(answer);
    used += size;
  }
  return {
    ...projected,
    answers: kept,
    omittedQuestionIds: answers.slice(kept.length).map((answer) => answer["questionId"]),
  };
}

function projectReplies(value: unknown): JsonRecord[] {
  return asArray(value).map((entry) => {
    const created = asRecord(asRecord(entry)["createItem"]);
    return asRecord(entry)["createItem"]
      ? compact({
          createdItemId: text(created["itemId"]),
          createdQuestionIds: asArray(created["questionId"]).filter((id): id is string => typeof id === "string"),
        })
      : {};
  });
}

function projectBatch(formId: string, value: unknown): JsonRecord {
  const result = asRecord(value);
  const revisionId = text(asRecord(result["writeControl"])["requiredRevisionId"]);
  const replies = projectReplies(result["replies"]);
  const whole = compact({ formId, revisionId, replies });
  if (jsonBytes(whole) <= RESULT_BUDGET_BYTES) return whole;
  const note =
    "The batch applied. Its reply was too large to return whole; read the created items' question ids with get_form, following page.nextCursor to the last page.";
  const idsOnly = compact({
    formId,
    revisionId,
    replies: replies.map((reply) => compact({ createdItemId: reply["createdItemId"] })),
    truncated: ["replies[].createdQuestionIds"],
    note,
  });
  if (jsonBytes(idsOnly) <= RESULT_BUDGET_BYTES) return idsOnly;
  return compact({
    formId,
    revisionId: revisionId && jsonBytes(revisionId) <= 1024 ? revisionId : undefined,
    replies: [],
    replyCount: replies.length,
    createdItemCount: replies.filter((reply) => reply["createdItemId"] !== undefined).length,
    truncated: ["replies[]", ...(revisionId && jsonBytes(revisionId) > 1024 ? ["revisionId"] : [])],
    note: revisionId && jsonBytes(revisionId) <= 1024 ? note : `${note} Read its revisionId there too.`,
  });
}

const pattern = (source: string) =>
  Schema.makeFilter((value: string) => new RegExp(source).test(value), { toJsonSchema: () => ({ pattern: source }) });
const string = (description: string, max = 256) =>
  Schema.String.check(isMinChars(1), isMaxChars(max)).annotate({ description });
const id = (description: string) => string(description).check(pattern("^[A-Za-z0-9_-]+$"));
const formId = id("Form id from its /forms/d/<formId>/edit URL or Drive; not the /forms/d/e/ responder link.");
const revision = string("Current revisionId from a read or preceding edit; re-read and rebuild after conflict.").check(
  pattern("^\\S+$"),
);
const cursor = Schema.optionalKey(string("Opaque page.nextCursor from this same tool and arguments.", 16384));
const optional = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.Struct(Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, Schema.optionalKey(value)])));
const Truncated = Schema.Array(Schema.String);
const File = optional({ fileId: Schema.String, fileName: Schema.String, mimeType: Schema.String });
const Feedback = optional({
  text: Schema.String,
  links: Schema.Array(optional({ uri: Schema.String, displayText: Schema.String, video: Schema.Boolean })),
});
const Answer = optional({
  questionId: Schema.String,
  title: Schema.String,
  values: Schema.Array(Schema.String),
  files: Schema.Array(File),
  score: Schema.Number,
  correct: Schema.Boolean,
  feedback: Feedback,
});
const ResponseRecord = optional({
  responseId: Schema.String,
  createTime: Schema.String,
  lastSubmittedTime: Schema.String,
  respondentEmail: Schema.String,
  totalScore: Schema.Number,
  omittedQuestionIds: Schema.Array(Schema.String),
  answers: Schema.Array(Answer),
  truncated: Truncated,
});
const choice = { options: Schema.Array(Schema.String), hasOther: Schema.Boolean };
const Question = optional({
  questionId: Schema.String,
  type: Schema.String,
  rowTitle: Schema.String,
  required: Schema.Boolean,
  points: Integer,
  ...choice,
  scale: optional({ low: Integer, high: Integer, lowLabel: Schema.String, highLabel: Schema.String }),
  includesYear: Schema.Boolean,
  includesTime: Schema.Boolean,
  duration: Schema.Boolean,
});
const Item = optional({
  itemId: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  description: Schema.String,
  gridType: Schema.String,
  ...choice,
  questions: Schema.Array(Question),
  questionsFrom: Integer,
});
const FormRecord = optional({
  formId: Schema.String,
  title: Schema.String,
  documentTitle: Schema.String,
  description: Schema.String,
  revisionId: Schema.String,
  responderUri: Schema.String,
  editUrl: Schema.String,
  linkedSheetId: Schema.String,
  isQuiz: Schema.Boolean,
  emailCollection: Schema.String,
  published: Schema.Boolean,
  acceptingResponses: Schema.Boolean,
  itemCount: Integer,
  questionCount: Integer,
  page: StandardPage,
  items: Schema.Array(Item),
  truncated: Truncated,
});
const BatchRecord = optional({
  formId: Schema.String,
  revisionId: Schema.String,
  replies: Schema.Array(optional({ createdItemId: Schema.String, createdQuestionIds: Schema.Array(Schema.String) })),
  truncated: Truncated,
  note: Schema.String,
  replyCount: Integer,
  createdItemCount: Integer,
});
const FORM_FIELDS = fieldsContract("result", FormRecord, "Page and cut metadata are preserved.");
const RESPONSE_FIELDS = fieldsContract("result", ResponseRecord, "Cut and recovery metadata are preserved.");
const RESPONSE_ITEM_FIELDS = fieldsContract("item", ResponseRecord, "It only narrows safe data.");
const contextOf = Effect.gen(function* () {
  const operation = yield* Effect.serviceOption(Operation);
  if (Option.isNone(operation) || !operation.value) return yield* Effect.die(new Error("Missing Forms call context."));
  return operation.value;
});
const knownFailures = Effect.catchDefect((error: unknown) =>
  error instanceof ConnectorCallError ? Effect.fail(new Refusal({ error })) : Effect.die(error),
);

function standardResult(value: JsonRecord): JsonRecord {
  const truncated = new Set<string>(Array.isArray(value["truncated"]) ? value["truncated"] : []);
  const visit = (entry: unknown, path: string): unknown => {
    if (typeof entry === "string") {
      if (/\[… .*truncated;/.test(entry)) truncated.add(path);
      return entry;
    }
    if (Array.isArray(entry)) return entry.map((item) => visit(item, `${path}[]`));
    if (!entry || typeof entry !== "object") return entry;
    const out: JsonRecord = {};
    for (const [key, child] of Object.entries(entry)) {
      if (key === "truncated") continue;
      if (key === "moreOptions" || key === "moreQuestions") {
        if (child) truncated.add(`${path ? `${path}.` : ""}${key === "moreOptions" ? "options" : "questions"}[]`);
        continue;
      }
      if (key === "omittedQuestionIds" && Array.isArray(child) && child.length)
        truncated.add(`${path ? `${path}.` : ""}answers[]`);
      out[key] = visit(child, path ? `${path}.${key}` : key);
    }
    return out;
  };
  const result = visit(value, "") as JsonRecord;
  return { ...result, ...(truncated.size ? { truncated: [...truncated] } : {}) };
}

export function formsTools({ connection }: { connection: Connection }): ApiTool[] {
  const client = googleClient(connection, formsIndex);
  const formPath = (formId: string) => `/forms/${encodeURIComponent(formId)}`;
  const readForm = (formId: string, step?: string) =>
    client.json({ method: "GET", path: formPath(formId), template: "/forms/{formId}" }, step ? { step } : undefined);
  const pairedReads = { form: "once", answers: "once" } as const;
  const batch = (formId: string, requests: readonly unknown[], revisionId: string | undefined) =>
    Effect.gen(function* () {
      const body = compact({ requests, writeControl: revisionId ? { requiredRevisionId: revisionId } : undefined });
      const problem = googleBatchGuard(body, { kinds: FORMS_REQUEST_KINDS, revision: revisionId !== undefined });
      if (problem) return yield* Effect.fail(new Refusal({ error: new ConnectorCallError("invalid_args", problem) }));
      const reply = yield* client.json(
        { method: "POST", path: `${formPath(formId)}:batchUpdate`, template: "/forms/{formId}:batchUpdate", body },
        { revisionGuarded: revisionId !== undefined },
      );
      return projectBatch(formId, reply);
    });
  return [
    read(connection, {
      name: "get_form",
      description:
        "Get one Google Form: title, description, quiz and publish state, revisionId, and its items with question ids, types, and options, paged when large. Never lists forms.",
      input: Schema.Struct({
        formId,
        cursor,
        fields: Schema.optionalKey(FORM_FIELDS.input),
      }),
      output: FormRecord,
      run: (args) =>
        Effect.gen(function* () {
          const ctx = yield* contextOf;
          const problem = FORM_FIELDS.problem(args.fields);
          if (problem) return yield* Effect.fail(new Refusal({ error: problem }));
          const formId: string = args["formId"];
          const form = yield* readForm(formId);
          const { items, ...header } = projectForm(ctx, form);
          const all = asArray(items).map(asRecord);
          const revision = yield* Effect.promise(() => claimOf(ctx, text(asRecord(form)["revisionId"]) ?? ""));
          const digest = yield* Effect.promise(() => digestOf(["get_form", formId]));
          let start = 0;
          let from = 0;
          if (typeof args["cursor"] === "string") {
            const cursor = decodeCursor(
              yield* boundCursor.decode("get_form", { formId }, args["cursor"]),
              digest,
              ["d", "i", "q", "r"],
              (c) => isIndex(c["i"]) && isIndex(c["q"]) && typeof c["r"] === "string",
              "with the same formId",
            );
            const at = all[cursor["i"]];
            if (
              cursor["r"] !== revision ||
              cursor["i"] > all.length ||
              (cursor["q"] > 0 && (at === undefined || cursor["q"] >= asArray(at["questions"]).length))
            ) {
              throw new ConnectorCallError(
                "conflict",
                "The form changed after the page this cursor continues. Read get_form again from the start, without cursor.",
              );
            }
            start = cursor["i"];
            from = cursor["q"];
          }
          const piece = (index: number) => (index === start ? continuedItem(all[index]!, from) : all[index]!);
          const kept: JsonRecord[] = [];
          let used = jsonBytes({ ...header, items: [] }) + PAGE_RESERVE_BYTES;
          for (let index = start; index < all.length; index += 1) {
            let item = piece(index);
            let size = jsonBytes(item) + 1;
            if (used + size > RESULT_BUDGET_BYTES) {
              if (kept.length > 0) break;
              item = fitItem(item, RESULT_BUDGET_BYTES - used);
              size = jsonBytes(item) + 1;
            }
            kept.push(item);
            used += size;
            if (item["moreQuestions"]) break;
          }
          const build = () =>
            Effect.gen(function* () {
              const lastIndex = start + kept.length - 1;
              const last = kept[kept.length - 1];
              let next: JsonRecord | undefined;
              if (last?.["moreQuestions"]) {
                const before = lastIndex === start ? from : 0;
                next = { d: digest, i: lastIndex, q: before + asArray(last["questions"]).length, r: revision };
              } else if (lastIndex + 1 < all.length) {
                next = { d: digest, i: lastIndex + 1, q: 0, r: revision };
              }
              const nextCursor = next ? yield* encodeCursor(ctx, "get_form", { formId }, next) : undefined;
              return {
                ...header,
                page: { hasMore: nextCursor !== undefined, ...(nextCursor ? { nextCursor } : {}) },
                items: kept,
              };
            });
          let result = yield* build();
          while (jsonBytes(result) > RESULT_BUDGET_BYTES && kept.length > 1) {
            kept.pop();
            result = yield* build();
          }
          if (jsonBytes(result) > RESULT_BUDGET_BYTES && kept.length === 1) {
            const room = RESULT_BUDGET_BYTES - jsonBytes({ ...result, items: [] }) - 64;
            kept[0] = fitItem(piece(start), room);
            result = yield* build();
          }
          const first = kept[0];
          const stalled = first?.["moreQuestions"] !== undefined && asArray(first["questions"]).length === 0;
          if (jsonBytes(result) > RESULT_BUDGET_BYTES || stalled) {
            throw new ConnectorCallError(
              "connector_call_failed",
              `Item ${start} of this form cannot be projected inside one result (${RESULT_BUDGET_BYTES} bytes), even alone; open the form in Forms.`,
              { retryable: false },
            );
          }
          const safe = standardResult(result);
          return {
            ...(selectFields(safe, args.fields) as JsonRecord),
            page: result.page,
            ...(safe["truncated"] ? { truncated: safe["truncated"] } : {}),
          };
        }).pipe(knownFailures),
    }),
    write(connection, {
      name: "create_form",
      description:
        "Create an empty Google Form with a title in the user's Drive. Google sets only the title here: add questions and a description with batch_update_form. Google publishes the new form and enables responses by default. Set unpublished: true to keep it unpublished.",
      input: Schema.Struct({
        title: string("Title responders see.", 1000),
        documentTitle: Schema.optionalKey(string("Drive file name; defaults to title.", 1000)),
        unpublished: Schema.optionalKey(
          Schema.Boolean.annotate({
            description:
              "True creates an unpublished form that cannot accept responses. False or omission publishes the form and enables responses. Change publish settings later in Forms.",
          }),
        ),
      }),
      output: optional({
        formId: Schema.String,
        title: Schema.String,
        documentTitle: Schema.String,
        revisionId: Schema.String,
        responderUri: Schema.String,
        editUrl: Schema.String,
      }),
      destructive: false,
      run: (args) =>
        Effect.gen(function* () {
          const created = yield* client
            .json({
              method: "POST",
              path: "/forms",
              template: "/forms",
              query: { unpublished: args["unpublished"] === true ? true : undefined },
              body: { info: compact({ title: args["title"], documentTitle: args["documentTitle"] }) },
            })
            .pipe(
              Effect.catch((failure) => {
                const outcome = googleOutcomeOf(failure);
                return outcome?.dispatched === true && outcome.phase !== "refused" && outcome.phase !== "before-send"
                  ? googleFailureMessage(
                      connection,
                      failure,
                      (message) =>
                        `${message} create_form makes a new form on every call: look for "${args["documentTitle"] ?? args["title"]}" in the user's Drive, or ask them, before creating it again.`,
                    )
                  : Effect.fail(failure);
              }),
            );
          const form = asRecord(created);
          const formId = text(form["formId"]);
          const info = asRecord(form["info"]);
          return compact({
            formId,
            title: text(info["title"]),
            documentTitle: text(info["documentTitle"]),
            revisionId: text(form["revisionId"]),
            responderUri: text(form["responderUri"]),
            editUrl: formId ? editUrl(formId) : undefined,
          });
        }).pipe(knownFailures),
    }),
    read(connection, {
      name: "list_responses",
      description:
        "List submitted responses in pages, labeling answers with current question titles when available. Long responses can be truncated. Use get_response with questionIds to read selected answers.",
      input: Schema.Struct({
        fields: Schema.optionalKey(RESPONSE_ITEM_FIELDS.input),
        formId,
        submittedAfter: Schema.optionalKey(
          Schema.String.check(pattern("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,9})?Z$")).annotate({
            description: "Exclusive submitted-after UTC instant, e.g. 2026-10-01T00:00:00Z.",
          }),
        ),
        limit: Schema.optionalKey(
          Integer.check(Schema.isBetween({ minimum: 1, maximum: MAX_PAGE_SIZE })).annotate({
            description: "Maximum responses; default 25, at most 100.",
            default: 25,
          }),
        ),
        cursor,
      }),
      output: Schema.Struct({
        items: Schema.Array(ResponseRecord),
        page: StandardPage,
        truncated: Schema.optionalKey(Truncated),
      }),
      writeSteps: pairedReads,
      run: (args) =>
        Effect.gen(function* () {
          const ctx = yield* contextOf;
          const problem = RESPONSE_ITEM_FIELDS.problem(args.fields);
          if (problem) return yield* Effect.fail(new Refusal({ error: problem }));
          const formId: string = args["formId"];
          const limit: number = args["limit"] ?? DEFAULT_PAGE_SIZE;
          const digest = yield* Effect.promise(() =>
            digestOf(["list_responses", formId, args["submittedAfter"] ?? null]),
          );
          const resume =
            typeof args["cursor"] === "string"
              ? decodeCursor(
                  yield* boundCursor.decode(
                    "list_responses",
                    { formId, submittedAfter: args["submittedAfter"] },
                    args["cursor"],
                  ),
                  digest,
                  ["d", "t", "a", "h", "n"],
                  (c) =>
                    (c["t"] === null || typeof c["t"] === "string") &&
                    ((c["a"] === null && c["h"] === null) ||
                      (typeof c["a"] === "string" && c["a"] !== "" && typeof c["h"] === "string")) &&
                    isIndex(c["n"]) &&
                    c["n"] >= 1 &&
                    c["n"] <= MAX_PAGE_SIZE,
                  "with the same formId and submittedAfter",
                )
              : undefined;
          const token: string | null = resume?.["t"] ?? null;
          const size: number = resume?.["n"] ?? limit;
          const anchor: string | null = resume?.["a"] ?? null;
          const fingerprint: string | null = resume?.["h"] ?? null;
          const [form, listing] = yield* Effect.all(
            [
              readForm(formId, "form"),
              client.json(
                {
                  method: "GET",
                  path: `${formPath(formId)}/responses`,
                  template: "/forms/{formId}/responses",
                  query: {
                    filter: args["submittedAfter"] ? `timestamp > ${args["submittedAfter"]}` : undefined,
                    pageSize: size,
                    pageToken: token ?? undefined,
                  },
                },
                { step: "answers" },
              ),
            ],
            { concurrency: "unbounded" },
          );
          const labels = questionLabels(ctx, form);
          const page = asRecord(listing);
          const rows = asArray(page["responses"]);
          const idOf = (row: unknown) => text(asRecord(row)["responseId"]);
          const pageHash = yield* Effect.promise(() => digestOf(["page", ...rows.map((row) => idOf(row) ?? null)]));
          const claims = yield* Effect.promise(() => Promise.all(rows.map((row) => claimOf(ctx, idOf(row) ?? ""))));
          let start = 0;
          if (anchor !== null) {
            const at = claims.findIndex((claim, index) => idOf(rows[index]) !== undefined && claim === anchor);
            if (fingerprint !== pageHash || at < 0) {
              throw new ConnectorCallError(
                "conflict",
                "Google's page of responses changed since this cursor was issued (reordered, or responses added or removed), so continuing could repeat or skip some. Start again without cursor, or pass the newest lastSubmittedTime already read as submittedAfter.",
              );
            }
            start = at + 1;
          }
          const remedy = "read it with get_response, using questionIds if needed";
          const responses: JsonRecord[] = [];
          let used =
            jsonBytes({ formId, responses: [], page: { hasMore: true, nextCursor: null } }) + PAGE_RESERVE_BYTES;
          for (let index = start; index < rows.length; index += 1) {
            const room = RESULT_BUDGET_BYTES - used;
            let response = projectResponse(ctx, rows[index], labels, LIST_ANSWER_CHARS, remedy);
            if (jsonBytes(response) + 1 > room) {
              if (responses.length > 0) break;
              response = fitResponse(ctx, rows[index], labels, [LIST_ANSWER_CHARS, 200], remedy, room - 1);
            }
            responses.push(response);
            used += jsonBytes(response) + 1;
          }
          const rawToken = page["nextPageToken"];
          if (
            rawToken !== undefined &&
            (typeof rawToken !== "string" ||
              (rawToken &&
                (!rawToken.trim() ||
                  /^[a-z][a-z0-9+.-]*:/i.test(rawToken) ||
                  [...rawToken].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))))
          )
            throw new ConnectorCallError(
              "connector_call_failed",
              "Google returned malformed response paging metadata.",
            );
          const google = text(rawToken);
          const googleNext = google === undefined ? null : redactSentSecrets(ctx, google);
          if (googleNext && (googleNext !== google || googleNext.includes("[redacted]")))
            throw new ConnectorCallError(
              "connector_call_failed",
              "Google returned a withheld response page token; continuation is unavailable.",
            );
          const build = () =>
            Effect.gen(function* () {
              const last = start + responses.length - 1;
              let next: JsonRecord | undefined;
              if (start + responses.length < rows.length && responses.length > 0) {
                const after = idOf(rows[last]) === undefined ? undefined : claims[last];
                if (after === undefined) {
                  throw new ConnectorCallError(
                    "connector_call_failed",
                    "Google returned a response without an id, so this page cannot be continued safely.",
                    { retryable: false },
                  );
                }
                next = { d: digest, t: token, a: after, h: pageHash, n: size };
              } else if (googleNext) {
                next = { d: digest, t: googleNext, a: null, h: null, n: limit };
              }
              const nextCursor = next
                ? yield* encodeCursor(ctx, "list_responses", { formId, submittedAfter: args["submittedAfter"] }, next)
                : undefined;
              return {
                items: responses,
                page: { hasMore: nextCursor !== undefined, ...(nextCursor ? { nextCursor } : {}) },
              };
            });
          let result = yield* build();
          while (jsonBytes(result) > RESULT_BUDGET_BYTES && responses.length > 1) {
            responses.pop();
            result = yield* build();
          }
          if (jsonBytes(result) > RESULT_BUDGET_BYTES && responses.length === 1) {
            responses[0] = fitResponse(
              ctx,
              rows[start],
              labels,
              [LIST_ANSWER_CHARS, 200],
              remedy,
              RESULT_BUDGET_BYTES - jsonBytes({ ...result, items: [] }) - 1,
            );
            result = yield* build();
          }
          if (jsonBytes(result) > RESULT_BUDGET_BYTES) {
            throw new ConnectorCallError(
              "connector_call_failed",
              "A response on this page cannot be listed inside one result, even cut; read it with get_response and questionIds.",
              { retryable: false },
            );
          }
          const safe = standardResult(result);
          return {
            items: selectFields(result.items, args.fields) as JsonRecord[],
            page: result.page,
            ...(safe["truncated"] ? { truncated: safe["truncated"] } : {}),
          };
        }).pipe(knownFailures),
    }),
    read(connection, {
      name: "get_response",
      description:
        "Get a Google Form response with current question titles when available, plus file IDs, quiz grades and feedback. Large responses can contain truncated answers or omittedQuestionIds. Pass questionIds to read fewer answers.",
      input: Schema.Struct({
        formId,
        responseId: id("Response id from list_responses."),
        questionIds: Schema.optionalKey(
          Schema.Array(id("Question id from get_form or omittedQuestionIds."))
            .check(Schema.isMinLength(1), Schema.isMaxLength(MAX_QUESTION_IDS), Schema.isUnique())
            .annotate({ description: "Return only these questions for a large response." }),
        ),
        fields: Schema.optionalKey(RESPONSE_FIELDS.input),
      }),
      output: ResponseRecord,
      writeSteps: pairedReads,
      run: (args) =>
        Effect.gen(function* () {
          const ctx = yield* contextOf;
          const problem = RESPONSE_FIELDS.problem(args.fields);
          if (problem) return yield* Effect.fail(new Refusal({ error: problem }));
          const formId: string = args["formId"];
          const [form, response] = yield* Effect.all(
            [
              readForm(formId, "form"),
              client.json(
                {
                  method: "GET",
                  path: `${formPath(formId)}/responses/${encodeURIComponent(args["responseId"])}`,
                  template: "/forms/{formId}/responses/{responseId}",
                },
                { step: "answers" },
              ),
            ],
            { concurrency: "unbounded" },
          );
          const wanted = Array.isArray(args["questionIds"]) ? new Set<string>(args["questionIds"]) : undefined;
          const record = asRecord(response);
          const narrowed = wanted
            ? {
                ...record,
                answers: Object.fromEntries(
                  Object.entries(asRecord(record["answers"])).filter(([key, answer]) =>
                    wanted.has(text(asRecord(answer)["questionId"]) ?? key),
                  ),
                ),
              }
            : record;
          const result = fitResponse(
            ctx,
            narrowed,
            questionLabels(ctx, form),
            [undefined, MAX_ANSWER_CHARS, LIST_ANSWER_CHARS],
            "more than one result carries; pass questionIds to read fewer answers, or read it in Forms",
            RESULT_BUDGET_BYTES,
          );
          if (jsonBytes(result) > RESULT_BUDGET_BYTES) {
            throw new ConnectorCallError(
              "invalid_args",
              "This response cannot be returned inside one result even with its answers cut; pass fewer questionIds.",
            );
          }
          const safe = standardResult(result);
          return {
            ...(selectFields(safe, args.fields) as JsonRecord),
            ...(safe["truncated"] ? { truncated: safe["truncated"] } : {}),
            ...(safe["omittedQuestionIds"] ? { omittedQuestionIds: safe["omittedQuestionIds"] } : {}),
          };
        }).pipe(knownFailures),
    }),
    write(connection, {
      name: "update_form_info",
      description:
        "Replace a Google Form's title, description, or both; what is omitted is kept. The old text is gone. Questions and settings need batch_update_form.",
      input: Schema.Struct({
        formId,
        title: Schema.optionalKey(string("New title; omit to preserve.", 1000)),
        description: Schema.optionalKey(
          Schema.String.check(isMaxChars(20000)).annotate({
            description: "New description; empty clears, omission preserves.",
          }),
        ),
        requiredRevisionId: Schema.optionalKey(revision),
      }),
      output: optional({ formId: Schema.String, revisionId: Schema.String }),
      destructive: true,
      run: (args) =>
        Effect.gen(function* () {
          const fields = (["title", "description"] as const).filter((field) => args[field] !== undefined);
          if (fields.length === 0) {
            throw new ConnectorCallError("invalid_args", "update_form_info needs a title, a description, or both.");
          }
          const { formId, revisionId } = yield* batch(
            args["formId"],
            [
              {
                updateFormInfo: {
                  info: compact({ title: args["title"], description: args["description"] }),
                  updateMask: fields.join(","),
                },
              },
            ],
            args["requiredRevisionId"],
          );
          return compact({ formId, revisionId });
        }).pipe(knownFailures),
    }),
    write(connection, {
      name: "batch_update_form",
      description:
        "Apply Forms API batchUpdate requests to a Google Form, all or none: create, update, move, or delete items, and change info or quiz settings. The host may ask the user to confirm this write.",
      input: Schema.Struct({
        formId,
        requests: Schema.Array(
          Schema.Struct(
            Object.fromEntries(
              FORMS_REQUEST_KINDS.map((kind) => [
                kind,
                Schema.optionalKey(
                  Schema.Record(Schema.String, Schema.Unknown).annotate({
                    description: `Forms ${kind} request body; use forms_api_details for nested properties.`,
                  }),
                ),
              ]),
            ),
          ).check(
            Schema.makeFilter((value) => Object.keys(value).length === 1, {
              expected: "exactly one reviewed request kind",
              toJsonSchema: () => ({ minProperties: 1, maxProperties: 1 }),
            }),
          ),
        )
          .check(Schema.isMinLength(1), Schema.isMaxLength(MAX_REQUESTS))
          .annotate({
            description:
              "1–100 reviewed Forms requests, each exactly one kind. Locations are item indexes; use forms_api_details for nested request contracts.",
          }),
        requiredRevisionId: revision,
      }),
      output: BatchRecord,
      destructive: true,
      run: (args) => batch(args["formId"], args["requests"], args["requiredRevisionId"]).pipe(knownFailures),
    }),
  ];
}
