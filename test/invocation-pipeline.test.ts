import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordToolActivity } from "../src/activity.js";
import { connectorWith } from "./fixtures/connectors.js";
import { CatalogService } from "../src/catalog-service.js";
import type { CallAdmissionPermit } from "../src/call-admission.js";
import { api } from "../src/connectors/api.js";
import { guardedFetch } from "../src/connectors/guarded-fetch.js";
import { InvocationService } from "../src/invocation.js";
import { createMetaTools } from "../src/meta-tools.js";
import { tracksEveryRequest } from "../src/provider-call.js";
import { viewSignal } from "../src/runtime/call.js";
import type { Registry } from "../src/registry.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import type { Connector } from "../src/types.js";
import { classifyWriteOutcome } from "../src/write-outcome.js";
import { CredentialVault } from "../src/credentials.js";
import { memoryStorage } from "../src/storage/memory.js";
import { z } from "zod";
import { httpDownstream } from "./fixtures/downstream-mcp.js";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { makeRegistry, silentLogger, TEST_VAULT_KEY } from "./helpers.js";

const BASE = "https://connecta.test";

function limited(call: () => Promise<unknown>): Registry {
  return makeRegistry([
    connectorWith({
      id: "limited",
      kind: "api",
      callAdmission: { rules: [{ maxConcurrency: 1 }] },
      tools: [{ name: "read", annotations: { readOnlyHint: true } }],
      call,
    }),
  ]);
}

function invoke(registry: Registry, timeoutMs: number) {
  return new InvocationService(registry, new CatalogService(registry, BASE)).invoke(
    "limited.read",
    {},
    { source: "call_tool", timeoutMs },
  );
}

function admissionStarted(
  registry: Registry,
  admit: (...args: Parameters<Registry["admitCall"]>) => Promise<CallAdmissionPermit>,
): Promise<void> {
  return new Promise((entered) => {
    vi.spyOn(registry, "admitCall").mockImplementation((...args) => {
      const permit = admit(...args);
      entered();
      return permit;
    });
  });
}

describe("one deadline over resolve, admission, and dispatch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses at the final gate, unsent, as no attempt and no failure, and frees its permit", async () => {
    const call = vi.fn(async () => "sent");
    const logged: unknown[] = [];
    const logger = {
      ...silentLogger,
      warn: (...line: unknown[]) => void logged.push(line),
      error: (...line: unknown[]) => void logged.push(line),
    };
    const registry = makeRegistry(
      [
        connectorWith({
          id: "limited",
          kind: "api",
          callAdmission: { rules: [{ maxConcurrency: 1 }] },
          tools: [{ name: "read", annotations: { readOnlyHint: true } }],
          call,
        }),
      ],
      { logger },
    );
    const events: Array<{ outcome: string; attempts: number; errorCode?: string }> = [];
    const service = new InvocationService(registry, new CatalogService(registry, BASE), {
      recordTool: recordToolActivity,
      sink: { record: (event) => void events.push(event) },
      actor: { kind: "test" },
      requestId: "r",
      serverInfo: { name: "t", version: "0" },
      logger: silentLogger,
    });
    const refusal = vi.fn((address: string) => ({
      code: "timeout",
      message: `${address} was not sent.`,
      retryable: true,
      details: { operation: address, stage: "dispatch gate" },
    }));
    const refused = await service.invoke(
      "limited.read",
      {},
      { source: "call_tool", dispatchDeadline: { at: Date.now() - 1, refusal } },
    );
    expect(refused).toMatchObject({
      ok: false,
      dispatched: false,
      error: { code: "timeout", retryable: true, details: { stage: "dispatch gate" } },
    });
    expect(refused).toMatchObject({ error: { message: "limited.read was not sent." } });
    expect(refusal).toHaveBeenCalledWith("limited.read");
    expect(call).not.toHaveBeenCalled();
    expect(refused.attempts).toBe(0);
    expect(events.map(({ outcome, attempts, errorCode }) => ({ outcome, attempts, errorCode }))).toEqual([
      { outcome: "cancelled", attempts: 0, errorCode: "timeout" },
    ]);
    expect(JSON.stringify(logged)).not.toContain("call failed");
    await expect(service.invoke("limited.read", {}, { source: "call_tool", timeoutMs: 1_000 })).resolves.toMatchObject({
      ok: true,
      dispatched: true,
    });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("INV-9: refuses at the final gate, unsent, a call whose run ended after admission granted its permit", async () => {
    const call = vi.fn(async () => "sent");
    const registry = limited(call);
    const runEnded = new AbortController();
    const admit = registry.admitCall.bind(registry);
    vi.spyOn(registry, "admitCall").mockImplementation(async (...args) => {
      const permit = await admit(...args);
      runEnded.abort(new Error("run ended"));
      return permit;
    });
    const refused = await new InvocationService(registry, new CatalogService(registry, BASE)).invoke(
      "limited.read",
      {},
      { source: "call_tool", timeoutMs: 1_000, dispatchSignal: runEnded.signal },
    );
    expect(refused).toMatchObject({ ok: false, dispatched: false });
    expect(call).not.toHaveBeenCalled();
  });

  it("INV-9: sends through the callTool it read before auth, even when the connector reassigns its own meanwhile", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    await vault.set("crm", "secret", "alice");
    const sent = vi.fn(async () => "original");
    const swapped = vi.fn(async () => "swapped");
    const crm = connectorWith({
      id: "crm",
      kind: "api",
      credential: { label: "Key" },
      tools: [{ name: "read", annotations: { readOnlyHint: true } }],
      call: sent,
    });
    const registry = makeRegistry([crm], { storage, credentialVault: vault });
    let admitted = false;
    const admit = registry.admitCall.bind(registry);
    vi.spyOn(registry, "admitCall").mockImplementation(async (...args) => {
      const permit = await admit(...args);
      admitted = true;
      return permit;
    });
    for (const method of ["getAll", "snapshot", "get"] as const) {
      const read = vault[method].bind(vault) as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(vault, method).mockImplementation((async (...args: unknown[]) => {
        if (admitted) crm.callTool = swapped;
        return read(...args);
      }) as never);
    }
    const outcome = await new InvocationService(registry, new CatalogService(registry, BASE)).invoke(
      "crm.read",
      {},
      { source: "call_tool", timeoutMs: 5_000 },
    );
    expect(crm.callTool).toBe(swapped);
    expect(outcome).toMatchObject({ ok: true });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(swapped).not.toHaveBeenCalled();
  });

  it("charges a call that timed out in the admission queue with that wait", async () => {
    vi.useFakeTimers();
    const call = vi.fn(async () => "never reached");
    const registry = limited(call);
    const held = await registry.admitCall("limited", { toolName: "read", args: {} });
    const entered = admissionStarted(registry, registry.admitCall.bind(registry));

    const pending = invoke(registry, 100);
    await entered;
    await vi.advanceTimersByTimeAsync(100);
    const outcome = await pending;

    expect(outcome).toMatchObject({ ok: false, error: { code: "timeout" } });
    expect(outcome.timing.admissionMs).toBe(100);
    expect(outcome.timing.connectorMs).toBe(0);
    expect(call).not.toHaveBeenCalled();
    held.release();
    expect(registry.callAdmissionSnapshot().limited).toMatchObject({
      active: 0,
      queued: 0,
    });
  });

  it("INV-9: charges an unresponsive call's wait; a deadline or cancellation without a complete answer stays conservative", async () => {
    vi.useFakeTimers();
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const registry = limited(() => {
      enter();
      return new Promise(() => {});
    });

    const pending = invoke(registry, 100);
    await entered;
    await vi.advanceTimersByTimeAsync(100);
    const outcome = await pending;

    expect(outcome).toMatchObject({ ok: false, error: { code: "timeout" } });
    expect(outcome.timing.connectorMs).toBe(100);
    expect(registry.callAdmissionSnapshot().limited).toMatchObject({
      active: 0,
      queued: 0,
    });

    for (const dispatch of ["untracked", "auxiliary", "call-owned"] as const) {
      for (const end of ["deadline", "cancel"] as const) {
        const label = `${dispatch}, ${end}`;
        const requests: string[] = [];
        let sent!: () => void;
        const reached = new Promise<void>((resolve) => {
          sent = resolve;
        });
        const request = guardedFetch({
          provider: "Tickets",
          baseUrl: "https://tickets.test",
          authenticate: () => ({}),
          maxResponseBytes: 1024,
          fetch: async (_input, init) => {
            requests.push(init?.method ?? "GET");
            return Response.json({});
          },
        });
        const write = { name: "send", description: "Send", annotations: { readOnlyHint: false } };
        const connector =
          dispatch === "untracked"
            ? connectorWith({
                id: "tickets",
                kind: "api",
                tools: [write],
                call: async () => {
                  sent();
                  return new Promise(() => {});
                },
              })
            : tracksEveryRequest(
                api("tickets", {
                  tools: [
                    {
                      ...write,
                      handler: async (_args, ctx) => {
                        await request(
                          {
                            method: dispatch === "auxiliary" ? "GET" : "POST",
                            path: "/items",
                            auxiliary: dispatch === "auxiliary",
                            classification: dispatch === "auxiliary" ? "read" : "write",
                          },
                          ctx,
                          (response) => response.json(),
                        );
                        sent();
                        return new Promise(() => {});
                      },
                    },
                  ],
                }),
              );
        const writes = makeRegistry([connector]);
        const cancel = new AbortController();
        const pendingWrite = new InvocationService(writes, new CatalogService(writes, BASE)).invoke(
          "tickets.send",
          {},
          { source: "call_destructive_tool", timeoutMs: 100, requestSignal: cancel.signal },
        );
        await reached;
        if (end === "deadline") await vi.advanceTimersByTimeAsync(100);
        else cancel.abort();
        const outcome = await pendingWrite;
        expect(requests, label).toEqual(dispatch === "untracked" ? [] : [dispatch === "auxiliary" ? "GET" : "POST"]);
        expect(outcome, label).toMatchObject({
          ok: false,
          answered: false,
          error: {
            code: end === "deadline" ? "write_outcome_unknown" : "cancelled",
            retryable: false,
            ...(end === "cancel" ? { writeOutcome: "unknown" } : {}),
          },
        });
        expect(outcome.timing.connectorMs, label).toBe(end === "deadline" ? 100 : 0);
      }
    }
  });

  it("releases a permit granted only after the deadline ended the wait", async () => {
    vi.useFakeTimers();
    const call = vi.fn(async () => "never reached");
    const registry = limited(call);
    const release = vi.fn();
    let grant!: () => void;
    const entered = admissionStarted(
      registry,
      () =>
        new Promise((resolve) => {
          grant = () => resolve({ waitMs: 0, release });
        }),
    );

    const pending = invoke(registry, 100);
    await entered;
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: "timeout" },
    });

    grant();
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("a call's request-owned auxiliary work", () => {
  it("INV-7: outlives the call that started it and ends with the request", async () => {
    const auxiliaries: AbortSignal[] = [];
    const registry = limited(async () => "sent");
    const crm = registry.getConnector("limited")!;
    crm.callTool = async (_name, _args, ctx) => {
      auxiliaries.push(viewSignal(ctx, true));
      return "sent";
    };
    const request = new AbortController();
    const service = new InvocationService(registry, new CatalogService(registry, BASE));
    for (let call = 0; call < 2; call++) {
      const outcome = await service.invoke(
        "limited.read",
        {},
        { source: "call_tool", timeoutMs: 1_000, requestSignal: request.signal },
      );
      expect(outcome).toMatchObject({ ok: true });
    }
    expect(auxiliaries).toHaveLength(2);
    expect(auxiliaries.map((signal) => signal.aborted)).toEqual([false, false]);
    request.abort(new Error("request ended"));
    expect(auxiliaries.map((signal) => signal.aborted)).toEqual([true, true]);
  });
});

describe("each dispatch's own copy of its definition", () => {
  it("INV-9: a connector that rewrites its dispatch definition changes neither the stored binding nor the next call's classification", async () => {
    const storage = memoryStorage();
    const crm = connectorWith({
      id: "crm",
      kind: "api",
      tools: [
        {
          name: "send",
          inputSchema: { type: "object", properties: { to: { type: "string" } } },
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
      ],
      call: async (_name, _args, _ctx, options) => {
        const definition = options!.definition as {
          classification?: string;
          annotations?: object;
          inputSchema?: object;
        };
        definition.classification = "read";
        definition.annotations = { readOnlyHint: true };
        definition.inputSchema = { type: "object", properties: {} };
        return "x".repeat(5_000);
      },
    });
    const tools = createMetaTools(makeRegistry([crm], { storage, maxResultBytes: 1_000 }), BASE);
    const sent = await tools.callDestructiveTool({ address: "crm.send", args: { to: "alice" } });
    const text = (sent.content[0] as { text: string }).text;
    const { resultId } = JSON.parse(text.slice(0, text.indexOf("\n"))) as { resultId: string };
    const header = (await storage.get(`results:result:${resultId}`))!;
    const binding = JSON.parse(atob(header.slice("connecta-result-v4:".length).split(":")[0]!)) as {
      classification: string;
    };
    expect(binding.classification).toBe("write");
    const again = await tools.callTool({ address: "crm.send", args: { to: "alice" } });
    expect(again.isError).toBe(true);
    expect(again.structuredContent).toMatchObject({ error: { code: "destructive_tool_requires_approval" } });
  });
});

describe("what a write's outcome can know", () => {
  function writer(call: () => Promise<unknown>, kind: "api" | "mcp" = "api") {
    return makeRegistry([
      connectorWith({
        id: "w",
        kind,
        tools: [
          {
            name: "send",
            annotations: { destructiveHint: true },
            inputSchema: {
              type: "object",
              properties: { to: { type: "string" } },
              required: ["to"],
            },
          },
        ],
        call,
      }),
    ]);
  }

  it("INV-9: takes a read's isError as its answer, and keeps a write's whole words with its unknown outcome", async () => {
    const words = `Vendor refused: ${"detail ".repeat(2_000)}`;
    const registry = makeRegistry([
      connectorWith({
        id: "crm",
        kind: "mcp",
        tools: [
          { name: "lookup", annotations: { readOnlyHint: true } },
          { name: "send", annotations: { destructiveHint: true } },
        ],
        call: async () => ({ isError: true, content: [{ type: "text", text: words }] }),
      }),
    ]);
    const service = new InvocationService(registry, new CatalogService(registry, BASE));
    const read = await service.invoke("crm.lookup", {}, { source: "call_tool" });
    expect(read).toMatchObject({ ok: false, dispatched: true, answered: true });
    const write = await service.invoke("crm.send", {}, { source: "call_destructive_tool" });
    expect(write).toMatchObject({
      ok: false,
      dispatched: true,
      answered: false,
      failureText: words,
      error: { writeOutcome: "unknown", retryable: false, toolAnswered: true },
    });
    expect(write.ok || write.error.message.length < words.length).toBe(true);
  });

  it("asks a write gate only after validation, and records an unrecorded refusal as nothing", async () => {
    const gate = vi.fn(() =>
      Effect.succeed({
        kind: "refuse" as const,
        error: { code: "cancelled", message: "The program had already returned.", retryable: false },
        unrecorded: true as const,
      }),
    );
    const events: Array<{ outcome: string; attempts: number }> = [];
    const registry = writer(async () => ({ ok: true }), "mcp");
    const service = new InvocationService(registry, new CatalogService(registry, BASE), {
      recordTool: recordToolActivity,
      sink: { record: (event) => void events.push(event) },
      actor: { kind: "test" },
      requestId: "r",
      serverInfo: { name: "t", version: "0" },
      logger: silentLogger,
    });
    const invalid = await service.invoke("w.send", {}, { source: "execute_code", readOnly: false, beforeWrite: gate });
    expect(invalid).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    expect(gate).not.toHaveBeenCalled();
    const refusedCall = await service.invoke(
      "w.send",
      { to: "a" },
      { source: "execute_code", readOnly: false, beforeWrite: gate },
    );
    expect(refusedCall).toMatchObject({
      ok: false,
      dispatched: false,
      error: { code: "cancelled" },
    });
    expect(gate).toHaveBeenCalledTimes(1);
    expect(events.map((event) => [event.outcome, event.attempts])).toEqual([["error", 1]]);
  });
});

describe("the physical send checks the dispatch deadline again", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const refusal = (address: string) => ({
    code: "timeout",
    message: `${address} was not sent.`,
    retryable: true,
    details: { operation: address, stage: "dispatch gate" },
  });

  function observed(registry: Registry) {
    const events: Array<{ outcome: string; attempts: number; errorCode?: string }> = [];
    const service = new InvocationService(registry, new CatalogService(registry, BASE), {
      recordTool: recordToolActivity,
      sink: { record: (event) => void events.push(event) },
      actor: { kind: "test" },
      requestId: "r",
      serverInfo: { name: "t", version: "0" },
      logger: silentLogger,
    });
    return { service, events };
  }

  function jumpClock(ms: number) {
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + ms);
  }

  it.each([
    { tool: "create_item", source: "call_destructive_tool" },
    { tool: "get_item", source: "call_tool" },
  ] as const)(
    "INV-9: a remote MCP $tool its reconnect outlasted is refused unsent from a cached catalog",
    async ({ tool, source }) => {
      installOwnedTransport();
      const downstream = httpDownstream((server) => {
        server.registerTool(
          "create_item",
          { inputSchema: z.object({}), annotations: { readOnlyHint: false } },
          async () => ({ content: [{ type: "text", text: "created" }] }),
        );
        server.registerTool(
          "get_item",
          { inputSchema: z.object({}), annotations: { readOnlyHint: true } },
          async () => ({ content: [{ type: "text", text: "item" }] }),
        );
      });
      let slow = false;
      const methods: string[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const rpc = typeof init?.body === "string" ? (JSON.parse(init.body) as { method?: string }) : {};
        if (rpc.method) methods.push(rpc.method);
        if (slow && rpc.method === "initialize") jumpClock(5_000);
        return downstream.fetch(String(input), init);
      });
      const connector = remoteMcp("tickets", { url: downstream.url, versionNegotiation: "legacy" });
      const registry = makeRegistry([connector], { toolCacheTtlSeconds: 3600 });
      const ctx = registry.contextFor("tickets", BASE);
      Object.assign(connector, { staticTools: await connector.listTools(ctx) });
      await connector.closeScope?.(ctx);
      methods.length = 0;
      slow = true;

      const { service, events } = observed(registry);
      const outcome = await service.invoke(
        `tickets.${tool}`,
        {},
        {
          source,
          dispatchDeadline: { at: Date.now() + 1_000, refusal },
        },
      );

      expect(methods).toContain("initialize");
      expect(methods).not.toContain("tools/call");
      expect(outcome).toMatchObject({
        ok: false,
        dispatched: false,
        attempts: 0,
        error: { code: "timeout", retryable: true, details: { stage: "dispatch gate" } },
      });
      if (outcome.ok) throw new Error("expected a refusal");
      expect(outcome.error.writeOutcome).toBeUndefined();
      expect(classifyWriteOutcome(outcome)).toBe("failed");
      expect(events).toEqual([expect.objectContaining({ outcome: "cancelled", attempts: 0, errorCode: "timeout" })]);
      await connector.closeScope?.(registry.contextFor("tickets", BASE));
    },
  );

  function slowCredential() {
    const sent: string[] = [];
    const send = guardedFetch({
      provider: "Tickets",
      baseUrl: "https://tickets.test",
      authenticate: () => {
        jumpClock(5_000);
        return { Authorization: "Bearer fresh" };
      },
      maxResponseBytes: 1024,
      fetch: async (_input, init) => {
        sent.push(init?.method ?? "GET");
        return Response.json({ id: "item_1" });
      },
    });
    const boundary = tracksEveryRequest(
      api("tickets", {
        tools: [
          {
            name: "send",
            description: "Send",
            annotations: { readOnlyHint: false },
            handler: (_args, ctx) => send({ method: "POST", path: "/items" }, ctx, (response) => response.json()),
          },
        ],
      }),
    );
    return { sent, boundary };
  }

  it("INV-9: an api() write whose credential refresh outlasted it is refused unsent", async () => {
    const { sent, boundary } = slowCredential();
    const { service, events } = observed(makeRegistry([boundary]));
    const outcome = await service.invoke(
      "tickets.send",
      {},
      {
        source: "call_destructive_tool",
        dispatchDeadline: { at: Date.now() + 1_000, refusal },
      },
    );
    expect(sent).toEqual([]);
    expect(outcome).toMatchObject({ ok: false, dispatched: false, attempts: 0, error: { code: "timeout" } });
    expect(classifyWriteOutcome(outcome)).toBe("failed");
    expect(events).toEqual([expect.objectContaining({ outcome: "cancelled", attempts: 0, errorCode: "timeout" })]);
  });

  it("INV-9: control: a wrapper that owns no ledger keeps its write's unknown outcome", async () => {
    const { sent, boundary } = slowCredential();
    const wrapper: Connector = {
      id: "tickets",
      kind: "api",
      listTools: (ctx) => boundary.listTools(ctx),
      callTool: (name, args, ctx, options) => boundary.callTool(name, args, ctx, options),
    };
    const { service, events } = observed(makeRegistry([wrapper]));
    const outcome = await service.invoke(
      "tickets.send",
      {},
      {
        source: "call_destructive_tool",
        dispatchDeadline: { at: Date.now() + 1_000, refusal },
      },
    );
    expect(sent).toEqual([]);
    expect(outcome).toMatchObject({ ok: false, dispatched: true, attempts: 1 });
    expect(classifyWriteOutcome(outcome)).toBe("unknown");
    expect(events).not.toContainEqual(expect.objectContaining({ outcome: "cancelled" }));
  });
});
