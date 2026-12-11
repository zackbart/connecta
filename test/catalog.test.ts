import { describe, expect, it, vi } from "vitest";
import { CatalogService } from "../src/catalog-service.js";
import {
  compactDiscoverySchema,
  compactSchema,
  lexicalSearchContent,
  lexicalSearchQuery,
  matchesLexicalTerm,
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
  it("renders an explicit `const: undefined` by its type", () => {
    expect(compactSchema({ type: "object", properties: { kind: { type: "string", const: undefined } } })).toBe(
      "{ kind?: string }",
    );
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
  const described: JsonSchema[] = [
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
  ];
  const undescribed: JsonSchema[] = [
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

  it.each(described.map((schema) => [JSON.stringify(schema), schema] as const))(
    "lists the rendered keys of %s",
    (_label, schema) => {
      expect(schemaObjectKeys(schema)).toEqual(renderedKeys(compactSchema(schema)));
    },
  );

  it.each(undescribed.map((schema) => [JSON.stringify(schema), schema] as const))(
    "lists no keys for %s",
    (_label, schema) => {
      expect(schemaObjectKeys(schema)).toBeUndefined();
    },
  );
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

  it("refuses an oversized scalar by its length before encoding it", () => {
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    try {
      const huge = "x".repeat(1_000_000);
      const result = compactSchema({
        type: "object",
        properties: { [huge]: { type: "string" }, value: { type: "string", description: huge } },
      });
      expect(result).toContain("/* truncated */");
      expect(encode.mock.calls.every(([text]) => (text ?? "").length <= 8_192)).toBe(true);
    } finally {
      encode.mockRestore();
    }
  });

  it("spends the work budget on every const value and unknown keyword value it serializes", () => {
    const wide = Array.from({ length: 3_000 }, () => 0);
    expect(compactSchema({ const: wide })).toContain("/* truncated */");
    expect(compactSchema({ "x-values": wide })).toContain("/* truncated */");
  });

  it("charges array elements by their values, not by their implicit indexes", () => {
    const zeros = Array.from({ length: 1_900 }, () => 0);
    expect(compactSchema({ const: zeros })).toBe(JSON.stringify(zeros));
  });

  it("stops rendering composite members once their joined bytes pass the budget", () => {
    let reads = 0;
    const member = {
      get const() {
        reads += 1;
        return "x".repeat(600);
      },
    };
    expect(compactDiscoverySchema({ allOf: Array.from({ length: 20 }, () => member) }).truncated).toBe(true);
    expect(reads).toBeLessThanOrEqual(20);
  });

  it("drops an oversized pattern whole instead of rendering a prefix of it", () => {
    const pattern = "a".repeat(9_000);
    expect(compactSchema({ type: "string", maxLength: 5, pattern })).toBe("string /* length <= 5 */");
  });

  it("keeps a format or pattern from closing its constraint comment early", () => {
    expect(compactSchema({ type: "string", format: "a*/b", pattern: "^x*/$" })).toBe(
      'string /* format "a*\\/b"; pattern "^x*\\/$" */',
    );
  });

  it("keeps required keys first when a discovery shape falls back to its key names", () => {
    const properties: Record<string, JsonSchema> = {};
    for (let index = 0; index < 80; index += 1) {
      properties[`optional_${index}`] = { type: "string", description: "x" };
    }
    properties.id = { type: "string" };
    const result = compactDiscoverySchema({ type: "object", properties, required: ["id"] });
    expect(result.truncated).toBe(true);
    expect(result.text.startsWith('{ "id": unknown, "optional_0"?: unknown')).toBe(true);
  });

  it("retries an oversized discovery shape without the constraints its repeated refs rendered", () => {
    const properties: Record<string, JsonSchema> = {};
    for (let index = 0; index < 10; index += 1) properties[`a${index}`] = { $ref: "#/$defs/Code" };
    const result = compactDiscoverySchema({
      type: "object",
      properties,
      $defs: { Code: { type: "string", pattern: "p".repeat(100) } },
    });
    expect(result).toEqual({
      text: `{ ${Object.keys(properties)
        .map((key) => `${key}?: string`)
        .join(", ")} }`,
      truncated: true,
    });
  });

  it("spends one work budget across a discovery shape and its constraint-free retry", () => {
    const $defs: Record<string, JsonSchema> = {};
    for (const chain of ["A", "B"]) {
      for (let index = 0; index < 550; index += 1) {
        $defs[`${chain}${index}`] = { $ref: `#/$defs/${chain}${index + 1}` };
      }
      $defs[`${chain}550`] = { type: "string" };
    }
    const chains = { a: { $ref: "#/$defs/A0" }, b: { $ref: "#/$defs/B0" } };
    expect(compactDiscoverySchema({ type: "object", properties: chains, $defs }).text).toBe(
      "{ a?: string, b?: string }",
    );
    const properties: Record<string, JsonSchema> = { ...chains };
    for (let index = 0; index < 10; index += 1) {
      properties[`p${index}`] = { type: "string", pattern: "p".repeat(100) };
    }
    expect(compactDiscoverySchema({ type: "object", properties, $defs })).toEqual({
      text: "unknown /* truncated */",
      truncated: true,
    });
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
  it("ranks a catalog whose only change is a tool title by its new title, not a reused index", () => {
    const titled = (title: string): ToolDef[] =>
      catalog().map((tool, position) => (position === 0 ? { ...tool, title } : tool));
    prepareLexicalCatalog(titled("Ledger export"), "crm:alice:titles");
    const renamed = titled("Invoice archive");
    prepareLexicalCatalog(renamed, "crm:alice:titles");
    expect(rankTools(renamed, "invoice").map((match) => match.tool)).toEqual([renamed[0]]);
    expect(rankTools(renamed, "ledger")).toEqual([]);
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

describe("lexical term matching", () => {
  it("drops conversational framing from a query but keeps the action words that tell tools apart", () => {
    expect(lexicalSearchContent("please show me the latest get list search find create issues")).toBe(
      "get list search find create issues",
    );
    expect(lexicalSearchQuery("show me all of it")).toBe("show me all of it");
  });

  it.each([
    ["list_tickets", "ticket", true],
    ["tickets_updated", "update", true],
    ["company_policies", "policy", true],
    ["db_backup", "database", true],
    ["repository_files", "repo", true],
    ["enlist_member", "list", false],
    ["recording_get", "record", false],
    ["auth_token", "authentication", false],
    ["auth_token", "authorization", false],
  ] as const)(
    "matches %s against %s only through a narrow inflection or an unambiguous abbreviation",
    (text, term, expected) => {
      expect(matchesLexicalTerm(text, term)).toBe(expected);
    },
  );
});

describe("partial lexical ranking", () => {
  const paging =
    "Results come back in pages, sorted by the time each row last changed, and every page carries a cursor.";
  const tool = (name: string, description: string): ToolDef => ({ name, description, inputSchema: { type: "object" } });
  const ranked = (tools: ToolDef[], query: string) =>
    rankTools(tools, query, "partial")
      .sort((a, b) => b.score - a.score)
      .map((match) => match.tool.name);

  it("ranks a tool that names a query term above one that mentions the other term only in its description's tail", () => {
    const tools = [
      tool("send_invoice", `send invoice. ${paging} Messages sent to a customer appear here.`),
      tool("get_report", `get report. ${paging} Archived invoices are included.`),
      tool("delete_message", `delete message. ${paging} Each project ledger is reconciled.`),
    ];
    expect(ranked(tools, "archived message")[0]).toBe("delete_message");
  });

  it("gives a head that reaches a term only through an inflection half the credit of the exact word", () => {
    const tools = [
      tool("search_messages", `search messages. ${paging} Archived invoices are included.`),
      tool("get_report", `get report. ${paging} Each project ledger is reconciled.`),
      tool("delete_message", "delete message."),
    ];
    expect(ranked(tools, "ledger message")).toEqual(["delete_message", "get_report", "search_messages"]);
  });
});

describe("compact operator grouping", () => {
  it("parenthesizes only a top-level union, never one nested in braces or written in prose", () => {
    expect(
      compactSchema({
        allOf: [
          { type: "object", properties: { a: { oneOf: [{ type: "string" }, { type: "number" }] } } },
          { type: "object", properties: { b: { type: "string", description: "x | y" } } },
        ],
      }),
    ).toBe("{ a?: string | number } & { b?: string // x | y }");
    expect(compactSchema({ allOf: [{ oneOf: [{ type: "string" }, { type: "number" }] }, { minLength: 1 }] })).toBe(
      "(string | number) & unknown /* length >= 1 */",
    );
  });

  it("renders an allOf schema's own shape first and at its own nesting level", () => {
    const nest = (levels: number): JsonSchema =>
      levels === 0 ? { type: "string" } : { type: "object", properties: { [`l${levels}`]: nest(levels - 1) } };
    expect(compactSchema({ ...nest(4), allOf: [{ type: "object", properties: { z: { type: "number" } } }] })).toBe(
      "{ l4?: { l3?: { l2?: { l1?: string } } } } & { z?: number }",
    );
  });

  it("keeps a constrained intersection grouped as an array element, and a constrained union grouped by its own parentheses", () => {
    const element = (definition: JsonSchema) =>
      compactSchema({ type: "array", items: { $ref: "#/$defs/item", minimum: 1 }, $defs: { item: definition } });
    expect(
      element({
        allOf: [
          { type: "object", properties: { a: { type: "string" } } },
          { type: "object", properties: { b: { type: "string" } } },
        ],
      }),
    ).toBe("({ a?: string } & { b?: string } /* >= 1 */)[]");
    expect(element({ oneOf: [{ type: "string" }, { type: "number" }] })).toBe("(string | number) /* >= 1 */[]");
  });
});
