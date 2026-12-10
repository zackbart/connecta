import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "../../src/connectors/api.js";
import { CredentialVault } from "../../src/credentials.js";
import { ConnectorCallError } from "../../src/errors.js";
import { createExecuteTool } from "../../src/execute.js";
import type { OperationIndex } from "../../src/providers/_shared/rest/operation-index.js";
import {
  CREDENTIAL_SUFFIX,
  CREDENTIAL_WORDS,
  METADATA_NAMES,
  METADATA_SUFFIXES,
  credentialName,
  REDACTED,
  validPath,
  valueSafety,
  type ValueSafetyTable,
} from "../../src/providers/_shared/rest/value-safety.js";
import { requestSentSecrets } from "../../src/sent-secrets.js";
import { memoryStorage } from "../../src/storage/memory.js";
import type { Connector, ConnectorContext, Executor } from "../../src/types.js";
import { makeRegistry, silentLogger, TEST_VAULT_KEY } from "../helpers.js";

const script = (await import(new URL("../../scripts/value-safety.mjs", import.meta.url).href)) as {
  VALUE_SAFETY_FORMAT: number;
  CREDENTIAL_WORDS: string[];
  CREDENTIAL_SUFFIX: RegExp;
  METADATA_SUFFIXES: string[];
  METADATA_NAMES: string[];
  credentialName(name: string): boolean;
};

export interface Candidates {
  format: number;
  digest: string;
  options?: unknown;
  candidates: Record<string, { fields: string[]; named: boolean }>;
  reviewed?: {
    operations: Record<string, string[]>;
    resources: Record<string, string[]>;
    bindings?: Record<string, string[]>;
  };
}

export interface Absent {
  operations?: Record<string, string[]>;
  resources?: Record<string, string[]>;
}

export interface ValueSafetyReview {
  readonly table: ValueSafetyTable;
  readonly index: OperationIndex;
  readonly source: { digest: string; options?: { valueSafety?: unknown } };
  readonly candidates: Candidates;
  readonly absent?: Absent;
  dataPath?(field: string): string | undefined;
}

export interface ValueSafetyHarness extends ValueSafetyReview {
  readonly streamFormat?: "json";
  prepare?(connector: Connector, ctx: ConnectorContext): Promise<void>;
  readonly counts: { refuse: number; redact: number; safe: number };
  connector(): Connector;
  ctx(): ConnectorContext;
  fill?(template: string): string;
  readonly echo: {
    readonly tool: string;
    readonly args: Record<string, unknown>;
    readonly stream?: { readonly tool: string; readonly args: Record<string, unknown> };
    respond(marker: string): Response;
  };
}

const CORE_CREDENTIALS: ReadonlySet<string> = new Set([
  "token",
  "tokens",
  "secret",
  "secrets",
  "password",
  "passphrase",
  "apikey",
  "api_key",
  "access_token",
  "accesstoken",
  "refresh_token",
  "private_key",
  "privatekey",
  "client_secret",
  "clientsecret",
  "authorization",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "jwt",
  "signature",
]);

function segments(path: string): string[] {
  return path
    .replace(/^(?:url|origin):/, "")
    .replace(/#url$/, "")
    .replace(/\{\}/g, ".*")
    .replace(/\[\??[a-z]*\]|@keys/g, "")
    .split(".")
    .filter(Boolean);
}

function covers(cover: string, field: string): boolean {
  const parts = segments(cover);
  const at = segments(field);
  const length = Math.min(parts.length, at.length);
  return parts.slice(0, length).every((part, index) => part === "*" || at[index] === "*" || part === at[index]);
}

function names(cover: string, field: string): boolean {
  const parts = segments(cover);
  const at = segments(field);
  return parts.length === at.length && covers(cover, field);
}

function reaches(cover: string, field: string): boolean {
  const parts = segments(cover);
  const at = segments(field);
  const length = Math.min(parts.length, at.length);
  return parts.slice(0, length).every((part, index) => part === "*" || part === at[index]);
}

function beyond(path: string, count: number): string[] {
  const all = tokens(path);
  let named = 0;
  let at = 0;
  while (at < all.length && named < count) {
    if (!all[at]!.startsWith("[") && all[at] !== "@keys") named += 1;
    at += 1;
  }
  return all.slice(at);
}

function tokens(path: string): string[] {
  return path
    .replace(/^(?:url|origin):/, "")
    .replace(/#url$/, "")
    .split(".")
    .flatMap((part) => part.match(/\[\??[a-z]*\]|\{\}|@keys|[^[\]{}@]+/g) ?? []);
}

function nest(path: string, leaf: unknown): unknown {
  let value = leaf;
  for (const part of [...tokens(path)].reverse()) {
    if (part.startsWith("[")) value = [filtered(value, part)];
    else if (part === "{}" || part === "*") value = { any: value };
    else if (part !== "@keys") value = { [part]: value };
  }
  return value;
}

const FILTERS: Readonly<Record<string, Record<string, string>>> = {
  "[?env]": { type: "env" },
  "[?header]": { type: "header" },
  "[?credential]": { key: "api_token" },
};

function filtered(item: unknown, marker: string): unknown {
  const fields = FILTERS[marker];
  return fields && typeof item === "object" && item !== null && !Array.isArray(item) ? { ...item, ...fields } : item;
}

function decorate(body: unknown, cover: string): unknown {
  let nodes: unknown[] = [body];
  for (const token of tokens(cover)) {
    if (token === "@keys") break;
    if (token.startsWith("[")) {
      nodes = nodes.flatMap((node) => (Array.isArray(node) ? node : []));
      const fields = FILTERS[token];
      if (fields) for (const node of nodes) if (typeof node === "object" && node !== null) Object.assign(node, fields);
      continue;
    }
    nodes = nodes
      .flatMap((node) => (Array.isArray(node) ? node : [node]))
      .flatMap((node) => {
        if (typeof node !== "object" || node === null) return [];
        const record = node as Record<string, unknown>;
        if (token === "*" || token === "{}") return Object.values(record);
        return Object.hasOwn(record, token) ? [record[token]] : [];
      });
  }
  return body;
}

function leafFor(path: string, marker: string): string {
  return /^(?:url|origin):|#url$/.test(path) ? `https://user:${marker}@example.com/?token=${marker}` : marker;
}

const verdictPaths = (verdict: ValueSafetyTable["operations"][string]): string[] =>
  verdict.verdict === "refuse" ? [] : [...(verdict.verdict === "redact" ? verdict.paths : []), ...(verdict.keep ?? [])];

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);

export interface ReviewProblems {
  stale: string[];
  unreviewed: string[];
  invalid: string[];
  unresolved: string[];
  uncovered: string[];
  shapeLeaks: string[];
  keepLeaks: string[];
  pathLeaks: string[];
  resourceLeaks: string[];
}

export function reviewProblems(review: ValueSafetyReview): ReviewProblems {
  const { table, index, candidates } = review;
  const acknowledged = review.absent ?? table.absent;
  const safety = valueSafety(table, () => index);
  const operations = Object.entries(table.operations);
  const indexedKeys = new Set(index.ops.map((op) => `${op.method} ${op.path}`));
  const fields = table.fields ?? {};
  const resources = table.resources;
  const dataPath = review.dataPath ?? ((field: string) => field);
  const problems: ReviewProblems = {
    stale: [],
    unreviewed: [],
    invalid: [],
    unresolved: [],
    uncovered: [],
    shapeLeaks: [],
    keepLeaks: [],
    pathLeaks: [],
    resourceLeaks: [],
  };

  if (candidates.digest !== review.source.digest) problems.stale.push("candidates digest is not the pinned digest");
  if (candidates.format !== script.VALUE_SAFETY_FORMAT) problems.stale.push("candidates format is not the detector's");
  const options = review.source.options?.valueSafety;
  if (
    JSON.stringify(candidates.options ?? {}) !==
    JSON.stringify(typeof options === "object" && options !== null ? options : {})
  ) {
    problems.stale.push("candidates options are not the source record's");
  }

  for (const key of Object.keys(candidates.candidates)) {
    if (!Object.hasOwn(table.operations, key)) problems.unreviewed.push(key);
  }

  for (const [key, verdict] of operations) {
    if (!indexedKeys.has(key)) problems.invalid.push(`${key}: not in the pinned index`);
    if (verdict.reason.trim() === "") problems.invalid.push(`${key}: no reason`);
    if (verdict.verdict === "redact" && verdict.paths.length === 0) problems.invalid.push(`${key}: no redact paths`);
    for (const reviewed of verdictPaths(verdict)) {
      if (!validPath(reviewed)) problems.invalid.push(`${key}: ${reviewed} is not in the path language`);
    }
  }
  for (const [field, reviewed] of Object.entries(fields)) {
    if (reviewed.reason.trim() === "") problems.invalid.push(`fields ${field}: no reason`);
    if (reviewed.verdict === "keep" && CORE_CREDENTIALS.has(field.toLowerCase())) {
      problems.invalid.push(`fields ${field}: a vendor-wide keep of a credential name`);
    }
  }
  for (const [key, paths] of Object.entries(table.embeddedUrls?.operations ?? {})) {
    if (!indexedKeys.has(key)) problems.invalid.push(`embeddedUrls ${key}: not in the pinned index`);
    for (const reviewed of paths) {
      if (!validPath(reviewed)) problems.invalid.push(`embeddedUrls ${key}: ${reviewed} is not in the path language`);
    }
  }
  for (const [type, rule] of Object.entries(resources?.rules ?? {})) {
    if (rule.reason.trim() === "") problems.invalid.push(`resource ${type}: no reason`);
    for (const reviewed of [...(rule.paths ?? []), ...(rule.withheld ?? []), ...(rule.verbatim ?? [])]) {
      if (!validPath(reviewed)) problems.invalid.push(`resource ${type}: ${reviewed} is not in the path language`);
    }
    if (rule.guest && !(rule.withheld ?? []).length) problems.invalid.push(`resource ${type}: a guest condition withholds nothing`);
  }

  const stamped = candidates.reviewed;
  const check = (label: string, paths: readonly string[], resolved: readonly string[], absent: readonly string[]) => {
    for (const reviewed of new Set(paths)) {
      if (resolved.includes(reviewed) || absent.includes(reviewed)) continue;
      problems.unresolved.push(`${label}: ${reviewed} (not in the pinned response schema; run providers:spec)`);
    }
    for (const reviewed of absent) {
      if (!paths.includes(reviewed)) problems.unresolved.push(`${label}: ${reviewed} acknowledged absent, not in the table`);
      if (resolved.includes(reviewed)) problems.unresolved.push(`${label}: ${reviewed} acknowledged absent, but it resolves`);
    }
    if (!sameSet([...new Set(paths)].filter((reviewed) => !absent.includes(reviewed)), resolved)) {
      problems.unresolved.push(`${label}: stamped paths differ from the table; run providers:spec`);
    }
  };
  for (const [key, verdict] of operations) {
    const paths = verdictPaths(verdict);
    if (paths.length === 0 && !stamped?.operations[key]) continue;
    check(key, paths, stamped?.operations[key] ?? [], acknowledged?.operations?.[key] ?? []);
  }
  for (const key of Object.keys(stamped?.operations ?? {})) {
    if (!Object.hasOwn(table.operations, key)) problems.unresolved.push(`${key}: stamped, but the table lacks it`);
  }
  for (const [type, rule] of Object.entries(resources?.rules ?? {})) {
    const guest = rule.guest
      ? [...Object.keys(rule.guest.bindings), ...Object.keys(rule.guest.unbound), ...Object.keys(rule.guest.requires ?? {})]
      : [];
    const paths = [...(rule.paths ?? []), ...(rule.withheld ?? []), ...(rule.verbatim ?? []), ...guest];
    check(`resource ${type}`, paths, stamped?.resources[type] ?? [], acknowledged?.resources?.[type] ?? []);
    if (rule.guest) {
      const declared = [...Object.keys(rule.guest.bindings), ...Object.keys(rule.guest.unbound)].sort();
      const schema = [...(stamped?.bindings?.[type] ?? [])].sort();
      for (const field of schema) {
        if (!declared.includes(field)) problems.unresolved.push(`resource ${type}: binding field ${field} is not reviewed`);
      }
      for (const field of declared) {
        if (!schema.includes(field)) problems.unresolved.push(`resource ${type}: ${field} is not a binding field in the pinned schema`);
      }
    }
  }

  const marker = "SCHEMA-SHAPED-SECRET";
  for (const [key, { fields: flagged }] of Object.entries(candidates.candidates)) {
    const verdict = table.operations[key];
    if (!verdict || verdict.verdict === "refuse") continue;
    const [method, template] = key.split(" ") as [string, string];
    const redacts = verdict.verdict === "redact" ? verdict.paths : [];
    const keeps = verdict.keep ?? [];
    for (const field of flagged) {
      const path = dataPath(field);
      if (path === undefined || path === "") continue;
      const named = segments(path);
      const scoped = named.length > 1 && (table.scopeMaps ?? []).includes(named.at(-2)!);
      const reviewedName = named.find((segment) => Object.hasOwn(fields, segment));
      const covered =
        scoped || reviewedName !== undefined || [...redacts, ...keeps].some((cover) => covers(cover, path));
      if (!covered) {
        problems.uncovered.push(`${key}: ${path}`);
        continue;
      }
      const kept =
        scoped ||
        keeps.some((cover) => names(cover, path)) ||
        (named.at(-1) !== undefined && fields[named.at(-1)!]?.verdict === "keep");
      if (kept) continue;
      const probes: string[] = [];
      for (const cover of redacts) {
        if (!reaches(cover, path) || /@keys/.test(cover)) continue;
        const shaped = nest([path, ...beyond(cover, named.length)].join("."), leafFor(cover, marker));
        probes.push(JSON.stringify(decorate(shaped, cover)));
      }
      const fieldReviewed = named.some((segment) => fields[segment]?.verdict === "redact");
      if (fieldReviewed) probes.push(JSON.stringify(nest(path, marker)));
      if (probes.length === 0 && reviewedName === undefined && !keeps.some((cover) => covers(cover, path))) {
        problems.shapeLeaks.push(`${key}: ${path} is covered by no redact path that reaches it`);
      }
      for (const probe of probes) {
        const out = JSON.stringify(safety.redact(JSON.parse(probe), method, template));
        if (out.includes(marker)) problems.shapeLeaks.push(`${key}: ${path} survives in ${out}`);
      }
    }
  }

  const keepMarker = "KEEP-SUBTREE-SECRET";
  const below = { entry: { access_token: keepMarker, nested: { private_key: keepMarker, api_key: keepMarker } } };
  for (const [key, verdict] of operations) {
    if (verdict.verdict === "refuse") continue;
    const [method, path] = key.split(" ") as [string, string];
    for (const keep of verdict.keep ?? []) {
      if (JSON.stringify(safety.redact(nest(keep, below), method, path)).includes(keepMarker)) {
        problems.keepLeaks.push(`${key}: ${keep}`);
      }
    }
  }
  for (const [field, reviewed] of Object.entries(fields)) {
    if (reviewed.verdict !== "keep") continue;
    if (JSON.stringify(safety.redact({ [field]: below }, "GET", "/")).includes(keepMarker)) {
      problems.keepLeaks.push(`fields: ${field}`);
    }
  }

  const pathMarker = "REDACT-PATH-SECRET";
  for (const [key, verdict] of operations) {
    if (verdict.verdict !== "redact") continue;
    const [method, path] = key.split(" ") as [string, string];
    for (const reviewed of verdict.paths) {
      if (/@keys/.test(reviewed)) continue;
      const out = safety.redact(nest(reviewed, leafFor(reviewed, pathMarker)), method, path);
      if (JSON.stringify(out).includes(pathMarker)) problems.pathLeaks.push(`${key}: ${reviewed}`);
    }
  }
  for (const [field, reviewed] of Object.entries(fields)) {
    if (reviewed.verdict !== "redact") continue;
    if (JSON.stringify(safety.redact({ deep: [{ [field]: pathMarker }] }, "GET", "/")).includes(pathMarker)) {
      problems.pathLeaks.push(`fields: ${field}`);
    }
  }

  if (resources) {
    const resourceMarker = "RESOURCE-RULE-SECRET";
    for (const [type, rule] of Object.entries(resources.rules)) {
      const guest = rule.guest;
      const allowed = (values: readonly string[]) => values[0] ?? null;
      const guestFields: Record<string, unknown> = Object.fromEntries(
        Object.entries(guest?.requires ?? {}).map(([field, values]) => [field, allowed(values)]),
      );
      const bound: Array<[string, Record<string, unknown>]> = guest
        ? [
            ...Object.keys(guest.bindings).map(
              (field): [string, Record<string, unknown>] => [field, { ...guestFields, [field]: "bound_x" }],
            ),
            ...Object.keys(guest.requires ?? {}).map(
              (field): [string, Record<string, unknown>] => [field, { ...guestFields, [field]: "not_reviewed" }],
            ),
          ]
        : [];
      const cases: Array<[string, readonly string[], Record<string, unknown>]> = [
        ["paths", rule.paths ?? [], {}],
        ...bound.map(([field, fields]): [string, readonly string[], Record<string, unknown>] => [
          `withheld when ${field} binds`,
          rule.withheld ?? [],
          fields,
        ]),
      ];
      for (const [label, paths, extra] of cases) {
        for (const reviewed of paths) {
          if (/@keys/.test(reviewed)) continue;
          const leaf = leafFor(reviewed, resourceMarker);
          const object = { ...(nest(reviewed, leaf) as object), ...extra, [resources.key]: type };
          const placements: Record<string, unknown> = {
            top: object,
            list: { [resources.key]: "list", data: [object] },
            expansion: { [resources.key]: "parent", child: { nested: [object] } },
            ...Object.fromEntries(
              (resources.partials ?? []).map((partial) => [
                `event ${partial}`,
                { [resources.key]: "event", data: { [resources.key]: object, [partial]: nest(reviewed, leaf) } },
              ]),
            ),
          };
          for (const [where, body] of Object.entries(placements)) {
            if (JSON.stringify(safety.redact(body, "GET", "/")).includes(resourceMarker)) {
              problems.resourceLeaks.push(`${type} ${label} ${reviewed}: ${where}`);
            }
          }
        }
      }
      for (const field of rule.verbatim ?? []) {
        const url = "https://pay.example.com/c/pay/cs_1#opaque-token-state";
        const plain = safety.redact({ ...guestFields, [resources.key]: type, [field]: url }, "GET", "/") as Record<
          string,
          unknown
        >;
        if (plain[field] !== url) problems.resourceLeaks.push(`${type} verbatim ${field}: altered for a guest`);
        for (const [binding, fields] of bound) {
          const out = safety.redact({ ...fields, [resources.key]: type, [field]: url }, "GET", "/") as Record<
            string,
            unknown
          >;
          if (out[field] === url) problems.resourceLeaks.push(`${type} verbatim ${field}: kept while ${binding} binds`);
        }
      }
    }
  }
  return problems;
}

const EMPTY: ReviewProblems = {
  stale: [],
  unreviewed: [],
  invalid: [],
  unresolved: [],
  uncovered: [],
  shapeLeaks: [],
  keepLeaks: [],
  pathLeaks: [],
  resourceLeaks: [],
};

export function describeValueSafety(name: string, harness: ValueSafetyHarness): void {
  const { table } = harness;
  const operations = Object.entries(table.operations);

  describe(`${name} value safety`, () => {
    it("matches the detection script's credential vocabulary and metadata lists", () => {
      expect(CREDENTIAL_WORDS).toEqual(script.CREDENTIAL_WORDS);
      expect(CREDENTIAL_SUFFIX.source).toBe(script.CREDENTIAL_SUFFIX.source);
      expect(METADATA_SUFFIXES).toEqual(script.METADATA_SUFFIXES);
      expect(METADATA_NAMES).toEqual(script.METADATA_NAMES);
      for (const sample of ["clientSecret", "x-vercel-protection-bypass", "privateKeyPem", "jwt", "tokenId", "input_tokens"]) {
        expect(credentialName(sample), sample).toBe(script.credentialName(sample));
      }
    });

    it("INV-5: reviews every flagged operation, every path against the pinned schema, and every flagged field in its shape", () => {
      expect(reviewProblems(harness)).toEqual(EMPTY);
    });

    it("INV-5: holds the reviewed verdict counts", () => {
      const counts = { refuse: 0, redact: 0, safe: 0 };
      for (const [, verdict] of operations) counts[verdict.verdict] += 1;
      expect(counts).toEqual(harness.counts);
    });

    it("INV-5: a reviewed path removes a client secret by name on any operation, beside private values sharing part of its name or echoed as keys, and every decision input a private value alters fails closed, directly and from programs on writable and read-only endpoints", async () => {
      const safety = valueSafety(table, () => harness.index);
      expect(safety.redact({ client_secret: "S" }, "GET", "/")).toEqual({ client_secret: REDACTED });
      const held = "pi_1_secret_VENDOR_HELD_0001";
      const [short, long] = ["ecre", "my-client_se-key"];
      const [hex, tailHex, entityHex] = [
        "2a4d6bf783019ec5a87b2c04ef6d319c7b4e05f2a619e8bd3c07e9a5f8ae5c9d",
        "9f1c3e5a7b2d4f6081a3c5e7f9b1d3f5a7c9e1b3d5f7091a2b3c4d5e6f708192",
        "c4e1a7d3f9b5208e6a1c7d3f9b5e2a8c4f0d6b2e8a4c1f7d3b9e5a2c8f4d0b6e",
      ];
      const token = "sk_live_A7vJp9nR-2tW6qK8c-M4zX1sF5-hL3dB0uY";
      const [plus, url] = ["QUJD".repeat(20), "QkNE".repeat(20)];
      const encode = (text: string, form: (code: number) => string) => Array.from(text, (c) => form(c.charCodeAt(0))).join("");
      const altering = [
        "TOKE",
        "head",
        "KEY=",
        "https:/",
        "on/js",
        "alue",
        "Authorization: Bearer",
        "Cookie: public=",
        `Authorization: Bearer ${token.slice(0, -7)}`,
      ];
      const resources = table.resources ? ["portal", "login_li", "webhook_", "ess_tok", "secret=whsec_"] : [];
      const signing = table.embeddedUrls
        ? [
            "Signatur",
            "X-Goog-Credential=",
            "X-Amz-Security-Token=",
            `X-Goog-Signature=${tailHex.slice(0, -7)}`,
            `X-Amz-Security-Token=${plus}`,
            `X-Goog-Security-Token=${url}`,
            "X-Amz-Signature=&",
            "X-Amz-Security-Token&",
          ]
        : [];
      const all = [short, long, ...altering, ...resources, ...signing];
      const ordinary = "Keep this prose &amp; this query http://public.example/a?width=400&name=alice now.";
      const references = table.embeddedUrls
        ? {
            ordinary,
            representations: [
              "X&#45;Amz&#45;Signature",
              "X-Goog-Credenti&#97;l",
              encode("X-Amz-Security-Token", (code) => `&#x${code.toString(16)};`),
              encode("X-Goog-Signature", (code) => `%${code.toString(16)}`),
              "X&hyphen;Amz&hyphen;Credential",
              "X&amp;#45;Goog&amp;#45;Security-Token",
              "X&dash;Amz&dash;Signature",
            ].map((spelling) => ({
              note: `diagnostic ${spelling}=VENDOR_HELD_REPRESENTATION&name=alice now`,
              nested: `diagnostic ${spelling}&amp;#61;&#86;ENDOR_HELD_REPRESENTATION&name=alice now`,
              reference: `diagnostic ${spelling}=&quot;VENDOR_HELD_REPRESENTATION&name=alice now`,
              link: `see https://files.example/a?${spelling}=VENDOR_HELD_REPRESENTATION&name=alice now`,
            })),
            diagnostics: [
              encode("VENDOR_HELD_DECIMAL", (code) => `&#${code};`),
              encode("VENDOR_HELD_HEX", (code) => `&#x${code.toString(16)};`),
              "&amp;&equals;&plus;&sol;VENDOR_HELD_NAMED",
              "mixed&#50;&#x61;&plus;VENDOR_HELD_MIXED",
              "&amp;#50;&#38;#x61;VENDOR_HELD_NESTED",
            ].map((value) => ({
              separator: `diagnostic X-Amz-Security-Token&amp;#61;VENDOR_HELD_SEPARATOR_${value.length}&name=alice now`,
              split: `diagnostic X-Amz-Security-Token&#61;VENDOR_HELD_SPLIT_${value.length}&name=alice now`,
              greedy: `diagnostic X-Amz-Security-Token=raw&#479VENDOR_HELD_GREEDY_${value.length}&name=alice now`,
              greedySplit: `diagnostic X-Amz-Security-Token&#619VENDOR_HELD_GREEDY_SPLIT_${value.length}&name=alice now`,
              note: `diagnostic X-Amz-Signature=${value}&name=alice now`,
              link: `see http://storage.example/f?X-Goog-Credential=${value}&name=alice now`,
              ...(table.resources
                ? { object: "charge", failure_message: `see http://storage.example/f?X-Amz-Signature=${value} now` }
                : {}),
            })),
          }
        : {};
      const pins = {
        type: "object",
        properties: { pins: { type: "array", items: { type: "string", writeOnly: true } } },
      } as const;
      const body = {
        ...references,
        client_secret: held,
        settings: { crm_secret: `${held}2` },
        [short]: "echoed",
        [long]: "echoed",
        records: [
          { name: "STRIPE_API_TOKEN", text: "VENDOR_HELD_LABEL" },
          { type: "secret_text", name: "x", text: "VENDOR_HELD_TYPE" },
          { type: "header", key: "X-Custom", value: "VENDOR_HELD_HEADER" },
        ],
        env: ["API_KEY=VENDOR_HELD_ENV"],
        destination: "https://hooks.example/services/VENDOR_HELD_DEST",
        echo: "Authorization: Bearer sk_live_VENDOR_HELD_BEARER\nRetry after checking permissions.",
        trace: "Cookie: public=tracking123456; session=VENDOR_HELD_COOKIE\nRetry after checking permissions.",
        dump: `Authorization: Bearer ${token}\nRetry after checking permissions.`,
        ...(table.resources
          ? {
              data: [
                { object: "billing_portal.session", url: "http://billing.stripe.com/p/session/VENDOR_HELD_PORTAL" },
                { object: "login_link", url: "http://connect.stripe.com/express/VENDOR_HELD_LOGIN" },
                { object: "webhook_endpoint", url: "http://hooks.example/p/VENDOR_HELD_HOOK" },
                {
                  object: "event",
                  data: {
                    object: { object: "login_link", url: "http://connect.stripe.com/express/x" },
                    previous_attributes: { url: "http://connect.stripe.com/express/VENDOR_HELD_PARTIAL" },
                  },
                },
                { object: "charge", failure_message: "see http://bank.example/r?access_token=VENDOR_HELD_PARAM now" },
                { object: "charge", failure_message: "hook http://hooks.example/w?secret=whsec_VENDOR_HELD_WHSEC now" },
                {
                  object: "charge",
                  failure_message: `sig http://storage.example/f?X-Goog-Credential=${encode(entityHex, (code) => `&#${code};`)} now`,
                },
              ],
            }
          : {}),
        ...(table.embeddedUrls
          ? {
              note: "get http://bucket.s3.amazonaws.com/f?X-Amz-Signature=VENDOR_HELD_SIGN now",
              split: "get http://bucket.storage.example/f?X-Goog-Credential=VENDOR_HELD_GOOG now",
              encoded: `get http://bucket.storage.example/f?X-Amz-Security-Token=${encode(hex, (code) => `%${code.toString(16)}`)} now`,
              tail: `get http://bucket.storage.example/f?X-Goog-Signature=${tailHex} now`,
              symbols: `diagnostic X-Amz-Security-Token=${plus}+/+/+/+/ now`,
              safe: `diagnostic X-Goog-Security-Token=${url}-_-_-_-_ now`,
            }
          : {}),
      };
      const stream =
        '{"client_secret":"VENDOR_HELD_STREAM","note":"streamed"}\n' +
        '{"src":"/","headers":[{"key":"X-Custom","value":"VENDOR_HELD_ROUTE"}]}\n' +
        JSON.stringify(references) + "\n";
      let streaming = false;
      const echo = () => (streaming ? harness.echo.stream : undefined) ?? harness.echo;
      let full = true;
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async () => {
        const data = full ? body : references;
        if (streaming && harness.streamFormat === "json") {
          const text = JSON.stringify(full ? [
            { client_secret: "VENDOR_HELD_STREAM", note: "streamed" },
            { src: "/", headers: [{ key: "X-Custom", value: "VENDOR_HELD_ROUTE" }] },
            data,
          ] : data);
          const encoded = new TextEncoder().encode(text);
          return new Response(new ReadableStream({
            start(controller) {
              const middle = Math.floor(encoded.length / 2);
              controller.enqueue(encoded.slice(0, middle));
              controller.enqueue(encoded.slice(middle));
              controller.close();
            },
          }), { headers: { "content-type": "application/json" } });
        }
        return streaming
          ? new Response(full ? stream : JSON.stringify(references) + "\n", {
              headers: { "content-type": "application/x-ndjson" },
            })
          : Response.json({ success: true, result: data, ...data });
      }) as typeof fetch;
      const clean = (out: unknown, path: string) => {
        const text = JSON.stringify(out);
        if (full) {
          expect(text).toContain("echoed");
          expect(text).toContain("streamed");
        }
        if (table.embeddedUrls) expect(text).toContain(ordinary);
        const shown = text
          .replace(/%([0-9a-f]{2})/gi, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
          .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
          .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
          .replace(/#x([0-9a-f]+);/gi, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
          .replace(/#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
        expect.soft(shown.match(/VENDOR_HELD\w*/g) ?? [], `${path}: ${text}`).toEqual([]);
        for (const held of [hex, entityHex, tailHex.slice(-7), token.slice(-7), "+/+/+/+/", "-_-_-_-_"])
          expect(shown, text).not.toContain(held);
        expect(text).not.toContain(long);
        expect(text).not.toMatch(/\\?"ecre\\?"/);
      };
      const both = async (call: () => Promise<unknown>) => {
        streaming = false;
        const json = await call();
        streaming = true;
        return [json, await call()];
      };
      const exercise = async (submitted: string[]) => {
        full = submitted === all;
        const mode = full ? "overlap" : submitted.length === 0 ? "no private value" : "unrelated private value";
        const ctx = { ...harness.ctx(), requestScope: {} };
        requestSentSecrets(ctx).arguments({ pins: submitted }, pins);
        clean(await both(() => harness.connector().callTool(echo().tool, echo().args, ctx)), `${mode}, direct`);
        const credential = (await harness.ctx().credential!.getAll())!["value"]!;
        for (const readOnly of [false, true]) {
          const connector = harness.connector();
          const storage = memoryStorage();
          const credentialVault = new CredentialVault(storage, TEST_VAULT_KEY);
          await credentialVault.set(connector.id, credential, "operator");
          const writer = api("pins", {
            tools: [
              {
                name: "set_pins",
                description: "Save PINs",
                annotations: { readOnlyHint: false },
                inputSchema: pins,
                handler: async () => ({ ok: true }),
              },
            ],
          });
          const refusals: unknown[] = [];
          const executor: Executor = {
            execute: async (_code, providers) => {
              const host = providers[0]!.fns;
              await host.call!("pins.set_pins", { pins: submitted }).catch((error: unknown) => refusals.push(error));
              return {
                result: await both(() => host.call!(`${connector.id}.${echo().tool}`, echo().args)),
                logs: [],
              };
            },
          };
          const registry = makeRegistry([writer, connector], { storage, credentialVault });
          await harness.prepare?.(connector, registry.contextFor(connector.id, "https://connecta.test"));
          const run = createExecuteTool(registry, "https://connecta.test", executor, silentLogger, undefined, {
            readOnly,
          });
          const result = await run({ code: "async () => {}" });
          expect(result.isError, JSON.stringify(result)).toBeFalsy();
          expect(refusals).toEqual(readOnly ? [expect.objectContaining({ code: "read_only_endpoint" })] : []);
          clean(result, `${mode}, execute_code, ${readOnly ? "read-only" : "writable"}`);
        }
      };
      try {
        for (const submitted of table.embeddedUrls ? [all, [], ["unrelated-private"]] : [all]) await exercise(submitted);
      } finally {
        globalThis.fetch = realFetch;
      }
    });

    describe("refusals", () => {
      const realFetch = globalThis.fetch;
      let sent = 0;
      let respond: (() => Response) | undefined;
      beforeEach(() => {
        sent = 0;
        respond = undefined;
        globalThis.fetch = (async () => {
          sent += 1;
          return respond ? respond() : Response.json({});
        }) as typeof fetch;
      });
      afterEach(() => {
        globalThis.fetch = realFetch;
      });

      it("INV-3: the generic tools refuse every refuse verdict before anything is sent", async () => {
        const connector = harness.connector();
        const tool = (kind: string) => `${table.title.toLowerCase()}_api_${kind}`;
        const fill = harness.fill ?? ((template: string) => template.replace(/\{[^}]+\}/g, "x"));
        const reached: string[] = [];
        for (const [key, verdict] of operations) {
          if (verdict.verdict !== "refuse") continue;
          const [method, template] = key.split(" ") as [string, string];
          const read = method === "GET" || method === "HEAD";
          const error = await connector
            .callTool(
              read ? tool("read") : tool("write"),
              { ...(read && method === "GET" ? {} : { method }), path: fill(template) },
              harness.ctx(),
            )
            .then(
              () => undefined,
              (caught: unknown) => caught,
            );
          if (
            !(error instanceof ConnectorCallError) ||
            !error.message.includes(`Connecta refuses ${method} ${template}.`)
          ) {
            reached.push(`${key}: ${error instanceof Error ? error.message : "answered"}`);
          }
        }
        expect(reached).toEqual([]);
        expect(sent).toBe(0);
      });

      it("INV-5: withholds the vendor's error text for a reviewed operation", async () => {
        const marker = "ECHOED-SECRET-VALUE";
        respond = () => harness.echo.respond(marker);
        const error = await harness
          .connector()
          .callTool(harness.echo.tool, harness.echo.args, harness.ctx())
          .then(
            () => undefined,
            (caught: unknown) => caught,
          );
        expect(error).toBeInstanceOf(ConnectorCallError);
        expect(sent).toBe(1);
        expect((error as ConnectorCallError).message).not.toContain(marker);
      });
    });
  });
}
