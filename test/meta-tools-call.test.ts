import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectorCallError } from "../src/errors.js";
import { CatalogService } from "../src/catalog-service.js";
import { api } from "../src/connectors/api.js";
import { InvocationService } from "../src/invocation.js";
import { registerInvocationAuth } from "../src/invocation-auth.js";
import { createMetaTools } from "../src/meta-tools.js";
import { Registry } from "../src/registry.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { Connector, KVStorage } from "../src/types.js";
import { connectorWith } from "./fixtures/connectors.js";
import { BASE, registry, textOf } from "./fixtures/meta-tools.js";
import { activitySink, calcConnector, makeRegistry, required, silentLogger } from "./helpers.js";
import { previewResult } from "../src/result-preview.js";
import { stashLedgerContract } from "./stash-charge-contract.js";

function pageOf(result: { content: { text: string }[] }): {
  offset: number;
  nextOffset?: number | undefined;
  totalBytes: number;
  text: string;
} {
  const whole = required(result.content[0]).text;
  const newline = whole.indexOf("\n");
  const header = JSON.parse(whole.slice(0, newline)) as {
    offset: number;
    totalBytes: number;
    hasMore: boolean;
    nextOffset?: number;
  };
  return {
    offset: header.offset,
    ...(header.hasMore ? { nextOffset: header.nextOffset } : {}),
    totalBytes: header.totalBytes,
    text: whole.slice(newline + 1),
  };
}

describe("a direct call with no response time left", () => {
  const world = () => {
    const calls: string[] = [];
    const connector = connectorWith({
      id: "tracker",
      kind: "api",
      tools: [
        { name: "get", annotations: { readOnlyHint: true } },
        { name: "close", annotations: { readOnlyHint: false, destructiveHint: true } },
      ],
      call: async (name) => {
        calls.push(name);
        return { ok: true };
      },
    });
    const { activity, events } = activitySink();
    return { calls, events, registry: makeRegistry([connector]), activity };
  };

  it.each([
    { route: "callDestructiveTool", address: "tracker.close" },
    { route: "callTool", address: "tracker.get" },
  ] as const)("L3: $route is refused unsent, and says so", async ({ route, address }) => {
    const { calls, events, registry, activity } = world();
    const tools = createMetaTools(registry, BASE, {
      responseCeilingMs: 1_000,
      requestStartedAt: Date.now() - 2_000,
      activity,
    });
    const out = await tools[route]({ address, args: {} });
    expect(out.isError).toBe(true);
    const { error } = out.structuredContent as { error: Record<string, any> };
    expect(error).toMatchObject({
      code: "timeout",
      retryable: true,
      details: { operation: address, stage: "response ceiling", deadlineMs: 1_000 },
    });
    expect(error.message).toContain("not sent");
    expect(error).not.toHaveProperty("uncertainCall");
    const nearly = createMetaTools(registry, BASE, {
      responseCeilingMs: 1_000,
      requestStartedAt: Date.now() - 950,
      activity,
    });
    const late = await nearly[route]({ address, args: {} });
    expect(late.structuredContent).toMatchObject({
      error: { code: "timeout", retryable: true, details: { stage: "response ceiling" } },
    });
    expect(calls).toEqual([]);
    expect(events).toMatchObject([
      { outcome: "cancelled", attempts: 0, errorCode: "timeout" },
      { outcome: "cancelled", attempts: 0, errorCode: "timeout" },
    ]);
  });

  describe.each([
    { route: "callDestructiveTool", address: "t.close", tool: "close" },
    { route: "callTool", address: "t.get", tool: "get" },
  ] as const)("L3, INV-9: $route out of time at the final gate", ({ route, address, tool }) => {
    const burn = (ms: number) => {
      const until = Date.now() + ms;
      while (Date.now() < until);
    };
    const definitions = [
      { name: "get", annotations: { readOnlyHint: true } },
      { name: "close", annotations: { readOnlyHint: false, destructiveHint: true } },
    ];
    it.each([
      { probe: "catalog resolution", slow: "catalog", native: false },
      { probe: "catalog resolution on the native path", slow: "catalog", native: true },
      { probe: "an auth hook", slow: "auth", native: false },
      { probe: "an auth hook on the native path", slow: "auth", native: true },
    ])("is refused unsent after $probe spends it", async ({ slow, native }) => {
      const calls: string[] = [];
      const connector = connectorWith({
        id: "t",
        kind: "api",
        tools: async () => {
          if (slow === "catalog") burn(150);
          return definitions;
        },
        call: async (name) => {
          calls.push(name);
          return { ok: true };
        },
      });
      if (slow === "auth") registerInvocationAuth(connector, async () => burn(150));
      const { activity, events } = activitySink();
      const tools = createMetaTools(makeRegistry([connector]), BASE, {
        responseCeilingMs: 100,
        requestStartedAt: Date.now(),
        activity,
        ...(native ? { activitySource: "native" as const } : {}),
      });
      const out = await tools[route]({ address, args: {} });
      expect(calls, `${tool} must not reach its connector`).toEqual([]);
      expect(out.isError).toBe(true);
      const { error } = out.structuredContent as { error: Record<string, any> };
      expect(error).toMatchObject({
        code: "timeout",
        retryable: true,
        details: { operation: address, stage: "response ceiling", deadlineMs: 100 },
      });
      expect(error.details.elapsedMs).toBeGreaterThanOrEqual(100);
      expect(error.message).toContain("not sent");
      expect(error).not.toHaveProperty("uncertainCall");
      expect(error).not.toHaveProperty("writeOutcome");
      expect(events).toMatchObject([
        {
          outcome: "cancelled",
          attempts: 0,
          errorCode: "timeout",
          source: native ? "native" : route === "callTool" ? "call_tool" : "call_destructive_tool",
        },
      ]);
    });
  });

  it("L3: one already within its dispatch floor is refused before its catalog is read", async () => {
    let listed = 0;
    const connector = connectorWith({
      id: "tracker",
      kind: "api",
      tools: async () => {
        listed++;
        return [{ name: "get", annotations: { readOnlyHint: true } }];
      },
      call: async () => ({ ok: true }),
    });
    const tools = createMetaTools(makeRegistry([connector]), BASE, {
      responseCeilingMs: 1_000,
      requestStartedAt: Date.now() - 2_000,
    });
    const out = await tools.callTool({ address: "tracker.get", args: {} });
    expect(out.structuredContent).toMatchObject({ error: { code: "timeout", details: { stage: "response ceiling" } } });
    expect(listed).toBe(0);
  });

  it("L3: bounds a call's deadline by the time left before the response ceiling, never the default alone", async () => {
    const deadlines: Array<number | undefined> = [];
    const connector = connectorWith({
      id: "tracker",
      kind: "api",
      tools: [{ name: "get", annotations: { readOnlyHint: true } }],
      call: async (_name, _args, ctx) => {
        deadlines.push(ctx.timeoutMs);
        return { ok: true };
      },
    });
    const tools = createMetaTools(makeRegistry([connector]), BASE, {
      responseCeilingMs: 1_500,
      defaultToolTimeoutMs: 60_000,
    });
    const out = await tools.callTool({ address: "tracker.get", args: {} });
    expect(out.isError).toBeFalsy();
    expect(deadlines).toHaveLength(1);
    expect(deadlines[0]).toBeLessThanOrEqual(1_500);
  });

  it("L3: one with time left still runs", async () => {
    const { calls, registry } = world();
    const tools = createMetaTools(registry, BASE, {
      responseCeilingMs: 60_000,
      requestStartedAt: Date.now() - 2_000,
    });
    const out = await tools.callDestructiveTool({ address: "tracker.close", args: {} });
    expect(out.isError).toBeFalsy();
    expect(calls).toEqual(["close"]);
  });
});

describe("call_tool", () => {
  it.each(["invalid_args", "not_found", "unavailable"] as const)(
    "gives safe recovery for typed %s without vendor text",
    async (code) => {
      const connector: Connector = {
        id: "crm",
        listTools: async () => [{ name: "read", annotations: { readOnlyHint: true } }],
        callTool: async () => {
          throw new ConnectorCallError(code, "Operation failed.");
        },
      };
      const mt = createMetaTools(makeRegistry([connector]), BASE);
      const result = await mt.callTool({ address: "crm.read", args: {} });
      const error = result.structuredContent!.error as { code: string; nextAction?: unknown; retry?: string };
      expect(error.code).toBe(code);
      if (code === "invalid_args") expect(error.nextAction).toMatchObject({ tool: "search_tools" });
      else expect(error.retry).toContain("No ");
      expect(JSON.stringify(error)).not.toContain("call_destructive_tool");
    },
  );

  it("passes through a multi-block answer it cannot serialize, rather than failing a call that succeeded", async () => {
    const connector = connectorWith({
      id: "crm",
      kind: "mcp",
      tools: [{ name: "read", annotations: { readOnlyHint: true } }],
      call: async () => ({
        content: [
          { type: "text", text: "first" },
          { type: "text", text: "second", _meta: { count: 1n } },
        ],
      }),
    });
    const result = await createMetaTools(makeRegistry([connector]), BASE).callTool({ address: "crm.read" });
    expect(
      result.isError,
      JSON.stringify(result.structuredContent ?? null, (_key, value: unknown) =>
        typeof value === "bigint" ? String(value) : value,
      ),
    ).toBeFalsy();
    expect(result.content.map((block) => (block as { text?: string }).text)).toEqual(["first", "second"]);
  });

  it("JSON-wraps an api connector's return value", async () => {
    const mt = createMetaTools(registry(), BASE);
    const result = await mt.callTool({
      address: "calc.add",
      args: { a: 2, b: 3 },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(required(result.content[0]).text)).toEqual({ sum: 5 });
  });

  it("keeps a routing refusal small when the address is not", async () => {
    const mt = createMetaTools(makeRegistry([calcConnector], { maxResultBytes: 1_000 }), BASE);
    const filler = "x".repeat(50_000);

    const unknownAddress = await mt.callTool({ address: `ghost.${filler}` });
    expect(unknownAddress.isError).toBe(true);
    expect(JSON.stringify(unknownAddress).length).toBeLessThan(4_000);
    const address = textOf(unknownAddress) as {
      error: {
        code: string;
        message: string;
        nextAction: { arguments: { query: string } };
      };
    };
    expect(address.error.code).toBe("unknown_address");
    expect(address.error.message).toContain("Unknown address");
    expect(address.error.message).toContain("…");
    expect(address.error.nextAction.arguments.query).toContain("…");
    expect(address.error.nextAction.arguments.query.length).toBeLessThan(600);

    const unknownTool = await mt.callTool({ address: `calc.${filler}` });
    expect(unknownTool.isError).toBe(true);
    expect(JSON.stringify(unknownTool).length).toBeLessThan(4_000);
    const tool = textOf(unknownTool) as {
      error: {
        code: string;
        message: string;
        nextAction: { arguments: { query: string; connector: string } };
      };
    };
    expect(tool.error.code).toBe("unknown_tool");
    expect(tool.error.message).toContain("Unknown tool");
    expect(tool.error.nextAction.arguments.connector).toBe("calc");
    expect(tool.error.nextAction.arguments.query.length).toBeLessThan(600);

    const nearby = makeRegistry([
      {
        id: "tickets",
        kind: "api",
        listTools: async () => [
          { name: "get_ticket", annotations: { readOnlyHint: true } },
          { name: "set_ticket", annotations: { readOnlyHint: false } },
        ],
        callTool: async () => null,
      },
    ]);
    const typo = { address: "tickets.get_tickt" };
    const suggested = textOf(await createMetaTools(nearby, BASE).callTool(typo)) as {
      error: { code: string; suggestions?: string[] };
    };
    expect(suggested.error.code).toBe("unknown_tool");
    expect(suggested.error.suggestions).toEqual(["tickets.get_ticket", "tickets.set_ticket"]);
    const readOnly = textOf(await createMetaTools(nearby, BASE, { readOnly: true }).callTool(typo)) as {
      error: { suggestions?: string[] };
    };
    expect(readOnly.error.suggestions).toEqual(["tickets.get_ticket", "tickets.set_ticket"]);
    const readOnlyTools = createMetaTools(nearby, BASE, { readOnly: true });
    const omitted = "Writes refused here are listed by search with callable: false.";
    for (const call of [readOnlyTools.callTool, readOnlyTools.callDestructiveTool]) {
      expect((await call({ address: "tickets.set_ticket" })).structuredContent).toMatchObject({
        error: { code: "read_only_endpoint" },
      });
      expect((await call({ address: "tickets.close_ticket" })).structuredContent).toMatchObject({
        error: { code: "unknown_tool", message: `Unknown tool "close_ticket" on connector "tickets". ${omitted}` },
      });
    }
    expect(
      (await createMetaTools(nearby, BASE).callDestructiveTool({ address: "tickets.close_ticket" })).structuredContent,
    ).toMatchObject({ error: { message: 'Unknown tool "close_ticket" on connector "tickets"' } });
    const distant = textOf(await createMetaTools(nearby, BASE).callTool({ address: "tickets.zzzzzzzzzzzzzzzzzz" })) as {
      error: Record<string, unknown>;
    };
    expect(distant.error).not.toHaveProperty("suggestions");

    const short = textOf(await mt.callTool({ address: "ghost.read_items" })) as {
      error: { message: string; nextAction: { arguments: { query: string } } };
    };
    expect(short.error.message).toBe('Unknown address "ghost.read_items"');
    expect(short.error.nextAction.arguments.query).toBe("read items");
  });

  it("keeps call_destructive_tool's reason out of the downstream arguments", async () => {
    const seen: unknown[] = [];
    const dangerous = api("danger", {
      tools: [
        {
          name: "erase",
          description: "Erase the thing",
          annotations: { destructiveHint: true, readOnlyHint: false },
          handler: (args: unknown) => {
            seen.push(args);
            return { erased: true };
          },
        },
      ],
    });
    const mt = createMetaTools(makeRegistry([dangerous]), BASE);

    await mt.callDestructiveTool({
      address: "danger.erase",
      args: { target: "duplicate" },
      reason: "The user asked to remove the duplicate they selected.",
    });

    expect(seen).toEqual([{ target: "duplicate" }]);
    expect(Object.keys(required(seen[0]) as object)).toEqual(["target"]);
  });

  it("INV-9: dispatches a transiently failing write exactly once", async () => {
    let calls = 0;
    const connector = api("once", {
      tools: [
        {
          name: "write",
          description: "A write whose failure could invite a retry",
          annotations: { readOnlyHint: false },
          handler: () => {
            calls++;
            throw new Error("temporary 503");
          },
        },
      ],
    });
    const mt = createMetaTools(makeRegistry([connector]), BASE);
    const result = await mt.callDestructiveTool({
      address: "once.write",
      reason: "Perform the requested write once.",
      resultMode: "value",
    });
    expect(textOf(result)).toMatchObject({ ok: false, attempts: 1 });
    expect(calls).toBe(1);
  });

  it("schema-invalid args fail closed as invalid_args without reaching the handler", async () => {
    let calls = 0;
    const connector = api("strict", {
      tools: [
        {
          name: "page",
          description: "Read one page of values",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: { page: { type: "integer" } },
            required: ["page"],
          },
          handler: () => {
            calls++;
            return { ok: true };
          },
        },
      ],
    });
    const parsed = textOf(
      await createMetaTools(makeRegistry([connector]), BASE).callTool({
        address: "strict.page",
        resultMode: "value",
        args: { page: "3" },
      }),
    ) as {
      ok: boolean;
      attempts: number;
      error: { code: string; retryable: boolean };
    };
    expect(parsed).toMatchObject({
      ok: false,
      attempts: 1,
      error: { code: "invalid_args", retryable: false },
    });
    expect(calls).toBe(0);
  });
});

const dataConnector: Connector = connectorWith({
  id: "data",
  kind: "api",
  description: "Data",
  tools: [
    {
      name: "big",
      description: "Return a large blob",
      annotations: { readOnlyHint: true },
    },
  ],
  call: async (name) => {
    if (name === "big") return { blob: "x".repeat(500) };
    throw new Error(`Unknown tool "${name}" on connector "data"`);
  },
});

describe("call_tool size guard + connecta.result", () => {
  it("replaces oversized value-mode data with a page handle", async () => {
    const mt = createMetaTools(makeRegistry([dataConnector], { maxResultBytes: 100 }), BASE);
    const parsed = textOf(
      await mt.callTool({
        address: "data.big",
        resultMode: "value",
      }),
    ) as {
      ok: boolean;
      data: { truncated: boolean; resultId: string; totalBytes: number };
    };

    expect(parsed.ok).toBe(true);
    expect(parsed.data.truncated).toBe(true);
    expect(parsed.data.totalBytes).toBeGreaterThan(100);
    expect(parsed.data).toMatchObject({
      nextAction: {
        tool: "execute_code",
        arguments: {
          code: `async () => await connecta.result(${JSON.stringify(parsed.data.resultId)}, { offset: 0, maxBytes: 100 })`,
        },
      },
    });
    let text = "";
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page = pageOf(await mt.readResult({ id: parsed.data.resultId, offset, maxBytes: 1_000 }));
      expect(page.text.length).toBeLessThanOrEqual(100);
      text += page.text;
      offset = page.nextOffset;
    }
    expect(JSON.parse(text)).toEqual({ blob: "x".repeat(500) });
  });

  it("pages multi-byte content at a codepoint-splitting boundary byte-exactly", async () => {
    const original = JSON.stringify({ v: "aa😀bb界🎉cc" });
    const conn: Connector = connectorWith({
      id: "mb",
      kind: "api",
      description: "Multibyte",
      tools: [
        {
          name: "get",
          description: "unicode",
          annotations: { readOnlyHint: true },
        },
      ],
      call: async () => JSON.parse(original),
    });
    const mt = createMetaTools(makeRegistry([conn], { maxResultBytes: 4 }), BASE);
    const call = await mt.callTool({ address: "mb.get" });
    const lines = required(call.content[0]).text.split("\n");
    const notice = JSON.parse(required(lines[0])) as { resultId: string };

    const expected = JSON.stringify(JSON.parse(original));
    let offset = 0;
    let assembled = "";
    for (;;) {
      const page = pageOf(await mt.readResult({ id: notice.resultId, offset, maxBytes: 4 }));
      expect(page.text).not.toContain("�");
      assembled += page.text;
      if (page.nextOffset === undefined) break;
      offset = page.nextOffset;
    }
    expect(assembled).toBe(expected);
  });
});

const PAYLOAD = "x".repeat(500);
const FULL = JSON.stringify(PAYLOAD);

function capped(id: string, maxResultBytes?: number): Connector {
  return connectorWith({
    id,
    kind: "api",
    description: "Capped",
    ...(maxResultBytes !== undefined ? { maxResultBytes } : {}),
    tools: [
      {
        name: "big",
        description: "Return a large blob",
        annotations: { readOnlyHint: true },
      },
    ],
    call: async () => PAYLOAD,
  });
}

describe("per-connector maxResultBytes override", () => {
  interface Notice {
    truncated: boolean;
    resultId: string;
    totalBytes: number;
  }

  function truncation(result: { content: { text: string }[] }): {
    head: string;
    notice: Notice;
  } {
    const [notice, head] = required(result.content[0]).text.split("\n");
    return {
      head: required(head),
      notice: JSON.parse(required(notice)) as Notice,
    };
  }

  it.each([
    ["truncates at a connector cap lower than the global one", "tight", 100, 400, 100, true],
    ["keeps a result inline under a connector cap higher than the global one", "wide", 1_000, 100, null, false],
  ] as const)("%s", async (_name, id, override, deploymentCap, expectedHead, truncated) => {
    const mt = createMetaTools(
      makeRegistry([capped(id, override)], deploymentCap === undefined ? {} : { maxResultBytes: deploymentCap }),
      BASE,
    );
    const result = await mt.callTool({ address: `${id}.big` });
    if (!truncated) {
      expect(required(result.content[0]).text).toBe(FULL);
      return;
    }
    const guarded = truncation(result);
    expect(guarded.head).toBe(FULL.slice(0, required(expectedHead)));
    expect(guarded.notice.truncated).toBe(true);
    expect(guarded.notice.totalBytes).toBe(FULL.length);
  });
});

describe("maxResultBytes validation", () => {
  const BAD_CAPS = [0, 1.5, Number.NaN];

  async function stash(): Promise<{
    mt: ReturnType<typeof createMetaTools>;
    resultId: string;
  }> {
    const mt = createMetaTools(makeRegistry([capped("c")], { maxResultBytes: 100 }), BASE);
    const call = await mt.callTool({ address: "c.big" });
    const notice = JSON.parse(required(required(call.content[0]).text.split("\n")[0])) as {
      resultId: string;
    };
    return { mt, resultId: notice.resultId };
  }

  it.each(BAD_CAPS)("rejects connecta.result maxBytes %s", async (maxBytes) => {
    const { mt, resultId } = await stash();
    const result = await mt.readResult({ id: resultId, maxBytes });
    expect(result.isError, `maxBytes ${String(maxBytes)}`).toBe(true);
    expect(required(result.content[0]).text).toContain("Invalid maxBytes");
  });

  it.each(BAD_CAPS)("INV-11: refuses connector override %s at construction", (override) => {
    expect(() => makeRegistry([capped("c", override)], { maxResultBytes: 400 })).toThrow(
      'Connector "c" maxResultBytes must be a whole number of bytes >= 1',
    );
  });
});

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

describe("mcp-mode content size guard", () => {
  function downstream(content: unknown[]): Connector {
    return connectorWith({
      id: "down",
      kind: "mcp",
      description: "Downstream MCP",
      tools: [
        {
          name: "fetch",
          description: "Return canned content",
          annotations: { readOnlyHint: true },
        },
      ],
      call: async () => ({ content }),
    });
  }

  function metaTools(content: unknown[], maxResultBytes?: number) {
    return createMetaTools(
      makeRegistry([downstream(content)], maxResultBytes !== undefined ? { maxResultBytes } : {}),
      BASE,
    );
  }

  function envelope(content: unknown[]): string {
    return JSON.stringify(content);
  }

  interface Notice {
    truncated: boolean;
    resultId: string;
    totalBytes: number;
  }

  it("measures the envelope it truncates, not just the text inside it", async () => {
    const content = Array.from({ length: 12 }, (_, i) => ({
      type: "text",
      text: `block-${i}`.padEnd(20, "x"),
    }));
    const full = envelope(content);
    const textOnly = content.reduce((n, b) => n + byteLength(b.text), 0);
    const cap = 300;
    expect(textOnly).toBeLessThan(cap);
    expect(byteLength(full)).toBeGreaterThan(cap);

    const result = await metaTools(content, cap).callTool({
      address: "down.fetch",
    });
    const lines = required(result.content[0]).text.split("\n");
    const notice = JSON.parse(required(lines[0])) as Notice;
    const head = lines.slice(1).join("\n");
    expect(notice.truncated).toBe(true);
    expect(notice.totalBytes).toBe(byteLength(full));
    expect(head).toBe(
      content
        .map((b) => b.text)
        .join("\n")
        .slice(0, cap),
    );
    expect(byteLength(head)).toBeLessThanOrEqual(cap);
  });
});

describe("connecta.result offset validation and alignment", () => {
  const EMOJI_PAYLOAD = "aa😀bb";
  const EMOJI_FULL = JSON.stringify(EMOJI_PAYLOAD);
  const EMOJI_START = 3;

  async function stashEmoji(): Promise<{
    mt: ReturnType<typeof createMetaTools>;
    resultId: string;
  }> {
    const conn = api("mb", {
      description: "Multibyte",
      tools: [
        {
          name: "get",
          description: "unicode",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
          handler: () => EMOJI_PAYLOAD,
        },
      ],
    });
    const mt = createMetaTools(makeRegistry([conn], { maxResultBytes: 9 }), BASE);
    const call = await mt.callTool({ address: "mb.get" });
    const lines = required(call.content[0]).text.split("\n");
    const notice = JSON.parse(required(lines[0])) as { resultId: string };
    return { mt, resultId: notice.resultId };
  }

  it.each([-50, Number.NaN])("rejects in-process offset %s", async (offset) => {
    const { mt, resultId } = await stashEmoji();
    const result = await mt.readResult({ id: resultId, offset });
    expect(result.isError, `offset ${String(offset)}`).toBe(true);
    expect(required(result.content[0]).text).toContain("Invalid offset");
  });

  it.each([5])("aligns offset %s landing inside a character", async (requested) => {
    const { mt, resultId } = await stashEmoji();
    const page = pageOf(await mt.readResult({ id: resultId, offset: requested, maxBytes: 100 }));
    expect(page.text, `offset ${requested}`).not.toContain("�");
    expect(page.offset, `offset ${requested}`).toBe(EMOJI_START);
    expect(page.text).toBe('😀bb"');
    expect(page.totalBytes).toBe(byteLength(EMOJI_FULL));
  });

  it("serves a whole character when maxBytes is narrower than it", async () => {
    const { mt, resultId } = await stashEmoji();
    const page = pageOf(await mt.readResult({ id: resultId, offset: EMOJI_START, maxBytes: 1 }));
    expect(page).toMatchObject({ offset: EMOJI_START, text: "😀", nextOffset: EMOJI_START + 4 });
  });

  it("pages narrower than a character still reassemble the result with no character served twice", async () => {
    const { mt, resultId } = await stashEmoji();
    const texts: string[] = [];
    for (let page = 0; page < 20; page++) {
      const served = pageOf(await mt.readResult({ id: resultId, page, maxBytes: 1 }));
      texts.push(served.text);
      if (served.nextOffset === undefined) break;
    }
    expect(texts.join("")).toBe(EMOJI_FULL);
  });
});

describe("result handling never repeats a completed call; refusal names and permits stay bounded", () => {
  it.each(["callDestructiveTool"] as const)("keeps %s successful when result storage fails", async (method) => {
    const store = memoryStorage();
    const storage = {
      ...store,
      set: vi.fn(async (key: string, value: string, opts?: { ttlSeconds?: number }) => {
        if (key.includes("result:")) throw new Error("KV PUT failed: 503 Service Temporarily Unavailable secret");
        await store.set(key, value, opts);
      }),
    };
    const warn = vi.fn();
    const call = vi.fn(async () => "x".repeat(4_000));
    const connector = connectorWith({
      id: "large",
      kind: "api",
      tools: [{ name: "read", annotations: { readOnlyHint: false } }],
      call,
    });
    const target = activitySink();
    const mt = createMetaTools(
      makeRegistry([connector], { storage, maxResultBytes: 1_000, logger: { ...silentLogger, warn } }),
      BASE,
      { readOnly: false, activity: target.activity },
    );
    for (const resultMode of ["mcp", "value"] as const) {
      const result = await mt[method]({ address: "large.read", resultMode });
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result)).toContain("Paging is unavailable");
      expect(JSON.stringify(result)).not.toContain("resultId");
      expect(JSON.stringify(result)).not.toContain("KV PUT");
      if (resultMode === "value") expect(textOf(result)).toMatchObject({ ok: true });
    }
    expect(call).toHaveBeenCalledTimes(2);
    expect(target.events).toHaveLength(2);
    expect(target.events.every((event) => event.outcome === "success")).toBe(true);
    expect(warn.mock.calls.filter(([line]) => line === "[connecta] result paging unavailable")).toHaveLength(2);
  });

  it("never retries result processing after a completed downstream call", async () => {
    const reg = makeRegistry([calcConnector]);
    const outcome = await new InvocationService(reg, new CatalogService(reg, BASE)).invoke(
      "calc.add",
      { a: 1, b: 2 },
      {
        source: "call_tool",
        processResult: () => {
          throw new Error("503 temporarily unavailable secret");
        },
      },
    );
    expect(outcome).toMatchObject({ ok: false, error: { code: "result_processing_failed", retryable: false } });
    expect(JSON.stringify(outcome)).toContain("Do not repeat the call to recover its result.");
    expect(JSON.stringify(outcome)).not.toContain("secret");
  });

  it("guards synthesized structured text and preserves existing text", async () => {
    let nativeText = false;
    const connector = connectorWith({
      id: "remote",
      kind: "mcp",
      tools: [{ name: "read", annotations: { readOnlyHint: true } }],
      call: async () => ({
        content: nativeText
          ? [{ type: "text", text: "native" }]
          : [{ type: "image", data: "AA==", mimeType: "image/png" }],
        structuredContent: { large: "x".repeat(4_000) },
      }),
    });
    const mt = createMetaTools(makeRegistry([connector], { maxResultBytes: 1_000 }), BASE);
    const result = await mt.callTool({ address: "remote.read" });
    expect(JSON.stringify(result)).toContain("resultId");
    expect(JSON.stringify(result).length).toBeLessThan(2_000);
    nativeText = true;
    expect((await mt.callTool({ address: "remote.read" })).content).toEqual([{ type: "text", text: "native" }]);
  });

  it.each(["result", "authorization", "search"])("bounds caller-authored %s names in refusals", async (kind) => {
    const mt = createMetaTools(makeRegistry([calcConnector], { maxResultBytes: 1_000 }), BASE);
    const huge = "x".repeat(50_000);
    const result = await (kind === "result"
      ? mt.readResult({ id: huge })
      : kind === "authorization"
        ? mt.authorizeConnector({ connector: huge })
        : mt.searchTools({ query: "read", connector: huge }));
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThan(1_000);
    expect(result.isError).toBe(true);
  });

  it.each(["admission", "connector"])("releases the permit when the deadline expires during %s", async (stage) => {
    vi.useFakeTimers();
    try {
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const call = vi.fn(() => {
        enter();
        return new Promise(() => {});
      });
      const connector = connectorWith({
        id: "limited",
        kind: "api",
        callAdmission: { rules: [{ maxConcurrency: 1 }] },
        tools: [{ name: "read", annotations: { readOnlyHint: true } }],
        call,
      });
      const reg = makeRegistry([connector]);
      const held = stage === "admission" ? await reg.admitCall("limited", { toolName: "read", args: {} }) : undefined;
      if (stage === "admission") {
        const admit = reg.admitCall.bind(reg);
        vi.spyOn(reg, "admitCall").mockImplementation((...args) => {
          const pendingPermit = admit(...args);
          enter();
          return pendingPermit;
        });
      }
      const pending = createMetaTools(reg, BASE).callTool({
        address: "limited.read",
        timeoutMs: 100,
        resultMode: "value",
      });
      await entered;
      await vi.advanceTimersByTimeAsync(100);
      expect(textOf(await pending)).toMatchObject({
        ok: false,
        error: { code: "timeout" },
      });
      held?.release();
      expect(reg.callAdmissionSnapshot().limited).toMatchObject({
        active: 0,
        queued: 0,
      });
      expect(call).toHaveBeenCalledTimes(stage === "admission" ? 0 : 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("bounded result stash", () => {
  const notice = (result: { content: { text: string }[] }) =>
    JSON.parse(required(required(result.content[0]).text.split("\n")[0]));

  it.each([{ maxStashEntries: 1 }])(
    "reserves capacity across subjects before concurrent writes finish: %j",
    async (results) => {
      const storage = memoryStorage();
      let entered!: () => void;
      let release!: () => void;
      const writing = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const root = new Registry([capped("large", 100)], {
        logger: silentLogger,
        results,
        storage: {
          ...storage,
          async set(key, value, options) {
            if (key.startsWith("subject:a:result:")) {
              entered();
              await gate;
            }
            await storage.set(key, value, options);
          },
        },
      });
      const first = createMetaTools(root.scoped({ connectorIds: "all", subjectKey: "a" }), BASE).callTool({
        address: "large.big",
      });
      await writing;
      try {
        const second = await createMetaTools(root.scoped({ connectorIds: "all", subjectKey: "b" }), BASE).callTool({
          address: "large.big",
        });
        expect(notice(second)).not.toHaveProperty("resultId");
      } finally {
        release();
      }
      expect(notice(await first)).toHaveProperty("resultId");
      expect(notice(await createMetaTools(root, BASE).callTool({ address: "large.big" }))).not.toHaveProperty(
        "resultId",
      );
    },
  );

  it.each([
    { case: "outlasts its deadline", delayMs: 25_000, chunks: ["h", "a", "b", "c"], ttlSeconds: 60 },
    { case: "exceeds the 30-second write budget", delayMs: 31_000, chunks: ["h"], ttlSeconds: 900 },
  ])("fails a stash that $case and releases its charge", async ({ delayMs, chunks, ttlSeconds }) => {
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const inner = memoryStorage();
    const root = new Registry([], {
      logger: silentLogger,
      results: { maxStashEntries: 1 },

      storage: {
        ...inner,
        async set(key, value, options) {
          clock += delayMs;
          await inner.set(key, value, options);
        },
      },
    });
    try {
      expect(await root.stashResult("slow", chunks, ttlSeconds)).toBe(false);
      expect(await inner.list("results:")).toEqual([]);
      expect(await inner.get("result-stash:v1:ledger")).toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  it("books every simultaneous claim the ledger has room for, and refuses only past capacity", async () => {
    const storage = memoryStorage();
    const isolates = Array.from(
      { length: 5 },
      () =>
        new Registry([], {
          logger: silentLogger,
          results: { maxStashEntries: 64 },

          storage,
        }),
    );
    const accepted = await Promise.all(
      Array.from({ length: 65 }, (_, index) =>
        isolates[index % isolates.length]!.stashResult(`claim-${index}`, ["x"], 900),
      ),
    );
    expect(accepted.filter(Boolean)).toHaveLength(64);
    expect(JSON.parse((await storage.get("result-stash:v1:ledger")) ?? "null").entries).toHaveLength(64);
    expect(await storage.list("results:result:")).toHaveLength(64);
  });

  it("INV-7: retains a rejected write's finite charge even after successful deletion", async () => {
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const storage = memoryStorage();
    let failWrite = true;
    let failDelete = true;
    const root = new Registry([capped("large", 100)], {
      logger: silentLogger,
      results: { maxStashEntries: 1 },
      storage: {
        ...storage,
        async set(key, value, options) {
          await storage.set(key, value, options);
          if (key.includes("result:") && failWrite) {
            failWrite = false;
            throw new Error("write failed after persisting");
          }
        },
        async delete(key) {
          if (key.includes("result:") && failDelete) throw new Error("delete unavailable");
          await storage.delete(key);
        },
      },
    });
    const call = () => createMetaTools(root, BASE).callTool({ address: "large.big" });
    expect(notice(await call())).not.toHaveProperty("resultId");
    expect(await storage.list("results:result:")).toHaveLength(1);
    expect(notice(await call())).not.toHaveProperty("resultId");
    failDelete = false;
    failWrite = true;
    await storage.delete("result-stash:v1:ledger");
    for (const key of await storage.list("results:")) await storage.delete(key);
    expect(notice(await call())).not.toHaveProperty("resultId");
    expect(await storage.list("results:result:")).toEqual([]);
    expect(notice(await call())).not.toHaveProperty("resultId");
    clock += 930_001;
    expect(notice(await call())).toHaveProperty("resultId");
    now.mockRestore();
  });

  it("reads the same bytes for one page whatever the stored result's size", async () => {
    const pageRead = async (repeats: number) => {
      const payload = "aé界😀".repeat(repeats);
      const inner = memoryStorage();
      let chars = 0;
      const storage = {
        ...inner,
        async get(key: string) {
          const value = await inner.get(key);
          chars += value?.length ?? 0;
          return value;
        },
      };
      const connector = connectorWith({
        id: "large",
        kind: "api",
        tools: [{ name: "read", annotations: { readOnlyHint: true } }],
        call: async () => payload,
      });
      const root = makeRegistry([connector], { maxResultBytes: 100, storage });
      const id = notice(await createMetaTools(root, BASE).callTool({ address: "large.read" })).resultId;
      expect((await inner.list!("results:result:")).length).toBeLessThanOrEqual(33);
      chars = 0;
      const page = pageOf(await createMetaTools(root, BASE).readResult({ id, offset: 100_001, maxBytes: 1024 }));
      expect(page.totalBytes).toBe(repeats * 10 + 2);
      expect(page.text.startsWith("aé界😀")).toBe(true);
      expect(page.text).not.toContain("�");
      return { chars, text: page.text };
    };
    const small = await pageRead(30_000);
    const large = await pageRead(120_000);
    expect(large.text).toBe(small.text);
    expect(large.chars - small.chars).toBeLessThan(8);
    expect(large.chars).toBeLessThan(200_000);
  });

  it("INV-3 INV-4: refuses a bound stash written under an older envelope version", async () => {
    const storage = memoryStorage();
    const conn = api("big", {
      description: "Large reads",
      tools: [
        {
          name: "get",
          description: "Read a large value",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
          handler: () => "x".repeat(5_000),
        },
      ],
    });
    const bound = createMetaTools(makeRegistry([conn], { storage, maxResultBytes: 1_000 }), BASE);
    const text = required((await bound.callTool({ address: "big.get" })).content[0]).text;
    const { resultId } = JSON.parse(text.slice(0, text.indexOf("\n"))) as { resultId: string };
    expect((await bound.readResult({ id: resultId, offset: 0 })).isError).toBeFalsy();
    const key = `results:result:${resultId}`;
    const current = required((await storage.get(key)) ?? undefined);
    expect(current.startsWith("connecta-result-v4:")).toBe(true);
    await storage.set(key, current.replace("connecta-result-v4:", "connecta-result-v3:"));
    const page = await bound.readResult({ id: resultId, offset: 0 });
    expect(page.isError).toBe(true);
    expect(page.structuredContent).toMatchObject({ error: { code: "not_found" } });
  });

  it("answers a result store that throws as retryable unavailable, apart from an id that is gone", async () => {
    let failing = false;
    const inner = memoryStorage();
    const storage = new Proxy(inner, {
      get(target, name, receiver) {
        const member = Reflect.get(target, name, receiver) as unknown;
        if (name !== "get" || typeof member !== "function") return member;
        return (key: string) => {
          if (failing) throw new Error("store offline");
          return Reflect.apply(member, target, [key]) as unknown;
        };
      },
    });
    const conn = api("big", {
      description: "Large reads",
      tools: [
        {
          name: "get",
          description: "Read a large value",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
          handler: () => "x".repeat(5_000),
        },
      ],
    });
    const mt = createMetaTools(makeRegistry([conn], { storage, maxResultBytes: 1_000 }), BASE);
    const text = required((await mt.callTool({ address: "big.get" })).content[0]).text;
    const { resultId } = JSON.parse(text.slice(0, text.indexOf("\n"))) as { resultId: string };
    failing = true;
    const page = await mt.readResult({ id: resultId, offset: 0 });
    expect(page.isError).toBe(true);
    expect(page.structuredContent).toMatchObject({ error: { code: "unavailable", retryable: true } });
    failing = false;
    const gone = await mt.readResult({ id: "00000000-0000-4000-8000-000000000000", offset: 0 });
    expect(gone.structuredContent).toMatchObject({ error: { code: "not_found" } });
  });

  it("INV-7: answers a page cancelled during its storage read as cancelled, even when the read then finds nothing", async () => {
    let hold: Promise<void> | undefined;
    let entered: (() => void) | undefined;
    const inner = memoryStorage();
    const storage = new Proxy(inner, {
      get(target, name, receiver) {
        const member = Reflect.get(target, name, receiver) as unknown;
        if (name !== "get" || typeof member !== "function") return member;
        return async (key: string) => {
          const value = (await Reflect.apply(member, target, [key])) as unknown;
          entered?.();
          if (hold) await hold;
          return value;
        };
      },
    });
    const conn = api("big", {
      description: "Large reads",
      tools: [
        {
          name: "get",
          description: "Read a large value",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
          handler: () => "x".repeat(5_000),
        },
      ],
    });
    const mt = createMetaTools(makeRegistry([conn], { storage, maxResultBytes: 1_000 }), BASE);
    const text = required((await mt.callTool({ address: "big.get" })).content[0]).text;
    const { resultId } = JSON.parse(text.slice(0, text.indexOf("\n"))) as { resultId: string };
    for (const id of [resultId, "00000000-0000-4000-8000-000000000000"]) {
      let release!: () => void;
      hold = new Promise((resolve) => (release = resolve));
      const reading = new Promise<void>((resolve) => (entered = resolve));
      const cancel = new AbortController();
      const page = mt.readResult({ id, offset: 0 }, { signal: cancel.signal });
      await reading;
      cancel.abort(new Error("caller left"));
      release();
      await expect(page, id).rejects.toThrow("caller left");
    }
  });

  it("refuses a range whose chunk expired under its header as not_found, with no filler bytes", async () => {
    const storage = memoryStorage();
    const conn = api("big", {
      description: "Large reads",
      tools: [
        {
          name: "get",
          description: "Read a large value",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
          handler: () => "x".repeat(150_000),
        },
      ],
    });
    const mt = createMetaTools(makeRegistry([conn], { storage, maxResultBytes: 1_000 }), BASE);
    const text = required((await mt.callTool({ address: "big.get" })).content[0]).text;
    const { resultId } = JSON.parse(text.slice(0, text.indexOf("\n"))) as { resultId: string };
    await storage.delete(`results:result:${resultId}#2`);
    expect((await mt.readResult({ id: resultId, offset: 0, maxBytes: 100 })).isError).toBeFalsy();
    const page = await mt.readResult({ id: resultId, offset: 100_000, maxBytes: 100 });
    expect(page.isError).toBe(true);
    expect(page.structuredContent).toMatchObject({ error: { code: "not_found" } });
    expect(JSON.stringify(page)).not.toContain("\\u0000");
  });

  it("INV-3 INV-4: refuses pre-binding stashes after an upgrade", async () => {
    const stashed = JSON.stringify("aé界😀".repeat(400));
    const bytes = new TextEncoder().encode(stashed);
    const storage = memoryStorage();
    await storage.set(
      "results:result:inline",
      `connecta-result-v1:${bytes.length}:${btoa(String.fromCharCode(...bytes))}`,
    );
    await storage.set("results:result:raw", stashed);
    const mt = createMetaTools(makeRegistry([calcConnector], { storage }), BASE);
    for (const id of ["inline", "raw"]) {
      const page = await mt.readResult({ id, offset: 0, maxBytes: 777 });
      expect(page.isError).toBe(true);
      expect(JSON.stringify(page)).not.toContain(stashed);
    }
  });
});

describe("stash ledger at exact storage time", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  stashLedgerContract(async () => ({ storage: memoryStorage() }));
});

describe("truncated results lead with their connecta.result handle", () => {
  const JSON_LINES = Array.from({ length: 400 }, (_, i) =>
    JSON.stringify({
      ts: `2026-09-16T00:${String(i % 60).padStart(2, "0")}:00Z`,
      actor: `user${i}@example.com`,
      action: "login",
    }),
  ).join("\n");

  function downstream(content: unknown[], readOnly: boolean): Connector {
    return connectorWith({
      id: "down",
      kind: "mcp",
      tools: [{ name: "run", annotations: { readOnlyHint: readOnly } }],
      call: async () => ({ content }),
    });
  }

  interface LeadingNotice {
    truncated: true;
    resultId: string;
    totalBytes: number;
    nextOffset: number;
    nextAction: { tool: string; arguments: { code: string } };
    hint: string;
  }

  function lead(result: { content: { text: string }[] }): { notice: LeadingNotice; preview: string } {
    expect(result.content).toHaveLength(1);
    const text = required(result.content[0]).text;
    const newline = text.indexOf("\n");
    expect(newline).toBeGreaterThan(0);
    return {
      notice: JSON.parse(text.slice(0, newline)) as LeadingNotice,
      preview: text.slice(newline + 1),
    };
  }

  it.each(["api-value", "mcp-blocks"] as const)(
    "INV-2 INV-9: a read-only endpoint refuses a %s write before dispatch, leaving nothing to page",
    async (mode) => {
      const store = memoryStorage();
      const stashKeys: string[] = [];
      const storage = {
        ...store,
        set: async (key: string, value: string, options?: { ttlSeconds?: number }) => {
          if (key.includes("result:") || key.includes("result-stash:")) stashKeys.push(key);
          await store.set(key, value, options);
        },
      };
      const { activity, events } = activitySink();
      let calls = 0;
      const connector = connectorWith({
        id: "down",
        kind: mode.startsWith("mcp") ? "mcp" : "api",
        tools: [{ name: "run", annotations: { readOnlyHint: false } }],
        call: async () => {
          calls++;
          return mode === "mcp-blocks"
            ? { content: [{ type: "image", mimeType: "image/png", data: "a".repeat(3000) }] }
            : mode.startsWith("mcp")
              ? { content: [{ type: "text", text: JSON_LINES }] }
              : JSON_LINES;
        },
      });
      const mt = createMetaTools(makeRegistry([connector], { storage, maxResultBytes: 1000 }), BASE, {
        readOnly: true,
        activity,
      });
      const result = await mt.callDestructiveTool({
        address: "down.run",
        resultMode: mode.endsWith("value") ? "value" : "mcp",
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: { code: "read_only_endpoint", retryable: false } });
      expect(JSON.stringify(result)).not.toContain("connecta.result");
      expect(JSON.stringify(result)).not.toContain("call_destructive_tool");
      expect(stashKeys).toEqual([]);
      expect(calls).toBe(0);
      expect(events).toMatchObject([{ outcome: "error", errorCode: "read_only_endpoint" }]);
    },
  );

  it.each([["callDestructiveTool", false]] as const)(
    "keeps the %s handle inside the first 2,000 characters of JSON.stringify(content, null, 2) that Claude Code still shows",
    async (method, readOnly) => {
      const mt = createMetaTools(
        makeRegistry([downstream([{ type: "text", text: JSON_LINES }], readOnly)], { maxResultBytes: 10_000 }),
        BASE,
        { readOnly: false },
      );
      const result = await mt[method]({ address: "down.run" });
      const { notice } = lead(result);
      const shown = JSON.stringify(result.content, null, 2).slice(0, 2_000);
      expect(shown).toContain(notice.resultId);
      expect(shown).toContain("connecta.result");
      expect(shown).toContain(String(notice.totalBytes));
    },
  );

  it("tells a write's caller that the call already ran and must not be repeated", async () => {
    const mt = createMetaTools(
      makeRegistry([downstream([{ type: "text", text: JSON_LINES }], false)], { maxResultBytes: 1_000 }),
      BASE,
      { readOnly: false },
    );
    const { notice } = lead(await mt.callDestructiveTool({ address: "down.run", reason: "export" }));
    expect(notice.hint).toMatch(/already ran/i);
    expect(notice.hint).toMatch(/do not (call|repeat|run)/i);
    expect(notice.hint).toContain("connecta.result");
    const value = textOf(
      await mt.callDestructiveTool({ address: "down.run", reason: "export", resultMode: "value" }),
    ) as { data: LeadingNotice };
    expect(value.data.hint).toMatch(/already ran/i);

    const read = createMetaTools(
      makeRegistry([downstream([{ type: "text", text: JSON_LINES }], true)], { maxResultBytes: 1_000 }),
      BASE,
      { readOnly: false },
    );
    const { notice: readNotice } = lead(await read.callTool({ address: "down.run" }));
    expect(readNotice.hint).not.toMatch(/already ran/i);
    expect(readNotice.hint).toContain("connecta.result");
  });
});

describe("connecta.result pages raw text, clamped to the result's cap", () => {
  const LINES = Array.from({ length: 300 }, (_, i) =>
    JSON.stringify({
      ts: `2026-09-16T00:00:${String(i % 60).padStart(2, "0")}Z`,
      actor: `user${i}@example.com`,
      note: 'says "hi"',
    }),
  ).join("\n");

  function mcpText(id: string, content: unknown[], maxResultBytes?: number): Connector {
    return connectorWith({
      id,
      kind: "mcp",
      ...(maxResultBytes !== undefined ? { maxResultBytes } : {}),
      tools: [{ name: "run", annotations: { readOnlyHint: true } }],
      call: async () => ({ content }),
    });
  }

  interface PageHeader {
    resultId: string;
    offset: number;
    bytes: number;
    totalBytes: number;
    hasMore: boolean;
    nextOffset?: number;
  }

  function rawPage(result: { content: { text: string }[]; isError?: boolean }): {
    header: PageHeader;
    body: string;
    whole: string;
  } {
    expect(result.isError).toBeFalsy();
    expect(result.content).toHaveLength(1);
    const whole = required(result.content[0]).text;
    const newline = whole.indexOf("\n");
    expect(newline).toBeGreaterThan(0);
    return { header: JSON.parse(whole.slice(0, newline)) as PageHeader, body: whole.slice(newline + 1), whole };
  }

  async function truncatedId(
    mt: ReturnType<typeof createMetaTools>,
    address: string,
  ): Promise<{ id: string; next: number }> {
    const text = required((await mt.callTool({ address })).content[0]).text;
    const notice = JSON.parse(text.slice(0, text.indexOf("\n"))) as { resultId: string; nextOffset: number };
    return { id: notice.resultId, next: notice.nextOffset };
  }

  it("returns a header line then the raw page text, never JSON-escaped", async () => {
    const mt = createMetaTools(
      makeRegistry([mcpText("down", [{ type: "text", text: LINES }])], { maxResultBytes: 1_000 }),
      BASE,
    );
    const { id, next } = await truncatedId(mt, "down.run");
    const { header, body } = rawPage(await mt.readResult({ id, offset: next }));
    expect(body).toBe(LINES.slice(1_000, 2_000));
    expect(body).not.toContain('\\"ts\\"');
    expect(header).toEqual({
      resultId: id,
      offset: 1_000,
      bytes: 1_000,
      totalBytes: byteLength(LINES),
      hasMore: true,
      nextOffset: 2_000,
    });
  });

  it("serves a leading U+FEFF as page data", async () => {
    const text = `﻿${LINES}`;
    const mt = createMetaTools(
      makeRegistry([mcpText("down", [{ type: "text", text }])], { maxResultBytes: 1_000 }),
      BASE,
    );
    const { id } = await truncatedId(mt, "down.run");
    const { header, body } = rawPage(await mt.readResult({ id, offset: 0 }));
    expect(body.startsWith("﻿")).toBe(true);
    expect(body).toBe(text.slice(0, body.length));
    expect(header).toMatchObject({ offset: 0, bytes: byteLength(body) });
  });

  it("reports the last page with hasMore false and no next action", async () => {
    const mt = createMetaTools(
      makeRegistry([mcpText("down", [{ type: "text", text: LINES }])], { maxResultBytes: 1_000 }),
      BASE,
    );
    const { id } = await truncatedId(mt, "down.run");
    const total = byteLength(LINES);
    const { header, body } = rawPage(await mt.readResult({ id, offset: total - 10 }));
    expect(body).toBe(LINES.slice(-10));
    expect(header).toMatchObject({ offset: total - 10, bytes: 10, totalBytes: total, hasMore: false });
    expect(header).not.toHaveProperty("nextAction");
  });

  it("pages at the connector's own cap, not the deployment's", async () => {
    const mt = createMetaTools(
      makeRegistry([mcpText("wide", [{ type: "text", text: LINES }], 3_000)], { maxResultBytes: 1_000 }),
      BASE,
    );
    const { id, next } = await truncatedId(mt, "wide.run");
    expect(next).toBe(3_000);
    for (const maxBytes of [undefined, 9_999]) {
      const { header } = rawPage(await mt.readResult({ id, offset: next, ...(maxBytes ? { maxBytes } : {}) }));
      expect(header.bytes, `maxBytes ${String(maxBytes)}`).toBe(3_000);
    }
  });

  it.each(["value"] as const)(
    "bounds an unpageable %s-mode truncation by the cap plus a small header",
    async (resultMode) => {
      const store = memoryStorage();
      const storage = {
        ...store,
        set: async (key: string, value: string, opts?: { ttlSeconds?: number }) => {
          if (key.includes("result:")) throw new Error("stash down");
          await store.set(key, value, opts);
        },
      };
      const cap = 1_000;
      const connector = connectorWith({
        id: "api",
        kind: "api",
        tools: [{ name: "read", annotations: { readOnlyHint: true } }],
        call: async () => LINES,
      });
      const mt = createMetaTools(makeRegistry([connector], { storage, maxResultBytes: cap }), BASE);
      const result = await mt.callTool({ address: "api.read", resultMode });
      expect(JSON.stringify(result)).toContain("Paging is unavailable");
      expect(byteLength(required(result.content[0]).text)).toBeLessThanOrEqual(cap + 400);
    },
  );

  it("INV-3 INV-4: refuses an entry stashed before authority was recorded", async () => {
    const stashed = LINES.slice(0, 3_000);
    const bytes = new TextEncoder().encode(stashed);
    const storage = memoryStorage();
    await storage.set(
      "results:result:old",
      `connecta-result-v2:${bytes.length}:49152:${btoa(String.fromCharCode(...bytes))}`,
    );
    const mt = createMetaTools(makeRegistry([calcConnector], { storage, maxResultBytes: 1_000 }), BASE);
    const page = await mt.readResult({ id: "old", offset: 0, maxBytes: 5_000 });
    expect(page.isError).toBe(true);
    expect(JSON.stringify(page)).not.toContain(stashed);
  });
});

describe("previews of reads over the cap", () => {
  const rows = (count: number, pad = "") =>
    Array.from({ length: count }, (_, id) => ({ id: `row_${id}`, email: `person${id}@example.com`, pad, off: false }));

  function reading(value: unknown, overrides: Partial<Connector> = {}, classification: "read" | "write" = "read") {
    return {
      id: "crm",
      kind: "api",
      async listTools() {
        return [{ name: "list", annotations: { readOnlyHint: classification === "read" } }];
      },
      async callTool() {
        return value;
      },
      ...overrides,
    } as Connector;
  }
  const direct = (
    connector: Connector,
    options: Parameters<typeof createMetaTools>[2] = { programTool: "execute_code" },
    registryOptions: Parameters<typeof makeRegistry>[1] = {},
  ) => createMetaTools(makeRegistry([connector], registryOptions), BASE, options);
  const call = async (mt: ReturnType<typeof createMetaTools>, args: Record<string, unknown> = {}) => {
    const result = await mt.callTool({ address: "crm.list", args, ...args });
    const text = result.content.map((block) => (block as { text: string }).text).join("\n");
    const newline = text.indexOf("\n");
    const notice = newline > 0 ? JSON.parse(text.slice(0, newline)) : undefined;
    return { result, text, notice, body: newline > 0 ? text.slice(newline + 1) : text };
  };
  async function paged(mt: ReturnType<typeof createMetaTools>, id: string): Promise<string> {
    let text = "";
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page = pageOf(await mt.readResult({ id, offset }));
      text += page.text;
      offset = page.nextOffset;
    }
    return text;
  }
  function expectSubset(view: unknown, original: unknown, path = "$"): void {
    if (Array.isArray(view)) {
      expect(Array.isArray(original), path).toBe(true);
      view.forEach((item, index) => expectSubset(item, (original as unknown[])[index], `${path}[${index}]`));
    } else if (view && typeof view === "object") {
      for (const [key, child] of Object.entries(view)) {
        expect(Object.hasOwn(original as object, key), `${path}.${key}`).toBe(true);
        expectSubset(child, (original as Record<string, unknown>)[key], `${path}.${key}`);
      }
    } else expect(view, path).toBe(original);
  }
  const textBlock = (text: string, extra: object = {}) =>
    reading(undefined, {
      kind: "mcp",
      async callTool() {
        return { content: [{ type: "text", text, ...extra }] };
      },
    });
  const expectFirstBytes = (seen: Awaited<ReturnType<typeof call>>, whole: string, cap = 24_000) => {
    expect(seen.notice).toMatchObject({ truncated: true, nextOffset: cap, nextAction: { tool: "execute_code" } });
    expect(seen.notice).not.toHaveProperty("rows");
    expect(seen.notice).not.toHaveProperty("text");
    expect(seen.body).toBe(whole.slice(0, cap));
  };

  it("shows rows in the result's own shape, says which, and retains the result unchanged", async () => {
    const value = { items: rows(1_000), has_more: false, total: 0, warnings: [], next: null, format: "x" };
    const mt = direct(reading(value));
    const { result, notice, body } = await call(mt);
    const serialized = JSON.stringify(value);
    expect(Object.keys(notice)).toEqual([
      "truncated",
      "resultId",
      "totalBytes",
      "rows",
      "hint",
      "nextOffset",
      "nextAction",
    ]);
    expect(notice).toMatchObject({
      truncated: true,
      totalBytes: new TextEncoder().encode(serialized).length,
      rows: { path: "items", count: 1_000, keys: ["id", "email", "pad", "off"] },
      nextOffset: 0,
      nextAction: { tool: "execute_code" },
    });
    const count = notice.rows.shown;
    expect(notice.hint).toContain(
      `Sample only: rows 1-${count} of 1000 at items follow, in the result's own shape, with every value outside the list; the other ${1_000 - count} are not shown.`,
    );
    expect(notice.nextAction.arguments.code).toContain(`connecta.result(${JSON.stringify(notice.resultId)}`);
    expect(notice.nextAction.arguments.code).toContain("JSON.parse(text).items");
    const shown = JSON.parse(body);
    expect(shown.items).toHaveLength(count);
    expect(new TextEncoder().encode(JSON.stringify(shown.items)).length).toBeLessThanOrEqual(1_501);
    expect(shown).toEqual({ ...value, items: value.items.slice(0, count) });
    expect(shown.items[0].off).toBe(false);
    expectSubset(shown, value);
    expect(await paged(mt, notice.resultId)).toBe(serialized);
    expect(result._meta).toEqual({ "dev.connecta/format": "json" });
  });

  it("states the fallback when the program is refused, and names the surface's program tool once", async () => {
    const { notice } = await call(direct(reading({ items: rows(1_000) })));
    expect(notice.hint).toContain("If execute_code is refused or unavailable, the rest can't be read here");
    expect(notice.hint).toContain("narrow this read with its own filter, limit or fields arguments");
    expect(notice.hint).toContain("say what was not read");
    const named = await call(direct(reading({ items: rows(1_000) }), { programTool: "run_program" }));
    expect(named.notice.nextAction.tool).toBe("run_program");
    expect(named.notice.hint).toContain("run nextAction in run_program");
    expect(named.notice.hint).toContain("If run_program is refused");
    expect(named.notice.hint).not.toContain("execute_code is refused");
  });

  it("returns every result at or under the cap whole, with nothing stashed", async () => {
    const retained = async (storage: KVStorage) => (await storage.list("")).filter((key) => key.includes("result:"));
    for (const cap of [24_000, 8_000]) {
      const list = JSON.stringify({ items: rows(Math.floor(cap / 100)) });
      for (const text of [list, list.padEnd(cap), "x".repeat(cap)]) {
        expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(cap);
        const storage = memoryStorage();
        const seen = await call(direct(textBlock(text), undefined, { storage, maxResultBytes: cap }));
        expect(seen.text).toBe(text);
        expect(seen.notice).toBeUndefined();
        expect(await retained(storage)).toEqual([]);
      }
      const storage = memoryStorage();
      const over = await call(direct(textBlock("x".repeat(cap + 1)), undefined, { storage, maxResultBytes: cap }));
      expect(over.notice.text).toBeDefined();
      expect(await retained(storage)).not.toEqual([]);
    }
  });

  it("previews a lone MCP text block and pages its exact text", async () => {
    const text = JSON.stringify({ data: { rows: rows(600) } }, null, 1);
    const mt = direct(textBlock(text));
    const { notice, body } = await call(mt);
    expect(notice.rows).toMatchObject({ path: "data.rows", count: 600 });
    expect(notice.nextAction.arguments.code).toContain("JSON.parse(text).data.rows");
    expectSubset(JSON.parse(body), JSON.parse(text));
    expect(await paged(mt, notice.resultId)).toBe(text);
  });

  it.each([
    ["a list deeper than three keys", { a: { b: { c: { d: rows(1_000) } } } }],
    ["fewer than three rows", { items: rows(2, "x".repeat(20_000)) }],
    ["a list under half the bytes", { items: rows(10), body: "x".repeat(30_000) }],
    ["too much outside the list", { items: rows(1_000), about: "x".repeat(1_100) }],
    ["a document", { title: "t", body: "x".repeat(30_000) }],
    ["a list of scalars", { ids: Array.from({ length: 8_000 }, (_, index) => index) }],
    ["rows mixed with scalars", { items: [...rows(1_000), 1] }],
    ["a first row too wide to show", { items: rows(10, "x".repeat(3_000)) }],
  ])("keeps the first bytes of %s", async (_, value) => {
    expectFirstBytes(await call(direct(reading(value))), JSON.stringify(value));
  });

  it("finds a list three keys down and reads keys a path cannot spell", async () => {
    const value = { "a.b": { c: { d: rows(1_000) } } };
    const { notice, body } = await call(direct(reading(value)));
    expect(notice.rows.path).toBe('["a.b"].c.d');
    expect(notice.nextAction.arguments.code).toContain('JSON.parse(text)["a.b"].c.d');
    expectSubset(JSON.parse(body), value);
  });

  it("shows a non-empty first row and says it is the only one", async () => {
    const { notice, body } = await call(direct(reading({ items: rows(20, "x".repeat(2_000)) })));
    expect(notice.rows.shown).toBe(1);
    expect(notice.hint).toContain("Sample only: row 1 of 20 at items follow");
    expect(JSON.parse(body).items).toHaveLength(1);
    const empty = { items: [], about: "x".repeat(30_000) };
    expectFirstBytes(await call(direct(reading(empty))), JSON.stringify(empty));
  });

  describe("numbers parsing would change decline the view", () => {
    const list = JSON.stringify(rows(1_000));
    it.each([
      ["an integer past 2^53, outside the list", `{"items":${list},"exact":9007199254740993}`],
      ["scientific notation, outside the list", `{"items":${list},"exact":9.007199254740993e15}`],
      ["a capital exponent with a sign", `{"items":${list},"exact":9.007199254740993E+15}`],
      ["a long fraction", `{"items":${list},"ratio":0.12345678901234567890123}`],
      ["a value past the double range", `{"items":${list},"limit":1e999}`],
      ["a value below the double range", `{"items":${list},"limit":1e-999}`],
      ["negative zero", `{"items":${list},"delta":-0}`],
      ["inside the shown rows", `{"items":[{"id":9.007199254740993e15},${list.slice(1)}}`],
      ["inside a row past the sample", `{"items":[${list.slice(1, -1)},{"id":12345678901234567890}]}`],
      [
        "inside a row past the sample, as an exponent",
        `{"items":[${list.slice(1, -1)},{"id":1.2345678901234567891e3}]}`,
      ],
    ])("%s", async (_, text) => {
      JSON.parse(text);
      expectFirstBytes(await call(direct(textBlock(text))), text);
    });

    it.each([
      ["a long digit run inside a string", `{"items":${list},"note":"9007199254740993e15 1e999"}`],
      ["an escaped quote before digits in a string", `{"items":${list},"note":"\\"9007199254740993"}`],
      ["a whole number spelled with an exponent", `{"items":${list},"limit":1e3}`],
      ["a shortest double", `{"items":${list},"ratio":0.1,"big":1.7976931348623157e308,"tiny":5e-324}`],
      ["trailing zeros", `{"items":${list},"amount":12.50,"count":1.0E+2}`],
      ["2^53 exactly", `{"items":${list},"max":9007199254740992,"same":9.007199254740992e15}`],
    ])("keeps the view for %s, whose value is unchanged", async (_, text) => {
      const { notice, body } = await call(direct(textBlock(text)));
      expect(notice.rows.count).toBe(1_000);
      expectSubset(JSON.parse(body), JSON.parse(text));
    });
  });

  it("shows the line count, head and tail of long text, whole characters only", async () => {
    const text = `${"雪 line\n".repeat(3_000)}the end\n`;
    const mt = direct(textBlock(text));
    const { notice, body, result } = await call(mt);
    expect(notice.text.lines).toBe(3_002);
    expect(notice.text.shownBytes).toBeLessThanOrEqual(2_000);
    expect(notice.hint).toContain("of 3002 lines follow");
    expect(notice.hint).toMatch(/the \d+ bytes between them are not shown/);
    expect(body).not.toContain("�");
    const [head, tail] = body.split(/\n…\[\d+ bytes omitted\]…\n/) as [string, string];
    expect(text.startsWith(head)).toBe(true);
    expect(text.endsWith(tail)).toBe(true);
    expect(await paged(mt, notice.resultId)).toBe(text);
    expect(result._meta).toEqual({ "dev.connecta/format": "text" });
  });

  it("previews an API connector's text and reads the JSON string it stores", async () => {
    const text = "error: boom\n".repeat(3_000);
    const mt = direct(reading(text));
    const { notice, body } = await call(mt);
    expect(notice.text.lines).toBe(3_001);
    expect(text.startsWith(body.split("\n…[")[0]!)).toBe(true);
    expect(notice.nextAction.arguments.code).toContain("JSON.parse(text).split");
    expect(await paged(mt, notice.resultId)).toBe(JSON.stringify(text));
  });

  it("does not shape text that cannot page", async () => {
    const surrogate = `${"x".repeat(30_000)}\ud800`;
    const { notice } = await call(direct(textBlock(surrogate)));
    expect(notice).not.toHaveProperty("text");
    expect(notice).not.toHaveProperty("resultId");
  });

  it("INV-9: leaves a write's result on today's path", async () => {
    const written = async (connector: Connector) => {
      const result = await direct(connector).callDestructiveTool({ address: "crm.list" });
      const text = (result.content[0] as { text: string }).text;
      const newline = text.indexOf("\n");
      return {
        text,
        notice: newline > 0 ? JSON.parse(text.slice(0, newline)) : undefined,
        body: text.slice(newline + 1),
      };
    };
    const value = { items: rows(100) };
    expect((await written(reading(value, {}, "write"))).text).toBe(JSON.stringify(value));
    const large = { items: rows(1_000) };
    const big = await written(reading(large, {}, "write"));
    expect(big.notice.hint).toContain("This write already ran");
    expect(big.notice).not.toHaveProperty("rows");
    expect(big.notice.nextOffset).toBe(24_000);
    expect(JSON.stringify(large).startsWith(big.body)).toBe(true);
  });

  it("INV-1 INV-9: never reshapes a source write a deployment overrode to read", async () => {
    for (const annotations of [{ readOnlyHint: true, destructiveHint: true }, { readOnlyHint: false }, {}]) {
      const large = { items: rows(1_000) };
      const connector = reading(large, {
        async listTools() {
          return [{ name: "list", annotations }];
        },
      });
      const registry = makeRegistry([connector], { classification: { crm: { list: "read" } } });
      const mt = createMetaTools(registry, BASE, { programTool: "execute_code" });
      const sent = await mt.callDestructiveTool({ address: "crm.list", args: {} });
      const text = (sent.content[0] as { text: string }).text;
      const newline = text.indexOf("\n");
      const seen = { notice: JSON.parse(text.slice(0, newline)), body: text.slice(newline + 1) };
      expect(seen.notice).not.toHaveProperty("rows");
      expect(seen.notice.hint).toContain("This write already ran");
      expect(seen.notice.hint).not.toContain("repeat this read");
      expect(seen.notice.nextOffset).toBe(24_000);
      expect(JSON.stringify(large).startsWith(seen.body)).toBe(true);
      expect(await paged(mt, seen.notice.resultId)).toBe(JSON.stringify(large));
    }
  });

  it("leaves value mode, several blocks and non-text blocks on today's path", async () => {
    const value = { items: rows(1_000) };
    const serialized = JSON.stringify(value);
    const mode = await direct(reading(value)).callTool({ address: "crm.list", resultMode: "value" });
    expect(mode.content[0]).toMatchObject({ type: "text" });
    expect((mode.content[0] as { text: string }).text).not.toContain('"rows":{"path"');
    const blocks = (content: unknown[]) =>
      reading(undefined, {
        kind: "mcp",
        async callTool() {
          return { content };
        },
      });
    const several = await call(
      direct(
        blocks([
          { type: "text", text: serialized },
          { type: "text", text: "second" },
        ]),
      ),
    );
    expect(several.notice).not.toHaveProperty("rows");
    const mixed = await direct(
      blocks([
        { type: "text", text: serialized },
        { type: "image", data: "aGk=", mimeType: "image/png" },
      ]),
    ).callTool({ address: "crm.list" });
    expect((mixed.content[0] as { text: string }).text).not.toContain('"rows":{"path"');
    const annotations = { audience: ["user"] };
    const small = JSON.stringify({ items: rows(10) });
    const annotated = await direct(textBlock(small, { annotations })).callTool({ address: "crm.list" });
    expect(annotated.content).toEqual([{ type: "text", text: small, annotations }]);
  });

  it("needs a program tool on the surface, not only a paging tool", async () => {
    const large = { items: rows(1_000) };
    expectFirstBytes(await call(direct(reading(large), {})), JSON.stringify(large));
    const paging = await call(direct(reading(large), { pagingTool: "read_result" }));
    expect(paging.notice.nextAction.tool).toBe("read_result");
    expect(paging.notice).not.toHaveProperty("rows");
  });

  it("keeps a result one program cannot walk on today's path", async () => {
    const large = { items: rows(1_000) };
    const bytes = JSON.stringify(large).length;
    const pages = Math.ceil(bytes / (24_000 - 3));
    const fits = await call(direct(reading(large), { programTool: "execute_code", maxProgramHostCalls: pages + 2 }));
    expect(fits.notice.rows.count).toBe(1_000);
    const over = await call(direct(reading(large), { programTool: "execute_code", maxProgramHostCalls: pages + 1 }));
    expect(over.notice).not.toHaveProperty("rows");
    expect(over.notice.hint).toContain("repeat this read inside execute_code");
  });

  it("applies a connector's result limit to what a preview shows", async () => {
    const large = { items: rows(100), about: "a".repeat(500) };
    const small = await call(direct(reading(large, { maxResultBytes: 1_000 })));
    expect(new TextEncoder().encode(small.body).length).toBeLessThanOrEqual(1_000);
    expect(small.notice.rows.shown).toBeGreaterThan(0);
    const tiny = await call(direct(reading(large, { maxResultBytes: 400 })));
    expect(tiny.notice).not.toHaveProperty("rows");
    expect(new TextEncoder().encode(tiny.body).length).toBeLessThanOrEqual(400);
    const narrow = await call(direct({ ...textBlock("x".repeat(9_000)), maxResultBytes: 1_000 } as Connector));
    expect(narrow.notice).not.toHaveProperty("text");
    expect(narrow.body).toBe("x".repeat(1_000));
    const pretty = JSON.stringify({ items: rows(3) }, null, 1);
    const whole = await call(direct({ ...textBlock(pretty), maxResultBytes: pretty.length - 1 } as Connector));
    expect(whole.notice).not.toHaveProperty("rows");
    const raised = { items: rows(1_000) };
    const wide = await call(direct(reading(raised, { maxResultBytes: 200_000 })));
    expect(wide.text).toBe(JSON.stringify(raised));
  });

  it("counts a preview as the friction its read over the cap already is", async () => {
    for (const [count, friction] of [
      [100, undefined],
      [1_000, "result_too_large"],
    ] as const) {
      const sink = activitySink();
      await direct(reading({ items: rows(count) }), {
        programTool: "execute_code",
        activity: sink.activity,
      }).callTool({
        address: "crm.list",
      });
      expect(sink.events[0]?.friction).toBe(friction);
      expect(sink.events[0]).toMatchObject({ outcome: "success" });
      expect(sink.events[0]?.errorCode).toBeUndefined();
    }
  });

  it("INV-5: redacts what it shows and retains, and INV-6: records none of it", async () => {
    const secret = "submitted-private-value-1234";
    const value = { items: rows(1_000).map((row) => ({ ...row, echo: secret })) };
    const sink = activitySink();
    const logged: unknown[] = [];
    const log = (...args: unknown[]) => logged.push(args);
    const registry = makeRegistry(
      [
        reading(value, {
          async listTools() {
            return [
              {
                name: "list",
                annotations: { readOnlyHint: true },
                inputSchema: {
                  type: "object",
                  properties: { token: { type: "string", writeOnly: true } },
                },
              },
            ];
          },
        }),
      ],
      { logger: { info: log, warn: log, error: log, debug: log } as never },
    );
    const mt = createMetaTools(registry, BASE, { programTool: "execute_code", activity: sink.activity });
    const result = await mt.callTool({ address: "crm.list", args: { token: secret } });
    const text = (result.content[0] as { text: string }).text;
    expect(text).not.toContain(secret);
    const notice = JSON.parse(text.slice(0, text.indexOf("\n")));
    expect(notice.rows.count).toBe(1_000);
    expect(await paged(mt, notice.resultId)).not.toContain(secret);
    for (const record of [sink.events, logged]) {
      expect(JSON.stringify(record)).not.toContain("person0@example.com");
      expect(JSON.stringify(record)).not.toContain(secret);
    }
  });

  it("keeps the first bytes and today's warning when the stash refuses", async () => {
    const logged: string[] = [];
    const value = { items: rows(1_000) };
    const storage: KVStorage = {
      ...memoryStorage(),
      async set() {
        throw new Error("private storage prose");
      },
    };
    const mt = createMetaTools(
      makeRegistry([reading(value)], {
        logger: { ...silentLogger, warn: (message: string) => logged.push(message) },
        storage,
      }),
      BASE,
      { programTool: "execute_code" },
    );
    const { notice, body } = await call(mt);
    expect(notice).toMatchObject({ truncated: true, hint: expect.stringContaining("Paging is unavailable") });
    expect(notice).not.toHaveProperty("resultId");
    expect(notice).not.toHaveProperty("rows");
    expect(JSON.stringify(value).startsWith(body)).toBe(true);
    expect(logged).toContain("[connecta] result paging unavailable");
  });
});

describe("previewResult", () => {
  const rows = (count: number) => Array.from({ length: count }, (_, id) => ({ id, note: "x".repeat(80) }));

  it("keeps a list under a __proto__ key as data in the view", () => {
    const text = `{"__proto__":${JSON.stringify(rows(50))}}`;
    const body = JSON.parse(required(previewResult(text, "json", 10_000)).body) as object;
    expect(Object.hasOwn(body, "__proto__")).toBe(true);
  });

  it("cuts a text view only between UTF-8 characters", () => {
    const preview = required(previewResult(`a${"é".repeat(2_000)}`, "text", 10_000));
    expect(preview.body).not.toContain("\uFFFD");
  });
});
