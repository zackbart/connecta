import { Validator } from "@cfworker/json-schema";
import { describe, expect, it } from "vitest";
import {
  boundedDiscoveryText,
  CATALOG_SEARCH_RESULT_SCHEMA,
  CatalogService,
  MAX_DESCRIBE_DESCRIPTION_BYTES,
} from "../src/catalog-service.js";
import {
  compactDiscoverySchema,
  compactSchema,
  discoverySummary,
  MAX_COMPACT_DISCOVERY_SCHEMA_BYTES,
  MAX_INPUT_TEXT_PER_CATALOG,
  MAX_INPUT_TEXT_PER_TOOL,
  SEARCH_SYNONYMS,
} from "../src/catalog.js";
import { api } from "../src/connectors/api.js";
import { ConnectorCallError } from "../src/errors.js";
import { buildSandboxProviders, createExecuteTool } from "../src/execute.js";
import {
  createMetaTools,
  MAX_DISCOVERY_RESULT_BYTES,
  MAX_INLINE_DISCOVERY_BYTES,
  MAX_SEARCH_LIMIT,
} from "../src/meta-tools.js";
import {
  operationVocabularyMatches,
  registerConnectorVocabulary,
  registerOperationVocabulary,
  registerSearchSynonyms,
} from "../src/operation-vocabulary.js";
import type { Connector, ToolDef } from "../src/types.js";
import { connectorWith } from "./fixtures/connectors.js";
import { scriptedExecutor } from "./fixtures/misc.js";
import { BASE, connectorIds, textOf, toolsByConnector, type SearchResult } from "./fixtures/meta-tools.js";
import { calcConnector, makeRegistry, remoteConnector, required, silentLogger } from "./helpers.js";
import { fixture as overflowFixture } from "../src/providers/overflow/fixtures.js";
import { fixture as ccbFixture } from "../src/providers/ccb/fixtures.js";
import { fixture as granolaFixture } from "../src/providers/granola/fixtures.js";
import { fixture as stripeFixture } from "../src/providers/stripe/fixtures.js";
import { fixture as vercelFixture } from "../src/providers/vercel/fixtures.js";
import { fixture as cloudflareFixture } from "../src/providers/cloudflare/fixtures.js";
import {
  HATCH_QUERIES,
  LABELLED_QUERIES,
  lookalikeConnectors,
  queryHalf,
  rankingScore,
} from "./fixtures/search-quality.js";
import { providerFixtures } from "./providers.generated.js";

function expectStructurallyCompleteTypeShape(text: string): void {
  const pairs = new Map([
    ["}", "{"],
    ["]", "["],
    [")", "("],
  ]);
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const char of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[" || char === "(") {
      stack.push(char);
    } else {
      const opener = pairs.get(char);
      if (opener) expect(stack.pop()).toBe(opener);
    }
  }
  expect(inString).toBe(false);
  expect(stack).toEqual([]);
  expect(text).not.toContain("\uFFFD");
}

const FLOOR = { tune: { mrr: 0.87, top3: 28 }, heldOut: { mrr: 0.84, top3: 38 } };

describe("description summaries", () => {
  it("takes the first complete sentence, extends it to 40 characters and caps it at 160", () => {
    const long = "word ".repeat(60).trim();
    expect(discoverySummary("List invoices.")).toEqual({ text: "List invoices.", truncated: false });
    expect(discoverySummary("List invoices for one customer, newest first. Pages by cursor.")).toEqual({
      text: "List invoices for one customer, newest first.",
      truncated: true,
    });
    expect(discoverySummary("List invoices. Pages by cursor, newest first. Never drafts.")).toEqual({
      text: "List invoices. Pages by cursor, newest first.",
      truncated: true,
    });
    expect(discoverySummary("Short. Also short.")).toEqual({ text: "Short. Also short.", truncated: false });
    expect(discoverySummary("List invoices for one customer, newest first.").truncated).toBe(false);
    expect(discoverySummary("Filter by field, e.g. status or owner in the U.S. region only. Then page.").text).toBe(
      "Filter by field, e.g. status or owner in the U.S. region only.",
    );
    expect(discoverySummary("List invoices for one customer newest first\n\nArgs: customer").text).toBe(
      "List invoices for one customer newest first",
    );
    expect(discoverySummary("  List  invoices\n for one customer, newest first.  ").text).toBe(
      "List invoices for one customer, newest first.",
    );
    const cut = discoverySummary(long);
    expect(cut.truncated).toBe(true);
    expect(cut.text.length).toBeLessThanOrEqual(160);
    expect(cut.text.endsWith("word…")).toBe(true);
    const emoji = discoverySummary("😀".repeat(200));
    expect(emoji.truncated).toBe(true);
    expect(emoji.text.length).toBeLessThanOrEqual(160);
    expect(emoji.text).not.toMatch(/[\uD800-\uDBFF]…$/);
  });

  it("fits every maintained description, flags each cut and keeps the index on the full text", async () => {
    let cuts = 0;
    for (const fixture of Object.values(providerFixtures)) {
      const connector = fixture.create(fixture.name);
      const mt = createMetaTools(makeRegistry([connector]), BASE);
      const summaries = textOf(
        await mt.searchTools({ connector: fixture.name, query: "", limit: 100 }),
      ) as SearchResult;
      const full = textOf(
        await mt.searchTools({ connector: fixture.name, query: "", limit: 100, fullDescriptions: true }),
      ) as SearchResult;
      expect(full.tools.every((tool) => tool.descriptionTruncated === undefined)).toBe(true);
      summaries.tools.forEach((tool, index) => {
        const description = tool.description ?? "";
        if (tool.classification === "write" && tool.callable !== false) {
          expect(tool.descriptionTruncated, tool.address).toBeUndefined();
          expect(description, tool.address).toBe(full.tools[index]!.description ?? "");
          return;
        }
        expect(description.length, tool.address).toBeLessThanOrEqual(160);
        expect(description.length, tool.address).toBeGreaterThan(0);
        if (!tool.descriptionTruncated) return;
        cuts += 1;
        expect(full.tools[index]!.description!.length, tool.address).toBeGreaterThan(description.length);
      });
    }
    expect(cuts).toBeGreaterThanOrEqual(58);
    const conn = connectorWith({
      id: "desk",
      kind: "api",
      tools: [
        {
          name: "list_tickets",
          description: "List tickets in one queue, newest ticket first. Quarantined ones are hidden.",
          annotations: { readOnlyHint: true },
        },
      ],
    });
    const page = textOf(
      await createMetaTools(makeRegistry([conn]), BASE).searchTools({ query: "quarantined" }),
    ) as SearchResult;
    expect(page.tools[0]).toMatchObject({
      address: "desk.list_tickets",
      description: "List tickets in one queue, newest ticket first.",
      descriptionTruncated: true,
    });
  });

  it("never cuts a write's description on a search page, ending the page before the budget would", async () => {
    const utf8 = (text: string | undefined) => new TextEncoder().encode(text ?? "").length;
    const precondition = "Before deactivating a person, first call transfer_resources to move what they own.";
    const deactivate = `Deactivate a directory account so the person can no longer sign in. ${"Audit records are kept. ".repeat(20)}${precondition}`;
    const half = (subject: string) =>
      `Deactivate one ${subject} with everything in it. ${"x".repeat(17 * 1024)} ${precondition}`;
    const oversized = `Deactivate one archive with its whole history. ${"y".repeat(MAX_DESCRIBE_DESCRIPTION_BYTES)} ${precondition}`;
    const tools: ToolDef[] = [
      { name: "deactivate_user", description: deactivate, annotations: { destructiveHint: true } },
      { name: "deactivate_team", description: half("team"), annotations: { destructiveHint: true } },
      { name: "deactivate_group", description: half("group"), annotations: { destructiveHint: true } },
      { name: "deactivate_device", description: `Deactivate one device. ${"Details. ".repeat(40)}` },
      { name: "deactivate_archive", description: oversized, annotations: { destructiveHint: true } },
      {
        name: "deactivate_report",
        description: `Report deactivated accounts, newest first. ${"Filters follow. ".repeat(20)}`,
        annotations: { readOnlyHint: true },
      },
    ];
    const conn = connectorWith({ id: "directory", kind: "api", tools });
    const registry = makeRegistry([conn]);
    const mt = createMetaTools(registry, BASE);
    const pages: SearchResult[] = [];
    for (let offset: number | undefined = 0; offset !== undefined;) {
      const page = textOf(
        await mt.searchTools({ query: "deactivate", connector: "directory", offset }),
      ) as SearchResult & { nextOffset?: number };
      pages.push(page);
      offset = page.nextOffset;
    }
    const byName = new Map(tools.map((tool) => [tool.name, tool.description]));
    for (const page of pages) {
      const writes = page.tools.filter((tool) => tool.classification === "write");
      for (const tool of writes) {
        expect(tool.description, tool.address).toBe(byName.get(tool.name));
        expect(tool.descriptionTruncated, tool.address).toBeUndefined();
      }
      const bytes = writes.reduce((total, tool) => total + utf8(tool.description), 0);
      if (bytes > MAX_DESCRIBE_DESCRIPTION_BYTES) expect(page.tools.length, "an oversized write stands alone").toBe(1);
    }
    expect(pages.flatMap((page) => page.tools.map((tool) => tool.name)).sort()).toEqual(
      tools.map((tool) => tool.name).sort(),
    );
    const pageOf = (name: string) => pages.findIndex((page) => page.tools.some((tool) => tool.name === name));
    expect(pageOf("deactivate_team")).not.toBe(pageOf("deactivate_group"));
    expect(pages[pageOf("deactivate_archive")]!.tools.map((tool) => tool.name)).toEqual(["deactivate_archive"]);
    expect(pages[0]!.hasMore).toBe(true);
    const report = pages.flatMap((page) => page.tools).find((tool) => tool.name === "deactivate_report");
    expect(report).toMatchObject({
      classification: "read",
      description: "Report deactivated accounts, newest first.",
      descriptionTruncated: true,
    });
    expect(textOf(await mt.searchTools({ query: "deactivate", connector: "directory" }))).toEqual(pages[0]);
    const unabridged: SearchResult["tools"] = [];
    for (let offset: number | undefined = 0; offset !== undefined;) {
      const page = textOf(
        await mt.searchTools({ query: "deactivate", connector: "directory", fullDescriptions: true, offset }),
      ) as SearchResult & { nextOffset?: number };
      unabridged.push(...page.tools);
      offset = page.nextOffset;
    }
    expect(unabridged.map((tool) => tool.description).sort()).toEqual(tools.map((tool) => tool.description).sort());

    const program = (await createExecuteTool(
      registry,
      BASE,
      {
        async execute(_code, providers) {
          const connecta = providers.find((provider) => provider.name === "connecta")!.fns;
          return { result: await required(connecta.search)({ query: "deactivate", connector: "directory" }) };
        },
      },
      silentLogger,
    )({ code: "async () => null" })) as { content: { text: string }[] };
    const view = (rows: SearchResult["tools"]) => rows.map(({ name, description }) => ({ name, description }));
    expect(view((JSON.parse(program.content[0]!.text) as { result: SearchResult }).result.tools)).toEqual(
      view(pages[0]!.tools),
    );

    const refused = textOf(await mt.callTool({ address: "directory.deactivate_user", args: { userId: "u_1" } })) as {
      error: { code: string; message: string };
    };
    expect(refused.error.code).toBe("destructive_tool_requires_approval");
    expect(refused.error.message).toContain("call_destructive_tool");
    expect(refused.error.message).toContain(deactivate);
  });

  it("describes full text by default, within one budget per call", async () => {
    const big = "x".repeat(MAX_DESCRIBE_DESCRIPTION_BYTES - 100);
    const conn = connectorWith({
      id: "desk",
      kind: "api",
      tools: [
        {
          name: "long",
          description: `Read one ticket with everything on it. ${"Details follow in full. ".repeat(40)}`,
          annotations: { readOnlyHint: true },
        },
        {
          name: "huge",
          description: `Read one huge ticket with its whole history. ${big}`,
          annotations: { readOnlyHint: true },
        },
        {
          name: "next",
          description: `Read the next ticket in a queue. ${"More. ".repeat(40)}`,
          annotations: { readOnlyHint: true },
        },
      ],
    });
    const service = new CatalogService(makeRegistry([conn]), BASE);
    const [one] = await service.describe({ addresses: ["desk.long"] });
    expect(one?.description?.length).toBeGreaterThan(240);
    expect(one?.descriptionTruncated).toBeUndefined();
    const batch = await service.describe({ addresses: ["desk.long", "desk.huge", "desk.next"] });
    expect(batch[0]?.descriptionTruncated).toBeUndefined();
    expect(batch[1]).toMatchObject({
      description: "Read one huge ticket with its whole history.",
      descriptionTruncated: true,
    });
    expect(batch[2]?.descriptionTruncated).toBeUndefined();
    expect(await service.describe({ addresses: ["desk.long", "desk.huge", "desk.next"] })).toEqual(batch);
    const unabridged = await service.describe({
      addresses: ["desk.long", "desk.huge", "desk.next"],
      fullDescriptions: true,
    });
    expect(unabridged.every((entry) => entry.descriptionTruncated === undefined)).toBe(true);
    expect(unabridged[1]?.description?.length).toBeGreaterThan(MAX_DESCRIBE_DESCRIPTION_BYTES - 100);
  });

  it("bounds full descriptions by the budget and fallback summaries by their own allowance", async () => {
    const utf8 = (text: string | undefined) => new TextEncoder().encode(text ?? "").length;
    for (const unit of ["x", "€"]) {
      const description = unit.repeat(Math.floor(MAX_DESCRIBE_DESCRIPTION_BYTES / utf8(unit)));
      const tools = Array.from({ length: 100 }, (_, index) => ({
        name: `tool_${index}`,
        description,
        annotations: { readOnlyHint: true },
      }));
      const conn = connectorWith({ id: "desk", kind: "api", tools });
      const entries = await new CatalogService(makeRegistry([conn]), BASE).describe({
        addresses: tools.map((tool) => `desk.${tool.name}`),
      });
      const full = entries.filter((entry) => entry.descriptionTruncated === undefined);
      const summaries = entries.filter((entry) => entry.descriptionTruncated === true);
      expect(full.length).toBe(1);
      expect(full.reduce((total, entry) => total + utf8(entry.description), 0)).toBeLessThanOrEqual(
        MAX_DESCRIBE_DESCRIPTION_BYTES,
      );
      expect(summaries.length).toBe(99);
      for (const entry of summaries) {
        expect(entry.description!.length).toBeGreaterThan(0);
        expect(entry.description!.length).toBeLessThanOrEqual(160);
        expect(utf8(entry.description)).toBeLessThanOrEqual(480);
      }
    }
  });
});

describe("recovery when describe fails", () => {
  it("classifies and bounds catalog failures without call-path detail", async () => {
    const unavailable: Connector = connectorWith({
      id: "billing",
      kind: "api",
      tools: async () => {
        throw new ConnectorCallError("unavailable", `Upstream unavailable. ${"x".repeat(1_000)}`, {
          retryAfterMs: 30_000,
        });
      },
      call: async () => null,
    });
    const [entry] = await new CatalogService(makeRegistry([unavailable]), BASE).describe({
      addresses: ["billing.read"],
    });
    const details = required(required(entry).errorDetails);
    expect(details).toMatchObject({
      code: "unavailable",
      retryable: true,
      retryAfterMs: 30_000,
    });
    expect(Object.keys(details).sort()).toEqual(["code", "message", "retryAfterMs", "retryable"]);
    expect(Buffer.byteLength(details.message)).toBeLessThanOrEqual(515);
    expect(required(entry).error).toBe(details.message);
  });

  it("clamps several hostile misses without discarding successful descriptions", async () => {
    const unavailable: Connector = connectorWith({
      id: "billing",
      kind: "api",
      tools: async () => {
        throw new Error("catalog is unreachable");
      },
      call: async () => null,
    });
    const hostile = Array.from({ length: 6 }, (_, index) =>
      index < 2
        ? `ghost${index}.${"x".repeat(50_000)}`
        : index < 4
          ? `calc.${"y".repeat(50_000)}${index}`
          : `billing.${"z".repeat(50_000)}${index}`,
    );
    const addresses = [hostile[0]!, "calc.add", ...hostile.slice(1), "calc.add"];
    const described = await new CatalogService(makeRegistry([calcConnector, unavailable]), BASE).describe({
      addresses,
    });

    expect(described).toHaveLength(addresses.length);
    expect(required(described[1])).toMatchObject({
      address: "calc.add",
      name: "add",
    });
    expect(required(described[1]).inputSchema).toBeDefined();
    expect(required(described[7])).toEqual(required(described[1]));
    for (const index of [0, 2, 3, 4, 5, 6]) {
      const failure = required(described[index]);
      expect(failure.address).not.toBe(addresses[index]);
      expect(failure.address.endsWith("…")).toBe(true);
      expect(Buffer.byteLength(failure.address)).toBeLessThanOrEqual(515);
      expect(Buffer.byteLength(required(failure.error))).toBeLessThanOrEqual(560);
      expect(Buffer.byteLength(required(failure.errorDetails).message)).toBeLessThanOrEqual(560);
    }
    expect(Buffer.byteLength(JSON.stringify(described))).toBeLessThan(MAX_DISCOVERY_RESULT_BYTES);
  });
});

describe("search_tools", () => {
  it("does not turn a non-empty Unicode-only query into a browse", async () => {
    const query = "界".repeat(80);
    const parsed = textOf(
      await createMetaTools(makeRegistry([calcConnector, remoteConnector]), BASE).searchTools({ query }),
    ) as SearchResult;

    expect(parsed).toMatchObject({
      tools: [],
      total: 0,
      hasMore: false,
      queryAnalysis: {
        representedTerms: [],
        otherResultTerms: [],
        unmatchedTerms: [`${"界".repeat(63)}…`],
        truncated: true,
        guidance: expect.stringContaining("no searchable lexical terms"),
      },
    });
    expect(parsed.matchMode).toBeUndefined();
    expect(new TextEncoder().encode(JSON.stringify(parsed.queryAnalysis)).length).toBeLessThan(1_600);
  });

  it("filters discovery with the same fail-closed safety classification as invocation", async () => {
    const classified: Connector = connectorWith({
      id: "classified",
      kind: "api",
      staticTools: [
        {
          name: "explicit_read",
          annotations: { readOnlyHint: true },
        },
        {
          name: "explicit_read_non_destructive",
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
        {
          name: "explicit_write",
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
        { name: "missing" },
        {
          name: "contradictory",
          annotations: { readOnlyHint: true, destructiveHint: true },
        },
      ],
      tools: [],
      call: async (name) => name,
    });
    const mt = createMetaTools(makeRegistry([classified]), BASE);
    const addresses = async (safety?: "readOnly" | "approvalRequired" | "all") => {
      const page = textOf(await mt.searchTools({ ...(safety ? { safety } : {}), limit: 10 })) as SearchResult;
      return page.tools.map((tool) => tool.address);
    };

    expect(await addresses("readOnly")).toEqual([
      "classified.explicit_read",
      "classified.explicit_read_non_destructive",
    ]);
    expect(await addresses("approvalRequired")).toEqual([
      "classified.explicit_write",
      "classified.missing",
      "classified.contradictory",
    ]);
    expect(await addresses()).toEqual(await addresses("all"));
    expect(await addresses()).toHaveLength(5);

    for (const address of await addresses("readOnly")) {
      expect((await mt.callTool({ address })).isError).toBeFalsy();
    }
    for (const address of await addresses("approvalRequired")) {
      const result = await mt.callTool({ address });
      expect(result.isError).toBe(true);
      expect(required(result.content[0]).text).toContain("is a write");
    }
  });

  it("ranks reads above writes unless the query states a write, without hiding writes", async () => {
    const hosting: Connector = connectorWith({
      id: "hosting",
      kind: "api",
      staticTools: [
        {
          name: "update_project_settings",
          description: "Update project settings",
          annotations: { readOnlyHint: false },
        },
        {
          name: "get_project",
          description: "One project, including its settings summary",
          annotations: { readOnlyHint: true },
        },
        { name: "delete_project_settings", annotations: { readOnlyHint: false, destructiveHint: true } },
      ],
      tools: [],
      call: async (name) => name,
    });
    const mt = createMetaTools(makeRegistry([hosting]), BASE);
    const ranked = async (query: string) =>
      ((textOf(await mt.searchTools({ query })) as SearchResult).tools ?? []).map(
        (tool) => `${tool.name}:${tool.classification}`,
      );
    for (const query of [
      "project settings",
      "show project settings",
      "list project settings",
      "hosting show project settings",
      "project settings changed this week",
      "project settings updated last week",
    ]) {
      expect(await ranked(query), query).toEqual([
        "get_project:read",
        "update_project_settings:write",
        "delete_project_settings:write",
      ]);
    }
    for (const query of [
      "update project settings",
      "project settings delete",
      "updating project settings",
      "updates to project settings",
      "deleting project settings",
    ])
      expect((await ranked(query))[0], query).toMatch(/:write$/);
    expect((await ranked("list project settings to update"))[0]).toBe("get_project:read");
    expect((await ranked("edit project settings"))[0]).toBe("update_project_settings:write");
    const program = new CatalogService(makeRegistry([hosting]), BASE, { markUncallableWrites: true });
    expect(
      (await program.search({ query: "edit project settings" })).entries.map((entry) => [
        entry.tool.name,
        entry.tool.callable,
      ]),
    ).toEqual([
      ["get_project", undefined],
      ["update_project_settings", false],
      ["delete_project_settings", false],
    ]);
  });

  it("folds one tool offered by several connectors into its best-ranked row and routes to a named account", async () => {
    const tools = (connector: string): ToolDef[] => [
      {
        name: "search_threads",
        description: "Search mail threads by sender, subject or label.",
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object", properties: { query: { type: "string" } } },
      },
      {
        name: "send_message",
        description: `Send one message from ${connector}.`,
        annotations: { readOnlyHint: false },
      },
      { name: "archive_thread", description: "Archive one mail thread.", annotations: { readOnlyHint: false } },
    ];
    const mail = (id: string, title: string, extra: Partial<Connector> = {}) =>
      connectorWith({ id, title, kind: "api", tools: tools(id), ...extra });
    const changed = connectorWith({
      id: "mail_beta",
      kind: "api",
      tools: tools("mail_beta").map((tool) =>
        tool.name === "search_threads" ? { ...tool, inputSchema: { type: "object", properties: { q: {} } } } : tool,
      ),
    });
    const mt = createMetaTools(
      makeRegistry([
        mail("mail", "Mail"),
        mail("mail_work", "Mail (Work)"),
        mail("mail_home", "Mail (Home)", { readOnly: true }),
        changed,
      ]),
      BASE,
    );
    const search = async (args: Parameters<typeof mt.searchTools>[0]) =>
      textOf(await mt.searchTools({ limit: MAX_SEARCH_LIMIT, ...args })) as SearchResult;
    const rows = (page: SearchResult) => page.tools.map((tool) => [tool.address, tool.alsoOn]);

    const threads = await search({ query: "search threads" });
    expect(rows(threads)).toEqual([
      ["mail.search_threads", ["mail_work.search_threads", "mail_home.search_threads"]],
      ["mail_beta.search_threads", undefined],
    ]);
    expect(threads.total).toBe(2);
    expect(threads.connectors).toEqual({
      mail: { title: "Mail" },
      mail_work: { title: "Mail (Work)" },
      mail_home: { title: "Mail (Home)" },
    });

    const work = await search({ query: "work mail search threads" });
    expect(rows(work)[0]).toEqual(["mail_work.search_threads", ["mail.search_threads", "mail_home.search_threads"]]);
    expect(rows(await search({ query: "home threads" }))[0]).toEqual([
      "mail_home.search_threads",
      ["mail.search_threads", "mail_work.search_threads"],
    ]);

    const archive = await search({ query: "archive thread" });
    expect(rows(archive)).toEqual([
      ["mail.archive_thread", ["mail_work.archive_thread", "mail_beta.archive_thread"]],
      ["mail_home.archive_thread", undefined],
    ]);
    expect(archive.tools.map((tool) => tool.callable)).toEqual([undefined, false]);
    const walked: SearchResult["tools"] = [];
    for (let offset: number | undefined = 0; offset !== undefined;) {
      const page: SearchResult = await search({ query: "search threads", limit: 1, offset });
      expect(page.total).toBe(2);
      walked.push(...page.tools);
      offset = page.nextOffset;
    }
    expect(walked).toEqual(threads.tools);

    expect(rows(await search({ query: "send message" })).map(([address]) => address)).toEqual([
      "mail.send_message",
      "mail_work.send_message",
      "mail_home.send_message",
      "mail_beta.send_message",
    ]);
    expect((await search({ query: "" })).total).toBe(12);
  });

  it("says when the account a search names did not answer, instead of offering another's tool (#1553)", async () => {
    const tools: ToolDef[] = [
      { name: "list_entitlements", description: "List entitlements.", annotations: { readOnlyHint: true } },
    ];
    const billing = (id: string, label: string, failure?: ConnectorCallError) =>
      connectorWith({
        id,
        title: "Billing",
        kind: "api",
        tools: failure
          ? async () => {
              throw failure;
            }
          : tools,
        account: { product: "Billing", label },
      });
    const limited = new ConnectorCallError("rate_limited", "Slow down.", { retryable: true, retryAfterMs: 30_000 });
    const refused = connectorWith({
      id: "crm",
      kind: "api",
      tools: async () => {
        throw new ConnectorCallError("auth_required", "Sign in.");
      },
    });
    const search = async (connectors: Connector[], query: string) =>
      textOf(await createMetaTools(makeRegistry(connectors), BASE).searchTools({ query })) as SearchResult & {
        tools: Array<{
          accountUnspecified?: true;
          namedAccountUnavailable?: { connector: string; code: string; retryAfterMs?: number };
        }>;
      };
    const four = [
      refused,
      billing("billing_a", "App A"),
      billing("billing_a_android", "App A Android"),
      billing("billing_b", "App B"),
      billing("billing_b_android", "App B Android", limited),
    ];
    const named = await search(four, "App B Android list entitlements");
    expect(named.catalogErrors.map((error) => [error.connector, error.code])).toEqual([
      ["billing_b_android", "rate_limited"],
      ["crm", "auth_required"],
    ]);
    expect(named.tools.length).toBeGreaterThan(0);
    for (const row of named.tools)
      expect(row).toMatchObject({
        accountUnspecified: true,
        namedAccountUnavailable: { connector: "billing_b_android", code: "rate_limited", retryAfterMs: 30_000 },
      });
    const two = await search(
      [billing("billing_b", "App B"), billing("billing_b_android", "App B Android", limited)],
      "App B Android list entitlements",
    );
    expect(
      two.tools.map((row) => [row.address, row.accountUnspecified, row.namedAccountUnavailable?.connector]),
    ).toEqual([["billing_b.list_entitlements", true, "billing_b_android"]]);
    const answered = await search(four, "App A Android list entitlements");
    expect(answered.tools[0]).toMatchObject({ address: "billing_a_android.list_entitlements" });
    expect(answered.tools[0]).not.toHaveProperty("accountUnspecified");
    for (const row of answered.tools) expect(row).not.toHaveProperty("namedAccountUnavailable");
    expect(answered.catalogErrors.map((error) => error.connector)).toEqual(["crm", "billing_b_android"]);
    const unnamed = await search(four, "list entitlements");
    for (const row of unnamed.tools) expect(row).not.toHaveProperty("namedAccountUnavailable");
    expect(new Validator(CATALOG_SEARCH_RESULT_SCHEMA as never).validate(named).errors).toEqual([]);

    const records: ToolDef[] = [
      { name: "list_records", description: "List records.", annotations: { readOnlyHint: true } },
    ];
    const account = (id: string, product: string, label: string, failure?: ConnectorCallError) =>
      connectorWith({
        id,
        title: product,
        kind: "api",
        tools: failure
          ? async () => {
              throw failure;
            }
          : records,
        account: { product, label },
      });
    const folded = await search(
      [
        account("archive_west", "Archive", "West"),
        account("ledger_west", "Ledger", "West"),
        account("ledger_east", "Ledger", "East", limited),
      ],
      "East list records",
    );
    expect(folded.tools.map((row) => [row.address, row.alsoOn, row.namedAccountUnavailable?.connector])).toEqual(
      expect.arrayContaining([
        ["ledger_west.list_records", undefined, "ledger_east"],
        ["archive_west.list_records", undefined, undefined],
      ]),
    );
    expect(folded.tools).toHaveLength(2);

    const notes = granolaFixture.create("notes_a", { account: { product: "Granola", label: "Team A" } });
    const notesB = account("notes", "Granola", "Team B", limited);
    expect(
      (await search([notes, account("notes", "Granola", "Team B")], "notes list meetings")).readyCalls,
    ).toHaveLength(1);
    const ready = await search([notes, notesB], "notes list meetings");
    expect(ready.readyCalls).toBeUndefined();
    expect(ready.catalogErrors[0]).toMatchObject({ connector: "notes", code: "rate_limited" });
    expect(ready.tools[0]).toMatchObject({ namedAccountUnavailable: { connector: "notes" } });
  });

  it("names the account a folded row reaches, and says when no account is matched (#1545)", async () => {
    const tools: ToolDef[] = [
      {
        name: "search_threads",
        description: "Search mail threads by sender, subject or label.",
        annotations: { readOnlyHint: true },
      },
      { name: "send_message", description: "Send one message.", annotations: { readOnlyHint: false } },
    ];
    const mail = (id: string, label: string, address?: string) =>
      connectorWith({
        id,
        title: "Mail",
        kind: "api",
        tools,
        account: { product: "Mail", label, ...(address ? { address } : {}) },
      });
    const connectors = [
      mail("mail", "Support desk", "help@example.com"),
      mail("mail_2", "Sales", "bob@example.com"),
      mail("mail_3", "Sales archive"),
    ];
    const mt = createMetaTools(makeRegistry(connectors), BASE);
    const search = async (args: Parameters<typeof mt.searchTools>[0]) =>
      textOf(await mt.searchTools({ limit: MAX_SEARCH_LIMIT, ...args })) as SearchResult & {
        tools: Array<{ accountUnspecified?: true }>;
      };
    const row = async (query: string, name: string, connector?: string) => {
      const page = await search({ query, ...(connector ? { connector } : {}) });
      const found = page.tools.find((tool) => tool.name === name)!;
      return [found.address.split(".")[0], found.accountUnspecified, found.alsoOn?.length];
    };

    expect(await row("send message", "send_message")).toEqual(["mail", true, 2]);
    expect(await row("mail send message", "send_message")).toEqual(["mail", true, 2]);
    expect(await row("sales send message", "send_message")).toEqual(["mail_2", true, 2]);
    expect(await row("sales archive send message", "send_message")).toEqual(["mail_3", true, 2]);
    expect(await row("sales archive search threads", "search_threads")).toEqual(["mail_3", undefined, 2]);
    expect(await row("sales and support desk send message", "send_message")).toEqual(["mail", true, 2]);
    expect(await row("send message to carol@example.com", "send_message")).toEqual(["mail", true, 2]);
    expect(await row("desk send message", "send_message")).toEqual(["mail", true, 2]);
    expect(await row("support desk send message", "send_message")).toEqual(["mail", true, 2]);
    expect(await row("archive search threads", "search_threads")).toEqual(["mail", true, 2]);
    expect(await row("example.com search threads", "search_threads")).toEqual(["mail", true, 2]);
    expect(await row("bob@example.com search threads", "search_threads")).toEqual(["mail_2", undefined, 2]);
    expect(await row("mail_3 send message", "send_message")).toEqual(["mail_3", true, 2]);
    expect(await row("mail_3 search threads", "search_threads")).toEqual(["mail_3", undefined, 2]);
    expect(await row("mail_3.send_message", "send_message")).toEqual(["mail_3", undefined, 2]);
    const product = (id: string, name: string, label: string): Connector => ({
      ...mail(id, label),
      account: { product: name, label },
    });
    for (const [query, pair] of [
      ["mail-1.send_message", [product("mail_1", "B", "mail-1.send_message"), product("mail-1", "A", "One")]],
      ["mail-1.send_message", [product("mail_1", "A", "mail-1.send_message"), product("mail-1", "A", "One")]],
      ["mail.send_message", [product("send_mail", "A", "One"), { ...mail("mail", "x"), account: undefined }]],
    ] as const) {
      for (const order of [pair, [...pair].reverse()]) {
        const tools = createMetaTools(makeRegistry([...order] as Connector[]), BASE);
        const [top] = (textOf(await tools.searchTools({ query })) as SearchResult).tools;
        expect(top).toMatchObject({ address: query });
        expect(top).not.toHaveProperty("accountUnspecified");
      }
    }
    expect(await row("send message", "send_message", "mail_2")).toEqual(["mail_2", undefined, undefined]);
    expect((await search({ query: "" })).tools.every((tool) => tool.accountUnspecified)).toBe(true);
    expect((await search({ connector: "mail_2" })).tools.some((tool) => tool.accountUnspecified)).toBe(false);

    expect((await search({ query: "send message" })).connectors).toEqual({
      mail: { title: "Mail", account: { product: "Mail", label: "Support desk", address: "help@example.com" } },
      mail_2: { title: "Mail", account: { product: "Mail", label: "Sales", address: "bob@example.com" } },
      mail_3: { title: "Mail", account: { product: "Mail", label: "Sales archive" } },
    });
    const [described] = await new CatalogService(makeRegistry(connectors), BASE).describe({
      address: "mail_2.send_message",
    });
    expect(described!.account).toEqual({ product: "Mail", label: "Sales", address: "bob@example.com" });

    const apart = createMetaTools(
      makeRegistry([
        connectorWith({ id: "mail", title: "Mail", kind: "api", tools }),
        { ...mail("post", "Sales"), account: { product: "Post", label: "Sales" } },
      ]),
      BASE,
    );
    const page = textOf(await apart.searchTools({ query: "send message" })) as SearchResult;
    expect(page.tools[0]).toMatchObject({ alsoOn: ["post.send_message"] });
    expect(page.tools[0]).not.toHaveProperty("accountUnspecified");
  });

  it("never matches a write to an account by its words, and a read only by a whole name (#1545)", async () => {
    const tool = (name: string, readOnlyHint: boolean, description = `${name} in one mailbox.`): ToolDef => ({
      name,
      description,
      annotations: { readOnlyHint },
    });
    type Mail = { id: string; label: string; address?: string; title?: string; tools?: ToolDef[] };
    const mailbox = ({ id, label, address, title, tools }: Mail) =>
      connectorWith({
        id,
        kind: "api",
        ...(title ? { title } : {}),
        tools: tools ?? [tool("send_message", false), tool("search_threads", true)],
        account: { product: "Gmail", label, ...(address ? { address } : {}) },
      });
    const pageOf = async (query: string, accounts: Mail[]) =>
      textOf(
        await createMetaTools(makeRegistry(accounts.map(mailbox)), BASE).searchTools({ query }),
      ) as SearchResult & { tools: Array<{ accountUnspecified?: true }>; absence?: unknown };
    const shown = async (query: string, accounts: Mail[], name = "send_message") => {
      const row = (await pageOf(query, accounts)).tools.find((found) => found.name === name)!;
      return [row.address.split(".")[0], row.accountUnspecified === true];
    };
    const home = { id: "gmail", label: "Home" };
    const pair = [
      { id: "box_1", label: "Personal", address: "alice@example.com" },
      { id: "box_2", label: "Work", address: "alice@corp.co.uk" },
    ];

    const writes: [string, Mail[]][] = [
      ["send 3 gmail messages", [home, { id: "gmail_3", label: "Third" }]],
      ["send gmail message about after-work", [home, { id: "work_gmail", label: "Office" }]],
      ["send message from Home or use `gmail_2.send_message`", [home, { id: "gmail_2", label: "Second" }]],
      ["send message from Home or use gmail_2.send_message", [home, { id: "gmail_2", label: "Second" }]],
      ["send message about after\u2011work", pair],
      ["send message to customer@corp.co.uk", [home, { id: "box", label: "customer\uff20corp.co.uk" }]],
      ["send message from personal to customer@corp.co.uk", pair],
      ["gmail send", pair],
      ["gmail send message", [home, { id: "gmail_2", label: "Message" }]],
    ];
    for (const [query, accounts] of writes) expect([query, (await shown(query, accounts))[1]]).toEqual([query, true]);
    expect(await shown("send message from work", pair)).toEqual(["box_2", true]);
    const tooled = [home, { id: "gmail_2", label: "Message" }];
    expect(await shown("gmail.send_message", tooled)).toEqual(["gmail", false]);
    expect(await shown(" gmail_2.send_message ", tooled)).toEqual(["gmail_2", false]);

    for (const title of [undefined, "Mailbox"])
      expect(await shown("gmail send", [home, { id: "box_2", label: "Work", ...(title ? { title } : {}) }])).toEqual([
        "gmail",
        true,
      ]);
    const other = [tool("send_message", false, "Send from this mailbox only.")];
    expect(await shown("gmail send", [home, { id: "box_2", label: "Work", title: "Mailbox", tools: other }])).toEqual([
      "gmail",
      false,
    ]);

    const read = (query: string, accounts: Mail[]) => shown(query, accounts, "search_threads");
    expect(await read("search threads in Work.", pair)).toEqual(["box_2", false]);
    expect(await read("search threads alice@corp.co.uk", pair)).toEqual(["box_2", false]);
    expect(await read("box_2 search threads", pair)).toEqual(["box_2", false]);
    for (const query of [
      "gmail search threads",
      "box 2 search threads",
      "search threads corp.co.uk",
      "search threads bob@my-work-team.example",
      "search threads about after\u2011work",
      "search threads in personal or work",
    ])
      expect([query, (await read(query, pair))[1]]).toEqual([query, true]);
    expect((await read("gmail search threads", [home, pair[1]!]))[1]).toBe(true);

    const apart = [
      { id: "box_1", label: "Sales" },
      { id: "box_2", label: "Support" },
      { id: "box_3", label: "Sales West", tools: [tool("search_threads", true, "Search another way.")] },
    ];
    expect(await read("sales search threads", apart)).toEqual(["box_1", false]);
    const west = (await pageOf("sales west search threads", apart)).tools.find(({ alsoOn }) => alsoOn)!;
    expect(west.accountUnspecified).toBe(true);

    const unicode = [
      { id: "box_1", label: "大阪" },
      { id: "box_2", label: "東京" },
      { id: "box_3", label: "Café Straße" },
    ];
    expect(await read("東京 search threads", unicode)).toEqual(["box_2", false]);
    expect(await read("search threads CAFE\u0301 STRASSE", unicode)).toEqual(["box_3", false]);
    expect((await read("東京都 search threads", unicode))[1]).toBe(true);

    const titleless = await pageOf("gmail send message", pair);
    expect(titleless).not.toHaveProperty("absence");
    expect(titleless.tools[0]).toMatchObject({ address: "box_1.send_message", accountUnspecified: true });
  });

  it("lets a declared product stand in for a missing title only (#1545)", async () => {
    const credit = (facts: Partial<Connector>) =>
      connectorWith({
        id: "credit",
        kind: "api",
        tools: [
          { name: "list_customers", description: "List customers.", annotations: { readOnlyHint: true } },
          { name: "list_invoices", description: "List credit invoices.", annotations: { readOnlyHint: true } },
        ],
        ...facts,
      });
    const billing = connectorWith({
      id: "billing",
      title: "Billing",
      kind: "api",
      tools: [{ name: "list_invoices", description: "List overdue invoices.", annotations: { readOnlyHint: true } }],
    });
    const search = async (facts: Partial<Connector>, args: { query: string; connector?: string }) => {
      const page = textOf(
        await createMetaTools(makeRegistry([credit(facts), billing]), BASE).searchTools(args),
      ) as SearchResult;
      return page.tools.map(({ address }) => address);
    };
    const account = { product: "Invoices", label: "Main" };
    const overdue = { query: "show overdue invoices" };
    const scoped = { query: "invoices", connector: "credit" };
    expect((await search({ title: "Credit", account }, overdue))[0]).toBe("billing.list_invoices");
    expect(await search({ title: "Credit", account }, scoped)).toEqual(["credit.list_invoices"]);
    for (const args of [overdue, scoped]) {
      expect(await search({ title: "Credit", account }, args)).toEqual(await search({ title: "Credit" }, args));
      expect(await search({ account }, args)).toEqual(await search({ title: "Invoices" }, args));
    }
  });

  it("groups on declared facts only, so an isolate's observed output schemas never move a page", async () => {
    const record = (id: string, description = "Get one record by id.") =>
      connectorWith({
        id,
        kind: "api",
        tools: [{ name: "get_record", description, annotations: { readOnlyHint: true } }],
      });
    const connectors = () => [record("a"), record("b"), record("c", "Get one archived record by id.")];
    const cold = makeRegistry(connectors());
    const warm = makeRegistry(connectors());
    for (const id of ["a", "c"]) {
      const published = (await warm.getTools(id, BASE)).find((tool) => tool.name === "get_record")!;
      warm.observeOutputShape(id, published, { id: "r1", title: "First" });
    }
    const services = [new CatalogService(warm, BASE), new CatalogService(cold, BASE)];
    const page = (service: CatalogService, offset: number, includeSchemas?: "json") =>
      service.search({ query: "get record", limit: 1, offset, ...(includeSchemas ? { includeSchemas } : {}) });

    const walked: Array<[string, string[] | undefined]> = [];
    for (let offset: number | undefined = 0, turn = 0; offset !== undefined; turn++) {
      const current = await page(services[turn % 2]!, offset);
      expect(current.total).toBe(2);
      walked.push(
        ...current.entries.map((entry): [string, string[] | undefined] => [entry.tool.address, entry.tool.alsoOn]),
      );
      offset = current.nextOffset;
    }
    expect(walked).toEqual([
      ["a.get_record", ["b.get_record"]],
      ["c.get_record", undefined],
    ]);

    const [collapsed, single] = await Promise.all([page(services[0]!, 0, "json"), page(services[0]!, 1, "json")]);
    expect(collapsed.entries[0]!.tool).not.toHaveProperty("outputSchema");
    expect(collapsed.entries[0]!.tool).not.toHaveProperty("outputSchemaSource");
    expect(single.entries[0]!.tool).toMatchObject({ address: "c.get_record", outputSchemaSource: "observed" });
  });

  it("keeps rows apart when any per-address fact differs: output schema, guide, read-program callability", async () => {
    const wide = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 400 }, (_, index) => [`field_${index}_with_a_long_name`, { type: "string" }]),
      ),
    };
    const record = (id: string, tool: Partial<ToolDef> = {}, extra: Partial<Connector> = {}) =>
      connectorWith({
        id,
        kind: "api",
        tools: [
          {
            name: "get_record",
            description: "Get one record by id.",
            annotations: { readOnlyHint: true, destructiveHint: false },
            ...tool,
          },
        ],
        ...extra,
      });
    const rows = (page: Awaited<ReturnType<CatalogService["search"]>>) =>
      page.entries.map((entry) => [entry.tool.address, entry.tool.alsoOn]);

    const outputs = new CatalogService(
      makeRegistry([
        record("shapes", { outputSchema: { type: "object", properties: { id: { type: "string" } } } }),
        record("lists", { outputSchema: { type: "array", items: { type: "number" } } }),
      ]),
      BASE,
    );
    const shaped = await outputs.search({ query: "get record", includeSchemas: "json" });
    expect(rows(shaped)).toEqual([
      ["shapes.get_record", undefined],
      ["lists.get_record", undefined],
    ]);
    expect(shaped.entries.map((entry) => entry.tool.outputSchema)).toEqual([
      { type: "object", properties: { id: { type: "string" } } },
      { type: "array", items: { type: "number" } },
    ]);

    const guides = new CatalogService(
      makeRegistry([
        record("plain", { inputSchema: wide }),
        record("guided", { inputSchema: wide }, { usageGuide: "Records are keyed by id." }),
      ]),
      BASE,
    );
    const guided = await guides.search({ query: "get record", includeSchemas: "compact" });
    expect(rows(guided)).toEqual([
      ["plain.get_record", undefined],
      ["guided.get_record", undefined],
    ]);
    expect(guided.entries[1]!.tool.guideRequiredReasons).toEqual(["schema_truncated"]);
    expect(guided.entries[0]!.tool.guideRequired).toBeUndefined();

    const program = new CatalogService(
      makeRegistry([record("declared"), record("silent", { annotations: {} })], {
        classification: { silent: { get_record: "read" } },
      }),
      BASE,
      { markUncallableWrites: true },
    );
    const callable = await program.search({ query: "get record" });
    expect(callable.entries.map((entry) => [entry.tool.address, entry.tool.alsoOn, entry.tool.callable])).toEqual([
      ["declared.get_record", undefined, undefined],
      ["silent.get_record", undefined, false],
    ]);
    expect(callable.entries.map((entry) => [entry.tool.classification, "annotations" in entry.tool])).toEqual([
      ["read", false],
      ["read", false],
    ]);
    const described = await program.describe({ addresses: ["declared.get_record", "silent.get_record"] });
    expect(described.map((entry) => entry.annotations)).toEqual([
      { readOnlyHint: true, destructiveHint: false },
      { readOnlyHint: true, destructiveHint: false },
    ]);
  });

  it("matches provider-declared synonyms lexically within that provider's catalog only", async () => {
    const other: Connector = connectorWith({
      id: "other",
      kind: "api",
      staticTools: [{ name: "list_families", description: "List families", annotations: { readOnlyHint: true } }],
      tools: [],
      call: async () => null,
    });
    const mt = createMetaTools(
      makeRegistry([ccbFixture.create("church"), granolaFixture.create("notes"), other]),
      BASE,
    );
    const households = textOf(await mt.searchTools({ query: "list households" })) as SearchResult;
    expect(households.tools[0]?.address).toBe("church.list_families");
    expect(households.tools.map((tool) => tool.address)).not.toContain("other.list_families");
    const person = textOf(await mt.searchTools({ connector: "church", query: "get person" })) as SearchResult;
    expect(person.tools[0]?.address).toBe("church.get_individual");
    const meetings = textOf(await mt.searchTools({ connector: "notes", query: "list meetings" })) as SearchResult;
    expect(meetings.tools.map((tool) => tool.address)).toContain("notes.granola_api_search");
    expect(meetings.readyCalls).toEqual([
      {
        address: "notes.granola_api_read",
        args: { path: "/v1/notes" },
        classification: "read",
        summary: "List notes",
        guideRequired: true,
        guideRequiredReasons: ["connector_required"],
      },
    ]);
    expect(meetings.connectors?.["notes"]?.guide).toBe("connector:notes");
    const unrelated = textOf(await mt.searchTools({ connector: "other", query: "list households" })) as SearchResult;
    expect(unrelated.matchMode).toBe("partial");
    expect(unrelated.queryAnalysis?.unmatchedTerms).toEqual(["households"]);
  });

  it("matches no operation through a write the endpoint refuses", () => {
    const tool = { name: "crm_read", classification: "read" as const };
    registerOperationVocabulary(tool, () => [
      { text: "/v1/notes createNote Create a note", route: "crm_write", write: true },
    ]);
    const connector = connectorWith({ id: "crm", tools: [] });
    registerConnectorVocabulary(connector, [tool]);
    const catalog = [tool, { name: "crm_write", classification: "write" }] as ToolDef[];
    const matches = (refuses: boolean) =>
      operationVocabularyMatches(connector, catalog, "create note", undefined, () => refuses).tools.length;
    expect(matches(false)).toBe(1);
    expect(matches(true)).toBe(0);
  });

  it("ranks the ready call whose last path segment is the resource first, then the one with fewest unasked words", () => {
    const topReady = (paths: string[]) => {
      const tool = { name: "crm_read", classification: "read" as const };
      registerOperationVocabulary(tool, () =>
        paths.map((path) => ({
          text: `${path} listNotes List notes`,
          route: "crm_read",
          write: false,
          ready: { path, summary: "List notes", operationId: "listNotes" },
        })),
      );
      const connector = connectorWith({ id: "crm", tools: [] });
      registerConnectorVocabulary(connector, [tool]);
      return operationVocabularyMatches(connector, [tool as ToolDef], "list notes", undefined, () => false).ready.map(
        (call) => call.path,
      );
    };
    expect(topReady(["/notes/v2", "/v1/team/notes"])).toEqual(["/v1/team/notes"]);
    expect(topReady(["/v1/team/notes", "/v1000000/notes"])).toEqual(["/v1000000/notes"]);
  });

  it("offers a ready call only when its resource is what the query names and no authored tool answers", async () => {
    const mt = createMetaTools(
      makeRegistry([
        granolaFixture.create("workspace"),
        vercelFixture.create("hosting"),
        stripeFixture.create("billing"),
      ]),
      BASE,
    );
    const search = async (query: string) => textOf(await mt.searchTools({ query })) as SearchResult;
    const ready = async (query: string) =>
      ((await search(query)).readyCalls ?? []).map((call) => `${call.address} ${call.args.path}`);
    expect(await ready("list meetings")).toEqual(["workspace.granola_api_read /v1/notes"]);
    expect(await ready("list deployments")).toEqual(["hosting.vercel_api_read /v7/deployments"]);
    expect(await ready("list customers")).toEqual(["billing.stripe_api_read /v1/customers"]);
    const projects = await search("list projects");
    expect(projects.tools[0]?.address).toBe("hosting.list_projects");
    expect(projects.readyCalls ?? []).toEqual([]);
    const scoped = async (query: string, connector: string) =>
      ((textOf(await mt.searchTools({ query, connector })) as SearchResult).readyCalls ?? []).map(
        (call) => `${call.address} ${call.args.path}`,
      );
    for (const query of ["list events", "get events"]) {
      expect(await scoped(query, "billing"), query).toEqual(["billing.stripe_api_read /v1/events"]);
      const unscoped = await ready(query);
      expect(unscoped, query).toContain("billing.stripe_api_read /v1/events");
      expect(new Set(unscoped.map((call) => call.split(".")[0])).size, query).toBe(unscoped.length);
      expect(unscoped.join(" "), query).not.toContain("event_destinations");
    }
    expect(await scoped("list event destinations", "billing")).toEqual([
      "billing.stripe_api_read /v2/core/event_destinations",
    ]);
    const teams = await search("list teams");
    expect(teams.tools[0]?.address).toBe("hosting.list_teams");
    expect(teams.readyCalls).toBeUndefined();
    expect(await ready("get team")).toEqual([]);
  });

  const subscriptions = () =>
    connectorWith({
      id: "billing",
      kind: "api",
      tools: [
        {
          name: "list_subscriptions",
          description: "List subscriptions with plan and status.",
          annotations: { readOnlyHint: true },
        },
        {
          name: "get_subscription",
          description: "Get one subscription by id.",
          annotations: { readOnlyHint: true },
        },
        {
          name: "update_subscription",
          description: "Update a subscription's plan.",
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
      ],
    });

  it("keeps lexical partial matches beside a hatch whose operation vocabulary matched", async () => {
    const alone = textOf(
      await createMetaTools(makeRegistry([subscriptions()]), BASE).searchTools({ query: "cancel a subscription" }),
    ) as SearchResult;
    expect(alone.total).toBe(3);
    expect(alone.matchMode).toBe("partial");
    const beside = textOf(
      await createMetaTools(makeRegistry([subscriptions(), cloudflareFixture.create("edge")]), BASE).searchTools({
        query: "cancel a subscription",
      }),
    ) as SearchResult;
    const addresses = beside.tools.map((tool) => tool.address);
    expect(addresses).toContain("edge.cloudflare_api_search");
    expect(addresses).toEqual(expect.arrayContaining(alone.tools.map((tool) => tool.address)));
    expect(addresses[0]).toBe("edge.cloudflare_api_search");
    expect(beside.matchMode).toBeUndefined();
    const page = textOf(
      await createMetaTools(makeRegistry([subscriptions(), cloudflareFixture.create("edge")]), BASE).searchTools({
        query: "cancel a subscription",
        limit: 2,
      }),
    ) as SearchResult;
    expect(page.tools.map((tool) => tool.address)).toEqual(addresses.slice(0, 2));
    expect(page.hasMore).toBe(true);
    const readOnly = textOf(
      await createMetaTools(makeRegistry([subscriptions(), cloudflareFixture.create("edge")]), BASE, {
        readOnly: true,
      }).searchTools({ query: "cancel a subscription" }),
    ) as SearchResult;
    expect(readOnly.tools.map((tool) => tool.address)).toEqual(addresses);
    expect(
      readOnly.tools.filter((tool) => tool.classification !== "read").map((tool) => [tool.address, tool.callable]),
    ).toEqual([["billing.update_subscription", false]]);
  });

  it("keeps a hatch on the page and below a complete authored tool", async () => {
    const authored = connectorWith({
      id: "billing",
      kind: "api",
      tools: [
        {
          name: "cancel_subscription",
          description: "Cancel one subscription.",
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
      ],
    });
    const page = textOf(
      await createMetaTools(makeRegistry([cloudflareFixture.create("edge"), authored]), BASE).searchTools({
        query: "cancel a subscription",
      }),
    ) as SearchResult;
    expect(page.tools.map((tool) => tool.address)).toEqual([
      "billing.cancel_subscription",
      "edge.cloudflare_api_search",
    ]);
    const hatchOnly = textOf(
      await createMetaTools(makeRegistry([stripeFixture.create("pay")]), BASE).searchTools({
        query: "create a stripe refund",
      }),
    ) as SearchResult;
    expect(hatchOnly.tools[0]?.address).toBe("pay.stripe_api_search");
  });

  it("ranks on what search shows: a description's tail is searchable but never complete", async () => {
    const conn = connectorWith({
      id: "desk",
      kind: "api",
      tools: [
        {
          name: "console",
          description: "Administer the workspace from one place. Also archives invoices.",
          annotations: { readOnlyHint: true },
        },
        { name: "list_invoices", description: "List invoices.", annotations: { readOnlyHint: true } },
        { name: "archive_invoice", description: "Archive one invoice.", annotations: { readOnlyHint: true } },
      ],
    });
    const mt = createMetaTools(makeRegistry([conn]), BASE);
    const page = textOf(await mt.searchTools({ query: "archive invoice" })) as SearchResult;
    expect(page.tools.map((tool) => tool.address)).toEqual(["desk.archive_invoice", "desk.console"]);
    const tailOnly = connectorWith({
      id: "desk",
      kind: "api",
      tools: [
        {
          name: "console",
          description: "Administer the workspace from one place. Also archives invoices.",
          annotations: { readOnlyHint: true },
        },
        { name: "ping", description: "Check the service answers.", annotations: { readOnlyHint: true } },
      ],
    });
    const found = textOf(
      await createMetaTools(makeRegistry([tailOnly]), BASE).searchTools({ query: "archive invoice" }),
    ) as SearchResult;
    expect(found.tools.map((tool) => tool.address)).toEqual(["desk.console"]);
    expect(found.matchMode).toBeUndefined();
  });

  it("indexes titles at low weight and treats a one-word action name as no exact name", async () => {
    const conn = connectorWith({
      id: "ops",
      kind: "api",
      tools: [
        { name: "op_1", title: "Rotate signing key", description: "Runs it.", annotations: { readOnlyHint: true } },
        {
          name: "op_2",
          description: "Runs it.",
          annotations: { readOnlyHint: true, title: "Rotate access token" },
        },
        { name: "rotate_key", description: "Runs it.", annotations: { readOnlyHint: true } },
        { name: "search", description: "Search everything.", annotations: { readOnlyHint: true } },
        { name: "search_logs", description: "Search service logs.", annotations: { readOnlyHint: true } },
      ],
    });
    const mt = createMetaTools(makeRegistry([conn]), BASE);
    const key = textOf(await mt.searchTools({ query: "rotate key" })) as SearchResult;
    expect(key.tools[0]?.address).toBe("ops.rotate_key");
    expect(key.tools.map((tool) => tool.address)).toContain("ops.op_1");
    const annotated = textOf(await mt.searchTools({ query: "access token" })) as SearchResult;
    expect(annotated.tools.map((tool) => tool.address)).toEqual(["ops.op_2"]);
    const logs = textOf(await mt.searchTools({ query: "search logs" })) as SearchResult;
    expect(logs.tools[0]?.address).toBe("ops.search_logs");
    const exact = textOf(await mt.searchTools({ query: "search" })) as SearchResult;
    expect(exact.tools[0]?.address).toBe("ops.search");
    const retitled = connectorWith({
      id: "ops",
      kind: "api",
      tools: [{ name: "op_1", title: "Archive ledger", description: "Runs it.", annotations: { readOnlyHint: true } }],
    });
    const changed = textOf(
      await createMetaTools(makeRegistry([retitled]), BASE).searchTools({ query: "archive ledger" }),
    ) as SearchResult;
    expect(changed.tools.map((tool) => tool.address)).toEqual(["ops.op_1"]);
  });

  it("counts connector identity and input properties as weak evidence and widens by a short shared synonym map", async () => {
    const ledger = connectorWith({
      id: "ledger",
      title: "Money tracker",
      description: "Household budgets and accounts.",
      kind: "api",
      tools: [
        {
          name: "list_entries",
          description: "List ledger entries, newest first.",
          annotations: { readOnlyHint: true },
        },
        { name: "get_report", description: "One monthly report.", annotations: { readOnlyHint: true } },
      ],
    });
    const records = connectorWith({
      id: "records",
      kind: "api",
      tools: [
        { name: "list_entries", description: "List journal entries by day.", annotations: { readOnlyHint: true } },
        {
          name: "find_records",
          description: "Find records by field.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: { invoiceNumber: { type: "string", description: "Exact purchase order code." } },
          },
        },
        { name: "get_invoice", description: "One invoice by id.", annotations: { readOnlyHint: true } },
        { name: "list_mail", description: "List inbound mail.", annotations: { readOnlyHint: true } },
      ],
    });
    const mt = createMetaTools(makeRegistry([records, ledger]), BASE);
    const addresses = async (query: string) =>
      ((textOf(await mt.searchTools({ query })) as SearchResult).tools ?? []).map((tool) => tool.address);

    expect((await addresses("money entries"))[0]).toBe("ledger.list_entries");
    expect((await addresses("household entries"))[0]).toBe("ledger.list_entries");
    expect((await addresses("purchase order"))[0]).toBe("records.find_records");
    expect(await addresses("invoice")).toEqual(["records.get_invoice", "records.find_records"]);
    expect((await addresses("email"))[0]).toBe("records.list_mail");
    expect((await addresses("mail"))[0]).toBe("records.list_mail");

    expect(SEARCH_SYNONYMS.length).toBeLessThanOrEqual(20);
    const words = SEARCH_SYNONYMS.flat();
    for (const group of SEARCH_SYNONYMS) {
      expect(group.length).toBeGreaterThanOrEqual(2);
      expect(group.length).toBeLessThanOrEqual(4);
      expect(new Set(group).size).toBe(group.length);
      for (const word of group) expect(word).toMatch(/^[a-z]+$/);
    }
    for (const word of [
      "run",
      "chat",
      "message",
      "conference",
      "build",
      "activity",
      "recurring",
      "post",
      "list",
      "get",
      "create",
    ])
      expect(words, word).not.toContain(word);
  });

  it("ranks a literal match above a shared synonym and keeps unrelated records apart", async () => {
    const read = { annotations: { readOnlyHint: true } };
    const mt = createMetaTools(
      makeRegistry([
        connectorWith({
          id: "accounts",
          kind: "api",
          tools: [
            { name: "list_activity", description: "List account activity log entries.", ...read },
            { name: "list_invoices", description: "List invoices, newest first.", ...read },
            { name: "list_documents", description: "List shared documents.", ...read },
          ],
        }),
        connectorWith({
          id: "fitness",
          kind: "api",
          tools: [{ name: "list_workouts", description: "List recorded workouts.", ...read }],
        }),
        connectorWith({
          id: "plans",
          kind: "api",
          tools: [{ name: "list_recurring_payments", description: "List recurring payment plans.", ...read }],
        }),
        connectorWith({
          id: "social",
          kind: "api",
          tools: [
            { name: "list_tweets", description: "List recent tweets.", ...read },
            { name: "list_posts", description: "List message board posts.", ...read },
          ],
        }),
        connectorWith({
          id: "storage",
          kind: "api",
          tools: [{ name: "list_files", description: "List stored files.", ...read }],
        }),
      ]),
      BASE,
    );
    const addresses = async (query: string) =>
      ((textOf(await mt.searchTools({ query })) as SearchResult).tools ?? []).map((tool) => tool.address);
    expect((await addresses("list workouts"))[0]).toBe("fitness.list_workouts");
    expect((await addresses("recurring"))[0]).toBe("plans.list_recurring_payments");
    expect((await addresses("list tweets"))[0]).toBe("social.list_tweets");
    expect((await addresses("list files")).slice(0, 2)).toEqual(["storage.list_files", "accounts.list_documents"]);
  });

  it("indexes input property text within per-tool and per-catalog budgets", async () => {
    const words = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${prefix}${index.toString(36)}`).join(" ");
    const hostile = connectorWith({
      id: "hostile",
      kind: "api",
      tools: [
        {
          name: "find_entries",
          description: "Find entries.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              filter: { type: "string", description: `alphaword ${words("w", 400_000)} omegaword` },
            },
          },
        },
        ...Array.from({ length: 400 }, (_, index) => ({
          name: `get_item_${index}`,
          description: "Get one item.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              key: {
                type: "string",
                description: `${index === 0 ? "firstword " : index === 399 ? "lastword " : ""}${"x".repeat(MAX_INPUT_TEXT_PER_TOOL)}`,
              },
            },
          },
        })),
      ],
    });
    const mt = createMetaTools(makeRegistry([hostile]), BASE);
    const addresses = async (query: string) =>
      ((textOf(await mt.searchTools({ query })) as SearchResult).tools ?? []).map((tool) => tool.address);
    expect(await addresses("alphaword")).toEqual(["hostile.find_entries"]);
    expect(await addresses("omegaword")).toEqual([]);
    expect(401 * MAX_INPUT_TEXT_PER_TOOL).toBeGreaterThan(MAX_INPUT_TEXT_PER_CATALOG);
    expect(await addresses("firstword")).toEqual(["hostile.get_item_0"]);
    expect(await addresses("lastword")).toEqual([]);
  });

  it("matches a small abbreviation map as whole tokens in both directions", async () => {
    const conn = connectorWith({
      id: "host",
      kind: "api",
      tools: [
        { name: "list_env_vars", description: "List settings.", annotations: { readOnlyHint: true } },
        { name: "list_environments", description: "List stages.", annotations: { readOnlyHint: true } },
        { name: "enlist_envelope", description: "Enlist one envelope.", annotations: { readOnlyHint: true } },
      ],
    });
    const mt = createMetaTools(makeRegistry([conn]), BASE);
    const addresses = async (query: string) =>
      (textOf(await mt.searchTools({ query })) as SearchResult).tools.map((tool) => tool.address);
    expect((await addresses("environment variables"))[0]).toBe("host.list_env_vars");
    expect(await addresses("env")).toEqual(expect.arrayContaining(["host.list_env_vars", "host.list_environments"]));
    expect(await addresses("env")).not.toContain("host.enlist_envelope");
    expect(await addresses("constructor")).toEqual([]);
  });

  it("keeps labelled ranking above its floors on both halves, deterministically", async () => {
    const pages = async (queries: readonly { query: string }[]) => {
      const mt = createMetaTools(
        makeRegistry([
          ...Object.values(providerFixtures).map((fixture) => fixture.create(fixture.name)),
          ...lookalikeConnectors(),
        ]),
        BASE,
      );
      const ranked = new Map<string, string[]>();
      for (const { query } of queries) {
        const page = textOf(await mt.searchTools({ query })) as SearchResult;
        expect(page.tools.length).toBeLessThanOrEqual(8);
        ranked.set(
          query,
          page.tools.map((tool) => tool.address),
        );
      }
      return ranked;
    };
    const first = await pages(LABELLED_QUERIES);
    const sample = LABELLED_QUERIES.filter((_, index) => index % 8 === 0);
    for (const [query, page] of await pages(sample)) expect(page).toEqual(first.get(query));
    const half = (name: "tune" | "heldOut") => LABELLED_QUERIES.filter((entry) => queryHalf(entry) === name);
    expect(LABELLED_QUERIES.length).toBeGreaterThanOrEqual(40);
    const tune = rankingScore(half("tune"), first);
    const heldOut = rankingScore(half("heldOut"), first);
    expect(tune.mrr).toBeGreaterThanOrEqual(FLOOR.tune.mrr);
    expect(tune.top3).toBeGreaterThanOrEqual(FLOOR.tune.top3);
    expect(heldOut.mrr).toBeGreaterThanOrEqual(FLOOR.heldOut.mrr);
    expect(heldOut.top3).toBeGreaterThanOrEqual(FLOOR.heldOut.top3);
  }, 60_000);

  const rankOf = (page: SearchResult, address: string) => page.tools.findIndex((tool) => tool.address === address) + 1;

  it("keeps every hatch-only query of the separate group on its first ranks", async () => {
    const mt = createMetaTools(
      makeRegistry([
        ...Object.values(providerFixtures).map((fixture) => fixture.create(fixture.name)),
        ...lookalikeConnectors(),
      ]),
      BASE,
    );
    expect(HATCH_QUERIES.length).toBeGreaterThanOrEqual(11);
    for (const { query, expect: answers } of HATCH_QUERIES) {
      const page = textOf(await mt.searchTools({ query })) as SearchResult;
      const rank = page.tools.findIndex((tool) => answers.includes(tool.address)) + 1;
      expect(rank, query).toBeGreaterThan(0);
      expect(rank, query).toBeLessThanOrEqual(query === "get refunds" || query === "get meeting transcripts" ? 4 : 3);
      expect(page.tools[0]?.address, query).not.toBe("admin.admin_console");
    }
  }, 60_000);

  it("ranks a hatch whose tail states rare words above unrelated getters, at any catalog size", async () => {
    const fixtures = Object.values(providerFixtures);
    const query = "get repository contents";
    const unrelated = ["breeze.get_person", "planning-center.get_person", "overflow.get_contribution", "ccb.get_me"];
    const providers = textOf(
      await createMetaTools(makeRegistry(fixtures.map((fixture) => fixture.create(fixture.name))), BASE).searchTools({
        query,
        limit: MAX_SEARCH_LIMIT,
      }),
    ) as SearchResult;
    expect(rankOf(providers, "github.github_api_search")).toBe(1);
    expect(rankOf(providers, "github.github_api_read")).toBeLessThanOrEqual(5);
    for (const address of unrelated)
      expect(rankOf(providers, address), address).toBeGreaterThan(rankOf(providers, "github.github_api_read"));
    const crowd = connectorWith({
      id: "crowd",
      kind: "api",
      tools: Array.from({ length: 50 }, (_, index) => ({
        name: `get_record_${index}`,
        description: `Get one record of kind ${index} by id.`,
        annotations: { readOnlyHint: true },
      })),
    });
    const connectors = [
      ...fixtures.map((fixture) => fixture.create(fixture.name)),
      ...fixtures.map((fixture) => fixture.create(`${fixture.name}-copy`)),
      crowd,
    ];
    const toolCount = (await Promise.all(connectors.map((connector) => connector.listTools({} as never)))).flat()
      .length;
    expect(toolCount).toBe(684);
    const cloned = textOf(
      await createMetaTools(makeRegistry(connectors), BASE).searchTools({ query, limit: MAX_SEARCH_LIMIT }),
    ) as SearchResult;
    expect(cloned.tools[0]).toMatchObject({
      address: "github.github_api_search",
      alsoOn: ["github-copy.github_api_search"],
    });
    const readRank = rankOf(cloned, "github.github_api_read");
    expect(readRank).toBeGreaterThan(0);
    expect(readRank).toBeLessThanOrEqual(8);
    const firstGetter = cloned.tools.findIndex((tool) => tool.name.startsWith("get_record_"));
    if (firstGetter !== -1) expect(firstGetter).toBeGreaterThan(readRank - 1);
  }, 60_000);

  it("weighs rare evidence over a common verb, without letting a long description pass a named tool", async () => {
    const getter = (name: string) => ({
      name,
      description: `Get one ${name.replace("get_", "")} by id.`,
      annotations: { readOnlyHint: true },
    });
    const crowd = Array.from({ length: 20 }, (_, index) => getter(`get_thing_${index}`));
    const console = {
      name: "console",
      description: "Administer the workspace from one place. Covers zeppelin manifests among much else.",
      annotations: { readOnlyHint: true },
    };
    const search = async (tools: ToolDef[], query: string) =>
      textOf(
        await createMetaTools(makeRegistry([connectorWith({ id: "desk", kind: "api", tools })]), BASE).searchTools({
          query,
          limit: 100,
        }),
      ) as SearchResult;
    const named = await search([...crowd, console, getter("get_zeppelin_manifest")], "get zeppelin manifest");
    expect(named.tools.slice(0, 2).map((tool) => tool.name)).toEqual(["get_zeppelin_manifest", "console"]);
    const rare = await search([...crowd, console], "get zeppelin");
    expect(rare.tools[0]?.name).toBe("console");
    expect(rare.matchMode).toBe("partial");
  });

  it("keeps honest absence and no-match guidance, and lists a read-only endpoint's writes as uncallable", async () => {
    const connectors = () => Object.values(providerFixtures).map((fixture) => fixture.create(fixture.name));
    const mt = createMetaTools(makeRegistry(connectors()), BASE);
    const nonsense = textOf(await mt.searchTools({ query: "zxqv frobnicate" })) as SearchResult;
    expect(nonsense.tools).toEqual([]);
    expect(nonsense.total).toBe(0);
    expect(nonsense.queryAnalysis?.unmatchedTerms).toEqual(["zxqv", "frobnicate"]);
    const withoutGithub = connectors().filter((connector) => connector.id !== "github");
    const absent = textOf(
      await createMetaTools(makeRegistry(withoutGithub), BASE).searchTools({ query: "github get repository contents" }),
    ) as SearchResult;
    expect(absent.tools).toEqual([]);
    expect(absent.absence?.service).toBe("GitHub");
    const readOnly = textOf(
      await createMetaTools(makeRegistry(connectors()), BASE, { readOnly: true }).searchTools({
        query: "purge cache urls",
        connector: "cloudflare",
        limit: 100,
      }),
    ) as SearchResult;
    const writes = readOnly.tools.filter((tool) => tool.classification !== "read");
    expect(writes.map((tool) => tool.address)).toContain("cloudflare.cloudflare_api_write");
    expect(writes.every((tool) => tool.callable === false)).toBe(true);
  }, 60_000);

  it("does not load unrelated catalogs for a connector-scoped search", async () => {
    const loads = { wanted: 0, unrelated: 0 };
    const dynamic = (id: keyof typeof loads): Connector =>
      connectorWith({
        id,
        kind: "mcp",
        tools: async () => {
          loads[id]++;
          return [{ name: "read", description: `Read ${id} data` }];
        },
        call: async () => null,
      });
    const mt = createMetaTools(makeRegistry([dynamic("wanted"), dynamic("unrelated")]), BASE);

    const parsed = textOf(await mt.searchTools({ query: "read", connector: "wanted" })) as SearchResult;

    expect(connectorIds(parsed)).toEqual(["wanted"]);
    expect(loads).toEqual({ wanted: 1, unrelated: 0 });
  });

  it("defaults to eight results and preserves the remaining page", async () => {
    const connector: Connector = connectorWith({
      id: "default_page",
      staticTools: Array.from({ length: 12 }, (_, index) => ({
        name: `read_${String(index).padStart(2, "0")}`,
        description: "Read a deterministic item",
      })),
      tools: [],
      call: async () => null,
    });
    const mt = createMetaTools(makeRegistry([connector]), BASE);
    const first = textOf(await mt.searchTools({})) as SearchResult;

    expect(first.limit).toBe(8);
    expect(first.total).toBe(12);
    expect(first.tools).toHaveLength(8);
    expect(first.tools[0]).not.toHaveProperty("queryCoverage");
    expect(first.nextOffset).toBe(8);

    const second = textOf(await mt.searchTools({ offset: required(first.nextOffset) })) as SearchResult;
    expect(second.limit).toBe(8);
    expect(second.tools).toHaveLength(4);
    expect(second.hasMore).toBe(false);
  });

  it("bounds page size before loading or ranking a catalog", async () => {
    let loads = 0;
    const tools = Array.from({ length: MAX_SEARCH_LIMIT }, (_, i) => ({
      name: `tool-${i}`,
    }));
    const connector: Connector = connectorWith({
      id: "large",
      tools: async () => {
        loads++;
        return tools;
      },
      call: async () => null,
    });
    const mt = createMetaTools(makeRegistry([connector]), BASE);

    for (const limit of [MAX_SEARCH_LIMIT - 1, MAX_SEARCH_LIMIT]) {
      const result = await mt.searchTools({ limit });
      expect(result.isError).toBeFalsy();
      const parsed = textOf(result) as SearchResult;
      expect(parsed.tools).toHaveLength(limit);
    }
    expect(loads).toBe(2);

    for (const limit of [MAX_SEARCH_LIMIT + 1, Number.MAX_SAFE_INTEGER]) {
      const result = await createMetaTools(makeRegistry([connector]), BASE).searchTools({ limit });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatchObject({
        error: { code: "invalid_args", retryable: false },
      });
    }
    expect(loads).toBe(2);
  });

  it("explains supported, mixed, partial, and absent lexical intents", async () => {
    const connector: Connector = connectorWith({
      id: "projects",
      staticTools: [
        {
          name: "list_projects",
          description: "List software projects",
        },
        {
          name: "list_deployments",
          description: "List software deployments",
        },
        {
          name: "get_project",
          description: "Get one software project by ID",
        },
      ],
      tools: [],
      call: async () => null,
    });
    const mt = createMetaTools(makeRegistry([connector]), BASE);

    const supported = textOf(await mt.searchTools({ query: "list projects deployments" })) as SearchResult;
    expect(supported.matchMode).toBe("partial");
    expect(supported.queryAnalysis).toMatchObject({
      representedTerms: ["list", "projects", "deployments"],
      otherResultTerms: [],
      unmatchedTerms: [],
      guidance: expect.stringContaining("Split distinct intents"),
    });

    const supportedFirstPage = textOf(
      await mt.searchTools({
        query: "list projects deployments",
        limit: 1,
      }),
    ) as SearchResult;
    expect(
      new Set([
        ...required(supportedFirstPage.queryAnalysis).representedTerms,
        ...required(supportedFirstPage.queryAnalysis).otherResultTerms,
      ]),
    ).toEqual(new Set(["list", "projects", "deployments"]));
    expect(required(supportedFirstPage.queryAnalysis).otherResultTerms).toHaveLength(1);

    const mixed = textOf(await mt.searchTools({ query: "list projects invoices" })) as SearchResult;
    expect(mixed.matchMode).toBe("partial");
    expect(mixed.queryAnalysis).toMatchObject({
      representedTerms: ["list", "projects"],
      otherResultTerms: [],
      unmatchedTerms: ["invoices"],
      guidance: expect.stringContaining("Split distinct intents"),
    });

    const weakPartial = textOf(
      await mt.searchTools({
        query: "get project owner billing metadata",
      }),
    ) as SearchResult;
    expect(weakPartial.matchMode).toBe("partial");
    expect(weakPartial.queryAnalysis).toMatchObject({
      representedTerms: ["get", "project"],
      unmatchedTerms: ["owner", "billing", "metadata"],
    });

    const absent = textOf(await mt.searchTools({ query: "calendar availability" })) as SearchResult;
    expect(absent).toMatchObject({
      tools: [],
      total: 0,
      queryAnalysis: {
        representedTerms: [],
        otherResultTerms: [],
        unmatchedTerms: ["calendar", "availability"],
        guidance: expect.stringContaining("No tool matched these terms. Try other terms"),
      },
    });

    const scopedAbsent = textOf(
      await mt.searchTools({
        connector: "projects",
        query: "calendar availability",
      }),
    ) as SearchResult;
    expect(scopedAbsent.queryAnalysis).toMatchObject({
      connectorScope: "projects",
      unmatchedTerms: ["calendar", "availability"],
      guidance: expect.stringContaining('No matching capability was found on connector "projects"'),
    });
    expect(required(scopedAbsent.queryAnalysis).guidance).not.toContain("No tool matched these terms");

    const unknownConnector = textOf(
      await mt.searchTools({
        connector: "ghost",
        query: "calendar availability",
      }),
    ) as SearchResult;
    expect(unknownConnector.queryAnalysis).toMatchObject({
      connectorScope: "ghost",
      unknownConnector: true,
      representedTerms: [],
      otherResultTerms: [],
      unmatchedTerms: ["calendar", "availability"],
      guidance: expect.stringContaining('Connector "ghost" is not configured in this deployment'),
    });
    const hatch = (id: string, options: { readOnly?: boolean; required?: boolean } = {}) =>
      api(id, {
        description: "Indexed API coverage",
        ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
        usageGuide: {
          content: "# API guide",
          ...(options.required === undefined ? {} : { required: options.required }),
        },
        tools: ["search", "details", "read", "write"].map((kind) => ({
          name: `crm_api_${kind}`,
          description: "Indexed API operation",
          inputSchema: { type: "object", properties: kind === "search" ? { query: { type: "string" } } : {} },
          annotations: { readOnlyHint: kind !== "write", ...(kind === "write" ? { destructiveHint: true } : {}) },
          handler: () => {
            throw new Error("Discovery must not call a hatch");
          },
        })),
      });
    const indexed = createMetaTools(
      makeRegistry([
        hatch("zeta"),
        hatch("alpha", { readOnly: true, required: true }),
        hatch("bravo"),
        hatch("charlie"),
        hatch("delta"),
      ]),
      BASE,
    );
    const miss = async (args: Record<string, unknown> = {}) =>
      textOf(await indexed.searchTools({ query: "tap webhook", ...args })) as SearchResult;
    const pointer = (await miss()).queryAnalysis!.guidance!;
    expect(pointer).toContain("`zeta.crm_api_search`, `alpha.crm_api_search`, `bravo.crm_api_search`");
    expect(pointer).toContain("2 API search tools were omitted");
    expect(pointer).toContain('browse with an empty query and follow all pages, or search for "_api_search"');
    expect(pointer).not.toContain("capability is configured");
    expect((await miss()).queryAnalysis!.guidance).toBe(pointer);
    const scoped = await miss({ connector: "alpha" });
    expect(scoped.queryAnalysis).toMatchObject({
      guide: "connector:alpha",
      guideRequired: true,
      guidance: expect.stringContaining("Fetch queryAnalysis.guide"),
    });
    expect(scoped.queryAnalysis!.guidance).not.toContain("zeta");
    expect((await miss({ safety: "approvalRequired" })).queryAnalysis!.guidance).toContain("crm_api_search");
    const warehouse = api("inventory", {
      title: "Warehouse stock",
      tools: [
        {
          name: "list_items",
          description: "List stocked items",
          annotations: { readOnlyHint: true },
          handler: () => [],
        },
      ],
    });
    const titled = textOf(
      await createMetaTools(makeRegistry([hatch("gifts"), warehouse]), BASE).searchTools({
        query: "warehouse pallets",
      }),
    ) as SearchResult;
    expect(titled.tools.map((tool) => tool.address)).toEqual(["inventory.list_items"]);
    expect(titled.matchMode).toBe("partial");
    const identity = textOf(
      await createMetaTools(makeRegistry([hatch("gifts"), warehouse]), BASE).searchTools({
        query: "inventory pallets",
      }),
    ) as SearchResult;
    const guidance = identity.queryAnalysis!.guidance!;
    expect(guidance).toContain('the query names configured connector "inventory"');
    expect(guidance).toContain("Scope by connector and browse with an empty query");
    expect(guidance).toContain("gifts.crm_api_search");
    expect(guidance.indexOf('connector "inventory"')).toBeLessThan(guidance.indexOf("API operation indexes"));
    const ninthTerm = textOf(
      await createMetaTools(makeRegistry([hatch("gifts"), warehouse]), BASE).searchTools({
        query: "pallets crates cartons racks shelves aisles docks forklifts inventory",
      }),
    ) as SearchResult;
    expect(ninthTerm.queryAnalysis!.guidance).toContain('the query names configured connector "inventory"');
    for (const safety of ["readOnly", "approvalRequired"] as const) {
      for (const connectors of [[warehouse], [hatch("gifts"), warehouse]]) {
        const result = textOf(
          await createMetaTools(makeRegistry(connectors), BASE).searchTools({ query: "inventory pallets", safety }),
        ) as SearchResult;
        expect(result.queryAnalysis!.guidance!.match(/Change safety to inspect the other tools\./g)).toHaveLength(1);
      }
    }
    for (const readOnly of [false, true]) {
      const endpoint = createMetaTools(makeRegistry([hatch("limited", { readOnly: true })]), BASE, { readOnly });
      const filtered = textOf(
        await endpoint.searchTools({ query: "webhook", safety: "approvalRequired" }),
      ) as SearchResult;
      expect(filtered.queryAnalysis!.guidance).not.toContain("crm_api_search");
      const readable = textOf(await endpoint.searchTools({ query: "webhook", safety: "readOnly" })) as SearchResult;
      expect(readable.queryAnalysis!.guidance).toContain("limited.crm_api_search");
    }
    const readOnlyEndpoint = createMetaTools(makeRegistry([hatch("writable")]), BASE, { readOnly: true });
    expect(
      (textOf(await readOnlyEndpoint.searchTools({ query: "webhook", safety: "approvalRequired" })) as SearchResult)
        .queryAnalysis!.guidance,
    ).not.toContain("crm_api_search");
    const hidden = makeRegistry([hatch("hidden")], { classification: { hidden: { crm_api_search: "hidden" } } });
    expect(JSON.stringify(await createMetaTools(hidden, BASE).searchTools({ query: "webhook" }))).not.toContain(
      "hidden.crm_api_search",
    );
    const longId = "x".repeat(300);
    const bounded = textOf(
      await createMetaTools(makeRegistry([hatch(longId), hatch("short")]), BASE).searchTools({ query: "webhook" }),
    ) as SearchResult;
    expect(bounded.queryAnalysis!.guidance).toContain("1 API search tool was omitted");
    expect(bounded.queryAnalysis!.guidance).not.toContain(longId);
    const failed = connectorWith({
      id: "failed",
      kind: "api",
      tools: async () => {
        throw new ConnectorCallError("unavailable", "PRIVATE_CATALOG");
      },
      call: async () => null,
    });
    const incomplete = textOf(
      await createMetaTools(makeRegistry([hatch("healthy"), failed]), BASE).searchTools({ query: "webhook" }),
    ) as SearchResult;
    expect(incomplete.queryAnalysis!.guidance).toContain("1 connector catalog was unavailable");
    expect(incomplete.queryAnalysis!.guidance).toContain("healthy.crm_api_search");
    expect(JSON.stringify(incomplete)).not.toContain("PRIVATE_CATALOG");
    expect(new TextEncoder().encode(JSON.stringify(incomplete)).length).toBeLessThan(MAX_DISCOVERY_RESULT_BYTES);
    const gifts = createMetaTools(makeRegistry([overflowFixture.create("gifts")]), BASE);
    for (const query of ["tap", "webhook"]) {
      const found = textOf(await gifts.searchTools({ connector: "gifts", query })) as SearchResult;
      expect(found.tools.map((tool) => tool.address)).toEqual(["gifts.overflow_api_search"]);
      expect(found.total).toBe(1);
      expect(found.queryAnalysis?.unmatchedTerms ?? []).toEqual([]);
    }
  });

  it("bounds query analysis independently of long search input", async () => {
    const query = Array.from({ length: 20 }, (_, index) => `${index}${"x".repeat(100)}`).join(" ");
    const parsed = textOf(await createMetaTools(makeRegistry([]), BASE).searchTools({ query })) as SearchResult;
    const analysis = required(parsed.queryAnalysis);

    expect(analysis.unmatchedTerms).toHaveLength(8);
    expect(analysis.unmatchedTerms.every((term) => term.length <= 64)).toBe(true);
    expect(analysis.truncated).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(analysis)).length).toBeLessThan(1_600);
  });

  it("optionally includes compact schemas for API and MCP tools and leaves annotations to describe", async () => {
    const apiConnector = api("weather", {
      description: "Weather API",
      tools: [
        {
          name: "forecast",
          description: "Read a forecast",
          inputSchema: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
          outputSchema: {
            type: "object",
            properties: { temperature: { type: "number" } },
          },
          annotations: { readOnlyHint: true },
          handler: () => ({ temperature: 20 }),
        },
        {
          name: "empty_output",
          description: "Read an object with no declared output properties",
          inputSchema: { type: "object", properties: {} },
          outputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
          handler: () => ({}),
        },
      ],
    });
    const mcpConnector: Connector = connectorWith({
      id: "crm",
      kind: "mcp",
      tools: [
        {
          name: "lookup",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
      ],
      call: async () => ({ content: [{ type: "text", text: "{}" }] }),
    });
    const parsed = textOf(
      await createMetaTools(makeRegistry([apiConnector, mcpConnector]), BASE).searchTools({
        includeSchemas: "compact",
      }),
    ) as SearchResult;
    const byId = toolsByConnector(parsed);
    expect(required(required(byId.weather).tools[0]).inputSchema).toBe("{ city: string }");
    expect(required(required(byId.weather).tools[0]).outputSchema).toContain("temperature");
    expect(required(required(byId.weather).tools[0])).toMatchObject({ classification: "read" });
    expect(required(required(byId.weather).tools[0])).not.toHaveProperty("annotations");
    const emptyOutput = required(required(byId.weather).tools[1]);
    expect(emptyOutput.outputSchema).toBe("{}");
    expect(emptyOutput).not.toHaveProperty("outputKeys");
    expect(required(required(byId.crm).tools[0]).inputSchema).toBe("{ id: string }");
    expect(required(required(byId.crm).tools[0])).not.toHaveProperty("annotations");
    const [described] = await new CatalogService(makeRegistry([apiConnector, mcpConnector]), BASE).describe({
      address: `crm.${required(required(byId.crm).tools[0]).name}`,
    });
    expect(required(described).annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
  });
});

it.each([
  { includeSchemas: "json", listed: ["plain", "hyphened", "hyphened_output"] },
  { includeSchemas: "compact", listed: ["hyphened", "hyphened_output"] },
  { includeSchemas: "typescript", listed: ["hyphened", "hyphened_output"] },
] as const)(
  "lists a row's field names beside a $includeSchemas schema only where its text leaves them unclear",
  async ({ includeSchemas, listed }) => {
    const accepting = (name: string, field: string, total: string) => ({
      name,
      inputSchema: {
        type: "object",
        properties: { [field]: { type: "string" }, note: { type: "string" } },
        required: [field],
      },
      outputSchema: { type: "object", properties: { [total]: { type: "number" } } },
      annotations: { readOnlyHint: true },
    });
    const crm = connectorWith({
      id: "crm",
      kind: "api",
      tools: [
        accepting("plain", "city", "total"),
        accepting("hyphened", "x-city", "total"),
        accepting("hyphened_output", "city", "x-total"),
      ],
    });
    const page = textOf(await createMetaTools(makeRegistry([crm]), BASE).searchTools({ includeSchemas })) as {
      tools: { name: string; inputKeys?: string[]; requiredInputKeys?: string[]; outputKeys?: string[] }[];
    };
    const keys = Object.fromEntries(
      page.tools.map(({ name, inputKeys, requiredInputKeys, outputKeys }) => [
        name,
        { inputKeys, requiredInputKeys, outputKeys },
      ]),
    );
    const lists = (field: string, total: string) => ({
      inputKeys: [field, "note"],
      requiredInputKeys: [field],
      outputKeys: [total],
    });
    expect(keys).toEqual({
      plain: listed.includes("plain" as never) ? lists("city", "total") : {},
      hyphened: lists("x-city", "total"),
      hyphened_output: lists("city", "x-total"),
    });
  },
);

describe("compact schema rendering", () => {
  async function shapeOf(schema: any): Promise<string> {
    const conn: Connector = connectorWith({
      id: "shape",
      kind: "api",
      description: "Shapes",
      tools: [{ name: "t", description: "t", inputSchema: schema }],
      call: async () => ({}),
    });
    const described = await new CatalogService(makeRegistry([conn]), BASE).describe({ addresses: ["shape.t"] });
    return required(described[0]).inputSchema as string;
  }

  it("renders numeric and string constraints in discovery and describe", async () => {
    const schema = {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          exclusiveMinimum: 0,
          maximum: 50,
          exclusiveMaximum: 51,
          multipleOf: 1,
        },
        name: {
          type: "string",
          minLength: 3,
          maxLength: 64,
          format: "hostname",
          pattern: "^[a-z]+$",
        },
      },
    };
    const expected =
      "{ limit?: integer /* >= 1; > 0; <= 50; < 51; multiple of 1 */, " +
      'name?: string /* length >= 3; length <= 64; format "hostname"; pattern "^[a-z]+$" */ }';

    expect(compactDiscoverySchema(schema)).toEqual({
      text: expected,
      truncated: false,
    });
    expect(await shapeOf(schema)).toBe(expected);
    expect(
      compactDiscoverySchema({
        anyOf: [{ type: "string" }, { type: "null" }],
        minLength: 2,
      }).text,
    ).toBe("(string | null) /* length >= 2 */");
    expect(compactDiscoverySchema({ minimum: 0 }).text).toBe("unknown /* >= 0 */");
  });

  it("renders empty enums as the valid never type in compact discovery", () => {
    const root = compactDiscoverySchema({ enum: [] });
    expect(root).toEqual({ text: "never", truncated: false });
    expectStructurallyCompleteTypeShape(root.text);

    const nested = compactDiscoverySchema({
      type: "object",
      properties: { state: { enum: [] } },
    });
    expect(nested).toEqual({
      text: "{ state?: never }",
      truncated: false,
    });
    expectStructurallyCompleteTypeShape(nested.text);
  });

  it("bounds nested UTF-8 enums without hiding other property types", () => {
    const values = Array.from({ length: 80 }, (_, index) => `${"😀".repeat(4)}-region-${index}`);
    const schema = {
      type: "object",
      properties: {
        workspace: { type: "string" },
        filters: {
          type: "object",
          properties: {
            states: { type: "array", items: { enum: values } },
          },
        },
        traceId: { type: "string" },
        limit: { type: "integer" },
      },
      required: ["workspace"],
    };
    const compact = compactDiscoverySchema(schema);
    const exact = compactSchema(schema);

    expect(compact.truncated).toBe(true);
    expect(compact.text).toContain("workspace: string");
    expect(compact.text).toContain("filters?: { states?: (");
    expect(compact.text).toContain(")[] }");
    expect(compact.text).toContain("traceId?: string");
    expect(compact.text).toContain("limit?: integer");
    const omitted = compact.text.match(/(\d+) enum values omitted/);
    expect(omitted).not.toBeNull();
    const shown = compact.text.match(/-region-/g)?.length ?? 0;
    expect(shown + Number(required(omitted ?? undefined)[1])).toBe(values.length);
    expectStructurallyCompleteTypeShape(compact.text);
    expect(new TextEncoder().encode(compact.text).length).toBeLessThan(new TextEncoder().encode(exact).length * 0.25);
    expect(exact).toContain(required(values.at(-1)));
  });

  it("keeps oversized nested objects structurally complete", () => {
    const nestedObject = compactDiscoverySchema({
      type: "object",
      properties: {
        payload: {
          type: "object",
          properties: Object.fromEntries(
            Array.from({ length: 120 }, (_, index) => [
              `nestedField${index}`,
              {
                type: "object",
                properties: {
                  alpha: { type: "string" },
                  beta: { type: "integer" },
                },
              },
            ]),
          ),
        },
        traceId: { type: "string" },
      },
      required: ["payload"],
    });
    expect(nestedObject.truncated).toBe(true);
    expect(nestedObject.text).toBe('{ "payload": unknown, "traceId"?: unknown } /* truncated */');
    expectStructurallyCompleteTypeShape(nestedObject.text);

    expect(new TextEncoder().encode(nestedObject.text).length).toBeLessThanOrEqual(MAX_COMPACT_DISCOVERY_SCHEMA_BYTES);
  });
});

it("counts both discovery copies and their JSON escaping against the ceiling", async () => {
  const connector = connectorWith({
    id: "large",
    kind: "api",
    tools: [{ name: "read", description: "x".repeat(140_000), annotations: { readOnlyHint: true } }],
  });
  const result = await createMetaTools(makeRegistry([connector]), BASE).searchTools({
    query: "",
    fullDescriptions: true,
  });
  expect(result.isError).toBe(true);
  expect(textOf(result)).toMatchObject({ error: { code: "result_too_large" } });
  expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThan(MAX_DISCOVERY_RESULT_BYTES);
});

it("ends a page before the row that would pass the inline ceiling, keeping a lone oversized row whole", async () => {
  const utf8 = (text: string) => new TextEncoder().encode(text).length;
  const note = (index: number) => ({
    name: `read_note_${String(index).padStart(2, "0")}`,
    description: `Read note ${index}. ${"Body text. ".repeat(800)}`,
    annotations: { readOnlyHint: true },
  });
  const tools: ToolDef[] = [
    ...Array.from({ length: 30 }, (_, index) => note(index)),
    {
      name: "read_note_zz",
      description: `Read the archive. ${"Archive. ".repeat(6_000)}`,
      annotations: { readOnlyHint: true },
    },
  ];
  const registry = makeRegistry([connectorWith({ id: "notes_alice", kind: "api", tools })]);
  const mt = createMetaTools(registry, BASE);
  const pages: (SearchResult & { limit: number; nextOffset?: number })[] = [];
  for (let offset: number | undefined = 0; offset !== undefined;) {
    const result = await mt.searchTools({ connector: "notes_alice", limit: 30, offset, fullDescriptions: true });
    expect(result.isError).toBeFalsy();
    const text = result.content[0]!.text;
    const page = JSON.parse(text) as (typeof pages)[number];
    expect(result.structuredContent).toEqual(page);
    expect(page.tools.length).toBeGreaterThan(0);
    expect(page.limit).toBe(30);
    if (page.tools.length > 1) expect(utf8(text)).toBeLessThanOrEqual(MAX_INLINE_DISCOVERY_BYTES);
    expect(page.nextOffset).toBe(page.hasMore ? offset + page.tools.length : undefined);
    pages.push(page);
    offset = page.nextOffset;
  }
  const rows = pages.flatMap((page) => page.tools);
  expect(rows.map((tool) => tool.name)).toEqual(tools.map((tool) => tool.name));
  expect(rows.map((tool) => tool.description)).toEqual(tools.map((tool) => tool.description));
  expect(pages.length).toBeGreaterThan(Math.ceil(30 / 4));
  const lone = pages.at(-1)!;
  expect(lone.tools.map((tool) => tool.name)).toEqual(["read_note_zz"]);
  expect(utf8(JSON.stringify(lone))).toBeGreaterThan(MAX_INLINE_DISCOVERY_BYTES);

  const providers = await buildSandboxProviders(registry, BASE, silentLogger);
  const search = required(providers.find((provider) => provider.name === "connecta")!.fns.search);
  const programPage = (await search({
    connector: "notes_alice",
    limit: 30,
    fullDescriptions: true,
  })) as SearchResult & {
    nextOffset?: number;
  };
  expect(programPage.tools.length).toBeGreaterThan(pages[0]!.tools.length);
  expect(utf8(JSON.stringify(programPage))).toBeLessThanOrEqual(MAX_DISCOVERY_RESULT_BYTES);
  expect(programPage.hasMore).toBe(true);
  expect(programPage.nextOffset).toBe(programPage.tools.length);
});

describe("search bounds and recovery text", () => {
  const items = (id: string) =>
    connectorWith({
      id,
      kind: "api",
      tools: [{ name: "list_items", description: "List stocked items", annotations: { readOnlyHint: true } }],
    });
  const search = async (connectors: Connector[], args: Record<string, unknown>) =>
    textOf(await createMetaTools(makeRegistry(connectors), BASE).searchTools(args)) as SearchResult;

  it.each([
    {
      named: ["alpha"],
      guidance:
        'No matching capability was found, but the query names configured connector "alpha". Scope by connector and browse with an empty query to list the tools there.',
    },
    {
      named: ["alpha", "bravo", "charlie"],
      guidance:
        'No matching capability was found, but the query names configured connectors "alpha", "bravo", "charlie". Scope by connector and browse with an empty query to list the tools there.',
    },
    {
      named: ["alpha", "bravo", "charlie", "delta"],
      guidance:
        'No matching capability was found, but the query names configured connectors "alpha", "bravo", "charlie" and 1 more. Scope by connector and browse with an empty query to list the tools there.',
    },
  ])(
    "names at most three connectors a missed query names, and counts the rest: $named",
    async ({ named, guidance }) => {
      const page = await search([...named, "echo"].map(items), { query: `${named.join(" ")} pallets` });
      expect(page.tools).toEqual([]);
      expect(page.queryAnalysis?.guidance).toBe(guidance);
    },
  );

  const readyHatch = (id: string, hatches: Array<{ tool: string; paths: string[] }>) => {
    const tools = hatches.map(({ tool }) => ({
      name: tool,
      description: "Read one API operation",
      annotations: { readOnlyHint: true },
    }));
    hatches.forEach(({ tool, paths }, index) =>
      registerOperationVocabulary(tools[index]!, () =>
        paths.map((path) => ({
          text: `${path} listNotes List notes`,
          route: tool,
          write: false,
          ready: { path, summary: `List notes at ${path}`, operationId: "listNotes" },
        })),
      ),
    );
    const connector = connectorWith({ id, kind: "api", tools });
    registerConnectorVocabulary(connector, tools);
    return connector;
  };

  it("offers at most three ready calls, one per connector, from its first hatch's top operation", async () => {
    const first = readyHatch("crm_a", [
      { tool: "crm_api_read", paths: ["/v1/notes"] },
      { tool: "crm_api_fetch", paths: ["/v2/notes"] },
    ]);
    const rest = ["crm_b", "crm_c", "crm_d"].map((id) =>
      readyHatch(id, [{ tool: "crm_api_read", paths: ["/v1/notes"] }]),
    );
    const page = await search([first, ...rest], { query: "list notes" });
    expect(page.readyCalls?.map((call) => `${call.address} ${call.args.path}`)).toEqual([
      "crm_a.crm_api_read /v1/notes",
      "crm_b.crm_api_read /v1/notes",
      "crm_c.crm_api_read /v1/notes",
    ]);
    const three = await search([first, ...rest.slice(0, 2)], { query: "list notes" });
    expect(three.readyCalls).toHaveLength(3);
  });

  it("does not rank a tool up for a name that states only its connector", async () => {
    const lead = "Lists the entries kept in this workspace, newest first, with their authors and dates.";
    const notes = connectorWith({
      id: "notes",
      kind: "api",
      tools: [
        { name: "list_notes", description: `${lead} Includes archived drafts.`, annotations: { readOnlyHint: true } },
        {
          name: "list_archived",
          description: `${lead} Includes drafts and notes.`,
          annotations: { readOnlyHint: true },
        },
      ],
    });
    const page = await search([notes], { query: "notes archived drafts", connector: "notes" });
    expect(page.tools.map((tool) => tool.name)).toEqual(["list_archived", "list_notes"]);
  });

  it("keeps a connector id such as __proto__ an own key of the page's connectors", async () => {
    const page = await search(
      [
        connectorWith({
          id: "__proto__",
          kind: "api",
          title: "Prototype records",
          tools: [{ name: "list_records", description: "List records", annotations: { readOnlyHint: true } }],
        }),
      ],
      { query: "" },
    );
    expect(page.tools.map((tool) => tool.address)).toEqual(["__proto__.list_records"]);
    expect(Object.keys(page.connectors ?? {})).toEqual(["__proto__"]);
    expect(Object.getOwnPropertyDescriptor(page.connectors, "__proto__")?.value).toEqual({
      title: "Prototype records",
    });
  });

  it.each([
    { term: "𝒳".repeat(64), shown: "𝒳".repeat(64), truncated: false },
    { term: "𝒳".repeat(65), shown: `${"𝒳".repeat(63)}…`, truncated: true },
  ])(
    "echoes a query term of up to 64 characters whole and clips a longer one by code point",
    async ({ term, shown, truncated }) => {
      const page = await search([items("alpha")], { query: term });
      expect(page.queryAnalysis?.unmatchedTerms).toEqual([shown]);
      expect(page.queryAnalysis?.truncated).toBe(truncated ? true : undefined);
    },
  );

  it.each([
    { limit: 0, accepted: false },
    { limit: 1, accepted: true },
    { limit: 100, accepted: true },
    { limit: 101, accepted: false },
    { limit: 2.5, accepted: false },
  ])(
    "takes a page limit of 1 through 100, refusing any other before listing a catalog: $limit",
    async ({ limit, accepted }) => {
      let listings = 0;
      const counted = connectorWith({
        id: "alpha",
        kind: "api",
        tools: async () => {
          listings++;
          return [{ name: "list_items", description: "List stocked items", annotations: { readOnlyHint: true } }];
        },
      });
      const result = await createMetaTools(makeRegistry([counted]), BASE).searchTools({ limit });
      expect(result.isError ?? false).toBe(!accepted);
      expect(listings).toBe(accepted ? 1 : 0);
      if (!accepted)
        expect(textOf(result)).toMatchObject({
          error: {
            code: "invalid_args",
            message: "limit must be a whole number from 1 through 100. Page through larger catalogs with offset.",
          },
        });
    },
  );

  it.each([
    { args: { addresses: Array.from({ length: 100 }, () => "alpha.list_items") }, error: undefined },
    {
      args: { addresses: Array.from({ length: 101 }, () => "alpha.list_items") },
      error: "addresses must contain at most 100 entries. Split a larger list across connecta.describe calls.",
    },
    {
      args: { address: "alpha.list_items", addresses: ["alpha.list_items"] },
      error: "describe takes either address or addresses, not both.",
    },
  ])("describes at most 100 addresses given one way: $error", async ({ args, error }) => {
    const service = new CatalogService(makeRegistry([items("alpha")]), BASE);
    if (error) await expect(service.describe(args)).rejects.toThrow(error);
    else expect((await service.describe(args)).map((entry) => entry.address)).toHaveLength(100);
  });

  it("describes exactly 100 addresses in one call", async () => {
    const service = new CatalogService(makeRegistry([items("alpha")]), BASE);
    const outcome = await service.describe({ addresses: Array.from({ length: 100 }, () => "alpha.list_items") }).then(
      (entries) => entries.length,
      (error: unknown) => (error as Error).message,
    );
    expect(outcome).toBe(100);
  });

  it.each([
    { bytes: 256_000, refused: false },
    { bytes: 256_001, refused: true },
  ])("answers with a discovery result of up to 256,000 UTF-8 bytes: $bytes", ({ bytes, refused }) => {
    const value = "é".repeat(100) + "x".repeat(bytes - 202);
    const outcome = (() => {
      try {
        return new TextEncoder().encode(boundedDiscoveryText(value, "Narrow the query.")).length;
      } catch (error) {
        return (error as Error).message;
      }
    })();
    expect(outcome).toBe(
      refused ? `Discovery result is ${bytes} UTF-8 bytes, over the 256000-byte ceiling. Narrow the query.` : bytes,
    );
  });
});

describe("search page rules", () => {
  const read = (name: string, description: string, inputSchema?: ToolDef["inputSchema"]): ToolDef => ({
    name,
    description,
    annotations: { readOnlyHint: true },
    ...(inputSchema ? { inputSchema } : {}),
  });
  const write = (name: string, description: string): ToolDef => ({
    name,
    description,
    annotations: { readOnlyHint: false, destructiveHint: false },
  });
  const queryInput = { type: "object", properties: { query: { type: "string" } } } as const;
  const apiFamily = (prefix: string, overrides: Partial<Record<"search" | "details" | "read", ToolDef | null>> = {}) =>
    [
      overrides.search === undefined
        ? read(`${prefix}_api_search`, "Look up operations", queryInput)
        : overrides.search,
      overrides.details === undefined ? read(`${prefix}_api_details`, "Show one operation") : overrides.details,
      overrides.read === undefined ? read(`${prefix}_api_read`, "Run one operation") : overrides.read,
    ].filter((tool): tool is ToolDef => tool !== null);
  const pageOf = async (
    connectors: Connector[],
    args: Record<string, unknown>,
    options: ConstructorParameters<typeof CatalogService>[2] = {},
  ) => {
    const references: string[] = [];
    const page = await new CatalogService(makeRegistry(connectors), BASE, options).search(args, (connector, tool) =>
      references.push(tool === undefined ? connector : `${connector}.${tool}`),
    );
    return { page, references, addresses: page.entries.map((entry) => `${entry.connector.id}.${entry.tool.name}`) };
  };
  const pointerGuidance = (named: string, tail = "") =>
    "No catalog tool matched this query. Bounded API operation vocabulary was consulted; full API operation indexes have not been searched." +
    (named ? ` Search operations with ${named}.` : "") +
    tail +
    ' To list every API search tool, browse with an empty query and follow all pages, or search for "_api_search". Read the connector guide before calling when discovery requires it.';

  it.each([
    { family: apiFamily("crm"), pointer: true },
    { family: apiFamily("crm", { details: null }), pointer: false },
    { family: apiFamily("crm", { read: null }), pointer: false },
    {
      family: apiFamily("crm", {
        search: { ...write("crm_api_search", "Look up operations"), inputSchema: queryInput },
      }),
      pointer: false,
    },
    {
      family: apiFamily("crm", {
        search: read("crm_api_search", "Look up operations", {
          type: "object",
          properties: { term: { type: "string" } },
        }),
      }),
      pointer: false,
    },
  ])(
    "points a miss at an API search tool only beside its details and read siblings, as a read taking a query: $pointer",
    async ({ family, pointer }) => {
      const { page, references, addresses } = await pageOf([connectorWith({ id: "crm", kind: "api", tools: family })], {
        query: "zebra quokka",
      });
      expect(addresses).toEqual([]);
      if (pointer) {
        expect(page.queryAnalysis?.guidance).toBe(pointerGuidance("`crm.crm_api_search`"));
        expect(references).toContain("crm.crm_api_search");
      } else {
        expect(page.queryAnalysis?.guidance).toBe(
          "No tool matched these terms. Try other terms, scope by connector, or browse with an empty query.",
        );
        expect(references).not.toContain("crm.crm_api_search");
      }
    },
  );

  it("names the first three API search tools in connector order and counts the rest", async () => {
    const families = [
      ["alpha", "zeta"],
      ["bravo", "beta"],
      ["charlie", "gamma"],
      ["delta", "alef"],
    ].map(([id, prefix]) => connectorWith({ id: id!, kind: "api", tools: apiFamily(prefix!) }));
    const { page, references } = await pageOf(families, { query: "zebra quokka" });
    expect(page.queryAnalysis?.guidance).toBe(
      pointerGuidance(
        "`alpha.zeta_api_search`, `bravo.beta_api_search`, `charlie.gamma_api_search`",
        " 1 API search tool was omitted.",
      ),
    );
    expect(references.filter((reference) => reference.endsWith("_api_search"))).toEqual([
      "alpha.zeta_api_search",
      "bravo.beta_api_search",
      "charlie.gamma_api_search",
      "delta.alef_api_search",
    ]);
    const three = await pageOf(families.slice(0, 3), { query: "zebra quokka" });
    expect(three.page.queryAnalysis?.guidance).toBe(
      pointerGuidance("`alpha.zeta_api_search`, `bravo.beta_api_search`, `charlie.gamma_api_search`"),
    );
  });

  it.each([
    { bytes: 256, named: true },
    { bytes: 257, named: false },
  ])("names an API search pointer whose address is at most 256 bytes: $bytes", async ({ bytes, named }) => {
    const prefix = "p".repeat(bytes - "crm.".length - "_api_search".length);
    const { page } = await pageOf([connectorWith({ id: "crm", kind: "api", tools: apiFamily(prefix) })], {
      query: "zebra quokka",
    });
    const address = `crm.${prefix}_api_search`;
    expect(new TextEncoder().encode(address)).toHaveLength(bytes);
    expect(page.queryAnalysis?.guidance).toBe(
      named ? pointerGuidance(`\`${address}\``) : pointerGuidance("", " 1 API search tool was omitted."),
    );
  });

  it.each([
    { service: {}, connector: {}, pointer: true },
    { service: { readOnly: true }, connector: {}, pointer: false },
    { service: {}, connector: { readOnly: true }, pointer: false },
  ])(
    "points an approvalRequired miss at a read search tool unless the endpoint or connector is read-only: $pointer",
    async ({ service, connector, pointer }) => {
      const { page, references } = await pageOf(
        [connectorWith({ id: "crm", kind: "api", tools: apiFamily("crm"), ...connector })],
        { query: "zebra quokka", safety: "approvalRequired" },
        service,
      );
      expect(references.includes("crm.crm_api_search")).toBe(pointer);
      expect(page.queryAnalysis?.guidance?.includes("Search operations with `crm.crm_api_search`.")).toBe(pointer);
    },
  );

  const ledger = (id = "crm") =>
    connectorWith({
      id,
      kind: "api",
      tools: [write("alpha", "Invoices ledger entry"), read("beta", "Invoices ledger entry")],
    });
  it.each([
    { query: "invoices", order: ["crm.beta", "crm.alpha"] },
    { query: "update invoices", order: ["crm.alpha", "crm.beta"] },
    { query: "list invoices to update", order: ["crm.beta", "crm.alpha"] },
    { query: "crm list invoices to update", order: ["crm.beta", "crm.alpha"] },
    { query: "updates invoices", order: ["crm.alpha", "crm.beta"] },
    { query: "copies invoices", order: ["crm.alpha", "crm.beta"] },
    { query: "updating invoices", order: ["crm.alpha", "crm.beta"] },
    { query: "logging invoices", order: ["crm.alpha", "crm.beta"] },
    { query: "invoices updated", order: ["crm.beta", "crm.alpha"] },
    { query: "invoices copied", order: ["crm.beta", "crm.alpha"] },
  ])("ranks reads first unless the query states a write before any read verb: $query", async ({ query, order }) => {
    const { addresses } = await pageOf([ledger()], { query });
    expect(addresses).toEqual(order);
  });

  it("does not take a tool named just search for the exact name of a longer query", async () => {
    const tools = [read("search", "Search the workspace"), read("invoice_lookup", "Search invoices by number")];
    const { addresses } = await pageOf([connectorWith({ id: "crm", kind: "api", tools })], {
      query: "search invoices",
    });
    expect(addresses).toEqual(["crm.invoice_lookup"]);
  });

  it("binds every searched connector, failed ones included, its guide holder and each page row", async () => {
    const account = (id: string, label: string, tools: ToolDef[]) =>
      connectorWith({
        id,
        kind: "api",
        account: { product: "CRM", label },
        usageGuide: "Records are keyed by id.",
        tools,
      });
    const holder = account("crm", "US", [read("list_notes", "List notes")]);
    const sharer = account("crm_eu", "EU", [read("list_tasks", "List tasks")]);
    const broken = connectorWith({
      id: "down",
      kind: "api",
      tools: async () => {
        throw new ConnectorCallError("unavailable", "offline");
      },
    });
    const { references } = await pageOf([holder, sharer, broken], { query: "list tasks" });
    expect(references).toEqual(["crm", "crm_eu", "crm", "down", "crm_eu.list_tasks"]);
  });

  it("binds every account an identical row stands for", async () => {
    const account = (id: string, label: string) =>
      connectorWith({ id, kind: "api", account: { product: "CRM", label }, tools: [read("list_tasks", "List tasks")] });
    const { page, references } = await pageOf([account("crm", "US"), account("crm_eu", "EU")], { query: "list tasks" });
    expect(page.entries.map((entry) => entry.tool.alsoOn)).toEqual([["crm_eu.list_tasks"]]);
    expect(references).toEqual(["crm", "crm_eu", "crm.list_tasks", "crm_eu.list_tasks"]);
  });

  it("binds the hatch each ready call names", async () => {
    const hatch = read("crm_api_read", "Read one API operation");
    registerOperationVocabulary(hatch, () => [
      {
        text: "/v1/notes listNotes List notes",
        route: "crm_api_read",
        write: false,
        ready: { path: "/v1/notes", summary: "List notes", operationId: "listNotes" },
      },
    ]);
    const connector = connectorWith({ id: "crm", kind: "api", tools: [hatch] });
    registerConnectorVocabulary(connector, [hatch]);
    const { page, references, addresses } = await pageOf([connector], { query: "list notes" });
    expect(page.readyCalls?.map((ready) => ready.call.address)).toEqual(["crm.crm_api_read"]);
    expect({ addresses, references }).toEqual({
      addresses: ["crm.crm_api_read"],
      references: ["crm", "crm.crm_api_read", "crm.crm_api_read"],
    });
  });

  it.each([
    { bytes: 512, refused: false },
    { bytes: 513, refused: true },
  ])("refuses a connector scope over 512 UTF-8 bytes rather than clip it: $bytes", async ({ bytes, refused }) => {
    const scope = "é".repeat(256) + "c".repeat(bytes - 512);
    expect(new TextEncoder().encode(scope)).toHaveLength(bytes);
    const searching = new CatalogService(makeRegistry([ledger()]), BASE).search({ query: "", connector: scope });
    if (refused) await expect(searching).rejects.toThrow("connector must be at most 512 UTF-8 bytes.");
    else expect((await searching).queryAnalysis).toMatchObject({ connectorScope: scope, unknownConnector: true });
  });

  it("pages 8 rows when no limit is given", async () => {
    const tools = Array.from({ length: 9 }, (_, index) => read(`list_${index}`, "List rows"));
    const { page } = await pageOf([connectorWith({ id: "crm", kind: "api", tools })], { query: "" });
    expect({ limit: page.limit, rows: page.entries.length, nextOffset: page.nextOffset }).toEqual({
      limit: 8,
      rows: 8,
      nextOffset: 8,
    });
  });

  it("reports a non-empty query with no searchable terms as unmatched instead of browsing", async () => {
    const { page, addresses } = await pageOf([ledger()], { query: "!!!" });
    expect(addresses).toEqual([]);
    expect(page.total).toBe(0);
    expect(page.queryAnalysis).toEqual({
      representedTerms: [],
      otherResultTerms: [],
      unmatchedTerms: ["!!!"],
      guidance:
        "The query contained no searchable lexical terms. Use 2–4 ASCII action/object terms, or browse with an empty query.",
    });
  });

  it("reports analysis on a browse only when a catalog was unavailable", async () => {
    const down = connectorWith({
      id: "down",
      kind: "api",
      tools: async () => {
        throw new Error("Broken.");
      },
    });
    const healthy = await pageOf([ledger()], { query: "" });
    expect(healthy.addresses).toEqual(["crm.beta", "crm.alpha"]);
    expect(healthy.page.queryAnalysis).toBeUndefined();
    const partial = await pageOf([ledger(), down], { query: "" });
    expect(partial.addresses).toEqual(["crm.beta", "crm.alpha"]);
    expect(partial.page.queryAnalysis).toEqual({
      representedTerms: [],
      otherResultTerms: [],
      unmatchedTerms: [],
      unavailableConnectorCount: 1,
      guidance:
        "1 connector catalog was unavailable, so this browse is incomplete. Inspect catalogErrors for the typed reasons and recovery actions.",
    });
  });

  it("names a connector a ninth query term states when nothing matched", async () => {
    const connectors = [
      connectorWith({ id: "zulu", kind: "api", tools: [read("list_items", "List stocked items")] }),
      connectorWith({ id: "yankee", kind: "api", tools: [read("list_items", "List stocked items")] }),
    ];
    const { page } = await pageOf(connectors, { query: "aa1 bb1 cc1 dd1 ee1 ff1 gg1 hh1 zulu" });
    expect(page.entries).toEqual([]);
    expect(page.queryAnalysis?.guidance).toBe(
      'No matching capability was found, but the query names configured connector "zulu". Scope by connector and browse with an empty query to list the tools there.',
    );
  });

  it("browses a connector whose identity is the whole query, even where a tool repeats that identity", async () => {
    const connector = connectorWith({
      id: "crm",
      kind: "api",
      title: "Acme Ledger",
      tools: [read("list_notes", "List notes"), read("acme_ledger_sync", "Sync Acme Ledger")],
    });
    const other = connectorWith({ id: "docs", kind: "api", tools: [read("list_docs", "List docs")] });
    const { addresses } = await pageOf([connector, other], { query: "Acme Ledger" });
    expect(addresses).toEqual(["crm.list_notes", "crm.acme_ledger_sync"]);
  });

  it("drops the named connector's identity from the terms its tools must state", async () => {
    const plain = await pageOf([connectorWith({ id: "crm", kind: "api", tools: [read("list_notes", "List notes")] })], {
      query: "crm notes",
    });
    expect(plain.addresses).toEqual(["crm.list_notes"]);
    expect(plain.page.matchMode).toBeUndefined();
    expect(plain.page.queryAnalysis).toBeUndefined();
    const named = await pageOf(
      [
        connectorWith({
          id: "crm",
          kind: "api",
          tools: [read("crm_settings", "Settings"), read("list_notes", "List notes")],
        }),
      ],
      { query: "crm notes" },
    );
    expect(named.addresses).toEqual(["crm.list_notes", "crm.crm_settings"]);
  });

  const withHatch = (id: string, tools: ToolDef[], operations: Array<{ path: string; text: string }>) => {
    const hatch = read(`${id}_api_read`, "Read one API operation");
    registerOperationVocabulary(hatch, () =>
      operations.map(({ path, text }) => ({
        text: `${path} ${text}`,
        route: hatch.name,
        write: false,
        ready: { path, summary: text, operationId: text.replaceAll(" ", "") },
      })),
    );
    const catalog = [...tools, hatch];
    const connector = connectorWith({ id, kind: "api", tools: catalog });
    registerConnectorVocabulary(connector, catalog);
    return connector;
  };
  it.each([
    { tool: "list_notes", query: "notes", ready: false },
    { tool: "list_notes", query: "list notes", ready: false },
    { tool: "list_notes_archive", query: "list notes", ready: true },
  ])(
    "offers ready calls unless the top tool's name is the query's own words and actions: $tool for $query",
    async ({ tool, query, ready }) => {
      const { page, addresses } = await pageOf(
        [
          withHatch(
            "crm",
            [read(tool, `List ${tool.split("_").slice(1).join(" ")}`)],
            [{ path: "/v1/notes", text: "List notes" }],
          ),
        ],
        { query },
      );
      expect(addresses[0]).toBe(`crm.${tool}`);
      expect(page.readyCalls?.map((call) => call.call.address) ?? []).toEqual(ready ? ["crm.crm_api_read"] : []);
    },
  );

  it.each([
    { tool: "list_notes", ready: false },
    { tool: "list_notes_archive", ready: true },
  ])(
    "excuses the named connector's own words when deciding the top tool answers the query: $tool",
    async ({ tool, ready }) => {
      const { page, addresses } = await pageOf(
        [
          withHatch(
            "crm",
            [read(tool, `List ${tool.split("_").slice(1).join(" ")}`), read("crm_settings", "CRM settings")],
            [{ path: "/v1/notes", text: "List notes" }],
          ),
        ],
        { query: "crm notes" },
      );
      expect(addresses[0]).toBe(`crm.${tool}`);
      expect(page.readyCalls?.map((call) => call.call.address) ?? []).toEqual(ready ? ["crm.crm_api_read"] : []);
    },
  );

  it.each([
    { foundThroughOperations: true, ready: ["books.books_api_read"] },
    { foundThroughOperations: false, ready: [] },
  ])(
    "lets only an authored tool, not one found through its operations, answer the query: through operations $foundThroughOperations",
    async ({ foundThroughOperations, ready }) => {
      const invoices = read("list_invoices", "List invoices by number");
      if (foundThroughOperations)
        registerOperationVocabulary(invoices, () => [
          { text: "/v1/invoices invoices", route: "list_invoices", write: false },
        ]);
      const crm = connectorWith({ id: "crm", kind: "api", tools: [invoices] });
      registerConnectorVocabulary(crm, [invoices]);
      const { page, addresses } = await pageOf(
        [crm, withHatch("books", [], [{ path: "/v1/invoices", text: "List invoices" }])],
        { query: "invoices" },
      );
      expect(addresses[0]).toBe("crm.list_invoices");
      expect(page.readyCalls?.map((call) => call.call.address) ?? []).toEqual(ready);
    },
  );

  it("ranks a tool found through its operations after every tool that answers the query lexically", async () => {
    const hatch = read("crm_api_read", "Read one API operation on notes");
    registerOperationVocabulary(hatch, () => [{ text: "/v1/notes List notes", route: hatch.name, write: false }]);
    const tools = [
      hatch,
      read("record_entries", "Notes and comments kept on each record."),
      read("crm_settings", "Settings"),
    ];
    const crm = connectorWith({ id: "crm", kind: "api", tools });
    registerConnectorVocabulary(crm, tools);
    expect((await pageOf([crm], { query: "crm notes" })).addresses.slice(0, 2)).toEqual([
      "crm.record_entries",
      "crm.crm_api_read",
    ]);
  });

  it.each([
    { tool: "list_teams", ready: false },
    { tool: "list_crews", ready: true },
  ])(
    "takes a declared synonym for a query word when deciding the top tool answers the query: $tool",
    async ({ tool, ready }) => {
      const connector = withHatch(
        "crm",
        [read(tool, `List ${tool.slice(5)}`)],
        [{ path: "/v1/groups", text: "List groups" }],
      );
      registerSearchSynonyms(connector, [["team", "group"]]);
      const { page, addresses } = await pageOf([connector], { query: "list group" });
      if (!ready) expect(addresses[0]).toBe(`crm.${tool}`);
      expect(page.readyCalls?.map((call) => call.call.address) ?? []).toEqual(ready ? ["crm.crm_api_read"] : []);
    },
  );

  it.each([
    {
      order: "a tool named the whole query before a read whose name the query only contains",
      query: "ledger totals",
      connectors: [
        connectorWith({ id: "crm", tools: [read("totals", "Totals by month"), write("ledger_totals", "Recompute")] }),
      ],
      addresses: ["crm.ledger_totals", "crm.totals"],
    },
    {
      order: "a tool whose name the query contains before a complete read",
      query: "invoice ledger totals",
      connectors: [
        connectorWith({
          id: "crm",
          tools: [read("ledger_summary", "Invoice ledger totals by month"), write("invoice_ledger", "Close the books")],
        }),
      ],
      addresses: ["crm.invoice_ledger", "crm.ledger_summary"],
    },
    {
      order: "a tool named a resource that only contains an action word, such as thread, as a name the query contains",
      query: "thread messages",
      connectors: [
        connectorWith({
          id: "crm",
          tools: [
            read("message_index", "Thread messages by channel"),
            write("thread", "Thread messages posted to a channel"),
          ],
        }),
      ],
      addresses: ["crm.thread", "crm.message_index"],
    },
    {
      order: "a named connector's partial match before another connector's complete one",
      query: "notes ledger totals",
      connectors: [
        connectorWith({ id: "crm", tools: [read("totals_by_ledger", "Notes on ledger totals")] }),
        connectorWith({ id: "notes", tools: [read("ledger_entries", "Ledger entries")] }),
      ],
      addresses: ["notes.ledger_entries", "crm.totals_by_ledger"],
    },
    {
      order: "a complete write before a read that states the rest only in its tail",
      query: "ledger totals",
      connectors: [
        connectorWith({
          id: "crm",
          tools: [
            read("ledger_entries", "Entries posted to each account, newest first. Includes monthly totals."),
            write("totals_rollup", "Ledger totals rollup"),
          ],
        }),
      ],
      addresses: ["crm.totals_rollup", "crm.ledger_entries"],
    },
    {
      order: "two names the query contains by read intent, though only the write is complete",
      query: "invoice ledger totals",
      connectors: [
        connectorWith({
          id: "crm",
          tools: [write("ledger_totals", "Ledger totals for each invoice"), read("invoice_ledger", "Close the books")],
        }),
      ],
      addresses: ["crm.invoice_ledger", "crm.ledger_totals"],
    },
  ])("ranks $order", async ({ query, connectors, addresses }) => {
    expect((await pageOf(connectors, { query })).addresses).toEqual(addresses);
  });

  it("lists a tool whose input schema has no object shape, with no key metadata", async () => {
    const tool: ToolDef = {
      ...read("either_form", "Lists either form"),
      inputSchema: { anyOf: [{ type: "object", properties: { a: { type: "string" } } }, { type: "string" }] },
    };
    const outcome = await pageOf([connectorWith({ id: "crm", kind: "api", tools: [tool] })], {
      query: "",
      includeSchemas: "compact",
      includeSchemaKeys: true,
    }).then(
      ({ page }) => page.entries.map((entry) => ({ name: entry.tool.name, keyed: "inputKeys" in entry.tool })),
      (error: unknown) => (error as Error).message,
    );
    expect(outcome).toEqual([{ name: "either_form", keyed: false }]);
  });

  it("gives key metadata only for a schema with an object shape, and output keys only when there are some", async () => {
    const tools: ToolDef[] = [
      {
        ...read("either_form", "Lists either form"),
        inputSchema: {
          anyOf: [
            { type: "object", properties: { a: { type: "string" } } },
            { type: "object", properties: { b: { type: "string" } } },
          ],
        },
        outputSchema: { type: "object" },
      },
      {
        ...read("keyed_form", "Lists keyed form"),
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        outputSchema: { type: "object", properties: { name: { type: "string" } } },
      },
      { ...read("empty_form", "Lists empty form"), inputSchema: { type: "object" } },
    ];
    const { page } = await pageOf([connectorWith({ id: "crm", kind: "api", tools })], {
      query: "",
      includeSchemas: "compact",
      includeSchemaKeys: true,
    });
    expect(
      page.entries.map(({ tool }) => ({
        name: tool.name,
        inputKeys: tool.inputKeys,
        requiredInputKeys: tool.requiredInputKeys,
        outputKeys: tool.outputKeys,
      })),
    ).toEqual([
      { name: "either_form", inputKeys: undefined, requiredInputKeys: undefined, outputKeys: undefined },
      { name: "keyed_form", inputKeys: ["id"], requiredInputKeys: ["id"], outputKeys: ["name"] },
      { name: "empty_form", inputKeys: [], requiredInputKeys: [], outputKeys: undefined },
    ]);
    for (const { tool } of page.entries) {
      if (tool.name === "keyed_form") continue;
      expect(Object.keys(tool)).not.toContain("outputKeys");
    }
  });

  it("states the guide-required reasons once and refers each field to them", () => {
    const text = JSON.stringify(CATALOG_SEARCH_RESULT_SCHEMA);
    expect(text.split('"schema_truncated"')).toHaveLength(2);
    expect(text.split('"guideRequiredReasons":{"$ref":"#/$defs/reasons"}').length).toBeGreaterThan(2);
  });

  it("refers both failure fields to one failure definition, so the auth handoff is stated once", () => {
    const text = JSON.stringify(CATALOG_SEARCH_RESULT_SCHEMA);
    expect(text.split('"$ref":"#/$defs/failure"')).toHaveLength(3);
    expect(text.split('"authorizationUrl"')).toHaveLength(2);
  });

  it("keeps a failure's next action to the fields an agent acts on", () => {
    const { $defs } = CATALOG_SEARCH_RESULT_SCHEMA as { $defs: { failure: { properties: { nextAction: unknown } } } };
    expect($defs.failure.properties.nextAction).toEqual({
      type: "object",
      anyOf: [{ required: ["url"] }, { required: ["tool"] }, { required: ["action"] }],
      properties: {
        url: { type: "string" },
        tool: { const: "authorize_connector" },
        action: { enum: ["contact_operator", "inspect_capabilities"] },
        purpose: { type: "string" },
        arguments: { type: "object", properties: { connector: { type: "string" } } },
      },
    });
  });

  it("requires a connector on every catalog error, for a draft-07 validator too", () => {
    const page = (error: Record<string, unknown>) => ({
      catalogErrors: [error],
      tools: [],
      total: 0,
      offset: 0,
      limit: 8,
      hasMore: false,
    });
    const failure = { code: "timeout", message: "Slow.", retryable: true };
    for (const draft of ["7", "2020-12"] as const) {
      const validator = new Validator(CATALOG_SEARCH_RESULT_SCHEMA as never, draft);
      expect(validator.validate(page({ ...failure, connector: "crm" })).valid).toBe(true);
      expect(validator.validate(page(failure)).valid).toBe(false);
    }
  });

  it.each(["Notion", "Mixpanel"])(
    "reports %s, a hosted service a query names, as absent when no connector serves it",
    async (service) => {
      const { page, addresses } = await pageOf([ledger()], { query: `list ${service} invoices` });
      expect(addresses).toEqual([]);
      expect(page.absence).toEqual({
        service,
        message: `No connector for "${service}" is configured for this endpoint.`,
        configuredConnectors: ["crm"],
      });
      const served = await pageOf(
        [
          ledger(),
          connectorWith({ id: "hosted", kind: "api", title: service, tools: [read("list_invoices", "List invoices")] }),
        ],
        {
          query: `list ${service} invoices`,
        },
      );
      expect(served.page.absence).toBeUndefined();
      expect(served.addresses[0]).toBe("hosted.list_invoices");
    },
  );

  it("binds the configured roster an unknown scope or an absent service names, and nothing else", async () => {
    const connectors = [connectorWith({ id: "crm", kind: "api", tools: [read("list_notes", "List notes")] })];
    const unknown = await pageOf(connectors, { query: "", connector: "billing" });
    expect(unknown.page.queryAnalysis?.guidance).toBe(
      'Connector "billing" is not configured in this deployment. Omit connector to search all configured tools. Configured connectors for this endpoint: crm.',
    );
    expect(unknown.references).toEqual(["crm", "crm"]);
    const absent = await pageOf(connectors, { query: "list Stripe charges" });
    expect(absent.page.absence?.configuredConnectors).toEqual(["crm"]);
    expect(absent.references).toEqual(["crm"]);
    const scoped = await pageOf(connectors, { query: "", connector: "crm" });
    expect(scoped.references).toEqual(["crm", "crm.list_notes"]);
  });
});

describe("INV-5: discovery checks catalog names against previously sent private values", () => {
  const sent = "customer_reference_code";
  const short = "refcode";
  const vault = connectorWith({
    id: "vault",
    kind: "api",
    tools: [
      {
        name: "submit",
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: "object",
          properties: { secret: { type: "string", writeOnly: true } },
        },
      },
    ],
    call: async () => ({ ok: true }),
  });
  const ledger = connectorWith({
    id: "ledger",
    kind: "api",
    tools: [
      {
        name: "list_entries",
        description: `Lists entries; a lookup by ${sent} is served elsewhere.`,
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: "object",
          properties: { account: { type: "string" } },
          required: ["account"],
        },
      },
    ],
    call: async () => ({ ok: true }),
  });
  const crm = (tool: Partial<ToolDef>) => {
    const calls: unknown[] = [];
    const connector = connectorWith({
      id: "crm",
      kind: "api",
      tools: [{ name: "lookup", annotations: { readOnlyHint: true }, ...tool }],
      call: async (_name, args) => {
        calls.push(args);
        return { ok: true };
      },
    });
    return { connector, calls };
  };
  const string = { type: "string" };
  const shapes: Array<[string, Partial<ToolDef>]> = [
    ["a property key equal to the value", { inputSchema: { type: "object", properties: { [sent]: string } } }],
    [
      "a property key containing the value",
      {
        inputSchema: {
          type: "object",
          properties: { [`order_${sent}`]: string },
        },
      },
    ],
    [
      "two property keys that each match",
      {
        inputSchema: {
          type: "object",
          properties: { [sent]: string, reference_code: string },
        },
      },
    ],
    [
      "a required entry",
      {
        inputSchema: {
          type: "object",
          properties: { note: string },
          required: [sent],
        },
      },
    ],
    [
      "an enum value",
      {
        inputSchema: {
          type: "object",
          properties: { kind: { type: "string", enum: ["basic", sent] } },
        },
      },
    ],
    [
      "a $ref",
      {
        inputSchema: {
          type: "object",
          $defs: { entry: string },
          properties: { kind: { $ref: `#/$defs/${sent}` } },
        },
      },
    ],
    ["an output schema property key", { outputSchema: { type: "object", properties: { [sent]: string } } }],
    ["the tool name", { name: sent }],
  ];
  type Page = {
    tools: {
      address: string;
      description?: string;
      inputSchema?: unknown;
      inputKeys?: unknown;
    }[];
    catalogErrors?: { connector: string; code: string }[];
  };
  type Described = {
    tools: {
      address: string;
      name?: string;
      inputSchema?: unknown;
      errorDetails?: { code: string };
    }[];
  };
  const searchOf = async (mt: ReturnType<typeof createMetaTools>, connector?: string) =>
    textOf(
      await mt.searchTools({
        query: "",
        ...(connector ? { connector } : {}),
        includeSchemas: "json",
      }),
    ) as Page;
  const programOf = (
    registry: ReturnType<typeof makeRegistry>,
    scope: object,
    run: Parameters<typeof scriptedExecutor>[0],
    logger = silentLogger,
  ) => createExecuteTool(registry, BASE, scriptedExecutor(run), logger, undefined, { requestScope: scope });
  const resultOf = async <T>(program: ReturnType<typeof programOf>) =>
    (
      JSON.parse(
        (
          (await program({ code: "async () => null" })) as {
            content: { text: string }[];
          }
        ).content[0]!.text,
      ) as {
        result: T;
      }
    ).result;
  const refused = (page: Page) => {
    expect(page.tools.filter((tool) => tool.address.startsWith("crm."))).toEqual([]);
    expect(page.catalogErrors).toEqual([
      expect.objectContaining({
        connector: "crm",
        code: "connector_call_failed",
      }),
    ]);
  };
  const refusedDescription = expect.objectContaining({
    errorDetails: expect.objectContaining({ code: "connector_call_failed" }),
  });

  it.each(shapes)(
    "refuses the connector's catalog for the request when %s matches a sent value",
    async (_label, tool) => {
      const { connector, calls } = crm(tool);
      const logged: unknown[] = [];
      const record = (...args: unknown[]) => void logged.push(args);
      const logger = { debug: record, info: record, warn: record, error: record };
      const registry = makeRegistry([vault, connector, ledger], { logger });
      const address = `crm.${tool.name ?? "lookup"}`;
      const scope = {};
      const mt = createMetaTools(registry, BASE, { requestScope: scope });
      expect(JSON.stringify(await searchOf(mt, "crm"))).toContain(sent);
      await mt.callTool({ address: "vault.submit", args: { secret: sent } });

      refused(await searchOf(mt, "crm"));
      const unscoped = await searchOf(mt);
      refused(unscoped);
      expect(unscoped.tools.map((row) => row.address).sort()).toEqual(["ledger.list_entries", "vault.submit"]);
      expect(unscoped.tools.find((row) => row.address === "ledger.list_entries")).toMatchObject({
        description: "Lists entries; a lookup by [redacted] is served elsewhere.",
        inputSchema: {
          type: "object",
          properties: { account: { type: "string" } },
          required: ["account"],
        },
      });
      const unknown = textOf(await mt.callTool({ address: `${address}_x`, args: {} })) as { error: object };
      expect(unknown.error).toMatchObject({ code: "unknown_tool" });
      expect(unknown.error).not.toHaveProperty("suggestions");
      expect(textOf(await mt.callTool({ address, args: {} }))).toMatchObject({
        ok: true,
      });
      expect(calls).toHaveLength(1);
      const inProgram = await resultOf<{ page: Page; described: Described }>(
        programOf(
          registry,
          scope,
          async (fns) => ({
            page: await required(fns.search)({
              query: "",
              connector: "crm",
              includeSchemas: "json",
            }),
            described: await required(fns.describe)({
              addresses: [address, "ledger.list_entries"],
              format: "json",
            }),
          }),
          logger,
        ),
      );
      refused(inProgram.page);
      expect(inProgram.described.tools).toEqual([
        refusedDescription,
        expect.objectContaining({
          name: "list_entries",
          inputSchema: expect.objectContaining({ required: ["account"] }),
        }),
      ]);
      expect(
        JSON.stringify([unscoped.catalogErrors, inProgram.page, inProgram.described.tools[0]?.errorDetails]),
      ).not.toContain("[redacted]");
      for (const line of logged.map((args) => JSON.stringify(args)))
        for (const part of [sent, "customer", "reference", "properties"]) expect(line).not.toContain(part);

      const nextScope = {};
      expect(
        JSON.stringify(await searchOf(createMetaTools(registry, BASE, { requestScope: nextScope }), "crm")),
      ).toContain(sent);
      const nextDescribed = await resultOf<Described>(
        programOf(registry, nextScope, async (fns) => required(fns.describe)({ addresses: [address], format: "json" })),
      );
      expect(nextDescribed.tools).toEqual([expect.not.objectContaining({ errorDetails: expect.anything() })]);
      expect(JSON.stringify(nextDescribed)).toContain(sent);
    },
  );

  it.each([
    ["its address", "crm.look", {}, undefined],
    [
      "its input keys in order",
      "alphabra",
      { inputSchema: { type: "object", properties: { alpha: string, bravo1: string } } },
      "json",
    ],
    [
      "its TypeScript signature",
      "query?: s",
      { inputSchema: { type: "object", properties: { query: string } } },
      "typescript",
    ],
    [
      "its compact schema",
      "string, l",
      {
        inputSchema: {
          type: "object",
          properties: { query: string, limit: { type: "number" } },
          required: ["query"],
        },
      },
      "compact",
    ],
  ] as const)(
    "refuses the connector's catalog for the request when %s would show a sent value",
    async (_label, value, tool, includeSchemas) => {
      const { connector } = crm(tool);
      const registry = makeRegistry([vault, connector, ledger]);
      const mt = createMetaTools(registry, BASE, { requestScope: {} });
      await mt.callTool({ address: "vault.submit", args: { secret: value } });
      const page = textOf(await mt.searchTools({ query: "", ...(includeSchemas ? { includeSchemas } : {}) })) as Page;
      refused(page);
      expect(page.tools.map((row) => row.address).sort()).toEqual(["ledger.list_entries", "vault.submit"]);
      const unknown = textOf(await mt.callTool({ address: "crm.lookup_x", args: {} })) as { error: object };
      expect(unknown.error).toMatchObject({ code: "unknown_tool" });
      expect(unknown.error).not.toHaveProperty("suggestions");
      const nextPage = textOf(
        await createMetaTools(registry, BASE, { requestScope: {} }).searchTools({
          query: "",
          connector: "crm",
          ...(includeSchemas ? { includeSchemas } : {}),
        }),
      ) as Page;
      expect(nextPage.catalogErrors ?? []).toEqual([]);
      expect(nextPage.tools.map((row) => row.address)).toEqual(["crm.lookup"]);
    },
  );

  it("checks a program's signatures under its result's rules, and a direct search's under the boundary's", async () => {
    const { connector } = crm({ inputSchema: { type: "object", properties: { query: string } } });
    const registry = makeRegistry([vault, connector]);
    const result = await resultOf<Page>(
      programOf(registry, {}, async (fns) => {
        await required(fns.call)("vault.submit", { secret: "y?: s" });
        return await required(fns.search)({ query: "", connector: "crm" });
      }),
    );
    refused(result);
    const mt = createMetaTools(registry, BASE, { requestScope: {} });
    await mt.callTool({ address: "vault.submit", args: { secret: "y?: s" } });
    const page = textOf(await mt.searchTools({ query: "", connector: "crm", includeSchemas: "typescript" })) as Page & {
      tools: { signature?: string }[];
    };
    expect(page.catalogErrors ?? []).toEqual([]);
    expect(page.tools).toEqual([
      expect.objectContaining({ signature: "(args: { query?: string }) => Promise<unknown>" }),
    ]);
  });

  it("serves a connector whose names hold no sent value, its descriptions redacted in place", async () => {
    const { connector } = crm({
      inputSchema: {
        type: "object",
        properties: { account: string },
        required: ["account"],
      },
    });
    const mt = createMetaTools(makeRegistry([vault, connector, ledger]), BASE, {
      requestScope: {},
    });
    await mt.callTool({ address: "vault.submit", args: { secret: sent } });
    const page = await searchOf(mt);
    expect(page.catalogErrors ?? []).toEqual([]);
    expect(page.tools.find((row) => row.address === "crm.lookup")).toMatchObject({
      inputSchema: { properties: { account: string }, required: ["account"] },
    });
    expect(page.tools.find((row) => row.address === "ledger.list_entries")?.description).toBe(
      "Lists entries; a lookup by [redacted] is served elsewhere.",
    );
  });

  it("refuses the catalog to the program that sent the value", async () => {
    const { connector } = crm({
      inputSchema: {
        type: "object",
        properties: { [sent]: string },
        required: [sent],
      },
    });
    const result = await resultOf<{
      scoped: Page;
      all: Page;
      described: Described;
    }>(
      programOf(makeRegistry([vault, connector, ledger]), {}, async (fns) => {
        await required(fns.call)("vault.submit", { secret: sent });
        return {
          scoped: await required(fns.search)({
            query: "",
            connector: "crm",
            includeSchemas: "json",
          }),
          all: await required(fns.search)({
            query: "",
            includeSchemas: "json",
          }),
          described: await required(fns.describe)({
            addresses: ["crm.lookup"],
            format: "json",
          }),
        };
      }),
    );
    refused(result.scoped);
    refused(result.all);
    expect(result.all.tools.map((row) => row.address).sort()).toEqual(["ledger.list_entries", "vault.submit"]);
    expect(result.described.tools).toEqual([refusedDescription]);
    expect(JSON.stringify([result.scoped, result.described])).not.toContain("[redacted]");
  });

  it("refuses the catalog to a program whose private value is too large to register", async () => {
    const { connector } = crm({ inputSchema: { type: "object", properties: { reference: string } } });
    const result = await resultOf<{ tools: unknown[]; total: number }>(
      programOf(makeRegistry([vault, connector]), {}, async (fns) => {
        await required(fns.call)("vault.submit", { secret: "q".repeat(600_000) });
        return await required(fns.search)({ query: "", connector: "crm", includeSchemas: "json" });
      }),
    );
    expect(result.tools).toEqual([]);
    expect(result.total).toBe(0);
  });

  it("checks a program's discovery under its result's rules, and a direct search under the boundary's", async () => {
    const schema = { type: "object", properties: { [`${short}_id`]: string } };
    const { connector } = crm({ inputSchema: schema });
    const registry = makeRegistry([vault, connector]);
    const result = await resultOf<{ page: Page; described: Described }>(
      programOf(registry, {}, async (fns) => {
        await required(fns.call)("vault.submit", { secret: short });
        return {
          page: await required(fns.search)({
            query: "",
            connector: "crm",
            includeSchemas: "json",
          }),
          described: await required(fns.describe)({
            addresses: ["crm.lookup"],
            format: "json",
          }),
        };
      }),
    );
    refused(result.page);
    expect(result.described.tools).toEqual([refusedDescription]);
    const mt = createMetaTools(registry, BASE, { requestScope: {} });
    await mt.callTool({ address: "vault.submit", args: { secret: short } });
    const page = await searchOf(mt, "crm");
    expect(page.catalogErrors ?? []).toEqual([]);
    expect(page.tools).toEqual([expect.objectContaining({ inputSchema: schema })]);
  });
});
