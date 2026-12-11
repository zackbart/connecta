import { specTypeSchemas, type ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { api } from "../src/connectors/api.js";
import { activityHistory, type ToolCallActivityEvent } from "../src/activity.js";
import { bindMcpClient, userAgentClient, type McpClientContext } from "../src/mcp-client-context.js";
import { META_TOOL_NAMES } from "../src/meta-tool-names.js";
import { READ_PROGRAM_SOURCE } from "../src/tool-safety.js";
import { checkClientActivity, modernRequest as modern } from "./fixtures/client-identity.js";
import { calcApi, mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { createTestConnecta, required, silentLogger } from "./helpers.js";

const BASE = "https://connecta.test";
const VERSION = "2026-07-28";

describe("2026-07-28 core", () => {
  it("INV-4: binds SDK envelope capabilities and identity as request context only", () => {
    const client: McpClientContext = {};
    bindMcpClient(
      {
        mcpReq: {
          envelope: {
            "io.modelcontextprotocol/clientCapabilities": { elicitation: { url: {} } },
            "io.modelcontextprotocol/clientInfo": { name: "host", version: "1", privatePayload: "secret" },
          },
        },
      } as unknown as ServerContext,
      client,
    );
    expect(client).toEqual({
      clientCapabilities: { elicitation: { url: {} } },
      clientInfo: { name: "host", version: "1" },
    });
    bindMcpClient({ mcpReq: {} } as ServerContext, client);
    expect(client).toEqual({});
  });

  it("INV-4: copies declared capabilities onto a null prototype without reserved keys", () => {
    const client: McpClientContext = {};
    const declared = JSON.parse(
      '{"__proto__":{"elicitation":{}},"constructor":{"sampling":{}},"prototype":{"roots":{}},"tasks":{}}',
    ) as Record<string, unknown>;
    bindMcpClient(
      {
        mcpReq: { envelope: { "io.modelcontextprotocol/clientCapabilities": declared } },
      } as unknown as ServerContext,
      client,
    );
    const capabilities = required(client.clientCapabilities);
    expect(Object.getPrototypeOf(capabilities)).toBeNull();
    expect(Reflect.ownKeys(capabilities)).toEqual(["tasks"]);
    expect(capabilities["elicitation"]).toBeUndefined();
    expect(capabilities["constructor"]).toBeUndefined();
    expect(capabilities["toString"]).toBeUndefined();
  });

  it("INV-6: reads only a complete leading User-Agent product followed by a token boundary", () => {
    expect(
      ["assistant/1.2", " assistant/1.2 (os)", "assistant/1.2\tnext/2", "Assistant-User", "assistant-host"].map(
        userAgentClient,
      ),
    ).toEqual([
      { name: "assistant", version: "1.2" },
      { name: "assistant", version: "1.2" },
      { name: "assistant", version: "1.2" },
      { name: "Assistant-User" },
      { name: "assistant-host" },
    ]);
    for (const header of [
      "assistant/1.2é",
      "assistanté/1.2",
      "assistant/1.2\u0000",
      "assistant\u0001/1.2",
      "assistant/1.2\r\nforged",
      "assistant/1.2\u00a0os",
      "assistant//1.2",
      "assistant/",
      "/1.2",
      "assistant/1.2/3",
      "assistant(os)",
      "assistant;1.2",
      "",
      "💻/1",
      null,
    ])
      expect(userAgentClient(header), JSON.stringify(header)).toBeUndefined();
  });

  it("INV-6: withholds invalid modern client facts across direct/program activity and UI", async () => {
    const events: ToolCallActivityEvent[] = [];
    await checkClientActivity({ record: (event) => void events.push(event), list: async () => ({ events }) });
  });

  it("INV-6 INV-7: threads per-request client identity, or the User-Agent product without one, into activity without retaining capabilities", async () => {
    const events: ToolCallActivityEvent[] = [];
    const c = createTestConnecta({
      connectors: [calcApi()],
      logger: silentLogger,
      activity: activityHistory({ store: { record: (event) => void events.push(event) } }),
      executor: {
        execute: async (_code, options) => {
          await required(options.find((provider) => provider.name === "connecta")).fns.call!("calc.add", {
            a: 1,
            b: 2,
          });
          return { result: 3 };
        },
      },
    });
    try {
      for (const name of ["call_tool", "call_destructive_tool", "execute_code"]) {
        const args =
          name === "execute_code" ? { code: "async () => 3" } : { address: "calc.add", args: { a: 1, b: 2 } };
        const body = await readJsonRpc(
          await c.fetch(
            modern("tools/call", { name, arguments: args }, { name, version: "1", description: "payload" }),
          ),
        );
        expect(body.error).toBeUndefined();
        expect(body.result.isError).not.toBe(true);
      }
      await readJsonRpc(
        await c.fetch(
          modern("tools/call", { name: "call_tool", arguments: { address: "calc.add", args: { a: 1, b: 2 } } }),
        ),
      );
      await readJsonRpc(
        await mcpRpc(c, "tools/call", { name: "call_tool", arguments: { address: "calc.add", args: { a: 1, b: 2 } } }),
      );
      const call = { name: "call_tool", arguments: { address: "calc.add", args: { a: 1, b: 2 } } };
      const withAgent = (request: Request, agent: string) => {
        request.headers.set("User-Agent", agent);
        return request;
      };
      for (const agent of [
        "assistant-host/3.1.0 (darwin; payload)",
        "Assistant-User",
        "<payload>/1",
        "a/" + "1".repeat(33),
      ])
        await readJsonRpc(await c.fetch(withAgent(mcpRpc("tools/call", call), agent)));
      await readJsonRpc(
        await c.fetch(
          withAgent(modern("tools/call", call, { name: "declared", version: "2" }), "assistant-host/3.1.0"),
        ),
      );
      await readJsonRpc(await c.fetch(withAgent(modern("tools/call", call), "assistant-host/3.1.0")));
      expect(events.map((event) => [event.clientName, event.clientVersion])).toEqual([
        ["call_tool", "1"],
        ["call_destructive_tool", "1"],
        ["execute_code", "1"],
        [undefined, undefined],
        [undefined, undefined],
        ["assistant-host", "3.1.0"],
        ["Assistant-User", undefined],
        [undefined, undefined],
        ["a", undefined],
        ["declared", "2"],
        ["assistant-host", "3.1.0"],
      ]);
      expect(JSON.stringify(events)).not.toContain("elicitation");
      expect(JSON.stringify(events)).not.toContain("payload");
    } finally {
      await c.close();
    }
  });

  it("INV-4: returns a payload-free JSON-RPC forbidden error for a refused origin", async () => {
    const c = createTestConnecta({
      connectors: [],
      logger: silentLogger,
      auth: {
        kind: "test",
        activityActorNamespace: "connecta:test",
        interactiveOperator: true,
        authorize: () => ({ ok: true, userId: "operator" }),
      },
      maintainers: ["operator"],
    });
    try {
      const request = modern("tools/list");
      request.headers.set("Origin", "https://attacker.example");
      const response = await c.fetch(request);
      expect(response.status).toBe(403);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const body = await response.json();
      expect((await specTypeSchemas.JSONRPCErrorResponse["~standard"].validate(body)).issues).toBeUndefined();
      expect(body).toEqual({ jsonrpc: "2.0", error: { code: -33005, message: "MCP access is forbidden." } });
    } finally {
      await c.close();
    }
  });

  it("INV-4 INV-7: validates transport refusals against the modern JSON-RPC error schema", async () => {
    async function refusal(response: Response, status: number, code: number): Promise<void> {
      expect(response.status).toBe(status);
      const body = await response.json();
      expect((await specTypeSchemas.JSONRPCErrorResponse["~standard"].validate(body)).issues).toBeUndefined();
      expect(body).not.toHaveProperty("id");
      expect(body).toMatchObject({ jsonrpc: "2.0", error: { code } });
    }
    const c = createTestConnecta({ connectors: [], logger: silentLogger });
    try {
      const origin = modern("tools/list");
      origin.headers.set("Origin", "https://attacker.example");
      await refusal(await c.fetch(origin), 403, -33005);
      await refusal(await c.fetch(new Request(`${BASE}/mcp/missing`, modern("tools/list"))), 404, -33004);
    } finally {
      await c.close();
    }
    await refusal(await c.fetch(modern("tools/list")), 503, -33002);

    let release!: () => void;
    let markAuthorizing!: () => void;
    const authorizing = new Promise<void>((resolve) => {
      markAuthorizing = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const busy = createTestConnecta({
      connectors: [],
      logger: silentLogger,
      admission: { requests: { concurrency: 1, maxQueueSize: 0, maxDurationMs: 100 } },
      maintainers: [{ namespace: "connecta:test", id: "operator" }],
      auth: {
        kind: "blocked",
        authorize: async () => {
          markAuthorizing();
          await blocked;
          return { ok: true };
        },
      },
    });
    vi.useFakeTimers();
    const first = busy.fetch(modern("tools/list"));
    try {
      await authorizing;
      await refusal(await busy.fetch(modern("tools/list")), 503, -33001);
      await vi.advanceTimersByTimeAsync(100);
      await refusal(await first, 504, -33003);
    } finally {
      release();
      await first.then((response) => response.body?.cancel()).catch(() => {});
      await busy.close();
      vi.useRealTimers();
    }
  });

  it.each([
    ["", 403, "adapter"],
    [
      ", a 504 carrying the deadline refusal included",
      504,
      '{"jsonrpc":"2.0","error":{"code":-33003,"message":"MCP request lifetime exceeded."}}',
    ],
  ] as const)(
    "INV-7: cancels an adapter stream returned by the request deadline abort%s",
    async (_case, status, chunk) => {
      let cancelled = false;
      const c = createTestConnecta({
        connectors: [],
        logger: silentLogger,
        admission: { requests: { maxDurationMs: 25 } },
        maintainers: [{ namespace: "connecta:test", id: "operator" }],
        auth: {
          kind: "abort-aware",
          authorize: (request) =>
            new Promise((resolve) => {
              request.signal.addEventListener(
                "abort",
                () =>
                  resolve({
                    ok: false,
                    response: new Response(
                      new ReadableStream<Uint8Array>({
                        pull(controller) {
                          controller.enqueue(new TextEncoder().encode(chunk));
                        },
                        cancel() {
                          cancelled = true;
                        },
                      }),
                      { status, headers: { "Content-Type": "text/plain" } },
                    ),
                  }),
                { once: true },
              );
            }),
        },
      });
      try {
        const response = await c.fetch(modern("tools/list"));
        expect(response.status).toBe(504);
        expect(cancelled).toBe(true);
        expect(response.headers.get("Content-Type")).toBe("application/json");
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(await response.json()).toEqual({
          jsonrpc: "2.0",
          error: { code: -33003, message: "MCP request lifetime exceeded." },
        });
        const health = await c.fetch(new Request(`${BASE}/health`));
        expect(await health.json()).toMatchObject({ admission: { requests: { active: 0 } } });
      } finally {
        await c.close();
      }
    },
  );

  it("INV-6: returns a request id and downstream text carrying DEL or route-like bytes unchanged", async () => {
    const odd = ["\u007frandom", `\u007fr${"\u007f".repeat(7)}`, "\u007fw\u007f call_tool"];
    const app = createTestConnecta({
      connectors: [
        api("notes", {
          tools: [
            {
              name: "read",
              description: "Read notes",
              annotations: { readOnlyHint: true },
              inputSchema: { type: "object" },
              handler: () => ({ odd }),
            },
          ],
        }),
      ],
      logger: silentLogger,
    });
    for (const id of odd) {
      const reply = await readJsonRpc(
        await app.fetch(mcpRpc("tools/call", { name: "call_tool", arguments: { address: "notes.read" } }, { id })),
      );
      expect(reply.id).toBe(id);
      expect(JSON.parse(reply.result.content[0].text)).toEqual({ odd });
    }
    await app.close();
  });

  it("advertises served extensions, identity, and private discovery cache hints", async () => {
    const c = createTestConnecta({
      connectors: [],
      logger: silentLogger,
      serverInfo: {
        name: "acme",
        version: "1",
        title: "Acme",
        websiteUrl: "https://acme.example",
        icons: [{ src: "https://acme.example/icon.svg" }],
      },
    });
    try {
      const body = await readJsonRpc(await c.fetch(modern("server/discover")));
      expect(body.result).toMatchObject({
        resultType: "complete",
        supportedVersions: [VERSION],
        capabilities: {
          tools: { listChanged: false },
          resources: {},
          extensions: { "io.modelcontextprotocol/skills": {} },
        },
        ttlMs: 3_600_000,
        cacheScope: "private",
        _meta: {
          "io.modelcontextprotocol/serverInfo": {
            name: "acme",
            version: "1",
            title: "Acme",
            websiteUrl: "https://acme.example",
            icons: [{ src: "https://acme.example/icon.svg" }],
          },
        },
      });
    } finally {
      await c.close();
    }
  });

  it("declares address headers on both direct-call tools and exports exactly the served tool names", async () => {
    const c = createTestConnecta({ connectors: [], logger: silentLogger });
    try {
      const body = await readJsonRpc(await c.fetch(modern("tools/list")));
      expect(body.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(
        [...META_TOOL_NAMES, READ_PROGRAM_SOURCE].sort(),
      );
      for (const name of ["call_tool", "call_destructive_tool"]) {
        const tool = body.result.tools.find((entry: { name: string }) => entry.name === name);
        expect(tool.inputSchema.properties.address["x-mcp-header"]).toBe("Address");
      }
      const request = modern("tools/call", { name: "call_tool", arguments: { address: "calc.add" } });
      request.headers.set("Mcp-Param-Address", "calc.subtract");
      const response = await c.fetch(request);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { code: number } }).error.code).toBe(-32020);
    } finally {
      await c.close();
    }
  });
});
