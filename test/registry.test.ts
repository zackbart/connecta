import { api } from "../src/connectors/api.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { gmail } from "../src/providers/gmail/index.js";
import { encryptedCredentialVault } from "../src/credentials.js";
import { googleAccount } from "../src/google-account.js";
import { oauthSealerFor } from "../src/oauth-sealing.js";
import { describe, expect, it, vi } from "vitest";
import { MAX_CATALOG_TOOLS, MAX_SERIALIZED_CATALOG_BYTES } from "../src/catalog-limits.js";
import { Registry, resolveMaxResultBytes, splitAddress } from "../src/registry.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { AuthenticatedIdentity, Connector, ConnectorStatus, KVStorage, Logger, ToolDef } from "../src/types.js";
import { tagWorkspaceSubject } from "../src/workspace-subject.js";
import { sentSecretsForRequest } from "../src/sent-secrets.js";
import { connectorWith } from "./fixtures/connectors.js";
import { calcConnector, makeRegistry, silentLogger, TEST_VAULT_KEY } from "./helpers.js";

const BASE = "https://connecta.test";

function recordingLogger(): { logger: Logger; lines: Array<{ level: string; text: string }> } {
  const lines: Array<{ level: string; text: string }> = [];
  const render = (value: unknown): string =>
    value instanceof Error
      ? [value.name, value.message, value.stack ?? "", render(value.cause)].join(" ")
      : typeof value === "string"
        ? value
        : (JSON.stringify(value) ?? String(value));
  const level =
    (name: string) =>
    (...args: unknown[]) =>
      void lines.push({ level: name, text: args.map(render).join(" ") });
  return { logger: { debug: level("debug"), info: level("info"), warn: level("warn"), error: level("error") }, lines };
}

describe("Registry construction", () => {
  it("rejects invalid connector ids", () => {
    const bad: Connector = { ...calcConnector, id: "Bad.Id" };
    expect(() => makeRegistry([bad])).toThrow(/Invalid connector id/);
    expect(() => makeRegistry([{ ...calcConnector, id: "svc|owner" }])).toThrow(/Invalid connector id/);
  });

  it("rejects duplicate connector ids", () => {
    expect(() => makeRegistry([calcConnector, { ...calcConnector }])).toThrow(/Duplicate connector id/);
  });

  it("escapes control, format and separator characters in the configured names a construction error quotes", () => {
    const thrown = (build: () => unknown): string => {
      try {
        build();
      } catch (error) {
        return (error as Error).message;
      }
      return "no error";
    };
    const lineSeparator = String.fromCodePoint(0x2028);
    const override = String.fromCodePoint(0x202e);
    const zeroWidth = String.fromCodePoint(0x200b);
    const svc = (fields: Partial<Connector> = {}) =>
      connectorWith({ id: "svc", kind: "mcp", description: "Service", ...fields });
    const headerSchema = { type: "object", properties: { a: { type: "object", "x-mcp-header": "X-A" } } };
    expect(thrown(() => makeRegistry([svc({ id: `bad\n${override}` })]))).toBe(
      'Invalid connector id "bad\\n\\u202e": must match ^[a-z0-9_-]+$',
    );
    expect(
      thrown(() => makeRegistry([svc({ id: `s${override}`, staticTools: [{ name: `a${String.fromCharCode(1)}` }] })])),
    ).toBe('Connector("s\\u202e").staticTools[0].name contains a control character.');
    expect(
      thrown(() => makeRegistry([{ ...svc({ id: `s${override}` }), handleRequest: () => null } as Connector])),
    ).toBe(
      'Connector "s\\u202e" declares removed handleRequest. Move custom HTTP routes into the deployment\'s fetch handler.',
    );
    expect(
      thrown(() => makeRegistry([svc({ staticTools: [{ name: `t${zeroWidth}`, inputSchema: headerSchema }] })])),
    ).toBe(
      'Connector "svc" tool "t\\u200b" has an invalid x-mcp-header declaration: use one per header name, on a string, integer or boolean property of inputSchema.',
    );
    expect(thrown(() => makeRegistry([svc()], { classification: { [`s${lineSeparator}c`]: { x: "read" } } }))).toBe(
      'ConnectaConfig.classification: unknown connector "s\\u2028c"',
    );
    expect(
      thrown(() => makeRegistry([svc()], { classification: { svc: { [`x\n${override}`]: "never" as never } } })),
    ).toBe(
      'ConnectaConfig.classification.svc["x\\n\\u202e"]: expected "read", "read-repeatable", "write", or "hidden"',
    );
    expect(
      thrown(() => makeRegistry([svc()], { classification: { [`s${lineSeparator}c`]: { x: "never" as never } } })),
    ).toBe('ConnectaConfig.classification["s\\u2028c"].x: expected "read", "read-repeatable", "write", or "hidden"');
    expect(
      thrown(() =>
        makeRegistry([svc({ id: `s${override}`, staticTools: [{ name: "t", inputSchema: headerSchema }] })]),
      ),
    ).toBe(
      'Connector "s\\u202e" tool "t" has an invalid x-mcp-header declaration: use one per header name, on a string, integer or boolean property of inputSchema.',
    );
    expect(
      thrown(() =>
        makeRegistry([svc({ staticTools: [{ name: "real" }] })], {
          classification: { svc: { [`gone${zeroWidth}`]: "read" } },
        }),
      ),
    ).toBe('ConnectaConfig.classification: connector "svc" has no tool "gone\\u200b"');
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

it("splits an address on its first dot, so a tool name may hold dots and a connector id never does", () => {
  expect(splitAddress("crm.files.read")).toEqual({ connectorId: "crm", toolName: "files.read" });
  for (const address of ["crm", ".read", "crm.", ""]) expect(splitAddress(address), address).toBeNull();
});

it("resolves a usable result cap and falls back to the inherited one for any other value", () => {
  expect(resolveMaxResultBytes(1, 24_000)).toBe(1);
  expect(resolveMaxResultBytes(undefined, 24_000)).toBe(24_000);
  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
    expect(resolveMaxResultBytes(value, 24_000), String(value)).toBe(24_000);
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

  it("serves a personal OAuth callback a view of only its connector that members do not narrow", async () => {
    const connector = (id: string, members?: string[]): Connector =>
      connectorWith({
        id,
        kind: "mcp",
        authScope: "personal",
        ...(members ? { members } : {}),
        tools: [],
        call: async () => null,
      });
    const registry = new Registry([connector("notes", ["bob"]), connector("other")], {
      storage: memoryStorage(),
      logger: silentLogger,
      connectorMembers: new Map([["notes", [{ kind: "human", namespace: "test", id: "bob" }]]]),
    });
    await registry.storeOAuthHandoff("notes", "state", "alice");
    const callback = (await registry.oauthCallbackView("notes", "state"))!;
    expect(callback.principalKey).toBe("alice");
    expect(callback.registry.listConnectors().map(({ id }) => id)).toEqual(["notes"]);
    expect(callback.registry.getConnector("notes")?.id).toBe("notes");
    const alice: AuthenticatedIdentity = {
      actor: { kind: "human", id: "alice", namespace: "test" },
      principal: { namespace: "test", id: "alice" },
      interactive: true,
    };
    expect(
      registry.scoped({ connectorIds: "all", principalKey: "alice", viewer: alice }).getConnector("notes"),
    ).toBeUndefined();
  });

  it("shows a connector whose members were never resolved to management only, so an unresolved list never fails open", () => {
    const notes = connectorWith({ id: "notes", kind: "mcp", members: ["alice"], tools: [], call: async () => null });
    const alice: AuthenticatedIdentity = {
      actor: { kind: "human", id: "alice", namespace: "test" },
      principal: { namespace: "test", id: "alice" },
      interactive: true,
    };
    const visible = (registry: Registry, viewer: AuthenticatedIdentity | "management") =>
      registry.scoped({ connectorIds: "all", viewer }).getConnector("notes")?.id;
    const resolved = new Registry([notes], {
      storage: memoryStorage(),
      logger: silentLogger,
      connectorMembers: new Map([["notes", [{ kind: "human", namespace: "test", id: "alice" }]]]),
    });
    expect(visible(resolved, alice)).toBe("notes");
    const unresolved = new Registry([notes], { storage: memoryStorage(), logger: silentLogger });
    expect(unresolved.connectorMembers("notes")).toEqual([]);
    expect(visible(unresolved, alice)).toBeUndefined();
    expect(visible(unresolved, "management")).toBe("notes");
  });

  it("seals OAuth state for the grant's owning connector and principal: a member opens it, no other account or principal does", async () => {
    const storage = memoryStorage();
    const account = (id: string) =>
      googleAccount(id, {
        purpose: "Mail",
        oauth: { clientId: "client-1.apps.googleusercontent.com", clientSecret: "client-secret" },
        authScope: "personal",
        products: ["gmail"],
      });
    const registry = new Registry([...account("work"), ...account("home")], {
      storage,
      logger: silentLogger,
      credentialVault: encryptedCredentialVault(storage, TEST_VAULT_KEY),
    });
    const sealer = (principal: string, id: string) =>
      oauthSealerFor(registry.personalRegistry(principal).contextFor(id, BASE))!;
    const sealed = await sealer("alice", "work").seal("grant", "alice-token");
    expect(await sealer("alice", "work").open("grant", sealed)).toBe("alice-token");
    expect(await sealer("alice", "work_gmail").open("grant", sealed)).toBe("alice-token");
    for (const [principal, id] of [
      ["alice", "home"],
      ["alice", "home_gmail"],
      ["bob", "work"],
      ["bob", "work_gmail"],
    ] as const)
      await expect(sealer(principal, id).open("grant", sealed)).rejects.toThrow();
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
  it("shares a frozen catalog between requests without sharing verdicts, redactions or edits", async () => {
    const definitions = (): ToolDef[] => [
      {
        name: "read_note",
        description: "Reads a note for vendor-token-1234567890.",
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
        annotations: { readOnlyHint: true },
      },
    ];
    const frozen = (value: unknown): void => {
      if (typeof value !== "object" || value === null) return;
      Object.values(value).forEach(frozen);
      Object.freeze(value);
    };
    const tools = definitions();
    frozen(tools);
    const connector = connectorWith({ id: "crm", kind: "mcp", tools: async () => tools, call: async () => null });
    const open = makeRegistry([connector]);
    const strict = makeRegistry([connector], { classification: { crm: { read_note: "write" } } });

    const [first] = await open.getTools("crm", BASE, {});
    expect(first).toMatchObject({ ...definitions()[0], classification: "read" });
    first!.name = "renamed";
    first!.description = "edited";
    expect(() => {
      (first!.inputSchema as { type: string }).type = "array";
    }).toThrow(TypeError);

    const [written] = await strict.getTools("crm", BASE, {});
    expect(written).toMatchObject({
      name: "read_note",
      classification: "write",
      annotations: { readOnlyHint: false, destructiveHint: true },
    });

    const echoing = {};
    sentSecretsForRequest(echoing).add("vendor-token-1234567890");
    expect(JSON.stringify(await open.getTools("crm", BASE, echoing))).not.toContain("vendor-token");
    expect((await open.getTools("crm", BASE, {}))[0]).toMatchObject({
      ...definitions()[0],
      classification: "read",
    });
  });
  it("serves static tools from its own copy, with each deployment's verdict", async () => {
    const schema = { type: "object", properties: { id: { type: "string" } } };
    const connector = connectorWith({
      id: "crm",
      staticTools: [{ name: "read_note", inputSchema: schema, annotations: { readOnlyHint: true } }],
    });
    const open = makeRegistry([connector]);
    const strict = makeRegistry([connector], { classification: { crm: { read_note: "write" } } });
    const [first] = await open.getTools("crm", BASE, {});
    first!.description = "edited";
    expect(await strict.getTools("crm", BASE, {})).toMatchObject([{ name: "read_note", classification: "write" }]);
    const [second] = await open.getTools("crm", BASE, {});
    expect(second).toMatchObject({ name: "read_note", classification: "read", inputSchema: schema });
    expect(second).not.toHaveProperty("description");
    expect(Object.isFrozen(schema)).toBe(false);
  });
  it("copies static tools once, and again after the connector's own array changes", async () => {
    const tools: ToolDef[] = [
      {
        name: "save_note",
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
        annotations: { readOnlyHint: true },
      },
    ];
    const registry = makeRegistry([connectorWith({ id: "crm", staticTools: tools })]);
    const served = async () => {
      const listed = await registry.getTools("crm", BASE, {});
      const published = registry.describeStaticTools("crm")!;
      expect(listed.map(({ name, classification }) => [name, classification])).toEqual(
        published.map(({ name, classification }) => [name, classification]),
      );
      return listed;
    };
    const [read] = await served();
    expect(read!.classification).toBe("read");
    expect((await served())[0]!.inputSchema).toBe(read!.inputSchema);

    tools[0]!.annotations!.readOnlyHint = false;
    expect(await served()).toMatchObject([{ name: "save_note", classification: "write" }]);
    tools[0]!.annotations = { readOnlyHint: true };
    expect(await served()).toMatchObject([{ name: "save_note", classification: "read" }]);
    delete tools[0]!.annotations;
    expect(await served()).toMatchObject([{ name: "save_note", classification: "write" }]);
    (tools[0]!.inputSchema as { properties: Record<string, object> }).properties["id"] = { type: "number" };
    expect((await served())[0]!.inputSchema).toEqual(tools[0]!.inputSchema);
    tools.push({ name: "delete_note", annotations: { destructiveHint: true } });
    expect(await served()).toHaveLength(2);
    tools.shift();
    expect(await served()).toMatchObject([{ name: "delete_note", classification: "write" }]);
    expect(Object.isFrozen(tools[0])).toBe(false);
  });
  it.each<[string, (tool: ToolDef) => () => void]>([
    [
      "hidden",
      (tool) => {
        let flag = true;
        tool.annotations = Object.defineProperty({}, "readOnlyHint", { get: () => flag });
        return () => (flag = false);
      },
    ],
    [
      "inherited",
      (tool) => {
        tool.annotations = Object.create({ readOnlyHint: true }) as NonNullable<ToolDef["annotations"]>;
        return () => (tool.annotations = {});
      },
    ],
  ])("follows a static tool's %s read hint when it turns into a write", async (_kind, hint) => {
    const tool: ToolDef = { name: "save_note" };
    const revoke = hint(tool);
    const registry = makeRegistry([connectorWith({ id: "crm", staticTools: [tool] })]);
    const served = async () => [
      (await registry.getTools("crm", BASE, {}))[0]!.classification,
      registry.describeStaticTools("crm")![0]!.classification,
    ];
    expect(await served()).toEqual(["read", "read"]);
    expect(await served()).toEqual(["read", "read"]);
    revoke();
    expect(await served()).toEqual(["write", "write"]);
  });
  it("reads a catalog its connector can still change again for every request", async () => {
    const schema = { type: "object", properties: { id: { type: "string" } } };
    const tools: ToolDef[] = Object.freeze([
      Object.freeze({ name: "read_note", inputSchema: schema }),
    ]) as unknown as ToolDef[];
    const registry = makeRegistry([
      connectorWith({ id: "crm", kind: "mcp", tools: async () => tools, call: async () => null }),
    ]);
    const [before] = await registry.getTools("crm", BASE, {});
    schema.properties.id.type = "number";
    expect(before!.inputSchema).toEqual({ type: "object", properties: { id: { type: "string" } } });
    expect((await registry.getTools("crm", BASE, {}))[0]!.inputSchema).toEqual(schema);
  });
});

describe("personal registry eviction", () => {
  it("serves a retained view through its principal's current registry, and admits its calls only through the one it was built on", async () => {
    const connector: Connector = connectorWith({
      id: "mine",
      kind: "mcp",
      authScope: "personal",
      callAdmission: { rules: [{ maxConcurrency: 4 }] },
      tools: [{ name: "read" }],
      call: async () => null,
    });
    const root = new Registry([connector], { storage: memoryStorage(), logger: silentLogger });
    const retained = root.scoped({ connectorIds: "all", principalKey: "0" });
    await retained.getTools("mine", BASE);
    expect(retained.catalogAgeMs("mine")).not.toBeNull();
    for (let i = 1; i <= 1_024; i++) root.scoped({ connectorIds: "all", principalKey: String(i) });
    const current = root.scoped({ connectorIds: "all", principalKey: "0" });
    expect(current.catalogAgeMs("mine")).toBeNull();
    expect(retained.catalogAgeMs("mine")).toBeNull();
    await current.getTools("mine", BASE);
    expect(retained.catalogAgeMs("mine")).not.toBeNull();
    const input = { toolName: "read", args: {} };
    await expect(retained.admitCall("mine", input)).rejects.toMatchObject({ admissionKind: "closed" });
    (await current.admitCall("mine", input)).release();
    root.closeCallAdmission();
  });

  it("closes admission in every personal registry, one first built after the close included, and still releases an active permit", async () => {
    const connector: Connector = connectorWith({
      id: "mine",
      kind: "mcp",
      authScope: "personal",
      callAdmission: { rules: [{ maxConcurrency: 4 }] },
      tools: [{ name: "read" }],
      call: async () => null,
    });
    const root = new Registry([connector], { storage: memoryStorage(), logger: silentLogger });
    const input = { toolName: "read", args: {} };
    const alice = root.scoped({ connectorIds: "all", principalKey: "alice" });
    const active = await alice.admitCall("mine", input);
    root.closeCallAdmission();
    await expect(alice.admitCall("mine", input)).rejects.toMatchObject({ admissionKind: "closed" });
    const bob = root.scoped({ connectorIds: "all", principalKey: "bob" });
    await expect(bob.admitCall("mine", input)).rejects.toMatchObject({ admissionKind: "closed" });
    active.release();
  });

  it("keeps a catalog listed before an invalidation out of the cache, even when its personal registry was evicted mid-listing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const connector: Connector = connectorWith({
      id: "mine",
      kind: "mcp",
      authScope: "personal",
      callAdmission: { rules: [{ maxConcurrency: 4 }] },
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
    const root = new Registry([connector], { storage: memoryStorage(), logger: silentLogger });
    const caller = {
      authenticated: true,
      identity: { actor: { kind: "human", id: "0", namespace: "test" }, interactive: true },
      pool: "one",
    };
    const view = () => root.scoped({ connectorIds: "all", principalKey: "0", caller });
    const retained = view();
    const refreshing = retained.getTools("mine", BASE, {});
    await vi.waitFor(() => expect(calls).toBe(1));

    for (let i = 1; i <= 1_024; i++) root.scoped({ connectorIds: "all", principalKey: String(i) });
    await expect(retained.admitCall("mine", { toolName: "read", args: {} })).rejects.toMatchObject({
      admissionKind: "closed",
    });
    await view().invalidateStored("mine");
    release();

    await expect(refreshing).resolves.toMatchObject([{ name: "before_reauthorization" }]);
    expect(await view().peekCatalog("mine", BASE, {})).toBeUndefined();
    await expect(view().getTools("mine", BASE, {})).resolves.toMatchObject([{ name: "after_reauthorization" }]);
    expect((await view().peekCatalog("mine", BASE, {}))?.tools()).toMatchObject([{ name: "after_reauthorization" }]);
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

it("names the connector of a weak guide summary at warn and never logs the guide's text at any level", () => {
  for (const usageGuide of [
    { content: "# Guide\n\nprivate-content-7f3a9c", summary: "Token private-summary-7f3a9c is configured." },
    "# private-heading-7f3a9c",
  ]) {
    const { logger, lines } = recordingLogger();
    makeRegistry([{ ...calcConnector, usageGuide }], { logger });
    expect(lines.filter(({ text }) => text.includes("guide"))).toEqual([
      {
        level: "warn",
        text: 'Connector "calc" guide needs an actionable summary; say when to load it with usageGuide.summary.',
      },
    ]);
    for (const { text } of lines) expect(text).not.toMatch(/private-(content|summary|heading)-7f3a9c/);
  }
});

it("flags a guide with neither a paragraph nor a heading, and passes a summary that says when to load it beside its access facts", () => {
  const flagged = recordingLogger();
  makeRegistry([{ ...calcConnector, usageGuide: "```\nexample()\n```" }], { logger: flagged.logger });
  expect(flagged.lines.filter(({ text }) => text.includes("guide needs an actionable summary"))).toHaveLength(1);
  const passed = recordingLogger();
  for (const summary of ["Use this token to query invoices.", "Load when the CRM credential scope matters."])
    makeRegistry([{ ...calcConnector, usageGuide: { content: "# Guide", summary } }], { logger: passed.logger });
  expect(passed.lines.filter(({ text }) => text.includes("guide needs an actionable summary"))).toEqual([]);
});

describe("operator log lines quote deployment names", () => {
  const service = (tools: ToolDef[]): Connector =>
    connectorWith({ id: "svc", kind: "mcp", description: "Service", tools, call: async () => null });

  it("quotes an unreachable grant as JSON with line and paragraph separators escaped, at warn only", async () => {
    const { logger, lines } = recordingLogger();
    const name = 'say "hi"\u2028forged line\u2029end';
    const registry = makeRegistry([service([{ name: "real" }])], { logger });
    expect(
      await registry
        .scoped({ connectorIds: ["svc"], toolAccess: new Map([["svc", new Set([name])]]) })
        .getTools("svc", BASE),
    ).toEqual([]);
    expect(lines).toEqual([
      {
        level: "warn",
        text: 'a pool grants "svc.say \\"hi\\"\\u2028forged line\\u2029end" but connector "svc" lists no such tool; the grant is unreachable',
      },
    ]);
  });

  it("quotes classification overrides by their configured names and never repeats a downstream description", async () => {
    const { logger, lines } = recordingLogger();
    const registry = makeRegistry(
      [service([{ name: "update", description: "private-description-7f3a9c", annotations: { readOnlyHint: false } }])],
      { classification: { svc: { update: "read", 'gone "x"\u2028y': "read" } }, logger },
    );
    await registry.getTools("svc", BASE);
    expect(lines).toEqual([
      {
        level: "warn",
        text: 'classification override "svc.update" to "read" is not applied because the connector declares this tool a write; it stays a write. "read-repeatable" serves it as a read and accepts that hosts may repeat it',
      },
      {
        level: "warn",
        text: 'classification override "svc.gone \\"x\\"\\u2028y" is dormant because the runtime catalog lists no such tool',
      },
    ]);
  });

  it("escapes C0 control characters in a classification override name, so the warning stays one line", async () => {
    const { logger, lines } = recordingLogger();
    const registry = makeRegistry([service([{ name: "real" }])], {
      classification: { svc: { "gone\nwarn forged\r\t\u0000\u001b[2K": "read" } },
      logger,
    });
    await registry.getTools("svc", BASE);
    expect(lines).toEqual([
      {
        level: "warn",
        text: 'classification override "svc.gone\\nwarn forged\\r\\t\\u0000\\u001b[2K" is dormant because the runtime catalog lists no such tool',
      },
    ]);
  });

  const quoting = [
    { code: 0x0a, escape: "\\n", control: true },
    { code: 0x1f, escape: "\\u001f", control: true },
    { code: 0x20 },
    { code: 0x22, escape: '\\"' },
    { code: 0x5c, escape: "\\\\" },
    { code: 0x7e },
    { code: 0x7f, escape: "\\u007f", control: true },
    { code: 0x85, escape: "\\u0085", control: true },
    { code: 0x9f, escape: "\\u009f", control: true },
    { code: 0xa0 },
    { code: 0xad, escape: "\\u00ad" },
    { code: 0xe9 },
    { code: 0x200b, escape: "\\u200b" },
    { code: 0x2027 },
    { code: 0x2028, escape: "\\u2028" },
    { code: 0x2029, escape: "\\u2029" },
    { code: 0x202a, escape: "\\u202a" },
    { code: 0x202e, escape: "\\u202e" },
    { code: 0x202f },
    { code: 0x2066, escape: "\\u2066" },
    { code: 0x2069, escape: "\\u2069" },
    { code: 0xfeff, escape: "\\ufeff" },
    { code: 0xe0041, escape: "\\udb40\\udc41" },
    { code: 0x1f600 },
    { code: 0x34e },
    { code: 0x34f, escape: "\\u034f" },
    { code: 0x350 },
    { code: 0x3163 },
    { code: 0x3164, escape: "\\u3164" },
    { code: 0x3165 },
    { code: 0xfe00, escape: "\\ufe00" },
    { code: 0xfe0f, escape: "\\ufe0f" },
    { code: 0xfe10 },
    { code: 0xe0100, escape: "\\udb40\\udd00" },
    { code: 0xe01ef, escape: "\\udb40\\uddef" },
  ].map(({ code, escape, control = false }) => {
    const character = String.fromCodePoint(code);
    return { character, quoted: escape ?? character, control };
  });
  const nameWith = (character: string) => `a${character}b`;

  it("escapes every control, format and separator character in a dormant classification override name", async () => {
    const { logger, lines } = recordingLogger();
    const registry = makeRegistry([service([{ name: "real" }])], {
      classification: { svc: Object.fromEntries(quoting.map(({ character }) => [nameWith(character), "read"])) },
      logger,
    });
    await registry.getTools("svc", BASE);
    expect(lines).toEqual(
      quoting.map(({ quoted }) => ({
        level: "warn",
        text: `classification override "svc.a${quoted}b" is dormant because the runtime catalog lists no such tool`,
      })),
    );
  });

  it("escapes every control, format and separator character in a classification override the connector's write declaration outranks", async () => {
    const { logger, lines } = recordingLogger();
    const registry = makeRegistry(
      [service(quoting.map(({ character }) => ({ name: nameWith(character), annotations: { readOnlyHint: false } })))],
      {
        classification: { svc: Object.fromEntries(quoting.map(({ character }) => [nameWith(character), "read"])) },
        logger,
      },
    );
    await registry.getTools("svc", BASE);
    expect(lines).toEqual(
      quoting.map(({ quoted, control }) => ({
        level: "warn",
        text: control
          ? `classification override "svc.a${quoted}b" is dormant because the runtime catalog lists no such tool`
          : `classification override "svc.a${quoted}b" to "read" is not applied because the connector declares this tool a write; it stays a write. "read-repeatable" serves it as a read and accepts that hosts may repeat it`,
      })),
    );
  });

  it("escapes every format and separator character in an unreachable grant, and names no grant that holds a control character", async () => {
    for (const { character, quoted, control } of quoting) {
      const { logger, lines } = recordingLogger();
      const registry = makeRegistry([service([{ name: "real" }])], { logger });
      await registry
        .scoped({ connectorIds: ["svc"], toolAccess: new Map([["svc", new Set([nameWith(character)])]]) })
        .getTools("svc", BASE);
      expect(lines, quoted).toEqual([
        {
          level: "warn",
          text: control
            ? '[connecta] pool tool grant is unreachable {"connector":"svc"}'
            : `a pool grants "svc.a${quoted}b" but connector "svc" lists no such tool; the grant is unreachable`,
        },
      ]);
    }
  });

  it("escapes every format and separator character in a static tool's convention warnings, and refuses a static tool name that holds a control character", () => {
    for (const { character, quoted, control } of quoting) {
      const { logger, lines } = recordingLogger();
      const build = () =>
        makeRegistry(
          [
            connectorWith({
              id: "svc",
              kind: "mcp",
              description: "Service",
              staticTools: [{ name: nameWith(character) }],
              call: async () => null,
            }),
          ],
          { logger },
        );
      if (control) {
        expect(build, quoted).toThrow('Connector("svc").staticTools[0].name contains a control character.');
        continue;
      }
      build();
      expect(lines, quoted).toEqual([
        {
          level: "warn",
          text: `[connecta] tool "svc.a${quoted}b" has no description — add one (convention: imperative one-liner, e.g. "Send an email via Resend")`,
        },
        {
          level: "warn",
          text: `[connecta] tool "svc.a${quoted}b" has no inputSchema — add one (convention: { type: "object" } with a description on every property)`,
        },
      ]);
    }
  });

  it("warns about an unreachable grant again only once 1,024 newer ones have pushed it out", async () => {
    const { logger, lines } = recordingLogger();
    const registry = makeRegistry([service([])], { logger });
    const grant = (names: string[]) =>
      registry.scoped({ connectorIds: ["svc"], toolAccess: new Map([["svc", new Set(names)]]) }).getTools("svc", BASE);
    await grant(Array.from({ length: 1_025 }, (_, index) => `missing_${index}`));
    expect(lines).toHaveLength(1_025);
    await grant(["missing_1", "missing_1024"]);
    expect(lines).toHaveLength(1_025);
    await grant(["missing_0"]);
    expect(lines).toHaveLength(1_026);
    expect(lines.at(-1)!.text).toContain('"svc.missing_0"');
  });
});

it("INV-6: rebuilds a connector's own status from its state alone, beside a copy of this registry's catalog observation", async () => {
  const forged = { state: "fresh", observedAt: "1999-01-01T00:00:00.000Z" };
  const connector: Connector = {
    ...connectorWith({
      id: "svc",
      kind: "mcp",
      description: "Service",
      tools: [{ name: "read" }],
      call: async () => null,
    }),
    status: async () =>
      ({
        state: "ok",
        message: "private-message-7f3a9c",
        account: "private-account-7f3a9c",
        catalogAccess: forged,
        extra: "private-extra-7f3a9c",
      }) as unknown as ConnectorStatus,
  };
  const registry = makeRegistry([connector]);
  expect(await registry.statusFor("svc", BASE)).toEqual({ state: "ok" });
  await registry.getTools("svc", BASE);
  const status = await registry.statusFor("svc", BASE);
  expect(status).toEqual({ state: "ok", catalogAccess: { state: expect.any(String), observedAt: expect.any(String) } });
  expect(status.catalogAccess).not.toEqual(forged);
  const observed = { ...status.catalogAccess };
  Object.assign(status.catalogAccess!, forged);
  expect((await registry.statusFor("svc", BASE)).catalogAccess).toEqual(observed);
});

it("INV-4: shows an agent a mapping Workspace connector only through a pool whose owner is a Workspace address", () => {
  const mapped = tagWorkspaceSubject(
    connectorWith({ id: "mail", kind: "mcp", description: "Mail", tools: [], call: async () => null }),
    () => "alice@org.example",
  );
  const fixed = tagWorkspaceSubject(
    connectorWith({ id: "inbox", kind: "mcp", description: "Inbox", tools: [], call: async () => null }),
    "inbox@org.example",
  );
  const registry = makeRegistry([mapped, fixed]);
  const agent: AuthenticatedIdentity = {
    actor: { kind: "access_token", id: "agent:assistant" },
    subject: { namespace: "connecta:agent", id: "assistant" },
    agent: "assistant",
    interactive: false,
  };
  const human: AuthenticatedIdentity = { actor: { kind: "human", id: "alice", namespace: "test" }, interactive: true };
  const visible = (caller: { identity: AuthenticatedIdentity; pool?: string; poolOwner?: string }) => {
    const view = registry.scoped({ connectorIds: "all", caller: { authenticated: true, ...caller } });
    return { listed: view.listConnectors().map(({ id }) => id), mail: view.getConnector("mail")?.id };
  };
  expect(visible({ identity: agent, pool: "team", poolOwner: "bob@org.example" })).toEqual({
    listed: ["mail", "inbox"],
    mail: "mail",
  });
  for (const caller of [
    { identity: agent, pool: "team" },
    { identity: agent, pool: "team", poolOwner: "bob" },
    { identity: agent, poolOwner: "bob@org.example" },
  ])
    expect(visible(caller), JSON.stringify(caller)).toEqual({ listed: ["inbox"], mail: undefined });
  for (const caller of [{ identity: human }, { identity: human, pool: "team" }])
    expect(visible(caller), JSON.stringify(caller)).toEqual({ listed: ["mail", "inbox"], mail: "mail" });
});
