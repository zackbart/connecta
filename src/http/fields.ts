import { isRecord } from "../json-record.js";
import { Schema } from "effect";
import { ConnectorCallError } from "../errors.js";
import type { JsonSchema } from "../types.js";
import { ArgumentProblems } from "./argument-problems.js";
import { catalogSchema, isMaxChars, isMinChars } from "./json-schema.js";

const MAX_FIELDS = 50;
const MAX_CHOICES = 40;

/** Where a tool's `fields` paths start. */
export type FieldsAnchor = "result" | "item" | "data";

const ANCHORS: Readonly<Record<FieldsAnchor, string>> = {
  result: "the result",
  item: "each item in items",
  data: "the response body in data, each item when the body is a list",
};

const RESULT_NOTE =
  'It only narrows the result. A withheld value reads "[redacted]"; truncated lists paths cut for size, and the ids to fetch them stay.';

/** The description of a `fields` argument: its anchor, one valid example, then any tool note. */
export function fieldsDescription(anchor: FieldsAnchor, example: string, note = RESULT_NOTE): string {
  return `Dot paths to keep. Paths start at ${ANCHORS[anchor]}, e.g. ${JSON.stringify([example])}. ${note}`;
}

/** The `fields` argument: at most 50 dot paths of 1 to 200 characters. */
export function fieldsInput(description: string) {
  return Schema.Array(Schema.String.check(isMinChars(1), isMaxChars(200)))
    .check(Schema.isMaxLength(MAX_FIELDS))
    .annotate({ description });
}

const segments = (path: string) => path.replace(/\[\](?=\.|$)/g, "").split(".");

function propertiesAt(node: unknown, into: Map<string, unknown[]>, root: boolean): boolean {
  if (!isRecord(node)) return node === false;
  // Upstream: https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.3 only additionalProperties: false refuses every undeclared key; any other value may admit some
  const additional = node["additionalProperties"];
  if ("$ref" in node || "allOf" in node || (additional !== undefined && additional !== false)) return false;
  const branches = [node["anyOf"], node["oneOf"]].flatMap((value) => (Array.isArray(value) ? value : []));
  if (!branches.every((branch) => propertiesAt(branch, into, root))) return false;
  if (node["items"] !== undefined && !propertiesAt(node["items"], into, root)) return false;
  const properties = node["properties"];
  if (isRecord(properties)) {
    for (const [name, child] of Object.entries(properties)) into.set(name, [...(into.get(name) ?? []), child]);
    return root || additional === false;
  }
  if (branches.length || node["items"] !== undefined || "enum" in node || "const" in node) return true;
  const types = new Set([node["type"]].flat());
  return node["type"] !== undefined && !types.has("object") && !types.has("array");
}

const choices = (names: readonly string[]) =>
  names.length > 0 && names.length <= MAX_CHOICES ? `one of ${names.join(", ")}` : "a declared property";

function fieldsIssues(
  problems: ArgumentProblems,
  fields: readonly string[] | undefined,
  contract: JsonSchema | ReadonlySet<string>,
  of: string,
): void {
  const root =
    contract instanceof Set
      ? { type: "object", properties: Object.fromEntries([...contract].map((n) => [n, {}])) }
      : contract;
  fields?.forEach((field, index) => {
    let nodes: unknown[] = [root];
    for (const [depth, name] of segments(field).entries()) {
      const at = new Map<string, unknown[]>();
      if (!nodes.every((node) => propertiesAt(node, at, depth === 0)) || (depth > 0 && at.size === 0)) return;
      const next = at.get(name);
      if (next) {
        nodes = next;
        continue;
      }
      const declared = [...at.keys()];
      problems.add(
        `/fields/${index}`,
        depth === 0
          ? `a path beginning with a property of ${of}: ${choices(declared)}`
          : `a declared path of ${of}; segment ${depth + 1} names a property declared at that level: ${choices(declared)}`,
      );
      return;
    }
  });
}

/** The single refusal naming every bad `fields` path, if any; `withheld` says why it has no example. */
export function fieldsProblem(
  fields: readonly string[] | undefined,
  contract: JsonSchema | ReadonlySet<string>,
  of: string,
  withheld?: string,
): ConnectorCallError | undefined {
  const problems = new ArgumentProblems();
  fieldsIssues(problems, fields, contract, of);
  return problems.refusal("Invalid fields", undefined, withheld);
}

/** A `fields` argument and its checks, built from the published schema of what it narrows. */
export interface FieldsContract {
  /** The argument's description: the anchor and an example from the contract. */
  readonly description: string;
  /** The argument Schema with that description. */
  readonly input: ReturnType<typeof fieldsInput>;
  readonly issues: (problems: ArgumentProblems, fields: readonly string[] | undefined) => void;
  readonly problem: (fields: readonly string[] | undefined) => ConnectorCallError | undefined;
}

/**
 * The `fields` contract for a named read's result (`"result"`) or a list's
 * item (`"item"`). `shape` is that result or item: a Schema rendered as the
 * catalog renders it, or the catalog JSON Schema itself. Its first declared
 * property is the description's example, so the example is always valid.
 */
export function fieldsContract(
  anchor: "result" | "item",
  shape: Schema.Top | JsonSchema,
  note?: string,
  of = anchor === "item" ? "an item" : "the result",
): FieldsContract {
  const schema = "ast" in shape ? catalogSchema(shape as Schema.Top, "output") : shape;
  const at = new Map<string, unknown[]>();
  propertiesAt(schema, at, true);
  const example = [...at.keys()][0];
  if (example === undefined) throw new Error("fields needs a contract that declares at least one property.");
  const description = fieldsDescription(anchor, example, note);
  return {
    description,
    input: fieldsInput(description),
    issues: (problems, fields) => fieldsIssues(problems, fields, schema, of),
    problem: (fields) => fieldsProblem(fields, schema, of),
  };
}

/** Keep only the named dot paths; arrays are narrowed item by item. */
export function selectFields(data: unknown, fields: readonly string[] | undefined): unknown {
  if (!fields?.length) return data;
  const pick = (value: unknown, paths: readonly string[]): unknown => {
    if (Array.isArray(value)) return value.map((item) => pick(item, paths));
    if (!isRecord(value)) return value;
    const children = new Map<string, string[]>();
    for (const path of paths) {
      const [key, ...tail] = segments(path);
      children.set(key!, [...(children.get(key!) ?? []), tail.join(".")]);
    }
    return Object.fromEntries(
      [...children].flatMap(([key, tails]) =>
        Object.hasOwn(value, key) ? [[key, tails.includes("") ? value[key] : pick(value[key], tails)]] : [],
      ),
    );
  };
  return pick(data, fields);
}

const empty = (value: unknown) =>
  value === null ||
  value === undefined ||
  (Array.isArray(value) ? value.length === 0 : isRecord(value) && !Object.keys(value).length);

/** Warning bounds: each warning's characters, the count kept, and every kept warning's characters together. */
export const WARNING_BUDGET = { chars: 512, warnings: 10, totalChars: 4096 } as const;

function codePointSlice(text: string, max: number): string {
  const end = max > 0 && /[\uD800-\uDBFF]/.test(text[max - 1] ?? "") ? max - 1 : max;
  return text.slice(0, end);
}

/**
 * Keep warnings within WARNING_BUDGET in order, cutting a long one with an
 * ellipsis, then one count of what was omitted. Merged reviewed warnings and
 * `fields` reports share the budget.
 */
export function boundWarnings(warnings: readonly string[]): string[] {
  const kept: string[] = [];
  let total = 0;
  for (const warning of warnings) {
    const text =
      warning.length > WARNING_BUDGET.chars ? `${codePointSlice(warning, WARNING_BUDGET.chars - 1)}…` : warning;
    if (kept.length >= WARNING_BUDGET.warnings || total + text.length > WARNING_BUDGET.totalChars - 64) break;
    kept.push(text);
    total += text.length;
  }
  const omitted = warnings.length - kept.length;
  return omitted ? [...kept, `${omitted} more warning${omitted === 1 ? "" : "s"} omitted.`] : kept;
}

const NAMED_CHARS = 160;

function named(names: readonly string[]): string {
  let text = "";
  let shown = 0;
  for (const name of names) {
    const next = text ? `${text}, ${name}` : name;
    if (next.length > NAMED_CHARS) break;
    text = next;
    shown += 1;
  }
  return shown < names.length ? `${text}${text ? " and " : ""}${names.length - shown} more` : text;
}

/**
 * One warning per `fields` entry that matched nothing in a nonempty response,
 * for contracts that cannot refuse it in advance. It names the entry's index,
 * the segment where matching stopped and the properties the contract declares
 * there, from `declared` (paths in `fields` coordinates). It never lists the
 * response's own keys, which in an open map are data, nor the submitted text.
 * A path some item matched, a path past a scalar (kept whole), or any path of
 * an empty response, is no warning.
 */
export function fieldsMisses(
  data: unknown,
  fields: readonly string[] | undefined,
  declared: readonly string[] = [],
): string[] {
  if (!fields?.length || empty(data)) return [];
  const flat = (values: readonly unknown[]): unknown[] =>
    values.flatMap((value) => (Array.isArray(value) ? flat(value) : [value]));
  const contract = declared.map((path) => segments(path.replace(/^\[\]\.?/, "")));
  const listed = new Map<string, number>();
  return fields.flatMap((field, index) => {
    const path = segments(field);
    let values = flat([data]);
    for (const [depth, name] of path.entries()) {
      const holders = values.filter((value) => isRecord(value) && Object.hasOwn(value, name));
      if (holders.length) {
        values = flat(holders.map((value) => (value as Record<string, unknown>)[name]));
        continue;
      }
      if (!values.some(isRecord)) return [];
      const prefix = path.slice(0, depth);
      const names = [
        ...new Set(
          contract
            .filter((parts) => parts.length > depth && prefix.every((part, at) => parts[at] === part))
            .map((parts) => parts[depth]!),
        ),
      ];
      const opening = `fields/${index} matched nothing after filtering, at segment ${depth + 1}`;
      if (!names.length) return [`${opening}; nothing is declared there.`];
      const list = named(names);
      const earlier = listed.get(list);
      if (earlier !== undefined) return [`${opening}; declared there: same as fields/${earlier}.`];
      listed.set(list, index);
      return [`${opening}; declared there: ${list}.`];
    }
    return [];
  });
}
