import { api } from "../src/connectors/api.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { gmail } from "../src/providers/gmail/index.js";
import { describe, expect, it, vi } from "vitest";
import { MAX_CATALOG_TOOLS, MAX_SERIALIZED_CATALOG_BYTES } from "../src/catalog-limits.js";
import { Registry } from "../src/registry.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { Connector, KVStorage, ToolDef } from "../src/types.js";
import { connectorWith } from "./fixtures/connectors.js";
import { calcConnector, makeRegistry, silentLogger } from "./helpers.js";

const BASE = "https://connecta.test";

describe("Registry construction", () => {
  it("rejects invalid connector ids", () => {
    const bad: Connector = { ...calcConnector, id: "Bad.Id" };
    expect(() => makeRegistry([bad])).toThrow(/Invalid connector id/);
  });

  it("rejects duplicate connector ids", () => {
    expect(() => makeRegistry([calcConnector, { ...calcConnector }])).toThrow(/Duplicate connector id/);
  });

  it("INV-11: rejects a malformed account on every factory and a label repeated within its product (#1545)", () => {
    const valid = { product: "Mail", label: "Work", address: "alice@example.com" };
    const malformed: Array<[unknown, RegExp]> = [
      ["Work", /account.* be an object/],
      [{ product: "Mail" }, /account\.label/],
      [{ label: "Work" }, /account\.product/],
      [{ ...valid, label: "" }, /account\.label.*non-empty single line/],
      [{ ...valid, label: " Work" }, /account\.label/],
      [{ ...valid, label: "Work\u2028two" }, /account\.label/],
      [{ ...valid, product: "Mail\nWork" }, /account\.product/],
      [{ ...valid, label: "Wo\u202erk" }, /account\.label.*format characters/],
      [{ ...valid, product: "Ma\u200bil" }, /account\.product/],
      [{ ...valid, address: "alice\u2066@example.com" }, /account\.address/],
      [{ ...valid, product: "x".repeat(65) }, /account\.product.*at most 64/],
      [{ ...valid, address: "x".repeat(321) }, /account\.address.*at most 320/],
      [{ ...valid, address: 7 }, /account\.address/],
      [{ ...valid, defaultAccount: true }, /Unknown option.*account\.defaultAccount/],
    ];
    const google = { purpose: "Mail", oauth: { clientId: "id", clientSecret: "secret" }, authScope: "shared" } as const;
    const factories: Array<(id: string, account: never) => Connector> = [
      (id, account) => ({ ...calcConnector, id, account }),
      (id, account) => api(id, { account, tools: [] }),
      (id, account) => remoteMcp(id, { url: "https://mcp.example", account }),
      (id, account) => gmail(id, { ...google, account }),
    ];
    for (const build of factories) {
      const registry = (...accounts: unknown[]) =>
        makeRegistry(accounts.map((account, index) => build(`mail_${index}`, account as never)));
      for (const [account, message] of malformed)
        expect(() => registry(account), JSON.stringify(account)).toThrow(message);
      expect(() => registry({ ...valid, label: "Café" }, { ...valid, label: "CAFE\u0301" })).toThrow(/is already/);
      expect(registry(valid).getConnector("mail_0")!.account).toEqual(valid);
      expect(() => registry(valid, { ...valid, label: "work" })).toThrow(
        'Connector("mail_1").account.label "work" is already the Mail account of connector "mail_0".',
      );
      expect(() => registry(valid, { ...valid, label: "Home" }, { ...valid, product: "Files" })).not.toThrow();
    }
  });

  it.each([
    ["a number property", { amount: { type: "number", "x-mcp-header": "Amount" } }],
    ["an invalid header name", { id: { type: "string", "x-mcp-header": "Bad Name" } }],
    [
      "a repeated header name",
      { a: { type: "string", "x-mcp-header": "Id" }, b: { type: "integer", "x-mcp-header": "id" } },
    ],
  ])("INV-11: rejects a static tool with an x-mcp-header the SDK would drop: %s", (_label, properties) => {
    const tool = (inputSchema: Record<string, unknown>) =>
      api("crm", {
        tools: [
          { name: "read", description: "Read", annotations: { readOnlyHint: true }, inputSchema, handler: () => ({}) },
        ],
      });
    expect(() => makeRegistry([tool({ type: "object", properties })])).toThrow(
      'Connector "crm" tool "read" has an invalid x-mcp-header declaration',
    );
    expect(() =>
      makeRegistry([tool({ type: "object", properties: { amount: { type: "integer", "x-mcp-header": "Amount" } } })]),
    ).not.toThrow();
  });
});

it("serves no tool whose name holds a control character", async () => {
  const registry = makeRegistry([
    connectorWith({
      id: "svc",
      kind: "mcp",
      tools: [{ name: "read" }, { name: "bad\u0007name" }, { name: "next\u0085line" }, { name: "tab\tname" }],
      call: async () => null,
    }),
  ]);
  expect((await registry.getTools("svc", BASE)).map(({ name }) => name)).toEqual(["read"]);
});

it("lists and peeks a catalog only while its x-mcp-header declarations are valid", async () => {
  const declaring = (id: string, type: string) => {
    const tools: ToolDef[] = [
      { name: "read", inputSchema: { type: "object", properties: { region: { type, "x-mcp-header": "Region" } } } },
    ];
    return connectorWith({
      id,
      kind: "mcp",
      tools,
      peekCatalog: async () => ({ tools, fetchedAt: Date.now(), expiresAt: Date.now() + 60_000 }),
      call: async () => null,
    });
  };
  const registry = makeRegistry([declaring("valid", "string"), declaring("invalid", "object")]);
  expect((await registry.getTools("valid", BASE)).map(({ name }) => name)).toEqual(["read"]);
  expect((await registry.peekCatalog("valid", BASE))?.tools()?.map(({ name }) => name)).toEqual(["read"]);
  await expect(registry.getTools("invalid", BASE)).rejects.toMatchObject({ code: "connector_call_failed" });
  const peeked = await registry.peekCatalog("invalid", BASE);
  expect(peeked?.expiresAt).toBeGreaterThan(Date.now());
  expect(peeked?.tools()).toBeUndefined();
});

describe("personal OAuth handoffs", () => {
  it("consumes only the expected principal once", async () => {
    const storage = memoryStorage();
    const registry = new Registry([calcConnector], { storage, logger: silentLogger });
    await registry.storeOAuthHandoff("calc", "state", "alice");
    expect(await registry.consumeOAuthHandoff("calc", null, "alice")).toBe(false);
    expect(await registry.consumeOAuthHandoff("calc", "state", "bob")).toBe(false);
    expect((await registry.oauthCallbackView("calc", "state"))?.principalKey).toBe("alice");
    expect(await registry.consumeOAuthHandoff("calc", "state", "alice")).toBe(true);
    expect(await registry.consumeOAuthHandoff("calc", "state", "alice")).toBe(false);
    expect(await registry.oauthCallbackView("calc", "state")).toBeNull();
  });

  it("refuses concurrent reuse of one state by different owners", async () => {
    const backing = memoryStorage();
    let reads = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    const storage: KVStorage = {
      ...backing,
      async get(key) {
        const value = await backing.get(key);
        if (key.startsWith("oauth-handoff:") && reads < 2) {
          if (++reads === 2) release();
          await bothRead;
        }
        return value;
      },
    };
    const registry = new Registry([{ ...calcConnector, authScope: "personal" }], {
      storage,
      logger: silentLogger,
    });
    const results = await Promise.allSettled([
      registry.storeOAuthHandoff("calc", "reused-state", "alice"),
      registry.storeOAuthHandoff("calc", "reused-state", "bob"),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const failure = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(failure.reason.message).toContain("reused one OAuth state across principals");
    const winner = results[0]?.status === "fulfilled" ? "alice" : "bob";
    expect((await registry.oauthCallbackView("calc", "reused-state"))?.principalKey).toBe(winner);
    await registry.storeOAuthHandoff("calc", "reused-state", winner);
    expect((await registry.oauthCallbackView("calc", "reused-state"))?.principalKey).toBe(winner);
  });
});

describe("request-local catalogs", () => {
  it("removes a failed request-local load so the same request can retry", async () => {
    let catalogLoads = 0;
    const connector: Connector = connectorWith({
      id: "retry_load",
      kind: "mcp",
      tools: async () => {
        catalogLoads++;
        if (catalogLoads === 1) throw new Error("temporary failure");
        return [{ name: "read" }];
      },
      call: async () => null,
    });
    const registry = new Registry([connector], {
      storage: memoryStorage(),
      logger: silentLogger,
    });
    const scope = {};
    await expect(registry.getTools("retry_load", BASE, scope)).rejects.toThrow("temporary failure");
    await expect(registry.getTools("retry_load", BASE, scope)).resolves.toMatchObject([{ name: "read" }]);
    expect(catalogLoads).toBe(2);
  });
  it("refuses complete catalogs over the tool or serialized-byte ceiling", async () => {
    const tooMany: Connector = connectorWith({
      id: "too_many",
      kind: "mcp",
      tools: Array(MAX_CATALOG_TOOLS + 1).fill({ name: "same" }) as ToolDef[],
      call: async () => null,
    });
    const tooLarge: Connector = connectorWith({
      id: "too_large",
      kind: "mcp",
      tools: [{ name: "x".repeat(MAX_SERIALIZED_CATALOG_BYTES) }],
      call: async () => null,
    });
    const registry = new Registry([tooMany, tooLarge], {
      storage: memoryStorage(),
      logger: silentLogger,
    });

    await expect(registry.getTools("too_many", BASE)).rejects.toThrow("complete-catalog ceiling");
    await expect(registry.getTools("too_large", BASE)).rejects.toThrow("complete-catalog ceiling");
  });
});

describe("personal registry eviction", () => {
  it("keeps a personal registry with catalog work in flight, so its refresh cannot outlive an invalidation", async () => {
    const storage = memoryStorage();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const connector: Connector = connectorWith({
      id: "mine",
      kind: "mcp",
      authScope: "personal",
      tools: async () => {
        calls++;
        if (calls === 1) {
          await gate;
          return [{ name: "before_reauthorization" }];
        }
        return [{ name: "after_reauthorization" }];
      },
      call: async () => null,
    });
    const root = new Registry([connector], { storage, logger: silentLogger });
    const refreshing = root.scoped({ connectorIds: "all", principalKey: "0" }).getTools("mine", BASE);
    await vi.waitFor(() => expect(calls).toBe(1));

    for (let i = 1; i <= 1_024; i++) {
      root.scoped({ connectorIds: "all", principalKey: String(i) });
    }
    await root.scoped({ connectorIds: "all", principalKey: "0" }).invalidateStored("mine");
    release();

    await expect(refreshing).resolves.toMatchObject([{ name: "before_reauthorization" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await storage.get("principal:0:catalog:mine")).toBeNull();
    await expect(root.scoped({ connectorIds: "all", principalKey: "0" }).getTools("mine", BASE)).resolves.toMatchObject(
      [{ name: "after_reauthorization" }],
    );
  });
});

it("warns without leaking guide text or rejecting weak summaries", () => {
  const warn = vi.fn();
  for (const summary of ["", "This key reaches the CRM project only.", "REST access token is already configured."]) {
    makeRegistry([{ ...calcConnector, usageGuide: { content: "# Guide", summary } }], {
      logger: { ...silentLogger, warn },
    });
  }
  expect(warn).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(warn.mock.calls)).not.toContain("REST access token");
  warn.mockClear();
  for (const connector of [
    { ...calcConnector, usageGuide: "# CRM Guide" },
    { ...calcConnector, usageGuide: "# Documentation" },
    { ...calcConnector, usageGuide: "# Customer relationship management workspace guide" },
    { ...calcConnector, readOnly: true, usageGuide: "# Guide" },
    { ...calcConnector, readOnly: true, usageGuide: { content: "# Guide", summary: "Token is configured." } },
  ]) {
    makeRegistry([connector], { logger: { ...silentLogger, warn } });
  }
  expect(warn).toHaveBeenCalledTimes(5);
  warn.mockClear();
  for (const summary of [
    "Load when querying CRM contacts.",
    "Customer messaging campaigns, segments and delivery metrics.",
    "Söhne-Kampagnen und Segmente im CRM.",
  ]) {
    makeRegistry([{ ...calcConnector, usageGuide: { content: "# Guide", summary } }], {
      logger: { ...silentLogger, warn },
    });
  }
  makeRegistry([{ ...calcConnector, readOnly: true, usageGuide: "# CRM\n\nContacts, deals and pipelines." }], {
    logger: { ...silentLogger, warn },
  });
  expect(warn).not.toHaveBeenCalled();

  const root = makeRegistry(
    [{ ...calcConnector, authScope: "personal", usageGuide: { content: "# Guide", summary: "Token is configured." } }],
    { logger: { ...silentLogger, warn } },
  );
  expect(warn).toHaveBeenCalledTimes(1);
  for (const principalKey of ["alice", "bob"]) root.scoped({ connectorIds: "all", principalKey });
  expect(warn).toHaveBeenCalledTimes(1);
});
