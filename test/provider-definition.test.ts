import { describe, expect, it, vi } from "vitest";
import {
  defineProvider,
  keys,
  optionsOf,
  PROVIDER_COMMON,
  type ProviderContext,
  type ProviderOptions,
} from "../src/index.js";
import { CatalogService } from "../src/catalog-service.js";
import { ConfigError } from "../src/config-schema.js";
import { tagCallerIdentity, usesCallerIdentity } from "../src/connector-caller.js";
import { api } from "../src/connectors/api.js";
import { guardedFetch } from "../src/connectors/guarded-fetch.js";
import { InvocationService } from "../src/invocation.js";
import { CALL_ADMISSION } from "../src/provider.js";
import { tracksEveryRequest } from "../src/provider-call.js";
import type { Connector } from "../src/types.js";
import { classifyWriteOutcome } from "../src/write-outcome.js";
import { connectorContext } from "./fixtures/misc.js";
import { makeRegistry } from "./helpers.js";

const SKILL = {
  content: "\n- Resolve ids before writing.\n- Page with cursors.\n",
  instructionsHeading: "Account instructions",
};

function stub(id: string, extra: Partial<Connector> = {}): Connector {
  return {
    id,
    async listTools() {
      return [];
    },
    async callTool() {
      return [];
    },
    ...extra,
  };
}

const createStub = () => vi.fn((id: string, _options: object, _provider: ProviderContext) => stub(id));

describe("shared call admission schema", () => {
  it.each([null, 0])("INV-11: rejects the nested budget %j when parsing a policy", (budget) => {
    expect(() => CALL_ADMISSION.parse({ rules: [{ budget }] }, "callAdmission")).toThrow(
      "callAdmission.rules[0].budget must be an object.",
    );
  });

  it("parses a policy without keys for the settings it leaves out", () => {
    expect(CALL_ADMISSION.parse({ rules: [{ maxConcurrency: 2 }] }, "callAdmission")).toStrictEqual({
      rules: [{ maxConcurrency: 2 }],
    });
  });
});

function sample(create = createStub()) {
  return {
    create,
    factory: defineProvider<ProviderOptions & { region?: "us" | "eu" }>({
      name: "acme-crm",
      title: "Acme CRM",
      kind: "api",
      skill: SKILL,
      options: optionsOf<ProviderOptions & { region?: "us" | "eu" }>()({ ...PROVIDER_COMMON, ...keys("region") }),
      create,
    }),
  };
}

describe("defineProvider()", () => {
  it("INV-11: checks the declared shape before reading options and preserves behaviour objects", () => {
    const { factory, create } = sample();
    const purpose = vi.fn(() => "Sales");
    expect(() =>
      factory("crm", {
        get purpose() {
          return purpose();
        },
        regoin: "eu",
      } as never),
    ).toThrow('Unknown option: acmeCrm("crm").regoin.');
    expect(purpose).not.toHaveBeenCalled();
    expect(() =>
      factory("crm", {
        get purpose() {
          return purpose();
        },
      }),
    ).toThrow('acmeCrm("crm") requires purpose to be a plain value');
    expect(purpose).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();

    class Handler {
      #value = "receiver";
      read() {
        return this.#value;
      }
    }
    type Options = ProviderOptions & { handler: Handler; data: { region: string } };
    const handler = new Handler();
    const data = { region: "eu" };
    let received: Readonly<Options> | undefined;
    const custom = defineProvider<Options>({
      name: "acme",
      title: "Acme",
      kind: "api",
      skill: SKILL,
      options: optionsOf<Options>()({
        ...PROVIDER_COMMON,
        ...keys("handler"),
        data: optionsOf<Options["data"]>()(keys("region")),
      }),
      create(id, options) {
        received = options;
        return stub(id);
      },
    });
    custom("crm", { purpose: "Sales", handler, data });
    expect(received?.handler).toBe(handler);
    expect(received?.handler.read()).toBe("receiver");
    expect(received?.data).toEqual(data);
    expect(received?.data).not.toBe(data);
    data.region = "us";
    expect(received?.data.region).toBe("eu");
  });

  it("renders a standard guide's selected when-blocks per connection, closing the gaps unselected ones leave", () => {
    type Options = ProviderOptions & { via?: "hosted" | "api" };
    const guides: string[] = [];
    const factory = defineProvider<Options>({
      name: "acme-crm",
      title: "Acme CRM",
      kind: "api",
      skill: {
        content: [
          "## Identity",
          "",
          "Resolve ids before writing.",
          "",
          "<!-- when: hosted -->",
          "Select the workspace first.",
          "<!-- end -->",
          "",
          "## Conventions",
          "",
          "<!-- when: api -->",
          "- **Results:** `fields` narrows a result.",
          "<!-- end -->",
          "- **Writes:** a write is sent once.",
          "<!-- when: hosted -->",
          "- **Hosted tools:** the catalog varies by plan.",
          "<!-- end -->",
        ].join("\n"),
        instructionsHeading: "Account instructions",
      },
      blocks: { keys: ["api", "hosted"], select: (options) => [options.via ?? "hosted"] },
      options: optionsOf<Options>()({ ...PROVIDER_COMMON, ...keys("via") }),
      create(id, _options, provider) {
        guides.push(provider.usageGuide({ context: ["Context."] }).content);
        return stub(id);
      },
    });
    factory("crm", { purpose: "Sales" });
    factory("crm", { purpose: "Sales", via: "api" });
    expect(guides).toEqual([
      "# Acme CRM usage\n\nContext.\n\n## Identity\n\nResolve ids before writing.\n\nSelect the workspace first.\n\n" +
        "## Conventions\n\n- **Writes:** a write is sent once.\n- **Hosted tools:** the catalog varies by plan.\n",
      "# Acme CRM usage\n\nContext.\n\n## Identity\n\nResolve ids before writing.\n\n" +
        "## Conventions\n\n- **Results:** `fields` narrows a result.\n- **Writes:** a write is sent once.\n",
    ]);
    expect(Object.isFrozen(factory.definition.blocks)).toBe(true);
    expect(Object.isFrozen(factory.definition.blocks!.keys)).toBe(true);
  });

  it("removes only the blank line an unselected block leaves, keeping every other line as written", () => {
    const guides: string[] = [];
    const factory = defineProvider<ProviderOptions>({
      name: "acme",
      title: "Acme",
      kind: "api",
      skill: {
        content: [
          "Intro.",
          "<!-- when: hosted -->",
          "Hosted only.",
          "<!-- end -->",
          "",
          "Next.",
          "",
          "",
          "<!-- when: api -->",
          "- API only.",
          "",
          "<!-- end -->",
          "",
          "Last.",
        ].join("\n"),
        instructionsHeading: "Notes",
      },
      blocks: { keys: ["api", "hosted"], select: () => ["api"] },
      options: optionsOf<ProviderOptions>()(PROVIDER_COMMON),
      create(id, _options, provider) {
        guides.push(provider.usageGuide({ context: [] }).content);
        return stub(id);
      },
    });
    factory("crm", { purpose: "Sales" });
    expect(guides).toEqual(["# Acme usage\n\nIntro.\n\nNext.\n\n\n- API only.\n\n\nLast.\n"]);
  });

  it("INV-11: refuses a guide's malformed or undeclared when-blocks at load, and an undeclared selection at construction", () => {
    const base = {
      name: "acme",
      title: "Acme",
      kind: "api" as const,
      skill: SKILL,
      options: optionsOf<ProviderOptions>()(PROVIDER_COMMON),
      create: stub,
    };
    const guide = (content: string) => ({ content, instructionsHeading: "Notes" });
    const select = () => ["api"];
    const cases: Array<[object, string]> = [
      [{ skill: guide("<!-- when: api -->\nText.\n<!-- end -->") }, 'uses the when-block "api" its blocks omit'],
      [{ skill: guide("<!-- when: api -->\nText."), blocks: { keys: ["api"], select } }, "is never closed"],
      [
        { skill: guide("<!-- when: api -->\n<!-- when: api -->\n<!-- end -->"), blocks: { keys: ["api"], select } },
        "open and close in turn, unnested",
      ],
      [
        { skill: guide("Text <!-- when: api -->x<!-- end -->"), blocks: { keys: ["api"], select } },
        "alone on its line",
      ],
      [{ blocks: { keys: ["api", "api"], select } }, "blocks require unique lowercase keys"],
      [{ blocks: { keys: ["api"] } }, "blocks require unique lowercase keys and a select function"],
    ];
    for (const [patch, message] of cases) {
      expect(() => defineProvider({ ...base, ...patch } as never)).toThrow(message);
    }
    const factory = defineProvider<ProviderOptions>({
      ...base,
      skill: guide("<!-- when: api -->\nText.\n<!-- end -->"),
      blocks: { keys: ["api"], select: () => ["hosted"] },
      create(id, _options, provider) {
        provider.usageGuide({ context: [] });
        return stub(id);
      },
    });
    expect(() => factory("crm", { purpose: "Sales" })).toThrow(
      'acme("crm") requires blocks.select() to return declared keys; it returned hosted.',
    );
  });

  it("INV-11: rejects invalid common options before create runs", () => {
    const { factory, create } = sample();
    const bad: Array<[unknown, string]> = [
      [undefined, 'acmeCrm("crm") requires an options object.'],
      [{ purpose: "   " }, 'acmeCrm("crm") requires a non-empty purpose'],
      [{ purpose: 7 }, 'acmeCrm("crm") requires a non-empty purpose'],
      [{ purpose: "Sales", title: " " }, "title to be a non-empty string"],
      [{ purpose: "Sales", instructions: 3 }, "instructions to be a string"],
      [{ purpose: "Sales", authScope: "team" }, 'authScope to be "shared" or "personal"'],
    ];
    for (const [options, message] of bad) {
      expect(() => factory("crm", options as never)).toThrow(message);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("keeps a connector's caller identity when construction inherits from it rather than restamping it", () => {
    const frozen = Object.freeze(tagCallerIdentity(stub("crm")));
    const built = sample(vi.fn(() => frozen)).factory("crm", { purpose: "Sales" });
    expect(built).not.toBe(frozen);
    expect(Object.getPrototypeOf(built)).toBe(frozen);
    expect(usesCallerIdentity(built)).toBe(true);
    const untagged = Object.freeze(stub("crm"));
    const plain = sample(vi.fn(() => untagged)).factory("crm", { purpose: "Sales" });
    expect(Object.getPrototypeOf(plain)).toBe(untagged);
    expect(usesCallerIdentity(plain)).toBe(false);
  });

  it("refuses a create that returns a connector under another id", () => {
    const { factory } = sample(vi.fn(() => stub("other")));
    expect(() => factory("crm", { purpose: "Sales" })).toThrow('create() must return a connector with id "crm"');
  });
});

describe("a maintained provider's definition", () => {
  it("INV-11: stays a frozen copy on a frozen factory, unmoved by later changes to the caller's objects", () => {
    const blockKeys = ["api"];
    const skill = {
      content: "Resolve ids.\n\n<!-- when: api -->\nPage with cursors.\n<!-- end -->",
      instructionsHeading: "Notes",
      fragments: { conventions: "- Page with cursors." },
    };
    const bundle = { baselineGzip: 17, note: "reviewed" };
    const verdicts: Record<string, "read" | "write"> = { "GET /items": "read" };
    const kit = {
      operations: ["GET /items"],
      hatch: { name: "acme_request", verdicts },
      errors: { unknownId: "not_found" as const, provesAbsence: true, conflicts: ["a stale version"] },
    };
    const guides: string[] = [];
    const factory = defineProvider<ProviderOptions>({
      name: "acme",
      title: "Acme",
      kind: "api",
      skill,
      bundle,
      kit,
      blocks: { keys: blockKeys, select: () => ["api"] },
      options: optionsOf<ProviderOptions>()(PROVIDER_COMMON),
      create(id, _options, provider) {
        guides.push(provider.usageGuide({ context: [] }).content);
        return stub(id);
      },
    });
    const { definition } = factory;
    expect(() => Object.assign(factory, { definition: {} })).toThrow(TypeError);
    expect(factory.definition).toBe(definition);
    for (const part of [
      factory,
      definition,
      definition.skill,
      definition.skill.fragments,
      definition.bundle,
      definition.blocks,
      definition.blocks!.keys,
      definition.kit,
      definition.kit!.operations,
      definition.kit!.hatch,
      definition.kit!.hatch!.verdicts,
      definition.kit!.errors,
      definition.kit!.errors!.conflicts,
    ]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    skill.content = "Changed.";
    bundle.baselineGzip = 99;
    blockKeys.push("hosted");
    kit.operations.push("POST /items");
    verdicts["GET /items"] = "write";
    kit.errors.conflicts.push("a deleted parent");
    expect(definition.skill.content).toBe("Resolve ids.\n\n<!-- when: api -->\nPage with cursors.\n<!-- end -->");
    expect(definition.bundle).toEqual({ baselineGzip: 17, note: "reviewed" });
    expect(definition.blocks!.keys).toEqual(["api"]);
    expect(definition.kit).toEqual({
      operations: ["GET /items"],
      hatch: { name: "acme_request", verdicts: { "GET /items": "read" } },
      errors: { unknownId: "not_found", provesAbsence: true, conflicts: ["a stale version"] },
    });
    factory("crm", { purpose: "Sales" });
    expect(guides).toEqual(["# Acme usage\n\nResolve ids.\n\nPage with cursors.\n"]);
  });

  it("INV-11: words every construction refusal as <factory>(<id>) requires …, keeping the error's own class", () => {
    const refusalOf = (run: () => unknown): unknown => {
      try {
        run();
      } catch (error) {
        return error;
      }
      throw new Error("Expected a construction refusal.");
    };
    const failing = (error: unknown) =>
      sample(
        vi.fn((): Connector => {
          throw error;
        }),
      ).factory;
    const invalid = refusalOf(() => sample().factory("crm", { purpose: "Sales", readOnly: "yes" } as never));
    expect(invalid).toBeInstanceOf(ConfigError);
    expect((invalid as Error).message).toBe('acmeCrm("crm") requires readOnly to be a boolean.');
    for (const [error, message] of [
      [new RangeError("acmeCrm() declares two regions."), "a consistent declaration of two regions."],
      [new RangeError('acmeCrm("crm") requires a token.'), "a token."],
      [new RangeError('acmeCrm("crm").region must be "us" or "eu".'), 'region to be "us" or "eu".'],
      [new RangeError("must be signed in."), "signed in."],
    ] as const) {
      const refusal = refusalOf(() => failing(error)("crm", { purpose: "Sales" }));
      expect(refusal).toBe(error);
      expect(error.message).toBe(`acmeCrm("crm") requires ${message}`);
    }
    const thrown = { reason: "not an Error" };
    expect(refusalOf(() => failing(thrown)("crm", { purpose: "Sales" }))).toBe(thrown);
  });
});

describe("stamping the connector a provider's create built", () => {
  const BASE = "https://connecta.test";
  const TOOLS = [{ name: "read", inputSchema: { type: "object" as const }, annotations: { readOnlyHint: true } }];
  const FACTS = { readOnly: true, account: { product: "Acme", label: "Work" }, members: ["bob", "agent:assistant"] };
  type Fact = "readOnly" | "account" | "members";

  function stamping(build: (id: string) => Connector) {
    let built: Connector | undefined;
    const factory = defineProvider<ProviderOptions>({
      name: "acme-crm",
      title: "Acme CRM",
      kind: "api",
      skill: SKILL,
      options: optionsOf<ProviderOptions>()(PROVIDER_COMMON),
      create: (id) => (built = build(id)),
    });
    return (options: Partial<ProviderOptions> = {}) => {
      const connector = factory("crm", { purpose: "Sales", ...options });
      return { connector, built: built! };
    };
  }

  class Native implements Connector {
    readonly #tools = TOOLS;
    constructor(
      readonly id: string,
      fixed: Partial<Record<Fact, unknown>> = {},
    ) {
      for (const [key, value] of Object.entries(fixed)) Object.defineProperty(this, key, { value, enumerable: true });
    }
    async listTools() {
      return this.#tools;
    }
    async callTool() {
      return [];
    }
    describe() {
      return { optionSources: { region: "config" as const }, source: { kind: "custom" as const } };
    }
  }

  const factsOf = (connector: Connector) => ({
    readOnly: connector.readOnly,
    account: connector.account,
    members: connector.members,
  });

  it("INV-11: stamps the connector itself, so its methods keep their receiver, with frozen copies of its facts", async () => {
    const { connector, built } = stamping((id) => new Native(id))(FACTS);
    expect(connector).toBe(built);
    expect(await connector.listTools(connectorContext())).toBe(TOOLS);
    expect(factsOf(connector)).toEqual(FACTS);
    expect(connector.account).not.toBe(FACTS.account);
    expect(connector.members).not.toBe(FACTS.members);
    expect(Object.isFrozen(connector.account)).toBe(true);
    expect(Object.isFrozen(connector.members)).toBe(true);
    expect(connector.describe!()).toEqual({
      optionSources: { region: "config" },
      source: { kind: "custom", provider: "acme-crm" },
    });

    const fixed = { readOnly: false, account: { product: "Acme", label: "Home" }, members: ["carol"] };
    const unset = stamping((id) => new Native(id, fixed))();
    expect(unset.connector).toBe(unset.built);
    expect(await unset.connector.listTools(connectorContext())).toBe(TOOLS);
    expect(factsOf(unset.connector)).toEqual(fixed);

    const described = stamping((id) => stub(id))(FACTS).connector;
    expect(described.describe!()).toEqual({ source: { kind: "custom", provider: "acme-crm" } });
    expect(factsOf(described)).toEqual(FACTS);
  });

  it.each<[string, (decorator: Connector) => void]>([
    ["is not extensible", (decorator) => Object.preventExtensions(decorator)],
    [
      "fixes its own describe",
      (decorator) => Object.defineProperty(decorator, "describe", { value: () => ({ source: { kind: "custom" } }) }),
    ],
    ["fixes its own readOnly", (decorator) => Object.defineProperty(decorator, "readOnly", { value: false })],
    [
      "fixes its own account",
      (decorator) => Object.defineProperty(decorator, "account", { value: { product: "Acme", label: "Home" } }),
    ],
    ["fixes its own members", (decorator) => Object.defineProperty(decorator, "members", { value: ["carol"] })],
  ])(
    "INV-11: inherits from a connector that %s, keeping the id and methods it inherits itself",
    async (_label, fix) => {
      const base = { id: "crm", listTools: async () => TOOLS, callTool: async () => [] };
      const { connector, built } = stamping(() => {
        const decorator = Object.create(base) as Connector;
        fix(decorator);
        return decorator;
      })(FACTS);
      const before = { ...factsOf(built), describe: built.describe?.() };
      expect(connector).not.toBe(built);
      expect(connector.id).toBe("crm");
      expect(await connector.listTools(connectorContext())).toBe(TOOLS);
      expect(factsOf(connector)).toEqual(FACTS);
      expect(connector.describe!().source).toEqual({ kind: "custom", provider: "acme-crm" });
      expect({ ...factsOf(built), describe: built.describe?.() }).toEqual(before);
      expect(before.describe?.source.provider).toBeUndefined();
    },
  );

  it("INV-9: an inheriting stamp of an api() connector still owns its calls, so a write it proved unsent is failed", async () => {
    const lookup = guardedFetch({
      provider: "Tickets",
      baseUrl: "https://tickets.test",
      authenticate: () => ({}),
      maxResponseBytes: 1024,
      fetch: async () => Response.json({}),
    });
    const stamp = stamping((id) =>
      Object.freeze(
        tracksEveryRequest(
          api(id, {
            tools: [
              {
                name: "send",
                description: "Look up, then send",
                annotations: { readOnlyHint: false },
                handler: async (_args, c) => {
                  await lookup(
                    { method: "GET", path: "/items", auxiliary: true, classification: "read" },
                    c,
                    () => null,
                  );
                  throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
                },
              },
            ],
          }),
        ),
      ),
    );
    const { connector, built } = stamp();
    expect(Object.getPrototypeOf(connector)).toBe(built);
    const registry = makeRegistry([connector]);
    const served = await new InvocationService(registry, new CatalogService(registry, BASE)).invoke(
      "crm.send",
      {},
      { source: "call_destructive_tool" },
    );
    expect(served.ok).toBe(false);
    expect(classifyWriteOutcome(served)).toBe("failed");
  });
});
