import { describe, expect, it, vi } from "vitest";
import { activityHistory } from "../src/activity.js";
import { describeConfigSources } from "../src/config-value-sources.js";
import { d1ActivityStore, d1Storage } from "../src/d1.js";
import { api, createConnecta, customExecutor, remoteMcp, type Connector } from "../src/index.js";
import { memoryStorage } from "../src/storage/memory.js";
import { operatorUi } from "../src/ui.js";
import { SECRETS, VAULT_KEY, secretBearingDeployment } from "./fixtures/describe-config.js";

const executor = customExecutor({ execute: async () => ({ result: null }) }, { lifecycle: "self-managed" });

describe("describeConfig", () => {
  it("INV-5: plants a secret in every secret-bearing position and serializes none of them", async () => {
    const { config, storage, vault } = secretBearingDeployment();
    await vault.set("vaulted_mcp", SECRETS.storedCredential, "operator");
    await storage.set("access-token:sentinel", SECRETS.storedAccessToken);
    const app = createConnecta(config);
    try {
      const json = JSON.stringify(app.describeConfig());
      for (const [position, secret] of Object.entries(SECRETS)) {
        expect(json.includes(secret), `${position} leaked`).toBe(false);
      }
      expect(json.includes(VAULT_KEY), "vault key leaked").toBe(false);
      expect(json).not.toContain("SENTINEL");
      expect(json).not.toContain("=>");
      expect(json).not.toContain("function");
    } finally {
      await app.close();
    }
  });

  it("INV-5: reduces every branding URL to origin and path, and a relative favicon to its path", async () => {
    const { config } = secretBearingDeployment();
    const app = createConnecta(config);
    try {
      expect(app.describeConfig().branding).toMatchObject({
        productUrl: "https://brand.example/product",
        ownerUrl: "https://owner.example/",
        faviconHref: "https://cdn.example/icon.svg",
      });
    } finally {
      await app.close();
    }
    const relative = createConnecta({
      readOnly: false,
      connectors: [],
      executor,
      logger: "silent",
      ui: operatorUi({
        branding: { favicon: { href: `/brand/icon.svg?sig=${SECRETS.faviconQuery}#${SECRETS.faviconFragment}` } },
      }),
    });
    try {
      const json = JSON.stringify(relative.describeConfig());
      expect(relative.describeConfig().branding.faviconHref).toBe("/brand/icon.svg");
      expect(json).not.toContain("SENTINEL");
    } finally {
      await relative.close();
    }
  });

  it("INV-5: describes a store by its shipped kind and retention, and any other store as custom", async () => {
    const db = { prepare: () => ({ bind: () => ({}) }), batch: async () => [] } as never;
    const shipped = createConnecta({
      readOnly: false,
      connectors: [],
      executor,
      logger: "silent",
      storage: d1Storage(db),
      activity: activityHistory({ store: d1ActivityStore(db, { retentionDays: 30 }) }),
    });
    expect(shipped.describeConfig().storage).toEqual({ configured: true, kind: "d1" });
    expect(shipped.describeConfig().modules.activity.store).toEqual({ kind: "d1", retentionDays: 30 });
    await shipped.close();
    const smuggling = { ...memoryStorage(), describe: () => ({ kind: SECRETS.storeDescribe }) };
    const custom = createConnecta({ readOnly: false, connectors: [], executor, logger: "silent", storage: smuggling });
    expect(custom.describeConfig().storage).toEqual({ configured: true, kind: "custom" });
    expect(JSON.stringify(custom.describeConfig())).not.toContain("SENTINEL");
    await custom.close();
  });
  it("returns the one description built at construction on every call", async () => {
    const app = createConnecta({ readOnly: false, connectors: [], executor, logger: "silent" });
    try {
      expect(app.describeConfig()).toBe(app.describeConfig());
    } finally {
      await app.close();
    }
  });

  it("describes static tools on first read, once and frozen, while an unpublishable tool still fails at construction", async () => {
    const notes = (inputSchema: Record<string, unknown>) =>
      createConnecta({
        readOnly: false,
        connectors: [
          api("notes", {
            description: "Notes.",
            tools: [
              {
                name: "read_note",
                description: "Read a note.",
                annotations: { readOnlyHint: true },
                inputSchema,
                handler: async () => null,
              },
            ],
          }),
        ],
        executor,
        logger: "silent",
      });
    const inputSchema = { type: "object", title: "planted-title", properties: { id: { type: "string" } } };
    const stringify = vi.spyOn(JSON, "stringify");
    const copies = () =>
      stringify.mock.calls.filter(([value]) => (value as { title?: unknown } | null)?.title === inputSchema.title);
    const app = notes(inputSchema);
    try {
      app.describeConfig();
      expect(copies()).toHaveLength(0);
      inputSchema.properties.id.type = "number";
      const [notesDescription] = app.describeConfig().connectors;
      const tools = notesDescription!.tools!;
      expect(tools).toMatchObject([
        { name: "read_note", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
      ]);
      expect(copies()).toHaveLength(1);
      expect(notesDescription!.tools).toBe(tools);
      expect(copies()).toHaveLength(1);
      expect(Object.isFrozen(tools[0]!.inputSchema)).toBe(true);
      expect(JSON.parse(JSON.stringify(app.describeConfig())).connectors[0].tools).toEqual(tools);
    } finally {
      stringify.mockRestore();
      await app.close();
    }
    expect(() => notes({ type: "object", properties: { id: { default: () => "note" } } })).toThrow(
      /could not be cloned/,
    );
  });

  it("names a custom executor by its own class even after Connecta wraps it in code admission", async () => {
    class SandboxRunner {
      async execute() {
        return { result: null };
      }
    }
    const app = createConnecta({
      readOnly: false,
      connectors: [],
      executor: customExecutor(new SandboxRunner(), { lifecycle: "self-managed" }),
      logger: "silent",
    });
    try {
      expect(app.describeConfig().executor.name).toBe("SandboxRunner");
    } finally {
      await app.close();
    }
  });

  it("reports provenance from what code set, never from a store's or connector's unchecked claims", async () => {
    const db = { prepare: () => ({ bind: () => ({}) }), batch: async () => [] } as never;
    const claims = {
      id: "claims",
      listTools: async () => [],
      callTool: async () => null,
      describe: () =>
        ({ source: { kind: "custom" }, optionSources: { "source.kind": "LEAK", source: "default" } }) as never,
    };
    const throwing = {
      id: "throwing",
      listTools: async () => [],
      callTool: async () => null,
      describe: (): never => {
        throw new Error("describe failed");
      },
    };
    const getter = {
      id: "getter",
      listTools: async () => [],
      callTool: async () => null,
      describe: () =>
        ({
          source: { kind: "custom" },
          optionSources: {
            get source() {
              throw new Error("optionSources getter failed");
            },
          },
        }) as never,
    };
    const silentStore = {
      record() {},
      list: async () => ({ events: [] }),
      describe: () => ({ kind: "d1", retentionDays: 7 }),
    };
    const input = {
      readOnly: true,
      connectors: [claims, throwing, getter],
      executor,
      logger: "silent" as const,
      pools: {
        team: { tools: ["claims"], members: [{ namespace: "clerk", id: "bob" }] },
        open: { tools: ["claims"], members: [{ namespace: "clerk", id: "carol" }], readOnly: false },
        listed: { tools: ["claims"], members: [{ namespace: "clerk", id: "dave" }], readOnly: ["claims"] },
      },
      activity: activityHistory({ store: silentStore }),
    };
    const sourcesOf = async (config: typeof input) => {
      const app = createConnecta(config);
      try {
        return describeConfigSources(app.describeConfig(), config);
      } finally {
        await app.close();
      }
    };
    const sources = await sourcesOf(input);
    expect(sources["config.pools.team.readOnly"]).toBe("config");
    expect(sources["config.pools.open.readOnly"]).toBe("config");
    expect(sources["config.pools.listed.readOnlyConnectors.0"]).toBe("config");
    expect(sources["config.pools.open.readOnlyConnectors"]).toBe("default");
    expect(sources["config.modules.activity.store.retentionDays"]).toBe("default");
    expect(sources["config.connectors.claims.source.kind"]).toBe("default");
    expect(sources["config.connectors.throwing.source.kind"]).toBe("config");
    expect(sources["config.connectors.getter.source.kind"]).toBe("config");
    expect(new Set(Object.values(sources))).toEqual(new Set(["default", "config"]));

    const coded = await sourcesOf({
      ...input,
      activity: activityHistory({ store: d1ActivityStore(db, { retentionDays: 30 }) }),
    });
    expect(coded["config.modules.activity.store.retentionDays"]).toBe("config");
    const defaulted = await sourcesOf({ ...input, activity: activityHistory({ store: d1ActivityStore(db) }) });
    expect(defaulted["config.modules.activity.store.retentionDays"]).toBe("default");
  });
});

describe("non-web URL schemes", () => {
  const SENTINEL = "SENTINEL-scheme-secret";
  const URLS = [
    ["blob:", `blob:https://u:${SENTINEL}@example.com/id`],
    ["blob: over http", `blob:http://u:${SENTINEL}@example.com/id`],
    ["data:", `data:text/plain,${SENTINEL}`],
    ["javascript:", `javascript:alert("${SENTINEL}")`],
    ["file:", `file:///home/u/${SENTINEL}`],
    ["a nested filesystem: URL", `filesystem:https://u:${SENTINEL}@example.com/temporary/x`],
    ["a nested view-source: URL", `view-source:https://u:${SENTINEL}@example.com/x`],
    ["a nested jar: URL", `jar:https://u:${SENTINEL}@example.com/a.jar!/x`],
    ["ftp:", `ftp://u:${SENTINEL}@example.com/x`],
  ] as const;

  it.each(URLS)("INV-11: serverInfo.websiteUrl refuses %s without echoing it", (_, url) => {
    let error: unknown;
    try {
      createConnecta({ readOnly: false, connectors: [], executor, logger: "silent", serverInfo: { websiteUrl: url } });
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toContain(
      "ConnectaConfig.serverInfo.websiteUrl must be an absolute http(s) URL without credentials.",
    );
    expect(String(error)).not.toContain(SENTINEL);
  });

  it.each(URLS)("INV-11: remoteMcp() refuses a %s url without echoing it", (_, url) => {
    let error: unknown;
    try {
      remoteMcp("docs", { url });
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toContain('connector "docs" url must be an http(s) URL.');
    expect(String(error)).not.toContain(SENTINEL);
  });

  it("INV-5: describes a remote MCP client metadata URL by origin and path, never its query", () => {
    const connector = remoteMcp("crm", {
      url: "https://crm.example/mcp",
      auth: { type: "oauth", clientMetadataUrl: "https://client.example/connecta/client.json?key=planted-key-41" },
    });
    const described = connector.describe!();
    expect(described.auth).toMatchObject({ clientMetadataUrl: "https://client.example/connecta/client.json" });
    expect(JSON.stringify(described)).not.toContain("planted-key-41");
  });

  it("INV-5: omits a non-web endpoint a custom describe() reports, and a non-web branding URL", async () => {
    const connectors: Connector[] = URLS.flatMap(([, url], index) => [
      {
        id: `string_${index}`,
        listTools: async () => [],
        callTool: async () => null,
        describe: () => ({ source: { kind: "custom" }, endpoint: url }) as never,
      },
      {
        id: `pair_${index}`,
        listTools: async () => [],
        callTool: async () => null,
        describe: () =>
          ({
            source: { kind: "custom" },
            endpoint: { origin: url, path: "/p" },
            auth: { mode: "oauth", authorizationEndpoint: url, tokenEndpoint: url, clientMetadataUrl: url },
          }) as never,
      },
    ]);
    const [, blob] = URLS[0];
    const app = createConnecta({
      readOnly: false,
      connectors,
      executor,
      logger: "silent",
      ui: operatorUi({ branding: { productUrl: blob, ownerUrl: blob, favicon: { href: blob } } }),
    });
    try {
      const described = app.describeConfig();
      expect(JSON.stringify(described)).not.toContain(SENTINEL);
      for (const connector of described.connectors) expect(connector.endpoint, connector.id).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
