import { describe, expect, it } from "vitest";
import { ConfigError, keys, readPlain, variants } from "../src/config-schema.js";
import { api, remoteMcp } from "../src/index.js";
import { stripe } from "../src/providers/stripe/index.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { Connector, ConnectorContext } from "../src/types.js";
import { operatorUi } from "../src/ui.js";

const SECRET = "SENTINEL-getter-text";
const tool = {
  name: "read",
  description: "Read a thing.",
  annotations: { readOnlyHint: true, vendorHint: "kept" },
  handler: () => null,
};
const loose = <T>(value: unknown) => value as T;

describe("built-in factory options", () => {
  it.each([
    ["api() top level", () => api("crm", loose({ tools: [tool], maxResultByte: 10 })), 'api("crm").maxResultByte'],
    [
      "remoteMcp() headers auth",
      () =>
        remoteMcp(
          "docs",
          loose({
            url: "https://mcp.example/mcp",
            auth: { type: "headers", header: { "X-Key": "k" } },
          }),
        ),
      'remoteMcp("docs").auth.header',
    ],
    [
      "a provider's other auth case",
      () => stripe("billing", loose({ purpose: "Revenue", auth: { type: "oauth" }, mode: "sandbox" })),
      'stripe("billing").mode',
    ],
    ["operatorUi()", () => operatorUi(loose({ brandng: {} })), "operatorUi().brandng"],
  ] as const)("INV-11: refuses an unknown option in %s with its path", (_, build, path) => {
    expect(build).toThrow(`Unknown option: ${path}.`);
  });

  it("INV-11: refuses an accessor in factory options without running it", () => {
    let reads = 0;
    const options = Object.defineProperty({ tools: [tool] }, "maxResultBytes", {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error(SECRET);
      },
    });
    let error: unknown;
    try {
      api("crm", options);
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toContain('api("crm").maxResultBytes must be a plain value, not a getter or setter.');
    expect(String(error)).not.toContain(SECRET);
    expect(reads).toBe(0);
  });

  it("INV-11: refuses an api() oauth accessor before choosing a grant from it", () => {
    let reads = 0;
    const options = Object.defineProperty({ tools: [tool] }, "oauth", {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error(SECRET);
      },
    });
    expect(() => api("crm", options)).toThrow('api("crm").oauth must be a plain value, not a getter or setter.');
    expect(reads).toBe(0);
  });
});

describe("discriminated factory options", () => {
  it("INV-11: selects the default case when the discriminant is omitted", () => {
    const field = variants("type", { first: keys("type", "alpha"), second: keys("type", "beta") }, "first");
    expect(readPlain({ alpha: 1 }, "options", field).unknown).toEqual([]);
    expect(readPlain({ beta: 1 }, "options", field).unknown).toEqual(["options.beta"]);
    expect(readPlain({ type: "second", beta: 1 }, "options", field).unknown).toEqual([]);
  });

  const url = "https://mcp.example/mcp";
  const headers = { "X-Key": SECRET };
  const MCP_AUTH = '"request", "caller", "headers", "credential", "oauth"';
  const STRIPE_AUTH = '"apiKey"';

  it.each([
    [
      "remoteMcp() auth with an unknown type",
      () =>
        remoteMcp(
          "docs",
          loose({
            url,
            auth: { type: "header", headers, maxResultByte: 1 },
          }),
        ),
      `remoteMcp("docs").auth.type must be one of ${MCP_AUTH}.`,
    ],
    [
      "remoteMcp() auth without a type",
      () => remoteMcp("docs", loose({ url, auth: { headers } })),
      `remoteMcp("docs").auth.type is required: one of ${MCP_AUTH}.`,
    ],
    [
      "a provider's required auth when omitted",
      () => stripe("billing", loose({ purpose: "Revenue" })),
      `stripe("billing") requires auth.type is required: one of ${STRIPE_AUTH}.`,
    ],
  ] as const)("INV-11: refuses %s with its path and valid values", (_, build, message) => {
    let error: unknown;
    try {
      build();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect(String(error)).toContain(message);
    expect(String(error)).not.toContain(SECRET);
  });

  it("INV-11: refuses an accessor discriminant without running it", () => {
    let reads = 0;
    const auth = Object.defineProperty({ headers }, "type", {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error(SECRET);
      },
    });
    expect(() => remoteMcp("docs", loose({ url, auth }))).toThrow(
      'remoteMcp("docs").auth.type must be a plain value, not a getter or setter.',
    );
    expect(reads).toBe(0);
  });
});

describe("factory options read as plain data", () => {
  it.each([
    [
      "an array",
      () => remoteMcp("docs", loose([{ url: "https://mcp.example/mcp" }])),
      'remoteMcp("docs") must be an object.',
    ],
    [
      "a class instance",
      () =>
        remoteMcp(
          "docs",
          loose(
            new (class {
              url = "https://mcp.example/mcp";
            })(),
          ),
        ),
      'remoteMcp("docs") must be a plain object.',
    ],
  ] as const)("INV-11: refuses %s where plain options belong, by path", (_, build, message) => {
    expect(build).toThrow(message);
  });

  it("INV-11: refuses a tool whose prototype chain cannot be inspected, by path and without the trap's text", () => {
    const prototype = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error(SECRET);
        },
      },
    );
    const instance = Object.assign(Object.create(prototype) as object, { ...tool });
    let error: unknown;
    try {
      api("crm", loose({ tools: [instance] }));
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toMatch(/api\("crm"\)\.tools\[0\]\.\w+ could not be read as plain configuration\./);
    expect(String(error)).not.toContain(SECRET);
  });

  it("INV-11: refuses an inherited accessor where a tool declares a key, without running it", () => {
    let reads = 0;
    class Reader {
      readonly name = "read";
      readonly description = "Read a thing.";
      readonly annotations = { readOnlyHint: true };
      get handler() {
        reads += 1;
        return () => null;
      }
    }
    expect(() => api("crm", loose({ tools: [new Reader()] }))).toThrow(
      'api("crm").tools[0].handler must be a plain value, not a getter or setter.',
    );
    expect(reads).toBe(0);
  });

  it("INV-11: refuses options whose inspection throws, by path and without the trap's text", () => {
    const revocable = Proxy.revocable({ url: "https://mcp.example/mcp" }, {});
    revocable.revoke();
    const cases = [
      [
        () =>
          remoteMcp(
            "docs",
            loose(
              new Proxy(
                {},
                {
                  ownKeys() {
                    throw new Error(SECRET);
                  },
                },
              ),
            ),
          ),
        'remoteMcp("docs")',
      ],
      [() => remoteMcp("docs", loose(revocable.proxy)), 'remoteMcp("docs")'],
      [
        () =>
          remoteMcp(
            "docs",
            loose({
              url: "https://mcp.example/mcp",
              auth: new Proxy(
                { type: "headers" },
                {
                  getOwnPropertyDescriptor() {
                    throw new Error(SECRET);
                  },
                },
              ),
            }),
          ),
        'remoteMcp("docs").auth',
      ],
    ] as const;
    for (const [build, path] of cases) {
      let error: unknown;
      try {
        build();
      } catch (caught) {
        error = caught;
      }
      expect(String(error)).toContain(`${path} could not be read as plain configuration.`);
      expect(String(error)).not.toContain(SECRET);
    }
  });
});

describe("factory options keep behaviour in place", () => {
  const ctx = loose<ConnectorContext>({
    storage: memoryStorage(),
    logger: console,
    baseUrl: "https://connecta.example",
  });
  const call = (connector: Connector, name = "read") => connector.callTool!(name, {}, ctx);
  const annotations = { readOnlyHint: true };

  it("INV-11: keeps the receiver of an own handler that reads private fields", async () => {
    class Counter {
      #count = 41;
      readonly name = "read";
      readonly description = "Count a thing.";
      readonly annotations = annotations;
      readonly handler: () => number;
      constructor() {
        this.handler = function (this: Counter) {
          return ++this.#count;
        };
      }
    }
    await expect(call(api("crm", { tools: [new Counter()] }))).resolves.toBe(42);
  });
});

describe("factory string maps read as plain data", () => {
  const getter = (counter: { reads: number }) => ({
    enumerable: true,
    get() {
      counter.reads += 1;
      throw new Error(SECRET);
    },
  });

  it.each([
    [
      "remoteMcp() headers",
      (map: object) =>
        remoteMcp(
          "docs",
          loose({
            url: "https://mcp.example/mcp",
            auth: { type: "headers", headers: map },
          }),
        ),
      'remoteMcp("docs").auth.headers.prompt',
    ],
  ] as const)("INV-11: refuses an accessor or a non-string in %s by path, unrun and unechoed", (_, build, path) => {
    const counter = { reads: 0 };
    let error: unknown;
    try {
      build(Object.defineProperty({}, "prompt", getter(counter)));
    } catch (caught) {
      error = caught;
    }
    const relation = " must be ";
    expect(String(error)).toContain(`${path}${relation}a plain value, not a getter or setter.`);
    expect(String(error)).not.toContain(SECRET);
    expect(counter.reads).toBe(0);
    expect(() => build({ prompt: { toString: () => SECRET } })).toThrow(`${path}${relation}a string.`);
    try {
      build({ prompt: { toString: () => SECRET } });
    } catch (caught) {
      expect(String(caught)).not.toContain(SECRET);
    }
  });
});
