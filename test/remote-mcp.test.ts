import { closeConnectorScope } from "../src/connector-scope.js";
import { requestOwner } from "../src/runtime/request-scope.js";
import { StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import type { FetchLike, Transport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { probeRemoteAttempt } from "./fixtures/remote-mcp-attempts.js";
import { KvOAuthProvider } from "../src/auth/downstream-oauth.js";
import { attachCallClassification } from "../src/call-classification.js";
import { invalidateCatalogCache } from "../src/catalog-cache.js";
import { ConnectorCallError, classifyCallError } from "../src/errors.js";
import { createExecuteTool } from "../src/execute.js";
import {
  MAX_REMOTE_REDIRECT_HOPS,
  redirectSafeFetch,
  remoteMcp,
  RemoteMcpRedirectError,
} from "../src/connectors/remote-mcp.js";
import { createMetaTools } from "../src/meta-tools.js";
import { sentSecretsForRequest } from "../src/sent-secrets.js";
import { memoryStorage } from "../src/storage/memory.js";
import { negotiationKeys, oauthGrantKeys, scopes } from "../src/storage/keys.js";
import { withAbortableTimeout, withDeadline } from "../src/timeout.js";
import type { KVStorage } from "../src/types.js";
import { connectorContext as ctx, deferred, scriptedExecutor, spyLogger } from "./fixtures/misc.js";
import { createTestConnecta, required, makeRegistry, seedCatalog, silentLogger } from "./helpers.js";
import { httpDownstream, inMemoryDownstream } from "./fixtures/downstream-mcp.js";
import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  inputRequired,
} from "@modelcontextprotocol/server";
import { fakeClerkAuth, readJsonRpc, mcpRpc } from "./fixtures/http.js";
import { seedGrant } from "./fixtures/oauth.js";

beforeEach(() => {
  if (typeof WebSocketPair === "undefined") installOwnedTransport();
});

const BASE = "https://connecta.test";

for (const challenge of ["421-closed", "421-open", "reset"])
  it(`INV-9: physical remote MCP attempts after ${challenge}`, { timeout: 30_000 }, async () => {
    const workerd = typeof WebSocketPair !== "undefined";
    for (const operation of ["write", "read", "resource"] as const) {
      const probe = await probeRemoteAttempt(challenge, operation);
      expect(probe.received, operation).toHaveLength(challenge === "421-open" && !workerd ? 2 : 1);
      expect(new Set(probe.received).size).toBe(1);
      if (challenge === "421-open" && !workerd) expect(probe.error).toBeUndefined();
      else expect(probe.error).toBeDefined();
      if (operation === "write" && probe.error)
        expect(probe.error).toMatchObject({
          retryable: false,
          ...(workerd && challenge.startsWith("421") ? {} : { writeOutcome: "unknown" }),
        });
    }
  });

async function connectServer() {
  return inMemoryDownstream((server) => {
    server.registerTool(
      "echo",
      {
        description: "Echo text back",
        inputSchema: z.object({ text: z.string() }),
        outputSchema: z.object({ echoed: z.string() }),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async ({ text }) => ({
        content: [{ type: "text", text: `echo:${text}` }],
        structuredContent: { echoed: text },
      }),
    );
    server.registerTool("fail", { description: "Always fails", inputSchema: z.object({}) }, async () => ({
      content: [{ type: "text", text: "downstream boom" }],
      isError: true,
    }));
  });
}

let closer: (() => Promise<void>) | null = null;
afterEach(async () => {
  await closer?.();
  closer = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function makeConnector() {
  const { server, clientTransport } = await connectServer();
  closer = () => server.close();
  return remoteMcp("down", {
    url: "https://unused.example/mcp",
    description: "Downstream",
    _transportFactory: () => clientTransport,
  });
}

async function makeTrackedConnector(opts: { oauth?: boolean } = {}) {
  const { server, clientTransport } = await connectServer();
  closer = () => server.close();
  const counts = { connect: 0, close: 0 };
  const trackedTransport: Transport = {
    async start() {
      counts.connect++;
      await clientTransport.start();
    },
    send: (message, sendOpts) =>
      clientTransport.send(
        message,
        sendOpts?.relatedRequestId !== undefined ? { relatedRequestId: sendOpts.relatedRequestId } : undefined,
      ),
    async close() {
      counts.close++;
      await clientTransport.close();
    },
  };
  for (const key of ["onclose", "onerror", "onmessage"] as const) {
    Object.defineProperty(trackedTransport, key, {
      get: () => clientTransport[key],
      set: (value) => {
        clientTransport[key] = value as never;
      },
    });
  }
  const connector = remoteMcp("down", {
    url: "https://unused.example/mcp",
    description: "Downstream",
    ...(opts.oauth ? { auth: { type: "oauth" as const } } : {}),
    _transportFactory: () => trackedTransport,
  });
  return { connector, counts };
}

interface DownstreamRequest {
  method: string;
  rpcMethod: string | null;
  sessionId: string | null;
  abortedWhenIssued: boolean;
  signal: AbortSignal | null | undefined;
}

function makeHttpDownstream(
  opts: {
    sessionId?: string | ((initialize: number) => string);
    oauth?: boolean;
    credential?: boolean;
    onDelete?: (sessionId: string | null) => Promise<Response>;
    beforeInitialize?: () => Promise<void>;
    beforeInitialized?: () => Promise<void>;
    wire?: boolean;
  } = {},
) {
  const url = "https://downstream.test/mcp";
  const requests: DownstreamRequest[] = [];
  let initializes = 0;
  const fetchStub: FetchLike = async (_url, init = {}) => {
    const headers = new Headers(init.headers as HeadersInit | undefined);
    const request: DownstreamRequest = {
      method: init.method ?? "GET",
      rpcMethod: null,
      sessionId: headers.get("mcp-session-id"),
      abortedWhenIssued: init.signal?.aborted ?? false,
      signal: init.signal,
    };
    requests.push(request);
    if (init.method === "DELETE") {
      return (await opts.onDelete?.(request.sessionId)) ?? new Response(null, { status: 200 });
    }
    if (init.method !== "POST") return new Response(null, { status: 405 });
    const message = JSON.parse(String(init.body));
    request.rpcMethod = message.method;
    if (message.method === "server/discover") {
      return new Response("not found", { status: 404 });
    }
    if (message.method !== "initialize") {
      if (message.method === "notifications/initialized") await opts.beforeInitialized?.();
      return new Response(null, { status: 202 });
    }
    const sessionId = typeof opts.sessionId === "function" ? opts.sessionId(++initializes) : opts.sessionId;
    await opts.beforeInitialize?.();
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: message.params.protocolVersion,
          capabilities: {},
          serverInfo: { name: "downstream", version: "1.0.0" },
        },
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
      },
    );
  };
  const connector = remoteMcp("down", {
    url,
    description: "Downstream",
    ...(opts.oauth ? { auth: { type: "oauth" as const } } : {}),
    ...(opts.credential ? { auth: { type: "credential" as const } } : {}),
    ...(opts.wire
      ? { fetch: fetchStub }
      : {
          _transportFactory: () =>
            new StreamableHTTPClientTransport(new URL(url), {
              fetch: fetchStub,
            }) as unknown as Transport,
        }),
  });
  return { connector, requests, fetch: fetchStub, url };
}

describe("remoteMcp() connector", () => {
  it("partitions a person's catalog by their pool and reuses it within that pool", async () => {
    const first = await connectServer();
    const second = await connectServer();
    closer = async () => {
      await first.server.close();
      await second.server.close();
    };
    const transports = [first.clientTransport, second.clientTransport];
    let builds = 0;
    const storage = memoryStorage();
    const build = (pool: string) =>
      createTestConnecta({
        connectors: [
          remoteMcp("down", {
            url: "https://unused.example/mcp",
            _transportFactory: () => {
              builds++;
              return required(transports.shift());
            },
          }),
        ],
        storage,
        auth: fakeClerkAuth({ token: "bob", userId: "bob" }),
        maintainers: ["alice"],
        pools: { [pool]: { tools: ["down"], members: ["bob"] } },
        logger: silentLogger,
      });
    const search = async (app: ReturnType<typeof build>) => {
      const req = mcpRpc("tools/call", { name: "search_tools", arguments: { query: "echo" } });
      req.headers.set("Authorization", "Bearer bob");
      return readJsonRpc(await app.fetch(req));
    };
    const team = build("team");
    try {
      const routed = await search(team);
      expect(routed.result.isError).toBeFalsy();
      expect((await search(team)).result).toEqual(routed.result);
      expect(builds).toBe(1);
    } finally {
      await team.close();
    }
    const moved = build("other");
    try {
      expect((await search(moved)).result.isError).toBeFalsy();
      expect(builds).toBe(2);
    } finally {
      await moved.close();
    }
  });

  it("INV-7: keeps an OAuth connection usable after its first call's failure deadline scope ends", async () => {
    const storage = memoryStorage();
    await seedGrant(storage, {
      issuer: "https://authorization.test",
      tokens: { access_token: "oauth-secret", token_type: "bearer" },
    });
    const downstream = httpDownstream((server) => {
      server.registerTool(
        "echo",
        {
          inputSchema: z.object({}),
          annotations: { readOnlyHint: true },
        },
        async () => ({ content: [{ type: "text", text: "ok" }] }),
      );
    });
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
      init.signal?.throwIfAborted();
      if (init.signal) signals.push(init.signal);
      return downstream.fetch(input, init);
    });
    const connector = remoteMcp("down", {
      url: downstream.url,
      auth: { type: "oauth" },
    });
    const context = { ...ctx(storage), requestScope: {} };
    try {
      const first = withDeadline(
        async (signal) => {
          await connector.callTool("echo", {}, { ...context, signal });
          throw new Error("first caller failed");
        },
        { timeoutMs: 60_000, timeoutError: new Error("call deadline") },
      );
      await expect(first).rejects.toThrow("first caller failed");

      await expect(
        withDeadline((signal) => connector.callTool("echo", {}, { ...context, signal }), {
          timeoutMs: 60_000,
          timeoutError: new Error("call deadline"),
        }),
      ).resolves.toMatchObject({ content: [{ text: "ok" }] });
    } finally {
      await connector.closeScope!(context);
    }
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it.each(["deadline"])("isolates concurrent OAuth call signals when one call ends by %s", async () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    await seedGrant(storage, {
      issuer: "https://authorization.test",
      tokens: { access_token: "oauth-secret", token_type: "bearer" },
    });
    const downstream = httpDownstream((server) => {
      server.registerTool(
        "echo",
        {
          inputSchema: z.object({ name: z.string() }),
          annotations: { readOnlyHint: true },
        },
        async ({ name }) => ({ content: [{ type: "text", text: name }] }),
      );
    });
    const calls = {
      first: { started: deferred<void>(), release: deferred<void>(), signal: undefined as AbortSignal | undefined },
      sibling: { started: deferred<void>(), release: deferred<void>(), signal: undefined as AbortSignal | undefined },
    };
    let handshakes = 0;
    vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
      init.signal?.throwIfAborted();
      const message = init.method === "POST" ? JSON.parse(String(init.body)) : undefined;
      if (message?.method === "server/discover") handshakes++;
      if (message?.method === "tools/call") {
        const call = calls[message.params.arguments.name as keyof typeof calls];
        call.signal = init.signal!;
        call.started.resolve();
        let abort!: () => void;
        try {
          await Promise.race([
            call.release.promise,
            new Promise<never>((_, reject) => {
              abort = () => reject(init.signal?.reason);
              init.signal?.addEventListener("abort", abort, { once: true });
            }),
          ]);
          init.signal?.throwIfAborted();
        } finally {
          init.signal?.removeEventListener("abort", abort);
        }
      }
      return downstream.fetch(input, init);
    });
    const connector = remoteMcp("down", { url: downstream.url, auth: { type: "oauth" } });
    const context = { ...ctx(storage), requestScope: {} };
    const first = withDeadline((signal) => connector.callTool("echo", { name: "first" }, { ...context, signal }), {
      timeoutMs: 1_000,
      timeoutError: new Error("first call deadline"),
    });
    const firstResult = first.catch((error: unknown) => error);
    await calls.first.started.promise;
    const sibling = withDeadline((signal) => connector.callTool("echo", { name: "sibling" }, { ...context, signal }), {
      timeoutMs: 60_000,
      timeoutError: new Error("sibling call deadline"),
    });
    const siblingResult = sibling.catch((error: unknown) => error);
    try {
      await calls.sibling.started.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await firstResult).toEqual(new Error("first call deadline"));
      expect(calls.first.signal?.aborted).toBe(true);
      expect(calls.sibling.signal?.aborted).toBe(false);
      calls.sibling.release.resolve();
      expect(await siblingResult).toMatchObject({ content: [{ text: "sibling" }] });
      expect(handshakes).toBe(1);
    } finally {
      calls.first.release.resolve();
      calls.sibling.release.resolve();
      await connector.closeScope!(context);
      await Promise.all([firstResult, siblingResult]);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["client disconnect", "program success"])(
    "cancels every OAuth fan-out call and releases its streams, timers, and request listeners on %s",
    async (exit) => {
      vi.useFakeTimers();
      const storage = memoryStorage();
      await seedGrant(
        storage,
        {
          issuer: "https://authorization.test",
          tokens: { access_token: "oauth-secret", token_type: "bearer" },
        },
        undefined,
        scopes.connector("down"),
      );
      await seedCatalog(storage, "down", "echo");
      const downstream = httpDownstream((server) => {
        server.registerTool(
          "echo",
          {
            inputSchema: z.object({}),
            annotations: { readOnlyHint: true },
          },
          async () => ({ content: [{ type: "text", text: "ok" }] }),
        );
      });
      const started = deferred<void>();
      const settled = deferred<PromiseSettledResult<unknown>[]>();
      const signals: AbortSignal[] = [];
      const bodies: ReadableStream<Uint8Array>[] = [];
      const bodyListeners = new Set<() => void>();
      let handshakes = 0;
      vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
        init.signal?.throwIfAborted();
        if (init.signal) signals.push(init.signal);
        const message = init.method === "POST" ? JSON.parse(String(init.body)) : undefined;
        if (message?.method === "server/discover") handshakes++;
        if (message?.method !== "tools/call") return downstream.fetch(input, init);
        const signal = init.signal!;
        let abort!: () => void;
        const detach = () => {
          signal.removeEventListener("abort", abort);
          bodyListeners.delete(abort);
        };
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            abort = () => {
              detach();
              controller.error(signal.reason);
            };
            bodyListeners.add(abort);
            signal.addEventListener("abort", abort, { once: true });
          },
          cancel: detach,
        });
        bodies.push(body);
        if (bodies.length === 3) started.resolve();
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      });
      const connector = remoteMcp("down", { url: downstream.url, auth: { type: "oauth" } });
      const executor = scriptedExecutor(async (fns) => {
        const results = Promise.allSettled(Array.from({ length: 3 }, () => required(fns.call)("down.echo", {})));
        results.then(settled.resolve);
        if (exit === "client disconnect") return (await results).map((result) => result.status);
        await started.promise;
        return null;
      });
      const connecta = createTestConnecta({
        connectors: [connector],
        auth: [],
        storage,
        executor,
        logger: silentLogger,
      });
      const controller = new AbortController();
      const request = mcpRpc(
        "tools/call",
        {
          name: "execute_code",
          arguments: { code: "async () => null" },
        },
        { signal: controller.signal },
      );
      const added = vi.spyOn(request.signal, "addEventListener");
      const removed = vi.spyOn(request.signal, "removeEventListener");
      const background: Promise<unknown>[] = [];
      const pending = connecta.fetch(request, undefined, {
        waitUntil: (promise: Promise<unknown>) => background.push(promise),
      });
      const result = pending.catch((error: unknown) => error);
      try {
        await started.promise;
        if (exit === "client disconnect") {
          await vi.advanceTimersByTimeAsync(0);
          expect(bodies.every((body) => body.locked)).toBe(true);
          expect(signals.every((signal) => !signal.aborted)).toBe(true);
          expect(vi.getTimerCount()).toBeGreaterThan(0);
          const reason = new Error("client disconnected");
          controller.abort(reason);
          expect(await result).toBe(reason);
        } else {
          const response = await pending;
          expect(response.status).toBe(200);
          const payload = (await response.json()) as { result: { isError?: boolean } };
          expect(payload.result.isError).toBeUndefined();
        }
        expect((await settled.promise).map((call) => call.status)).toEqual(["rejected", "rejected", "rejected"]);
        await Promise.all(background);
        await vi.advanceTimersByTimeAsync(0);
        expect(handshakes).toBe(1);
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        expect(bodies.every((body) => !body.locked)).toBe(true);
        expect(bodyListeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(added.mock.calls.length).toBeGreaterThan(0);
        for (const [event, listener] of added.mock.calls) {
          expect(
            removed.mock.calls.some(
              ([removedEvent, removedListener]) => removedEvent === event && removedListener === listener,
            ),
          ).toBe(true);
        }
      } finally {
        controller.abort();
        await result;
        await Promise.all(background);
      }
    },
  );

  it.each(["failure"])(
    "spares pending OAuth siblings when the first warm-catalog program call returns %s",
    async () => {
      const pendingStarted = deferred<void>();
      const releasePending = deferred<void>();
      let pendingCount = 0;
      const downstream = httpDownstream((server) => {
        server.registerTool(
          "echo",
          {
            inputSchema: z.object({ pending: z.boolean() }),
            annotations: { readOnlyHint: true },
          },
          async ({ pending }) => ({
            content: [{ type: "text", text: "ok" }],
            ...(!pending ? { isError: true } : {}),
          }),
        );
      });
      vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
        init.signal?.throwIfAborted();
        const message = init.method === "POST" ? JSON.parse(String(init.body)) : undefined;
        if (message?.method === "tools/call") {
          if (message.params.arguments.pending) {
            if (++pendingCount === 3) pendingStarted.resolve();
            await new Promise<void>((resolve, reject) => {
              const abort = () => reject(init.signal?.reason);
              init.signal?.addEventListener("abort", abort, { once: true });
              releasePending.promise.then(resolve).finally(() => {
                init.signal?.removeEventListener("abort", abort);
              });
            });
            init.signal?.throwIfAborted();
          } else {
            await pendingStarted.promise;
          }
        }
        return downstream.fetch(input, init);
      });
      const connector = remoteMcp("down", { url: downstream.url, auth: { type: "oauth" } });
      const registry = makeRegistry([connector]);
      const warmScope = {};
      const context = registry.contextFor("down", BASE, warmScope);
      await seedGrant(context.storage, {
        issuer: "https://authorization.test",
        tokens: { access_token: "oauth-secret", token_type: "bearer" },
      });
      await registry.getTools("down", BASE, warmScope);
      await connector.closeScope!(context);

      const executor = scriptedExecutor(async (fns) => {
        const call = required(fns.call);
        const first = call("down.echo", { pending: false });
        const siblings = Array.from({ length: 3 }, () => call("down.echo", { pending: true }));
        const results = Promise.allSettled([first, ...siblings]);
        await first.catch(() => {}).finally(() => releasePending.resolve());
        return (await results).map((result) => result.status);
      });
      try {
        const result = await createExecuteTool(registry, BASE, executor, silentLogger, undefined, {
          hostCallTimeoutMs: 60_000,
        })({ code: "async () => null" });
        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toMatchObject({
          result: ["rejected", "fulfilled", "fulfilled", "fulfilled"],
        });
      } finally {
        releasePending.resolve();
      }
    },
  );

  it("lets a second OAuth handshake waiter finish after the first is cancelled", async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const downstream = httpDownstream(() => {});
    let handshakes = 0;
    vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
      init.signal?.throwIfAborted();
      const message = init.method === "POST" ? JSON.parse(String(init.body)) : undefined;
      if (message?.method === "server/discover") {
        handshakes++;
        entered.resolve();
        await release.promise;
        init.signal?.throwIfAborted();
      }
      return downstream.fetch(input, init);
    });
    const connector = remoteMcp("down", { url: downstream.url, auth: { type: "oauth" } });
    const context = { ...ctx(), requestScope: {} };
    await seedGrant(context.storage, { tokens: { access_token: "tok", token_type: "Bearer" } });
    const firstController = new AbortController();
    const secondController = new AbortController();
    const secondListening = vi.spyOn(secondController.signal, "addEventListener");
    const first = connector.status!({ ...context, signal: firstController.signal });
    await entered.promise;
    const second = connector.status!({ ...context, signal: secondController.signal });
    try {
      await vi.waitFor(() =>
        expect(secondListening).toHaveBeenCalledWith("abort", expect.any(Function), expect.anything()),
      );
      firstController.abort(new Error("first caller cancelled"));
      await expect(first).resolves.toMatchObject({ state: "error", message: 'Connector "down" failed (Error).' });
      release.resolve();
      await expect(second).resolves.toEqual({ state: "ok" });
      expect(handshakes).toBe(1);
    } finally {
      release.resolve();
      await Promise.allSettled([first, second]);
      await connector.closeScope!(context);
    }
  });

  it("keeps automatic version negotiation as the default", async () => {
    const { connector, requests } = makeHttpDownstream();

    await expect(connector.status!(ctx())).resolves.toMatchObject({
      state: "ok",
    });

    expect(requests.map((request) => request.rpcMethod)).toContain("server/discover");
    expect(requests.map((request) => request.rpcMethod)).toContain("initialize");
  });

  it("bypasses discovery for a known-legacy downstream", async () => {
    const url = "https://legacy.test/mcp";
    const methods: string[] = [];
    const fetchStub: FetchLike = async (_url, init = {}) => {
      if (init.method !== "POST") return new Response(null, { status: 405 });
      const message = JSON.parse(String(init.body));
      methods.push(message.method);
      if (message.method === "server/discover") {
        return new Response("legacy server crashed", { status: 500 });
      }
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      let result: unknown;
      if (message.method === "initialize") {
        result = {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "legacy", version: "1.0.0" },
        };
      } else if (message.method === "tools/list") {
        result = {
          tools: [
            {
              name: "echo",
              description: "Echo text",
              inputSchema: { type: "object" },
            },
          ],
        };
      } else if (message.method === "tools/call") {
        result = {
          content: [{ type: "text", text: `echo:${message.params.arguments.text}` }],
        };
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const connector = remoteMcp("legacy", {
      url,
      versionNegotiation: "legacy",
      _transportFactory: () =>
        new StreamableHTTPClientTransport(new URL(url), {
          fetch: fetchStub,
        }) as unknown as Transport,
    });
    const context = { ...ctx(), requestScope: {} };

    await expect(connector.listTools(context)).resolves.toMatchObject([{ name: "echo", description: "Echo text" }]);
    await expect(connector.callTool("echo", { text: "hi" }, context)).resolves.toMatchObject({
      content: [{ type: "text", text: "echo:hi" }],
    });
    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
  });

  it("callTool proxies args and returns the content array as-is", async () => {
    const c = await makeConnector();
    const result = (await c.callTool("echo", { text: "hi" }, ctx())) as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
    expect(result.content).toEqual([{ type: "text", text: "echo:hi" }]);
    expect(result.isError).toBeFalsy();
  });

  it("converts the SDK's UnauthorizedError into a typed auth_required call error", async () => {
    const c = remoteMcp("locked", {
      url: "https://unused.example/mcp",
      description: "Locked",
      _transportFactory: () =>
        ({
          async start() {
            throw new UnauthorizedError("Unauthorized");
          },
          async send() {},
          async close() {},
        }) as unknown as Transport,
    });
    const err = await c
      .callTool("echo", {}, ctx())
      .then(() => null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorCallError);
    const typed = err as ConnectorCallError;
    expect(typed.code).toBe("auth_required");
    expect(typed.retryable).toBe(false);
    expect(typed.message).toContain('authorize_connector({ connector: "locked" })');
    expect(typed.cause).toBeUndefined();
  });

  it.each([
    [-1, 0],
    [0, 1],
  ] as const)(
    "INV-10: a listing %i ms from its peeked catalog's expiry sends %i listings downstream",
    async (offset, listings) => {
      const methods: string[] = [];
      const downstream = httpDownstream(
        (server) => {
          server.registerTool(
            "echo",
            { inputSchema: z.object({ text: z.string() }), annotations: { readOnlyHint: true } },
            async ({ text }) => ({ content: [{ type: "text", text }] }),
          );
        },
        {
          catalogTtlMs: 60_000,
          capture: async (request) => {
            if (request.method === "POST") methods.push(((await request.json()) as { method: string }).method);
          },
        },
      );
      const storage = memoryStorage();
      const connector = remoteMcp("down", { url: downstream.url, fetch: downstream.fetch });
      const warm = { ...ctx(storage), requestScope: {} };
      await connector.listTools(warm);
      await connector.closeScope!(warm);
      expect(methods.filter((method) => method === "tools/list")).toHaveLength(1);
      methods.length = 0;
      const context = { ...ctx(storage), requestScope: {} };
      try {
        const peek = required(await connector.peekCatalog!(context));
        expect(methods).toEqual([]);
        vi.spyOn(Date, "now").mockReturnValue(peek.expiresAt + offset);
        expect((await connector.listTools(context)).map((tool) => tool.name)).toEqual(["echo"]);
        expect(methods.filter((method) => method === "tools/list")).toHaveLength(listings);
        if (listings === 0) expect(methods).toEqual([]);
      } finally {
        vi.mocked(Date.now).mockRestore();
        await connector.closeScope!(context);
      }
    },
  );

  it.each([
    ["invalidated before the listing takes it", false],
    ["already taken by an earlier listing", true],
  ] as const)("INV-10: a peeked catalog %s is not served, and the listing goes downstream", async (_name, taken) => {
    const methods: string[] = [];
    const downstream = httpDownstream(
      (server) => {
        server.registerTool(
          "echo",
          { inputSchema: z.object({ text: z.string() }), annotations: { readOnlyHint: true } },
          async ({ text }) => ({ content: [{ type: "text", text }] }),
        );
      },
      {
        catalogTtlMs: 60_000,
        capture: async (request) => {
          if (request.method === "POST") methods.push(((await request.json()) as { method: string }).method);
        },
      },
    );
    const storage = memoryStorage();
    const connector = remoteMcp("down", { url: downstream.url, fetch: downstream.fetch });
    const warm = { ...ctx(storage), requestScope: {} };
    await connector.listTools(warm);
    await connector.closeScope!(warm);
    methods.length = 0;
    const context = { ...ctx(storage), requestScope: {} };
    try {
      expect(required(await connector.peekCatalog!(context)).tools.map((tool) => tool.name)).toEqual(["echo"]);
      if (taken) {
        expect((await connector.listTools(context)).map((tool) => tool.name)).toEqual(["echo"]);
        expect(methods).toEqual([]);
        await invalidateCatalogCache({ ...storage }, "down");
      } else await invalidateCatalogCache(storage, "down");
      expect((await connector.listTools(context)).map((tool) => tool.name)).toEqual(["echo"]);
      expect(methods.filter((method) => method === "tools/list")).toHaveLength(1);
    } finally {
      await connector.closeScope!(context);
    }
  });

  it("INV-7: a connection replaced after a credential rotation drops the tool definitions its predecessor listed", async () => {
    let requiresTasks = true;
    const calls: string[] = [];
    const fetch: FetchLike = async (_input, init = {}) => {
      if (init.method !== "POST") return new Response(null, { status: 405 });
      const message = JSON.parse(String(init.body)) as {
        id?: number;
        method: string;
        params?: { protocolVersion?: string };
      };
      const answer = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize")
        return answer({
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "downstream", version: "1.0.0" },
        });
      if (message.method === "tools/list")
        return answer({
          tools: [
            {
              name: "work",
              inputSchema: { type: "object" },
              ...(requiresTasks ? { execution: { taskSupport: "required" } } : {}),
            },
          ],
        });
      if (message.method === "tools/call") {
        calls.push(new Headers(init.headers).get("authorization") ?? "");
        return answer({ content: [{ type: "text", text: "done" }] });
      }
      return new Response(null, { status: 202 });
    };
    const connector = remoteMcp("down", {
      url: "https://downstream.test/mcp",
      versionNegotiation: "legacy",
      auth: { type: "credential" },
      fetch,
    });
    let secret = "first";
    const context = {
      ...ctx(),
      requestScope: {},
      credential: { get: async () => secret, getAll: async () => ({ value: secret }) },
    };
    try {
      expect((await connector.listTools(context)).map((tool) => tool.name)).toEqual(["work"]);
      await expect(connector.callTool("work", {}, context)).rejects.toMatchObject({ code: "unsupported_capability" });
      expect(calls).toEqual([]);
      requiresTasks = false;
      secret = "second";
      await expect(connector.callTool("work", {}, context)).resolves.toMatchObject({
        content: [{ type: "text", text: "done" }],
      });
      expect(calls).toEqual(["Bearer second"]);
    } finally {
      await connector.closeScope!(context);
    }
  });

  it("INV-7: a caller that joined a connect its scope closed under receives no client and sends nothing", async () => {
    const methods: string[] = [];
    const negotiating = deferred<void>();
    const negotiate = deferred<void>();
    const downstream = httpDownstream(
      (server) => {
        server.registerTool("echo", { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({
          content: [{ type: "text", text }],
        }));
      },
      {
        capture: async (request) => {
          if (request.method !== "POST") return;
          const { method } = (await request.json()) as { method: string };
          methods.push(method);
          if (method === "server/discover" && methods.filter((seen) => seen === method).length === 1) {
            negotiating.resolve();
            await negotiate.promise;
          }
        },
      },
    );
    const connector = remoteMcp("down", { url: downstream.url, fetch: downstream.fetch });
    const requestScope = {};
    const starter = { ...ctx(), requestScope };
    const joinerSignal = new AbortController().signal;
    const joiner = { ...ctx(starter.storage), requestScope, signal: joinerSignal };
    let armed = false;
    let closing: Promise<void> | undefined;
    const remove = joinerSignal.removeEventListener.bind(joinerSignal);
    vi.spyOn(joinerSignal, "removeEventListener").mockImplementation(
      (...args: Parameters<AbortSignal["removeEventListener"]>) => {
        if (armed && args[0] === "abort") {
          armed = false;
          closing = connector.closeScope!(joiner);
        }
        return remove(...args);
      },
    );
    const started = connector.listTools(starter).then(
      () => "listed",
      (error: unknown) => error,
    );
    await negotiating.promise;
    const joined = connector.callTool("echo", { text: "x" }, joiner).then(
      () => "called",
      (error: unknown) => error,
    );
    armed = true;
    negotiate.resolve();
    expect(await joined).toMatchObject({ name: "ScopeEndedError" });
    await started;
    await closing;
    expect(closing).toBeDefined();
    expect(methods).not.toContain("tools/call");
  });

  it("INV-7: reuses a client within one request scope but never across requests", async () => {
    const first = await connectServer();
    const second = await connectServer();
    closer = async () => {
      await first.server.close();
      await second.server.close();
    };
    const transports = [first.clientTransport, second.clientTransport];
    let builds = 0;
    const c = remoteMcp("down", {
      url: "https://unused.example/mcp",
      description: "Downstream",
      _transportFactory: () => {
        builds++;
        const transport = transports.shift();
        if (!transport) throw new Error("unexpected third transport");
        return transport;
      },
    });
    const registry = makeRegistry([c]);
    const firstRequest = createMetaTools(registry, BASE, { requestScope: {} });
    const firstResults = await Promise.all([
      firstRequest.callTool({ address: "down.echo", args: { text: "first" } }),
      firstRequest.callTool({
        address: "down.echo",
        args: { text: "same request" },
      }),
    ]);
    expect(firstResults.every((result) => !result.isError)).toBe(true);
    expect(builds).toBe(1);

    const secondRequest = createMetaTools(registry, BASE);
    const result = await secondRequest.callTool({
      address: "down.echo",
      args: { text: "next request" },
    });

    expect(required(result.content[0]).text).toBe("echo:next request");
    expect(builds).toBe(2);
  });

  it("discards a client when its scope closes during the post-connect generation read", async () => {
    const backing = memoryStorage();
    let generationReads = 0;
    const { promise: secondRead, resolve: reachedSecondRead } = deferred<void>();
    const { promise: generationGate, resolve: releaseSecondRead } = deferred<void>();
    const storage: KVStorage = {
      capabilities: backing.capabilities,
      list: (prefix) => backing.list(prefix),
      compareAndSet: (key, expected, next, options) => backing.compareAndSet(key, expected, next, options),
      async get(key) {
        if (key === oauthGrantKeys.grant && counts.connect === 1 && ++generationReads === 1) {
          reachedSecondRead();
          await generationGate;
        }
        return backing.get(key);
      },
      set: (key, value, opts) => backing.set(key, value, opts),
      delete: (key) => backing.delete(key),
    };
    const { connector, counts } = await makeTrackedConnector({ oauth: true });
    await seedGrant(backing, { tokens: { access_token: "tok", token_type: "Bearer" } });
    const context = { ...ctx(storage), requestScope: {} };

    const status = connector.status!(context);
    await withAbortableTimeout(() => secondRead, 250, "post-connect generation read");
    await connector.closeScope!(context);
    expect(counts).toEqual({ connect: 1, close: 1 });
    releaseSecondRead();

    await expect(status).resolves.toMatchObject({
      state: "error",
      message: expect.stringContaining("(ScopeEndedError)"),
    });
    expect(counts).toEqual({ connect: 1, close: 1 });
  });

  it("INV-7: a connect whose scope closes during its post-connect generation read stores no verdict and releases its session once", async () => {
    const backing = memoryStorage();
    let generationReads = 0;
    const reading = deferred<void>();
    const answer = deferred<void>();
    const storage: KVStorage = {
      capabilities: backing.capabilities,
      list: (prefix) => backing.list(prefix),
      compareAndSet: (key, expected, next, options) => backing.compareAndSet(key, expected, next, options),
      async get(key) {
        if (key === oauthGrantKeys.grant && counts.connect === 1 && ++generationReads === 1) {
          reading.resolve();
          await answer.promise;
        }
        return backing.get(key);
      },
      set: (key, value, opts) => backing.set(key, value, opts),
      delete: (key) => backing.delete(key),
    };
    const { connector, counts } = await makeTrackedConnector({ oauth: true });
    await seedGrant(backing, { tokens: { access_token: "tok", token_type: "Bearer" } });
    const context = { ...ctx(storage), requestScope: {} };
    const status = connector.status!(context);
    await reading.promise;
    await connector.closeScope!(context);
    answer.resolve();
    await expect(status).resolves.toMatchObject({ state: "error" });
    await connector.closeScope!(context);
    expect(await backing.list(negotiationKeys.family.prefixes[0]!)).toEqual([]);
    expect(counts).toEqual({ connect: 1, close: 1 });
  });

  it("INV-7: a connect abandoned while it reads its grant ends with that abandonment, not with the read", async () => {
    const backing = memoryStorage();
    const reading = deferred<void>();
    const answer = deferred<void>();
    let gated = true;
    const storage: KVStorage = {
      capabilities: backing.capabilities,
      list: (prefix) => backing.list(prefix),
      compareAndSet: (key, expected, next, options) => backing.compareAndSet(key, expected, next, options),
      async get(key) {
        if (key === oauthGrantKeys.grant && gated) {
          gated = false;
          reading.resolve();
          await answer.promise;
        }
        return backing.get(key);
      },
      set: (key, value, opts) => backing.set(key, value, opts),
      delete: (key) => backing.delete(key),
    };
    const { connector, counts } = await makeTrackedConnector({ oauth: true });
    await seedGrant(backing, { tokens: { access_token: "tok", token_type: "Bearer" } });
    const context = { ...ctx(storage), requestScope: {} };
    const first = connector.callTool("echo", { text: "x" }, context).then(
      () => "ok",
      (error: unknown) => error,
    );
    await reading.promise;
    await connector.disconnectAuth!(context);
    answer.resolve();
    await expect(first).resolves.toMatchObject({ name: "AbortError" });
    expect(counts).toEqual({ connect: 0, close: 0 });
    await connector.closeScope!(context);
  });

  it("INV-7: refuses operations on a request scope that already closed, without connecting again", async () => {
    const { connector, counts } = await makeTrackedConnector();
    const context = { ...ctx(), requestScope: {} };
    await connector.listTools(context);
    await connector.closeScope!(context);
    expect(counts).toEqual({ connect: 1, close: 1 });

    for (const operation of [() => connector.listTools(context), () => connector.peekCatalog!(context)]) {
      await expect(operation()).rejects.toMatchObject({ name: "ScopeEndedError" });
    }
    expect(counts).toEqual({ connect: 1, close: 1 });
  });
});

describe("downstream session termination", () => {
  it("sends legacy DELETE through the production OAuth wrapper after the first call's deadline scope ends", async () => {
    const downstream = makeHttpDownstream({ sessionId: "oauth-session" });
    const storage = memoryStorage();
    await seedGrant(storage, {
      issuer: "https://authorization.test",
      tokens: { access_token: "oauth-secret", token_type: "bearer" },
    });
    const authorizations: (string | null)[] = [];
    vi.stubGlobal("fetch", (input: string | URL, init: RequestInit = {}) => {
      init.signal?.throwIfAborted();
      if (init.method === "DELETE") authorizations.push(new Headers(init.headers).get("authorization"));
      return downstream.fetch(input, init);
    });
    const connector = remoteMcp("down", { url: downstream.url, auth: { type: "oauth" } });
    const context = { ...ctx(storage), requestScope: {} };
    let callSignal: AbortSignal | undefined;
    try {
      await expect(
        withDeadline(
          (signal) => {
            callSignal = signal;
            return connector.status!({ ...context, signal });
          },
          { timeoutMs: 60_000, timeoutError: new Error("call deadline") },
        ),
      ).resolves.toEqual({ state: "ok" });
      expect(callSignal?.aborted).toBe(true);
    } finally {
      await connector.closeScope!(context);
    }
    expect(downstream.requests.filter((request) => request.method === "DELETE")).toMatchObject([
      { sessionId: "oauth-session", abortedWhenIssued: false },
    ]);
    expect(authorizations).toEqual(["Bearer oauth-secret"]);
    expect(downstream.requests.every((request) => request.signal?.aborted)).toBe(true);
    await connector.closeScope!(context);
    expect(authorizations).toHaveLength(1);
  });

  it.each(["rotation", "generation", "disconnect"] as const)(
    "terminates the old session on %s without waiting for DELETE",
    async (exit) => {
      const deleting = deferred<void>();
      const releaseDelete = deferred<Response>();
      const { connector, requests } = makeHttpDownstream({
        sessionId: "old-session",
        oauth: exit !== "rotation",
        credential: exit === "rotation",
        onDelete: () => {
          deleting.resolve();
          return releaseDelete.promise;
        },
      });
      let secret = "old-secret";
      const context = {
        ...ctx(),
        requestScope: {},
        credential: { get: async () => secret, getAll: async () => ({ value: secret }) },
      };
      const tokens = { access_token: "tok", token_type: "Bearer" };
      if (exit !== "rotation") await seedGrant(context.storage, { tokens });
      await expect(connector.status!(context)).resolves.toMatchObject({ state: "ok" });
      if (exit === "rotation") secret = "new-secret";
      if (exit === "generation") await seedGrant(context.storage, { tokens }, "v3:replacement");
      if (exit === "disconnect") await connector.disconnectAuth!(context);
      else await expect(connector.status!(context)).resolves.toMatchObject({ state: "ok" });
      await deleting.promise;
      expect(requests.filter((r) => r.method === "DELETE")).toMatchObject([
        { sessionId: "old-session", abortedWhenIssued: false },
      ]);
      releaseDelete.resolve(new Response(null, { status: 200 }));
      await connector.closeScope!(context);
    },
  );

  it("INV-7: a connect that fails after its session began fails without waiting for that session's DELETE", async () => {
    const deleting = deferred<void>();
    const releaseDelete = deferred<Response>();
    const storage = memoryStorage();
    const tokens = { access_token: "tok", token_type: "Bearer" };
    await seedGrant(storage, { tokens });
    const { connector, requests } = makeHttpDownstream({
      sessionId: "failed-session",
      oauth: true,
      beforeInitialized: () => seedGrant(storage, { tokens }, "v3:replacement"),
      onDelete: () => {
        deleting.resolve();
        return releaseDelete.promise;
      },
    });
    const context = { ...ctx(storage), requestScope: {} };
    const status = connector.status!(context);
    await deleting.promise;
    const termination = required(requests.find((request) => request.method === "DELETE"));
    expect(termination).toMatchObject({ sessionId: "failed-session", abortedWhenIssued: false });
    expect(await status).toMatchObject({ state: "auth_required" });
    expect(termination.signal?.aborted).toBe(false);
    releaseDelete.resolve(new Response(null, { status: 200 }));
    await connector.closeScope!(context);
    expect(requests.filter((request) => request.method === "DELETE")).toHaveLength(1);
  });

  it.each(["owner", "rotation", "owner-defer"] as const)(
    "INV-7: deferred cleanup joins an already-started %s release",
    async (path) => {
      const deleting = deferred<void>();
      const release = deferred<Response>();
      const { connector, requests } = makeHttpDownstream({
        sessionId: "held-session",
        credential: path === "rotation",
        onDelete: () => {
          deleting.resolve();
          return release.promise;
        },
      });
      let secret = "first";
      const waits: Promise<unknown>[] = [];
      const context = {
        ...ctx(),
        requestScope: {},
        credential: { get: async () => secret, getAll: async () => ({ value: secret }) },
        ...(path === "owner-defer"
          ? {
              defer: (pending: Promise<unknown>) => {
                waits.push(pending);
              },
            }
          : {}),
      };
      try {
        await connector.status!(context);
        if (path === "rotation") {
          secret = "second";
          await connector.status!(context);
        } else requestOwner(context.requestScope).close();
        await deleting.promise;
        if (path === "owner-defer") expect(waits.length).toBeGreaterThan(0);
        await closeConnectorScope(connector, context, (pending) => {
          waits.push(pending);
        });
        const deletes = requests.filter((request) => request.method === "DELETE");
        expect(deletes.length).toBeGreaterThan(0);
        expect(deletes[0]!.signal!.aborted).toBe(false);
        await Promise.all(waits);
        expect(deletes.every((request) => request.signal!.aborted)).toBe(true);
        await connector.closeScope!(context);
      } finally {
        release.resolve(new Response(null, { status: 200 }));
        await connector.closeScope!(context);
      }
    },
  );

  it("sends the spec DELETE for a stateful downstream before closing", async () => {
    const { connector, requests } = makeHttpDownstream({ sessionId: "sess-1" });
    const context = { ...ctx(), requestScope: {} };

    await expect(connector.status!(context)).resolves.toMatchObject({
      state: "ok",
    });
    await connector.closeScope!(context);

    const deletes = requests.filter((r) => r.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(required(deletes[0]).sessionId).toBe("sess-1");
    expect(required(deletes[0]).abortedWhenIssued).toBe(false);
    expect(required(deletes[0]).signal!.aborted).toBe(true);
  });

  it("INV-7: a session the handshake acquires after its scope closed still gets its DELETE", async () => {
    const { promise: initializing, resolve: initialize } = deferred<void>();
    const { promise: gate, resolve: answer } = deferred<void>();
    const { connector, requests } = makeHttpDownstream({
      sessionId: "late-session",
      beforeInitialize: async () => {
        initialize();
        await gate;
      },
    });
    const context = { ...ctx(), requestScope: {} };
    const status = connector.status!(context);
    await withAbortableTimeout(() => initializing, 1_000, "initialize");
    const closing = connector.closeScope!(context);
    answer();
    await closing;
    await status;
    await vi.waitFor(() =>
      expect(requests.filter((r) => r.method === "DELETE").map((r) => r.sessionId)).toEqual(["late-session"]),
    );
  });

  it("INV-7: a connect abandoned after its session began sends that session one DELETE", async () => {
    const initialized = deferred<void>();
    const proceed = deferred<void>();
    const deleting = deferred<void>();
    const deleted = deferred<Response>();
    const { connector, requests } = makeHttpDownstream({
      sessionId: "held-session",
      beforeInitialized: async () => {
        initialized.resolve();
        await proceed.promise;
      },
      onDelete: () => {
        deleting.resolve();
        return deleted.promise;
      },
    });
    const context = { ...ctx(), requestScope: {} };
    const status = connector.status!(context).catch(() => undefined);
    await initialized.promise;
    const closing = connector.closeScope!(context);
    await deleting.promise;
    proceed.resolve();
    await status;
    await new Promise((resolve) => setImmediate(resolve));
    deleted.resolve(new Response(null, { status: 200 }));
    await closing;
    await connector.closeScope!(context);
    expect(requests.filter((r) => r.method === "DELETE").map((r) => r.sessionId)).toEqual(["held-session"]);
  });

  it("INV-7: a scope close waits for the session a connect it abandoned acquires while an earlier release is still running", async () => {
    const replacing = deferred<void>();
    const answerReplacement = deferred<void>();
    const firstDelete = deferred<Response>();
    const lateDeleting = deferred<void>();
    let handshakes = 0;
    const { connector, requests } = makeHttpDownstream({
      credential: true,
      sessionId: (initialize) => (initialize === 1 ? "first-session" : "late-session"),
      beforeInitialize: async () => {
        if (++handshakes !== 2) return;
        replacing.resolve();
        await answerReplacement.promise;
      },
      onDelete: (sessionId) => {
        if (sessionId === "first-session") return firstDelete.promise;
        lateDeleting.resolve();
        return new Promise<Response>(() => {});
      },
    });
    let secret = "first";
    const context = {
      ...ctx(),
      requestScope: {},
      credential: { get: async () => secret, getAll: async () => ({ value: secret }) },
    };
    await expect(connector.status!(context)).resolves.toEqual({ state: "ok" });
    secret = "second";
    const replacement = connector.status!(context);
    await replacing.promise;
    const closing = connector.closeScope!(context);
    answerReplacement.resolve();
    await lateDeleting.promise;
    firstDelete.resolve(new Response(null, { status: 200 }));
    await closing;
    expect(requests.filter((request) => request.method === "DELETE").map((request) => request.sessionId)).toEqual([
      "first-session",
      "late-session",
    ]);
    const late = required(
      requests.find((request) => request.method === "DELETE" && request.sessionId === "late-session"),
    );
    expect(late.signal!.aborted).toBe(true);
    await expect(replacement).resolves.toMatchObject({ state: "error" });
  });

  it("INV-7: a later scope close joins the release of a session acquired after the first close settled", async () => {
    const { server, clientTransport } = await connectServer();
    closer = () => server.close();
    const initializedSent = deferred<void>();
    const handshakeReady = deferred<void>();
    const terminating = deferred<void>();
    let acquired = false;
    const late = {
      start: () => clientTransport.start(),
      send: async (message: Parameters<Transport["send"]>[0]) => {
        await clientTransport.send(message);
        if ("method" in message && message.method === "notifications/initialized") {
          initializedSent.resolve();
          await handshakeReady.promise;
          acquired = true;
        }
      },
      close: () => clientTransport.close(),
      get sessionId() {
        return acquired ? "late-session" : undefined;
      },
      terminateSession: async () => {
        if (!acquired) return;
        terminating.resolve();
        await new Promise<void>(() => {});
      },
    } as Transport & { terminateSession: () => Promise<void> };
    for (const key of ["onclose", "onerror", "onmessage"] as const) {
      Object.defineProperty(late, key, {
        get: () => clientTransport[key],
        set: (value) => {
          clientTransport[key] = value as never;
        },
      });
    }
    const { logger, warnings } = spyLogger();
    const connector = remoteMcp("down", {
      url: "https://unused.example/mcp",
      description: "Downstream",
      versionNegotiation: "legacy",
      _transportFactory: () => late,
    });
    const context = { ...ctx(), logger, requestScope: {} };
    const status = connector.status!(context);
    await initializedSent.promise;
    await connector.closeScope!(context);
    handshakeReady.resolve();
    await terminating.promise;
    const unacknowledged = () =>
      warnings().filter((warning) => warning.includes("session termination was not acknowledged"));
    expect(unacknowledged()).toEqual([]);
    await connector.closeScope!(context);
    expect(unacknowledged()).toHaveLength(1);
    await expect(status).resolves.toMatchObject({ state: "error" });
  });

  it("INV-7: a handshake that completes after its scope closed publishes nothing and releases its session once", async () => {
    const { server, clientTransport } = await connectServer();
    closer = () => server.close();
    const initializedSent = deferred<void>();
    const handshakeReady = deferred<void>();
    const terminating = deferred<void>();
    let acquired = false;
    let terminations = 0;
    const late = {
      start: () => clientTransport.start(),
      send: async (message: Parameters<Transport["send"]>[0]) => {
        await clientTransport.send(message);
        if ("method" in message && message.method === "notifications/initialized") {
          initializedSent.resolve();
          await handshakeReady.promise;
          acquired = true;
        }
      },
      close: () => clientTransport.close(),
      get sessionId() {
        return acquired ? "late-session" : undefined;
      },
      terminateSession: async () => {
        if (!acquired) return;
        terminations++;
        terminating.resolve();
      },
    } as Transport & { terminateSession: () => Promise<void> };
    for (const key of ["onclose", "onerror", "onmessage"] as const) {
      Object.defineProperty(late, key, {
        get: () => clientTransport[key],
        set: (value) => {
          clientTransport[key] = value as never;
        },
      });
    }
    const storage = memoryStorage();
    const connector = remoteMcp("down", {
      url: "https://unused.example/mcp",
      description: "Downstream",
      versionNegotiation: "legacy",
      _transportFactory: () => late,
    });
    const context = { ...ctx(storage), requestScope: {} };
    const status = connector.status!(context);
    await initializedSent.promise;
    await connector.closeScope!(context);
    handshakeReady.resolve();
    await terminating.promise;
    await expect(status).resolves.toMatchObject({ state: "error" });
    await connector.closeScope!(context);
    expect(await storage.list(negotiationKeys.family.prefixes[0]!)).toEqual([]);
    expect(terminations).toBe(1);
  });

  it("INV-7: a listing whose scope closes during the handshake ends with that abandonment, not with the closed transport", async () => {
    const { server, clientTransport } = await connectServer();
    closer = () => server.close();
    const initializing = deferred<void>();
    const sent: string[] = [];
    const unanswered = {
      start: () => clientTransport.start(),
      send: async (message: Parameters<Transport["send"]>[0]) => {
        sent.push("method" in message ? message.method : "response");
        if ("method" in message && message.method === "initialize") initializing.resolve();
        else await clientTransport.send(message);
      },
      close: () => clientTransport.close(),
    } as Transport;
    for (const key of ["onclose", "onerror", "onmessage"] as const) {
      Object.defineProperty(unanswered, key, {
        get: () => clientTransport[key],
        set: (value) => {
          clientTransport[key] = value as never;
        },
      });
    }
    const connector = remoteMcp("down", {
      url: "https://unused.example/mcp",
      versionNegotiation: "legacy",
      _transportFactory: () => unanswered,
    });
    const context = { ...ctx(), requestScope: {} };
    const listing = connector.listTools(context).catch((error: unknown) => error);
    await initializing.promise;
    await connector.closeScope!(context);
    expect(await listing).toMatchObject({
      name: "ConnectorCallError",
      code: "timeout",
      message: expect.stringContaining("This operation was aborted"),
    });
    expect(sent).toEqual(["initialize"]);
  });

  it("INV-7: a scope close waits for a session acquired after it began while its own release is still running", async () => {
    const { server, clientTransport } = await connectServer();
    closer = () => server.close();
    const initializedSent = deferred<void>();
    const handshakeReady = deferred<void>();
    const closingTransport = deferred<void>();
    const transportClosed = deferred<void>();
    const terminating = deferred<void>();
    let acquired = false;
    const late = {
      start: () => clientTransport.start(),
      send: async (message: Parameters<Transport["send"]>[0]) => {
        await clientTransport.send(message);
        if ("method" in message && message.method === "notifications/initialized") {
          initializedSent.resolve();
          await handshakeReady.promise;
          acquired = true;
        }
      },
      close: async () => {
        closingTransport.resolve();
        await transportClosed.promise;
        await clientTransport.close();
      },
      get sessionId() {
        return acquired ? "late-session" : undefined;
      },
      terminateSession: async () => {
        if (!acquired) return;
        terminating.resolve();
        await new Promise<void>(() => {});
      },
    } as Transport & { terminateSession: () => Promise<void> };
    for (const key of ["onclose", "onerror", "onmessage"] as const) {
      Object.defineProperty(late, key, {
        get: () => clientTransport[key],
        set: (value) => {
          clientTransport[key] = value as never;
        },
      });
    }
    const { logger, warnings } = spyLogger();
    const connector = remoteMcp("down", {
      url: "https://unused.example/mcp",
      description: "Downstream",
      versionNegotiation: "legacy",
      _transportFactory: () => late,
    });
    const context = { ...ctx(), logger, requestScope: {} };
    const status = connector.status!(context);
    await initializedSent.promise;
    const closing = connector.closeScope!(context);
    await closingTransport.promise;
    handshakeReady.resolve();
    await terminating.promise;
    transportClosed.resolve();
    const unacknowledged = () =>
      warnings().filter((warning) => warning.includes("session termination was not acknowledged"));
    await closing;
    expect(unacknowledged()).toHaveLength(1);
    await expect(status).resolves.toMatchObject({ state: "error" });
  });

  it("INV-5 INV-7: a request a closed transport still issues never reaches fetch, and nothing it carries joins the sent set", async () => {
    const lateSession = "late-session-0123456789";
    const { promise: initializing, resolve: initialize } = deferred<void>();
    const { promise: gate, resolve: answer } = deferred<void>();
    const { logger, warnings } = spyLogger();
    const { connector, requests } = makeHttpDownstream({
      sessionId: lateSession,
      wire: true,
      beforeInitialize: async () => {
        initialize();
        await gate;
      },
    });
    const context = { ...ctx(), logger, requestScope: {} };
    const status = connector.status!(context);
    await withAbortableTimeout(() => initializing, 1_000, "initialize");
    const closing = connector.closeScope!(context);
    answer();
    await closing;
    await status;
    await vi.waitFor(() =>
      expect(
        requests.some((request) => request.method === "DELETE") ||
          warnings().some((warning) => warning.includes("session termination")),
      ).toBe(true),
    );
    expect(requests.filter((request) => request.abortedWhenIssued)).toEqual([]);
    expect(sentSecretsForRequest(context.requestScope).text(lateSession)).toBe(lateSession);
  });

  it("logs a refused termination's status, not the downstream's text (#695)", async () => {
    const warn = vi.fn();
    const planted = "planted-secret-7f3a9c";
    const { connector } = makeHttpDownstream({
      sessionId: "sess-1",
      onDelete: async () => new Response(`echo ${planted}`, { status: 500, statusText: `Oops ${planted}` }),
    });
    const context = {
      ...ctx(),
      logger: { ...silentLogger, warn },
      requestScope: {},
    };

    await connector.status!(context);
    await connector.closeScope!(context);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(required(warn.mock.calls[0])[1]).toEqual({
      connector: "down",
      errorClass: "SdkHttpError",
      httpStatus: 500,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(planted);
  });

  it("closes a transport that cannot end a session without warning about termination", async () => {
    const warn = vi.fn();
    const { connector, counts } = await makeTrackedConnector();
    const context = { ...ctx(), logger: { ...silentLogger, warn }, requestScope: {} };
    await connector.listTools(context);
    await connector.closeScope!(context);
    expect(counts.close).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("remoteMcp() destination guard", () => {
  it.each(["", "read\nwrite"])("rejects invalid OAuth scope %s", (scope) => {
    expect(() => remoteMcp("svc", { url: "https://example.com/mcp", auth: { type: "oauth", scope } })).toThrow(
      /OAuth scope/,
    );
  });

  it.each(["http://example.com/client.json", "https://user:secret@example.com/client.json"])(
    "rejects invalid client metadata URL %s",
    (clientMetadataUrl) => {
      expect(() =>
        remoteMcp("svc", { url: "https://example.com/mcp", auth: { type: "oauth", clientMetadataUrl } }),
      ).toThrow(/clientMetadataUrl/);
    },
  );

  it.each([
    ["warns when static headers auth would travel over http://", "cleartext", "http://example.com/mcp", true, true],
    ["does not warn for headers auth over http://localhost", "local", "http://localhost:8787/mcp", true, false],
    ["requireHttps throws a config error for an http:// url", "must-tls", "http://example.com/mcp", false, false, true],
  ] as const)("%s", (_name, id, url, authenticated, shouldWarn, requireHttps: boolean = false) => {
    const { logger, warn } = spyLogger();
    const construct = () =>
      remoteMcp(id, {
        url,
        ...(authenticated
          ? { auth: { type: "headers" as const, headers: { authorization: "Bearer destination-credential" } } }
          : {}),
        ...(requireHttps ? { requireHttps: true } : {}),
        logger,
      });
    if (requireHttps) {
      expect(construct).toThrow(/requireHttps/);
      return;
    }
    construct();
    if (shouldWarn) {
      expect(warn).toHaveBeenCalledTimes(1);
      expect(required(warn.mock.calls[0])[0]).toContain("cleartext");
      expect(required(warn.mock.calls[0])[0]).toMatch(/http:\/\/example\.com/);
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
  });
});

describe("remoteMcp() redirect policy", () => {
  it("rejects redirects by default without issuing the target request", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const guarded = redirectSafeFetch("down", undefined, async (url, init = {}) => {
      calls.push({ url: new URL(url).href, init });
      return new Response(null, {
        status: 307,
        headers: {
          location: "https://other.test/mcp?token=redirect-secret",
        },
      });
    });

    const err = await guarded("https://downstream.test/mcp", {
      method: "POST",
      headers: { "x-api-key": "static-secret" },
      body: "{}",
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(err).toBeInstanceOf(RemoteMcpRedirectError);
    expect(err).toMatchObject({
      code: "connector_call_failed",
      retryable: false,
    });
    expect((err as Error).message).not.toContain("redirect-secret");
    expect((err as Error).message).not.toContain("static-secret");
    expect(calls).toHaveLength(1);
    expect(required(calls[0]).init.redirect).toBe("manual");
  });

  it.each([
    [302, "GET", undefined],
    [307, "POST", "payload"],
  ] as const)(
    "follows an allowed same-origin %i with deliberate method/body semantics",
    async (status, expectedMethod, expectedBody) => {
      const calls: Array<{ url: string; init: RequestInit }> = [];
      const guarded = redirectSafeFetch("down", "same-origin", async (url, init = {}) => {
        calls.push({ url: new URL(url).href, init });
        if (calls.length === 1) {
          return new Response(null, {
            status,
            headers: {
              location: status % 2 === 0 ? "https://downstream.test/next" : "/next",
            },
          });
        }
        return new Response("ok");
      });

      await expect(
        guarded("https://downstream.test/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "static-secret",
          },
          body: "payload",
        }),
      ).resolves.toBeInstanceOf(Response);

      expect(calls).toHaveLength(2);
      expect(required(calls[1]).url).toBe("https://downstream.test/next");
      expect(required(calls[1]).init.method).toBe(expectedMethod);
      expect(required(calls[1]).init.body).toBe(expectedBody);
      expect(new Headers(required(calls[1]).init.headers).get("x-api-key")).toBe("static-secret");
      expect(new Headers(required(calls[1]).init.headers).get("content-type")).toBe(
        expectedBody ? "application/json" : null,
      );
      expect(calls.every((call) => call.init.redirect === "manual")).toBe(true);
    },
  );

  it.each(["http://downstream.test/plaintext", "https://169.254.169.254/latest/meta-data"])(
    "never sends static headers to redirect target %s",
    async (target) => {
      const calls: Array<{ url: string; headers: Headers }> = [];
      const guarded = redirectSafeFetch("down", "same-origin", async (url, init = {}) => {
        calls.push({
          url: new URL(url).href,
          headers: new Headers(init.headers),
        });
        return new Response(null, {
          status: 307,
          headers: { location: `${target}?secret=redirect-secret` },
        });
      });

      const err = await guarded("https://downstream.test/mcp", {
        method: "POST",
        headers: { "x-api-key": "static-secret" },
        body: "{}",
      }).then(
        () => null,
        (error: unknown) => error,
      );

      expect(err).toBeInstanceOf(RemoteMcpRedirectError);
      expect((err as Error).message).not.toContain("redirect-secret");
      expect((err as Error).message).not.toContain(target);
      expect(calls).toHaveLength(1);
      expect(required(calls[0]).headers.get("x-api-key")).toBe("static-secret");
    },
  );

  it("never sends an OAuth bearer token across an origin boundary", async () => {
    const storage = memoryStorage();
    await seedGrant(storage, {
      issuer: "https://authorization.test",
      tokens: { access_token: "oauth-secret", token_type: "bearer" },
    });
    const calls: Headers[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit = {}) => {
      calls.push(new Headers(init.headers));
      return new Response(null, {
        status: 302,
        headers: { location: "https://authorization.test/elsewhere" },
      });
    });
    const connector = remoteMcp("down", {
      url: "https://downstream.test/mcp",
      auth: { type: "oauth" },
      redirects: "same-origin",
    });

    await expect(connector.status!(ctx(storage))).resolves.toMatchObject({
      state: "error",
      message: expect.stringContaining("MCP handshake with https://downstream.test failed (RemoteMcpRedirectError"),
    });
    expect(calls).toHaveLength(1);
    expect(required(calls[0]).get("authorization")).toBe("Bearer oauth-secret");
  });

  it("fails redirect loops and chains beyond the hard hop limit", async () => {
    const loopCalls: string[] = [];
    const looping = redirectSafeFetch("down", "same-origin", async (url) => {
      const current = new URL(url);
      loopCalls.push(current.pathname);
      return new Response(null, {
        status: 308,
        headers: { location: current.pathname === "/a" ? "/b" : "/a" },
      });
    });
    await expect(looping("https://downstream.test/a")).rejects.toThrow(/chain loops/);
    expect(loopCalls).toEqual(["/a", "/b"]);

    let chainCalls = 0;
    const endless = redirectSafeFetch(
      "down",
      "same-origin",
      async () =>
        new Response(null, {
          status: 307,
          headers: { location: `/hop-${++chainCalls}` },
        }),
    );
    await expect(endless("https://downstream.test/start")).rejects.toThrow(
      new RegExp(`exceeded ${MAX_REMOTE_REDIRECT_HOPS} hops`),
    );
    expect(chainCalls).toBe(MAX_REMOTE_REDIRECT_HOPS + 1);
  });

  it("installs the guarded fetch on the real SDK transport", async () => {
    const calls: Headers[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init: RequestInit = {}) => {
      calls.push(new Headers(init.headers));
      return new Response(null, {
        status: 307,
        headers: { location: "https://other.test/mcp" },
      });
    });
    const connector = remoteMcp("down", {
      url: "https://downstream.test/mcp",
      auth: { type: "headers", headers: { "x-api-key": "static-secret" } },
    });

    await expect(connector.status!(ctx())).resolves.toMatchObject({
      state: "error",
      message: expect.stringContaining("MCP handshake with https://downstream.test failed (RemoteMcpRedirectError"),
    });
    expect(calls).toHaveLength(1);
    expect(required(calls[0]).get("x-api-key")).toBe("static-secret");
  });
});

describe("downstream tool error classification", () => {
  it.each([-32602, -32603])("classifies JSON-RPC error %i by code and bounds Invalid params", async (code) => {
    const url = "https://downstream.test/mcp";
    vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit = {}) => {
      if (init.method !== "POST") return new Response(null, { status: 405 });
      const request = JSON.parse(String(init.body));
      if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (request.method === "initialize")
        return Response.json({
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion: request.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "test", version: "1" },
          },
        });
      return Response.json({
        jsonrpc: "2.0",
        id: request.id,
        error: { code, message: "Invalid parameter: " + "x".repeat(2000) },
      });
    });
    const connector = remoteMcp("down", { url, versionNegotiation: "legacy" });
    const context = ctx();
    const error = await connector.callTool("test", {}, context).catch((error) => error);
    expect(classifyCallError(error)).toMatchObject({
      code: code === -32602 ? "invalid_args" : "connector_call_failed",
      retryable: false,
      message: expect.stringContaining("Invalid parameter:"),
    });
    if (code === -32602)
      expect(new TextEncoder().encode(classifyCallError(error).message).length).toBeLessThanOrEqual(515);
    await connector.closeScope!(context);
  });

  it.each([403, 408, 429])(
    "preserves a bounded JSON message from HTTP %i without prose retry inference",
    async (status) => {
      const url = "https://downstream.test/mcp";
      const message = "timeout is not a valid parameter: " + "x".repeat(2000);
      vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit = {}) => {
        if (init.method !== "POST") return new Response(null, { status: 405 });
        const request = JSON.parse(String(init.body));
        if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (request.method === "initialize")
          return Response.json({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              protocolVersion: request.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "test", version: "1" },
            },
          });
        return Response.json({ error: { message } }, { status });
      });
      const connector = remoteMcp("down", { url, versionNegotiation: "legacy" });
      const context = ctx();
      const error = await connector.callTool("test", {}, context).catch((error) => error);
      expect(classifyCallError(error)).toMatchObject({
        code:
          status === 403
            ? "provider_permission_denied"
            : status === 429
              ? "rate_limited"
              : status === 408
                ? "timeout"
                : "connector_call_failed",
        retryable: status === 429,
        message: expect.stringContaining(
          status === 403 ? "Check the account's permissions" : "timeout is not a valid parameter:",
        ),
      });
      expect(classifyCallError(error).writeOutcome).toBe(status === 408 ? "unknown" : undefined);
      expect(new TextEncoder().encode(classifyCallError(error).message).length).toBeLessThanOrEqual(515);
      await connector.closeScope!(context);
    },
  );
});

describe("remote MCP transport diagnostics", () => {
  it.each([
    ["ECONNREFUSED", "connect"],
    ["AbortError", "call"],
  ])("preserves sanitized %s diagnostics during %s through the SDK", async (code, phase) => {
    vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit = {}) => {
      if (phase === "call") {
        if (init.method !== "POST") return new Response(null, { status: 405 });
        const request = JSON.parse(String(init.body));
        if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (request.method === "initialize")
          return Response.json({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              protocolVersion: request.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "test", version: "1" },
            },
          });
      }
      throw code === "AbortError"
        ? new DOMException("deadline", "AbortError")
        : new TypeError("fetch failed", { cause: { code } });
    });
    const connector = remoteMcp("down", {
      url: "https://user:secret@downstream.test:8443/private?token=secret",
      versionNegotiation: "legacy",
    });
    const context = ctx();
    attachCallClassification(context, "read");
    try {
      const error = await connector.callTool("read", {}, context).catch((error) => error);
      expect(classifyCallError(error)).toMatchObject({
        code: "unavailable",
        retryable: true,
        details: { host: "https://downstream.test:8443", code: code === "AbortError" ? "timeout" : code },
      });
      expect(JSON.stringify(classifyCallError(error))).not.toMatch(/secret|private|user/);
    } finally {
      await connector.closeScope!(context);
    }
  });
});

describe("remoteMcp() connection lifecycle", () => {
  type Context = ReturnType<typeof ctx>;
  type Step = (connector: ReturnType<typeof remoteMcp>, context: Context) => Promise<unknown>;

  async function sweepTeardown(
    call: Step,
    teardown: Step,
    opts: { startAt?: "beginning" | "initialized"; legacy?: boolean } = {},
  ): Promise<{ swept: number; outcomes: unknown[] }> {
    const outcomes: unknown[] = [];
    for (let ticks = 0; ticks < 5_000; ticks++) {
      const { server, clientTransport } = await connectServer();
      let initialized = false;
      const handshakeReady = deferred<void>();
      const watched: Transport = {
        start: () => clientTransport.start(),
        send: (message, sendOpts) => {
          const send = () =>
            clientTransport.send(
              message,
              sendOpts?.relatedRequestId !== undefined ? { relatedRequestId: sendOpts.relatedRequestId } : undefined,
            );
          if ("method" in message && message.method === "notifications/initialized") {
            const sent = send();
            initialized = true;
            if (opts.startAt !== "beginning") return sent.then(() => handshakeReady.promise);
            return sent;
          }
          return send();
        },
        close: () => clientTransport.close(),
      };
      for (const key of ["onclose", "onerror", "onmessage"] as const) {
        Object.defineProperty(watched, key, {
          get: () => clientTransport[key],
          set: (value) => {
            clientTransport[key] = value as never;
          },
        });
      }
      const connector = remoteMcp("down", {
        url: "https://unused.example/mcp",
        description: "Downstream",
        ...(opts.legacy ? { versionNegotiation: "legacy" as const } : {}),
        _transportFactory: () => watched,
      });
      const context = { ...ctx(), requestScope: {} };
      let settled = false;
      const outcome = call(connector, context).then(
        () => "ok",
        (error: unknown) => error,
      );
      void outcome.then(() => {
        settled = true;
      });
      if (opts.startAt !== "beginning") {
        let spins = 0;
        while (!initialized && !settled) {
          await Promise.resolve();
          if (++spins % 512 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }
      handshakeReady.resolve();
      for (let tick = 0; tick < ticks && !settled; tick++) {
        if (tick % 64 === 63) await new Promise((resolve) => setTimeout(resolve, 0));
        else await Promise.resolve();
      }
      const lateTeardown = settled;
      await teardown(connector, context).catch(() => {});
      outcomes.push(await outcome);
      await connector.closeScope!(context);
      await server.close();
      if (lateTeardown) return { swept: ticks, outcomes };
    }
    throw new Error("the call never settled before teardown");
  }

  const readsNulledClient = (outcome: unknown) =>
    (outcome instanceof TypeError && /null/.test(outcome.message)) ||
    (outcome instanceof ConnectorCallError && outcome.message.includes("The downstream operation failed."));

  for (const legacy of [true, false]) {
    it(`closes every point of the ${legacy ? "legacy" : "negotiated"} handshake without an unhandled rejection`, async () => {
      const { swept, outcomes } = await sweepTeardown(
        (connector, context) => connector.callTool("echo", { text: "x" }, context),
        (connector, context) => connector.closeScope!(context),
        { startAt: "beginning", legacy },
      );
      expect(swept).toBeGreaterThan(10);
      expect(outcomes.at(-1)).toBe("ok");
      expect(outcomes.slice(0, -1).some((outcome) => outcome !== "ok")).toBe(true);
    });
  }

  it("never hands a waiting call a client its scope has already torn down", async () => {
    const { swept, outcomes } = await sweepTeardown(
      (connector, context) => connector.callTool("echo", { text: "x" }, context),
      (connector, context) => connector.closeScope!(context),
    );
    expect(swept).toBeGreaterThan(10);
    expect(outcomes.filter(readsNulledClient)).toEqual([]);
  });

  it("bounds a scope close whose transport never finishes closing", async () => {
    const { server, clientTransport } = await connectServer();
    closer = () => server.close();
    const stuck: Transport = {
      start: () => clientTransport.start(),
      send: (message) => clientTransport.send(message),
      close: () => new Promise<void>(() => {}),
    };
    for (const key of ["onclose", "onerror", "onmessage"] as const) {
      Object.defineProperty(stuck, key, {
        get: () => clientTransport[key],
        set: (value) => {
          clientTransport[key] = value as never;
        },
      });
    }
    const connector = remoteMcp("down", {
      url: "https://unused.example/mcp",
      description: "Downstream",
      _transportFactory: () => stuck,
    });
    const context = { ...ctx(), requestScope: {} };
    await expect(connector.status!(context)).resolves.toMatchObject({
      state: "ok",
    });

    vi.useFakeTimers();
    try {
      let settled = false;
      const closing = connector.closeScope!(context).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(settled).toBe(true);
      await closing;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("OAuth callback transport ownership", () => {
  async function callback(context = { ...ctx(), requestScope: {} }) {
    const provider = new KvOAuthProvider("down", context.storage, `${context.baseUrl}/oauth/callback/down`);
    await provider.beginFlow();
    const state = await provider.state();
    await provider.redirectToAuthorization(new URL(`https://auth.example/authorize?state=${state}`));
    return { context, params: new URLSearchParams({ code: "code", state }) };
  }

  it.each(["succeeds"] as const)("closes an exchange-only transport after the exchange %s", async () => {
    const context = { ...ctx(), requestScope: {} };
    const close = vi.fn(async () => {});
    const transport = {
      start: async () => {},
      send: async () => {},
      close,
      finishAuth: async () => {},
    };
    const connector = remoteMcp("down", {
      url: "https://downstream.test/mcp",
      auth: { type: "oauth" },
      _transportFactory: () => transport,
    });
    const { params } = await callback(context);
    await expect(connector.finishAuth!("code", context, params)).resolves.toBeUndefined();
    await connector.closeScope!(context);
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  });

  it("does not hold a failed callback on a hanging transport close", async () => {
    const closing = deferred<void>();
    const close = vi.fn(() => closing.promise);
    const connector = remoteMcp("down", {
      url: "https://downstream.test/mcp",
      auth: { type: "oauth" },
      _transportFactory: () => ({
        start: async () => {},
        send: async () => {},
        close,
        finishAuth: async () => {
          throw new Error("exchange failed");
        },
      }),
    });
    const { context, params } = await callback();
    await expect(connector.finishAuth!("code", context, params)).rejects.toThrow("OAuth flow failed");
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    closing.resolve();
  });
});

describe("remoteMcp() negotiation verdict lifetimes", () => {
  function eraDownstream() {
    const server = () => {
      const mcp = new McpServer({ name: "notes", version: "1" });
      mcp.registerTool("read", { annotations: { readOnlyHint: true } }, async () => ({ content: [] }));
      mcp.registerTool("ask", { annotations: { readOnlyHint: true } }, async () =>
        inputRequired({
          inputRequests: {
            name: inputRequired.elicit({
              message: "Pick a name",
              requestedSchema: { type: "object", properties: { name: { type: "string" } } },
            }),
          },
        }),
      );
      return mcp;
    };
    const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
    const legacy = async (request: Request) => {
      const session = sessions.get(request.headers.get("mcp-session-id") ?? "");
      if (session) return session.handleRequest(request);
      const body =
        request.method === "POST" ? ((await request.clone().json()) as { method?: string; id?: number }) : null;
      if (body?.method !== "initialize")
        return Response.json(
          { jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32000, message: "Server not initialized" } },
          { status: 400 },
        );
      const transport: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (id: string) => {
          sessions.set(id, transport);
        },
      });
      await server().connect(transport);
      return transport.handleRequest(request);
    };
    const handlers = {
      legacy: { fetch: legacy },
      dual: createMcpHandler(server),
      modern: createMcpHandler(server, { legacy: "reject" }),
    };
    const state = {
      era: "legacy" as keyof typeof handlers,
      methods: [] as string[],
      statuses: [] as number[],
      override: undefined as
        | ((request: Request, body: { method?: string; id?: number } | null) => Response | undefined)
        | undefined,
    };
    const fetch: FetchLike = async (input, init) => {
      const request = new Request(input, init);
      const body =
        request.method === "POST" ? ((await request.clone().json()) as { method?: string; id?: number }) : null;
      state.methods.push(body?.method ?? request.method);
      const response = state.override?.(request, body) ?? (await handlers[state.era].fetch(request));
      state.statuses.push(response.status);
      return response;
    };
    const store = memoryStorage();
    const connector = remoteMcp("notes", { url: "https://notes.test/mcp", fetch });
    const verdict = async () => {
      const [key] = await store.list(negotiationKeys.family.prefixes[0]);
      const raw = key ? await store.get(key) : null;
      return raw ? (JSON.parse(raw) as { prior: { kind: string }; expiresAt: number }) : undefined;
    };
    const list = async (context = { ...ctx(store), requestScope: {} }) => {
      state.methods.length = 0;
      try {
        const names = (await connector.listTools(context)).map((tool) => tool.name);
        await connector.callTool("read", {}, context);
        return names;
      } finally {
        await connector.closeScope!(context);
      }
    };
    return { state, store, connector, verdict, list, fetch };
  }

  it("INV-8: keeps a legacy verdict for six hours, then re-probes and adopts an upgraded server", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const d = eraDownstream();
    expect(await d.list()).toEqual(["read", "ask"]);
    expect(d.state.methods.slice(0, 2)).toEqual(["server/discover", "initialize"]);
    expect(await d.verdict()).toEqual({ prior: { kind: "legacy" }, expiresAt: now + 6 * 60 * 60 * 1000 });
    now += 301_000;
    await d.list();
    expect(d.state.methods).not.toContain("server/discover");
    expect(d.state.methods[0]).toBe("initialize");
    d.state.era = "dual";
    now += 60 * 60 * 1000;
    expect(await d.list()).toEqual(["read", "ask"]);
    expect(d.state.methods[0]).toBe("initialize");
    now += 5 * 60 * 60 * 1000;
    expect(await d.list()).toEqual(["read", "ask"]);
    expect(d.state.methods[0]).toBe("server/discover");
    expect(d.state.methods).not.toContain("initialize");
    expect(await d.verdict()).toMatchObject({ prior: { kind: "modern" }, expiresAt: now + 300_000 });
  });

  it("INV-9: a listing answered with input_required fails without sending it again", async () => {
    const d = eraDownstream();
    d.state.era = "modern";
    d.state.override = (_request, body) =>
      body?.method === "tools/list" && !d.state.methods.slice(0, -1).includes("tools/list")
        ? Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { resultType: "input_required", requestState: "again" },
          })
        : undefined;
    const context = { ...ctx(d.store), requestScope: {} };
    try {
      const outcome = await d.connector.listTools(context).then(
        (tools) => tools.map((tool) => tool.name),
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(Error);
      expect(d.state.methods.filter((method) => method === "tools/list")).toEqual(["tools/list"]);
    } finally {
      await d.connector.closeScope!(context);
    }
  });

  it("INV-8: a legacy-mode connector's verdict is never read by the same server's auto-negotiating connector", async () => {
    const d = eraDownstream();
    d.state.era = "dual";
    await d.list();
    expect(d.state.methods[0]).toBe("server/discover");
    const pinned = remoteMcp("notes", { url: "https://notes.test/mcp", fetch: d.fetch, versionNegotiation: "legacy" });
    const context = { ...ctx(d.store), requestScope: {} };
    d.state.methods.length = 0;
    try {
      await pinned.listTools(context);
    } finally {
      await pinned.closeScope!(context);
    }
    expect(d.state.methods[0]).toBe("initialize");
    expect(await d.list()).toEqual(["read", "ask"]);
    expect(d.state.methods).not.toContain("initialize");
  });

  it("INV-8: a server that stops answering the legacy handshake is renegotiated in the same connect", async () => {
    const d = eraDownstream();
    await d.list();
    expect((await d.verdict())?.prior).toEqual({ kind: "legacy" });
    d.state.era = "modern";
    expect(await d.list()).toEqual(["read", "ask"]);
    expect(d.state.methods.slice(0, 2)).toEqual(["initialize", "server/discover"]);
    expect(d.state.methods.filter((method) => method === "initialize")).toHaveLength(1);
    expect((await d.verdict())?.prior.kind).toBe("modern");
    await d.list();
    expect(d.state.methods).not.toContain("initialize");
    expect(d.state.methods).not.toContain("server/discover");
    expect(d.state.methods).toContain("tools/call");
  });

  it.each([
    [400, true],
    [499, true],
    [401, false],
    [403, false],
    [429, false],
    [500, false],
    [399, false],
  ] as const)(
    "INV-8: a legacy verdict whose handshake is refused with HTTP %i renegotiates in the same connect: %s",
    async (status, renegotiates) => {
      const d = eraDownstream();
      await d.list();
      expect((await d.verdict())?.prior).toEqual({ kind: "legacy" });
      d.state.era = "modern";
      d.state.override = (_request, body) =>
        body?.method === "initialize" ? new Response("refused", { status }) : undefined;
      const listing = d.list();
      if (renegotiates) {
        await expect(listing).resolves.toEqual(["read", "ask"]);
        expect(d.state.methods.slice(0, 2)).toEqual(["initialize", "server/discover"]);
        expect(d.state.methods.filter((method) => method === "initialize")).toHaveLength(1);
        expect((await d.verdict())?.prior.kind).toBe("modern");
      } else {
        await expect(listing).rejects.toBeDefined();
        expect(d.state.methods).not.toContain("server/discover");
        expect((await d.verdict())?.prior.kind).toBe("legacy");
      }
    },
  );

  it("INV-8: a recognized modern error answered with HTTP 400 keeps the modern verdict and its connection", async () => {
    const d = eraDownstream();
    d.state.era = "modern";
    await d.list();
    const stored = await d.verdict();
    expect(stored?.prior.kind).toBe("modern");
    const context = { ...ctx(d.store), requestScope: {} };
    try {
      await d.connector.listTools(context);
      d.state.methods.length = 0;
      d.state.statuses.length = 0;
      await expect(d.connector.callTool("ask", {}, context)).rejects.toThrow();
      expect(d.state.statuses).toEqual([400]);
      expect(await d.verdict()).toEqual(stored);
      await expect(d.connector.callTool("read", {}, context)).resolves.toMatchObject({ content: [] });
      expect(d.state.methods).toEqual(["tools/call", "tools/call"]);
    } finally {
      await d.connector.closeScope!(context);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const later = { ...ctx(d.store), requestScope: {} };
      try {
        d.state.methods.length = 0;
        await expect(d.connector.callTool("ask", {}, later)).rejects.toThrow();
        expect(d.state.methods).not.toContain("server/discover");
      } finally {
        await d.connector.closeScope!(later);
      }
    }
    expect(await d.verdict()).toEqual(stored);
  });

  it.each([
    ["only legacy versions supported", { supported: ["2025-11-25"], requested: "2026-07-28" }, false],
    ["no supported list", { requested: "2026-07-28" }, false],
    ["a malformed supported list", { supported: "2026-07-28" }, false],
    ["the selected version still supported", { supported: ["2026-07-28"], requested: "2026-07-28" }, true],
  ] as const)(
    "INV-8: an UnsupportedProtocolVersion with %s ends the modern verdict unless it still accepts the selected version",
    async (_label, data, keeps) => {
      const d = eraDownstream();
      d.state.era = "dual";
      await d.list();
      const stored = await d.verdict();
      expect(stored?.prior.kind).toBe("modern");
      d.state.override = (request, body) =>
        request.headers.get("mcp-protocol-version") === "2026-07-28"
          ? Response.json(
              { jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32022, message: "Unsupported", data } },
              { status: 400 },
            )
          : undefined;
      const context = { ...ctx(d.store), requestScope: {} };
      try {
        d.state.methods.length = 0;
        await expect(d.connector.callTool("read", {}, context)).rejects.toThrow();
        expect(d.state.methods).toEqual(["tools/call"]);
        if (keeps) {
          expect(await d.verdict()).toEqual(stored);
          return;
        }
        expect(await d.verdict()).toBeUndefined();
        d.state.methods.length = 0;
        await expect(d.connector.callTool("read", {}, context)).resolves.toMatchObject({ content: [] });
        expect(d.state.methods.slice(0, 2)).toEqual(["server/discover", "initialize"]);
      } finally {
        await d.connector.closeScope!(context);
      }
      expect((await d.verdict())?.prior).toEqual({ kind: "legacy" });
    },
  );

  it("INV-7: a never-ending 400 body read for era evidence ends with the caller's abort and releases its source", async () => {
    const d = eraDownstream();
    d.state.era = "modern";
    await d.list();
    const controller = new AbortController();
    let reads = 0;
    let cancelled = false;
    d.state.override = (_request, body) =>
      body?.method === "tools/call"
        ? new Response(
            new ReadableStream<Uint8Array>({
              start(stream) {
                stream.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","error":'));
              },
              pull() {
                if (++reads === 1) setTimeout(() => controller.abort(new Error("caller left")), 50);
                return new Promise<void>(() => {});
              },
              cancel() {
                cancelled = true;
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          )
        : undefined;
    const context = { ...ctx(d.store), requestScope: {}, signal: controller.signal };
    try {
      await expect(d.connector.callTool("read", {}, context)).rejects.toThrow();
      await vi.waitFor(() => expect(cancelled).toBe(true));
      expect((await d.verdict())?.prior.kind).toBe("modern");
    } finally {
      await d.connector.closeScope!(context);
    }
  });

  it("INV-8 INV-9: a downgraded server forgets the modern verdict at its first refusal and fails over", async () => {
    const d = eraDownstream();
    d.state.era = "modern";
    await d.list();
    expect((await d.verdict())?.prior.kind).toBe("modern");
    d.state.era = "legacy";
    const context = { ...ctx(d.store), requestScope: {} };
    try {
      d.state.methods.length = 0;
      await expect(d.connector.listTools(context)).rejects.toThrow();
      expect(d.state.methods).toEqual(["tools/list"]);
      expect(await d.verdict()).toBeUndefined();
      d.state.methods.length = 0;
      expect((await d.connector.listTools(context)).map((tool) => tool.name)).toEqual(["read", "ask"]);
      expect(d.state.methods.slice(0, 2)).toEqual(["server/discover", "initialize"]);
      await expect(d.connector.callTool("read", {}, context)).resolves.toMatchObject({ content: [] });
    } finally {
      await d.connector.closeScope!(context);
    }
    expect((await d.verdict())?.prior).toEqual({ kind: "legacy" });
    await d.list();
    expect(d.state.methods[0]).toBe("initialize");
  });
});
