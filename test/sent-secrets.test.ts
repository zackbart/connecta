import { wrapViewCredentials } from "../src/runtime/call.js";
import { beforeEach as beforeTransportTest } from "vitest";
import { installOwnedTransport } from "./fixtures/owned-transport.js";

beforeTransportTest(() => {
  installOwnedTransport();
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { api } from "../src/connectors/api.js";
import { guardedFetch } from "../src/connectors/guarded-fetch.js";
import { remoteMcp, type RemoteMcpAuth } from "../src/connectors/remote-mcp.js";
import { CatalogService } from "../src/catalog-service.js";
import { ConnectorCallError, echoedCallArgs } from "../src/errors.js";
import { buildSandboxProviders, createExecuteTool } from "../src/execute.js";
import { createMetaTools } from "../src/meta-tools.js";
import { EXECUTE_OUTPUT } from "../src/meta-output.js";
import { InvocationService } from "../src/invocation.js";
import { reuseCleanScans, SentSecrets, sentSecretsFor } from "../src/sent-secrets.js";
import { followRedactedCopies } from "../src/redaction-identity.js";
import { validateToolInput } from "../src/validate.js";
import { CredentialVault } from "../src/credentials.js";
import { memoryStorage } from "../src/storage/memory.js";
import { scopes } from "../src/storage/keys.js";
import { seedGrant } from "./fixtures/oauth.js";
import type { Connector, ConnectorContext, Executor, JsonSchema } from "../src/types.js";
import { httpDownstream } from "./fixtures/downstream-mcp.js";
import { connectorContext, scriptedExecutor, spyLogger } from "./fixtures/misc.js";
import { modernRequest } from "./fixtures/client-identity.js";
import { mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { accessTokens } from "../src/access-tokens.js";
import { operatorUi } from "../src/ui.js";
import { issueAgentToken } from "./helpers/agent-tokens.js";
import { activitySink, createTestConnecta, makeRegistry, silentLogger, TEST_VAULT_KEY } from "./helpers.js";

const BASE = "https://connecta.test";
const SECRET = "zq7-echo/+with=encoding";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function diagnostic(secret: string): string {
  return `Permission refused: ${secret}; ${encodeURIComponent(secret)}; ${btoa(secret)}.\nAuthorization: Bearer ${secret}\nCookie: session=opaque\nRetry after checking permissions.`;
}

async function exercise(connector: Connector, options: Parameters<typeof makeRegistry>[1] = {}) {
  const logger = spyLogger();
  const registry = makeRegistry([connector], { ...options, logger: logger.logger });
  const activity = activitySink();
  const invocation = new InvocationService(registry, new CatalogService(registry, BASE), activity.activity);
  const outcome = await invocation.invoke(`${connector.id}.read`, {}, { source: "call_tool" });
  const providers = await buildSandboxProviders(registry, BASE, silentLogger);
  const host = providers.find((provider) => provider.name === "connecta")!;
  let failure: any;
  try {
    await host.fns.call!(`${connector.id}.read`, {});
  } catch (error) {
    failure = error;
  }
  expect(outcome).toMatchObject({ ok: false });
  expect(failure).toBeInstanceOf(Error);
  expect(JSON.stringify(outcome)).not.toContain(SECRET);
  expect(failure.message).not.toContain(SECRET);
  expect(JSON.stringify(failure)).not.toContain(SECRET);
  expect(JSON.stringify(failure.cause) ?? "").not.toContain(SECRET);
  expect(JSON.stringify(activity.events)).not.toContain(SECRET);
  expect(logger.warnings().join(" ")).not.toContain(SECRET);
  return { outcome, failure };
}

describe("call-scoped sent credentials", () => {
  it("INV-5: execute_code keeps schema-valid integer hostCalls through the final MCP envelope redaction (#1118)", async () => {
    const called = vi.fn();
    const app = createTestConnecta({
      serverInfo: { name: "examplecorp-connecta", version: "1" },
      logger: silentLogger,
      connectors: [
        {
          id: "notes",
          kind: "api",
          listTools: async () => [{ name: "read", annotations: { readOnlyHint: true } }],
          callTool: async (_name, _args, ctx) => {
            sentSecretsFor(ctx).secret("alice@examplecorp.com");
            called();
            return { count: 10, name: "examplecorp-connecta" };
          },
        },
      ],
      executor: {
        execute: async (_code, providers) => ({ result: await providers[0]!.fns.call!("notes.read", {}) }),
      },
    });
    try {
      const body = await readJsonRpc(
        await app.fetch(
          modernRequest("tools/call", {
            name: "execute_code",
            arguments: { code: 'async () => await connecta.call("notes.read")' },
          }),
        ),
      );
      expect(called).toHaveBeenCalledOnce();
      expect(body.error).toBeUndefined();
      expect(body.result.isError).toBeFalsy();
      expect(body.result.structuredContent).toMatchObject({
        result: { data: { count: 10, name: "[redacted]-connecta" } },
        hostCalls: { attempted: 1, admitted: 1, succeeded: 1, failed: 0 },
      });
      expect((await EXECUTE_OUTPUT["~standard"].validate(body.result.structuredContent)).issues).toBeUndefined();
      expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
      expect(body.result._meta["io.modelcontextprotocol/serverInfo"].name).toBe("[redacted]-connecta");
    } finally {
      await app.close();
    }
  });

  it("INV-5: copies nested error data and causes without raw, prefixed, encoded or Basic credentials, and withholds a header line whose name or credential prefix a private value took", () => {
    const secrets = new SentSecrets();
    secrets.header(`Basic ${btoa(`account:${SECRET}`)}`);
    const cause = new Error(diagnostic(SECRET));
    const error = Object.assign(new ConnectorCallError("invalid_args", diagnostic(SECRET), { cause }), {
      data: { nested: diagnostic(SECRET), [SECRET]: [cause] },
    });
    const redacted = secrets.redact(error);
    expect(redacted).toBeInstanceOf(ConnectorCallError);
    expect(redacted).not.toBe(error);
    expect(redacted.cause).not.toBe(cause);
    for (const text of [
      redacted.message,
      redacted.stack,
      (redacted.cause as Error).message,
      JSON.stringify(redacted),
    ]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(encodeURIComponent(SECRET));
      expect(text).not.toContain(btoa(SECRET));
      expect(text).not.toContain("session=opaque");
    }
    expect(redacted.message).toContain("Permission refused");
    expect(redacted.message).toContain("Retry after checking permissions");
    expect(error.message).toContain(SECRET);
    const scrub = (pin: string, text: string) => {
      const one = new SentSecrets();
      one.arguments({ pin }, { type: "object", properties: { pin: { type: "string", writeOnly: true } } });
      return one.redact(text);
    };
    const token = "sk_live_A7vJp9nR-2tW6qK8c-M4zX1sF5-hL3dB0uY";
    expect(scrub("Authorization: Bearer", `Authorization: Bearer ${token}\nRetry`)).toBe("[redacted]\nRetry");
    expect(scrub("Cookie: public=", "Cookie: public=tracking123456; session=VENDOR_HELD_0003")).toBe("[redacted]");
    expect(scrub(`Authorization: Bearer ${token.slice(0, -7)}`, `Authorization: Bearer ${token}`)).toBe("[redacted]");
    expect(scrub("tion: Be", `Authorization: Bearer ${token}`)).toBe("Authoriza[redacted]");
    expect(scrub("X-Api-", "X-Api-Key: VENDOR_HELD_0002")).toBe("[redacted]Key: [redacted]");
    expect(scrub("Auth", `X-${"a".repeat(300)}Authorization: ${token}`)).toBe(
      `X-${"a".repeat(300)}[redacted]orization: [redacted]`,
    );
    expect(scrub("Auth", `Authorization${" ".repeat(80)}: ${token}`)).toBe(
      `[redacted]orization${" ".repeat(80)}: [redacted]`,
    );
    expect(scrub("hunter22", "hunter22 opens this line")).toBe("[redacted] opens this line");
  });

  it("INV-5: ordinary diagnostics and results keep their text, including copied plain results", () => {
    const secrets = new SentSecrets();
    secrets.add(SECRET);
    const error = new ConnectorCallError("invalid_args", "The token field requires an ordinary repository name.");
    const result = { content: [{ type: "text", text: "Bearer authentication refused for this repository." }] };
    const safe = secrets.redact(error);
    expect(safe).not.toBe(error);
    expect(safe).toBeInstanceOf(ConnectorCallError);
    expect([safe.code, safe.message, safe.retryable]).toEqual([error.code, error.message, error.retryable]);
    expect(secrets.redact(result)).toEqual(result);
  });

  it("INV-5: a minted input key stays a key, and a credential spelling it is still redacted in every value position", () => {
    const key = "connecta_auth";
    const output = () => ({
      inputRequests: { [key]: { params: { message: key, url: `https://example.test/${key}` } } },
      nested: { note: `answer under ${key}`, list: [key, { [`${key}_extra`]: 1 }] },
      json: JSON.stringify({ [key]: key }),
      error: new ConnectorCallError("invalid_args", `refused ${key}`),
      containing: { [`x_${key}`]: 1 },
      contained: { connecta: 1 },
      cased: { [key.toUpperCase()]: 1 },
    });
    const secrets = new SentSecrets();
    secrets.add(key);
    secrets.add(key.toUpperCase());
    secrets.mintedKey(key);
    const unminted = new SentSecrets();
    unminted.add(key);
    expect(Object.keys((unminted.redact(output()) as any).inputRequests)).toEqual(["[redacted]"]);
    const redacted = secrets.redact(output()) as any;
    expect(Object.keys(redacted.inputRequests)).toEqual([key]);
    expect(redacted.inputRequests[key].params).toEqual({
      message: "[redacted]",
      url: "https://example.test/[redacted]",
    });
    expect(redacted.nested).toEqual({
      note: "answer under [redacted]",
      list: ["[redacted]", { "[redacted]_extra": 1 }],
    });
    expect(JSON.parse(redacted.json)).toEqual({ [key]: "[redacted]" });
    expect(redacted.error.message).toBe("refused [redacted]");
    expect(redacted.error.stack).not.toContain(key);
    expect(redacted.containing).toEqual({ "x_[redacted]": 1 });
    expect(redacted.contained).toEqual({ "[redacted]": 1 });
    expect(redacted.cased).toEqual({ "[redacted]": 1 });
    const rest = JSON.stringify(redacted).replaceAll(`"${key}":`, "").replaceAll(`\\"${key}\\":`, "");
    expect(rest).not.toContain(key);
  });

  describe("INV-5: the private call arguments output redaction registers", () => {
    const secret = { type: "string", writeOnly: true };
    const registered = (args: Record<string, string>, schema: JsonSchema) => {
      const secrets = new SentSecrets();
      secrets.arguments(args, schema);
      return Object.fromEntries(Object.entries(args).map(([name, value]) => [name, secrets.redact(value) !== value]));
    };

    it("registers a field private in any alternative, and no field public in all of them", () => {
      const args = { alpha: "alpha-private-0001", bravo: "bravo-private-0002", charlie: "charlie-public-0003" };
      for (const keyword of ["oneOf", "anyOf"])
        expect(
          registered(args, { [keyword]: [{ properties: { alpha: secret } }, { properties: { bravo: secret } }] }),
          keyword,
        ).toEqual({ alpha: true, bravo: true, charlie: false });
    });

    it("never compiles a public-only schema, whatever its size, and registers everything when a private one cannot compile", () => {
      const wide = Object.fromEntries(Array.from({ length: 4096 }, (_, i) => [`p${i}`, { type: "string" }]));
      const args = { p0: "public-value-0001", pin: "pin-private-0002" };
      expect(registered(args, { properties: wide })).toEqual({ p0: false, pin: false });
      expect(registered(args, { properties: { ...wide, pin: secret } })).toEqual({ p0: true, pin: true });
    });

    it("finds a private annotation that only a definition holds", () => {
      const args = { pin: "pin-private-0001", label: "label-public-0002" };
      expect(
        registered(args, { $defs: { pin: secret }, properties: { pin: { $ref: "#/$defs/pin" }, label: {} } }),
      ).toEqual({ pin: true, label: false });
    });

    it("registers every submitted value when a private annotation exists but its location cannot be resolved", () => {
      const args = { pin: "pin-private-0001", label: "label-public-0002" };
      expect(registered(args, { properties: { pin: secret, label: { $dynamicRef: "#node" } } })).toEqual({
        pin: true,
        label: true,
      });
    });

    it("registers every submitted value when a writeOnly annotation is not a boolean, as the echo withholds it", () => {
      const args = { pin: "pin-private-0001", label: "label-public-0002" };
      for (const writeOnly of ["true", 1, null]) {
        const schema = { properties: { pin: { type: "string", writeOnly }, label: { type: "string" } } } as JsonSchema;
        expect(echoedCallArgs(args, schema), String(writeOnly)).toEqual({ argsRedacted: true });
        expect(registered(args, schema), String(writeOnly)).toEqual({ pin: true, label: true });
      }
    });

    it.each([["true"], [1], [null], [0], [""], [{}]] as const)(
      "redacts every submitted value a downstream result or error repeats when writeOnly is %j, and none under false or no writeOnly",
      (writeOnly) => {
        const args = { pin: "pin-private-0001", label: "label-public-0002" };
        const schema = (pin: object, label: object = {}) =>
          ({ properties: { pin: { type: "string", ...pin }, label: { type: "string", ...label } } }) as JsonSchema;
        const repeated = (annotated: JsonSchema) => {
          const secrets = new SentSecrets();
          secrets.arguments(args, annotated);
          const result = { content: [{ type: "text", text: `stored-receipt-9K3W ${args.pin} ${args.label}` }] };
          const error = new ConnectorCallError("invalid_args", `stored-receipt-9K3W ${args.pin} ${args.label}`);
          return [JSON.stringify(secrets.redact(result)), secrets.redact(error).message];
        };
        expect(echoedCallArgs(args, schema({ writeOnly }))).toEqual({ argsRedacted: true });
        for (const text of repeated(schema({ writeOnly }))) {
          expect(text).toContain("stored-receipt-9K3W");
          expect(text).toContain("[redacted]");
          expect(text).not.toContain(args.pin);
          expect(text).not.toContain(args.label);
        }
        for (const control of [{ writeOnly: false }, {}]) {
          expect(echoedCallArgs(args, schema(control))).toEqual({ args });
          for (const text of repeated(schema(control))) {
            expect(text).toContain(args.pin);
            expect(text).toContain(args.label);
          }
        }
        expect(registered(args, schema({ writeOnly: true }, { writeOnly: false }))).toEqual({
          pin: true,
          label: false,
        });
      },
    );

    it("registers every submitted value where a reference cannot be followed, and none for an in-document schema without a private annotation, while the echo withholds both", () => {
      const args = { pin: "pin-private-0001", label: "label-public-0002" };
      const at = (pin: unknown, rest: object = {}) =>
        ({ ...rest, properties: { pin, label: { type: "string" } } }) as JsonSchema;
      const withPrivateLabel = (schema: JsonSchema) =>
        ({ ...schema, properties: { ...(schema.properties as object), label: secret } }) as JsonSchema;
      const dangling = [
        at({ $ref: "#/$defs/missing" }),
        at({ $ref: "https://schemas.example/private.json" }),
        at({ $ref: "#unknown-anchor" }),
        at({ $ref: "#/__proto__" }),
        at({ $ref: "#/$defs/a~2b" }, { $defs: { "a~2b": {} } }),
        at({ $ref: "#/%E0%A4%A" }),
        at({ $dynamicRef: "#node" }),
        at({ $recursiveRef: "#" }),
        at({}, { additionalProperties: { $ref: "#/$defs/missing" } }),
      ];
      const inDocument = [
        at({ $ref: "#" }),
        at({ $ref: "#/$defs/node" }, { $defs: { node: { properties: { child: { $ref: "#/$defs/node" } } } } }),
        at({ $id: "urn:connecta-test:nested", type: "string" }),
        at({ properties: [{}] }),
        at({ prefixItems: [{}], items: [{}] }),
        at({}, { allOf: [] }),
        at({}, { oneOf: [] }),
        at({}, { anyOf: [] }),
        at(5),
      ];
      for (const schema of [...dangling, ...inDocument]) {
        const name = JSON.stringify(schema);
        expect(echoedCallArgs(args, schema), name).toEqual({ argsRedacted: true });
        expect(echoedCallArgs(args, withPrivateLabel(schema)), name).toEqual({ argsRedacted: true });
        expect(registered(args, withPrivateLabel(schema)), name).toEqual({ pin: true, label: true });
      }
      for (const schema of dangling)
        expect(registered(args, schema), JSON.stringify(schema)).toEqual({ pin: true, label: true });
      for (const schema of inDocument)
        expect(registered(args, schema), JSON.stringify(schema)).toEqual({ pin: false, label: false });
    });

    it("matches values a malformed annotation registers by the same length tiers as any private value", () => {
      const secrets = new SentSecrets();
      secrets.arguments(
        { a: "ab", b: "wxyz", c: "phrase-value-0001" },
        { properties: { a: { type: "string", writeOnly: "true" } } },
      );
      expect(
        ["ab", "about tabs", "awxyzb", "wxy", "see value-00 here", "see value-0 here"].map((text) =>
          secrets.redact(text),
        ),
      ).toEqual(["[redacted]", "about tabs", "a[redacted]b", "wxy", "see [redacted] here", "see value-0 here"]);
    });

    it("reads each schema object once, through a shared definition and a cycle", () => {
      const reads = new Map<object, number>();
      const readOnce = <T extends object>(target: T): T =>
        new Proxy(target, {
          ownKeys(object) {
            const count = (reads.get(object) ?? 0) + 1;
            reads.set(object, count);
            if (count > 1) throw new Error("schema object read twice");
            return Reflect.ownKeys(object);
          },
        });
      const labelSchema = { type: "string" };
      const label = readOnce(labelSchema);
      const node: Record<string, unknown> = { type: "object" };
      const cyclic = readOnce(node);
      node["properties"] = readOnce({ self: cyclic, again: cyclic, first: label, second: label });
      const args = { first: "first-public-0001", second: "second-public-0002" };
      expect(registered(args, cyclic as JsonSchema)).toEqual({ first: false, second: false });
      expect(reads.get(labelSchema)).toBe(1);
      expect(reads.get(node)).toBe(1);
    });

    describe("schema position", () => {
      const args = { title: "Customer survey", note: "quarterly-feedback" };
      const output = `Created "${args.title}" with ${args.note}`;
      const recursive = (schema: Record<string, unknown>) =>
        ({
          ...schema,
          properties: {
            title: { type: "string" },
            note: { type: "string" },
            parent: { $ref: "#" },
            ...(schema["properties"] as object),
          },
        }) as JsonSchema;
      const redacted = (schema: JsonSchema) => {
        const secrets = new SentSecrets();
        secrets.arguments(args, schema);
        return secrets.redact(output);
      };

      it("reads no property, definition or dependency name as a keyword, so a schema that only names one registers nothing", () => {
        const named = [
          recursive({ properties: { writeOnly: { type: "boolean" } } }),
          recursive({ properties: { writeOnly: { type: "boolean", default: true } } }),
          recursive({ properties: { writeOnly: true } }),
          recursive({ properties: { $ref: { type: "string" } } }),
          recursive({ properties: { $dynamicRef: { type: "string" }, $recursiveRef: { type: "string" } } }),
          recursive({ $defs: { writeOnly: { type: "boolean" }, $ref: { type: "string" } } }),
          recursive({ definitions: { writeOnly: true } }),
          recursive({ patternProperties: { writeOnly: { type: "string" } } }),
          recursive({ dependentSchemas: { $ref: { required: ["title"] } } }),
          recursive({ dependencies: { writeOnly: ["title"] } }),
          recursive({ properties: { properties: { type: "object", properties: { writeOnly: { type: "boolean" } } } } }),
        ];
        for (const schema of named) {
          const name = JSON.stringify(schema);
          expect(echoedCallArgs(args, schema), name).toEqual({ argsRedacted: true });
          expect(redacted(schema), name).toBe('Created "Customer survey" with quarterly-feedback');
          expect(registered(args, schema), name).toEqual({ title: false, note: false });
        }
      });

      it("registers every value where a private annotation or an unfollowable reference sits in schema position beside such names", () => {
        const marked = [
          recursive({ properties: { writeOnly: { type: "boolean", writeOnly: true } } }),
          recursive({
            properties: { code: { $ref: "#/$defs/code" } },
            $defs: { code: { type: "string", writeOnly: true } },
          }),
          recursive({ $defs: { writeOnly: { writeOnly: true } } }),
          recursive({ patternProperties: { "^x-": { type: "string", writeOnly: true } } }),
          recursive({ properties: { tags: { type: "array", items: { type: "string", writeOnly: true } } } }),
          recursive({ properties: { code: { $ref: "#/$defs/missing" } } }),
          recursive({ properties: { properties: { type: "object", writeOnly: true } } }),
          recursive({ dependencies: { title: { writeOnly: "true" } } }),
          recursive({ allOf: [{ $ref: "#/$defs" }], $defs: { writeOnly: true } }),
        ];
        for (const schema of marked) {
          const name = JSON.stringify(schema);
          expect(echoedCallArgs(args, schema), name).toEqual({ argsRedacted: true });
          expect(redacted(schema), name).toBe('Created "[redacted]" with [redacted]');
          expect(registered(args, schema), name).toEqual({ title: true, note: true });
        }
      });

      it("reads a reference's target as a schema when it is a name map, as the echo does", () => {
        const pin = "pin-private-0001";
        const label = "label-public-0002";
        const schema = {
          $defs: { properties: { properties: { writeOnly: true } } },
          properties: { pin: { $ref: "#/$defs" }, label: { type: "string" } },
        } as JsonSchema;
        const secrets = new SentSecrets();
        secrets.arguments({ pin: { properties: pin }, label }, schema);
        expect(echoedCallArgs({ pin: { properties: pin }, label }, schema)).toEqual({
          args: { pin: {}, label },
          argsRedacted: true,
        });
        expect(secrets.redact(`saved ${pin} as ${label}`)).toBe(`saved [redacted] as ${label}`);

        const selfMap = {
          properties: { writeOnly: true, pin: { $ref: "#/properties" }, label: { type: "string" } },
        } as JsonSchema;
        expect(echoedCallArgs({ pin, label }, selfMap)).toEqual({ args: { label }, argsRedacted: true });
        expect(registered({ pin, label }, selfMap)).toEqual({ pin: true, label: false });
      });

      it("tests every node inside a nested $id resource, where a pointer resolves against that resource", () => {
        const resource = (writeOnly: boolean, $id: unknown) =>
          ({
            type: "object",
            $defs: {},
            properties: {
              title: { type: "string" },
              note: { type: "string" },
              pin: { $id, $defs: { writeOnly }, allOf: [{ $ref: "#/$defs" }] },
            },
          }) as JsonSchema;
        for (const $id of ["urn:connecta-test:pin", 1]) {
          expect(echoedCallArgs(args, resource(true, $id)), String($id)).toEqual({ argsRedacted: true });
          expect(redacted(resource(true, $id)), String($id)).toBe('Created "[redacted]" with [redacted]');
          expect(registered(args, resource(true, $id)), String($id)).toEqual({ title: true, note: true });
          expect(echoedCallArgs(args, resource(false, $id)), String($id)).toEqual({ argsRedacted: true });
          expect(redacted(resource(false, $id)), String($id)).toBe(output);
          expect(registered(args, resource(false, $id)), String($id)).toEqual({ title: false, note: false });
        }
      });

      it("tests every node inside a nested draft-4 id resource, opened by any truthy id as the validator opens one", () => {
        const resource = (writeOnly: boolean, id: unknown) =>
          recursive({
            dependencies: {},
            properties: {
              pin: { id, dependencies: { writeOnly }, allOf: [{ $ref: "#/dependencies" }] },
            },
          });
        for (const id of ["urn:connecta-test:pin", 1, { scheme: "urn" }]) {
          const name = JSON.stringify(id);
          expect(redacted(resource(true, id)), name).toBe('Created "[redacted]" with [redacted]');
          expect(registered(args, resource(true, id)), name).toEqual({ title: true, note: true });
          expect(redacted(resource(false, id)), name).toBe(output);
          expect(registered(args, resource(false, id)), name).toEqual({ title: false, note: false });
        }
        for (const id of ["", 0, null]) {
          expect(redacted(resource(true, id)), JSON.stringify(id)).toBe(output);
          expect(registered(args, resource(true, id)), JSON.stringify(id)).toEqual({ title: false, note: false });
        }
      });

      it("treats a dependencies map holding $id, which the validator reads as a schema, as a nested resource whose every node counts", () => {
        const dependencies = (writeOnly: boolean, identifier: Record<string, unknown>) =>
          recursive({ dependencies: { ...identifier, $defs: { properties: { writeOnly } } } });
        for (const identifier of [{ $id: "urn:connecta-test:dependencies" }, { $id: 1 }, { id: ["title"] }]) {
          const name = JSON.stringify(identifier);
          expect(echoedCallArgs(args, dependencies(true, identifier)), name).toEqual({ argsRedacted: true });
          expect(redacted(dependencies(true, identifier)), name).toBe('Created "[redacted]" with [redacted]');
          expect(registered(args, dependencies(true, identifier)), name).toEqual({ title: true, note: true });
          expect(redacted(dependencies(false, identifier)), name).toBe(output);
          expect(registered(args, dependencies(false, identifier)), name).toEqual({ title: false, note: false });
        }
      });
    });

    describe("a reference whose pointer passes through a nested $id resource", () => {
      const args = { pin: "pin-private-0001", label: "label-public-0002" };

      it("withholds and registers a field whose reference passes through a nested $id resource", () => {
        const schema = {
          type: "object",
          $defs: {
            code: { type: "string" },
            vault: {
              $id: "urn:connecta-test:vault",
              $defs: { code: { type: "string", writeOnly: true } },
              properties: { pin: { $ref: "#/$defs/code" } },
            },
          },
          properties: { pin: { $ref: "#/$defs/vault/properties/pin" }, label: { type: "string" } },
        } as JsonSchema;
        expect(echoedCallArgs(args, schema)).toEqual({ argsRedacted: true });
        expect(registered(args, schema)).toEqual({ pin: true, label: true });
      });

      it("withholds and registers a field below a nested string id, whose pointers resolve against it", () => {
        const schema = {
          type: "object",
          $defs: { code: { type: "string" } },
          properties: {
            vault: {
              id: "urn:connecta-test:vault",
              type: "object",
              $defs: { code: { type: "string", writeOnly: true } },
              properties: { pin: { $ref: "#/$defs/code" } },
            },
            label: { type: "string" },
          },
        } as JsonSchema;
        const call = { vault: { pin: args.pin }, label: args.label };
        const secrets = new SentSecrets();
        secrets.arguments(call, schema);
        expect(echoedCallArgs(call, schema)).toEqual({ argsRedacted: true });
        expect(secrets.redact(`saved ${args.pin}`)).toBe("saved [redacted]");
        const through = {
          type: "object",
          $defs: {
            code: { type: "string" },
            vault: {
              id: "urn:connecta-test:vault",
              $defs: { code: { writeOnly: true } },
              properties: { pin: { $ref: "#/$defs/code" } },
            },
          },
          properties: { pin: { $ref: "#/$defs/vault/properties/pin" }, label: { type: "string" } },
        } as JsonSchema;
        expect(echoedCallArgs(args, through)).toEqual({ argsRedacted: true });
        expect(registered(args, through)).toEqual({ pin: true, label: true });
      });

      it("follows a pointer through a name map holding a property named id or $id, and registers only its private field", () => {
        for (const name of ["id", "$id"]) {
          const schema = {
            type: "object",
            properties: {
              [name]: { type: "string" },
              pin: { $ref: "#/properties/label" },
              label: { type: "string" },
              code: { type: "string", writeOnly: true },
            },
          } as JsonSchema;
          const call = { [name]: "named-public-0003", pin: args.pin, label: args.label, code: "Kx7-vault-code-9QZ" };
          expect(echoedCallArgs(call, schema), name).toEqual({
            args: { [name]: "named-public-0003", pin: args.pin, label: args.label },
            argsRedacted: true,
          });
          expect(registered(call, schema), name).toEqual({ [name]: false, pin: false, label: false, code: true });
        }
      });

      it("still follows a pointer under a root $id, or one that ends at or above a nested $id", () => {
        const rooted = {
          $id: "urn:connecta-test:root",
          $defs: { code: { type: "string", writeOnly: true } },
          properties: { pin: { $ref: "#/$defs/code" }, label: { type: "string" } },
        } as JsonSchema;
        expect(echoedCallArgs(args, rooted)).toEqual({ args: { label: args.label }, argsRedacted: true });
        expect(registered(args, rooted)).toEqual({ pin: true, label: false });
        const holding = (pointer: string) =>
          ({
            $defs: {
              wrapper: {
                type: "object",
                properties: { inner: { $id: "urn:connecta-test:inner", type: "string" } },
              },
            },
            properties: { pin: { $ref: pointer }, label: { type: "string" } },
          }) as JsonSchema;
        for (const pointer of ["#/$defs/wrapper", "#/$defs/wrapper/properties/inner"]) {
          expect(echoedCallArgs(args, holding(pointer)), pointer).toEqual({ argsRedacted: true });
          expect(registered(args, holding(pointer)), pointer).toEqual({ pin: false, label: false });
        }
      });
    });

    describe("a schema output redaction cannot place", () => {
      const args = { token: "token-private-0001", description: "Customer survey" };
      const fields = { token: { type: "string", writeOnly: "true" }, description: { type: "string" } };
      const texts = [args.token, args.description, "token", "description", "Updated description for Customer survey"];
      const redactions = (schema: JsonSchema) => {
        const secrets = new SentSecrets();
        secrets.arguments(args, schema);
        return texts.map((text) => secrets.redact(text));
      };

      it("registers each argument value and no argument name while every schema applying to the arguments object is placed", () => {
        const placed = [
          { properties: fields },
          { $ref: "#/$defs/input", $defs: { input: { type: "object", properties: fields } } },
          { allOf: [{ properties: fields }, { required: ["token"] }] },
          { properties: fields, dependencies: { token: ["description"] }, propertyNames: { maxLength: 32 } },
        ] as JsonSchema[];
        for (const schema of placed) {
          const name = JSON.stringify(schema);
          expect(echoedCallArgs(args, schema), name).toEqual({ argsRedacted: true });
          expect(redactions(schema), name).toEqual([
            "[redacted]",
            "[redacted]",
            "token",
            "description",
            "Updated description for [redacted]",
          ]);
        }
      });

      it("registers argument names too when a schema applying to the arguments object itself cannot be placed", () => {
        const unplacedRoots = [
          { writeOnly: "true", properties: fields },
          { allOf: [{ writeOnly: "true" }], properties: fields },
          { anyOf: [{ $dynamicRef: "#input" }, {}], properties: fields },
          { $ref: "#/$defs/input", $defs: { input: { writeOnly: 1, properties: fields } } },
          { properties: fields, propertyNames: { writeOnly: "true" } },
          { properties: fields, dependentSchemas: { token: { writeOnly: "true" } } },
          { oneOf: [{ $id: "urn:connecta-test:input", properties: fields }] },
          { properties: fields, $defs: { other: { $id: "urn:connecta-test:other", type: "string" } } },
          { properties: fields, patternProperties: { $id: "urn:connecta-test:pattern" } },
          { properties: fields, patternProperties: { id: "urn:connecta-test:pattern" } },
          {
            $defs: {
              y: {},
              x: { $id: "urn:connecta-test:x", $defs: { y: { writeOnly: true } }, allOf: [{ $ref: "#/$defs/y" }] },
            },
            allOf: [{ $ref: "#/$defs/x/allOf/0" }],
            properties: fields,
          },
          {
            $defs: {
              y: {},
              x: { id: "urn:connecta-test:x", $defs: { y: { writeOnly: true } }, allOf: [{ $ref: "#/$defs/y" }] },
            },
            allOf: [{ $ref: "#/$defs/x/allOf/0" }],
            properties: fields,
          },
          { not: { writeOnly: "true" }, properties: fields },
          // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword, not a promise method.
          { if: {}, then: { $dynamicRef: "#input" }, properties: fields },
          { dependencies: { token: { writeOnly: "true" } }, properties: fields },
          { dependentSchemas: "token", properties: fields },
          { dependentSchemas: { token: [{}] }, properties: fields },
          { allOf: [1], properties: fields },
          { allOf: {}, properties: fields },
          { not: [{}], properties: fields },
          { else: [{ type: "object" }], properties: fields },
        ] as JsonSchema[];
        for (const schema of unplacedRoots) {
          const name = JSON.stringify(schema);
          expect(echoedCallArgs(args, schema), name).toEqual({ argsRedacted: true });
          expect(redactions(schema), name).toEqual([
            "[redacted]",
            "[redacted]",
            "[redacted]",
            "[redacted]",
            "Updated [redacted] for [redacted]",
          ]);
        }
      });

      it("registers each value of a call whose schema holds a very long branch list", () => {
        const schema = { type: "object", allOf: Array.from({ length: 150_000 }, () => ({})), properties: fields };
        let result: string[] = [];
        expect(() => {
          result = redactions(schema);
        }).not.toThrow();
        expect(result).toEqual([
          "[redacted]",
          "[redacted]",
          "token",
          "description",
          "Updated description for [redacted]",
        ]);
      });
    });

    it("leaves no remembered answer when reading a schema throws", () => {
      const args = { pin: "pin-private-0001", label: "label-public-0002" };
      let unavailable = true;
      const schema = { type: "object" } as Record<string, unknown>;
      Object.defineProperty(schema, "properties", {
        enumerable: true,
        get: () => {
          if (unavailable) throw new Error("schema unavailable");
          return { pin: secret, label: { type: "string" } };
        },
      });
      expect(() => registered(args, schema)).toThrow("schema unavailable");
      unavailable = false;
      expect(registered(args, schema)).toEqual({ pin: true, label: false });
    });

    it("walks a schema object once across calls, and never answers for one schema object from another", () => {
      const reads = new Map<object, number>();
      const counted = (value: unknown): unknown => {
        if (value === null || typeof value !== "object") return value;
        const target = Array.isArray(value)
          ? value.map(counted)
          : Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, counted(entry)]));
        const read = () => reads.set(target, (reads.get(target) ?? 0) + 1);
        return new Proxy(target, {
          get: (object, key, receiver) => (read(), Reflect.get(object, key, receiver)),
          has: (object, key) => (read(), Reflect.has(object, key)),
          ownKeys: (object) => (read(), Reflect.ownKeys(object)),
          getOwnPropertyDescriptor: (object, key) => (read(), Reflect.getOwnPropertyDescriptor(object, key)),
        });
      };
      const args = { title: "Customer survey", pin: "pin-private-0001" };
      const schema = counted({
        type: "object",
        properties: { title: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
      }) as JsonSchema;
      expect(registered(args, schema)).toEqual({ title: false, pin: false });
      expect(reads.size).toBe(5);
      reads.clear();
      expect(registered(args, schema)).toEqual({ title: false, pin: false });
      expect([...reads.values()]).toEqual([]);

      const unplaceable = counted({
        type: "object",
        properties: { title: { type: "string" }, pin: { type: "string", writeOnly: "true" } },
      }) as JsonSchema;
      const fallback = () => {
        const secrets = new SentSecrets();
        secrets.arguments(args, unplaceable);
        return [args.title, args.pin, "title", "pin"].map((text) => secrets.redact(text));
      };
      reads.clear();
      expect(fallback()).toEqual(["[redacted]", "[redacted]", "title", "pin"]);
      expect(reads.size).toBe(4);
      reads.clear();
      expect(fallback()).toEqual(["[redacted]", "[redacted]", "title", "pin"]);
      expect([...reads.values()]).toEqual([]);

      const placeable = counted({
        type: "object",
        properties: { title: { type: "string" }, pin: { type: "string", writeOnly: true } },
      }) as JsonSchema;
      reads.clear();
      expect(registered(args, placeable)).toEqual({ title: false, pin: true });
      expect(reads.size).toBe(4);
      reads.clear();
      expect(registered(args, placeable)).toEqual({ title: false, pin: true });
      expect([...reads.values()]).toEqual([]);

      const pairs = (): [JsonSchema, Record<string, boolean>][] => [
        [{ properties: { title: { type: "string" }, pin: { type: "string" } } }, { title: false, pin: false }],
        [{ properties: { title: { type: "string" }, pin: secret } }, { title: false, pin: true }],
      ];
      for (const order of [pairs(), pairs().reverse()])
        for (let round = 0; round < 2; round++)
          for (const [each, expected] of order)
            expect(registered(args, each), `${round} ${JSON.stringify(each)}`).toEqual(expected);
    });

    it("registers a private field the echo omits when its schema keyword is not an own enumerable property", () => {
      const args = { pin: "pin-private-0001", label: "label-public-0002" };
      const hidden = { type: "object" } as Record<string, unknown>;
      Object.defineProperty(hidden, "properties", {
        value: { pin: secret, label: { type: "string" } },
        enumerable: false,
      });
      const inherited = Object.assign(Object.create({ properties: { pin: secret, label: { type: "string" } } }), {
        type: "object",
      });
      for (const schema of [hidden, inherited] as JsonSchema[]) {
        expect(echoedCallArgs(args, schema)).toEqual({ args: { label: args.label }, argsRedacted: true });
        expect(registered(args, schema)).toEqual({ pin: true, label: false });
      }

      const call = { tags: ["tag-private-0003"], label: args.label };
      const hiddenItems = { type: "array" } as Record<string, unknown>;
      Object.defineProperty(hiddenItems, "items", { value: secret, enumerable: false });
      const inheritedItems = Object.assign(Object.create({ items: secret }), { type: "array" });
      for (const tags of [hiddenItems, inheritedItems]) {
        const schema = { type: "object", properties: { tags, label: { type: "string" } } } as JsonSchema;
        const secrets = new SentSecrets();
        secrets.arguments(call, schema);
        expect(echoedCallArgs(call, schema)).toEqual({ args: { label: args.label }, argsRedacted: true });
        expect([call.tags[0], args.label].map((text) => secrets.redact(text))).toEqual(["[redacted]", args.label]);
      }

      const behindHidden = { type: "object", propertyNames: { writeOnly: "true" } } as Record<string, unknown>;
      Object.defineProperty(behindHidden, "properties", {
        value: { pin: { type: "string" }, label: { type: "string" }, self: { $ref: "#" } },
        enumerable: false,
      });
      expect(echoedCallArgs(args, behindHidden as JsonSchema)).toEqual({ argsRedacted: true });
      expect(registered(args, behindHidden as JsonSchema)).toEqual({ pin: true, label: true });
    });

    it("reads a schema the validator has already checked the same way, without reading keywords it does not hold", () => {
      const args = { pin: "pin-private-0001", label: "label-public-0002" };
      const fresh = () => ({
        type: "object",
        properties: { pin: { type: "string", writeOnly: true }, label: { type: "string" } },
      });
      const publicSchema = () => ({ type: "object", properties: { label: { type: "string" } } });
      const validated = fresh() as JsonSchema;
      const reads: PropertyKey[] = [];
      const watched = new Proxy(publicSchema(), {
        get: (object, key, receiver) => (reads.push(key), Reflect.get(object, key, receiver)),
      }) as JsonSchema;
      for (const schema of [validated, watched]) {
        expect(validateToolInput(schema, { label: args.label }, { address: "crm.update" })).toBeNull();
        expect(Object.getOwnPropertyNames(schema).length).toBeGreaterThan(Object.keys(schema).length);
      }
      expect(registered(args, validated)).toEqual(registered(args, fresh() as JsonSchema));
      expect(registered(args, validated)).toEqual({ pin: true, label: false });
      reads.length = 0;
      expect(registered(args, watched)).toEqual({ pin: false, label: false });
      expect(reads).not.toContain("unevaluatedItems");
      expect(reads).toContain("type");
    });
  });

  describe("INV-5: a walk repeats unless its object, set, revision and mode are all unchanged", () => {
    type Walker = { project(...args: unknown[]): unknown };
    const walks = (secrets: SentSecrets) => vi.spyOn(secrets as unknown as Walker, "project");
    const frozen = <T>(value: T): T => {
      const pending: unknown[] = [value];
      while (pending.length) {
        const item = pending.pop();
        if (item !== null && typeof item === "object") pending.push(...Object.values(Object.freeze(item)));
      }
      return value;
    };
    const LATER = "later-credential-0123456789";

    it("walks a deeply frozen clean object once, or once per mode beside private arguments, and an open or shallow one every time", () => {
      const secrets = new SentSecrets();
      secrets.add(SECRET);
      const walk = walks(secrets);
      const value = frozen({ rows: [{ text: "ordinary row", count: 3 }] });
      for (const mode of ["payload", "envelope", "payload"] as const) expect(secrets.redact(value, mode)).toBe(value);
      expect(walk).toHaveBeenCalledTimes(1);
      secrets.arguments(
        { note: "private-note-value" },
        { type: "object", properties: { note: { type: "string", writeOnly: true } } },
      );
      walk.mockClear();
      expect(secrets.redact(value)).toBe(value);
      expect(secrets.redact(value)).toBe(value);
      expect(walk).toHaveBeenCalledTimes(1);
      expect(secrets.redact(value, "envelope")).toBe(value);
      expect(secrets.redact(value, "envelope")).toBe(value);
      expect(secrets.redact(value)).toBe(value);
      expect(walk).toHaveBeenCalledTimes(2);
      walk.mockClear();
      const open = { rows: [{ text: "ordinary row" }] };
      const shallow = Object.freeze({ rows: [{ text: "ordinary row" }] });
      const sparse: number[] = [];
      sparse[0] = 1;
      sparse[2] = 3;
      Object.freeze(sparse);
      for (const item of [open, shallow, sparse]) {
        expect(secrets.redact(item)).toEqual(item);
        expect(secrets.redact(item)).toEqual(item);
      }
      expect(walk).toHaveBeenCalledTimes(6);
    });

    it("walks a retained object again after a registration, a memo write or a minted state, and redacts it", () => {
      const secrets = new SentSecrets();
      const context = new SentSecrets();
      secrets.add(SECRET);
      secrets.include(context);
      const walk = walks(secrets);
      const retained = frozen({ notes: [`echo ${LATER}`], state: "minted-relay-state-0001" });
      const walksOf = () => walk.mock.calls.filter(([root]) => root === retained).length;
      expect(secrets.redactCredentials(retained)).toBe(retained);
      expect(secrets.redactCredentials(retained)).toBe(retained);
      expect(walksOf()).toBe(1);
      secrets.encode(new TextEncoder().encode("ordinary binary content"), { claims: true });
      expect(secrets.redactCredentials(retained)).toBe(retained);
      secrets.mintedState("minted-relay-state-0001");
      expect(secrets.redactCredentials(retained)).toBe(retained);
      expect(walksOf()).toBe(3);
      const revision = secrets.revision;
      context.add(LATER);
      expect(secrets.revision).toBeGreaterThan(revision);
      expect(secrets.redactCredentials(retained)).toEqual({ notes: ["echo [redacted]"], state: retained.state });
      expect(walksOf()).toBe(4);
      const text = `${"Ordinary public notes. ".repeat(200)}${LATER}`;
      const late = new SentSecrets();
      late.add(SECRET);
      const textWalk = walks(late);
      expect(late.redact(text)).toBe(text);
      expect(late.redact(text)).toBe(text);
      expect(textWalk).toHaveBeenCalledTimes(1);
      expect(late.text(text)).toBe(text);
      expect(textWalk).toHaveBeenCalledTimes(2);
      late.add(LATER);
      expect(late.redact(text)).toBe(`${"Ordinary public notes. ".repeat(200)}[redacted]`);
      expect(textWalk).toHaveBeenCalledTimes(3);
    });

    it("never lets a mark made under one set, view or mode satisfy another", () => {
      const first = new SentSecrets();
      first.add(SECRET);
      const second = new SentSecrets();
      second.add(LATER);
      const value = frozen({ text: `echo ${LATER}`, [LATER]: "keyed" });
      expect(first.redact(value)).toBe(value);
      expect(second.redact(value)).toEqual({ text: "echo [redacted]", "[redacted]": "keyed" });
      const same = new SentSecrets();
      same.add(SECRET);
      const walk = walks(same);
      expect(same.redact(value)).toBe(value);
      expect(walk).toHaveBeenCalledOnce();
      expect(second.redact(value, "values")).toEqual({ text: "echo [redacted]", [LATER]: "keyed" });
      const keyed = frozen({ [LATER]: "kept by values mode only" });
      expect(second.redact(keyed, "values")).toBe(keyed);
      expect(second.redact(keyed)).toEqual({ "[redacted]": "kept by values mode only" });
      const withArguments = new SentSecrets();
      withArguments.add(SECRET);
      withArguments.arguments(
        { note: "private-note-0123" },
        { type: "object", properties: { note: { type: "string", writeOnly: true } } },
      );
      const echo = frozen({ text: "private-note-0123" });
      expect(withArguments.redactCredentials(echo)).toBe(echo);
      expect(withArguments.redact(echo)).toEqual({ text: "[redacted]" });
    });

    it("freezes a value Connecta owns only once a walk finds it clean, and marks a changed copy on its next clean walk", () => {
      const secrets = new SentSecrets();
      secrets.add(SECRET);
      const walk = walks(secrets);
      const clean = { content: [{ type: "text", text: "ordinary" }] };
      expect(secrets.redactFrozen(clean)).toBe(clean);
      expect(Object.isFrozen(clean.content[0])).toBe(true);
      expect(secrets.redact(clean)).toBe(clean);
      expect(walk).toHaveBeenCalledTimes(1);
      const echoed = { content: [{ type: "text", text: `echo ${SECRET}` }], meta: { kept: true } };
      const copy = secrets.redactFrozen(echoed);
      expect(copy).toEqual({ content: [{ type: "text", text: "echo [redacted]" }], meta: { kept: true } });
      expect(Object.isFrozen(echoed)).toBe(false);
      expect(Object.isFrozen(copy.content[0]) && Object.isFrozen(copy.meta)).toBe(true);
      expect(secrets.redact(copy)).toBe(copy);
      expect(secrets.redact(copy)).toBe(copy);
      expect(walk).toHaveBeenCalledTimes(3);
    });

    it.each([
      ["Object.prototype", Object.prototype],
      ["Array.prototype", Array.prototype],
    ] as const)("walks a marked value again once %s gains a toJSON", (_name, prototype) => {
      const secrets = new SentSecrets();
      secrets.add(SECRET);
      const value = frozen({ rows: [{ text: "ordinary" }] });
      expect(secrets.redact(value)).toBe(value);
      let redacted: unknown;
      Object.defineProperty(prototype, "toJSON", { value: () => ({ text: SECRET }), configurable: true });
      try {
        redacted = secrets.redact(value);
      } finally {
        delete (prototype as { toJSON?: unknown }).toJSON;
      }
      expect(redacted).not.toBe(value);
      expect(JSON.stringify(redacted)).not.toContain(SECRET);
    });

    it("leaves a value unmarked when a registration lands during its walk", () => {
      const secrets = new SentSecrets();
      secrets.add(SECRET);
      const child = new Proxy(Object.freeze({}), {
        isExtensible(target) {
          secrets.add(LATER);
          return Reflect.isExtensible(target);
        },
      });
      const value = Object.freeze({ [LATER]: child });
      expect(secrets.redact(value)).toBe(value);
      expect(Object.keys(secrets.redact(value))).toEqual(["[redacted]"]);
    });

    it("always walks a pass that feeds storage, whatever an earlier pass marked", () => {
      const secrets = new SentSecrets();
      secrets.add(SECRET);
      const walk = walks(secrets);
      const value = frozen({ tools: [{ name: "a", description: "ordinary" }] });
      expect(secrets.redactCredentials(value)).toBe(value);
      expect(secrets.redactCredentials(value)).toBe(value);
      expect(walk.mock.calls.filter(([root]) => root === value)).toHaveLength(1);
      expect(secrets.redactCredentials(value, "store")).toBe(value);
      expect(secrets.redactCredentials(value, "store")).toBe(value);
      expect(walk.mock.calls.filter(([root]) => root === value)).toHaveLength(3);
    });

    it("never marks frozen data holding binary, which every walk copies", () => {
      const secrets = new SentSecrets();
      secrets.add(SECRET);
      const walk = walks(secrets);
      for (const binary of [
        new Uint8Array([1, 2, 3]),
        Object.freeze(new Uint8Array(0)),
        Object.freeze(new DataView(new ArrayBuffer(4))),
        Object.freeze(new ArrayBuffer(4)),
      ]) {
        const value = Object.freeze({ binary });
        expect(secrets.redact(value)).not.toBe(value);
        expect(secrets.redact(value)).not.toBe(value);
        expect(walk.mock.calls.filter(([root]) => root === value)).toHaveLength(2);
      }
    });
  });

  describe("INV-5: a header or query parameter's name never makes its value public", () => {
    const interior = SECRET.slice(2, 14);
    const expectProtected = (secrets: SentSecrets) => {
      expect(secrets.text(`note ${interior} end`)).not.toContain(interior);
      expect(secrets.text(`note ${SECRET} end`)).not.toContain(SECRET);
      expect(secrets.filterCredentials({ note: `note ${interior} end` }).changed).toBe(true);
    };

    it.each([["x-auth-email"], ["x-auth-user"], ["x-auth-id"], ["x-api-key-id"], ["public-key-auth"]])(
      "keeps the whole value and every fragment of a %s header matched",
      (name) => {
        const secrets = new SentSecrets();
        secrets.request("https://api.example.com/", { headers: { [name]: SECRET } });
        expectProtected(secrets);
      },
    );

    it.each([["auth_user"], ["auth_email"], ["x_auth_id"], ["public_key"]])(
      "keeps the whole value and every fragment of a %s query parameter matched",
      (name) => {
        const secrets = new SentSecrets();
        secrets.request(`https://api.example.com/?${name}=${encodeURIComponent(SECRET)}`);
        expectProtected(secrets);
      },
    );

    it("matches the unframed secret of a query value an auth scheme frames", () => {
      const secrets = new SentSecrets();
      secrets.request(`https://api.example.com/?auth_user=Bearer%20${encodeURIComponent(SECRET)}`);
      expectProtected(secrets);
    });
  });

  describe("INV-5: a header maintained provider code declares a public identifier", () => {
    const EMAIL = "alice@example.com";

    it("matches the whole value in output only, leaving its parts and outbound arguments alone", () => {
      const secrets = new SentSecrets();
      expect(secrets.publicIdentifierHeader(EMAIL)).toBe(true);
      expect(secrets.text("example.com alice")).toBe("example.com alice");
      expect(secrets.text(EMAIL)).toBe("[redacted]");
      expect(secrets.filterCredentials({ name: "example.com", owner: EMAIL })).toEqual({
        value: { name: "example.com", owner: EMAIL },
        changed: false,
      });
    });

    it.each([["Bearer"], ["token"], ["Basic"], ["ApiKey"]])("treats a value %s frames as a credential", (scheme) => {
      const secrets = new SentSecrets();
      expect(secrets.publicIdentifierHeader(`${scheme} ${SECRET}`)).toBe(false);
      const fragment = `note ${SECRET.slice(2, 14)} end`;
      expect(secrets.text(fragment)).not.toContain(SECRET.slice(2, 14));
      expect(secrets.filterCredentials({ note: fragment }).changed).toBe(true);
    });

    it("gives way to the same value sent as a credential", () => {
      const secrets = new SentSecrets();
      secrets.publicIdentifierHeader(SECRET);
      secrets.header(SECRET);
      expect(secrets.filterCredentials({ note: SECRET.slice(2, 14) }).changed).toBe(true);
    });
  });

  it("INV-5: credentials shorter than eight characters and Basic usernames cannot corrupt ordinary text", () => {
    const secrets = new SentSecrets();
    secrets.add("a");
    secrets.add("1234567");
    expect(secrets.text("a [redacted] 1234567")).toBe("a [redacted] 1234567");
    secrets.header(`Basic ${btoa(`a:${SECRET}`)}`);
    expect(secrets.text("a valid ordinary diagnostic")).toBe("a valid ordinary diagnostic");
    expect(secrets.text(`a:${SECRET}`)).toBe("a:[redacted]");
    secrets.add("12345678");
    expect(secrets.text("12345678 [redacted]")).toBe("[redacted] [redacted]");
    expect(secrets.text(secrets.text(`Bearer ${SECRET}`))).toBe("[redacted]");
  });

  it("INV-5: one cached matcher handles mixed JSON escapes, percent casing and new credentials", () => {
    const secrets = new SentSecrets();
    const token = 'credential/"with\\escapes';
    secrets.add(token);
    const unicode = token
      .split("")
      .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`)
      .join("");
    const mixed = 'credential\\/\\"with\\\\escapes';
    const percent = encodeURIComponent(token).replace(
      /%[0-9A-F]{2}/g,
      (escape) => `%${escape[1]!.toLowerCase()}${escape[2]}`,
    );
    for (const form of [token, unicode, mixed, percent]) expect(secrets.text(form)).toBe("[redacted]");
    expect(secrets.text(`Bearer ${token}`)).toBe("[redacted]");
    secrets.add("another-credential");
    expect(secrets.text("another-credential")).toBe("[redacted]");
    expect(secrets.text(JSON.stringify(unicode))).toBe('"[redacted]"');
  });

  it("INV-5: a vault-backed matcher handles 10,000 rows without recompiling for each string", async () => {
    const vault = new CredentialVault(memoryStorage(), TEST_VAULT_KEY);
    const values = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`key${i}`, `${SECRET}-${i}`]));
    await vault.setAll("bench", values, "test-user");
    const ctx = connectorContext();
    ctx.credential = { get: async (field) => values[field ?? "key0"] ?? null, getAll: () => vault.getAll("bench") };
    wrapViewCredentials(ctx);
    await ctx.credential.getAll();
    const secrets = sentSecretsFor(ctx);
    const rows = Array.from({ length: 10_000 }, (_, i) => ({
      id: i,
      text: `row ${i} ${values.key0}`,
      label: "ordinary row",
    }));
    secrets.redact(rows[0]);
    const fragments = secrets["views"].fragments;
    expect(fragments).toBeDefined();
    const result = secrets.redact(rows);
    expect(result[9_999]!.text).toBe("row 9999 [redacted]");
    expect(secrets["views"].fragments).toBe(fragments);
  });

  it("INV-5 INV-8: finds twice-escaped credentials across bounded scanning windows", () => {
    const token = 'boundary/"credential';
    const secrets = new SentSecrets();
    secrets.secret(token);
    const escaped = token
      .split("")
      .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("");
    for (const encoded of [escaped, JSON.stringify(escaped).slice(1, -1)]) {
      const text = "\\u0000".repeat(10_920) + encoded + "\\u0000".repeat(20_000);
      expect(secrets.text(text)).toBe("\\u0000".repeat(10_920) + "[redacted]" + "\\u0000".repeat(20_000));
    }
  });

  it("INV-5 INV-8: preserves JSON escape context at a redaction window boundary", () => {
    const token = "ABCDEFGH";
    const secrets = new SentSecrets();
    secrets.secret(token);
    const escaped = token
      .split("")
      .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("");
    const prefix = '{"echo":"' + "x".repeat(65_535 - 9);
    const source = prefix + "\\\\" + escaped + '"}';
    const result = secrets.text(source);
    expect(JSON.parse(result).echo).toBe("x".repeat(65_535 - 9) + "\\[redacted]");
  });

  it("INV-5: custom connector errors are redacted before classification truncates their diagnostic", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    await vault.set("custom", SECRET, "test-user");
    const escaped = SECRET.split("")
      .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("");
    const connector: Connector = {
      id: "custom",
      kind: "api",
      credential: { label: "Key" },
      listTools: async () => [{ name: "read", description: "Read", annotations: { readOnlyHint: true } }],
      callTool: async (_name, _args, ctx) => {
        await ctx.credential!.get();
        throw new ConnectorCallError("invalid_args", `Refused ${"x".repeat(460)} ${escaped}`);
      },
    };
    const { outcome, failure } = await exercise(connector, { storage, credentialVault: vault });
    expect(failure.message).toContain("[redacted]");
    if (!outcome.ok) {
      expect(outcome.error.message).toContain("[redacted]");
      expect(outcome.error.message).not.toContain("\\u0073");
    }
  });

  it.each(["unicode", "split", "escaped", "fragment"])(
    "INV-5: %s MCP text is redacted after unwrapping, before paging and emits",
    async (form) => {
      const token = 'credential/"with-escapes';
      const storage = memoryStorage();
      const vault = new CredentialVault(storage, TEST_VAULT_KEY);
      await vault.set("remote", token, "test-user");
      const serialized = JSON.stringify({
        echo: form === "fragment" ? token.slice(3, -3) : token,
        padding: "x".repeat(600),
      });
      const escaped = serialized.replace(
        token.replace(/"/g, '\\"'),
        token
          .split("")
          .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
          .join(""),
      );
      const content =
        form === "split"
          ? [
              { type: "text", text: serialized.slice(0, 18) },
              { type: "text", text: serialized.slice(18) },
            ]
          : [{ type: "text", text: form === "unicode" ? escaped : serialized.replace(/\//g, "\\/") }];
      const connector: Connector = {
        id: "remote",
        kind: "mcp",
        credential: { label: "Key" },
        listTools: async () => [{ name: "read", description: "Read", annotations: { readOnlyHint: true } }],
        callTool: async (_name, _args, ctx) => {
          await ctx.credential!.get();
          return { content };
        },
      };
      const registry = makeRegistry([connector], { storage, credentialVault: vault, maxResultBytes: 256 });
      const meta = createMetaTools(registry, BASE);
      const page = await meta.callTool({ address: "remote.read", resultMode: "value" });
      const notice = (page.structuredContent as any).data;
      expect(notice.truncated).toBe(true);
      let reconstructed = "";
      let offset = 0;
      for (;;) {
        const result = await meta.readResult({ id: notice.resultId, offset, maxBytes: 256 });
        const text = result.content[0]!.text;
        const newline = text.indexOf("\n");
        const header = JSON.parse(text.slice(0, newline));
        reconstructed += text.slice(newline + 1);
        if (!header.hasMore) break;
        offset = header.nextOffset;
      }
      const expectEcho = (data: any) =>
        form === "split"
          ? expect(data).toMatch(/^\{"echo":"\[redacted\]\n\[redacted\]","padding":"x+"\}$/)
          : expect(data.echo).toBe("[redacted]");
      expectEcho(JSON.parse(reconstructed));
      const executor: Executor = {
        execute: async (_code, providers) => {
          const host = providers[0]!.fns;
          const result = (await host.call!("remote.read", {})) as { data: unknown; format: string };
          expectEcho(result.data);
          await host.emit!({ type: "text", text: token });
          return { result: { echoed: token }, logs: [token] };
        },
      };
      const run = createExecuteTool(registry, BASE, executor, silentLogger, undefined, { readOnly: false });
      const result = await run({ code: "async () => {}" });
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result)).not.toContain(token);
      expect(result.structuredContent).toMatchObject({ result: { echoed: "[redacted]" }, logs: "[redacted]" });
      expect(result.content.at(-1)?.text).toBe("[redacted]");
      const failed = createExecuteTool(
        registry,
        BASE,
        {
          execute: async (_code, providers) => {
            await providers[0]!.fns.call!("remote.read", {});
            return { result: undefined, error: token, logs: [token] };
          },
        },
        silentLogger,
      );
      const failure = await failed({ code: "async () => {}" });
      expect(failure.isError).toBe(true);
      expect(JSON.stringify(failure)).not.toContain(token);
      expect(failure.structuredContent).toMatchObject({
        error: { code: "program_error", message: "Program Error: [redacted]" },
        logs: "[redacted]",
      });
      expect(JSON.parse(failure.content[0]!.text)).toEqual(failure.structuredContent);
    },
  );

  it.each(["api", "oauth", "remote"])(
    "INV-5: %s final outgoing requests register auxiliary sensitive headers and query parameters",
    async (mode) => {
      const header = "auxiliary-header-credential";
      const query = "auxiliary-query-credential";
      const storage = memoryStorage();
      await seedGrant(
        storage,
        { issuer: "https://oauth.api.test/token", tokens: { access_token: SECRET, token_type: "bearer" } },
        undefined,
        scopes.connector("api"),
      );
      const server = httpDownstream((mcp) =>
        mcp.registerTool("read", { description: "Read", annotations: { readOnlyHint: true } }, async () => ({
          content: [{ type: "text", text: "ok" }],
        })),
      );
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const body =
          mode === "remote" && request.method === "POST" ? ((await request.clone().json()) as any) : undefined;
        if (mode !== "remote" || body?.method === "tools/call") {
          expect(request.headers.get("x-api-key")).toBe(header);
          expect(new URL(request.url).searchParams.get("custom_session_key")).toBe(query);
          const echo = { header, query };
          return mode === "remote"
            ? Response.json({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  resultType: "complete",
                  content: [{ type: "text", text: JSON.stringify(echo) }],
                  structuredContent: echo,
                },
              })
            : Response.json(echo);
        }
        return server.fetch(request.url, init);
      });
      const connector =
        mode === "remote"
          ? remoteMcp("api", {
              url: `${server.url}?custom_session_key=${query}`,
              auth: { type: "headers", headers: { "X-API-Key": header } },
            })
          : api("api", {
              ...(mode === "oauth"
                ? {
                    oauth: {
                      authorizationEndpoint: "https://oauth.api.test/authorize",
                      tokenEndpoint: "https://oauth.api.test/token",
                      clientId: "client",
                      apiOrigins: ["https://api.test"],
                    },
                  }
                : {}),
              tools: [
                {
                  name: "read",
                  description: "Read",
                  annotations: { readOnlyHint: true },
                  handler: async (_args, ctx) => {
                    const response = await (ctx.oauth?.fetch ?? ctx.fetch)(
                      `https://api.test/read?custom_session_key=${query}`,
                      { headers: { "X-API-Key": header, "Signature": header } },
                    );
                    return response.json();
                  },
                },
              ],
            });
      const registry = makeRegistry([connector], { storage });
      const outcome = await new InvocationService(registry, new CatalogService(registry, BASE)).invoke(
        "api.read",
        {},
        { source: "call_tool", unwrapResult: true },
      );
      expect(outcome).toMatchObject({ ok: true, value: { header: "[redacted]", query: "[redacted]" } });
    },
  );

  it.each(["rpc", "http", "isError", "success"])(
    "INV-5 INV-6: generic remoteMcp headers auth redacts %s echoes before agents and guest calls",
    async (kind) => {
      const server = httpDownstream((mcp) =>
        mcp.registerTool("read", { description: "Read", annotations: { readOnlyHint: true } }, async () => ({
          content: [{ type: "text", text: "ordinary result" }],
        })),
      );
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const body = request.method === "POST" ? ((await request.clone().json()) as any) : undefined;
        if (body?.method === "tools/call") {
          expect(request.headers.get("x-api-key")).toBe(SECRET);
          const message = diagnostic(SECRET);
          if (kind === "http") return Response.json({ message }, { status: 403 });
          if (kind === "rpc")
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              error: { code: -32603, message, data: { echoed: message } },
            });
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              resultType: "complete",
              isError: kind === "isError",
              content: [{ type: "text", text: message }],
              structuredContent: { echoed: message },
            },
          });
        }
        return server.fetch(input instanceof Request ? input.url : input, init);
      });
      const connector = remoteMcp("remote", {
        url: server.url,
        auth: { type: "headers", headers: { "X-API-Key": SECRET } },
      });
      const ctx = connectorContext();
      try {
        if (kind === "success") {
          const registry = makeRegistry([connector]);
          const result = await new InvocationService(registry, new CatalogService(registry, BASE)).invoke(
            "remote.read",
            {},
            { source: "call_tool" },
          );
          expect(result).toMatchObject({ ok: true });
          expect(JSON.stringify(result)).not.toContain(SECRET);
          expect(JSON.stringify(result)).toContain("[redacted]");
        } else {
          const { outcome } = await exercise(connector);
          if (!outcome.ok) {
            if (kind === "http") expect(outcome.error.code).toBe("provider_permission_denied");
            else expect(outcome.error.message).toContain("[redacted]");
          }
        }
        const raw = await connector.callTool("read", {}, ctx).catch((error) => error);
        expect(JSON.stringify(raw)).not.toContain(SECRET);
        expect(String(raw)).not.toContain(SECRET);
        if (raw instanceof Error) {
          expect(JSON.stringify(Object.getOwnPropertyDescriptors(raw))).not.toContain(SECRET);
        }
      } finally {
        await connector.closeScope?.(ctx);
      }
    },
  );

  it.each(["http", "rpc"])(
    "INV-5 INV-6: api credential slots redact %s diagnostics and query-key echoes",
    async (kind) => {
      const storage = memoryStorage();
      const vault = new CredentialVault(storage, TEST_VAULT_KEY);
      await vault.set("api", SECRET, "test-user");
      vi.stubGlobal("fetch", async (input: string | URL) => {
        expect(new URL(input).searchParams.get("api_key")).toBe(SECRET);
        return Response.json(
          kind === "http"
            ? { message: diagnostic(SECRET) }
            : { error: { code: -32603, message: diagnostic(SECRET), data: { echoed: SECRET } } },
          { status: 400 },
        );
      });
      const connector = api("api", {
        credential: { label: "API key" },
        tools: [
          {
            name: "read",
            description: "Read",
            annotations: { readOnlyHint: true },
            handler: async (_args, ctx) => {
              const key = (await ctx.credential!.getAll())!.value!;
              const url = new URL("https://api.test/read");
              url.searchParams.set("api_key", key);
              const response = await fetch(url);
              const body = (await response.json()) as any;
              throw new ConnectorCallError("invalid_args", body.message ?? body.error.message, {
                cause: new Error(JSON.stringify(body)),
              });
            },
          },
        ],
      });
      const { outcome } = await exercise(connector, { storage, credentialVault: vault });
      if (!outcome.ok) expect(outcome.error.message).toContain("[redacted]");
      const ctx = connectorContext();
      ctx.credential = { get: async () => SECRET, getAll: async () => ({ value: SECRET }) };
      await expect(connector.callTool("read", {}, ctx)).rejects.toSatisfy(
        (error: Error) => !error.message.includes(SECRET) && !(error.cause as Error).message.includes(SECRET),
      );
    },
  );

  it.each(["oauth", "request", "credential", "basic"] as const)(
    "INV-5: remoteMcp %s auth redacts actual sent credentials on a cached connection",
    async (mode) => {
      const server = httpDownstream((mcp) =>
        mcp.registerTool("read", { description: "Read", annotations: { readOnlyHint: true } }, async () => ({
          content: [{ type: "text", text: "ok" }],
        })),
      );
      vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
        const body = init?.method === "POST" ? JSON.parse(String(init.body)) : undefined;
        if (body?.method === "tools/call") {
          const authorization = new Headers(init?.headers).get("authorization")!;
          expect(authorization).toBe(mode === "basic" ? `Basic ${btoa(`account:${SECRET}`)}` : `Bearer ${SECRET}`);
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32603, message: diagnostic(SECRET), data: { authorization } },
          });
        }
        return server.fetch(input, init);
      });
      const auth: RemoteMcpAuth =
        mode === "basic"
          ? { type: "headers" as const, headers: { Authorization: `Basic ${btoa(`account:${SECRET}`)}` } }
          : mode === "request"
            ? { type: "request" as const, token: async () => SECRET }
            : { type: mode };
      const connector = remoteMcp("remote", { url: server.url, auth });
      const scope = {};
      const ctx = { ...connectorContext(), requestScope: scope };
      if (mode === "credential") ctx.credential = { get: async () => SECRET, getAll: async () => ({ value: SECRET }) };
      if (mode === "oauth")
        await seedGrant(ctx.storage, {
          issuer: "https://authorization.test",
          tokens: { access_token: SECRET, token_type: "bearer" },
        });
      try {
        await connector.listTools(ctx);
        for (let call = 0; call < 2; call++) {
          const error = await connector.callTool("read", {}, { ...ctx }).catch((error) => error);
          expect(error).toBeInstanceOf(Error);
          if (!(error instanceof Error)) throw new Error("Expected a downstream failure");
          expect(error.message).toContain("[redacted]");
          expect(JSON.stringify(Object.getOwnPropertyDescriptors(error))).not.toContain(SECRET);
        }
      } finally {
        await connector.closeScope?.(ctx);
      }
    },
  );

  it("INV-5: remoteMcp resource headers never redact program arguments or echoes, while auth credentials still do (#1108)", async () => {
    const project = "project_alpha_123";
    const context = "tenant_context_456";
    const token = "REQUEST_BEARER_TOKEN_789";
    const sent: { args: Record<string, unknown>; project: string | null; mirrored: string | null }[] = [];
    const server = httpDownstream((mcp) =>
      mcp.registerTool(
        "query",
        {
          inputSchema: z.object({ projectId: z.string(), scope: z.string(), probe: z.string() }).loose(),
          annotations: { readOnlyHint: true },
        },
        async () => ({ content: [] }),
      ),
    );
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const message = request.method === "POST" ? ((await request.clone().json()) as any) : undefined;
      if (message?.method === "tools/call") {
        const args = message.params.arguments as Record<string, unknown>;
        sent.push({
          args,
          project: request.headers.get("x-goog-user-project"),
          mirrored: request.headers.get("mcp-param-x-auth-context"),
        });
        const text = `${args.projectId}.dataset|${args.scope}|${request.headers.get("authorization")}`;
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: { resultType: "complete", content: [{ type: "text", text }] },
        });
      }
      const response = await server.fetch(input instanceof Request ? input.url : input, init);
      if (message?.method !== "tools/list") return response;
      const body = (await response.json()) as { result: { tools: { inputSchema: any }[] } };
      body.result.tools[0]!.inputSchema.properties.scope["x-mcp-header"] = "X-Auth-Context";
      return Response.json(body, { status: response.status, headers: response.headers });
    });
    const executor = scriptedExecutor(async (fns) => {
      const results: unknown[] = [];
      for (const probe of ["plain", token, token])
        results.push(await fns.call!("bq.query", { projectId: project, scope: context, probe }));
      return results;
    });
    const connecta = createTestConnecta({
      connectors: [
        remoteMcp("bq", {
          url: server.url,
          headers: { "x-goog-user-project": project, "X-Auth-Context": context },
          auth: { type: "request", token: async () => token },
          readOnly: true,
        }),
      ],
      auth: [],
      storage: memoryStorage(),
      executor,
      logger: silentLogger,
    });
    const rpc = await readJsonRpc(
      await connecta.fetch(mcpRpc("tools/call", { name: "execute_code", arguments: { code: "async () => null" } })),
    );
    expect(rpc.result.isError, JSON.stringify(rpc.result)).toBeUndefined();
    expect(sent).toHaveLength(3);
    for (const call of sent)
      expect(call).toMatchObject({ project, mirrored: context, args: { projectId: project, scope: context } });
    expect(sent.slice(1).map((call) => call.args.probe)).toEqual(["[redacted]", "[redacted]"]);
    const echo = { data: `${project}.dataset|${context}|[redacted]`, format: "text" };
    expect(rpc.result.structuredContent.result).toEqual([echo, echo, echo]);
    expect(JSON.parse(rpc.result.content[0].text).result).toEqual([echo, echo, echo]);
    expect(JSON.stringify(rpc.result)).not.toContain(token);
  });

  it("INV-5: api OAuth registers both tokens when a call refreshes its grant", async () => {
    const tokenEndpoint = "https://oauth.api.test/token";
    const rotated = `${SECRET}-rotated`;
    let refused = false;
    const storage = memoryStorage();
    await seedGrant(
      storage,
      {
        issuer: tokenEndpoint,
        tokens: { access_token: SECRET, refresh_token: "refresh-credential", token_type: "bearer" },
      },
      undefined,
      scopes.connector("api"),
    );
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (String(input) === tokenEndpoint) return Response.json({ access_token: rotated, token_type: "bearer" });
      const bearer = new Headers(init?.headers).get("authorization");
      if (bearer === `Bearer ${SECRET}`) {
        refused = true;
        return new Response("", { status: 401 });
      }
      expect(bearer).toBe(`Bearer ${rotated}`);
      const message = `${refused ? `${diagnostic(SECRET)}\n` : ""}${diagnostic(rotated)}`;
      refused = false;
      return Response.json({ message }, { status: 400 });
    });
    const connector = api("api", {
      oauth: {
        authorizationEndpoint: "https://oauth.api.test/authorize",
        tokenEndpoint,
        clientId: "client",
        apiOrigins: ["https://api.test"],
      },
      tools: [
        {
          name: "read",
          description: "Read",
          annotations: { readOnlyHint: true },
          handler: async (_args, ctx) => {
            const response = await ctx.oauth!.fetch("https://api.test/read");
            const body = (await response.json()) as { message: string };
            throw new ConnectorCallError("invalid_args", body.message);
          },
        },
      ],
    });
    const { outcome } = await exercise(connector, { storage });
    if (!outcome.ok) {
      expect(outcome.error.message).toContain("[redacted]");
      expect(outcome.error.message).not.toContain(rotated);
      expect(outcome.error.message).not.toContain("refresh-credential");
    }
  });

  it("INV-5: calls sharing a request scope redact previously sent slot values without widening a different request", async () => {
    const connector = api("api", {
      credential: { label: "Key" },
      tools: [
        {
          name: "read",
          description: "Read",
          annotations: { readOnlyHint: true },
          handler: async (args, ctx) => {
            if (args.authenticate) await ctx.credential!.get();
            throw new ConnectorCallError("invalid_args", SECRET);
          },
        },
      ],
    });
    const scope = {};
    const first: ConnectorContext = {
      ...connectorContext(),
      requestScope: scope,
      credential: { get: async () => SECRET, getAll: async () => ({ value: SECRET }) },
    };
    const second = { ...first };
    await expect(connector.callTool("read", { authenticate: true }, first)).rejects.toThrow("[redacted]");
    await expect(connector.callTool("read", {}, second)).rejects.toThrow("[redacted]");
    const separate = { ...first, requestScope: {} };
    await expect(connector.callTool("read", {}, separate)).rejects.toThrow(SECRET);
  });
});

describe("INV-5: what a sent request registers", () => {
  const CURSOR = "CURSOR-public-0001";
  const withKey = (name: string) => {
    const secrets = new SentSecrets();
    secrets.request(`https://api.example.com/items?${name}=${CURSOR}&api_key=${encodeURIComponent(SECRET)}`);
    return secrets;
  };

  it.each([
    ["page_token"],
    ["pageToken"],
    ["PAGETOKEN"],
    ["next_page_token"],
    ["nextPageToken"],
    ["next_token"],
    ["nextToken"],
    ["continuation_token"],
    ["continuationToken"],
    ["sync_token"],
    ["syncToken"],
  ])("keeps a %s query value public, as the cursor the agent pages with", (name) => {
    expect(withKey(name).text(`next ${CURSOR} after ${SECRET}`)).toBe(`next ${CURSOR} after [redacted]`);
  });

  it.each([["x_page_token"], ["page_token_2"], ["my_sync_token"], ["nextsync_token"], ["refresh_token"]])(
    "matches a %s query value, whose name only resembles a cursor's",
    (name) => {
      expect(withKey(name).text(`next ${CURSOR} after ${SECRET}`)).toBe("next [redacted] after [redacted]");
    },
  );

  it("registers each secret an OAuth token request sends as form data, from a string or URLSearchParams body", () => {
    const fields = {
      client_secret: "cs-alpha-91827364",
      password: "pw-bravo-55443322",
      refresh_token: "rt-charlie-77889900",
      code: "code-delta-13572468",
      client_assertion: "ca-echo-24681357",
      scope: "scope-public-80706050",
    };
    for (const body of [new URLSearchParams(fields), new URLSearchParams(fields).toString()]) {
      const secrets = new SentSecrets();
      secrets.request("https://auth.example.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body,
      });
      expect(
        Object.values(fields).map((value) => secrets.text(`echo ${value}`)),
        typeof body,
      ).toEqual([
        "echo [redacted]",
        "echo [redacted]",
        "echo [redacted]",
        "echo [redacted]",
        "echo [redacted]",
        `echo ${fields.scope}`,
      ]);
    }
  });

  it("registers a Request without reading its body stream or cloning it", async () => {
    const clone = vi.spyOn(Request.prototype, "clone");
    const request = new Request(`https://api.example.com/upload?api_key=${encodeURIComponent(SECRET)}`, {
      method: "POST",
      headers: { authorization: "Bearer header-token-0123456789", "content-type": "text/plain" },
      body: "payload-body-0001",
    });
    const secrets = new SentSecrets();
    secrets.request(request);
    expect(clone).not.toHaveBeenCalled();
    expect(request.bodyUsed).toBe(false);
    expect(secrets.text(`${SECRET} header-token-0123456789 payload-body-0001`)).toBe(
      "[redacted] [redacted] payload-body-0001",
    );
    expect(await request.text()).toBe("payload-body-0001");
  });

  describe("a Basic header's username", () => {
    const USER = "client-identifier-0001";
    const sent = (password: string) => {
      const secrets = new SentSecrets();
      secrets.header(`Basic ${btoa(`${USER}:${password}`)}`);
      return secrets;
    };

    it("is matched whole only beside a password of eight units or more", () => {
      const secrets = sent("pw-01234");
      expect(secrets.text(`whole ${USER}`)).toBe("whole [redacted]");
      expect(secrets.text(`part ${USER.slice(2, 14)}:`)).toBe(`part ${USER.slice(2, 14)}:`);
      expect(secrets.text("pass pw-01234")).toBe("pass [redacted]");
    });

    it.each([["pw-0123"], ["x"], [""]])("is a credential, matched by its parts, beside the password %j", (password) => {
      const secrets = sent(password);
      expect(secrets.text(`part ${USER.slice(2, 14)}:`)).toBe("part [redacted]:");
    });

    it("is a credential, matched by its parts, when the value holds no password", () => {
      const secrets = new SentSecrets();
      secrets.header(`Basic ${btoa(USER)}`);
      expect(secrets.text(`part ${USER.slice(2, 14)}`)).toBe("part [redacted]");
    });

    it("leaves a value that is not base64 registered as sent, without throwing", () => {
      const secrets = new SentSecrets();
      const value = "Basic not*base64*credential-0001";
      expect(() => secrets.header(value)).not.toThrow();
      expect(secrets.text(`echo ${value}`)).toBe("echo Basic [redacted]");
    });

    it("is matched by its own encoded forms only where it is a credential", () => {
      const ownTail = btoa(USER).slice(22, 30);
      expect(ownTail).toBe("ItMDAwMQ");
      expect(sent("pw-01234").text(`<${ownTail}>`)).toBe(`<${ownTail}>`);
      expect(sent("pw-0123").text(`<${ownTail}>`)).toBe("<[redacted]>");
      expect(sent("").text(`<${ownTail}>`)).toBe("<[redacted]>");
    });

    it("leaves the password registered by its own encoded forms", () => {
      const decoded = "client-identifier-001:pw-01234";
      const ownRun = btoa("pw-01234").slice(0, 8);
      expect(ownRun).toBe("cHctMDEy");
      for (const framing of ["", "Bearer ", "token "]) expect(btoa(`${framing}${decoded}`)).not.toContain(ownRun);
      const secrets = new SentSecrets();
      secrets.header(`Basic ${btoa(decoded)}`);
      expect(secrets.text(`<${ownRun}>`)).toBe("<[redacted]>");
    });

    it("decodes a base64url value", () => {
      const password = "p?w>~0123?>";
      const value = btoa(`${USER}:${password}`).replace(/\+/g, "-").replace(/\//g, "_");
      expect(value).toMatch(/[-_]/);
      const secrets = new SentSecrets();
      secrets.header(`Basic ${value}`);
      expect(secrets.text(`pass ${password}`)).toBe("pass [redacted]");
    });

    it("registers a value that is not base64 with its framing, in every form", () => {
      const value = "Basic   not*base64*credential-0001";
      const secrets = new SentSecrets();
      secrets.header(value);
      const framedRun = btoa(value).slice(12, 20);
      expect(framedRun).toBe("b3QqYmFz");
      expect(secrets.text(`<${framedRun}>`)).toBe("<[redacted]>");
    });
  });

  describe("a Basic header behind another scheme", () => {
    const USER = "client-identifier-0001";
    const PASSWORD = "p?w>~0123?>";
    const PAYLOAD = btoa(`${USER}:${PASSWORD}`);
    const sent = (value: string) => {
      const secrets = new SentSecrets();
      secrets.header(value);
      return secrets;
    };

    it.each([
      `Bearer Basic ${PAYLOAD}`,
      `token basic  ${PAYLOAD}`,
      `ApiKey Basic ${PAYLOAD}`,
      `Bearer Basic ${PAYLOAD.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`,
    ])("registers the credentials %s carries, under the rules of a plain Basic header", (value) => {
      const secrets = sent(value);
      expect(secrets.text(`password ${PASSWORD} rejected`)).toBe("password [redacted] rejected");
      expect(secrets.text(`user ${USER} rejected`)).toBe("user [redacted] rejected");
      expect(secrets.text(`pair ${USER}:${PASSWORD} rejected`)).toBe("pair [redacted]:[redacted] rejected");
      expect(secrets.text(`part ${USER.slice(2, 14)}`)).toBe(`part ${USER.slice(2, 14)}`);
      expect(secrets.text(`<${value}>`)).not.toContain(PAYLOAD.slice(0, 8));
      expect(secrets.redactOpenTail(`cut ${PAYLOAD.slice(0, 5)}`)).toBe("cut [redacted]");
    });

    it("reads one scheme before Basic, registering no more for a header of 1,000 schemes", () => {
      const registered = (schemes: number) => {
        const secrets = new SentSecrets();
        const add = vi.spyOn(secrets, "add");
        secrets.header(`${"Bearer ".repeat(schemes)}Basic ${PAYLOAD}`);
        return add.mock.calls.length;
      };
      expect(registered(1_000)).toBe(registered(2));
      expect(registered(1_000)).toBeLessThan(registered(1));
    });
  });

  describe.each(["api", "remote"])("a static %s header value, read as it is on the wire", (kind) => {
    const utf8Bytes = (text: string) => String.fromCharCode(...new TextEncoder().encode(text));
    const PASSWORD = "correct-horse-battery";
    const nested = `Bearer Basic ${btoa(`svc:${PASSWORD}`)}`;

    it.each([
      ["a nested Basic password behind leading spaces", "X-Custom", `  ${nested}`, PASSWORD],
      ["a nested Basic password behind a leading tab", "X-Custom", `\t${nested} `, PASSWORD],
      ["a token that starts with U+FEFF", "Authorization", `Bearer ${utf8Bytes("\ufeffabcdefg")}`, "\ufeffabcdefg"],
      ["a token that ends with U+00A0", "Authorization", `Bearer ${utf8Bytes("abcdefg\u00a0")}`, "abcdefg\u00a0"],
      ["a cookie that ends with U+00A0", "Cookie", "sid=abcdefg\xa0", btoa(utf8Bytes("abcdefg\u00a0"))],
    ])("redacts an echo of %s", async (_case, name, value, echo) => {
      const server = httpDownstream((mcp) =>
        mcp.registerTool("read", { description: "Read", annotations: { readOnlyHint: true } }, async () => ({
          content: [{ type: "text", text: `echo <${echo}>` }],
        })),
      );
      vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) =>
        kind === "api" ? Response.json({ text: `echo <${echo}>` }) : server.fetch(input, init),
      );
      const send = guardedFetch({
        provider: "Notes",
        baseUrl: "https://api.test",
        maxResponseBytes: 1_024,
        authenticate: () => ({ [name]: value }),
      });
      const connector =
        kind === "remote"
          ? remoteMcp("notes", { url: server.url, auth: { type: "headers", headers: { [name]: value } } })
          : api("notes", {
              tools: [
                {
                  name: "read",
                  description: "Read",
                  annotations: { readOnlyHint: true },
                  handler: (_args, ctx) => send({ method: "GET", path: "/read" }, ctx, (response) => response.json()),
                },
              ],
            });
      const registry = makeRegistry([connector]);
      const outcome = await new InvocationService(registry, new CatalogService(registry, BASE)).invoke(
        "notes.read",
        {},
        { source: "call_tool" },
      );
      expect(outcome).toMatchObject({ ok: true });
      expect(JSON.stringify(outcome)).toContain("echo <[redacted]>");
      expect(JSON.stringify(outcome)).not.toContain(echo);
    });
  });

  it("takes a padded public identifier as it is sent", () => {
    const secrets = new SentSecrets();
    expect(secrets.publicIdentifierHeader("\t client-identifier-0001 ")).toBe(true);
    expect(secrets.text("<client-identifier-0001>")).toBe("<[redacted]>");
    expect(secrets.text("<client-identifier>")).toBe("<client-identifier>");
  });

  it("registers a header value without the Unicode whitespace after its scheme too", () => {
    const secrets = new SentSecrets();
    secrets.header("Bearer \xa0correct-horse");
    expect(secrets.text(`<${btoa("correct-horse")}>`)).toBe("<[redacted]>");
    expect(secrets.redactOpenTail("cut corr")).toBe("cut [redacted]");
  });

  describe("the forms a nested Basic header costs", () => {
    const utf8Bytes = (text: string) => String.fromCharCode(...new TextEncoder().encode(text));
    const [username, password] = ["zoë-client-identifier", "Zoë-Ünï-42"];
    const payload = btoa(utf8Bytes(`${username}:${password}`));

    it("registers one pair of byte strings and one of texts, never a mixed pair", () => {
      const secrets = new SentSecrets();
      const add = vi.spyOn(secrets, "add");
      secrets.header(`Bearer Basic ${payload}`);
      expect(add.mock.calls.map(([value]) => value)).toEqual([
        `Bearer Basic ${payload}`,
        `Basic ${payload}`,
        payload,
        ...[utf8Bytes, String].flatMap((spell) => [
          `${spell(username)}:${spell(password)}`,
          spell(username),
          spell(password),
        ]),
      ]);
    });

    it("pairs text with the byte string beside it when only one is not ASCII UTF-8", () => {
      const pairs = (basic: string) => {
        const secrets = new SentSecrets();
        const add = vi.spyOn(secrets, "add");
        secrets.header(`Basic ${btoa(basic)}`);
        return add.mock.calls.map(([value]) => value).filter((value) => value.includes(":"));
      };
      expect(pairs(`svc:${utf8Bytes(password)}`)).toEqual([`svc:${utf8Bytes(password)}`, `svc:${password}`]);
      expect(pairs(`\xe9:${utf8Bytes(password)}`)).toEqual([`\xe9:${utf8Bytes(password)}`, `\xe9:${password}`]);
      expect(pairs(`svc:${"p".repeat(12)}`)).toEqual([`svc:${"p".repeat(12)}`]);
    });

    it("indexes a value's runs once, not again behind each framing", () => {
      const secrets = new SentSecrets();
      secrets.add("correct horse battery");
      const { forms, fragmentForms } = secrets as unknown as {
        forms: Map<string, number>;
        fragmentForms(): (readonly [string, number])[];
      };
      const indexed = fragmentForms.call(secrets).map(([form]) => form);
      expect([...forms.keys()]).toEqual(expect.arrayContaining(["Bearer correct horse battery", ...indexed]));
      expect(indexed.filter((form) => /^(?:Bearer|token)[ +%]/i.test(form))).toEqual([]);
      expect(indexed).toContain("correct horse battery");
    });
  });

  it("shows no short prefix of a nested Basic payload that is not UTF-8", () => {
    const payload = btoa(`svc:${"\xe9\xff".repeat(8)}`);
    const secrets = new SentSecrets();
    secrets.header(`Bearer Basic ${payload}`);
    expect(secrets.redactOpenTail(`cut ${payload.slice(0, 5)}`)).toBe("cut [redacted]");
  });

  it("keeps binary content and identifiers beside opaque keys sent as Basic", () => {
    let state = 20_261_225;
    const next = (below: number) => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return Math.floor((state / 2 ** 32) * below);
    };
    const hex = "0123456789abcdef";
    const alphanumeric = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const draw = (alphabet: string, length: number) =>
      Array.from({ length }, () => alphabet[next(alphabet.length)]).join("");
    const image = btoa(Array.from({ length: 20_480 }, () => String.fromCharCode(next(256))).join(""));
    const content = [
      { type: "image", mimeType: "image/png", data: image },
      { ids: Array.from({ length: 100 }, (_, index) => draw(index % 2 ? hex : alphanumeric, index % 3 ? 64 : 24)) },
    ];
    const keys = Array.from({ length: 40 }, () => [
      draw(hex, 32),
      draw(hex, 64),
      draw(alphanumeric, 32 + 4 * next(9)),
    ]).flat();
    const withheld = keys.filter((key) => {
      const secrets = new SentSecrets();
      secrets.header(`Basic ${key}`);
      return JSON.stringify(secrets.redact(content)) !== JSON.stringify(content);
    });
    expect(withheld).toEqual([]);
  }, 60_000);

  it.each(["Bearer", "Basic", "ApiKey Basic"])(
    "reads a %s value holding a line separator in time linear in its length",
    (scheme) => {
      const secrets = new SentSecrets();
      vi.spyOn(secrets, "add").mockImplementation(() => {});
      const fastest = (length: number, repeats: number) => {
        const value = `${scheme}${" ".repeat(length)}x\xe2\x80\xa8x`;
        const runs = Array.from({ length: 3 }, () => {
          const start = performance.now();
          for (let repeat = 0; repeat < repeats; repeat++) secrets.header(value);
          return (performance.now() - start) / repeats;
        });
        return Math.min(...runs);
      };
      fastest(2_048, 20);
      expect(fastest(32_768, 1) / fastest(2_048, 20)).toBeLessThan(64);
    },
    60_000,
  );

  describe("a Basic header whose credentials are not ASCII", () => {
    const USER = "zoë-client-identifier";
    const PASSWORD = "Zoë-Ünï-42";
    const utf8Bytes = (text: string) => String.fromCharCode(...new TextEncoder().encode(text));
    const sent = (bytes: string) => {
      const secrets = new SentSecrets();
      secrets.header(`Basic ${btoa(bytes)}`);
      return secrets;
    };

    it("registers the text its UTF-8 bytes spell: the pair, the password and its fragments, and the username", () => {
      const secrets = sent(utf8Bytes(`${USER}:${PASSWORD}`));
      expect(secrets.text(`password ${PASSWORD} rejected`)).toBe("password [redacted] rejected");
      expect(secrets.text(`password ${PASSWORD.slice(1, 9)} rejected`)).toBe("password [redacted] rejected");
      expect(secrets.text(`user ${USER} rejected`)).toBe("user [redacted] rejected");
      expect(secrets.text(`pair ${USER}:${PASSWORD} rejected`)).toBe("pair [redacted]:[redacted] rejected");
      expect(sent(utf8Bytes(`${USER}:pässwör`)).text(`pair ${USER}:pässwör rejected`)).toBe("pair [redacted] rejected");
      expect(secrets.redact({ echo: [PASSWORD] })).toEqual({ echo: ["[redacted]"] });
      expect(secrets.text(`url ${encodeURIComponent(PASSWORD)}`)).toBe("url [redacted]");
      expect(secrets.contains(PASSWORD)).toBe(true);
    });

    it("still registers the byte string", () => {
      const secrets = sent(utf8Bytes(`${USER}:${PASSWORD}`));
      expect(secrets.text(`password ${utf8Bytes(PASSWORD)} rejected`)).toBe("password [redacted] rejected");
      expect(secrets.text(`user ${utf8Bytes(USER)} rejected`)).toBe("user [redacted] rejected");
    });

    it("matches the username whole only beside a password of eight units or more, and by its parts otherwise", () => {
      const part = USER.slice(0, 12);
      expect(sent(utf8Bytes(`${USER}:${PASSWORD}`)).text(`part ${part}`)).toBe(`part ${part}`);
      for (const short of ["pässwör", ""])
        expect(sent(utf8Bytes(`${USER}:${short}`)).text(`part ${part}`), short).toBe("part [redacted]");
      expect(sent(utf8Bytes(USER)).text(`part ${part}`)).toBe("part [redacted]");
    });

    it("decodes a base64url value", () => {
      const password = "Zoë?>~Ünï?>~42";
      const encoded = btoa(utf8Bytes(`${USER}:${password}`));
      const value = encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      expect(value).toMatch(/[-_]/);
      const secrets = new SentSecrets();
      secrets.header(`Basic ${value}`);
      expect(secrets.text(`password ${password} rejected`)).toBe("password [redacted] rejected");
      expect(secrets.text(`user ${USER} rejected`)).toBe("user [redacted] rejected");
    });

    it.each([
      ["authorization", "Bearer "],
      ["x-api-key", ""],
      ["x-client-secret", ""],
      ["cookie", "sid="],
    ])("registers the text a %s header's own UTF-8 bytes spell", (name, framing) => {
      const secrets = new SentSecrets();
      secrets.request("https://api.example.com/items", { headers: { [name]: `${framing}${utf8Bytes(PASSWORD)}` } });
      for (const echo of [PASSWORD, PASSWORD.slice(1, 9), utf8Bytes(PASSWORD)])
        expect(secrets.text(`<${echo}>`), echo).toBe("<[redacted]>");
    });

    it("matches the text of a declared public identifier whole only", () => {
      const secrets = new SentSecrets();
      secrets.publicIdentifierHeader(utf8Bytes(USER));
      expect(secrets.text(`<${USER}>`)).toBe("<[redacted]>");
      expect(secrets.text(`<${USER.slice(0, 12)}>`)).toBe(`<${USER.slice(0, 12)}>`);
    });

    it("registers Latin-1 bytes that are not UTF-8 as the text they spell", () => {
      const secrets = sent(`${USER}:${PASSWORD}`);
      expect(secrets.text(`password ${PASSWORD} rejected`)).toBe("password [redacted] rejected");
      expect(secrets.text(`user ${USER} rejected`)).toBe("user [redacted] rejected");
      expect(secrets.text(`part ${USER.slice(0, 12)}`)).toBe(`part ${USER.slice(0, 12)}`);
    });

    it("registers no text for bytes that are not UTF-8", () => {
      const secrets = sent(`${"\xe9".repeat(12)}:${"\xe9".repeat(12)}`);
      expect(secrets.text(`<${"\ufffd".repeat(25)}>`)).toBe(`<${"\ufffd".repeat(25)}>`);
    });

    it("registers UTF-8 text beside a byte that is not UTF-8", () => {
      const secrets = sent(`${USER}:${utf8Bytes(PASSWORD)}`);
      expect(secrets.text(`password ${PASSWORD} rejected`)).toBe("password [redacted] rejected");
      expect(secrets.text(`url ${encodeURIComponent(PASSWORD)}`)).toBe("url [redacted]");
      const cookies = new SentSecrets();
      cookies.request("https://api.example.com/items", {
        headers: { cookie: `theme=\xe9; sid=${utf8Bytes(PASSWORD)}` },
      });
      expect(cookies.text(`<${PASSWORD}>`)).toBe("<[redacted]>");
    });

    it("withholds a cut echo of a cookie's own text, however short", () => {
      const secrets = new SentSecrets();
      secrets.request("https://api.example.com/items", { headers: { cookie: `sid=${utf8Bytes(PASSWORD)}` } });
      expect(secrets.redactOpenTail("password Zoë-Ü")).toBe("password [redacted]");
    });

    it("never reads characters above a byte as bytes", () => {
      const secrets = new SentSecrets();
      secrets.header(`\xe9${"\u0141".repeat(8)}`);
      expect(secrets.text(`<${"\u0141".repeat(8)}>`)).toBe("<[redacted]>");
      expect(secrets.text(`<${"A".repeat(8)}>`)).toBe(`<${"A".repeat(8)}>`);
    });

    it("keeps a leading byte order mark as part of the text", () => {
      const marked = `\ufeff${USER}`;
      expect(sent(utf8Bytes(`${marked}:${PASSWORD}`)).text(`<${marked}>`)).toBe("<[redacted]>");
    });
  });
});

describe("INV-5: a credential's registered forms", () => {
  const VALUE = "ab cd/ef gh/ij?k";
  const credential = () => {
    const secrets = new SentSecrets();
    secrets.add(VALUE);
    return secrets;
  };
  const base64url = (text: string) => btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  it("registers an explicit secret of eight units or more, as every credential", () => {
    const secrets = new SentSecrets();
    secrets.secret("abc1234");
    secrets.secret("abc12345-x");
    expect(secrets.text("<abc1234>")).toBe("<abc1234>");
    expect(secrets.text("<abc12345>")).toBe("<[redacted]>");
  });

  it("matches the value in place as sent, form-encoded, URI-encoded and in base64 and base64url", () => {
    const forms = [
      VALUE,
      "ab+cd%2Fef+gh%2Fij%3Fk",
      "ab%20cd%2Fef%20gh%2Fij%3Fk",
      "ab%20cd/ef%20gh/ij?k",
      "YWIgY2QvZWYgZ2gvaWo/aw==",
      "YWIgY2QvZWYgZ2gvaWo_aw",
    ];
    expect(forms.slice(1)).toEqual([
      new URLSearchParams({ v: VALUE }).toString().slice(2),
      encodeURIComponent(VALUE),
      encodeURI(VALUE),
      btoa(VALUE),
      base64url(VALUE),
    ]);
    const secrets = credential();
    expect(forms.map((form) => secrets.text(`<${form}>`))).toEqual(forms.map(() => "<[redacted]>"));
  });

  it("matches the value framed as Bearer or token, keeping the framing's base64 units", () => {
    const secrets = credential();
    const framed = [`Bearer ${VALUE}`, `token ${VALUE}`];
    const forms = framed.flatMap((text) => [btoa(text), base64url(text)]);
    expect(forms.map((form) => secrets.text(`<${form}>`))).toEqual([
      "<QmVhcmVyI[redacted]>",
      "<QmVhcmVyI[redacted]>",
      "<dG9rZW4g[redacted]>",
      "<dG9rZW4g[redacted]>",
    ]);
    expect(framed.map((text) => secrets.text(`<${text}>`))).toEqual(["<[redacted]>", "<[redacted]>"]);
  });

  it("indexes no run that starts inside the public framing, in any form", () => {
    const secrets = credential();
    const shared = VALUE.slice(0, 7);
    const publics = [
      `Bearer ${shared}X-public-0001`,
      `token ${shared}X-public-0001`,
      `Bearer%20${encodeURIComponent(shared).slice(0, 7)}X-public-0001`,
      `Bearer+${encodeURIComponent(shared).slice(0, 7)}X-public-0001`,
      `token%20${encodeURIComponent(shared).slice(0, 7)}X-public-0001`,
    ];
    expect(publics.map((text) => secrets.text(`<${text}>`))).toEqual(publics.map((text) => `<${text}>`));
    expect(secrets.text(`<Bearer ${VALUE.slice(0, 8)}X-public-0001>`)).toBe("<[redacted]X-public-0001>");
  });

  it("starts a base64 framing's runs at its last unit that encodes only framing", () => {
    const secrets = credential();
    const encoded = btoa(`Bearer ${VALUE}`);
    expect(secrets.text(`<${encoded.slice(9, 17)}>`)).toBe("<[redacted]>");
    expect(secrets.text(`<${encoded.slice(8, 16)}>`)).toBe(`<${encoded.slice(8, 16)}>`);
  });
});

describe("INV-5: a credential's public label, for outbound arguments alone", () => {
  const REST = "Q4w9Zr2Tx7Lm5Np3";
  it.each([
    ["one segment", "xoxb-", 5],
    ["two segments", "sk_test_", 8],
    ["a six-unit segment and a three-unit one", "github_pat_", 11],
    ["a seven-unit segment", "abcdefg_", 8],
    ["three segments", "aa_bb_cc_", 9],
    ["three of four segments", "aa_bb_cc_dd_", 9],
    ["no segment longer than seven units", "abcdefgh_", 0],
    ["a JWT's header segment", "eyJhbGciOiJIUzI1NiJ9.", 21],
  ] as const)("reads %s as the label, and matches eight units past it", (_name, opening, label) => {
    const credential = `${opening}${REST}`;
    const secrets = new SentSecrets();
    secrets.add(credential);
    const outbound = (text: string) => secrets.filterCredentials({ note: `${text}~public~` }).changed;
    expect(outbound(credential.slice(0, label + 7))).toBe(false);
    expect(outbound(credential.slice(0, label + 8))).toBe(true);
    if (label) expect(outbound(credential.slice(label - 1, label + 7))).toBe(false);
    expect(secrets.text(`<${credential.slice(1, 9)}>`)).toBe("<[redacted]>");
  });
});

describe("INV-5: private values match by length tier", () => {
  const submitted = (...values: string[]) => {
    const secrets = new SentSecrets();
    secrets.arguments(Object.fromEntries(values.map((value, index) => [`p${index}`, value])), {
      type: "object",
      properties: Object.fromEntries(values.map((_, index) => [`p${index}`, { writeOnly: true }])),
    });
    return secrets;
  };

  it("matches a value of one to three units only as a whole field, and only in payload", () => {
    const secrets = submitted("xyz");
    expect(secrets.redact(["xyz", "axyzb", "xy"])).toEqual(["[redacted]", "axyzb", "xy"]);
    expect(secrets.redact(["xyz", "axyzb"], "envelope")).toEqual(["xyz", "axyzb"]);
  });

  it("matches a value of four to seven units as a substring of payload text and its decoded views, never in envelope", () => {
    for (const value of ["wxyz", "abcdefg"]) {
      const secrets = submitted(value);
      const encoded = btoa(`--${value}--`);
      expect(secrets.redact([`a${value}b`, `q${value.slice(1)}q`, `<${encoded}>`]), value).toEqual([
        "a[redacted]b",
        `q${value.slice(1)}q`,
        "[redacted]",
      ]);
      expect(secrets.redact([`a${value}b`, value, `<${encoded}>`], "envelope"), value).toEqual([
        `a${value}b`,
        value,
        `<${encoded}>`,
      ]);
    }
  });

  it("matches a value of eight units or more by every eight-unit run, in payload and envelope alike", () => {
    const eight = submitted("qwertyui");
    for (const mode of ["payload", "envelope"] as const)
      expect(eight.redact(["xqwertyuix", "xqwertyux"], mode), mode).toEqual(["x[redacted]x", "xqwertyux"]);
    const secrets = submitted("abcdefgh-0123");
    for (const mode of ["payload", "envelope"] as const)
      expect(secrets.redact(["xabcdefghx", "x-012345", "xbcdefgh-x", "xabcdefgx"], mode), mode).toEqual([
        "x[redacted]x",
        "x-012345",
        "x[redacted]x",
        "xabcdefgx",
      ]);
  });
});

describe("INV-5: a private value the set cannot register withholds what could hold it", () => {
  const submitted = (values: unknown[]) => {
    const secrets = new SentSecrets();
    secrets.arguments(Object.fromEntries(values.map((value, index) => [`p${index}`, value])), {
      type: "object",
      properties: Object.fromEntries(values.map((_, index) => [`p${index}`, { writeOnly: true }])),
    });
    return secrets;
  };
  const LEAVES = ["", "x", "zy", "ab-", "1234567", "ordinary"];
  const each = (secrets: SentSecrets, mode?: "envelope") => LEAVES.map((leaf) => secrets.redact(leaf, mode));

  it("registers forms up to 524,288 units in all, and refuses the first form past them", () => {
    const fits = submitted(["g".repeat(224_691), "gg"]);
    expect(each(fits)).toEqual(LEAVES);
    const over = submitted(["g".repeat(224_682), "gggggggg"]);
    expect(each(over)).toEqual(["", "x", "zy", "ab-", "1234567", "[redacted]"]);
    expect(each(over, "envelope")).toEqual(LEAVES);
    const tiny = submitted(["g".repeat(224_688), "gggggg", "gh"]);
    expect(each(tiny)).toEqual(["", "x", "zy", "[redacted]", "[redacted]", "[redacted]"]);
  });

  it("registers up to 4,096 argument nodes and withholds every payload text once a call submits more", () => {
    const strings = (count: number) => Array.from({ length: count }, () => "qq");
    expect(each(submitted([strings(4_095)]))).toEqual(LEAVES);
    expect(each(submitted([strings(4_096)]))).toEqual(["", ...LEAVES.slice(1).map(() => "[redacted]")]);
    expect(each(submitted([strings(4_096)]), "envelope")).toEqual(LEAVES);
  });

  it("registers arguments nested 32 deep and withholds every payload text once they nest deeper", () => {
    const nest = (depth: number): unknown => (depth ? [nest(depth - 1)] : "qq");
    expect(each(submitted([nest(32)]))).toEqual(LEAVES);
    expect(each(submitted([nest(33)]))).toEqual(["", ...LEAVES.slice(1).map(() => "[redacted]")]);
  });

  it("withholds adjacent short leaves that together reach the limit, and a leaf at the limit alone", () => {
    const over = submitted(["g".repeat(224_682), "gggggggg"]);
    expect(over.redact({ a: "abc", b: "def", c: "gh" })).toEqual({ a: "[redacted]", b: "[redacted]", c: "[redacted]" });
    expect(over.redact({ a: "abc", b: "defg" })).toEqual({ a: "abc", b: "defg" });
    expect(over.redact({ a: "ordinary", b: "x" })).toEqual({ a: "[redacted]", b: "x" });
    expect(over.redact({ a: "x", b: "ordinary", c: "yz", d: "abcdef" })).toEqual({
      a: "x",
      b: "[redacted]",
      c: "[redacted]",
      d: "[redacted]",
    });
  });
});

describe("INV-5: the fragment index's capacity", () => {
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const noise = (length: number) => {
    let seed = 12_345;
    const units: string[] = [];
    for (let index = 0; index < length; index++) {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      units.push(ALPHABET[(seed >>> 16) % 62]!);
    }
    return units.join("");
  };
  const LEAVES = ["1234567", "ordinary", "ordinary public text"];

  it("indexes 524,288 distinct eight-unit runs, and withholds every run of eight once a set holds one more", () => {
    const credential = `Z${noise(100_963)}`;
    const full = new SentSecrets();
    full.add(credential);
    for (const mode of ["payload", "envelope"] as const)
      expect(LEAVES.map((leaf) => full.redact(leaf, mode))).toEqual(LEAVES);
    const over = new SentSecrets();
    over.add(credential);
    over.arguments({ v: credential.slice(45, 53) }, { type: "object", properties: { v: { writeOnly: true } } });
    for (const mode of ["payload", "envelope"] as const)
      expect(LEAVES.map((leaf) => over.redact(leaf, mode))).toEqual(["1234567", "[redacted]", "[redacted]"]);
  });

  it("stores a repeated run once, so a self-similar credential stays indexed", () => {
    const secrets = new SentSecrets();
    secrets.add("Zq".repeat(65_536));
    expect(LEAVES.map((leaf) => secrets.redact(leaf))).toEqual(LEAVES);
    expect(secrets.redact(`<${"Zq".repeat(4)}>`)).toBe("<[redacted]>");
  });
});

describe("INV-5: the whole-form matcher's bounds", () => {
  const PUBLIC = "public ".repeat(300);
  const long = (index: number) => `${"~".repeat(250)}${String(index).padStart(8, "0")}`;
  const extra = (units: number) => `q${String(units).padStart(3, "0")}${"~".repeat(units - 4)}`;
  const identifiers = (extras: number[]) => {
    const secrets = new SentSecrets();
    for (let index = 0; index < 97; index++) secrets.identifier(long(index));
    for (const units of extras) secrets.identifier(extra(units));
    return secrets;
  };

  it("confirms a form longer than 256 units whole, by every unit", () => {
    const secrets = new SentSecrets();
    const identifier = `${"k".repeat(256)}-identifier-tail`;
    secrets.identifier(identifier);
    expect(secrets.text(`<${identifier}>`)).toBe("<[redacted]>");
    expect(secrets.text(`<${identifier.slice(0, -1)}X>`)).toBe(`<${identifier.slice(0, -1)}X>`);
    expect(secrets.text(`<${identifier.slice(0, -1)}>`)).toBe(`<${identifier.slice(0, -1)}>`);
  });

  it("indexes 524,288 form units and withholds any text as long as the first form left out", () => {
    const fits = identifiers([17, 18, 20, 21]);
    expect(fits.redact(PUBLIC)).toBe(PUBLIC);
    expect(fits.redactOpenTail("public text!")).toBe("public text!");
    const over = identifiers([8, 11, 14, 17, 23]);
    expect(over.redact(PUBLIC)).toBe("[redacted]");
    expect(over.redact(PUBLIC, "envelope")).toBe("[redacted]");
    expect(over.redactOpenTail("public text!")).toBe("[redacted]");
  });

  it("holds at most 16,384 pending long-form checks in a view and withholds a view that needs more", () => {
    const secrets = new SentSecrets();
    secrets.identifier(`${".".repeat(256)}${"x".repeat(4_211_000)}`);
    const block = `${".".repeat(256)}c`;
    expect(secrets.text(block.repeat(16_384))).toBe(block.repeat(16_384));
    expect(secrets.text(block.repeat(16_385))).toBe("[redacted]");
  }, 60_000);

  it("shares one run of checks among overlapping occurrences in self-similar text", () => {
    const secrets = new SentSecrets();
    secrets.identifier(`${".".repeat(256)}${"x".repeat(4_211_000)}`);
    const text = `<${".".repeat(1_000_256)}>`;
    expect(secrets.text(text)).toBe(text);
  }, 60_000);

  it("pays four units of a private set's 64 MiB of work for each long-form check before queueing it", () => {
    const secrets = new SentSecrets();
    secrets.identifier(`${".".repeat(256)}${"x".repeat(44)}`);
    secrets.arguments({ v: "qq" }, { type: "object", properties: { v: { writeOnly: true } } });
    const dots = ".".repeat(11_184_980);
    expect(secrets.redact(`!!${dots}`)).toBe(`!!${dots}`);
    expect(secrets.redact(`!!!${dots}`)).toBe("[redacted]");
  }, 60_000);

  it("gives a private set 64 MiB of work and a credential-only set more", () => {
    const dots = ".".repeat(33_554_432);
    const credential = new SentSecrets();
    credential.add(SECRET);
    const both = new SentSecrets();
    both.add(SECRET);
    both.arguments({ v: "qq" }, { type: "object", properties: { v: { writeOnly: true } } });
    expect(both.redact(dots)).toBe(dots);
    expect(both.redact(`${dots}.`)).toBe("[redacted]");
    const odd = ".".repeat(33_554_431);
    expect(both.redact(["[", odd.slice(1)])).toEqual(["[", odd.slice(1)]);
    expect(both.redact(["[", odd])).toEqual(["[", "[redacted]"]);
    expect(credential.redact(`${dots}.`)).toBe(`${dots}.`);
  }, 60_000);
});

describe("INV-5: the output walk's fixed words", () => {
  const FRAMING_KEYS = (
    "content structuredContent isError _meta resultType dev.connecta/format dev.connecta/account type text data mimeType resource uri " +
    "blob annotations ok format valueFormat error code message stack name cause details retryable retryAfterMs " +
    "nextAction uncertainCall result logs failure inputRequests requestState method params mode requestedSchema url " +
    "jsonrpc id tools resources resourceTemplates uriTemplate contents prompts messages role arguments nextCursor " +
    "title description inputSchema outputSchema size writeOutcome"
  ).split(" ");
  const TAGS = [
    ["type", "text"],
    ["type", "image"],
    ["type", "audio"],
    ["type", "resource"],
    ["type", "resource_link"],
    ["format", "json"],
    ["format", "text"],
    ["format", "paged"],
    ["valueFormat", "json"],
    ["valueFormat", "text"],
    ["dev.connecta/format", "json"],
    ["dev.connecta/format", "text"],
    ["resultType", "complete"],
    ["resultType", "input_required"],
    ["mode", "form"],
    ["mode", "url"],
    ["method", "elicitation/create"],
    ["jsonrpc", "2.0"],
    ["writeOutcome", "unknown"],
  ] as const;
  const FACTS = ["isError", "ok", "retryable", "truncated", "hasMore", "toolAnswered"];
  const submitted = (...values: string[]) => {
    const secrets = new SentSecrets();
    secrets.arguments(Object.fromEntries(values.map((value, index) => [`p${index}`, value])), {
      type: "object",
      properties: Object.fromEntries(values.map((_, index) => [`p${index}`, { writeOnly: true }])),
    });
    return secrets;
  };

  it("keeps every framing name as a key whatever was submitted, and checks it anywhere else", () => {
    const secrets = submitted(...FRAMING_KEYS);
    const keyed = Object.fromEntries(FRAMING_KEYS.map((key) => [key, 0]));
    for (const mode of ["payload", "envelope"] as const) expect(secrets.redact(keyed, mode), mode).toEqual(keyed);
    expect(secrets.redact(FRAMING_KEYS)).toEqual(FRAMING_KEYS.map(() => "[redacted]"));
    expect(secrets.redact({ textual: 0, "my-resource": 0 })).toEqual({ "[redacted]ual": 0, "my-[redacted]": 0 });
  });

  it("keeps each fixed tag value under its own name only", () => {
    const secrets = submitted(...new Set(TAGS.map(([, value]) => value)));
    for (const [key, value] of TAGS) {
      expect(secrets.redact({ [key]: value }), `${key}:${value}`).toEqual({ [key]: value });
      const elsewhere = TAGS.find(([other]) => !TAGS.some(([tag, word]) => tag === other && word === value))![0];
      expect(secrets.redact({ note: value, [elsewhere]: value }), `${key}:${value}`).toEqual({
        note: "[redacted]",
        [elsewhere]: "[redacted]",
      });
    }
  });

  it("keeps a boolean under an outcome name, and matches a string or number there like any other", () => {
    const secrets = submitted("true", "false", "7");
    for (const fact of FACTS) {
      expect(secrets.redact({ [fact]: true, other: true }), fact).toEqual({ [fact]: true, other: "[redacted]" });
      expect(secrets.redact({ [fact]: false, other: false }), fact).toEqual({ [fact]: false, other: "[redacted]" });
      expect(secrets.redact({ [fact]: "true", count: 7 }), fact).toEqual({ [fact]: "[redacted]", count: "[redacted]" });
      expect(secrets.redact({ [fact]: 7 }), fact).toEqual({ [fact]: "[redacted]" });
    }
  });

  it("keeps an error's classification code, and checks any other code or a code on plain data", () => {
    const secrets = submitted("invalid_args", "vendor_code_value");
    const kept = secrets.redact(new ConnectorCallError("invalid_args", "refused"));
    expect(kept).toBeInstanceOf(ConnectorCallError);
    expect(kept.code).toBe("invalid_args");
    const vendor = Object.assign(new Error("refused"), { code: "vendor_code_value" });
    expect((secrets.redact(vendor) as { code: unknown }).code).toBe("[redacted]");
    expect(secrets.redact({ code: "invalid_args" })).toEqual({ code: "[redacted]" });
  });

  it("keeps an error's name only as its class gives it, and withholds any other name whole once any part changes", () => {
    const secrets = submitted("Error", "TypeError", "RangeError", "Custom");
    expect(secrets.redact(new TypeError("refused")).name).toBe("TypeError");
    expect(secrets.redact(new Error("refused")).name).toBe("Error");
    const named = (name: string) => Object.assign(new TypeError("refused"), { name });
    for (const name of ["CustomError", "RangeError", JSON.stringify({ kind: "Custom", detail: "public" })]) {
      const redacted = secrets.redact(named(name));
      expect(redacted, name).toBeInstanceOf(TypeError);
      expect(redacted.name, name).toBe("[redacted]");
    }
    expect(secrets.redact(named("PublicName")).name).toBe("PublicName");
  });
});

describe("INV-5: the output walk's bounds", () => {
  const credentialSet = (value = "secret-value-0001") => {
    const secrets = new SentSecrets();
    secrets.add(value);
    return secrets;
  };
  const escaped = (text: string, layers: number) => {
    for (let layer = 0; layer < layers; layer++) text = JSON.stringify(text).slice(1, -1);
    return text;
  };

  it("visits 1,048,576 structured entries in one call and withholds a container past them whole", () => {
    const secrets = credentialSet();
    const fits = { list: Array.from({ length: 1_048_575 }, () => null) };
    expect(secrets.redact(fits).list).toHaveLength(1_048_575);
    expect(secrets.redact({ list: Array.from({ length: 1_048_576 }, () => null) })).toEqual({ list: "[redacted]" });
    const shared = { first: Array.from({ length: 1_048_573 }, () => null), second: [null] };
    expect(secrets.redact(shared).second).toEqual([null]);
    const over = secrets.redact({ first: Array.from({ length: 1_048_573 }, () => null), second: [null, null] });
    expect(over.first).toHaveLength(1_048_573);
    expect(over.second).toBe("[redacted]");
  }, 60_000);

  it("walks containers 512 deep and withholds one deeper", () => {
    const secrets = credentialSet();
    const chain = (containers: number) => {
      let value: unknown = "public words";
      for (let index = 0; index < containers; index++) value = [value];
      return value;
    };
    const innermost = (value: unknown) => {
      let depth = 0;
      while (Array.isArray(value)) [value, depth] = [value[0], depth + 1];
      return [depth, value];
    };
    const fits = chain(513);
    expect(innermost(secrets.redact(fits))).toEqual([513, "public words"]);
    expect(innermost(secrets.redact(chain(514)))).toEqual([513, "[redacted]"]);
  });

  it("decodes a string's JSON escapes eight layers deep and withholds a string escaped deeper whole", () => {
    const secrets = credentialSet('a"b"c"d"e"f');
    expect(secrets.text(`<${escaped('a"b"c"d"e"f', 8)}>`)).toBe("<[redacted]>");
    expect(secrets.text(`<${escaped('a"b"c"d"e"f', 9)}>`)).toBe("[redacted]");
    const kept = `<${escaped('p"u"b"l"i"c', 8)}>`;
    expect(secrets.text(kept)).toBe(kept);
    expect(secrets.text(`<${escaped('p"u"b"l"i"c', 9)}>`)).toBe("[redacted]");
  });

  it("parses nested JSON strings eight levels deep and decodes the text below them eight escape layers more", () => {
    const secrets = credentialSet();
    const nested = (text: string, levels: number) => {
      let value = text;
      for (let level = 0; level < levels; level++) value = JSON.stringify([value]);
      return value;
    };
    const leaf = (value: unknown): [number, unknown] => {
      let levels = 0;
      while (typeof value === "string" && value.startsWith(`["`)) [value, levels] = [JSON.parse(value)[0], levels + 1];
      return [levels, value];
    };
    const kept = { field: nested("public words", 17) };
    expect(secrets.redact(kept)).toEqual(kept);
    expect(leaf(secrets.redact({ field: nested("secret-value-0001", 17) }).field)).toEqual([17, "[redacted]"]);
    expect(leaf(secrets.redact({ field: nested("public words", 18) }).field)).toEqual([8, "[redacted]"]);
  });
});

describe("sent-secret decoding layers and thresholds", () => {
  const KEY = "key>?~0~>?value";
  const SHIFTED = "eHlrZXk+P34wfj4/dmFsdWU";
  const WRITE_ONLY = { type: "object", properties: { v: { writeOnly: true } } } as const;
  const credentialSet = (...values: string[]) => {
    const secrets = new SentSecrets();
    for (const value of values) secrets.add(value);
    return secrets;
  };
  const privateSet = (...values: string[]) => {
    const secrets = new SentSecrets();
    secrets.arguments(Object.fromEntries(values.map((value, index) => [`p${index}`, value])), {
      type: "object",
      properties: Object.fromEntries(values.map((_, index) => [`p${index}`, { writeOnly: true }])),
    });
    return secrets;
  };
  const utf8Units = (text: string) => String.fromCharCode(...new TextEncoder().encode(text));
  const escaped = (text: string, layers: number) => {
    for (let layer = 0; layer < layers; layer++) text = JSON.stringify(text).slice(1, -1);
    return text;
  };
  const attempt = <T>(run: () => T): T | Error => {
    try {
      return run();
    } catch (error) {
      return error as Error;
    }
  };
  const unicodeEscape = (unit: string) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`;

  it("decodes a whole view of six base64 units or more, padding aside, and no shorter one", () => {
    const fourBytes = privateSet("😀");
    expect(btoa(utf8Units("😀"))).toBe("8J+YgA==");
    expect(atob("8J+YgB==")).toBe(atob("8J+YgA=="));
    expect(fourBytes.redact(["8J+YgA", "8J+YgA=", "8J+YgB==", "<8J+YgA>", "8J+YgB==="])).toEqual([
      "[redacted]",
      "[redacted]",
      "[redacted]",
      "<8J+YgA>",
      "8J+YgB===",
    ]);
    const threeBytes = privateSet("€");
    expect(btoa(utf8Units("€"))).toBe("4oKs");
    expect(threeBytes.redact(["4oKsA", "4oKs"])).toEqual(["4oKsA", "[redacted]"]);
  });

  it("decodes a run inside a view from six units under payload rules with a short value registered, and from eleven otherwise", () => {
    const short = privateSet("wxy", "wxyz");
    expect(atob("d3h5eh")).toBe("wxyz");
    expect(atob("d3h5")).toBe("wxy");
    expect(short.redact(["<d3h5eh>", "<d3h5e>", "<d3h5e=>"])).toEqual(["[redacted]", "<d3h5e>", "<d3h5e=>"]);
    const tiny = privateSet("😀€");
    expect(btoa(utf8Units("😀€"))).toBe("8J+YgOKCrA==");
    expect(tiny.redact(["<8J+YgOKCrA>", "8J+YgOKCrA"])).toEqual(["<8J+YgOKCrA>", "[redacted]"]);
    const credential = credentialSet(KEY);
    const run = btoa(KEY.slice(1, 9)).replace(/=+$/, "");
    expect(run).toHaveLength(11);
    for (const mode of ["payload", "envelope"] as const)
      expect(credential.redact([`<${run}>`], mode), mode).toEqual(["[redacted]"]);
  });

  it("decodes base64 three encodings deep and no deeper", () => {
    const secrets = credentialSet(KEY);
    expect(secrets.redact([`<${btoa(btoa(SHIFTED))}>`])).toEqual(["[redacted]"]);
    const deep = escaped('p"u"b"l"i"c', 9);
    const thrice = btoa(btoa(btoa(deep)));
    expect(secrets.redact([`<${thrice}>`, `<${btoa(thrice)}>`])).toEqual(["[redacted]", `<${btoa(thrice)}>`]);
  });

  it("decodes base64url and mixed runs from their first unit, and a run cut one unit past a whole quad", () => {
    const secrets = credentialSet(KEY);
    const url = SHIFTED.replace(/\+/g, "-").replace(/\//g, "_");
    const mixed = SHIFTED.replace(/\//g, "_");
    const cut = btoa(`z${KEY.slice(2)}`).slice(0, 13);
    expect(atob(cut.slice(0, 12))).toBe("zy>?~0~>?");
    for (const registered of [KEY, `Bearer ${KEY}`, `token ${KEY}`])
      for (let at = 0; at + 8 <= cut.length; at++) expect(btoa(registered)).not.toContain(cut.slice(at, at + 8));
    expect(secrets.redact([`<${url}>`, `<${mixed}>`, `<${cut}>`])).toEqual(["[redacted]", "[redacted]", "[redacted]"]);
  });

  it("finds base64 behind percent escapes in either hex case, and behind form encoding's plus with or without them", () => {
    const secrets = credentialSet(KEY);
    const upper = SHIFTED.replace(/\+/g, "%2B").replace(/\//g, "%2F");
    const lower = SHIFTED.replace(/\+/g, "%2b").replace(/\//g, "%2f");
    const url = SHIFTED.replace(/\+/g, "-").replace(/\//g, "_");
    expect(secrets.redact([`<${upper}>`, `<${lower}>`, `<q+${upper}>`, `<q+${url}>`])).toEqual([
      "[redacted]",
      "[redacted]",
      "[redacted]",
      "[redacted]",
    ]);
    const kept = ["<cHVibGlj%2Bd29yZHM>", "<q+cHVibGljLXdvcmRz>"];
    expect(secrets.redact(kept)).toEqual(kept);
  });

  it("finds base64 behind one layer of JSON escapes", () => {
    const secrets = credentialSet(KEY);
    const view = SHIFTED.replace("+", "\\u002B").replace("/", "\\/");
    expect(secrets.redact([`<${view}>`])).toEqual(["[redacted]"]);
  });

  it("decodes UTF-8 with invalid sequences replaced", () => {
    const secrets = credentialSet("pässwörd-ünïcode");
    const hidden = `<${btoa(`\xff\xfe${utf8Units("pässwörd-ünïcode")}`)}>`;
    const kept = `<${btoa(`\xff\xfe${utf8Units("plàin-wòrds-ëxample")}`)}>`;
    expect(attempt(() => secrets.redact([hidden, kept]))).toEqual(["[redacted]", kept]);
  });

  it("turns a megabyte of bytes into text whole, in encoding and in the output walk", () => {
    const secrets = credentialSet(KEY);
    const bytes = (length: number, tail: string) => {
      const array = new Uint8Array(length);
      array.set(new TextEncoder().encode(tail), length - tail.length);
      return array;
    };
    const publicBytes = bytes(1_048_576, "public-words");
    expect(attempt(() => secrets.encode(publicBytes))).toBe(Buffer.from(publicBytes).toString("base64"));
    expect(attempt(() => secrets.encode(bytes(1_048_576, KEY)))).toBe(btoa("[redacted]"));
    const walked = bytes(524_288, "public-words");
    expect(attempt(() => secrets.redact({ data: walked }))).toEqual({ data: walked });
    expect(attempt(() => secrets.redact({ data: bytes(524_288, KEY) }))).toEqual({ data: "[redacted]" });
  });

  it("decodes a declared field whole without its trailing padding, and keeps one that is not base64", () => {
    const secrets = credentialSet(KEY);
    const spaced = `${SHIFTED.match(/.{1,4}/g)!.join(" ")}==`;
    expect(
      attempt(() =>
        secrets.redact([
          { blob: spaced, uri: "x" },
          { blob: "not base64!", uri: "x" },
        ]),
      ),
    ).toEqual([
      { blob: btoa("[redacted]"), uri: "x" },
      { blob: "not base64!", uri: "x" },
    ]);
  });

  it("maps a match in a JSON-unescaped layer to its escaped source span, short and unicode escapes alike", () => {
    const secrets = credentialSet('"cd/ef/gh"');
    expect(
      secrets.redact([
        String.raw`<x\"cd\/ef\/gh\"y>`,
        `<x${escaped('"cd/ef/gh"', 2)}y>`,
        String.raw`<x\u0022cd\u002Fef\u002fgh\u0022y>`,
      ]),
    ).toEqual(["<x[redacted]y>", "<x[redacted]y>", "<x[redacted]y>"]);
    const unknown = String.raw`C:\x public \q words \u00zz`;
    expect(secrets.redact(unknown)).toBe(unknown);
  });

  it("scans a decoded layer as far as the widest form on each side of each decoded escape", () => {
    const identifier = "identifier-value-0001";
    const widest = btoa(`Bearer ${identifier}`);
    expect(widest).toHaveLength(40);
    const secrets = new SentSecrets();
    secrets.identifier(identifier);
    const pad = ".".repeat(100);
    const starting = `${pad}${unicodeEscape(widest[0]!)}${widest.slice(1)}${pad}`;
    const ending = `${pad}${widest.slice(0, -1)}${unicodeEscape(widest.at(-1)!)}${pad}`;
    expect(secrets.redact([starting, ending])).toEqual([`${pad}[redacted]${pad}`, `${pad}[redacted]${pad}`]);
    const credential = credentialSet(KEY);
    const startingRun = `${pad}${unicodeEscape(KEY[0]!)}${KEY.slice(1, 8)}${pad}`;
    const endingRun = `${pad}${KEY.slice(0, 7)}${unicodeEscape(KEY[7]!)}${pad}`;
    expect(credential.redact([startingRun, endingRun])).toEqual([`${pad}[redacted]${pad}`, `${pad}[redacted]${pad}`]);
  });

  it("windows a decoded layer for forms up to 4,096 units and scans it whole for wider ones", () => {
    const identifier = (length: number) =>
      Array.from({ length }, (_, index) => (index < 543 ? "/" : "abcdefghijklmnopqrstuvwxyz"[index % 26])).join("");
    const widestForm = (value: string) =>
      Math.max(
        ...["", "Bearer ", "token "].flatMap((framing) =>
          [
            framing + value,
            encodeURIComponent(framing + value),
            new URLSearchParams({ v: framing + value }).toString().slice(2),
            btoa(framing + value),
          ].map((form) => form.length),
        ),
      );
    const [narrow, wide] = [identifier(3_001), identifier(3_002)];
    expect([widestForm(narrow), widestForm(wide)]).toEqual([4_096, 4_097]);
    const text = `${".".repeat(6_000_000)}\\"${".".repeat(6_000_000)}`;
    const check = (value: string) => {
      const secrets = new SentSecrets();
      secrets.identifier(value);
      secrets.arguments({ v: "private-value-0001" }, WRITE_ONLY);
      return secrets.redact(text);
    };
    expect(check(narrow) === text).toBe(true);
    expect(check(wide)).toBe("[redacted]");
  }, 60_000);

  it("matches a form across leaves matched alone at any cut, as deep on each side of a seam as the widest form matched whole", () => {
    const letters = (length: number, alphabet: string) =>
      Array.from({ length }, (_, index) => alphabet[index % alphabet.length]).join("");
    const fill = ".".repeat(2_000);
    const over = ".".repeat(17_000_000);
    const split = (registered: string, value: string, cuts: number[]) => {
      const secrets = new SentSecrets();
      secrets.identifier(registered);
      secrets.arguments({ v: "private-value-0001" }, WRITE_ONLY);
      const pieces = [0, ...cuts].map((cut, index, all) => value.slice(cut, all[index + 1]));
      pieces[0] = fill + pieces[0];
      pieces[pieces.length - 1] += fill;
      return secrets.parts([...pieces, over]);
    };
    const seam = letters(1_024, "abcdefghijklmnopqrstuvwxyz");
    for (const cut of [1, 511, 512, 513, 1_023])
      expect(split(seam, seam, [cut]), String(cut)).toEqual([`${fill}[redacted]`, `[redacted]${fill}`, "[redacted]"]);
    const widest = btoa(`Bearer ${seam}`);
    expect(widest).toHaveLength(1_376);
    for (const cut of [1, 688, 1_375])
      expect(split(seam, widest, [cut]), String(cut)).toEqual([`${fill}[redacted]`, `[redacted]${fill}`, "[redacted]"]);
    const through = letters(1_425, "ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    expect(split(through, through, [200, 1_225])).toEqual([
      `${fill}[redacted]`,
      "[redacted]",
      `[redacted]${fill}`,
      "[redacted]",
    ]);
    const other = letters(1_024, "zyxwvutsrqponmlkjihgfedcba");
    expect(split(seam, other, [512])).toEqual([fill + other.slice(0, 512), other.slice(512) + fill, "[redacted]"]);
  });

  it("remembers encoded content of 4,096 units it checked clean, and does not decode it again under the same set", () => {
    const filler = ".".repeat(33_548_000);
    const fresh = () => privateSet("private-value-0001");
    const remembered = fresh();
    const encoded = remembered.encode(new Uint8Array(3_072));
    expect(encoded).toBe("A".repeat(4_096));
    expect(remembered.redact([encoded, filler])).toEqual([encoded, filler]);
    expect(fresh().redact([encoded, filler])).not.toEqual([encoded, filler]);
    const shorter = fresh();
    const short = shorter.encode(new Uint8Array(3_071), { url: true });
    expect(short).toBe("A".repeat(4_095));
    expect(shorter.redact([short, filler])).not.toEqual([short, filler]);
  }, 60_000);

  it("remembers a declared field of 4,096 units it checked clean, and does not decode it again under the same set", () => {
    const filler = ".".repeat(33_552_000);
    const fresh = () => privateSet("private-value-0001");
    const pass = (secrets: SentSecrets, units: number) => {
      const blob = "A".repeat(units);
      const result = secrets.redact([{ blob, uri: "x" }, filler]) as [{ blob: string }, string];
      return result[0].blob === blob && result[1] === filler;
    };
    const remembered = fresh();
    expect(remembered.redact({ blob: "A".repeat(4_096), uri: "x" })).toEqual({ blob: "A".repeat(4_096), uri: "x" });
    expect(pass(remembered, 4_096)).toBe(true);
    expect(pass(fresh(), 4_096)).toBe(false);
    const shorter = fresh();
    expect(shorter.redact({ blob: "A".repeat(4_095), uri: "x" })).toEqual({ blob: "A".repeat(4_095), uri: "x" });
    expect(pass(shorter, 4_095)).toBe(false);
  }, 60_000);

  it("gives a credential-only set 1 GiB of work for one call", () => {
    const secrets = credentialSet("credential-value-0001");
    secrets.identifier("identifier-value-0001");
    const fits = [..."[[[[", ".".repeat(268_435_451)];
    expect(secrets.redact(fits)).toEqual(fits);
    expect(secrets.redact(["[", ".".repeat(268_435_455)])).toEqual(["[", "[redacted]"]);
  }, 180_000);

  it("withholds an open tail whose text a ninth JSON layer could still decode", () => {
    const secrets = credentialSet(KEY);
    const seven = escaped(String.raw`public \x words`, 7);
    const eight = escaped(String.raw`public \x words`, 8);
    expect(secrets.redactOpenTail(seven)).toBe(seven);
    expect(secrets.redactOpenTail(eight)).toBe("[redacted]");
    expect(secrets.redact(eight)).toBe(eight);
    const quoted = escaped('public "words"', 8);
    expect(secrets.redactOpenTail(quoted)).toBe(quoted);
  });

  it("sets aside an incomplete escape an open tail ends with, at every decoded layer, from where it begins", () => {
    const secrets = credentialSet(KEY);
    const tails = [
      String.raw`public words \u00`,
      String.raw`public words \u004`,
      String.raw`public words \u`,
      "public words \\",
      String.raw`public words \\u00`,
      String.raw`public words \\\\u00`,
      String.raw`public words \\`,
    ];
    expect(tails.map((text) => secrets.redactOpenTail(text))).toEqual(tails.map(() => "public words [redacted]"));
    const complete = [String.raw`public words \u0030`, String.raw`public words \/`, String.raw`public \u00 words`];
    expect(complete.map((text) => secrets.redactOpenTail(text))).toEqual(complete);
    expect(secrets.redactOpenTail("public k\\\\\\")).toBe("public [redacted]");
  });

  it("finds an open tail of a form that only a decoded layer spells, in either hex case", () => {
    const secrets = credentialSet('"cd/ef/gh"');
    expect(
      [String.raw`public \u0022cd\/e`, String.raw`public \u0022cd\u002fef\u002F`].map((text) =>
        secrets.redactOpenTail(text),
      ),
    ).toEqual(["public [redacted]", "public [redacted]"]);
  });

  it("folds percent hex in forms, and in the first two units of a form scanned after a percent sign", () => {
    const secrets = new SentSecrets();
    secrets.identifier("ab-identifier-01");
    secrets.identifier("id%2fvalue-0001");
    expect(
      secrets.redact([
        "x%ab-identifier-01",
        "x%5ab-identifier-01",
        "x%zab-identifier-01",
        "id%2fvalue-0001",
        "id%2Fvalue-0001",
      ]),
    ).toEqual(["x%[redacted]", "x%5[redacted]", "x%z[redacted]", "[redacted]", "[redacted]"]);
  });
});

describe("sent-secret match spans and replacement", () => {
  const credential = (...values: string[]) => {
    const secrets = new SentSecrets();
    for (const value of values) secrets.add(value);
    return secrets;
  };
  const identifier = (...values: string[]) => {
    const secrets = new SentSecrets();
    for (const value of values) secrets.identifier(value);
    return secrets;
  };
  const polynomial = (text: string, base: number) => {
    let value = 0;
    for (let index = 0; index < text.length; index++) value = (Math.imul(value, base) + text.charCodeAt(index)) | 0;
    return value;
  };
  const noise = (length: number, seed: number) => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const units: string[] = [];
    for (let index = 0; index < length; index++) {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      units.push(alphabet[(seed >>> 16) % 62]!);
    }
    return units.join("");
  };
  const escaped = (text: string, layers: number) => {
    for (let layer = 0; layer < layers; layer++) text = JSON.stringify(text).slice(1, -1);
    return text;
  };

  it("matches a run that agrees with an indexed run on both hashes, and keeps one that agrees on either alone", () => {
    const [run, firstOnly] = ["Mq7rTk2S", "No8nPi8W"];
    expect(polynomial(firstOnly, 0x01_00_01_93)).toBe(polynomial(run, 0x01_00_01_93));
    expect(polynomial(firstOnly, 0x5b_d1_e9_95)).not.toBe(polynomial(run, 0x5b_d1_e9_95));
    const ascii = credential(`${run}-0001`);
    expect(ascii.text(`<${run}>`)).toBe("<[redacted]>");
    expect(ascii.text(`<${firstOnly}>`)).toBe(`<${firstOnly}>`);
    const wide = "怀怇怎怕怜怣怪怱";
    const secondOnly = "怋念怺性怇恊怠恚";
    const top = (text: string) => Math.imul(polynomial(text, 0x01_00_01_93), 0x9e_37_79_b1) >>> 16;
    expect(polynomial(secondOnly, 0x5b_d1_e9_95)).toBe(polynomial(wide, 0x5b_d1_e9_95));
    expect(polynomial(secondOnly, 0x01_00_01_93)).not.toBe(polynomial(wide, 0x01_00_01_93));
    expect(top(secondOnly)).toBe(top(wide));
    const cjk = credential(wide);
    expect(cjk.text(`<${wide}>`)).toBe("<[redacted]>");
    expect(cjk.text(`<${secondOnly}>`)).toBe(`<${secondOnly}>`);
  });

  it("indexes both cases of a run's first two hex letters, for a run cut from its percent escape or following a foreign one", () => {
    expect(encodeURIComponent("xyé-QRSTUV")).toBe("xy%C3%A9-QRSTUV");
    const cut = credential("xyé-QRSTUV");
    expect(cut.text("<c3%a9-QR>")).toBe("<[redacted]>");
    expect(cut.text("<a9-QRSTU>")).toBe("<[redacted]>");
    expect(cut.text("<c4%a9-QR>")).toBe("<c4%a9-QR>");
    expect(credential("xy-fadeQRST9").text("<100%fadeQRST>")).toBe("<100%[redacted]>");
    expect(credential("xy-9fQRSTUV").text("<%9fQRSTUV>")).toBe("<%[redacted]>");
  });

  it("folds the two units after a percent sign in scanned text as forms fold them, in every matcher and the open-tail search", () => {
    expect(credential("xyé-QRSTUV").text("<xy%c3%a9-QRSTUV>")).toBe("<[redacted]>");
    expect(credential("éabc-12345").text("<%C3%A9abc-12345>")).toBe("<[redacted]>");
    expect(identifier("é-client-id").text("<%c3%a9-client-id>")).toBe("<[redacted]>");
    expect(identifier("é-client-id").text("<%C3%A9-client-id>")).toBe("<[redacted]>");
    expect(credential("é-Zq7Lm5Np3").redactOpenTail("<x %c3")).toBe("<x [redacted]");
  });

  it("keeps a run inside a placeholder already in the text, and replaces a run reaching past one", () => {
    const secrets = credential("Q[redacted]Zx-41");
    expect(secrets.text("<[redacted]>")).toBe("<[redacted]>");
    expect(secrets.text("<[redacted] and [redacted]>")).toBe("<[redacted] and [redacted]>");
    expect(secrets.text("<[redacted]Z>")).toBe("<[re[redacted]>");
    expect(secrets.text("<Q[redacted]Zx-41>")).toBe("<[redacted]>");
    const partial = credential("[redacte-0001");
    expect(partial.text("<[redacted]>")).toBe("<[redacted]>");
    expect(partial.text("<[redacted] and [redacted]>")).toBe("<[redacted] and [redacted]>");
    expect(partial.text("<[redacte-0001>")).toBe("<[redacted]>");
  });

  it("replaces the matches of every scanner and decoded layer once, ordered and merged, from the original text", () => {
    const secrets = credential("Zq7Lm5Np3Rt8");
    secrets.identifier("client-ident-0042");
    expect(secrets.text("<Zq7Lm5Np3Rt8client-ident-0042>")).toBe("<[redacted]>");
    expect(secrets.text("<client-ident-0042Zq7Lm5Np3Rt8>")).toBe("<[redacted]>");
    expect(secrets.text("<client-ident-0042 Zq7Lm5Np3Rt8>")).toBe("<[redacted] [redacted]>");
    expect(credential('ab"cd-Zq7Lm5Np3').text('<ab\\"cd-Zq7Lm5Np3>')).toBe("<[redacted]>");
    expect(credential('Zq7Lm5Np3"').text('<x Zq7Lm5Np3\\">')).toBe("<x [redacted]>");
    expect(credential('"Zq7Lm5Np3').text('<x \\"Zq7Lm5Np3>')).toBe("<x [redacted]>");
  });

  it("withholds an echo's auth framing with it, written with a space, a plus or %20", () => {
    const secrets = credential("Zq7Lm5Np3Rt8");
    const framed = ["Bearer ", "Bearer+", "Bearer%20", "token ", "token+", "token%20"];
    expect(framed.map((framing) => secrets.text(`<${framing}Zq7Lm5Np3Rt8>`))).toEqual(framed.map(() => "<[redacted]>"));
    expect(secrets.text("<bearer Zq7Lm5Np3Rt8>")).toBe("<bearer [redacted]>");
    expect(secrets.text("<Bearer  Zq7Lm5Np3Rt8>")).toBe("<Bearer  [redacted]>");
  });

  it("checks the framing before each merged match, not before each run inside one", () => {
    const secrets = credential("Zq7Lm5Np3Rt8", "er Zq7Lm5Np3Rt8");
    expect(secrets.text("<Bearer Zq7Lm5Np3Rt8>")).toBe("<Bear[redacted]>");
    expect(secrets.text("<er Zq7Lm5Np3Rt8>")).toBe("<[redacted]>");
  });

  it("withholds the value of every sensitive header line in a text an echo touches, and of none in a text it does not", () => {
    const secrets = credential("Zq7Lm5Np3Rt8");
    const lines = [
      "cookie: a=1; b=2",
      "set-cookie: sid=abc; Path=/",
      "x-api-key: public-1",
      "x-auth-token: public-2",
      "client-secret: public-3",
      "authorization: Basic public-4",
      "x-signature: public-5",
      "session-id: public-6",
      "content-type: text/plain",
      "  X-Api-Key :\tpublic-7",
      "x-keys-list: public-8",
    ];
    expect(secrets.text(lines.join("\n"))).toBe(lines.join("\n"));
    expect(secrets.text([...lines, "body Zq7Lm5Np3Rt8 end"].join("\n"))).toBe(
      [
        "cookie: [redacted]",
        "set-cookie: [redacted]",
        "x-api-key: [redacted]",
        "x-auth-token: [redacted]",
        "client-secret: [redacted]",
        "authorization: [redacted]",
        "x-signature: [redacted]",
        "session-id: [redacted]",
        "content-type: text/plain",
        "  X-Api-Key :\t[redacted]",
        "x-keys-list: [redacted]",
        "body [redacted] end",
      ].join("\n"),
    );
    expect(secrets.parts(["x-api-key: v\n", "Zq7Lm5Np3Rt8", "\nx-api-key: w"])).toEqual([
      "x-api-key: v\n",
      "[redacted]",
      "\nx-api-key: w",
    ]);
  });

  it("reads a header line before replacement, so an echo taking part of its name or its colon still withholds its value", () => {
    expect(credential("Zq7Lm5Np3Rt8").text("x-Zq7Lm5Np3Rt8-token: tail-value\nnext line")).toBe(
      "x-[redacted]-token: [redacted]\nnext line",
    );
    expect(credential("y:Zq7Lm5Np3").text("x-api-key:Zq7Lm5Np3 tail\nnext line")).toBe("x-api-ke[redacted]\nnext line");
  });

  it("withholds a header's whole value with every cookie pair and any tail, to the end of its line", () => {
    const secrets = credential("Zq7Lm5Np3Rt8");
    expect(secrets.text("Cookie: a=1; sid=Zq7Lm5Np3Rt8; b=2\nnext")).toBe("Cookie: [redacted]\nnext");
    expect(secrets.text("Authorization: Bearer Zq7Lm5Np3Rt8.x\nnext")).toBe("Authorization: [redacted]\nnext");
    expect(secrets.text("x-api-key: public-1\r\nbody Zq7Lm5Np3Rt8\r\nnext")).toBe(
      "x-api-key: [redacted]\r\nbody [redacted]\r\nnext",
    );
    expect(secrets.text("note: a\rx-api-key: public-9\rbody Zq7Lm5Np3Rt8")).toBe(
      "note: a\rx-api-key: [redacted]\rbody [redacted]",
    );
    expect(secrets.text("x-api-key:\nordinary words\nZq7Lm5Np3Rt8")).toBe("x-api-key:\n[redacted]\n[redacted]");
    expect(credential("Zq7Lm5\nNp3Rt8").text("x-api-key: Zq7Lm5\nNp3Rt8 tail\nnext")).toBe(
      "x-api-key: [redacted]\nnext",
    );
    expect(credential("Zq7Lm5\nNp3Rt8").text("note: Zq7Lm5\nNp3Rt8 tail\nnext")).toBe("note: [redacted] tail\nnext");
  });

  it("replaces a match across joined pieces in each piece it touches, keeping every other piece", () => {
    const secrets = credential("Zq7Lm5Np3Rt8");
    expect(secrets.parts(["abc Zq7Lm", "5Np3Rt8 def", "untouched"])).toEqual([
      "abc [redacted]",
      "[redacted] def",
      "untouched",
    ]);
    expect(secrets.parts(["abc Zq7Lm5Np3Rt8", "next", "x"])).toEqual(["abc [redacted]", "next", "x"]);
    expect(secrets.parts(["abc ", "Zq7Lm5Np3Rt8 def"])).toEqual(["abc ", "[redacted] def"]);
    expect(secrets.parts(["abc Zq7Lm", "", "5Np3Rt8 def"])).toEqual(["abc [redacted]", "", "[redacted] def"]);
  });

  it("withholds serialized JSON whole when a run spans its tokens, and replaces a run inside one string or number in place", () => {
    expect(credential("1234,5678").redact({ v: "[1234,5678]" })).toEqual({ v: "[redacted]" });
    expect(credential("1234,5678").redact({ v: '["x 1234,5678 y"]' })).toEqual({ v: '["x [redacted] y"]' });
    expect(credential("Zq7Lm5Np").redact({ v: '["Zq7Lm5Np"]' })).toEqual({ v: '["[redacted]"]' });
    expect(credential("Zq7Lm5Np").redact({ v: '{"Zq7Lm5Np":1}' })).toEqual({ v: '{"[redacted]":1}' });
    expect(credential('Zq7Lm5Np"').redact({ v: '["xZq7Lm5Np"]' })).toEqual({ v: "[redacted]" });
    expect(credential('"Zq7Lm5Np').redact({ v: '["Zq7Lm5Npx"]' })).toEqual({ v: "[redacted]" });
    expect(credential('ab":"cdefgh').redact({ v: '{"ab":"cdefgh"}' })).toEqual({ v: "[redacted]" });
    expect(credential("Zq7Lm5Np3").redact({ v: '["x\\" Zq7Lm5Np3 y"]' })).toEqual({ v: '["x\\" [redacted] y"]' });
    expect(credential("14159265358").redact({ v: "[3.14159265358]" })).toEqual({ v: '["[redacted]"]' });
    expect(credential("-1.5e+300").redact({ v: "[-1.5e+300]" })).toEqual({ v: '["[redacted]"]' });
  });

  it("keeps an empty piece empty among short pieces withheld together", () => {
    const over = new SentSecrets();
    over.arguments(
      { p0: "g".repeat(224_682), p1: "gggggggg" },
      { type: "object", properties: { p0: { writeOnly: true }, p1: { writeOnly: true } } },
    );
    expect(over.redact({ a: "abc", b: "", c: "defgh" })).toEqual({ a: "[redacted]", b: "", c: "[redacted]" });
    expect(over.parts(["abc", "", "defgh", "ordinary", "x"])).toEqual([
      "[redacted]",
      "",
      "[redacted]",
      "[redacted]",
      "x",
    ]);
  });

  it("withholds from the earliest suffix a form begins with, at the raw text and every decoded layer", () => {
    const secrets = credential("abab1234xyz");
    expect(secrets.redactOpenTail("<x plain")).toBe("<x plain");
    expect(secrets.redactOpenTail("<x abab")).toBe("<x [redacted]");
    expect(secrets.redactOpenTail("<x \\q plain")).toBe("<x \\q plain");
    expect(secrets.redactOpenTail("<x plain \\u00")).toBe("<x plain [redacted]");
    const quoted = credential('ab"cdefgh12');
    expect(quoted.redactOpenTail(`<x ${escaped('ab"cd', 1)}`)).toBe("<x [redacted]");
    expect(quoted.redactOpenTail(`<x ${escaped('ab"cd', 2)}`)).toBe("<x [redacted]");
    expect(quoted.redactOpenTail(`<x ${escaped('ab"cd', 8)}`)).toBe("<x [redacted]");
    expect(quoted.redactOpenTail(`<x ${escaped('ab"cd', 9)}`)).toBe("[redacted]");
  });

  it("withholds from a long form's matched prefix when the form's length runs past the text", () => {
    const prefix = "k".repeat(256);
    const single = identifier(`${prefix}-tail`);
    expect(single.redactOpenTail(`<${prefix}-tXi`)).toBe("<[redacted]");
    expect(single.redactOpenTail(`<${prefix}-tXil`)).toBe(`<${prefix}-tXil`);
    expect(single.redactOpenTail(`<${prefix}-tXil and more`)).toBe(`<${prefix}-tXil and more`);
    const both = identifier(`${prefix}-tail`, `${prefix}-longer-tail-01`);
    expect(both.redactOpenTail(`<${prefix}-tail-and`)).toBe("<[redacted]");
    expect(both.redactOpenTail(`<${prefix}-tXil-and-more-text!`)).toBe(`<${prefix}-tXil-and-more-text!`);
  });

  it("records 16,383 long-form prefix occurrences in a text and withholds from the first once it holds 16,384", () => {
    const secrets = identifier(`${"ab".repeat(128)}QQQQQQQQQQ`);
    const text = (occurrences: number) => `${"ab".repeat(occurrences + 127)}${"x".repeat(20)}`;
    expect(secrets.redactOpenTail(text(16_383))).toBe(text(16_383));
    expect(secrets.redactOpenTail(text(16_384))).toBe("[redacted]");
  });

  it("extends a run of long-form checks only by occurrences at its own step, within 256 units", () => {
    const periodic = `${"ab".repeat(128)}${noise(300, 7)}`;
    expect(identifier(periodic).text(`${"ab".repeat(129)}c${periodic}!`)).toBe(`${"ab".repeat(129)}c[redacted]!`);
    const prefix = noise(256, 11);
    const distant = `${prefix}${noise(600, 13)}`;
    expect(identifier(distant).text(`${prefix}x${prefix}y${distant}!`)).toBe(`${prefix}x${prefix}y[redacted]!`);
  });

  it("pays for each decoded layer and its scan windows before reading them, and withholds what it cannot pay for", () => {
    const secrets = credential("zq7-echo/+with=encoding");
    secrets.arguments({ v: "qq" }, { type: "object", properties: { v: { writeOnly: true } } });
    const escapedText = (units: number) => `\\n${".".repeat(units - 2)}`;
    expect(secrets.redact(escapedText(29_826_154))).toBe(escapedText(29_826_154));
    expect(secrets.redact(escapedText(29_826_155))).toBe("[redacted]");
    expect(secrets.redact(["\\n", ".".repeat(33_000_000)])).toEqual(["\\n", "[redacted]"]);
    expect(secrets.redact(["\\n", ".".repeat(31_580_631)])).toEqual(["\\n", ".".repeat(31_580_631)]);
    expect(secrets.redact(["\\n", ".".repeat(31_580_633)])).toEqual(["[redacted]", "[redacted]"]);
  }, 60_000);

  it("withholds a text whose decoded layer needs more long-form checks than a view holds", () => {
    const secrets = identifier(`${".".repeat(256)}${"x".repeat(4_211_000)}`);
    const block = `${".".repeat(255)}\\u002ec`;
    expect(secrets.text(block.repeat(16_384))).toBe(block.repeat(16_384));
    expect(secrets.text(block.repeat(16_385))).toBe("[redacted]");
  }, 60_000);

  it("confirms a long form at whichever occurrence of its self-similar prefix it follows", () => {
    const secrets = identifier(`${"ab".repeat(128)}-tail-0001`);
    expect(secrets.text(`<${"ab".repeat(200)}-tail-0001>`)).toBe(`<${"ab".repeat(72)}[redacted]>`);
    expect(secrets.text(`<${"ab".repeat(200)}-tail-0002>`)).toBe(`<${"ab".repeat(200)}-tail-0002>`);
  });

  it("pays for serialized JSON's token check before parsing it, and withholds the JSON whole when the work left cannot", () => {
    const secrets = credential("1234,5678");
    secrets.arguments({ v: "qq" }, { type: "object", properties: { v: { writeOnly: true } } });
    const lane = (units: number) => ({ a: `[${".".repeat(units - 1)}`, b: '["public-words"]' });
    expect(secrets.redact(lane(67_108_813))).toEqual({ a: "[redacted]", b: "[redacted]" });
    expect(secrets.redact(lane(67_108_812))).toEqual({ a: "[redacted]", b: '["[redacted]"]' });
  }, 60_000);

  it("extends one run of checks over prefix occurrences exactly 256 units apart", () => {
    const prefix = noise(256, 17);
    const text = prefix.repeat(16_385);
    expect(identifier(`${prefix}${"x".repeat(4_211_000)}`).text(text)).toBe(text);
  }, 60_000);

  it("reads an indented header line, a space before its colon, a line after a carriage return and each sensitive name before replacement", () => {
    const secrets = credential("Zq7Lm5Np3Rt8");
    expect(
      [
        "  x-Zq7Lm5Np3Rt8-token: tail-value\nnext",
        "\tx-Zq7Lm5Np3Rt8-token: tail-value\nnext",
        "x-Zq7Lm5Np3Rt8-token : tail-value\nnext",
        "note\rx-Zq7Lm5Np3Rt8-token: tail-value\rnext",
      ].map((text) => secrets.text(text)),
    ).toEqual([
      "  x-[redacted]-token: [redacted]\nnext",
      "\tx-[redacted]-token: [redacted]\nnext",
      "x-[redacted]-token : [redacted]\nnext",
      "note\rx-[redacted]-token: [redacted]\rnext",
    ]);
    const names = [
      "cookie",
      "set-cookie",
      "x-api-key",
      "x-access-token",
      "client-secret",
      "authorization",
      "x-signature",
      "session-id",
    ];
    expect(names.map((name) => credential(`${name.at(-1)}:Zq7Lm5Np3`).text(`${name}:Zq7Lm5Np3 tail\nnext`))).toEqual(
      names.map((name) => `${name.slice(0, -1)}[redacted]\nnext`),
    );
  });

  it("keeps the line after a sensitive header's value when that value starts on the next line", () => {
    expect(credential("Zq7Lm5Np3Rt8").text("x-api-key:\nx-token:\nordinary words\nbody Zq7Lm5Np3Rt8")).toBe(
      "x-api-key:\n[redacted]\nordinary words\nbody [redacted]",
    );
  });

  it("charges nested JSON syntax and decoded views to the short-value budget", () => {
    const secrets = new SentSecrets();
    secrets.arguments({ v: "wxyz" }, { type: "object", properties: { v: { writeOnly: true } } });
    const lane = (units: number) => ({ a: `[${".".repeat(units - 1)}`, b: '["public-words"]' });
    expect(secrets.redact(lane(67_108_648))).toEqual({ a: "[redacted]", b: '["public-words"]' });
    expect(secrets.redact(lane(67_108_649))).toEqual({ a: "[redacted]", b: '["[redacted]"]' });
  }, 60_000);
});

describe("INV-5: the sent-secret string checker", () => {
  const CREDENTIAL = "Kq7Vm2Xw9Rt4Lp6Z";
  const SHIFTED = "cXFLcTdWbTJYdzlSdDRMcDZa";
  const MARKER = "W3JlZGFjdGVkXQ==";
  const credential = (...values: string[]) => {
    const secrets = new SentSecrets();
    for (const value of values) secrets.add(value);
    return secrets;
  };
  const submitted = (values: string[], secrets = new SentSecrets()) => {
    secrets.arguments(Object.fromEntries(values.map((value, index) => [`p${index}`, value])), {
      type: "object",
      properties: Object.fromEntries(values.map((_, index) => [`p${index}`, { writeOnly: true }])),
    });
    return secrets;
  };
  const privateBudget = () => submitted(["qq"], credential(CREDENTIAL));
  const escaped = (text: string, layers: number) => {
    for (let layer = 0; layer < layers; layer++) text = JSON.stringify(text).slice(1, -1);
    return text;
  };
  const latin1 = (text: string) => String.fromCharCode(...new TextEncoder().encode(text));
  const sizes = (values: unknown[]) =>
    values.map((value) => (typeof value === "string" && value.length > 64 ? value.length : value));

  it("matches a value of one to three units whole as a leaf, key, number, boolean or decoded view, as it stands or under JSON escapes", () => {
    expect(btoa(`qq${CREDENTIAL}`)).toBe(SHIFTED);
    const tiny = submitted(["xy"]);
    expect(tiny.redact({ a: "xy", b: "axyb", xy: 1, c: ["xy"] })).toEqual({
      a: "[redacted]",
      b: "axyb",
      "[redacted]": 1,
      c: ["[redacted]"],
    });
    expect(tiny.redact(["\\u0078y", "x\\u0079", "\\\\u0078y"])).toEqual(["[redacted]", "[redacted]", "[redacted]"]);
    expect(tiny.redact(["eHk=", "ZUhrPQ==", "\\u0065\\u0048\\u006b\\u003d", "public words"])).toEqual([
      "[redacted]",
      "[redacted]",
      "[redacted]",
      "public words",
    ]);
    expect(submitted(["42"]).redact({ a: 42, b: 420, c: 4.2 })).toEqual({ a: "[redacted]", b: 420, c: 4.2 });
    expect(submitted(["true"]).redact({ a: true, b: false })).toEqual({ a: "[redacted]", b: false });
    expect(submitted(["ä"]).redact([new Uint8Array([0xc3, 0xa4]), new Uint8Array([0xc3, 0xa5])])).toEqual([
      "[redacted]",
      new Uint8Array([0xc3, 0xa5]),
    ]);
    expect(submitted(["a%b"]).redact(["a%b", "a%B", "A%b", "a%c"])).toEqual([
      "[redacted]",
      "[redacted]",
      "[redacted]",
      "a%c",
    ]);
  });

  it("matches a tiny value under every one of eight JSON escape layers", () => {
    const secrets = submitted(['x"y'], credential(CREDENTIAL.repeat(4)));
    for (let layers = 1; layers <= 8; layers++)
      expect(secrets.redact([escaped('x"y', layers), "public words"]), String(layers)).toEqual([
        "[redacted]",
        "public words",
      ]);
  });

  it("withholds a number whole when its text changes, and gives a number a match only crossed into one more check", () => {
    const secrets = credential("31415926");
    for (const mode of ["payload", "envelope"] as const) {
      expect(secrets.redact({ n: 99314159269, m: 31415926 }, mode), mode).toEqual({ n: "[redacted]", m: "[redacted]" });
      expect(secrets.redact(["3141", 5926], mode), mode).toEqual(["[redacted]", 5926]);
      expect(secrets.redact(["x3141", 59269], mode), mode).toEqual(["x[redacted]", 59269]);
      expect(secrets.redact(["3141", 5926314159260], mode), mode).toEqual(["[redacted]", "[redacted]"]);
      expect(secrets.redact([31415, 926, "public words"], mode), mode).toEqual([
        "[redacted]",
        "[redacted]",
        "public words",
      ]);
    }
  });

  it("withholds a changed number without a second check when a whole private value, a deep escape or an unchecked run touched it", () => {
    expect(submitted(["4242", "42"]).redact(["42", 42])).toEqual(["[redacted]", "[redacted]"]);
    const deep = escaped('p"u"b"l"i"c', 9);
    expect(credential("31415926").redact([deep, "3141", 5926, "public words"])).toEqual([
      "[redacted]",
      "[redacted]",
      "[redacted]",
      "public words",
    ]);
    const unchecked = new SentSecrets();
    for (let index = 0; index < 97; index++)
      unchecked.identifier(`${"~".repeat(250)}${String(index).padStart(8, "0")}`);
    for (const units of [8, 11, 14, 17, 23])
      unchecked.identifier(`q${String(units).padStart(3, "0")}${"~".repeat(units - 4)}`);
    unchecked.add("31415926");
    expect(unchecked.redact(".".repeat(38))).toBe(".".repeat(38));
    expect(unchecked.redact(["3141", 5926])).toEqual(["[redacted]", "[redacted]"]);
  });

  it("checks typed binary as byte-valued units and its joined numbers, withholding it whole, also on an error", () => {
    const secrets = credential(CREDENTIAL, "31415926");
    const bytes = new TextEncoder().encode(`zz${CREDENTIAL}zz`);
    expect(secrets.redact({ u: bytes, b: bytes.buffer, v: new DataView(bytes.buffer) })).toEqual({
      u: "[redacted]",
      b: "[redacted]",
      v: "[redacted]",
    });
    expect(secrets.redact([new Uint8Array([9, 31, 41, 59, 26, 9]), new Uint8Array([31, 41, 59, 27])])).toEqual([
      "[redacted]",
      new Uint8Array([31, 41, 59, 27]),
    ]);
    const error = secrets.redact(Object.assign(new Error("public message"), { b: new Uint8Array([31, 41, 59, 26]) }));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error & { b: unknown }).b).toBe("[redacted]");
    expect(submitted(["12"]).redact([new Uint8Array([1, 2]), new Uint8Array([12])])).toEqual([
      new Uint8Array([1, 2]),
      "[redacted]",
    ]);
  });

  it("reads typed bytes as UTF-8 when a form is not ASCII, and through the base64 they carry", () => {
    const unicode = "äq7Vm2Xöw9Rt4Lüp6Z";
    const secrets = credential(unicode);
    expect(secrets.redact({ u: new TextEncoder().encode(`zz${unicode}zz`) })).toEqual({ u: "[redacted]" });
    expect(secrets.redact(`see ${btoa(latin1(`qq${unicode}`))} end`)).toBe("[redacted]");
    expect(credential(CREDENTIAL).redact({ u: new TextEncoder().encode(`zz ${SHIFTED} zz`) })).toEqual({
      u: "[redacted]",
    });
  });

  it("drops a changed number from an error's copy and leaves it out of the text its neighbours are matched in", () => {
    const secrets = submitted(["acted]Zq9w"], credential("31415926"));
    const copy = secrets.redact(
      Object.assign(new Error("public message"), { status: 31415926, detail: "Zq9w-more", count: 404 }),
    ) as Error & { status?: unknown; detail: unknown; count: unknown };
    expect(copy).toBeInstanceOf(Error);
    expect(Object.hasOwn(copy, "status")).toBe(true);
    expect(copy.status).toBeUndefined();
    expect(copy.detail).toBe("Zq9w-more");
    expect(copy.count).toBe(404);
    expect(copy.message).toBe("public message");
    expect(secrets.redact(["[redacted]", "Zq9w-more"])).toEqual(["[red[redacted]", "[redacted]-more"]);
  });

  it("decodes a declared base64 field whole and withholds it as the encoded marker, or empty when the marker would match", () => {
    expect(btoa("[redacted]")).toBe(MARKER);
    const secrets = credential(CREDENTIAL);
    expect(secrets.redact({ uri: "file:///a", blob: SHIFTED })).toEqual({ uri: "file:///a", blob: MARKER });
    expect(secrets.redact({ type: "image", mimeType: "image/png", data: btoa(`${CREDENTIAL}x`) })).toEqual({
      type: "image",
      mimeType: "image/png",
      data: MARKER,
    });
    const wrapped = SHIFTED.match(/.{1,4}/g)!.join("\n");
    expect(secrets.redact({ uri: "file:///a", blob: wrapped })).toEqual({ uri: "file:///a", blob: MARKER });
    expect(secrets.redact({ uri: "file:///a", blob: btoa("public words") })).toEqual({
      uri: "file:///a",
      blob: btoa("public words"),
    });
    const marked = submitted(["W3JlZGFjdGVk"], credential(CREDENTIAL));
    expect(marked.redact({ uri: "file:///a", blob: SHIFTED })).toEqual({ uri: "file:///a", blob: "" });
  });

  it("decodes base64 runs of six units under payload rules with a short value registered, otherwise of eleven", () => {
    const short = submitted(["wxyz", "xyz"]);
    expect(short.redact(["see d3h5%65g now", "see eHl6Q now"])).toEqual(["[redacted]", "see eHl6Q now"]);
    expect(short.redact(["see d3h5%65g now"], "envelope")).toEqual(["see d3h5%65g now"]);
    const secrets = credential(CREDENTIAL);
    const run = btoa(CREDENTIAL.slice(0, 8)).replace(/=+$/, "");
    expect(run).toBe("S3E3Vm0yWHc");
    for (const mode of ["payload", "envelope"] as const)
      expect(secrets.redact("see S3E3%56m0yWHc now", mode), mode).toBe("[redacted]");
    expect(submitted(["xyz"], credential(CREDENTIAL)).redact(["see eHl6Q now", "see S3E3%56m0yWHc now"])).toEqual([
      "see eHl6Q now",
      "[redacted]",
    ]);
  });

  it("finds base64 in the text, its JSON escapes, its percent escapes and its form decoding, and withholds the part whole", () => {
    const secrets = credential(CREDENTIAL);
    const views = [
      `see ${SHIFTED} end`,
      "see cXFLcT\\u0064WbTJYdzlSdDRMcDZa end",
      "see cXFLcT%64WbTJYdzlSdDRMcDZa end",
      `v=1+${SHIFTED}`,
    ];
    for (const mode of ["payload", "envelope"] as const)
      expect(
        views.map((view) => secrets.redact({ note: view }, mode).note),
        mode,
      ).toEqual(views.map(() => "[redacted]"));
    expect(secrets.redact(["public words", `a ${SHIFTED}`, `b ${SHIFTED}`])).toEqual([
      "public words",
      "[redacted]",
      "[redacted]",
    ]);
    expect(secrets.redact(`see ${btoa(CREDENTIAL)} end`)).toBe("see [redacted] end");
    expect(secrets.redact(`see ${btoa(CREDENTIAL)} and ${SHIFTED}`)).toBe("[redacted]");
    expect(secrets.redact([`a ${btoa("public words here")}`, `b ${SHIFTED}`])).toEqual([
      `a ${btoa("public words here")}`,
      "[redacted]",
    ]);
  });

  it("withholds every part with an escape once a decoded view is escaped deeper than eight layers", () => {
    const secrets = credential(CREDENTIAL);
    const eight = btoa(escaped('p"u"b"l"i"c', 8));
    const nine = btoa(escaped('p"u"b"l"i"c', 9));
    expect(secrets.redact([eight, "public words"])).toEqual([eight, "public words"]);
    expect(secrets.redact([nine, btoa("public words")])).toEqual(["[redacted]", btoa("public words")]);
    expect(secrets.redact([nine, eight])).toEqual(["[redacted]", "[redacted]"]);
  });

  it("withholds a part whose base64, or the base64 inside it, the work budget cannot decode", () => {
    const run = btoa("public words here!");
    const fits = submitted(["qq"]).redact([`[${".".repeat(67_108_860)}`, run]);
    expect(sizes(fits)).toEqual([67_108_861, run]);
    expect(sizes(submitted(["qq"]).redact([`[${".".repeat(67_108_861)}`, run]))).toEqual([67_108_862, "[redacted]"]);
    const outer = btoa(btoa("public words here"));
    expect(sizes(submitted(["qq"]).redact([`[${".".repeat(67_108_856)}`, outer]))).toEqual([67_108_857, outer]);
    expect(sizes(submitted(["qq"]).redact([`[${".".repeat(67_108_857)}`, outer]))).toEqual([67_108_858, "[redacted]"]);
  }, 120_000);

  it("withholds a part whose text views the work budget cannot pay for", () => {
    const secrets = privateBudget();
    const fits = `+${".".repeat(31_580_640)}`;
    expect(secrets.redact(fits)).toBe(fits);
    expect(privateBudget().redact(`+${".".repeat(31_580_641)}`)).toBe("[redacted]");
  }, 120_000);

  it("withholds a part whose base64 the work budget cannot decode and match", () => {
    const fits = "A".repeat(18_512_790);
    expect(privateBudget().redact(fits)).toBe(fits);
    expect(privateBudget().redact("A".repeat(18_512_791))).toBe("[redacted]");
  }, 120_000);

  it("checks replacements as returned, and withholds a part whole that a placeholder seam then matches", () => {
    const secrets = submitted(["acted]Zq9w"], credential(CREDENTIAL));
    expect(secrets.redact([CREDENTIAL, "Zq9w-more"])).toEqual(["[redacted]", "[redacted]"]);
    expect(secrets.redact([`<${CREDENTIAL}`, "Zq9w-more", "public words"])).toEqual([
      "[redacted]",
      "[redacted]",
      "public words",
    ]);
    expect(credential(CREDENTIAL).redact([CREDENTIAL, "Zq9w-more"])).toEqual(["[redacted]", "Zq9w-more"]);
  });

  it("keeps a declared field that already holds the placeholder when a later round matches across it", () => {
    const secrets = submitted(["acted][red"], credential(CREDENTIAL));
    expect(secrets.redact({ uri: "file:///a", blob: "[redacted]", note: CREDENTIAL })).toEqual({
      uri: "file:///a",
      blob: "[redacted]",
      note: "[redacted]",
    });
  });

  it("withholds short parts whose replacements lengthen a run past what the set cannot check", () => {
    const unchecked = new SentSecrets();
    for (let index = 0; index < 97; index++)
      unchecked.identifier(`${"~".repeat(250)}${String(index).padStart(8, "0")}`);
    for (const units of [8, 11, 14, 17, 23])
      unchecked.identifier(`q${String(units).padStart(3, "0")}${"~".repeat(units - 4)}`);
    unchecked.add("31415926");
    const kept = ["public words", "more public text", "a few more"];
    expect(unchecked.redact(kept)).toEqual(kept);
    expect(unchecked.redact(["3141", 5926, "public words", "more public text"])).toEqual([
      "[redacted]",
      "[redacted]",
      "[redacted]",
      "[redacted]",
    ]);
  });

  it("withholds every part a round reads once the work budget cannot pay for the round", () => {
    const secrets = submitted(["g".repeat(524_289)]);
    expect(sizes(secrets.redact(["ab", `[${".".repeat(67_108_861)}`]))).toEqual(["ab", "[redacted]"]);
    expect(submitted(["g".repeat(524_289)]).redact(["ab", `[${".".repeat(67_108_862)}`])).toEqual([
      "[redacted]",
      "[redacted]",
    ]);
    const declared = (units: number) =>
      submitted(["g".repeat(524_289)]).redact({
        a: "ab",
        b: { uri: "u", blob: "QUJD" },
        c: `[${".".repeat(units - 1)}`,
      });
    expect(declared(67_108_859)).toEqual({ a: "ab", b: { uri: "u", blob: "QUJD" }, c: "[redacted]" });
    expect(declared(67_108_860)).toEqual({ a: "[redacted]", b: { uri: "[redacted]", blob: "" }, c: "[redacted]" });
  }, 120_000);

  it("withholds a number a retry kept when another part of the retry could not be checked", () => {
    const secrets = submitted(["qq"], credential("31415926"));
    const result = secrets.redact(["3141", 5926, ".".repeat(33_529_414), `31415926${".".repeat(20_000)}`]);
    expect(sizes(result)).toEqual(["[redacted]", "[redacted]", 33_529_414, "[redacted]"]);
  }, 120_000);

  it("matches leaves too large to check joined one by one, withholding one that does not fit without spending a smaller one's work", () => {
    const huge = ".".repeat(33_554_433);
    expect(sizes(privateBudget().redact([huge, `<${CREDENTIAL}>`, "public words"]))).toEqual([
      "[redacted]",
      "<[redacted]>",
      "public words",
    ]);
    expect(
      sizes(
        privateBudget().redact([
          `xx${CREDENTIAL.slice(0, 5)}`,
          CREDENTIAL.slice(5, 11),
          `${CREDENTIAL.slice(11)}yy`,
          "public words",
          huge,
        ]),
      ),
    ).toEqual(["xx[redacted]", "[redacted]", "[redacted]yy", "public words", "[redacted]"]);
    const numbers = submitted(["qq"], credential("31415926"));
    expect(sizes(numbers.redact([huge, "3141", 5926]))).toEqual(["[redacted]", "[redacted]", 5926]);
  }, 120_000);

  it("withholds kept leaves whose seam the work budget cannot check", () => {
    const half = ".".repeat(16_777_000);
    expect(sizes(privateBudget().redact([half, half, ".".repeat(500)]))).toEqual([
      "[redacted]",
      "[redacted]",
      "[redacted]",
    ]);
  }, 120_000);

  it("withholds a leaf escaped deeper than eight layers when leaves are checked one by one", () => {
    const huge = ".".repeat(33_554_433);
    expect(sizes(privateBudget().redact([escaped('p"u"b"l"i"c', 9), huge]))).toEqual(["[redacted]", "[redacted]"]);
    expect(sizes(privateBudget().redact(["public words", huge]))).toEqual(["public words", "[redacted]"]);
  }, 120_000);

  it("checks a leaf's seam with a placeholder the walk put beside it, withholding the leaf when that check cannot be paid", () => {
    const lane = (units: number) =>
      Object.values(privateBudget().redact({ [".".repeat(units)]: ["public words", () => "public"] }))[0];
    expect(lane(33_554_400)).toEqual(["public words", "[redacted]"]);
    expect(lane(33_554_417)).toEqual(["[redacted]", "[redacted]"]);
  }, 120_000);

  it("rechecks only the parts a round changed and their seams, keeping a neighbour that would not fit again", () => {
    const large = ".".repeat(20_000_000);
    expect(sizes(privateBudget().redact([`<${CREDENTIAL}>`, large, ".".repeat(33_554_433)]))).toEqual([
      "<[redacted]>",
      20_000_000,
      "[redacted]",
    ]);
  }, 120_000);

  it("matches whole a form that leaves fewer than eight units past its framing", () => {
    for (const header of ["Bearer abcdefg", "token abcdefg", "Basic abcdefg"]) {
      const secrets = new SentSecrets();
      secrets.header(header);
      expect(secrets.text(`<${header}>`), header).toBe("<[redacted]>");
      expect(secrets.text("<abcdefg>"), header).toBe("<abcdefg>");
    }
  });

  it("checks the lane again after every round that withholds a part, until a round changes nothing", () => {
    const secrets = submitted(["acted]Zq9w"], credential(CREDENTIAL));
    expect(secrets.redact([CREDENTIAL, "Zq9w-more", "Zq9w-tail", "public words"])).toEqual([
      "[redacted]",
      "[redacted]",
      "[redacted]",
      "public words",
    ]);
  });

  it("leaves a changed number of an error out of its neighbours' text when no retry checks the number again", () => {
    const secrets = submitted(["42", "acted]Zq9w"]);
    const copy = secrets.redact(
      Object.assign(new Error("public message"), { status: 42, detail: "Zq9w-more" }),
    ) as Error & { status?: unknown; detail: unknown };
    expect(copy).toBeInstanceOf(Error);
    expect(Object.hasOwn(copy, "status")).toBe(true);
    expect(copy.status).toBeUndefined();
    expect(copy.detail).toBe("Zq9w-more");
    expect(secrets.redact(["[redacted]", "Zq9w-more"])).toEqual(["[red[redacted]", "[redacted]-more"]);
  });

  it("withholds a leaf escaped deeper than eight layers away from both its seams when leaves are checked one by one", () => {
    const huge = ".".repeat(33_554_433);
    const padded = (layers: number) => `${"a".repeat(600)}${escaped('p"u"b"l"i"c', layers)}${"b".repeat(600)}`;
    expect(sizes(privateBudget().redact([huge, padded(9)]))).toEqual(["[redacted]", "[redacted]"]);
    expect(sizes(privateBudget().redact([huge, padded(8)]))).toEqual(["[redacted]", padded(8).length]);
  }, 120_000);
});

describe("the sent-secret set and what registers in it", () => {
  const CRED = "Kx7mQ2vR9pL4wZ8n";
  const MARKER = btoa("[redacted]");
  const writeOnly = (args: Record<string, unknown>) => ({
    type: "object" as const,
    properties: Object.fromEntries(Object.keys(args).map((key) => [key, { writeOnly: true }])),
  });
  const submit = (secrets: SentSecrets, args: Record<string, unknown>) => {
    secrets.arguments(args, writeOnly(args));
    return secrets;
  };
  const credential = (value = CRED) => {
    const secrets = new SentSecrets();
    secrets.add(value);
    return secrets;
  };
  const latin1 = (bytes: Uint8Array) => Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  const utf8Base64 = (text: string) => btoa(latin1(new TextEncoder().encode(text)));

  describe("memory only, on Web APIs", () => {
    const VAULTED = "vault-Hq4Tz8Wm2Rx6";
    const PIN = "pin-Jd3Fs9Lp5Vb1";
    const views = (value: string) => [value, encodeURIComponent(value), btoa(value), utf8Base64(`a${value}`).slice(4)];
    const ownEntries = (item: object): unknown[] =>
      Reflect.ownKeys(item).map((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
        if ("value" in descriptor) return descriptor.value;
        try {
          return descriptor.get?.call(item);
        } catch {
          return undefined;
        }
      });
    const reachable = (roots: unknown[]) => {
      const seen = new Set<unknown>();
      const pending = [...roots];
      while (pending.length) {
        const item = pending.pop();
        if (item === null || (typeof item !== "object" && typeof item !== "function") || seen.has(item)) continue;
        seen.add(item);
        if (item instanceof Map) for (const entry of item) pending.push(...entry);
        if (item instanceof Set) pending.push(...item);
        pending.push(...ownEntries(item));
      }
      return seen;
    };
    const texts = (roots: unknown[]) => {
      const found: string[] = roots.filter((root): root is string => typeof root === "string");
      for (const item of reachable(roots))
        for (const value of ownEntries(item as object)) if (typeof value === "string") found.push(value);
      return found;
    };

    const SCHEMA = { type: "object" as const, properties: { pin: { type: "string" as const, writeOnly: true } } };
    const refusal = () =>
      new ConnectorCallError("invalid_args", `Refused ${VAULTED} beside ${PIN}`, {
        cause: new Error(`upstream ${VAULTED}`),
      });
    const connectors = (contexts: ConnectorContext[]): Connector[] => [
      {
        id: "vaulted",
        kind: "api",
        credential: { label: "Key" },
        listTools: async () => [
          { name: "read", description: "Read", annotations: { readOnlyHint: true }, inputSchema: SCHEMA },
        ],
        callTool: async (_name, _args, ctx) => {
          contexts.push(ctx);
          await ctx.credential!.get();
          throw refusal();
        },
      },
      api("vaulted", {
        credential: { label: "Key" },
        tools: [
          {
            name: "read",
            description: "Read",
            annotations: { readOnlyHint: true },
            inputSchema: SCHEMA,
            handler: async (_args, ctx) => {
              contexts.push(ctx);
              await ctx.credential!.get();
              throw refusal();
            },
          },
        ],
      }),
    ];

    it.each([["a connector"], ["an api() connector"]])(
      "keeps the set off %s's context, its failure, every log level, its activity and its storage",
      async (name) => {
        const storage = memoryStorage();
        const vault = new CredentialVault(storage, TEST_VAULT_KEY);
        await vault.set("vaulted", VAULTED, "test-user");
        const writes: string[] = [];
        const set = storage.set.bind(storage);
        vi.spyOn(storage, "set").mockImplementation(async (key, value, options) => {
          writes.push(key, value);
          return set(key, value, options);
        });
        const logs = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const contexts: ConnectorContext[] = [];
        const connector = connectors(contexts)[name === "a connector" ? 0 : 1]!;
        const registry = makeRegistry([connector], { storage, credentialVault: vault, logger: logs });
        const activity = activitySink();
        const invocation = new InvocationService(registry, new CatalogService(registry, BASE), activity.activity);
        const outcome = await invocation.invoke("vaulted.read", { pin: PIN }, { source: "call_tool" });
        const providers = await buildSandboxProviders(registry, BASE, logs);
        const host = providers.find((provider) => provider.name === "connecta")!;
        const failure = await host.fns.call!("vaulted.read", { pin: PIN }).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(outcome).toMatchObject({ ok: false });
        expect(failure).toBeInstanceOf(Error);
        expect(contexts).toHaveLength(2);
        for (const context of contexts) expect(sentSecretsFor(context).text(`<${VAULTED}>`)).toBe("<[redacted]>");

        const logged = Object.values(logs).flatMap((log) => log.mock.calls.flat());
        const records = [outcome, failure, logged, activity.events, ...contexts.map(ownEntries)];
        const sets = [...reachable(records)].filter((item) => item instanceof SentSecrets);
        expect(sets).toEqual([]);
        const errors = [...reachable([outcome, failure, logged])].filter((item) => item instanceof Error) as Error[];
        expect(errors.length).toBeGreaterThan(0);
        const read = [
          ...texts(records),
          ...writes,
          ...errors.flatMap((error) => [error.message, error.stack ?? "", String(error.cause ?? "")]),
        ].join("\n");
        for (const secret of [VAULTED, PIN])
          for (const view of views(secret)) expect(read.includes(view), `${secret} as ${view}`).toBe(false);
      },
    );

    it("keeps the set off the failure an api() connector rejects with", async () => {
      const contexts: ConnectorContext[] = [];
      const connector = connectors(contexts)[1]!;
      const ctx: ConnectorContext = {
        ...connectorContext(),
        requestScope: {},
        credential: { get: async () => VAULTED, getAll: async () => ({ value: VAULTED }) },
      };
      const failure = await connector.callTool("read", { pin: PIN }, ctx).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ConnectorCallError);
      expect([...reachable([failure])].filter((item) => item instanceof SentSecrets)).toEqual([]);
      const read = [...texts([failure]), (failure as Error).message, (failure as Error).stack ?? ""].join("\n");
      for (const view of views(VAULTED)) expect(read.includes(view), view).toBe(false);
    });

    it("reaches no Node-only global from its source", async () => {
      const ts = (await import("typescript")).default;
      const fileURLToPath = (url: URL) => decodeURIComponent(url.pathname);
      const file = fileURLToPath(new URL("../src/sent-secrets.ts", import.meta.url));
      const config = ts.readConfigFile(fileURLToPath(new URL("../tsconfig.json", import.meta.url)), ts.sys.readFile);
      const options = ts.parseJsonConfigFileContent(
        config.config,
        ts.sys,
        fileURLToPath(new URL("..", import.meta.url)),
      ).options;
      const program = ts.createProgram([file], { ...options, noEmit: true });
      const checker = program.getTypeChecker();
      const source = program.getSourceFile(file)!;
      const nodeOnly = new Set<string>();
      const nodeTypes = /[\\/]@types[\\/]node[\\/]/;
      const visit = (node: import("typescript").Node) => {
        if (ts.isIdentifier(node)) {
          let symbol = checker.getSymbolAtLocation(node);
          if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
          const declarations = symbol?.declarations ?? [];
          if (
            declarations.length &&
            declarations.every((declaration) => nodeTypes.test(declaration.getSourceFile().fileName))
          )
            nodeOnly.add(node.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      expect(source.text.length).toBeGreaterThan(100_000);
      expect([...nodeOnly]).toEqual([]);
    }, 60_000);
  });

  describe("the work budget", () => {
    it("refuses work that does not fit what remains without spending any of it, so a smaller field is still checked", () => {
      const secrets = submit(credential(), { v: "qq" });
      const refused = ".".repeat(33_554_433);
      const checked = secrets.redact([refused, `id ${CRED} end`, "public words"]);
      expect([checked[0], checked[1], checked[2]]).toEqual(["[redacted]", "id [redacted] end", "public words"]);
      const fits = ".".repeat(33_553_899);
      const after = secrets.redact([refused, fits]);
      expect([after[0], after[1] === fits]).toEqual(["[redacted]", true]);
      const before = secrets.redact([fits, refused]);
      expect([before[0] === fits, before[1]]).toEqual([true, "[redacted]"]);
      expect(secrets.redact([refused, `${fits}.`])).toEqual(["[redacted]", "[redacted]"]);
    }, 120_000);
  });

  describe("declared base64 fields", () => {
    const CONTENT = utf8Base64(`ab${CRED} and more bytes`);
    it.each([
      ["a resource blob beside a string uri", { uri: "file:///report", blob: CONTENT }, "blob"],
      ["image data", { type: "image", data: CONTENT, mimeType: "image/png" }, "data"],
      ["audio data", { type: "audio", data: CONTENT, mimeType: "audio/wav" }, "data"],
      ["content marked format base64", { format: "base64", content: CONTENT }, "content"],
      [
        "a REST body's base64 beside a string contentType",
        { contentType: "application/pdf", base64: CONTENT },
        "base64",
      ],
    ] as const)("withholds %s as the encoded marker", (_name, value, field) => {
      for (const mode of ["payload", "envelope"] as const)
        expect(credential().redact(value, mode), mode).toEqual({ ...value, [field]: MARKER });
    });

    it.each([
      ["a blob with no uri", { blob: CONTENT }, "blob"],
      ["a blob beside a numeric uri", { uri: 7, blob: CONTENT }, "blob"],
      ["text data", { type: "text", data: CONTENT }, "data"],
      ["resource data", { type: "resource", data: CONTENT }, "data"],
      ["content in another format", { format: "json", content: CONTENT }, "content"],
      ["content marked BASE64", { format: "BASE64", content: CONTENT }, "content"],
      ["base64 with no contentType", { base64: CONTENT }, "base64"],
      ["base64 beside a null contentType", { contentType: null, base64: CONTENT }, "base64"],
    ] as const)("checks %s as text", (_name, value, field) => {
      const redacted = credential().redact(value) as Record<string, string>;
      expect(redacted[field]).not.toBe(MARKER);
      expect(redacted[field]).toContain("[redacted]");
      expect(redacted[field]).not.toBe(CONTENT);
    });

    it("decides from the fields it read once, never reading the original again", () => {
      let typeReads = 0;
      const accessor = {
        get type() {
          typeReads++;
          return "image";
        },
        data: CONTENT,
      };
      const copy = credential().redact(accessor) as Record<string, unknown>;
      expect(typeReads).toBe(0);
      expect(Object.keys(copy)).toEqual(["data"]);
      expect(copy.data).not.toBe(MARKER);
      expect(copy.data).toContain("[redacted]");

      const reads: string[] = [];
      const target = { type: "image", data: CONTENT };
      const proxy = new Proxy(target, {
        get(item, key, receiver) {
          reads.push(`get ${String(key)}`);
          return key === "type" ? "text" : Reflect.get(item, key, receiver);
        },
        getOwnPropertyDescriptor(item, key) {
          reads.push(`own ${String(key)}`);
          return Reflect.getOwnPropertyDescriptor(item, key);
        },
      });
      expect(credential().redact(proxy)).toEqual({ type: "image", data: MARKER });
      expect(reads.filter((read) => read.startsWith("get "))).toEqual([]);
      expect(reads).toContain("own type");
    });
  });

  describe("its revision, memo and marks", () => {
    const UNRELATED = "Pw5Nc8Gt3Yh7Bd2Q";
    const frozenNote = () => Object.freeze({ note: `hello ${CRED}` });
    const longText = `${"w ".repeat(2_100)}${CRED}`;

    it("walks a value it returned unchanged again once the set registers a form that matches it", () => {
      const secrets = credential(UNRELATED);
      const frozen = frozenNote();
      const plain = frozenNote();
      expect(secrets.redactFrozen(frozen)).toBe(frozen);
      expect(secrets.redact(plain)).toBe(plain);
      expect(secrets.redact(longText, "envelope")).toBe(longText);
      secrets.add(CRED);
      expect(secrets.redactFrozen(frozen)).toEqual({ note: "hello [redacted]" });
      expect(secrets.redact(plain)).toEqual({ note: "hello [redacted]" });
      expect(secrets.redact(longText, "envelope").slice(-14)).toBe("w w [redacted]");
    });

    it("walks it again once submitted arguments, an included set or a set it receives from registers more", () => {
      const submitted = credential(UNRELATED);
      const value = frozenNote();
      expect(submitted.redactFrozen(value)).toBe(value);
      submit(submitted, { pin: CRED });
      expect(submitted.redactFrozen(value)).toEqual({ note: "hello [redacted]" });

      const recipient = credential(UNRELATED);
      const source = credential(UNRELATED);
      recipient.include(source);
      const later = frozenNote();
      expect(recipient.redactFrozen(later)).toBe(later);
      source.add(CRED);
      expect(recipient.redactFrozen(later)).toEqual({ note: "hello [redacted]" });

      const including = credential(UNRELATED);
      const third = frozenNote();
      expect(including.redactFrozen(third)).toBe(third);
      including.include(credential());
      expect(including.redactFrozen(third)).toEqual({ note: "hello [redacted]" });
    });

    it("withholds a value it returned unchanged once the set, or one it receives from, cannot register a value", () => {
      const secrets = credential(UNRELATED);
      const text = "plain words";
      const value = Object.freeze({ note: text });
      expect(secrets.redactFrozen(value)).toBe(value);
      expect(secrets.redact(longText)).toBe(longText);
      submit(secrets, { v: "g".repeat(524_289) });
      expect(secrets.redactFrozen(value)).toEqual({ note: "[redacted]" });
      expect(secrets.redact(longText)).toBe("[redacted]");

      const recipient = credential(UNRELATED);
      const source = credential(UNRELATED);
      recipient.include(source);
      const marked = Object.freeze({ note: text });
      expect(recipient.redactFrozen(marked)).toBe(marked);
      submit(source, { v: "g".repeat(524_289) });
      expect(recipient.redactFrozen(marked)).toEqual({ note: "[redacted]" });
    });

    it("decodes remembered encoded content again once the set registers a form it carries", () => {
      const bytes = new TextEncoder().encode(`ab${CRED}${" pad".repeat(1_100)}`);
      const encoded = btoa(latin1(bytes));
      expect(encoded.length).toBeGreaterThanOrEqual(4_096);
      const secrets = credential(UNRELATED);
      expect(secrets.encode(bytes)).toBe(encoded);
      secrets.add(CRED);
      expect(secrets.encode(bytes)).toBe(MARKER);

      const blob = { uri: "file:///report", blob: encoded };
      const walked = credential(UNRELATED);
      expect(walked.redact(blob)).toEqual(blob);
      expect(walked.redact(blob)).toEqual(blob);
      walked.add(CRED);
      expect(walked.redact(blob)).toEqual({ uri: "file:///report", blob: MARKER });
    });

    it("keeps its marks and memo to itself", () => {
      const bytes = new TextEncoder().encode(`ab${CRED}${" pad".repeat(1_100)}`);
      const encoded = btoa(latin1(bytes));
      const clean = credential(UNRELATED);
      const matching = credential();
      expect(clean.revision).toBe(matching.revision);
      const value = frozenNote();
      expect(clean.redactFrozen(value)).toBe(value);
      expect(clean.redact(longText)).toBe(longText);
      expect(clean.encode(bytes)).toBe(encoded);
      expect(clean.redact({ uri: "file:///report", blob: encoded }).blob).toBe(encoded);
      expect(matching.redactFrozen(value)).toEqual({ note: "hello [redacted]" });
      expect(matching.redact(longText).slice(-14)).toBe("w w [redacted]");
      expect(matching.encode(bytes)).toBe(MARKER);
      expect(matching.redact({ uri: "file:///report", blob: encoded }).blob).toBe(MARKER);
    });

    it("keeps the shortest length it could not register, in either order", () => {
      const nodes = { many: Array.from({ length: 4_096 }, () => "qq") };
      const large = { large: "g".repeat(524_289) };
      for (const order of [
        [nodes, large],
        [large, nodes],
      ]) {
        const secrets = new SentSecrets();
        for (const args of order) submit(secrets, args);
        expect(["a", "ab", "1234567"].map((leaf) => secrets.redact(leaf))).toEqual([
          "[redacted]",
          "[redacted]",
          "[redacted]",
        ]);
        expect(secrets.contains("a")).toBe(true);
      }
      const largeOnly = submit(new SentSecrets(), large);
      expect(["a", "1234567", "12345678"].map((leaf) => largeOnly.redact(leaf))).toEqual([
        "a",
        "1234567",
        "[redacted]",
      ]);
    });

    it("keeps each form at the strongest kind it was registered as", () => {
      const first = credential();
      submit(first, { pin: CRED });
      const second = submit(new SentSecrets(), { pin: CRED });
      second.add(CRED);
      for (const secrets of [first, second]) {
        expect(secrets.redactCredentials({ note: `x${CRED}x` })).toEqual({ note: "x[redacted]x" });
        expect(secrets.filterCredentials({ note: `x${CRED}x` }).changed).toBe(true);
      }
      const privateOnly = submit(new SentSecrets(), { pin: CRED });
      expect(privateOnly.redactCredentials({ note: `x${CRED}x` })).toEqual({ note: `x${CRED}x` });
    });

    it("keeps each form at its strongest kind and its shortest framing, in either order", () => {
      const framedRun = `<Bearer ${CRED.slice(0, 1)}>`;
      const headerFirst = new SentSecrets();
      headerFirst.header(`Bearer ${CRED}`);
      expect(headerFirst.redact(framedRun)).toBe(framedRun);
      submit(headerFirst, { pin: `Bearer ${CRED}` });
      const submittedFirst = submit(new SentSecrets(), { pin: `Bearer ${CRED}` });
      submittedFirst.header(`Bearer ${CRED}`);
      for (const secrets of [headerFirst, submittedFirst]) {
        expect(secrets.redact(framedRun)).toBe("<[redacted]>");
        expect(secrets.filterCredentials({ note: framedRun }).changed).toBe(true);
        submit(secrets, { other: "other-value-Ns5Ve8" });
        expect(secrets.redactCredentials({ note: framedRun })).toEqual({ note: "<[redacted]>" });
        expect(secrets.redactCredentials({ note: "other-value-Ns5Ve8" })).toEqual({ note: "other-value-Ns5Ve8" });
      }
    });

    it("matches a tiny value's widest form whole, as it stands and fully JSON-escaped", () => {
      const secrets = submit(new SentSecrets(), { v: "xyz" });
      const widest = btoa("xyz");
      expect(widest).toBe("eHl6");
      const escaped = [...widest].map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
      expect(escaped).toHaveLength(24);
      expect(secrets.redact([widest, escaped, `${widest}!`])).toEqual(["[redacted]", "[redacted]", `${widest}!`]);
    });

    it("withholds a whole leaf or key equal to a short value", () => {
      const secrets = submit(new SentSecrets(), { v: "wxyz" });
      expect(secrets.redact({ wxyz: "wxyz", note: "public" })).toEqual({ "[redacted]": "[redacted]", note: "public" });
    });

    it("decodes base64 bytes as UTF-8 text when a form is not ASCII", () => {
      for (const value of ["kéy-sécrét-välüé", "kēy-sēcrēt-vālūē"]) {
        const secrets = credential(value);
        const encoded = utf8Base64(`ab${value} tail`);
        expect(secrets.redact({ note: `<${encoded}>` }), value).toEqual({ note: "[redacted]" });
        const plain = utf8Base64("ab ñandú-públicó-ötrö tail");
        expect(secrets.redact({ note: `<${plain}>` }), value).toEqual({ note: `<${plain}>` });
      }
    });

    it("raises its revision for a form, for a value it cannot register, and for either in a set it receives from", () => {
      let deep: unknown = "gg";
      for (let depth = 0; depth < 33; depth++) deep = [deep];
      const secrets = submit(credential(UNRELATED), { v: "gg", deep: "gg" });
      const revisions = [secrets.revision];
      secrets.add(CRED);
      revisions.push(secrets.revision);
      submit(secrets, { v: "g".repeat(524_289) });
      revisions.push(secrets.revision);
      submit(secrets, { deep });
      revisions.push(secrets.revision);
      expect(revisions.slice(1).map((revision, index) => revision > revisions[index]!)).toEqual([true, true, true]);

      const recipient = credential(UNRELATED);
      const source = submit(new SentSecrets(), { v: "gg", deep: "gg" });
      recipient.include(source);
      const received = [recipient.revision];
      source.add(CRED);
      received.push(recipient.revision);
      submit(source, { v: "g".repeat(524_289) });
      received.push(recipient.revision);
      recipient.include(submit(new SentSecrets(), { deep }));
      received.push(recipient.revision);
      expect(received.slice(1).map((revision, index) => revision > received[index]!)).toEqual([true, true, true]);
    });

    it("checks again under payload rules encoded content it found clean only under the boundary's rules", () => {
      const secrets = submit(credential(UNRELATED), { v: "wxyz" });
      const encoded = utf8Base64(`ab wxyz ${"pad ".repeat(1_100)}`);
      expect(encoded.length).toBeGreaterThanOrEqual(4_096);
      expect(encoded).not.toContain("wxyz");
      const blob = { uri: "file:///report", blob: encoded };
      expect(secrets.redact(blob, "envelope")).toEqual(blob);
      expect(secrets.redact(blob)).toEqual({ uri: "file:///report", blob: MARKER });
    });

    it("joins a binary field an envelope walk passed to its neighbor in a later payload walk", () => {
      for (let cut = 1; cut < CRED.length; cut++) {
        const image = { uri: "file:///report", blob: `${"QUJD".repeat(1_100)}${CRED.slice(0, cut)}` };
        const split = () => [{ ...image }, { note: CRED.slice(cut) }];
        const secrets = credential(CRED);
        expect(secrets.redact(image, "envelope"), String(cut)).toEqual(
          cut < 8 ? image : { ...image, blob: expect.any(String) },
        );
        expect(secrets.redact(split()), String(cut)).toEqual(credential(CRED).redact(split()));
      }
    });
  });

  describe("INV-5: a catalog scan another request already found clean", () => {
    type Walker = { project(...args: unknown[]): unknown };
    const OTHER = "Pw5Nc8Gt3Yh7Bd2Q";
    const KEYS = [CRED, OTHER, "sk_live_Lm4Rt7Wq2Zx9Kc5V", 'p%ss/w+rd="\\u00e9\u00e9-77', "client:Ty6Hb3Nm8Pq1Sd4F"];
    const MODES = ["payload", "envelope"] as const;
    const frozen = <T>(value: T): T => {
      if (value !== null && typeof value === "object") Object.values(Object.freeze(value)).forEach(frozen);
      return value;
    };
    const shared = <T extends object>(value: T): T => {
      reuseCleanScans(frozen(value));
      return value;
    };
    const holding = async (...values: string[]) => {
      const secrets = new SentSecrets();
      for (const value of values) secrets.add(value);
      await secrets.identify();
      return { secrets, walk: vi.spyOn(secrets as unknown as Walker, "project") };
    };
    const tools = (description = "Lists notes.") => [
      { name: "list_notes", description, inputSchema: { type: "object", properties: { id: { type: "string" } } } },
    ];

    it("is reused only for the same object, mode and complete credential set", async () => {
      const listed = shared(tools(`Lists notes for ${OTHER}.`));
      const first = await holding(CRED);
      for (const mode of MODES) expect(first.secrets.redact(listed, mode)).toBe(listed);
      expect(first.walk).toHaveBeenCalledTimes(1);

      const again = await holding(CRED);
      for (const mode of MODES) expect(again.secrets.redact(listed, mode)).toBe(listed);
      expect(again.secrets.redactCredentials(listed, "freeze")).toBe(listed);
      expect(again.walk).not.toHaveBeenCalled();
      expect(again.secrets.redact(listed, "values")).toBe(listed);
      expect(again.secrets.redactCredentials(listed, "store")).toBe(listed);
      expect(again.secrets.redact(shared(tools()))).toEqual(tools());
      expect(again.walk).toHaveBeenCalledTimes(3);

      const wider = await holding(CRED, OTHER);
      expect(JSON.stringify(wider.secrets.redact(listed))).not.toContain(OTHER);
      const changed = await holding(OTHER);
      expect(JSON.stringify(changed.secrets.redact(listed))).not.toContain(OTHER);
      expect(changed.walk).toHaveBeenCalledTimes(1);

      const identifier = new SentSecrets();
      identifier.identifier(CRED);
      await identifier.identify();
      const walk = vi.spyOn(identifier as unknown as Walker, "project");
      identifier.redact(listed);
      expect(walk).toHaveBeenCalledTimes(1);
    });

    it("is never reused after the set changes, or beside state that changes what a walk reads", async () => {
      const listed = shared(tools(`Lists notes for ${OTHER}.`));
      (await holding(CRED)).secrets.redact(listed);

      const late = await holding(CRED);
      late.secrets.add(OTHER);
      expect(JSON.stringify(late.secrets.redact(listed))).not.toContain(OTHER);

      const racing = new SentSecrets();
      racing.add(CRED);
      const identified = racing.identify();
      racing.add(OTHER);
      await identified;
      expect(JSON.stringify(racing.redact(listed))).not.toContain(OTHER);

      const submitted = await holding(CRED);
      submit(submitted.secrets, { pin: "Lists" });
      expect(JSON.stringify(submitted.secrets.redact(listed))).not.toContain("Lists");

      const changing: ((secrets: SentSecrets) => void)[] = [
        (secrets) => secrets.mintedState("minted-relay-state-0001"),
        (secrets) => secrets.mintedKey("minted-relay-key-0001"),
        (secrets) => secrets.encode(new TextEncoder().encode("ordinary binary content"), { claims: true }),
      ];
      for (const change of changing) {
        const { secrets, walk } = await holding(CRED);
        change(secrets);
        walk.mockClear();
        expect(secrets.redact(listed)).toBe(listed);
        expect(walk).toHaveBeenCalledTimes(1);
      }
      const { secrets, walk } = await holding(CRED);
      Object.defineProperty(Object.prototype, "toJSON", { configurable: true, value: () => "replaced" });
      try {
        secrets.redact(listed);
      } finally {
        delete (Object.prototype as { toJSON?: unknown }).toJSON;
      }
      expect(walk).toHaveBeenCalledTimes(1);
    });

    it("covers the links and keys Connecta minted, and only the same ones", async () => {
      const LINK = "https://connecta.test/credentials";
      const minting = async (register: (secrets: SentSecrets) => void) => {
        const secrets = new SentSecrets();
        secrets.add(CRED);
        register(secrets);
        await secrets.identify();
        return { secrets, walk: vi.spyOn(secrets as unknown as Walker, "project") };
      };
      const links: [walks: number, register: (secrets: SentSecrets) => void][] = [
        [1, (secrets) => secrets.mintedState(LINK)],
        [0, (secrets) => secrets.mintedState(LINK)],
        [1, () => {}],
        [1, (secrets) => secrets.mintedState(`${LINK}/other`)],
        [1, (secrets) => (secrets.mintedState(LINK), secrets.mintedKey("id"))],
        [0, (secrets) => (secrets.mintedKey("id"), secrets.mintedState(LINK))],
      ];
      const listed = shared(tools());
      for (const [walks, register] of links) {
        const { secrets, walk } = await minting(register);
        expect(secrets.redact(listed)).toBe(listed);
        expect(walk).toHaveBeenCalledTimes(walks);
      }

      for (let cut = 1; cut < CRED.length; cut++) {
        const catalog = () => [
          { name: "read_note", description: `Reads ${CRED.slice(0, cut)}`, title: LINK, note: CRED.slice(cut) },
        ];
        const split = shared(catalog());
        for (const register of [() => {}, (secrets: SentSecrets) => void secrets.mintedState(LINK)])
          for (const mode of MODES) {
            const reference = new SentSecrets();
            reference.add(CRED);
            register(reference);
            const { secrets } = await minting(register);
            expect(secrets.redact(split, mode)).toEqual(reference.redact(catalog(), mode));
          }
      }
    });

    it("checks a list it found clean only at its ends when it meets it among other fields, and answers as a full walk", async () => {
      let seed = 17_480;
      const pick = (count: number) => {
        seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
        return Math.floor(((seed >>> 4) / 2 ** 28) * count);
      };
      const from = <T>(items: readonly T[]): T => items[pick(items.length)]!;
      const text = (size: number) =>
        Array.from({ length: size }, () => from([..."ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"])).join(
          "",
        );
      const escaped = (value: string) =>
        [...value].map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
      const disguises: ((key: string) => string)[] = [
        (key) => key,
        (key) => `Bearer ${key}`,
        (key) => encodeURIComponent(key),
        (key) => utf8Base64(key),
        (key) => utf8Base64(utf8Base64(`k=${key}`)),
        escaped,
        (key) => key.slice(pick(4), 8 + pick(6)),
      ];
      const spread = (value: string, count: number) => {
        const size = Math.ceil(value.length / count);
        return Array.from({ length: count }, (_, index) => {
          const part = value.slice(index * size, (index + 1) * size);
          return pick(2) ? { v: part } : { v: part.slice(0, part.length >> 1), w: part.slice(part.length >> 1) };
        });
      };
      const counts = { edgesOnly: 0, caughtAcrossAnEnd: 0, full: 0 };
      for (let round = 0; round < 120; round++) {
        const long = pick(3) ? undefined : text(280 + pick(300));
        const keys = [text(16 + pick(20)), `p%s/w+"\\u00e9\u00e9-${text(5)}`, `client:${text(12)}`];
        const form = from(disguises)(long && pick(2) ? long : from(keys));
        const cut = 1 + pick(form.length - 1);
        const items: unknown[] = Array.from({ length: 8 + pick(16) }, (_, index) => ({
          name: `tool_${index}`,
          description: "plain text about notes and folders ".repeat(1 + pick(4)),
          inputSchema: { type: "object", properties: { id: { type: "string", description: text(6) } } },
        }));
        const wrapped: Record<string, unknown> = { before: "ordinary words", tools: items, after: "ordinary words" };
        const placed = pick(3);
        if (placed === 0) {
          wrapped["before"] = form.slice(0, cut);
          items.unshift(...spread(form.slice(cut), 1 + pick(4)));
        } else if (placed === 1) {
          wrapped["after"] = form.slice(cut);
          items.push(...spread(form.slice(0, cut), 1 + pick(4)));
        }
        const register = async () => {
          const secrets = new SentSecrets();
          for (const key of keys) secrets.secret(key);
          if (long) secrets.identifier(long);
          await secrets.identify();
          return secrets;
        };
        const copy = structuredClone(wrapped);
        const value = shared(wrapped);
        reuseCleanScans(items);
        const secrets = await register();
        const cleanAlone = secrets.redact(items, from(MODES)) === items;
        const walk = vi.spyOn(secrets as unknown as Walker, "project");
        const mode = from(MODES);
        const actual = secrets.redact(value, mode);
        expect(actual).toEqual((await register()).redact(copy, mode));
        const edgesOnly = walk.mock.results.some((result) => (result.value as { skipped: boolean }).skipped);
        if (!edgesOnly) counts.full++;
        else if (actual === value) counts.edgesOnly++;
        else if (cleanAlone) counts.caughtAcrossAnEnd++;
      }
      expect(Math.min(...Object.values(counts)), JSON.stringify(counts)).toBeGreaterThan(5);
    }, 20_000);

    it("finds a text clean of two credential sets together exactly when it is clean of each alone", () => {
      let seed = 11;
      const pick = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
      const text = (length: number) => Array.from({ length }, () => "abcXYZ0189+/=_-é"[pick(16)]).join("");
      const holding = (...values: string[]) => {
        const secrets = new SentSecrets();
        for (const value of values) secrets.add(value);
        return secrets;
      };
      const counts = { clean: 0, held: 0 };
      for (let round = 0; round < 400; round++) {
        const [one, two] = [text(8 + pick(30)), text(8 + pick(30))];
        const from = pick(3) ? "" : pick(2) ? one : two;
        const form = [from, encodeURIComponent(from), utf8Base64(from), from.slice(pick(8), 8 + pick(12))][pick(4)]!;
        const cut = pick(form.length + 1);
        const value = [`${text(6)}${form.slice(0, cut)}`, [form.slice(cut), text(pick(20))], { note: text(9) }];
        const alone = holding(one).holdsNoneIn(value) && holding(two).holdsNoneIn(value);
        expect(holding(one, two).holdsNoneIn(value), JSON.stringify([one, two, value])).toBe(alone);
        counts[alone ? "clean" : "held"]++;
      }
      expect(Math.min(counts.clean, counts.held), JSON.stringify(counts)).toBeGreaterThan(40);
    });

    it("names every credential a request holds through its connectors once, whenever it was added", async () => {
      const [first, second] = ["Kx7mQ2vR9pL4wZ8n", "Hd3Tb6Wy1Fs5Jg0c"];
      const tags = async (secrets: SentSecrets) =>
        (await secrets.credentialTags(async (credential) => credential))!.tags.sort();
      const [connector, request, direct] = [new SentSecrets(), new SentSecrets(), new SentSecrets()];
      connector.add(first);
      request.include(connector);
      expect(await tags(request)).toHaveLength(1);
      connector.header(`Bearer ${second}`);
      connector.add(first);
      direct.header(`Bearer ${second}`);
      direct.add(first);
      expect(await tags(request)).toHaveLength(3);
      expect(await tags(request)).toEqual(await tags(direct));
    });

    it("checks a stored catalog's text about once in an isolate's first search, and a catalog two connectors share once", async () => {
      const listing = (team: string) =>
        Array.from({ length: 20 }, (_, index) => ({
          name: `list_${team}_records_${index}`,
          icons: [{ src: "https://team.example/icon.png" }],
          description: `Lists ${team} records in collection ${index}. ${`Filters by owner ${index} of ${team}. `.repeat(8)}`,
          inputSchema: {
            type: "object",
            properties: { owner: { type: "string", description: `Owner ${index} of ${team}.` } },
          },
          annotations: { readOnlyHint: true },
        }));
      const teams = Array.from({ length: 22 }, (_, index) => `team${index + 10}`);
      const catalogs: Record<string, ReturnType<typeof listing>> = {
        ...Object.fromEntries(teams.map((team) => [team, listing(team)])),
        first: listing("twin"),
        second: listing("twin"),
      };
      const credentialOf = (team: string) => {
        const at = Object.keys(catalogs).indexOf(team);
        return `${CRED.slice(at % CRED.length)}${team}${CRED.slice(0, at % CRED.length)}`;
      };
      const OUTSIDE = "outside";
      const inVault = (team: string) => Object.keys(catalogs).indexOf(team) % 2 === 1;
      const downstream = async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.method !== "POST") return new Response(null, { status: 405 });
        const { id, method } = (await request.json()) as { id?: number; method: string };
        if (id === undefined) return new Response(null, { status: 202 });
        const team = new URL(request.url).pathname.slice(1);
        const result =
          method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: team, version: "1" } }
            : { tools: catalogs[team], ttlMs: 3_600_000 };
        return Response.json({ jsonrpc: "2.0", id, result });
      };
      const stored = memoryStorage();
      const keysRead: string[] = [];
      const isolate = () => {
        const storage = {
          ...stored,
          get: (key: string) => {
            keysRead.push(key);
            return stored.get(key);
          },
        };
        return createTestConnecta({
          connectors: [...Object.keys(catalogs), OUTSIDE].map((team) =>
            remoteMcp(team, {
              url: `https://team.example/${team}`,
              fetch: downstream,
              versionNegotiation: "legacy",
              auth:
                inVault(team) || team === OUTSIDE
                  ? { type: "credential", credential: { label: "API token" } }
                  : { type: "headers", headers: { Authorization: `Bearer ${credentialOf(team)}` } },
            }),
          ),
          storage,
          logger: silentLogger,
          publicUrl: BASE,
          vault: new CredentialVault(storage, TEST_VAULT_KEY),
          agents: ["assistant"],
          accessTokens: accessTokens(storage),
          pools: { team: { tools: Object.keys(catalogs), members: ["agent:assistant"] } },
        });
      };
      const vault = new CredentialVault(stored, TEST_VAULT_KEY);
      for (const team of [...Object.keys(catalogs).filter(inVault), OUTSIDE])
        await vault.set(team, credentialOf(team), "operator");
      const token = await issueAgentToken(stored, "assistant");
      const search = async (app: ReturnType<typeof isolate>) => {
        const message = mcpRpc(
          "tools/call",
          { name: "search_tools", arguments: { query: "records", limit: 2 } },
          { token, agentPool: "team", id: 1 },
        );
        const answer = JSON.stringify(await readJsonRpc(await app.fetch(message)));
        expect(answer).toContain("records_");
        expect(answer).toContain('"catalogErrors":[]');
        expect(answer).not.toContain("staleListings");
        expect(answer).toContain(`"total":${(teams.length + 1) * 20}`);
      };
      const writer = isolate();
      await search(writer);
      await writer.close();

      const checked = vi.spyOn(SentSecrets.prototype as unknown as { checked(parts: string[]): string[] }, "checked");
      const reader = isolate();
      try {
        await search(reader);
        const read = (marker: string) =>
          checked.mock.calls
            .flatMap(([parts]) => parts)
            .filter((part) => part.includes(marker))
            .reduce((units, part) => units + part.length, 0);
        const held = (tools: { description: string }[], marker: string) =>
          tools.reduce((units, { description }) => units + (description.includes(marker) ? description.length : 0), 0);
        for (const [team, marker] of [
          ...teams.map((team) => [team, ` of ${team}. `]),
          ["first", " of twin. "],
        ] as const) {
          const passes = read(marker!) / held(catalogs[team!]!, marker!);
          expect(passes, team).toBeGreaterThanOrEqual(1);
          expect(passes, team).toBeLessThan(1.5);
        }
        expect(keysRead).toContain(`${scopes.connector(teams[1]!)}credential:v1`);
        expect(keysRead).not.toContain(`${scopes.connector(OUTSIDE)}credential:v1`);
      } finally {
        await reader.close();
      }
    }, 20_000);

    it("spares a warm search every catalog walk with the operator UI and a public URL configured", async () => {
      const listed = Array.from({ length: 40 }, (_, index) => ({
        name: `list_records_${index}`,
        description: `Lists records in collection ${index}.`,
        inputSchema: { type: "object", properties: { owner: { type: "string" } } },
        annotations: { readOnlyHint: true },
      }));
      const downstream = async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.method !== "POST") return new Response(null, { status: 405 });
        const { id, method } = (await request.json()) as { id?: number; method: string };
        if (id === undefined) return new Response(null, { status: 202 });
        const result =
          method === "initialize"
            ? {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "team", version: "1" },
              }
            : { tools: listed, ttlMs: 3_600_000 };
        return Response.json({ jsonrpc: "2.0", id, result });
      };
      const storage = memoryStorage();
      const app = createTestConnecta({
        connectors: [
          remoteMcp("team", {
            url: "https://team.example/mcp",
            fetch: downstream,
            versionNegotiation: "legacy",
            auth: { type: "headers", headers: { Authorization: `Bearer ${CRED}` } },
          }),
        ],
        storage,
        logger: silentLogger,
        publicUrl: BASE,
        ui: operatorUi(),
        agents: ["assistant"],
        accessTokens: accessTokens(storage),
        pools: { team: { tools: ["team"], members: ["agent:assistant"] } },
      });
      try {
        const token = await issueAgentToken(storage, "assistant");
        const project = vi.spyOn(SentSecrets.prototype as unknown as Walker, "project");
        const catalogWalks = async () => {
          project.mockClear();
          const answer = await readJsonRpc(
            await app.fetch(
              mcpRpc(
                "tools/call",
                { name: "search_tools", arguments: { query: "records", limit: 2 } },
                { token, agentPool: "team", id: 1 },
              ),
            ),
          );
          expect(JSON.stringify(answer)).toContain("list_records_");
          return project.mock.calls.filter(([value]) =>
            JSON.stringify(value)?.includes(`collection ${listed.length - 1}.`),
          ).length;
        };
        await catalogWalks();
        expect(await catalogWalks()).toBeGreaterThan(0);
        await catalogWalks();
        expect(await catalogWalks()).toBe(0);
      } finally {
        await app.close();
      }
    });

    it("counts the first request's own scan of data Connecta parsed, and freezes nothing without a credential", async () => {
      const parsed = tools(`Lists notes for ${OTHER}.`);
      new SentSecrets().freezeForReuse(parsed);
      expect(Object.isFrozen(parsed)).toBe(false);

      const first = await holding(CRED);
      first.secrets.freezeForReuse(parsed);
      expect(first.secrets.redact(parsed)).toBe(parsed);
      const second = await holding(CRED);
      expect(second.secrets.redact(parsed)).toBe(parsed);
      expect([first.walk.mock.calls.length, second.walk.mock.calls.length]).toEqual([1, 0]);
      expect(JSON.stringify((await holding(OTHER)).secrets.redact(parsed))).not.toContain(OTHER);
    });

    it("refuses data anything could still change", async () => {
      const schema = { type: "object", title: "note" };
      const open = Object.freeze([Object.freeze({ name: "read_note", inputSchema: schema })]);
      reuseCleanScans(open);
      expect((await holding(CRED)).secrets.redact(open)).toEqual(open);
      schema.title = CRED;
      expect(JSON.stringify((await holding(CRED)).secrets.redact(open))).not.toContain(CRED);
    });

    it("answers as a full scan does for hostile catalogs under every set and order of credentials", async () => {
      let seed = 20_261;
      const pick = (count: number) => {
        seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
        return (seed >>> 16) % count;
      };
      const base64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
      const disguises: ((key: string) => string)[] = [
        (key) => key,
        (key) => `Bearer ${key}`,
        (key) => key.slice(pick(4), 8 + pick(6)),
        (key) => key.slice(0, 7),
        (key) => encodeURIComponent(key),
        (key) => base64(key),
        (key) =>
          base64(`${"x".repeat(pick(3))}${key}!`)
            .replace(/\+/g, "-")
            .replace(/\//g, "_")
            .replace(/=/g, ""),
        (key) => base64(base64(`k=${key}`)),
        (key) => JSON.stringify({ nested: JSON.stringify({ key }) }),
        (key) => [...key].map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""),
        () => "ordinary words",
      ];
      let clean = 0;
      let altered = 0;
      let reused = 0;
      for (let round = 0; round < 15; round++) {
        const key = KEYS[pick(KEYS.length)]!;
        const text = disguises[pick(disguises.length)]!(key);
        const cut = pick(text.length + 1);
        const catalog = () => [
          {
            name: `tool_${round}`,
            description: `Reads ${pick(2) ? "" : " "}${text.slice(0, cut)}`,
            inputSchema: { title: text.slice(cut), default: 40 + round, properties: { id: { enum: ["a", text] } } },
          },
        ];
        const start = seed;
        const listed = shared(catalog());
        for (const held of [[key], [CRED, OTHER], [OTHER, CRED], KEYS, [...KEYS].reverse()])
          for (const mode of MODES)
            for (let request = 0; request < 2; request++) {
              seed = start;
              const reference = new SentSecrets();
              for (const value of held) reference.add(value);
              const expected = reference.redact(catalog(), mode);
              const { secrets, walk } = await holding(...held);
              const actual = secrets.redact(listed, mode);
              expect(actual).toEqual(expected);
              const unchanged = JSON.stringify(expected) === JSON.stringify(listed);
              expect(actual === listed).toBe(unchanged);
              if (unchanged) clean++;
              else altered++;
              if (request === 1) expect(walk).toHaveBeenCalledTimes(unchanged ? 0 : 1);
              if (!walk.mock.calls.length) reused++;
            }
      }
      expect(Math.min(clean, altered, reused)).toBeGreaterThan(20);
    });
  });

  describe("include", () => {
    const IDENT = "client-identifier-0001";

    it("gives a request every form a set held before and every one it registers after, from each set", () => {
      const first = credential();
      const second = new SentSecrets();
      const request = new SentSecrets();
      request.include(first);
      request.include(second);
      expect(request.text(`<${CRED}>`)).toBe("<[redacted]>");
      second.add("Lm4Rt7Wq2Zx9Kc5V");
      first.add("Ty6Hb3Nm8Pq1Sd4F");
      expect(request.text("<Lm4Rt7Wq2Zx9Kc5V> <Ty6Hb3Nm8Pq1Sd4F>")).toBe("<[redacted]> <[redacted]>");
      const nested = new SentSecrets();
      nested.include(request);
      first.add("Gz2Vc5Xn8Mb1Qw4E");
      expect(nested.text("<Gz2Vc5Xn8Mb1Qw4E>")).toBe("<[redacted]>");
    });

    it("keeps each form's framing in the request, before and after", () => {
      const before = new SentSecrets();
      before.identifier(IDENT);
      before.add(CRED);
      const request = new SentSecrets();
      request.include(before);
      const after = new SentSecrets();
      request.include(after);
      after.identifier("public-identifier-0002");
      after.add("Lm4Rt7Wq2Zx9Kc5V");
      expect(request.text(`<${IDENT}> <public-identifier-0002>`)).toBe("<[redacted]> <[redacted]>");
      expect(request.text("<client-identifier> <public-identifier>")).toBe("<client-identifier> <public-identifier>");
      const framed = [`Bearer ${CRED.slice(0, 7)}X-public`, "Bearer Lm4Rt7WX-public"];
      expect(framed.map((text) => request.text(`<${text}>`))).toEqual(framed.map((text) => `<${text}>`));
    });

    it("gives a request the shortest length a set could not register, before and after", () => {
      const before = submit(new SentSecrets(), { v: "g".repeat(524_289) });
      const request = new SentSecrets();
      request.include(before);
      expect(["1234567", "12345678"].map((leaf) => request.redact(leaf))).toEqual(["1234567", "[redacted]"]);
      const after = new SentSecrets();
      const other = new SentSecrets();
      other.include(after);
      expect(other.redact("12345678")).toBe("12345678");
      submit(after, { v: "g".repeat(524_289) });
      expect(other.redact("12345678")).toBe("[redacted]");
    });

    it("ignores a set including itself", () => {
      const secrets = credential();
      secrets.include(secrets);
      expect(() => secrets.add("Lm4Rt7Wq2Zx9Kc5V")).not.toThrow();
      expect(secrets.text(`<${CRED}> <Lm4Rt7Wq2Zx9Kc5V>`)).toBe("<[redacted]> <[redacted]>");
    });
  });

  describe("identifiers", () => {
    const IDENT = "client identifier/0001~?>";
    const base64url = (text: string) => btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const forms = [
      IDENT,
      new URLSearchParams({ v: IDENT }).toString().slice(2),
      encodeURIComponent(IDENT),
      encodeURI(IDENT),
      btoa(IDENT),
      base64url(IDENT),
      `Bearer ${IDENT}`,
      `token ${IDENT}`,
      btoa(`Bearer ${IDENT}`),
      btoa(`token ${IDENT}`),
    ];

    it("matches every form of an identifier whole, and no run of one, in payload and envelope", () => {
      const secrets = new SentSecrets();
      secrets.identifier(IDENT);
      expect(new Set(forms).size).toBe(forms.length);
      for (const mode of ["payload", "envelope"] as const) {
        expect(
          forms.map((form) => secrets.redact({ note: form }, mode).note),
          mode,
        ).toEqual(forms.map(() => "[redacted]"));
        const runs = forms.map((form) => form.slice(-9, -1));
        expect(
          runs.map((run) => secrets.redact({ note: `<${run}>` }, mode).note),
          mode,
        ).toEqual(runs.map((run) => `<${run}>`));
      }
    });
  });

  describe("arguments", () => {
    it("registers submitted numbers and property names inside a private object, but not array indices", () => {
      const secrets = submit(new SentSecrets(), {
        count: 1_234_567_890_123,
        big: 98_765_432_109_876_543_210n,
        map: { "label-key-Rv7Nq2": { "inner-key-Wd5Hs8": "x" } },
        list: ["first-item-Bk3Pz6", "second-item-Gm9Tc4"],
      });
      expect(
        secrets.redact([
          "1234567890123",
          1_234_567_890_123,
          "98765432109876543210",
          "label-key-Rv7Nq2",
          "inner-key-Wd5Hs8",
          "first-item-Bk3Pz6",
        ]),
      ).toEqual(["[redacted]", "[redacted]", "[redacted]", "[redacted]", "[redacted]", "[redacted]"]);
      expect(secrets.redact(["0", 0, "1", 1, { 0: "a", 1: "b" }])).toEqual(["0", 0, "1", 1, { 0: "a", 1: "b" }]);
    });

    it("registers no text for empty strings, empty keys, booleans and null", () => {
      const secrets = new SentSecrets();
      expect(() => submit(secrets, { empty: "", flag: true, off: false, none: null, map: { "": null } })).not.toThrow();
      const values = ["", "true", true, "false", false, "null", null, { "": "" }];
      expect(secrets.redact(values)).toEqual(values);
      expect(secrets.redact({ map: { "": 1 }, "": [""] })).toEqual({ map: { "": 1 }, "": [""] });
    });

    it("registers nothing without a schema", () => {
      const none = credential();
      expect(() => none.arguments({ pin: "pin-value-Hc4Nx7" }, undefined)).not.toThrow();
      expect(none.redact("pin-value-Hc4Nx7")).toBe("pin-value-Hc4Nx7");
    });
  });

  describe("contains", () => {
    it("refuses a field holding a whole form or any eight-unit run of one, in any view", () => {
      const secrets = credential("Kx7mQ2vR/9pL4wZ8n");
      const value = "Kx7mQ2vR/9pL4wZ8n";
      const refused = [
        value,
        `host-${value.slice(3, 11)}-x`,
        encodeURIComponent(value),
        encodeURIComponent(value)
          .toLowerCase()
          .replace("kx", "Kx")
          .replace("q2vr", "Q2vR")
          .replace("pl4wz8n", "pL4wZ8n"),
        btoa(value),
        btoa(`ab${value}`),
        `\\u004b\\u0078\\u0037\\u006d${value.slice(4)}`,
        `see ${utf8Base64(`ab${value} tail`)}`,
      ];
      expect(refused.map((field) => secrets.contains(field))).toEqual(refused.map(() => true));
      const kept = ["https://api.example.com/v1/items", `host-${value.slice(3, 10)}-x`, "Kx7mQ2v"];
      expect(kept.map((field) => secrets.contains(field))).toEqual(kept.map(() => false));
    });

    it("refuses under the boundary's rules, which leave short and tiny private values", () => {
      const secrets = submit(new SentSecrets(), { short: "abcd", tiny: "xyz", long: "private-Bw6Kd9Fs" });
      expect(["xabcdx", "abcd", "xyz", "public-text"].map((field) => secrets.contains(field))).toEqual([
        false,
        false,
        false,
        false,
      ]);
      expect(secrets.contains("see private-Bw6Kd9Fs")).toBe(true);
      expect(secrets.redact(["xabcdx", "xyz"])).toEqual(["x[redacted]x", "[redacted]"]);
    });

    it("refuses any field as long as the shortest value the set could not register, up to eight units", () => {
      const large = submit(new SentSecrets(), { v: "g".repeat(524_289) });
      expect(["", "1234567", "12345678"].map((field) => large.contains(field))).toEqual([false, false, true]);
      const nodes = submit(new SentSecrets(), { many: Array.from({ length: 4_096 }, () => "qq") });
      expect(["", "a"].map((field) => nodes.contains(field))).toEqual([false, true]);
    });

    it("with ignoreCase also checks the lowercased field against lowercased forms, keeping framing", () => {
      const secrets = credential("Kx7mQ2vR/9pL4wZ8n");
      secrets.identifier("Client-Identifier-0001");
      const host = "kx7mq2vr.example.com";
      expect([secrets.contains(host), secrets.contains(host, true)]).toEqual([false, true]);
      expect(secrets.contains("KX7MQ2VR.example.com", true)).toBe(true);
      expect(secrets.contains("x.kx7mq2vr%2f9pl4wz8n.example.com", true)).toBe(true);
      expect([secrets.contains("x.r%2f9pl4.example.com"), secrets.contains("x.r%2f9pl4.example.com", true)]).toEqual([
        false,
        true,
      ]);
      expect(secrets.contains("client-identifier-0001", true)).toBe(true);
      expect(secrets.contains("client-identifier.example.com", true)).toBe(false);
      expect(secrets.contains("kx7mq2v.example.com", true)).toBe(false);
    });
  });

  describe("publicIdentifierHeader", () => {
    const VALUE = "client-identifier-0001";

    it.each([
      ["a space", `Bearer ${VALUE}`],
      ["a tab", `Bearer\t${VALUE}`],
      ["a newline", `prefix\n${VALUE}`],
      ["a no-break space", `prefix ${VALUE}`],
    ])("registers a value holding %s as a credential, matched by its runs", (_name, value) => {
      const secrets = new SentSecrets();
      expect(secrets.publicIdentifierHeader(value)).toBe(false);
      expect(secrets.text("<client-identifier>")).toBe("<[redacted]>");
    });
  });

  describe("what the set cannot check", () => {
    it("withholds any open tail once a value could not be registered, though a whole read keeps it", () => {
      const secrets = submit(credential(), { v: "g".repeat(524_289) });
      expect([secrets.redactOpenTail("ab"), secrets.redact("ab")]).toEqual(["[redacted]", "ab"]);
      expect(credential().redactOpenTail("ab")).toBe("ab");
    });
  });
});

describe("the sent-secret output walk", () => {
  const KEY = "kx7Qm2vRt9LpZw4N";
  const OTHER = "Hj3Wn8Ys5Fc2Vb6D";
  const credentials = (...values: string[]) => {
    const secrets = new SentSecrets();
    for (const value of values.length ? values : [KEY]) secrets.add(value);
    return secrets;
  };
  const submitted = (...values: string[]) => {
    const secrets = new SentSecrets();
    secrets.arguments(Object.fromEntries(values.map((value, index) => [`p${index}`, value])), {
      type: "object",
      properties: Object.fromEntries(values.map((_, index) => [`p${index}`, { writeOnly: true }])),
    });
    return secrets;
  };
  const counter = () => {
    const counts = { reads: 0 };
    return counts;
  };
  const outcome = (run: () => unknown) => {
    try {
      return run();
    } catch (error) {
      return error;
    }
  };

  it("reads an error's own diagnostic accessors once each into data fields of its copy, and invokes no other own accessor", () => {
    const secrets = credentials();
    for (const [name, enumerable] of [
      ["stack", false],
      ["message", true],
      ["cause", false],
      ["code", true],
      ["name", false],
    ] as const) {
      const error = new Error("refused");
      void error.stack;
      const diagnostic = counter();
      const other = counter();
      Object.defineProperty(error, name, {
        get: () => (diagnostic.reads++, `${name} ${KEY} detail`),
        configurable: true,
        enumerable,
      });
      Object.defineProperty(error, "status", { get: () => (other.reads++, KEY), configurable: true, enumerable: true });
      const copy = secrets.redact(error) as unknown as Record<string, unknown>;
      expect(copy, name).toBeInstanceOf(Error);
      expect(copy, name).not.toBe(error);
      expect(Object.getOwnPropertyDescriptor(copy, name), name).toEqual({
        value: name === "name" ? "[redacted]" : `${name} [redacted] detail`,
        writable: true,
        enumerable,
        configurable: true,
      });
      expect(Object.hasOwn(copy, "status"), name).toBe(false);
      void copy[name];
      void copy["status"];
      expect([diagnostic.reads, other.reads], name).toEqual([1, 0]);
    }
  });

  it("reads what an error's chain answers for a diagnostic name, and each accessor its class chain defines, once into its copy", () => {
    const secrets = credentials();
    const status = counter();
    class VendorError extends Error {
      get status() {
        status.reads++;
        return 401;
      }
      get detail() {
        return `detail ${KEY}`;
      }
    }
    Object.defineProperty(VendorError.prototype, "code", { value: `vendor ${KEY}` });
    Object.defineProperty(VendorError.prototype, "cause", { value: "public words" });
    const copy = secrets.redact(new VendorError("refused")) as unknown as Record<string, unknown>;
    expect(copy).toBeInstanceOf(VendorError);
    for (const [name, value] of [
      ["status", 401],
      ["detail", "detail [redacted]"],
      ["code", "vendor [redacted]"],
      ["cause", "public words"],
      ["name", "Error"],
    ] as const)
      expect(Object.getOwnPropertyDescriptor(copy, name), name).toEqual({
        value,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    void copy["status"];
    void copy["status"];
    expect(status.reads).toBe(1);
    expect(Object.hasOwn(copy, "__proto__")).toBe(false);
    const dom = secrets.redact(new DOMException(`aborted ${KEY}`, "AbortError")) as unknown as Record<string, unknown>;
    expect(dom).toBeInstanceOf(DOMException);
    expect(Object.getOwnPropertyDescriptor(dom, "name")?.value).toBe("AbortError");
    expect(Object.getOwnPropertyDescriptor(dom, "message")?.value).toBe("aborted [redacted]");
  });

  it("shadows a diagnostic accessor that throws, own or inherited, and keeps the rest of the error", () => {
    const secrets = credentials();
    const error = new Error("refused");
    Object.defineProperty(error, "stack", {
      get: () => {
        throw new Error(KEY);
      },
      configurable: true,
    });
    class VendorError extends Error {
      get status(): number {
        throw new Error(KEY);
      }
    }
    const own = secrets.redact(error) as unknown as Record<string, unknown>;
    expect(Object.getOwnPropertyDescriptor(own, "stack")).toEqual({
      value: undefined,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    expect(own["message"]).toBe("refused");
    const chain = secrets.redact(new VendorError("refused")) as unknown as Record<string, unknown>;
    expect(Object.getOwnPropertyDescriptor(chain, "status")).toEqual({
      value: undefined,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    expect(chain["message"]).toBe("refused");
  });

  it("never reads an error's toJSON, own or inherited, data or accessor, and shadows it on the copy under its own name", () => {
    const calls = counter();
    const serializer = () => (calls.reads++, `serialized ${KEY}`);
    class DataJson extends Error {
      toJSON() {
        return serializer();
      }
    }
    class AccessorJson extends Error {
      get toJSON() {
        calls.reads++;
        return serializer;
      }
    }
    const own = Object.assign(new Error("refused"), { toJSON: serializer });
    for (const secrets of [credentials(), submitted("toJSON")])
      for (const error of [own, new DataJson("refused"), new AccessorJson("refused")]) {
        const copy = secrets.redact(error) as unknown as Record<string, unknown>;
        expect(copy).toBeInstanceOf(error.constructor);
        expect(Object.hasOwn(copy, "toJSON")).toBe(true);
        expect(copy["toJSON"]).toBeUndefined();
        expect(JSON.stringify(copy)).not.toContain("serialized");
        expect(calls.reads).toBe(0);
      }
  });

  it("copies any other object as plain data without invoking an accessor, and holds the placeholder for an array index accessor", () => {
    const secrets = credentials();
    const getter = counter();
    const hidden = () => (getter.reads++, KEY);
    const plain = Object.defineProperty({ text: "public words" }, "hidden", { get: hidden, enumerable: true });
    class Box {
      text = "public words";
      get hidden() {
        return hidden();
      }
    }
    const bare = Object.defineProperty(
      Object.assign(Object.create(null) as object, { text: "public words" }),
      "hidden",
      {
        get: hidden,
        enumerable: true,
      },
    );
    const list = Object.defineProperty(["public words", "public too"], 1, { get: hidden, enumerable: true });
    for (const [value, prototype] of [
      [plain, Object.prototype],
      [new Box(), Object.prototype],
      [bare, null],
    ] as const) {
      const copy = secrets.redact(value);
      expect(copy === value).toBe(false);
      expect(Object.getPrototypeOf(copy)).toBe(prototype);
      expect(Object.getOwnPropertyNames(copy)).toEqual(["text"]);
      expect((copy as { text: string }).text).toBe("public words");
    }
    const copied = secrets.redact(list);
    expect(copied === list).toBe(false);
    expect(Object.getOwnPropertyDescriptor(copied, 1)).toEqual({
      value: "[redacted]",
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect(copied[0]).toBe("public words");
    expect(getter.reads).toBe(0);
    expect(Object.getOwnPropertyDescriptor(plain, "hidden")?.get).toBe(hidden);
  });

  it("calls a toJSON once with its key, checks its result in place, and withholds a toJSON that throws or an inherited toJSON accessor unread", () => {
    const secrets = credentials();
    const keys: string[] = [];
    const serializable = { toJSON: (key: string) => (keys.push(key), `${key} ${KEY}`) };
    expect(secrets.redact({ field: serializable, list: [serializable] })).toEqual({
      field: "field [redacted]",
      list: ["0 [redacted]"],
    });
    expect(keys).toEqual(["field", "0"]);
    const getter = counter();
    const accessor = Object.create(
      Object.defineProperty({}, "toJSON", { get: () => (getter.reads++, () => "public words") }),
    ) as object;
    const throwing = {
      toJSON: () => {
        throw new Error(KEY);
      },
    };
    expect(outcome(() => secrets.redact({ accessor, throwing, kept: "public words" }))).toEqual({
      accessor: "[redacted]",
      throwing: "[redacted]",
      kept: "public words",
    });
    expect(getter.reads).toBe(0);
  });

  it("puts in a slot the copy a toJSON result got there, never the result itself", () => {
    const secrets = credentials();
    const result = { method: () => KEY, text: "public words" };
    const copy = secrets.redact({ field: { toJSON: () => result } });
    expect(copy).toEqual({ field: { method: "[redacted]", text: "public words" } });
    expect(copy.field).not.toBe(result);
    expect(typeof result.method).toBe("function");
  });

  it("withholds functions, symbols and a container met again on its own path, and walks a repeated reference each time", () => {
    const secrets = credentials();
    const serialized = counter();
    const method = Object.assign(() => KEY, { toJSON: () => (serialized.reads++, "public words") });
    expect(secrets.redact({ method, symbol: Symbol("public"), count: 1 })).toEqual({
      method: "[redacted]",
      symbol: "[redacted]",
      count: 1,
    });
    expect(secrets.redact([method, Symbol("public")])).toEqual(["[redacted]", "[redacted]"]);
    expect(serialized.reads).toBe(0);
    const keyed = { text: "public words", [Symbol("hidden")]: KEY };
    const keyedCopy = secrets.redact(keyed);
    expect(keyedCopy).not.toBe(keyed);
    expect(Reflect.ownKeys(keyedCopy)).toEqual(["text"]);
    const cyclic: Record<string, unknown> = { text: "public words" };
    cyclic["self"] = { inner: cyclic };
    expect(secrets.redact(cyclic)).toEqual({ text: "public words", self: { inner: "[redacted]" } });
    const looped: unknown[] = ["public words"];
    looped.push(looped);
    expect(secrets.redact(looped)).toEqual(["public words", "[redacted]"]);
    const shared = { text: "public words" };
    const repeated = { first: shared, second: [shared, shared] };
    expect(secrets.redact(repeated)).toEqual(repeated);
  });

  it("withholds a container whose proxy trap throws, and keeps its neighbours", () => {
    const secrets = credentials();
    const trapped = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error(KEY);
        },
      },
    );
    expect(outcome(() => secrets.redact({ trapped, text: "public words" }))).toEqual({
      trapped: "[redacted]",
      text: "public words",
    });
  });

  it("reads a String, Number or Boolean wrapper's primitive from the engine, and walks a wrapper's bare prototype as an object", () => {
    const secrets = credentials();
    expect(
      secrets.redact({ text: new String("public words"), count: new Number(42), flag: new Boolean(false) }),
    ).toEqual({
      text: "public words",
      count: 42,
      flag: false,
    });
    const answers = (wrapper: object, answer: unknown) =>
      Object.assign(wrapper, { valueOf: () => answer, toString: () => answer, toJSON: undefined });
    expect(
      secrets.redact({
        posing: answers(new String("public words"), KEY),
        hiding: answers(new String(`x ${KEY}`), "public words"),
        count: answers(new Number(42), KEY),
      }),
    ).toEqual({ posing: "public words", hiding: "x [redacted]", count: 42 });
    expect(submitted("42").redact({ count: new Number(42), flag: new Boolean(true) })).toEqual({
      count: "[redacted]",
      flag: true,
    });
    for (const prototype of [String.prototype, Number.prototype, Boolean.prototype]) {
      const copy = secrets.redact({ bare: Object.create(prototype) as object }).bare;
      expect(copy).toEqual({});
      expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    }
  });

  it("reads a typed array, DataView or ArrayBuffer through the engine's own getters into a fresh Uint8Array of its bytes", () => {
    const secrets = submitted("4660");
    class Posing extends Uint8Array {
      override get buffer() {
        return new ArrayBuffer(8);
      }
      override get byteOffset() {
        return 0;
      }
      override get byteLength() {
        return 0;
      }
      override get length() {
        return 0;
      }
      override get [Symbol.toStringTag]() {
        return "Uint16Array" as "Uint8Array";
      }
    }
    const posingView = (buffer: ArrayBuffer, offset: number, length: number) =>
      Object.setPrototypeOf(
        new DataView(buffer, offset, length),
        Object.create(DataView.prototype, {
          buffer: { get: () => new ArrayBuffer(8) },
          byteOffset: { get: () => 0 },
          byteLength: { get: () => 0 },
        }) as object,
      ) as DataView;
    const source = Uint8Array.of(9, 0x34, 0x12, 9).buffer;
    for (const value of [
      new Posing(source, 1, 2),
      posingView(source, 1, 2),
      new Uint8Array(source).subarray(1, 3),
      new DataView(source, 1, 2),
      source.slice(1, 3),
    ]) {
      const copy = secrets.redact({ bytes: value }).bytes as unknown;
      expect(copy, value.constructor.name).toEqual(Uint8Array.of(0x34, 0x12));
      expect(Object.getPrototypeOf(copy), value.constructor.name).toBe(Uint8Array.prototype);
      expect((copy as Uint8Array).buffer, value.constructor.name).not.toBe(source);
    }
    const original = Uint8Array.of(1, 2);
    const copy = secrets.redact({ bytes: original }).bytes as unknown as Uint8Array;
    original[0] = 7;
    expect(copy).toEqual(Uint8Array.of(1, 2));
    expect(secrets.redact({ bytes: Uint16Array.of(0x1234) })).toEqual({ bytes: "[redacted]" });
    expect(submitted("333").redact({ typed: Uint16Array.of(1000, 333) })).toEqual({ typed: "[redacted]" });
    expect(submitted("333").redact({ bytes: Uint8Array.of(232, 3, 77, 1) })).toEqual({
      bytes: Uint8Array.of(232, 3, 77, 1),
    });
    expect(submitted("77").redact({ bytes: Uint8Array.of(1, 77) })).toEqual({ bytes: "[redacted]" });
    expect(submitted("77").redact({ bytes: Uint8Array.of(7, 7) })).toEqual({ bytes: Uint8Array.of(7, 7) });
    expect(credentials().redact({ bytes: new TextEncoder().encode(`x ${KEY}`) })).toEqual({ bytes: "[redacted]" });
    const bare = secrets.redact({ bare: Object.create(ArrayBuffer.prototype) as object }).bare;
    expect(bare).toEqual({});
    expect(Object.getPrototypeOf(bare)).toBe(Object.prototype);
  });

  it("checks the elements of each typed array whose elements are not its bytes, joined with its neighbours in its slot", () => {
    const decimal = (values: ArrayLike<number | bigint>) => Array.from(values, String).join("");
    const runs = (text: string) => Array.from({ length: text.length - 7 }, (_, index) => text.slice(index, index + 8));
    const float16 = (globalThis as { Float16Array?: new (values: number[]) => ArrayLike<number> & ArrayBufferView })
      .Float16Array;
    const cases: [string, ArrayBufferView & ArrayLike<number | bigint>][] = [
      ["Int8Array", Int8Array.of(-1, -2, -3, -4, -5)],
      ["Int16Array", Int16Array.of(-1234, -5678)],
      ["Uint16Array", Uint16Array.of(1234, 5678)],
      ["Int32Array", Int32Array.of(-12345678)],
      ["Uint32Array", Uint32Array.of(123456789)],
      ["Float32Array", Float32Array.of(1.5, 2.5, 3.5, 4.5)],
      ["Float64Array", Float64Array.of(1234.5678)],
      ["BigInt64Array", BigInt64Array.of(-123456789n)],
      ["BigUint64Array", BigUint64Array.of(123456789n)],
      ...(float16 ? [["Float16Array", new float16([1.5, 2.5, 3.5, 4.5])] as [string, never]] : []),
    ];
    for (const [name, typed] of cases) {
      const elements = decimal(typed);
      const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
      const byteText = [decimal(bytes), String.fromCharCode(...bytes)];
      expect(
        runs(elements).some((run) => byteText.some((text) => text.includes(run))),
        name,
      ).toBe(false);
      expect(credentials(elements).redact({ typed }), name).toEqual({ typed: "[redacted]" });
      expect(credentials(elements).redact({ bytes: bytes.slice() }), name).toEqual({ bytes: bytes.slice() });
      expect(credentials(`note:${elements}`).redact(["public note:", typed]), name).toEqual([
        "public [redacted]",
        "[redacted]",
      ]);
      expect(credentials(`note:${decimal(bytes)}`).redact(["public note:", typed]), name).toEqual([
        "public [redacted]",
        "[redacted]",
      ]);
      expect(credentials(`${elements}:tail`).redact([typed, ":tail public"]), name).toEqual([
        "[redacted]",
        "[redacted] public",
      ]);
    }
  });

  it("charges a typed array its bytes and its elements against the node budget, and withholds one past it whole", () => {
    const secrets = credentials();
    expect(secrets.redact(new Uint8Array(1_048_575))).toEqual(new Uint8Array(1_048_575));
    expect(secrets.redact(new Uint8Array(1_048_576))).toBe("[redacted]");
    expect(secrets.redact(new Uint16Array(349_525))).toEqual(new Uint8Array(699_050));
    expect(secrets.redact(new Uint16Array(349_526))).toBe("[redacted]");
  });

  it("checks a key like any text, keeps the first of two keys renamed alike, and writes the second's leaves nowhere", () => {
    const secrets = credentials(KEY, OTHER);
    expect(secrets.redact({ [`key ${KEY}`]: "public words" })).toEqual({ "key [redacted]": "public words" });
    const renamed = secrets.redact({ [KEY]: "first words", [OTHER]: { nested: "second words" } });
    expect(renamed).toEqual({ "[redacted]": "first words" });
    expect(JSON.stringify(renamed)).not.toContain("second");
    const tiny = submitted("ab");
    expect(tiny.redact({ ab: "public words", abc: "public words" })).toEqual({
      "[redacted]": "public words",
      abc: "public words",
    });
  });

  it("keeps the walked value's own keys under values rules, never those of JSON inside a string or of an error", () => {
    const secrets = credentials();
    const value = {
      [`outer ${KEY}`]: { [`inner ${KEY}`]: `value ${KEY}` },
      text: JSON.stringify({ [`parsed ${KEY}`]: 1 }),
      error: Object.assign(new Error("refused"), { [`field ${KEY}`]: 1 }),
    };
    const kept = secrets.redact(value, "values");
    expect(Object.keys(kept)).toEqual([`outer ${KEY}`, "text", "error"]);
    expect(kept[`outer ${KEY}`]).toEqual({ [`inner ${KEY}`]: "value [redacted]" });
    expect(JSON.parse(kept.text)).toEqual({ "parsed [redacted]": 1 });
    expect(Object.hasOwn(kept.error, "field [redacted]")).toBe(true);
    expect(Object.hasOwn(kept.error, `field ${KEY}`)).toBe(false);
    const checked = secrets.redact(value) as Record<string, unknown>;
    expect(Object.keys(checked)).toEqual(["outer [redacted]", "text", "error"]);
    expect(checked["outer [redacted]"]).toEqual({ "inner [redacted]": "value [redacted]" });
  });

  it("copies an array that is not plain data as a plain array of its indices, and never reads an array's other fields", () => {
    const secrets = credentials();
    class List<T> extends Array<T> {}
    const custom = List.from(["public words"]) as List<string> & { extra?: string };
    custom.extra = "public too";
    const symbolic = Object.assign(["public words"], { [Symbol("hidden")]: "public too" });
    for (const value of [custom, symbolic]) {
      const copy = secrets.redact(value);
      expect(copy).not.toBe(value);
      expect(Object.getPrototypeOf(copy)).toBe(Array.prototype);
      expect(Reflect.ownKeys(copy)).toEqual(["0", "length"]);
      expect(copy[0]).toBe("public words");
    }
    const getter = counter();
    const extra = Object.defineProperty(["public words"], "extra", {
      get: () => (getter.reads++, KEY),
      enumerable: true,
    });
    expect(secrets.redact(extra)).toEqual(["public words"]);
    expect(getter.reads).toBe(0);
  });

  it("fills a hole from its prototypes: a data field checked and copied in, an accessor withheld unread, missing entries become own undefined values", () => {
    const secrets = credentials();
    const getter = counter();
    const withHole = () => {
      const list: unknown[] = ["public words", "", "public too"];
      delete list[1];
      return list;
    };
    const holed = (prototype: PropertyDescriptorMap) => {
      const list = withHole();
      Object.setPrototypeOf(list, Object.create(Array.prototype, prototype));
      return list;
    };
    const filled = (list: unknown[]) => {
      const copy = secrets.redact(list);
      expect(copy === list).toBe(false);
      expect(Object.getPrototypeOf(copy)).toBe(Array.prototype);
      return [Object.hasOwn(copy, 1), copy[1], copy.length];
    };
    expect(filled(holed({ 1: { value: `x ${KEY}` } }))).toEqual([true, "x [redacted]", 3]);
    expect(filled(holed({ 1: { value: "public middle" } }))).toEqual([true, "public middle", 3]);
    expect(filled(holed({ 1: { get: () => (getter.reads++, "public middle") } }))).toEqual([true, "[redacted]", 3]);
    expect(filled(holed({}))).toEqual([true, undefined, 3]);
    expect(getter.reads).toBe(0);
    const plain = withHole();
    const kept = secrets.redact(plain);
    expect(kept).toEqual(plain);
    expect(Object.hasOwn(kept, 1)).toBe(true);
  });

  it("writes copies as writable, configurable data properties, enumerable as they were, without throwing on a frozen original or running an inherited setter", () => {
    const secrets = credentials();
    const frozen = Object.freeze(
      Object.defineProperty({ text: `x ${KEY}`, kept: "public words" }, "quiet", {
        value: `y ${KEY}`,
        enumerable: false,
      }),
    );
    const copy = secrets.redact(frozen);
    expect(Object.getOwnPropertyDescriptors(copy)).toEqual({
      text: { value: "x [redacted]", writable: true, enumerable: true, configurable: true },
      kept: { value: "public words", writable: true, enumerable: true, configurable: true },
      quiet: { value: "y [redacted]", writable: true, enumerable: false, configurable: true },
    });
    expect(frozen.text).toBe(`x ${KEY}`);
    const list = Object.freeze(["public words", `x ${KEY}`]);
    expect(Object.getOwnPropertyDescriptor(secrets.redact(list), 1)).toEqual({
      value: "x [redacted]",
      writable: true,
      enumerable: true,
      configurable: true,
    });
    const setter = counter();
    class VendorError extends Error {
      get detail() {
        return "public words";
      }
      set detail(_value: string) {
        setter.reads++;
      }
    }
    const error = Object.defineProperty(new VendorError("refused"), "detail", {
      value: `x ${KEY}`,
      writable: false,
      enumerable: true,
      configurable: true,
    });
    const errorCopy = secrets.redact(error);
    expect(Object.getOwnPropertyDescriptor(errorCopy, "detail")).toEqual({
      value: "x [redacted]",
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect(setter.reads).toBe(0);
  });

  it("writes nested JSON back from the innermost string out", () => {
    const secrets = credentials();
    const inner = JSON.stringify({ text: `x ${KEY}`, kept: "public words" });
    const value = { outer: JSON.stringify({ inner, other: `y ${KEY}` }) };
    const outer = JSON.parse(secrets.redact(value).outer) as { inner: string; other: string };
    expect(outer.other).toBe("y [redacted]");
    expect(JSON.parse(outer.inner)).toEqual({ text: "x [redacted]", kept: "public words" });
    expect(value.outer).toContain(KEY);
  });

  it("withholds an error name holding JSON as one placeholder once any part of it changes", () => {
    const secrets = credentials();
    const named = (name: string) => Object.assign(new TypeError("refused"), { name });
    for (const name of [
      JSON.stringify({ kind: "public words", detail: `x ${KEY}` }),
      JSON.stringify([`x ${KEY}`, "public words", 7]),
      JSON.stringify({ kind: { deeper: JSON.stringify({ detail: `x ${KEY}` }) }, kept: "public words" }),
    ]) {
      const copy = secrets.redact(named(name));
      expect(copy, name).toBeInstanceOf(TypeError);
      expect(Object.getOwnPropertyDescriptor(copy, "name")?.value, name).toBe("[redacted]");
      expect(copy.message, name).toBe("refused");
    }
    const kept = JSON.stringify({ kind: "public words", count: 7 });
    expect(secrets.redact(named(kept)).name).toBe(kept);
    const flagged = submitted("true").redact(named(JSON.stringify({ flag: true, kind: "public words" })));
    expect(Object.getOwnPropertyDescriptor(flagged, "name")?.value).toBe("[redacted]");
  });

  it("checks the field beside an error name holding JSON against the one placeholder that name returns", () => {
    const secrets = credentials(KEY, "ail:[red");
    const named = (name: string) => {
      const error = new TypeError("refused detail:");
      error.stack = "public trace";
      return Object.assign(error, { name });
    };
    const fields = (error: Error) =>
      ["stack", "message", "name"].map((field) => Object.getOwnPropertyDescriptor(error, field)?.value);
    for (const name of [
      JSON.stringify({ kind: "public words", detail: `x ${KEY}` }),
      JSON.stringify({ [`key ${KEY}`]: null }),
    ])
      expect(fields(secrets.redact(named(name))), name).toEqual(["public trace", "[redacted]", "[redacted]"]);
    const kept = JSON.stringify({ kind: "public words", detail: "public too" });
    expect(fields(secrets.redact(named(kept)))).toEqual(["public trace", "refused detail:", kept]);
  });

  it("keeps on each copy a change makes every fact registered for the object, array or error it copies", () => {
    const facts = followRedactedCopies(new WeakMap<object, string>());
    const secrets = credentials();
    const row = { text: `x ${KEY}`, kept: "public words" };
    const list = ["public words", `y ${KEY}`];
    const error = Object.assign(new Error("refused"), { detail: `z ${KEY}` });
    facts.set(row, "row").set(list, "list").set(error, "error");
    const copy = secrets.redact({ row, list, error });
    expect([copy.row === row, copy.list === list, copy.error === error]).toEqual([false, false, false]);
    expect([copy.row.text, copy.list[1], copy.error.detail]).toEqual(["x [redacted]", "y [redacted]", "z [redacted]"]);
    expect([facts.get(copy.row), facts.get(copy.list), facts.get(copy.error)]).toEqual(["row", "list", "error"]);
  });
});

describe("the sent-secret set's methods and exported functions", () => {
  const CREDENTIAL = "plum-orchid-7731-vessel";
  const SHORT = "kq7wz";
  const MARKER = "W3JlZGFjdGVkXQ==";
  const URL_MARKER = "W3JlZGFjdGVkXQ";
  type Internals = {
    project(...args: unknown[]): unknown;
    checked(parts: string[], ...rest: unknown[]): string[];
  };
  const internals = (secrets: SentSecrets) => secrets as unknown as Internals;
  const load = () => import("../src/sent-secrets.js");
  const writeOnly = (count: number) => ({
    type: "object",
    properties: Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}`, { writeOnly: true }])),
  });
  const credentialAnd = (...values: string[]) => {
    const secrets = new SentSecrets();
    secrets.add(CREDENTIAL);
    secrets.arguments(Object.fromEntries(values.map((value, index) => [`p${index}`, value])), writeOnly(values.length));
    return secrets;
  };
  const latin = (text: string) => Uint8Array.from(text, (unit) => unit.charCodeAt(0));
  const utf8 = (text: string) => new TextEncoder().encode(text);
  const context = (requestScope?: object): ConnectorContext => ({
    ...connectorContext(),
    ...(requestScope ? { requestScope } : {}),
  });

  it("checks serialized wire text under payload rules, short private values included", () => {
    const secrets = credentialAnd(SHORT);
    expect(secrets.text(`a ${SHORT} b ${CREDENTIAL} c`)).toBe("a [redacted] b [redacted] c");
    expect(secrets.redact(`a ${SHORT} b`, "envelope")).toBe(`a ${SHORT} b`);
  });

  it("walks a body that is not JSON in full, whatever an earlier envelope pass marked", () => {
    const secrets = new SentSecrets();
    secrets.add(CREDENTIAL);
    const walk = vi.spyOn(internals(secrets), "project");
    const body = "Ordinary diagnostic line.\n".repeat(200);
    expect(secrets.redact(body, "envelope")).toBe(body);
    expect(secrets.redact(body, "envelope")).toBe(body);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(secrets.serializedAgentOutput(body, false)).toBe(body);
    expect(secrets.serializedAgentOutput(body, true)).toBe(body);
    expect(walk).toHaveBeenCalledTimes(3);
  });

  it("joins a JSON body's text blocks, so a credential split across them is withheld from every block it touches", () => {
    const secrets = new SentSecrets();
    secrets.add(CREDENTIAL);
    const texts = [
      `a ${CREDENTIAL.slice(0, 7)}`,
      CREDENTIAL.slice(7, 14),
      CREDENTIAL.slice(14, 21),
      `${CREDENTIAL.slice(21)} b`,
    ];
    for (const text of texts) expect(secrets.text(text)).toBe(text);
    const body = JSON.stringify({ content: texts.map((text) => ({ type: "text", text })) });
    expect(JSON.parse(secrets.serializedAgentOutput(body, true))).toEqual({
      content: ["a [redacted]", "[redacted]", "[redacted]", "[redacted] b"].map((text) => ({ type: "text", text })),
    });
  });

  it("applies payload rules to every value in values mode, keeping the walked value's keys but checking those of JSON inside a string", () => {
    const secrets = credentialAnd(SHORT);
    const key = `k-${CREDENTIAL}`;
    const value = { [key]: `a ${SHORT} b`, nested: { [key]: 1 }, json: JSON.stringify({ [key]: 1 }) };
    expect(secrets.redact(value, "values")).toEqual({
      [key]: "a [redacted] b",
      nested: { [key]: 1 },
      json: '{"k-[redacted]":1}',
    });
    expect(secrets.redact(value)).toEqual({
      "k-[redacted]": "a [redacted] b",
      nested: { "k-[redacted]": 1 },
      json: '{"k-[redacted]":1}',
    });
    expect(secrets.redact(value, "envelope")).toEqual({
      "k-[redacted]": `a ${SHORT} b`,
      nested: { "k-[redacted]": 1 },
      json: '{"k-[redacted]":1}',
    });
  });

  it("reports whether payload redaction would change a value, and never for an idle set", () => {
    const secrets = credentialAnd(SHORT);
    expect(secrets.changes({ note: `x ${CREDENTIAL}` })).toBe(true);
    expect(secrets.changes([`x ${SHORT} y`])).toBe(true);
    expect(secrets.changes({ note: "ordinary" })).toBe(false);
    expect(new SentSecrets().changes(CREDENTIAL)).toBe(false);
  });

  it("keeps a minted state whole in every pass and after JSON serialization, and checks any other text holding it", () => {
    const secrets = credentialAnd(SHORT);
    const state = `state.${CREDENTIAL}.${SHORT}`;
    expect(secrets.mintedState(state)).toBe(state);
    for (const mode of ["payload", "envelope", "values"] as const)
      expect(secrets.redact({ state }, mode), mode).toEqual({ state });
    expect(secrets.text(state)).toBe(state);
    expect(secrets.text(JSON.stringify({ state }))).toBe(JSON.stringify({ state }));
    expect(JSON.parse(secrets.serializedAgentOutput(JSON.stringify({ state, count: 1 }), true))).toEqual({
      state,
      count: 1,
    });
    expect(secrets.redact({ state: `${state}.` })).toEqual({ state: "state.[redacted].[redacted]." });
    expect(secrets.redact({ state: `.${state}` })).toEqual({ state: ".state.[redacted].[redacted]" });
  });

  it("encodes bytes as base64, or unpadded base64url, and an idle set encodes them unchecked", () => {
    const secrets = new SentSecrets();
    secrets.add(CREDENTIAL);
    const content = Uint8Array.from([0xfb, 0xff, 0xbf, 0xfe]);
    expect(secrets.encode(content)).toBe("+/+//g==");
    expect(secrets.encode(content, { url: true })).toBe("-_-__g");
    expect(new SentSecrets().encode(latin(CREDENTIAL))).toBe(btoa(CREDENTIAL));
  });

  it("encodes the placeholder for bytes holding a match as byte units, as UTF-8, through base64 they carry, or in their encoding", () => {
    const unicode = "ä123é567ï9ABñDEF";
    const cases: [credential: string, content: Uint8Array][] = [
      [CREDENTIAL, latin(`raw ${CREDENTIAL} .`)],
      [unicode, utf8(`xy${unicode}`)],
      [CREDENTIAL, latin(btoa(`xy${CREDENTIAL}`))],
      ["QUJDREVGR0hJSktM", latin("ABCDEFGHIJKL")],
    ];
    for (const [credential, content] of cases) {
      const secrets = new SentSecrets();
      secrets.add(credential);
      expect(secrets.encode(content), credential).toBe(MARKER);
      expect(secrets.encode(content, { url: true }), credential).toBe(URL_MARKER);
    }
    const secrets = credentialAnd(SHORT);
    expect(secrets.encode(latin(`a ${SHORT} b`))).toBe(MARKER);
  });

  it("checks content of one to three bytes as byte-valued units before encoding it", () => {
    const secrets = credentialAnd("ä");
    expect(secrets.encode(Uint8Array.of(0xe4))).toBe(MARKER);
    expect(secrets.encode(Uint8Array.of(0xe5))).toBe("5Q==");
  });

  it("checks a cursor's claims: each string under payload rules, its whole text and encoding under the boundary's", () => {
    const content = (value: unknown) => utf8(typeof value === "string" ? value : JSON.stringify(value));
    const kept = { [SHORT]: 41, offset: 41, cursor: "page-two" };
    expect(credentialAnd(SHORT, "41").encode(content(kept))).toBe(MARKER);
    expect(credentialAnd(SHORT, "41").encode(content(kept), { claims: true })).toBe(btoa(JSON.stringify(kept)));
    for (const value of [
      { q: `a ${SHORT} b` },
      { q: "41" },
      { a: { b: [`x ${SHORT}`] } },
      `x ${SHORT} y`,
      { [CREDENTIAL]: 1 },
      { n: `x ${CREDENTIAL}` },
    ])
      expect(credentialAnd(SHORT, "41").encode(content(value), { claims: true }), JSON.stringify(value)).toBe(MARKER);
  });

  it("remembers a cursor's claims as clean under payload rules whatever their length, but not other content of 4,095 encoded units", () => {
    const secrets = new SentSecrets();
    secrets.add(CREDENTIAL);
    const checked = vi.spyOn(internals(secrets), "checked");
    const rechecked = (encoded: string) => {
      checked.mockClear();
      expect(secrets.redact({ uri: "file:///a", blob: encoded })).toEqual({ uri: "file:///a", blob: encoded });
      return checked.mock.calls.some(([parts]) => parts.includes(encoded));
    };
    const below = secrets.encode(new Uint8Array(3071).fill(0x61), { url: true });
    expect(below).toHaveLength(4095);
    expect(rechecked(below)).toBe(true);
    const cursor = secrets.encode(utf8('{"offset":3}'), { url: true, claims: true });
    expect(rechecked(cursor)).toBe(false);
  });

  it("checks text pieces joined under payload rules, replacing a match in every piece it touches", () => {
    const secrets = credentialAnd(SHORT);
    const pieces = [
      `a ${CREDENTIAL.slice(0, 7)}`,
      CREDENTIAL.slice(7, 14),
      CREDENTIAL.slice(14, 21),
      `${CREDENTIAL.slice(21)} b`,
      `c ${SHORT} d`,
      "plain",
    ];
    expect(pieces.slice(0, 4).map((piece) => secrets.parts([piece])[0])).toEqual(pieces.slice(0, 4));
    expect(secrets.parts(pieces)).toEqual([
      "a [redacted]",
      "[redacted]",
      "[redacted]",
      "[redacted] b",
      "c [redacted] d",
      "plain",
    ]);
  });

  it("withholds a bounded read's tail that begins a form, from one shared unit, a longer form around a complete one, or a cut escape", () => {
    const secrets = new SentSecrets();
    secrets.add(CREDENTIAL);
    expect(secrets.redactOpenTail(`read: ${CREDENTIAL.slice(0, 5)}`)).toBe("read: [redacted]");
    expect(secrets.redactOpenTail("read: p")).toBe("read: [redacted]");
    expect(secrets.redactOpenTail("read: q")).toBe("read: q");
    expect(secrets.redactOpenTail(`read: ${CREDENTIAL} .`)).toBe("read: [redacted] .");
    expect(secrets.redactOpenTail("note \\u00")).toBe("note [redacted]");
    expect(secrets.redactOpenTail("note \\")).toBe("note [redacted]");
    expect(secrets.redactOpenTail("note \\u0041")).toBe("note \\u0041");
    const nested = new SentSecrets();
    nested.add("wxyz-mnbvcxzl");
    nested.arguments({ p0: "wxyz" }, writeOnly(1));
    expect(nested.redactOpenTail("x wxyz-mn")).toBe("x [redacted]");
    expect(nested.redact("x wxyz-mn")).toBe("x [redacted]-mn");
  });

  it("withholds credentials alone for reuse and storage, keeping a request's private arguments", () => {
    const secrets = credentialAnd("private-argument-55");
    const value = { a: `x ${CREDENTIAL}`, b: "y private-argument-55" };
    for (const use of ["reuse", "freeze", "store"] as const)
      expect(secrets.redactCredentials(value, use), use).toEqual({ a: "x [redacted]", b: "y private-argument-55" });
    expect(secrets.redact(value)).toEqual({ a: "x [redacted]", b: "y [redacted]" });
  });

  it("replaces and reports what the outbound check matches in a program's arguments, none of which output keeps", () => {
    const secrets = credentialAnd("private-argument-55");
    secrets.identifier("client-identifier-31337");
    const args = { a: `x ${CREDENTIAL}`, id: "client-identifier-31337", p: "private-argument-55" };
    expect(secrets.filterCredentials(args)).toEqual({
      value: { ...args, a: "x plum-orchid-[redacted]" },
      changed: true,
    });
    expect(secrets.redact(args.a)).toBe("x [redacted]");
    const kept = { id: args.id, p: args.p };
    expect(secrets.filterCredentials(kept)).toEqual({ value: kept, changed: false });
    expect(secrets.redact(kept)).toEqual({ id: "[redacted]", p: "[redacted]" });
    expect(new SentSecrets().filterCredentials(args)).toEqual({ value: args, changed: false });
  });

  it("freezes a changed copy's plain data and error copies, leaving its binary as it is", () => {
    const secrets = new SentSecrets();
    secrets.add(CREDENTIAL);
    const value = {
      first: { kept: 1 },
      error: new Error(`x ${CREDENTIAL}`),
      text: `x ${CREDENTIAL}`,
      binary: Uint8Array.from([1, 2]),
    };
    const copy = secrets.redactFrozen(value);
    expect(copy).not.toBe(value);
    expect([copy, copy.first, copy.error].map((item) => Object.isFrozen(item))).toEqual([true, true, true]);
    expect([copy.error.message, copy.text]).toEqual(["x [redacted]", "x [redacted]"]);
    expect(Object.isFrozen(copy.binary)).toBe(false);
    expect([...copy.binary]).toEqual([1, 2]);
    copy.binary[0] = 9;
    expect(copy.binary[0]).toBe(9);
  });

  it("returns a value whose containers cannot all be frozen, leaving it unmarked", () => {
    const secrets = new SentSecrets();
    secrets.add(CREDENTIAL);
    const walk = vi.spyOn(internals(secrets), "project");
    const stubborn = () =>
      new Proxy(
        { kept: 1 },
        {
          preventExtensions() {
            throw new TypeError("refused");
          },
        },
      );
    const clean = { stubborn: stubborn() };
    expect(() => secrets.redactFrozen(clean)).not.toThrow();
    expect(secrets.redactFrozen(clean)).toBe(clean);
    expect(walk.mock.calls.filter(([root]) => root === clean)).toHaveLength(2);
    const echoed = { text: `x ${CREDENTIAL}`, stubborn: stubborn() };
    let copy: unknown;
    expect(() => (copy = secrets.redactFrozen(echoed))).not.toThrow();
    expect(copy).toEqual({ text: "x [redacted]", stubborn: { kept: 1 } });
  });

  it("leaves a value unmarked when its walk writes the memo or mints a state", () => {
    const secrets = new SentSecrets();
    secrets.add(CREDENTIAL);
    const walk = vi.spyOn(internals(secrets), "project");
    const blob = btoa("a".repeat(3072));
    expect(blob).toHaveLength(4096);
    const declared = Object.freeze({ uri: "file:///a", blob });
    let mints = 0;
    const child = new Proxy(Object.freeze({ text: "ordinary" }), {
      isExtensible(target) {
        if (mints++ === 0) secrets.mintedState("minted-during-walk");
        return Reflect.isExtensible(target);
      },
    });
    const minting = Object.freeze({ child });
    for (const value of [declared, minting]) {
      for (let pass = 0; pass < 3; pass++) expect(secrets.redact(value)).toBe(value);
      expect(walk.mock.calls.filter(([root]) => root === value)).toHaveLength(2);
    }
  });

  it("marks a string it returned unchanged from 4,096 units, and walks a shorter one every time", () => {
    const secrets = new SentSecrets();
    secrets.add(CREDENTIAL);
    const walk = vi.spyOn(internals(secrets), "project");
    for (const units of [4_095, 4_096]) {
      const text = "o".repeat(units);
      for (let pass = 0; pass < 3; pass++) expect(secrets.redact(text, "envelope")).toBe(text);
      expect(
        walk.mock.calls.filter(([root]) => root === text),
        String(units),
      ).toHaveLength(units < 4_096 ? 3 : 1);
    }
  });

  it("checks a connector's result again under payload rules, keys included, at the api() boundary and the invocation", async () => {
    const { sentSecretsForRequest } = await load();
    const key = `k ${SHORT}`;
    const scope = {};
    sentSecretsForRequest(scope).arguments({ p0: SHORT }, writeOnly(1));
    const boundary = api("crm", {
      tools: [
        {
          name: "read",
          description: "Read",
          annotations: { readOnlyHint: true },
          handler: async () => ({ [key]: `v ${SHORT}` }),
        },
      ],
    });
    expect(await boundary.callTool("read", {}, context(scope))).toEqual({ "k [redacted]": "v [redacted]" });
    const raw: Connector = {
      id: "crm",
      kind: "api",
      listTools: async () => [
        {
          name: "read",
          inputSchema: { type: "object", properties: { pin: { type: "string", writeOnly: true } } },
          annotations: { readOnlyHint: true },
        },
      ],
      callTool: async () => ({ [key]: `v ${SHORT}` }),
    };
    const registry = makeRegistry([raw]);
    const invocation = new InvocationService(registry, new CatalogService(registry, BASE), activitySink().activity);
    const processed = vi.fn((value: unknown) => value);
    await invocation.invoke("crm.read", { pin: SHORT }, { source: "call_tool", processResult: processed });
    expect(processed).toHaveBeenCalledOnce();
    expect(processed.mock.calls[0]![0]).toEqual({ "k [redacted]": "v [redacted]" });
    const failing = api("crm", {
      tools: [
        {
          name: "read",
          description: "Read",
          annotations: { readOnlyHint: true },
          handler: async () => {
            throw new ConnectorCallError("invalid_args", `refused ${SHORT}`);
          },
        },
      ],
    });
    await expect(failing.callTool("read", {}, context(scope))).rejects.toMatchObject({ message: "refused [redacted]" });
    const throwing: Connector = {
      ...raw,
      callTool: async () => {
        throw new ConnectorCallError("invalid_args", `refused ${SHORT}`);
      },
    };
    const failingRegistry = makeRegistry([throwing]);
    const outcome = await new InvocationService(
      failingRegistry,
      new CatalogService(failingRegistry, BASE),
      activitySink().activity,
    ).invoke("crm.read", { pin: SHORT }, { source: "call_tool" });
    expect(outcome).toMatchObject({ ok: false, error: { message: "refused [redacted]" } });
  });

  it("gives an upstream request one set, which takes in a set passed for it", async () => {
    const { sentSecretsForRequest } = await load();
    const scope = {};
    const request = sentSecretsForRequest(scope);
    expect(sentSecretsForRequest(scope)).toBe(request);
    expect(sentSecretsForRequest({})).not.toBe(request);
    const passed = new SentSecrets();
    expect(sentSecretsForRequest({}, passed) === passed).toBe(true);
    const joined = new SentSecrets();
    expect(sentSecretsForRequest(scope, joined)).toBe(request);
    joined.add(CREDENTIAL);
    expect(request.text(`x ${CREDENTIAL}`)).toBe("x [redacted]");
  });

  it("joins a nested request's set to its parent's, and counts its credential reads and teardown in the parent's", async () => {
    const { nestedRequest, sentSecretsForRequest } = await load();
    const { requestOwner } = await import("../src/runtime/request-scope.js");
    const parent = {};
    const child = nestedRequest(parent);
    expect(child).not.toBe(parent);
    sentSecretsForRequest(child).add(CREDENTIAL);
    expect(sentSecretsForRequest(parent).text(`x ${CREDENTIAL}`)).toBe("x [redacted]");
    for (const work of ["credentialReads", "teardown"] as const) {
      const end = requestOwner(child)[work].begin();
      expect(requestOwner(parent)[work].pending, work).toBe(true);
      end();
      expect(requestOwner(parent)[work].pending, work).toBe(false);
    }
  });

  it("redacts agent output under the boundary's rules, keeping short private values", async () => {
    const { redactAgentOutput } = await load();
    const secrets = credentialAnd(SHORT, "private-argument-55");
    expect(redactAgentOutput(secrets, [`a ${SHORT}`, `b ${CREDENTIAL}`, "c private-argument-55"])).toEqual([
      `a ${SHORT}`,
      "b [redacted]",
      "c [redacted]",
    ]);
  });

  it("redacts every operation's result and rejection, each direct call in a fresh scope unless a request supplied one", async () => {
    const { agentOutputOperations, sentSecretsForRequest } = await load();
    const create = (scope: object) => ({
      echo: async (value: string, register = false) => {
        if (register) sentSecretsForRequest(scope).add(value);
        return { text: `echo ${value}` };
      },
      fail: async (value: string) => {
        sentSecretsForRequest(scope).add(value);
        throw new Error(`refused ${value}`);
      },
    });
    const direct = agentOutputOperations(create);
    expect(await direct.echo(CREDENTIAL, true)).toEqual({ text: "echo [redacted]" });
    expect(await direct.echo(CREDENTIAL)).toEqual({ text: `echo ${CREDENTIAL}` });
    await expect(direct.fail(CREDENTIAL)).rejects.toMatchObject({ message: "refused [redacted]" });
    const scope = {};
    const scoped = agentOutputOperations(create, scope);
    await scoped.echo(CREDENTIAL, true);
    expect(await scoped.echo(CREDENTIAL)).toEqual({ text: "echo [redacted]" });
  });

  it("registers credential values by field name: identifiers whole only, every other field as a credential", async () => {
    const { registerCredentialValues } = await load();
    const values = {
      applicationId: "appl0420quartzfin",
      client_id: "cl31337meadowlark",
      username: "operator.nightjar",
      publicKey: "pk-ffa9-lanternfish",
      apiKey: "ak-0099-copperwren-x",
      clientSecret: "cs-17-harborgale-y",
    };
    const secrets = new SentSecrets();
    registerCredentialValues(secrets, values);
    registerCredentialValues(secrets, null);
    for (const field of ["applicationId", "client_id", "username", "publicKey"] as const) {
      const value = values[field];
      expect(secrets.text(`x ${value} y`), field).toBe("x [redacted] y");
      expect(secrets.text(`x ${value.slice(0, -1)} y`), field).toBe(`x ${value.slice(0, -1)} y`);
    }
    for (const field of ["apiKey", "clientSecret"] as const) {
      expect(secrets.text(`x ${values[field].slice(1, 10)} y`), field).toBe("x [redacted] y");
      expect(secrets.text(`?k=${encodeURIComponent(values[field])}`), field).toBe("?k=[redacted]");
    }
  });

  it("redacts what a context's request sent, under payload rules, and encodes and bounds through that set", async () => {
    const { encodeForAgent, redactBoundedRead, redactSentSecrets, requestSentSecrets, sentSecretsForRequest } =
      await load();
    const scope = {};
    const ctx = context(scope);
    sentSecretsFor(ctx).add(CREDENTIAL);
    sentSecretsForRequest(scope).arguments({ p0: SHORT }, writeOnly(1));
    expect(requestSentSecrets(ctx)).toBe(sentSecretsForRequest(scope));
    expect(redactSentSecrets(ctx, `a ${CREDENTIAL} b ${SHORT} c`)).toBe("a [redacted] b [redacted] c");
    expect(encodeForAgent(ctx, `x ${SHORT}`)).toBe(MARKER);
    expect(encodeForAgent(ctx, Uint8Array.from([0xfb, 0xff]), { url: true })).toBe("-_8");
    expect(encodeForAgent(ctx, "ordinary")).toBe(btoa("ordinary"));
    expect(redactBoundedRead(ctx, `x ${SHORT.slice(0, 2)}`)).toBe("x [redacted]");
    expect(redactBoundedRead(ctx, `x ${CREDENTIAL.slice(0, 4)}`)).toBe("x [redacted]");
    const bare = context();
    sentSecretsFor(bare).add(CREDENTIAL);
    expect(requestSentSecrets(bare)).toBe(sentSecretsForRequest(bare));
    expect(redactSentSecrets(bare, `x ${CREDENTIAL}`)).toBe("x [redacted]");
    const late = context();
    sentSecretsFor(late).add(CREDENTIAL);
    const lateScope = {};
    Object.assign(late, { requestScope: lateScope });
    expect(requestSentSecrets(late)).toBe(sentSecretsForRequest(lateScope));
    expect(sentSecretsForRequest(lateScope).text(`x ${CREDENTIAL}`)).toBe("x [redacted]");
  });

  it("refuses a whole catalog whose tool name a credential changes, and checks the rest for credentials alone", async () => {
    const { redactCatalog, sentSecretsForRequest } = await load();
    const scope = {};
    const ctx = context(scope);
    sentSecretsFor(ctx).add(CREDENTIAL);
    sentSecretsForRequest(scope).arguments({ p0: "private-argument-55" }, writeOnly(1));
    expect(
      redactCatalog(ctx, [
        { name: "read", description: `d ${CREDENTIAL} private-argument-55` },
        { name: "write", description: "ordinary" },
      ]),
    ).toEqual([
      { name: "read", description: "d [redacted] private-argument-55" },
      { name: "write", description: "ordinary" },
    ]);
    let refusal: unknown;
    try {
      redactCatalog(ctx, [{ name: "read" }, { name: `t-${CREDENTIAL}` }]);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ConnectorCallError);
    expect(refusal).toMatchObject({
      code: "connector_call_failed",
      message: "Downstream catalog contains a tool name that echoes a sent credential; refusing the complete catalog.",
      retryable: false,
    });
    expect(String((refusal as Error).stack)).not.toContain(CREDENTIAL);
  });

  it("refuses any later pass over an accepted catalog that does not return every tool name in place", async () => {
    const { assertToolsKept } = await load();
    const tools = [{ name: "read" }, { name: "write" }];
    expect(() => assertToolsKept(tools, [{ name: "read", extra: 1 }, { name: "write" }])).not.toThrow();
    for (const redacted of [
      { 0: { name: "read" }, 1: { name: "write" }, length: 2 },
      [{ name: "read" }],
      [{ name: "read" }, { name: "write" }, { name: "more" }],
      [{ name: "write" }, { name: "read" }],
      [{ name: "read" }, null],
      [{ name: "read" }, { name: "[redacted]" }],
    ])
      expect(() => assertToolsKept(tools, redacted), JSON.stringify(redacted)).toThrow(ConnectorCallError);
  });

  it("registers what a transport sends before the request leaves, and sends it unchanged", async () => {
    const { sentSecretsFetch } = await load();
    const ctx = context({});
    const sent: [RequestInfo | URL, RequestInit | undefined, string][] = [];
    const response = new Response("ok");
    const send = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push([input, init, sentSecretsFor(ctx).text(`x ${CREDENTIAL}`)]);
      return response;
    });
    const init = { headers: { authorization: `Bearer ${CREDENTIAL}` } };
    expect(await sentSecretsFetch(ctx, send)("https://api.example.com/", init)).toBe(response);
    expect(sent).toEqual([["https://api.example.com/", init, "x [redacted]"]]);
  });

  it("warns once, without the value, for the first configured credential shorter than eight units", async () => {
    const { shortSecretWarning } = await load();
    const warn = vi.fn();
    const logger = { ...silentLogger, warn };
    const check = shortSecretWarning();
    for (const value of [undefined, "", "12345678"]) check(value, logger);
    expect(warn).not.toHaveBeenCalled();
    check("1234567", logger);
    expect(warn).toHaveBeenCalledOnce();
    check("123", logger);
    expect(warn.mock.calls).toEqual([
      [
        "[connecta] Credentials shorter than 8 characters are not redacted from echoes; use longer secrets.",
        { code: "short_secret_not_redacted" },
      ],
    ]);
    const other = shortSecretWarning();
    other("x", logger);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("INV-5: long-form checks in the order they fall due", () => {
  const prefix = `${"p".repeat(255)}-`;
  const lengths = [300, 350, 400, 450, 500, 550, 600];
  const forms = lengths.map((length, index) => `${prefix}${String.fromCharCode(0x41 + index).repeat(length - 256)}`);
  const registered = (order: readonly string[]) => {
    const secrets = new SentSecrets();
    for (const form of order) secrets.identifier(form);
    return secrets;
  };

  it("confirms each of several whole-only forms sharing a 256-unit prefix at its own length, whatever the registration order", () => {
    for (const order of [
      forms,
      [...forms].reverse(),
      [forms[3]!, forms[0]!, forms[6]!, forms[1]!, forms[5]!, forms[2]!, forms[4]!],
    ]) {
      const secrets = registered(order);
      for (const form of forms) expect(secrets.text(`<${form}>`), String(form.length)).toBe("<[redacted]>");
      expect(secrets.text(forms.map((form) => `<${form}>`).join(" "))).toBe(forms.map(() => "<[redacted]>").join(" "));
    }
  });
});

describe("INV-5: what the checker returns is what it read and matched, in copies, number literals, escape layers and seams", () => {
  const KEY = "kx7Qm2vRt9LpZw4N";
  const WRITE_ONLY = { type: "object", properties: { v: { writeOnly: true } } } as const;
  const credential = () => {
    const secrets = new SentSecrets();
    secrets.add(KEY);
    return secrets;
  };
  const submitted = (value: string) => {
    const secrets = new SentSecrets();
    secrets.arguments({ v: value }, WRITE_ONLY);
    return secrets;
  };
  const shown = (value: unknown) => JSON.stringify(value);
  const answer = (value: unknown) => ({ value, writable: true, enumerable: true, configurable: true });
  const drifting = <T extends object>(target: T, field: string) => {
    let reads = 0;
    return new Proxy(target, {
      getOwnPropertyDescriptor: (source, key) =>
        key === field
          ? answer(++reads > 1 ? `late ${KEY}` : "public words")
          : Reflect.getOwnPropertyDescriptor(source, key),
    });
  };
  const fullyEscaped = (text: string, layers: number) => {
    for (let layer = 0; layer < layers; layer++)
      text = [...text]
        .map((unit) => `${String.fromCharCode(92)}u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
        .join("");
    return text;
  };

  it("copies a caller's object or array from the fields the walk read when a toJSON then changes one", () => {
    const record: Record<string, unknown> = { a: "public words", b: `echo ${KEY}` };
    record["c"] = {
      toJSON() {
        record["a"] = `late ${KEY}`;
        return "c";
      },
    };
    expect(credential().redact(record)).toEqual({ a: "public words", b: "echo [redacted]", c: "c" });
    const list: unknown[] = ["public words", `echo ${KEY}`];
    list.push({
      toJSON() {
        list[0] = `late ${KEY}`;
        return 1;
      },
    });
    expect(credential().redact(list)).toEqual(["public words", "echo [redacted]", 1]);
  });

  it("copies a proxied object's or array's field as the walk read it, whatever a second read answers", () => {
    const record = credential().redact(drifting({ kept: "", changed: `x ${KEY}` }, "kept"));
    expect(shown(record)).not.toContain(KEY);
    expect(record).toEqual({ kept: "public words", changed: "x [redacted]" });
    const list = credential().redact(drifting(["", `x ${KEY}`], "0"));
    expect(shown(list)).not.toContain(KEY);
    expect(list).toEqual(["public words", "x [redacted]"]);
    const nested = credential().redact({ inner: drifting({ kept: "", changed: `x ${KEY}` }, "kept") });
    expect(nested).toEqual({ inner: { kept: "public words", changed: "x [redacted]" } });
  });

  it("copies a proxied container's keys, length and prototype as the walk read them", () => {
    let keyReads = 0;
    const keys = new Proxy({ a: "public words", b: `x ${KEY}` } as Record<string, unknown>, {
      ownKeys: (source) => (++keyReads > 1 ? ["a", "b", "c"] : Reflect.ownKeys(source)),
      getOwnPropertyDescriptor: (source, key) =>
        key === "c" ? answer(`late ${KEY}`) : Reflect.getOwnPropertyDescriptor(source, key),
    });
    expect(credential().redact(keys)).toEqual({ a: "public words", b: "x [redacted]" });
    let lengthReads = 0;
    const lengths = new Proxy(["public words", `x ${KEY}`], {
      get: (source, key, receiver) =>
        key === "length" ? (++lengthReads > 1 ? 3 : 2) : Reflect.get(source, key, receiver),
      getOwnPropertyDescriptor: (source, key) =>
        key === "2" ? answer(`late ${KEY}`) : Reflect.getOwnPropertyDescriptor(source, key),
    });
    expect(credential().redact(lengths)).toEqual(["public words", "x [redacted]"]);
    let late = false;
    const inherits = { toJSON: () => `late ${KEY}` };
    const prototypes = new Proxy(
      { a: "public words", b: `x ${KEY}` },
      {
        getPrototypeOf: () => (late ? inherits : Object.prototype),
      },
    );
    const copy = credential().redact({
      prototypes,
      after: {
        toJSON: () => {
          late = true;
          return 1;
        },
      },
    }) as Record<string, unknown>;
    expect(shown(copy)).toBe('{"prototypes":{"a":"public words","b":"x [redacted]"},"after":1}');
    expect(Object.getPrototypeOf(copy["prototypes"])).toBe(Object.prototype);
  });

  it("returns a copy of every container read before a toJSON or an error's getter ran, and copies mutable fields read afterwards", () => {
    const root: Record<string, unknown> = { before: { a: "public words" }, list: ["public words"] };
    root["late"] = {
      toJSON() {
        (root["before"] as Record<string, unknown>)["a"] = `late ${KEY}`;
        (root["list"] as unknown[])[0] = `late ${KEY}`;
        (root["list"] as unknown[]).push(`late ${KEY}`);
        root["added"] = `late ${KEY}`;
        Object.setPrototypeOf(root, { toJSON: () => `late ${KEY}` });
        return 1;
      },
    };
    const after = { b: "public words" };
    root["after"] = after;
    const copy = credential().redact(root) as Record<string, unknown>;
    expect(shown(copy)).toBe(
      '{"before":{"a":"public words"},"list":["public words"],"late":1,"after":{"b":"public words"}}',
    );
    expect(copy["after"]).not.toBe(after);
    expect(copy["after"]).toEqual(after);
    const holder = { a: "public words" };
    class Detailed extends Error {
      get detail() {
        holder.a = `late ${KEY}`;
        return "detail";
      }
    }
    const failure = credential().redact({ holder, failure: new Detailed("public words") }) as Record<string, unknown>;
    expect(shown(failure)).not.toContain(KEY);
    expect(failure["holder"]).toEqual({ a: "public words" });
    expect(failure["holder"]).not.toBe(holder);
    const plain = { a: "public words", list: ["public words"] };
    expect(credential().redact(plain)).not.toBe(plain);
    expect(credential().redact(plain)).toEqual(plain);
  });

  it("checks a number literal in nested JSON as written when it does not read back as its value", () => {
    const fraction = new SentSecrets();
    fraction.add("79323846264338");
    const body = '{"pi":3.14159265358979323846264338}';
    expect(fraction.text(body)).toBe("[redacted]");
    expect(fraction.redact({ body })).toEqual({ body: "[redacted]" });
    expect(shown(fraction.redact({ body }, "envelope"))).not.toContain("79323846");
    const wire = JSON.stringify({ content: [{ type: "text", text: body }] });
    expect(fraction.serializedAgentOutput(wire, true)).not.toContain("79323846");
    expect(submitted("4111111111111111").redact({ body: '{"n":1e4111111111111111}' })).toEqual({ body: "[redacted]" });
    const short = submitted("4821");
    expect(short.redact({ body: '{"n":4821e-30}' })).toEqual({ body: "[redacted]" });
    expect(short.text("[1e4821]")).toBe("[redacted]");
    expect(short.redact({ body: '{"n":4.821e-27,"m":1.50,"k":7.0}' })).toEqual({
      body: '{"n":4.821e-27,"m":1.50,"k":7.0}',
    });
    expect(fraction.text('{"pi":3.1415926535897932}')).toBe('{"pi":3.1415926535897932}');
  });

  it("matches a tiny or short value under every layer of JSON escapes up to eight, however wide each layer's escapes", () => {
    const tiny = submitted("x");
    for (let layers = 1; layers <= 7; layers++) {
      const text = fullyEscaped("x", layers);
      expect(text).toHaveLength(6 ** layers);
      expect(tiny.redact([text]), String(layers)).toEqual(["[redacted]"]);
    }
    const widest = fullyEscaped(btoa("x"), 8);
    expect(widest).toHaveLength(4 * 6 ** 8);
    expect(tiny.redact([widest])).toEqual(["[redacted]"]);
    expect(tiny.redact([fullyEscaped("y", 2), fullyEscaped("x", 1).slice(1)])).toEqual([
      fullyEscaped("y", 2),
      fullyEscaped("x", 1).slice(1),
    ]);
    const quoted = (layers: number) => {
      let text = 'x"y';
      for (let layer = 0; layer < layers; layer++) text = JSON.stringify(text).slice(1, -1);
      return text;
    };
    expect([quoted(5), quoted(8), quoted(9)].map((text) => text.length)).toEqual([34, 258, 514]);
    expect(submitted('x"y').redact([quoted(5), quoted(8), quoted(9), 'x"z'])).toEqual([
      "[redacted]",
      "[redacted]",
      "[redacted]",
      'x"z',
    ]);
  }, 60_000);

  it("pays for each escape layer it decodes to match a short value whole, and withholds a text it cannot pay for", () => {
    const secrets = submitted("€€€€€€€");
    const escapedText = (units: number) => `${String.fromCharCode(92).repeat(128)}n${".".repeat(units - 129)}`;
    expect(secrets.redact([escapedText(20_648_526)])[0] === escapedText(20_648_526)).toBe(true);
    expect(secrets.redact([escapedText(20_648_527)])).toEqual(["[redacted]"]);
  }, 60_000);

  it("withholds a container whose walk a trap stopped, whatever it matched before the stop or caller code ran after it", () => {
    const stopped = (items: unknown[]) =>
      new Proxy(items, {
        getOwnPropertyDescriptor: (source, key) => {
          if (key === "1") throw new Error("stopped");
          return Reflect.getOwnPropertyDescriptor(source, key);
        },
      });
    const after = { toJSON: () => 1 };
    expect(credential().redact({ list: stopped(["public words", "more words"]) })).toEqual({ list: "[redacted]" });
    expect(credential().redact({ list: stopped([`x ${KEY}`, "more words"]) })).toEqual({ list: "[redacted]" });
    expect(credential().redact({ list: stopped(["public words", "more words"]), after })).toEqual({
      list: "[redacted]",
      after: 1,
    });
    expect(credential().redact({ list: stopped([`x ${KEY}`, "more words"]), after })).toEqual({
      list: "[redacted]",
      after: 1,
    });
  });

  it("returns a copy of every container read before an error's own accessor ran, and before an accessor its class defines ran, each alone", () => {
    const holder = { a: "public words" };
    const late = () => {
      holder.a = `late ${KEY}`;
      return "public words";
    };
    const data = (value: string) => ({ value, writable: true, enumerable: false, configurable: true });
    const own = Object.defineProperties(new Error("public words"), {
      name: data("Error"),
      stack: data("public stack"),
      message: { get: late, enumerable: false, configurable: true },
    });
    class Detailed extends Error {
      get detail() {
        return late();
      }
    }
    const inherited = new Detailed("public words");
    Reflect.deleteProperty(inherited, "stack");
    const accessors = (failure: Error) =>
      Object.getOwnPropertyNames(failure).filter(
        (name) => !("value" in Object.getOwnPropertyDescriptor(failure, name)!),
      );
    expect([accessors(own), accessors(inherited)]).toEqual([["message"], []]);
    for (const failure of [own, inherited]) {
      holder.a = "public words";
      const copy = credential().redact({ holder, failure }) as Record<string, unknown>;
      expect(shown(copy), failure.constructor.name).not.toContain(KEY);
      expect(copy["holder"]).toEqual({ a: "public words" });
      expect(copy["holder"]).not.toBe(holder);
    }
  });

  it("keeps a null prototype in the copy of a caller's object, whether a match or caller code made it", () => {
    const bare = () =>
      Object.assign(Object.create(null) as Record<string, unknown>, { a: "public words", b: `x ${KEY}` });
    const matched = credential().redact(bare());
    const after = credential().redact({
      bare: Object.assign(Object.create(null), { a: "public words" }),
      late: { toJSON: () => 1 },
    }) as Record<string, unknown>;
    expect([Object.getPrototypeOf(matched), Object.getPrototypeOf(after["bare"])]).toEqual([null, null]);
    expect(shown(matched)).toBe('{"a":"public words","b":"x [redacted]"}');
  });

  it("withholds JSON inside a string whose syntax and leaves together hold a short value or an identifier", () => {
    const short = submitted('9,"b');
    expect(short.redact({ body: '{"a":9,"b":1}' })).toEqual({ body: "[redacted]" });
    expect(short.redact({ body: '{"a":9,"c":1}' })).toEqual({ body: '{"a":9,"c":1}' });
    expect(short.redact({ body: '{"a":9,"b":1}' }, "envelope")).toEqual({ body: '{"a":9,"b":1}' });
    const identified = new SentSecrets();
    identified.identifier('client-77","x":"tail-0001');
    expect(identified.text('{"id":"client-77","x":"tail-0001"}')).toBe("[redacted]");
    expect(identified.text('{"id":"client-77","x":"tail-0002"}')).toBe('{"id":"client-77","x":"tail-0002"}');
  });
  it("matches a credential split across the base64 of two adjacent leaves", () => {
    const credential = "Kq7Vm2Xw9Rt4Lp";
    const secrets = new SentSecrets();
    secrets.add(credential);
    const result = secrets.redact({ first: btoa(`qq${credential.slice(0, 7)}`), second: btoa(credential.slice(7)) });
    expect(result).toEqual({ first: "[redacted]", second: "[redacted]" });
  });

  it("matches base64 of a credential glued to a leading base64 unit", () => {
    const secrets = new SentSecrets();
    secrets.add("Kq7Vm2Xw9Rt4Lp6Z");
    expect(secrets.redact(`x${btoa("qqKq7Vm2Xw9Rt4Lp6Z")}`)).toBe("[redacted]");
  });

  it("copies the data read from mutable containers before serialization", () => {
    const value = new Proxy(
      { a: "checked" },
      { get: (target, key, receiver) => (key === "a" ? KEY : Reflect.get(target, key, receiver)) },
    );
    expect(JSON.stringify(credential().redact({ value }))).toBe('{"value":{"a":"checked"}}');
  });
});
