import { InMemoryTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import type { CallToolResult, JSONRPCMessage, Tool, Transport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { createMetaTools } from "../src/meta-tools.js";
import { Registry } from "../src/registry.js";
import { memoryStorage } from "../src/storage/memory.js";
import { required, makeRegistry, silentLogger } from "./helpers.js";
import { connectorContext as ctx, deferred, spyLogger } from "./fixtures/misc.js";

beforeEach(() => {
  installOwnedTransport();
});

const BASE = "https://connecta.test";

const OPAQUE_CURSOR = "eyJwIjoyfQ==?page=2&next=/a\\b c%20";

const EMPTY_CURSOR = "";

const MAX_TOOLS = 100_000;
const MAX_TOOL_PAGES = 10_000;
const CEILING_WALK_TIMEOUT_MS = 30_000;

function tool(name: string, extra: Partial<Tool> = {}): Tool {
  return {
    name,
    description: `Tool ${name}`,
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
    },
    annotations: { readOnlyHint: true },
    ...extra,
  } as Tool;
}

interface Page {
  tools: Tool[];
  nextCursor?: string;
}

type PageResult = { tools: Tool[]; nextCursor?: string };

interface Fixture {
  cursors: Array<string | undefined>;
  builds: () => number;
  connector: ReturnType<typeof remoteMcp>;
}

function fixture(
  listTools: (cursor: string | undefined, call: number) => PageResult | Promise<PageResult>,
  opts: {
    sendFault?: (message: JSONRPCMessage) => Error | undefined;
    callTool?: (name: string) => CallToolResult;
    id?: string;
    oauth?: boolean;
  } = {},
): Fixture {
  const cursors: Array<string | undefined> = [];
  let builds = 0;
  return {
    cursors,
    builds: () => builds,
    connector: remoteMcp(opts.id ?? "paged", {
      url: "https://unused.example/mcp",
      description: "Paginated downstream",
      ...(opts.oauth ? { auth: { type: "oauth" as const } } : {}),
      _transportFactory: () => {
        builds++;
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const server = new Server({ name: "paged-downstream", version: "1.0.0" }, { capabilities: { tools: {} } });
        server.setRequestHandler("tools/list", async (request) => {
          const cursor = request.params?.cursor;
          cursors.push(cursor);
          return listTools(cursor, cursors.length);
        });
        server.setRequestHandler("tools/call", async (request) =>
          opts.callTool
            ? opts.callTool(request.params.name)
            : {
                content: [{ type: "text" as const, text: `ran:${request.params.name}` }],
                structuredContent: { ran: request.params.name },
              },
        );
        const onmessageAttachedSynchronously = server.connect(serverTransport);
        closers.push(async () => {
          await onmessageAttachedSynchronously.catch(() => {});
          await server.close().catch(() => {});
        });
        if (!opts.sendFault) return clientTransport;
        const tapped: Transport = {
          start: () => clientTransport.start(),
          async send(message, sendOpts) {
            const fault = opts.sendFault?.(message);
            if (fault) throw fault;
            return clientTransport.send(
              message,
              sendOpts?.relatedRequestId !== undefined ? { relatedRequestId: sendOpts.relatedRequestId } : undefined,
            );
          },
          close: () => clientTransport.close(),
        };
        for (const key of ["onclose", "onerror", "onmessage"] as const) {
          Object.defineProperty(tapped, key, {
            get: () => clientTransport[key],
            set: (value) => {
              clientTransport[key] = value as never;
            },
          });
        }
        return tapped;
      },
    }),
  };
}

function isLaterPageRequest(message: JSONRPCMessage): boolean {
  const m = message as {
    method?: string;
    params?: { cursor?: string };
  };
  return m.method === "tools/list" && m.params?.cursor !== undefined;
}

function threePages(): (cursor: string | undefined) => PageResult {
  const pages: Page[] = [
    { tools: [tool("alpha")], nextCursor: OPAQUE_CURSOR },
    { tools: [tool("beta")], nextCursor: EMPTY_CURSOR },
    {
      tools: [
        tool("gamma", {
          description: "Only reachable on the last page",
          outputSchema: {
            type: "object",
            properties: { ran: { type: "string" } },
          },
          annotations: {
            readOnlyHint: true,
            idempotentHint: true,
            title: "Gamma",
          },
        }),
      ],
    },
  ];
  const byCursor = new Map<string, number>();
  pages.forEach((page, index) => {
    if (page.nextCursor !== undefined) byCursor.set(page.nextCursor, index + 1);
  });
  return (cursor) => {
    const index = cursor === undefined ? 0 : byCursor.get(cursor);
    if (index === undefined) {
      throw new Error(`unrecognized cursor ${JSON.stringify(cursor)}`);
    }
    const page = pages[index];
    return {
      tools: required(page).tools,
      ...(required(page).nextCursor !== undefined ? { nextCursor: required(page).nextCursor } : {}),
    };
  };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

describe("remoteMcp() tools/list pagination", () => {
  it("collects every page, in server order, with metadata intact, ending only on an absent nextCursor", async () => {
    const { connector, cursors } = fixture(threePages());

    const tools = await connector.listTools(ctx());

    expect(tools.map((t) => t.name)).toEqual(["alpha", "beta", "gamma"]);
    expect(cursors).toEqual([undefined, OPAQUE_CURSOR, EMPTY_CURSOR]);
    const gamma = tools[2];
    expect(required(gamma).description).toBe("Only reachable on the last page");
    expect((required(gamma).inputSchema as any).properties.text.type).toBe("string");
    expect((required(gamma).outputSchema as any).properties.ran.type).toBe("string");
    expect(required(gamma).annotations).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
      title: "Gamma",
    });
  });

  it("stops paging when the scope ends mid-chain instead of running on detached", async () => {
    const { promise: atPageTwo, resolve: reachedPageTwo } = deferred<void>();
    const { promise: gate, resolve: releasePageTwo } = deferred<void>();
    const { connector, cursors } = fixture(async (_cursor, call) => {
      if (call === 1) return { tools: [tool("alpha")], nextCursor: "p2" };
      reachedPageTwo();
      await gate;
      return { tools: [tool("beta")], nextCursor: "p3" };
    });
    const context = { ...ctx(), requestScope: {} };

    const pending = connector.listTools(context).then(
      () => null,
      (err: unknown) => err,
    );
    await atPageTwo;
    await connector.closeScope!(context);
    releasePageTwo();

    const err = await pending;
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TypeError);
    expect(cursors).toEqual([undefined, "p2"]);
  });

  it("keeps the first definition when an unstable cursor overlaps pages", async () => {
    const { connector } = fixture((cursor) =>
      cursor === undefined
        ? {
            tools: [tool("alpha"), tool("beta", { description: "first" })],
            nextCursor: "p2",
          }
        : { tools: [tool("beta", { description: "second" }), tool("gamma")] },
    );

    const tools = await connector.listTools(ctx());

    expect(tools.map((t) => t.name)).toEqual(["alpha", "beta", "gamma"]);
    expect(required(tools[1]).description).toBe("first");

    const searched = await createMetaTools(makeRegistry([connector]), BASE).searchTools({});
    expect(JSON.parse(required(searched.content[0]).text).tools).toHaveLength(3);
  });

  it("tolerates the one empty page a full page's cursor promised", async () => {
    const { connector, cursors } = fixture((cursor) =>
      cursor === undefined
        ? { tools: [tool("alpha")], nextCursor: "p2" }
        : cursor === "p2"
          ? { tools: [], nextCursor: "p3" }
          : { tools: [tool("beta")] },
    );

    const tools = await connector.listTools(ctx());

    expect(tools.map((t) => t.name)).toEqual(["alpha", "beta"]);
    expect(cursors).toEqual([undefined, "p2", "p3"]);
  });

  it("gives up after two consecutive pages that add nothing", async () => {
    const { connector, cursors } = fixture((_cursor, call) => ({
      tools: call === 1 ? [tool("alpha")] : [],
      nextCursor: `cursor-${call}`,
    }));

    await expect(connector.listTools(ctx())).rejects.toThrow(/not advancing/);
    expect(cursors).toHaveLength(3);
  });

  it("gives up just as fast when the barren pages are full of tools it already has", async () => {
    const { connector, cursors } = fixture((_cursor, call) => ({
      tools: [tool("alpha")],
      nextCursor: `cursor-${call}`,
    }));

    await expect(connector.listTools(ctx())).rejects.toThrow(/not advancing/);
    expect(cursors).toHaveLength(3);
  });

  it(
    "stops a walk that would accumulate more tools than a refresh will hold",
    async () => {
      const flood = Array.from({ length: MAX_TOOLS + 1 }, (_, i) => tool(`t${i}`, { description: undefined }));
      const { connector, cursors } = fixture(() => ({
        tools: flood,
        nextCursor: "more",
      }));

      await expect(connector.listTools(ctx())).rejects.toThrow(/complete-catalog ceiling/);
      expect(cursors).toEqual([undefined]);
    },
    CEILING_WALK_TIMEOUT_MS,
  );

  it(
    "keeps an absolute page backstop for a server that satisfies every other guard",
    async () => {
      const { connector, cursors } = fixture((_cursor, call) => ({
        tools: [tool(`t${call}`)],
        nextCursor: `cursor-${call}`,
      }));

      await expect(connector.listTools(ctx())).rejects.toThrow(/failed/);
      expect(cursors).toHaveLength(MAX_TOOL_PAGES);
    },
    CEILING_WALK_TIMEOUT_MS,
  );

  it("collects a final page whose cursor is null", async () => {
    const { connector, cursors } = fixture((cursor) =>
      cursor === undefined
        ? { tools: [tool("alpha")], nextCursor: "p2" }
        : {
            tools: [tool("beta")],
            nextCursor: null as unknown as string,
          },
    );

    const tools = await connector.listTools(ctx());

    expect(tools.map((t) => t.name)).toEqual(["alpha", "beta"]);
    expect(cursors).toEqual([undefined, "p2"]);
  });

  it("names a non-string, non-null cursor as a nonconformance", async () => {
    const { connector } = fixture(() => ({
      tools: [tool("alpha")],
      nextCursor: 42 as unknown as string,
    }));

    await expect(connector.listTools(ctx())).rejects.toThrow(/nextCursor must be a string, null, or absent/);
  });

  it("names only a cursor failure as a cursor nonconformance, not a malformed tool", async () => {
    const { connector } = fixture(() => ({
      tools: [{ ...tool("alpha"), name: undefined as unknown as string }],
      nextCursor: "p2",
    }));

    const refused = await connector.listTools(ctx()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toContain("tools/list with https://unused.example failed (SdkError)");
    expect((refused as Error).message).not.toMatch(/nextCursor/);
  });
});

describe("tool metadata across a paginated catalog", () => {
  const NUMERIC = {
    type: "object",
    properties: { n: { type: "number" } },
    required: ["n"],
  } as unknown as Tool["outputSchema"];

  function twoSchemaPages() {
    return (cursor: string | undefined): PageResult =>
      cursor === undefined
        ? {
            tools: [tool("early", { outputSchema: NUMERIC })],
            nextCursor: "p2",
          }
        : { tools: [tool("late", { outputSchema: NUMERIC })] };
  }

  it("rejects structured content that violates an EARLIER page's output schema", async () => {
    const { connector } = fixture(twoSchemaPages(), {
      callTool: (name) => ({
        content: [{ type: "text", text: `ran:${name}` }],
        structuredContent: { n: "not-a-number" },
      }),
    });
    const context = { ...ctx(), requestScope: {} };
    await connector.listTools(context);

    await expect(connector.callTool("late", {}, context)).rejects.toThrow(/output schema/i);
    await expect(connector.callTool("early", {}, context)).rejects.toThrow(/output schema/i);
  });
});

describe("paginated catalogs through the discovery path", () => {
  it("INV-8: never exposes a partial catalog or stale fallback when a later page fails", async () => {
    let breakLaterPages = false;
    const { connector } = fixture(threePages(), {
      sendFault: (message) =>
        breakLaterPages && isLaterPageRequest(message) ? new Error("page two never landed") : undefined,
    });
    const { logger, warnings } = spyLogger();
    const registry = new Registry([connector], {
      storage: memoryStorage(),
      logger,
      toolCacheTtlSeconds: 0,
    });
    const scope = {};

    const complete = await registry.getTools("paged", BASE, scope);
    expect(complete.map((t) => t.name)).toEqual(["alpha", "beta", "gamma"]);

    breakLaterPages = true;
    await expect(registry.getTools("paged", BASE, scope)).rejects.toThrow(/tools\/list.*failed/);
    expect(warnings().some((w) => /page two never landed/.test(w))).toBe(false);

    await connector.closeScope!({ ...ctx(), requestScope: scope });
  });

  it("INV-8: fails when a deadline cuts a refresh short", async () => {
    let stall = false;
    const { promise: atPageTwo, resolve: reachedPageTwo } = deferred<void>();
    const { promise: gate, resolve: releasePageTwo } = deferred<void>();
    const { connector, cursors } = fixture(async (cursor) => {
      if (cursor === undefined) {
        return { tools: [tool("alpha")], nextCursor: "p2" };
      }
      if (stall) {
        reachedPageTwo();
        await gate;
        return { tools: [tool("replacement")], nextCursor: "p3" };
      }
      return { tools: [tool("beta")] };
    });
    const { logger, warnings } = spyLogger();
    const registry = new Registry([connector], {
      storage: memoryStorage(),
      logger,
      toolCacheTtlSeconds: 0,
    });
    const firstScope = {};
    const secondScope = {};

    const complete = await registry.getTools("paged", BASE, firstScope);
    expect(complete.map((t) => t.name)).toEqual(["alpha", "beta"]);

    stall = true;
    const controller = new AbortController();
    const pending = registry.getTools("paged", BASE, secondScope, {
      signal: controller.signal,
      timeoutMs: 1_000,
    });
    await atPageTwo;
    controller.abort(new Error('catalog probe of "paged" timed out'));
    try {
      await expect(pending).rejects.toThrow(/timed out/);
      expect(cursors).toEqual([undefined, "p2", undefined, "p2"]);
      expect(warnings().some((w) => /serving stale/.test(w))).toBe(false);
    } finally {
      releasePageTwo();
      await connector.closeScope!({
        ...ctx(),
        requestScope: firstScope,
      });
      await connector.closeScope!({
        ...ctx(),
        requestScope: secondScope,
      });
    }
  });

  it("reports a later-page authorization failure with a route to its URL", async () => {
    const authUrl = "https://auth.example/authorize?client_id=paged";
    const storage = memoryStorage();
    await storage.set("conn:paged:oauth:pending", authUrl);
    const { connector } = fixture(threePages(), {
      oauth: true,
      sendFault: (message) =>
        isLaterPageRequest(message) ? new UnauthorizedError("downstream token expired") : undefined,
    });
    const registry = new Registry([connector], {
      storage,
      logger: silentLogger,
    });

    await expect(registry.getTools("paged", BASE, {})).rejects.toMatchObject({
      code: "downstream_oauth_required",
    });

    const mt = createMetaTools(registry, BASE, {
      canManageAuth: () => true,
      oauthConnectUrl: async (id) => `${BASE}/connect/${id}?h=test`,
    });
    const called = JSON.parse(
      required((await mt.callTool({ address: "paged.gamma", resultMode: "value" })).content[0]).text,
    ) as {
      error: { code: string; nextAction?: { url?: string } };
    };
    expect(called.error.code).toBe("downstream_oauth_required");
    expect(called.error.nextAction?.url).toBe(`${BASE}/connect/paged?h=test`);
    const authorized = JSON.parse(required((await mt.authorizeConnector({ connector: "paged" })).content[0]).text) as {
      authorizationUrl?: string;
    };
    expect(authorized.authorizationUrl).toBe(`${BASE}/connect/paged?h=test`);
  });

  it("surfaces a non-terminating downstream as a connector error, not a truncated catalog", async () => {
    const { connector, cursors } = fixture((_cursor, call) => ({
      tools: [tool(`t${call}`)],
      nextCursor: "same",
    }));
    const registry = makeRegistry([connector]);

    await expect(registry.getTools("paged", BASE, {})).rejects.toThrow(/pagination chain loops/);
    await expect(registry.getTools("paged", BASE, {})).rejects.toThrow(/pagination chain loops/);
    expect(cursors).toEqual([undefined, "same", undefined, "same"]);
  });
});
