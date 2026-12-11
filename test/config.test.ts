import { TEST_VAULT_KEY } from "./helpers.js";
import { describe, expect, it, vi } from "vitest";
import { ConfigError } from "../src/config-schema.js";
import type { CredentialVault } from "../src/credential-contract.js";
import { accessTokens } from "../src/access-tokens.js";
import { resolveConfig } from "../src/config.js";
import { encryptedCredentialVault } from "../src/credentials.js";
import { createConnecta, customExecutor } from "../src/index.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { Connector, InboundAuth } from "../src/types.js";
import { operatorUi } from "../src/ui.js";
import { fakeClerkAuth } from "./fixtures/http.js";
import { CLERK_OPTIONS } from "./fixtures/ui.js";

const executor = customExecutor({ execute: async () => ({ result: null }) }, { lifecycle: "self-managed" });

type UnsafeCreateConnecta = (config: Record<PropertyKey, unknown>) => unknown;

const unsafeCreateConnecta = createConnecta as unknown as UnsafeCreateConnecta;

describe("ConnectaConfig boundary", () => {
  it("leaves createConnecta to the real export, so no suite gets a stub executor by import", async () => {
    expect(
      Object.keys(await import("./helpers.js")),
      "Name the executor-supplying helper createTestConnecta, never createConnecta",
    ).not.toContain("createConnecta");
  });

  it.each<[Record<string, unknown>, string]>([
    [{ execute: { resumableWrites: true } }, "execute.resumableWrites"],
    [{ execute: { pausedRunTtlSeconds: 60 } }, "execute.pausedRunTtlSeconds"],
    [{ trust: "trusted" }, "trust"],
    [{ pools: { team: { tools: ["crm"], members: ["alice"], trust: "read-only" } } }, "pools.team.trust"],
    [{ pools: { team: { tools: ["crm"], members: ["alice"], grant: () => true } } }, "pools.team.grant"],
    [{ grant: () => true }, "grant"],
    ...[
      "connectorAccess",
      "credentialAdministration",
      "personalConnection",
      "accessTokenManagement",
      "activityAccess",
    ].map((key): [Record<string, unknown>, string] => [{ identity: { [key]: () => true } }, "identity"]),
    [{ identity: {} }, "identity"],
  ])("INV-11: rejects retired options with the generic unknown-option error (%s)", (options, path) => {
    expect(() => unsafeCreateConnecta({ connectors: [], readOnly: false, executor, ...options })).toThrow(
      expect.objectContaining({
        name: "ConfigError",
        message: `Unknown Connecta configuration option:\n- ConnectaConfig.${path}`,
      }),
    );
  });

  it("wraps a frozen custom executor without losing private-field receivers or admission", async () => {
    const events: string[] = [];
    class SelfManaged {
      #value = "private";
      readonly name = "self-managed-test";
      async execute() {
        return { result: this.#value };
      }
      async acquire(options?: { signal?: AbortSignal }) {
        events.push(`acquire ${this.#value} ${options?.signal?.aborted}`);
        return { execute: this.execute.bind(this), release: () => events.push("release") };
      }
      admissionSnapshot() {
        events.push(`snapshot ${this.#value}`);
        return {
          concurrency: 1,
          maxQueueSize: 0,
          queueTimeoutMs: 1,
          retryAfterMs: 1,
          active: 0,
          queued: 0,
          closed: false,
          totals: { admitted: 0, queued: 0, rejected: 0, cancelled: 0, closed: 0 },
          queueWaitMs: { count: 0, total: 0, max: 0 },
        };
      }
      close() {
        events.push(`close ${this.#value}`);
      }
    }
    const original = Object.freeze(new SelfManaged());
    const wrapped = customExecutor(original, { lifecycle: "self-managed" });
    expect(Object.getOwnPropertySymbols(original)).toEqual([]);
    expect(wrapped.name).toBe(original.name);
    await expect(wrapped.execute("", [])).resolves.toEqual({ result: "private" });
    const lease = await wrapped.acquire({ signal: new AbortController().signal });
    await expect(lease.execute("", [])).resolves.toEqual({ result: "private" });
    lease.release();
    wrapped.admissionSnapshot?.();
    const app = createConnecta({ readOnly: false, connectors: [], executor: wrapped, logger: "silent" });
    await app.close();
    await Promise.all([app.close(), app.close()]);
    expect(events).toEqual(["acquire private false", "release", "snapshot private", "close private"]);
  });

  it("INV-11: refuses storage without list or compareAndSet, as a Workers KV adapter is", () => {
    const kv = { get: async () => null, set: async () => {}, delete: async () => {}, list: async () => [] };
    expect(() => unsafeCreateConnecta({ connectors: [], executor, storage: kv })).toThrow(
      /storage must implement compareAndSet[\s\S]*d1Storage[\s\S]*sqliteStorage[\s\S]*Workers KV is not supported/,
    );
    const { list: _list, ...unlisted } = memoryStorage();
    expect(() => unsafeCreateConnecta({ connectors: [], executor, storage: unlisted })).toThrow(
      "storage must implement list",
    );
  });

  it.each([undefined, { absoluteExpiry: "true" }])(
    "INV-11: refuses storage without an explicit absolute-expiry capability (%j)",
    (capabilities) => {
      expect(() =>
        unsafeCreateConnecta({
          connectors: [],
          executor,
          storage: { ...memoryStorage(), capabilities },
        }),
      ).toThrow("storage must declare capabilities.absoluteExpiry: true");
    },
  );

  it("validates allowedOrigins as exact HTTP origins or an explicit wildcard", async () => {
    for (const allowedOrigins of [
      null,
      true,
      "https://client.example",
      ["*"],
      ["null"],
      ["https://client.example/"],
      ["https://user:secret@client.example"],
      ["file://host"],
      [42],
    ]) {
      expect(() => unsafeCreateConnecta({ connectors: [], executor, allowedOrigins })).toThrow(/allowedOrigins/);
    }
    for (const allowedOrigins of [[], ["https://client.example", "http://localhost:1234"], "*" as const]) {
      const connecta = createConnecta({ readOnly: false, connectors: [], executor, allowedOrigins });
      await connecta.close();
    }
  });

  it("INV-11: rejects malformed admission bounds at construction", () => {
    expect(() =>
      createConnecta({ readOnly: false, connectors: [], executor, admission: { requests: { concurrency: 0 } } }),
    ).toThrow("concurrency must be a positive whole number");
    expect(() =>
      createConnecta({ readOnly: false, connectors: [], executor, admission: { requests: { maxQueueSize: -1 } } }),
    ).toThrow("maxQueueSize must be a non-negative whole number");
    expect(() =>
      createConnecta({
        readOnly: false,
        connectors: [],
        executor,
        admission: { code: { queueTimeoutMs: Number.NaN } },
      }),
    ).toThrow("queueTimeoutMs must be a positive whole number");
    expect(() =>
      createConnecta({ readOnly: false, connectors: [], executor, admission: { requests: { maxDurationMs: 0 } } }),
    ).toThrow("maxDurationMs must be a positive whole number");
    expect(() =>
      createConnecta({
        readOnly: false,
        connectors: [],
        executor,
        admission: { requests: { maxDurationMs: 3_000_000_000 } },
      }),
    ).toThrow("maxDurationMs must be at most 2,147,483,647 milliseconds");
  });

  it("INV-11: rejects a catalogZeroTtlSeconds outside the catalog TTL bounds at construction", async () => {
    const build = (discovery: Record<string, number>) => () =>
      createConnecta({ readOnly: false, connectors: [], executor, discovery });
    expect(build({ catalogZeroTtlSeconds: -1 })).toThrow("catalogZeroTtlSeconds");
    expect(build({ catalogZeroTtlSeconds: Number.POSITIVE_INFINITY })).toThrow("catalogZeroTtlSeconds");
    expect(build({ catalogZeroTtlSeconds: 600, catalogMaxTtlSeconds: 300 })).toThrow(
      "catalogZeroTtlSeconds <= catalogMaxTtlSeconds",
    );
    const accepted = build({ catalogZeroTtlSeconds: 900 })();
    expect(accepted.describeConfig().limits.discovery.catalogZeroTtlSeconds).toEqual({ value: 900, source: "config" });
    await accepted.close();
  });

  it("INV-11: rejects an unknown top-level option before reading the config", () => {
    const secret = "must-not-appear";
    let connectorsRead = false;
    const config = { typo: secret } as Record<PropertyKey, unknown>;
    Object.defineProperty(config, "connectors", {
      enumerable: true,
      get() {
        connectorsRead = true;
        return [];
      },
    });

    expect(() => unsafeCreateConnecta(config)).toThrow("ConnectaConfig.typo");
    expect(() => unsafeCreateConnecta(config)).not.toThrow(secret);
    expect(connectorsRead).toBe(false);
  });
});

// oxlint-disable-next-line no-constant-condition -- This branch exists only for tsc.
if (false) {
  createConnecta({
    connectors: [],
    executor,
    // @ts-expect-error unknown nested option
    discovery: { concurrncy: 2 },
  });
  createConnecta({
    connectors: [],
    executor,
    // @ts-expect-error wrong value type
    execute: { maxHostCalls: "20" },
  });
  // @ts-expect-error executor is required
  createConnecta({ connectors: [] });
  createConnecta({
    readOnly: false,
    connectors: [],
    executor,
    vault: undefined,
    activity: Math.random() > 1 ? undefined : undefined,
  });
}

describe("ConnectaConfig accessors and keyed maps", () => {
  const SECRET = "SENTINEL-getter-text";
  function trap(target: object, key: string, calls: { count: number }) {
    Object.defineProperty(target, key, {
      enumerable: true,
      get() {
        calls.count += 1;
        throw new Error(SECRET);
      },
    });
    return target;
  }

  it.each([
    [
      "a top-level option",
      (calls: { count: number }) => trap({ connectors: [], executor }, "discovery", calls),
      "ConnectaConfig.discovery",
    ],
    [
      "a nested limit",
      (calls: { count: number }) => ({ connectors: [], executor, discovery: trap({}, "concurrency", calls) }),
      "ConnectaConfig.discovery.concurrency",
    ],
    [
      "a connector slot",
      (calls: { count: number }) => ({ connectors: trap([], "0", calls), executor }),
      "ConnectaConfig.connectors[0]",
    ],
  ] as const)("INV-11: refuses an accessor on %s by path, without running it", (_, build, path) => {
    const calls = { count: 0 };
    const config = build(calls) as Record<PropertyKey, unknown>;
    let error: unknown;
    try {
      unsafeCreateConnecta(config);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TypeError);
    expect(String(error)).toContain(`${path} must be a plain value, not a getter or setter.`);
    expect(String(error)).not.toContain(SECRET);
    expect(calls.count).toBe(0);
  });

  it("INV-11: refuses a root config whose inspection throws, by path and without the trap's text", () => {
    const revocable = Proxy.revocable({ connectors: [], executor }, {});
    revocable.revoke();
    for (const config of [
      new Proxy(
        { connectors: [], executor },
        {
          ownKeys() {
            throw new Error(SECRET);
          },
        },
      ),
      new Proxy(
        { connectors: [], executor },
        {
          getOwnPropertyDescriptor() {
            throw new Error(SECRET);
          },
        },
      ),
      revocable.proxy,
      {
        connectors: new Proxy([], {
          ownKeys() {
            throw new Error(SECRET);
          },
        }),
        executor,
      },
    ]) {
      let error: unknown;
      try {
        unsafeCreateConnecta(config);
      } catch (caught) {
        error = caught;
      }
      expect(String(error)).toMatch(/ConnectaConfig(\.connectors)? could not be read as plain configuration\./);
      expect(String(error)).not.toContain(SECRET);
    }
  });

  it("INV-11: keeps __proto__, constructor, and prototype as ordinary pool names", async () => {
    const members = [{ namespace: "people", id: "alice" }];
    const pools = {
      ["__proto__"]: { tools: ["notes"], members },
      constructor: { tools: ["notes"], members: [{ namespace: "people", id: "bob" }] },
      prototype: { tools: ["notes"], members: [{ namespace: "people", id: "carol" }] },
    };
    expect(Object.keys(pools)).toEqual(["__proto__", "constructor", "prototype"]);
    const notes: Connector = { id: "notes", listTools: async () => [], callTool: async () => null };
    const app = createConnecta({ readOnly: false, connectors: [notes], executor, logger: "silent", pools });
    expect(
      app
        .describeConfig()
        .pools.map((pool) => pool.name)
        .sort(),
    ).toEqual(["__proto__", "constructor", "prototype"]);
    await app.close();

    const { resolveConfig } = await import("../src/config.js");
    const resolved = resolveConfig({
      readOnly: false,
      connectors: [notes],
      executor,
      pools: { support: { tools: ["notes"], members } },
    });
    expect(Object.getPrototypeOf(resolved.pools)).toBeNull();
    expect(resolved.pools?.["constructor"]).toBeUndefined();
    expect(resolved.pools?.["toString"]).toBeUndefined();
  });

  it("INV-11: reports an unknown option before refusing an accessor, and runs neither", () => {
    const calls = { count: 0 };
    const config = {
      connectors: [],
      executor,
      readOnly: false,
      discovery: { typo: 1 },
      calls: trap({}, "maxResultBytes", calls),
    };
    expect(() => unsafeCreateConnecta(config)).toThrow(
      "Unknown Connecta configuration option:\n- ConnectaConfig.discovery.typo",
    );
    expect(calls.count).toBe(0);
  });

  it("INV-11: reads only the indices of a configured array, never another key on it", async () => {
    const calls = { count: 0 };
    const connectors = trap([], "label", calls) as Connector[];
    const app = createConnecta({ readOnly: false, connectors, executor, logger: "silent" });
    await app.close();
    expect(calls.count).toBe(0);
  });

  it("INV-11: refuses an opaque value whose array check throws, by path and without the runtime's text", () => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    expect(() => unsafeCreateConnecta({ connectors: [], executor, readOnly: false, logger: revocable.proxy })).toThrow(
      "ConnectaConfig.logger could not be read as plain configuration.",
    );
  });

  it("INV-11: accepts a plain object from another realm, whose prototype has a null prototype", () => {
    const discovery = Object.assign(Object.create(Object.create(null) as object) as object, { concurrency: 2 });
    expect(resolveConfig({ readOnly: false, connectors: [], executor, discovery }).discovery.concurrency).toBe(2);
  });

  it("treats an explicitly undefined pool entry as an omitted one", () => {
    const resolved = resolveConfig({
      readOnly: false,
      connectors: [],
      executor,
      pools: { unused: undefined, support: { tools: ["notes"], members: ["alice"] } } as never,
    });
    expect(Object.keys(resolved.pools ?? {})).toEqual(["support"]);
  });

  it("leaves an unset field without a default out of the resolved config", () => {
    const resolved = resolveConfig({ readOnly: false, connectors: [], executor });
    expect(Object.hasOwn(resolved, "publicUrl")).toBe(false);
    expect(Object.hasOwn(resolved.calls, "defaultTimeoutMs")).toBe(false);
  });
});

describe("ConnectaConfig resolution", () => {
  const adapter = (kind: string): InboundAuth => ({ kind, authorize: async () => null }) as unknown as InboundAuth;

  it("orders explicit machine credentials ahead of browser identity", () => {
    const resolved = resolveConfig({
      readOnly: false,
      connectors: [],
      executor,
      auth: [adapter("clerk"), adapter("access_token")],
    });
    expect(resolved.auth.map((provider) => provider.kind)).toEqual(["access_token", "clerk"]);
  });

  it("binds the token module to exactly the declared agents", async () => {
    const resolved = resolveConfig({
      readOnly: false,
      connectors: [],
      executor,
      agents: ["assistant"],
      accessTokens: accessTokens(memoryStorage()),
    });
    expect((await resolved.accessTokens!.slots()).map((slot) => slot.name)).toEqual(["assistant"]);
  });

  it("INV-11: accepts agent names of 1 to 64 lowercase letters, digits, _ and -, and refuses every other", () => {
    const withAgent = (name: string) => () =>
      resolveConfig({
        readOnly: false,
        connectors: [],
        executor,
        agents: [name],
        accessTokens: accessTokens(memoryStorage()),
      });
    for (const name of ["a", "0", "ci_bot-2", "x".repeat(64)])
      expect(withAgent(name), JSON.stringify(name)).not.toThrow();
    for (const name of ["", "x".repeat(65), "Bot", "bot.ci", "bot ci", "bøt", "bot\n", "bot:ci"])
      expect(withAgent(name), JSON.stringify(name)).toThrow("ConnectaConfig.agents[0] must be an agent name");
  });

  it.each(["https://operator:secret@connecta.example", "https://operator@connecta.example"])(
    "INV-11: refuses a publicUrl with credentials (%s)",
    (publicUrl) => {
      expect(() => resolveConfig({ readOnly: false, connectors: [], executor, publicUrl })).toThrow(
        "ConnectaConfig.publicUrl must be an absolute http(s) URL without credentials.",
      );
    },
  );

  it("INV-11: refuses a pool description that is not one line of 1 to 500 UTF-16 code units after trimming", () => {
    const withDescription = (description: string) => () =>
      resolveConfig({
        readOnly: false,
        connectors: [],
        executor,
        pools: { team: { tools: ["notes"], members: ["alice"], description } },
      });
    const refusal = "ConnectaConfig.pools.team.description must be text of 1 to 500 UTF-16 code units after trimming";
    for (const description of [
      "",
      "   ",
      "x".repeat(501),
      "first\nsecond",
      "bell\u0007",
      "delete\u007f",
      "next\u0085line",
      "c1\u009f",
      "line\u2028separator",
      "paragraph\u2029separator",
    ])
      expect(withDescription(description), JSON.stringify(description)).toThrow(refusal);
    for (const description of ["Support desk.", "x".repeat(500), `  ${"x".repeat(500)}  `])
      expect(withDescription(description), JSON.stringify(description)).not.toThrow();
  });
});

describe("default logger", () => {
  it("prefixes each console line with [connecta] exactly once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const notes: Connector = {
        id: "notes",
        usageGuide: { content: "# Notes", summary: "Token is configured." },
        listTools: async () => [],
        callTool: async () => null,
      };
      createConnecta({ readOnly: false, connectors: [notes], executor });
      const lines = warn.mock.calls.map((args) => args.map(String).join(" "));
      expect(lines.some((line) => line.startsWith("[connecta] running with no inbound authentication"))).toBe(true);
      expect(lines.some((line) => line.startsWith('[connecta] Connector "notes" guide'))).toBe(true);
      for (const line of lines) expect(line).not.toContain("[connecta] [connecta]");
    } finally {
      warn.mockRestore();
    }
  });

  it("writes nothing to the console when the logger is silent", async () => {
    const spies = (["debug", "info", "warn", "error", "log"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    try {
      const notes: Connector = {
        id: "notes",
        usageGuide: { content: "# Notes", summary: "Token is configured." },
        listTools: async () => [],
        callTool: async () => null,
      };
      const app = createConnecta({ readOnly: false, connectors: [notes], executor, logger: "silent" });
      await app.close();
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("construction warnings", () => {
  const warnings = (config: Record<string, unknown>): string[] => {
    const warn = vi.fn();
    unsafeCreateConnecta({
      readOnly: false,
      executor,
      connectors: [],
      logger: { debug() {}, info() {}, warn, error() {} },
      ...config,
    });
    return warn.mock.calls.map((args) => args.map(String).join(" "));
  };
  const oauth: Connector = {
    id: "crm",
    listTools: async () => [],
    callTool: async () => null,
    startAuth: async () => ({ state: "auth_required", authorizationUrl: "https://crm.example/authorize" }),
    finishAuth: async () => {},
  };
  const clerk = (frontendApiUrl: string) => fakeClerkAuth({ ...CLERK_OPTIONS, frontendApiUrl });

  it("names an unset publicUrl when OAuth or inbound auth derives URLs from the request", () => {
    expect(warnings({ connectors: [oauth] }).some((line) => line.includes("publicUrl is unset"))).toBe(true);
    expect(
      warnings({ connectors: [oauth], publicUrl: "https://connecta.example" }).some((line) =>
        line.includes("publicUrl is unset"),
      ),
    ).toBe(false);
  });

  it("names an unset publicUrl for inbound auth alone, and stays silent when nothing derives a URL from the request", () => {
    const storage = memoryStorage();
    const plain: Connector = { id: "notes", listTools: async () => [], callTool: async () => null };
    const unset = (config: Record<string, unknown>) =>
      warnings(config).some((line) => line.includes("publicUrl is unset"));
    expect(unset({ connectors: [plain], accessTokens: accessTokens(storage), agents: ["assistant"], storage })).toBe(
      true,
    );
    expect(unset({ connectors: [plain] })).toBe(false);
  });

  it("warns that a deployment with no inbound auth is open even when no connector declares a credential", () => {
    const plain: Connector = { id: "notes", listTools: async () => [], callTool: async () => null };
    const open = warnings({ connectors: [plain] }).filter((line) => line.includes("no inbound authentication"));
    expect(open).toHaveLength(1);
    expect(open[0]).not.toContain("Configured credentials and downstream OAuth grants are exposed");
    expect(warnings({ connectors: [] }).some((line) => line.includes("no inbound authentication"))).toBe(false);
  });

  it("names an OAuth callback with no verifyState, which the route refuses", () => {
    expect(warnings({ connectors: [oauth] }).some((line) => line.includes('"crm" has an OAuth callback with no'))).toBe(
      true,
    );
    expect(
      warnings({ connectors: [{ ...oauth, verifyState: async () => true }] }).some((line) =>
        line.includes("OAuth callback with no"),
      ),
    ).toBe(false);
  });

  it("names a credential test hook that cannot test the declared shape", () => {
    const mismatched: Connector = {
      id: "notes",
      listTools: async () => [],
      callTool: async () => null,
      credential: { label: "Token" },
      testCredentials: async () => ({ ok: true }),
    };
    expect(
      warnings({ connectors: [mismatched] }).some((line) => line.includes('"notes" cannot test its credential')),
    ).toBe(true);
  });

  it("names branding values the page drops, since the page renders its default without them", () => {
    const lines = warnings({
      ui: operatorUi({ branding: { productUrl: "javascript:alert(1)", theme: { accent: "red;}" } } }),
    });
    expect(lines.some((line) => line.includes("branding productUrl dropped"))).toBe(true);
    expect(lines.some((line) => line.includes("accent must be a hex color"))).toBe(true);
  });

  it("names a dropped uiAuth URL only for the first provider that offers one, the one the page renders", () => {
    const uiAuthDropped = (auth: unknown[]) =>
      warnings({
        auth,
        maintainers: [{ namespace: "https://clerk.example.com", id: "alice" }],
        publicUrl: "https://connecta.example",
      }).some((line) => line.includes("uiAuth.frontendApiUrl"));
    expect(uiAuthDropped([clerk("http://clerk.example.com")])).toBe(true);
    expect(uiAuthDropped([clerk("https://clerk.example.com"), clerk("http://clerk.example.com")])).toBe(false);
    const signedOut: InboundAuth = {
      kind: "custom",
      activityActorNamespace: "custom",
      authorize: () => ({ ok: false, response: new Response(null, { status: 401 }) }),
    };
    expect(uiAuthDropped([signedOut, clerk("http://clerk.example.com")])).toBe(true);
  });
});

describe("timing trace configuration", () => {
  it.each([-1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, "1"])(
    "rejects invalid sample rate %s at construction",
    (rate) => {
      expect(() =>
        unsafeCreateConnecta({ connectors: [], executor, storage: memoryStorage(), timingTraceSampleRate: rate }),
      ).toThrow(/timingTraceSampleRate/);
    },
  );
});

describe("vault sealing with OAuth connectors", () => {
  const plainVault = (): CredentialVault => ({
    get: async () => null,
    getAll: async () => null,
    metadata: async () => null,
    set: async () => ({ configured: true as const, updatedAt: "" }),
    setAll: async () => ({ configured: true as const, updatedAt: "" }),
    delete: async () => {},
  });
  const sealing = { seal: async () => "sealed", open: async () => "opened" };
  const connector = (id: string, oauth: boolean): Connector => ({
    id,
    listTools: async () => [],
    callTool: async () => null,
    ...(oauth ? { startAuth: async () => ({ state: "auth_required" as const }) } : {}),
  });
  const deployment = (vault: CredentialVault | undefined, connectors: Connector[]) =>
    createConnecta({
      readOnly: false,
      connectors,
      executor,
      logger: "silent",
      ...(vault ? { vault } : {}),
    });

  it.each([
    ["neither method", {}],
    ["only seal", { seal: sealing.seal }],
    ["only open", { open: sealing.open }],
  ])("INV-5 INV-11: refuses a vault with %s beside an OAuth connector", (_name, methods) => {
    const build = () =>
      deployment({ ...plainVault(), ...methods }, [connector("static", false), connector("crm", true)]);
    expect(build).toThrow(ConfigError);
    expect(build).toThrow(/vault must implement both seal and open: connector "crm"/);
    expect(build).toThrow(/encryptedCredentialVault/);
  });

  it("quotes a connector id the way registry warnings quote names in errors raised before the registry checks it", () => {
    const id = `cr${String.fromCodePoint(0x202e)}m`;
    expect(() => deployment({ ...plainVault() }, [connector(id, true)])).toThrow(
      'ConnectaConfig.vault must implement both seal and open: connector "cr\\u202em" stores downstream OAuth',
    );
    expect(() => deployment(undefined, [{ ...connector(id, false), members: [] }])).toThrow(
      'Connector("cr\\u202em").members is empty; omit it instead.',
    );
  });

  it("accepts a sealing vault, no vault, and a non-sealing vault with no OAuth connector", async () => {
    for (const app of [
      deployment({ ...plainVault(), ...sealing }, [connector("crm", true)]),
      deployment(undefined, [connector("crm", true)]),
      deployment(plainVault(), [connector("static", false)]),
    ]) {
      await app.close();
    }
  });

  it("accepts the shipped encrypted vault beside an OAuth connector", async () => {
    const storage = memoryStorage();
    const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
    await deployment(vault, [connector("crm", true)]).close();
  });
});
