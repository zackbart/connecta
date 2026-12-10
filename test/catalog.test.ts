import { describe, expect, it, vi } from "vitest";
import { CatalogService } from "../src/catalog-service.js";
import {
  compactDiscoverySchema,
  compactSchema,
  prepareLexicalCatalog,
  carryLexicalCatalog,
  rankTools,
  schemaObjectKeys,
} from "../src/catalog.js";
import type { JsonSchema, ToolDef } from "../src/types.js";
import { connectorWith } from "./fixtures/connectors.js";
import { BASE } from "./fixtures/meta-tools.js";
import { calcConnector, makeRegistry } from "./helpers.js";

describe("compactSchema const", () => {
  it("renders a discriminated union with its discriminator values", () => {
    // The standard "one of these request bodies" shape. Without `const` every
    // branch renders as `{ type: string, … }` and the field that selects the
    // branch is erased, which is exactly the information the caller needs.
    const schema: JsonSchema = {
      oneOf: [
        {
          type: "object",
          properties: {
            type: { type: "string", const: "emoji" },
            emoji: { type: "string" },
          },
          required: ["type", "emoji"],
        },
        {
          type: "object",
          properties: {
            type: { type: "string", const: "external" },
            external: {
              type: "object",
              properties: { url: { type: "string" } },
              required: ["url"],
            },
          },
          required: ["type", "external"],
        },
      ],
    };

    const rendered = compactSchema(schema);
    expect(rendered).toBe('{ type: "emoji", emoji: string } | { type: "external", external: { url: string } }');
    expect(rendered).toContain('"emoji"');
    expect(rendered).toContain('"external"');
  });
});

describe("schemaObjectKeys follows the rendered schema", () => {
  function topLevel(text: string, separator: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let quoted = false;
    let start = 0;
    for (let at = 0; at < text.length; at++) {
      const char = text[at]!;
      if (quoted) {
        if (char === "\\") at++;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if ("{[(<".includes(char)) depth++;
      else if ("}])>".includes(char)) depth--;
      else if (depth === 0 && text.startsWith(separator, at)) {
        parts.push(text.slice(start, at));
        start = at + separator.length;
        at += separator.length - 1;
      }
    }
    return [...parts, text.slice(start)];
  }

  function renderedKeys(text: string): { properties: string[]; required: string[] } | undefined {
    const properties: string[] = [];
    const required: string[] = [];
    for (const part of topLevel(text, " & ")) {
      if (!part.startsWith("{") || !part.endsWith("}") || topLevel(part, " | ").length > 1) return undefined;
      const body = part.slice(1, -1).trim();
      for (const entry of body ? topLevel(body, ", ") : []) {
        const [, name, optional] = /^("(?:[^"\\]|\\.)*"|[^?:]+)(\??):/.exec(entry)!;
        const key: string = name!.startsWith('"') ? JSON.parse(name!) : name!;
        if (!properties.includes(key)) properties.push(key);
        if (!optional && !required.includes(key)) required.push(key);
      }
    }
    return { properties, required };
  }

  const object = (properties: Record<string, JsonSchema>, required?: string[]): JsonSchema => ({
    type: "object",
    properties,
    ...(required ? { required } : {}),
  });
  const schemas: JsonSchema[] = [
    object({ a: { type: "string" }, b: { type: "number" } }, ["b", "undeclared"]),
    object({ "kebab-key": { type: "string" } }, ["kebab-key"]),
    { properties: { a: {} } },
    { $ref: "#/$defs/T", $defs: { T: object({ x: { type: "string" } }, ["x"]) } },
    { $ref: "#/definitions/T", definitions: { T: object({ y: { type: "boolean" } }) } },
    { $dynamicRef: "#T", $defs: { T: object({ y: { type: "boolean" } }) } },
    { $ref: "#/$defs/T", properties: { sibling: {} }, $defs: { T: object({ x: {} }) } },
    {
      allOf: [{ $ref: "#/$defs/B" }, object({ c: { type: "string" }, a: { type: "number" } })],
      $defs: { B: object({ a: { type: "string" } }, ["a"]) },
    },
    { ...object({ own: { type: "string" } }, ["own"]), allOf: [object({ a: {} })] },
    { allOf: [object({ a: {} })], oneOf: [object({ b: {} }), { type: "string" }] },
    { allOf: [object({ a: {} }), { type: "string" }] },
    { allOf: [object({ a: {} }), { $ref: "#/$defs/R" }], $defs: { R: { $ref: "#/$defs/R" } } },
    { oneOf: [object({ a: {} }), { type: "string" }] },
    { anyOf: [object({ a: {} })] },
    { ...object({ a: {} }), anyOf: [object({ b: {} })] },
    { ...object({ a: {} }), enum: ["x"] },
    { ...object({ a: {} }), const: "x" },
    { ...object({ a: {} }), items: { type: "string" } },
    { type: "array", items: object({ a: {} }) },
    { enum: ["a", "b"] },
    { $ref: "#/$defs/missing" },
    { $ref: "#/$defs/R", $defs: { R: { $ref: "#/$defs/R" } } },
    { allOf: [{ allOf: [{ allOf: [{ allOf: [{ allOf: [object({ deep: {} })] }] }] }] }] },
    { type: "string" },
    {},
  ];

  it.each(schemas.map((schema) => [JSON.stringify(schema), schema] as const))("%s", (_label, schema) => {
    const keys = schemaObjectKeys(schema);
    if (keys) expect(keys).toEqual(renderedKeys(compactSchema(schema)));
  });

  it("covers both object shapes and shapes with no key list", () => {
    const described = schemas.filter((schema) => schemaObjectKeys(schema) !== undefined).length;
    expect(described).toBeGreaterThan(5);
    expect(schemas.length - described).toBeGreaterThan(5);
  });
});

describe("compactSchema $ref handling", () => {
  it("stops at a recursive $ref instead of looping forever", () => {
    const schema: JsonSchema = {
      $defs: {
        Node: {
          type: "object",
          properties: {
            value: { type: "string" },
            next: { $ref: "#/$defs/Node" },
          },
          required: ["value"],
        },
      },
      $ref: "#/$defs/Node",
    };

    expect(compactSchema(schema)).toBe("{ value: string, next?: Node }");
  });
});

function branchingSchema(width: number, onLeafRead?: () => void): JsonSchema {
  const $defs: Record<string, unknown> = {};
  for (let level = 0; level < 4; level += 1) {
    $defs[`Level${level}`] = {
      allOf: Array.from({ length: width }, () => {
        if (level !== 3) return { $ref: `#/$defs/Level${level + 1}` };
        const leaf = { type: "object", properties: { id: { type: "string" } } };
        if (onLeafRead)
          Object.defineProperty(leaf, "type", {
            get: () => {
              onLeafRead();
              return "object";
            },
            enumerable: true,
          });
        return leaf;
      }),
    };
  }
  return { $defs, $ref: "#/$defs/Level0" };
}

describe("bounded catalog rendering", () => {
  it("bounds repeated allOf references in both compact routes", () => {
    for (const render of [compactDiscoverySchema, compactSchema]) {
      let leafReads = 0;
      const schema = branchingSchema(40, () => {
        leafReads += 1;
        // A broken work guard must not make this synchronous test walk 40⁴
        // branches before its assertion gets a chance to run.
        if (leafReads > 2_000) throw new Error("schema work guard exceeded");
      });
      const result = render(schema);
      const text = typeof result === "string" ? result : result.text;
      expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(1_024);
      expect(text).toContain("/* truncated */");
      expect(leafReads).toBeGreaterThan(0);
      expect(leafReads).toBeLessThanOrEqual(2_000);
      if (typeof result !== "string") expect(result.truncated).toBe(true);
    }
  });

  it("keeps multibyte composites at the byte limit and counts their punctuation", () => {
    const prefix = "{ value?: string // ";
    const suffix = " }";
    const room = 8_192 - prefix.length - suffix.length;
    const description = "😀".repeat(Math.floor(room / 4)) + "x".repeat(room % 4);
    const object = (text: string) => ({
      type: "object",
      properties: { value: { type: "string", description: text } },
    });
    const expected = `${prefix}${description}${suffix}`;
    expect(new TextEncoder().encode(expected).length).toBe(8_192);
    expect(compactSchema(object(description))).toBe(expected);
    expect(compactSchema(object(description + "x"))).toContain("/* truncated */");

    const value = "😀".repeat(2_047);
    const tuple = (text: string) => ({ prefixItems: [{ const: text }], items: false });
    const expectedTuple = `[${JSON.stringify(value)}]`;
    expect(new TextEncoder().encode(expectedTuple).length).toBe(8_192);
    expect(compactSchema(tuple(value))).toBe(expectedTuple);
    expect(compactSchema(tuple(value + "x"))).toContain("/* truncated */");
  });

  it("stops visiting a wide schema after the work budget", () => {
    let visits = 0;
    const member = {
      get type() {
        visits += 1;
        return "string";
      },
    };
    const schema = { allOf: Array.from({ length: 10_000 }, () => member) };
    expect(compactDiscoverySchema(schema).truncated).toBe(true);
    expect(visits).toBeLessThanOrEqual(2_000);
  });

  it("marks both describe schemas when their compact rendering is capped", async () => {
    const schema = branchingSchema(40);
    const connector = connectorWith({
      id: "pathological",
      call: async () => null,
      tools: [{ name: "read", inputSchema: schema, outputSchema: schema }],
    });
    const service = new CatalogService(makeRegistry([connector]), BASE);
    const [entry] = await service.describe({ address: "pathological.read" });
    expect(entry).toMatchObject({
      inputSchemaTruncated: true,
      outputSchemaTruncated: true,
    });
    expect(new TextEncoder().encode(entry!.inputSchema as string).length).toBeLessThanOrEqual(1_024);
    const [exact] = await service.describe({
      address: "pathological.read",
      format: "json",
    });
    expect(exact!.inputSchema).toEqual(schema);
    expect(exact).not.toHaveProperty("inputSchemaTruncated");
  });
});

describe("catalog search argument validation", () => {
  it("refuses an oversized connector scope instead of echoing a clipped one", async () => {
    const service = new CatalogService(makeRegistry([calcConnector]), BASE);
    await expect(service.search({ connector: "c".repeat(50_000) })).rejects.toMatchObject({
      code: "invalid_args",
      message: "connector must be at most 512 UTF-8 bytes.",
    });
    // Exactly 512 bytes is still an ordinary (unknown) scope, not a refusal.
    const analysed = await service.search({ query: "add", connector: "x".repeat(512) });
    expect(analysed.total).toBe(0);
  });
});

describe("2020-12 schemas in search and describe", () => {
  const cases: Array<{
    name: string;
    schema: JsonSchema;
    text: string;
    truncated?: boolean;
  }> = [
    {
      name: "tuple",
      schema: {
        type: "array",
        prefixItems: [{ type: "string" }, { type: "number" }],
        items: { type: "boolean" },
      },
      text: "[string, number, ...boolean[]]",
    },
    {
      name: "open tuple",
      schema: { prefixItems: [{ type: "string" }] },
      text: "[string, ...unknown[]]",
    },
    {
      name: "closed tuple",
      schema: { prefixItems: [{ type: "string" }], items: false },
      text: "[string]",
    },
    {
      name: "union rest",
      schema: {
        prefixItems: [{ type: "string" }],
        items: { anyOf: [{ type: "number" }, { type: "boolean" }] },
      },
      text: "[string, ...(number | boolean)[]]",
    },
    {
      name: "dependentSchemas",
      schema: {
        type: "object",
        properties: { id: { type: "string" } },
        dependentSchemas: { id: { required: ["other"] } },
      },
      text: "{ id?: string } /* conditional */",
      truncated: true,
    },
    {
      name: "conditional",
      schema: {
        type: "object",
        properties: { mode: { type: "string" } },
        if: { required: ["mode"] },
        // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword, not a promise method.
        then: { required: ["value"] },
        else: { required: ["fallback"] },
      },
      text: "{ mode?: string } /* conditional */",
      truncated: true,
    },
    {
      name: "bare conditional",
      schema: {
        if: { type: "string" },
        // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword, not a promise method.
        then: { minLength: 2 },
        else: { type: "number" },
      },
      text: "unknown /* conditional */",
      truncated: true,
    },
    {
      name: "allOf conditional",
      schema: {
        allOf: [{ type: "string" }],
        if: { const: "a" },
        // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword, not a promise method.
        then: { minLength: 2 },
      },
      text: "string /* conditional */",
      truncated: true,
    },
    {
      name: "dynamic reference",
      schema: { $defs: { Entry: { type: "string" } }, $dynamicRef: "#Entry" },
      text: "string",
    },
    {
      name: "dynamic pointer",
      schema: { $defs: { Entry: { type: "number" } }, $dynamicRef: "#/$defs/Entry" },
      text: "number",
    },
    {
      name: "unknown dynamic reference",
      schema: { $dynamicRef: "#Missing" },
      text: "unknown",
      truncated: true,
    },
  ];
  it.each(cases)("renders $name honestly in both routes", async ({ schema, text, truncated }) => {
    const service = new CatalogService(
      makeRegistry([
        connectorWith({
          id: "shapes",
          call: async () => null,
          tools: [{ name: "read", inputSchema: schema, outputSchema: schema }],
        }),
      ]),
      BASE,
    );
    const page = await service.search({ includeSchemas: "compact" });
    const [description] = await service.describe({ address: "shapes.read" });
    for (const tool of [page.entries[0]!.tool, description!]) {
      expect(tool.inputSchema).toBe(text);
      expect(tool.outputSchema).toBe(text);
      expect(tool.inputSchemaTruncated).toBe(truncated);
      expect(tool.outputSchemaTruncated).toBe(truncated);
    }
    const exactPage = await service.search({ includeSchemas: "json" });
    const [exactDescription] = await service.describe({ address: "shapes.read", format: "json" });
    for (const tool of [exactPage.entries[0]!.tool, exactDescription!]) {
      expect(tool.inputSchema).toEqual(schema);
      expect(tool.inputSchemaTruncated).toBeUndefined();
    }
  });
});

describe("request-free lexical reuse", () => {
  const catalog = (): ToolDef[] => [
    {
      name: "list_tickets",
      description: "Find open support tickets",
      classification: "read",
      inputSchema: { type: "object" },
    },
    {
      name: "delete_ticket",
      description: "Remove a support ticket",
      classification: "write",
      inputSchema: { type: "object" },
    },
  ];
  it("reuses tokens but returns only the current request's definitions with identical rankings", () => {
    const first = catalog();
    prepareLexicalCatalog(first, "crm:alice:g1");
    const current = catalog();
    const tokenize = vi.spyOn(String.prototype, "toLowerCase");
    prepareLexicalCatalog(current, "crm:alice:g1");
    expect(tokenize).not.toHaveBeenCalled();
    tokenize.mockRestore();
    for (const query of ["support ticket", "list tickets", "remove", "", "unmatched"])
      for (const mode of ["all", "partial"] as const) {
        const actual = rankTools(current, query, mode);
        expect(actual).toEqual(rankTools(catalog(), query, mode));
        for (const match of actual) {
          expect(current).toContain(match.tool);
          expect(first).not.toContain(match.tool);
        }
      }
    const visible = current.filter((tool) => tool.classification === "read");
    carryLexicalCatalog(current, visible);
    expect(rankTools(visible, "ticket")).toEqual(rankTools(structuredClone(visible), "ticket"));
    expect(rankTools(visible, "remove")).toEqual([]);
  });
  it("partitions even identical private facts by connector, owner and generation", () => {
    prepareLexicalCatalog(catalog(), "crm:alice:g2");
    for (const partition of ["crm:bob:g2", "notes:alice:g2", "crm:alice:g3"]) {
      const tools = catalog();
      const tokenize = vi.spyOn(String.prototype, "toLowerCase");
      prepareLexicalCatalog(tools, partition);
      expect(tokenize).toHaveBeenCalled();
      tokenize.mockRestore();
      const visible = tools.filter((tool) => tool.classification === "read");
      carryLexicalCatalog(tools, visible);
      expect(rankTools(visible, "remove")).toEqual([]);
      expect(rankTools(visible, "ticket").map((match) => match.tool)).toEqual([tools[0]]);
    }
  });
  it("reuses more than four catalogs searched in rotation", () => {
    const partitions = Array.from({ length: 6 }, (_, i) => `rotation:${i}`);
    for (const partition of partitions) prepareLexicalCatalog(catalog(), partition);
    const tokenize = vi.spyOn(String.prototype, "toLowerCase");
    for (const partition of partitions) prepareLexicalCatalog(catalog(), partition);
    expect(tokenize).not.toHaveBeenCalled();
    tokenize.mockRestore();
  });
  it("evicts the least recently used index at the byte budget and refuses oversized indexes", () => {
    const large = (): ToolDef[] => {
      const tools = catalog();
      tools[0]!.description = "x".repeat(480 * 1024);
      return tools;
    };
    const tokenizes = (partition: string) => {
      const spy = vi.spyOn(String.prototype, "toLowerCase");
      prepareLexicalCatalog(large(), partition);
      const called = spy.mock.calls.length > 0;
      spy.mockRestore();
      return called;
    };
    expect(tokenizes("budget:alice")).toBe(true);
    expect(tokenizes("budget:bob")).toBe(true);
    expect(tokenizes("budget:alice")).toBe(false);
    expect(tokenizes("budget:carol")).toBe(true);
    expect(tokenizes("budget:alice")).toBe(false);
    expect(tokenizes("budget:bob")).toBe(true);
    const oversized = catalog();
    oversized[0]!.description = "x".repeat(4 * 1024 * 1024);
    prepareLexicalCatalog(oversized, "oversized");
    const fresh = structuredClone(oversized);
    const again = vi.spyOn(String.prototype, "toLowerCase");
    prepareLexicalCatalog(fresh, "oversized");
    expect(again).toHaveBeenCalled();
    again.mockRestore();
  });
  it("keeps positions over changed classification and schema, which the index never reads", () => {
    prepareLexicalCatalog(catalog(), "crm:alice:g5");
    const tools = catalog();
    tools[0]!.classification = "write";
    tools[0]!.inputSchema = { type: "object", required: ["id"] };
    const tokenize = vi.spyOn(String.prototype, "toLowerCase");
    prepareLexicalCatalog(tools, "crm:alice:g5");
    expect(tokenize).not.toHaveBeenCalled();
    tokenize.mockRestore();
    const ranked = rankTools(tools, "ticket", "partial");
    expect(ranked).toEqual(rankTools(structuredClone(tools), "ticket", "partial"));
    for (const match of ranked) expect(tools).toContain(match.tool);
  });
  it("does not reuse changed names, descriptions or order", () => {
    prepareLexicalCatalog(catalog(), "crm:alice:g4");
    for (const change of [
      (tools: ToolDef[]) => {
        tools[0]!.description = "Invoices only";
      },
      (tools: ToolDef[]) => {
        tools[0]!.name = "get_invoice";
      },
      (tools: ToolDef[]) => {
        tools.reverse();
      },
    ]) {
      const tools = catalog();
      change(tools);
      const tokenize = vi.spyOn(String.prototype, "toLowerCase");
      prepareLexicalCatalog(tools, "crm:alice:g4");
      expect(tokenize).toHaveBeenCalled();
      tokenize.mockRestore();
      expect(rankTools(tools, "ticket", "partial")).toEqual(rankTools(structuredClone(tools), "ticket", "partial"));
    }
  });
});
