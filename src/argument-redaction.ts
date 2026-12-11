import { orAbsent } from "./failure.js";
import { isRecord } from "./json-record.js";
import type { JsonSchema } from "./types.js";

interface Plan {
  omit?: true;
  properties?: Record<string, Plan>;
  prefix?: Plan[];
  items?: Plan;
}
const PUBLIC: Plan = {};
const OMIT: Plan = { omit: true };
const OMITTED = Symbol("omitted argument");
const MAX_DEPTH = 32;
const MAX_SCHEMAS = 2048;

function sensitive(plan: Plan): boolean {
  return Object.keys(plan).length > 0;
}
function equal(left: Plan, right: Plan): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
function item(plan: Plan, index: number): Plan {
  return plan.prefix?.[index] ?? plan.items ?? PUBLIC;
}

function merge(left: Plan, right: Plan): Plan {
  if (left.omit || right.omit) return OMIT;
  const names = new Set([...Object.keys(left.properties ?? {}), ...Object.keys(right.properties ?? {})]);
  const properties = Object.fromEntries(
    [...names]
      .sort()
      .map((name) => [
        name,
        merge(
          Object.hasOwn(left.properties ?? {}, name) ? left.properties![name]! : PUBLIC,
          Object.hasOwn(right.properties ?? {}, name) ? right.properties![name]! : PUBLIC,
        ),
      ]),
  );
  const items = mergeItems(left.items ?? PUBLIC, right.items ?? PUBLIC);
  const prefix = Array.from({ length: Math.max(left.prefix?.length ?? 0, right.prefix?.length ?? 0) }, (_, index) =>
    mergeItems(item(left, index), item(right, index)),
  );
  while (prefix.length && equal(prefix.at(-1)!, items)) prefix.pop();
  return {
    ...(names.size ? { properties } : {}),
    ...(prefix.length ? { prefix } : {}),
    ...(sensitive(items) ? { items } : {}),
  };
}
function mergeItems(left: Plan, right: Plan): Plan {
  if (!sensitive(left)) return right;
  if (!sensitive(right)) return left;
  return merge(left, right);
}

const DANGLING = Symbol("dangling reference");
const BRANCH_KEYWORDS = ["allOf", "oneOf", "anyOf"];
const SUBSCHEMA_KEYWORDS = [
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "not",
  "if",
  "then",
  "else",
];
const SCHEMA_MAP_KEYWORDS = ["patternProperties", "dependentSchemas", "dependencies"];
const COMPILED_KEYWORDS = [
  "properties",
  "prefixItems",
  "items",
  "additionalItems",
  ...BRANCH_KEYWORDS,
  ...SUBSCHEMA_KEYWORDS,
  ...SCHEMA_MAP_KEYWORDS,
];
const NAMED_SCHEMA_MAPS = new Set(["properties", "$defs", "definitions", ...SCHEMA_MAP_KEYWORDS]);
const COMPILED_KEYWORD_SET = new Set(COMPILED_KEYWORDS);
const IN_PLACE_SUBSCHEMA_KEYWORDS = ["not", "if", "then", "else", "propertyNames"];

const SCHEMA_EXAMPLE_KEYWORDS = new Set(["examples", "default"]);
const SCHEMA_NAME_KEYWORDS = new Set(["required", "dependentRequired", "$ref", "enum", "const"]);
type NamePlace = "schema" | "names" | "verbatim";

function namePlace(place: NamePlace, holder: object, key: string, child: unknown): NamePlace {
  if (place === "verbatim") return "verbatim";
  if (place === "names") return Array.isArray(child) ? "verbatim" : "schema";
  if (Array.isArray(holder)) return "schema";
  if (SCHEMA_NAME_KEYWORDS.has(key)) return "verbatim";
  return NAMED_SCHEMA_MAPS.has(key) ? "names" : "schema";
}

/** Whether `served` keeps every name of `listed` that a caller sends back or a reference
 * resolves: each object key outside `examples` and `default` values, and every `required`,
 * `dependentRequired` and `dependencies` entry, `$ref`, `enum` and `const` value. Other
 * strings, such as `description`, `title` and `pattern`, are not names. */
export function schemaNamesKept(listed: unknown, served: unknown): boolean {
  const pending: [unknown, unknown, NamePlace][] = [[listed, served, "schema"]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [left, right, place] = next;
    if (Object.is(left, right)) continue;
    if (!isObject(left) || !isObject(right)) {
      if (place === "verbatim" || isObject(left) || isObject(right)) return false;
      continue;
    }
    if (Array.isArray(left) !== Array.isArray(right)) return false;
    const keys = Object.keys(left);
    const servedKeys = Object.keys(right);
    if (keys.length !== servedKeys.length || keys.some((key, index) => key !== servedKeys[index])) return false;
    for (const key of keys) {
      if (place === "schema" && !Array.isArray(left) && SCHEMA_EXAMPLE_KEYWORDS.has(key)) continue;
      const child = (left as Record<string, unknown>)[key];
      pending.push([child, (right as Record<string, unknown>)[key], namePlace(place, left, key, child)]);
    }
  }
  return true;
}

function isObject(value: unknown): value is object {
  return value !== null && typeof value === "object";
}

type Position = "schema" | "map" | "dependencies" | "resource";
interface PrivateSchema {
  plan: Plan | undefined;
  argumentNamesPlaced?: boolean;
}
const privateSchemas = new WeakMap<object, PrivateSchema | null>();

function identified(node: Record<string, unknown>, position: Position = "schema"): boolean {
  return position === "map"
    ? typeof node["$id"] === "string" || typeof node["id"] === "string"
    : node["$id"] !== undefined || Boolean(node["id"]);
}

function inMap(position: Position): boolean {
  return position === "map" || position === "dependencies";
}

function childPosition(position: Position, holder: unknown, key: string): Position {
  if (position === "resource") return "resource";
  if (position !== "schema" || Array.isArray(holder) || !NAMED_SCHEMA_MAPS.has(key)) return "schema";
  return key === "dependencies" ? "dependencies" : "map";
}

function reference(root: JsonSchema, ref: unknown): unknown {
  if (typeof ref !== "string" || !ref.startsWith("#")) return DANGLING;
  const pointer = orAbsent(() => decodeURIComponent(ref.slice(1)));
  if (pointer === "") return root;
  if (!pointer?.startsWith("/")) return DANGLING;
  let target: unknown = root;
  let position: Position = "schema";
  for (const encoded of pointer.slice(1).split("/")) {
    if (/~[^01]|~$/.test(encoded)) return DANGLING;
    const key = encoded.replace(/~1/g, "/").replace(/~0/g, "~");
    if (target === null || typeof target !== "object" || !Object.hasOwn(target, key)) return DANGLING;
    if (target !== root && identified(target as Record<string, unknown>, position)) return DANGLING;
    position = childPosition(position, target, key);
    target = (target as Record<string, unknown>)[key];
  }
  return target;
}

function unplaced(root: JsonSchema, schema: Record<string, unknown>): boolean {
  return (
    (schema["writeOnly"] !== undefined && typeof schema["writeOnly"] !== "boolean") ||
    schema["$dynamicRef"] !== undefined ||
    schema["$recursiveRef"] !== undefined ||
    (schema["$ref"] !== undefined && reference(root, schema["$ref"]) === DANGLING)
  );
}

function marked(root: JsonSchema, schema: Record<string, unknown>): boolean {
  return schema["writeOnly"] === true || unplaced(root, schema);
}

function compile(root: JsonSchema, unionAlternatives = false): Plan {
  let visited = 0;
  const active = new Set<object>();
  const unresolved = () => {
    throw new Error("Unresolved argument sensitivity");
  };
  function walk(schema: unknown, depth: number): Plan {
    if (++visited > MAX_SCHEMAS || depth > MAX_DEPTH) return unresolved();
    if (typeof schema === "boolean") return PUBLIC;
    if (!isRecord(schema) || active.has(schema)) return unresolved();
    if (schema["writeOnly"] === true) return OMIT;
    if (unplaced(root, schema) || (schema !== root && identified(schema))) return unresolved();
    active.add(schema);
    try {
      let plan: Plan = PUBLIC;
      const child = (value: unknown) => walk(value, depth + 1);
      if (schema["$ref"] !== undefined) plan = merge(plan, child(reference(root, schema["$ref"])));
      if (schema["properties"] !== undefined) {
        if (!isRecord(schema["properties"])) return unresolved();
        const properties = Object.entries(schema["properties"])
          .map(([name, value]) => [name, child(value)] as const)
          .filter(([, value]) => sensitive(value))
          .sort(([a], [b]) => a.localeCompare(b));
        plan = merge(plan, properties.length ? { properties: Object.fromEntries(properties) } : PUBLIC);
      }
      const prefixes = schema["prefixItems"] ?? (Array.isArray(schema["items"]) ? schema["items"] : undefined);
      if (prefixes !== undefined && !Array.isArray(prefixes)) return unresolved();
      if (schema["prefixItems"] !== undefined && Array.isArray(schema["items"])) return unresolved();
      const tail = Array.isArray(schema["items"]) ? schema["additionalItems"] : schema["items"];
      const arrayPlan: Plan = {
        ...(prefixes ? { prefix: (prefixes as unknown[]).map(child) } : {}),
        ...(tail !== undefined ? { items: child(tail) } : {}),
      };
      plan = merge(plan, arrayPlan);
      for (const keyword of BRANCH_KEYWORDS) {
        const branches = schema[keyword];
        if (branches === undefined) continue;
        if (!Array.isArray(branches) || !branches.length) return unresolved();
        const plans = branches.map(child);
        if (keyword === "allOf" || unionAlternatives) for (const branch of plans) plan = merge(plan, branch);
        else {
          if (plans.some((branch) => !equal(branch, plans[0]!))) return unresolved();
          plan = merge(plan, plans[0]!);
        }
      }
      for (const keyword of SUBSCHEMA_KEYWORDS)
        if (schema[keyword] !== undefined && sensitive(child(schema[keyword]))) return unresolved();
      for (const keyword of SCHEMA_MAP_KEYWORDS) {
        if (schema[keyword] === undefined) continue;
        if (!isRecord(schema[keyword])) return unresolved();
        for (const value of Object.values(schema[keyword])) {
          if (keyword === "dependencies" && Array.isArray(value)) continue;
          if (sensitive(child(value))) return unresolved();
        }
      }
      return plan;
    } finally {
      active.delete(schema);
    }
  }
  return walk(root, 0);
}

function apply(value: unknown, plan: Plan, mark: (value: unknown) => void, depth = 0): unknown {
  if (!sensitive(plan)) return value;
  if (depth > MAX_DEPTH) throw new Error("Argument redaction depth exceeded");
  if (plan.omit) {
    mark(value);
    return OMITTED;
  }
  if (Array.isArray(value)) {
    const values = value.map((entry, index) => apply(entry, item(plan, index), mark, depth + 1));
    return values.includes(OMITTED) ? OMITTED : values;
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([name, entry]) => {
      const field = Object.hasOwn(plan.properties ?? {}, name) ? plan.properties![name]! : PUBLIC;
      const filtered = apply(entry, field, mark, depth + 1);
      return filtered === OMITTED ? [] : [[name, filtered]];
    }),
  );
}

function schemaKeys(node: object): string[] | Set<string> {
  const names = Object.getOwnPropertyNames(node);
  const enumerable = (name: string) => Object.prototype.propertyIsEnumerable.call(node, name);
  const keys = names.filter(enumerable);
  const prototype = Object.getPrototypeOf(node);
  const inherits = prototype !== Object.prototype && prototype !== null;
  const hides =
    keys.length !== names.length && names.some((name) => COMPILED_KEYWORD_SET.has(name) && !enumerable(name));
  return inherits || hides ? new Set([...keys, ...COMPILED_KEYWORDS]) : keys;
}

function someSchemaNode(root: JsonSchema, found: (node: Record<string, unknown>, position: Position) => boolean) {
  const values: unknown[] = [root];
  const positions: Position[] = ["schema"];
  const seen: Record<Position, Set<object>> = {
    schema: new Set(),
    map: new Set(),
    dependencies: new Set(),
    resource: new Set(),
  };
  while (values.length) {
    const value = values.pop();
    const reached = positions.pop()!;
    if (value === null || typeof value !== "object") continue;
    const node = value as Record<string, unknown>;
    const array = Array.isArray(node);
    const position = node !== root && !array && identified(node, reached) ? "resource" : reached;
    if (seen[position].has(node)) continue;
    seen[position].add(node);
    if (found(node, position)) return true;
    if (typeof node["$ref"] === "string") {
      values.push(reference(root, node["$ref"]));
      positions.push("schema");
    }
    const keys = !inMap(position) && !array ? schemaKeys(node) : Object.keys(node);
    for (const key of keys) {
      const child = node[key];
      if (child === null || typeof child !== "object") continue;
      values.push(child);
      positions.push(childPosition(position, node, key));
    }
  }
  return false;
}

function argumentNamesPlaced(root: JsonSchema): boolean {
  if (someSchemaNode(root, (_, position) => position === "resource")) return false;
  const pending: unknown[] = [root];
  const seen = new Set<unknown>();
  while (pending.length) {
    const schema = pending.pop();
    if (typeof schema === "boolean" || seen.has(schema)) continue;
    if (!isRecord(schema) || marked(root, schema)) return false;
    seen.add(schema);
    if (schema["$ref"] !== undefined) pending.push(reference(root, schema["$ref"]));
    for (const keyword of BRANCH_KEYWORDS) {
      const branches = schema[keyword];
      if (branches === undefined) continue;
      if (!Array.isArray(branches)) return false;
      for (const branch of branches) pending.push(branch);
    }
    for (const keyword of IN_PLACE_SUBSCHEMA_KEYWORDS) if (schema[keyword] !== undefined) pending.push(schema[keyword]);
    for (const keyword of ["dependentSchemas", "dependencies"]) {
      const map = schema[keyword];
      if (map === undefined) continue;
      if (!isRecord(map)) return false;
      for (const value of Object.values(map))
        if (!(keyword === "dependencies" && Array.isArray(value))) pending.push(value);
    }
  }
  return true;
}

function privateSchema(schema: JsonSchema): PrivateSchema | null {
  const known = privateSchemas.get(schema);
  if (known !== undefined) return known;
  const scanned = someSchemaNode(schema, (node, position) => !inMap(position) && marked(schema, node))
    ? { plan: orAbsent(() => compile(schema, true)) }
    : null;
  privateSchemas.set(schema, scanned);
  return scanned;
}

function applied(args: unknown, plan: Plan, visit: (value: unknown) => void): boolean {
  try {
    apply(args, plan, visit);
    return true;
  } catch {
    return false;
  }
}

/** Output redaction protects the union of private fields across alternatives. A schema
 * that echo redaction cannot place makes every argument value private once one of its
 * subschemas holds a `writeOnly` other than `false` or a reference that cannot be
 * followed; argument names join them unless every schema applying to the arguments
 * object itself can be placed and the schema opens no nested `$id` or `id` resource. A schema
 * object's answer is remembered, never anything derived from the arguments. */
export function visitPrivateCallArguments(args: unknown, schema: JsonSchema, visit: (value: unknown) => void): void {
  if (schema === null || typeof schema !== "object") return;
  const known = privateSchema(schema);
  if (!known || (known.plan && applied(args, known.plan, visit))) return;
  if (isRecord(args) && (known.argumentNamesPlaced ??= argumentNamesPlaced(schema)))
    for (const value of Object.values(args)) visit(value);
  else visit(args);
}

/** Internal schema filter; the single echo helper owns snapshotting and byte budgeting. */
export function redactCallArguments(args: unknown, schema: JsonSchema): { value?: unknown; redacted: boolean } {
  try {
    const plan = compile(schema);
    let redacted = false;
    const value = apply(args, plan, () => {
      redacted = true;
    });
    return { ...(value !== OMITTED ? { value } : {}), redacted };
  } catch {
    return { redacted: true };
  }
}
