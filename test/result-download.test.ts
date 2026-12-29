import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accessTokens, AccessTokenManager } from "../src/access-tokens.js";
import { activityHistory, type ToolCallActivityEvent } from "../src/activity.js";
import { sha256Hex } from "../src/bytes.js";
import { ConfigError } from "../src/config-schema.js";
import { api } from "../src/connectors/api.js";
import { d1Storage } from "../src/d1.js";
import { sentSecretsFor } from "../src/sent-secrets.js";
import { memoryStorage } from "../src/storage/memory.js";
import { resultKeys, resultLinkKeys } from "../src/storage/keys.js";
import type { Connector, InboundAuth, KVStorage } from "../src/types.js";
import { mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { scriptedExecutor } from "./fixtures/misc.js";
import { createTestConnecta, silentLogger } from "./helpers.js";
import { issueAgentToken } from "./helpers/agent-tokens.js";

const BASE = "https://connecta.test";
const NAMESPACE = "https://identity.test";
const SECRET = "vendor-secret-value-0123456789";
const PDF = Uint8Array.from({ length: 2_500_000 }, (_, at) => (at * 31 + (at >> 8)) % 256);
const base64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 8_190) binary += String.fromCharCode(...bytes.subarray(at, at + 8_190));
  return btoa(binary);
};
const PDF_BASE64 = base64(PDF);
const LONG_TEXT = "é漢🎉 line\n".repeat(200_000);

let newStorage: () => KVStorage = memoryStorage;
beforeAll(async () => {
  try {
    const module = "cloudflare:test";
    const { env } = (await import(/* @vite-ignore */ module)) as { env: { STORAGE_DB: D1Database } };
    newStorage = () => d1Storage(env.STORAGE_DB);
  } catch {}
});

afterEach(() => void vi.useRealTimers());

const people: InboundAuth = {
  kind: "test-users",
  interactiveOperator: true,
  activityActorNamespace: NAMESPACE,
  authorize(request) {
    const user = /^Bearer (alice|bob|carol)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
    return user
      ? { ok: true, userId: user, subjectId: user }
      : { ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) };
  },
};

const READ = { annotations: { readOnlyHint: true } };
const values: Record<string, unknown> = {
  text: LONG_TEXT,
  file: { name: "report.pdf", "a/b~c": { data: PDF_BASE64 }, list: ["zero", "one"] },
  small: { list: ["zero", "one"], count: 7, pad: "x".repeat(1_200) },
  wrapped: { data: `${"QUJD".repeat(19)}\n${"QUJD".repeat(400)}` },
  echoed: { data: btoa(`prefix ${SECRET} suffix ${"x".repeat(900)}`), note: `${SECRET} ${"y".repeat(1_500)}` },
};

const docs = (tools: readonly string[] = [...Object.keys(values), "save"]): Connector =>
  api("docs", {
    tools: tools.map((name) => ({
      name,
      description: `Read ${name}`,
      ...(name === "save" ? { annotations: { readOnlyHint: false, destructiveHint: true } } : READ),
      ...(name === "echoed"
        ? { inputSchema: { type: "object", properties: { secret: { type: "string", writeOnly: true } } } }
        : {}),
      handler: () => (name === "save" ? "saved ".repeat(500) : values[name]),
    })),
  });

type Options = Partial<Parameters<typeof createTestConnecta>[0]>;
const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const app of open.splice(0)) await app.close();
});

function deploy(storage: KVStorage, options: Options = {}) {
  const app = createTestConnecta({
    connectors: [docs()],
    auth: people,
    maintainers: ["alice"],
    agents: ["bot", "other"],
    pools: {
      people: { tools: ["docs"], members: ["bob", "carol"] },
      team: { tools: ["docs"], members: ["agent:bot", "agent:other"] },
      second: { tools: ["docs"], members: ["agent:bot"] },
      lean: { tools: ["docs"], surface: "native", members: ["agent:bot"] },
    },
    publicUrl: BASE,
    logger: silentLogger,
    calls: { maxResultBytes: 1_000 },
    results: { downloads: true, maxStashBytes: 256 * 1024 * 1024 },
    ...options,
    storage,
    accessTokens: accessTokens(storage),
  });
  open.push(app);
  return app;
}
type App = ReturnType<typeof deploy>;

const rpc = async (app: App, path: string, token: string, method: string, params: unknown) =>
  ((await readJsonRpc(await app.fetch(mcpRpc(method, params, { path, token, id: 1 })))) as any).result;
const call = (app: App, path: string, token: string, name: string, args: unknown) =>
  rpc(app, path, token, "tools/call", { name, arguments: args });
const stash = async (app: App, tool = "text", path = "/mcp", token = "bob") => {
  const result = await call(app, path, token, tool === "save" ? "call_destructive_tool" : "call_tool", {
    address: `docs.${tool}`,
    ...(tool === "echoed" ? { args: { secret: SECRET } } : {}),
  });
  const notice = result.structuredContent?.result ?? JSON.parse(result.content[0].text.split("\n")[0]);
  const resultId = notice.resultId ?? notice.result?.resultId;
  expect(resultId, JSON.stringify(result).slice(0, 400)).toBeTypeOf("string");
  return resultId as string;
};
const link = async (app: App, args: object, path = "/mcp", token = "bob") =>
  call(app, path, token, "download_result", args);
const linkUrl = async (app: App, args: object, path = "/mcp", token = "bob") => {
  const result = await link(app, args, path, token);
  expect(result.isError, JSON.stringify(result)).toBeFalsy();
  return result.structuredContent as { url: string; expiresAt: string; bytes: number };
};
const get = (app: App, url: string, init?: RequestInit) => app.fetch(new Request(url, init));
const bytesOf = async (response: Response) => new Uint8Array(await response.arrayBuffer());
const same = async (a: Uint8Array, b: Uint8Array) => {
  expect(a.length).toBe(b.length);
  expect(a.every((byte, at) => byte === b[at])).toBe(true);
};
const wire = async (response: Response) => ({
  status: response.status,
  headers: [...response.headers].sort(),
  body: await response.text(),
});
const claimSize = async (storage: KVStorage, resultId: string, total: number) => {
  const [key] = (await storage.list("")).filter((name) => name.endsWith(resultKeys.chunk(resultId, 0)));
  const stored = (await storage.get(key!))!;
  const claimed = stored.replace(/^((?:[^:]*:){2})\d+/, (_, before: string) => `${before}${total}`);
  expect(claimed).not.toBe(stored);
  await storage.set(key!, claimed);
  return () => storage.set(key!, stored);
};
const settledRequests = (app: App) =>
  vi.waitFor(async () =>
    expect(await (await get(app, `${BASE}/health`)).json()).toMatchObject({ admission: { requests: { active: 0 } } }),
  );
const codeOf = (result: any) => (result.structuredContent ?? JSON.parse(result.content[0].text)).error?.code;

describe("result downloads", () => {
  it("INV-4: saves a multi-megabyte result byte for byte without a credential, once, behind headers no browser renders", async () => {
    const app = deploy(newStorage());
    const resultId = await stash(app);
    const issued = await linkUrl(app, { resultId });
    const expected = new TextEncoder().encode(JSON.stringify(LONG_TEXT));
    expect(issued.bytes).toBe(expected.length);
    expect(issued.url).toMatch(/^https:\/\/connecta\.test\/download\/[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(issued.expiresAt) - Date.now()).toBeLessThanOrEqual(300_000);
    const response = await get(app, issued.url, { headers: { Origin: "https://elsewhere.example" } });
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "application/octet-stream",
      "content-disposition": 'attachment; filename="result.txt"',
      "content-length": String(expected.length),
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
    });
    expect([...response.headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual([]);
    expect(response.headers.get("set-cookie")).toBeNull();
    await same(await bytesOf(response), expected);
    expect((await get(app, issued.url)).status).toBe(404);
  });

  it("selects one string field and decodes one base64 value", { timeout: 60_000 }, async () => {
    const app = deploy(newStorage());
    const resultId = await stash(app, "file");
    const file = await linkUrl(app, { resultId, field: "/a~1b~0c/data", base64: true });
    expect(file.bytes).toBe(PDF.length);
    const response = await get(app, file.url);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="result.bin"');
    await same(await bytesOf(response), PDF);
    const item = await linkUrl(app, { resultId, field: "/list/1" });
    expect(await (await get(app, item.url)).text()).toBe("one");
    const text = await linkUrl(app, { resultId: await stash(app), field: "" });
    expect((await (await get(app, text.url)).text()) === LONG_TEXT).toBe(true);
  });

  it("refuses a field or base64 it cannot serve exactly, and says what to do", async () => {
    const app = deploy(newStorage());
    const file = await stash(app, "small");
    for (const [field, said] of [
      ["list/1", "JSON Pointer"],
      ["/list/~2", "JSON Pointer"],
      ["/list/01", "names nothing"],
      ["/list/-", "names nothing"],
      ["/list/length", "names nothing"],
      ["/__proto__/x", "names nothing"],
      ["/constructor", "names nothing"],
      ["/count", "string value"],
      ["/list", "string value"],
      ["", "string value"],
    ] as const) {
      const refused = await link(app, { resultId: file, field });
      expect(codeOf(refused), field).toBe("invalid_args");
      expect(JSON.stringify(refused), field).toContain(said);
    }
    const wrapped = await stash(app, "wrapped");
    const refused = await link(app, { resultId: wrapped, field: "/data", base64: true });
    expect(JSON.stringify(refused)).toContain("one unbroken base64 value");
    expect((await link(app, { resultId: wrapped, field: "/data" })).isError).toBeFalsy();
    const plain = deploy(newStorage(), {
      connectors: [
        {
          id: "docs",
          kind: "mcp",
          listTools: async () => [{ name: "text", description: "Read", ...READ }],
          callTool: async () => ({ content: [{ type: "text", text: "not json ".repeat(200) }] }),
        },
      ],
    });
    const text = await stash(plain);
    expect(JSON.stringify(await link(plain, { resultId: text, field: "/a" }))).toContain("not JSON");
    expect((await linkUrl(plain, { resultId: text })).bytes).toBe(1_800);
  });

  it("INV-2: serves only what redaction left in storage, whole, selected or decoded", async () => {
    const app = deploy(newStorage());
    const resultId = await stash(app, "echoed");
    const leaks = (text: string) => text.includes(SECRET) || text.includes(btoa(SECRET).slice(0, 24));
    for (const args of [{}, { field: "/data" }, { field: "/note" }]) {
      const { url } = await linkUrl(app, { resultId, ...args });
      const body = await (await get(app, url)).text();
      expect(body.length).toBeGreaterThan(0);
      expect(leaks(body), JSON.stringify(args)).toBe(false);
    }
    const decoded = await link(app, { resultId, field: "/data", base64: true });
    if (decoded.isError) expect(codeOf(decoded)).toBe("invalid_args");
    else expect(leaks(await (await get(app, decoded.structuredContent.url)).text())).toBe(false);
  });

  it("INV-2: refuses a stored value that became a credential, as paging hides it", async () => {
    const storage = newStorage();
    const boundary = 48 * 1024;
    const split = `${"x".repeat(boundary - 10)}${SECRET}${"y".repeat(20_000)}`;
    const texts: Record<string, string> = {
      split,
      encoded: JSON.stringify({ data: btoa(`prefix ${SECRET} suffix`), pad: "z".repeat(2_000) }),
      escaped: JSON.stringify({ data: SECRET, pad: "z".repeat(2_000) }).replace("vendor", "\\u0076endor"),
      clean: "nothing to hide ".repeat(4_000),
    };
    let resultId = "";
    let paged = 0;
    const holding = (credential?: string) =>
      deploy(storage, {
        discovery: { catalogTtlSeconds: 0 },
        executor: scriptedExecutor(async (fns) => {
          const page = await fns.result!(resultId, { offset: paged, maxBytes: 1_000 });
          return page;
        }),
        connectors: [
          {
            id: "docs",
            kind: "mcp",
            listTools: async (ctx) => {
              if (credential) sentSecretsFor(ctx).secret(credential);
              return Object.keys(texts).map((name) => ({ name, description: `Read ${name}`, ...READ }));
            },
            callTool: async (name) => ({ content: [{ type: "text", text: texts[name]! }] }),
          },
        ],
      });
    const before = holding();
    const after = holding(SECRET);
    const missing = await wire(await get(after, `${BASE}/download/${"A".repeat(43)}`));
    for (const tool of ["split", "encoded", "escaped"]) {
      resultId = await stash(before, tool);
      paged = tool === "split" ? boundary - 100 : 0;
      const page = async (app: App) =>
        JSON.stringify(await call(app, "/mcp", "bob", "execute_code", { code: "return await connecta.result(id)" }));
      expect(await page(after), tool).toContain("redacted");
      expect(await page(before), tool).not.toContain("redacted");
      const selections = tool === "split" ? [{}] : [{}, { field: "/data" }];
      for (const selection of selections) {
        const { url } = await linkUrl(before, { resultId, ...selection });
        expect(await wire(await get(after, url)), tool).toEqual(missing);
        expect(codeOf(await link(after, { resultId, ...selection })), tool).toBe("unsupported_capability");
        const served = await get(before, url);
        expect(served.status, tool).toBe(200);
        await bytesOf(served);
      }
    }
    const { url, bytes } = await linkUrl(after, { resultId: await stash(after, "clean") });
    const clean = await get(after, url);
    expect(clean.headers.get("content-length")).toBe(String(bytes));
    expect((await clean.text()) === texts.clean).toBe(true);
    const huge = await stash(before, "clean");
    await claimSize(storage, huge, 16 * 1024 * 1024 + 1);
    expect((await link(before, { resultId: huge })).isError).toBeFalsy();
    expect(codeOf(await link(after, { resultId: huge }))).toBe("unsupported_capability");
  });

  it("INV-4: answers unknown, malformed, used, expired and revoked links with the same 404", async () => {
    const storage = newStorage();
    const app = deploy(storage);
    const resultId = await stash(app);
    const reference = await wire(await get(app, `${BASE}/download/${"A".repeat(43)}`));
    expect(reference.status).toBe(404);
    const used = await linkUrl(app, { resultId });
    await bytesOf(await get(app, used.url));
    const good = await linkUrl(app, { resultId });
    const token = good.url.split("/").at(-1)!;
    for (const path of [
      `/download/${token}/`,
      `/download/${token}=`,
      `/download/${token.slice(0, 42)}`,
      `/download/${token.slice(0, 42)}%41`,
      `/download/${token.slice(0, 42)}.`,
      `/download//${token}`,
      `/DOWNLOAD/${token}`,
      `/download/%2e%2e%2f${token}`,
      `/download/${token.toLowerCase()}`,
      `/download/${await sha256Hex(token)}`,
      "/download/",
      "/download",
      `/download/${used.url.split("/").at(-1)}`,
    ])
      expect(await wire(await get(app, `${BASE}${path}`)), path).toEqual(reference);
    const without = deploy(storage, { pools: { people: { tools: ["docs"], members: ["carol"] } } });
    expect(await wire(await get(without, good.url))).toEqual(reference);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 301_000 });
    expect(await wire(await get(app, good.url))).toEqual(reference);
  });

  it("reads no storage for a malformed token", async () => {
    const storage = memoryStorage();
    const app = deploy(storage);
    const reads = vi.spyOn(storage, "get");
    expect((await get(app, `${BASE}/download/${"A".repeat(42)}`)).status).toBe(404);
    expect(reads).not.toHaveBeenCalled();
  });

  it("keeps a link whole through HEAD, other methods and prefetches", async () => {
    const app = deploy(newStorage());
    const { url } = await linkUrl(app, { resultId: await stash(app) });
    for (const method of ["HEAD", "POST", "OPTIONS", "DELETE"]) {
      const response = await get(app, url, { method, headers: { Origin: BASE } });
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    }
    for (const headers of [
      { "Sec-Purpose": "prefetch;prerender" },
      { Purpose: "prefetch" },
      { "X-Purpose": "preview" },
    ])
      for (let time = 0; time < 3; time++) expect((await get(app, url, { headers })).status).toBe(404);
    expect((await get(app, url)).status).toBe(200);
  });

  it("lets a dropped transfer start again, and lets only one of two transfers complete", async () => {
    const app = deploy(newStorage());
    const resultId = await stash(app);
    const expected = new TextEncoder().encode(JSON.stringify(LONG_TEXT));
    const { url } = await linkUrl(app, { resultId });
    const dropped = (await get(app, url)).body!.getReader();
    expect((await dropped.read()).value!.length).toBeGreaterThan(0);
    await dropped.cancel();
    const slow = (await get(app, url)).body!.getReader();
    await slow.read();
    await same(await bytesOf(await get(app, url)), expected);
    let received = 0;
    await expect(
      (async () => {
        for (;;) {
          const { done, value } = await slow.read();
          if (done) return;
          received += value.length;
        }
      })(),
    ).rejects.toThrow();
    expect(received).toBeLessThan(expected.length);
    expect((await get(app, url)).status).toBe(404);
    const limited = await linkUrl(app, { resultId });
    for (let start = 0; start < 5; start++)
      await vi.waitFor(async () => {
        const response = await get(app, limited.url);
        await response.body!.cancel();
        expect(response.status).toBe(200);
      });
    expect((await get(app, limited.url)).status).toBe(404);
  });

  it("INV-4: issues a link only to the caller, endpoint and pool the result belongs to", async () => {
    const storage = newStorage();
    const app = deploy(storage);
    const bot = await issueAgentToken(storage, "bot");
    const other = await issueAgentToken(storage, "other");
    const bobs = await stash(app);
    const bots = await stash(app, "text", "/agent/team", bot);
    const unknown = codeOf(await link(app, { resultId: "no-such-result" }));
    for (const [resultId, path, token] of [
      [bobs, "/mcp", "carol"],
      [bobs, "/mcp", "alice"],
      [bobs, "/agent/team", bot],
      [bots, "/agent/second", bot],
      [bots, "/agent/team", other],
      [bots, "/mcp", "bob"],
    ] as const)
      expect(codeOf(await link(app, { resultId }, path, token)), `${path} ${token}`).toBe(unknown);
    expect((await link(app, { resultId: bobs })).isError).toBeFalsy();
    expect((await link(app, { resultId: bots }, "/agent/team", bot)).isError).toBeFalsy();
  });

  it("INV-4: a link stops working when its caller's access does", async () => {
    const storage = newStorage();
    const app = deploy(storage);
    const pools = {
      people: { tools: ["docs"], members: ["bob"] },
      team: { tools: ["docs"], members: ["agent:bot" as const] },
    };
    const bobs = await stash(app);
    const issue = async () => (await linkUrl(app, { resultId: bobs })).url;
    const changes: Record<string, Options> = {
      "leaves the pool": { pools: { ...pools, people: { tools: ["docs"], members: ["carol"] } } },
      "moves to another pool": { pools: { team: pools.team, renamed: pools.people } },
      "becomes a maintainer": { maintainers: ["alice", "bob"], pools: { team: pools.team } },
      "loses the tool": { pools: { ...pools, people: { tools: ["docs.file"], members: ["bob"] } } },
      "loses the connector": {
        connectors: [
          docs(),
          api("wiki", { tools: [{ name: "read", description: "Read", ...READ, handler: () => 1 }] }),
        ],
        pools: { ...pools, people: { tools: ["wiki"], members: ["bob"] } },
      },
      "has a tool the connector dropped": { connectors: [docs(["file"])], pools },
      "signs in with a provider that is gone": { auth: { ...people, kind: "renamed-users" }, pools },
      "outlives inbound auth": { auth: [], maintainers: [], pools: { team: pools.team } },
      "outlives downloads": { results: { downloads: false }, pools },
    };
    for (const [change, options] of Object.entries(changes)) {
      const url = await issue();
      const changed = deploy(storage, options);
      expect((await get(changed, url)).status, change).toBe(404);
    }
    expect((await get(deploy(storage, { pools }), await issue())).status).toBe(200);

    const written = await stash(app, "save");
    const { url: writtenUrl } = await linkUrl(app, { resultId: written });
    expect((await get(deploy(storage, { readOnly: true }), writtenUrl)).status).toBe(404);

    const bot = await issueAgentToken(storage, "bot");
    const bots = await stash(app, "text", "/agent/team", bot);
    const agentUrl = async (token: string) => (await linkUrl(app, { resultId: bots }, "/agent/team", token)).url;
    expect((await get(app, await agentUrl(bot))).status).toBe(200);
    const beforeUndeclare = await agentUrl(bot);
    expect(
      (await get(deploy(storage, { agents: ["other"], pools: { people: pools.people } }), beforeUndeclare)).status,
    ).toBe(404);
    const beforeRotation = await agentUrl(bot);
    const rotated = await issueAgentToken(storage, "bot");
    expect((await get(app, beforeRotation)).status).toBe(404);
    const beforeRevocation = await agentUrl(rotated);
    await new AccessTokenManager(storage, { agents: ["bot"] }).revoke("bot");
    expect((await get(app, beforeRevocation)).status).toBe(404);
  });

  it("never outlives the stored result", async () => {
    const app = deploy(newStorage());
    const start = Date.now();
    const resultId = await stash(app);
    vi.useFakeTimers({ toFake: ["Date"], now: start + 800_000 });
    const { url, expiresAt } = await linkUrl(app, { resultId });
    expect(Date.parse(expiresAt)).toBeLessThanOrEqual(start + 905_000);
    vi.setSystemTime(start + 910_000);
    expect((await get(app, url)).status).toBe(404);
    expect(codeOf(await link(app, { resultId }))).toBe("not_found");
  });

  it("refuses a result whose connector needs the caller's own sign-in on every request", async () => {
    const forwarding = docs() as Connector & { forwardCaller?: { kind: string } };
    forwarding.forwardCaller = { kind: "cloudflare-access" };
    const app = deploy(newStorage(), { connectors: [forwarding] });
    const refused = await link(app, { resultId: await stash(app) });
    expect(codeOf(refused)).toBe("unsupported_capability");
  });

  it("INV-3: gives generated code no way to make a link", async () => {
    let seen: { functions: string[]; called: unknown[] } | undefined;
    const app = deploy(newStorage(), {
      executor: scriptedExecutor(async (fns) => {
        const called: unknown[] = [];
        for (const address of ["download_result", "connecta.download_result", "docs.download_result"])
          called.push(
            await Promise.resolve(fns.call!(address, { resultId: "x" })).then(
              (value) => value,
              (error: unknown) => String(error),
            ),
          );
        seen = { functions: Object.keys(fns), called };
        return "done";
      }),
    });
    await call(app, "/mcp", "bob", "execute_code", { code: "async () => 1" });
    expect(seen!.functions.filter((name) => /download|link/i.test(name))).toEqual([]);
    expect(JSON.stringify(seen!.called)).not.toContain("/download/");
    expect(seen!.called).toHaveLength(3);
  });

  it("is off by default: no tool, no hint, no route, and it needs a fixed secure origin", async () => {
    const storage = newStorage();
    const names = async (app: App, path = "/mcp", token = "bob") =>
      (await rpc(app, path, token, "tools/list", {})).tools.map((tool: { name: string }) => tool.name);
    const off = deploy(storage, { results: {} });
    const on = deploy(storage);
    expect(await names(off)).not.toContain("download_result");
    expect((await names(on)).filter((name: string) => name !== "download_result")).toEqual(await names(off));
    expect(await names(on)).toContain("download_result");
    const listed = (await rpc(on, "/mcp", "bob", "tools/list", {})).tools;
    expect(listed.find((tool: { name: string }) => tool.name === "download_result").annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    });
    const notice = async (app: App) =>
      JSON.stringify(await call(app, "/mcp", "bob", "call_tool", { address: "docs.text" }));
    expect(await notice(off)).not.toContain("download_result");
    expect(await notice(on)).toContain("To save it as a file: download_result.");
    const bot = await issueAgentToken(storage, "bot");
    expect(await names(on, "/agent/lean", bot)).toContain("download_result");
    expect(await names(off, "/agent/lean", bot)).not.toContain("download_result");
    const { url } = await linkUrl(on, { resultId: await stash(on) });
    expect(await wire(await get(off, url))).toEqual(
      await wire(await get(off, url.replace("/download/", "/elsewhere/"))),
    );
    for (const publicUrl of ["http://connecta.example.com", undefined])
      expect(() => deploy(memoryStorage(), { publicUrl: publicUrl as string })).toThrow(ConfigError);
    expect(() => deploy(memoryStorage(), { publicUrl: "http://localhost:8787" })).not.toThrow();
  });

  it("INV-6: keeps the token out of storage, logs and activity, and records who downloaded how much", async () => {
    const storage = memoryStorage();
    const written: string[] = [];
    for (const method of ["set", "compareAndSet"] as const) {
      const original = storage[method].bind(storage) as (...args: unknown[]) => unknown;
      Object.assign(storage, {
        [method]: (...args: unknown[]) => {
          written.push(JSON.stringify(args));
          return original(...args);
        },
      });
    }
    const logged: string[] = [];
    const log = (...args: unknown[]) => void logged.push(JSON.stringify(args));
    const events: ToolCallActivityEvent[] = [];
    const app = deploy(storage, {
      logger: { debug: log, info: log, warn: log, error: log },
      activity: activityHistory({ store: { record: (event) => void events.push(event) }, operations: true }),
    });
    const resultId = await stash(app, "file");
    const { url } = await linkUrl(app, { resultId, field: "/a~1b~0c/data", base64: true });
    const token = url.split("/").at(-1)!;
    await (await get(app, url)).body!.cancel();
    await bytesOf(await get(app, url));
    await vi.waitFor(() => expect(events.filter((event) => event.operation?.name === "download")).toHaveLength(2));
    const key = resultLinkKeys.link(await sha256Hex(token));
    expect(written.some((entry) => entry.includes(key))).toBe(true);
    for (const text of [...written, ...logged, ...events.map((event) => JSON.stringify(event))])
      expect(text.includes(token)).toBe(false);
    for (const event of events.filter((event) => event.operation)) {
      expect(JSON.stringify(event)).not.toContain(resultId);
      expect(JSON.stringify(event)).not.toContain("a~1b");
    }
    const issued = events.find((event) => event.operation?.name === "link")!;
    expect(issued).toMatchObject({ outcome: "success", pool: "people", actor: { id: "bob" } });
    const [dropped, served] = events.filter((event) => event.operation?.name === "download");
    expect(dropped).toMatchObject({ outcome: "cancelled", pool: "people", actor: { id: "bob" } });
    expect(served).toMatchObject({ outcome: "success", resultBytes: PDF.length, pool: "people", actor: { id: "bob" } });
  });

  it("holds a request permit for the whole transfer, and answers 503 without using the link when none is free", async () => {
    const app = deploy(newStorage(), {
      admission: { requests: { concurrency: 1, maxQueueSize: 0, retryAfterMs: 2_000 } },
    });
    const resultId = await stash(app);
    const first = await linkUrl(app, { resultId });
    const second = await linkUrl(app, { resultId });
    const held = await get(app, first.url);
    for (let time = 0; time < 6; time++) {
      const refused = await get(app, second.url);
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBe("2");
    }
    await held.body!.cancel();
    await settledRequests(app);
    expect((await bytesOf(await get(app, second.url))).length).toBe(second.bytes);
    expect((await bytesOf(await get(app, first.url))).length).toBe(first.bytes);
  });

  it("lets one link hold two transfers, gives the rest back at once, and frees a lost one by its deadline", async () => {
    const storage = newStorage();
    const app = deploy(storage, { admission: { requests: { concurrency: 4, maxQueueSize: 0 } } });
    const resultId = await stash(app);
    const { url, bytes } = await linkUrl(app, { resultId });
    const stalled = [await get(app, url), await get(app, url)];
    expect(stalled.map(({ status }) => status)).toEqual([200, 200]);
    for (let time = 0; time < 6; time++) {
      const busy = await get(app, url);
      expect(busy.status).toBe(503);
      expect(busy.headers.get("retry-after")).toBe("5");
      expect(await busy.text()).toBe("Unavailable. Retry shortly.\n");
    }
    expect(await (await get(app, `${BASE}/health`)).json()).toMatchObject({ admission: { requests: { active: 2 } } });
    await stalled[0]!.body!.cancel();
    await vi.waitFor(async () => {
      const retried = await get(app, url);
      if (retried.status !== 200) await retried.body?.cancel();
      expect(retried.status).toBe(200);
      expect((await bytesOf(retried)).length).toBe(bytes);
    });
    expect((await get(app, url)).status).toBe(404);
    await stalled[1]!.body!.cancel();

    const lost = await linkUrl(app, { resultId });
    const key = resultLinkKeys.link(await sha256Hex(lost.url.split("/").at(-1)!));
    const record = JSON.parse((await storage.get(key))!);
    const now = Date.now();
    const lease = (id: string) => ({ id, untilMs: now + 120_000 });
    await storage.set(key, JSON.stringify({ ...record, starts: 2, active: [lease("a"), lease("b")] }));
    expect((await get(app, lost.url)).status).toBe(503);
    vi.useFakeTimers({ toFake: ["Date"], now: now + 121_000 });
    expect((await bytesOf(await get(app, lost.url))).length).toBe(lost.bytes);
  });

  it("INV-6: records how much a dropped transfer sent, and a link refused after access was revoked", async () => {
    const storage = newStorage();
    const events: ToolCallActivityEvent[] = [];
    const activity = activityHistory({ store: { record: (event) => void events.push(event) }, operations: true });
    const downloads = () => events.filter((event) => event.operation?.name === "download");
    const app = deploy(storage, { activity });
    const resultId = await stash(app);
    const dropped = await linkUrl(app, { resultId });
    const reader = (await get(app, dropped.url)).body!.getReader();
    const received = (await reader.read()).value!.length;
    await reader.cancel();
    await vi.waitFor(() => expect(downloads()).toHaveLength(1));
    expect(downloads()[0]).toMatchObject({ outcome: "cancelled", pool: "people", actor: { id: "bob" } });
    expect(downloads()[0]!.resultBytes).toBeGreaterThanOrEqual(received);
    expect(downloads()[0]!.resultBytes).toBeLessThan(dropped.bytes);

    const revoked = await linkUrl(app, { resultId });
    const pools = { people: { tools: ["docs"], members: ["carol"] } };
    expect((await get(deploy(storage, { activity, pools }), revoked.url)).status).toBe(404);
    const narrowed = { people: { tools: ["docs.file"], members: ["bob"] } };
    expect((await get(deploy(storage, { activity, pools: narrowed }), revoked.url)).status).toBe(404);
    await vi.waitFor(() => expect(downloads()).toHaveLength(3));
    for (const event of downloads().slice(1)) {
      expect(event).toMatchObject({ outcome: "error", errorCode: "not_found", pool: "people" });
      expect(event).not.toHaveProperty("resultBytes");
      const row = JSON.stringify(event);
      for (const hidden of [resultId, revoked.url.split("/").at(-1)!]) expect(row).not.toContain(hidden);
    }
    expect(downloads()[2]).toMatchObject({ actor: { id: "bob" } });
    expect((await get(app, `${BASE}/download/${"A".repeat(43)}`)).status).toBe(404);
    expect(downloads()).toHaveLength(3);
  });

  it("gives a start back when memory is short, even if the client left, within a bound, and still completes once", async () => {
    const storage = newStorage();
    const bulk = "x".repeat(1_000_000);
    let accessChecked = () => {};
    const app = deploy(storage, {
      connectors: [
        {
          ...api("docs", { tools: [{ name: "text", description: "Read", ...READ, handler: () => ({ data: bulk }) }] }),
          closeScope: async () => accessChecked(),
        },
      ],
    });
    const holder = await linkUrl(app, { resultId: await stash(app), field: "/data" });
    const resultId = await stash(app);
    const waiting = await linkUrl(app, { resultId, field: "/data" });
    const key = resultLinkKeys.link(await sha256Hex(waiting.url.split("/").at(-1)!));
    const record = async () => JSON.parse((await storage.get(key))!);
    const refused = async () => {
      const response = await get(app, waiting.url);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
    };
    const restoreSize = await claimSize(storage, resultId, 16 * 1024 * 1024);
    const held = await get(app, holder.url);
    expect(held.status).toBe(200);
    for (let time = 0; time < 6; time++) await refused();
    expect(await record()).toMatchObject({ starts: 0, returned: 6, active: [] });
    const client = new AbortController();
    accessChecked = () => client.abort();
    await get(app, waiting.url, { signal: client.signal }).catch(() => {});
    accessChecked = () => {};
    expect(client.signal.aborted).toBe(true);
    await vi.waitFor(async () => expect(await record()).toMatchObject({ starts: 0, returned: 7, active: [] }));
    await storage.set(key, JSON.stringify({ ...(await record()), returned: 24 }));
    await refused();
    expect(await record()).toMatchObject({ starts: 1 });
    await held.body!.cancel();
    await settledRequests(app);
    await restoreSize();
    expect((await bytesOf(await get(app, waiting.url))).length).toBe(bulk.length);
    expect((await get(app, waiting.url)).status).toBe(404);
  });

  it("INV-6: records a client that left before the response started as cancelled", async () => {
    const storage = newStorage();
    const events: ToolCallActivityEvent[] = [];
    let listing: (() => void) | undefined;
    const logged: string[] = [];
    const log = (...args: unknown[]) => void logged.push(JSON.stringify(args));
    const app = deploy(storage, {
      logger: { debug: log, info: log, warn: log, error: log },
      activity: activityHistory({ store: { record: (event) => void events.push(event) }, operations: true }),
      discovery: { catalogTtlSeconds: 0 },
      connectors: [
        {
          id: "docs",
          kind: "mcp",
          listTools: async () => {
            listing?.();
            return [{ name: "text", description: "Read", ...READ }];
          },
          callTool: async () => ({ content: [{ type: "text", text: "plain ".repeat(1_000) }] }),
        },
      ],
    });
    const { url } = await linkUrl(app, { resultId: await stash(app) });
    const client = new AbortController();
    listing = () => client.abort();
    await get(app, url, { signal: client.signal }).catch(() => {});
    const downloads = () => events.filter((event) => event.operation?.name === "download");
    await vi.waitFor(() => expect(downloads()).toHaveLength(1));
    expect(downloads()[0]).toMatchObject({ outcome: "cancelled", errorCode: "cancelled" });
    expect(logged.join()).not.toContain("result download failed");
  });

  it("INV-6: logs a chunk that could not be read, even when the client left as well", async () => {
    const storage = newStorage();
    const events: ToolCallActivityEvent[] = [];
    const logged: string[] = [];
    const log = (...args: unknown[]) => void logged.push(JSON.stringify(args));
    const app = deploy(storage, {
      logger: { debug: log, info: log, warn: log, error: log },
      activity: activityHistory({ store: { record: (event) => void events.push(event) }, operations: true }),
    });
    const { url } = await linkUrl(app, { resultId: await stash(app), field: "" });
    const client = new AbortController();
    const read = storage.get.bind(storage);
    const reads = vi.spyOn(storage, "get").mockImplementation(async (key) => {
      if (!key.includes("result:") || !key.endsWith("#1")) return read(key);
      client.abort();
      throw new Error(`cannot read ${url}`);
    });
    await get(app, url, { signal: client.signal }).catch(() => {});
    const downloads = () => events.filter((event) => event.operation?.name === "download");
    await vi.waitFor(() => expect(downloads()).toHaveLength(1));
    reads.mockRestore();
    expect(downloads()[0]).toMatchObject({ outcome: "cancelled", errorCode: "cancelled" });
    expect(logged.join()).toContain("result download failed");
    expect(logged.join()).not.toContain(url.split("/").at(-1)!);
  });

  it("INV-6: logs a chunk that fails mid-transfer, but not a transfer another one beat to the end", async () => {
    const storage = newStorage();
    const events: ToolCallActivityEvent[] = [];
    const logged: string[] = [];
    const log = (...args: unknown[]) => void logged.push(JSON.stringify(args));
    const app = deploy(storage, {
      logger: { debug: log, info: log, warn: log, error: log },
      activity: activityHistory({ store: { record: (event) => void events.push(event) }, operations: true }),
    });
    const downloads = () => events.filter((event) => event.operation?.name === "download");
    const failures = () => logged.filter((entry) => entry.includes("result download failed"));
    const resultId = await stash(app);
    const raced = await linkUrl(app, { resultId });
    const slow = await get(app, raced.url);
    await bytesOf(await get(app, raced.url));
    await expect(bytesOf(slow)).rejects.toThrow();
    await vi.waitFor(() => expect(downloads()).toHaveLength(2));
    expect(failures()).toEqual([]);

    const { url } = await linkUrl(app, { resultId });
    const read = storage.get.bind(storage);
    const reads = vi.spyOn(storage, "get").mockImplementation(async (key) => {
      if (key.includes("result:") && key.endsWith("#1")) throw new Error(`cannot read ${url}`);
      return read(key);
    });
    const broken = await get(app, url);
    expect(broken.status).toBe(200);
    await expect(bytesOf(broken)).rejects.toThrow();
    await vi.waitFor(() => expect(downloads()).toHaveLength(3));
    reads.mockRestore();
    expect(downloads()[2]).toMatchObject({ outcome: "error", errorCode: "unavailable" });
    expect(downloads()[2]!.resultBytes).toBeGreaterThan(0);
    expect(failures()).toHaveLength(1);
    expect(logged.join()).not.toContain(url.split("/").at(-1)!);
  });

  it("INV-6: a storage failure is a bare 503 that names nothing, and leaves the link usable", async () => {
    const storage = memoryStorage();
    const logged: string[] = [];
    const log = (...args: unknown[]) => void logged.push(JSON.stringify(args));
    const app = deploy(storage, { logger: { debug: log, info: log, warn: log, error: log } });
    const { url } = await linkUrl(app, { resultId: await stash(app) });
    const reads = vi.spyOn(storage, "get").mockRejectedValue(new Error(`cannot read ${url}`));
    const failed = await wire(await get(app, url));
    reads.mockRestore();
    expect(failed).toMatchObject({ status: 503, body: "Unavailable. Retry shortly.\n" });
    expect(logged.join()).toContain("result download failed");
    expect(logged.join()).not.toContain(url.split("/").at(-1)!);
    expect((await get(app, url)).status).toBe(200);
  });
});
