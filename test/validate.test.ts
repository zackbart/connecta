import { describe, expect, it } from "vitest";
import { ConnectorCallError } from "../src/errors.js";
import type { JsonSchema } from "../src/types.js";
import { compileValidator, normalizeToolInput, schemaExample, validateToolInput } from "../src/validate.js";
import { spyLogger } from "./fixtures/misc.js";
import { silentLogger } from "./helpers.js";

const OPTS = { address: "acme.create_note", logger: silentLogger };

describe("validateToolInput", () => {
  it("returns structured missing, nested, and multiple findings without values", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: {
        title: { type: "string" },
        settings: {
          type: "object",
          properties: {
            enabled: { type: "boolean" },
            retries: { type: "integer" },
          },
          required: ["enabled", "retries"],
        },
      },
      required: ["title", "settings"],
    };
    const err = validateToolInput(
      schema,
      {
        settings: {
          enabled: "submitted-secret",
          retries: "also-secret",
        },
      },
      OPTS,
    );
    expect(err?.validation?.issues).toEqual([
      { path: "/title", expected: "string (required)", received: "missing" },
      { path: "/settings/enabled", expected: "boolean", received: "string" },
      { path: "/settings/retries", expected: "integer", received: "string" },
    ]);
    expect(err?.message).toBe(
      'Invalid arguments for "acme.create_note": /title: expected string (required), received missing; ' +
        "/settings/enabled: expected boolean, received string; /settings/retries: expected integer, received string",
    );
    expect(JSON.stringify(err?.validation)).not.toContain("submitted-secret");
    expect(JSON.stringify(err?.validation)).not.toContain("also-secret");
  });

  it("enforces a schema that is frozen throughout or only in part, and leaves it as it was", () => {
    const { logger, warnings } = spyLogger();
    const id = Object.freeze({ type: "string" });
    const partly = { type: "object", properties: { id }, required: ["id"] };
    const throughout = Object.freeze({
      type: "object",
      properties: Object.freeze({ id }),
      required: Object.freeze(["id"]),
    });
    for (const schema of [partly, throughout] as unknown as JsonSchema[]) {
      expect(validateToolInput(schema, { id: 5 }, { address: "crm.read_note", logger })?.code).toBe("invalid_args");
      expect(validateToolInput(schema, { id: "a" }, { address: "crm.read_note", logger })).toBeNull();
      expect(schemaExample(schema).example).toEqual({ id: "<id>" });
    }
    expect(warnings()).toEqual([]);
  });

  it("preserves independent enum and false-schema failures across allOf", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: { x: true },
      allOf: [{ properties: { x: { enum: ["A"] } } }, { properties: { x: false } }],
    };
    const err = validateToolInput(schema, { x: "B" }, OPTS);
    expect(err?.validation?.issues).toEqual([
      { path: "/x", expected: 'one of "A"', received: "string" },
      { path: "/x", expected: "absent: the inputSchema forbids this value" },
    ]);
    expect(err?.message).toContain('/x: expected one of "A", received string');
    expect(err?.message).not.toContain("False boolean schema");
  });

  it.each([
    [
      "a schema the validator cannot compile warns once and passes through",
      { $id: "urn:connecta-test:dup", type: "object", $defs: { clash: { $id: "urn:connecta-test:dup" } } },
      [{ anything: true }, { anything: true }],
      "acme.dup_id",
      false,
    ],
    [
      "a schema that only fails on first validate warns once and passes through",
      { type: "object", properties: { x: { $ref: "#/definitions/missing" } } },
      [{ x: 1 }, { x: 2 }],
      "acme.broken_ref",
      false,
    ],
    [
      "fail-closed: a schema that cannot compile yields invalid_args",
      {
        $id: "urn:connecta-test:failclosed-compile",
        type: "object",
        $defs: { clash: { $id: "urn:connecta-test:failclosed-compile" } },
      },
      [{ anything: true }],
      "acme.dup_id_strict",
      true,
    ],
    [
      "fail-closed: a schema that only fails on first validate yields invalid_args",
      { type: "object", properties: { x: { $ref: "#/definitions/missing" } } },
      [{ x: 1 }],
      "acme.broken_ref_strict",
      true,
    ],
  ] as const)("%s", (_name, schema, inputs, address, failClosed) => {
    const { logger, warn } = spyLogger();
    const results = inputs.map((input) =>
      validateToolInput(schema as JsonSchema, input, { address, logger, failClosed }),
    );
    if (!failClosed) {
      for (const result of results) expect(result).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]).toEqual([
        "[connecta] input schema unusable; arguments are not validated",
        { errorClass: "Error" },
      ]);
      return;
    }
    const err = results[0]!;
    expect(err).toBeInstanceOf(ConnectorCallError);
    expect(err.code).toBe("invalid_args");
    expect(err.retryable).toBe(false);
    expect(err.message).toContain(address);
    if (address === "acme.dup_id_strict") {
      expect(err.message).toContain("could not be evaluated");
    }
  });

  it("never recompiles a schema an earlier call could not compile into a working validator", () => {
    const schema = {
      $id: "urn:connecta-test:recompile",
      type: "object",
      $defs: { clash: { $id: "urn:connecta-test:recompile" } },
    } as JsonSchema;
    expect(validateToolInput(schema, {}, { address: "acme.recompile", logger: silentLogger })).toBeNull();
    expect(() => compileValidator(schema, { address: "acme.recompile" })).toThrow(
      "an earlier call could not evaluate it",
    );
  });

  it("INV-6: renders no schema literal when argument sensitivity cannot be resolved", () => {
    const properties = {
      c: { const: "const-SENTINEL" },
      p: { type: "string", pattern: "^pattern-SENTINEL$" },
    };
    const branchSensitive = {
      anyOf: [{ properties: { s: { writeOnly: true } } }, { properties: { t: { type: "string" } } }],
    };
    const resolved = validateToolInput({ type: "object", properties } as JsonSchema, { c: "x", p: "y" }, OPTS);
    expect(JSON.stringify(resolved?.validation?.issues)).toMatch(/SENTINEL/);
    const unresolved = validateToolInput(
      { type: "object", properties, ...branchSensitive } as JsonSchema,
      { c: "x", p: "y" },
      OPTS,
    );
    expect(unresolved?.validation?.issues.map((issue) => issue.path)).toEqual(["/c", "/p"]);
    expect(JSON.stringify([unresolved?.message, unresolved?.validation])).not.toMatch(/SENTINEL/);
  });

  it("lists nested findings before a root finding the validator reports first", () => {
    const error = validateToolInput(
      { type: "object", properties: { x: { type: "string" } }, minProperties: 3 },
      { x: 1 },
      OPTS,
    );
    expect(error?.validation?.issues.map((issue) => issue.path)).toEqual(["/x", "/"]);
  });

  it("states a dependency's requirements only outside alternatives", () => {
    const dependency = { dependentRequired: { a: ["b"] } };
    const base = { type: "object", properties: { x: { type: "string" } }, required: ["x"] };
    const always = validateToolInput({ ...base, allOf: [dependency] } as JsonSchema, {}, OPTS);
    expect(always?.validation?.conditionalRequirements).toEqual([
      { path: "/", condition: { required: ["a"] }, required: ["b"] },
    ]);
    const branch = validateToolInput({ ...base, anyOf: [dependency, { required: ["z"] }] } as JsonSchema, {}, OPTS);
    expect(branch?.validation).not.toHaveProperty("conditionalRequirements");
  });

  it("builds an example for a key a branch requires from the type its parent declares", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: { id: { type: "string" }, count: { type: "integer" } },
      allOf: [{ required: ["id"] }],
    };
    expect(schemaExample(schema).example).toEqual({ id: "<id>" });
  });

  it("offers no example that is valid only before it is serialized for the agent", () => {
    const example = schemaExample({ type: "object", allOf: [{ required: ["ghost"] }] });
    expect(example).not.toHaveProperty("example");
    expect(example.exampleUnavailable).toBeDefined();
  });

  it("evaluates dependentSchemas and unevaluatedProperties from 2020-12 schemas", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["basic", "token"] },
        apiKey: { type: "string" },
      },
      required: ["mode"],
      dependentSchemas: {
        apiKey: {
          properties: { mode: { const: "token" } },
        },
      },
      unevaluatedProperties: false,
    };

    expect(validateToolInput(schema, { mode: "basic" }, OPTS)).toBeNull();
    expect(validateToolInput(schema, { mode: "token", apiKey: "secret" }, OPTS)).toBeNull();
    expect(validateToolInput(schema, { mode: "basic", apiKey: "wrong-mode" }, OPTS)?.code).toBe("invalid_args");
    expect(validateToolInput(schema, { mode: "basic", surprise: true }, OPTS)?.code).toBe("invalid_args");
    const optional: JsonSchema = {
      type: "object",
      additionalProperties: false,
      properties: {
        title: { type: "string" },
        cursor: { type: "string" },
        rows: { type: "array", items: schema },
      },
      required: ["title"],
    };
    const valid = Object.freeze({
      title: "Minutes",
      cursor: undefined,
      extra: undefined,
      rows: [Object.freeze({ mode: "basic", apiKey: undefined, surprise: undefined })],
    });
    const throwing = {
      get title(): string {
        throw new Error("Input getter failed.");
      },
    };
    for (const [input, accepted] of [
      [valid, true],
      [{ title: undefined }, false],
      [{ title: 1n }, false],
      [valid, true],
      [throwing, false],
      [valid, true],
      [{ title: 42 }, false],
      [valid, true],
    ] as const) {
      const result = validateToolInput(optional, input, { ...OPTS, failClosed: true });
      if (accepted) expect(result).toBeNull();
      else expect(result?.code).toBe("invalid_args");
    }
    expect(Object.hasOwn(valid, "cursor")).toBe(true);
    class Instance {
      optional = undefined;
      get value(): never {
        throw new Error("Do not traverse class instances.");
      }
    }
    for (const value of [new Uint8Array([1, 2, 3]), new Date(0), new Instance()]) {
      expect(normalizeToolInput(value)).toBe(value);
      const input = { value, rows: [{ value, optional: undefined }], optional: undefined };
      const normalized = normalizeToolInput(input);
      expect(normalized).not.toBe(input);
      expect(normalized.value).toBe(value);
      expect(normalized.rows[0]?.value).toBe(value);
      expect(normalized).not.toHaveProperty("optional");
      expect(normalized.rows[0]).not.toHaveProperty("optional");
      expect(Object.hasOwn(input, "optional")).toBe(true);
    }
    const plain = Object.assign(Object.create(null), { value: "kept", optional: undefined });
    const normalized = normalizeToolInput({ rows: [plain, undefined] });
    expect(normalized.rows).toHaveLength(2);
    expect(normalized.rows[1]).toBeUndefined();
    expect(Object.getPrototypeOf(normalized.rows[0])).toBeNull();
    expect(Object.keys(normalized.rows[0])).toEqual(["value"]);
    const json = { rows: [{ value: "kept" }], cursor: null };
    expect(normalizeToolInput(json)).toBe(json);
  });
});

it("INV-6: one envelope states every bound, allowed value and accepted key without caller strings", () => {
  const schema: JsonSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["fast", "safe"] },
      count: { type: "integer", minimum: 1, maximum: 10 },
      limit: { type: "integer", minimum: 5 },
      pin: { type: "integer", minimum: 1000, writeOnly: true },
    },
    required: ["mode", "count"],
  };
  const error = validateToolInput(
    schema,
    { mode: "caller-secret", count: 20, limit: 4, pin: 7, typo: "another-secret" },
    OPTS,
  );
  expect(error?.validation).toEqual({
    issues: [
      { path: "/mode", expected: 'one of "fast", "safe"', received: "string" },
      { path: "/count", expected: "at most 10, at least 1", received: "20" },
      { path: "/limit", expected: "at least 5", received: "4" },
      { path: "/pin", expected: "at least 1000", received: "number" },
      { path: "/<key>", expected: "one of the accepted keys: mode, count, limit, pin" },
    ],
    acceptedKeys: ["mode", "count", "limit", "pin"],
    example: { mode: "fast", count: 1 },
  });
  expect(error?.message).toContain("/limit: expected at least 5, received 4");
  expect(error).not.toHaveProperty("repair");
  expect(validateToolInput(schema, error?.validation?.example, OPTS)).toBeNull();
  for (const text of [JSON.stringify(error?.validation), error?.message])
    for (const value of ["caller-secret", "another-secret", ": 7", "received 7"]) expect(text).not.toContain(value);
});

it("INV-6: a legacy repair passed by a custom connector folds into the one envelope", () => {
  const error = new ConnectorCallError("invalid_args", "Bad mode.", {
    validation: { issues: [{ path: "/mode", code: "enum", expected: "fast or safe" }] },
    repair: {
      acceptedKeys: ["mode"],
      issues: [
        { path: "/mode", receivedType: "string", enumValues: ["fast", "safe"] },
        { path: "/size", receivedType: "number", bounds: { maximum: 3 } },
      ],
      example: { mode: "fast" },
    },
  });
  expect(error.validation).toEqual({
    issues: [{ path: "/mode", expected: "fast or safe", received: "string" }],
    acceptedKeys: ["mode"],
    example: { mode: "fast" },
  });
});

it("INV-6: examples are verified and oversized schema detail is bounded", () => {
  const unsupported: JsonSchema = {
    type: "object",
    properties: { code: { type: "string", pattern: "^CUSTOM-[0-9]{5}$" } },
    required: ["code"],
  };
  const error = validateToolInput(unsupported, {}, OPTS);
  expect(error?.validation).not.toHaveProperty("example");
  expect(error?.validation?.exampleUnavailable).toContain("No valid example");
  const large: JsonSchema = { type: "string", enum: ["e".repeat(10000)] };
  const validation = validateToolInput(large, 1, OPTS)?.validation;
  expect(validation?.truncated).toBe(true);
  expect(JSON.stringify(validation).length).toBeLessThan(4096);
  const wide = new ConnectorCallError("invalid_args", "Wide.", {
    validation: {
      issues: Array.from({ length: 12 }, (_, index) => ({ path: `/p${index}`, expected: "x".repeat(300) })),
      example: { text: "y".repeat(5000) },
    },
  }).validation;
  expect(wide?.issues).toHaveLength(8);
  expect(wide).toMatchObject({ truncated: true, exampleUnavailable: expect.stringContaining("budget") });
  expect(new TextEncoder().encode(JSON.stringify(wide)).length).toBeLessThanOrEqual(4096);
});

it("INV-6: recursive schema examples stop before expanding beyond a shared synthesis budget", () => {
  const schema: JsonSchema = {
    type: "object",
    properties: Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`p${index}`, { $ref: "#" }])),
    required: Array.from({ length: 30 }, (_, index) => `p${index}`),
  };
  const error = validateToolInput(schema, {}, OPTS);
  expect(error?.code).toBe("invalid_args");
  expect(error?.validation).not.toHaveProperty("example");
  expect(error?.validation?.exampleUnavailable).toContain("No valid example");
});

it("INV-6: every constraint the repair envelope carried survives in the findings", () => {
  const schema: JsonSchema = {
    type: "object",
    properties: {
      attrs: { type: "object", minProperties: 3, maxProperties: 9 },
      tags: { type: "array", uniqueItems: true, minItems: 3 },
      step: { type: "integer", multipleOf: 5, minimum: 10 },
      code: { type: "string", pattern: "^[A-Z]{3}$", minLength: 3 },
      day: { type: "string", format: "date" },
      mode: { type: "string", enum: ["fast", "safe"] },
      kind: { const: "note" },
      size: { type: "integer", minimum: 1, maximum: 4 },
      region: { type: "string" },
    },
    dependentRequired: { tags: ["region"] },
  };
  const findings = [
    { attrs: { a: 1 }, tags: [1, 1], step: 7, code: "ab", day: "never" },
    { mode: 1, kind: "page", size: "big" },
  ].flatMap((args) => validateToolInput(schema, args, OPTS)?.validation?.issues ?? []);
  expect(findings.map((issue) => issue.path)).toEqual([
    "/region",
    "/attrs",
    "/tags",
    "/step",
    "/code",
    "/day",
    "/mode",
    "/kind",
    "/size",
  ]);
  expect(Object.fromEntries(findings.map((issue) => [issue.path, issue.expected]))).toEqual({
    "/attrs": "at least 3 properties, at most 9 properties",
    "/tags": "at least 3 items, unique items",
    "/step": "at least 10, a multiple of 5",
    "/code": "at least 3 characters, matching ^[A-Z]{3}$",
    "/day": "a date string",
    "/mode": 'string, one of "fast", "safe"',
    "/kind": 'the constant "note"',
    "/size": "integer, at least 1, at most 4",
    "/region": "string (required with tags)",
  });
  expect(validateToolInput(schema, { attrs: {} }, OPTS)?.message).toContain(
    "/attrs: expected at least 3 properties, at most 9 properties, received object",
  );
});

it("INV-5 INV-6: a refusal names no submitted key and renders no literal at a sensitive position", () => {
  const maps: JsonSchema = {
    type: "object",
    properties: {
      headers: { type: "object", additionalProperties: { type: "string" } },
      fields: { type: "array", items: { type: "string", enum: ["id", "title"] } },
    },
  };
  const mapped = validateToolInput(maps, { headers: { "X-Secret-SENTINEL": 1 }, fields: ["bad"] }, OPTS);
  expect(mapped?.validation?.issues.map((issue) => issue.path)).toEqual(["/headers/<key>", "/fields/0"]);
  const typo = validateToolInput(
    { type: "object", properties: { mode: { type: "string" } }, additionalProperties: false },
    { "typo-SENTINEL": 1 },
    OPTS,
  );
  expect(typo?.validation?.issues).toEqual([{ path: "/<key>", expected: "one of the accepted keys: mode" }]);
  const secret: JsonSchema = {
    type: "object",
    properties: {
      password: { type: "string", writeOnly: true, enum: ["credential-SENTINEL"] },
      token: { writeOnly: true, const: "const-SENTINEL" },
      nested: {
        type: "object",
        writeOnly: true,
        properties: { pin: { type: "string", enum: ["inherited-SENTINEL"], pattern: "^pattern-SENTINEL$" } },
        required: ["pin"],
      },
    },
    required: ["password"],
  };
  for (const args of [{ password: "wrong" }, { password: "wrong", token: "x", nested: { pin: "y" } }, {}]) {
    const error = validateToolInput(secret, args, OPTS);
    expect(error?.code).toBe("invalid_args");
    expect(JSON.stringify([error?.message, error?.validation])).not.toMatch(/SENTINEL|wrong/);
  }
  expect(validateToolInput(maps, { fields: ["bad"] }, OPTS)?.validation?.issues[0]?.expected).toBe(
    'one of "id", "title"',
  );
});
