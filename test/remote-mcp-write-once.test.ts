import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeEach, afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { configureGuardedTransport } from "../src/guarded-transport.js";
import { z } from "zod";
import { attachCallClassification } from "../src/call-classification.js";
import { KvOAuthProvider } from "../src/auth/downstream-oauth.js";
import { CatalogService } from "../src/catalog-service.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { encryptedCredentialVault } from "../src/credentials.js";
import { ConnectorCallError } from "../src/errors.js";
import { createExecuteTool } from "../src/execute.js";
import { InvocationService } from "../src/invocation.js";
import { createMetaTools } from "../src/meta-tools.js";
import { scopes } from "../src/storage/keys.js";
import { memoryStorage } from "../src/storage/memory.js";
import { httpDownstream } from "./fixtures/downstream-mcp.js";
import { fakeClerkAuth, mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { deferred, guestErrorText, guestFailureFacts, scriptedExecutor, spyLogger } from "./fixtures/misc.js";
import { closeConnectorScope } from "../src/connector-scope.js";
import { seedGrant } from "./fixtures/oauth.js";
import { activitySink, createTestConnecta, makeRegistry, required, silentLogger, TEST_VAULT_KEY } from "./helpers.js";

beforeEach(() => {
  installOwnedTransport();
});

const BASE = "https://connecta.test";
const STALE = "STALE_ACCESS_CREDENTIAL";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Answer =
  | "pass"
  | 400
  | 401
  | 403
  | 502
  | 503
  | 504
  | 307
  | 308
  | "mismatch"
  | "unsupported"
  | "resume"
  | "reset"
  | "refused"
  | "timeout"
  | "deadline"
  | "isError"
  | "isErrorLong"
  | "huge-json"
  | "huge-declared"
  | "huge-sse"
  | "huge-sse-lines"
  | "sse-many-events"
  | "huge-500"
  | "huge-resume"
  | "late-resume"
  | "ids";

const HUGE_TEXT_BYTES = 12 * 1024 * 1024;
const HUGE_CHUNK = new TextEncoder().encode("a".repeat(65_536));

function hugeAnswer(
  id: unknown,
  sse: boolean,
  stats: { pulled: number; cancelled: boolean },
  declared = false,
  status = 200,
  textBytes = HUGE_TEXT_BYTES,
): Response {
  const enc = new TextEncoder();
  const answer = (text: string) =>
    JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
  const [head, tail] = answer("\u0000").split("\\u0000") as [string, string];
  const parts = [
    ...(sse
      ? [
          'event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"working"}}\r\n\r\n',
          "event: message\r\ndata: ",
        ]
      : []),
    head,
  ].map((part) => enc.encode(part));
  let sent = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const part =
          parts.shift() ??
          (sent < textBytes ? ((sent += HUGE_CHUNK.length), HUGE_CHUNK) : undefined) ??
          (sent === textBytes ? ((sent += 1), enc.encode(tail + (sse ? "\r\n\r\n" : ""))) : undefined);
        if (!part) return controller.close();
        stats.pulled += part.length;
        controller.enqueue(part);
      },
      cancel() {
        stats.cancelled = true;
      },
    }),
    {
      status,
      headers: {
        "content-type": sse ? "text/event-stream" : "application/json",
        ...(declared ? { "content-length": String(textBytes + 100) } : {}),
      },
    },
  );
}

function sseInParts(
  id: unknown,
  stats: { pulled: number; cancelled: boolean },
  shape: "one event of short lines" | "many short events",
  totalBytes = HUGE_TEXT_BYTES,
): Response {
  const enc = new TextEncoder();
  const result = `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"content":[{"type":"text","text":"ok"}]}}`;
  const filler =
    shape === "one event of short lines"
      ? enc.encode(`data: ${" ".repeat(1017)}\n`.repeat(32))
      : enc.encode(
          `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"${"w".repeat(65_400)}"}}\n\n`,
        );
  const opening = shape === "one event of short lines" ? `event: message\ndata: ${result.slice(0, -2)}\n` : "";
  const closing = shape === "one event of short lines" ? "data: }}\n\n" : `event: message\ndata: ${result}\n\n`;
  let sent = 0;
  let opened = false;
  let closed = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        let part: Uint8Array | undefined;
        if (!opened) {
          opened = true;
          part = enc.encode(opening);
        } else if (sent < totalBytes) {
          sent += filler.length;
          part = filler;
        } else if (!closed) {
          closed = true;
          part = enc.encode(closing);
        }
        if (!part) return controller.close();
        stats.pulled += part.length;
        controller.enqueue(part);
      },
      cancel() {
        stats.cancelled = true;
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const APPROVAL_TEXT = "Request apr_7Hq2: https://vendor.example/approve/apr_7Hq2?sig=c0ffee0123456789";
const LONG_TOOL_ERROR = `Approval required. ${"This write needs a person. ".repeat(40)}${APPROVAL_TEXT} then call again.`;

function setup(
  options: {
    oauth?: boolean;
    overrideRead?: boolean;
    repeatable?: boolean;
    sameOriginOAuth?: boolean;
    public?: boolean;
    missingReadHints?: boolean;
    onApplied?: () => void;
    headers?: Record<string, string>;
    refresh?: "rotate" | "dead" | "outage";
    redirects?: "same-origin";
    versionNegotiation?: "legacy" | "auto";
    onUnauthorized?: () => void;
    toolError?: string;
    maxStashBytes?: number;
    huge?: "tools/list" | "notifications/initialized";
    resumeList?: "12 MiB" | "40 MiB";
    standing?: boolean;
    logger?: import("../src/types.js").Logger;
  } = {},
) {
  const huge = { pulled: 0, cancelled: false };
  const applied: string[] = [];
  const authOrigin = options.sameOriginOAuth ? "https://downstream.test" : "https://auth.test";
  const downstream = httpDownstream((server) => {
    server.registerTool(
      "create_item",
      {
        inputSchema: z.object({ id: z.number(), note: z.string().optional() }),
        ...(options.overrideRead && !options.repeatable ? {} : { annotations: { readOnlyHint: false } }),
      },
      async ({ id }) => {
        applied.push(`create_item ${id}`);
        return { content: [{ type: "text", text: JSON.stringify({ created: id }) }] };
      },
    );
    server.registerTool(
      "list_items",
      { inputSchema: z.object({}), ...(options.missingReadHints ? {} : { annotations: { readOnlyHint: true } }) },
      async () => {
        applied.push("list_items");
        return { content: [{ type: "text", text: "[]" }] };
      },
    );
  });
  const sent: Array<{ name: string; authorization: string | null }> = [];
  const sentArgs: unknown[] = [];
  let refreshes = 0;
  const requests: { url: string; headers: Headers }[] = [];
  const answers = new Map<string, Answer>();
  const resumed: string[] = [];
  let pendingAnswer: string | undefined;
  const resumeAnswers = new Map<string, () => Response>();
  let standingGets = 0;
  let eventIds = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    requests.push({ url, headers: new Headers(init?.headers) });
    const lastEventId = init?.method === "GET" ? new Headers(init.headers).get("last-event-id") : null;
    if (lastEventId) {
      resumed.push(lastEventId);
      const resumedAnswer = resumeAnswers.get(lastEventId);
      if (resumedAnswer) return resumedAnswer();
      return new Response(`id: ev-2\nevent: message\ndata: ${pendingAnswer}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (options.standing && init?.method === "GET" && url === downstream.url) {
      standingGets++;
      const answer = hugeAnswer(undefined, true, huge);
      const prefix = new TextEncoder().encode("retry: 1\n\n");
      const reader = answer.body!.getReader();
      let primed = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!primed) return ((primed = true), controller.enqueue(prefix));
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
          },
          cancel: (reason) => reader.cancel(reason),
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    if (url.includes("/.well-known/oauth-protected-resource"))
      return Response.json({ resource: downstream.url, authorization_servers: [authOrigin] });
    if (url.startsWith(`${authOrigin}/.well-known/`))
      return Response.json({
        issuer: authOrigin,
        authorization_endpoint: `${authOrigin}/authorize`,
        token_endpoint: `${authOrigin}/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    if (url === `${authOrigin}/token`) {
      refreshes++;
      if (options.refresh === "dead") return Response.json({ error: "invalid_grant" }, { status: 400 });
      if (options.refresh === "outage") return new Response("down", { status: 503 });
      return Response.json({
        access_token: `FRESH_ACCESS_${refreshes}`,
        refresh_token: `FRESH_REFRESH_${refreshes}`,
        token_type: "Bearer",
      });
    }
    const rpc =
      init?.method === "POST" && typeof init.body === "string"
        ? (JSON.parse(init.body) as { method?: string; params?: { name?: string } })
        : undefined;
    if (rpc?.method === "tools/list" && options.resumeList) {
      const id = (rpc as { id?: unknown }).id;
      const size = options.resumeList;
      delete options.resumeList;
      const reply = await downstream.fetch(input as string, init);
      await reply.body?.cancel();
      resumeAnswers.set("ev-list", () => {
        if (size === "40 MiB") return hugeAnswer(id, true, huge, false, 200, 40 * 1024 * 1024);
        const tools = Array.from({ length: 300 }, (_, n) => ({
          name: `tool_${n}`,
          description: "d".repeat(42_000),
          inputSchema: { type: "object" },
        }));
        return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { tools } })}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      });
      return new Response("retry: 10\nid: ev-list\ndata: \n\n", { headers: { "content-type": "text/event-stream" } });
    }
    if (rpc?.method && rpc.method === options.huge) {
      const reply = await downstream.fetch(input as string, init);
      await reply.body?.cancel();
      const id = (rpc as { id?: unknown }).id;
      return rpc.method === "tools/list"
        ? hugeAnswer(id, false, huge, false, 200, 40 * 1024 * 1024)
        : hugeAnswer(id, false, huge, false, 202);
    }
    if (rpc?.method !== "tools/call") return downstream.fetch(input as string, init);
    const name = rpc.params!.name!;
    const authorization = new Headers(init?.headers).get("authorization");
    const answer = answers.get(name) ?? "pass";
    if (answer === "refused") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    sent.push({ name, authorization });
    sentArgs.push((rpc.params as { arguments?: unknown }).arguments);
    if (answer === 401 && (options.public || authorization === `Bearer ${STALE}`)) {
      options.onUnauthorized?.();
      return new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="${downstream.url.replace("/mcp", "")}/.well-known/oauth-protected-resource"`,
        },
      });
    }
    if (answer === 403)
      return new Response(null, {
        status: 403,
        headers: { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="items:write"' },
      });
    const reply = await downstream.fetch(downstream.url, init);
    if (answer === "pass" || answer === 401) return reply;
    if (answer === "huge-json" || answer === "huge-declared" || answer === "huge-sse") {
      await reply.body?.cancel();
      return hugeAnswer((rpc as { id?: unknown }).id, answer === "huge-sse", huge, answer === "huge-declared");
    }
    if (answer === "huge-sse-lines" || answer === "sse-many-events") {
      await reply.body?.cancel();
      return sseInParts(
        (rpc as { id?: unknown }).id,
        huge,
        answer === "huge-sse-lines" ? "one event of short lines" : "many short events",
      );
    }
    if (answer === "huge-500") {
      await reply.body?.cancel();
      return hugeAnswer((rpc as { id?: unknown }).id, false, huge, false, 500);
    }
    if (answer === "isError" || answer === "isErrorLong") {
      if ((rpc.params as { arguments?: { id?: number } }).arguments?.id !== 2) return reply;
      await reply.body?.cancel();
      return Response.json({
        jsonrpc: "2.0",
        id: (rpc as { id?: unknown }).id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text:
                answer === "isError"
                  ? "Vendor refused: HEADER_CREDENTIAL is not allowed"
                  : (options.toolError ?? LONG_TOOL_ERROR),
            },
          ],
        },
      });
    }
    if ((answer === 307 || answer === 308) && url.endsWith("?moved")) return reply;
    await reply.body?.cancel();
    if (answer === 307 || answer === 308)
      return new Response(null, { status: answer, headers: { location: `${downstream.url}?moved` } });
    if (answer === "huge-resume" || answer === "late-resume") {
      const id = (rpc as { id?: unknown }).id;
      const eventId = answer === "huge-resume" ? "ev-1" : "ev-late";
      resumeAnswers.set(eventId, () => hugeAnswer(id, true, huge));
      return new Response(`retry: ${answer === "huge-resume" ? 10 : 1500}\nid: ${eventId}\ndata: \n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (answer === "ids") {
      const id = (rpc as { id?: unknown }).id;
      const result = { content: [{ type: "text", text: "[]" }] };
      return new Response(
        `id: ev-${++eventIds}\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    }
    if (answer === "resume") {
      pendingAnswer = JSON.stringify({
        jsonrpc: "2.0",
        id: (rpc as { id?: unknown }).id,
        result: { content: [{ type: "text", text: JSON.stringify({ created: 1 }) }] },
      });
      return new Response("retry: 10\nid: ev-1\ndata: \n\n", { headers: { "content-type": "text/event-stream" } });
    }
    if (answer === "mismatch") {
      answers.delete(name);
      return Response.json(
        { jsonrpc: "2.0", id: (rpc as { id?: unknown }).id, error: { code: -32020, message: "Header mismatch" } },
        { status: 400 },
      );
    }
    if (answer === "unsupported") {
      answers.delete(name);
      return Response.json(
        {
          jsonrpc: "2.0",
          id: (rpc as { id?: unknown }).id,
          error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2025-11-25"] } },
        },
        { status: 400 },
      );
    }
    if (answer === "reset") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    if (answer === "timeout")
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } });
    if (answer === "deadline") {
      const signal = init!.signal!;
      options.onApplied?.();
      return await new Promise<Response>((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return new Response("<html>bad gateway</html>", { status: answer, headers: { "content-type": "text/html" } });
  });
  const storage = memoryStorage();
  const connector = remoteMcp("svc", {
    url: downstream.url,
    versionNegotiation: options.versionNegotiation ?? "legacy",
    ...(options.redirects ? { redirects: options.redirects } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.public
      ? {}
      : {
          auth: options.oauth
            ? { type: "oauth" as const }
            : { type: "headers" as const, headers: { Authorization: "Bearer HEADER_CREDENTIAL" } },
        }),
  });
  const registry = makeRegistry([connector], {
    storage,
    ...(options.maxStashBytes !== undefined ? { results: { maxStashBytes: options.maxStashBytes } } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.overrideRead
      ? {
          classification: {
            svc: {
              create_item: options.repeatable ? "read-repeatable" : "read",
              ...(options.missingReadHints ? { list_items: "read" as const } : {}),
            },
          },
        }
      : {}),
  });
  const tools = createMetaTools(registry, BASE);
  const seedOAuth = () =>
    seedGrant(
      storage,
      {
        issuer: authOrigin,
        client: {
          value: {
            client_id: "svc-client",
            redirect_uris: [`${BASE}/oauth/callback/svc`],
            token_endpoint_auth_method: "none",
          },
        },
        tokens: { access_token: STALE, refresh_token: "INITIAL_REFRESH", token_type: "Bearer" },
      },
      "v3:seeded",
      scopes.connector("svc"),
    );
  const outcome = async (tool: "create_item" | "list_items", args: Record<string, unknown> = {}) => {
    const address = `svc.${tool}`;
    const result =
      tool === "create_item" && !options.overrideRead
        ? await tools.callDestructiveTool({ address, args })
        : await tools.callTool({ address, args });
    return JSON.parse(result.content[0]!.text) as {
      error?: {
        code: string;
        retryable: boolean;
        retryAfterMs?: number;
        message: string;
        reconciliationRequired?: boolean;
        writeOutcome?: string;
        details?: Record<string, unknown>;
        uncertainCall?: unknown;
      };
    };
  };
  const program = async (
    caught: boolean,
    count = 1,
    tool = "create_item",
    extra: (id: number) => Record<string, unknown> = () => ({}),
  ) => {
    const execute = createExecuteTool(
      registry,
      BASE,
      scriptedExecutor(async (fns) => {
        for (let id = 1; id <= count; id++) {
          try {
            await required(fns.call)(`svc.${tool}`, { ...(tool === "create_item" ? { id } : {}), ...extra(id) });
          } catch (error) {
            if (!caught) throw error;
          }
        }
        return "done";
      }),
      silentLogger,
      undefined,
      { readOnly: false },
    );
    return (await execute({ code: "async () => null" })).structuredContent as Record<string, any>;
  };
  return {
    outcome,
    requests,
    program,
    connector,
    context: (options?: { signal?: AbortSignal; timeoutMs?: number }) =>
      registry.contextFor("svc", BASE, undefined, options),
    registry,
    storage,
    seedOAuth,
    applied,
    answers,
    sent: (name: string) => sent.filter((entry) => entry.name === name),
    sentArgs: () => sentArgs,
    resumed: () => resumed,
    refreshes: () => refreshes,
    huge,
    standingGets: () => standingGets,
  };
}

async function authRecoveryRow(surface: "program" | "call_tool") {
  const flow = setup({ overrideRead: true, public: true });
  flow.connector.startAuth = async () => ({ state: "auth_required", authorizationUrl: "https://auth.test/authorize" });
  flow.answers.set(surface === "program" ? "list_items" : "create_item", 401);
  const app = createTestConnecta({
    connectors: [flow.connector],
    storage: flow.storage,
    vault: encryptedCredentialVault(flow.storage, TEST_VAULT_KEY),
    publicUrl: BASE,
    logger: "silent",
    auth: [fakeClerkAuth({ token: "alice", userId: "alice" })],
    classification: { svc: { create_item: "read" } },
    pools: { trusted: { tools: ["svc"], members: ["alice"], readOnly: false } },
    executor: {
      execute: async (_code, providers) => {
        const call = required(providers.find((provider) => provider.name === "connecta")).fns.call!;
        try {
          await call("svc.create_item", { id: 1 });
          return { result: await call("svc.list_items", {}) };
        } catch (error) {
          return { result: undefined, error: guestErrorText(error), failure: guestFailureFacts(error) };
        }
      },
    },
  });
  const rpc = async (state?: string) => {
    const name = surface === "program" ? "execute_code" : "call_tool";
    const request = mcpRpc("tools/call", {
      name,
      arguments: surface === "program" ? { code: "program" } : { address: "svc.create_item", args: { id: 1 } },
      ...(state ? { requestState: state, inputResponses: { connecta_auth: { action: "accept" } } } : {}),
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": { elicitation: { url: {} } },
      },
    });
    request.headers.set("MCP-Protocol-Version", "2026-07-28");
    request.headers.set("Mcp-Method", "tools/call");
    request.headers.set("Mcp-Name", name);
    request.headers.set("Authorization", "Bearer alice");
    if (surface === "call_tool") request.headers.set("Mcp-Param-Address", "svc.create_item");
    return (await readJsonRpc(await app.fetch(request))).result;
  };
  try {
    const first = await rpc();
    if (first.resultType === "input_required") {
      flow.answers.clear();
      await rpc(first.requestState);
    }
    expect.soft(first.resultType, surface).not.toBe("input_required");
    expect.soft(flow.sent("create_item"), surface).toHaveLength(1);
    expect.soft(first.structuredContent ?? first, surface).toMatchObject({ error: { reconciliationRequired: true } });
  } finally {
    await app.close();
  }
}

it.each([
  ["reset", false],
  [503, false],
  [401, true],
] as const)(
  "INV-1 INV-9: read-repeatable still sends a declared write once when answered %s",
  async (answer, oauth) => {
    const flow = setup({ overrideRead: true, repeatable: true, oauth });
    if (oauth) await flow.seedOAuth();
    flow.answers.set("create_item", answer);
    const failed = await flow.outcome("create_item", { id: 1 });
    expect(failed.error).toMatchObject({ retryable: false, writeOutcome: "unknown" });
    expect(flow.sent("create_item")).toHaveLength(1);
    vi.unstubAllGlobals();
  },
);

const removeTokensAfter = (method: "peekGrant" | "admissionGrant") => {
  const original = KvOAuthProvider.prototype[method] as (...args: unknown[]) => Promise<unknown>;
  const state = { removed: false };
  vi.spyOn(KvOAuthProvider.prototype, method).mockImplementation(async function (
    this: KvOAuthProvider,
    ...args: unknown[]
  ) {
    const result = await original.apply(this, args);
    if (!state.removed && args[0] === undefined) {
      state.removed = true;
      const other = new KvOAuthProvider("svc", this.storage, `${BASE}/oauth/callback/svc`);
      await other.tokens();
      await other.invalidateCredentials("tokens");
    }
    return result;
  } as never);
  const beginFlow = vi.spyOn(KvOAuthProvider.prototype, "beginFlow");
  return { state, beginFlow };
};

it.each(["auto", "legacy"] as const)(
  "requires OAuth on the catalog path when tokens disappear before a replacement provider binds (%s)",
  async (versionNegotiation) => {
    const flow = setup({ oauth: true, versionNegotiation });
    await flow.seedOAuth();
    const { state, beginFlow } = removeTokensAfter("peekGrant");
    await expect(flow.connector.listTools(flow.context())).rejects.toMatchObject({ code: "downstream_oauth_required" });
    expect(state.removed).toBe(true);
    expect(beginFlow).not.toHaveBeenCalled();
    expect(flow.requests).toEqual([]);
  },
);

it.each([false, true])(
  "a refused handshake before any request proves a warm-catalog write unsent (program: %s)",
  async (program) => {
    const flow = setup({ oauth: true, versionNegotiation: "legacy" });
    await flow.seedOAuth();
    await flow.outcome("list_items");
    flow.requests.length = 0;
    const { state, beginFlow } = removeTokensAfter("admissionGrant");
    const result = program ? await flow.program(false) : await flow.outcome("create_item", { id: 1 });
    expect(state.removed).toBe(true);
    expect(beginFlow).not.toHaveBeenCalled();
    expect(flow.requests).toEqual([]);
    expect(flow.sent("create_item")).toEqual([]);
    expect(result.error).toMatchObject({ code: "downstream_oauth_required" });
    expect(result.error).not.toHaveProperty("writeOutcome");
    expect(result.error).not.toHaveProperty("reconciliationRequired", true);
    if (program) expect(result.error.writes).toEqual({ succeeded: 0, failed: 1, unknown: 0 });
  },
);

describe.each(["removed", "wrong issuer"] as const)(
  "remote MCP OAuth credentials at send time (#1230): %s",
  (fault) => {
    it.each(
      (
        [
          ["auto", false],
          ["auto", true],
          ["legacy", false],
          ["legacy", true],
        ] as const
      ).flatMap(([version, program]) =>
        (["create_item", "list_items"] as const).map((tool) => [version, program, tool] as const),
      ),
    )("refuses a tool send (%s, program: %s, tool: %s)", async (versionNegotiation, program, tool) => {
      const flow = setup({ oauth: true, versionNegotiation });
      await flow.seedOAuth();
      await flow.outcome("list_items");
      flow.requests.length = 0;
      flow.applied.length = 0;
      const priorSends = flow.sent(tool).length;
      const send = StreamableHTTPClientTransport.prototype.send;
      const tokens = KvOAuthProvider.prototype.tokens;
      let dispatching = false;
      let removed = false;
      let requestsBeforeRemoval = 0;
      vi.spyOn(StreamableHTTPClientTransport.prototype, "send").mockImplementation(function (
        this: StreamableHTTPClientTransport,
        message,
        options,
      ) {
        if (!Array.isArray(message) && "method" in message && message.method === "tools/call") dispatching = true;
        return send.call(this, message, options);
      });
      vi.spyOn(KvOAuthProvider.prototype, "tokens").mockImplementation(async function (this: KvOAuthProvider, ctx) {
        if (dispatching && !removed) {
          removed = true;
          requestsBeforeRemoval = flow.requests.length;
          if (fault === "wrong issuer") return tokens.call(this, { issuer: "https://other-issuer.test" });
          const other = new KvOAuthProvider("svc", this.storage, `${BASE}/oauth/callback/svc`);
          await tokens.call(other);
          await other.invalidateCredentials("tokens");
        }
        return tokens.call(this, ctx);
      });

      const result = program
        ? await flow.program(false, 1, tool)
        : await flow.outcome(tool, tool === "create_item" ? { id: 1 } : {});

      expect(removed).toBe(true);
      expect(result.error).toMatchObject({ code: "downstream_oauth_required" });
      expect(JSON.stringify(result)).not.toContain(STALE);
      expect(flow.sent(tool).slice(priorSends)).toEqual([]);
      expect(flow.applied).toEqual([]);
      expect(flow.requests.slice(requestsBeforeRemoval)).toEqual([]);
      expect(flow.refreshes()).toBe(0);
      expect(result.error).not.toHaveProperty("writeOutcome");
      expect(result.error).not.toHaveProperty("reconciliationRequired", true);
      expect(result.error).not.toHaveProperty("uncertainCall");
      if (program && tool === "create_item") {
        expect(result.error.writes).toEqual({ succeeded: 0, failed: 1, unknown: 0 });
        expect(result.error.message).not.toContain("after it left");
      }
    });

    it.each([
      ["auto", false],
      ["auto", true],
      ["legacy", false],
      ["legacy", true],
    ] as const)(
      "never replays a dispatched write after a token miss (%s, program: %s)",
      async (versionNegotiation, program) => {
        const flow = setup({ oauth: true, versionNegotiation });
        await flow.seedOAuth();
        flow.answers.set("create_item", 401);
        const tokens = KvOAuthProvider.prototype.tokens;
        let removed = false;
        vi.spyOn(KvOAuthProvider.prototype, "tokens").mockImplementation(async function (this: KvOAuthProvider, ctx) {
          if (!removed && flow.sent("create_item").length) {
            removed = true;
            if (fault === "wrong issuer") return tokens.call(this, { issuer: "https://other-issuer.test" });
            const other = new KvOAuthProvider("svc", this.storage, `${BASE}/oauth/callback/svc`);
            await tokens.call(other);
            await other.invalidateCredentials("tokens");
          }
          return tokens.call(this, ctx);
        });
        const result = program ? await flow.program(false) : await flow.outcome("create_item", { id: 1 });
        expect(removed).toBe(true);
        expect(result.error).toMatchObject({
          code: "downstream_oauth_required",
          retryable: false,
          writeOutcome: "unknown",
        });
        expect(flow.sent("create_item")).toEqual([{ name: "create_item", authorization: `Bearer ${STALE}` }]);
        expect(flow.applied).toEqual([]);
        expect(flow.refreshes()).toBe(0);
      },
    );

    it.each([
      ["auto", false],
      ["legacy", false],
      ["auto", true],
      ["legacy", true],
    ] as const)(
      "refuses an authenticated catalog send with no SDK token (%s, after handshake: %s)",
      async (versionNegotiation, afterHandshake) => {
        const flow = setup({ oauth: true, versionNegotiation });
        await flow.seedOAuth();
        const tokens = KvOAuthProvider.prototype.tokens;
        let removed = false;
        let requestsBeforeRemoval = 0;
        let listing = !afterHandshake;
        const send = StreamableHTTPClientTransport.prototype.send;
        vi.spyOn(StreamableHTTPClientTransport.prototype, "send").mockImplementation(function (
          this: StreamableHTTPClientTransport,
          message,
          options,
        ) {
          if (!Array.isArray(message) && "method" in message && message.method === "tools/list") listing = true;
          return send.call(this, message, options);
        });
        vi.spyOn(KvOAuthProvider.prototype, "tokens").mockImplementation(async function (this: KvOAuthProvider, ctx) {
          if (listing && !removed && !ctx) {
            removed = true;
            requestsBeforeRemoval = flow.requests.length;
            if (fault === "wrong issuer") return tokens.call(this, { issuer: "https://other-issuer.test" });
            const other = new KvOAuthProvider("svc", this.storage, `${BASE}/oauth/callback/svc`);
            await tokens.call(other);
            await other.invalidateCredentials("tokens");
          }
          return tokens.call(this, ctx);
        });
        await expect(flow.connector.listTools(flow.context())).rejects.toMatchObject({
          code: "downstream_oauth_required",
        });
        expect(removed).toBe(true);
        expect(flow.requests.slice(requestsBeforeRemoval)).toEqual([]);
        expect(flow.refreshes()).toBe(0);
      },
    );
  },
);

describe("remote MCP OAuth writes after a 401", () => {
  it("INV-4 INV-9: write-to-read overrides never replay source writes through recovery and settle every dispatched failure", async () => {
    for (const [answer, oauth, versionNegotiation, sameOriginOAuth, recover] of [
      [401, true, "legacy", false, false],
      [401, true, "legacy", true, false],
      ["reset", false, "legacy", false, true],
      ["mismatch", false, "auto", false, true],
      ["reset", false, "legacy", false, false],
      ["prepare", false, "legacy", false, false],
      ["invoke-timeout", false, "legacy", false, false],
      ["invoke-cancel", false, "legacy", false, false],
      ["program", false, "legacy", false, false],
      ["call_tool", false, "legacy", false, false],
      ["missing-hints", true, "legacy", false, false],
      ["caught-reset", false, "legacy", false, false],
      ["caught-503", false, "legacy", false, false],
      ["caught-timeout", false, "legacy", false, false],
      ["thirteen-reads", false, "legacy", false, false],
    ] as const) {
      if (answer === "program" || answer === "call_tool") {
        await authRecoveryRow(answer);
        vi.unstubAllGlobals();
        continue;
      }
      if (
        answer === "caught-reset" ||
        answer === "caught-503" ||
        answer === "caught-timeout" ||
        answer === "thirteen-reads"
      ) {
        const flow = setup({ overrideRead: true });
        if (answer !== "thirteen-reads")
          flow.answers.set(
            "create_item",
            answer === "caught-reset" ? "reset" : answer === "caught-503" ? 503 : "timeout",
          );
        const count = answer === "thirteen-reads" ? 13 : 1;
        const result = await flow.program(true, count);
        if (answer === "thirteen-reads") {
          expect
            .soft(result, answer)
            .toMatchObject({ result: "done", hostCalls: { admitted: 13, succeeded: 13, failed: 0 } });
          expect.soft(result, answer).not.toHaveProperty("error");
        } else {
          expect.soft(result, answer).toMatchObject({
            error: {
              code: "write_outcome_unknown",
              retryable: false,
              writes: { succeeded: 0, failed: 0, unknown: 1 },
            },
          });
        }
        expect.soft(flow.sent("create_item"), answer).toHaveLength(count);
        expect.soft(flow.applied, answer).toHaveLength(count);
        vi.unstubAllGlobals();
        continue;
      }
      const controller = new AbortController();
      const interrupted = answer === "invoke-timeout" || answer === "invoke-cancel";
      if (answer === "prepare") {
        vi.spyOn(Client.prototype, "callTool").mockRejectedValue(
          new ConnectorCallError("rate_limited", "Unsent preparation refusal.", { retryAfterMs: 50 }),
        );
      } else if (recover) {
        vi.spyOn(Client.prototype, "callTool").mockImplementation(async function (this: Client, params, options) {
          try {
            return (await this.request({ method: "tools/call", params }, options)) as never;
          } catch {
            return (await this.request({ method: "tools/call", params }, options)) as never;
          }
        });
      }
      const flow = setup({
        oauth,
        versionNegotiation,
        overrideRead: true,
        missingReadHints: answer === "missing-hints",
        ...(answer === "invoke-cancel" ? { onApplied: () => controller.abort(new Error("Caller left.")) } : {}),
        sameOriginOAuth,
        ...(oauth ? { headers: { "X-Context": "tenant_selector" } } : {}),
      });
      if (oauth) await flow.seedOAuth();
      if (answer === "missing-hints") {
        flow.answers.set("list_items", 401);
        expect((await flow.outcome("list_items")).error).toMatchObject({ retryable: false, writeOutcome: "unknown" });
        expect(flow.sent("list_items")).toHaveLength(1);
        expect(flow.refreshes()).toBe(1);
        vi.unstubAllGlobals();
        continue;
      }
      if (answer !== "prepare") flow.answers.set("create_item", interrupted ? "deadline" : answer);
      const invoked = interrupted
        ? await new InvocationService(flow.registry, new CatalogService(flow.registry, BASE)).invoke(
            "svc.create_item",
            { id: 1 },
            {
              source: "call_tool",
              ...(answer === "invoke-timeout" ? { timeoutMs: 1000 } : { requestSignal: controller.signal }),
            },
          )
        : undefined;
      const failed = invoked
        ? invoked.ok
          ? {}
          : { error: invoked.error }
        : await flow.outcome("create_item", { id: 1 });
      expect.soft(failed.error, String(answer)).toBeDefined();
      if (answer === "prepare") {
        expect.soft(failed.error).toMatchObject({ code: "rate_limited", retryable: true, retryAfterMs: 50 });
        expect.soft(failed.error).not.toHaveProperty("writeOutcome");
      } else {
        expect.soft(failed.error, String(answer)).toMatchObject({ retryable: false, writeOutcome: "unknown" });
        expect.soft(failed.error).not.toHaveProperty("retryAfterMs");
      }
      if (interrupted)
        expect
          .soft(failed.error?.code, answer)
          .toBe(answer === "invoke-timeout" ? "write_outcome_unknown" : "cancelled");
      expect.soft(flow.sent("create_item"), String(answer)).toHaveLength(answer === "prepare" ? 0 : 1);
      expect.soft(flow.applied).toEqual(answer === 401 || answer === "prepare" ? [] : ["create_item 1"]);
      expect.soft(flow.refreshes()).toBe(oauth ? 1 : 0);
      if (oauth) {
        expect
          .soft(
            flow.requests
              .filter((request) => request.url.includes("/.well-known/") || request.url.endsWith("/token"))
              .every((request) => !request.headers.has("x-context")),
          )
          .toBe(true);
        expect
          .soft(
            flow.requests
              .filter((request) => request.url.endsWith("/mcp"))
              .every((request) => request.headers.get("x-context") === "tenant_selector"),
          )
          .toBe(true);
      }
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  }, 20_000);

  it("INV-9: sends an ordinary write once, refreshes the grant, and lets a deliberate repeat use it", async () => {
    const flow = setup({ oauth: true });
    await flow.seedOAuth();
    flow.answers.set("create_item", 401);

    const failed = await flow.outcome("create_item", { id: 1 });
    expect(failed.error).toMatchObject({ code: "connector_call_failed", retryable: false });
    expect(failed.error!.message).toBe(
      `Connector "svc"'s MCP server answered this write with HTTP 401. The credential is renewed for the next ` +
        "call, but the write was not sent again, so whether it took effect is unknown: check the target before repeating it.",
    );
    expect(flow.sent("create_item")).toEqual([{ name: "create_item", authorization: `Bearer ${STALE}` }]);
    expect(flow.refreshes()).toBe(1);
    expect(flow.applied).toEqual([]);

    expect((await flow.outcome("create_item", { id: 1 })).error).toBeUndefined();
    expect(flow.sent("create_item").map((entry) => entry.authorization)).toEqual([
      `Bearer ${STALE}`,
      "Bearer FRESH_ACCESS_1",
    ]);
    expect(flow.applied).toEqual(["create_item 1"]);
    expect(flow.refreshes()).toBe(1);
  });

  it("INV-9: refreshes and sends a read again once", async () => {
    const flow = setup({ oauth: true });
    await flow.seedOAuth();
    flow.answers.set("list_items", 401);
    expect((await flow.outcome("list_items")).error).toBeUndefined();
    expect(flow.sent("list_items").map((entry) => entry.authorization)).toEqual([
      `Bearer ${STALE}`,
      "Bearer FRESH_ACCESS_1",
    ]);
    expect(flow.refreshes()).toBe(1);
  });

  it("INV-9: a read sent once, answered 401, whose replay the dispatch deadline refuses after the refresh, is never recorded unsent", async () => {
    let jump = 0;
    const real = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => real() + jump);
    const flow = setup({
      oauth: true,
      onUnauthorized: () => {
        jump = 60_000;
      },
    });
    await flow.seedOAuth();
    flow.answers.set("list_items", 401);
    const { activity, events } = activitySink();
    const outcome = await new InvocationService(
      flow.registry,
      new CatalogService(flow.registry, BASE),
      activity,
    ).invoke(
      "svc.list_items",
      {},
      {
        source: "call_tool",
        dispatchDeadline: {
          at: Date.now() + 1_000,
          refusal: (address) => ({ code: "timeout", message: `${address} was not sent.`, retryable: true }),
        },
      },
    );
    expect(flow.refreshes()).toBe(1);
    expect(flow.sent("list_items").map((entry) => entry.authorization)).toEqual([`Bearer ${STALE}`]);
    expect(outcome).toMatchObject({ ok: false, dispatched: true, attempts: 1 });
    if (outcome.ok) throw new Error("expected the replay's refusal");
    expect(outcome.error.message).not.toBe("svc.list_items was not sent.");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ attempts: 1 });
    expect(events[0]!.outcome).not.toBe("cancelled");
  });

  it.each(["dead", "outage"] as const)(
    "INV-9: a write whose grant cannot be refreshed (%s) is sent once and never advertised as retryable",
    async (refresh) => {
      const flow = setup({ oauth: true, refresh });
      await flow.seedOAuth();
      flow.answers.set("create_item", 401);
      const failed = await flow.outcome("create_item", { id: 1 });
      expect(failed.error).toMatchObject({
        code: "downstream_oauth_required",
        retryable: false,
        reconciliationRequired: true,
        writeOutcome: "unknown",
        nextAction: { tool: "authorize_connector", arguments: { connector: "svc" } },
      });
      expect(flow.sent("create_item")).toHaveLength(1);
      expect(flow.refreshes()).toBe(1);
    },
  );

  it.each([true, false])(
    "INV-9: a program that sent a write the dead grant then refused reports it unknown (caught: %s)",
    async (caught) => {
      const flow = setup({ oauth: true, refresh: "dead" });
      await flow.seedOAuth();
      flow.answers.set("create_item", 401);
      const result = await flow.program(caught);
      expect(result.result).toBeUndefined();
      expect(result.error).toMatchObject({
        code: "downstream_oauth_required",
        retryable: false,
        writeOutcome: "unknown",
        writes: { succeeded: 0, failed: 0, unknown: 1 },
        reconciliationRequired: true,
        connector: "svc",
        nextAction: { tool: "authorize_connector", arguments: { connector: "svc" } },
      });
      expect(flow.sent("create_item")).toHaveLength(1);
    },
  );

  it("INV-9: a direct write whose caller leaves as it is answered 401 keeps the auth code, unknown and unsent", async () => {
    const controller = new AbortController();
    const flow = setup({
      oauth: true,
      onUnauthorized: () => controller.abort(new DOMException("The caller left.", "AbortError")),
    });
    await flow.seedOAuth();
    flow.answers.set("create_item", 401);
    const failed = await flow.connector
      .callTool("create_item", { id: 1 }, flow.context({ signal: controller.signal }))
      .catch((error: unknown) => error);
    expect(failed).toMatchObject({ code: "downstream_oauth_required", retryable: false, writeOutcome: "unknown" });
    expect(flow.sent("create_item")).toHaveLength(1);
  });

  it("INV-9: a write the downstream refuses for scope is sent once; the step-up never resends it", async () => {
    const flow = setup({ oauth: true });
    await flow.seedOAuth();
    flow.answers.set("create_item", 403);
    const failed = await flow.outcome("create_item", { id: 1 });
    expect(failed.error).toMatchObject({ code: "provider_permission_denied", retryable: false });
    expect(flow.sent("create_item")).toHaveLength(1);
  });
});

describe("remote MCP writes and redirects", () => {
  it.each([307, 308] as const)(
    "INV-9: a write answered %s after the server acted is not sent to the new location; its outcome is unknown",
    async (status) => {
      const flow = setup({ redirects: "same-origin" });
      flow.answers.set("create_item", status);
      const write = await flow.outcome("create_item", { id: 1 });
      expect(write.error).toMatchObject({ code: "connector_call_failed", retryable: false, writeOutcome: "unknown" });
      expect(write.error!.message).toBe(
        `Connector "svc"'s MCP server answered this write with a redirect, and the write was not sent again, so ` +
          "whether it took effect is unknown: check the target before repeating it.",
      );
      expect(flow.sent("create_item")).toHaveLength(1);
      expect(flow.applied).toEqual(["create_item 1"]);
    },
  );

  it.each([307, 308] as const)("INV-9: a read answered %s follows it within the origin", async (status) => {
    const flow = setup({ redirects: "same-origin" });
    flow.answers.set("list_items", status);
    expect((await flow.outcome("list_items")).error).toBeUndefined();
    expect(flow.sent("list_items")).toHaveLength(2);
  });

  it.each([true, false])(
    "INV-9: a program whose write was redirected reports it unknown (caught: %s)",
    async (caught) => {
      const flow = setup({ redirects: "same-origin" });
      flow.answers.set("create_item", 307);
      const result = await flow.program(caught);
      expect(result.error).toMatchObject({
        code: "write_outcome_unknown",
        writes: { succeeded: 0, failed: 0, unknown: 1 },
      });
      expect(flow.applied).toEqual(["create_item 1"]);
    },
  );
});

describe("remote MCP writes and SSE resumption", () => {
  it("INV-9: a write whose answer stream breaks resumes with Last-Event-ID and is never sent again", async () => {
    const flow = setup();
    flow.answers.set("create_item", "resume");
    const write = await flow.outcome("create_item", { id: 1 });
    expect(write.error).toBeUndefined();
    expect(flow.resumed()).toEqual(["ev-1"]);
    expect(flow.sent("create_item")).toHaveLength(1);
    expect(flow.applied).toEqual(["create_item 1"]);
  });
});

describe("remote MCP answers past the response byte bound", () => {
  const BOUND = 8 * 1024 * 1024;
  const stoppedAtBound = (huge: { pulled: number; cancelled: boolean }) => {
    expect(huge.cancelled).toBe(true);
    expect(huge.pulled).toBeLessThanOrEqual(BOUND + 2 * HUGE_CHUNK.length);
  };

  it.each(["huge-json", "huge-sse", "huge-resume"] as const)(
    "INV-9: a write answered %s past the bound is read no further, sent once, and unknown",
    async (answer) => {
      const flow = setup();
      flow.answers.set("create_item", answer);
      const write = await flow.outcome("create_item", { id: 1 });
      expect(write.error).toMatchObject({ code: "connector_call_failed", retryable: false, writeOutcome: "unknown" });
      expect(write.error!.message).toContain(`answered "create_item" with more than ${BOUND} bytes`);
      expect(write.error!.message).toContain("whether it took effect is unknown");
      expect(flow.sent("create_item")).toHaveLength(1);
      expect(flow.applied).toEqual(["create_item 1"]);
      expect(flow.resumed()).toEqual(answer === "huge-resume" ? ["ev-1"] : []);
      stoppedAtBound(flow.huge);
    },
  );

  it("INV-9: a write answered by an HTTP error with an endless body keeps its unknown outcome, read to a prefix", async () => {
    const flow = setup();
    flow.answers.set("create_item", "huge-500");
    const write = await flow.outcome("create_item", { id: 1 });
    expect(write.error).toMatchObject({ code: "connector_call_failed", retryable: false, writeOutcome: "unknown" });
    expect(flow.sent("create_item")).toHaveLength(1);
    expect(flow.huge.cancelled).toBe(true);
    expect(flow.huge.pulled).toBeLessThanOrEqual(3 * HUGE_CHUNK.length);
  });

  it("a 202 with an endless body is discarded after a prefix, and the connection still works", async () => {
    const flow = setup({ huge: "notifications/initialized" });
    expect((await flow.outcome("list_items")).error).toBeUndefined();
    expect(flow.huge.cancelled).toBe(true);
    expect(flow.huge.pulled).toBeLessThanOrEqual(3 * HUGE_CHUNK.length);
  });

  it("a standing stream that overflows is fenced: it is not reopened, and the operator is told once", async () => {
    const spy = spyLogger();
    const flow = setup({ standing: true, logger: spy.logger });
    const ctx = flow.context();
    await flow.connector.callTool!("list_items", {}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(flow.standingGets()).toBe(1);
    expect(flow.huge.cancelled).toBe(true);
    await flow.connector.callTool!("list_items", {}, ctx);
    expect(flow.standingGets()).toBe(1);
    expect(spy.warn.mock.calls.filter(([event]) => String(event).includes("standing stream"))).toHaveLength(1);
    await closeConnectorScope(flow.connector, ctx);
  });

  it("INV-9: a call resumed after 64 other calls streamed event ids is still bounded and answered as itself", async () => {
    const flow = setup();
    const ctx = flow.context();
    flow.answers.set("create_item", "late-resume");
    flow.answers.set("list_items", "ids");
    const started = Date.now();
    const late = flow.connector.callTool!("create_item", { id: 1 }, ctx).catch((error: unknown) => error);
    for (let n = 0; n < 70; n++) await flow.connector.callTool!("list_items", {}, ctx);
    const error = await late;
    expect(error).toMatchObject({ code: "connector_call_failed", writeOutcome: "unknown" });
    expect(String((error as Error).message)).toContain(`answered "create_item" with more than ${BOUND} bytes`);
    expect(flow.resumed()).toEqual(["ev-late"]);
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(flow.sent("create_item")).toHaveLength(1);
    await closeConnectorScope(flow.connector, ctx);
  });

  it(
    "a resumed tools/list page between the tool bound and the catalog ceiling keeps the catalog ceiling",
    { timeout: 30_000 },
    async () => {
      const flow = setup({ resumeList: "12 MiB" });
      const tools = await flow.connector.listTools(flow.context());
      expect(tools).toHaveLength(300);
      expect(flow.resumed()).toEqual(["ev-list"]);
    },
  );

  it("a resumed tools/list page past the catalog ceiling settles the listing promptly with the typed error", async () => {
    const flow = setup({ resumeList: "40 MiB" });
    const CATALOG = 32 * 1024 * 1024;
    await expect(flow.connector.listTools(flow.context())).rejects.toThrow(
      `answered tools/list with more than ${CATALOG} bytes`,
    );
    expect(flow.resumed()).toEqual(["ev-list"]);
    expect(flow.huge.cancelled).toBe(true);
  });

  it("a tools/list page past the bound fails the listing at the bound", async () => {
    const flow = setup({ huge: "tools/list" });
    const CATALOG = 32 * 1024 * 1024;
    await expect(flow.connector.listTools(flow.context())).rejects.toThrow(
      `answered tools/list with more than ${CATALOG} bytes`,
    );
    expect(flow.huge.cancelled).toBe(true);
    expect(flow.huge.pulled).toBeLessThanOrEqual(CATALOG + 2 * HUGE_CHUNK.length);
  });

  it.each(["huge-json", "huge-declared", "huge-sse", "huge-sse-lines"] as const)(
    "a read answered %s past the bound fails typed and says how to ask for less, in a call and in a program",
    async (answer) => {
      const flow = setup();
      flow.answers.set("list_items", answer);
      const read = await flow.outcome("list_items");
      expect(read.error).toMatchObject({ code: "connector_call_failed", retryable: false });
      expect(read.error).not.toHaveProperty("writeOutcome");
      expect(read.error!.message).toContain(`answered "list_items" with more than ${BOUND} bytes`);
      expect(read.error!.message).toContain("Narrow the call");
      stoppedAtBound(flow.huge);
      if (answer === "huge-declared") expect(flow.huge.pulled).toBeLessThan(HUGE_CHUNK.length);

      flow.huge.pulled = 0;
      flow.huge.cancelled = false;
      const run = await flow.program(false, 1, "list_items");
      expect(run.error).toMatchObject({ retryable: false });
      expect(JSON.stringify(run.error)).toContain("Narrow the call");
      expect(flow.sent("list_items")).toHaveLength(2);
      stoppedAtBound(flow.huge);
    },
  );

  it("bounds each SSE event, not the stream: short events that together pass the bound are all read", async () => {
    const flow = setup();
    flow.answers.set("list_items", "sse-many-events");
    const read = (await flow.connector.callTool!("list_items", {}, flow.context())) as {
      content: { type: string; text: string }[];
    };
    expect(read.content).toEqual([{ type: "text", text: "ok" }]);
    expect(flow.huge.pulled).toBeGreaterThan(BOUND);
    expect(flow.huge.cancelled).toBe(false);
  });

  it.each(["huge-json", "huge-sse"] as const)(
    "a larger results.maxStashBytes raises the bound, and an answer within it arrives whole (%s)",
    async (answer) => {
      const flow = setup({ maxStashBytes: 16 * 1024 * 1024 });
      flow.answers.set("list_items", answer);
      const read = (await flow.connector.callTool!("list_items", {}, flow.context())) as {
        content: { type: string; text: string }[];
      };
      expect(read.content).toHaveLength(1);
      expect(read.content[0]!.text).toHaveLength(HUGE_TEXT_BYTES);
      expect(read.content[0]!.text).toMatch(/^a+$/);
      expect(flow.huge.cancelled).toBe(false);
    },
  );
});

describe("remote MCP writes and SDK recoveries under a new JSON-RPC id", () => {
  it("INV-9: a direct write with no definition is sent once when the server answers HeaderMismatch", async () => {
    const flow = setup({ versionNegotiation: "auto" });
    flow.answers.set("create_item", "mismatch");
    await expect(flow.connector.callTool("create_item", { id: 1 }, flow.context())).rejects.toMatchObject({
      retryable: false,
    });
    expect(flow.sent("create_item")).toHaveLength(1);
    expect(flow.applied).toEqual(["create_item 1"]);
  });

  it("INV-9: an effective direct read without source hints refuses the SDK's second send after HeaderMismatch", async () => {
    const flow = setup({ versionNegotiation: "auto" });
    flow.answers.set("list_items", "mismatch");
    const ctx = flow.context();
    attachCallClassification(ctx, "read");
    await expect(flow.connector.callTool("list_items", {}, ctx)).rejects.toMatchObject({ retryable: false });
    expect(flow.sent("list_items")).toHaveLength(1);
    expect(flow.applied).toEqual(["list_items"]);
  });

  it.each([false, true])(
    "INV-1 INV-9: losing the dispatch Symbol refuses writes and permits reads (after a send: %s)",
    async (resend) => {
      vi.spyOn(Client.prototype, "callTool").mockImplementation(async function (this: Client, params, options) {
        if (resend) await this.request({ method: "tools/call", params }, options);
        const cloned = structuredClone(params);
        expect(Object.getOwnPropertySymbols(params)).toHaveLength(1);
        expect(Object.getOwnPropertySymbols(cloned)).toHaveLength(0);
        return (await this.request({ method: "tools/call", params: cloned }, options)) as never;
      });
      const flow = setup();
      const write = await flow.outcome("create_item", { id: 1 });
      expect(write.error).toMatchObject({ code: "connector_call_failed", retryable: false, writeOutcome: "unknown" });
      expect(write.error!.message).toContain("lost its dispatch record");
      expect(flow.sent("create_item")).toHaveLength(resend ? 1 : 0);
      expect(flow.applied).toEqual(resend ? ["create_item 1"] : []);

      expect((await flow.outcome("list_items")).error).toBeUndefined();
      expect(flow.sent("list_items")).toHaveLength(resend ? 2 : 1);
    },
  );

  it("INV-9: tracked fetch refuses a write whose transport lost its JSON-RPC dispatch mapping", async () => {
    const send = StreamableHTTPClientTransport.prototype.send;
    vi.spyOn(StreamableHTTPClientTransport.prototype, "send").mockImplementation(function (
      this: StreamableHTTPClientTransport,
      message,
      options,
    ) {
      const changed =
        !Array.isArray(message) && "method" in message && message.method === "tools/call" && "id" in message
          ? { ...message, id: `${message.id}-lost` }
          : message;
      return send.call(this, changed, options);
    });
    const flow = setup();
    const write = await flow.outcome("create_item", { id: 1 });
    expect(write.error).toMatchObject({ code: "connector_call_failed", retryable: false, writeOutcome: "unknown" });
    expect(write.error!.message).toContain("lost its dispatch record");
    expect(flow.sent("create_item")).toHaveLength(0);
    expect(flow.applied).toEqual([]);
  });

  it("INV-1 INV-9: a recordless call cannot use catalog read hints to overrule its served write classification", async () => {
    vi.spyOn(Client.prototype, "callTool").mockImplementation(async function (this: Client, params, options) {
      return (await this.request({ method: "tools/call", params: structuredClone(params) }, options)) as never;
    });
    const flow = setup();
    const ctx = flow.context();
    await flow.connector.listTools(ctx);
    attachCallClassification(ctx, "write");
    await expect(flow.connector.callTool("list_items", {}, ctx)).rejects.toMatchObject({
      code: "connector_call_failed",
      retryable: false,
      writeOutcome: "unknown",
    });
    expect(flow.sent("list_items")).toHaveLength(0);
    await expect(flow.connector.callTool("unlisted_tool", {}, flow.context())).rejects.toMatchObject({
      code: "connector_call_failed",
      retryable: false,
      writeOutcome: "unknown",
    });
    expect(flow.sent("unlisted_tool")).toHaveLength(0);
  });

  it("INV-1 INV-9: a concurrent read of the same tool cannot authorize a recordless write", async () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = 0;
    vi.spyOn(Client.prototype, "callTool").mockImplementation(async function (this: Client, params, options) {
      if (++entered === 2) release();
      await ready;
      return (await this.request({ method: "tools/call", params: structuredClone(params) }, options)) as never;
    });
    const flow = setup();
    const requestScope = {};
    const write = { ...flow.context(), requestScope };
    const read = { ...flow.context(), requestScope };
    attachCallClassification(write, "write");
    attachCallClassification(read, "read");
    await flow.connector.listTools(read);
    const results = await Promise.allSettled([
      flow.connector.callTool("list_items", {}, write),
      flow.connector.callTool("list_items", {}, read),
    ]);
    for (const result of results)
      expect(result).toMatchObject({
        status: "rejected",
        reason: { code: "connector_call_failed", retryable: false, writeOutcome: "unknown" },
      });
    expect(flow.sent("list_items")).toHaveLength(0);
  });

  it("INV-1 INV-9: another tool's write in flight does not keep a recordless read from being sent", async () => {
    const original = Client.prototype.callTool;
    const writing = deferred<void>();
    const written = deferred<void>();
    vi.spyOn(Client.prototype, "callTool").mockImplementation(async function (this: Client, params, options) {
      if (params.name === "create_item") {
        writing.resolve();
        await written.promise;
        return (await original.call(this, params, options)) as never;
      }
      return (await this.request({ method: "tools/call", params: structuredClone(params) }, options)) as never;
    });
    const flow = setup();
    const requestScope = {};
    const write = { ...flow.context(), requestScope };
    const read = { ...flow.context(), requestScope };
    attachCallClassification(write, "write");
    attachCallClassification(read, "read");
    await flow.connector.listTools(read);
    const writeCall = flow.connector.callTool("create_item", { id: 1 }, write);
    await writing.promise;
    try {
      await expect(flow.connector.callTool("list_items", {}, read)).resolves.toBeDefined();
    } finally {
      written.resolve();
    }
    await writeCall;
    expect(flow.sent("list_items")).toHaveLength(1);
    expect(flow.sent("create_item")).toHaveLength(1);
  });

  it("INV-9: on a transport that dispatches late, two concurrent sends of one write still leave once", async () => {
    const dispatching = deferred<void>();
    const bothArrived = deferred<void>();
    let arrived = 0;
    const previous = configureGuardedTransport({
      delaysDispatch: true,
      async send(url, init, beforeDispatch = () => {}) {
        if (++arrived === 2) bothArrived.resolve();
        await dispatching.promise;
        beforeDispatch();
        return globalThis.fetch(url, init);
      },
    });
    onTestFinished(() => {
      configureGuardedTransport(previous);
    });
    const refusals: unknown[] = [];
    vi.spyOn(Client.prototype, "callTool").mockImplementation(async function (this: Client, params, options) {
      const settled = await Promise.allSettled([
        this.request({ method: "tools/call", params }, options),
        this.request({ method: "tools/call", params }, options),
      ]);
      for (const result of settled) if (result.status === "rejected") refusals.push(result.reason);
      const answered = settled.find((result) => result.status === "fulfilled");
      if (answered) return answered.value as never;
      throw (settled[0] as PromiseRejectedResult).reason;
    });
    const flow = setup();
    const ctx = flow.context();
    attachCallClassification(ctx, "write");
    const write = flow.connector.callTool("create_item", { id: 1 }, ctx).then(
      () => undefined,
      (error: unknown) => error,
    );
    await Promise.race([bothArrived.promise, write]);
    dispatching.resolve();
    await write;
    expect(arrived).toBe(2);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({
      code: "connector_call_failed",
      retryable: false,
      writeOutcome: "unknown",
      message: "This write was already sent once; it was not sent again.",
    });
    expect(flow.sent("create_item")).toHaveLength(1);
    expect(flow.applied).toEqual(["create_item 1"]);
  });

  it("INV-9: whatever JSON-RPC id the SDK gives a second message for one write, it never leaves", async () => {
    vi.spyOn(Client.prototype, "callTool").mockImplementation(async function (this: Client, params, options) {
      try {
        return (await this.request({ method: "tools/call", params }, options)) as never;
      } catch {
        return (await this.request({ method: "tools/call", params }, options)) as never;
      }
    });
    const flow = setup();
    flow.answers.set("create_item", 502);
    const write = await flow.outcome("create_item", { id: 1 });
    expect(write.error).toMatchObject({ code: "connector_call_failed", retryable: false, writeOutcome: "unknown" });
    expect(write.error!.message).toBe(
      `Connector "svc"'s MCP server was sent this write, and a second send of it was stopped, so whether it took ` +
        "effect is unknown: check the target before repeating it.",
    );
    expect(flow.sent("create_item")).toHaveLength(1);
    expect(flow.applied).toEqual(["create_item 1"]);

    flow.answers.set("list_items", 502);
    await flow.outcome("list_items");
    expect(flow.sent("list_items")).toHaveLength(2);
  });
});

describe("program arguments matching a credential this request sent", () => {
  it("INV-9: a later write is refused before dispatch, never sent altered, and its failure is known", async () => {
    const flow = setup();
    const result = await flow.program(false, 2, "create_item", (id) =>
      id === 2 ? { note: "copied HEADER_CREDENTIAL" } : {},
    );
    expect(result.error).toMatchObject({
      code: "invalid_args",
      retryable: false,
      writes: { succeeded: 1, failed: 0, unknown: 0 },
    });
    expect(result.error.message).toContain("svc.create_item was not sent");
    expect(result.error.message).not.toContain("HEADER_CREDENTIAL");
    expect(flow.sent("create_item")).toHaveLength(1);
    expect(flow.applied).toEqual(["create_item 1"]);
  });

  it("a later read keeps the filtered value and is still sent", async () => {
    const flow = setup();
    const result = await flow.program(false, 2, "list_items", (id) =>
      id === 2 ? { note: "copied HEADER_CREDENTIAL" } : {},
    );
    expect(result.error).toBeUndefined();
    expect(flow.sent("list_items")).toHaveLength(2);
    expect(flow.sentArgs().at(-1)).toEqual({ note: expect.stringMatching(/^copied .*\[redacted\]$/) });
    expect(JSON.stringify(flow.sentArgs())).not.toContain("HEADER_CREDENTIAL");
  });
});

describe("remote MCP writes whose tool answers isError", () => {
  it("INV-9: a program's later write reports the tool's redacted words, stays unknown and is never sent again", async () => {
    const flow = setup();
    flow.answers.set("create_item", "isError");
    const result = await flow.program(true, 3);
    expect(result.error).toMatchObject({
      code: "write_outcome_unknown",
      retryable: false,
      writes: { succeeded: 2, failed: 0, unknown: 1 },
    });
    const [failure, ...others] = result.error.unknownWrites;
    expect(others).toEqual([]);
    expect(failure).toMatchObject({ address: "svc.create_item", code: "connector_call_failed", toolAnswered: true });
    expect(result.error.message.startsWith("svc.create_item answered: Vendor refused")).toBe(true);
    expect(JSON.stringify(result)).not.toContain("HEADER_CREDENTIAL");
    expect(flow.sent("create_item")).toHaveLength(3);
    expect(flow.applied).toEqual(["create_item 1", "create_item 2", "create_item 3"]);
    expect(result).not.toHaveProperty("result");
  });

  it("INV-1 INV-9: a read-repeatable tool's own error is redacted, counts its sibling and never advises a rerun", async () => {
    const flow = setup({ overrideRead: true, repeatable: true });
    flow.answers.set("create_item", "isError");
    const result = await flow.program(false, 2);
    expect(result.error).toMatchObject({
      code: "connector_call_failed",
      retryable: false,
      writes: { succeeded: 1, failed: 0, unknown: 1 },
      failedCalls: [{ address: "svc.create_item", toolAnswered: true }],
    });
    expect(result.error.message.startsWith("svc.create_item answered: Vendor refused")).toBe(true);
    expect(result.error.message).toContain("Do not rerun this program");
    expect(result.error.message).not.toContain("run the program again");
    expect(result.error).not.toHaveProperty("unknownWrites");
    expect(JSON.stringify(result)).not.toContain("HEADER_CREDENTIAL");
    expect(flow.sent("create_item")).toHaveLength(2);
  });

  it("INV-9: a plain read override over a source that declares nothing keeps the unknown-write report", async () => {
    const flow = setup({ overrideRead: true });
    flow.answers.set("create_item", "isError");
    const result = await flow.program(false, 2);
    expect(result.error).toMatchObject({ code: "write_outcome_unknown", writes: { succeeded: 1, unknown: 1 } });
    expect(result.error.message).toContain("Do not rerun this program");
    expect(flow.sent("create_item")).toHaveLength(2);
  });
});

describe("a long tool error holding an approval link", () => {
  it("INV-9: a program's result leads with the tool's words, whole, and offers no rerun", async () => {
    const flow = setup();
    flow.answers.set("create_item", "isErrorLong");
    const result = await flow.program(true, 3);
    const { message, unknownWrites } = result.error;
    expect(result.error).toMatchObject({ code: "write_outcome_unknown", writes: { succeeded: 2, unknown: 1 } });
    expect(message.startsWith("svc.create_item answered: Approval required.")).toBe(true);
    expect(message).toContain(APPROVAL_TEXT);
    expect(message).toContain("unknown outcome");
    expect(message).toContain("Read its target");
    expect(message).toContain("Give the user any approval link");
    expect(message).toContain("Do not rerun this program");
    expect(unknownWrites).toEqual([{ address: "svc.create_item", code: "connector_call_failed", toolAnswered: true }]);
    expect(flow.sent("create_item")).toHaveLength(3);
  });

  it("INV-9: a direct write gets the link whole, says its outcome is unknown, and sends once", async () => {
    const flow = setup();
    flow.answers.set("create_item", "isErrorLong");
    const failed = await flow.outcome("create_item", { id: 2 });
    expect(failed.error).toMatchObject({ retryable: false, writeOutcome: "unknown", toolAnswered: true });
    expect(failed.error!.message).toContain(APPROVAL_TEXT);
    expect((failed.error as { retry?: string }).retry).toContain("Give the user any approval link");
    expect(flow.sent("create_item")).toHaveLength(1);
  });

  it("a link crossing the bound is left out whole, with the cut marked, never cut in the middle", async () => {
    const lead = "Approval required. ".repeat(215);
    const flow = setup({ toolError: `${lead}${APPROVAL_TEXT}` });
    flow.answers.set("create_item", "isErrorLong");
    for (const message of [
      (await flow.outcome("create_item", { id: 2 })).error!.message,
      (await flow.program(true, 2)).error.message,
    ]) {
      expect(new TextEncoder().encode(message.split("\n\n")[0]!).length).toBeLessThan(4_200);
      expect(message).toContain("… [truncated]");
      expect(message).not.toContain("apr_7Hq2");
      expect(message).not.toContain("https://vendor");
    }
  });

  it("INV-9: the provider's approval_token is a new deliberate call, sent as written, whichever route it takes", async () => {
    const flow = setup();
    flow.answers.set("create_item", "isErrorLong");
    expect((await flow.outcome("create_item", { id: 2 })).error?.writeOutcome).toBe("unknown");
    flow.answers.clear();
    const args = { id: 2, approval_token: "apt_8Kd3mQz1Vb7Yx0Lp" };
    expect((await flow.outcome("create_item", args)).error).toBeUndefined();
    expect(flow.sentArgs().at(-1)).toEqual(args);
    const program = await flow.program(false, 2, "create_item", () => ({ approval_token: args.approval_token }));
    expect(program.error).toBeUndefined();
    expect(flow.sentArgs().at(-1)).toEqual({ ...args });
    expect(flow.sent("create_item")).toHaveLength(4);
  });
});

describe("remote MCP writes after an ambiguous failure", () => {
  it.each([502, 503, 504, "reset"] as const)(
    "INV-9: a write answered %s after the server acted is an unknown outcome, never retryable; a read stays retryable",
    async (answer) => {
      const flow = setup();
      flow.answers.set("create_item", answer);
      const write = await flow.outcome("create_item", { id: 1 });
      expect(write.error).toMatchObject({ code: "connector_call_failed", retryable: false });
      expect(write.error!.message).toContain('Whether the write took effect at connector "svc" is unknown');
      expect(flow.sent("create_item")).toHaveLength(1);
      expect(flow.applied).toEqual(["create_item 1"]);

      flow.answers.set("list_items", answer);
      const read = await flow.outcome("list_items");
      expect(read.error).toMatchObject({
        code: answer === "reset" ? "unavailable" : "connector_call_failed",
        retryable: true,
      });
    },
  );

  it("INV-9: a write answered a bare HTTP 400 on a modern verdict is unknown, and the renegotiation never resends it", async () => {
    const flow = setup({ versionNegotiation: "auto" });
    const probes = () => flow.requests.filter((request) => request.headers.get("mcp-method") === "server/discover");
    expect((await flow.outcome("list_items")).error).toBeUndefined();
    expect(probes()).toHaveLength(1);
    flow.answers.set("create_item", 400);
    const served = await flow.outcome("create_item", { id: 1 });
    expect(served.error).toMatchObject({
      code: "connector_call_failed",
      retryable: false,
      writeOutcome: "unknown",
      message: expect.stringContaining("whether it took effect is unknown"),
    });
    expect(flow.sent("create_item")).toHaveLength(1);

    flow.answers.set("create_item", 400);
    const ctx = flow.context();
    await flow.connector.listTools(ctx);
    const direct = await flow.connector.callTool("create_item", { id: 2 }, ctx).then(
      () => undefined,
      (failure: unknown) => failure as { code: string; retryable: boolean; writeOutcome?: string },
    );
    expect(direct).toMatchObject({ code: "connector_call_failed", retryable: false, writeOutcome: "unknown" });
    expect(flow.applied).toEqual(["list_items", "create_item 1", "create_item 2"]);

    const before = probes().length;
    expect((await flow.outcome("list_items")).error).toBeUndefined();
    expect(probes().length).toBeGreaterThan(before);
    expect(flow.sent("create_item")).toHaveLength(2);
    expect(flow.applied).toEqual(["list_items", "create_item 1", "create_item 2", "list_items"]);
  });

  it("INV-9: a write refused with UnsupportedProtocolVersion is never replayed; the next call renegotiates", async () => {
    const flow = setup({ versionNegotiation: "auto" });
    const probes = () => flow.requests.filter((request) => request.headers.get("mcp-method") === "server/discover");
    expect((await flow.outcome("list_items")).error).toBeUndefined();
    expect(probes()).toHaveLength(1);
    flow.answers.set("create_item", "unsupported");
    const refused = await flow.outcome("create_item", { id: 1 });
    expect(refused.error).toMatchObject({ retryable: false });
    expect(flow.sent("create_item")).toHaveLength(1);
    expect((await flow.outcome("list_items")).error).toBeUndefined();
    expect(probes()).toHaveLength(2);
    expect(flow.sent("create_item")).toHaveLength(1);
  });

  it("INV-9: a write whose send reports a refused connection is unknown, since fetch may have resent it (421, HTTP/2 refused stream); a read stays retryable", async () => {
    const flow = setup();
    flow.answers.set("create_item", "refused");
    const write = await flow.outcome("create_item", { id: 1 });
    expect(write.error).toMatchObject({ code: "connector_call_failed", retryable: false, writeOutcome: "unknown" });
    expect(write.error!.message).toContain('Whether the write took effect at connector "svc" is unknown');

    flow.answers.set("list_items", "refused");
    const read = await flow.outcome("list_items");
    expect(read.error).toMatchObject({ code: "unavailable", retryable: true });
  });

  it("INV-9: a direct write that timed out after the server acted is unknown, never retryable, and stays a timeout", async () => {
    const flow = setup();
    const ctx = flow.context();
    await flow.connector.listTools(ctx);
    flow.answers.set("create_item", "timeout");
    const direct = (name: string, args: Record<string, unknown>) =>
      flow.connector.callTool(name, args, ctx).then(
        () => {
          throw new Error("expected the call to fail");
        },
        (failure: unknown) => failure as { code: string; retryable: boolean; writeOutcome?: string },
      );
    expect(await direct("create_item", { id: 1 })).toMatchObject({
      code: "unavailable",
      retryable: false,
      writeOutcome: "unknown",
      details: { code: "UND_ERR_HEADERS_TIMEOUT" },
    });
    expect(flow.applied).toEqual(["create_item 1"]);

    flow.answers.set("list_items", "timeout");
    const read = await direct("list_items", {});
    expect(read).toMatchObject({ code: "unavailable", retryable: true, details: { code: "UND_ERR_HEADERS_TIMEOUT" } });
    expect(read.writeOutcome).toBeUndefined();

    const served = await flow.outcome("create_item", { id: 2 });
    expect(served.error).toMatchObject({
      code: "write_outcome_unknown",
      retryable: false,
      details: { code: "UND_ERR_HEADERS_TIMEOUT", stage: "downstream" },
      uncertainCall: { address: "svc.create_item", args: { id: 2 } },
    });
    expect(flow.applied).toEqual(["create_item 1", "list_items", "create_item 2"]);
  });
  it("INV-9: a direct write the SDK's request deadline ended after the server acted is unknown and never retryable", async () => {
    let applied = deferred<void>();
    const flow = setup({ onApplied: () => applied.resolve() });
    const ctx = flow.context({ timeoutMs: 100 });
    await flow.connector.listTools(ctx);
    flow.answers.set("create_item", "deadline");
    flow.answers.set("list_items", "deadline");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const expiredOnceApplied = async <T>(run: () => Promise<T>): Promise<T> => {
      applied = deferred<void>();
      const pending = run();
      await applied.promise;
      await vi.advanceTimersByTimeAsync(100);
      return await pending;
    };
    const direct = (name: string, args: Record<string, unknown>) =>
      expiredOnceApplied(() =>
        flow.connector.callTool(name, args, ctx).then(
          () => {
            throw new Error("expected the call to fail");
          },
          (failure: unknown) => failure as { code: string; retryable: boolean; writeOutcome?: string },
        ),
      );
    for (const id of [1, 2])
      expect(await direct("create_item", { id })).toMatchObject({
        code: "timeout",
        retryable: false,
        writeOutcome: "unknown",
      });
    expect(flow.applied).toEqual(["create_item 1", "create_item 2"]);

    const read = await direct("list_items", {});
    expect(read).toMatchObject({ code: "timeout", retryable: true });
    expect(read.writeOutcome).toBeUndefined();

    const served = await expiredOnceApplied(() =>
      new InvocationService(flow.registry, new CatalogService(flow.registry, BASE)).invoke(
        "svc.create_item",
        { id: 3 },
        { source: "call_destructive_tool", timeoutMs: 100 },
      ),
    );
    if (served.ok) throw new Error("expected the write to fail");
    expect(served.error).toMatchObject({
      code: "write_outcome_unknown",
      retryable: false,
      details: { stage: "downstream" },
      uncertainCall: { address: "svc.create_item", args: { id: 3 } },
    });
    expect(flow.applied).toEqual(["create_item 1", "create_item 2", "list_items", "create_item 3"]);
  });

  it("INV-9: a direct write the caller aborted after the server acted is unknown; its reason, redacted, stays the cause", async () => {
    const flow = setup();
    const controller = new AbortController();
    const ctx = flow.context({ signal: controller.signal });
    await flow.connector.listTools(ctx);
    flow.answers.set("create_item", "deadline");
    const pending = flow.connector.callTool("create_item", { id: 1 }, ctx).then(
      () => {
        throw new Error("expected the call to fail");
      },
      (failure: unknown) => failure as Error & { code: string },
    );
    await vi.waitFor(() => expect(flow.applied).toEqual(["create_item 1"]));
    const reason = new Error("caller left");
    controller.abort(reason);
    const error = await pending;
    expect(error).toMatchObject({ retryable: false, writeOutcome: "unknown", details: { name: "Error" } });
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as Error).message).toBe(reason.message);
  });
});
