import { wrapViewCredentials } from "../src/runtime/call.js";
import { beforeEach as beforeTransportTest } from "vitest";
import { installOwnedTransport } from "./fixtures/owned-transport.js";

beforeTransportTest(() => {
  installOwnedTransport();
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { api } from "../src/connectors/api.js";
import { remoteMcp, type RemoteMcpAuth } from "../src/connectors/remote-mcp.js";
import { CatalogService } from "../src/catalog-service.js";
import { ConnectorCallError, echoedCallArgs } from "../src/errors.js";
import { buildSandboxProviders, createExecuteTool } from "../src/execute.js";
import { createMetaTools } from "../src/meta-tools.js";
import { EXECUTE_OUTPUT } from "../src/meta-output.js";
import { InvocationService } from "../src/invocation.js";
import { SentSecrets, sentSecretsFor } from "../src/sent-secrets.js";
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

  it("INV-5: ordinary diagnostics and results keep their text, and plain results their identity", () => {
    const secrets = new SentSecrets();
    secrets.add(SECRET);
    const error = new ConnectorCallError("invalid_args", "The token field requires an ordinary repository name.");
    const result = { content: [{ type: "text", text: "Bearer authentication refused for this repository." }] };
    const safe = secrets.redact(error);
    expect(safe).not.toBe(error);
    expect(safe).toBeInstanceOf(ConnectorCallError);
    expect([safe.code, safe.message, safe.retryable]).toEqual([error.code, error.message, error.retryable]);
    expect(secrets.redact(result)).toBe(result);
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

    it("walks a deeply frozen clean object once per mode, and an open or shallow one every time", () => {
      const secrets = new SentSecrets();
      secrets.add(SECRET);
      const walk = walks(secrets);
      const value = frozen({ rows: [{ text: "ordinary row", count: 3 }] });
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
        expect(secrets.redact(item)).toBe(item);
        expect(secrets.redact(item)).toBe(item);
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

    it("walks a marked value again after an unregistered value tightens the set", () => {
      const secrets = new SentSecrets();
      secrets.add(SECRET);
      const walk = walks(secrets);
      const value = frozen({ text: "ordinary row" });
      expect(secrets.redact(value)).toBe(value);
      expect(secrets.redact(value)).toBe(value);
      secrets.arguments(
        { note: "x".repeat(524_289) },
        { type: "object", properties: { note: { type: "string", writeOnly: true } } },
      );
      expect(secrets.redact(value)).toEqual({ text: "[redacted]" });
      expect(walk.mock.calls.filter(([root]) => root === value)).toHaveLength(2);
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

  it("matches an identifier whole only", () => {
    const secrets = new SentSecrets();
    secrets.identifier("client-identifier-0001");
    expect(secrets.text("<client-identifier-0001>")).toBe("<[redacted]>");
    expect(secrets.text("<client-identifier>")).toBe("<client-identifier>");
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
    expect(secrets.redact(fits)).toBe(fits);
    expect(secrets.redact({ list: Array.from({ length: 1_048_576 }, () => null) })).toEqual({ list: "[redacted]" });
    const shared = { first: Array.from({ length: 1_048_573 }, () => null), second: [null] };
    expect(secrets.redact(shared)).toBe(shared);
    const over = secrets.redact({ first: Array.from({ length: 1_048_573 }, () => null), second: [null, null] });
    expect(over.first).toHaveLength(1_048_573);
    expect(over.second).toBe("[redacted]");
  });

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
    expect(secrets.redact(fits)).toBe(fits);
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
    expect(secrets.redact(kept)).toBe(kept);
    expect(leaf(secrets.redact({ field: nested("secret-value-0001", 17) }).field)).toEqual([17, "[redacted]"]);
    expect(leaf(secrets.redact({ field: nested("public words", 18) }).field)).toEqual([8, "[redacted]"]);
  });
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

    it("reaches no Node-only global or module from its source", async () => {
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
        if (ts.isStringLiteral(node) && ts.isImportDeclaration(node.parent) && node.text.startsWith("node:"))
          nodeOnly.add(node.text);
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
      expect(walked.redact(blob)).toBe(blob);
      expect(walked.redact(blob)).toBe(blob);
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

    it("registers only writeOnly values, and nothing without a schema", () => {
      const secrets = new SentSecrets();
      secrets.arguments(
        { pin: "pin-value-Hc4Nx7", label: "label-value-Qs8Wm3" },
        { type: "object", properties: { pin: { type: "string", writeOnly: true }, label: { type: "string" } } },
      );
      expect(secrets.redact(["pin-value-Hc4Nx7", "label-value-Qs8Wm3"])).toEqual(["[redacted]", "label-value-Qs8Wm3"]);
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

    it("registers a value without whitespace as an identifier, matched whole only", () => {
      const secrets = new SentSecrets();
      expect(secrets.publicIdentifierHeader(VALUE)).toBe(true);
      expect(secrets.text(`<${VALUE}> <${btoa(VALUE)}>`)).toBe("<[redacted]> <[redacted]>");
      expect(secrets.text("<client-identifier>")).toBe("<client-identifier>");
    });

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

    it("never makes a header an identifier by its name", () => {
      const secrets = new SentSecrets();
      secrets.request("https://api.example.com/items", {
        headers: { "x-auth-email": "alice.identifier@example.com", "x-api-key-id": VALUE },
      });
      expect(secrets.text("<alice.identifier> <client-identifier>")).toBe("<[redacted]> <[redacted]>");
    });
  });

  describe("what the set cannot check", () => {
    const long = (index: number) => `${"~".repeat(250)}${String(index).padStart(8, "0")}`;
    const extra = (units: number) => `q${String(units).padStart(3, "0")}${"~".repeat(units - 4)}`;
    const identifiers = (extras: number[]) => {
      const secrets = new SentSecrets();
      for (let index = 0; index < 97; index++) secrets.identifier(long(index));
      for (const units of extras) secrets.identifier(extra(units));
      return secrets;
    };

    it("withholds any open tail once a form could not be indexed, though a whole read keeps it", () => {
      const fits = identifiers([17, 18, 20, 21]);
      const over = identifiers([8, 11, 14, 17, 23]);
      expect([fits.redactOpenTail("pub"), fits.redact("pub")]).toEqual(["pub", "pub"]);
      expect([over.redactOpenTail("pub"), over.redact("pub")]).toEqual(["[redacted]", "pub"]);
    });

    it("withholds any open tail once a value could not be registered, though a whole read keeps it", () => {
      const secrets = submit(credential(), { v: "g".repeat(524_289) });
      expect([secrets.redactOpenTail("ab"), secrets.redact("ab")]).toEqual(["[redacted]", "ab"]);
      expect(credential().redactOpenTail("ab")).toBe("ab");
    });

    it("leaves a value it could not register to payload scans", () => {
      const secrets = submit(credential(), { v: "g".repeat(524_289) });
      expect(secrets.redact("12345678", "envelope")).toBe("12345678");
      expect(secrets.redact("12345678")).toBe("[redacted]");
    });
  });
});
