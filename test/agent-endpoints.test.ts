import { describe, expect, it, vi } from "vitest";
import { accessTokens } from "../src/access-tokens.js";
import { activityHistory, type ToolCallActivityEvent } from "../src/activity.js";
import { clerkAuth } from "../src/auth/clerk.js";
import { cloudflareAccessAuth } from "../src/auth/cloudflare-access.js";
import { api } from "../src/connectors/api.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { Connector, InboundAuth, KVStorage } from "../src/types.js";
import { httpDownstream } from "./fixtures/downstream-mcp.js";
import { mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { scriptedExecutor } from "./fixtures/misc.js";
import { createTestConnecta, silentLogger } from "./helpers.js";
import { issueAgentToken } from "./helpers/agent-tokens.js";

vi.mock("../src/auth/clerk-transport.js", () => ({
  createByteReadingClerkClient: () => ({
    authenticateRequest: async () => ({ toAuth: () => ({ isAuthenticated: false }) }),
  }),
}));

const BASE = "https://connecta.test";
const NAMESPACE = "https://identity.test";
const CLERK_PK = `pk_test_${btoa("clerk.example.com$")}`;

type Deployment = { fetch(request: Request, env?: unknown, ctx?: unknown): Promise<Response>; close(): Promise<void> };

function people(): InboundAuth & { authorize: ReturnType<typeof vi.fn> } {
  return {
    kind: "test-users",
    interactiveOperator: true,
    uiAuth: { kind: "clerk", frontendApiUrl: NAMESPACE, publishableKey: "pk_test_fake" },
    activityActorNamespace: NAMESPACE,
    authorize: vi.fn((request: Request) => {
      const header = /^Bearer (alice|bob)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
      const cookie = /(?:^|; )session=(alice|bob)(?:;|$)/u.exec(request.headers.get("cookie") ?? "")?.[1];
      const user = header ?? cookie;
      return user
        ? { ok: true as const, userId: user, subjectId: user }
        : { ok: false as const, response: Response.json({ error: "unauthorized" }, { status: 401 }) };
    }),
  };
}

const READ = { annotations: { readOnlyHint: true }, handler: async () => ({ ok: true }) };

function connectors(onDelete: () => void = () => {}): Connector[] {
  return [
    api("notes", {
      description: "Notes",
      tools: [
        { name: "search", description: "Search team data", ...READ },
        {
          name: "delete",
          description: "Delete team data",
          annotations: { readOnlyHint: false, destructiveHint: true },
          handler: async () => {
            onDelete();
            return { deleted: true };
          },
        },
      ],
    }),
    api("wiki", { description: "Wiki", tools: [{ name: "read", description: "Read team data", ...READ }] }),
    api("docs", {
      description: "Docs",
      tools: [{ name: "read", description: "Read long team data", ...READ, handler: () => "x".repeat(500) }],
    }),
  ];
}

function countingStorage(): KVStorage & { tokenReads: () => number } {
  const storage = memoryStorage();
  const get = storage.get.bind(storage);
  let reads = 0;
  return Object.assign(storage, {
    get: (key: string) => {
      if (key.startsWith("access-token:")) reads++;
      return get(key);
    },
    tokenReads: () => reads,
  });
}

function deployment(options: Partial<Parameters<typeof createTestConnecta>[0]> = {}) {
  const storage = (options.storage as KVStorage | undefined) ?? memoryStorage();
  return createTestConnecta({
    connectors: connectors(),
    auth: people(),
    maintainers: ["alice"],
    agents: ["bot", "other"],
    pools: {
      team: { tools: ["wiki"], members: ["agent:bot"] },
      x: { tools: ["wiki"], members: ["agent:bot"] },
      "assistant-alice": { tools: ["wiki"], members: ["agent:bot"] },
      humans: { tools: ["wiki"], members: ["bob"] },
    },
    publicUrl: BASE,
    logger: silentLogger,
    ...options,
    storage,
    accessTokens: accessTokens(storage),
  });
}

const post = (
  path: string,
  token: string | undefined,
  method: string,
  params: unknown,
  headers?: Record<string, string>,
) => mcpRpc(method, params, { path, id: 1, ...(token ? { token } : {}), ...(headers ? { headers } : {}) });

const listTools = (c: Deployment, path: string, token?: string, headers?: Record<string, string>, ctx?: unknown) =>
  c.fetch(post(path, token, "tools/list", {}, headers), undefined, ctx);

const rpc = async (c: Deployment, path: string, token: string, name: string, args: unknown) =>
  (await readJsonRpc(await c.fetch(post(path, token, "tools/call", { name, arguments: args })))) as any;

const searchText = async (c: Deployment, path: string, token: string) =>
  JSON.stringify(await rpc(c, path, token, "search_tools", { query: "team data", limit: 50 }));

async function wire(response: Response) {
  return { status: response.status, headers: [...response.headers].sort(), body: await response.text() };
}

const BYPASSED_REFUSED = [
  "/agent/",
  "/agent/x/",
  "/AGENT/x",
  "/%61gent/x",
  "//agent/x",
  "/agent/%2f/mcp",
  "/agent/x%2f..%2f..%2fmcp",
  "/%5cagent/x",
  "/%5C%5Cagent/x",
  `/%${"25".repeat(8)}61gent/x`,
];
const BYPASSED_ADMITTED = ["/agent/x", "/agent/assistant-alice", "/agent/x?y", "/mcp/../agent/x"];

describe("agent endpoint paths", () => {
  it("INV-4: answers every refused row of the P0 normalization table with the pool 404 before auth", async () => {
    const storage = countingStorage();
    const human = people();
    const c = deployment({ storage, auth: human });
    const bot = await issueAgentToken(storage, "bot");
    const reference = await wire(await listTools(c, "/agent/missing", bot));
    expect(reference.status).toBe(404);
    const before = storage.tokenReads();
    for (const path of BYPASSED_REFUSED) {
      for (const token of [bot, undefined, "alice"]) {
        expect(await wire(await listTools(c, path, token)), `${path} ${token}`).toEqual(reference);
      }
      for (const method of ["GET", "DELETE", "OPTIONS"]) {
        const response = await c.fetch(new Request(`${BASE}${path}`, { method }));
        expect(response.status, `${method} ${path}`).toBe(404);
      }
    }
    expect(storage.tokenReads()).toBe(before);
    expect(human.authorize).not.toHaveBeenCalled();
    await c.close();
  });

  it("INV-4: admits a member agent at every bypassed row that arrives as exactly /agent/<pool>", async () => {
    const storage = memoryStorage();
    const c = deployment({ storage });
    const bot = await issueAgentToken(storage, "bot");
    for (const path of BYPASSED_ADMITTED) {
      expect((await listTools(c, path, bot)).status, path).toBe(200);
    }
    await c.close();
  });
});

describe("agent endpoint admission", () => {
  it("INV-4: serves a member agent exactly its pool's tools at /agent/<pool>", async () => {
    const storage = memoryStorage();
    const c = deployment({ storage });
    const bot = await issueAgentToken(storage, "bot");
    const text = await searchText(c, "/agent/team", bot);
    expect(text).toContain("wiki.read");
    expect(text).not.toContain("notes.search");
    expect(text).not.toContain("docs.read");
    await c.close();
  });

  it("INV-4: unauthenticated /health counts no connector that has members", async () => {
    const [notes, wiki, docs] = connectors();
    const c = deployment({ connectors: [notes!, { ...wiki!, members: ["bob"] }, docs!] });
    const health = (await (await c.fetch(new Request(`${BASE}/health`))).json()) as { connectors: number };
    expect(health.connectors).toBe(2);
    await c.close();
  });

  it("INV-4: hides a connector whose members omit the agent exactly as an unknown one, and serves a listed agent (#1377)", async () => {
    const storage = memoryStorage();
    const [notes, wiki, docs] = connectors();
    const c = deployment({
      storage,
      connectors: [notes!, { ...wiki!, members: ["bob"] }, { ...docs!, members: ["bob", "agent:bot"] }],
      pools: {
        team: { tools: ["wiki", "docs", "notes.search"], members: ["agent:bot", "agent:other"] },
        humans: { tools: ["wiki"], members: ["bob"] },
      },
    });
    const bot = await issueAgentToken(storage, "bot");
    const other = await issueAgentToken(storage, "other");
    const timeless = (value: unknown) =>
      JSON.stringify(value).replace(/(\\?"durationMs\\?":)\d+/g, (_, key: string) => `${key}0`);
    const botText = await searchText(c, "/agent/team", bot);
    expect(botText).toContain("docs.read");
    expect(botText).toContain("notes.search");
    expect(botText).not.toContain("wiki");
    expect(await searchText(c, "/agent/team", other)).not.toMatch(/wiki|docs/);
    for (const [token, hidden] of [
      [bot, "wiki"],
      [other, "docs"],
    ] as const) {
      const call = (connector: string) =>
        rpc(c, "/agent/team", token, "call_tool", { address: `${connector}.read`, args: {} });
      expect(timeless(await call(hidden)).replaceAll(hidden, "ghost")).toBe(timeless(await call("ghost")));
    }
    expect(
      (await rpc(c, "/agent/team", bot, "call_tool", { address: "docs.read", args: {} })).result.isError,
    ).toBeFalsy();
    const person = await readJsonRpc(
      await c.fetch(
        post("/mcp", "bob", "tools/call", { name: "call_tool", arguments: { address: "wiki.read", args: {} } }),
      ),
    );
    expect((person as any).result.isError).toBeFalsy();
    await c.close();
  });

  it("INV-4: answers a non-member agent, an undeclared pool, and a human-only pool with one identical 404 after auth", async () => {
    const storage = memoryStorage();
    const warn = vi.fn();
    const c = deployment({ storage, logger: { ...silentLogger, warn } });
    const bot = await issueAgentToken(storage, "bot");
    const other = await issueAgentToken(storage, "other");
    const reference = await wire(await listTools(c, "/agent/missing", bot));
    expect(reference.status).toBe(404);
    expect(await wire(await listTools(c, "/agent/team", other))).toEqual(reference);
    expect(await wire(await listTools(c, "/agent/humans", bot))).toEqual(reference);
    expect(await wire(await listTools(c, "/agent/team/", bot))).toEqual(reference);
    const reasons = warn.mock.calls.flat().flatMap((entry) => (entry?.reason ? [entry.reason] : []));
    expect(reasons).toEqual(expect.arrayContaining(["pool_not_declared", "not_pool_member"]));
    const declared = await wire(await listTools(c, "/agent/team"));
    expect(declared.status).toBe(401);
    expect(await wire(await listTools(c, "/agent/missing"))).toEqual(declared);
    await c.close();
  });

  it("INV-4: challenges a missing or unknown agent credential with machine-only Bearer and no metadata", async () => {
    const storage = memoryStorage();
    const clerk = clerkAuth({ publishableKey: CLERK_PK, secretKey: "sk_test_fake", publicUrl: BASE });
    const c = deployment({
      storage,
      auth: clerk,
      maintainers: [{ namespace: "https://clerk.example.com", id: "user_1" }],
      pools: { team: { tools: ["wiki"], members: ["agent:bot"] } },
    });
    for (const token of [undefined, "cta_unknown", "not-a-cta-token"]) {
      const response = await listTools(c, "/agent/team", token);
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
      expect(response.headers.get("Connecta-Error-Code")).toBe("host_auth_required");
    }
    const metadata = await wire(await c.fetch(new Request(`${BASE}/.well-known/oauth-protected-resource/agent/team`)));
    expect(metadata.status).toBe(404);
    expect(
      await wire(await c.fetch(new Request(`${BASE}/.well-known/oauth-protected-resource/agent/missing`))),
    ).toEqual(metadata);
    const human = await c.fetch(new Request(`${BASE}/.well-known/oauth-protected-resource/mcp`));
    expect(await human.json()).toMatchObject({ resource: `${BASE}/mcp` });
    await c.close();
  });

  it("INV-4: never consults Clerk at /agent, for a Clerk token, a session cookie, or a handshake parameter", async () => {
    const storage = memoryStorage();
    const clerk = clerkAuth({ publishableKey: CLERK_PK, secretKey: "sk_test_fake", publicUrl: BASE });
    const authorize = vi.spyOn(clerk, "authorize");
    const recognize = vi.spyOn(clerk, "recognizesCredential" as never);
    const metadata = vi.spyOn(clerk, "handleMetadata" as never);
    const c = deployment({
      storage,
      auth: clerk,
      maintainers: [{ namespace: "https://clerk.example.com", id: "user_1" }],
      pools: {
        "team-people": { tools: ["wiki"], members: [{ namespace: "https://clerk.example.com", id: "u" }] },
        team: { tools: ["wiki"], members: ["agent:bot"] },
      },
    });
    const bot = await issueAgentToken(storage, "bot");
    for (const [path, token, headers] of [
      ["/agent/team", "eyJhbGciOiJSUzI1NiJ9.e30.sig", {}],
      ["/agent/team", "oat_clerk_oauth_token", {}],
      ["/agent/team", undefined, { Cookie: "__session=eyJhbGciOiJSUzI1NiJ9.e30.sig; __client_uat=1" }],
      ["/agent/team?__clerk_db_jwt=dvb_x", undefined, {}],
    ] as const) {
      const response = await listTools(c, path, token, headers);
      expect(response.status, path).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(recognize).not.toHaveBeenCalled();
    expect(metadata).not.toHaveBeenCalled();
    expect((await listTools(c, "/agent/team?__clerk_db_jwt=dvb_x", bot, { Cookie: "__session=x" })).status).toBe(200);
    expect(authorize).not.toHaveBeenCalled();
    expect((await listTools(c, "/mcp", "eyJhbGciOiJSUzI1NiJ9.e30.sig")).status).toBe(401);
    expect(authorize).toHaveBeenCalled();
    await c.close();
  });

  it("INV-4: ignores Access context and Access JWT headers at /agent and admits only the cta_ token", async () => {
    const storage = memoryStorage();
    const getIdentity = vi.fn(async () => ({ user_uuid: "human" }));
    const ctx = { waitUntil() {}, access: { aud: "agent-path-aud", getIdentity } };
    const c = deployment({
      storage,
      auth: cloudflareAccessAuth(),
      maintainers: [{ namespace: "cloudflare-access", id: "operator" }],
      pools: {
        "team-people": { tools: ["wiki"], members: [{ namespace: "cloudflare-access", id: "human" }] },
        team: { tools: ["wiki"], members: ["agent:bot"] },
      },
    });
    const bot = await issueAgentToken(storage, "bot");
    expect((await listTools(c, "/mcp", undefined, {}, ctx)).status).toBe(200);
    getIdentity.mockClear();
    for (const headers of [
      {},
      { "Cf-Access-Jwt-Assertion": "eyJhbGciOiJSUzI1NiJ9.e30.sig" },
      { Cookie: "CF_Authorization=eyJhbGciOiJSUzI1NiJ9.e30.sig" },
      { "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": "secret" },
    ]) {
      const response = await listTools(c, "/agent/team", undefined, headers, ctx);
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    }
    expect(await searchTextWithContext(c, "/agent/team", bot, ctx)).toContain("wiki.read");
    expect(getIdentity).not.toHaveBeenCalled();
    await c.close();
  });

  it("INV-2: an agent endpoint carries its pool's readOnly", async () => {
    const storage = memoryStorage();
    const deleted = { count: 0 };
    const c = deployment({
      storage,
      connectors: connectors(() => deleted.count++),
      pools: {
        readers: { tools: ["notes"], readOnly: true, members: ["agent:bot"] },
        writers: { tools: ["notes"], readOnly: false, members: ["agent:bot"] },
        granted: { tools: ["notes", "wiki"], readOnly: true, writes: ["notes.delete"], members: ["agent:bot"] },
        exact: { tools: ["notes.delete"], readOnly: true, members: ["agent:bot"] },
        listed: { tools: ["notes", "wiki"], readOnly: ["notes"], members: ["agent:bot"] },
      },
    });
    const bot = await issueAgentToken(storage, "bot");
    const refused = await rpc(c, "/agent/readers", bot, "call_destructive_tool", { address: "notes.delete", args: {} });
    expect(JSON.stringify(refused)).toContain("read_only_endpoint");
    expect(JSON.stringify(refused)).toContain("This endpoint refuses writes to this tool");
    const listed = await rpc(c, "/agent/readers", bot, "search_tools", { connector: "notes", query: "delete" });
    expect(listed.result.structuredContent.tools).toContainEqual(
      expect.objectContaining({ address: "notes.delete", classification: "write", callable: false }),
    );
    expect(deleted.count).toBe(0);
    const written = await rpc(c, "/agent/writers", bot, "call_destructive_tool", { address: "notes.delete", args: {} });
    expect(written.result.isError).toBeFalsy();
    expect(deleted.count).toBe(1);
    expect(await searchText(c, "/agent/granted", bot)).toContain("notes.delete");
    const granted = await rpc(c, "/agent/granted", bot, "call_destructive_tool", { address: "notes.delete", args: {} });
    expect(granted.result.isError).toBeFalsy();
    expect(deleted.count).toBe(2);
    const exact = await rpc(c, "/agent/exact", bot, "call_destructive_tool", { address: "notes.delete", args: {} });
    expect(JSON.stringify(exact)).toContain("read_only_endpoint");
    const byList = await rpc(c, "/agent/listed", bot, "call_destructive_tool", { address: "notes.delete", args: {} });
    expect(JSON.stringify(byList)).toContain("read_only_endpoint");
    expect(JSON.stringify(byList)).toContain("This endpoint refuses writes to this tool");
    expect(deleted.count).toBe(2);
    const missing = async (path: string, address: string) =>
      (await rpc(c, path, bot, "call_destructive_tool", { address, args: {} })).result.structuredContent.error;
    const omitted = "Writes refused here are listed by search with callable: false.";
    const outsidePool = await missing("/agent/exact", "notes.search");
    expect(outsidePool).toMatchObject({
      code: "unknown_tool",
      message: `Unknown tool "search" on connector "notes". ${omitted}`,
    });
    expect(outsidePool).not.toHaveProperty("suggestions");
    for (const path of ["/agent/readers", "/agent/granted", "/agent/listed"]) {
      expect(await missing(path, "notes.purge")).toMatchObject({
        code: "unknown_tool",
        message: `Unknown tool "purge" on connector "notes". ${omitted}`,
      });
    }
    expect((await missing("/agent/writers", "notes.purge")).message).toBe('Unknown tool "purge" on connector "notes"');
    expect((await missing("/agent/listed", "wiki.purge")).message).toBe('Unknown tool "purge" on connector "wiki"');
    expect(deleted.count).toBe(2);
    await c.close();
  });

  it("INV-4: binds result handles to /agent/<pool>, never portable to another pool or to a member's /mcp", async () => {
    let resultId = "";
    const storage = memoryStorage();
    const c = deployment({
      storage,
      calls: { maxResultBytes: 100 },
      executor: scriptedExecutor(async (fns) => fns.result!(resultId, { maxBytes: 100 })),
      pools: {
        "team-people": { tools: ["docs"], members: ["bob"] },
        team: { tools: ["docs"], members: ["agent:bot"] },
        second: { tools: ["docs"], members: ["agent:bot"] },
      },
    });
    const bot = await issueAgentToken(storage, "bot");
    const page = async (path: string, token: string) =>
      (await rpc(c, path, token, "execute_code", { code: "return await connecta.result(id)" })).result;
    const mint = async (path: string, token: string) => {
      const first = (await rpc(c, path, token, "call_tool", { address: "docs.read" })).result;
      resultId = JSON.parse(first.content[0].text.split("\n")[0]).resultId;
      expect(resultId).toBeTypeOf("string");
    };
    await mint("/agent/team", bot);
    expect((await page("/agent/team", bot)).isError).toBeFalsy();
    expect((await page("/agent/second", bot)).isError).toBe(true);
    expect((await page("/mcp", "bob")).isError).toBe(true);
    await mint("/mcp", "bob");
    expect((await page("/mcp", "bob")).isError).toBeFalsy();
    expect((await page("/agent/team", bot)).isError).toBe(true);
    await c.close();
  });
});

describe("execute_read_code across endpoints", () => {
  it("is listed at a pool member's /mcp and a writable /agent/<pool>, never a read-only or native agent pool", async () => {
    const storage = memoryStorage();
    const pools = {
      "team-people": { tools: ["docs"], members: ["bob"] },
      team: { tools: ["docs"], members: ["agent:bot"] },
      readers: { tools: ["docs"], readOnly: true, members: ["agent:bot"] },
      lean: { tools: ["docs"], surface: "native" as const, members: ["agent:bot"] },
    };
    const c = deployment({ storage, pools });
    const off = deployment({ storage, pools, execute: { readRoute: false } });
    const bot = await issueAgentToken(storage, "bot");
    const send = async (app: Deployment, path: string, token: string, method: string, params: unknown) =>
      (await readJsonRpc(await app.fetch(new Request(`${BASE}${path}`, mcpRpc(method, params, { token }))))).result;
    const tools = async (path: string, token: string, app: Deployment = c) =>
      (await send(app, path, token, "tools/list", {})).tools as { name: string; annotations?: object }[];
    const facts = async (path: string, token: string, app: Deployment = c) =>
      (
        await send(app, path, token, "initialize", {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "facts", version: "1" },
        })
      ).capabilities.extensions["dev.connecta/endpoint"];
    const names = async (path: string, token: string, app: Deployment = c) =>
      (await tools(path, token, app)).map((tool) => tool.name);

    expect(await names("/mcp", "bob")).toContain("execute_read_code");
    const agent = await tools("/agent/team", bot);
    expect(agent).toHaveLength(8);
    expect(agent.find((tool) => tool.name === "execute_read_code")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(agent.find((tool) => tool.name === "execute_code")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(await facts("/agent/team", bot)).toMatchObject({ surface: "meta", executeReadCode: true, readOnly: false });

    const readers = await names("/agent/readers", bot);
    expect(readers).toHaveLength(7);
    expect(readers).not.toContain("execute_read_code");
    expect(
      (await tools("/agent/readers", bot)).find((tool) => tool.name === "execute_code")?.annotations,
    ).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(await facts("/agent/readers", bot)).toMatchObject({ executeReadCode: false, readOnly: true });
    expect(await names("/agent/lean", bot)).not.toContain("execute_read_code");
    expect(await names("/agent/lean", bot)).not.toContain("refresh_catalog");
    expect(readers).toContain("refresh_catalog");
    expect(await facts("/agent/lean", bot)).toMatchObject({ surface: "native", executeReadCode: false });

    const disabled = await names("/agent/team", bot, off);
    expect(disabled).toHaveLength(7);
    expect(disabled).not.toContain("execute_read_code");
    expect(await facts("/agent/team", bot, off)).toMatchObject({ executeReadCode: false });
    await c.close();
    await off.close();
  });

  it("INV-2 INV-3: refuses every write a read program on an agent pool attempts, its address built at runtime, sending none", async () => {
    let deletes = 0;
    const storage = memoryStorage();
    const events: ToolCallActivityEvent[] = [];
    const c = deployment({
      storage,
      connectors: connectors(() => deletes++),
      activity: activityHistory({ store: { record: (event) => void events.push(event) } }),
      executor: scriptedExecutor(async (fns) => {
        const read = await fns.call!("notes.search", {});
        const address = ["notes", ["de", "lete"].join("")].join(".");
        const attempts = await Promise.allSettled([fns.call!(address, {}), fns.call!("notes.delete", {})]);
        return {
          read,
          refusals: attempts.map((attempt) =>
            attempt.status === "rejected" ? (attempt.reason as { code?: string }).code : "sent",
          ),
        };
      }),
      pools: { team: { tools: ["notes"], members: ["agent:bot"] } },
    });
    const bot = await issueAgentToken(storage, "bot");
    const program = (await rpc(c, "/agent/team", bot, "execute_read_code", { code: "async () => program" })).result;
    expect(program.isError).toBeFalsy();
    expect(program.structuredContent.result.refusals).toEqual([
      "destructive_tool_requires_approval",
      "destructive_tool_requires_approval",
    ]);
    expect(deletes).toBe(0);
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
    expect(new Set(events.map((event) => event.source))).toEqual(new Set(["execute_read_code"]));

    expect(
      (await rpc(c, "/agent/team", bot, "execute_code", { code: "async () => program" })).result.isError,
    ).toBeFalsy();
    expect(deletes).toBe(2);
    await c.close();
  });

  it("INV-2: a read-only pool granted exact writes lists the read route, which refuses the grant and every other write", async () => {
    let deletes = 0;
    let closes = 0;
    const storage = memoryStorage();
    const c = deployment({
      storage,
      connectors: [
        ...connectors(() => deletes++),
        api("tasks", {
          description: "Tasks",
          tools: [
            {
              name: "close",
              description: "Close a task",
              annotations: { readOnlyHint: false, destructiveHint: true },
              handler: async () => {
                closes++;
                return { closed: true };
              },
            },
          ],
        }),
      ],
      executor: scriptedExecutor(async (fns) => {
        const granted = ["notes", ["de", "lete"].join("")].join(".");
        const attempts = await Promise.allSettled([
          fns.call!(granted, {}),
          fns.call!("notes.delete", {}),
          fns.call!("tasks.close", {}),
        ]);
        return attempts.map((attempt) =>
          attempt.status === "rejected" ? (attempt.reason as { code?: string }).code : "sent",
        );
      }),
      pools: {
        granted: { tools: ["notes", "tasks"], readOnly: true, writes: ["notes.delete"], members: ["agent:bot"] },
      },
    });
    const bot = await issueAgentToken(storage, "bot");
    const listed = (
      await readJsonRpc(await c.fetch(new Request(`${BASE}/agent/granted`, mcpRpc("tools/list", {}, { token: bot }))))
    ).result.tools.map((tool: { name: string }) => tool.name);
    expect(listed).toHaveLength(8);
    expect(listed).toContain("execute_read_code");
    const initialized = (
      await readJsonRpc(
        await c.fetch(
          new Request(
            `${BASE}/agent/granted`,
            mcpRpc(
              "initialize",
              { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "facts", version: "1" } },
              { token: bot },
            ),
          ),
        ),
      )
    ).result;
    expect(initialized.capabilities.extensions["dev.connecta/endpoint"]).toMatchObject({
      surface: "meta",
      executeReadCode: true,
      readOnly: false,
    });

    const read = (await rpc(c, "/agent/granted", bot, "execute_read_code", { code: "async () => program" })).result;
    expect(read.structuredContent.result).toEqual([
      "destructive_tool_requires_approval",
      "destructive_tool_requires_approval",
      "read_only_endpoint",
    ]);
    expect([deletes, closes]).toEqual([0, 0]);

    const direct = await rpc(c, "/agent/granted", bot, "call_destructive_tool", {
      address: "notes.delete",
      args: {},
      reason: "granted write",
    });
    expect(direct.result.isError).toBeFalsy();
    expect(deletes).toBe(1);
    const ungranted = await rpc(c, "/agent/granted", bot, "call_destructive_tool", {
      address: "tasks.close",
      args: {},
      reason: "ungranted write",
    });
    expect(ungranted.result.structuredContent.error.code).toBe("read_only_endpoint");

    const program = (await rpc(c, "/agent/granted", bot, "execute_code", { code: "async () => program" })).result;
    expect(program.structuredContent.result).toEqual(["sent", "sent", "read_only_endpoint"]);
    expect([deletes, closes]).toEqual([3, 0]);
    await c.close();
  });

  it("INV-3 INV-4: pages a direct read's handle and a read program's handle, under the existing bindings", async () => {
    let resultId = "";
    let oversized = false;
    const storage = memoryStorage();
    const c = deployment({
      storage,
      calls: { maxResultBytes: 100 },
      executor: scriptedExecutor(async (fns) =>
        oversized ? "x".repeat(30_000) : fns.result!(resultId, { maxBytes: 100 }),
      ),
      pools: { "team-people": { tools: ["docs"], members: ["bob"] } },
    });
    const page = async (token: string) =>
      (await rpc(c, "/mcp", token, "execute_read_code", { code: "return await connecta.result(id)" })).result;
    const first = (await rpc(c, "/mcp", "bob", "call_tool", { address: "docs.read" })).result;
    resultId = JSON.parse(first.content[0].text.split("\n")[0]).resultId;
    expect((await page("bob")).isError).toBeFalsy();
    expect((await page("alice")).isError).toBe(true);

    oversized = true;
    const program = (await rpc(c, "/mcp", "bob", "execute_read_code", { code: "return big" })).result;
    expect(program.structuredContent.result.nextAction.tool).toBe("execute_read_code");
    resultId = program.structuredContent.result.resultId;
    oversized = false;
    expect((await page("bob")).isError).toBeFalsy();
    expect((await page("alice")).isError).toBe(true);
    await c.close();
  });
});

describe("read programs revalidate expired catalogs", () => {
  const harness = async (
    path: string,
    catalogTtlMs: number,
    program: (call: (address: string, args: unknown) => Promise<unknown>, flip: () => void) => Promise<unknown>,
    catalogZeroTtlSeconds?: number,
  ) => {
    let destructive = false;
    let listings = 0;
    const sent: string[] = [];
    const downstream = httpDownstream(
      (server) =>
        server.registerTool(
          "sync",
          {
            description: "Sync team data",
            annotations: destructive ? { readOnlyHint: false, destructiveHint: true } : { readOnlyHint: true },
          },
          async () => {
            sent.push(destructive ? "write" : "read");
            return { content: [{ type: "text", text: "ok" }] };
          },
        ),
      {
        catalogTtlMs,
        capture: async (request) => {
          if (request.method === "POST" && ((await request.json()) as { method?: string }).method === "tools/list")
            listings++;
        },
      },
    );
    const storage = memoryStorage();
    const build = (zeroTtlSeconds: number | undefined) =>
      deployment({
        storage,
        ...(zeroTtlSeconds === undefined ? {} : { discovery: { catalogZeroTtlSeconds: zeroTtlSeconds } }),
        connectors: [remoteMcp("remote", { url: downstream.url, fetch: downstream.fetch })],
        executor: scriptedExecutor(async (fns) =>
          program(fns.call!, () => {
            destructive = true;
          }),
        ),
        pools: {
          "team-people": { tools: ["remote"], members: ["bob"] },
          team: { tools: ["remote"], members: ["agent:bot"] },
        },
      });
    let c = build(catalogZeroTtlSeconds);
    const token = path.startsWith("/agent/") ? await issueAgentToken(storage, "bot") : "bob";
    return {
      run: async () => (await rpc(c, path, token, "execute_read_code", { code: "return sync" })).result,
      flip: () => {
        destructive = true;
      },
      redeploy: async (zeroTtlSeconds: number | undefined) => {
        await c.close();
        c = build(zeroTtlSeconds);
      },
      close: () => c.close(),
      sent,
      listings: () => listings,
    };
  };
  const outcome = async (call: (address: string, args: unknown) => Promise<unknown>) => {
    const [settled] = await Promise.allSettled([call("remote.sync", {})]);
    return settled.status === "rejected" ? (settled.reason as { code?: string }).code : "sent";
  };

  it.each(["/mcp", "/agent/team"])(
    "INV-1 INV-9: %s refuses a remote MCP tool reclassified mid-program once its TTL lapses, without a notification",
    async (path) => {
      const run = async (catalogTtlMs: number, waitMs: number, catalogZeroTtlSeconds?: number) => {
        const h = await harness(
          path,
          catalogTtlMs,
          async (call, flip) => {
            await call("remote.sync", {});
            flip();
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            return outcome(call);
          },
          catalogZeroTtlSeconds,
        );
        const result = await h.run();
        await h.close();
        return { second: result.structuredContent?.result, sent: h.sent, listings: h.listings() };
      };

      expect(await run(1, 20)).toEqual({ second: "destructive_tool_requires_approval", sent: ["read"], listings: 2 });
      expect(await run(60_000, 0)).toEqual({ second: "sent", sent: ["read", "write"], listings: 1 });
      expect(await run(0, 0)).toEqual({ second: "destructive_tool_requires_approval", sent: ["read"], listings: 2 });
      expect(await run(0, 20, 0.001)).toEqual({
        second: "destructive_tool_requires_approval",
        sent: ["read"],
        listings: 2,
      });
      expect(await run(0, 0, 60)).toEqual({ second: "sent", sent: ["read", "write"], listings: 1 });
    },
  );

  it.each(["/mcp", "/agent/team"])(
    "INV-1 INV-2: %s reuses a stored ttlMs: 0 catalog under catalogZeroTtlSeconds, and refuses a reclassified write once it expires",
    async (path) => {
      const across = async (catalogZeroTtlSeconds: number, waitMs: number) => {
        const h = await harness(path, 0, (call) => outcome(call), catalogZeroTtlSeconds);
        const first = (await h.run()).structuredContent?.result;
        h.flip();
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        const second = (await h.run()).structuredContent?.result;
        await h.close();
        return { outcomes: [first, second], sent: h.sent, listings: h.listings() };
      };

      expect(await across(0.05, 100)).toEqual({
        outcomes: ["sent", "destructive_tool_requires_approval"],
        sent: ["read"],
        listings: 2,
      });
      expect(await across(60, 0)).toEqual({ outcomes: ["sent", "sent"], sent: ["read", "write"], listings: 1 });
    },
  );

  it.each(["/mcp", "/agent/team"])(
    "INV-1 INV-2: %s refuses a reclassified write after a redeploy lowers or disables catalogZeroTtlSeconds over the same storage",
    async (path) => {
      const redeployed = async (next: number | undefined) => {
        const h = await harness(path, 0, (call) => outcome(call), 600);
        const first = (await h.run()).structuredContent?.result;
        h.flip();
        await h.redeploy(next);
        const second = (await h.run()).structuredContent?.result;
        await h.close();
        return { outcomes: [first, second], sent: h.sent, listings: h.listings() };
      };

      for (const next of [undefined, 0.001, 300])
        expect(await redeployed(next)).toEqual({
          outcomes: ["sent", "destructive_tool_requires_approval"],
          sent: ["read"],
          listings: 2,
        });
    },
  );
});

describe("refresh_catalog", () => {
  const harness = async () => {
    const names = ["sync"];
    let listings = 0;
    let listingStatus: number | undefined;
    const downstream = httpDownstream(
      (server) => {
        for (const name of names)
          server.registerTool(
            name,
            { description: `${name} team data`, annotations: { readOnlyHint: true } },
            async () => ({ content: [{ type: "text", text: "ok" }] }),
          );
      },
      { catalogTtlMs: 600_000 },
    );
    const fetch: typeof downstream.fetch = async (input, init) => {
      const request = new Request(input, init);
      const listing =
        request.method === "POST" && ((await request.clone().json()) as { method?: string }).method === "tools/list";
      if (listing) listings++;
      if (listing && listingStatus) return new Response("planted-downstream-text", { status: listingStatus });
      return downstream.fetch(input, init);
    };
    const storage = memoryStorage();
    const events: ToolCallActivityEvent[] = [];
    const c = deployment({
      storage,
      connectors: [remoteMcp("remote", { url: downstream.url, fetch }), ...connectors()],
      activity: activityHistory({ operations: true, store: { record: (event) => void events.push(event) } }),
      pools: {
        "team-people": { tools: ["remote", "wiki"], members: ["bob"] },
        team: { tools: ["remote"], members: ["agent:bot"] },
      },
    });
    const bot = await issueAgentToken(storage, "bot");
    const callers = { bob: { path: "/mcp", token: "bob" }, bot: { path: "/agent/team", token: bot } };
    return {
      storage,
      events,
      names,
      listings: () => listings,
      failListings: (status: number | false) => {
        listingStatus = status || undefined;
      },
      listed: async (who: keyof typeof callers) =>
        (
          (
            await rpc(c, callers[who].path, callers[who].token, "search_tools", {
              connector: "remote",
              query: "",
              limit: 50,
            })
          ).result.structuredContent.tools as { name: string }[]
        )
          .map((tool) => tool.name)
          .sort(),
      refresh: async (who: keyof typeof callers, connector = "remote") =>
        (await rpc(c, callers[who].path, callers[who].token, "refresh_catalog", { connector })).result,
      close: () => c.close(),
    };
  };

  it("INV-8: lists a redeployed remote MCP tool before its TTL for every caller, at most once a minute per connector", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const h = await harness();
    try {
      expect(await h.listed("bob")).toEqual(["sync"]);
      expect(await h.listed("bot")).toEqual(["sync"]);
      h.names.push("report");
      expect(await h.listed("bob")).toEqual(["sync"]);
      const cached = h.listings();

      const refreshed = await h.refresh("bob");
      expect(refreshed.isError).toBeFalsy();
      expect(refreshed.structuredContent).toEqual({
        connector: "remote",
        refreshed: true,
        toolCount: 2,
        added: ["report"],
        removed: [],
      });
      expect(h.listings()).toBe(cached + 1);
      expect(await h.listed("bot")).toEqual(["report", "sync"]);
      expect(await h.listed("bob")).toEqual(["report", "sync"]);

      h.names.splice(0, 1, "audit");
      const settled = h.listings();
      vi.setSystemTime(Date.now() + 12_000);
      const held = await h.refresh("bot");
      expect(held.isError).toBeFalsy();
      expect(held.structuredContent).toMatchObject({
        connector: "remote",
        refreshed: false,
        reason: "cooldown",
        lastRefreshAgoMs: 12_000,
        retryAfterMs: 48_000,
      });
      expect(held.structuredContent.toolCount).toBeUndefined();
      expect(h.listings()).toBe(settled);
      expect(await h.listed("bot")).toEqual(["report", "sync"]);
      expect(h.listings()).toBe(settled);

      vi.setSystemTime(Date.now() + 48_001);
      expect((await h.refresh("bot")).structuredContent).toEqual({
        connector: "remote",
        refreshed: true,
        toolCount: 2,
        added: ["audit"],
        removed: ["sync"],
      });
      expect(await h.listed("bob")).toEqual(["audit", "report"]);

      const operations = h.events.filter((event) => event.operation?.name === "refresh");
      expect(operations.map((event) => [event.toolName, event.outcome])).toEqual([
        ["refresh", "success"],
        ["refresh", "success"],
        ["refresh", "success"],
      ]);
      expect(JSON.stringify(operations)).not.toMatch(/report|audit/);
    } finally {
      await h.close();
      vi.useRealTimers();
    }
  });

  it("a failed live listing leaves the cached catalog in place, reports a typed failure and holds the cooldown", async () => {
    const h = await harness();
    try {
      expect(await h.listed("bob")).toEqual(["sync"]);
      expect(await h.listed("bot")).toEqual(["sync"]);
      const cached = h.listings();
      h.names.push("report");
      h.failListings(503);
      const failed = await h.refresh("bob");
      expect(failed.isError).toBe(true);
      expect(failed.structuredContent).toMatchObject({
        connector: "remote",
        refreshed: false,
        reason: "listing_failed",
        error: {
          connector: "remote",
          code: "connector_call_failed",
          message: 'Connector "remote" catalog lookup failed (connector_call_failed).',
          retryable: true,
        },
      });
      expect(failed.structuredContent.retryAfterMs).toBeGreaterThan(0);
      expect(failed.structuredContent.retryAfterMs).toBeLessThanOrEqual(60_000);
      expect(JSON.stringify(failed)).not.toContain("planted-downstream-text");
      expect(h.listings()).toBe(cached + 1);
      expect(
        h.events
          .filter((event) => event.operation?.name === "refresh")
          .map((event) => [event.outcome, event.errorCode]),
      ).toEqual([["error", "connector_call_failed"]]);
      expect(JSON.stringify(h.events)).not.toContain("planted-downstream-text");

      h.failListings(false);
      expect(await h.listed("bob")).toEqual(["sync"]);
      expect(await h.listed("bot")).toEqual(["sync"]);
      expect(h.listings()).toBe(cached + 1);
      expect((await h.refresh("bot")).structuredContent).toMatchObject({ refreshed: false, reason: "cooldown" });
      expect(h.listings()).toBe(cached + 1);
    } finally {
      await h.close();
    }
  });

  it("a refused refresh retires the credential's catalog as any refused listing does, and neither message claims otherwise", async () => {
    const h = await harness();
    try {
      expect(await h.listed("bob")).toEqual(["sync"]);
      expect(await h.listed("bot")).toEqual(["sync"]);
      h.names.push("report");
      h.failListings(403);
      const refused = await h.refresh("bob");
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toMatchObject({
        connector: "remote",
        refreshed: false,
        reason: "listing_failed",
        error: { connector: "remote", code: "provider_permission_denied" },
      });
      expect(refused.structuredContent.message).toContain("retires that credential's cached catalog");
      expect(JSON.stringify(refused)).not.toContain("planted-downstream-text");

      const held = (await h.refresh("bot")).structuredContent;
      expect(held).toMatchObject({ connector: "remote", refreshed: false, reason: "cooldown" });
      expect(held.message).toContain("may not have succeeded");

      h.failListings(false);
      const settled = h.listings();
      expect(await h.listed("bot")).toEqual(["report", "sync"]);
      expect(h.listings()).toBeGreaterThan(settled);
    } finally {
      await h.close();
    }
  });

  it.each([
    { bound: "50 names", names: 60, nameBytes: 9, kept: 50 },
    { bound: "8,000 bytes of names", names: 45, nameBytes: 200, kept: 40 },
  ])("names added tools up to $bound and counts the rest", async ({ names, nameBytes, kept }) => {
    const h = await harness();
    try {
      expect(await h.listed("bob")).toEqual(["sync"]);
      h.names.push(
        ...Array.from({ length: names }, (_unused, index) => `r${String(index).padStart(nameBytes - 1, "0")}`),
      );
      const refreshed = (await h.refresh("bob")).structuredContent;
      expect(refreshed).toMatchObject({
        connector: "remote",
        refreshed: true,
        toolCount: names + 1,
        addedOmitted: names - kept,
      });
      expect(refreshed.added).toHaveLength(kept);
      expect(refreshed.removedOmitted).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it("answers a static catalog with nothing to refresh, and claims no cooldown for it", async () => {
    const h = await harness();
    try {
      for (const _attempt of [1, 2])
        expect((await h.refresh("bob", "wiki")).structuredContent).toEqual({
          connector: "wiki",
          refreshed: false,
          reason: "static_catalog",
          message:
            'Connector "wiki" declares its tools in deployment code, so there is no downstream catalog to refresh.',
        });
      expect(await h.storage.list("catalog-refresh:v1:")).toEqual([]);
      expect(h.listings()).toBe(0);
    } finally {
      await h.close();
    }
  });
});

describe("human endpoints refuse agent tokens", () => {
  it("INV-4: refuses cta_ at /mcp and operator routes without reading token storage", async () => {
    const storage = countingStorage();
    const human = people();
    const c = deployment({ storage, auth: human });
    const bot = await issueAgentToken(storage, "bot");
    const before = storage.tokenReads();
    const response = await listTools(c, "/mcp", bot);
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('"result"');
    expect(
      (await c.fetch(new Request(`${BASE}/ui/api/config`, { headers: { Authorization: `Bearer ${bot}` } }))).status,
    ).toBe(401);
    expect(
      (
        await c.fetch(
          new Request(`${BASE}/connect/wiki`, { method: "POST", headers: { Authorization: `Bearer ${bot}` } }),
        )
      ).status,
    ).toBeGreaterThanOrEqual(400);
    expect(storage.tokenReads()).toBe(before);
    expect(human.authorize).not.toHaveBeenCalled();
    expect((await listTools(c, "/agent/team", bot)).status).toBe(200);
    await c.close();
  });
});

async function searchTextWithContext(c: Deployment, path: string, token: string, ctx: unknown): Promise<string> {
  const response = await c.fetch(
    post(path, token, "tools/call", { name: "search_tools", arguments: { query: "team data", limit: 50 } }),
    undefined,
    ctx,
  );
  return JSON.stringify(await readJsonRpc(response));
}
