import { Effect, Scheduler } from "effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { createRouteDispatcher } from "../src/routes/dispatch.js";
import type { RouteContext } from "../src/routes/shared.js";
import { runEdge } from "../src/runtime/run.js";
import { operatorUi } from "../src/ui.js";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { activityHistory } from "../src/activity.js";
import { encryptedCredentialVault } from "../src/credentials.js";
import { CONNECTOR_INVENTORY_MAX_BYTES } from "../src/execute.js";
import { calcApi, fakeClerkAuth, makeDeployment, mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { connectorWith } from "./fixtures/connectors.js";
import { createTestConnecta, required, TEST_VAULT_KEY } from "./helpers.js";
import { scriptedExecutor } from "./fixtures/misc.js";

import type { ActivityStore, ToolCallActivityEvent } from "../src/activity.js";
import { clerkAuth } from "../src/auth/clerk.js";
import { api } from "../src/connectors/api.js";
import { ConnectorCallError } from "../src/errors.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { Connector, Executor } from "../src/types.js";
import { machineAuth } from "./helpers/machine-auth.js";

vi.mock("effect/http/HttpRouter", { spy: true });

const TOKEN = "test-token-123";
const BASE = "https://connecta.test";

function recoverableStaticConnector(): Connector {
  return api("static", {
    description: "Static credential recovery fixture",
    credential: {
      label: "Service credentials",
      fields: [
        {
          name: "account",
          label: "Account",
          description: "The service account identifier.",
        },
        {
          name: "apiKey",
          label: "API key",
          description: "The API key issued for that account.",
        },
      ],
    },
    tools: [
      {
        name: "whoami",
        description: "Return the configured service account.",
        inputSchema: { type: "object", additionalProperties: false },
        annotations: { readOnlyHint: true },
        handler: async (_args, ctx) => {
          const values = await ctx.credential?.getAll();
          if (!values) {
            throw new ConnectorCallError("auth_required", "Operator-managed credentials are required.");
          }
          return { account: values.account };
        },
      },
    ],
  });
}

describe("server /mcp end-to-end", () => {
  it("legacy initialize passes through title, websiteUrl, and icons (MCP icons spec)", async () => {
    const c = createTestConnecta({
      connectors: [calcApi()],
      auth: machineAuth(TOKEN),
      storage: memoryStorage(),
      publicUrl: BASE,
      serverInfo: {
        name: "acme-tools",
        title: "Acme Tools",
        websiteUrl: "https://acme.example",
        icons: [{ src: `${BASE}/favicon.svg`, mimeType: "image/svg+xml" }],
      },
    });
    const res = await mcpRpc(
      c,
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
      { token: TOKEN },
    );
    const body = await readJsonRpc(res);
    expect(body.result.serverInfo.name).toBe("acme-tools");
    expect(body.result.serverInfo.title).toBe("Acme Tools");
    expect(body.result.serverInfo.websiteUrl).toBe("https://acme.example");
    expect(body.result.serverInfo.icons).toEqual([{ src: `${BASE}/favicon.svg`, mimeType: "image/svg+xml" }]);
  });

  it("serves a modern client without initialize and emits private tools/list cache hints", async () => {
    const c = makeDeployment();
    const methods: string[] = [];
    let toolsListResult: Record<string, unknown> | undefined;
    const client = new Client({ name: "modern-e2e", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      requestInit: {
        headers: { Authorization: `Bearer ${TOKEN}` },
      },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const payload = (await request.clone().json()) as {
          method?: string;
        };
        if (payload.method) methods.push(payload.method);
        const response = await c.fetch(request);
        if (payload.method === "tools/list") {
          const body = (await response.clone().json()) as {
            result?: Record<string, unknown>;
          };
          toolsListResult = body.result;
        }
        return response;
      },
    });

    try {
      await client.connect(transport);
      const result = await client.listTools();

      expect(result.tools).toHaveLength(8);
      expect(client.getProtocolEra()).toBe("modern");
      expect(methods).toContain("server/discover");
      expect(methods).not.toContain("initialize");
      expect(toolsListResult).toMatchObject({
        resultType: "complete",
        ttlMs: 3_600_000,
        cacheScope: "private",
      });
    } finally {
      await client.close();
    }
  });

  it("rejects removed retry arguments before dispatching either direct-call tool", async () => {
    const call = vi.fn(async () => ({ done: true }));
    const c = createTestConnecta({
      connectors: [
        api("counter", {
          tools: [
            {
              name: "read",
              description: "Count reads",
              annotations: { readOnlyHint: true },
              handler: call,
            },
          ],
        }),
      ],
      auth: machineAuth(TOKEN),
      publicUrl: BASE,
    });
    for (const name of ["call_tool", "call_destructive_tool"]) {
      const body = await readJsonRpc(
        await mcpRpc(
          c,
          "tools/call",
          {
            name,
            arguments: { address: "counter.read", maxRetries: 1 },
          },
          { token: TOKEN },
        ),
      );
      expect(body.result?.isError || body.error).toBeTruthy();
      expect(JSON.stringify(body)).toContain("maxRetries");
    }
    expect(call).not.toHaveBeenCalled();
  });

  it("serves a modern-era (2026-07-28) client the same tool surface, pinned by literal since the SDK's LATEST_PROTOCOL_VERSION is still 2025-11-25", async () => {
    const c = makeDeployment();
    const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      fetch: (async (url: string | URL, init?: RequestInit) => c.fetch(new Request(url, init))) as typeof fetch,
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    });
    const client = new Client(
      { name: "modern-probe", version: "0.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      expect(client.getProtocolEra()).toBe("modern");
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        "authorize_connector",
        "call_destructive_tool",
        "call_tool",
        "execute_code",
        "execute_read_code",
        "refresh_catalog",
        "search_tools",
        "skills",
      ]);
      const skills = (await client.callTool({
        name: "skills",
        arguments: {},
      })) as { content: { type: string; text?: string }[] };
      expect(skills.content[0]?.type).toBe("text");
    } finally {
      await client.close();
    }
  });

  it("honors a configured inbound body bound past the SDK server's own 4 MiB limit on both protocol legs", async () => {
    const padding = " ".repeat(5 * 1024 * 1024);
    const c = makeDeployment({ admission: { requests: { maxBodyBytes: 8 * 1024 * 1024 } } });

    const legacy = await c.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${TOKEN}`,
        },
        body: `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "skills", arguments: {} },
        })}${padding}`,
      }),
    );
    expect(legacy.status).toBe(200);
    const legacyBody = await readJsonRpc(legacy);
    expect(legacyBody.error, JSON.stringify(legacyBody)).toBeUndefined();
    expect(legacyBody.result.isError).toBeFalsy();

    const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const padded =
          typeof init?.body === "string" && init.body.includes('"tools/call"')
            ? { ...init, body: `${init.body}${padding}` }
            : init;
        return c.fetch(new Request(url, padded));
      }) as typeof fetch,
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    });
    const client = new Client(
      { name: "modern-probe", version: "0.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(transport);
    try {
      expect(client.getProtocolEra()).toBe("modern");
      const skills = (await client.callTool({
        name: "skills",
        arguments: {},
      })) as { isError?: boolean; content: { type: string }[] };
      expect(skills.isError).toBeFalsy();
      expect(skills.content[0]?.type).toBe("text");
    } finally {
      await client.close();
    }
  }, 30_000);

  it("refuses a 2026-07-28 request that drops MCP-Protocol-Version with HeaderMismatch, which the SDK server enforces from 2.1.0", async () => {
    const c = makeDeployment();
    let refused: { status: number; body: any } | undefined;
    const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const isCall = typeof init?.body === "string" && init.body.includes('"tools/call"');
        if (!isCall) return c.fetch(new Request(url, init));
        const headers = new Headers(init?.headers);
        expect(headers.get("mcp-protocol-version")).toBe("2026-07-28");
        headers.delete("mcp-protocol-version");
        const response = await c.fetch(new Request(url, { ...init, headers }));
        refused = { status: response.status, body: await response.clone().json() };
        return response;
      }) as typeof fetch,
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    });
    const client = new Client(
      { name: "modern-probe", version: "0.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(transport);
    try {
      await expect(client.callTool({ name: "skills", arguments: {} })).rejects.toThrow();
      expect(refused?.status).toBe(400);
      expect(refused?.body.error.code).toBe(-32020);
    } finally {
      await client.close();
    }
  });

  it("names every configured connector in a bounded, deterministic inventory without loading a catalog, keeping purposes out of the instructions Codex repeats on every tool", async () => {
    const listTools = vi.fn(async () => {
      throw new Error("inventory must not load a catalog");
    });
    const callTool = vi.fn(async () => {
      throw new Error("inventory must not call a connector");
    });
    type Spec =
      | string
      | { id: string; title?: string; description?: string; guide?: "optional" | "required" | undefined };
    const connector = (spec: Spec): Connector => {
      const { id, title, description, guide } = typeof spec === "string" ? { id: spec } : spec;
      return {
        id,
        description: description ?? id,
        ...(title ? { title } : {}),
        ...(guide ? { usageGuide: { content: `# ${id}`, required: guide === "required" } } : {}),
        listTools,
        callTool,
      };
    };
    async function executeDescription(specs: Spec[]) {
      return describedBy(specs.map(connector));
    }
    async function describedBy(connectors: ReturnType<typeof connector>[]) {
      const c = createTestConnecta({
        connectors,
        auth: machineAuth(TOKEN),
        storage: memoryStorage(),
        publicUrl: BASE,
      });
      const listed = await readJsonRpc(await mcpRpc(c, "tools/list", {}, { token: TOKEN }));
      const execute = listed.result.tools.find((tool: { name: string }) => tool.name === "execute_code") as {
        description: string;
      };
      await c.close();
      return execute.description;
    }
    async function inventory(specs: Spec[]) {
      return (await executeDescription(specs)).match(/^Connectors: .*$/m)?.[0];
    }
    const bytes = (text: string | undefined) => new TextEncoder().encode(text).length;

    expect(await inventory([])).toBe("Connectors: none.");
    expect(await inventory(["calc", "my-service", "email_api"])).toBe("Connectors: calc, my-service, email_api.");
    expect(
      await inventory([
        { id: "granola", title: "Granola", guide: "required" },
        { id: "google_calendar", title: "Google  Calendar" },
        { id: "github", title: "GitHub" },
        { id: "notes_alice", title: "Alice notes", guide: "optional" },
        { id: "crm", title: "Customer CRM" },
      ]),
    ).toBe(
      'Connectors: granola*, google_calendar, github, notes_alice, crm (Customer CRM). *Read connecta.skill("connector:<id>") before its first call.',
    );
    expect(await inventory([{ id: "notes_alice", title: "notes alice", guide: "optional" }])).toBe(
      "Connectors: notes_alice.",
    );
    expect(
      await inventory([
        { id: "crm", title: "Customer CRM", description: " Current\n accounts   and contracts. ", guide: "required" },
        { id: "crm_old", description: "Retired CRM: audit lookups only" },
        { id: "tickets", title: "Support tickets", description: "Support tickets" },
        { id: "notes", description: "Notes" },
      ]),
    ).toBe(
      'Connectors: crm* (Customer CRM; Current accounts and contracts), crm_old (Retired CRM: audit lookups only), tickets (Support tickets), notes. *Read connecta.skill("connector:<id>") before its first call.',
    );
    const capped = (await inventory([{ id: "crm", description: "données clients ".repeat(8) }]))!;
    expect(capped).toMatch(/^Connectors: crm \(données clients( données clients)*( données)?…\)\.$/);
    expect(bytes(capped.slice("Connectors: crm (".length, -2))).toBeLessThanOrEqual(60);
    expect(await inventory([{ id: "crm", description: "é".repeat(40) }])).toBe("Connectors: crm.");
    expect(await inventory([{ id: "crm", title: "é".repeat(40) }])).toBe("Connectors: crm.");
    expect(await inventory([{ id: "crm", title: "Customer CRM", description: "é".repeat(40) }])).toBe(
      "Connectors: crm (Customer CRM).",
    );
    expect(
      await inventory([
        {
          id: "billing",
          title: "Billing (Global API Key)",
          description: "Billing v4 API over REST (Global API Key, pinned) — invoices, refunds and disputes",
        },
        { id: "warehouse", description: "Analytics exports (CSV, JSON, Parquet and Avro files, refreshed nightly)" },
        { id: "shop", description: "Orders, invoices and refunds for the retail storefront and the wholesale portal" },
        { id: "ledger", title: "Ledger (EU account)", description: "Ledger (EU invoices) and refunds" },
      ]),
    ).toBe(
      "Connectors: billing (Billing (Global API Key); v4 API over REST (Global API Key, pinned) — invoices…), warehouse (Analytics exports…), shop (Orders, invoices and refunds for the retail storefront…), ledger (Ledger (EU account); Ledger (EU invoices) and refunds).",
    );
    const described = Array.from({ length: 16 }, (_, index) => ({
      id: `service_${String(index).padStart(2, "0")}`,
      title: `Team ${index} workspace`,
      description: `Purpose ${index} of this deployment's long-running work`,
      guide: index === 15 ? ("required" as const) : undefined,
    }));
    const partial = (await inventory(described))!;
    expect(bytes(partial)).toBeLessThanOrEqual(CONNECTOR_INVENTORY_MAX_BYTES);
    expect(partial).toContain("service_00 (Team 0 workspace; Purpose 0 of this deployment's long-running work), ");
    expect(partial).toContain("Purpose 1 of this");
    expect(partial).not.toContain("Purpose 15 of this");
    for (let index = 0; index < 16; index++) expect(partial).toContain(`Team ${index} workspace`);
    expect(partial).toMatch(/service_15\* \(Team 15 workspace\)\. \*Read /);
    expect(await inventory(described)).toBe(partial);
    const shared = described.map(connector);
    const sharedInventory = async (connectors: typeof shared) =>
      (await describedBy(connectors)).match(/^Connectors: .*$/m)?.[0];
    expect(await sharedInventory(shared)).toBe(partial);
    expect(await sharedInventory(shared.slice(0, 3))).toBe(await inventory(described.slice(0, 3)));
    expect(await sharedInventory(shared)).toBe(partial);
    shared[0]!.title = "Renamed workspace";
    expect(await sharedInventory(shared.slice(0, 1))).toBe(
      "Connectors: service_00 (Renamed workspace; Purpose 0 of this deployment's long-running work).",
    );
    const privateOn = async (privateRead: number) => {
      let reads = 0;
      const shifting = connector({ id: "shifting", title: "Shifting workspace", description: "unused" });
      Object.defineProperty(shifting, "description", {
        get: () => (++reads === privateRead ? "Private caller notes" : "Common workspace notes"),
      });
      await sharedInventory([shifting]);
      const before = reads;
      const second = await sharedInventory([shifting]);
      return { reads, leaked: second!.includes("Private caller notes") && privateRead <= before };
    };
    const { reads: totalReads } = await privateOn(0);
    expect(totalReads).toBeGreaterThan(1);
    for (let privateRead = 1; privateRead <= totalReads; privateRead++) {
      expect((await privateOn(privateRead)).leaked, `private text on read ${privateRead}`).toBe(false);
    }
    const nextPurpose = /Purpose (\d+) of this/g;
    const kept = [...partial.matchAll(nextPurpose)].map((match) => Number(match[1]));
    expect(kept).toEqual(kept.map((_, index) => index));
    const withOneMore = partial.replace(
      `service_${String(kept.length).padStart(2, "0")} (Team ${kept.length} workspace)`,
      `service_${String(kept.length).padStart(2, "0")} (Team ${kept.length} workspace; Purpose ${kept.length} of this deployment's long-running work)`,
    );
    expect(bytes(withOneMore)).toBeGreaterThan(CONNECTOR_INVENTORY_MAX_BYTES);
    const ten: Spec[] = Array.from({ length: 10 }, (_, index) => ({
      id: `service_${index}`,
      title: `Workspace ${index} production account`,
      guide: index % 3 === 0 ? "required" : index % 3 === 1 ? "optional" : undefined,
    }));
    const full = await inventory(ten);
    expect(full).not.toContain("more");
    for (let index = 0; index < 10; index++) {
      expect(full).toContain(`service_${index}${index % 3 === 0 ? "*" : ""} (Workspace ${index} production account)`);
    }
    expect(full).toContain("service_0* (Workspace 0 production account), service_1 (Workspace 1 production account),");
    expect(full).toMatch(/ \*Read connecta\.skill\("connector:<id>"\) before its first call\.$/);
    const guided = (length: number): Spec[] =>
      Array.from({ length }, (_, index) => ({
        id: `connector_${String(index).padStart(2, "0")}`,
        title: `Long descriptive title number ${index}`,
        guide: index === 0 ? "required" : "optional",
      }));
    const untitled = await inventory(guided(30));
    expect(untitled).not.toContain("Long descriptive");
    expect(untitled).not.toContain("more");
    expect(untitled).toContain("connector_00*, connector_01,");
    expect(untitled).toMatch(/connector_29\. \*Read /);
    const marked = (at: number): Spec[] =>
      Array.from({ length: 104 }, (_, index) => ({
        id: `connector-${String(index).padStart(3, "0")}-xxxxxxxx`,
        guide: index === at ? "required" : undefined,
      }));
    const hiddenMark = await inventory(marked(103));
    expect(hiddenMark).toMatch(/; \+\d+ more\.$/);
    expect(hiddenMark).not.toContain("*");
    const markedFirst = await inventory(marked(0));
    expect(markedFirst).toMatch(/^Connectors: connector-000-xxxxxxxx\*, .*; \+\d+ more\. \*Read /);
    expect(bytes(markedFirst)).toBeLessThanOrEqual(CONNECTOR_INVENTORY_MAX_BYTES);
    const ids = Array.from({ length: 104 }, (_, index) => `connector-${String(index).padStart(3, "0")}-xxxxxxxx`);
    ids[2] = `${ids[2]}y`;
    const first = await inventory(ids);
    const second = await inventory(ids);
    expect(first).toBe(second);
    expect(first).toMatch(/connector-000-xxxxxxxx, connector-001-xxxxxxxx, connector-002-xxxxxxxxy, .*; \+\d+ more\.$/);
    const shown = first!.slice("Connectors: ".length).split("; +")[0]!.split(", ");
    expect(shown.length).toBeGreaterThan(40);
    expect(first).toContain(`; +${104 - shown.length} more.`);
    expect(shown).toEqual(ids.slice(0, shown.length));
    for (const line of [full, untitled, first]) {
      expect(bytes(line)).toBeLessThanOrEqual(CONNECTOR_INVENTORY_MAX_BYTES);
    }
    expect((await executeDescription(ids)).length).toBeLessThan(4_037);
    const purposeApp = createTestConnecta({
      connectors: [connector({ id: "crm", title: "Customer CRM", description: "Current accounts and contracts" })],
      auth: machineAuth(TOKEN),
      storage: memoryStorage(),
      publicUrl: BASE,
    });
    const initialized = await readJsonRpc(
      await mcpRpc(
        purposeApp,
        "initialize",
        { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "probe", version: "0.0.0" } },
        { token: TOKEN },
      ),
    );
    expect(initialized.result.instructions).toContain("crm");
    expect(initialized.result.instructions).not.toContain("Current accounts");
    await purposeApp.close();
    expect(listTools).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it("lists a product's accounts as one inventory entry of real connector ids (#1545)", async () => {
    const account = (id: string, product: string, label: string, required = true): Connector => ({
      ...connectorWith({ id }),
      title: product,
      description: `Purpose of ${id}`,
      account: { product, label },
      ...(required ? { usageGuide: { content: `# ${id}`, required: true } } : {}),
    });
    const inventory = async (connectors: Connector[]) => {
      const c = createTestConnecta({ connectors, auth: machineAuth(TOKEN), storage: memoryStorage(), publicUrl: BASE });
      const listed = await readJsonRpc(await mcpRpc(c, "tools/list", {}, { token: TOKEN }));
      await c.close();
      const lines = ["execute_code", "execute_read_code"].map(
        (name) =>
          listed.result.tools
            .find((tool: { name: string }) => tool.name === name)
            .description.match(/^Connectors: .*$/m)?.[0] as string,
      );
      expect(lines[1]).toBe(lines[0]);
      return lines[0]!;
    };
    const legend = ' *Read connecta.skill("connector:<id>") before its first call.';
    const crm = { ...connectorWith({ id: "crm" }), title: "Customer CRM", description: "Accounts and contracts" };
    const alice = account("mail_alice", "Mail", "Alice");
    const shared = account("mail_2", "Mail", "Support inbox");
    expect(await inventory([alice, crm, shared])).toBe(
      `Connectors: Mail: mail_alice*, mail_2* (Support inbox); crm (Customer CRM; Accounts and contracts).${legend}`,
    );
    expect(await inventory([alice, crm])).toBe(await inventory([{ ...alice, account: undefined } as never, crm]));
    expect(await inventory([alice, crm])).toBe(
      `Connectors: mail_alice* (Purpose of mail_alice), crm (Customer CRM; Accounts and contracts).${legend}`,
    );
    shared.account!.label = "Billing inbox";
    expect(await inventory([alice, shared])).toContain("mail_2* (Billing inbox)");

    const ids = (count: number) =>
      Array.from({ length: count }, (_, index) => `account-${String(index).padStart(3, "0")}`);
    const accounts = (count: number, product: string) =>
      ids(count).map((id, index) => account(id, product, `Distinct label ${index}`, false));
    const size = (line: string) => new TextEncoder().encode(line).length;
    const unlabeled = await inventory(accounts(60, "Mail"));
    expect(unlabeled).toBe(`Connectors: Mail: ${ids(60).join(", ")}.`);
    const room = 1_024 - size(`Connectors: ${ids(77).join(", ")}.`);
    expect(room).toBeGreaterThanOrEqual(0);
    expect(await inventory(accounts(77, "P".repeat(64)))).toBe(`Connectors: ${ids(77).join(", ")}.`);
    const truncated = await inventory(accounts(120, "Mail"));
    const shown = truncated.slice("Connectors: ".length).split("; +")[0]!.split(", ");
    expect(shown).toEqual(ids(120).slice(0, shown.length));
    expect(truncated).toBe(`Connectors: ${shown.join(", ")}; +${120 - shown.length} more.`);
    for (const line of [unlabeled, truncated]) expect(size(line)).toBeLessThanOrEqual(CONNECTOR_INVENTORY_MAX_BYTES);
  });

  it.each(["search_tools", "execute_code"] as const)(
    "INV-7: waits for a fresh catalog through %s without spawning a deferred refresh",
    async (surface) => {
      vi.useFakeTimers();
      try {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let calls = 0;
        const connector: Connector = {
          id: "deferred_catalog",
          kind: "mcp",
          description: "Deferred catalog test",
          async listTools() {
            const call = ++calls;
            if (call > 1) await gate;
            return [
              {
                name: call === 1 ? "old_read" : "new_read",
                description: "Read the deferred fixture",
                annotations: { readOnlyHint: true },
              },
            ];
          },
          async callTool() {
            return null;
          },
        };
        const executor: Executor = {
          async execute(_code, providers) {
            const provider = providers.find((item) => item.name === "connecta");
            const search = provider?.fns.search;
            if (!search) throw new Error("connecta.search provider missing");
            return { result: await search({ query: "read" }) };
          },
        };
        const c = createTestConnecta({
          connectors: [connector],
          auth: machineAuth(TOKEN),
          storage: memoryStorage(),
          publicUrl: BASE,
          discovery: {
            catalogTtlSeconds: 1,
          },
          executor,
        });
        await c.registry.getTools("deferred_catalog", BASE, {});
        vi.advanceTimersByTime(2_000);
        const tails: Promise<unknown>[] = [];
        let settled = false;
        const response = mcpRpc(
          c,
          "tools/call",
          {
            name: surface,
            arguments: surface === "search_tools" ? { query: "read" } : { code: "async () => null" },
          },
          {
            token: TOKEN,
            runtimeContext: {
              waitUntil(promise) {
                tails.push(promise);
              },
            },
          },
        ).finally(() => {
          settled = true;
        });

        await vi.waitFor(() => expect(calls).toBe(2));
        expect(settled).toBe(false);
        release();
        expect((await response).status).toBe(200);
        expect(tails).toHaveLength(0);
        await Promise.all(tails);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("INV-6: records one payload-free activity event for each resolved tool call", async () => {
    const events: ToolCallActivityEvent[] = [];
    const activity: ActivityStore = {
      record(event) {
        events.push(event);
      },
    };
    const account = { product: "Calculator", label: "Alice", address: "alice@example.com" };
    const c = createTestConnecta({
      connectors: [{ ...calcApi(), account }],
      auth: machineAuth(TOKEN, { subjectId: "cli-zack" }),
      storage: memoryStorage(),
      publicUrl: BASE,
      activity: activityHistory({ store: activity, deploymentId: "test" }),
    });

    await mcpRpc(
      c,
      "tools/call",
      {
        name: "call_tool",
        arguments: {
          address: "calc.add",
          args: { a: 2, b: 5, secret: "never-store-this" },
        },
      },
      { token: TOKEN },
    );
    await mcpRpc(
      c,
      "tools/call",
      {
        name: "call_tool",
        arguments: { address: "calc.add", args: { a: 1, b: 2 } },
      },
      { token: TOKEN },
    );
    await mcpRpc(
      c,
      "tools/call",
      {
        name: "call_tool",
        arguments: { address: "calc.add", args: { a: 3, b: 4 } },
      },
      { token: TOKEN },
    );

    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      schemaVersion: 1,
      actor: { kind: "access_token", id: "cli-zack" },
      address: "calc.add",
      connectorId: "calc",
      toolName: "add",
      source: "call_tool",
      outcome: "success",
      attempts: 1,
      deploymentId: "test",
    });
    expect(events.every((event) => event.source === "call_tool")).toBe(true);
    expect(JSON.stringify(events)).not.toContain("never-store-this");
    expect(JSON.stringify(events)).not.toContain("alice@example.com");
  });

  it("INV-6: stores a finite error code instead of a raw downstream error", async () => {
    const events: ToolCallActivityEvent[] = [];
    const failing: Connector = {
      id: "private",
      kind: "api",
      async listTools() {
        return [{ name: "fail", annotations: { readOnlyHint: true } }];
      },
      async callTool() {
        throw new Error("customer secret appeared in the provider response");
      },
    };
    const c = createTestConnecta({
      connectors: [failing],
      auth: machineAuth(TOKEN),
      activity: activityHistory({
        store: {
          record(event) {
            events.push(event);
          },
        },
      }),
      publicUrl: BASE,
    });

    await mcpRpc(c, "tools/call", { name: "call_tool", arguments: { address: "private.fail" } }, { token: TOKEN });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor: { kind: "access_token" },
      address: "private.fail",
      outcome: "error",
      errorCode: "connector_call_failed",
    });
    expect(JSON.stringify(events)).not.toContain("customer secret");
  });

  it("recovers a machine agent after a Clerk operator update without redeploy", async () => {
    const c = createTestConnecta({
      connectors: [recoverableStaticConnector()],
      auth: [
        machineAuth(TOKEN),
        fakeClerkAuth({ frontendApiUrl: "https://clerk.example.com", token: "operator-token", userId: "operator_1" }),
      ],
      storage: memoryStorage(),
      publicUrl: BASE,
      vault: encryptedCredentialVault(memoryStorage(), TEST_VAULT_KEY),
    });

    const failed = await readJsonRpc(
      await mcpRpc(
        c,
        "tools/call",
        {
          name: "call_tool",
          arguments: {
            address: "static.whoami",
            resultMode: "value",
          },
        },
        { token: TOKEN },
      ),
    );
    expect(failed.result.isError).toBe(true);
    const failure = JSON.parse(failed.result.content[0].text);
    expect(failure).toMatchObject({
      ok: false,
      error: {
        code: "auth_required",
        connector: "static",
        operation: "static.whoami",
        recovery: "operator_config",
        nextAction: { url: expect.any(String), purpose: expect.stringContaining("for the operator to open") },
      },
    });

    const handoff = await readJsonRpc(
      await mcpRpc(
        c,
        "tools/call",
        {
          name: "authorize_connector",
          arguments: { connector: "static" },
        },
        { token: TOKEN },
      ),
    );
    const handoffPayload = JSON.parse(handoff.result.content[0].text);
    expect(handoffPayload).toMatchObject({
      recovery: "operator_config",
      operatorUrl: `${BASE}/`,
      credential: {
        label: "Service credentials",
        fields: [
          {
            name: "account",
            guidance: "The service account identifier.",
          },
          {
            name: "apiKey",
            guidance: "The API key issued for that account.",
          },
        ],
      },
    });

    const secret = "operator-secret-never-returned";
    const saved = await c.fetch(
      new Request(`${BASE}/ui/credentials/static`, {
        method: "PUT",
        headers: {
          Authorization: "Bearer operator-token",
          Origin: BASE,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          values: { account: "service-account", apiKey: secret },
        }),
      }),
    );
    expect(saved.status).toBe(200);
    expect(await saved.text()).not.toContain(secret);

    const retried = await readJsonRpc(
      await mcpRpc(
        c,
        "tools/call",
        {
          name: "call_tool",
          arguments: {
            address: "static.whoami",
            resultMode: "value",
          },
        },
        { token: TOKEN },
      ),
    );
    expect(retried.result.isError).toBeFalsy();
    expect(JSON.parse(retried.result.content[0].text)).toMatchObject({
      ok: true,
      data: { account: "[redacted]" },
    });
  });
});

describe("server open routes", () => {
  it("keeps authority-shaped upgrade paths on the configured origin", async () => {
    const c = makeDeployment();
    for (const unsafe of [
      "//evil.example/x",
      "/\\evil.example/x",
      "/\t/evil.example/x",
      "/\r/evil.example/x",
      "/\n/evil.example/x",
    ]) {
      const res = await c.fetch(new Request(`http://connecta.test${unsafe}?next=%2Fcredentials`));
      const location = new URL(res.headers.get("location")!);
      expect(res.status).toBe(308);
      expect(location.origin).toBe(BASE);
      expect(location.search).toBe("?next=%2Fcredentials");
    }
  });

  it("upgrades an old /ui bookmark to the Connections entry point in one redirect", async () => {
    const res = await makeDeployment().fetch(new Request("http://connecta.test/ui?tab=1"));
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe(`${BASE}/?tab=1`);
  });
});

describe("clerk metadata routes (no network)", () => {
  const domain = "clerk.example.com$";
  const pk = "pk_test_" + Buffer.from(domain, "utf8").toString("base64");

  function makeClerkConnecta() {
    return createTestConnecta({
      connectors: [calcApi()],
      auth: [
        machineAuth(TOKEN),
        clerkAuth({
          publishableKey: pk,
          secretKey: "sk_test_fake",
          allowedOAuthClientIds: ["client_connecta"],
          publicUrl: BASE,
        }),
      ],
      storage: memoryStorage(),
      publicUrl: BASE,
    });
  }

  it("serves oauth-protected-resource metadata pointing at the derived fapi url", async () => {
    const c = makeClerkConnecta();
    const res = await c.fetch(new Request(`${BASE}/.well-known/oauth-protected-resource`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.resource).toBe(`${BASE}/mcp`);
    expect(body.authorization_servers).toEqual(["https://clerk.example.com"]);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });
});

describe("execute_read_code registration", () => {
  const list = async (connecta: { fetch(request: Request): Promise<Response> }, path = "") => {
    const { result } = await readJsonRpc(
      await connecta.fetch(new Request(`${BASE}/mcp${path}`, mcpRpc("tools/list", {}, { token: TOKEN }))),
    );
    return result.tools as Array<{ name: string; annotations: Record<string, unknown> }>;
  };
  const names = (tools: Array<{ name: string }>) => tools.map((tool) => tool.name);

  it("INV-2: a writable /mcp lists it read-annotated, and execute_code stays a write", async () => {
    const tools = await list(makeDeployment({ readOnly: false }));
    expect(tools).toHaveLength(8);
    expect(tools.find((tool) => tool.name === "execute_read_code")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(tools.find((tool) => tool.name === "execute_code")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });

  it("stays off read-only endpoints, where execute_code is already read-only, and on execute.readRoute: false", async () => {
    const readOnly = await list(makeDeployment({ readOnly: true }));
    expect(readOnly).toHaveLength(7);
    expect(names(readOnly)).not.toContain("execute_read_code");
    const off = await list(makeDeployment({ readOnly: false, execute: { readRoute: false } }));
    expect(off).toHaveLength(7);
    expect(names(off)).not.toContain("execute_read_code");
    expect(() => makeDeployment({ execute: { readRoute: "no" as never } })).toThrow(
      "ConnectaConfig.execute.readRoute must be true or false",
    );
    expect(makeDeployment({ execute: { readRoute: false } }).describeConfig().limits.execute.readRoute).toEqual({
      value: false,
      source: "config",
    });
  });

  it("routes read-only work to it in instructions and sibling descriptions, only where it is listed", async () => {
    const describedBy = async (connecta: { fetch(request: Request): Promise<Response> }) => {
      const init = await readJsonRpc(
        await mcpRpc(
          connecta as never,
          "initialize",
          { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "probe", version: "0" } },
          { token: TOKEN },
        ),
      );
      const tools = (await list(connecta)) as unknown as Array<{ name: string; description: string }>;
      return { instructions: init.result.instructions as string, tools };
    };
    const listed = await describedBy(makeDeployment({ readOnly: false }));
    expect(listed.instructions).toContain("Other reads: execute_read_code");
    expect(listed.instructions).toContain("search_tools finds a write's address");
    for (const name of ["call_tool", "search_tools", "execute_code"])
      expect(listed.tools.find((tool) => tool.name === name)?.description, name).toContain("execute_read_code");

    const off = await describedBy(makeDeployment({ readOnly: false, execute: { readRoute: false } }));
    expect(off.instructions).not.toContain("execute_read_code");
    for (const tool of off.tools) expect(tool.description, tool.name).not.toContain("execute_read_code");
  });

  it("describes the return shapes and the configured return cap a program works to", async () => {
    const described = async (execute?: { maxResultChars: number }) =>
      (
        (await list(makeDeployment({ readOnly: false, ...(execute ? { execute } : {}) }))) as unknown as Array<{
          name: string;
          description: string;
        }>
      ).find((tool) => tool.name === "execute_read_code")!.description;
    const standard = await described();
    for (const shape of [
      "connecta.search({ query, connector? }) returns { tools, catalogErrors, absence? }",
      "connecta.describe({ address }) { tools }",
      "connecta.result(id, { all: true }) { data }",
      "connecta.skill(name) { text }",
    ])
      expect(standard).toContain(shape);
    expect(standard).toContain("24,000 chars");
    expect(await described({ maxResultChars: 60_000 })).toContain("60,000 chars");
  });

  it("names it on a writable endpoint whose connectors are all read-only, with no write route to mention", async () => {
    const readOnlyConnector = api("docs", {
      readOnly: true,
      tools: [
        {
          name: "read",
          description: "Read",
          annotations: { readOnlyHint: true },
          inputSchema: { type: "object" },
          handler: () => "text",
        },
      ],
    });
    const connecta = makeDeployment({ readOnly: false, connectors: [readOnlyConnector] });
    const init = await readJsonRpc(
      await mcpRpc(
        connecta,
        "initialize",
        { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "probe", version: "0" } },
        { token: TOKEN },
      ),
    );
    expect(init.result.instructions).toContain("Other reads: execute_read_code");
    expect(init.result.instructions).toContain("can't perform writes");
    expect(init.result.instructions).not.toContain("Programs that write");
    expect(names(await list(connecta))).toContain("execute_read_code");
  });

  it("pages a writing program's oversized return through it, without resending the write", async () => {
    let writes = 0;
    const connecta = makeDeployment({
      readOnly: false,
      connectors: [
        api("docs", {
          tools: [
            {
              name: "save",
              description: "Save",
              annotations: { readOnlyHint: false },
              inputSchema: { type: "object" },
              handler: () => {
                writes++;
                return { saved: true };
              },
            },
          ],
        }),
      ],
      executor: scriptedExecutor(async (fns) => {
        if (fns.call && !resultId) {
          await fns.call("docs.save", {});
          return "x".repeat(30_000);
        }
        return fns.result!(resultId, { maxBytes: 100 });
      }),
    });
    let resultId = "";
    const run = async (name: string) =>
      (
        await readJsonRpc(
          await mcpRpc(connecta, "tools/call", { name, arguments: { code: "async () => run" } }, { token: TOKEN }),
        )
      ).result;
    const written = await run("execute_code");
    const notice = written.structuredContent.result;
    expect(notice.nextAction.tool).toBe("execute_read_code");
    resultId = notice.resultId;
    expect((await run("execute_read_code")).isError).toBeFalsy();
    expect(writes).toBe(1);
  });

  it("offers it, not the prompted route, for paging a truncated direct read", async () => {
    const connecta = makeDeployment({
      readOnly: false,
      calls: { maxResultBytes: 100 },
      connectors: [
        api("docs", {
          tools: [
            {
              name: "read",
              description: "Read",
              annotations: { readOnlyHint: true },
              inputSchema: { type: "object" },
              handler: () => "x".repeat(1_000),
            },
          ],
        }),
      ],
    });
    const { result } = await readJsonRpc(
      await mcpRpc(
        connecta,
        "tools/call",
        { name: "call_tool", arguments: { address: "docs.read" } },
        { token: TOKEN },
      ),
    );
    expect(JSON.parse(result.content[0].text.split("\n")[0]).nextAction).toMatchObject({ tool: "execute_read_code" });
  });

  it("offers it for a read's preview only where it is listed", async () => {
    const items = Array.from({ length: 1_000 }, (_, id) => ({ id: `row_${id}`, pad: "x".repeat(40) }));
    const docs = api("docs", {
      tools: [
        {
          name: "read",
          description: "Read",
          annotations: { readOnlyHint: true },
          inputSchema: { type: "object" },
          handler: () => ({ items }),
        },
      ],
    });
    for (const [options, tool] of [
      [{ readOnly: false }, "execute_read_code"],
      [{ readOnly: false, execute: { readRoute: false } }, "execute_code"],
      [{ readOnly: true }, "execute_code"],
    ] as const) {
      const { result } = await readJsonRpc(
        await mcpRpc(
          makeDeployment({ ...options, connectors: [docs] }),
          "tools/call",
          { name: "call_tool", arguments: { address: "docs.read" } },
          { token: TOKEN },
        ),
      );
      const notice = JSON.parse(result.content[0].text.split("\n")[0]);
      expect(notice.rows).toMatchObject({ path: "items", count: 1_000 });
      expect(notice.nextAction.tool).toBe(tool);
      expect(notice.hint).toContain(`run nextAction in ${tool}`);
    }
  });

  it("carries the inventory execute_code does, so a host that loads only this tool sees purposes", async () => {
    const tools = (await list(
      makeDeployment({
        readOnly: false,
        connectors: [api("crm", { title: "Customer CRM", description: "Current accounts and contracts", tools: [] })],
      }),
    )) as unknown as Array<{ name: string; description: string }>;
    const inventory = (name: string) =>
      tools
        .find((tool) => tool.name === name)!
        .description.split("\n")
        .find((line) => line.startsWith("Connectors: "));
    expect(inventory("execute_read_code")).toBe("Connectors: crm (Customer CRM; Current accounts and contracts).");
    expect(inventory("execute_read_code")).toBe(inventory("execute_code"));
  });
});

describe("execute_code registration (code mode)", () => {
  it("advertises the host-call limits the sandbox enforces", async () => {
    async function executeDescription(execute?: {
      maxHostCalls?: number;
      hostCallTimeoutMs?: number;
      maxWrites?: number;
    }): Promise<string> {
      const connecta = createTestConnecta({
        connectors: [calcApi()],
        auth: machineAuth(TOKEN),
        storage: memoryStorage(),
        publicUrl: BASE,
        ...(execute ? { execute } : {}),
      });
      const listed = await readJsonRpc(await mcpRpc(connecta, "tools/list", {}, { token: TOKEN }));
      return listed.result.tools.find((tool: { name: string }) => tool.name === "execute_code").description as string;
    }
    expect(await executeDescription()).toContain(
      "Limits: 20 host calls, 10 writes, 15s default call/result/skill/read.",
    );
    const runDeadline = createTestConnecta({
      connectors: [calcApi()],
      auth: machineAuth(TOKEN),
      storage: memoryStorage(),
      publicUrl: BASE,
      executor: { deadlineMs: 50_000, execute: async () => ({ result: undefined }) },
    });
    const listedDeadline = await readJsonRpc(await mcpRpc(runDeadline, "tools/list", {}, { token: TOKEN }));
    expect(
      listedDeadline.result.tools.find((tool: { name: string }) => tool.name === "execute_code").description,
    ).toContain("Limits: 20 host calls, 10 writes, 15s default call/result/skill/read, 50s/run.");
    expect(
      await executeDescription({
        maxHostCalls: 7,
        hostCallTimeoutMs: 45_000,
        maxWrites: 3,
      }),
    ).toContain("Limits: 7 host calls, 3 writes, 45s default call/result/skill/read.");
    for (const execute of [{ maxHostCalls: 0 }, { hostCallTimeoutMs: Number.NaN }, { maxWrites: -1 }]) {
      await expect(executeDescription(execute)).rejects.toThrow(
        `ConnectaConfig.execute.${Object.keys(execute)[0]} must be a positive whole number`,
      );
    }
    const description = await executeDescription();
    expect(description).toContain("Host may approve writes.");
    expect(description).not.toContain("resume_execution");
  });

  it("returns programs whole up to execute.maxResultChars, shares it with emitted text, and pages to it", async () => {
    async function run(execute: { maxResultChars?: number } | undefined, returnChars: number, emitChars = 0) {
      const connecta = createTestConnecta({
        connectors: [calcApi()],
        auth: machineAuth(TOKEN),
        storage: memoryStorage(),
        publicUrl: BASE,
        ...(execute ? { execute } : {}),
        executor: scriptedExecutor(async (fns) => {
          if (emitChars) await required(fns.emit)({ type: "text", text: "y".repeat(emitChars) });
          return { rows: "x".repeat(returnChars) };
        }),
      });
      const ran = await readJsonRpc(
        await mcpRpc(
          connecta,
          "tools/call",
          { name: "execute_code", arguments: { code: "async () => rows" } },
          { token: TOKEN },
        ),
      );
      const limit = connecta.describeConfig().limits.execute.maxResultChars;
      await connecta.close();
      return { content: ran.result.structuredContent, limit };
    }
    const pageBytes = (content: { result: { nextAction: { arguments: { code: string } } } }) =>
      Number(/\.slice\(0, (\d+)\)/.exec(content.result.nextAction.arguments.code)?.[1]);

    const fallback = await run(undefined, 100_000);
    expect(fallback.limit).toEqual({ value: 24_000, source: "default" });
    expect(fallback.content.result).toMatchObject({ truncated: true, resultId: expect.any(String) });
    expect(pageBytes(fallback.content)).toBe(3_829);

    const raised = await run({ maxResultChars: 150_000 }, 100_000);
    expect(raised.limit).toEqual({ value: 150_000, source: "config" });
    expect(raised.content.result).toEqual({ rows: "x".repeat(100_000) });

    const over = await run({ maxResultChars: 150_000 }, 200_000);
    expect(over.content.result).toMatchObject({ truncated: true, resultId: expect.any(String) });
    expect(pageBytes(over.content)).toBe(24_000);
    expect(JSON.stringify(over.content.result).length).toBeLessThanOrEqual(150_000);

    expect((await run({ maxResultChars: 150_000 }, 10, 30_000)).content.isError).not.toBe(true);
    expect((await run(undefined, 10, 30_000)).content.error).toMatchObject({
      code: "result_too_large",
      message: expect.stringContaining("24,000-character program result limit"),
    });

    for (const [maxResultChars, message] of [
      [3_999, "must be a whole number of at least 4,000"],
      [1_000_001, "must be at most 1,000,000"],
      [1.5, "must be a whole number of at least 4,000"],
    ] as const) {
      await expect(run({ maxResultChars }, 10)).rejects.toThrow(`ConnectaConfig.execute.maxResultChars ${message}`);
    }
  });

  it("advertises the deadline each host call actually gets when calls.defaultTimeoutMs differs", async () => {
    const stalledId = crypto.randomUUID();
    const inner = memoryStorage();
    const storage = {
      ...inner,
      async get(key: string) {
        if (key.includes(stalledId)) return new Promise<never>(() => {});
        return inner.get(key);
      },
    };
    const connecta = createTestConnecta({
      connectors: [calcApi()],
      auth: machineAuth(TOKEN),
      storage,
      publicUrl: BASE,
      calls: { defaultTimeoutMs: 2_000 },
      execute: { hostCallTimeoutMs: 100 },
      executor: scriptedExecutor(async (fns) => {
        try {
          return await required(fns.result)(stalledId);
        } catch (error) {
          return (error as { details?: unknown }).details;
        }
      }),
    });
    try {
      const listed = await readJsonRpc(await mcpRpc(connecta, "tools/list", {}, { token: TOKEN }));
      const description = listed.result.tools.find((tool: { name: string }) => tool.name === "execute_code")
        .description as string;
      const advertised = /Limits: .*?, (\d+(?:\.\d+)?)s default call, (\d+(?:\.\d+)?)s result\/skill\/read\./.exec(
        description,
      );
      expect(advertised?.slice(1)).toEqual(["2", "0.1"]);
      const ran = await readJsonRpc(
        await mcpRpc(
          connecta,
          "tools/call",
          { name: "execute_code", arguments: { code: "async () => connecta.result(id)" } },
          { token: TOKEN },
        ),
      );
      expect(ran.result.structuredContent.result).toMatchObject({
        code: "timeout",
        details: { operation: "connecta.result", deadlineMs: Number(advertised![2]) * 1_000 },
      });
    } finally {
      await connecta.close();
    }
  });
});

it("serves /health over loopback HTTP without redirecting to the public URL, as container health checks need", async () => {
  const c = makeDeployment();
  const res = await c.fetch(new Request("http://127.0.0.1:8787/health"));
  expect(res.status).toBe(200);
  expect(((await res.json()) as { status: string }).status).toBe("ok");
});

function context(path: string, init?: RequestInit): RouteContext {
  const request = new Request(BASE + path, init);
  return { request, url: new URL(request.url), path, baseUrl: BASE, opts: { config: {} } } as RouteContext;
}

describe("production HTTP dispatcher", () => {
  it("preserves Response/body identity and falls through only before handler entry", async () => {
    const response = new Response("owned", { status: 405, headers: { allow: "PUT", "set-cookie": "a=1; Path=/" } });
    let failure: unknown;
    const mcp = vi.fn(() => (failure ? Effect.fail(failure) : Effect.succeed(null)));
    const route = createRouteDispatcher(
      mcp,
      () => Effect.succeed(null),
      async () => response,
    );
    expect(await runEdge(route(context("/health")))).toBe(response);
    expect(response.bodyUsed).toBe(false);
    expect(response.headers.get("allow")).toBe("PUT");
    expect(response.headers.get("set-cookie")).toBe("a=1; Path=/");
    expect(mcp).not.toHaveBeenCalled();
    for (const path of ["/missing", "/connect", "/agent/missing"]) {
      const missing = await runEdge(route(context(path)));
      expect(missing.status).toBe(404);
      expect(await missing.text()).toBe("Not Found");
    }
    const typed = new HttpServerError.HttpServerError({
      reason: new HttpServerError.RouteNotFound({ request: HttpServerRequest.fromWeb(context("/mcp").request) }),
    });
    for (const error of [new Error("private"), { reason: { _tag: "RouteNotFound" } }, typed]) {
      failure = error;
      for (const path of ["/mcp", "/missing", "/agent/native"]) {
        mcp.mockClear();
        await expect(runEdge(route(context(path)))).rejects.toBe(error);
        expect(mcp).toHaveBeenCalledTimes(1);
      }
    }
    expect(await response.text()).toBe("owned");
  });

  it("INV-7: concurrent first and later requests retain their own body, signal and services", async () => {
    const routesBefore = vi.mocked(HttpRouter.route).mock.calls.length;
    const route = createRouteDispatcher(
      (ctx) =>
        Effect.gen(function* () {
          const preventYield = yield* Scheduler.PreventSchedulerYield;
          yield* Effect.promise(() => Promise.resolve());
          const body = yield* Effect.promise(() => ctx.request.text());
          ctx.defer?.(Promise.resolve());
          return Response.json({
            body,
            id: ctx.request.headers.get("x-request-id"),
            path: ctx.path,
            preventYield,
            aborted: ctx.request.signal.aborted,
          });
        }),
      () => Effect.succeed(null),
      async () => new Response("health"),
    );
    for (const offset of [0, 8]) {
      await Promise.all(
        Array.from({ length: 8 }, async (_, index) => {
          const id = String(offset + index);
          const path = index % 2 ? "/agent/native" : "/mcp/native";
          const caller = new AbortController();
          const ctx = context(path, {
            method: "POST",
            headers: { "x-request-id": id },
            body: `body-${id}`,
            signal: caller.signal,
          });
          let deferred = 0;
          ctx.defer = () => {
            deferred++;
          };
          const response = await runEdge(route(ctx).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 16)), {
            signal: caller.signal,
          });
          expect(await response.json()).toEqual({ body: `body-${id}`, id, path, preventYield: false, aborted: false });
          expect(deferred).toBe(1);
          caller.abort();
        }),
      );
    }
    expect(await (await runEdge(route(context("/health")))).text()).toBe("health");
    const concurrentRoutes = vi.mocked(HttpRouter.route).mock.calls.length - routesBefore;
    const sequentialBefore = vi.mocked(HttpRouter.route).mock.calls.length;
    const sequential = createRouteDispatcher(
      () => Effect.succeed(null),
      () => Effect.succeed(null),
      async () => new Response("health"),
    );
    await runEdge(sequential(context("/health")));
    expect(concurrentRoutes).toBeGreaterThan(0);
    expect(concurrentRoutes).toBe(vi.mocked(HttpRouter.route).mock.calls.length - sequentialBefore);
  });

  it("INV-7: waits for an operator route its caller abandoned to settle before the request ends", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let finished = false;
    const handle = async () => {
      entered();
      await held;
      finished = true;
      return new Response("operator");
    };
    const route = createRouteDispatcher(
      () => Effect.succeed(null),
      () => Effect.succeed(null),
      async () => new Response("health"),
    );
    const caller = new AbortController();
    const ctx = context("/connect/crm", { signal: caller.signal });
    ctx.opts = { config: { ui: { handle } } } as unknown as RouteContext["opts"];
    let settled = false;
    const done = runEdge(route(ctx), { signal: caller.signal }).then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await started;
    caller.abort(new Error("caller left"));
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    release();
    await done;
    expect(finished).toBe(true);
  });

  it("INV-4 INV-10: keeps raw prefixes, malformed suffixes, extension methods and public CIMD in their owning routes", async () => {
    const trace: string[] = [];
    const ui = operatorUi();
    const storage = memoryStorage();
    const storageCalls = (["get", "set", "delete", "list", "compareAndSet"] as const).map((method) =>
      vi.spyOn(storage, method),
    );
    const outbound = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No outbound I/O expected"));
    const app = createTestConnecta({
      storage,
      connectors: [
        remoteMcp("oauth", {
          url: "https://remote.example/mcp",
          versionNegotiation: "legacy",
          auth: { type: "oauth", scope: "read" },
        }),
      ],
      logger: "silent",
      publicUrl: BASE,
      maintainers: [{ namespace: "fixture", id: "alice" }],
      auth: {
        kind: "router",
        authorize: (request) => {
          expect(request.bodyUsed).toBe(false);
          trace.push("auth");
          return { ok: false, response: new Response(null, { status: 401 }) };
        },
        handleMetadata: async (request) => {
          trace.push("metadata");
          return new URL(request.url).pathname === "/.well-known/example" ? new Response("metadata") : null;
        },
      },
      ui: {
        ...ui,
        handle: async () => {
          trace.push("ui");
          return null;
        },
      },
    });
    try {
      const cases: Array<[string, string, number, string[]]> = [
        ["/health", "PROPFIND", 200, ["ui"]],
        ["/health", "BREW", 200, ["ui"]],
        ["/oauth/client-metadata/oauth", "BREW", 405, []],
        ["/health/", "GET", 404, ["ui"]],
        ["/health;tail", "GET", 404, ["ui"]],
        ["/%68ealth", "GET", 404, ["ui"]],
        ["/HEALTH", "GET", 404, ["ui"]],
        ["/mcp/%", "POST", 404, ["ui"]],
        ["/mcp/%FF", "PROPFIND", 404, ["ui"]],
        ["/mcp/a;b", "POST", 404, ["ui"]],
        ["/mcp/" + "x".repeat(200), "POST", 404, ["ui"]],
        ["/connect/%", "POST", 405, ["ui"]],
        ["/connect/%FF", "GET", 403, ["ui"]],
        ["/oauth/callback/%", "PROPFIND", 405, ["ui"]],
        ["/.well-known/example", "GET", 200, ["ui", "metadata"]],
        ["/%2ewell-known/example", "GET", 404, ["ui"]],
        ["/agent/native", "POST", 401, []],
        ["/%61gent/native", "GET", 404, []],
        ["//agent/native", "GET", 404, []],
        ["/missing%FF", "OPTIONS", 204, ["ui", "metadata"]],
        ["/oauth/client-metadata/oauth", "GET", 200, []],
        ["/oauth/client-metadata/oauth", "HEAD", 405, []],
        ["/oauth/client-metadata/oauth", "PROPFIND", 405, []],
        ["/oauth/client-metadata/oauth", "POST", 405, []],
        ["/oauth/client-metadata/oauth", "OPTIONS", 405, []],
        ["/oauth/client-metadata/%6fauth", "GET", 404, []],
        ["/oauth/client-metadata/oauth/", "GET", 404, []],
        ["/oauth/client-metadata/oauth;tail", "GET", 404, []],
        ["/oauth/%63lient-metadata/oauth", "GET", 404, ["ui"]],
        ["//oauth/client-metadata/oauth", "GET", 404, ["ui"]],
        ["/oauth//client-metadata/oauth", "GET", 404, ["ui"]],
      ];
      const admission = async () => {
        const response = await app.fetch(new Request(BASE + "/health"));
        const health = (await response.json()) as {
          admission: { requests: { active: number; queued: number; totals: { admitted: number } } };
        };
        const { active, queued, totals } = health.admission.requests;
        return { active, queued, admitted: totals.admitted };
      };
      for (const [path, method, status, expectedTrace] of cases) {
        const unadmitted = path.startsWith("/oauth/client-metadata/") || path.startsWith("/mcp/");
        const before = unadmitted ? await admission() : undefined;
        trace.length = 0;
        storageCalls.forEach((spy) => spy.mockClear());
        const request = new Request(BASE + path, { method, ...(method === "POST" ? { body: "unread" } : {}) });
        const response = await app.fetch(request);
        expect(response.status, `${method} ${path}`).toBe(status);
        expect(trace, `${method} ${path}`).toEqual(expectedTrace);
        if (unadmitted) {
          expect(request.bodyUsed).toBe(false);
          expect(await admission()).toEqual(before);
          for (const spy of storageCalls) expect(spy).not.toHaveBeenCalled();
          expect(outbound).not.toHaveBeenCalled();
        }
        if (path === "/oauth/client-metadata/oauth") {
          if (method === "GET") {
            expect(response.headers.get("cache-control")).toBe("public, max-age=300");
            expect(await response.json()).toEqual({
              client_id: `${BASE}${path}`,
              client_name: "connecta",
              application_type: "web",
              redirect_uris: [`${BASE}/oauth/callback/oauth`],
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              token_endpoint_auth_method: "none",
              scope: "read",
            });
          } else {
            expect(response.headers.get("allow")).toBe("GET");
            expect(await response.text()).toBe("");
          }
        } else await response.body?.cancel();
      }
    } finally {
      outbound.mockRestore();
      storageCalls.forEach((spy) => spy.mockRestore());
      await app.close();
    }
  });

  it.each(["cancel", "abort"] as const)(
    "INV-7: releases a response permit on %s while the response stream's own cancel never settles",
    async (mode) => {
      let cancels = 0;
      const app = createTestConnecta({
        connectors: [],
        logger: "silent",
        maintainers: [{ namespace: "fixture", id: "alice" }],
        admission: { requests: { concurrency: 1, maxQueueSize: 0 } },
        auth: {
          kind: "stream",
          authorize: () => ({
            ok: false,
            response: new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode("slow"));
                },
                cancel() {
                  cancels++;
                  return new Promise<void>(() => {});
                },
              }),
              { status: 401 },
            ),
          }),
        },
      });
      const active = async () =>
        (
          (await (await app.fetch(new Request(BASE + "/health"))).json()) as {
            admission: { requests: { active: number } };
          }
        ).admission.requests.active;
      const caller = new AbortController();
      try {
        const response = await app.fetch(new Request(BASE + "/mcp", { signal: caller.signal }));
        expect(await active()).toBe(1);
        if (mode === "cancel") void response.body?.cancel("cancelled");
        else caller.abort(new Error("caller left"));
        for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
        expect(cancels).toBe(1);
        expect(await active()).toBe(0);
      } finally {
        await app.close();
      }
    },
  );

  it("INV-7: releases a permit handed to a queued request in the same turn its caller leaves", async () => {
    const app = createTestConnecta({
      connectors: [],
      logger: "silent",
      maintainers: [{ namespace: "fixture", id: "alice" }],
      admission: { requests: { concurrency: 1, maxQueueSize: 1 } },
      auth: {
        kind: "stream",
        authorize: () => ({
          ok: false,
          response: new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("slow"));
              },
            }),
            { status: 401 },
          ),
        }),
      },
    });
    const admission = async () =>
      (
        (await (await app.fetch(new Request(BASE + "/health"))).json()) as {
          admission: { requests: { active: number; queued: number } };
        }
      ).admission.requests;
    try {
      const held = await app.fetch(new Request(BASE + "/mcp"));
      const caller = new AbortController();
      const queued = app.fetch(new Request(BASE + "/mcp", { signal: caller.signal })).catch(() => undefined);
      for (let turn = 0; turn < 5 && (await admission()).queued === 0; turn++)
        await new Promise((resolve) => setTimeout(resolve, 0));
      expect(await admission()).toMatchObject({ active: 1, queued: 1 });
      void held.body?.cancel();
      caller.abort(new Error("caller left"));
      await queued;
      for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
      expect(await admission()).toMatchObject({ active: 0, queued: 0 });
    } finally {
      await app.close();
    }
  });

  it.each(["end", "failure", "cancel", "abort", "abandon"] as const)(
    "INV-7: keeps a response permit until %s and releases it exactly once",
    async (mode) => {
      let source!: ReadableStreamDefaultController<Uint8Array>;
      let cancels = 0;
      let localSignal: AbortSignal | undefined;
      const app = createTestConnecta({
        connectors: [],
        logger: "silent",
        maintainers: [{ namespace: "fixture", id: "alice" }],
        admission: { requests: { concurrency: 1, maxQueueSize: 0, maxDurationMs: mode === "abandon" ? 50 : 2000 } },
        auth: {
          kind: "stream",
          authorize: (request) => {
            localSignal = request.signal;
            return {
              ok: false,
              response: new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    source = controller;
                    controller.enqueue(new TextEncoder().encode("slow"));
                  },
                  cancel() {
                    cancels++;
                  },
                }),
                { status: 401 },
              ),
            };
          },
        },
      });
      const active = async () =>
        (
          (await (await app.fetch(new Request(BASE + "/health"))).json()) as {
            admission: { requests: { active: number } };
          }
        ).admission.requests.active;
      const caller = new AbortController();
      try {
        const response = await app.fetch(new Request(BASE + "/mcp", { signal: caller.signal }));
        expect(await active()).toBe(1);
        if (mode === "end") {
          source.close();
          expect(await response.text()).toBe("slow");
        }
        if (mode === "failure") {
          const error = new Error("stream failed");
          source.error(error);
          await expect(response.text()).rejects.toBe(error);
        }
        if (mode === "cancel") await response.body?.cancel("cancelled");
        if (mode === "abort") caller.abort(new Error("caller left"));
        if (mode === "abandon") await new Promise((resolve) => setTimeout(resolve, 100));
        await Promise.resolve();
        expect(await active()).toBe(0);
        expect(localSignal?.aborted).toBe(true);
        const expectedCancels = ["cancel", "abort", "abandon"].includes(mode) ? 1 : 0;
        expect(cancels).toBe(expectedCancels);
        await response.body?.cancel().catch(() => {});
        expect(cancels).toBe(expectedCancels);
      } finally {
        await app.close();
      }
    },
  );
});
