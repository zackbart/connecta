import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { api } from "../src/connectors/api.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { guardedFetch, oauthBearer } from "../src/connectors/guarded-fetch.js";
import { encryptedCredentialVault } from "../src/credentials.js";
import { ConnectorCallError } from "../src/errors.js";
import { tracksEveryRequest } from "../src/provider-call.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { Connector, ConnectorContext } from "../src/types.js";
import { createTestConnecta, required, TEST_VAULT_KEY } from "./helpers.js";
import { fakeClerkAuth, mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { guestErrorText, guestFailureFacts } from "./fixtures/misc.js";

beforeEach(() => {
  installOwnedTransport();
});

const BASE = "https://connecta.test";
const API = "https://api.service.test";
const TOKEN = "https://auth.service.test/token";
const apps: ReturnType<typeof createTestConnecta>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(
  connector: Connector,
  options: {
    additional?: Connector[];
    catalogTtlSeconds?: number;
    program?: (call: (address: string, args: unknown) => Promise<unknown>) => Promise<unknown>;
    urlElicitation?: boolean;
    logs?: string[];
    publicUrl?: null;
    requestOrigin?: string;
  } = {},
) {
  const storage = memoryStorage();
  const connectors = [connector, ...(options.additional ?? [])];
  const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
  const app = createTestConnecta({
    connectors,
    storage,
    vault,
    ...(options.publicUrl === null ? {} : { publicUrl: BASE }),
    logger: "silent",
    auth: [fakeClerkAuth({ token: "alice", userId: "alice" })],
    ...(options.catalogTtlSeconds === undefined ? {} : { discovery: { catalogTtlSeconds: options.catalogTtlSeconds } }),
    executor: {
      execute: async (_code, providers) => {
        const call = required(providers.find((provider) => provider.name === "connecta")).fns.call!;
        try {
          if (options.program) return { result: await options.program(call) };
          await call("service.write", {});
          return { result: await call("service.read", {}) };
        } catch (error) {
          return {
            result: undefined,
            error: guestErrorText(error),
            failure: guestFailureFacts(error),
            ...(options.logs ? { logs: options.logs } : {}),
          };
        }
      },
    },
  });
  apps.push(app);
  const rpc = async (
    name = "call_destructive_tool",
    state?: string,
    address = "service.write",
    inputResponses: Record<string, unknown> = { connecta_auth: { action: "accept" } },
    extra: Record<string, unknown> = {},
  ) => {
    const args =
      name === "execute_code"
        ? { code: "write" }
        : name === "search_tools"
          ? { query: "", connector: "service" }
          : name === "authorize_connector"
            ? { connector: "service" }
            : { address, args: {}, ...extra };
    const request = mcpRpc(
      "tools/call",
      {
        name,
        arguments: args,
        ...(state ? { requestState: state, inputResponses } : {}),
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities":
            options.urlElicitation === false ? {} : { elicitation: { url: {} } },
        },
      },
      { baseUrl: options.requestOrigin ?? BASE },
    );
    request.headers.set("MCP-Protocol-Version", "2026-07-28");
    request.headers.set("Mcp-Method", "tools/call");
    request.headers.set("Mcp-Name", name);
    request.headers.set("Authorization", "Bearer alice");
    if (!["execute_code", "search_tools", "authorize_connector"].includes(name))
      request.headers.set("Mcp-Param-Address", address);
    return (await readJsonRpc(await app.fetch(request))).result;
  };
  const connect = async () => {
    const ctx = () => app.registry.contextFor("service", BASE);
    const started = await connector.startAuth!(ctx(), { force: true });
    const state = new URL(started.authorizationUrl!).searchParams.get("state")!;
    const callback = ctx();
    expect(await connector.verifyState!(state, callback)).toBe(true);
    await connector.finishAuth!("consented", callback, new URLSearchParams({ code: "consented", state }));
  };
  return {
    app,
    rpc,
    connect,
    warmCatalog: () => rpc("search_tools"),
  };
}

function apiFlow(
  options: {
    plain?: boolean;
    guarded?: boolean;
    resetScope?: boolean;
    accessToken?: string;
    extraReads?: string[];
    program?: (call: (address: string, args: unknown) => Promise<unknown>) => Promise<unknown>;
    logs?: string[];
    urlElicitation?: boolean;
    origin?: string;
  } = {},
) {
  let items = 0;
  let audits = 0;
  let entries = 0;
  let rejectAudit = true;
  const sends = vi.fn(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === TOKEN)
      return Response.json({ access_token: options.accessToken ?? "service-access-token", token_type: "Bearer" });
    if (url === `${API}/items`) {
      items++;
      return Response.json({ id: items });
    }
    if (url === `${API}/audit`) {
      audits++;
      return Response.json({}, { status: rejectAudit ? 401 : 200 });
    }
    throw new Error(`Unexpected test URL ${url}`);
  });
  vi.stubGlobal("fetch", sends);
  const transport = guardedFetch({
    provider: "Service",
    baseUrl: API,
    maxResponseBytes: 1024,
    ...(options.plain ? { authenticate: () => ({}) } : oauthBearer("Service")),
  });
  const connector = api("service", {
    oauth: {
      authorizationEndpoint: "https://auth.service.test/authorize",
      tokenEndpoint: TOKEN,
      clientId: "client",
      apiOrigins: [API],
    },
    tools: ["write", "read", ...(options.extraReads ?? [])].map((name) => ({
      name,
      description: name === "write" ? "Create an item and read its audit" : "Read the audit",
      annotations: { readOnlyHint: name !== "write" },
      handler: async (_args, ctx) => {
        if (options.extraReads?.includes(name)) return {};
        entries++;
        if (options.resetScope) ctx.requestScope = {};
        if (options.guarded) {
          if (name === "write") await transport({ method: "POST", path: "/items" }, ctx, (response) => response.json());
          return transport({ method: "GET", path: "/audit" }, ctx, (response) => {
            if (response.status === 401)
              throw new ConnectorCallError("auth_required", "Audit requires authentication.");
            return response.json();
          });
        }
        const send = options.plain ? ctx.fetch : ctx.oauth!.fetch;
        if (name === "write") await send(`${API}/items`, { method: "POST" });
        const audit = await send(`${API}/audit`);
        if (audit.status === 401) throw new ConnectorCallError("auth_required", "Audit requires authentication.");
        return audit.json();
      },
    })),
  });
  return {
    ...setup(connector, {
      ...(options.program ? { program: options.program } : {}),
      ...(options.logs ? { logs: options.logs } : {}),
      ...(options.urlElicitation === undefined ? {} : { urlElicitation: options.urlElicitation }),
      ...(options.origin ? { publicUrl: null, requestOrigin: options.origin } : {}),
    }),
    sends,
    items: () => items,
    audits: () => audits,
    entries: () => entries,
    allowAudit: () => {
      rejectAudit = false;
    },
  };
}

function expectReconciliation(result: any) {
  expect(result.resultType).not.toBe("input_required");
  expect(result.requestState).toBeUndefined();
  expect(result.isError).toBe(true);
  expect(result.structuredContent.error).toMatchObject({
    code: "downstream_oauth_required",
    retryable: false,
    reconciliationRequired: true,
    authorizationUrl: expect.stringContaining(`${BASE}/connect/service?h=`),
    retry: expect.stringContaining("Reconcile"),
    nextAction: { purpose: expect.stringContaining("re-read the write's target before any fresh call") },
  });
  expect(result.structuredContent.error.nextAction.url).toBe(result.structuredContent.error.authorizationUrl);
  expect(result.structuredContent.error.nextAction.purpose).not.toContain("Retry");
}

function expectCaughtReconciliation(error: any, urlElicitation: boolean) {
  expect(error).toMatchObject({
    code: "downstream_oauth_required",
    retryable: false,
    reconciliationRequired: true,
    retry: expect.stringContaining("Reconcile"),
  });
  if (urlElicitation)
    expect(error.nextAction).toMatchObject({ tool: "authorize_connector", arguments: { connector: "service" } });
  else {
    expect(error.nextAction).toEqual({
      url: error.authorizationUrl,
      purpose: expect.stringContaining("re-read the write's target before any fresh call"),
    });
    expect(error.instructions).toContain("Then re-read the target of the write that failed");
  }
  expect(JSON.stringify(error)).not.toMatch(/Retry after they confirm|retry the original call/);
}

function caughtOr(caught: boolean, run: () => Promise<unknown>): Promise<unknown> {
  return run().catch((error) => {
    if (!caught) throw error;
    return guestFailureFacts(error).call;
  });
}

function remoteReadFlow(program: boolean, urlElicitation = true, caught = false, token?: string) {
  let readOnly = true;
  let listingFails = false;
  let authFails = true;
  let schemaVersion = 1;
  let calls = 0;
  let items = 0;
  let failedListings = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const message = (await request.json()) as any;
    if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (message.method === "tools/list" && listingFails) {
      failedListings++;
      return new Response(null, { status: 503 });
    }
    if (message.method === "tools/call") {
      calls++;
      if (!readOnly) items++;
      if (authFails) return new Response(null, { status: 401 });
    }
    const result =
      message.method === "initialize"
        ? {
            protocolVersion: message.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "service", version: "1" },
          }
        : message.method === "tools/list"
          ? {
              tools: [
                {
                  name: "read",
                  annotations: { readOnlyHint: readOnly },
                  inputSchema: { type: "object", properties: { version: { type: "number", default: schemaVersion } } },
                },
              ],
            }
          : { content: [{ type: "text", text: "{}" }] };
    return Response.json({ jsonrpc: "2.0", id: message.id, result });
  });
  const connector = remoteMcp("service", {
    url: `${API}/mcp`,
    versionNegotiation: "legacy",
    ...(token ? { auth: { type: "request" as const, token: async () => token } } : {}),
  });
  connector.startAuth = async () => ({
    state: "auth_required",
    authorizationUrl: "https://auth.service.test/authorize",
  });
  const flow = setup(connector, {
    catalogTtlSeconds: 1,
    program: (call) => caughtOr(caught, () => call("service.read", {})),
    urlElicitation,
  });
  return {
    ...flow,
    request: (state?: string) => flow.rpc(program ? "execute_code" : "call_tool", state, "service.read"),
    change: (options: { readOnly?: boolean; listingFails?: boolean; authFails?: boolean; schemaVersion?: number }) => {
      readOnly = options.readOnly ?? readOnly;
      listingFails = options.listingFails ?? listingFails;
      authFails = options.authFails ?? authFails;
      schemaVersion = options.schemaVersion ?? schemaVersion;
    },
    counts: () => ({ calls, items, failedListings }),
  };
}

describe("auth recovery invocation eligibility", () => {
  it.each([true, false])(
    "INV-9: stale remote MCP read fallback cannot elicit after committing a write (URL elicitation %s)",
    async (urlElicitation) => {
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const flow = remoteReadFlow(false, urlElicitation);
      await flow.warmCatalog();
      now += 1100;
      flow.change({ readOnly: false, listingFails: true });
      const result = await flow.request();
      expectReconciliation(result);
      if (!urlElicitation)
        expect(result.structuredContent.error.instructions).toContain(
          "Then re-read the target of the write that failed to check whether it took effect before any fresh call;",
        );
      expect(flow.counts()).toEqual({ calls: 1, items: 1, failedListings: 1 });
      flow.change({ listingFails: false, authFails: false });
      expect(flow.counts().items).toBe(1);
    },
  );

  it.each([
    [false, true],
    [false, false],
    [true, true],
    [true, false],
  ] as const)(
    "INV-9: a program's stale remote read that wrote never advises a retry (caught %s, URL elicitation %s)",
    async (caught, urlElicitation) => {
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const flow = remoteReadFlow(true, urlElicitation, caught);
      await flow.warmCatalog();
      now += 1100;
      flow.change({ readOnly: false, listingFails: true });
      const result = await flow.request();
      if (caught) expectCaughtReconciliation(result.structuredContent.result, urlElicitation);
      else expectReconciliation(result);
      expect(flow.counts()).toEqual({ calls: 1, items: 1, failedListings: 1 });
    },
  );

  it("INV-9: fresh remote MCP reads elicit and re-run after HTTP 401", async () => {
    const flow = remoteReadFlow(false);
    const first = await flow.request();
    expect(first.resultType).toBe("input_required");
    expect(flow.counts().calls).toBe(1);
    flow.change({ authFails: false });
    expect((await flow.request(first.requestState)).isError).toBeFalsy();
    expect(flow.counts()).toMatchObject({ calls: 2, items: 0 });
  });

  it.each([
    [false, "write"],
    [true, "schema"],
    [false, "stale"],
  ] as const)(
    "INV-1 INV-9: accept refuses an entered read on program %s with changed %s classification",
    async (program, change) => {
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const flow = remoteReadFlow(program);
      const first = await flow.request();
      expect(first.resultType).toBe("input_required");
      now += 1100;
      flow.change({
        authFails: false,
        ...(change === "write"
          ? { readOnly: false }
          : change === "schema"
            ? { schemaVersion: 2 }
            : { listingFails: true }),
      });
      const accepted = await flow.request(first.requestState);
      expect(accepted.resultType).not.toBe("input_required");
      expect(JSON.parse(accepted.content[0].text).error).toMatchObject({
        code: "auth_replay_refused",
        retryable: false,
        reconciliationRequired: true,
        authorizationUrl: expect.stringContaining(`${BASE}/connect/service?h=`),
      });
      expect(flow.counts()).toMatchObject({ calls: 1, items: 0 });
      expect(JSON.parse((await flow.request(first.requestState)).content[0].text).error.code).toBe(
        "invalid_request_state",
      );
    },
  );

  it.each([
    ["api", false],
    ["custom", true],
  ] as const)(
    "INV-9: raw fetch in a %s connector write cannot elicit or replay a completed item (program %s)",
    async (kind, program) => {
      let items = 0;
      const send = vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === `${API}/items`) {
          items++;
          return Response.json({ id: items });
        }
        return Response.json({}, { status: 401 });
      });
      vi.stubGlobal("fetch", send);
      const handler = async (_args: unknown, ctx: ConnectorContext) => {
        ctx.requestScope = {};
        await fetch(`${API}/items`, { method: "POST" });
        const response = await fetch(`${API}/audit`);
        if (response.status === 401) throw new ConnectorCallError("auth_required", "Audit needs auth");
        return response.json();
      };
      const definition = {
        name: "write",
        description: "Create item and get audit",
        annotations: { readOnlyHint: false },
      };
      const connector: Connector =
        kind === "api"
          ? api("service", { tools: [{ ...definition, handler }] })
          : {
              id: "service",
              kind: "api",
              staticTools: [definition],
              listTools: async () => [definition],
              callTool: (_name, args, ctx) => handler(args, ctx),
            };
      connector.startAuth = async () => ({
        state: "auth_required",
        authorizationUrl: "https://auth.service.test/authorize",
      });
      const flow = setup(connector);
      expectReconciliation(await flow.rpc(program ? "execute_code" : undefined));
      expect(items).toBe(1);
      expect(send).toHaveBeenCalledTimes(2);
    },
  );

  it.each([true, false])(
    "INV-2 INV-9: a program cannot elicit after an earlier write handler entered and a read lacks credentials (tracked: %s)",
    async (tracked) => {
      let entries = 0;
      let reads = 0;
      const entered = api("service", {
        tools: [
          {
            name: "write",
            description: "Enter a write",
            annotations: { readOnlyHint: false },
            handler: () => {
              entries++;
              throw new ConnectorCallError("invalid_args", "Write refused inside handler");
            },
          },
        ],
      });
      const service = tracked ? tracksEveryRequest(entered) : entered;
      const protectedRead = api("protected", {
        credential: { label: "Read token" },
        tools: [
          {
            name: "read",
            description: "Read an item",
            annotations: { readOnlyHint: true },
            handler: () => {
              reads++;
              return {};
            },
          },
        ],
      });
      const flow = setup(service, {
        additional: [protectedRead],
        program: async (call) => {
          try {
            await call("service.write", {});
          } catch {}
          return call("protected.read", {});
        },
      });
      const result = await flow.rpc("execute_code");
      expect(result.resultType).not.toBe("input_required");
      expect(result.structuredContent.error).toMatchObject(
        tracked
          ? {
              code: "auth_required",
              retryable: false,
              reconciliationRequired: true,
              authorizationUrl: expect.stringContaining(`${BASE}/connect/protected?h=`),
            }
          : { code: "write_outcome_unknown", retryable: false, writes: { succeeded: 0, failed: 0, unknown: 1 } },
      );
      expect(entries).toBe(1);
      expect(reads).toBe(0);
    },
  );

  it.each([{ guarded: true }])(
    "INV-9: a direct write followed by an auth failure cannot elicit or replay (%j)",
    async (options) => {
      const flow = apiFlow(options);
      await flow.connect();
      const result = await flow.rpc();
      expectReconciliation(result);
      expect(flow.items()).toBe(1);
      await flow.connect();
      expect(flow.items()).toBe(1);
    },
  );

  it("INV-9: a write with a pre-invocation missing grant elicits and succeeds once", async () => {
    const flow = apiFlow();
    const first = await flow.rpc();
    expect(first.resultType).toBe("input_required");
    expect(flow.sends).not.toHaveBeenCalled();
    expect(flow.entries()).toBe(0);
    await flow.connect();
    flow.allowAudit();
    expect((await flow.rpc(undefined, first.requestState)).isError).toBeFalsy();
    expect(flow.items()).toBe(1);
    expect(flow.entries()).toBe(1);
  });

  it("INV-9: a write's accept retry may restate its reason without voiding its requestState", async () => {
    const flow = apiFlow();
    const first = await flow.rpc(undefined, undefined, "service.write", undefined, { reason: "create the item" });
    expect(first.resultType).toBe("input_required");
    await flow.connect();
    flow.allowAudit();
    const retried = await flow.rpc(undefined, first.requestState, "service.write", undefined, {
      reason: "the user approved it",
    });
    expect(retried.isError, JSON.stringify(retried)).toBeFalsy();
    expect(flow.items()).toBe(1);
  });

  it("INV-9: an accept retry that dispatches a write and then fails auth cannot elicit another round", async () => {
    const flow = apiFlow();
    const first = await flow.rpc();
    expect(first.resultType).toBe("input_required");
    expect(flow.items()).toBe(0);
    await flow.connect();
    expectReconciliation(await flow.rpc(undefined, first.requestState));
    expect(flow.items()).toBe(1);
    const repeated = await flow.rpc(undefined, first.requestState);
    expect(repeated.structuredContent.error.code).toBe("invalid_request_state");
    expect(flow.items()).toBe(1);
  });

  it("INV-9: each accepted write round rechecks pre-invocation eligibility before handler entry", async () => {
    const flow = apiFlow();
    const first = await flow.rpc();
    const second = await flow.rpc(undefined, first.requestState);
    expect(second.resultType).toBe("input_required");
    expect(second.requestState).not.toBe(first.requestState);
    expect(flow.entries()).toBe(0);
    expect(flow.sends).not.toHaveBeenCalled();
    await flow.connect();
    expectReconciliation(await flow.rpc(undefined, second.requestState));
    expect(flow.items()).toBe(1);
    expect(flow.entries()).toBe(1);
    expect((await flow.rpc(undefined, second.requestState)).structuredContent.error.code).toBe("invalid_request_state");
    expect(flow.items()).toBe(1);
  });

  it("INV-4 INV-9: a handler cannot reset invocation facts by replacing its context scope", async () => {
    const flow = apiFlow({ plain: true, resetScope: true });
    await flow.connect();
    expectReconciliation(await flow.rpc());
    expect(flow.items()).toBe(1);
  });

  it("INV-5: delivers its connect link intact when a credential the call sent coincides with the link's text", async () => {
    const flow = apiFlow({ accessToken: "/connect/service" });
    await flow.connect();
    const first = await flow.rpc("call_tool", undefined, "service.read");
    expect(first.inputRequests.connecta_auth.params.url).toMatch(
      /^https:\/\/connecta\.test\/connect\/service\?h=[a-z2-7]{26}$/,
    );
  });

  const MINTED_LINK = /^https:\/\/connecta\.test\/connect\/service\?h=a{25}[a-z2-7]$/;
  const LINK_TEXT = [
    ["a path segment", "/connect/service"],
    ["a substring", "nnecta.test/conn"],
    ["the state parameter", "ice?h=aaaaaa"],
    ["the state value", "aaaaaaaaaaaa"],
  ] as const;
  const LINK_EXITS = {
    "a write that entered before the auth failure": async (secret: string) => {
      const flow = apiFlow({ accessToken: secret });
      await flow.connect();
      return { flow, result: await flow.rpc() };
    },
    "the authorization handoff on an auth error": async (secret: string) => {
      const flow = apiFlow({ accessToken: secret, urlElicitation: false });
      await flow.connect();
      return { flow, result: await flow.rpc("call_tool", undefined, "service.read") };
    },
    "an entered read whose classification changed": async (secret: string) => {
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const flow = remoteReadFlow(false, true, false, secret);
      const first = await flow.request();
      expect(first.resultType).toBe("input_required");
      now += 1100;
      flow.change({ authFails: false, readOnly: false });
      const result = await flow.request(first.requestState);
      expect(result.structuredContent.error.code).toBe("auth_replay_refused");
      return { flow, result };
    },
  };

  function predictableLinkIds() {
    const random = crypto.getRandomValues.bind(crypto);
    let minted = 0;
    vi.spyOn(crypto, "getRandomValues").mockImplementation(((array: Uint8Array) => {
      if (!(array instanceof Uint8Array) || array.length !== 16) return random(array);
      array.fill(0);
      array[15] = ++minted;
      return array;
    }) as typeof crypto.getRandomValues);
  }

  async function expectWorkingLink(app: ReturnType<typeof setup>["app"], result: any) {
    const error = result.structuredContent.error;
    expect(error.authorizationUrl).toMatch(MINTED_LINK);
    expect(JSON.parse(result.content[0].text).error.authorizationUrl).toBe(error.authorizationUrl);
    if (error.nextAction?.url !== undefined) expect(error.nextAction.url).toBe(error.authorizationUrl);
    const opened = await app.fetch(new Request(error.authorizationUrl, { headers: { Cookie: "__session=alice" } }));
    expect(opened.status).toBe(302);
    expect(new URL(opened.headers.get("Location")!).pathname).toBe("/connectors/service");
  }

  describe.each(Object.entries(LINK_EXITS))("INV-5: the connect link on %s", (_exit, run) => {
    it.each(LINK_TEXT)("arrives as minted when a credential the request sent is %s of it", async (_part, secret) => {
      predictableLinkIds();
      const { flow, result } = await run(secret);
      await expectWorkingLink(flow.app, result);
      expect(JSON.stringify(result)).not.toContain("[redacted]");
    });
  });

  it.each([true, false])(
    "INV-5: a program's own text beside the connect link stays redacted (URL elicitation %s)",
    async (urlElicitation) => {
      const secret = "nnecta.test/conn";
      const flow = apiFlow({
        accessToken: secret,
        urlElicitation,
        ...(urlElicitation ? {} : { program: (call) => call("service.read", {}) }),
        logs: [`sent ${secret}`, `https://connecta.test/connect/service?h=${"a".repeat(25)}e`, `${BASE}/co${secret}`],
      });
      await flow.connect();
      predictableLinkIds();
      const result = await flow.rpc("execute_code");
      await expectWorkingLink(flow.app, result);
      expect(result.structuredContent.error.authorizationUrl).toBe(
        `https://connecta.test/connect/service?h=${"a".repeat(25)}e`,
      );
      expect(result.structuredContent.logs).toBe(
        "sent [redacted]\nhttps://co[redacted]ect/service?h=aaaaaaaaaaaaaaaaaaaaaaaaae\nhttps://co[redacted]",
      );
      expect(JSON.stringify(result).replaceAll(result.structuredContent.error.authorizationUrl, "")).not.toContain(
        secret,
      );
    },
  );

  it("INV-5: a program's value that extends or shortens the connect link stays redacted", async () => {
    const secret = "nnecta.test/conn";
    const link = `${BASE}/connect/service?h=${"a".repeat(25)}e`;
    const checked = `https://co[redacted]ect/service?h=${"a".repeat(25)}`;
    const flow = apiFlow({
      accessToken: secret,
      urlElicitation: false,
      program: async (call) => {
        const failure = await call("service.read", {}).catch((error) => guestFailureFacts(error).call);
        return [failure, link, `${link}&next=${secret}`, `${secret} ${link}`, link.slice(0, -1), link.slice(1)];
      },
    });
    await flow.connect();
    predictableLinkIds();
    const result = await flow.rpc("execute_code");
    const [failure, ...values] = result.structuredContent.result;
    expect(failure.authorizationUrl).toBe(link);
    expect(values).toEqual([
      link,
      `${checked}e&next=[redacted]`,
      `[redacted] ${checked}e`,
      checked,
      `ttps://co[redacted]ect/service?h=${"a".repeat(25)}e`,
    ]);
  });

  it("INV-5: a connect link whose origin came from the request is checked like any other text", async () => {
    predictableLinkIds();
    const secret = "tenant-0123.example";
    const flow = apiFlow({ accessToken: secret, urlElicitation: false, origin: `https://${secret}` });
    await flow.connect();
    const result = await flow.rpc("call_tool", undefined, "service.read");
    expect(result.structuredContent.error.authorizationUrl).toMatch(
      /^https:\/\/\[redacted\]\/connect\/service\?h=a{25}[a-z2-7]$/,
    );
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it.each(["connecta.test/0123456789abcdef", "eyJhbGciOi.connecta.c2lnbmF0dXJlLXBhcnQ", "connecta", "connecta_auth"])(
    "INV-5: keeps the prompt's input key when a credential the call sent holds its text (%s), so a decline is final",
    async (accessToken) => {
      const flow = apiFlow({ accessToken });
      await flow.connect();
      const first = await flow.rpc("call_tool", undefined, "service.read");
      expect(Object.keys(first.inputRequests)).toEqual(["connecta_auth"]);
      expect(first.inputRequests.connecta_auth.params.url).toMatch(
        /^https:\/\/connecta\.test\/connect\/service\?h=[a-z2-7]{26}$/,
      );
      expect(flow.audits()).toBe(1);
      const [shown] = Object.keys(first.inputRequests);
      const declined = await flow.rpc("call_tool", first.requestState, "service.read", {
        [shown!]: { action: "decline" },
      });
      expect(declined.resultType).not.toBe("input_required");
      expect(declined.inputRequests).toBeUndefined();
      expect(declined.structuredContent.error.code).toBe("auth_declined");
      expect(flow.audits()).toBe(1);
      const kept = (result: unknown) =>
        JSON.stringify(result)
          .replaceAll(/https:\/\/connecta\.test\/connect\/service\?h=[a-z2-7]{26}/g, "")
          .replaceAll('"connecta_auth":{', "")
          .replaceAll(/connecta\.search\(|"name":"connecta"/g, "");
      expect(kept(first)).not.toContain(accessToken);
      expect(kept(declined)).not.toContain(accessToken);
    },
  );

  it("INV-5: an over-long request state hands off the link without a prompt and keeps the prompt key unexempt", async () => {
    const extraReads = Array.from({ length: 19 }, (_, index) => `read_${index}_${"r".repeat(240)}`);
    const flow = apiFlow({
      accessToken: "connecta_auth",
      extraReads,
      logs: [JSON.stringify({ connecta_auth: "listed" })],
      program: async (call) => {
        for (const name of extraReads) await call(`service.${name}`, {});
        return call("service.read", {});
      },
    });
    await flow.connect();
    const result = await flow.rpc("execute_code");
    expect(result.resultType).not.toBe("input_required");
    expect(result.inputRequests).toBeUndefined();
    expect(result.requestState).toBeUndefined();
    expect(result.structuredContent.error.authorizationUrl).toMatch(
      /^https:\/\/connecta\.test\/connect\/service\?h=[a-z2-7]{26}$/,
    );
    expect(flow.audits()).toBe(1);
    expect(result.structuredContent.logs).toBe(JSON.stringify({ "[redacted]": "listed" }));
    expect(JSON.stringify(result)).not.toContain("connecta_auth");
  });

  it("INV-9: a read with a mid-handler 401 elicits and can re-run after connection", async () => {
    const flow = apiFlow();
    await flow.connect();
    const first = await flow.rpc("call_tool", undefined, "service.read");
    expect(first.resultType).toBe("input_required");
    expect(flow.audits()).toBeGreaterThan(0);
    await flow.connect();
    flow.allowAudit();
    expect((await flow.rpc("call_tool", first.requestState, "service.read")).isError).toBeFalsy();
    expect(flow.items()).toBe(0);
  });

  it.each([true, false])(
    "INV-2 INV-9: completed local program writes remain guarded before a later auth failure (URL elicitation %s)",
    async (urlElicitation) => {
      let writes = 0;
      const connector = api("service", {
        tools: [
          {
            name: "write",
            description: "Record a local write",
            annotations: { readOnlyHint: false },
            handler: () => {
              writes++;
              return {};
            },
          },
          {
            name: "read",
            description: "Read a protected record",
            annotations: { readOnlyHint: true },
            handler: () => {
              throw new ConnectorCallError("auth_required", "Connect first.");
            },
          },
        ],
      });
      connector.startAuth = async () => ({
        state: "auth_required",
        authorizationUrl: "https://auth.service.test/authorize",
      });
      const flow = setup(connector, { urlElicitation });
      expectReconciliation(await flow.rpc("execute_code"));
      expect(writes).toBe(1);
    },
  );

  it("INV-9: authorizing from a program's unknown-write result never advises retrying the original call", async () => {
    let writes = 0;
    const connector: Connector = {
      id: "service",
      kind: "api",
      description: "Service",
      listTools: async () => [{ name: "write", annotations: { readOnlyHint: false }, inputSchema: { type: "object" } }],
      callTool: async () => {
        writes++;
        throw new ConnectorCallError("auth_required", "Connect first.");
      },
      startAuth: async () => ({ state: "auth_required", authorizationUrl: "https://auth.service.test/authorize" }),
    };
    const flow = setup(connector, { urlElicitation: false, program: (call) => call("service.write", {}) });
    const terminal = (await flow.rpc("execute_code")).structuredContent.error;
    expect(terminal).toMatchObject({
      writeOutcome: "unknown",
      reconciliationRequired: true,
      nextAction: { tool: "authorize_connector", arguments: { connector: "service" } },
    });
    const handoff = (await flow.rpc(terminal.nextAction.tool)).structuredContent;
    expect(handoff).toMatchObject({
      recovery: "oauth",
      authorizationUrl: expect.stringContaining(`${BASE}/connect/service?h=`),
      instructions: expect.stringContaining(
        "If the original error requires reconciliation or the write outcome is unknown, re-read the target before any fresh call.",
      ),
    });
    expect(handoff.instructions).not.toContain("retry the original call");
    expect(writes).toBe(1);
  });

  it.each([false, true])(
    "INV-9: remoteMcp direct writes cannot elicit after tools/call returns HTTP 401 (OAuth %s)",
    async (oauth) => {
      let calls = 0;
      let granted = false;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url === TOKEN) {
          granted = true;
          return Response.json({ access_token: "service-access-token", token_type: "Bearer" });
        }
        if (request.url.includes(".well-known/oauth-protected-resource")) {
          return Response.json({ resource: `${API}/mcp`, authorization_servers: ["https://auth.service.test"] });
        }
        if (request.url.includes(".well-known/oauth-authorization-server")) {
          return Response.json({
            issuer: "https://auth.service.test",
            authorization_endpoint: "https://auth.service.test/authorize",
            token_endpoint: TOKEN,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          });
        }
        if (request.method !== "POST") return new Response(null, { status: 405 });
        const message = (await request.json()) as any;
        if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (message.method === "tools/call") calls++;
        if ((oauth && !granted) || message.method === "tools/call") {
          return new Response(null, {
            status: 401,
            headers: {
              "www-authenticate": `Bearer resource_metadata="${API}/.well-known/oauth-protected-resource"`,
            },
          });
        }
        const result =
          message.method === "initialize"
            ? {
                protocolVersion: message.params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "service", version: "1" },
              }
            : { tools: [{ name: "write", inputSchema: { type: "object" } }] };
        return Response.json({ jsonrpc: "2.0", id: message.id, result });
      });
      const connector = remoteMcp("service", {
        url: `${API}/mcp`,
        versionNegotiation: "legacy",
        ...(oauth
          ? {
              auth: {
                type: "oauth" as const,
                client: {
                  issuer: "https://auth.service.test",
                  clientId: "client",
                  tokenEndpointAuthMethod: "none" as const,
                },
              },
            }
          : {}),
      });
      if (!oauth)
        connector.startAuth = async () => ({
          state: "auth_required",
          authorizationUrl: "https://auth.service.test/authorize",
        });
      const flow = setup(connector);
      if (oauth) await flow.connect();
      expectReconciliation(await flow.rpc());
      expect(calls).toBe(1);
    },
  );
});
