import { describe, expect, it } from "vitest";
import {
  boundedEchoText,
  clampedRecordName,
  classifyCallError,
  ConnectorCallError,
  echoedCallArgs,
  framingError,
  networkErrorCode,
  retryVerdictOf,
  unavailableCallError,
} from "../src/errors.js";
import type { JsonSchema } from "../src/types.js";
import { PRIVATE_MARKER } from "./fixtures/private-arguments.js";

describe("sensitive argument echoes", () => {
  it("fails closed on schema traversal limits (INV-5)", () => {
    let schema: JsonSchema = { writeOnly: true };
    let args: unknown = PRIVATE_MARKER;
    for (let i = 0; i < 40; i++) {
      schema = { properties: { child: schema } };
      args = { child: args };
    }
    expect(echoedCallArgs(args, schema)).toEqual({ argsRedacted: true });
    const wide = { properties: Object.fromEntries(Array.from({ length: 2100 }, (_, i) => [String(i), {}])) };
    expect(echoedCallArgs({ secret: PRIVATE_MARKER }, wide)).toEqual({ argsRedacted: true });
  });

  it("compiles a schema up to 32 levels deep and 2,048 subschemas, and withholds the whole echo one past either (INV-5)", () => {
    const nested = (levels: number): JsonSchema => {
      let schema: JsonSchema = { writeOnly: true };
      for (let level = 0; level < levels; level++) schema = { properties: { child: schema } };
      return schema;
    };
    const shallow = { child: "public", other: "kept" };
    expect(echoedCallArgs(shallow, nested(32))).toEqual({ args: shallow });
    expect(echoedCallArgs(shallow, nested(33))).toEqual({ argsRedacted: true });
    const wide = (subschemas: number) => ({
      properties: Object.fromEntries(Array.from({ length: subschemas - 1 }, (_, i) => [`p${i}`, {}])),
    });
    const args = { p0: "public", p1: "kept" };
    expect(echoedCallArgs(args, wide(2048))).toEqual({ args });
    expect(echoedCallArgs(args, wide(2049))).toEqual({ argsRedacted: true });
  });

  it("refuses the whole echo when an applicator it does not evaluate holds a private or unresolved subschema, and keeps a public one (INV-5)", () => {
    const secret = { type: "string", writeOnly: true };
    const unresolved = { $ref: "#/$defs/missing" };
    const args = { label: "public", note: "kept" };
    const applicators: [string, (inner: object) => JsonSchema][] = [
      ["additionalProperties", (inner) => ({ additionalProperties: inner })],
      ["unevaluatedProperties", (inner) => ({ unevaluatedProperties: inner })],
      ["unevaluatedItems", (inner) => ({ unevaluatedItems: inner })],
      ["contains", (inner) => ({ contains: inner })],
      ["not", (inner) => ({ not: inner })],
      ["if", (inner) => ({ if: inner })],
      // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword, not a promise method.
      ["then", (inner) => ({ then: inner })],
      ["else", (inner) => ({ else: inner })],
      ["patternProperties", (inner) => ({ patternProperties: { "^x": inner } })],
      ["dependentSchemas", (inner) => ({ dependentSchemas: { label: inner } })],
      ["dependencies", (inner) => ({ dependencies: { label: inner } })],
    ];
    for (const [keyword, at] of applicators) {
      expect(echoedCallArgs(args, { type: "object", ...at({ type: "string" }) }), keyword).toEqual({ args });
      expect(echoedCallArgs(args, { type: "object", ...at(secret) }), keyword).toEqual({ argsRedacted: true });
      expect(echoedCallArgs(args, { type: "object", ...at(unresolved) }), keyword).toEqual({ argsRedacted: true });
      expect(
        echoedCallArgs(args, { type: "object", ...at({ properties: { label: { $ref: "#/$defs/missing" } } }) }),
        keyword,
      ).toEqual({ argsRedacted: true });
    }
    expect(echoedCallArgs(args, { type: "object", dependencies: { label: ["note"] } })).toEqual({ args });
  });

  it("treats an alternative that spells out its public tuple prefixes as the same sensitivity (INV-5)", () => {
    const secret = { type: "string", writeOnly: true };
    const entry = { properties: { label: {}, password: secret } };
    const args = { target: "t", password: PRIVATE_MARKER, entries: [{ label: "a", password: PRIVATE_MARKER }] };
    const echo = { args: { target: "t", entries: [{ label: "a" }] }, argsRedacted: true };
    for (const keyword of ["oneOf", "anyOf"]) {
      const spelled = { properties: { password: secret, entries: { prefixItems: [entry, entry], items: entry } } };
      const plain = { properties: { password: secret, entries: { items: entry } } };
      expect(echoedCallArgs(args, { [keyword]: [plain, spelled] }), keyword).toEqual(echo);
      const publicPrefix = { properties: { password: secret, entries: { prefixItems: [{}], items: entry } } };
      const publicItems = { properties: { password: secret, entries: { prefixItems: [{}, {}] } } };
      expect(echoedCallArgs(args, { [keyword]: [publicItems, { properties: { password: secret } }] }), keyword).toEqual(
        {
          args: { target: "t", entries: args.entries },
          argsRedacted: true,
        },
      );
      expect(echoedCallArgs(args, { [keyword]: [plain, publicPrefix] }), keyword).toEqual({ argsRedacted: true });
    }
  });

  it("omits a whole array rather than one private element, so no later element moves into its index (INV-5)", () => {
    const schema = {
      properties: {
        pair: { prefixItems: [{ type: "string" }, { type: "string", writeOnly: true }, { type: "string" }] },
      },
    };
    expect(echoedCallArgs({ target: "t", pair: ["first", PRIVATE_MARKER, "third"] }, schema)).toEqual({
      args: { target: "t" },
      argsRedacted: true,
    });
    expect(echoedCallArgs({ target: "t", pair: ["first"] }, schema)).toEqual({
      args: { target: "t", pair: ["first"] },
    });
  });

  it("withholds the whole echo when it cannot place a schema's sensitivity, and reads pointer escapes in order (INV-5)", () => {
    const secret = { type: "string", writeOnly: true };
    const args = { first: PRIVATE_MARKER, second: PRIVATE_MARKER, label: "public" };
    expect(
      echoedCallArgs(args, {
        $defs: { "a~1b": secret, "a/b": { type: "string" } },
        properties: { first: { $ref: "#/$defs/a~01b" }, second: secret },
      }),
    ).toEqual({ args: { label: "public" }, argsRedacted: true });
    for (const schema of [
      { properties: { first: secret, second: secret, label: { $id: "urn:connecta-test:nested", type: "string" } } },
      { properties: { first: secret, second: secret, label: { $recursiveRef: "#" } } },
      { properties: { first: secret, second: secret, label: { prefixItems: [{}], items: [{}] } } },
      { properties: { first: { $ref: "#/__proto__" }, second: secret } },
      { properties: [secret] },
      { allOf: [], properties: { first: secret } },
    ])
      expect(echoedCallArgs(args, schema as JsonSchema), JSON.stringify(schema)).toEqual({ argsRedacted: true });
  });

  it("keeps public-only alternative and dynamic-property schemas intact (INV-5)", () => {
    const schema = {
      oneOf: [{ properties: { mode: { const: "one" } } }, { properties: { mode: { const: "two" } } }],
      patternProperties: { ".*": { type: "string" } },
      additionalProperties: { type: "string" },
    };
    const args = { mode: "one", public: "value" };
    expect(echoedCallArgs(args, schema)).toEqual({ args });
  });
  it("preserves JSON serialization of public values in partial snapshots (INV-5)", () => {
    const date = new Date("2026-01-01T00:00:00Z");
    expect(echoedCallArgs({ date }, {})).toEqual({ args: { date: date.toJSON() } });
    expect(
      echoedCallArgs(
        { config: { date, password: "private" } },
        { properties: { config: { properties: { password: { writeOnly: true } } } } },
      ),
    ).toEqual({ args: { config: { date: date.toJSON() } }, argsRedacted: true });
  });

  it("keeps complete public echoes and snapshots partial echoes (INV-5, INV-9)", () => {
    const schema = { properties: { public: { writeOnly: false }, private: { writeOnly: true } } };
    expect(echoedCallArgs({ public: "original" }, schema)).toEqual({ args: { public: "original" } });
    const args = { public: "original", private: "secret" };
    const echoed = echoedCallArgs(args, schema);
    args.public = "mutated";
    expect(echoed).toEqual({ args: { public: "original" }, argsRedacted: true });
    expect(echoedCallArgs({ ...args, public: "x".repeat(600) }, schema)).toEqual({ argsRedacted: true });
  });
});

describe("echo budget", () => {
  it("caller text and caller arguments each echo at most 512 bytes", () => {
    const fits = "a".repeat(512);
    expect(boundedEchoText(fits)).toBe(fits);
    expect(boundedEchoText(`${fits} b`)).toBe(`${fits}…`);
    const argsAt = (bytes: number) => ({ s: "x".repeat(bytes - '{"s":""}'.length) });
    expect(echoedCallArgs(argsAt(512))).toEqual({ args: argsAt(512) });
    expect(echoedCallArgs(argsAt(513))).toEqual({});
  });
});

describe("an unknown write outcome is never retryable (INV-9)", () => {
  it("the constructor refuses writeOutcome unknown unless retryable is false", () => {
    // @ts-expect-error a write whose outcome is unknown cannot be retryable
    void new ConnectorCallError("unavailable", "x", { retryable: true, writeOutcome: "unknown" });
    // @ts-expect-error an omitted retryable would default to the code's verdict
    void new ConnectorCallError("unavailable", "x", { writeOutcome: "unknown" });
    const unknown = new ConnectorCallError("unavailable", "x", { retryable: false, writeOutcome: "unknown" });
    expect(unknown).toMatchObject({ retryable: false, writeOutcome: "unknown" });
  });

  it("a rewrap drops the retry flag of an untyped unknown outcome and keeps a known one's", () => {
    const untyped = new ConnectorCallError("unavailable", "x", { retryable: true, writeOutcome: "unknown" } as never);
    expect(retryVerdictOf(untyped)).toEqual({ retryable: false, writeOutcome: "unknown" });
    expect(retryVerdictOf(new ConnectorCallError("unavailable", "x"))).toEqual({ retryable: true });
    expect(retryVerdictOf(new ConnectorCallError("not_found", "x"))).toEqual({ retryable: false });
  });
});

describe("unavailableCallError", () => {
  it("keeps the errno and origin and drops the runtime's error (#695)", () => {
    const runtime = new TypeError("fetch failed https://h.example/p?token=secret", {
      cause: { code: "ECONNRESET", message: "secret" },
    });
    const error = unavailableCallError(runtime, "https://h.example/p?token=secret");
    expect(error.cause).toBeUndefined();
    expect(error.details).toEqual({ host: "https://h.example", code: "ECONNRESET" });
    expect(JSON.stringify(classifyCallError(error))).not.toContain("secret");
  });

  it("keeps only the request's own abort reason as cause", () => {
    const controller = new AbortController();
    const reason = new Error("owner left");
    controller.abort(reason);
    expect(unavailableCallError(reason, undefined, undefined, controller.signal).cause).toBe(reason);
    expect(unavailableCallError(new Error("other"), undefined, undefined, controller.signal).cause).toBeUndefined();
    expect(unavailableCallError(reason).cause).toBeUndefined();
  });
});

describe("classifyCallError", () => {
  it("treats a typed error as authoritative — no message sniffing", () => {
    const details = classifyCallError(new ConnectorCallError("invalid_args", 'invalid field: "timeout"'));
    expect(details).toEqual({
      code: "invalid_args",
      message: 'invalid field: "timeout"',
      retryable: false,
    });
  });

  it("bounds validation issue count and fields in the typed constructor", () => {
    const details = classifyCallError(
      new ConnectorCallError("invalid_args", "invalid", {
        validation: {
          issues: Array.from({ length: 10 }, (_, index) => ({
            path: `/${"p".repeat(300)}${index}`,
            code: "c".repeat(100),
            expected: "e".repeat(300),
            received: "r".repeat(100),
          })),
        },
      }),
    );
    expect(details.validation?.truncated).toBe(true);
    expect(details.validation?.issues.length).toBeLessThanOrEqual(8);
    expect(new TextEncoder().encode(JSON.stringify(details.validation)).length).toBeLessThanOrEqual(4096);
    expect(details.validation?.issues[0]?.path.length).toBeLessThanOrEqual(256);
    expect(details.validation?.issues[0]?.expected.length).toBeLessThanOrEqual(256);
    expect(details.validation?.issues[0]?.received?.length).toBeLessThanOrEqual(64);
    expect(details.validation?.issues[0]).not.toHaveProperty("code");
    expect(details).not.toHaveProperty("repair");
  });

  it("INV-6: untyped prose never decides code or retryability", () => {
    expect(classifyCallError(new Error("request timed out"))).toMatchObject({
      code: "connector_call_failed",
      retryable: false,
    });
    expect(classifyCallError(new Error("HTTP 503"))).toMatchObject({
      code: "connector_call_failed",
      retryable: false,
    });
    expect(classifyCallError(new Error("no such record"))).toMatchObject({
      code: "connector_call_failed",
      retryable: false,
    });
  });
});

describe("framingError", () => {
  it("pins the policy codes non-retryable however the address reads", () => {
    for (const code of [
      "unknown_address",
      "unknown_tool",
      "ambiguous_tool_alias",
      "destructive_tool_requires_approval",
      "result_processing_failed",
    ] as const) {
      expect(framingError(code, `Unknown address "temporary-503-service.read"`)).toEqual({
        code,
        message: 'Unknown address "temporary-503-service.read"',
        retryable: false,
      });
    }
  });
});

describe("unavailable diagnostics", () => {
  it("sanitizes and forwards only bounded origin and runtime code fields", () => {
    const error = new ConnectorCallError("unavailable", "unreachable", {
      details: { host: "https://user:password@example.com:8443/private?q=secret#fragment", code: "ECONNREFUSED" },
    });
    expect(classifyCallError(error)).toEqual({
      code: "unavailable",
      message: "unreachable",
      retryable: true,
      details: { host: "https://example.com:8443", code: "ECONNREFUSED" },
    });
  });

  it("drops oversized and opaque origins instead of clipping them", () => {
    for (const host of ["https://" + "a".repeat(254) + ".test/private", "data:text/plain,secret", "file:///private"]) {
      expect(
        classifyCallError(
          new ConnectorCallError("unavailable", "x", {
            details: { host, code: "timeout" },
          }),
        ),
      ).toHaveProperty("details", { code: "timeout" });
    }
  });
});

it("reads runtime codes without consulting messages or unstructured causes", () => {
  expect(networkErrorCode(Object.assign(new Error("private"), { code: "ECONNRESET" }))).toBe("ECONNRESET");
  expect(networkErrorCode(new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }))).toBe(
    "UND_ERR_CONNECT_TIMEOUT",
  );
  expect(networkErrorCode(new DOMException("deadline", "TimeoutError"))).toBe("timeout");
  for (const error of [
    new Error("ECONNREFUSED timeout"),
    new Error("fetch failed", { cause: "ENOTFOUND" }),
    { code: "https://secret/private" },
  ]) {
    expect(networkErrorCode(error)).toBeUndefined();
  }
});

it("INV-6: runtime facts classify transport errors independently of prose", () => {
  for (const message of ["safe", "timeout temporarily rate limit 429 503"]) {
    expect(classifyCallError(Object.assign(new Error(message), { code: "ECONNRESET" }))).toMatchObject({
      code: "unavailable",
      retryable: true,
    });
    expect(classifyCallError(Object.assign(new Error(message), { code: "ETIMEDOUT" }))).toMatchObject({
      code: "timeout",
      retryable: true,
    });
    expect(classifyCallError(new Error(message))).toMatchObject({ code: "connector_call_failed", retryable: false });
  }
});

describe("clampedRecordName", () => {
  it("cuts on a character boundary, never inside a multi-byte character", () => {
    const clamped = clampedRecordName(`a${"é".repeat(100)}`, 128);
    expect(clamped).toBe(`a${"é".repeat(63)}…`);
    expect(clamped).not.toContain("\uFFFD");
  });
});

describe("ConnectorCallError bounds", () => {
  it("keeps at most 20 whole conflict entries, dropping a long name or a non-whole or negative number whole", () => {
    const longest = "k".repeat(128);
    const current: Record<string, number> = { negative: -1, fraction: 1.5, ["k".repeat(129)]: 1, [longest]: 2 };
    for (let index = 0; index < 25; index++) current[`v${index}`] = index;
    const kept = new ConnectorCallError("conflict", "Changed first", { current }).current;
    expect(kept).toEqual({
      [longest]: 2,
      ...Object.fromEntries(Array.from({ length: 19 }, (_, index) => [`v${index}`, index])),
    });
  });

  it("keeps a retry wait only as whole non-negative milliseconds", () => {
    const wait = (retryAfterMs: number) =>
      new ConnectorCallError("rate_limited", "Slow down", { retryAfterMs }).retryAfterMs;
    expect(wait(1_500.7)).toBe(1_500);
    expect(wait(0)).toBe(0);
    expect(wait(-5)).toBeUndefined();
    expect(wait(Number.POSITIVE_INFINITY)).toBeUndefined();
  });

  it("drops accepted keys before the example or a finding to fit 4 KiB", () => {
    const issues = [
      { path: "/a", expected: "string" },
      { path: "/b", expected: "number" },
    ];
    const validation = new ConnectorCallError("invalid_args", "Bad arguments", {
      validation: {
        issues,
        acceptedKeys: Array.from({ length: 600 }, (_, index) => `key_${index}`),
        example: { a: "x", b: 1 },
      },
    }).validation;
    expect(validation).toEqual({ issues, example: { a: "x", b: 1 }, truncated: true });
  });

  it("drops trailing findings whole once the optional detail is gone and the envelope still exceeds 4 KiB", () => {
    const issues = Array.from({ length: 8 }, (_, index) => ({
      path: `/${index}`.padEnd(256, "p"),
      expected: "e".repeat(256),
      received: "r".repeat(64),
    }));
    const validation = new ConnectorCallError("invalid_args", "Bad arguments", { validation: { issues } }).validation!;
    expect(validation.truncated).toBe(true);
    expect(validation.issues.length).toBeGreaterThan(0);
    expect(validation.issues.length).toBeLessThan(issues.length);
    expect(validation.issues).toEqual(issues.slice(0, validation.issues.length));
    expect(new TextEncoder().encode(JSON.stringify(validation)).length).toBeLessThanOrEqual(4_096);
  });
});
