// Node-only: uses node:sqlite to verify physical D1 counters.
import {
  hasTimingTraces,
  startTimingTrace,
  traceFor,
  type TimingFamily,
  type TimingTrace,
} from "../src/timing-trace.js";
import { RequestScope } from "../src/runtime/request-scope.js";
import { getNativeStorage } from "../src/runtime/native-storage.js";
import { withD1Latency } from "../eval/deploy/d1-latency.js";
import { Registry } from "../src/registry.js";
import { createMetaTools } from "../src/meta-tools.js";
import { randomUUID } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { WebStandardStreamableHTTPServerTransport, McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { KvOAuthProvider } from "../src/auth/downstream-oauth.js";
import { authCall, authMethod, authThen } from "../src/auth/native.js";
import { vaultOAuthSealer } from "../src/oauth-sealing.js";
import { silentLogger, TEST_VAULT_KEY } from "./helpers.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { api } from "../src/connectors/api.js";
import { CredentialVault, encryptedCredentialVault } from "../src/credentials.js";
import { readStoredCredential } from "../src/credential-reads.js";
import { d1ActivityStore, d1Storage, type D1DatabaseBinding } from "../src/d1.js";
import { agentAdmissionFixture, issueAgentToken } from "./helpers/agent-tokens.js";
import { AccessTokenManager, accessTokens } from "../src/access-tokens.js";
import { activityHistory } from "../src/activity.js";
import { AGENT_NAMESPACE } from "../src/agent-identity.js";
import { cloudflareAccessAuth } from "../src/auth/cloudflare-access.js";
import { quickJsExecutor } from "../src/executors/quickjs.js";
import { createConnecta, type Connecta } from "../src/index.js";
import { operatorUi } from "../src/ui.js";
import { Effect } from "effect";
import { RequestReads, observeStorageWrites, observedWrite } from "../src/runtime/request-reads.js";
import { SentSecrets } from "../src/sent-secrets.js";
import { requestOwner, requestReads } from "../src/runtime/request-scope.js";
import { resolveCredential, secretSourceMap } from "../src/secret-resolution.js";
import type { SecretSource } from "../src/secret-source.js";
import { runEdge } from "../src/runtime/run.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { Connector, ConnectorContext, KVStorage } from "../src/types.js";
import { agentObservationKeys, oauthGrantKeys, responseCacheKeys, resultKeys, scopes } from "../src/storage/keys.js";
import { CLERK_OPTIONS } from "./fixtures/ui.js";
import { fakeClerkAuth } from "./fixtures/http.js";
import { httpDownstream } from "./fixtures/downstream-mcp.js";
import { connectorContext } from "./fixtures/misc.js";
import { seedGrant } from "./fixtures/oauth.js";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { createTestConnecta } from "./helpers.js";
import { machineAuth } from "./helpers/machine-auth.js";

const BASE = "https://connecta.test";
const TOKEN = "budget-machine-token";

interface Count {
  roundTrips: number;
  statements: number;
  log: string[];
  sequence?: { longest: number };
  afterRead?: ((params: unknown[]) => Promise<void>) | undefined;
  beforeWrite?: (() => Promise<void>) | undefined;
}

function countingD1(db: DatabaseSync, count: Count): D1DatabaseBinding {
  type Bound = ReturnType<D1DatabaseBinding["prepare"]> & { sql: string; params: unknown[] };
  const statement = (sql: string, params: unknown[] = []): Bound => ({
    sql,
    params,
    bind: (...values: unknown[]) => statement(sql, values),
    all: async () => {
      count.roundTrips++;
      count.statements++;
      count.log.push(`all ${JSON.stringify(params)}`);
      const results = db.prepare(sql).all(...(params as never[]));
      await count.afterRead?.(params);
      return { results };
    },
    run: async () => {
      if (count.beforeWrite) await count.beforeWrite();
      count.roundTrips++;
      count.statements++;
      count.log.push(`run ${JSON.stringify(params)}`);
      return { meta: { changes: Number(db.prepare(sql).run(...(params as never[])).changes) } };
    },
  });
  return {
    prepare: (sql) => statement(sql),
    batch: async (list) => {
      if (count.beforeWrite) await count.beforeWrite();
      count.roundTrips++;
      count.statements += list.length;
      const bound = list as Bound[];
      count.log.push(`batch(${list.length}) ${bound.map((s) => JSON.stringify(s.params)).join(" | ")}`);
      db.exec("BEGIN");
      try {
        const out = bound.map((s) => ({
          meta: { changes: Number(db.prepare(s.sql).run(...(s.params as never[])).changes) },
        }));
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function report(label: string, count: Count, extra: Record<string, number> = {}) {
  if (process.env.D1_BUDGET_REPORT)
    console.log(JSON.stringify({ label, roundTrips: count.roundTrips, statements: count.statements, ...extra }));
}

function counted(latencyMs = 0) {
  const db = new DatabaseSync(":memory:");
  const count: Count = { roundTrips: 0, statements: 0, log: [] };
  const trip = async () => {
    const sequence = (count.sequence ??= { longest: 0 });
    const position = sequence.longest + 1;
    await new Promise((resolve) => setTimeout(resolve, latencyMs));
    sequence.longest = Math.max(sequence.longest, position);
  };
  const binding = () =>
    latencyMs ? withD1Latency(countingD1(db, count) as unknown as D1Database, latencyMs, trip) : countingD1(db, count);
  return {
    count,
    db,
    storage: () => d1Storage(binding()),
    binding,
    reset: () => {
      count.roundTrips = 0;
      count.statements = 0;
      count.log.length = 0;
      count.sequence = { longest: 0 };
    },
  };
}

describe("SQL stash batch budgets and faults", () => {
  it("publishes 32 chunks in five trips with one trailing-chunk sweep", async () => {
    const d1 = counted();
    const storage = d1.storage();
    await storage.get("warm");
    d1.reset();
    const registry = new Registry([], { storage, logger: silentLogger });
    expect(
      await registry.stashResult(
        "budget",
        Array.from({ length: 32 }, () => "x"),
        900,
      ),
    ).toBe(true);
    report("32 chunk stash", d1.count);
    expect(d1.count.roundTrips).toBe(5);
    expect(d1.count.statements).toBe(39);
    expect(d1.count.log.filter((line) => line.startsWith("batch(32)"))).toHaveLength(1);
    d1.db.close();
  });

  const storedResult = async (bytes: number, maxResultBytes = 24_000) => {
    const d1 = counted();
    const storage = d1.storage();
    const value = Array.from({ length: Math.ceil(bytes / 8) }, (_, index) => String(index).padStart(8, "0"))
      .join("")
      .slice(0, bytes);
    const registry = new Registry(
      [
        api("crm", {
          description: "Reads records",
          tools: [
            {
              name: "export",
              description: "Export every record",
              annotations: { readOnlyHint: true },
              handler: () => value,
            },
          ],
        }),
      ],
      { storage, logger: silentLogger, maxResultBytes },
    );
    const session = (baseUrl = BASE) => createMetaTools(registry, baseUrl);
    const notice = JSON.stringify(await session().callTool({ address: "crm.export" }));
    const id = /[0-9a-f]{8}-[0-9a-f-]{27}/.exec(notice)![0];
    d1.reset();
    return { d1, storage, session, id, text: JSON.stringify(value) };
  };

  it.each([
    { bytes: 600_000, pageBytes: 24_000, trips: 26 },
    { bytes: 2_500_000, pageBytes: 24_000, trips: 205 },
  ])("reads a stored $bytes byte result in $pageBytes byte pages with $trips trips", async (paged) => {
    const { d1, session, id, text } = await storedResult(paged.bytes, paged.pageBytes);
    let read = "";
    let trips = 0;
    for (let offset: number | undefined = 0; offset !== undefined;) {
      d1.reset();
      const page = (await session().readResult({ id, offset })).structuredContent as {
        text: string;
        nextOffset?: number;
      };
      const reads = d1.count.log.filter((line) => line.includes(id));
      expect(reads.length).toBeLessThanOrEqual(2);
      trips += reads.length;
      read += page.text;
      offset = page.nextOffset;
    }
    expect(read === text).toBe(true);
    expect(trips).toBe(paged.trips);
    const sixth = (await session().readResult({ id, page: 5 })).structuredContent as { text: string };
    expect(sixth.text === text.slice(5 * paged.pageBytes, 6 * paged.pageBytes)).toBe(true);
    const elsewhere = await session("https://other.example").readResult({ id, offset: 60_000 });
    expect(elsewhere.structuredContent).toMatchObject({ error: { code: "not_found" } });
    expect(JSON.stringify(elsewhere)).not.toContain(text.slice(60_000, 60_032));
    d1.db.close();
  });

  it.each([1, 2])("INV-7: answers a stored page whose batched read %i fails or outlives its caller", async (nth) => {
    const { d1, session, id } = await storedResult(2_500_000);
    const during = (act: () => void) => {
      let reads = 0;
      d1.count.afterRead = async (params) => {
        if (params.some((key) => String(key).includes("results:result:")) && ++reads === nth) act();
      };
    };
    during(() => {
      throw new Error("store offline");
    });
    expect((await session().readResult({ id, offset: 1_200_000 })).structuredContent).toMatchObject({
      error: { code: "unavailable", retryable: true },
    });
    for (const target of nth === 1 ? [id, randomUUID()] : [id]) {
      const cancel = new AbortController();
      during(() => cancel.abort(new Error("caller left")));
      await expect(session().readResult({ id: target, offset: 1_200_000 }, { signal: cancel.signal })).rejects.toThrow(
        "caller left",
      );
    }
    d1.count.afterRead = undefined;
    expect((await session().readResult({ id, offset: 1_200_000 })).isError).toBeFalsy();
    d1.db.close();
  });

  it("refuses a stored page over D1 whose chunk is gone, and an id no key can hold", async () => {
    const { d1, storage, session, id } = await storedResult(600_000);
    await storage.delete(scopes.results + resultKeys.chunk(id, 2));
    expect((await session().readResult({ id, offset: 0 })).isError).toBeFalsy();
    const gone = await session().readResult({ id, offset: 100_000 });
    expect(gone.structuredContent).toMatchObject({ error: { code: "not_found" } });
    await expect(session().readResult({ id: "a\0" })).rejects.toThrow(TypeError);
    d1.db.close();
  });

  it("reads only the chunks a page covers, one at a time, through a built-in store whose get was replaced", async () => {
    const { d1, storage, session, id } = await storedResult(2_500_000);
    const original = storage.get;
    const read: string[] = [];
    storage.get = async (key) => {
      if (key.includes(id)) read.push(key);
      return original.call(storage, key);
    };
    expect((await session().readResult({ id, offset: 1_200_000 })).isError).toBeFalsy();
    expect(read).toEqual([0, 15].map((index) => scopes.results + resultKeys.chunk(id, index)));
    d1.db.close();
  });

  it("retains a delayed batch's charge at capacity until its reservation expires", async () => {
    const d1 = counted();
    const binding = d1.binding();
    const batch = binding.batch.bind(binding);
    let commit: (() => Promise<unknown>) | undefined;
    binding.batch = async (statements) => {
      if (statements.length === 3 && !commit) {
        commit = () => batch(statements);
        throw new Error("lost batch response");
      }
      return batch(statements);
    };
    const storage = d1Storage(binding);
    const registry = new Registry([], {
      storage,
      logger: silentLogger,
      results: { maxStashEntries: 1, maxStashBytes: 12 },
    });
    try {
      await expect(registry.stashResult("delayed", ["header", "one", "two"], 900)).rejects.toThrow(
        "lost batch response",
      );
      expect(commit).toBeDefined();
      expect(await registry.stashResult("replacement", ["x"], 900)).toBe(false);
      await commit!();
      expect(await storage.get(scopes.results + resultKeys.chunk("delayed", 1))).toBe("one");
      expect(await registry.stashResult("still-full", ["x"], 900)).toBe(false);
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 931_000);
      d1.db.prepare("UPDATE connecta_kv SET expires_at_ms = 1 WHERE expires_at_ms IS NOT NULL").run();
      expect(await registry.stashResult("recovered", ["x"], 900)).toBe(true);
    } finally {
      vi.restoreAllMocks();
      d1.db.close();
    }
  });

  it.each(["partial", "ambiguous", "ambiguous header"])(
    "refuses %s trailing publication and recovers",
    async (mode) => {
      const d1 = counted();
      const binding = d1.binding();
      const batch = binding.batch.bind(binding);
      let fail = true;
      binding.batch = async (statements) => {
        const header = statements.some((statement) =>
          (statement as unknown as { params: unknown[] }).params.includes("header"),
        );
        if (fail && (mode === "ambiguous header" ? header : statements.length === 3)) {
          fail = false;
          if (mode === "partial") await batch(statements.slice(0, 2));
          else await batch(statements);
          throw new Error("lost batch response");
        }
        return batch(statements);
      };
      const storage = d1Storage(binding);
      await storage.get("warm");
      const registry = new Registry([], { storage, logger: silentLogger });
      await expect(registry.stashResult("failed", ["header", "one", "two"], 900)).rejects.toThrow(
        "lost batch response",
      );
      expect(await storage.get(scopes.results + resultKeys.chunk("failed", 0))).toBeNull();
      expect(d1.count.log.some((line) => line.includes('"header"'))).toBe(mode === "ambiguous header");
      expect(await registry.stashResult("recovered", ["header", "one", "two"], 900)).toBe(true);
      d1.db.close();
    },
  );
});

function downstream(
  origin: string,
  options: { oauth?: boolean; beforePageTwo?: () => Promise<void>; writeProbe?: boolean } = {},
) {
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  const state = {
    token: "access-1",
    issued: 1,
    rejected: 0,
    expiresIn: 3600,
    pageTwo: [] as (string | null)[],
    mutations: [] as string[],
  };
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== origin) return new Response("unknown host", { status: 404 });
    if (options.oauth) {
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
        return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      if (url.pathname.startsWith("/.well-known/oauth-authorization-server"))
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      if (url.pathname === "/token") {
        state.token = `access-${++state.issued}`;
        return Response.json({
          access_token: state.token,
          token_type: "Bearer",
          expires_in: state.expiresIn,
          refresh_token: `refresh-${state.issued}`,
        });
      }
      if (
        request.headers.get("authorization") !== `Bearer ${state.token}` &&
        !(options.writeProbe && !request.headers.has("authorization"))
      ) {
        state.rejected++;
        return new Response("{}", {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
          },
        });
      }
    }
    const sid = request.headers.get("mcp-session-id");
    if (options.beforePageTwo && sid && request.method === "POST") {
      const message = (await request.clone().json()) as { id?: unknown; method?: string; params?: { cursor?: string } };
      if (message.method === "tools/list") {
        const tool = (name: string) => ({
          name,
          description: `The ${name} tool`,
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          annotations: { readOnlyHint: true },
        });
        if (message.params?.cursor !== "page-2") {
          await options.beforePageTwo();
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            result: { tools: [tool("first")], nextCursor: "page-2" },
          });
        }
        state.pageTwo.push(request.headers.get("authorization"));
        return Response.json({ jsonrpc: "2.0", id: message.id, result: { tools: [tool("echo")] } });
      }
    }
    if (sid && sessions.has(sid)) return sessions.get(sid)!.handleRequest(request);
    const body = (
      request.method === "POST"
        ? await request
            .clone()
            .json()
            .catch(() => null)
        : null
    ) as { method?: string; id?: unknown } | null;
    if (body?.method !== "initialize")
      return Response.json(
        { jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32000, message: "not initialized" } },
        { status: 400 },
      );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (id: string) => void sessions.set(id, transport),
    });
    const server = new McpServer({ name: "budget", version: "1.0.0" });
    server.registerTool(
      "echo",
      {
        description: "Echo text back",
        inputSchema: z.object({ text: z.string() }),
        annotations: { readOnlyHint: !options.writeProbe },
      },
      async ({ text }) => {
        if (options.writeProbe) state.mutations.push(text);
        return { content: [{ type: "text", text }] };
      },
    );
    await server.connect(transport);
    return transport.handleRequest(request);
  };
  return { fetch, state };
}

let rpcId = 0;
async function callToolText(app: { fetch(request: Request): Promise<Response> }, address: string) {
  const response = await app.fetch(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name: "call_tool", arguments: { address, args: { text: "hi" } } },
      }),
    }),
  );
  const text = await response.text();
  await new Promise((resolve) => setTimeout(resolve, 20));
  return text;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function view(storage: KVStorage, prefix: string): KVStorage {
  return observeStorageWrites(
    {
      capabilities: storage.capabilities,
      get: (key) => storage.get(prefix + key),
      set: (key, value, options) => storage.set(prefix + key, value, options),
      delete: (key) => storage.delete(prefix + key),
      list: async (keyPrefix) => (await storage.list(prefix + keyPrefix)).map((key) => key.slice(prefix.length)),
      compareAndSet: (key, expected, next, options) => storage.compareAndSet(prefix + key, expected, next, options),
    },
    { storage, prefix },
  );
}

describe("request read memo", () => {
  const counting = (storage: KVStorage) => {
    const loads: string[] = [];
    const read = (reads: RequestReads, from: KVStorage, key: string, fresh = false) =>
      runEdge(
        reads.read(
          from,
          key,
          Effect.promise(() => {
            loads.push(key);
            return from.get(key);
          }),
          fresh,
        ),
      );
    return { loads, read, storage };
  };

  it("INV-7: answers repeated reads in one request and nothing after it closes", async () => {
    const { loads, read, storage } = counting(memoryStorage());
    await storage.set("k", "v1");
    const identity = {};
    const reads = requestReads(identity);
    expect(await read(reads, storage, "k")).toBe("v1");
    expect(await read(reads, storage, "k")).toBe("v1");
    expect(loads).toEqual(["k"]);
    requestOwner(identity).close();
    expect(requestReads(identity)).toBe(reads);
    expect(await read(reads, storage, "k")).toBe("v1");
    expect(loads).toEqual(["k", "k"]);
    expect(await read(new RequestReads(), storage, "k")).toBe("v1");
    expect(loads).toHaveLength(3);
  });

  it("INV-7: hears no write notice once closed", async () => {
    const storage = memoryStorage();
    await storage.set("k", "v1");
    const reads = new RequestReads();
    await reads.readPromise(storage, "k", () => storage.get("k"));
    const changed = vi.spyOn(reads, "changed");
    await storage.set("k", "v2");
    expect(changed).toHaveBeenCalledWith(expect.anything(), "k");
    reads.close();
    changed.mockClear();
    await storage.set("k", "v3");
    expect(changed).not.toHaveBeenCalled();
  });

  it("INV-7: a closed memo answers and records nothing, however often it is read", async () => {
    const { loads, read, storage } = counting(memoryStorage());
    await storage.set("k", "v1");
    const reads = new RequestReads();
    await read(reads, storage, "k");
    reads.close();
    await read(reads, storage, "k");
    await read(reads, storage, "k");
    expect(await reads.readPromise(storage, "k", async () => (loads.push("k"), "v1"))).toBe("v1");
    expect(loads).toEqual(["k", "k", "k", "k"]);
    expect(reads.peek(storage, "k")).toBeUndefined();
  });

  it("traces a take as a memo hit, and a peek or a discard as nothing", async () => {
    const storage = memoryStorage();
    await storage.set("k", "v");
    const record = vi.fn();
    const reads = new RequestReads({ record } as unknown as TimingTrace);
    const families = () => record.mock.calls.map(([family]) => family as string);
    await reads.readPromise(storage, "k", () => storage.get("k"));
    expect(families()).toEqual(["memo.miss"]);
    expect(reads.peek(storage, "k")).toBe("v");
    reads.discard(storage, "k");
    expect(families()).toEqual(["memo.miss"]);
    await reads.readPromise(storage, "k", () => storage.get("k"));
    expect(reads.take(storage, "k")).toBe("v");
    expect(families()).toEqual(["memo.miss", "memo.miss", "memo.hit"]);
  });

  it("drops exactly the key any request in the isolate writes, through any view", async () => {
    const { loads, read, storage } = counting(memoryStorage());
    const a = view(storage, "conn:a:");
    await a.set("k", "v1");
    await a.set("other", "o1");
    const reads = new RequestReads();
    await read(reads, a, "k");
    await read(reads, a, "other");
    expect(await read(reads, view(storage, "conn:a:"), "k")).toBe("v1");
    expect(loads).toEqual(["k", "other"]);
    await storage.set("conn:a:k", "v2");
    expect(await read(reads, a, "k")).toBe("v2");
    expect(await read(reads, a, "other")).toBe("o1");
    expect(loads).toEqual(["k", "other", "k"]);
    for (const write of [
      () => a.delete("k"),
      () => a.compareAndSet("k", null, "v3"),
      () => a.compareAndSet("k", "stale", "never"),
    ]) {
      await write();
      await read(reads, a, "k");
    }
    expect(loads).toEqual(["k", "other", "k", "k", "k", "k"]);
  });

  it("forgets a prefix's keys, a read of one still in flight included", async () => {
    const storage = memoryStorage();
    await storage.set("cache:a", "a1");
    await storage.set("cache:b", "b1");
    await storage.set("kept", "k1");
    const reads = new RequestReads();
    expect(await reads.readPromise(storage, "cache:a", () => storage.get("cache:a"))).toBe("a1");
    expect(await reads.readPromise(storage, "kept", () => storage.get("kept"))).toBe("k1");
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const inFlight = reads.readPromise(storage, "cache:b", async () => {
      const value = await storage.get("cache:b");
      await gate;
      return value;
    });
    reads.forget(storage, "cache:");
    release();
    expect(await inFlight).toBe("b1");
    const reread = async (key: string) => reads.readPromise(storage, key, async () => "reread");
    expect(await reread("cache:a")).toBe("reread");
    expect(await reread("cache:b")).toBe("reread");
    expect(await reread("kept")).toBe("k1");
    reads.close();
  });

  it("drops every key an atomic multi-key write touches", async () => {
    const { loads, read, storage } = counting(counted().storage());
    await storage.set("a", "a1");
    await storage.set("b", "b1");
    const reads = new RequestReads();
    await read(reads, storage, "a");
    await read(reads, storage, "b");
    await runEdge(
      getNativeStorage(storage)!.setMany!([
        ["a", "a2"],
        ["b", "b2"],
      ]),
    );
    expect(await read(reads, storage, "a")).toBe("a2");
    expect(await read(reads, storage, "b")).toBe("b2");
    expect(loads).toEqual(["a", "b", "a", "b"]);
  });

  it("batches physical keys across views and preserves fresh and overlapping-write observations", async () => {
    const d1 = counted();
    const storage = d1.storage();
    const scoped = view(storage, "owner:");
    await storage.set("owner:a", "old");
    await storage.set("b", "old");
    const reads = new RequestReads();
    const { authStorageMany } = await import("../src/auth/native.js");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = runEdge(
      reads.prefetch(
        [
          { storage: scoped, key: "a" },
          { storage, key: "b" },
        ],
        (root, keys) =>
          Effect.flatMap(authStorageMany(root, keys), (values) =>
            Effect.promise(async () => {
              started();
              await gate;
              return values;
            }),
          ),
      ),
    );
    await entered;
    await scoped.set("a", "new");
    await storage.set("b", "fresh");
    expect(
      await runEdge(
        reads.read(
          storage,
          "b",
          Effect.promise(() => storage.get("b")),
          true,
        ),
      ),
    ).toBe("fresh");
    release();
    await pending;
    expect(await reads.readPromise(scoped, "a", () => scoped.get("a"))).toBe("new");
    expect(await reads.readPromise(storage, "b", () => storage.get("b"))).toBe("fresh");
    reads.close();
  });

  it.each([
    ["located", "set"],
    ["located", "delete"],
    ["located", "set begun before it"],
    ["located", "set landing after it"],
    ["located missing", "set"],
    ["located missing", "delete"],
    ["located missing", "set begun before it"],
    ["located missing", "set landing after it"],
    ["requested", "set"],
    ["requested", "delete"],
    ["requested", "set begun before it"],
    ["requested", "set landing after it"],
  ] as const)(
    "remembers a catalog snapshot's %s key only when no write reached it after the snapshot began (%s)",
    async (kind, write) => {
      const d1 = counted();
      const storage = d1.storage();
      const generationKey = responseCacheKeys.generation("crm");
      const prefix = responseCacheKeys.locatorPrefix("crm", "config");
      const entry = (suffix: string) =>
        responseCacheKeys.entry(responseCacheKeys.namespace("crm", "config", "g1"), suffix);
      await storage.set("negotiation", "n1");
      await storage.set(generationKey, "g1");
      await storage.set(entry("fence"), "fence-0");
      await storage.set(entry("public"), "manifest");
      await storage.set(entry("absent"), "present");
      await storage.set("unrelated", "u1");
      const target = { located: entry("fence"), "located missing": entry("absent"), requested: generationKey }[kind];
      const reads = new RequestReads();
      expect(await reads.readPromise(storage, "unrelated", () => storage.get("unrelated"))).toBe("u1");
      await storage.set(entry("fence"), "fence-1");
      await storage.delete(entry("absent"));
      const { authStorageMany } = await import("../src/auth/native.js");
      let land = () => {};
      let landed: Promise<void> | undefined;
      const hold = () => {
        const gate = new Promise<void>((resolve) => (land = resolve));
        const entered = new Promise<void>((resolve) => {
          d1.count.beforeWrite = async () => {
            d1.count.beforeWrite = undefined;
            resolve();
            await gate;
          };
        });
        landed = storage.set(target, "written");
        return entered;
      };
      if (write === "set begun before it") await hold();
      d1.count.afterRead = async () => {
        d1.count.afterRead = undefined;
        if (write === "set landing after it") await hold();
        else if (landed) {
          land();
          await landed;
        } else if (write === "set") await storage.set(target, "written");
        else await storage.delete(target);
      };
      d1.reset();
      await runEdge(
        reads.prefetch(
          [
            { storage, key: "negotiation" },
            { storage, key: generationKey },
          ],
          (root, keys) => authStorageMany(root, keys),
          { storage, generationKey, prefix, suffixes: ["fence", "public", "absent"] },
        ),
      );
      const memo = async (key: string) => reads.readPromise(storage, key, async () => "loaded");
      if (write === "set landing after it") {
        expect(await reads.readPromise(storage, target, async () => "pending")).toBe("pending");
        land();
        await landed;
      }
      expect(d1.count.log).toHaveLength(2);
      expect(d1.count.log[0]).toMatch(/^all \["negotiation","response-cache:v1:crm:generation",/);
      const remembered = {
        negotiation: "n1",
        [generationKey]: "g1",
        [entry("fence")]: "fence-1",
        [entry("public")]: "manifest",
        [entry("absent")]: null,
      };
      delete remembered[target];
      for (const [key, value] of Object.entries(remembered)) expect(await memo(key)).toBe(value);
      expect(await memo(target)).toBe("loaded");
      expect(await reads.readPromise(storage, target, async () => "again")).toBe("loaded");
      await storage.set(entry("public"), "manifest-2");
      expect(await memo(entry("public"))).toBe("loaded");
      await storage.delete(entry("absent"));
      expect(await memo(entry("absent"))).toBe("loaded");
      expect(await memo("unrelated")).toBe("u1");
      reads.close();
    },
  );

  it("reads keys across views fresh in one statement, never from the memo, and refuses mixed stores", async () => {
    const d1 = counted();
    const storage = d1.storage();
    const scoped = view(storage, "conn:svc:");
    await scoped.set("grant", "old-grant");
    await storage.set("generation", "g1");
    const reads = new RequestReads();
    const { authStorageMany } = await import("../src/auth/native.js");
    const fresh = () =>
      runEdge(
        reads.readFresh(
          [
            { storage: scoped, key: "grant" },
            { storage, key: "generation" },
          ],
          (root, keys) => authStorageMany(root, keys),
        ),
      );
    expect(await reads.readPromise(scoped, "grant", () => scoped.get("grant"))).toBe("old-grant");
    await d1.storage().set("conn:svc:grant", "new-grant");
    d1.reset();
    expect(await fresh()).toEqual(["new-grant", "g1"]);
    expect(d1.count.log).toEqual(['all ["conn:svc:grant","generation"]']);
    expect(await reads.readPromise(storage, "generation", async () => "unread")).toBe("g1");
    expect(await reads.readPromise(scoped, "grant", async () => "unread")).toBe("new-grant");
    const separate = memoryStorage();
    expect(
      await runEdge(
        reads.readFresh(
          [
            { storage, key: "generation" },
            { storage: separate, key: "grant" },
          ],
          (root, keys) => authStorageMany(root, keys),
        ),
      ),
    ).toBeUndefined();
    reads.close();
  });

  it("never records a read that a write overlapped", async () => {
    const storage = memoryStorage();
    await storage.set("k", "old");
    const reads = new RequestReads();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const pending = runEdge(
      reads.read(
        storage,
        "k",
        Effect.promise(async () => {
          const value = await storage.get("k");
          await gate;
          return value;
        }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    await storage.set("k", "new");
    release();
    expect(await pending).toBe("old");
    let loaded = 0;
    const value = await runEdge(
      reads.read(
        storage,
        "k",
        Effect.promise(() => {
          loaded++;
          return storage.get("k");
        }),
      ),
    );
    expect([value, loaded]).toEqual(["new", 1]);
  });

  it.each(["lands", "fails after landing"] as const)(
    "hides a key from the memo while a write to it is in flight, and again once the write %s",
    async (ending) => {
      const root = {};
      const storage = observeStorageWrites({ ...memoryStorage() }, { root });
      await storage.set("k", "old");
      const { loads, read } = counting(storage);
      const reads = new RequestReads();
      expect(await read(reads, storage, "k")).toBe("old");
      let land!: () => void;
      const landing = new Promise<void>((resolve) => (land = resolve));
      const write = runEdge(
        observedWrite(
          root,
          "k",
          Effect.promise(async () => {
            await landing;
            await storage.set("k", "new");
            if (ending === "fails after landing") throw new Error("connection dropped after commit");
          }),
        ),
      ).catch(() => undefined);
      expect(await read(reads, storage, "k")).toBe("old");
      expect(loads).toEqual(["k", "k"]);
      land();
      await write;
      expect(await read(reads, storage, "k")).toBe("new");
      expect(loads).toEqual(["k", "k", "k"]);
    },
  );

  it("records fresh reads without answering them, and keeps partitions apart", async () => {
    const { loads, read, storage } = counting(memoryStorage());
    const alice = view(storage, "principal:alice:");
    const bob = view(storage, "principal:bob:");
    await alice.set("k", "alice");
    await bob.set("k", "bob");
    const reads = new RequestReads();
    expect(await read(reads, alice, "k", true)).toBe("alice");
    expect(await read(reads, alice, "k", true)).toBe("alice");
    expect(await read(reads, alice, "k")).toBe("alice");
    expect(await read(reads, bob, "k")).toBe("bob");
    expect(loads).toEqual(["k", "k", "k"]);
  });

  it("takes a memoized value once, never loads, and yields nothing a write or a partition hides", async () => {
    const { loads, read, storage } = counting(memoryStorage());
    const alice = view(storage, "principal:alice:");
    const bob = view(storage, "principal:bob:");
    await alice.set("chunk", "alice");
    await bob.set("chunk", "bob");
    const reads = new RequestReads();
    expect(reads.take(alice, "chunk")).toBeUndefined();
    await read(reads, alice, "chunk");
    expect(reads.take(bob, "chunk")).toBeUndefined();
    expect(reads.peek(alice, "chunk")).toBe("alice");
    expect(reads.peek(bob, "chunk")).toBeUndefined();
    expect(reads.take(view(storage, "principal:alice:"), "chunk")).toBe("alice");
    expect(reads.take(alice, "chunk")).toBeUndefined();
    await read(reads, alice, "chunk");
    reads.discard(alice, "chunk");
    expect(reads.peek(alice, "chunk")).toBeUndefined();
    await read(reads, alice, "chunk");
    await alice.set("chunk", "rewritten");
    expect(reads.take(alice, "chunk")).toBeUndefined();
    await read(reads, alice, "chunk");
    reads.close();
    expect(reads.take(alice, "chunk")).toBeUndefined();
    expect(loads).toEqual(["chunk", "chunk", "chunk", "chunk"]);
    const plain: KVStorage = { ...memoryStorage() };
    const other = new RequestReads();
    await read(other, plain, "chunk");
    expect(other.take(plain, "chunk")).toBeUndefined();
  });

  it.each(["effect", "promise"] as const)(
    "never lets an older read overwrite a newer fresh read (%s path)",
    async (path) => {
      const storage = memoryStorage();
      const reads = new RequestReads();
      const read = (value: () => Promise<string>, fresh: boolean) =>
        path === "effect"
          ? runEdge(reads.read(storage, "k", Effect.promise(value), fresh))
          : reads.readPromise(storage, "k", value, fresh);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const older = read(async () => {
        await gate;
        return "old";
      }, false);
      const fresh = await read(async () => "new", true);
      release();
      await older;
      let loaded = 0;
      const next = await read(async () => {
        loaded++;
        return "unexpected";
      }, false);
      expect({ fresh, next, loaded }).toEqual({ fresh: "new", next: "new", loaded: 0 });
    },
  );

  it("memoizes nothing in a runtime without weak references, as workerd before 2025-05-05 lacks them without enable_weak_ref", async () => {
    for (const missing of ["WeakRef", "FinalizationRegistry"]) {
      vi.stubGlobal(missing, undefined);
      try {
        const { loads, read, storage } = counting(memoryStorage());
        const reads = new RequestReads();
        expect(await read(reads, storage, "k")).toBeNull();
        expect(await reads.readPromise(storage, "k", async () => (loads.push("k"), null))).toBeNull();
        expect(await read(reads, storage, "k")).toBeNull();
        expect(loads).toEqual(["k", "k", "k"]);
        reads.close();
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  describe("garbage collection", () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const collected = new Set<string>();
    const registry = new FinalizationRegistry<string>((name) => collected.add(name));
    const collect = async (name: string, attempts = 50) => {
      for (let attempt = 0; attempt < attempts && !collected.has(name); attempt++) {
        gc();
        await new Promise((resolve) => setImmediate(resolve));
      }
      return collected.has(name);
    };

    it("INV-7: lets a request's memo be collected though its request never closed and the store lives on", async () => {
      const storage = memoryStorage();
      await storage.set("k", "v");
      await (async () => {
        const reads = new RequestReads();
        await reads.readPromise(storage, "k", () => storage.get("k"));
        expect(reads.peek(storage, "k")).toBe("v");
        registry.register(reads, "unclosed memo");
      })();
      expect(await collect("unclosed memo")).toBe(true);
    });

    it("INV-7: lets a store be collected once the memo that read it has closed, though the memo lives on", async () => {
      const reads = new RequestReads();
      await (async () => {
        const storage = memoryStorage();
        await storage.set("k", "v");
        await reads.readPromise(storage, "k", () => storage.get("k"));
        expect(reads.peek(storage, "k")).toBe("v");
        registry.register(storage, "read store");
      })();
      reads.close();
      expect(await collect("read store")).toBe(true);
      expect(reads).toBeInstanceOf(RequestReads);
    });

    it("INV-7: a request that never closed leaves its connection and its peeked catalog collectable while the connector lives on", async () => {
      const downstream = httpDownstream(
        (server) => {
          server.registerTool(
            "echo",
            { inputSchema: z.object({ text: z.string() }), annotations: { readOnlyHint: true } },
            async ({ text }) => ({ content: [{ type: "text", text }] }),
          );
        },
        { catalogTtlMs: 60_000 },
      );
      const storage = memoryStorage();
      const connector = remoteMcp("down", { url: downstream.url, fetch: downstream.fetch });
      const warm = { ...connectorContext(storage), requestScope: {} };
      await connector.listTools(warm);
      await connector.closeScope!(warm);
      await (async () => {
        const connected = { ...connectorContext(storage), requestScope: {} };
        await expect(connector.callTool("echo", { text: "x" }, connected)).resolves.toBeDefined();
        registry.register(connected.requestScope, "unclosed connection");
        const peeked = { ...connectorContext(storage), requestScope: {} };
        expect(await connector.peekCatalog!(peeked)).toBeDefined();
        registry.register(peeked.requestScope, "unclosed peek");
      })();
      expect(await collect("unclosed connection")).toBe(true);
      expect(await collect("unclosed peek")).toBe(true);
      expect(connector.id).toBe("down");
    });

    const connect = Client.prototype.connect;
    const listTools = Client.prototype.listTools;
    const beginFlow = KvOAuthProvider.prototype.beginFlow;
    const liveEpoch = KvOAuthProvider.prototype.liveEpoch;
    afterEach(() => {
      Client.prototype.connect = connect;
      Client.prototype.listTools = listTools;
      KvOAuthProvider.prototype.beginFlow = beginFlow;
      KvOAuthProvider.prototype.liveEpoch = liveEpoch;
    });

    it("INV-7: a closed request that is still referenced keeps none of its connection", async () => {
      const downstream = httpDownstream((server) => {
        server.registerTool(
          "echo",
          { inputSchema: z.object({ text: z.string() }), annotations: { readOnlyHint: true } },
          async ({ text }) => ({ content: [{ type: "text", text }] }),
        );
      });
      const connector = remoteMcp("down", { url: downstream.url, fetch: downstream.fetch });
      Client.prototype.connect = function (this: Client, ...args: Parameters<Client["connect"]>) {
        registry.register(this, "closed request's client");
        return connect.apply(this, args);
      };
      const context = { ...connectorContext(), requestScope: {} };
      await expect(connector.callTool("echo", { text: "x" }, context)).resolves.toMatchObject({
        content: [{ type: "text", text: "x" }],
      });
      await connector.closeScope!(context);
      expect(await collect("closed request's client")).toBe(true);
      await expect(connector.status!(context)).resolves.toMatchObject({
        state: "error",
        message: expect.stringContaining("(ScopeEndedError)"),
      });
    });

    it("INV-7: a request its owner closed that is still referenced keeps none of its connection", async () => {
      const downstream = httpDownstream((server) => {
        server.registerTool(
          "echo",
          { inputSchema: z.object({ text: z.string() }), annotations: { readOnlyHint: true } },
          async ({ text }) => ({ content: [{ type: "text", text }] }),
        );
      });
      const connector = remoteMcp("down", { url: downstream.url, fetch: downstream.fetch });
      Client.prototype.connect = function (this: Client, ...args: Parameters<Client["connect"]>) {
        registry.register(this, "owner-closed request's client");
        return connect.apply(this, args);
      };
      const context = { ...connectorContext(), requestScope: {} };
      await expect(connector.callTool("echo", { text: "x" }, context)).resolves.toMatchObject({
        content: [{ type: "text", text: "x" }],
      });
      requestOwner(context.requestScope).close();
      expect(await collect("owner-closed request's client")).toBe(true);
    });

    it("INV-7: an OAuth connection its request closed and dropped is collectable while the connector lives on", async () => {
      const downstream = httpDownstream((server) => {
        server.registerTool(
          "echo",
          { inputSchema: z.object({ text: z.string() }), annotations: { readOnlyHint: true } },
          async ({ text }) => ({ content: [{ type: "text", text }] }),
        );
      });
      const storage = memoryStorage();
      await seedGrant(storage, { tokens: { access_token: "tok", token_type: "Bearer" } });
      const connector = remoteMcp("down", {
        url: downstream.url,
        auth: { type: "oauth" },
        _transportFactory: downstream.transport,
      });
      Client.prototype.connect = function (this: Client, ...args: Parameters<Client["connect"]>) {
        registry.register(this, "closed OAuth connection");
        return connect.apply(this, args);
      };
      await (async () => {
        const context = { ...connectorContext(storage), requestScope: {} };
        await expect(connector.callTool("echo", { text: "x" }, context)).resolves.toMatchObject({
          content: [{ type: "text", text: "x" }],
        });
        await connector.closeScope!(context);
      })();
      expect(await collect("closed OAuth connection")).toBe(true);
      expect(connector.id).toBe("down");
    });

    const closePaths = {
      "the connector's closeScope": (connector: Connector, context: ConnectorContext) => connector.closeScope!(context),
      "its owner": async (_connector: Connector, context: ConnectorContext) =>
        requestOwner(context.requestScope!).close(),
    };
    const authTypes = { unauthenticated: null, credential: "Bearer service-token", OAuth: "Bearer tok" } as const;
    it.each(
      (Object.keys(authTypes) as (keyof typeof authTypes)[]).flatMap((auth) =>
        (Object.keys(closePaths) as (keyof typeof closePaths)[]).map((closer) => [auth, closer] as const),
      ),
    )(
      "INV-7: a request (%s) closed by %s that is still referenced keeps none of its connection",
      async (auth, closer) => {
        const authorizations = new Set<string | null>();
        let recordedSends: { mockClear(): void } | undefined;
        const downstream = httpDownstream(
          (server) => {
            server.registerTool(
              "echo",
              { inputSchema: z.object({ text: z.string() }), annotations: { readOnlyHint: true } },
              async ({ text }) => ({ content: [{ type: "text", text }] }),
            );
          },
          { capture: (request) => void authorizations.add(request.headers.get("authorization")) },
        );
        const storage = memoryStorage();
        if (auth === "OAuth") {
          await seedGrant(storage, { tokens: { access_token: "tok", token_type: "Bearer" } });
          vi.stubGlobal("fetch", downstream.fetch);
          recordedSends = installOwnedTransport().send;
        }
        const connector = remoteMcp(
          "down",
          auth === "OAuth"
            ? { url: downstream.url, auth: { type: "oauth" } }
            : {
                url: downstream.url,
                fetch: downstream.fetch,
                ...(auth === "credential" ? { auth: { type: "credential" as const } } : {}),
              },
        );
        const name = `${auth} request's client closed by ${closer}`;
        let clients = 0;
        Client.prototype.connect = function (this: Client, ...args: Parameters<Client["connect"]>) {
          clients++;
          registry.register(this, name);
          return connect.apply(this, args);
        };
        Client.prototype.listTools = async function (this: Client, ...args: Parameters<Client["listTools"]>) {
          const result = await listTools.apply(this, args);
          for (const tool of result.tools) registry.register(tool, `${name}'s catalog`);
          return result;
        };
        let providers = 0;
        const attemptProviders = new WeakSet<KvOAuthProvider>();
        KvOAuthProvider.prototype.beginFlow = authMethod(function (this: KvOAuthProvider, expectedEpoch?: string) {
          providers++;
          attemptProviders.add(this);
          registry.register(this, `${name}'s OAuth provider`);
          return authCall<string>(beginFlow, [expectedEpoch], this);
        });
        let requestProviders = 0;
        KvOAuthProvider.prototype.liveEpoch = authMethod(function (this: KvOAuthProvider) {
          if (!attemptProviders.has(this)) {
            requestProviders++;
            registry.register(this, `${name}'s request OAuth provider`);
          }
          return authCall<string>(liveEpoch, [], this);
        });
        const context: ConnectorContext = {
          ...connectorContext(storage),
          ...(auth === "credential"
            ? { credential: { get: async () => "service-token", getAll: async () => ({ value: "service-token" }) } }
            : {}),
          requestScope: {},
        };
        await expect(connector.callTool("echo", { text: "x" }, context)).resolves.toMatchObject({
          content: [{ type: "text", text: "x" }],
        });
        await expect(connector.listTools(context)).resolves.toEqual([expect.objectContaining({ name: "echo" })]);
        expect([...authorizations]).toEqual([authTypes[auth]]);
        recordedSends?.mockClear();
        expect(clients).toBe(1);
        expect(providers).toBe(auth === "OAuth" ? 1 : 0);
        expect(requestProviders).toBe(auth === "OAuth" ? 1 : 0);
        const held = [
          name,
          `${name}'s catalog`,
          ...(auth === "OAuth" ? [`${name}'s OAuth provider`, `${name}'s request OAuth provider`] : []),
        ];
        for (const part of held) expect(await collect(part, 10), part).toBe(false);
        await closePaths[closer](connector, context);
        for (const part of held) expect(await collect(part), part).toBe(true);
        expect(context.requestScope).toEqual({});
      },
      20_000,
    );

    const tokens = KvOAuthProvider.prototype.tokens;
    const registrationPath = KvOAuthProvider.prototype.registrationPath;
    afterEach(() => {
      KvOAuthProvider.prototype.tokens = tokens;
      KvOAuthProvider.prototype.registrationPath = registrationPath;
    });

    it("INV-7: a tools/list that settles after the connector's closeScope closed its request keeps none of the catalog on that request", async () => {
      const downstream = httpDownstream((server) => {
        server.registerTool(
          "echo",
          { inputSchema: z.object({ text: z.string() }), annotations: { readOnlyHint: true } },
          async ({ text }) => ({ content: [{ type: "text", text }] }),
        );
      });
      const connector = remoteMcp("down", { url: downstream.url, fetch: downstream.fetch });
      const context: ConnectorContext = { ...connectorContext(), requestScope: {} };
      const name = "tool listed as closeScope closed its request";
      let listed!: () => void;
      const listing = new Promise<void>((resolve) => (listed = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let held = false;
      Client.prototype.listTools = async function (this: Client, ...args: Parameters<Client["listTools"]>) {
        const result = await listTools.apply(this, args);
        if (!held) return result;
        for (const tool of result.tools) registry.register(tool, name);
        listed();
        await released;
        return result;
      };
      await expect(connector.callTool("echo", { text: "x" }, context)).resolves.toBeDefined();
      held = true;
      const listingTools = connector.listTools(context);
      await listing;
      await connector.closeScope!(context);
      release();
      await expect(listingTools).resolves.toEqual([expect.objectContaining({ name: "echo" })]);
      expect(await collect(name)).toBe(true);
      expect(context.requestScope).toEqual({});
    }, 20_000);

    it("INV-7: an OAuth status that settles after the connector's closeScope closed its request keeps no OAuth provider on that request", async () => {
      const downstream = httpDownstream((server) => {
        server.registerTool(
          "echo",
          { inputSchema: z.object({ text: z.string() }), annotations: { readOnlyHint: true } },
          async ({ text }) => ({ content: [{ type: "text", text }] }),
        );
      });
      const storage = memoryStorage();
      await seedGrant(storage, { tokens: { access_token: "tok", token_type: "Bearer" } });
      const connector = remoteMcp("down", {
        url: downstream.url,
        auth: { type: "oauth" },
        _transportFactory: downstream.transport,
      });
      const context: ConnectorContext = { ...connectorContext(storage), requestScope: {} };
      await expect(connector.callTool("echo", { text: "x" }, context)).resolves.toBeDefined();
      const name = "OAuth provider of a status closeScope closed";
      let reading!: () => void;
      const read = new Promise<void>((resolve) => (reading = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      KvOAuthProvider.prototype.tokens = authMethod(function (this: KvOAuthProvider) {
        return authThen(authCall(tokens, [], this), (read: unknown) => {
          reading();
          return released.then(() => read);
        });
      });
      KvOAuthProvider.prototype.registrationPath = authMethod(function (this: KvOAuthProvider) {
        registry.register(this, name);
        return authCall(registrationPath, [], this);
      });
      const status = connector.status!(context);
      await read;
      await connector.closeScope!(context);
      release();
      await expect(status).resolves.toMatchObject({ state: "ok" });
      expect(await collect(name)).toBe(true);
      expect(context.requestScope).toEqual({});
    }, 20_000);

    it("INV-7: forgets a collected memo that never closed once another memo reads its store", async () => {
      const storage = memoryStorage();
      await storage.set("k", "v");
      await (async () => {
        const reads = new RequestReads();
        await reads.readPromise(storage, "k", () => storage.get("k"));
        registry.register(reads, "collected memo");
        registry.register((reads as unknown as { ref: object }).ref, "collected memo's registry entry");
      })();
      expect(await collect("collected memo")).toBe(true);
      const next = new RequestReads();
      await next.readPromise(storage, "k", () => storage.get("k"));
      expect(await collect("collected memo's registry entry")).toBe(true);
      next.close();
    });
  });

  it.each(["get", "set", "delete", "list", "compareAndSet"] as const)(
    "never memoizes a built-in store, or a view over it, once its %s method is replaced",
    async (method) => {
      const replaced = memoryStorage();
      const own = replaced[method] as (...args: unknown[]) => unknown;
      Object.assign(replaced, { [method]: (...args: unknown[]) => own.apply(replaced, args) });
      const { loads, read } = counting(replaced);
      const reads = new RequestReads();
      for (const storage of [replaced, view(replaced, "p:")]) {
        await read(reads, storage, "k");
        await read(reads, storage, "k");
      }
      expect(loads).toHaveLength(4);
    },
  );

  it("INV-7: a request's secret resolutions are released with the request object", async () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    const resolved = "sk_bound_9fQ2xL7mZr4Tw";
    const calls: string[] = [];
    const source: SecretSource = {
      id: "fake",
      title: "Fake store",
      scheme: "fake",
      allow: ["team"],
      check: () => ({ ok: true, vault: "team" }),
      resolve: async (reference) => (calls.push(reference), resolved),
    };
    const stored = { values: {}, bindings: { value: { source: "fake", reference: "fake://team/key" } } };
    const released = await (async () => {
      const request = {};
      const resolve = () =>
        runEdge(
          resolveCredential(secretSourceMap([source]), stored, { request, personal: false, config: { label: "Key" } }),
        );
      expect(await resolve()).toEqual({ value: resolved });
      expect(await resolve()).toEqual({ value: resolved });
      return new WeakRef(request);
    })();
    expect(calls).toEqual(["fake://team/key"]);
    await new Promise((resolve) => setImmediate(resolve));
    collect();
    expect(released.deref()).toBeUndefined();
  });

  it("never memoizes a store whose writes it cannot observe", async () => {
    const custom = memoryStorage();
    const { loads, read } = counting(custom);
    const plain: KVStorage = { ...custom };
    const replaced = memoryStorage();
    replaced.set = async () => {};
    const reads = new RequestReads();
    for (const storage of [plain, replaced, view(replaced, "p:")]) {
      await read(reads, storage, "k");
      await read(reads, storage, "k");
    }
    expect(loads).toHaveLength(6);
  });

  it("sends the credential a call reads fresh, and a later status read in that request shows nothing older", async () => {
    const db = new DatabaseSync(":memory:");
    const here = d1Storage(countingD1(db, { roundTrips: 0, statements: 0, log: [] }));
    const elsewhere = new CredentialVault(
      d1Storage(countingD1(db, { roundTrips: 0, statements: 0, log: [] })),
      TEST_VAULT_KEY,
    );
    await elsewhere.set("crm", "first-secret-123456", "operator");
    const registry = new Registry(
      [
        api("crm", {
          credential: { label: "Token" },
          tools: [
            { name: "read", description: "Read", annotations: { readOnlyHint: true }, handler: async () => ({}) },
          ],
        }),
      ],
      { storage: here, credentialVault: new CredentialVault(here, TEST_VAULT_KEY), logger: silentLogger },
    );
    const request = {};
    expect((await registry.statusFor("crm", BASE, request)).state).toBe("ok");
    await elsewhere.set("crm", "second-secret-123456", "operator");
    expect(await registry.contextFor("crm", BASE, request).credential?.get()).toBe("second-secret-123456");
    expect((await registry.statusFor("crm", BASE, request)).state).toBe("ok");
    await elsewhere.delete("crm");
    expect(await registry.contextFor("crm", BASE, request).credential?.get()).toBeNull();
    expect((await registry.statusFor("crm", BASE, request)).state).toBe("credential_required");
    expect((await registry.statusFor("crm", BASE, {})).state).toBe("credential_required");
  });
});

const seededGrant = (origin: string, epoch = "v3:seeded") =>
  JSON.stringify({
    connectaOAuth: 3,
    epoch,
    body: {
      issuer: origin,
      client: { value: { client_id: "client-1", token_endpoint_auth_method: "none" }, registrationPath: "dcr" },
      tokens: { access_token: "access-1", token_type: "Bearer", refresh_token: "refresh-1", expires_in: 3600 },
    },
  });

describe("request read memo and OAuth", () => {
  it("warm API OAuth calls add no grant writes once accepted", async () => {
    installOwnedTransport();
    const d1 = counted();
    const storage = d1.storage();
    const origin = "https://api-budget.example";
    await storage.set(`${scopes.connector("api")}${oauthGrantKeys.grant}`, seededGrant(`${origin}/token`));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ ok: true })),
    );
    const connector = api("api", {
      oauth: {
        authorizationEndpoint: `${origin}/authorize`,
        tokenEndpoint: `${origin}/token`,
        clientId: "client-1",
        apiOrigins: [origin],
      },
      tools: [
        {
          name: "read",
          description: "Read",
          annotations: { readOnlyHint: true },
          handler: async (_args, ctx) => (await ctx.oauth!.fetch(`${origin}/data`)).json(),
        },
      ],
    });
    const app = createTestConnecta({
      connectors: [connector],
      storage,
      vault: new CredentialVault(storage, TEST_VAULT_KEY),
      logger: "silent",
    });
    try {
      const call = async () => {
        const ctx = app.registry.contextFor("api", BASE);
        expect(await connector.callTool("read", {}, ctx)).toEqual({ ok: true });
      };
      await call();
      d1.reset();
      await call();
      report("API OAuth call, warm", d1.count);
      expect(d1.count.log.filter((line) => !line.startsWith("all "))).toEqual([]);
      expect(d1.count.roundTrips).toBeLessThanOrEqual(4);
      expect(d1.count.statements).toBeLessThanOrEqual(4);
    } finally {
      await app.close();
      d1.db.close();
    }
  });

  it("never sends a bearer token after another isolate disconnects the grant mid-listing", async () => {
    installOwnedTransport();
    const origin = "https://oauth-disconnect.example";
    const db = new DatabaseSync(":memory:");
    const count: Count = { roundTrips: 0, statements: 0, log: [] };
    const storage = d1Storage(countingD1(db, count));
    const otherIsolate = d1Storage(countingD1(db, { roundTrips: 0, statements: 0, log: [] }));
    const grantKey = `${scopes.connector("svc")}${oauthGrantKeys.grant}`;
    await storage.set(grantKey, seededGrant(origin));
    const remote = downstream(origin, {
      oauth: true,
      beforePageTwo: () => otherIsolate.set(grantKey, seededGrant(origin, "disconnected:elsewhere")),
    });
    vi.stubGlobal("fetch", remote.fetch);
    const app = createTestConnecta({
      connectors: [remoteMcp("svc", { url: `${origin}/mcp`, auth: { type: "oauth" } })],
      auth: machineAuth(TOKEN),
      storage,
      publicUrl: BASE,
    });
    const text = await callToolText(app, "svc.echo");
    expect(remote.state.pageTwo).toEqual([]);
    expect(text).not.toContain('"text":"hi"');
  });
});

describe("credential reads honor vault overrides", () => {
  const SAVED = /\\?"saved\\?":true/;
  class RefusingVault extends CredentialVault {
    override async getAll() {
      return null;
    }
    override async metadata() {
      return null;
    }
  }
  class ThrowingVault extends CredentialVault {
    override async getAll(): Promise<never> {
      throw new Error("vault refused");
    }
    override async metadata(): Promise<never> {
      throw new Error("vault refused");
    }
  }

  async function overridden(Vault: typeof RefusingVault | typeof ThrowingVault) {
    const storage = memoryStorage();
    await new CredentialVault(storage, TEST_VAULT_KEY).set("crm", "stored-secret-123456", "operator");
    const writes: string[] = [];
    const app = createTestConnecta({
      connectors: [
        api("crm", {
          credential: { label: "Token" },
          tools: [
            {
              name: "save",
              description: "Save a record",
              annotations: { readOnlyHint: false },
              handler: async (_args, ctx) => {
                writes.push(String(await ctx.credential?.get()));
                return { saved: true };
              },
            },
          ],
        }),
      ],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage,
      vault: new Vault(storage, TEST_VAULT_KEY),
      publicUrl: BASE,
      logger: "silent",
      executor: {
        execute: async (_code, providers) => {
          try {
            return { result: await providers.find((p) => p.name === "connecta")!.fns.call!("crm.save", {}) };
          } catch (error) {
            return { result: undefined, error: error instanceof Error ? error.message : String(error) };
          }
        },
      },
    });
    const rpc = async (name: string, args: Record<string, unknown>) =>
      (
        await app.fetch(
          new Request(`${BASE}/mcp`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${TOKEN}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "mcp-protocol-version": "2025-06-18",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: ++rpcId,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          }),
        )
      ).text();
    return { app, rpc, writes };
  }

  it.each([
    ["refuses", RefusingVault],
    ["throws", ThrowingVault],
  ] as const)(
    "a vault subclass that %s blocks direct and program writes and labels status and UI",
    async (_, Vault) => {
      const { app, rpc, writes } = await overridden(Vault);
      const direct = await rpc("call_destructive_tool", { address: "crm.save", args: {} });
      expect(direct).not.toMatch(SAVED);
      const program = await rpc("execute_code", { code: "async () => connecta.call('crm.save', {})" });
      expect(program).not.toMatch(SAVED);
      expect(writes).toEqual([]);
      const detail = await app.fetch(
        new Request(`${BASE}/ui/connectors/crm`, { headers: { Authorization: "Bearer clerk-token" } }),
      );
      const card = (await detail.json()) as { status: string; credential?: { configured?: boolean } };
      expect(card.status).not.toBe("ok");
      expect(card.credential?.configured).not.toBe(true);
    },
  );

  it("sends the credential another isolate stored after this request's first call", async () => {
    const db = new DatabaseSync(":memory:");
    const storage = d1Storage(countingD1(db, { roundTrips: 0, statements: 0, log: [] }));
    const otherIsolate = d1Storage(countingD1(db, { roundTrips: 0, statements: 0, log: [] }));
    await new CredentialVault(storage, TEST_VAULT_KEY).set("crm", "first-secret-123456", "operator");
    const sent: string[] = [];
    const app = createTestConnecta({
      connectors: [
        api("crm", {
          credential: { label: "Token" },
          tools: [
            {
              name: "save",
              description: "Save a record",
              annotations: { readOnlyHint: false },
              handler: async (_args, ctx) => {
                sent.push(String(await ctx.credential?.get()));
                return { saved: true };
              },
            },
          ],
        }),
      ],
      auth: machineAuth(TOKEN),
      storage,
      vault: new CredentialVault(storage, TEST_VAULT_KEY),
      publicUrl: BASE,
      logger: "silent",
      executor: {
        execute: async (_code, providers) => {
          const call = providers.find((p) => p.name === "connecta")!.fns.call!;
          await call("crm.save", {});
          await new CredentialVault(otherIsolate, TEST_VAULT_KEY).set("crm", "rotated-secret-654321", "operator");
          return { result: await call("crm.save", {}) };
        },
      },
    });
    const response = await app.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++rpcId,
          method: "tools/call",
          params: { name: "execute_code", arguments: { code: "async () => 1" } },
        }),
      }),
    );
    expect(await response.text()).toMatch(SAVED);
    expect(sent).toEqual(["first-secret-123456", "rotated-secret-654321"]);
  });

  it("re-reads the snapshot fresh after a getAll override, so another isolate's save in between never loses its bindings", async () => {
    const db = new DatabaseSync(":memory:");
    const isolate = () => d1Storage(countingD1(db, { roundTrips: 0, statements: 0, log: [] }));
    const other = new CredentialVault(isolate(), TEST_VAULT_KEY);
    const binding = { apiKey: { source: "fake", reference: "fake://team/crm/api-key" } };
    let saved = false;
    class SavingVault extends CredentialVault {
      override async getAll(connectorId: string, owner?: string) {
        if (!saved) {
          saved = true;
          await other.setBound(connectorId, { email: "bob@example.com" }, binding, "bob", owner);
        }
        return super.getAll(connectorId, owner);
      }
    }
    const vault = new SavingVault(isolate(), TEST_VAULT_KEY);
    await vault.setAll("crm", { email: "alice@example.com", apiKey: "sk_plain_7Vb3nQ8xLp" }, "alice");
    expect(await readStoredCredential(vault, requestReads({}), "crm", undefined)).toEqual({
      values: { email: "bob@example.com" },
      bindings: binding,
    });
    expect(saved).toBe(true);
  });

  it("still memoizes the built-in vault and sends its stored credential", async () => {
    const { rpc, writes } = await overridden(CredentialVault as typeof RefusingVault);
    expect(await rpc("execute_code", { code: "async () => connecta.call('crm.save', {})" })).toMatch(SAVED);
    expect(await rpc("call_destructive_tool", { address: "crm.save", args: {} })).toMatch(SAVED);
    expect(writes).toEqual(["stored-secret-123456", "stored-secret-123456"]);
  });
});

describe("request budgets", () => {
  const executor = quickJsExecutor({ cpuTimeMs: 5_000 });
  afterAll(async () => {
    await executor.close?.();
  });
  const GRANT_READS_BEFORE = { chunks: 0, admission: 1, dispatch: 2 } as const;

  async function production(
    options: {
      credentialRemote?: boolean;
      oauthModern?: boolean;
      beforeOAuthDelete?: () => Promise<void>;
      oauthWriteProbe?: boolean;
      trace?: boolean;
      agent?: boolean;
      d1LatencyMs?: number;
    } = {},
  ) {
    installOwnedTransport();
    const traceLogs: unknown[] = [];
    let modernRefuses = false;
    const origins = {
      legacy: "https://legacy-budget.example",
      modern: "https://modern-budget.example",
      oauth: "https://oauth-budget.example",
      rest: "https://rest-budget.example",
    };
    const legacy = downstream(origins.legacy);
    const oauth = downstream(origins.oauth, { oauth: true, writeProbe: options.oauthWriteProbe ?? false });
    const modern = httpDownstream(
      (server) =>
        server.registerTool(
          "echo",
          {
            description: "Echo text back",
            inputSchema: z.object({ text: z.string() }),
            annotations: { readOnlyHint: !options.oauthWriteProbe },
          },
          async ({ text }) => {
            if (options.oauthWriteProbe) oauth.state.mutations.push(text);
            return { content: [{ type: "text", text }] };
          },
        ),
      { url: `${origins.modern}/mcp`, catalogTtlMs: 300_000 },
    );
    const requests: string[] = [];
    const oauthRequests: { method: string; token: string | null }[] = [];
    const oauthSessions = new Set<string>();
    let cleanupFinished!: () => void;
    const oauthCleanup = new Promise<void>((resolve) => {
      cleanupFinished = resolve;
    });
    let inFlight = 0;
    const route = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.clone().text() : "";
      const method = /"method":"([^"]+)"/.exec(body)?.[1] ?? "";
      requests.push(`${request.method} ${url.host}${url.pathname} ${method}`.trim());
      if (url.origin === origins.legacy) return legacy.fetch(request);
      if (url.origin === origins.oauth) {
        oauthRequests.push({ method: method || request.method, token: request.headers.get("authorization") });
        if (options.oauthModern && url.pathname === "/mcp") {
          if (
            request.headers.get("authorization") !== `Bearer ${oauth.state.token}` &&
            !(options.oauthWriteProbe && !request.headers.has("authorization"))
          )
            return new Response(null, { status: 401 });
          return modern.fetch(request.url, request);
        }
        const response = await oauth.fetch(request);
        if (response.headers.has("mcp-session-id")) oauthSessions.add(response.headers.get("mcp-session-id")!);
        return response;
      }
      if (url.origin === origins.modern)
        return modernRefuses ? new Response("", { status: 401 }) : modern.fetch(request.url, request);
      if (url.origin === origins.rest)
        return Response.json({ text: url.searchParams.has("large") ? "x".repeat(600_000) : "hi" });
      return new Response("unknown host", { status: 404 });
    };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const oauthDelete =
        new URL(request.url).origin === origins.oauth &&
        request.method === "DELETE" &&
        oauthSessions.has(request.headers.get("mcp-session-id") ?? "");
      if (oauthDelete) await options.beforeOAuthDelete?.();
      inFlight++;
      try {
        try {
          return await route(request);
        } finally {
          if (oauthDelete) cleanupFinished();
        }
      } finally {
        inFlight--;
      }
    });

    const d1 = counted(options.d1LatencyMs);
    const storage = d1.storage();
    const agentToken = options.agent ? await issueAgentToken(storage, "assistant") : undefined;
    const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
    await vault.set("rest", "rest-credential-value", "operator");
    await vault.set("keyed", "keyed-credential-value", "operator");
    const grantKey = `${scopes.connector("oauth")}${oauthGrantKeys.grant}`;
    await storage.set(grantKey, seededGrant(origins.oauth));
    const headers = { type: "headers" as const, headers: { Authorization: "Bearer downstream-key" } };
    const build = () => {
      const storage = d1.storage();
      return createConnecta({
        publicUrl: BASE,
        storage,
        vault: encryptedCredentialVault(storage, TEST_VAULT_KEY),
        readOnly: false,
        executor,
        auth: [cloudflareAccessAuth()],
        maintainers: ["operator-1"],
        accessTokens: accessTokens(storage),
        ...(options.agent
          ? { agents: ["assistant"], pools: { machine: { tools: ["modern"], members: ["agent:assistant"] } } }
          : {
              activity: activityHistory({
                store: d1ActivityStore(d1.binding(), { retentionDays: 90 }),
                deploymentId: "budget",
              }),
            }),
        ui: operatorUi(),
        logger: options.trace
          ? {
              ...silentLogger,
              info: (...args: unknown[]) => {
                if (args[0] === "connecta.timing") traceLogs.push(args[1]);
              },
            }
          : "silent",
        timingTraceSampleRate: options.trace ? 1 : 0,
        connectors: [
          remoteMcp("legacy", { url: `${origins.legacy}/mcp`, auth: headers }),
          remoteMcp("modern", { url: `${origins.modern}/mcp`, auth: headers }),
          remoteMcp("oauth", { url: `${origins.oauth}/mcp`, auth: { type: "oauth" } }),
          ...(options.credentialRemote
            ? [remoteMcp("keyed", { url: `${origins.legacy}/mcp`, auth: { type: "credential" } })]
            : []),
          api("rest", {
            credential: { label: "API key" },
            tools: [
              {
                name: "echo",
                description: "Echo text back",
                annotations: { readOnlyHint: true },
                handler: async (args, ctx) => {
                  const key = await ctx.credential!.get();
                  const query = (args as { text?: string }).text === "large" ? "?large" : "";
                  return (
                    await ctx.fetch(`${origins.rest}/echo${query}`, { headers: { authorization: `Bearer ${key}` } })
                  ).json();
                },
              },
            ],
          }),
        ],
      });
    };

    const waits: Promise<unknown>[] = [];
    const runtime = {
      access: { aud: "connecta-budget", getIdentity: async () => ({ user_uuid: "operator-1" }) },
      waitUntil: (promise: Promise<unknown>) => void waits.push(promise),
    };
    const settle = async () => {
      do {
        await Promise.allSettled(waits.splice(0));
        await new Promise((resolve) => setTimeout(resolve, 20));
      } while (waits.length > 0 || inFlight > 0);
    };
    const tool = async (
      app: Connecta,
      name: string,
      args: Record<string, unknown>,
      expectError: boolean | null = false,
    ) => {
      const response = await app.fetch(
        new Request(options.agent ? `${BASE}/agent/machine` : `${BASE}/mcp`, {
          method: "POST",
          headers: {
            ...(agentToken ? { authorization: `Bearer ${agentToken}` } : {}),
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: ++rpcId,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        undefined,
        runtime,
      );
      const text = await response.text();
      if (expectError !== null) expect(/"isError":true/.test(text), text).toBe(expectError);
      return text;
    };
    const call = async (app: Connecta, address: string) =>
      expect(await tool(app, "call_tool", { address, args: { text: "hi" } })).toContain("hi");
    const detail = async (app: Connecta, id: string, query = "") => {
      const response = await app.fetch(new Request(`${BASE}/ui/connectors/${id}${query}`), undefined, runtime);
      expect(response.status).toBe(200);
      return (await response.json()) as { status: string; observedAgeMs?: number };
    };
    const activity = async (app: Connecta) => {
      const response = await app.fetch(new Request(`${BASE}/ui/api/activity`), undefined, runtime);
      expect(response.status).toBe(200);
      return ((await response.json()) as { events: unknown[] }).events;
    };
    const measure = async (label: keyof typeof BUDGETS, run: () => Promise<unknown>) => {
      await settle();
      d1.reset();
      requests.length = 0;
      await run();
      await settle();
      const measured = {
        downstream: requests.length,
        roundTrips: d1.count.roundTrips,
        statements: d1.count.statements,
      };
      report(label, { ...d1.count }, { downstream: measured.downstream });

      const log = [...requests, ...d1.count.log].join("\n");
      if (["legacy call, warm", "modern call, warm", "OAuth call, warm"].includes(label)) {
        const catalog = d1.count.log.filter((line) => line.includes("response-cache:"));
        expect(catalog, catalog.join("\n")).toHaveLength(2);
        expect(catalog[0]).toContain("negotiation:");
        expect(catalog[0]).toContain(":generation");
        expect(catalog[0]).toContain(":chunk:");
        expect(catalog[1]).toMatch(
          label.startsWith("OAuth")
            ? /^all \["conn:oauth:oauth:grant","response-cache:.*:generation"\]$/
            : /^all \["response-cache:.*:generation"\]$/,
        );
      }
      if (label.endsWith(", warm") || label === "execute_code, 5 calls") {
        const chunkReads = d1.count.log.filter((line) => line.startsWith("all ") && line.includes(":chunk:"));
        for (const line of chunkReads) expect(line, `${label}: separate chunk read`).toContain(":generation");
      }
      const budget = BUDGETS[label];
      expect(measured.downstream, `${label}: downstream\n${log}`).toBe(budget.downstream);
      expect(measured.roundTrips, `${label}: D1 round trips\n${log}`).toBeLessThanOrEqual(budget.roundTrips);
      expect(measured.statements, `${label}: SQL statements\n${log}`).toBeLessThanOrEqual(budget.statements);
      expect(measured.roundTrips, `${label}: D1 round trips fell, so tighten the ceiling`).toBeGreaterThanOrEqual(
        budget.roundTrips - ceilingHeadroom(budget.roundTrips),
      );
      expect(measured.statements, `${label}: SQL statements fell, so tighten the ceiling`).toBeGreaterThanOrEqual(
        budget.statements - ceilingHeadroom(budget.statements),
      );
      return { ...measured, log: [...d1.count.log] };
    };
    const otherStorage = d1.storage();
    const otherProvider = () =>
      new KvOAuthProvider(
        "oauth",
        view(otherStorage, scopes.connector("oauth")),
        `${BASE}/oauth/callback/oauth`,
        undefined,
        false,
        vaultOAuthSealer(encryptedCredentialVault(otherStorage, TEST_VAULT_KEY), "oauth", undefined, silentLogger),
      );
    return {
      traceLogs,
      build,
      call,
      tool,
      detail,
      activity,
      measure,
      oauth: oauth.state,
      storage,
      grantKey,
      oauthRequests,
      oauthCleanup,
      otherProvider,
      otherStorage,
      d1,
      requests,
      settle,
      refuseModern: (refuses: boolean) => {
        modernRefuses = refuses;
      },
      afterRead: (hook: Count["afterRead"]) => {
        d1.count.afterRead = hook;
      },
    };
  }

  it("emits complete warm-request timing records through the configured logger", async () => {
    const d = await production({ trace: true });
    const app = d.build();
    await d.call(app, "modern.echo");
    await d.call(app, "modern.echo");
    await d.call(app, "rest.echo");
    await d.settle();
    expect(d.traceLogs).toHaveLength(3);
    type Operations = Record<string, { count: number; items: number; durationMs: number }>;
    const [cold, record, api] = (d.traceLogs as Array<{ operations: Operations }>).map((log) => log.operations);
    expect(cold!["catalog.store"]?.count).toBe(1);
    expect(record!["catalog.cache.hit"]?.count).toBeGreaterThan(0);
    expect(record!["catalog.accepted"]?.items).toBeGreaterThan(0);
    expect(record!["d1.read"]?.count).toBeGreaterThan(0);
    expect(record!["catalog"]?.count).toBe(1);
    expect(record!["connector.mcp"]).toMatchObject({
      count: 1,
      durationMs: record!["connector"]!.durationMs,
    });
    expect(record!["connector.api"]).toBeUndefined();
    expect(api!["connector.api"]).toMatchObject({ count: 1, durationMs: api!["connector"]!.durationMs });
    expect(api!["connector.mcp"]).toBeUndefined();
    const text = JSON.stringify(d.traceLogs);
    for (const secret of ["modern", "echo", TOKEN, "access-1", "operator-1"]) expect(text).not.toContain(secret);
  });

  it.each(["legacy", "modern"] as const)(
    "a cold %s call's timing record counts the D1 work its connect does for the request",
    async (kind) => {
      const d = await production({ trace: true });
      const app = d.build();
      await d.call(app, `${kind}.echo`);
      await d.settle();
      type Operations = Record<string, { count: number }>;
      const cold = (d.traceLogs as Array<{ operations: Operations }>).at(-1)!.operations;
      expect({
        read: cold["d1.read"]?.count,
        write: cold["d1.write"]?.count,
        batch: cold["d1.batch"]?.count,
      }).toEqual({ read: 10, write: 1, batch: 7 });
    },
  );

  it("finalizes timing when an owned downstream response throws during disposal", async () => {
    const d = await production({ trace: true });
    const app = d.build();
    const send = globalThis.fetch;
    const failure = new Error("disposal fault");
    const disposed = vi.fn(() => {
      throw failure;
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await send(input, init);
      Object.defineProperty(response, Symbol.dispose, { value: disposed });
      return response;
    });
    expect(hasTimingTraces()).toBe(false);
    await d.call(app, "modern.echo");
    await d.settle();
    expect(disposed).toHaveBeenCalled();
    expect(d.traceLogs).toHaveLength(1);
    expect(hasTimingTraces()).toBe(false);
    const unsampled = await production();
    await unsampled.call(unsampled.build(), "modern.echo");
    await unsampled.settle();
    expect(hasTimingTraces()).toBe(false);
    expect(d.traceLogs).toHaveLength(1);
  });

  it("pins warm agent call, program and search reads with injected D1 latency", async () => {
    const d = await production({ agent: true, d1LatencyMs: 25 });
    const app = d.build();
    await d.call(app, "modern.echo");
    for (const [name, args, expected] of [
      ["call_tool", { address: "modern.echo", args: { text: "hi" } }, 3],
      ["execute_code", { code: 'async () => connecta.call("modern.echo", {text: "hi"})' }, 3],
      ["search_tools", { query: "echo" }, 4],
    ] as const) {
      await d.settle();
      d.d1.reset();
      const start = performance.now();
      await d.tool(app, name, args);
      const elapsedMs = Math.round(performance.now() - start);
      const reads = d.d1.count.log.filter((line) => line.startsWith("all "));
      const observationReads = reads.filter((line) => line.includes("agent-observation:")).length;
      expect(reads, reads.join("\n")).toHaveLength(expected);
      expect(observationReads).toBe(0);
      console.log(
        JSON.stringify({ route: name, injectedD1LatencyMs: 25, reads: reads.length, observationReads, elapsedMs }),
      );
    }
  }, 60_000);

  it("INV-5: a refusal another isolate meets while a search waits on slow health withholds the cached catalog", async () => {
    const d = await production();
    const app = d.build();
    const search = () => d.tool(app, "search_tools", { query: "echo text" });
    await search();
    await d.settle();
    const listedModern = () => d.requests.filter((line) => /modern.*tools\/list/.test(line)).length;
    d.requests.length = 0;
    expect(await search()).toContain("modern.echo");
    expect(listedModern()).toBe(0);
    let refused = false;
    d.afterRead(async (params) => {
      if (!params.some((key) => typeof key === "string" && key.startsWith("connector-health:"))) return;
      d.afterRead(undefined);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      d.refuseModern(true);
      await d.tool(d.build(), "refresh_catalog", { connector: "modern" }, true);
      d.refuseModern(false);
      d.requests.length = 0;
      refused = true;
    });
    expect(await search()).toContain("modern.echo");
    expect(refused).toBe(true);
    expect(listedModern()).toBe(1);
  });

  it("an unscoped warm search waits for its connector health and its cached catalogs together", async () => {
    const d = await production({ d1LatencyMs: 25 });
    const app = d.build();
    const search = () => d.tool(app, "search_tools", { query: "echo text" });
    await search();
    await d.settle();
    d.d1.reset();
    const start = performance.now();
    expect(await search()).toContain("legacy.echo");
    const { roundTrips, sequence } = d.d1.count;
    const sequentialTrips = sequence?.longest;
    const elapsedMs = Math.round(performance.now() - start);
    console.log(
      JSON.stringify({ route: "unscoped search", injectedD1LatencyMs: 25, roundTrips, sequentialTrips, elapsedMs }),
    );
    expect(sequentialTrips).toBe(3);
  }, 60_000);

  it.each([
    ["legacy", "invalidation"],
    ["modern", "invalidation"],
    ["legacy", "lost response"],
    ["modern", "lost response"],
  ] as const)("refuses stale locating candidates after %s %s and recovers", async (kind, fault) => {
    const d = await production();
    const app = d.build();
    await d.call(app, `${kind}.echo`);
    await d.settle();
    d.requests.length = 0;
    let changed = false;
    d.afterRead(async (params) => {
      if (
        !params.includes(responseCacheKeys.generation(kind)) ||
        !params.some((key) => typeof key === "string" && key.includes("negotiation:"))
      )
        return;
      d.afterRead(undefined);
      changed = true;
      if (fault === "lost response") throw new Error("lost locating response");
      await d.otherStorage.set(responseCacheKeys.generation(kind), crypto.randomUUID());
    });
    await d.call(app, `${kind}.echo`);
    expect(changed).toBe(true);
    if (fault === "invalidation") expect(d.requests.some((request) => request.endsWith("tools/list"))).toBe(true);
    await d.call(app, `${kind}.echo`);
  });

  it.each(["legacy", "modern"] as const)(
    "a header-auth call to a %s remote MCP server, warm and cold",
    async (kind) => {
      const d = await production();
      const app = d.build();
      await d.call(app, `${kind}.echo`);
      const warm = await d.measure(`${kind} call, warm`, () => d.call(app, `${kind}.echo`));
      expect([warm.roundTrips, warm.statements]).toEqual([3, 4]);
      const program = await d.measure(`${kind} call, warm`, () =>
        d.tool(app, "execute_code", {
          code: `async () => connecta.call("${kind}.echo", { text: "hi" })`,
        }),
      );
      expect([program.roundTrips, program.statements]).toEqual([3, 4]);
      await d.measure(`${kind} call, cold isolate`, () => d.call(d.build(), `${kind}.echo`));
    },
  );

  it("OAuth calls over a sealed grant, warm, cold, after a 401 and renewed early", async () => {
    const d = await production();
    const app = d.build();
    await d.call(app, "oauth.echo");
    expect(JSON.parse((await d.storage.get(d.grantKey))!).sealed).toEqual(expect.any(String));
    const warm = await d.measure("OAuth call, warm", () => d.call(app, "oauth.echo"));
    expect([warm.roundTrips, warm.statements]).toEqual([11, 12]);
    const program = await d.measure("OAuth call, warm", () =>
      d.tool(app, "execute_code", {
        code: 'async () => connecta.call("oauth.echo", { text: "hi" })',
      }),
    );
    expect([program.roundTrips, program.statements]).toEqual([11, 12]);
    expect(warm.log.filter((line) => line.startsWith("all ") && line.includes(d.grantKey))).toHaveLength(9);
    expect(program.log.filter((line) => line.startsWith("all ") && line.includes(d.grantKey))).toHaveLength(9);
    await d.measure("OAuth call, cold isolate", () => d.call(d.build(), "oauth.echo"));

    d.oauth.token = "rotated-elsewhere";
    d.oauth.expiresIn = 75;
    await d.measure("OAuth call, 401 refresh", () => d.call(app, "oauth.echo"));
    expect(d.oauth.issued).toBe(2);
    await d.call(app, "oauth.echo");
    expect(d.oauth.issued).toBe(2);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 20_000 });
    try {
      const rejected = d.oauth.rejected;
      await d.measure("OAuth call, proactive refresh", () => d.call(app, "oauth.echo"));
      expect(d.oauth.issued).toBe(3);
      expect(d.oauth.rejected).toBe(rejected);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a warm modern OAuth catalog avoids re-listing on both routes", async () => {
    const d = await production({ oauthModern: true });
    const app = d.build();
    await d.call(app, "oauth.echo");
    for (const route of ["direct", "program"]) {
      const measured = await d.measure("modern OAuth call, warm", () =>
        route === "direct"
          ? d.call(app, "oauth.echo")
          : d.tool(app, "execute_code", { code: 'async () => connecta.call("oauth.echo", { text: "hi" })' }),
      );
      expect(measured.log.filter((line) => line.startsWith("all ") && line.includes(d.grantKey))).toHaveLength(4);
      expect(measured.downstream).toBe(1);
      expect([measured.roundTrips, measured.statements]).toEqual([6, 7]);
    }
  });

  it.each([
    [false, "chunks", false],
    [true, "chunks", false],
    [false, "admission", false],
    [true, "admission", false],
    [false, "dispatch", false],
    [true, "dispatch", false],
    [false, "chunks", true],
    [false, "admission", true],
  ] as const)(
    "OAuth modern=%s preserves rotation, disconnect and refresh across %s gated=%s",
    async (oauthModern, boundary, gated) => {
      for (const change of ["rotation", "disconnect", "refresh"] as const) {
        let release!: () => void;
        let entered!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const deleting = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const d = await production({
          oauthModern,
          ...(gated
            ? {
                beforeOAuthDelete: async () => {
                  entered();
                  await gate;
                },
              }
            : {}),
        });
        const app = d.build();
        await d.call(app, "oauth.echo");
        if (gated) {
          await deleting;
          let finished = false;
          void d.oauthCleanup.then(() => {
            finished = true;
          });
          await Promise.resolve();
          expect(finished).toBe(false);
          release();
        }
        if (!oauthModern) await d.oauthCleanup;
        await d.settle();
        d.oauthRequests.length = 0;
        let pastChunks = false;
        let grantReads = 0;
        let changed = false;
        d.afterRead(async (params) => {
          const chunk = params.some((key) => typeof key === "string" && key.includes(":chunk:"));
          if (chunk) pastChunks = true;
          if (pastChunks && params.includes(d.grantKey)) grantReads++;
          if (!pastChunks || grantReads !== GRANT_READS_BEFORE[boundary]) return;
          d.afterRead(undefined);
          changed = true;
          const other = d.otherProvider();
          if (change === "disconnect") await other.resetAuthorization(true);
          else {
            const tokens = {
              access_token: "access-2",
              token_type: "Bearer",
              refresh_token: "refresh-2",
              expires_in: 3600,
            };
            if (change === "rotation") {
              await other.resetAuthorization();
              await other.saveTokens(tokens, { issuer: "https://oauth-budget.example" });
            } else {
              expect(
                await other.storeRefresh("v3:seeded", "refresh-1", tokens, "https://oauth-budget.example"),
              ).toMatchObject(tokens);
            }
            d.oauth.token = tokens.access_token;
          }
          for (const request of d.oauthRequests) expect(request.method).toBe("DELETE");
          d.oauthRequests.length = 0;
        });
        const refused =
          change === "disconnect" ||
          (change === "rotation" && (boundary === "dispatch" || (oauthModern && boundary === "chunks")));
        const text = await d.tool(app, "call_tool", { address: "oauth.echo", args: { text: "hi" } }, refused);
        await d.settle();
        expect(changed, change).toBe(true);
        if (change === "disconnect") {
          const error = JSON.parse(text).result.structuredContent.error;
          if (boundary === "dispatch" || (oauthModern && boundary === "chunks")) {
            expect(error).toMatchObject({ code: "unavailable", retryable: true });
            expect(error.message).toContain("authorization changed");
          } else {
            expect(error).toMatchObject({
              code: "downstream_oauth_required",
              status: "auth_required",
              retryable: false,
            });
          }
          expect(d.oauthRequests).toEqual([]);
          expect(await d.otherProvider().tokens()).toBeUndefined();
        } else {
          if (refused) {
            expect(text).toContain("authorization changed");
            expect(d.oauthRequests).toEqual([]);
          } else {
            expect(text).toContain("hi");
            if (boundary === "chunks")
              expect(
                d.oauthRequests.some(({ method }) => method === "tools/list"),
                change,
              ).toBe(true);
          }
          for (const request of d.oauthRequests)
            expect(request.token, JSON.stringify({ change, boundary, oauthModern, requests: d.oauthRequests })).toBe(
              "Bearer access-2",
            );
          expect(await d.otherProvider().tokens()).toMatchObject({
            access_token: "access-2",
            refresh_token: "refresh-2",
          });
          await d.call(app, "oauth.echo");
          await d.settle();
          expect(d.oauth.issued).toBe(1);
        }
      }
    },
  );

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])("OAuth write refuses same-epoch token invalidation modern=%s program=%s", async (oauthModern, program) => {
    const d = await production({ oauthModern, oauthWriteProbe: true });
    const app = d.build();
    await d.tool(app, "call_destructive_tool", { address: "oauth.echo", args: { text: "warmup" } });
    if (!oauthModern) await d.oauthCleanup;
    await d.settle();
    expect(JSON.parse((await d.storage.get(d.grantKey))!).sealed).toEqual(expect.any(String));
    d.oauthRequests.length = 0;
    d.oauth.mutations.length = 0;
    let pastChunks = false;
    let grantReads = 0;
    let changed = false;
    d.afterRead(async (params) => {
      if (params.some((key) => typeof key === "string" && key.includes(":chunk:"))) pastChunks = true;
      if (!pastChunks || !params.includes(d.grantKey) || ++grantReads !== GRANT_READS_BEFORE.dispatch) return;
      d.afterRead(undefined);
      changed = true;
      const other = d.otherProvider();
      expect(await other.tokens()).toBeDefined();
      await other.invalidateCredentials("tokens");
      expect(await other.liveEpoch()).toBe("v3:seeded");
    });
    const text = program
      ? await d.tool(
          app,
          "execute_code",
          { code: 'async () => connecta.call("oauth.echo", { text: "mutation" })' },
          null,
        )
      : await d.tool(app, "call_destructive_tool", { address: "oauth.echo", args: { text: "mutation" } }, null);
    await d.settle();
    expect(changed).toBe(true);
    expect(d.oauth.mutations).toEqual([]);
    expect(d.oauthRequests).toEqual([]);
    expect(await d.otherProvider().tokens()).toBeUndefined();
    const result = JSON.parse(text).result;
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({
      code: "downstream_oauth_required",
      recovery: "oauth",
      status: "auth_required",
      retryable: false,
      nextAction: { url: expect.stringContaining("/connect/oauth"), purpose: expect.any(String) },
    });
    if (program) {
      expect(result.structuredContent.error.writes).toEqual({ succeeded: 0, failed: 1, unknown: 0 });
      expect(result.structuredContent.hostCalls).toMatchObject({ attempted: 1, failed: 1 });
    } else expect(result.structuredContent.attempts).toBe(1);
  });

  it.each([
    [false, "expiry"],
    [true, "expiry"],
    [false, "scope"],
    [true, "scope"],
    [false, "replacement"],
    [true, "replacement"],
  ] as const)("OAuth modern=%s observes same-epoch %s before invocation", async (oauthModern, change) => {
    const d = await production({ oauthModern });
    const app = d.build();
    await d.call(app, "oauth.echo");
    if (!oauthModern) await d.oauthCleanup;
    await d.settle();
    const old = (await d.otherProvider().tokens())!;
    d.oauthRequests.length = 0;
    let pastChunks = false;
    let grantReads = 0;
    let changed = false;
    d.afterRead(async (params) => {
      if (params.some((key) => typeof key === "string" && key.includes(":chunk:"))) pastChunks = true;
      if (!pastChunks || !params.includes(d.grantKey) || ++grantReads !== GRANT_READS_BEFORE.admission) return;
      d.afterRead(undefined);
      changed = true;
      const tokens = {
        ...old,
        ...(change === "expiry" ? { expires_in: 1 } : {}),
        ...(change === "scope" ? { scope: "notes:write" } : {}),
        ...(change === "replacement" ? { access_token: "replaced-access", refresh_token: "replaced-refresh" } : {}),
      };
      const other = d.otherProvider();
      expect(
        await other.storeRefresh("v3:seeded", old.refresh_token!, tokens, "https://oauth-budget.example"),
      ).toMatchObject(tokens);
      expect(await other.liveEpoch()).toBe("v3:seeded");
      d.oauth.token = tokens.access_token;
    });
    await d.call(app, "oauth.echo");
    await d.settle();
    expect(changed).toBe(true);
    const calls = d.oauthRequests.filter(({ method }) => method === "tools/call");
    const expectedToken =
      change === "expiry" ? "access-2" : change === "replacement" ? "replaced-access" : old.access_token;
    expect(calls).toEqual([{ method: "tools/call", token: `Bearer ${expectedToken}` }]);
    expect(d.oauth.issued).toBe(change === "expiry" ? 2 : 1);
    expect(d.oauth.rejected, JSON.stringify(d.oauthRequests)).toBe(0);
    const stored = await d.otherProvider().tokens();
    expect(stored?.access_token).toBe(expectedToken);
    if (change === "scope") expect(stored?.scope).toBe("notes:write");
    if (change === "replacement") expect(stored?.refresh_token).toBe("replaced-refresh");
    await d.call(app, "oauth.echo");
    await d.settle();
    expect(d.oauth.issued).toBe(change === "expiry" ? 2 : 1);
  });

  it("an api() call with a sealed credential, warm and cold", async () => {
    const d = await production();
    const app = d.build();
    await d.call(app, "rest.echo");
    await d.measure("api credential call, warm", () => d.call(app, "rest.echo"));
    await d.measure("api credential call, cold isolate", () => d.call(d.build(), "rest.echo"));
  });

  it("pins the redaction walks over warm call, value-mode and program results and three served catalogs", async () => {
    const d = await production();
    const app = d.build();
    await d.call(app, "modern.echo");
    await d.tool(app, "search_tools", { query: "echo text" });
    const walks = redactionWalks();
    const long = (marker: string) => `${marker} ${"Public notes on the weekly schedule. ".repeat(120)}`;
    const over = async (text: string, run: () => Promise<string>) => {
      await d.settle();
      walks.reset();
      expect(await run()).toContain(text);
      return walks.over(text);
    };
    try {
      const counts = {
        call: await over("walked-call-result", () =>
          d.tool(app, "call_tool", { address: "modern.echo", args: { text: "walked-call-result" } }),
        ),
        value: await over("walked-value-result", () =>
          d.tool(app, "call_tool", {
            address: "modern.echo",
            args: { text: long("walked-value-result") },
            resultMode: "value",
          }),
        ),
        program: await over("walked-program-result", () =>
          d.tool(app, "execute_code", {
            code: `async () => (await connecta.call("modern.echo", { text: ${JSON.stringify(long("walked-program-result"))} })).data.slice(0, 40)`,
          }),
        ),
        search: await over("Echo text back", () => d.tool(app, "search_tools", { query: "echo text" })),
      };
      expect(counts).toEqual({ call: 7, value: 8, program: 9, search: 13 });
    } finally {
      walks.restore();
    }
  });

  it("an unscoped warm search over three remote MCP connectors and one api()", async () => {
    const d = await production();
    const app = d.build();
    const search = async () => {
      const text = await d.tool(app, "search_tools", { query: "echo text" });
      for (const address of ["legacy.echo", "modern.echo", "oauth.echo", "rest.echo"]) expect(text).toContain(address);
    };
    await search();
    await d.measure("unscoped search, warm", search);
  });

  it("an unscoped search over expired catalogs, warm", async () => {
    const d = await production();
    const app = d.build();
    const search = async () => {
      const text = await d.tool(app, "search_tools", { query: "echo text" });
      for (const address of ["legacy.echo", "modern.echo", "oauth.echo", "rest.echo"]) expect(text).toContain(address);
    };
    await search();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 });
    try {
      let beforeAnswer: string[] = [];
      await d.measure("unscoped search, expired catalogs", async () => {
        await search();
        beforeAnswer = d.d1.count.log.filter((line) => line.startsWith("all "));
      });
      for (const id of ["legacy", "modern", "oauth"]) {
        const generationReads = beforeAnswer.filter((line) => line.includes(responseCacheKeys.generation(id)));
        expect(generationReads, `${id}: health, locating, then one fence`).toHaveLength(3);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("a program making five calls to one connector", async () => {
    const d = await production();
    const app = d.build();
    await d.call(app, "legacy.echo");
    const program = `async () => {
      const out = [];
      for (let i = 0; i < 5; i++) out.push(await connecta.call("legacy.echo", { text: "hi" + i }));
      return out.length;
    }`;
    await d.measure("execute_code, 5 calls", async () =>
      expect(await d.tool(app, "execute_code", { code: program })).toContain('\\"succeeded\\":5'),
    );
  });

  it("a program's 600 KB read costs no more storage than a small one", async () => {
    const d = await production();
    const app = d.build();
    await d.call(app, "rest.echo");
    const program = (text: string) =>
      `async () => (await connecta.call("rest.echo", { text: "${text}" })).data.text.length`;
    const small = await d.measure("execute_code, one read", async () =>
      expect(await d.tool(app, "execute_code", { code: program("hi") })).toContain('"result":2'),
    );
    const large = await d.measure("execute_code, one 600 KB read", async () =>
      expect(await d.tool(app, "execute_code", { code: program("large") })).toContain('"result":600000'),
    );
    expect([large.roundTrips, large.statements]).toEqual([small.roundTrips, small.statements]);
  });

  it("an operator UI connector detail read", async () => {
    const d = await production({ credentialRemote: true });
    const app = d.build();
    for (const id of ["rest", "keyed", "oauth"] as const) {
      await d.detail(app, id);
      const read = await d.measure(`UI detail, ${id}`, async () => expect((await d.detail(app, id)).status).toBe("ok"));
      if (id === "keyed") {
        expect(read.log.filter((line) => line.includes(":credential:")).length).toBeLessThanOrEqual(3);
      }
    }
    for (const id of ["rest", "keyed", "oauth"] as const)
      await d.measure(`UI stored detail, ${id}`, async () =>
        expect((await d.detail(app, id, "?observation=stored")).observedAgeMs).toBeGreaterThanOrEqual(0),
      );
  });

  it("an operator UI activity page that ends in a run of withheld rows", async () => {
    const d = await production();
    const history = d1ActivityStore(d.d1.binding(), { retentionDays: 90 });
    const start = Date.now();
    for (let index = 0; index < 351; index++)
      await history.record({
        schemaVersion: 1,
        id: crypto.randomUUID(),
        occurredAt: new Date(start - index * 1_000).toISOString(),
        requestId: crypto.randomUUID(),
        actor: { kind: "cloudflare-access", id: "operator-1" },
        connectorId: index < 49 || index === 350 ? "rest" : "retired",
        toolName: "echo",
        address: "rest.echo",
        source: "call_tool",
        outcome: "success",
        durationMs: 1,
        attempts: 1,
        serverName: "connecta",
        serverVersion: "1.0.0",
      });
    const app = d.build();
    const page = () => d.activity(app);
    expect(await page()).toHaveLength(50);
    await d.measure("UI activity past 300 withheld rows", page);
  });
});

function redactionWalks() {
  type Walker = { project(this: SentSecrets, value: unknown, ...rest: unknown[]): unknown };
  const prototype = SentSecrets.prototype as unknown as Walker;
  const project = prototype.project;
  const roots: unknown[] = [];
  const spy = vi.spyOn(prototype, "project").mockImplementation(function (this: SentSecrets, value, ...rest) {
    roots.push(value);
    return project.call(this, value, ...rest);
  });
  const holds = (root: unknown, text: string) => {
    try {
      return (typeof root === "string" ? root : (JSON.stringify(root) ?? "")).includes(text);
    } catch {
      return false;
    }
  };
  return {
    over: (text: string) => roots.filter((root) => holds(root, text)).length,
    reset: () => void (roots.length = 0),
    restore: () => spy.mockRestore(),
  };
}

const ceilingHeadroom = (ceiling: number) => Math.max(1, Math.ceil(ceiling / 10));

const BUDGETS = {
  "legacy call, warm": { downstream: 5, roundTrips: 4, statements: 5 },
  "legacy call, cold isolate": { downstream: 5, roundTrips: 8, statements: 11 },
  "modern call, warm": { downstream: 1, roundTrips: 4, statements: 5 },
  "modern call, cold isolate": { downstream: 1, roundTrips: 8, statements: 11 },
  "OAuth call, warm": { downstream: 5, roundTrips: 12, statements: 13 },
  "modern OAuth call, warm": { downstream: 1, roundTrips: 7, statements: 8 },
  "OAuth call, cold isolate": { downstream: 5, roundTrips: 17, statements: 20 },
  "OAuth call, 401 refresh": { downstream: 9, roundTrips: 34, statements: 44 },
  "OAuth call, proactive refresh": { downstream: 6, roundTrips: 30, statements: 39 },
  "api credential call, warm": { downstream: 1, roundTrips: 4, statements: 5 },
  "api credential call, cold isolate": { downstream: 1, roundTrips: 7, statements: 10 },
  "unscoped search, warm": { downstream: 0, roundTrips: 9, statements: 9 },
  "unscoped search, expired catalogs": { downstream: 12, roundTrips: 50, statements: 63 },
  "execute_code, 5 calls": { downstream: 9, roundTrips: 8, statements: 14 },
  "execute_code, one read": { downstream: 1, roundTrips: 4, statements: 5 },
  "execute_code, one 600 KB read": { downstream: 1, roundTrips: 4, statements: 5 },
  "UI detail, rest": { downstream: 0, roundTrips: 6, statements: 7 },
  "UI detail, keyed": { downstream: 4, roundTrips: 11, statements: 13 },
  "UI detail, oauth": { downstream: 4, roundTrips: 18, statements: 19 },
  "UI stored detail, rest": { downstream: 0, roundTrips: 5, statements: 5 },
  "UI stored detail, keyed": { downstream: 0, roundTrips: 5, statements: 5 },
  "UI stored detail, oauth": { downstream: 0, roundTrips: 3, statements: 3 },
  "UI activity past 300 withheld rows": { downstream: 0, roundTrips: 5, statements: 5 },
};

it("keeps every request budget within Workers Free's 50 external subrequests and 1,000 D1 queries, a batch being one", () => {
  for (const [label, budget] of Object.entries(BUDGETS)) {
    expect(budget.downstream, label).toBeLessThanOrEqual(50);
    expect(budget.roundTrips, label).toBeLessThanOrEqual(1_000);
  }
});

it("pins warm agent admission and observation to one D1 read, without a catalog", async () => {
  const d1 = counted();
  const storage = d1.storage();
  const token = await issueAgentToken(storage, "assistant");
  const { app, ping } = agentAdmissionFixture(storage);
  try {
    expect((await ping(token)).status).toBe(200);
    d1.reset();
    expect((await ping(token)).status).toBe(200);
    expect(d1.count.roundTrips).toBe(1);
    expect(d1.count.statements).toBe(1);
    await new AccessTokenManager(storage, { agents: ["assistant"] }).revoke("assistant");
    expect((await ping(token)).status).toBe(401);
  } finally {
    await app.close();
  }
});

it("finds when five admitted agents were last seen in two D1 trips, however long one has been idle", async () => {
  const d1 = counted();
  const storage = d1.storage();
  const names = ["assistant", "builder", "reviewer", "tester", "idle"];
  const started = Date.now() - 3_600_000;
  const at = (index: number) => new Date(started + index * 1000).toISOString();
  const store = d1ActivityStore(d1.binding());
  for (let index = 0; index < 1200; index++)
    await store.record({
      schemaVersion: 1,
      id: randomUUID(),
      occurredAt: at(index),
      requestId: `request-${index}`,
      actor: { kind: "access_token", namespace: AGENT_NAMESPACE, id: names[index % 4]! },
      connectorId: "notes",
      toolName: "read",
      address: "notes.read",
      pool: "crew",
      source: "call_tool",
      outcome: "success",
      durationMs: 1,
      attempts: 1,
      serverName: "connecta",
      serverVersion: "1.0.0",
    });
  for (const name of names) await storage.set(agentObservationKeys.agent(name), at(0));
  const app = createTestConnecta({
    storage,
    connectors: [api("notes", { tools: [] })],
    auth: fakeClerkAuth(CLERK_OPTIONS),
    ui: operatorUi(),
    publicUrl: BASE,
    logger: "silent",
    agents: names,
    accessTokens: accessTokens(storage),
    pools: { crew: { tools: ["notes"], members: names.map((name) => `agent:${name}` as const) } },
    activity: activityHistory({ store }),
  });
  try {
    const read = async () => {
      const response = await app.fetch(
        new Request(`${BASE}/ui/api/config`, { headers: { Authorization: `Bearer ${CLERK_OPTIONS.token}` } }),
      );
      expect(response.status).toBe(200);
      return (await response.json()) as { agents: { lastSeenAt: string | null }[] };
    };
    await read();
    d1.reset();
    expect((await read()).agents.map((agent) => agent.lastSeenAt)).toEqual([
      at(1196),
      at(1197),
      at(1198),
      at(1199),
      at(0),
    ]);
    report("five agents last seen", d1.count);
    const historyPages = d1.count.log.filter((line) => /^all \[(?!.*notes).*101\]$/.test(line));
    const admissions = d1.count.log.filter((line) => line.includes(agentObservationKeys.agent("idle")));
    expect([historyPages.length, admissions.length]).toEqual([1, 1]);
    expect(d1.count.roundTrips).toBe(8);
  } finally {
    await app.close();
    d1.db.close();
  }
});

describe("payload-free timing trace", () => {
  it("counts physical D1 trips/statements and memo outcomes without retaining keys or payloads", async () => {
    const identity = {};
    const info = vi.fn();
    const logger = { ...silentLogger, info };
    const finish = startTimingTrace(identity, 1, logger)!;
    const db = new DatabaseSync(":memory:");
    const count: Count = { roundTrips: 0, statements: 0, log: [] };
    const storage = d1Storage(countingD1(db, count));
    const native = getNativeStorage(storage)!;
    const owner = requestOwner(identity);
    const reads = requestReads(identity);
    const run = <A>(operation: Effect.Effect<A, unknown>) =>
      runEdge(operation.pipe(Effect.provideService(RequestScope, owner)));
    await run(native.set("private-owner-secret-key", "secret-payload"));
    const read = () => run(reads.read(storage, "private-owner-secret-key", native.get("private-owner-secret-key")));
    expect(await read()).toBe("secret-payload");
    expect(await read()).toBe("secret-payload");
    await run(reads.read(storage, "missing-secret-key", native.get("missing-secret-key"), true));
    const trace = traceFor(identity)!;
    trace.record("attacker-payload" as TimingFamily, 1);
    trace.record("catalog", Number.NaN, Number.POSITIVE_INFINITY);
    owner.close();
    finish();
    finish();
    expect(info).toHaveBeenCalledTimes(1);
    const record = info.mock.calls[0]![1] as {
      operations: Record<string, { count: number; statements: number; bytes: number; absent: number }>;
    };
    const ops = record.operations;
    expect(ops["memo.hit"]?.count).toBe(1);
    expect(ops["memo.miss"]?.count).toBe(1);
    expect(ops["memo.fresh"]?.absent).toBe(1);
    expect(ops["memo.miss"]?.bytes).toBe(14);
    const d1 = Object.entries(ops).filter(([family]) => family.startsWith("d1."));
    expect(d1.reduce((n, [, op]) => n + op.count, 0)).toBe(count.roundTrips);
    expect(d1.reduce((n, [, op]) => n + op.statements, 0)).toBe(count.statements);
    const text = JSON.stringify(info.mock.calls);
    for (const secret of ["private-owner", "secret-key", "secret-payload", "missing-secret", "attacker-payload"])
      expect(text).not.toContain(secret);
    expect(traceFor(identity)).toBeUndefined();
    db.close();
  });
  it("does no logging when disabled or not sampled", () => {
    const info = vi.fn();
    const logger = { ...silentLogger, info };
    expect(startTimingTrace({}, 0, logger)).toBeUndefined();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.75);
    expect(startTimingTrace({}, 0.5, logger)).toBeUndefined();
    random.mockRestore();
    expect(info).not.toHaveBeenCalled();
  });
});
