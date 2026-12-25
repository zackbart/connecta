import { describe, expect, it, vi } from "vitest";
import { api, type ApiTool } from "../src/connectors/api.js";
import { guardedFetch } from "../src/connectors/guarded-fetch.js";
import { CatalogService } from "../src/catalog-service.js";
import { classifyCallError, ConnectorCallError } from "../src/errors.js";
import { InvocationService } from "../src/invocation.js";
import { createMetaTools } from "../src/meta-tools.js";
import { tracksEveryRequest } from "../src/provider-call.js";
import { sentSecretsForRequest } from "../src/sent-secrets.js";
import { classifyWriteOutcome } from "../src/write-outcome.js";
import type { Logger } from "../src/types.js";
import { connectorContext as ctx, deferred } from "./fixtures/misc.js";
import { activitySink, makeRegistry, required, silentLogger } from "./helpers.js";

const BASE = "https://connecta.test";

function makeApi() {
  return api("resend", {
    description: "Send email via Resend",
    tools: [
      {
        name: "send_email",
        description: "Send an email",
        inputSchema: {
          type: "object",
          properties: { to: { type: "string" } },
          required: ["to"],
        },
        outputSchema: {
          type: "object",
          properties: { queued: { type: "boolean" } },
          required: ["queued"],
        },
        annotations: {
          readOnlyHint: false,
          idempotentHint: false,
          destructiveHint: true,
        },
        handler: async (args: { to: string }, c) => {
          return { queued: true, to: args.to, base: c.baseUrl };
        },
      },
      {
        name: "boom",
        description: "Always throws",
        annotations: { readOnlyHint: true },
        handler: () => {
          throw new Error("handler exploded");
        },
      },
      {
        name: "async_boom",
        description: "An async handler that throws before its first await",
        annotations: { readOnlyHint: true },
        handler: async () => {
          throw new Error("async handler exploded");
        },
      },
    ],
  });
}

describe("api() connector", () => {
  it("refuses duplicate names before discovery and dispatch can disagree about safety", () => {
    expect(() =>
      api("ambiguous", {
        tools: [
          { name: "same", description: "Read a value", annotations: { readOnlyHint: true }, handler: () => null },
          { name: "same", description: "Write a value", annotations: { readOnlyHint: false }, handler: () => null },
        ],
      }),
    ).toThrow('api() tool "ambiguous.same" is declared more than once');
  });

  it("an async handler that throws immediately never goes briefly unhandled", async () => {
    const c = makeApi();
    const thrown = await c.callTool("async_boom", {}, ctx()).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(thrown?.message).toContain('tool "async_boom" handler failed');
  });

  it("refuses an unknown tool or invalid arguments as a known failure that sent nothing", async () => {
    for (const [name, args] of [
      ["missing", {}],
      ["send_email", {}],
    ] as const) {
      const error = await makeApi()
        .callTool(name, args, ctx())
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(classifyWriteOutcome({ ok: false, dispatched: true, error: error as never }), name).toBe("failed");
    }
  });

  it.each([
    ["no description", { description: " " }, "needs a non-empty description"],
    ["no readOnlyHint", { annotations: {} }, "needs an explicit annotations.readOnlyHint"],
    [
      "an inputSchema the validator cannot compile",
      { inputSchema: { $id: "urn:api-test:dup", type: "object", $defs: { clash: { $id: "urn:api-test:dup" } } } },
      "has an inputSchema the validator cannot use",
    ],
  ])("refuses a tool with %s at construction", (_label, change, message) => {
    const tool = { name: "read", description: "Read", annotations: { readOnlyHint: true }, handler: () => null };
    expect(() => api("crm", { tools: [{ ...tool, ...change } as ApiTool] })).toThrow(message);
  });

  it("INV-5: lists a tool whose schema names hold a sent credential by refusing the catalog, and serves free text redacted with every name intact", async () => {
    const secret = "sk9QwR4tXk2MvBLz7Yp3Nc8Hd5Jf1Gs6Te0Ua2Vb";
    const connector = (inputSchema: Record<string, unknown>, outputSchema?: Record<string, unknown>) =>
      api("crm", {
        tools: [
          {
            name: "read",
            description: "Read",
            annotations: { readOnlyHint: true },
            inputSchema,
            ...(outputSchema ? { outputSchema } : {}),
            handler: () => ({}),
          },
        ],
      });
    const listed = async (inputSchema: Record<string, unknown>, outputSchema?: Record<string, unknown>) => {
      const context = { ...ctx(), requestScope: {} };
      sentSecretsForRequest(context.requestScope).add(secret);
      return connector(inputSchema, outputSchema).listTools(context);
    };
    for (const [inputSchema, outputSchema] of [
      [{ type: "object", properties: { [`q_${secret}`]: { type: "string" } } }],
      [
        { type: "object", properties: { q: { type: "string" } } },
        { type: "object", properties: { [secret]: {} } },
      ],
      [
        { type: "object", properties: { q: { type: "string" } } },
        { type: "object", properties: { q: {} }, required: [`${secret.slice(-16)}_q`] },
      ],
    ] as const) {
      const error = await listed(inputSchema, outputSchema).then(
        () => undefined,
        (failure: unknown) => failure as Error,
      );
      expect(error).toBeInstanceOf(ConnectorCallError);
      expect(error).toMatchObject({ code: "connector_call_failed", retryable: false });
      expect(error!.message).toContain("tool schema");
      for (const text of [error!.message, error!.stack, String(error!.cause)])
        expect(text).not.toContain(secret.slice(-16));
    }
    const [tool] = await listed(
      { type: "object", properties: { q: { type: "string", description: `Query ${secret}` } }, required: ["q"] },
      { type: "object", properties: { found: { type: "boolean", title: `${secret.slice(0, 16)} found` } } },
    );
    expect(tool!.inputSchema).toEqual({
      type: "object",
      properties: { q: { type: "string", description: "Query [redacted]" } },
      required: ["q"],
    });
    expect(tool!.outputSchema).toEqual({
      type: "object",
      properties: { found: { type: "boolean", title: "[redacted] found" } },
    });
    let deep: Record<string, unknown> = { type: "string" };
    for (let level = 0; level < 300; level++) deep = { type: "object", properties: { next: deep } };
    await expect(listed(deep)).rejects.toMatchObject({ code: "connector_call_failed", retryable: false });
    const [unsent] = await connector(deep).listTools({ ...ctx(), requestScope: {} });
    expect(JSON.stringify(unsent!.inputSchema)).toBe(JSON.stringify(deep));
  });

  it("enters a custom handler synchronously within callTool", () => {
    let entered = false;
    const connector = api("crm", {
      tools: [
        {
          name: "read",
          description: "Read",
          annotations: { readOnlyHint: true },
          handler: () => {
            entered = true;
            return null;
          },
        },
      ],
    });
    void connector.callTool("read", {}, ctx());
    expect(entered).toBe(true);
  });

  it("ends a hanging handler's call when its caller leaves", async () => {
    const controller = new AbortController();
    const reason = new Error("caller left");
    const connector = api("crm", {
      tools: [
        {
          name: "read",
          description: "Read",
          annotations: { readOnlyHint: true },
          handler: () => {
            queueMicrotask(() => controller.abort(reason));
            return new Promise(() => {});
          },
        },
      ],
    });
    const outcome = connector.callTool("read", {}, { ...ctx(), signal: controller.signal }).then(
      () => "resolved",
      (error: unknown) => error,
    );
    const stalled = new Promise((resolve) => setTimeout(() => resolve("stalled"), 1000));
    await expect(Promise.race([outcome, stalled])).resolves.toBe(reason);
  });

  it("rebuilds a handler's own error without its words or cause", async () => {
    const connector = api("crm", {
      tools: [
        {
          name: "read",
          description: "Read",
          annotations: { readOnlyHint: true },
          handler: async () => {
            throw new Error("downstream said sk-quoted", { cause: new Error("sk-cause") });
          },
        },
      ],
    });
    const error = (await connector.callTool("read", {}, ctx()).catch((e: unknown) => e)) as Error;
    expect(error.message).not.toContain("sk-quoted");
    expect(error).not.toHaveProperty("cause");
  });

  it("rejects a read with the caller's own abort reason, by identity", async () => {
    const controller = new AbortController();
    const reason = new Error("caller left");
    const connector = api("crm", {
      tools: [
        {
          name: "read",
          description: "Read",
          annotations: { readOnlyHint: true },
          handler: async () => {
            controller.abort(reason);
            throw reason;
          },
        },
      ],
    });
    await expect(connector.callTool("read", {}, { ...ctx(), signal: controller.signal })).rejects.toBe(reason);
  });
});

describe("api() argument validation", () => {
  it("a schema that only fails on first use rejects the call, never passes through", async () => {
    const warn = vi.fn();
    const logger: Logger = { ...silentLogger, warn };
    const c = api("refy", {
      tools: [
        {
          name: "broken_schema",
          description: "Carries an unresolvable $ref",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: { x: { $ref: "#/definitions/missing" } },
          },
          handler: (args: { x: unknown }) => ({ got: args.x }),
        },
      ],
    });
    const err = await c
      .callTool("broken_schema", { x: 1 }, { ...ctx(), logger })
      .then(() => null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorCallError);
    const typed = err as ConnectorCallError;
    expect(typed.code).toBe("invalid_args");
    expect(typed.retryable).toBe(false);
    expect(typed.message).toContain("refy.broken_schema");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(required(warn.mock.calls[0])[1]).toMatchObject({ connector: "refy", tool: "broken_schema" });
  });
});

describe("api() transport diagnostics", () => {
  it("INV-9: a write handler's network failure is an unknown outcome, never retryable, and a read's stays unavailable", async () => {
    const failing = (code: string) => async () => {
      throw code === "AbortError"
        ? new DOMException("deadline", "AbortError")
        : new TypeError("fetch failed", { cause: { code } });
    };
    for (const code of ["ECONNREFUSED", "ECONNRESET", "AbortError"]) {
      const connector = api("crm", {
        tools: [
          { name: "read", description: "Read", annotations: { readOnlyHint: true }, handler: failing(code) },
          { name: "write", description: "Write", annotations: { readOnlyHint: false }, handler: failing(code) },
        ],
      });
      const read = await connector.callTool("read", {}, ctx()).catch((error: unknown) => error);
      expect(classifyCallError(read)).toMatchObject({ code: "unavailable", retryable: true });
      expect(JSON.stringify(classifyCallError(read))).not.toContain(ctx().baseUrl);
      const write = await connector.callTool("write", {}, ctx()).catch((error: unknown) => error);
      expect(classifyCallError(write)).toMatchObject(
        code === "AbortError"
          ? { code: "unavailable", retryable: false, details: { code: "timeout" }, writeOutcome: "unknown" }
          : {
              code: "connector_call_failed",
              retryable: false,
              message: expect.stringContaining("Whether the write took effect at crm is unknown"),
            },
      );
    }
  });

  it("INV-9: a sibling request still awaiting its credential when the handler fails is never sent", async () => {
    const credential = deferred<Record<string, string>>();
    let sent = 0;
    const send = guardedFetch({
      provider: "Tickets",
      baseUrl: "https://tickets.test",
      maxResponseBytes: 1024,
      authenticate: () => credential.promise,
      fetch: async () => {
        sent++;
        return Response.json({});
      },
    });
    let sibling: Promise<unknown> | undefined;
    const connector = api("tickets", {
      tools: [
        {
          name: "send",
          description: "Send",
          annotations: { readOnlyHint: false },
          handler: async (_args, c) => {
            sibling = send({ method: "POST", path: "/items" }, c, () => null).catch(() => undefined);
            throw new ConnectorCallError("invalid_args", "Refused before sending.");
          },
        },
      ],
    });
    await connector.callTool("send", {}, ctx()).catch(() => undefined);
    credential.resolve({});
    await sibling;
    expect(sent).toBe(0);
  });

  it("INV-9: a handler's network failure after only a completed auxiliary read rules out the write", async () => {
    const lookup = guardedFetch({
      provider: "Tickets",
      baseUrl: "https://tickets.test",
      authenticate: () => ({}),
      maxResponseBytes: 1024,
      fetch: async () => Response.json({}),
    });
    const connector = tracksEveryRequest(
      api("tickets", {
        tools: [
          {
            name: "send",
            description: "Look up, then send",
            annotations: { readOnlyHint: false },
            handler: async (_args, c) => {
              await lookup({ method: "GET", path: "/items", auxiliary: true, classification: "read" }, c, () => null);
              throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
            },
          },
        ],
      }),
    );
    const registry = makeRegistry([connector]);
    const served = await new InvocationService(registry, new CatalogService(registry, BASE)).invoke(
      "tickets.send",
      {},
      { source: "call_destructive_tool" },
    );
    expect(served.ok).toBe(false);
    expect(classifyWriteOutcome(served)).toBe("failed");
  });
});

it("serves guarded API diagnostics in value-mode tool results while activity stays payload-free", async () => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(
      new TypeError("https://user:secret@api.example/private?secret", { cause: { code: "ECONNREFUSED" } }),
    );
  const send = guardedFetch({
    provider: "Example",
    baseUrl: "https://api.example/v1",
    maxResponseBytes: 1024,
    authenticate: () => ({}),
  });
  const connector = api("example", {
    tools: [
      {
        name: "read",
        description: "Read example",
        annotations: { readOnlyHint: true },
        handler: (_args, context) => send({ method: "GET", path: "/private" }, context, (response) => response.json()),
      },
    ],
  });
  const sink = activitySink();
  const registry = makeRegistry([connector]);
  try {
    const result = await createMetaTools(registry, BASE, { activity: sink.activity }).callTool({
      address: "example.read",
      resultMode: "value",
    });
    expect(result.structuredContent).toMatchObject({
      ok: false,
      error: {
        code: "unavailable",
        retryable: true,
        details: { host: "https://api.example", code: "ECONNREFUSED" },
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/secret|private|user/);
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]).toMatchObject({ errorCode: "unavailable" });
    expect(JSON.stringify(sink.events)).not.toMatch(/api\.example|ECONNREFUSED|details|secret/);
  } finally {
    fetch.mockRestore();
  }
});
