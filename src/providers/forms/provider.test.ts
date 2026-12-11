import { beforeEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { googleHarness } from "../../../test/fixtures/google-provider.js";
import type { GoogleCall } from "../../../test/fixtures/google-provider.js";
import { createMetaTools } from "../../meta-tools.js";
import { makeRegistry } from "../../../test/helpers.js";
import { forms } from "./index.js";
import { installOwnedTransport } from "../../../test/fixtures/owned-transport.js";
import { jsonBytes, RESULT_BUDGET_BYTES } from "../_shared/google/result-size.js";
import { boundCursor } from "../../http/paging.js";
import { ContinuationBinding, ContinuationStorage } from "../../runtime/call.js";
import { sentSecretsForRequest } from "../../sent-secrets.js";
import { runEdge } from "../../runtime/run.js";
import { googleOutcomeOf } from "../_shared/google/kit.js";

vi.mock("../_shared/google/kit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../_shared/google/kit.js")>();
  return { ...actual, googleOutcomeOf: vi.fn(actual.googleOutcomeOf) };
});

const harness = googleHarness(forms, {
  name: "forms",
  purpose: "Event registration",
  subject: "office@church.example",
});
const { calls, connection, call } = harness;

describe("writing forms", () => {
  beforeEach(() => {
    installOwnedTransport();
  });

  it.each([
    [
      "drops question ids and keeps each created item's id",
      (index: number) => ({
        createItem: {
          itemId: `item${index}`,
          questionId: Array.from({ length: 3_000 }, (_, row) => `q${index}-${row}-abcdef`),
        },
      }),
      (result: any) => {
        expect(result.replies).toHaveLength(100);
        expect(result.replies[7]).toEqual({ createdItemId: "item7" });
      },
    ],
    [
      "keeps only counts when even the item ids cannot fit",
      (index: number) => ({ createItem: { itemId: `${index}-${"x".repeat(3_000)}`, questionId: ["q"] } }),
      (result: any) => {
        expect(result.replies).toEqual([]);
        expect(result.replyCount).toBe(100);
        expect(result.createdItemCount).toBe(100);
      },
    ],
  ])(
    "bounds a batch reply too large to return whole, and still reports it applied: %s",
    async (_case, reply, check) => {
      harness.route = () => ({
        body: {
          writeControl: { requiredRevisionId: "00000050" },
          replies: Array.from({ length: 100 }, (_, index) => reply(index)),
        },
      });
      const connector = connection();
      const result = await call(connector, "batch_update_form", {
        formId: "form-1",
        requiredRevisionId: "00000049",
        requests: Array.from({ length: 100 }, () => ({
          createItem: { item: { title: "Grid", questionGroupItem: {} }, location: { index: 0 } },
        })),
      });
      expect(jsonBytes(result)).toBeLessThanOrEqual(RESULT_BUDGET_BYTES);
      expect(result).toMatchObject({ formId: "form-1", revisionId: "00000050", truncated: expect.any(Array) });
      expect(result.note).toMatch(/^The batch applied\./);
      expect(result.note).not.toMatch(/nothing|not applied|failed/i);
      check(result);

      harness.route = () => ({
        body: {
          form: { formId: "f", items: [{ imageItem: { image: { contentUri: "https://images.example/private" } } }] },
          replies: [{}],
          writeControl: { requiredRevisionId: "next" },
        },
      });
      const full = await call(connector, "forms_api_write", {
        method: "POST",
        path: "/forms/f:batchUpdate",
        body: {
          requests: [{ deleteItem: { location: { index: 0 } } }],
          writeControl: { requiredRevisionId: "now" },
          includeFormInResponse: true,
        },
      });
      expect(full.data.form.items[0].imageItem.image.contentUri).toBe("[redacted]");
      const sent = calls.length;
      await expect(call(connector, "create_form", { title: "[redacted]" })).rejects.toMatchObject({
        code: "invalid_args",
      });
      await expect(
        call(connector, "forms_api_write", {
          method: "POST",
          path: "/forms",
          body: { info: { title: "A" } },
          fields: ["missing"],
        }),
      ).rejects.toMatchObject({ code: "invalid_args" });
      expect(calls).toHaveLength(sent);
    },
  );

  it("advises looking for the form before creating again only when a create may have landed", async () => {
    const connector = connection();
    harness.route = () => ({
      status: 500,
      body: { error: { code: 500, status: "INTERNAL", message: "Backend failed" } },
    });
    const uncertain = await call(connector, "create_form", { title: "Signup" }).catch((error) => error);
    expect(uncertain).toMatchObject({ retryable: false });
    expect(uncertain.message).toContain("create_form makes a new form on every call");

    harness.route = () => ({
      status: 400,
      body: { error: { code: 400, status: "INVALID_ARGUMENT", message: "Bad title" } },
    });
    const refused = await call(connector, "create_form", { title: "Signup" }).catch((error) => error);
    expect(refused.message).not.toContain("create_form makes a new form on every call");
  });
});

describe("bounded form pages fit one host result (256 KiB)", () => {
  const BRIDGE_BYTES = 256 * 1024;
  const bridged = (value: unknown) => new TextEncoder().encode(JSON.stringify({ ok: true, value })).length;

  const itemIds = (pages: any[]) =>
    pages.flatMap((page) => page.items.filter((item: any) => !item.questionsFrom).map((item: any) => item.itemId));
  const rowsOf = (pages: any[], itemId: string) =>
    pages.flatMap((page) =>
      page.items
        .filter((item: any) => item.itemId === itemId)
        .flatMap((item: any) => item.questions.map((question: any) => question.questionId)),
    );

  async function everyPage(name: string, args: Record<string, unknown>): Promise<any[]> {
    const connector = connection();
    const pages: any[] = [];
    let cursor: string | undefined;
    do {
      const page = await call(connector, name, { ...args, ...(cursor ? { cursor } : {}) });
      expect(jsonBytes(page)).toBeLessThanOrEqual(RESULT_BUDGET_BYTES);
      expect(bridged(page)).toBeLessThan(BRIDGE_BYTES);

      pages.push(page);
      cursor = page.page.nextCursor ?? undefined;
      expect(pages.length).toBeLessThan(500);
    } while (cursor);
    return pages;
  }

  it("pages a large form's items, and refuses a cursor once the form has changed", { timeout: 30_000 }, async () => {
    const options = Array.from({ length: 150 }, (_, index) => ({ value: `${index} ${"選".repeat(400)}` }));
    const form = {
      formId: "huge",
      revisionId: "00000009",
      info: { title: "Huge", description: "説".repeat(3_000) },
      items: [
        ...Array.from({ length: 2 }, (_, index) => ({
          itemId: `i${index}`,
          title: "問".repeat(3_000),
          description: "述".repeat(3_000),
          questionItem: { question: { questionId: `q${index}`, choiceQuestion: { type: "DROP_DOWN", options } } },
        })),
        {
          itemId: "grid",
          title: "Grid",
          questionGroupItem: {
            grid: { columns: { type: "RADIO", options: options.slice(0, 5) } },
            questions: Array.from({ length: 750 }, (_, index) => ({
              questionId: `row${index}`,
              rowQuestion: { title: "列".repeat(150) },
            })),
          },
        },
      ],
    };
    harness.route = () => ({ body: form });
    const pages = await everyPage("get_form", { formId: "huge" });
    expect(pages.length).toBeGreaterThan(1);
    expect(itemIds(pages)).toEqual([...Array.from({ length: 2 }, (_, index) => `i${index}`), "grid"]);
    expect(pages.every((page) => page.itemCount === 3)).toBe(true);
    expect(rowsOf(pages, "grid")).toEqual(Array.from({ length: 750 }, (_, index) => `row${index}`));
    const parts = pages.flatMap((page) => page.items.filter((item: any) => item.itemId === "grid"));
    expect(parts.length).toBeGreaterThan(1);
    expect(pages.some((page) => page.truncated?.includes("items[].questions[]"))).toBe(true);
    expect(parts[0]).not.toHaveProperty("moreQuestions");
    expect(parts[1].questionsFrom).toBe(parts[0].questions.length);
    expect(parts.at(-1).moreQuestions).toBeUndefined();

    const raw = await call(connection(), "get_form", { formId: "huge", raw: true }).catch((error) => error);
    expect(raw).toMatchObject({ code: "invalid_args" });

    const connector = connection();
    const sent = calls.length;
    for (const args of [{ formId: "huge", fields: ["missing"] }])
      await expect(call(connector, "get_form", args)).rejects.toMatchObject({ code: "invalid_args" });
    for (const [method, path] of [
      ["POST", "/forms/huge:setPublishSettings"],
      ["POST", "/forms/huge/watches"],
      ["GET", "/forms/huge/watches"],
      ["DELETE", "/forms/huge/watches/w"],
      ["POST", "/forms/huge/watches/w:renew"],
    ]) {
      await expect(
        call(connector, method === "GET" ? "forms_api_read" : "forms_api_write", { method, path }),
      ).rejects.toMatchObject({ code: "invalid_args" });
    }
    for (const body of [
      { requests: [{ createItem: {} }] },
      { requests: [{ createItem: {}, deleteItem: {} }], writeControl: { requiredRevisionId: "r" } },
      { requests: [{ invented: {} }], writeControl: { requiredRevisionId: "r" } },
    ]) {
      await expect(
        call(connector, "forms_api_write", { method: "POST", path: "/forms/huge:batchUpdate", body }),
      ).rejects.toMatchObject({ code: "invalid_args" });
    }
    expect(calls).toHaveLength(sent);
    const readOnly = connection({ readOnly: true });
    const meta = createMetaTools(makeRegistry([readOnly]), "https://connecta.example");
    const visible = await meta.searchTools({ connector: "forms" });
    expect(JSON.stringify(visible.structuredContent)).not.toContain('"name":"forms_api_write"');
    const denied = await meta.callDestructiveTool({
      address: "forms.forms_api_write",
      args: { path: "/forms", method: "POST", body: { info: { title: "Refused" } } },
    });
    expect(denied.isError).toBe(true);
    expect(calls).toHaveLength(sent);
    const selected = await call(connector, "get_form", { formId: "huge", fields: ["title"] });
    expect(selected).toMatchObject({ title: "Huge", page: { hasMore: true } });
    expect(selected).not.toHaveProperty("items");
    const first = await call(connection(), "get_form", { formId: "huge" });
    harness.route = () => ({ body: { ...form, revisionId: "00000010" } });
    await expect(
      call(connection(), "get_form", { formId: "huge", cursor: first.page.nextCursor }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      call(connection(), "get_form", { formId: "other", cursor: first.page.nextCursor }),
    ).rejects.toMatchObject({ code: "invalid_args" });
    const dropdown = {
      formId: "dropdown",
      items: [{ questionItem: { question: { questionId: "q", choiceQuestion: { type: "DROP_DOWN", options } } } }],
    };
    harness.route = () => ({ body: dropdown });
    for (const fields of [["items"], ["items.questions.options"]]) {
      const cut = await call(connector, "get_form", { formId: "dropdown", fields });
      expect(cut.items[0].questions[0].options).toHaveLength(100);
      expect(cut.truncated).toContain("items[].questions[].options[]");
      expect(cut.page).toEqual({ hasMore: false });
    }
    const response = {
      responseId: "cut",
      answers: Object.fromEntries(
        Array.from({ length: 60 }, (_, i) => [
          `q${i}`,
          { questionId: `q${i}`, textAnswers: { answers: [{ value: "日".repeat(2_500) }] } },
        ]),
      ),
    };
    harness.route = (request) => ({ body: request.url.pathname.endsWith("/responses/cut") ? response : dropdown });
    const responseSent = calls.length;
    await expect(
      call(connector, "get_response", { formId: "dropdown", responseId: "cut", fields: ["missing"] }),
    ).rejects.toMatchObject({ code: "invalid_args" });
    expect(calls).toHaveLength(responseSent);
    for (const fields of [["answers"], ["responseId"]]) {
      const cut = await call(connector, "get_response", { formId: "dropdown", responseId: "cut", fields });
      expect(cut.truncated).toContain("answers[]");
      expect(cut.omittedQuestionIds.length).toBeGreaterThan(0);
      expect(cut).not.toHaveProperty(fields[0] === "answers" ? "responseId" : "answers");
      expect(
        new Set([...cut.omittedQuestionIds, ...(cut.answers ?? []).map((answer: any) => answer.questionId)]).size,
      ).toBe(fields[0] === "answers" ? 60 : cut.omittedQuestionIds.length);
    }
    harness.route = () => ({
      body: {
        formId: "f",
        info: { title: "Quiz" },
        items: [
          {
            imageItem: {
              image: { contentUri: "https://images.example/private", sourceUri: "https://example.com/source" },
            },
          },
        ],
        settings: { quizSettings: { isQuiz: true } },
      },
    });
    const full = await call(connector, "forms_api_read", { path: "/forms/f" });
    expect(full.data.items[0].imageItem.image).toEqual({
      contentUri: "[redacted]",
      sourceUri: "https://example.com/source",
    });
    expect(full.data.settings.quizSettings.isQuiz).toBe(true);
    const hatchSent = calls.length;
    await expect(call(connector, "forms_api_read", { path: "/forms/f", fields: ["missing"] })).rejects.toMatchObject({
      code: "invalid_args",
    });
    await expect(
      call(connector, "forms_api_read", { path: "/forms/f/responses", query: { pageToken: "raw" } }),
    ).rejects.toMatchObject({ code: "invalid_args" });
    expect(calls).toHaveLength(hatchSent);
    harness.route = (request) => ({
      body: request.url.searchParams.has("pageToken")
        ? {
            responses: [
              {
                responseId: "r1",
                respondentEmail: "alice@example.com",
                answers: { q1: { questionId: "q1", textAnswers: { answers: [{ value: "Yes" }] } } },
              },
            ],
          }
        : { responses: [], nextPageToken: "p2" },
    });
    const empty = await call(connector, "forms_api_read", {
      path: "/forms/f/responses",
      query: { fields: "responses(responseId,respondentEmail,answers)" },
      fields: ["responses"],
    });
    expect(empty.page.hasMore).toBe(true);
    expect(calls.at(-1)!.url.searchParams.get("fields")).toContain("nextPageToken");
    const last = await call(connector, "forms_api_read", {
      path: "/forms/f/responses",
      query: { fields: "responses(responseId,respondentEmail,answers)" },
      fields: ["responses"],
      cursor: empty.page.nextCursor,
    });
    expect(last.page).toMatchObject({ hasMore: false });
    expect(last.page).not.toHaveProperty("nextCursor");
    expect(last.data.responses[0]).toMatchObject({
      respondentEmail: "alice@example.com",
      answers: { q1: { textAnswers: { answers: [{ value: "Yes" }] } } },
    });
    const pageSent = calls.length;
    await expect(
      call(connector, "forms_api_read", { path: "/forms/other/responses", cursor: empty.page.nextCursor }),
    ).rejects.toMatchObject({ code: "invalid_args" });
    expect(calls).toHaveLength(pageSent);
    const fetches = vi.mocked(globalThis.fetch).mock.calls.length;
    const invalidPages = connection();
    for (const pageSize of [0, -1, 1.5, "5", 5001, 100000, NaN, Infinity]) {
      await expect(
        call(invalidPages, "forms_api_read", { path: "/forms/f/responses", query: { pageSize } }),
      ).rejects.toMatchObject({ code: "invalid_args" });
      expect(calls).toHaveLength(pageSent);
      expect(vi.mocked(globalThis.fetch).mock.calls).toHaveLength(fetches);
    }
    harness.route = () => ({ body: { responses: [] } });
    for (const pageSize of [1, 5000]) {
      await call(connector, "forms_api_read", { path: "/forms/f/responses", query: { pageSize } });
      expect(calls.at(-1)!.url.searchParams.get("pageSize")).toBe(String(pageSize));
    }
  });
});

describe("list_responses resumes only on the page it was issued for", () => {
  const form = {
    formId: "f",
    revisionId: "1",
    info: { title: "Retreat" },
    items: Array.from({ length: 12 }, (_, index) => ({
      itemId: `i${index}`,
      title: `Q${index}`,
      questionItem: { question: { questionId: `q${index}`, textQuestion: { paragraph: true } } },
    })),
  };
  const response = (id: string) => ({
    responseId: id,
    answers: Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [
        `q${index}`,
        { questionId: `q${index}`, textAnswers: { answers: [{ value: "日".repeat(2_500) }] } },
      ]),
    ),
  });

  let rows: string[] | (() => string[]) = [];
  beforeEach(() => {
    harness.route = (request) =>
      request.url.pathname.endsWith("/responses")
        ? { body: { responses: (typeof rows === "function" ? rows() : rows).map(response) } }
        : { body: form };
  });

  it.each([
    ["reordered", ["r2", "r1", "r0", "r3", "r4"]],
    ["the anchor deleted", ["r0", "r2", "r3", "r4"]],
  ])(
    "refuses a page that came back %s, with restart guidance, since Google keeps no stable response order",
    async (_case, refetched) => {
      rows = ["r0", "r1", "r2", "r3", "r4"];
      const connector = connection();
      const first = await call(connector, "list_responses", { formId: "f" });
      rows = refetched;
      const failure = await call(connector, "list_responses", { formId: "f", cursor: first.page.nextCursor }).catch(
        (error) => error,
      );
      expect(failure).toMatchObject({ code: "conflict", retryable: false });
      expect(failure.message).toContain("Start again without cursor");
      expect(failure.message).toContain("submittedAfter");
    },
  );

  it("points a cut listed answer at get_response without promising it whole", async () => {
    rows = ["r0"];
    const listed = JSON.stringify(await call(connection(), "list_responses", { formId: "f" }));
    expect(listed).toContain("more characters truncated; read it with get_response, using questionIds if needed]");
    expect(listed).not.toContain("whole");
  });

  it("cuts a listed answer without leaving half a surrogate pair", async () => {
    harness.route = (request) =>
      request.url.pathname.endsWith("/responses")
        ? {
            body: {
              responses: [
                {
                  responseId: "r0",
                  answers: {
                    q0: { questionId: "q0", textAnswers: { answers: [{ value: `${"a".repeat(1_999)}😀tail` }] } },
                  },
                },
              ],
            },
          }
        : { body: form };
    const listed = await call(connection(), "list_responses", { formId: "f" });
    expect(JSON.stringify(listed)).not.toMatch(/\\ud83d(?!\\ude00)/i);
    expect(JSON.stringify(listed)).toContain("more characters truncated");
  });
});

const BUDGET = 196_608;
const SECRET = "q7J4x9N2v6C8r3L5";
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const FORM_REMEDY = "use forms_api_read to read it";
const LIST_REMEDY = "read it with get_response, using questionIds if needed";
const GET_REMEDY = "more than one result carries; pass questionIds to read fewer answers, or read it in Forms";
const cutText = (whole: string, cap: number, remedy: string) =>
  `${whole.slice(0, cap)}\n[… ${whole.length - cap} more characters truncated; ${remedy}]`;

function serve(form: unknown, responses: (request: GoogleCall) => unknown = () => ({ responses: [] })) {
  harness.route = (request) =>
    request.url.pathname.includes("/responses") ? { body: responses(request) } : { body: form };
}

async function resolved(promise: Promise<any>): Promise<any> {
  const outcome = await promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  expect(outcome).not.toHaveProperty("error");
  return (outcome as { value: unknown }).value;
}

function sentSecretContext() {
  const requestScope = {};
  sentSecretsForRequest(requestScope).secret(SECRET);
  return { ...harness.context(), requestScope };
}

function cursorClaims(cursor: string): Record<string, unknown> {
  const bytes = Uint8Array.from(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
  return JSON.parse(JSON.parse(new TextDecoder().decode(bytes)).c);
}

function cursorText(cursor: string): string {
  const bytes = Uint8Array.from(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function signedCursor(tool: string, args: Record<string, unknown>, claims: unknown): Promise<string> {
  return runEdge(
    boundCursor
      .encode(tool, args, JSON.stringify(claims))
      .pipe(
        Effect.provideService(ContinuationStorage, harness.storage),
        Effect.provideService(ContinuationBinding, { connection: "forms", principal: null }),
      ),
  );
}

const choiceItem = (itemId: string, options: string[], title?: string) => ({
  itemId,
  ...(title === undefined ? {} : { title }),
  questionItem: {
    question: {
      questionId: `${itemId}-q`,
      choiceQuestion: { type: "RADIO", options: options.map((value) => ({ value })) },
    },
  },
});
const gridItem = (itemId: string, columns: string[], rows: string[], title = "Grid") => ({
  itemId,
  title,
  questionGroupItem: {
    grid: { columns: { type: "CHECKBOX", options: columns.map((value) => ({ value })) } },
    questions: rows.map((row, index) => ({ questionId: `${itemId}-${index}`, rowQuestion: { title: row } })),
  },
});
const textAnswer = (questionId: string, value: string, feedback?: string) => ({
  questionId,
  textAnswers: { answers: [{ value }] },
  ...(feedback === undefined ? {} : { grade: { feedback: { text: feedback } } }),
});
const responseOf = (responseId: string, answers: ReturnType<typeof textAnswer>[]) => ({
  responseId,
  answers: Object.fromEntries(answers.map((answer) => [answer.questionId, answer])),
});

const FORM_TEXT: Array<[string, number, (text: string) => unknown, (result: any) => unknown, string]> = [
  ["form title", 2_000, (text) => ({ formId: "f", info: { title: text } }), (result) => result.title, "title"],
  [
    "form documentTitle",
    2_000,
    (text) => ({ formId: "f", info: { documentTitle: text } }),
    (result) => result.documentTitle,
    "documentTitle",
  ],
  [
    "form description",
    2_000,
    (text) => ({ formId: "f", info: { description: text } }),
    (result) => result.description,
    "description",
  ],
  [
    "item title",
    2_000,
    (text) => ({ formId: "f", items: [{ itemId: "i", title: text, textItem: {} }] }),
    (result) => result.items[0].title,
    "items[].title",
  ],
  [
    "item description",
    2_000,
    (text) => ({ formId: "f", items: [{ itemId: "i", description: text, textItem: {} }] }),
    (result) => result.items[0].description,
    "items[].description",
  ],
  [
    "choice option",
    300,
    (text) => ({ formId: "f", items: [choiceItem("i", [text])] }),
    (result) => result.items[0].questions[0].options[0],
    "items[].questions[].options[]",
  ],
  [
    "grid column",
    300,
    (text) => ({ formId: "f", items: [gridItem("g", [text], ["Row"])] }),
    (result) => result.items[0].options[0],
    "items[].options[]",
  ],
  [
    "grid row title",
    300,
    (text) => ({ formId: "f", items: [gridItem("g", ["A"], [text])] }),
    (result) => result.items[0].questions[0].rowTitle,
    "items[].questions[].rowTitle",
  ],
];

describe("forms cuts downstream text only after replacing every secret the request sent", () => {
  const OFFSETS = [-17, -16, -15, -8, -7, -1];
  const straddling = (cap: number, offset: number) => `${".".repeat(cap + offset)}${SECRET}${".".repeat(50)}`;
  const redactedCut = (cap: number, offset: number, remedy: string) =>
    cutText(`${".".repeat(cap + offset)}[redacted]${".".repeat(50)}`, cap, remedy);

  function expectNoFragment(value: string) {
    const kept = value.slice(0, value.indexOf("\n[…"));
    for (let length = 2; length <= SECRET.length; length += 1)
      for (let start = 0; start + length <= SECRET.length; start += 1)
        expect(kept).not.toContain(SECRET.slice(start, start + length));
    for (let length = 1; length <= SECRET.length; length += 1)
      expect(kept.endsWith(SECRET.slice(0, length))).toBe(false);
  }

  it.each(FORM_TEXT)("in get_form's %s", async (_field, cap, form, read) => {
    for (const offset of OFFSETS) {
      serve(form(straddling(cap, offset)));
      const value = read(await call(connection(), "get_form", { formId: "f" }, sentSecretContext())) as string;
      expect(value).toBe(redactedCut(cap, offset, FORM_REMEDY));
      expectNoFragment(value);
    }
  });

  it.each([
    ["answer", (text: string) => textAnswer("q0", text), (answer: any) => answer.values[0]],
    ["grader feedback", (text: string) => textAnswer("q0", "ok", text), (answer: any) => answer.feedback.text],
  ])("in list_responses' %s", async (_field, answerOf, read) => {
    for (const offset of OFFSETS) {
      serve({ formId: "f" }, () => ({ responses: [responseOf("r0", [answerOf(straddling(2_000, offset))])] }));
      const listed = await call(connection(), "list_responses", { formId: "f" }, sentSecretContext());
      const value = read(listed.items[0].answers[0]) as string;
      expect(value).toBe(redactedCut(2_000, offset, LIST_REMEDY));
      expectNoFragment(value);
    }
  });

  it.each([
    [
      "answer",
      50_000,
      [".".repeat(150_000)],
      (text: string) => textAnswer("q0", text),
      (answer: any) => answer.values[0],
    ],
    [
      "grader feedback",
      50_000,
      [".".repeat(150_000)],
      (text: string) => textAnswer("q0", "ok", text),
      (answer: any) => answer.feedback.text,
    ],
    [
      "answer",
      2_000,
      Array.from({ length: 4 }, () => ".".repeat(60_000)),
      (text: string) => textAnswer("q0", text),
      (answer: any) => answer.values[0],
    ],
    [
      "grader feedback",
      2_000,
      Array.from({ length: 4 }, () => ".".repeat(60_000)),
      (text: string) => textAnswer("q0", "ok", text),
      (answer: any) => answer.feedback.text,
    ],
  ])("in get_response's %s cut at %i characters", async (_field, cap, others, answerOf, read) => {
    for (const offset of OFFSETS) {
      const response = responseOf("r0", [
        answerOf(straddling(cap, offset)),
        ...others.map((value, index) => textAnswer(`q${index + 1}`, value)),
      ]);
      serve({ formId: "f" }, () => response);
      const result = await call(connection(), "get_response", { formId: "f", responseId: "r0" }, sentSecretContext());
      expect(result.omittedQuestionIds).toBeUndefined();
      const value = read(result.answers.find((answer: any) => answer.questionId === "q0")) as string;
      expect(value).toBe(redactedCut(cap, offset, GET_REMEDY));
      expectNoFragment(value);
    }
  });
});

describe("forms bounds each projected text, list and argument on both sides", () => {
  it.each(FORM_TEXT)(
    "get_form keeps the %s whole up to its cap and cuts one character past it",
    async (_field, cap, form, read, path) => {
      serve(form("a".repeat(cap)));
      const whole = await call(connection(), "get_form", { formId: "f" });
      expect(read(whole)).toBe("a".repeat(cap));
      expect(whole.truncated).toBeUndefined();
      serve(form("a".repeat(cap + 1)));
      const cut = await call(connection(), "get_form", { formId: "f" });
      expect(read(cut)).toBe(cutText("a".repeat(cap + 1), cap, FORM_REMEDY));
      expect(cut.truncated).toContain(path);
    },
  );

  it.each(FORM_TEXT)(
    "get_form holds the %s to its JSON byte bound, quotes and escapes counted",
    async (_field, cap, form, read, path) => {
      const bound = cap === 2_000 ? 8_192 : 1_024;
      const escaped = "\u0001".repeat(Math.floor((bound - 2) / 6));
      const fill = "a".repeat(bound - 2 - escaped.length * 6);
      serve(form(`${escaped}${fill}`));
      const whole = await call(connection(), "get_form", { formId: "f" });
      expect(read(whole)).toBe(`${escaped}${fill}`);
      expect(bytesOf(read(whole))).toBe(bound);
      for (const over of [`${escaped}${fill}a`, "\u0001".repeat(cap), "\u0001".repeat(cap + 1)]) {
        serve(form(over));
        const clamped = read(await call(connection(), "get_form", { formId: "f" })) as string;
        expect(bytesOf(clamped)).toBeLessThanOrEqual(bound);
        expect(bytesOf(clamped)).toBeGreaterThan(bound - 80);
        expect(clamped).toMatch(new RegExp(`^\\u0001+\\n\\[… \\d+ more characters truncated; ${FORM_REMEDY}\\]$`));
        expect((await call(connection(), "get_form", { formId: "f" })).truncated).toContain(path);
      }
    },
  );

  it.each(FORM_TEXT)(
    "get_form keeps the %s cut at its character cap when the cut text lands exactly on its byte bound",
    async (_field, cap, form, read) => {
      const bound = cap === 2_000 ? 8_192 : 1_024;
      const marker = bytesOf(`\n[… 10 more characters truncated; ${FORM_REMEDY}]`) - 2;
      const extra = bound - 2 - marker - cap;
      const escapes = Math.floor(extra / 5);
      const accents = extra - escapes * 5;
      const prefix = `${"\u0001".repeat(escapes)}${"é".repeat(accents)}${"a".repeat(cap - escapes - accents)}`;
      const whole = `${prefix}${"a".repeat(10)}`;
      serve(form(whole));
      const exact = read(await call(connection(), "get_form", { formId: "f" })) as string;
      expect(exact).toBe(cutText(whole, cap, FORM_REMEDY));
      expect(bytesOf(exact)).toBe(bound);
      const over = `${prefix.replace("a", "é")}${"a".repeat(10)}`;
      serve(form(over));
      const clamped = read(await call(connection(), "get_form", { formId: "f" })) as string;
      expect(clamped).not.toBe(cutText(over, cap, FORM_REMEDY));
      expect(bytesOf(clamped)).toBeLessThanOrEqual(bound);
    },
  );

  it("forms_api_read returns an option and a title get_form cuts whole", async () => {
    const option = "o".repeat(301);
    const title = "t".repeat(2_001);
    serve({ formId: "f", info: { title }, items: [choiceItem("i", [option])] });
    const projected = await call(connection(), "get_form", { formId: "f" });
    expect(projected.items[0].questions[0].options[0]).toContain(FORM_REMEDY);
    expect(projected.title).toContain(FORM_REMEDY);
    const full = await call(connection(), "forms_api_read", { path: "/forms/f" });
    expect(full.data.items[0].questionItem.question.choiceQuestion.options[0].value).toBe(option);
    expect(full.data.info.title).toBe(title);
  });

  it("shows 100 options of a choice question or a grid and marks the list cut only past 100", async () => {
    const options = (count: number) => Array.from({ length: count }, (_, index) => `o${index}`);
    serve({ formId: "f", items: [choiceItem("i", options(100)), gridItem("g", options(100), ["Row"])] });
    const all = await call(connection(), "get_form", { formId: "f" });
    expect(all.items[0].questions[0].options).toEqual(options(100));
    expect(all.items[1].options).toEqual(options(100));
    expect(all.truncated).toBeUndefined();
    serve({ formId: "f", items: [choiceItem("i", options(101)), gridItem("g", options(101), ["Row"])] });
    const cut = await call(connection(), "get_form", { formId: "f" });
    expect(cut.items[0].questions[0].options).toEqual(options(100));
    expect(cut.items[1].options).toEqual(options(100));
    expect(cut.truncated).toEqual(expect.arrayContaining(["items[].questions[].options[]", "items[].options[]"]));
    expect(JSON.stringify(cut)).not.toContain("moreOptions");
  });

  it("cuts a listed answer at 2,000 characters, and get_response returns it whole", async () => {
    serve({ formId: "f" }, (request) =>
      request.url.pathname.endsWith("/responses")
        ? { responses: [responseOf("r0", [textAnswer("q0", "a".repeat(2_000)), textAnswer("q1", "b".repeat(2_001))])] }
        : responseOf("r0", [textAnswer("q0", "a".repeat(2_000)), textAnswer("q1", "b".repeat(2_001))]),
    );
    const listed = await call(connection(), "list_responses", { formId: "f" });
    expect(listed.items[0].answers.map((answer: any) => answer.values[0])).toEqual([
      "a".repeat(2_000),
      cutText("b".repeat(2_001), 2_000, LIST_REMEDY),
    ]);
    expect(listed.truncated).toEqual(["items[].answers[].values[]"]);
    const read = await call(connection(), "get_response", { formId: "f", responseId: "r0" });
    expect(read.answers.map((answer: any) => answer.values[0])).toEqual(["a".repeat(2_000), "b".repeat(2_001)]);
    expect(read.truncated).toBeUndefined();
  });

  it("cuts get_response's answers at 50,000 characters before any shorter cap, once the whole response cannot fit", async () => {
    serve({ formId: "f" }, () =>
      responseOf("r0", [
        textAnswer("q0", "a".repeat(50_000)),
        textAnswer("q1", "b".repeat(50_001)),
        textAnswer("q2", "c".repeat(100_000)),
      ]),
    );
    const read = await call(connection(), "get_response", { formId: "f", responseId: "r0" });
    expect(read.answers.map((answer: any) => answer.values[0])).toEqual([
      "a".repeat(50_000),
      cutText("b".repeat(50_001), 50_000, GET_REMEDY),
      cutText("c".repeat(100_000), 50_000, GET_REMEDY),
    ]);
    expect(read.omittedQuestionIds).toBeUndefined();
  });

  it("accepts at most 100 responses per page, 100 question ids, and 100 batch requests, refusing more before any request", async () => {
    serve({ formId: "f" }, () => ({ responses: [] }));
    const connector = connection();
    await resolved(call(connector, "list_responses", { formId: "f", limit: 100 }));
    expect(calls.at(-1)!.url.searchParams.get("pageSize")).toBe("100");
    await resolved(
      call(connector, "get_response", {
        formId: "f",
        responseId: "r0",
        questionIds: Array.from({ length: 100 }, (_, index) => `q${index}`),
      }),
    );
    installOwnedTransport();
    harness.route = () => ({ body: { writeControl: { requiredRevisionId: "2" }, replies: [] } });
    await resolved(
      call(connector, "batch_update_form", {
        formId: "f",
        requiredRevisionId: "1",
        requests: Array.from({ length: 100 }, () => ({ deleteItem: { location: { index: 0 } } })),
      }),
    );
    const sent = calls.length;
    for (const limit of [0, 101])
      await expect(call(connector, "list_responses", { formId: "f", limit })).rejects.toMatchObject({
        code: "invalid_args",
      });
    await expect(
      call(connector, "get_response", {
        formId: "f",
        responseId: "r0",
        questionIds: Array.from({ length: 101 }, (_, index) => `q${index}`),
      }),
    ).rejects.toMatchObject({ code: "invalid_args" });
    await expect(
      call(connector, "batch_update_form", {
        formId: "f",
        requiredRevisionId: "1",
        requests: Array.from({ length: 101 }, () => ({ deleteItem: { location: { index: 0 } } })),
      }),
    ).rejects.toMatchObject({ code: "invalid_args" });
    expect(calls).toHaveLength(sent);
  });
});

describe("forms projects a form as the map its responses are read through", () => {
  it("lists one question per question item, one per grid row with the columns stated once on the item, and none for breaks or media", async () => {
    serve({
      formId: "f",
      items: [
        choiceItem("choice", ["Yes", "No"], "Coming?"),
        gridItem("grid", ["Sat", "Sun"], ["Lunch", "Dinner"], "Meals"),
        { itemId: "break", title: "Part two", pageBreakItem: {} },
        { itemId: "note", title: "Note", textItem: {} },
        { itemId: "photo", imageItem: { image: {} } },
        { itemId: "clip", videoItem: { video: {} } },
      ],
    });
    const form = await call(connection(), "get_form", { formId: "f" });
    expect(form.items.map((item: any) => item.kind)).toEqual([
      "question",
      "question_group",
      "page_break",
      "text",
      "image",
      "video",
    ]);
    expect(form.items[0].questions).toEqual([
      { questionId: "choice-q", required: false, type: "radio", options: ["Yes", "No"] },
    ]);
    expect(form.items[1]).toMatchObject({ gridType: "checkbox", options: ["Sat", "Sun"] });
    expect(form.items[1].questions).toEqual([
      { questionId: "grid-0", rowTitle: "Lunch", required: false, type: "grid_row" },
      { questionId: "grid-1", rowTitle: "Dinner", required: false, type: "grid_row" },
    ]);
    for (const item of form.items.slice(2)) expect(item).not.toHaveProperty("questions");
    expect(form).toMatchObject({ itemCount: 6, questionCount: 3 });
  });

  it("reports publish state only for a form that has publish settings", async () => {
    serve({ formId: "legacy" });
    const legacy = await call(connection(), "get_form", { formId: "legacy" });
    expect(legacy).not.toHaveProperty("published");
    expect(legacy).not.toHaveProperty("acceptingResponses");
    serve({ formId: "f", publishSettings: {} });
    expect(await call(connection(), "get_form", { formId: "f" })).toMatchObject({
      published: false,
      acceptingResponses: false,
    });
    serve({ formId: "f", publishSettings: { publishState: { isPublished: true, isAcceptingResponses: true } } });
    expect(await call(connection(), "get_form", { formId: "f" })).toMatchObject({
      published: true,
      acceptingResponses: true,
    });
  });

  it("labels answers with the item's title and a grid row's, in the form's order, a deleted question last and unlabeled", async () => {
    const response = {
      responseId: "r0",
      answers: {
        gone: textAnswer("gone", "Old"),
        "grid-1": textAnswer("grid-1", "Sun"),
        "name-q": {
          ...textAnswer("name-q", "Alice", "Good"),
          grade: {
            score: 1,
            correct: true,
            feedback: {
              text: "Good",
              material: [
                { link: { uri: "https://example.com/guide", displayText: "Guide" } },
                { video: { youtubeUri: "https://www.youtube.com/watch?v=x", displayText: "Video" } },
              ],
            },
          },
        },
        "grid-0": textAnswer("grid-0", "Sat"),
      },
    };
    serve(
      {
        formId: "f",
        items: [choiceItem("name", ["Alice"], "Name"), gridItem("grid", ["Sat", "Sun"], ["Lunch", "Dinner"], "Meals")],
      },
      (request) => (request.url.pathname.endsWith("/responses") ? { responses: [response] } : response),
    );
    const expected = [
      {
        questionId: "name-q",
        title: "Name",
        values: ["Alice"],
        score: 1,
        correct: true,
        feedback: {
          text: "Good",
          links: [
            { uri: "https://example.com/guide", displayText: "Guide" },
            { uri: "https://www.youtube.com/watch?v=x", displayText: "Video", video: true },
          ],
        },
      },
      { questionId: "grid-0", title: "Meals [Lunch]", values: ["Sat"] },
      { questionId: "grid-1", title: "Meals [Dinner]", values: ["Sun"] },
      { questionId: "gone", values: ["Old"] },
    ];
    expect((await call(connection(), "list_responses", { formId: "f" })).items[0].answers).toEqual(expected);
    expect((await call(connection(), "get_response", { formId: "f", responseId: "r0" })).answers).toEqual(expected);
  });

  it("leaves answers out from the end of a response that fits no cap, and get_response reads them by id", async () => {
    const ids = Array.from({ length: 400 }, (_, index) => `q${index}`);
    const response = responseOf(
      "r0",
      [...ids].reverse().map((id) => textAnswer(id, "日".repeat(2_500))),
    );
    serve(
      {
        formId: "f",
        items: ids.map((id) => ({
          itemId: id,
          title: id,
          questionItem: { question: { questionId: id, textQuestion: {} } },
        })),
      },
      (request) => {
        const wanted = request.url.pathname.endsWith("/responses") ? undefined : response;
        return (
          wanted ?? {
            responses: [
              responseOf(
                "r0",
                ids.map((id) => textAnswer(id, "日".repeat(1_000))),
              ),
            ],
          }
        );
      },
    );
    const read = await call(connection(), "get_response", { formId: "f", responseId: "r0" });
    const kept = read.answers.map((answer: any) => answer.questionId);
    expect(kept.length).toBeGreaterThan(0);
    expect([...kept, ...read.omittedQuestionIds]).toEqual(ids);
    expect(read.truncated).toContain("answers[]");
    const rest = await call(connection(), "get_response", {
      formId: "f",
      responseId: "r0",
      questionIds: read.omittedQuestionIds.slice(0, 10),
    });
    expect(rest.answers.map((answer: any) => answer.questionId)).toEqual(read.omittedQuestionIds.slice(0, 10));
    expect(rest.answers.every((answer: any) => answer.values[0] === "日".repeat(2_500))).toBe(true);
    expect(rest).not.toHaveProperty("omittedQuestionIds");

    const listed = await call(connection(), "list_responses", { formId: "f" });
    const shown = listed.items[0].answers.map((answer: any) => answer.questionId);
    expect(shown.length).toBeGreaterThan(0);
    expect([...shown, ...listed.items[0].omittedQuestionIds]).toEqual(ids);
    expect(listed.items[0].answers[0].values[0]).toBe(cutText("日".repeat(1_000), 200, LIST_REMEDY));
    expect(listed.truncated).toEqual(expect.arrayContaining(["items[].answers[]", "items[].answers[].values[]"]));
  });
});

describe("forms reports what a batch made, inside one result", () => {
  beforeEach(() => {
    installOwnedTransport();
  });

  const batch = () =>
    call(connection(), "batch_update_form", {
      formId: "form-1",
      requiredRevisionId: "00000049",
      requests: [{ createItem: { item: { title: "Grid", questionGroupItem: {} }, location: { index: 0 } } }],
    });

  function replying(replies: unknown[]) {
    harness.route = () => ({ body: { writeControl: { requiredRevisionId: "00000050" }, replies } });
  }

  it("names each created item and its question ids, and nothing for a reply that created none", async () => {
    replying([{ createItem: { itemId: "i1", questionId: ["q1", "q2"] } }, {}, { createItem: { itemId: "i2" } }]);
    expect(await batch()).toEqual({
      formId: "form-1",
      revisionId: "00000050",
      replies: [
        { createdItemId: "i1", createdQuestionIds: ["q1", "q2"] },
        {},
        { createdItemId: "i2", createdQuestionIds: [] },
      ],
    });
  });

  it("returns a reply whole up to the result budget, then drops question ids, then keeps only counts", async () => {
    const created = (itemId: string, questions: number, last = "") => ({
      createItem: {
        itemId,
        questionId: [...Array.from({ length: questions }, (_, index) => `q${index}`), ...(last ? [last] : [])],
      },
    });
    replying([created("i", 0, "x")]);
    const base = bytesOf(await batch()) - 1;
    replying([created("i", 0, "x".repeat(BUDGET - base))]);
    const whole = await batch();
    expect(bytesOf(whole)).toBe(BUDGET);
    expect(whole.replies).toEqual([{ createdItemId: "i", createdQuestionIds: ["x".repeat(BUDGET - base)] }]);
    expect(whole).not.toHaveProperty("truncated");
    replying([created("i", 0, "x".repeat(BUDGET - base + 1))]);
    const idsOnly = await batch();
    expect(idsOnly).toMatchObject({ truncated: ["replies[].createdQuestionIds"], replies: [{ createdItemId: "i" }] });
    expect(idsOnly.replies[0]).not.toHaveProperty("createdQuestionIds");
    expect(idsOnly.note).toMatch(/^The batch applied\..*get_form/);

    replying([created("i", 50_000)]);
    const idsBase = bytesOf(await batch()) - 1;
    replying([created("i".repeat(BUDGET - idsBase), 50_000)]);
    const fitting = await batch();
    expect(bytesOf(fitting)).toBe(BUDGET);
    expect(fitting.truncated).toEqual(["replies[].createdQuestionIds"]);
    replying([created("i".repeat(BUDGET - idsBase + 1), 50_000)]);
    const counts = await batch();
    expect(counts).toMatchObject({ replies: [], replyCount: 1, createdItemCount: 1, truncated: ["replies[]"] });
    expect(counts.note).toMatch(/^The batch applied\..*get_form/);
  });
});

describe("get_form pages move forward through every item and row, inside one result", () => {
  const big = (itemId: string) => ({
    ...choiceItem(
      itemId,
      Array.from({ length: 100 }, (_, index) => `${index} ${"選".repeat(400)}`),
      "問".repeat(3_000),
    ),
  });
  const rows = (count: number) => Array.from({ length: count }, (_, index) => `${index} ${"列".repeat(150)}`);

  async function pages(form: unknown): Promise<any[]> {
    serve(form);
    const connector = connection();
    const all: any[] = [];
    let cursor: string | undefined;
    do {
      const page = await resolved(call(connector, "get_form", { formId: "f", ...(cursor ? { cursor } : {}) }));
      expect(bytesOf(page)).toBeLessThanOrEqual(BUDGET);
      all.push(page);
      cursor = page.page.nextCursor;
      expect(all.length).toBeLessThan(50);
    } while (cursor);
    return all;
  }
  const gridParts = (all: any[], itemId: string) =>
    all.flatMap((page) => page.items.filter((item: any) => item.itemId === itemId));

  it("ends a page at a grid cut short, and continues inside it with only what places its rows", async () => {
    const all = await pages({
      formId: "f",
      revisionId: "1",
      items: [
        { ...gridItem("grid", ["A", "B"], rows(750)), description: "Pick" },
        { itemId: "after", textItem: {} },
      ],
    });
    const parts = gridParts(all, "grid");
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.flatMap((part) => part.questions.map((question: any) => question.questionId))).toEqual(
      Array.from({ length: 750 }, (_, index) => `grid-${index}`),
    );
    expect(parts[0]).toMatchObject({ description: "Pick", options: ["A", "B"], gridType: "checkbox" });
    for (const [index, part] of parts.slice(1).entries()) {
      expect(Object.keys(part).sort()).toEqual(["itemId", "kind", "questions", "questionsFrom", "title"]);
      expect(part.questionsFrom).toBe(
        parts.slice(0, index + 1).reduce((sum, earlier) => sum + earlier.questions.length, 0),
      );
    }
    for (const page of all.slice(0, -1)) {
      expect(page.items.at(-1).itemId).toBe("grid");
      expect(page.truncated).toContain("items[].questions[]");
    }
    expect(all.at(-1).items.map((item: any) => item.itemId)).toEqual(["grid", "after"]);
    expect(JSON.stringify(all)).not.toContain("moreQuestions");
  });

  it("stops a filling page 4 KiB short of the budget, room kept for its own fields and cursor", async () => {
    const textItem = (index: number, length: number) => ({
      itemId: `i${index}`,
      description: "d".repeat(length),
      textItem: {},
    });
    const form = (length: (index: number) => number) => ({
      formId: "f",
      revisionId: "1",
      items: Array.from({ length: 120 }, (_, index) => textItem(index, length(index))),
    });
    const [probe] = await pages(form(() => 1_900));
    const { page: _page, items: kept, ...header } = probe;
    const used =
      bytesOf({ ...header, items: [] }) + kept.reduce((sum: number, item: unknown) => sum + bytesOf(item) + 1, 0);
    const room = BUDGET - 4_096 - used;
    const next = bytesOf({ ...kept[0], itemId: `i${kept.length}` }) + 1;
    expect(room).toBeGreaterThanOrEqual(0);
    expect(room).toBeLessThan(next);
    const fitting = 1_900 - (next - room);
    for (const [length, count] of [
      [fitting, kept.length + 1],
      [fitting + 1, kept.length],
    ]) {
      serve(form((index) => (index === kept.length ? length! : 1_900)));
      expect((await call(connection(), "get_form", { formId: "f" })).items).toHaveLength(count!);
    }
  });

  it("measures the whole page, cursor included, and ends it early when a long cursor would not fit", async () => {
    const items = Array.from({ length: 120 }, (_, index) => ({
      itemId: `i${index}`,
      description: "d".repeat(1_900),
      textItem: {},
    }));
    const all = await pages({ formId: "f", revisionId: "r".repeat(10_000), items });
    expect(all[0].page.nextCursor.length).toBeGreaterThan(4_096);
    expect(all.length).toBeGreaterThan(1);
    expect(all.flatMap((page) => page.items.map((item: any) => item.itemId))).toEqual(items.map((item) => item.itemId));
  });

  it("cuts a lone grid with room for the longest cursor its page could carry", async () => {
    const all = await pages({
      formId: "f",
      revisionId: "r".repeat(10_013),
      items: [
        {
          itemId: "grid",
          title: "Grid",
          questionGroupItem: {
            grid: { columns: { type: "RADIO", options: [{ value: "A" }] } },
            questions: Array.from({ length: 3_100 }, (_, index) => ({ questionId: `r${index}`, rowQuestion: {} })),
          },
        },
        choiceItem(
          "after",
          Array.from({ length: 100 }, () => "o".repeat(300)),
        ),
      ],
    });
    expect(
      gridParts(all, "grid").flatMap((part) => part.questions.map((question: any) => question.questionId)),
    ).toEqual(Array.from({ length: 3_100 }, (_, index) => `r${index}`));
    expect(all[0].items).toHaveLength(1);
    expect(all.at(-1).items.at(-1).itemId).toBe("after");
  });

  it("refuses a grid that cannot fit one row on its page instead of handing back the cursor it began with", async () => {
    const form = (revisionLength: number) => ({
      formId: "f",
      revisionId: "r".repeat(revisionLength),
      items: [
        gridItem(
          "grid",
          ["A"],
          Array.from({ length: 400 }, () => "\u0001".repeat(300)),
        ),
      ],
    });
    serve(form(83_300));
    const tight = await call(connection(), "get_form", { formId: "f" });
    expect(tight.items[0].questions).toHaveLength(1);
    expect(tight.page.hasMore).toBe(true);
    serve(form(83_800));
    const stalled = await call(connection(), "get_form", { formId: "f" }).catch((error) => error);
    expect(stalled).toMatchObject({ code: "connector_call_failed", retryable: false });
    expect(stalled.message).toContain("Item 0 of this form cannot be projected inside one result");
  });

  it("refuses a cursor for a form that lost the items or rows it points into, even at the same revision", async () => {
    const twoBig = { formId: "f", revisionId: "7", items: [big("a"), big("b")] };
    serve(twoBig);
    const first = await call(connection(), "get_form", { formId: "f" });
    expect(first.items.map((item: any) => item.itemId)).toEqual(["a"]);
    serve({ ...twoBig, items: [big("a")] });
    expect(
      await resolved(call(connection(), "get_form", { formId: "f", cursor: first.page.nextCursor })),
    ).toMatchObject({
      items: [],
      page: { hasMore: false },
    });
    serve({ ...twoBig, items: [] });
    await expect(call(connection(), "get_form", { formId: "f", cursor: first.page.nextCursor })).rejects.toMatchObject({
      code: "conflict",
    });

    const grid = { formId: "f", revisionId: "7", items: [gridItem("grid", ["A"], rows(750))] };
    serve(grid);
    const part = await call(connection(), "get_form", { formId: "f" });
    const from = part.items[0].questions.length;
    expect(from).toBeLessThan(750);
    serve({ ...grid, items: [gridItem("grid", ["A"], rows(from + 1))] });
    const rest = await resolved(call(connection(), "get_form", { formId: "f", cursor: part.page.nextCursor }));
    expect(rest.items[0]).toMatchObject({ questionsFrom: from, questions: [{ questionId: `grid-${from}` }] });
    for (const shrunk of [[gridItem("grid", ["A"], rows(from))], []]) {
      serve({ ...grid, items: shrunk });
      await expect(call(connection(), "get_form", { formId: "f", cursor: part.page.nextCursor })).rejects.toMatchObject(
        {
          code: "conflict",
        },
      );
    }
  });
});

describe("list_responses continues only where its cursor says, on the page it names", () => {
  const big = (id: string) =>
    responseOf(
      id,
      Array.from({ length: 12 }, (_, index) => textAnswer(`q${index}`, "日".repeat(2_500))),
    );
  let googlePages: Record<string, unknown[] | string> = {};
  beforeEach(() => {
    googlePages = {};
    serve({ formId: "f", revisionId: "1" }, (request) => {
      const token = request.url.searchParams.get("pageToken") ?? "";
      const size = Number(request.url.searchParams.get("pageSize"));
      const rows = googlePages[token];
      const next = googlePages[`${token}>next`];
      return {
        responses: Array.isArray(rows) ? rows.slice(0, size) : [],
        ...(typeof next === "string" ? { nextPageToken: next } : {}),
      };
    });
  });
  const ids = (page: any) => page.items.map((item: any) => item.responseId);

  it("finishes Google's page after the last response returned, then moves to Google's next page by its token alone", async () => {
    googlePages = { "": ["r0", "r1", "r2"].map(big), ">next": "p2", p2: [big("r9")] };
    const connector = connection();
    const first = await call(connector, "list_responses", { formId: "f" });
    expect(ids(first)).toEqual(["r0", "r1"]);
    const second = await resolved(call(connector, "list_responses", { formId: "f", cursor: first.page.nextCursor }));
    expect(ids(second)).toEqual(["r2"]);
    expect(calls.at(-1)!.url.searchParams.has("pageToken")).toBe(false);
    const third = await resolved(call(connector, "list_responses", { formId: "f", cursor: second.page.nextCursor }));
    expect(ids(third)).toEqual(["r9"]);
    expect(calls.at(-1)!.url.searchParams.get("pageToken")).toBe("p2");
    expect(third.page).toEqual({ hasMore: false });
  });

  it("re-reads Google's page at the size it was first read, whatever limit the next call passes", async () => {
    googlePages = { "": ["r0", "r1", "r2", "r3"].map(big) };
    const connector = connection();
    const first = await call(connector, "list_responses", { formId: "f", limit: 4 });
    expect(ids(first)).toEqual(["r0", "r1"]);
    const next = await resolved(
      call(connector, "list_responses", { formId: "f", limit: 2, cursor: first.page.nextCursor }),
    );
    expect(calls.at(-1)!.url.searchParams.get("pageSize")).toBe("4");
    expect(ids(next)).toEqual(["r2", "r3"]);
  });

  it("keeps naming Google's page at its first size through every resume of it, whatever limit a later call passes", async () => {
    googlePages = { "": ["r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7"].map(big) };
    const connector = connection();
    const first = await call(connector, "list_responses", { formId: "f", limit: 6 });
    expect(ids(first)).toEqual(["r0", "r1"]);
    const second = await resolved(call(connector, "list_responses", { formId: "f", cursor: first.page.nextCursor }));
    expect(ids(second)).toEqual(["r2", "r3"]);
    const third = await resolved(call(connector, "list_responses", { formId: "f", cursor: second.page.nextCursor }));
    expect(calls.at(-1)!.url.searchParams.get("pageSize")).toBe("6");
    expect(ids(third)).toEqual(["r4", "r5"]);
    expect(third.page).toEqual({ hasMore: false });
  });

  it.each([
    ["grown", ["r0", "r1", "r2", "r3", "r4", "r5"]],
    ["shrunk after the anchor", ["r0", "r1", "r2", "r3"]],
  ])("refuses a page that came back %s", async (_case, refetched) => {
    googlePages = { "": ["r0", "r1", "r2", "r3", "r4"].map(big) };
    const connector = connection();
    const first = await call(connector, "list_responses", { formId: "f", limit: 10 });
    googlePages = { "": refetched.map(big) };
    await expect(
      call(connector, "list_responses", { formId: "f", limit: 10, cursor: first.page.nextCursor }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("fails the call when the form read fails, rather than list answers without their questions", async () => {
    harness.route = (request) =>
      request.url.pathname.includes("/responses")
        ? { body: request.url.pathname.endsWith("/responses") ? { responses: [big("r0")] } : big("r0") }
        : { status: 403, body: { error: { code: 403, status: "PERMISSION_DENIED", message: "No access" } } };
    for (const [tool, args] of [
      ["list_responses", { formId: "f" }],
      ["get_response", { formId: "f", responseId: "r0" }],
    ] as const) {
      const failure = await call(connection(), tool, args).catch((error) => error);
      expect(failure).toMatchObject({ code: "provider_permission_denied" });
    }
  });

  it("measures the whole page, cursor included, and ends it early when a long page token would not fit", async () => {
    const token = "T".repeat(10_000);
    const rows = Array.from({ length: 100 }, (_, index) =>
      responseOf(`r${index}`, [textAnswer("q0", "a".repeat(2_400))]),
    );
    googlePages = { "": [big("first")], ">next": token, [token]: rows };
    const connector = connection();
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await resolved(
        call(connector, "list_responses", { formId: "f", limit: 100, ...(cursor ? { cursor } : {}) }),
      );
      expect(bytesOf(page)).toBeLessThanOrEqual(BUDGET);
      seen.push(...ids(page));
      cursor = page.page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(["first", ...rows.map((row) => row.responseId)]);
  });

  it("stops a filling page 4 KiB short of the budget, room kept for its own fields and cursor", async () => {
    const response = (index: number, length: number) =>
      responseOf(`r${String(index).padStart(2, "0")}`, [textAnswer("q0", "a".repeat(length))]);
    const page = (length: (index: number) => number) => {
      googlePages = { "": Array.from({ length: 100 }, (_, index) => response(index, length(index))) };
    };
    page(() => 2_000);
    const probe = await call(connection(), "list_responses", { formId: "f", limit: 100 });
    const estimate = bytesOf({ formId: "f", responses: [], page: { hasMore: true, nextCursor: null } });
    const used = estimate + probe.items.reduce((sum: number, item: unknown) => sum + bytesOf(item) + 1, 0);
    const room = BUDGET - 4_096 - used;
    expect(probe.items.length).toBeLessThan(100);
    expect(room).toBeGreaterThanOrEqual(0);
    expect(room).toBeLessThan(bytesOf(probe.items[0]) + 1);
    const fitting = 2_000 - (bytesOf(probe.items[0]) + 1 - room);
    for (const [length, count] of [
      [fitting, probe.items.length + 1],
      [fitting + 1, probe.items.length],
    ]) {
      page((index) => (index === probe.items.length ? length! : 2_000));
      expect((await call(connection(), "list_responses", { formId: "f", limit: 100 })).items).toHaveLength(count!);
    }
  });
});

describe("forms cursors are this tool's own, for these arguments, and carry no sent secret", () => {
  const big = (id: string) =>
    responseOf(
      id,
      Array.from({ length: 12 }, (_, index) => textAnswer(`q${index}`, "日".repeat(2_500))),
    );
  const pagedForm = (revisionId = "7") => ({
    formId: "f",
    revisionId,
    items: ["a", "b"].map((itemId) =>
      choiceItem(
        itemId,
        Array.from({ length: 100 }, () => "選".repeat(300)),
        "問".repeat(2_000),
      ),
    ),
  });

  async function issued(tool: "get_form" | "list_responses", args: Record<string, unknown>) {
    const page = await call(connection(), tool, args);
    expect(page.page.nextCursor).toEqual(expect.any(String));
    return { page, claims: cursorClaims(page.page.nextCursor) };
  }

  beforeEach(() => {
    serve(pagedForm(), () => ({ responses: ["r0", "r1", "r2"].map(big) }));
  });

  it.each<[string, (claims: Record<string, unknown>) => Record<string, unknown>]>([
    ["an extra key", (claims) => ({ ...claims, x: 1 })],
    ["a missing key", ({ r: _r, ...claims }) => claims],
    ["a renamed key", ({ r, ...claims }) => ({ ...claims, x: r })],
    ["another form's digest", (claims) => ({ ...claims, d: "AAAAAAAAAAAAAAAAAAAAAA" })],
    ["a negative item", (claims) => ({ ...claims, i: -1 })],
    ["a fractional item", (claims) => ({ ...claims, i: 0.5 })],
    ["a negative row", (claims) => ({ ...claims, q: -1 })],
    ["a numeric revision", (claims) => ({ ...claims, r: 7 })],
  ])("get_form refuses a signed cursor with %s", async (_case, alter) => {
    const { claims } = await issued("get_form", { formId: "f" });
    const accepted = await resolved(
      call(connection(), "get_form", { formId: "f", cursor: await signedCursor("get_form", { formId: "f" }, claims) }),
    );
    expect(accepted.items.map((item: any) => item.itemId)).toEqual(["b"]);
    const sent = calls.length;
    await expect(
      call(connection(), "get_form", {
        formId: "f",
        cursor: await signedCursor("get_form", { formId: "f" }, alter(claims)),
      }),
    ).rejects.toMatchObject({
      code: "invalid_args",
      message: expect.stringContaining("Pass page.nextCursor back unchanged"),
    });
    expect(calls.length - sent).toBeLessThanOrEqual(1);
  });

  it.each<[string, (claims: Record<string, unknown>) => Record<string, unknown>]>([
    ["an extra key", (claims) => ({ ...claims, x: 1 })],
    ["a missing key", ({ h: _h, ...claims }) => claims],
    ["a renamed key", ({ h, ...claims }) => ({ ...claims, x: h })],
    ["another filter's digest", (claims) => ({ ...claims, d: "AAAAAAAAAAAAAAAAAAAAAA" })],
    ["a numeric page token", (claims) => ({ ...claims, t: 1 })],
    ["an anchor without a fingerprint", (claims) => ({ ...claims, h: null })],
    ["a fingerprint without an anchor", (claims) => ({ ...claims, a: null })],
    ["an empty anchor", (claims) => ({ ...claims, a: "" })],
    ["a numeric fingerprint", (claims) => ({ ...claims, h: 1 })],
    ["a page size of 0", (claims) => ({ ...claims, n: 0 })],
    ["a page size of 101", (claims) => ({ ...claims, n: 101 })],
    ["a fractional page size", (claims) => ({ ...claims, n: 2.5 })],
  ])("list_responses refuses a signed cursor with %s", async (_case, alter) => {
    const { claims } = await issued("list_responses", { formId: "f" });
    expect(claims).toMatchObject({ t: null, a: "r1", n: 25 });
    const accepted = await resolved(
      call(connection(), "list_responses", {
        formId: "f",
        cursor: await signedCursor("list_responses", { formId: "f" }, { ...claims, n: 100 }),
      }),
    );
    expect(calls.at(-1)!.url.searchParams.get("pageSize")).toBe("100");
    expect(accepted.items.map((item: any) => item.responseId)).toEqual(["r2"]);
    await expect(
      call(connection(), "list_responses", {
        formId: "f",
        cursor: await signedCursor("list_responses", { formId: "f" }, alter(claims)),
      }),
    ).rejects.toMatchObject({
      code: "invalid_args",
      message: expect.stringContaining("Pass page.nextCursor back unchanged"),
    });
  });

  it("refuses a cursor carried to another form, filter or tool", async () => {
    const connector = connection();
    const formCursor = (await call(connector, "get_form", { formId: "f" })).page.nextCursor;
    const listed = await call(connector, "list_responses", { formId: "f", submittedAfter: "2026-10-01T00:00:00Z" });
    const listCursor = listed.page.nextCursor;
    const sent = calls.length;
    for (const args of [
      { formId: "f", submittedAfter: "2026-10-02T00:00:00Z", cursor: listCursor },
      { formId: "f", cursor: listCursor },
      { formId: "g", submittedAfter: "2026-10-01T00:00:00Z", cursor: listCursor },
      { formId: "f", cursor: formCursor },
    ])
      await expect(call(connector, "list_responses", args)).rejects.toMatchObject({ code: "invalid_args" });
    expect(calls).toHaveLength(sent);
    for (const args of [
      { formId: "f", cursor: listCursor },
      { formId: "g", cursor: formCursor },
    ])
      await expect(call(connector, "get_form", args)).rejects.toMatchObject({ code: "invalid_args" });
    expect(
      (
        await call(connector, "list_responses", {
          formId: "f",
          submittedAfter: "2026-10-01T00:00:00Z",
          limit: 3,
          cursor: listCursor,
        })
      ).items.map((item: any) => item.responseId),
    ).toEqual(["r2"]);
  });

  it("names a clean revision and response id in its cursor as they are", async () => {
    expect((await issued("get_form", { formId: "f" })).claims).toMatchObject({ i: 1, q: 0, r: "7" });
    expect((await issued("list_responses", { formId: "f" })).claims).toMatchObject({ a: "r1" });
  });

  it("carries no sent secret Google echoes in a revision or response id, and still continues", async () => {
    serve(pagedForm(`rev-${SECRET}`), () => ({ responses: ["r0", `r1-${SECRET}`, "r2"].map(big) }));
    for (const [tool, next] of [
      ["get_form", (page: any) => page.items.map((item: any) => item.itemId)],
      ["list_responses", (page: any) => page.items.map((item: any) => item.responseId)],
    ] as const) {
      const ctx = sentSecretContext();
      const connector = connection();
      const first = await call(connector, tool, { formId: "f" }, ctx);
      const text = cursorText(first.page.nextCursor);
      for (let start = 0; start + 5 <= SECRET.length; start += 1)
        expect(text).not.toContain(SECRET.slice(start, start + 5));
      expect(next(await resolved(call(connector, tool, { formId: "f", cursor: first.page.nextCursor }, ctx)))).toEqual(
        tool === "get_form" ? ["b"] : ["r2"],
      );
    }
  });

  it("refuses a Google page token that echoes a sent secret instead of putting it in a cursor", async () => {
    serve({ formId: "f" }, () => ({
      responses: [responseOf("r0", [textAnswer("q0", "Yes")])],
      nextPageToken: `next-${SECRET}`,
    }));
    await expect(call(connection(), "list_responses", { formId: "f" }, sentSecretContext())).rejects.toMatchObject({
      code: "connector_call_failed",
      message: expect.stringContaining("withheld response page token"),
    });
  });
});

describe("create_form advises looking before creating again only when a create may have landed", () => {
  beforeEach(() => {
    installOwnedTransport();
  });
  const advice = "create_form makes a new form on every call";

  it.each<[string, () => GoogleReplyLike]>([
    ["no answer arrived", () => ({ network: true })],
    [
      "Google failed after receiving it",
      () => ({ status: 503, body: { error: { code: 503, status: "UNAVAILABLE", message: "Busy" } } }),
    ],
    [
      "it was redirected",
      () => ({ status: 302, body: {}, headers: { Location: "https://forms.googleapis.com/v1/forms" } }),
    ],
    ["the reply broke", () => ({ payload: "{not json", contentType: "application/json" })],
    [
      "Google refused the credentials",
      () => ({ status: 401, body: { error: { code: 401, status: "UNAUTHENTICATED", message: "Expired" } } }),
    ],
  ])("advises it when %s, and keeps the failure not retryable", async (_case, reply) => {
    harness.route = reply;
    const failure = await call(connection(), "create_form", { title: "Signup", documentTitle: "Signup 2026" }).catch(
      (error) => error,
    );
    expect(failure).toMatchObject({ retryable: false });
    expect(failure.message).toContain(advice);
    expect(failure.message).toContain('look for "Signup 2026"');
  });

  it.each<[string, () => GoogleReplyLike]>([
    [
      "Google refused it",
      () => ({ status: 403, body: { error: { code: 403, status: "PERMISSION_DENIED", message: "No" } } }),
    ],
    ["it was never sent", () => ({ status: 200, body: { formId: "never" } })],
  ])("does not advise it when %s", async (name, reply) => {
    harness.route = reply;
    if (name === "it was never sent")
      vi.mocked(globalThis.fetch).mockImplementationOnce(async () => {
        throw new TypeError("fetch failed: connection reset");
      });
    const failure = await call(connection(), "create_form", { title: "Signup" }).catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).not.toContain(advice);
    expect(calls.filter((request) => request.url.pathname.endsWith("/forms"))).toHaveLength(
      name === "it was never sent" ? 0 : 1,
    );
  });

  it("advises it for any phase that is neither refused nor never sent, a phase named later included", async () => {
    harness.route = () => ({ status: 403, body: { error: { code: 403, status: "PERMISSION_DENIED", message: "No" } } });
    vi.mocked(googleOutcomeOf).mockImplementationOnce(() => ({ dispatched: true, phase: "named-later" as never }));
    try {
      const failure = await call(connection(), "create_form", { title: "Signup" }).catch((error) => error);
      expect(failure).toMatchObject({ retryable: false });
      expect(failure.message).toContain(`${advice}: look for "Signup"`);
    } finally {
      vi.mocked(googleOutcomeOf).mockReset();
    }
  });
});
type GoogleReplyLike = NonNullable<ReturnType<typeof harness.route>>;
