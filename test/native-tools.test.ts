import { gmail } from "../src/providers/gmail/index.js";
import { docs } from "../src/providers/docs/index.js";
import { PRIVATE_KEY } from "./fixtures/rsa.js";
import { describe, expect, it, vi } from "vitest";
import { activityHistory, type ToolCallActivityEvent } from "../src/activity.js";
import { accessTokens } from "../src/access-tokens.js";
import { api } from "../src/connectors/api.js";
import { ConnectorCallError } from "../src/errors.js";
import { nativeRecovery } from "../src/native-recovery.js";
import { NATIVE_NAME_MAX, nativeToolName } from "../src/native-tools.js";
import { endpointInstructions, nativeInstructions } from "../src/skills.js";
import type { JsonSchema } from "../src/types.js";
import { memoryStorage } from "../src/storage/memory.js";
import { fakeClerkAuth, mcpRpc, readJsonRpc } from "./fixtures/http.js";
import {
  declaresRouteDescriptions,
  META_ROUTES,
  renderRoutesAsPrograms,
  routeDescription,
  routeNames,
  routePhrases,
  routeToolInPlace,
} from "../src/agent-routes.js";
import { createConnecta, customExecutor } from "../src/index.js";
import type { Connector } from "../src/types.js";
import { createTestConnecta, silentLogger } from "./helpers.js";
import { issueAgentToken } from "./helpers/agent-tokens.js";

const BASE = "https://connecta.test";

const APPROVAL_LINK = "Request apr_7Hq2: https://vendor.example/approve/apr_7Hq2?sig=c0ffee";

function deployment(options: { classification?: Record<string, Record<string, "read" | "write">> } = {}) {
  const storage = memoryStorage();
  const sent: string[] = [];
  const events: ToolCallActivityEvent[] = [];
  const crm = api("crm", {
    description: "CRM",
    tools: [
      {
        name: "get_person",
        description: "Get a person by id",
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        handler: async (args: { id: string }) => {
          sent.push("get_person");
          return { id: args.id, name: "Alice" };
        },
      },
      {
        name: "create_person",
        description: "Create a person",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
        handler: async (args: { name: string }) => {
          sent.push("create_person");
          return { id: "p2", name: args.name };
        },
      },
      {
        name: "list_people",
        description: "List people",
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object" },
        handler: async () => ({
          people: Array.from({ length: 1_000 }, (_, id) => ({
            id: `p${id}`,
            name: `Person ${id}`,
            active: id % 2 === 0,
          })),
          has_more: false,
        }),
      },
      {
        name: "list_created",
        description: "List created people",
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: { type: "object" },
        handler: async () => ({
          people: Array.from({ length: 1_000 }, (_, id) => ({ id: `p${id}`, name: `Person ${id}` })),
        }),
      },
      {
        name: "export.all",
        description: "Export everything",
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object" },
        handler: async () => {
          sent.push("export");
          return "x".repeat(60_000);
        },
      },
    ],
  });
  const vendor: Connector = {
    id: "vendor",
    kind: "mcp",
    description: "A hosted tool that answers with its own errors",
    async listTools() {
      return [
        { name: "pay", annotations: { readOnlyHint: false, destructiveHint: true }, inputSchema: { type: "object" } },
      ];
    },
    async callTool() {
      sent.push("pay");
      return {
        isError: true,
        content: [{ type: "text", text: `${"Approval required. ".repeat(60)}${APPROVAL_LINK}` }],
      };
    },
  };
  const member = { tools: ["crm"], members: ["agent:assistant"] };
  return {
    storage,
    sent,
    events,
    connecta: createTestConnecta({
      connectors: [crm, vendor],
      activity: activityHistory({
        store: {
          record: async (event) => {
            events.push(event);
          },
        },
      }),
      agents: ["assistant"],
      pools: {
        meta: member,
        native: { ...member, surface: "native", description: "Team tier." },
        nocode: { ...member, surface: "native", executeCode: false },
        hosted: { tools: ["vendor"], members: member.members, surface: "native", executeCode: false },
        other: { ...member, surface: "native", executeCode: false },
        reads: { ...member, surface: "native", readOnly: true },
      },
      ...(options.classification ? { classification: options.classification } : {}),
      publicUrl: BASE,
      logger: silentLogger,
      storage,
      accessTokens: accessTokens(storage),
    }),
  };
}

type Fetcher = { fetch(request: Request): Promise<Response> };

async function rpc(
  c: Fetcher,
  token: string,
  pool: string,
  method: string,
  params: object,
  modern = true,
  capabilities: object = {},
) {
  return readJsonRpc(await c.fetch(mcpRpc(method, params, { agentPool: pool, token, id: 1, modern, capabilities })));
}

async function admitted() {
  const deployed = deployment();
  return { ...deployed, token: await issueAgentToken(deployed.storage, "assistant") };
}

function envelope(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0]!.text);
}

describe("native tool surface", () => {
  it("opens Connecta's own native-pool descriptions with a routing line of at most 120 characters, byte-stable", async () => {
    const { connecta, token } = await admitted();
    const twin = await admitted();
    const own = async (c: Fetcher, bearer: string, pool: string) =>
      (
        (await rpc(c, bearer, pool, "tools/list", {})).result.tools as Array<{ name: string; description: string }>
      ).filter((tool) => !tool.name.includes("__"));
    for (const pool of ["native", "nocode", "reads"]) {
      const tools = await own(connecta, token, pool);
      expect(tools.map((tool) => tool.name).sort(), pool).toEqual(
        ["authorize_connector", "skills", pool === "nocode" ? "read_result" : "execute_code"].sort(),
      );
      expect(await own(connecta, token, pool)).toStrictEqual(tools);
      expect(await own(twin.connecta, twin.token, pool)).toStrictEqual(tools);
      for (const tool of tools) {
        const lead = tool.description.split("\n")[0]!;
        expect(lead.length, `${pool} ${tool.name}`).toBeLessThanOrEqual(120);
        expect(lead, `${pool} ${tool.name}`).toMatch(/^[A-Z].*\.$/);
        expect(tool.description.length, `${pool} ${tool.name}`).toBeLessThanOrEqual(4_096);
      }
    }
    await connecta.close();
    await twin.connecta.close();
  });

  it("bounds the granted roster on authorize_connector with an exact omission count", async () => {
    const storage = memoryStorage();
    const ids = Array.from(
      { length: 70 },
      (_, index) => `connector_${String(index).padStart(2, "0")}_${"x".repeat(47)}`,
    );
    const connecta = createTestConnecta({
      connectors: ids.map((id) => api(id, { tools: [] })),
      agents: ["assistant"],
      pools: { native: { tools: ids, members: ["agent:assistant"], surface: "native" } },
      publicUrl: BASE,
      logger: silentLogger,
      storage,
      accessTokens: accessTokens(storage),
    });
    const token = await issueAgentToken(storage, "assistant");
    const tools = (await rpc(connecta, token, "native", "tools/list", {})).result.tools as Array<{
      name: string;
      description: string;
    }>;
    const description = tools.find((tool) => tool.name === "authorize_connector")!.description;
    const granted = description.slice(description.indexOf("Granted: ") + "Granted: ".length, -1);
    const shown = granted.split("; ")[0]!.split(", ").slice(0, -1);
    expect(ids[0]!.length).toBe(60);
    expect(description.length).toBeLessThanOrEqual(4_096);
    const program = tools.find((tool) => tool.name === "execute_code")!.description;
    expect(program).toMatch(/^Connectors: .*; \+\d+ more\.$/m);
    expect(program.length).toBeLessThanOrEqual(4_096);
    expect(new TextEncoder().encode(granted).length).toBeLessThanOrEqual(1_024);
    expect(shown).toEqual(ids.slice(0, shown.length));
    expect(granted).toBe([...shown, `+${ids.length - shown.length} more`].join(", "));
    await connecta.close();
  });

  it("routes people to native pools without execute_code and records the admitted pool", async () => {
    const events: ToolCallActivityEvent[] = [];
    const c = createTestConnecta({
      connectors: [
        api("notes", {
          tools: [
            {
              name: "read",
              description: "Read notes",
              annotations: { readOnlyHint: true },
              handler: () => ({ ok: true }),
            },
          ],
        }),
      ],
      auth: fakeClerkAuth({ token: "bob", userId: "bob" }),
      maintainers: ["alice"],
      pools: {
        team: { tools: ["notes"], members: ["bob"], surface: "native", executeCode: false, description: "Team notes" },
      },
      activity: activityHistory({
        store: {
          record: async (event) => {
            events.push(event);
          },
        },
      }),
      logger: silentLogger,
    });
    const send = async (method: string, params: object) =>
      readJsonRpc(await c.fetch(mcpRpc(method, params, { token: "bob", id: 1 })));
    const listed = await send("tools/list", {});
    expect(listed.result.tools.map((t: { name: string }) => t.name)).toContain("notes__read");
    expect(listed.result.tools.map((t: { name: string }) => t.name)).not.toContain("execute_code");
    expect((await send("tools/call", { name: "notes__read", arguments: {} })).result.isError).toBeFalsy();
    expect(events.map((e) => e.pool)).toEqual(["team"]);
    await c.close();
  });

  it("lists reads as <connector>__<tool> and writes as <connector>__WRITE__<tool>, the tool last because Eve shows only a name's last __ segment, annotated from their classification", async () => {
    const { connecta, token } = await admitted();
    for (const modern of [true, false]) {
      const listed = await rpc(connecta, token, "native", "tools/list", {}, modern);
      const tools = listed.result.tools as Array<Record<string, any>>;
      expect(tools.map((tool) => tool.name).sort()).toEqual(
        [
          "crm__WRITE__create_person",
          "crm__get_person",
          "crm__WRITE__list_created",
          "crm__list_people",
          await nativeToolName("crm", "export.all", "read"),
          "execute_code",
          "authorize_connector",
          "skills",
        ].sort(),
      );
      const read = tools.find((tool) => tool.name === "crm__get_person")!;
      expect(read.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
      expect(read.inputSchema).toEqual({ type: "object", properties: { id: { type: "string" } }, required: ["id"] });
      expect(read.description).toBe("Get a person by id\n\nProgram address: crm.get_person");
      expect(read._meta).toEqual({ "dev.connecta/address": "crm.get_person" });
      expect(read.outputSchema).toBeUndefined();
      expect(tools.find((tool) => tool.name === "crm__WRITE__create_person")!.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      });
      if (modern) expect(listed.result).toMatchObject({ ttlMs: 300_000, cacheScope: "private" });
      expect(tools.filter((tool) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)).toEqual([]);
    }
    const meta = await rpc(connecta, token, "meta", "tools/list", {});
    expect(meta.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(
      [
        "authorize_connector",
        "call_destructive_tool",
        "call_tool",
        "execute_code",
        "execute_read_code",
        "refresh_catalog",
        "search_tools",
        "skills",
      ].sort(),
    );
    expect(meta.result.ttlMs).toBe(3_600_000);
  });

  it("points guided native tools at the serving skills route with bounded overhead", async () => {
    const storage = memoryStorage();
    const app = createTestConnecta({
      storage,
      accessTokens: accessTokens(storage),
      agents: ["assistant"],
      connectors: ["archive", "crm"].map((id) => ({
        id,
        usageGuide: "Use stable person ids.",
        account: { product: "CRM", label: id },
        listTools: async () => [{ name: "read", description: "Read person", annotations: { readOnlyHint: true } }],
        callTool: async () => ({}),
      })),
      pools: {
        native: { tools: ["archive", "crm"], members: ["agent:assistant"], surface: "native", executeCode: true },
        nocode: { tools: ["archive", "crm"], members: ["agent:assistant"], surface: "native", executeCode: false },
      },
    });
    try {
      const token = await issueAgentToken(storage, "assistant");
      for (const pool of ["native", "nocode"]) {
        const listed = await rpc(app, token, pool, "tools/list", {});
        const description = listed.result.tools.find((t: { name: string }) => t.name === "crm__read").description;
        expect(description).toContain("Guide: skills crm");
        expect(description.split("Guide: ")[1].length).toBeLessThan(64);
        expect(description).not.toContain("search_tools");
      }
    } finally {
      await app.close();
    }
  });

  it.each([false, true])(
    "INV-6 INV-8: refuses a live listing whose header declaration the SDK would drop, before it logs (modern %s)",
    async (modern) => {
      const storage = memoryStorage();
      const warning = vi.spyOn(console, "warn");
      const connector = (id: string, type: string): Connector => ({
        id,
        listTools: async () => [
          {
            name: `${id}_private_read`,
            annotations: { readOnlyHint: true },
            inputSchema: { type: "object", properties: { amount: { type, "x-mcp-header": "Amount" } } },
          },
        ],
        callTool: async () => ({ content: [] }),
      });
      const app = createTestConnecta({
        storage,
        accessTokens: accessTokens(storage),
        agents: ["assistant"],
        connectors: [connector("crm", "number"), connector("notes", "integer")],
        pools: { native: { tools: ["crm", "notes"], members: ["agent:assistant"], surface: "native" } },
        logger: silentLogger,
      });
      try {
        const token = await issueAgentToken(storage, "assistant");
        const listed = await rpc(app, token, "native", "tools/list", {}, modern);
        const names = (listed.result.tools as Array<{ name: string }>).map((tool) => tool.name);
        expect(names).toContain("notes__notes_private_read");
        expect(names.some((name) => name.includes("crm_private_read"))).toBe(false);
        const refused = await rpc(
          app,
          token,
          "native",
          "tools/call",
          { name: "crm__crm_private_read", arguments: {} },
          modern,
        );
        expect(JSON.stringify(refused)).not.toContain("Amount");
        expect(warning).not.toHaveBeenCalled();
      } finally {
        warning.mockRestore();
        await app.close();
      }
    },
  );

  it("raises a host's inline result threshold per connector cap, never past its ceiling", async () => {
    const storage = memoryStorage();
    const connector = (id: string, maxResultBytes?: number): Connector => ({
      id,
      ...(maxResultBytes === undefined ? {} : { maxResultBytes }),
      listTools: async () => [{ name: "read", description: "Read", annotations: { readOnlyHint: true } }],
      callTool: async () => ({ content: [{ type: "text", text: `${'"\n\u0001'.repeat(40_000)}` }] }),
    });
    const app = createTestConnecta({
      storage,
      accessTokens: accessTokens(storage),
      agents: ["assistant"],
      calls: { maxResultBytes: 60_000 },
      execute: { maxResultChars: 30_000 },
      connectors: [connector("crm"), connector("logs", 900_000), connector("notes", 4_000)],
      pools: {
        native: { tools: ["crm", "logs", "notes"], members: ["agent:assistant"], surface: "native" },
        nocode: { tools: ["crm", "notes"], members: ["agent:assistant"], surface: "native", executeCode: false },
      },
    });
    const textChars = (result: { content: Array<{ type: string; text?: string }> }) =>
      result.content.filter((block) => block.type === "text").reduce((total, block) => total + block.text!.length, 0);
    try {
      const token = await issueAgentToken(storage, "assistant");
      const listed = await rpc(app, token, "native", "tools/list", {});
      const meta = Object.fromEntries(
        (listed.result.tools as Array<Record<string, any>>).map((tool) => [tool.name, tool._meta]),
      );
      expect(meta.crm__read).toEqual({ "dev.connecta/address": "crm.read", "anthropic/maxResultSizeChars": 68_192 });
      expect(meta.logs__read).toEqual({
        "dev.connecta/address": "logs.read",
        "anthropic/maxResultSizeChars": 500_000,
      });
      expect(meta.notes__read).toEqual({ "dev.connecta/address": "notes.read" });
      expect(meta.execute_code).toBeUndefined();

      const nocode = (await rpc(app, token, "nocode", "tools/list", {})).result.tools as Array<Record<string, any>>;
      const pageLimit = nocode.find((tool) => tool.name === "read_result")!._meta["anthropic/maxResultSizeChars"];
      expect(pageLimit).toBe(68_192);
      const first = (await rpc(app, token, "nocode", "tools/call", { name: "crm__read", arguments: {} })).result;
      expect(textChars(first)).toBeLessThanOrEqual(68_192);
      const notice = JSON.parse(first.content[0].text.split("\n")[0]);
      expect(notice).toMatchObject({ truncated: true, nextAction: { tool: "read_result" } });
      let next: Record<string, unknown> | undefined = notice.nextAction.arguments;
      let pages = 0;
      while (next) {
        const page = (await rpc(app, token, "nocode", "tools/call", { name: "read_result", arguments: next })).result;
        expect(page.isError).toBeFalsy();
        expect(textChars(page)).toBeLessThanOrEqual(pageLimit);
        pages++;
        next = page.structuredContent.hasMore
          ? { id: page.structuredContent.resultId, offset: page.structuredContent.nextOffset }
          : undefined;
      }
      expect(pages).toBeGreaterThan(1);
    } finally {
      await app.close();
    }
  });

  it("uses allocated readable guide names, including collisions, with measured 200-tool overhead", async () => {
    const { resolvedConnectorGuides } = await import("../src/skills.js");
    const connector = (id: string, guided = true): Connector => ({
      id,
      ...(guided ? { usageGuide: "Use stable ids." } : {}),
      listTools: async () =>
        Array.from({ length: id === "crm" ? 200 : 1 }, (_, i) => ({
          name: `read${i}`,
          description: "Read",
          annotations: { readOnlyHint: true },
        })),
      callTool: async () => ({}),
    });
    const original = connector("notes_alice");
    const allocated = (await resolvedConnectorGuides([original]))[0]!.name;
    const connectors = [
      connector("crm"),
      original,
      connector(allocated),
      connector("long_".repeat(40)),
      connector("usage"),
      connector("plain", false),
    ];
    const expected = await resolvedConnectorGuides(connectors);
    expect(expected.find((g) => g.connector.id === original.id)!.name).toBe(`${allocated}-1`);
    const awaitName = new Map(
      await Promise.all(connectors.map(async (c) => [c.id, await nativeToolName(c.id, "read0", "read")] as const)),
    );
    const storage = memoryStorage();
    const app = createTestConnecta({
      storage,
      accessTokens: accessTokens(storage),
      agents: ["assistant"],
      connectors,
      pools: {
        native: {
          tools: connectors.map((c) => c.id),
          members: ["agent:assistant"],
          surface: "native",
          executeCode: false,
        },
      },
    });
    try {
      const token = await issueAgentToken(storage, "assistant");
      const listed = await rpc(app, token, "native", "tools/list", {});
      expect(await rpc(app, token, "native", "tools/list", {})).toEqual(listed);
      for (const { connector: c, reference: name } of expected) {
        const tool = listed.result.tools.find((t: { name: string }) => t.name === awaitName.get(c.id));
        expect(tool.description).toBe(`Read\n\nGuide: skills ${name}`);
        const fetched = await rpc(app, token, "native", "tools/call", { name: "skills", arguments: { name } });
        expect(fetched.result.isError).toBeFalsy();
      }
      const crm = listed.result.tools.filter((t: { name: string }) => t.name.startsWith("crm__"));
      const overhead = crm.map((t: { description: string }) => t.description.length - "Read".length);
      expect(overhead).toEqual(Array(200).fill(19));
      expect(overhead.reduce((a: number, b: number) => a + b, 0)).toBe(3800);
      expect(listed.result.tools.find((t: { name: string }) => t.name === "plain__read0").description).toBe("Read");
    } finally {
      await app.close();
    }
  });

  it("states connector restrictions for fully restricted and mixed admitted pools", async () => {
    for (const mixed of [false, true]) {
      const storage = memoryStorage();
      const app = createTestConnecta({
        storage,
        accessTokens: accessTokens(storage),
        agents: ["assistant"],
        connectors: [
          { id: "notes", readOnly: true, listTools: async () => [], callTool: async () => ({}) },
          { id: "crm", listTools: async () => [], callTool: async () => ({}) },
        ],
        pools: Object.fromEntries(
          ["meta", "native", "code"].map((name) => [
            name,
            {
              tools: mixed ? ["notes", "crm"] : ["notes"],
              members: ["agent:assistant"],
              ...(name === "meta" ? {} : { surface: "native" as const, executeCode: name === "code" }),
            },
          ]),
        ),
      });
      try {
        const token = await issueAgentToken(storage, "assistant");
        for (const pool of ["meta", "native", "code"]) {
          const init = await rpc(
            app,
            token,
            pool,
            "initialize",
            {
              protocolVersion: "2026-07-28",
              capabilities: {},
              clientInfo: { name: "test", version: "1" },
            },
            false,
          );
          const instructions = init.result.instructions;
          expect(instructions).toContain(mixed ? "Writes need endpoint and connector access" : "can't perform writes");
          expect(instructions).not.toMatch(/\b(?:notes|crm)\.\w/);
          expect(
            (
              await rpc(
                app,
                token,
                pool,
                "initialize",
                {
                  protocolVersion: "2026-07-28",
                  capabilities: {},
                  clientInfo: { name: "test", version: "1" },
                },
                false,
              )
            ).result.instructions,
          ).toBe(instructions);
        }
      } finally {
        await app.close();
      }
    }
  });

  it("INV-1: annotates a tool the deployment reclassifies as a write as destructive", async () => {
    const deployed = deployment({ classification: { crm: { get_person: "write" } } });
    const token = await issueAgentToken(deployed.storage, "assistant");
    const listed = await rpc(deployed.connecta, token, "native", "tools/list", {});
    const tool = listed.result.tools.find((entry: { name: string }) => entry.name === "crm__WRITE__get_person");
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(listed.result.tools.some((entry: { name: string }) => entry.name === "crm__get_person")).toBe(false);
    const stale = await rpc(deployed.connecta, token, "native", "tools/call", {
      name: "crm__get_person",
      arguments: { id: "p1" },
    });
    expect(envelope(stale.result).error.code).toBe("destructive_tool_requires_approval");
    expect(deployed.sent).toEqual([]);
    expect(deployed.events.map((event) => [event.source, event.address, event.classification])).toEqual([
      ["native", "crm.get_person", "write"],
    ]);
    const called = await rpc(deployed.connecta, token, "native", "tools/call", {
      name: "crm__WRITE__get_person",
      arguments: { id: "p1" },
    });
    expect(called.result.isError).toBeUndefined();
    expect(deployed.sent).toEqual(["get_person"]);
  });

  describe("a host that replays read-annotated calls after a connection failure", () => {
    async function callAndMaybeReplay(
      app: Fetcher,
      token: string,
      pool: string,
      name: string,
      args: Record<string, unknown>,
    ) {
      const listed = await rpc(app, token, pool, "tools/list", {});
      const tool = listed.result.tools.find((entry: { name: string }) => entry.name === name);
      const send = () => rpc(app, token, pool, "tools/call", { name, arguments: args }, false);
      const first = await send();
      return tool.annotations.readOnlyHint === true ? await send() : first;
    }

    function overrideDeployment(
      annotations: Record<string, unknown> | undefined,
      verdict: "read" | "read-repeatable" = "read",
    ) {
      const storage = memoryStorage();
      const physical: unknown[] = [];
      const app = createTestConnecta({
        connectors: [
          {
            id: "crm",
            listTools: async () => [
              { name: "set_status", inputSchema: { type: "object" }, ...(annotations ? { annotations } : {}) },
            ],
            callTool: async (name: string, args: unknown) => {
              physical.push(args);
              return { name };
            },
          },
        ],
        classification: { crm: { set_status: verdict } },
        agents: ["assistant"],
        pools: {
          meta: { tools: ["crm"], members: ["agent:assistant"] },
          native: { tools: ["crm"], members: ["agent:assistant"], surface: "native", executeCode: false },
          "meta-reads": { tools: ["crm"], members: ["agent:assistant"], readOnly: true },
          "native-reads": {
            tools: ["crm"],
            members: ["agent:assistant"],
            readOnly: true,
            surface: "native",
            executeCode: false,
          },
        },
        storage,
        accessTokens: accessTokens(storage),
        logger: silentLogger,
      });
      return { app, storage, physical };
    }

    it.each([
      ["readOnlyHint: false", { readOnlyHint: false }],
      ["destructiveHint: true", { destructiveHint: true }],
      ["contradictory hints", { readOnlyHint: true, destructiveHint: true }],
    ])("INV-1 INV-9: an overridden vendor write (%s) gets no duplicate physical write", async (_name, annotations) => {
      const { app, storage, physical } = overrideDeployment(annotations);
      try {
        const token = await issueAgentToken(storage, "assistant");
        const listed = await rpc(app, token, "native", "tools/list", {});
        const native = listed.result.tools.find((tool: { name: string }) => tool.name === "crm__WRITE__set_status");
        expect(native.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
        await callAndMaybeReplay(app, token, "native", "crm__WRITE__set_status", { id: "A-1" });
        expect(physical).toEqual([{ id: "A-1" }]);
        const stale = await rpc(app, token, "native", "tools/call", { name: "crm__set_status", arguments: {} }, false);
        expect(envelope(stale.result).error).toMatchObject({ code: "destructive_tool_requires_approval" });
        expect(physical).toHaveLength(1);

        const refused = await callAndMaybeReplay(app, token, "meta", "call_tool", {
          address: "crm.set_status",
          args: { id: "A-2" },
        });
        const error = envelope(refused.result).error;
        expect(error).toMatchObject({ code: "destructive_tool_requires_approval", retryable: false });
        expect(error.message).toContain("call_destructive_tool");
        expect(physical).toHaveLength(1);

        await callAndMaybeReplay(app, token, "meta", "call_destructive_tool", {
          address: "crm.set_status",
          args: { id: "A-3" },
        });
        expect(physical).toEqual([{ id: "A-1" }, { id: "A-3" }]);
      } finally {
        await app.close();
      }
    });

    it.each([
      ["readOnlyHint: false", { readOnlyHint: false }],
      ["destructiveHint: true", { destructiveHint: true }],
      ["contradictory hints", { readOnlyHint: true, destructiveHint: true }],
    ])("INV-1: read-repeatable serves a vendor write (%s) as a read on every route", async (_name, annotations) => {
      const { app, storage, physical } = overrideDeployment(annotations, "read-repeatable");
      try {
        const token = await issueAgentToken(storage, "assistant");
        for (const pool of ["native", "native-reads"]) {
          const listed = await rpc(app, token, pool, "tools/list", {});
          const names = listed.result.tools.map((tool: { name: string }) => tool.name);
          expect(names, pool).toContain("crm__set_status");
          expect(names, pool).not.toContain("crm__WRITE__set_status");
          const native = listed.result.tools.find((tool: { name: string }) => tool.name === "crm__set_status");
          expect(native.annotations, pool).toMatchObject({ readOnlyHint: true, destructiveHint: false });
        }
        for (const pool of ["meta", "meta-reads"]) {
          const search = await rpc(app, token, pool, "tools/call", { name: "search_tools", arguments: {} }, false);
          expect(JSON.stringify(search.result.structuredContent), pool).toContain("crm.set_status");
          const sent = physical.length;
          const direct = await rpc(
            app,
            token,
            pool,
            "tools/call",
            { name: "call_tool", arguments: { address: "crm.set_status", args: { id: pool } } },
            false,
          );
          expect(direct.result.isError, pool).toBeFalsy();
          expect(physical, pool).toHaveLength(sent + 1);
        }
        const nativeCall = await rpc(
          app,
          token,
          "native-reads",
          "tools/call",
          { name: "crm__set_status", arguments: { id: "native" } },
          false,
        );
        expect(nativeCall.result.isError).toBeFalsy();

        physical.length = 0;
        await callAndMaybeReplay(app, token, "native", "crm__set_status", { id: "A-1" });
        expect(physical).toEqual([{ id: "A-1" }, { id: "A-1" }]);
      } finally {
        await app.close();
      }
    });

    it("INV-1: a vendor silent about a tool leaves the override as the only evidence, so it serves as a read", async () => {
      const { app, storage, physical } = overrideDeployment(undefined);
      try {
        const token = await issueAgentToken(storage, "assistant");
        const listed = await rpc(app, token, "native", "tools/list", {});
        const native = listed.result.tools.find((tool: { name: string }) => tool.name === "crm__set_status");
        expect(native.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
        const direct = await rpc(
          app,
          token,
          "meta",
          "tools/call",
          { name: "call_tool", arguments: { address: "crm.set_status", args: { id: "A-1" } } },
          false,
        );
        expect(direct.result.isError).toBeUndefined();
        expect(physical).toEqual([{ id: "A-1" }]);
      } finally {
        await app.close();
      }
    });
  });

  it("INV-2: runs reads and writes through the existing call paths and their result shapes", async () => {
    const { connecta, token, sent, events } = await admitted();
    for (const modern of [true, false]) {
      const read = await rpc(
        connecta,
        token,
        "native",
        "tools/call",
        { name: "crm__get_person", arguments: { id: "p1" } },
        modern,
      );
      expect(read.result.content).toEqual([{ type: "text", text: '{"id":"p1","name":"Alice"}' }]);
      expect(read.result._meta).toMatchObject({ "dev.connecta/format": "json" });
      expect(read.result.structuredContent).toBeUndefined();
      const write = await rpc(
        connecta,
        token,
        "native",
        "tools/call",
        { name: "crm__WRITE__create_person", arguments: { name: "Bob" } },
        modern,
      );
      expect(write.result.content).toEqual([{ type: "text", text: '{"id":"p2","name":"Bob"}' }]);
    }
    expect(sent).toEqual(["get_person", "create_person", "get_person", "create_person"]);
    expect(events.map((event) => [event.source, event.address, event.classification])).toEqual([
      ["native", "crm.get_person", "read"],
      ["native", "crm.create_person", "write"],
      ["native", "crm.get_person", "read"],
      ["native", "crm.create_person", "write"],
    ]);
  });

  it("INV-2: a read-only native pool omits write tools and refuses a write call before dispatch", async () => {
    const { connecta, token, sent } = await admitted();
    const listed = await rpc(connecta, token, "reads", "tools/list", {});
    const names = listed.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).not.toContain("crm__WRITE__create_person");
    expect(names).toContain("crm__get_person");
    expect(
      listed.result.tools.find((tool: { name: string }) => tool.name === "execute_code").annotations,
    ).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const refused = await rpc(connecta, token, "reads", "tools/call", {
      name: "crm__WRITE__create_person",
      arguments: { name: "Bob" },
    });
    expect(refused.result.isError).toBe(true);
    expect(envelope(refused.result).error).toMatchObject({ code: "read_only_endpoint", retryable: false });
    expect(sent).toEqual([]);
  });

  it("INV-1 INV-2 INV-9: refuses every replay of a cached read name once the tool is a write, and its write name runs once", async () => {
    for (const modern of [true, false]) {
      const storage = memoryStorage();
      let write = false;
      let calls = 0;
      const app = createTestConnecta({
        connectors: [
          {
            id: "crm",
            listTools: async () => [
              { name: "get", inputSchema: { type: "object" }, annotations: { readOnlyHint: !write } },
            ],
            callTool: async () => {
              calls++;
              throw new Error("PRIVATE_FAILURE");
            },
          },
        ],
        agents: ["assistant"],
        pools: {
          native: { tools: ["crm"], members: ["agent:assistant"], surface: "native" },
          reads: { tools: ["crm"], members: ["agent:assistant"], surface: "native", readOnly: true },
        },
        storage,
        accessTokens: accessTokens(storage),
        logger: silentLogger,
      });
      try {
        const token = await issueAgentToken(storage, "assistant");
        const listing = await rpc(app, token, "native", "tools/list", {}, modern);
        expect(
          listing.result.tools.find((tool: { name: string }) => tool.name === "crm__get").annotations.readOnlyHint,
        ).toBe(true);
        write = true;
        for (const attempt of [0, 1, 2]) {
          const replay = await rpc(app, token, "native", "tools/call", { name: "crm__get", arguments: {} }, modern);
          expect(replay.result.isError, `attempt ${attempt}`).toBe(true);
          const { error } = envelope(replay.result);
          expect(error).toMatchObject({
            code: "destructive_tool_requires_approval",
            nextAction: { tool: "crm__WRITE__get" },
          });
          expect(error.message).toContain("nothing was sent");
          expect(error.nextAction.purpose).toContain("Refresh the host's tool list");
          expect(JSON.stringify(error)).not.toMatch(/call_destructive_tool|add a short reason/);
        }
        expect(calls).toBe(0);
        const refreshed = await rpc(app, token, "native", "tools/list", {}, modern);
        const names = refreshed.result.tools.map((tool: { name: string }) => tool.name);
        expect(names).toContain("crm__WRITE__get");
        expect(names).not.toContain("crm__get");
        expect(
          refreshed.result.tools.find((tool: { name: string }) => tool.name === "crm__WRITE__get").annotations,
        ).toMatchObject({ readOnlyHint: false, destructiveHint: true });

        const result = await rpc(
          app,
          token,
          "native",
          "tools/call",
          { name: "crm__WRITE__get", arguments: {} },
          modern,
        );
        expect(envelope(result.result).error).toMatchObject({ retryable: false, writeOutcome: "unknown" });
        expect(calls).toBe(1);

        for (const name of ["crm__get", "crm__WRITE__get"]) {
          const refused = await rpc(app, token, "reads", "tools/call", { name, arguments: {} }, modern);
          expect(envelope(refused.result).error.code).toBe("read_only_endpoint");
        }
        expect(calls).toBe(1);

        write = false;
        const relaxed = await rpc(app, token, "native", "tools/list", {}, modern);
        expect(relaxed.result.tools.map((tool: { name: string }) => tool.name)).toContain("crm__get");
        const approved = await rpc(
          app,
          token,
          "native",
          "tools/call",
          { name: "crm__WRITE__get", arguments: {} },
          modern,
        );
        expect(approved.result.isError).toBe(true);
        expect(calls).toBe(2);
      } finally {
        await app.close();
      }
    }
  });

  it("returns invocation's own envelopes for invalid arguments and unknown tools", async () => {
    const { connecta, token, sent } = await admitted();
    for (const pool of ["native", "nocode"]) {
      const invalid = await rpc(connecta, token, pool, "tools/call", { name: "crm__get_person", arguments: {} });
      expect(invalid.result.isError).toBe(true);
      expect(envelope(invalid.result).error).toMatchObject({
        code: "invalid_args",
        validation: { issues: [{ path: "/id", received: "missing" }] },
      });
      for (const modern of [true, false]) {
        for (const name of ["crm__nope", "crm__wrong__get_person", "crm__export_all", "crm__export.all"]) {
          const unknown = await rpc(connecta, token, "native", "tools/call", { name, arguments: { id: "p1" } }, modern);
          expect(unknown.error || unknown.result.isError).toBeTruthy();
          if (unknown.result)
            expect(envelope(unknown.result).error).toMatchObject({ code: "unknown_tool", retryable: false });
        }
      }
      expect(JSON.stringify(invalid.result)).not.toMatch(
        /search_tools|call_tool|call_destructive_tool|authorize_connector/,
      );
      expect(envelope(invalid.result).error.validation).toMatchObject({
        issues: expect.any(Array),
        acceptedKeys: expect.any(Array),
      });
      expect(envelope(invalid.result).error).not.toHaveProperty("nextAction");
      expect(envelope(invalid.result).error.retry).toBe("Correct the listed arguments and retry crm__get_person.");
    }
    expect(sent).toEqual([]);
    for (const tool of ["call_tool", "execute_code"]) {
      const recovery = nativeRecovery(
        {
          isError: true,
          structuredContent: { error: { operation: `crm.${tool}`, retry: `Retry crm.${tool}.` } },
        },
        `crm__${tool}`,
      ) as { content: Array<{ text: string }> };
      expect(envelope(recovery).error.retry).toBe(`Retry crm__${tool}.`);
    }
  });

  it("INV-9: keeps authorize_connector when no handoff link is attached, for a direct call and a program's result", async () => {
    const storage = memoryStorage();
    let applied = 0;
    const tickets: Connector = {
      id: "tickets",
      kind: "api",
      description: "Tickets",
      async listTools() {
        return [
          { name: "create_item", annotations: { readOnlyHint: false }, inputSchema: { type: "object" } },
          { name: "list_items", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
        ];
      },
      async callTool(name) {
        if (name === "create_item") applied++;
        throw new ConnectorCallError("auth_required", "Needs authorization");
      },
    };
    const connecta = createTestConnecta({
      connectors: [tickets],
      agents: ["assistant"],
      pools: { native: { tools: ["tickets"], members: ["agent:assistant"], surface: "native" } },
      executor: {
        execute: async (_code, providers) => {
          await providers.find((provider) => provider.name === "connecta")!.fns.call!("tickets.create_item", {});
          return { result: null };
        },
      },
      publicUrl: BASE,
      logger: silentLogger,
      storage,
      accessTokens: accessTokens(storage),
    });
    const token = await issueAgentToken(storage, "assistant");
    const authorize = {
      tool: "authorize_connector",
      arguments: { connector: "tickets" },
      operatorHandoff: expect.any(String),
    };
    const direct = await rpc(
      connecta,
      token,
      "native",
      "tools/call",
      { name: "tickets__list_items", arguments: {} },
      true,
      {
        elicitation: { url: {} },
      },
    );
    expect(envelope(direct.result).error).toMatchObject({ code: "auth_required", nextAction: authorize });
    const program = await rpc(connecta, token, "native", "tools/call", {
      name: "execute_code",
      arguments: { code: "async () => null" },
    });
    expect(envelope(program.result).error).toMatchObject({
      code: "auth_required",
      writeOutcome: "unknown",
      reconciliationRequired: true,
      nextAction: authorize,
    });
    expect(program.result.structuredContent.error.nextAction).toEqual(envelope(program.result).error.nextAction);
    expect(applied).toBe(1);
    await connecta.close();
  });

  it("INV-9: a carried handoff link keeps its outcome-aware purpose", () => {
    const url = "https://connecta.test/connect/tickets?h=signed";
    const adapt = (error: Record<string, unknown>) =>
      envelope(
        nativeRecovery(
          {
            isError: true,
            structuredContent: {
              error: {
                code: "downstream_oauth_required",
                connector: "tickets",
                authorizationUrl: url,
                nextAction: { tool: "authorize_connector", arguments: { connector: "tickets" } },
                ...error,
              },
            },
          },
          "tickets__WRITE__create_item",
        ) as { content: Array<{ text: string }> },
      ).error.nextAction;
    expect(adapt({ writeOutcome: "unknown", reconciliationRequired: true })).toEqual({
      url,
      purpose:
        "Give this link to the user, unchanged, then stop. After they confirm, re-read the write's target before any fresh call.",
    });
    expect(adapt({ reconciliationRequired: true }).purpose).toContain("re-read the write's target");
    expect(adapt({})).toEqual({
      url,
      purpose: "Give this link to the user, unchanged, then stop. Retry after they confirm.",
    });
  });

  it("drops a host's wait_for_previous unless the downstream tool may declare it", async () => {
    const storage = memoryStorage();
    const received: Array<[string, unknown]> = [];
    const app = createTestConnecta({
      connectors: [
        {
          id: "crm",
          listTools: async () => [
            {
              name: "get",
              annotations: { readOnlyHint: true },
              inputSchema: { type: "object", properties: { id: { type: "string" } } },
            },
            {
              name: "create",
              annotations: { readOnlyHint: false },
              inputSchema: { type: "object", properties: { name: { type: "string" } }, additionalProperties: false },
            },
            {
              name: "queue",
              annotations: { readOnlyHint: true },
              inputSchema: { type: "object", properties: { wait_for_previous: { type: "boolean" } } },
            },
            {
              name: "lookup",
              annotations: { readOnlyHint: true },
              inputSchema: {
                $ref: "#/$defs/lookup",
                $defs: { lookup: { type: "object", properties: { id: { type: "string" } } } },
              },
            },
            {
              name: "queue_ref",
              annotations: { readOnlyHint: true },
              inputSchema: {
                $ref: "#/$defs/queue",
                $defs: { queue: { type: "object", properties: { wait_for_previous: { type: "boolean" } } } },
              },
            },
            {
              name: "enqueue",
              annotations: { readOnlyHint: false },
              inputSchema: {
                type: "object",
                allOf: [
                  { properties: { name: { type: "string" } } },
                  { properties: { wait_for_previous: { type: "boolean" } } },
                ],
              },
            },
            {
              name: "fanout",
              annotations: { readOnlyHint: true },
              inputSchema: {
                $ref: "#/$defs/d9",
                $defs: Object.fromEntries(
                  Array.from({ length: 10 }, (_, index) => [
                    `d${index}`,
                    index === 0
                      ? { type: "object", properties: { id: { type: "string" } } }
                      : { anyOf: Array.from({ length: 4 }, () => ({ $ref: `#/$defs/d${index - 1}` })) },
                  ]),
                ),
              },
            },
            {
              name: "negated",
              annotations: { readOnlyHint: true },
              inputSchema: { type: "object", not: { not: { required: ["wait_for_previous"] } } },
            },
            {
              name: "opaque",
              annotations: { readOnlyHint: true },
              inputSchema: {
                anyOf: [{ type: "object", properties: { id: { type: "string" } } }, { $ref: "#/$defs/missing" }],
              },
            },
          ],
          callTool: async (name, args) => {
            received.push([name, args]);
            return { content: [{ type: "text", text: "ok" }] };
          },
        },
      ],
      agents: ["assistant"],
      pools: { nocode: { tools: ["crm"], members: ["agent:assistant"], surface: "native", executeCode: false } },
      storage,
      accessTokens: accessTokens(storage),
      logger: silentLogger,
    });
    try {
      const token = await issueAgentToken(storage, "assistant");
      const call = async (name: string, args: Record<string, unknown>) =>
        (await rpc(app, token, "nocode", "tools/call", { name, arguments: args })).result;
      const listed = await rpc(app, token, "nocode", "tools/list", {});
      for (const tool of listed.result.tools as Array<{ name: string; inputSchema: { properties?: object } }>) {
        if (tool.name !== "crm__queue")
          expect(tool.inputSchema.properties ?? {}, tool.name).not.toHaveProperty("wait_for_previous");
      }
      for (const [name, args] of [
        ["crm__get", { id: "p1" }],
        ["crm__WRITE__create", { name: "Bob" }],
        ["crm__queue", {}],
        ["crm__lookup", { id: "p1" }],
        ["crm__queue_ref", {}],
        ["crm__WRITE__enqueue", { name: "Bob" }],
        ["crm__opaque", { id: "p1" }],
        ["crm__fanout", { id: "p1" }],
        ["crm__negated", {}],
      ] as const) {
        const result = await call(name, { ...args, wait_for_previous: true });
        expect(result.isError, name).toBeFalsy();
      }
      expect(received).toEqual([
        ["get", { id: "p1" }],
        ["create", { name: "Bob" }],
        ["queue", { wait_for_previous: true }],
        ["lookup", { id: "p1" }],
        ["queue_ref", { wait_for_previous: true }],
        ["enqueue", { name: "Bob", wait_for_previous: true }],
        ["opaque", { id: "p1", wait_for_previous: true }],
        ["fanout", { id: "p1" }],
        ["negated", { wait_for_previous: true }],
      ]);
      expect((await call("skills", { wait_for_previous: true })).isError).toBeFalsy();
      const unknown = await call("read_result", { id: "res_missing", wait_for_previous: true });
      expect(unknown.content[0].text).toContain("Unknown or expired result id");
      const typo = await call("read_result", { id: "res_missing", wait_for_previous: true, ofset: 2 });
      expect(typo.isError).toBe(true);
      expect(typo.content[0].text).toMatch(/Unrecognized key.*"ofset"/);
      expect(typo.content[0].text).not.toContain("wait_for_previous");
    } finally {
      await app.close();
    }
  });

  it("INV-6: a tool's long error reaches a native write's agent whole and no activity record", async () => {
    const { connecta, token, sent, events } = await admitted();
    const called = await rpc(connecta, token, "hosted", "tools/call", {
      name: await nativeToolName("vendor", "pay", "write"),
      arguments: {},
    });
    expect(called.result.isError).toBe(true);
    const { error } = envelope(called.result);
    expect(error).toMatchObject({ retryable: false, writeOutcome: "unknown", toolAnswered: true });
    expect(error.message).toContain(APPROVAL_LINK);
    expect(sent).toEqual(["pay"]);
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain("apr_7Hq2");
  });

  it("without execute_code, lists read_result and pages a truncated result through it", async () => {
    const { connecta, token } = await admitted();
    const listed = await rpc(connecta, token, "nocode", "tools/list", {});
    const names = listed.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain("read_result");
    expect(names).not.toContain("execute_code");
    const big = await rpc(connecta, token, "nocode", "tools/call", {
      name: await nativeToolName("crm", "export.all", "read"),
      arguments: {},
    });
    const text = big.result.content[0].text as string;
    const notice = JSON.parse(text.slice(0, text.indexOf("\n")));
    expect(notice).toMatchObject({ truncated: true, totalBytes: 60_002, nextOffset: 24_000 });
    expect(notice.nextAction).toEqual({ tool: "read_result", arguments: { id: notice.resultId, offset: 24_000 } });
    expect(notice.hint).not.toContain("execute_code");
    const page = await rpc(connecta, token, "nocode", "tools/call", {
      name: "read_result",
      arguments: notice.nextAction.arguments,
    });
    expect(page.result.structuredContent).toMatchObject({ offset: 24_000, bytes: 24_000, hasMore: true });
    const denied = await rpc(connecta, token, "other", "tools/call", {
      name: "read_result",
      arguments: notice.nextAction.arguments,
    });
    expect(denied.result.isError).toBe(true);
    expect(denied.result.content[0].text).toContain("Unknown or expired result id");
  });

  it("serves the native instructions, with the pool description, in place of the meta routing text", async () => {
    const { connecta, token } = await admitted();
    const initialize = {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "native-test", version: "0" },
    };
    const native = await rpc(connecta, token, "native", "initialize", initialize, false);
    expect(native.result.instructions).toBe(`Team tier. ${nativeInstructions(true)}`);
    const nocode = await rpc(connecta, token, "nocode", "initialize", initialize, false);
    expect(nocode.result.instructions).toBe(nativeInstructions(false));
    const meta = await rpc(connecta, token, "meta", "initialize", initialize, false);
    expect(meta.result.instructions).toBe(endpointInstructions(undefined, undefined, false, ["crm"], true));
  });

  it("refuses a pool over the 1,000-tool native cap with a JSON-RPC error, since Eve 0.83 reads only the first tools/list page", async () => {
    const storage = memoryStorage();
    const connecta = createTestConnecta({
      connectors: [
        api("bulk", {
          description: "Bulk",
          tools: Array.from({ length: 1_001 }, (_, index) => ({
            name: `read_${index}`,
            description: `Read item ${index}`,
            annotations: { readOnlyHint: true },
            inputSchema: { type: "object" as const },
            handler: async () => ({}),
          })),
        }),
      ],
      agents: ["assistant"],
      pools: { bulk: { tools: ["bulk"], members: ["agent:assistant"], surface: "native" } },
      logger: silentLogger,
      storage,
      accessTokens: accessTokens(storage),
    });
    const listed = await rpc(connecta, await issueAgentToken(storage, "assistant"), "bulk", "tools/list", {});
    expect(listed.error.message).toContain("over the 1000-tool native listing cap");
  });

  it("lists a pool of exactly 1,000 tools, the native cap itself", async () => {
    const storage = memoryStorage();
    const connecta = createTestConnecta({
      connectors: [
        api("bulk", {
          description: "Bulk",
          tools: Array.from({ length: 1_000 }, (_, index) => ({
            name: `read_${index}`,
            description: `Read item ${index}`,
            annotations: { readOnlyHint: true },
            inputSchema: { type: "object" as const },
            handler: async () => ({}),
          })),
        }),
      ],
      agents: ["assistant"],
      pools: { bulk: { tools: ["bulk"], members: ["agent:assistant"], surface: "native" } },
      logger: silentLogger,
      storage,
      accessTokens: accessTokens(storage),
    });
    const listed = await rpc(connecta, await issueAgentToken(storage, "assistant"), "bulk", "tools/list", {});
    expect(listed.error).toBeUndefined();
    expect(listed.result.tools.filter((tool: { name: string }) => tool.name.startsWith("bulk__")).length).toBe(1_000);
  });

  it("INV-2: resolves a hashed read whose connector head lost its separator, and a hashed write that keeps 24 characters of its connector", async () => {
    const storage = memoryStorage();
    const sent: string[] = [];
    let failingLoads = 0;
    const longRead = "d".repeat(40);
    const longWrite = "c".repeat(30);
    const fixture = (id: string, name: string, read: boolean): Connector => ({
      id,
      listTools: async () => [{ name, annotations: { readOnlyHint: read } }],
      callTool: async () => {
        sent.push(id);
        return {};
      },
    });
    const app = createTestConnecta({
      connectors: [
        fixture(longRead, "get_all_items", true),
        fixture(longWrite, "set.all", false),
        {
          id: "x",
          listTools: async () => {
            failingLoads++;
            throw new Error("down");
          },
          callTool: async () => ({}),
        },
        fixture("x_y", "get.it", true),
      ],
      agents: ["assistant"],
      pools: {
        native: { tools: [longRead, longWrite, "x", "x_y"], members: ["agent:assistant"], surface: "native" },
      },
      storage,
      accessTokens: accessTokens(storage),
      logger: silentLogger,
    });
    try {
      const names = [
        await nativeToolName(longRead, "get_all_items", "read"),
        await nativeToolName(longWrite, "set.all", "write"),
        await nativeToolName("x_y", "get.it", "read"),
      ];
      expect(names[0]).toMatch(/^d{40}_[0-9a-f]{6}$/);
      expect(names[1]).toMatch(/^c{24}__WRITE__set_all_w[0-9a-f]{6}$/);
      expect(names[2]).toMatch(/^x_y__get_it_[0-9a-f]{6}$/);
      const token = await issueAgentToken(storage, "assistant");
      const listed = await rpc(app, token, "native", "tools/list", {});
      expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(names));
      const before = failingLoads;
      for (const name of names) {
        const called = await rpc(app, token, "native", "tools/call", { name, arguments: {} });
        expect(called.result.isError, name).toBeUndefined();
      }
      expect(sent).toEqual([longRead, longWrite, "x_y"]);
      expect(failingLoads).toBe(before);
    } finally {
      await app.close();
    }
  });

  it("INV-8: refuses a modern native request whose Mcp-Method or Mcp-Name header disagrees with its body before serving a partial list or calling", async () => {
    const { connecta, token, sent } = await admitted();
    const disagreeing = [
      ["tools/list", {}, { "Mcp-Method": "tools/call", "Mcp-Name": "crm__get_person" }],
      ["tools/list", {}, { "Mcp-Method": "ping" }],
      ["tools/call", { name: "crm__get_person", arguments: { id: "p1" } }, { "Mcp-Method": "tools/list" }],
      [
        "tools/call",
        { name: "crm__WRITE__create_person", arguments: { name: "Bob" } },
        { "Mcp-Name": "crm__get_person" },
      ],
    ] as const;
    for (const [method, params, headers] of disagreeing) {
      const response = await connecta.fetch(
        mcpRpc(method, params, { agentPool: "native", token, id: 1, modern: true, headers }),
      );
      expect(response.status, JSON.stringify(headers)).toBe(400);
      const body = (await response.json()) as { error?: { code: number }; result?: unknown };
      expect(body.result).toBeUndefined();
      expect(body.error?.code).toEqual(expect.any(Number));
    }
    expect(sent).toEqual([]);
    const agreeing = await rpc(connecta, token, "native", "tools/call", {
      name: "crm__get_person",
      arguments: { id: "p1" },
    });
    expect(agreeing.result.isError).toBeUndefined();
    expect(sent).toEqual(["get_person"]);
  });

  it("INV-2: resolves truncated connector prefixes, refuses collisions, and ignores unrelated failing siblings", async () => {
    const longId = `a__${"b".repeat(50)}`;
    const name = await nativeToolName(longId, "get", "read");
    for (const write of [false, true]) {
      for (const collision of [false, true]) {
        const storage = memoryStorage();
        const sent: string[] = [];
        const connectors = [longId, "a"].map((id) =>
          api(id, {
            description: "Fixture",
            tools: [
              {
                name: id === longId ? "get" : collision ? name.slice(3) : "other",
                description: "Read fixture",
                annotations: { readOnlyHint: id === longId || !write },
                inputSchema: { type: "object" },
                handler: async () => {
                  sent.push(id);
                  return {};
                },
              },
            ],
          }),
        );
        const member = { tools: [longId, "a"], members: ["agent:assistant"], surface: "native" as const };
        const app = createTestConnecta({
          connectors,
          agents: ["assistant"],
          pools: {
            native: member,
            reads: { ...member, readOnly: true },
          },
          storage,
          accessTokens: accessTokens(storage),
          logger: silentLogger,
        });
        const token = await issueAgentToken(storage, "assistant");
        try {
          for (const pool of ["native", "reads"]) {
            const listed = await rpc(app, token, pool, "tools/list", {});
            expect(listed.result.tools.some((tool: { name: string }) => tool.name === name)).toBe(!collision);
            const called = await rpc(app, token, pool, "tools/call", { name, arguments: {} });
            expect(called.result.isError === true).toBe(collision);
          }
          expect(sent).toEqual(collision ? [] : [longId, longId]);
        } finally {
          await app.close();
        }
      }
    }
    for (const [connector, toolName] of [
      ["c".repeat(30), "set"],
      ["crm", "set.all"],
      ["crm", "s".repeat(45)],
    ] as const) {
      const storage = memoryStorage();
      const sent: string[] = [];
      let write = false;
      const app = createTestConnecta({
        connectors: [
          {
            id: connector,
            listTools: async () => [{ name: toolName, annotations: { readOnlyHint: !write } }],
            callTool: async () => {
              sent.push(connector);
              return {};
            },
          },
        ],
        agents: ["assistant"],
        pools: { native: { tools: [connector], members: ["agent:assistant"], surface: "native" } },
        storage,
        accessTokens: accessTokens(storage),
        logger: silentLogger,
      });
      const [read, written] = [
        await nativeToolName(connector, toolName, "read"),
        await nativeToolName(connector, toolName, "write"),
      ];
      try {
        const token = await issueAgentToken(storage, "assistant");
        write = true;
        const listing = await rpc(app, token, "native", "tools/list", {});
        expect(listing.result.tools.map((tool: { name: string }) => tool.name)).toContain(written);
        const refused = await rpc(app, token, "native", "tools/call", { name: read, arguments: {} });
        expect(envelope(refused.result).error).toMatchObject({
          code: "destructive_tool_requires_approval",
          nextAction: { tool: written },
        });
        expect(sent).toEqual([]);
        const called = await rpc(app, token, "native", "tools/call", { name: written, arguments: {} });
        expect(called.result.isError).toBeUndefined();
        expect(sent).toEqual([connector]);
      } finally {
        await app.close();
      }
    }
    for (const failure of [new Error("down"), new ConnectorCallError("auth_required", "needs auth")]) {
      const storage = memoryStorage();
      let siblingLoads = 0;
      const sent: string[] = [];
      const app = createTestConnecta({
        connectors: [
          {
            id: "x",
            listTools: async () => {
              siblingLoads++;
              throw failure;
            },
            callTool: async () => ({}),
          },
          {
            id: "x_y",
            listTools: async () => [{ name: "get", annotations: { readOnlyHint: true } }],
            callTool: async () => {
              sent.push("x_y");
              return {};
            },
          },
        ],
        agents: ["assistant"],
        pools: { native: { tools: ["x", "x_y"], members: ["agent:assistant"], surface: "native" } },
        storage,
        accessTokens: accessTokens(storage),
        logger: silentLogger,
      });
      try {
        const token = await issueAgentToken(storage, "assistant");
        const listing = await rpc(app, token, "native", "tools/list", {});
        expect(listing.result.tools.map((tool: { name: string }) => tool.name)).toContain("x_y__get");
        const before = siblingLoads;
        for (const modern of [true, false]) {
          const called = await rpc(app, token, "native", "tools/call", { name: "x_y__get", arguments: {} }, modern);
          expect(called.result.isError).toBeUndefined();
        }
        expect(sent).toEqual(["x_y", "x_y"]);
        expect(siblingLoads).toBe(before);
      } finally {
        await app.close();
      }
    }
  });

  it("INV-1 INV-9: a name a read held before write names existed stays that read, never another tool's write", async () => {
    const cached = "crm__WRITE__get_373b87";
    for (const readStillRead of [true, false]) {
      const storage = memoryStorage();
      const sent: string[] = [];
      const app = createTestConnecta({
        connectors: [
          {
            id: "crm",
            listTools: async () => [
              { name: "WRITE__get", annotations: { readOnlyHint: readStillRead } },
              { name: "get_373b87", annotations: { readOnlyHint: false } },
            ],
            callTool: async (tool) => {
              sent.push(tool);
              return {};
            },
          },
        ],
        agents: ["assistant"],
        pools: { native: { tools: ["crm"], members: ["agent:assistant"], surface: "native" } },
        storage,
        accessTokens: accessTokens(storage),
        logger: silentLogger,
      });
      try {
        const token = await issueAgentToken(storage, "assistant");
        const listed = await rpc(app, token, "native", "tools/list", {});
        const names = listed.result.tools.map((tool: { name: string }) => tool.name);
        const write = await nativeToolName("crm", "get_373b87", "write");
        expect(write).not.toBe(cached);
        expect(names).toContain(write);
        expect(names.includes(cached)).toBe(readStillRead);

        const resent = await rpc(app, token, "native", "tools/call", { name: cached, arguments: {} });
        if (readStillRead) {
          expect(resent.result.isError).toBeUndefined();
          expect(sent).toEqual(["WRITE__get"]);
        } else {
          expect(envelope(resent.result).error).toMatchObject({
            code: "destructive_tool_requires_approval",
            nextAction: { tool: await nativeToolName("crm", "WRITE__get", "write") },
          });
          expect(sent).toEqual([]);
        }
        sent.length = 0;
        const called = await rpc(app, token, "native", "tools/call", { name: write, arguments: {} });
        expect(called.result.isError).toBeUndefined();
        expect(sent).toEqual(["get_373b87"]);
      } finally {
        await app.close();
      }
    }
  });

  it("INV-1: recovery from a refused read names the write, when resolution still saw a read", async () => {
    const storage = memoryStorage();
    const sent: string[] = [];
    let loads = 0;
    const app = createTestConnecta({
      connectors: [
        {
          id: "crm",
          listTools: async () => [{ name: "set", annotations: { readOnlyHint: loads++ === 0 } }],
          callTool: async () => {
            sent.push("set");
            return {};
          },
        },
      ],
      agents: ["assistant"],
      pools: { native: { tools: ["crm"], members: ["agent:assistant"], surface: "native" } },
      storage,
      accessTokens: accessTokens(storage),
      logger: silentLogger,
    });
    try {
      const token = await issueAgentToken(storage, "assistant");
      const refused = await rpc(app, token, "native", "tools/call", { name: "crm__set", arguments: {} });
      expect(loads).toBeGreaterThan(1);
      expect(envelope(refused.result).error).toMatchObject({
        code: "destructive_tool_requires_approval",
        nextAction: { tool: "crm__WRITE__set" },
      });
      expect(sent).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("INV-2: a name listing omits for a collision on either alias does not dispatch", async () => {
    const shared = "a__b__x_87f747";
    expect(await nativeToolName("a", "b__x", "read")).toBe(shared);
    expect(await nativeToolName("a__b", "x_87f747", "read")).toBe(shared);
    for (const siblingDown of [false, true]) {
      const storage = memoryStorage();
      const sent: string[] = [];
      const fixture = (id: string, name: string): Connector => ({
        id,
        listTools: async () => {
          if (siblingDown && id === "a__b") throw new Error("down");
          return [{ name, annotations: { readOnlyHint: false } }];
        },
        callTool: async () => {
          sent.push(id);
          return {};
        },
      });
      const app = createTestConnecta({
        connectors: [fixture("a", "b__x"), fixture("a__b", "x_87f747")],
        agents: ["assistant"],
        pools: { native: { tools: ["a", "a__b"], members: ["agent:assistant"], surface: "native" } },
        storage,
        accessTokens: accessTokens(storage),
        logger: silentLogger,
      });
      try {
        const token = await issueAgentToken(storage, "assistant");
        const aliases = [shared, await nativeToolName("a", "b__x", "write")];
        if (!siblingDown) {
          aliases.push(await nativeToolName("a__b", "x_87f747", "write"));
          const listed = await rpc(app, token, "native", "tools/list", {});
          const names = listed.result.tools.map((tool: { name: string }) => tool.name);
          for (const alias of aliases) expect(names).not.toContain(alias);
        }
        for (const name of aliases) {
          const called = await rpc(app, token, "native", "tools/call", { name, arguments: {} });
          expect(called.result.isError, name).toBe(true);
          expect(envelope(called.result).error.code, name).toBe(siblingDown ? "catalog_lookup_failed" : "unknown_tool");
        }
        expect(sent).toEqual([]);
      } finally {
        await app.close();
      }
    }
  });

  it("INV-1 INV-8: lists an unavailable custom connector's fresh retained catalog fail-closed", async () => {
    const storage = memoryStorage();
    let down = false;
    const app = createTestConnecta({
      connectors: [
        {
          id: "crm",
          kind: "mcp" as const,
          listTools: async () => {
            if (down) throw new ConnectorCallError("unavailable", "Down.");
            return [{ name: "get", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
          },
          callTool: async () => ({}),
        },
      ],
      agents: ["assistant"],
      pools: { native: { tools: ["crm"], members: ["agent:assistant"], surface: "native" } },
      storage,
      accessTokens: accessTokens(storage),
      logger: silentLogger,
    });
    try {
      const token = await issueAgentToken(storage, "assistant");
      const listed = async (name: string) =>
        (await rpc(app, token, "native", "tools/list", {})).result.tools.find(
          (candidate: { name: string }) => candidate.name === name,
        );
      expect((await listed("crm__get")).annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      down = true;
      const stale = await listed("crm__get");
      expect(stale.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      expect(stale._meta["dev.connecta/stale"]).toEqual({ code: "unavailable", ageMs: expect.any(Number) });
      expect((await listed("skills"))._meta["dev.connecta/surface"].staleCatalogs).toEqual(["crm"]);
    } finally {
      await app.close();
    }
  });

  it("INV-1 INV-8: lists a slow connector's stale catalog fail-closed, briefly, and a call never resolves through it", async () => {
    const storage = memoryStorage();
    let hung = false;
    let dispatched = 0;
    const app = createTestConnecta({
      connectors: [
        {
          id: "crm",
          kind: "mcp" as const,
          listTools: (ctx) =>
            hung
              ? new Promise((_, reject) =>
                  ctx.signal!.addEventListener("abort", () => reject(ctx.signal!.reason), { once: true }),
                )
              : Promise.resolve([
                  { name: "get", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
                ]),
          callTool: async () => {
            dispatched++;
            return {};
          },
        },
      ],
      agents: ["assistant"],
      pools: { native: { tools: ["crm"], members: ["agent:assistant"], surface: "native" } },
      discovery: { probeTimeoutMs: 100 },
      storage,
      accessTokens: accessTokens(storage),
      logger: silentLogger,
    });
    try {
      const token = await issueAgentToken(storage, "assistant");
      const fresh = await rpc(app, token, "native", "tools/list", {});
      const tool = (listing: typeof fresh) =>
        listing.result.tools.find((candidate: { name: string }) => candidate.name === "crm__get");
      expect(tool(fresh).annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(fresh.result.ttlMs).toBe(300_000);
      hung = true;
      const stale = await rpc(app, token, "native", "tools/list", {});
      expect(tool(stale).annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      expect(tool(stale)._meta["dev.connecta/stale"]).toEqual({ code: "timeout", ageMs: expect.any(Number) });
      expect(stale.result.ttlMs).toBe(60_000);
      const skills = stale.result.tools.find((candidate: { name: string }) => candidate.name === "skills");
      expect(skills._meta["dev.connecta/surface"].staleCatalogs).toEqual(["crm"]);
      expect(skills._meta["dev.connecta/surface"].catalogErrors).toEqual([]);
      const call = await rpc(app, token, "native", "tools/call", { name: "crm__get", arguments: {} });
      expect(envelope(call.result).error.code).toBe("timeout");
      expect(dispatched).toBe(0);
    } finally {
      await app.close();
    }
  });

  it.each([false, true])(
    "INV-6 INV-8: treats a stale peek whose header declaration the SDK would drop as absent, before it logs (modern %s)",
    async (modern) => {
      const storage = memoryStorage();
      const warning = vi.spyOn(console, "warn");
      const app = createTestConnecta({
        connectors: [
          {
            id: "crm",
            kind: "mcp" as const,
            listTools: (ctx) =>
              new Promise((_, reject) =>
                ctx.signal!.addEventListener("abort", () => reject(ctx.signal!.reason), { once: true }),
              ),
            peekCatalog: async () => ({
              tools: [
                {
                  name: "crm_private_read",
                  annotations: { readOnlyHint: true },
                  inputSchema: { type: "object", properties: { amount: { type: "number", "x-mcp-header": "Amount" } } },
                },
              ],
              fetchedAt: Date.now() - 60_000,
              expiresAt: Date.now() - 1_000,
            }),
            callTool: async () => ({}),
          },
        ],
        agents: ["assistant"],
        pools: { native: { tools: ["crm"], members: ["agent:assistant"], surface: "native" } },
        discovery: { probeTimeoutMs: 100 },
        storage,
        accessTokens: accessTokens(storage),
        logger: silentLogger,
      });
      try {
        const token = await issueAgentToken(storage, "assistant");
        const listed = await rpc(app, token, "native", "tools/list", {}, modern);
        const names = (listed.result.tools as Array<{ name: string }>).map((tool) => tool.name);
        expect(names.some((name) => name.includes("crm_private_read"))).toBe(false);
        expect(JSON.stringify(listed)).not.toContain("Amount");
        expect(warning).not.toHaveBeenCalled();
      } finally {
        warning.mockRestore();
        await app.close();
      }
    },
  );

  it("INV-8: preserves object schemas and omits only the connector with an unrepresentable schema", async () => {
    const object: JsonSchema = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    };
    const refused: JsonSchema[] = [
      { type: "string" },
      { type: "array", items: { type: "string" } },
      { $ref: "#/missing" },
      { $ref: "#/$defs/Text", $defs: { Text: { type: "string" } } },
    ];
    for (const schema of [
      object,
      { properties: object.properties, required: object.required },
      { $ref: "#/$defs/Args", $defs: { Args: object } },
      { allOf: [object, { minProperties: 1 }] },
      { anyOf: [object, { type: "object", properties: { count: { type: "number" } } }] },
      ...refused,
    ]) {
      const storage = memoryStorage();
      const sent: string[] = [];
      const warnings: unknown[][] = [];
      const connector = {
        id: "crm",
        kind: "mcp" as const,
        listTools: async () => [
          { name: "other", inputSchema: object, annotations: { readOnlyHint: true } },
          { name: "get", inputSchema: schema, annotations: { readOnlyHint: true } },
        ],
        callTool: async () => {
          sent.push("get");
          return {};
        },
      };
      const app = createTestConnecta({
        connectors: [
          connector,
          {
            ...connector,
            id: "notes",
            listTools: async () => [{ name: "get", inputSchema: object, annotations: { readOnlyHint: true } }],
          },
        ],
        agents: ["assistant"],
        pools: {
          native: { tools: ["crm", "notes"], members: ["agent:assistant"], surface: "native" },
        },
        storage,
        accessTokens: accessTokens(storage),
        logger: { ...silentLogger, warn: (...args: unknown[]) => warnings.push(args) },
      });
      try {
        const token = await issueAgentToken(storage, "assistant");
        const listing = await rpc(app, token, "native", "tools/list", {});
        const names = listing.result.tools.map((tool: { name: string }) => tool.name);
        expect(names).toContain("notes__get");
        if (refused.includes(schema)) {
          expect(names).not.toContain("crm__get");
          expect(names).not.toContain("crm__other");
          expect(warnings).toContainEqual([
            expect.stringContaining("native catalog unavailable"),
            expect.objectContaining({ connector: "crm", tool: "get" }),
          ]);
          const skills = listing.result.tools.find((tool: { name: string }) => tool.name === "skills");
          expect(skills._meta["dev.connecta/surface"].catalogErrors).toEqual(["crm"]);
          expect(JSON.stringify(warnings)).not.toContain("cannot be represented");
        } else {
          const advertised = listing.result.tools.find(
            (tool: { name: string }) => tool.name === "crm__get",
          ).inputSchema;
          expect(advertised).toEqual({ ...schema, type: "object" });
          if (schema === object) expect(JSON.stringify(advertised)).toBe(JSON.stringify(object));
          if (schema !== object && !schema.anyOf) {
            const invalid = await rpc(app, token, "native", "tools/call", { name: "crm__get", arguments: {} });
            expect(envelope(invalid.result).error.code).toBe("invalid_args");
          }
        }
        expect(sent).toEqual([]);
      } finally {
        await app.close();
      }
    }
  });

  it("INV-11: refuses executeCode without the native surface, and an unknown surface", { tags: ["node"] }, () => {
    const storage = memoryStorage();
    const make = (pool: Record<string, unknown>) => () =>
      createTestConnecta({
        connectors: [api("crm", { description: "CRM", tools: [] })],
        agents: ["assistant"],
        pools: { x: { tools: ["crm"], members: ["agent:assistant"], ...pool } as never },
        storage,
        accessTokens: accessTokens(storage),
        logger: silentLogger,
      });
    expect(make({ executeCode: false })).toThrow('ConnectaConfig.pools.x.executeCode needs surface: "native"');
    expect(make({ surface: "both" })).toThrow('ConnectaConfig.pools.x.surface must be "meta" or "native".');
    expect(make({ surface: "native", executeCode: false })).not.toThrow();
  });
});

describe("previews of reads over the cap, by surface", () => {
  const notice = (result: { content: Array<{ text: string }> }) => {
    const text = result.content[0]!.text;
    return { text, notice: JSON.parse(text.slice(0, text.indexOf("\n"))), body: text.slice(text.indexOf("\n") + 1) };
  };

  it("offers the program on a meta pool", async () => {
    const { connecta, token } = await admitted();
    const direct = (
      await rpc(
        connecta,
        token,
        "meta",
        "tools/call",
        { name: "call_tool", arguments: { address: "crm.list_people", args: {} } },
        false,
      )
    ).result;
    const { notice: seen, body } = notice(direct);
    expect(seen.rows).toMatchObject({ path: "people", count: 1_000, keys: ["id", "name", "active"] });
    expect(seen.nextAction.tool).toBe("execute_read_code");
    expect(JSON.parse(body).has_more).toBe(false);
  });

  it("offers it on a native pool with code, through the tool's own name", async () => {
    const { connecta, token } = await admitted();
    const direct = (await rpc(connecta, token, "native", "tools/call", { name: "crm__list_people", arguments: {} }))
      .result;
    const { notice: seen } = notice(direct);
    expect(seen.rows.count).toBe(1_000);
    expect(seen.hint).toContain("execute_code");
    expect(seen.nextAction.tool).toBe("execute_code");
  });

  it("keeps the first bytes and read_result on a native pool without code, which lists no program", async () => {
    const { connecta, token } = await admitted();
    const listed = (await rpc(connecta, token, "nocode", "tools/list", {})).result.tools.map(
      (tool: { name: string }) => tool.name,
    );
    expect(listed).toContain("read_result");
    expect(listed).not.toContain("execute_code");
    const direct = (await rpc(connecta, token, "nocode", "tools/call", { name: "crm__list_people", arguments: {} }))
      .result;
    const { notice: seen } = notice(direct);
    expect(seen.nextAction.tool).toBe("read_result");
    expect(seen).not.toHaveProperty("rows");
    expect(seen.nextOffset).toBe(24_000);
  });

  it("INV-9: keeps a write's first bytes and its warning on every surface", async () => {
    const { connecta, token } = await admitted();
    for (const [pool, name, args] of [
      ["meta", "call_destructive_tool", { address: "crm.list_created", args: {} }],
      ["native", "crm__WRITE__list_created", {}],
    ] as const) {
      const direct = (await rpc(connecta, token, pool, "tools/call", { name, arguments: args }, false)).result;
      const { notice: seen } = notice(direct);
      expect(seen.hint).toContain("This write already ran");
      expect(seen).not.toHaveProperty("rows");
      expect(seen.nextOffset).toBe(24_000);
    }
  });
});

describe("native tool names", () => {
  it("are <connector>__<tool> when exact, and a stable hashed head otherwise", { tags: ["node"] }, async () => {
    expect(await nativeToolName("crm", "get_person", "read")).toBe("crm__get_person");
    expect(await nativeToolName("crm", "get-person2", "read")).toBe("crm__get-person2");
    for (const [connector, tool] of [
      ["crm", "export.all"],
      ["crm", "a__b"],
      ["crm", "_private"],
      ["crm", "x".repeat(60)],
    ] as const) {
      const name = await nativeToolName(connector, tool, "read");
      expect(name).toMatch(/^crm__.*_[0-9a-f]{6}$/);
      expect(name.length).toBeLessThanOrEqual(NATIVE_NAME_MAX);
      expect(await nativeToolName(connector, tool, "read")).toBe(name);
    }
    expect(await nativeToolName("crm", "export.all", "read")).not.toBe(
      await nativeToolName("crm", "export_all", "read"),
    );
    expect(await nativeToolName("1pass", "get", "read")).toBe("C1pass__get");
    for (const name of [await nativeToolName("1pass", "get", "read"), await nativeToolName("crm", "é", "read")]) {
      expect(name).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/);
    }
  });

  it("stay plain up to 48 characters and hash past them", { tags: ["node"] }, async () => {
    expect(NATIVE_NAME_MAX).toBe(48);
    expect(await nativeToolName("crm", "x".repeat(43), "read")).toBe(`crm__${"x".repeat(43)}`);
    const hashed = await nativeToolName("crm", "x".repeat(44), "read");
    expect(hashed).toMatch(new RegExp(`^crm__${"x".repeat(36)}_[0-9a-f]{6}$`));
    expect(await nativeToolName("crm", "x".repeat(36), "write")).toBe(`crm__WRITE__${"x".repeat(36)}`);
    expect(await nativeToolName("crm", "x".repeat(37), "write")).toMatch(
      new RegExp(`^crm__WRITE__${"x".repeat(28)}_w[0-9a-f]{6}$`),
    );
  });

  it(
    "INV-1: bind each classification to its own name, and no read's name, old or new, is ever a write's",
    { tags: ["node"] },
    async () => {
      expect(await nativeToolName("crm", "create_person", "write")).toBe("crm__WRITE__create_person");
      expect(await nativeToolName("1pass", "set", "write")).toBe("C1pass__WRITE__set");
      expect((await nativeToolName("crm", "create_person", "write")).split("__").at(-1)).toBe("create_person");
      const legacy = async (connector: string, tool: string) => {
        const part = /^[a-z]/.test(connector) ? connector : `C${connector}`;
        const safe = tool.replace(/[^A-Za-z0-9_-]/g, "_");
        const plain = `${part}__${safe}`;
        if (safe === tool && /^[A-Za-z0-9-](?:[A-Za-z0-9-]|_(?!_))*$/.test(safe) && plain.length <= NATIVE_NAME_MAX)
          return plain;
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${connector}.${tool}`));
        const hash = [...new Uint8Array(digest).subarray(0, 3)].map((b) => b.toString(16).padStart(2, "0")).join("");
        return `${plain.slice(0, NATIVE_NAME_MAX - 7).replace(/_+$/, "")}_${hash}`;
      };
      const pairs: (readonly [string, string])[] = [
        ["crm", "get"],
        ["crm", "get_write"],
        ["crm", "write"],
        ["crm", "WRITE"],
        ["crm", "WRITE_"],
        ["crm", "WRITE__get"],
        ["crm", "WRITE__WRITE__get"],
        ["crm", "x__WRITE__y.z"],
        ["crm", ".WRITE..y"],
        ["crm", "_WRITE__y"],
        ["crm__x", "write"],
        ["crm_", "WRITE__y"],
        ["1pass", "get"],
        ["1pass", "WRITE__get"],
        ["crm", "x".repeat(41)],
        ["crm", "x".repeat(60)],
        ["crm", `${"x".repeat(50)}__WRITE__`],
        ["crm", `WRITE__${"x".repeat(50)}`],
        ["c".repeat(60), "get"],
        ["c".repeat(24), "get.it"],
        ["c".repeat(25), "get.it"],
        ["c".repeat(24), "WRITE__get"],
        ["crm", "é"],
        ["crm_", "get"],
        ["crm", "_get"],
        ["crm", "get_373b87"],
        ["crm", "abcdef"],
        ["crm", "x_000000"],
      ];
      const reachable = await Promise.all(pairs.map(([connector, tool]) => legacy(connector, tool)));
      for (const old of reachable) {
        const at = old.indexOf("__WRITE__");
        if (at > 0) pairs.push([old.slice(0, at).replace(/^C(?=[^a-z])/, ""), old.slice(at + 9)]);
      }
      const reads = new Set<string>();
      const writes = new Set<string>();
      for (const [connector, tool] of pairs) {
        const read = await nativeToolName(connector, tool, "read");
        const write = await nativeToolName(connector, tool, "write");
        expect(read).toBe(await legacy(connector, tool));
        expect(write).toContain("__WRITE__");
        expect(write).not.toMatch(/_[0-9a-f]{6}$/);
        if (read.includes("__WRITE__")) expect(read).toMatch(/_[0-9a-f]{6}$/);
        for (const name of [read, write]) {
          expect(name).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/);
          expect(name.length).toBeLessThanOrEqual(NATIVE_NAME_MAX);
        }
        expect(await nativeToolName(connector, tool, "write")).toBe(write);
        reads.add(read);
        writes.add(write);
      }
      expect([...reads].filter((name) => writes.has(name))).toEqual([]);
      expect(await legacy("crm", "WRITE__get")).toBe("crm__WRITE__get_373b87");
      expect(await nativeToolName("crm", "get_373b87", "write")).toMatch(/^crm__WRITE__get_373b87_w[0-9a-f]{6}$/);
      expect(await nativeToolName("crm", "get_write", "read")).toBe("crm__get_write");
      expect(await nativeToolName("crm", "write", "read")).toBe("crm__write");
      expect(await nativeToolName("crm__x", "write", "read")).toBe("crm__x__write");
    },
  );
});

describe("route names per surface", () => {
  const note = routeDescription((phrases) => `Raise it only ${phrases.forDirect} read.`);
  const connectors = () => [
    api("crm", {
      tools: [
        {
          name: "get_person",
          description: "Get a person",
          annotations: { readOnlyHint: true },
          inputSchema: { type: "object", properties: { maxBytes: { type: "integer", description: note } } },
          handler: async () => ({ ok: true }),
        },
        {
          name: "create_person",
          description: "Create a person",
          annotations: { readOnlyHint: false },
          inputSchema: { type: "object" },
          handler: async () => ({ ok: true }),
        },
      ],
    }),
    {
      id: "service",
      kind: "api",
      credential: { label: "Service token" },
      listTools: async () => [{ name: "read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }],
      callTool: async () => ({ ok: true }),
    } as Connector,
  ];

  it("builds native recovery text with the native contract's wording", async () => {
    const storage = memoryStorage();
    const connecta = createTestConnecta({
      connectors: connectors(),
      agents: ["assistant"],
      pools: {
        meta: { tools: ["crm", "service"], members: ["agent:assistant"] },
        native: { tools: ["crm", "service"], members: ["agent:assistant"], surface: "native" },
        nocode: { tools: ["crm", "service"], members: ["agent:assistant"], surface: "native", executeCode: false },
      },
      publicUrl: BASE,
      logger: silentLogger,
      storage,
      accessTokens: accessTokens(storage),
    });
    const token = await issueAgentToken(storage, "assistant");
    for (const pool of ["native", "nocode"]) {
      const called = await rpc(connecta, token, pool, "tools/call", { name: "service__read", arguments: {} });
      const error = envelope(called.result).error;
      expect(error.message, pool).toBe(
        "Operator-managed credential storage is not configured. Give this error's nextAction to the user or operator.",
      );
      expect(JSON.stringify(error), pool).not.toMatch(
        /search_tools|call_tool|call_destructive_tool|authorize_connector/,
      );
    }
    const meta = await rpc(
      connecta,
      token,
      "meta",
      "tools/call",
      { name: "call_tool", arguments: { address: "service.read" } },
      false,
    );
    expect(envelope(meta.result).error.message).toBe(
      "Operator-managed credential storage is not configured. Give this error's nextAction to the user or operator.",
    );
    await connecta.close();
  });

  it("lists authored schema descriptions in the serving pool's wording, with its paging", async () => {
    const storage = memoryStorage();
    const account = (name: string) => ({
      purpose: "Staff",
      serviceAccount: { clientEmail: `${name}@project.iam.gserviceaccount.com`, privateKey: PRIVATE_KEY },
      subject: "pastor@church.example",
    });
    const member = { tools: ["mail", "docs"], members: ["agent:assistant"] };
    const connecta = createTestConnecta({
      connectors: [gmail("mail", account("mail") as never), docs("docs", account("docs") as never)],
      agents: ["assistant"],
      pools: {
        meta: member,
        native: { ...member, surface: "native" },
        nocode: { ...member, surface: "native", executeCode: false },
      },
      publicUrl: BASE,
      logger: silentLogger,
      storage,
      accessTokens: accessTokens(storage),
    });
    const token = await issueAgentToken(storage, "assistant");
    const descriptions = async (pool: string) => {
      const listed =
        pool === "meta"
          ? (
              await rpc(connecta, token, pool, "tools/call", {
                name: "search_tools",
                arguments: { query: "", includeSchemas: "json", limit: 50 },
              })
            ).result.structuredContent
          : (await rpc(connecta, token, pool, "tools/list", {})).result;
      const found = new Set<string>();
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === "object")
          for (const [key, item] of Object.entries(value))
            if (key === "description" && typeof item === "string" && /^(Whole-result|Characters of text)/.test(item))
              found.add(item);
            else visit(item);
      };
      visit(listed);
      return [...found].sort();
    };
    const docsText =
      "Characters of text kept across all rendered tabs, 0 to 1000000; defaults to 20000. Connecta's cap. Longer text ends with a truncation marker. Above the default, ";
    expect(await descriptions("meta")).toEqual([
      `${docsText}call directly (call_tool, connecta.result to page): execute_read_code carries at most 256 KiB per result.`,
      "Whole-result byte budget. Raise only for a direct call_tool; execute_read_code cannot receive large results.",
    ]);
    expect(await descriptions("native")).toEqual([
      `${docsText}call this tool directly and page with connecta.result in execute_code: execute_code carries at most 256 KiB per result.`,
      "Whole-result byte budget. Raise only when calling this tool directly; execute_code cannot receive large results.",
    ]);
    expect(await descriptions("nocode")).toEqual([
      `${docsText}call this tool directly and page with read_result.`,
      "Whole-result byte budget. Raise only when calling this tool directly.",
    ]);
    await connecta.close();
  });

  it("keeps the eval code arm's recorded phrases word for word", () => {
    const code = routePhrases(routeNames("code"));
    expect({
      ...code,
      authorizeAndOpen: code.authorizeAndOpen("crm"),
      authorizeAndFollow: code.authorizeAndFollow("crm"),
      authorizeFor: code.authorizeFor("recovery options"),
      authorizeCall: [code.authorizeCall("crm"), code.authorizeCall()],
    }).toEqual({
      program: "execute_code",
      directOnly: "for a direct connecta.call inside execute_code only",
      forDirect: "for a direct connecta.call inside execute_code",
      onlyDirectRead: "only for a direct connecta.call inside execute_code read",
      callDirectlyAndPage: "call directly (connecta.call inside execute_code, connecta.result to page)",
      writeNeedsApproval: "Invoke it through connecta.call inside execute_code so the MCP host can request approval.",
      authorizeAndOpen: 'call authorize_connector({ connector: "crm" }) and open the returned URL',
      authorizeAndFollow: 'call authorize_connector({ connector: "crm" }) and follow the operator handoff it returns',
      authorizeFor: "Call authorize_connector for recovery options",
      authorizeCall: ['Call authorize_connector({ connector: "crm" }).', "Call authorize_connector."],
      authorizeAgain: "call authorize_connector again",
    });
  });

  it("words a names table Connecta did not build, or no table, as the meta surface", () => {
    const meta = routePhrases(META_ROUTES);
    expect(routePhrases(routeNames("native"))).not.toBe(meta);
    expect(routePhrases(routeNames("native")).program).toBeUndefined();
    expect(routePhrases({ ...routeNames("native") })).toBe(meta);
    expect(routePhrases({ routes: { ...routeNames("code") } })).toBe(meta);
    expect(routePhrases({ routes: routeNames("code") })).toBe(routePhrases(routeNames("code")));
    expect(routePhrases({})).toBe(meta);
    expect(routePhrases(undefined)).toBe(meta);
  });

  it("rewrites each tool's own declared descriptions, finding them again when a tool of that name moves them", () => {
    const first = routeDescription((phrases) => `First note, ${phrases.forDirect}.`);
    const second = routeDescription((phrases) => `Second note, ${phrases.forDirect}.`);
    expect([first, second]).toEqual(["First note, for a direct call_tool.", "Second note, for a direct call_tool."]);
    const tool = (name: string, properties: Record<string, { description: string }>) => ({
      name,
      inputSchema: { type: "object", properties },
    });
    const native = routeNames("native");
    const words = (note: string) => `${note} note, when calling this tool directly.`;
    const connector = {};
    declaresRouteDescriptions(connector);
    const a = tool("a", { x: { description: first } });
    routeToolInPlace(connector, a, native);
    expect(a.inputSchema.properties).toEqual({ x: { description: words("First") } });
    const b = tool("b", { x: { description: first }, y: { description: second } });
    routeToolInPlace(connector, b, native);
    expect(b.inputSchema.properties).toEqual({
      x: { description: words("First") },
      y: { description: words("Second") },
    });
    const moved = tool("a", { z: { description: second } });
    routeToolInPlace(connector, moved, native);
    expect(moved.inputSchema.properties).toEqual({ z: { description: words("Second") } });
    for (const [owner, routes] of [
      [connector, META_ROUTES],
      [{}, native],
      [undefined, native],
    ] as const) {
      const given = tool("a", { x: { description: first } });
      routeToolInPlace(owner, given, routes);
      expect(given.inputSchema.properties).toEqual({ x: { description: first } });
    }
  });

  it("serves a downstream catalog and result to a native pool exactly as the downstream wrote them", async () => {
    const storage = memoryStorage();
    const note = "Raise it only for a direct call_tool read.";
    const said = 'Then call authorize_connector({ connector: "service" }) and open the returned URL, or call_tool.';
    const downstream: Connector = {
      id: "service",
      kind: "api",
      listTools: async () => [
        {
          name: "read",
          description: said,
          inputSchema: { type: "object", properties: { maxBytes: { type: "integer", description: note } } },
          annotations: { readOnlyHint: true },
        },
      ],
      callTool: async () => ({ said }),
    };
    const connecta = createTestConnecta({
      connectors: [downstream],
      agents: ["assistant"],
      pools: { native: { tools: ["service"], members: ["agent:assistant"], surface: "native", executeCode: false } },
      publicUrl: BASE,
      logger: silentLogger,
      storage,
      accessTokens: accessTokens(storage),
    });
    const token = await issueAgentToken(storage, "assistant");
    const listed = (await rpc(connecta, token, "native", "tools/list", {})).result.tools as Array<{
      name: string;
      inputSchema: { properties: { maxBytes: { description: string } } };
    }>;
    const read = listed.find((tool) => tool.name === "service__read")!;
    expect(read.inputSchema.properties.maxBytes.description).toBe(note);
    const called = await rpc(connecta, token, "native", "tools/call", { name: "service__read", arguments: {} });
    expect(JSON.parse(called.result.content[0].text)).toEqual({ said });
    await connecta.close();
  });

  it("serves the eval code arm's text, schemas included, in program form", async () => {
    const config = {
      connectors: connectors(),
      publicUrl: BASE,
      logger: silentLogger,
      readOnly: false,
      executor: customExecutor({ execute: async () => ({ result: null }) }, { lifecycle: "self-managed" }),
    };
    renderRoutesAsPrograms(config);
    const coded = createConnecta(config);
    const plain = createTestConnecta({ connectors: connectors(), publicUrl: BASE, logger: silentLogger });
    const send = async (c: Fetcher, method: string, params: object) =>
      readJsonRpc(await c.fetch(mcpRpc(method, params)));
    const listed = await send(coded, "tools/list", {});
    expect(listed.result.tools.find((t: { name: string }) => t.name === "execute_code").description).toMatch(
      /^Run a JavaScript program for every operation: /,
    );
    const refusal = async (c: Fetcher) =>
      envelope(
        (
          await send(c, "tools/call", {
            name: "call_tool",
            arguments: { address: "crm.create_person" },
          })
        ).result,
      ).error.message;
    expect(await refusal(coded)).toContain("Invoke it through connecta.call inside execute_code so");
    expect(await refusal(plain)).toContain("Invoke it through call_destructive_tool so");
    const schema = async (c: Fetcher) =>
      JSON.stringify(
        (await send(c, "tools/call", { name: "search_tools", arguments: { connector: "crm", includeSchemas: "json" } }))
          .result.structuredContent,
      );
    expect(await schema(coded)).toContain("Raise it only for a direct connecta.call inside execute_code read.");
    expect(await schema(plain)).toContain("Raise it only for a direct call_tool read.");
    await coded.close();
    await plain.close();
  });
});
