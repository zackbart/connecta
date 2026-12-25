import { Schema, SchemaAST } from "effect";
import type { JsonSchema } from "../types.js";

type Node = Record<string, unknown>;

const NUMERIC = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]);
const OWN_KEYWORDS: Readonly<Record<string, ReadonlySet<string>>> = {
  string: new Set(["minLength", "maxLength", "pattern", "format"]),
  integer: NUMERIC,
  number: NUMERIC,
  boolean: new Set(),
  null: new Set(),
  object: new Set(),
  array: new Set(["items", "minItems", "maxItems", "uniqueItems"]),
};

/**
 * A whole number, as JSON Schema's `type: integer` and api()'s validator mean
 * it: finite, with no safe-integer bound. Use it, not `Schema.Int`, wherever a
 * catalog or a request encodes an integer.
 */
export const Integer = Schema.Finite.check(
  Schema.makeFilter((value: number) => Number.isInteger(value), {
    expected: "an integer",
    toJsonSchema: () => ({ type: "integer" }),
  }),
);

/**
 * A string's length as JSON Schema counts it: code points, with a lone
 * surrogate counted as one. The same loop as api()'s validator.
 */
export function codePoints(value: string): number {
  // Upstream: https://json-schema.org/draft/2020-12/json-schema-validation#section-6.3.1 minLength and maxLength count characters, not UTF-16 units
  let count = 0;
  for (let index = 0; index < value.length; count++) {
    const unit = value.charCodeAt(index++);
    if (unit >= 0xd800 && unit <= 0xdbff && index < value.length && (value.charCodeAt(index) & 0xfc00) === 0xdc00) {
      index++;
    }
  }
  return count;
}

/** At least `minimum` code points, rendered `minLength` exactly. */
export function isMinChars(minimum: number) {
  return Schema.makeFilter((value: string) => codePoints(value) >= minimum, {
    expected: `a string of at least ${minimum} characters`,
    toJsonSchema: () => ({ minLength: minimum }),
  });
}

/** At most `maximum` code points, rendered `maxLength` exactly. */
export function isMaxChars(maximum: number) {
  return Schema.makeFilter((value: string) => codePoints(value) <= maximum, {
    expected: `a string of at most ${maximum} characters`,
    toJsonSchema: () => ({ maxLength: maximum }),
  });
}

const JSON_TYPES: Readonly<Record<string, string>> = {
  String: "string",
  Number: "number",
  Boolean: "boolean",
  Arrays: "array",
  Objects: "object",
};

function exactChecks(ast: SchemaAST.AST, seen = new Set<SchemaAST.AST>()): void {
  if (seen.has(ast)) return;
  seen.add(ast);
  if (ast.encoding) throw new Error("A kit input encoding has no exact catalog spelling.");
  const type = JSON_TYPES[ast._tag];
  const visit = (checks: SchemaAST.Checks | ReadonlyArray<SchemaAST.Check<any>>): void => {
    for (const check of checks) {
      if (check._tag === "FilterGroup") {
        visit(check.checks);
        continue;
      }
      const render = check.annotations?.toJsonSchema as
        | ((input: { readonly type: string | undefined; readonly schemas: readonly unknown[] }) => unknown)
        | undefined;
      const rendered = render?.({ type, schemas: [] });
      if (rendered === undefined || Array.isArray(rendered)) {
        throw new Error(
          `A kit input check (${String(check.annotations?.expected ?? "a filter")}) has no exact catalog spelling; ` +
            "use the kit's isMinChars/isMaxChars or Integer, or a check that renders exactly.",
        );
      }
    }
  };
  if (ast.checks) visit(ast.checks);
  switch (ast._tag) {
    case "Objects":
      for (const property of ast.propertySignatures) exactChecks(property.type, seen);
      for (const index of ast.indexSignatures) {
        exactChecks(index.parameter, seen);
        exactChecks(index.type, seen);
      }
      return;
    case "Arrays":
      for (const element of [...ast.elements, ...ast.rest]) exactChecks(element, seen);
      return;
    case "Union":
      for (const member of ast.types) exactChecks(member, seen);
      return;
    case "Suspend":
      return exactChecks(ast.thunk(), seen);
    case "String":
    case "Number":
    case "Boolean":
    case "Null":
    case "Unknown":
    case "Never":
    case "Literal":
      return;
    default:
      throw new Error(`A kit input AST form (${ast._tag}) has no exact catalog spelling.`);
  }
}

/** Preserve an explicitly empty required list in a legacy output catalog. */
export function emptyRequired<S extends Schema.Top>(schema: S): S {
  return schema.annotate({ "connecta/emptyRequired": true }) as S;
}

function restoreRequired(node: Node, ast: SchemaAST.AST): void {
  if (ast.annotations?.["connecta/emptyRequired"] === true) {
    if (node["type"] !== "object" || (Array.isArray(node["required"]) && node["required"].length > 0))
      throw new Error("emptyRequired requires an object with no required properties.");
    node["required"] = [];
  }
  if (ast._tag === "Objects") {
    const properties = node["properties"] as Node | undefined;
    for (const property of ast.propertySignatures) {
      const child = properties?.[String(property.name)];
      if (child && typeof child === "object") restoreRequired(child as Node, property.type);
    }
  } else if (ast._tag === "Arrays") {
    const item = node["items"];
    if (item && typeof item === "object" && ast.rest[0]) restoreRequired(item as Node, ast.rest[0]);
  }
}

/** Render a Schema as catalog JSON Schema. Throws on a schema that needs `$defs`, or an inexact input check. */
export function catalogSchema(schema: Schema.Top, mode: "input" | "output"): JsonSchema {
  let rendered = renderedSchemas[mode].get(schema);
  if (!rendered) renderedSchemas[mode].set(schema, (rendered = frozen(renderSchema(schema, mode))));
  return rendered;
}

const renderedSchemas = { input: new WeakMap<object, JsonSchema>(), output: new WeakMap<object, JsonSchema>() };

function frozen<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value))
    Object.values(Object.freeze(value)).forEach(frozen);
  return value;
}

function renderSchema(schema: Schema.Top, mode: "input" | "output"): JsonSchema {
  if (mode === "input") exactChecks(schema.ast);
  const document = Schema.toJsonSchemaDocument(schema, mode === "input" ? { onExcessProperty: "error" } : {});
  if (Object.keys(document.definitions).length > 0) {
    throw new Error("A catalog schema is rendered inline; remove the identifier that asked for a definition.");
  }
  restoreRequired(document.schema as Node, schema.ast);
  let root = normalize(document.schema) as Node;
  if (
    mode === "input" &&
    root["type"] === "object" &&
    root["additionalProperties"] === false &&
    !("properties" in root)
  ) {
    const { type, ...rest } = root;
    root = { type, properties: {}, ...rest };
  }
  if (mode === "input" && root["type"] === "object" && !("required" in root)) {
    return Object.fromEntries(
      Object.entries(root).flatMap(([key, value]) =>
        key === "properties"
          ? [
              [key, value],
              ["required", []],
            ]
          : [[key, value]],
      ),
    );
  }
  return root;
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (!value || typeof value !== "object") return value;
  const node = value as Node;
  const out: Node = {};
  for (const [key, child] of Object.entries(node)) {
    // Upstream: https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.3 an omitted additionalProperties equals true, so true is dropped
    if (key === "additionalProperties" && child === true) continue;
    if (key === "properties") {
      out[key] = Object.fromEntries(Object.entries(child as Node).map(([name, schema]) => [name, normalize(schema)]));
      continue;
    }
    if (key === "anyOf") {
      const branches = (child as unknown[]).map(normalize) as Node[];
      const merged = collapse(branches);
      if (merged) Object.assign(out, merged);
      else out[key] = branches;
      continue;
    }
    out[key] = key === "items" || key === "additionalProperties" ? normalize(child) : child;
  }
  const members = out["allOf"];
  if (out["type"] === "integer" && Array.isArray(members) && members.length === 1) {
    const part = members[0] as Node;
    if (
      Array.isArray(part["enum"]) &&
      Object.keys(part).every(
        (key) =>
          ["enum", "minimum", "maximum", "description", "default"].includes(key) &&
          (!(key in out) || out[key] === part[key]),
      )
    ) {
      delete out["allOf"];
      Object.assign(out, part);
    }
  }
  if ("items" in out) {
    const { items, ...rest } = out;
    return { ...rest, items };
  }
  return out;
}

function collapse(branches: Node[]): Node | undefined {
  // Upstream: https://json-schema.org/draft/2020-12/json-schema-core#section-7.6.1 a type-specific keyword passes values of other types, so disjoint branches merge into one type array
  const types: string[] = [];
  const merged: Node = {};
  for (const branch of branches) {
    const type = branch["type"];
    if (typeof type !== "string" || types.includes(type) || !OWN_KEYWORDS[type]) return undefined;
    for (const [key, keyword] of Object.entries(branch)) {
      if (key === "type") continue;
      if (!OWN_KEYWORDS[type]!.has(key) || key in merged) return undefined;
      merged[key] = keyword;
    }
    types.push(type);
  }
  if (types.includes("integer") && types.includes("number")) return undefined;
  return { type: types, ...merged };
}
