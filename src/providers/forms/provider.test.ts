import { beforeEach, describe, expect, it, vi } from "vitest";
import { googleHarness } from "../../../test/fixtures/google-provider.js";
import { createMetaTools } from "../../meta-tools.js";
import { makeRegistry } from "../../../test/helpers.js";
import { forms } from "./index.js";
import { installOwnedTransport } from "../../../test/fixtures/owned-transport.js";
import { jsonBytes, RESULT_BUDGET_BYTES } from "../_shared/google/result-size.js";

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
