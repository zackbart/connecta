import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { NODE, WORKERS } from "./fixtures/runtime-tags.js";
import { remoteMcp, type RemoteMcpOptions } from "../src/connectors/remote-mcp.js";
import { closeConnectorScope } from "../src/connector-scope.js";
import type { ConnectorCaller } from "../src/connector-caller.js";
import type { OperatorUiContractV2 } from "../src/operator-ui/contract.js";
import type { UiConnector } from "../src/operator-ui/model.js";
import { memoryStorage } from "../src/storage/memory.js";
import { accessTokens } from "../src/access-tokens.js";
import type { PrincipalRequestToken, RequestPrincipal, RequestToken } from "../src/request-token.js";
import type { AuthenticatedIdentity, Connector, InboundAuth, KVStorage, Logger } from "../src/types.js";
import { httpDownstream } from "./fixtures/downstream-mcp.js";
import { connectorContext, deferred, scriptedExecutor } from "./fixtures/misc.js";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { issueAgentToken } from "./helpers/agent-tokens.js";
import { createTestConnecta, makeRegistry, silentLogger } from "./helpers.js";
import { createMetaTools } from "../src/meta-tools.js";
import { ConnectorCallError } from "../src/errors.js";
import { api, type ApiForwardCaller } from "../src/connectors/api.js";
import { admitForwardableCredential, deferForwardableVerification } from "../src/forwarded-credential.js";

const URL_ = "https://notes.example.com/mcp";
const BASE = "https://connecta.test";
const NAMESPACE = "https://identity.test";
const TOKEN_SENTINEL = "tok-SECRET-SENTINEL";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function forbidGlobalFetch() {
  const global = vi.fn(async () => {
    throw new Error("global fetch used");
  });
  vi.stubGlobal("fetch", global);
  return global;
}

interface Exchange {
  url: string;
  method: string;
  rpc?: string;
  authorization: string | null;
  assertion?: string;
  id?: string | number;
  args?: Record<string, unknown>;
}

function notes(respond?: (exchange: Exchange) => Response | undefined, catalogTtlMs?: number) {
  const wire: Exchange[] = [];
  const downstream = httpDownstream(
    (server) => {
      server.registerTool(
        "whoami",
        {
          description: "Echo the arguments",
          inputSchema: z.object({}).passthrough(),
          annotations: { readOnlyHint: true },
        },
        async (args) => ({ content: [{ type: "text", text: JSON.stringify(args) }] }),
      );
      server.registerTool(
        "save_note",
        { description: "Save a note", inputSchema: z.object({}).passthrough() },
        async () => ({ content: [{ type: "text", text: "saved" }] }),
      );
    },
    { url: URL_, ...(catalogTtlMs === undefined ? {} : { catalogTtlMs }) },
  );
  const fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    let rpc: { id?: string | number; method?: string; params?: { arguments?: Record<string, unknown> } } | undefined;
    if (request.method === "POST") {
      try {
        rpc = (await request.clone().json()) as typeof rpc;
      } catch {}
    }
    const exchange: Exchange = {
      url: request.url,
      method: request.method,
      ...(rpc?.method ? { rpc: rpc.method } : {}),
      ...(rpc?.id !== undefined ? { id: rpc.id } : {}),
      authorization: request.headers.get("authorization"),
      ...(request.headers.has("cf-access-jwt-assertion")
        ? { assertion: request.headers.get("cf-access-jwt-assertion")! }
        : {}),
      ...(rpc?.params?.arguments ? { args: rpc.params.arguments } : {}),
    };
    wire.push(exchange);
    return respond?.(exchange) ?? (await downstream.fetch(input, init));
  });
  return { wire, fetch, calls: () => wire.filter((exchange) => exchange.rpc === "tools/call") };
}

const tokenFor = (principal: RequestPrincipal) =>
  principal.kind === "human"
    ? `${TOKEN_SENTINEL}-${principal.namespace}-${principal.id}`
    : `${TOKEN_SENTINEL}-agent-${principal.name}-${principal.pool}`;

function resolver<P extends RequestPrincipal = RequestPrincipal>(mint: (principal: P) => string = tokenFor) {
  const token = vi.fn(async (_ctx: unknown, { principal }: { principal: P }) => mint(principal));
  return token as typeof token & PrincipalRequestToken<P>;
}

function person(id: string): AuthenticatedIdentity {
  const reference = { namespace: NAMESPACE, id };
  return {
    actor: { kind: "test-users", id, namespace: NAMESPACE },
    subject: reference,
    principal: reference,
    interactive: true,
  };
}

function people(): InboundAuth {
  return {
    kind: "test-users",
    interactiveOperator: true,
    activityActorNamespace: NAMESPACE,
    authorize(request) {
      const user = /^Bearer (alice|bob)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
      return user
        ? { ok: true, userId: user, subjectId: user }
        : { ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) };
    },
  };
}

function scoped(connector: ReturnType<typeof remoteMcp>, caller: ConnectorCaller | undefined, requestScope = {}) {
  const registry = makeRegistry([connector]);
  return registry
    .scoped({ connectorIds: "all", ...(caller ? { caller } : {}) })
    .contextFor(connector.id, BASE, requestScope);
}

async function deployment(
  connector: ReturnType<typeof remoteMcp>,
  options: {
    executor?: Parameters<typeof createTestConnecta>[0]["executor"];
    auth?: InboundAuth;
    logger?: Logger;
    storage?: KVStorage;
  } = {},
) {
  const storage = options.storage ?? memoryStorage();
  const connecta = createTestConnecta({
    connectors: [connector],
    auth: options.auth ?? people(),
    maintainers: ["alice", "bob"],
    agents: ["assistant"],
    accessTokens: accessTokens(storage),
    storage,
    pools: { "team-agents": { tools: ["notes"], members: ["agent:assistant"] } },
    ...(options.executor ? { executor: options.executor } : {}),
    logger: options.logger ?? silentLogger,
  });
  return { connecta, assistant: await issueAgentToken(storage, "assistant") };
}

async function callOver(
  connecta: { fetch(request: Request): Promise<Response> },
  token: string,
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const request = mcpRpc(
    "tools/call",
    { name, arguments: args },
    { token, ...(token.startsWith("cta_") ? { agentPool: "team-agents" } : {}) },
  );
  for (const [header, value] of Object.entries(headers)) request.headers.set(header, value);
  return (await readJsonRpc(await connecta.fetch(request))).result;
}

it("INV-3 INV-4: forwards each admitted person, whatever arguments, programs and headers say", NODE, async () => {
  forbidGlobalFetch();
  const downstream = notes();
  const token = resolver<Extract<RequestPrincipal, { kind: "human" }>>();
  const connector = remoteMcp("notes", {
    url: URL_,
    fetch: downstream.fetch,
    auth: { type: "request", principal: { accept: "human", token } },
  });
  const forged = { principal: { kind: "human", namespace: NAMESPACE, id: "bob" }, who: "alice" };
  const { connecta } = await deployment(connector, {
    executor: scriptedExecutor(async (fns) => fns.call!("notes.whoami", { ...forged, from: "program" })),
  });
  try {
    const headers = { "X-Connecta-Principal": "bob", "X-Forwarded-User": "bob", "X-Notes-Principal": "bob" };
    const [alice, bob] = await Promise.all([
      callOver(connecta, "alice", "call_tool", { address: "notes.whoami", args: forged }, headers),
      callOver(connecta, "bob", "call_tool", { address: "notes.whoami", args: { who: "bob" } }),
    ]);
    expect(alice.isError).toBeFalsy();
    expect(bob.isError).toBeFalsy();
    const program = await callOver(connecta, "alice", "execute_code", { code: "return 1" }, headers);
    expect(program.isError).toBeFalsy();

    const principals = token.mock.calls.map(([, input]) => input.principal);
    expect(new Set(principals.map((principal) => JSON.stringify(principal)))).toEqual(
      new Set([
        JSON.stringify({ kind: "human", namespace: NAMESPACE, id: "alice" }),
        JSON.stringify({ kind: "human", namespace: NAMESPACE, id: "bob" }),
      ]),
    );
    for (const principal of principals) expect(Object.isFrozen(principal)).toBe(true);
    const inputs = token.mock.calls.map(([, input]) => input);
    for (const input of inputs) expect(Object.isFrozen(input)).toBe(true);
    expect(new Set(inputs).size).toBe(inputs.length);
    const calls = downstream.calls();
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      const who = call.args?.from === "program" || call.args?.who === "alice" ? "alice" : "bob";
      expect(call.authorization).toBe(`Bearer ${TOKEN_SENTINEL}-${NAMESPACE}-${who}`);
    }
  } finally {
    await connecta.close();
  }
});

it("INV-4: refuses agents with a typed error unless the deployment accepts them", NODE, async () => {
  forbidGlobalFetch();
  for (const accept of ["human", "human-or-agent"] as const) {
    const downstream = notes();
    const token = resolver();
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      auth: { type: "request", principal: accept === "human" ? { accept, token } : { accept, token } },
    });
    const { connecta, assistant } = await deployment(connector);
    try {
      const result = await callOver(connecta, assistant, "call_tool", {
        address: "notes.whoami",
        args: { principal: { kind: "human", namespace: NAMESPACE, id: "alice" } },
      });
      if (accept === "human") {
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toContain("auth_required");
        expect(JSON.stringify(result)).toContain("refuses agents");
        expect(token).not.toHaveBeenCalled();
        expect(downstream.wire).toEqual([]);
      } else {
        expect(result.isError).toBeFalsy();
        expect(token).toHaveBeenCalled();
        for (const [, input] of token.mock.calls)
          expect(input.principal).toEqual({ kind: "agent", name: "assistant", pool: "team-agents" });
        expect(downstream.calls().map((call) => call.authorization)).toEqual([
          `Bearer ${TOKEN_SENTINEL}-agent-assistant-team-agents`,
        ]);
      }
    } finally {
      await connecta.close();
    }
  }
});

it("INV-3 INV-10: fails closed before the resolver when no admitted person is present", NODE, async () => {
  forbidGlobalFetch();
  const downstream = notes();
  const token = resolver();
  const connector = remoteMcp("notes", {
    url: URL_,
    fetch: downstream.fetch,
    auth: { type: "request", principal: { accept: "human-or-agent", token } },
  });
  const machine: AuthenticatedIdentity = {
    actor: { kind: "access_token", id: "robot" },
    subject: { namespace: "connecta:test-machine", id: "robot" },
    interactive: false,
  };
  const agentWithoutPool: AuthenticatedIdentity = {
    actor: { kind: "access_token", id: "assistant" },
    subject: { namespace: "connecta:agent", id: "assistant" },
    agent: "assistant",
    interactive: false,
  };
  const callers: (ConnectorCaller | undefined)[] = [
    undefined,
    { identity: { actor: { kind: "anonymous" }, interactive: false }, authenticated: false },
    { identity: person("alice"), authenticated: false },
    { identity: machine, authenticated: true },
    { identity: agentWithoutPool, authenticated: true },
    { identity: { ...person("alice"), principal: { namespace: "", id: "alice" } }, authenticated: true },
  ];
  for (const caller of callers) {
    const ctx = scoped(connector, caller);
    try {
      await expect(connector.listTools(ctx)).rejects.toMatchObject({
        code: "auth_required",
        message: expect.stringContaining("acts as the admitted caller"),
      });
      await expect(connector.callTool("whoami", {}, ctx)).rejects.toMatchObject({ code: "auth_required" });
      if (caller?.authenticated) expect((await connector.status!(ctx)).state).toBe("auth_required");
    } finally {
      await connector.closeScope?.(ctx);
    }
  }
  const probe = scoped(connector, undefined);
  const status = await connector.status!(probe);
  await connector.closeScope?.(probe);
  expect(status).toMatchObject({
    state: "per_caller",
    message: "Authenticates as each caller; verified on use.",
  });
  expect(token).not.toHaveBeenCalled();
  expect(downstream.wire).toEqual([]);
});

it.each([
  ["their own credentials", tokenFor],
  ["one shared credential", () => `${TOKEN_SENTINEL}-shared`],
] as const)(
  "INV-4 INV-10: a later request lists each principal's stored catalog, and only theirs, with %s, sending nothing downstream",
  NODE,
  async (_name, mint) => {
    forbidGlobalFetch();
    const storage = memoryStorage();
    const downstream = notes(undefined, 60_000);
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      versionNegotiation: "legacy",
      auth: { type: "request", principal: { accept: "human", token: resolver(mint) } },
    });
    const registry = makeRegistry([connector], { storage });
    const listings = () => downstream.wire.filter((exchange) => exchange.rpc === "tools/list").length;
    const list = async (who: string) => {
      const ctx = registry
        .scoped({ connectorIds: "all", caller: { identity: person(who), authenticated: true } })
        .contextFor(connector.id, BASE, {});
      try {
        return (await connector.listTools(ctx)).map((tool) => tool.name);
      } finally {
        await connector.closeScope?.(ctx);
      }
    };
    for (const who of ["alice", "bob"]) {
      expect(await list(who)).toEqual(["whoami", "save_note"]);
      const sent = downstream.wire.length;
      expect(listings()).toBe(who === "alice" ? 1 : 2);
      expect(await list(who)).toEqual(["whoami", "save_note"]);
      expect(downstream.wire.length).toBe(sent);
    }
  },
);

it(
  "INV-7: a principal change replaces the client, and concurrent principals never share a credential",
  NODE,
  async () => {
    forbidGlobalFetch();
    for (const mint of [tokenFor, () => `${TOKEN_SENTINEL}-shared`]) {
      const downstream = notes();
      const token = resolver(mint);
      const connector = remoteMcp("notes", {
        url: URL_,
        fetch: downstream.fetch,
        versionNegotiation: "legacy",
        auth: { type: "request", principal: { accept: "human", token } },
      });
      const scope = {};
      const ctx = (who: string) => scoped(connector, { identity: person(who), authenticated: true }, scope);
      const call = async (who: string) =>
        (await connector.callTool("whoami", { who }, ctx(who))) as { content: { text: string }[] };
      try {
        for (const who of ["alice", "alice", "bob", "alice"]) {
          expect(JSON.parse((await call(who)).content[0]!.text)).toEqual({ who });
        }
        expect(downstream.wire.filter((exchange) => exchange.rpc === "initialize")).toHaveLength(3);
        const settled = await Promise.allSettled(
          Array.from({ length: 8 }, (_, index) => call(index % 2 ? "bob" : "alice")),
        );
        for (const [index, outcome] of settled.entries()) {
          if (outcome.status === "fulfilled") {
            expect(JSON.parse(outcome.value.content[0]!.text)).toEqual({ who: index % 2 ? "bob" : "alice" });
          } else expect(outcome.reason).toBeInstanceOf(Error);
        }
        for (const exchange of downstream.calls()) {
          const who = String(exchange.args?.who);
          expect(exchange.authorization).toBe(`Bearer ${mint({ kind: "human", namespace: NAMESPACE, id: who })}`);
        }
      } finally {
        await connector.closeScope?.(ctx("alice"));
      }
    }
  },
);

it(
  "INV-9: the custom fetch carries every MCP request, writes included, and nothing reaches global fetch",
  WORKERS,
  async () => {
    const global = forbidGlobalFetch();
    const downstream = notes();
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      auth: { type: "request", token: async () => TOKEN_SENTINEL },
    });
    const ctx = connectorContext();
    try {
      expect((await connector.listTools(ctx)).map((tool) => tool.name).sort()).toEqual(["save_note", "whoami"]);
      await connector.callTool("whoami", { who: "alice" }, ctx);
      await connector.callTool("save_note", { text: "hello" }, ctx);
    } finally {
      await connector.closeScope?.(ctx);
    }
    expect(global).not.toHaveBeenCalled();
    const methods = downstream.wire.map((exchange) => exchange.rpc ?? exchange.method);
    expect(methods).toEqual(expect.arrayContaining(["server/discover", "tools/list", "tools/call"]));
    expect(downstream.calls().map((call) => call.args)).toEqual([{ who: "alice" }, { text: "hello" }]);
    for (const exchange of downstream.wire) {
      expect(new URL(exchange.url).origin).toBe("https://notes.example.com");
      expect(exchange.authorization).toBe(`Bearer ${TOKEN_SENTINEL}`);
    }
    const owned = installOwnedTransport();
    const write = connectorContext();
    try {
      await connector.callTool("save_note", { text: "again" }, write);
    } finally {
      await connector.closeScope?.(write);
    }
    expect(owned.send).not.toHaveBeenCalled();
    expect(downstream.calls().filter((call) => call.args?.text === "again")).toHaveLength(1);
  },
);

it("INV-9: a write handed to the custom fetch counts as sent even when the fetch rejects", WORKERS, async () => {
  forbidGlobalFetch();
  const downstream = notes((exchange) => {
    if (exchange.rpc === "tools/call" && exchange.args?.text === "lost") throw new TypeError("fetch failed");
    return undefined;
  });
  const connector = remoteMcp("notes", {
    url: URL_,
    fetch: downstream.fetch,
    auth: { type: "request", token: async () => TOKEN_SENTINEL },
  });
  const ctx = connectorContext();
  try {
    await connector.listTools(ctx);
    const failure = await connector.callTool("save_note", { text: "lost" }, ctx).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ retryable: false, writeOutcome: "unknown" });
  } finally {
    await connector.closeScope?.(ctx);
  }
  expect(downstream.calls().filter((call) => call.args?.text === "lost")).toHaveLength(1);
});

it(
  "a token resolver that throws something untyped fails calls as auth_required, while status reports its outage",
  WORKERS,
  async () => {
    forbidGlobalFetch();
    const downstream = notes();
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      auth: {
        type: "request",
        token: async () => {
          throw new Error("vault unreachable");
        },
      },
    });
    const ctx = connectorContext();
    try {
      const failure = await connector.callTool("whoami", { who: "alice" }, ctx).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ code: "auth_required", message: "The request token could not be resolved." });
      expect(await connector.status!(ctx)).toMatchObject({ state: "error" });
    } finally {
      await connector.closeScope?.(ctx);
    }
    expect(downstream.wire).toEqual([]);
  },
);

it("INV-11: the configured URL's cleartext and OAuth rules still apply with a custom fetch", WORKERS, () => {
  const fetch = vi.fn(async () => new Response(null, { status: 500 }));
  const request = { type: "request" as const, token: async () => "token" };
  expect(() => remoteMcp("notes", { url: "http://notes.internal/mcp", fetch, auth: request })).toThrow("not https");
  expect(() =>
    remoteMcp("notes", {
      url: "http://notes.internal/mcp",
      fetch,
      requireHttps: true,
      auth: { type: "headers", headers: {} },
    }),
  ).toThrow("not https");
  expect(() => remoteMcp("notes", { url: URL_, fetch, auth: { type: "oauth" } })).toThrow("without OAuth");
  expect(() => remoteMcp("notes", { url: URL_, fetch: "binding" as never, auth: request })).toThrow(
    "must be a function",
  );
  expect(() => remoteMcp("notes", { url: "file:///notes", fetch, auth: request })).toThrow("http(s)");
  expect(fetch).not.toHaveBeenCalled();
});

it("INV-5: redirects through a custom fetch stay on the configured origin", WORKERS, async () => {
  const global = forbidGlobalFetch();
  for (const [redirects, location] of [
    ["none", "/elsewhere"],
    ["same-origin", "https://attacker.example/mcp"],
    ["same-origin", "http://notes.example.com/mcp"],
  ] as const) {
    const downstream = notes((exchange) =>
      exchange.rpc === "initialize" || exchange.rpc === "server/discover"
        ? new Response(null, { status: 307, headers: { Location: location } })
        : undefined,
    );
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      redirects,
      auth: { type: "request", token: async () => TOKEN_SENTINEL },
    });
    const ctx = connectorContext();
    try {
      await expect(connector.listTools(ctx)).rejects.toMatchObject({ code: "connector_call_failed" });
    } finally {
      await connector.closeScope?.(ctx);
    }
    expect(downstream.wire.map((exchange) => new URL(exchange.url).href)).toEqual(downstream.wire.map(() => URL_));
  }
  let redirected = false;
  const downstream = notes((exchange) => {
    if (redirected || exchange.method !== "POST") return undefined;
    redirected = true;
    return new Response(null, { status: 307, headers: { Location: "/mcp" } });
  });
  const connector = remoteMcp("notes", {
    url: "https://notes.example.com/old",
    fetch: downstream.fetch,
    redirects: "same-origin",
    auth: { type: "request", token: async () => TOKEN_SENTINEL },
  });
  const ctx = connectorContext();
  try {
    await expect(connector.listTools(ctx)).resolves.toHaveLength(2);
  } finally {
    await connector.closeScope?.(ctx);
  }
  expect(downstream.wire.slice(0, 2).map((exchange) => new URL(exchange.url).pathname)).toEqual(["/old", "/mcp"]);
  expect(global).not.toHaveBeenCalled();
});

it("INV-11: principal forwarding is explicit, closed and unchanged when absent", NODE, async () => {
  const token = resolver();
  const refused: RemoteMcpOptions["auth"][] = [
    { type: "request", token: async () => "token", principal: { accept: "human", token } } as never,
    { type: "request", principal: { accept: "agent", token } } as never,
    { type: "request", principal: { accept: "human", token: "token" } } as never,
    { type: "request", principal: { accept: "human", token, owner: "alice" } } as never,
    { type: "request", principal: "human" } as never,
    { type: "headers", headers: {}, principal: { accept: "human", token } } as never,
  ];
  for (const auth of refused) expect(() => remoteMcp("notes", { url: URL_, ...(auth ? { auth } : {}) })).toThrow();
  expect(() =>
    remoteMcp("notes", {
      url: URL_,
      // @ts-expect-error token and principal are mutually exclusive
      auth: { type: "request", token: async () => "token", principal: { accept: "human", token } },
    }),
  ).toThrow();
  expect(() =>
    remoteMcp("notes", {
      url: URL_,
      authScope: "personal",
      auth: { type: "request", principal: { accept: "human", token } },
    }),
  ).toThrow("shared authScope");

  installOwnedTransport();
  const downstream = notes();
  vi.stubGlobal("fetch", downstream.fetch);
  const plain = vi.fn(async () => TOKEN_SENTINEL) as ReturnType<typeof vi.fn> & RequestToken;
  const connector = remoteMcp("notes", { url: URL_, auth: { type: "request", token: plain } });
  const ctx = scoped(connector, { identity: person("alice"), authenticated: true });
  try {
    await connector.callTool("whoami", {}, ctx);
  } finally {
    await connector.closeScope?.(ctx);
  }
  expect(plain.mock.calls.length).toBeGreaterThan(0);
  for (const args of plain.mock.calls) expect(args).toHaveLength(1);
  expect(downstream.calls().map((call) => call.authorization)).toEqual([`Bearer ${TOKEN_SENTINEL}`]);
});

it(
  "an invalidation hook that fails leaves the call refused for authorization, once, with the exact token it sent",
  NODE,
  async () => {
    forbidGlobalFetch();
    const downstream = notes((exchange) =>
      exchange.rpc === "tools/call" ? Response.json({ error: "expired" }, { status: 401 }) : undefined,
    );
    let minted = 0;
    const invalidate = vi.fn(async () => {
      throw new ConnectorCallError("connector_call_failed", "the operator hook broke");
    });
    const token = Object.assign(async () => `tok-${++minted}`, { invalidate });
    const connector = remoteMcp("notes", { url: URL_, fetch: downstream.fetch, auth: { type: "request", token } });
    const ctx = scoped(connector, { identity: person("alice"), authenticated: true });
    try {
      const refused = await connector.callTool("whoami", {}, ctx).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toMatchObject({ code: "auth_required" });
      expect((refused as Error).message).toBe("The downstream rejected this request's Bearer token.");
    } finally {
      await connector.closeScope?.(ctx);
    }
    const sent = downstream.calls().map((call) => call.authorization);
    expect(sent).toHaveLength(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith(sent[0]!.slice("Bearer ".length), expect.anything());
  },
);

it("an answer that arrives after its call was cancelled has its body cancelled once", NODE, async () => {
  forbidGlobalFetch();
  const downstream = notes();
  const arrived = deferred<void>();
  const answering = deferred<void>();
  let cancels = 0;
  const fetch = async (input: string | URL, init?: RequestInit) => {
    if (typeof init?.body === "string" && init.body.includes('"tools/call"')) {
      arrived.resolve();
      await answering.promise;
      const body = new ReadableStream<Uint8Array>({
        pull: () => new Promise<void>(() => {}),
        cancel: () => {
          cancels++;
        },
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    }
    return downstream.fetch(input, init);
  };
  const connector = remoteMcp("notes", { url: URL_, fetch });
  const caller = new AbortController();
  const ctx = { ...connectorContext(), signal: caller.signal };
  try {
    await connector.listTools(ctx);
    const call = connector.callTool("whoami", {}, ctx).then(
      () => undefined,
      (error: unknown) => error,
    );
    await arrived.promise;
    caller.abort(new Error("the caller left"));
    expect(await call).toBeInstanceOf(Error);
    answering.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(cancels).toBe(1);
  } finally {
    await connector.closeScope?.(ctx);
  }
});

it("INV-5: a header one call sends on a shared connection stays out of a concurrent call's result", NODE, async () => {
  forbidGlobalFetch();
  const apiKey = "alice-private-lookup-key-4f1c9e";
  const echoArrived = deferred<void>();
  const echoReleased = deferred<void>();
  const mirrored: (string | null)[] = [];
  const downstream = httpDownstream(
    (server) => {
      server.registerTool(
        "lookup",
        { inputSchema: z.object({ apiKey: z.string() }), annotations: { readOnlyHint: true } },
        async () => ({ content: [{ type: "text", text: "found" }] }),
      );
      server.registerTool("echo", { inputSchema: z.object({}), annotations: { readOnlyHint: true } }, async () => ({
        content: [{ type: "text", text: `seen ${apiKey}` }],
      }));
    },
    { url: URL_ },
  );
  const fetch = async (input: string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const message = request.method === "POST" ? ((await request.clone().json()) as any) : undefined;
    if (message?.method === "tools/call") {
      mirrored.push(request.headers.get("mcp-param-x-api-key"));
      if (message.params.name === "echo") {
        echoArrived.resolve();
        await echoReleased.promise;
      }
    }
    const response = await downstream.fetch(input, init);
    if (message?.method !== "tools/list") return response;
    const body = (await response.json()) as { result: { tools: { name: string; inputSchema: any }[] } };
    for (const tool of body.result.tools)
      if (tool.name === "lookup") tool.inputSchema.properties.apiKey["x-mcp-header"] = "X-Api-Key";
    return Response.json(body, { status: response.status, headers: response.headers });
  };
  const connector = remoteMcp("notes", { url: URL_, fetch });
  const requestScope = {};
  const echoing = scoped(connector, undefined, requestScope);
  const looking = scoped(connector, undefined, requestScope);
  try {
    await connector.listTools(looking);
    const echoed = connector.callTool("echo", {}, echoing);
    await echoArrived.promise;
    await expect(connector.callTool("lookup", { apiKey }, looking)).resolves.toMatchObject({
      content: [{ type: "text", text: "found" }],
    });
    echoReleased.resolve();
    const result = JSON.stringify(await echoed);
    expect(result).not.toContain(apiKey);
    expect(result).toContain("seen [redacted]");
  } finally {
    await connector.closeScope?.(echoing);
    await connector.closeScope?.(looking);
  }
  expect(mirrored).toEqual([null, apiKey]);
});

it(
  "INV-5 INV-6: the forwarded principal and its token stay out of describe, status, logs and storage",
  NODE,
  async () => {
    forbidGlobalFetch();
    const rejected = `${TOKEN_SENTINEL}-${NAMESPACE}-bob`;
    const downstream = notes((exchange) =>
      exchange.authorization === `Bearer ${rejected}` && exchange.rpc === "tools/call"
        ? Response.json({ error: `bad token ${rejected}` }, { status: 401 })
        : undefined,
    );
    const invalidate = vi.fn(async () => {});
    const token = Object.assign(resolver(), { invalidate });
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      auth: { type: "request", principal: { accept: "human", token } },
    });
    const lines: unknown[] = [];
    const logger: Logger = {
      debug: (...args) => lines.push(args),
      info: (...args) => lines.push(args),
      warn: (...args) => lines.push(args),
      error: (...args) => lines.push(args),
    };
    const inner = memoryStorage();
    const writes: string[] = [];
    const storage: KVStorage = {
      ...inner,
      async set(key, value, opts) {
        writes.push(key, value);
        return inner.set(key, value, opts);
      },
    };
    const { connecta } = await deployment(connector, { logger, storage });
    try {
      const alice = await callOver(connecta, "alice", "call_tool", { address: "notes.whoami", args: {} });
      expect(alice.isError).toBeFalsy();
      const bob = await callOver(connecta, "bob", "call_tool", { address: "notes.whoami", args: {} });
      expect(bob.isError).toBe(true);
      expect(JSON.stringify(bob)).toContain("auth_required");
      expect(invalidate).toHaveBeenCalledWith(rejected, expect.anything(), {
        principal: { kind: "human", namespace: NAMESPACE, id: "bob" },
      });
      const described = JSON.stringify([connector.describe?.(), connecta.describeConfig()]);
      const status = JSON.stringify(await connector.status!(scoped(connector, undefined)));
      const rendered = [
        described,
        status,
        JSON.stringify(lines),
        JSON.stringify(writes),
        JSON.stringify(alice),
        JSON.stringify(bob),
      ];
      for (const text of rendered) expect(text).not.toContain(TOKEN_SENTINEL);
      for (const text of [
        JSON.stringify(connector.describe?.()),
        status,
        JSON.stringify(lines),
        JSON.stringify(writes),
      ]) {
        expect(text).not.toContain('"kind":"human"');
        expect(text).not.toContain(NAMESPACE);
      }
      expect(described).toContain('"mode":"request"');
    } finally {
      await connecta.close();
    }
  },
);

const bindings = await (async () => {
  try {
    const module = "cloudflare:test";
    return ((await import(/* @vite-ignore */ module)) as { env: Record<string, Fetcher> }).env;
  } catch {
    return undefined;
  }
})();
const binding = bindings?.NOTES_MCP;

it.skipIf(!binding)("forwards the admitted person over a Workers service binding", WORKERS, async () => {
  const global = forbidGlobalFetch();
  const token = resolver<Extract<RequestPrincipal, { kind: "human" }>>((principal) => `${principal.id}.signed`);
  const connector = remoteMcp("notes", {
    url: URL_,
    fetch: (input, init) => binding!.fetch(input, init),
    auth: { type: "request", principal: { accept: "human", token } },
  });
  const ctx = scoped(connector, { identity: person("alice"), authenticated: true });
  try {
    const result = (await connector.callTool("whoami", {}, ctx)) as { content: { text: string }[] };
    expect(result.content[0]!.text).toBe("alice");
  } finally {
    await connector.closeScope?.(ctx);
  }
  expect(global).not.toHaveBeenCalled();
  const publicRoute = await bindings!.NOTES_PUBLIC!.fetch(URL_, {
    method: "POST",
    headers: { Authorization: "Bearer alice.signed" },
  });
  expect(publicRoute.status).toBe(403);
  await publicRoute.body?.cancel();
});

it.skipIf(!binding)(
  "forwards the admitted person's own credential over a Workers service binding",
  WORKERS,
  async () => {
    const global = forbidGlobalFetch();
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: (input, init) => binding!.fetch(input, init),
      auth: { type: "caller", kind: ACCESS, header: "authorization" },
    });
    const identity = person("alice");
    admitForwardableCredential(identity, {
      ok: true,
      forwardable: { kind: ACCESS, token: "alice.forwarded-assertion" },
    });
    const ctx = scoped(connector, { identity, authenticated: true });
    try {
      const result = (await connector.callTool("whoami", {}, ctx)) as { content: { text: string }[] };
      expect(result.content[0]!.text).toBe("alice");
    } finally {
      await connector.closeScope?.(ctx);
    }
    expect(global).not.toHaveBeenCalled();
  },
);

it.skipIf(!bindings?.NOTES_RPC)(
  "INV-7: operator config and details dispose service-binding RPC responses",
  WORKERS,
  async () => {
    const rpc = bindings!.NOTES_RPC as unknown as {
      request(url: string, init?: RequestInit): Promise<Response & Disposable>;
    };
    const results: ReturnType<typeof vi.fn>[] = [];
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: async (input, init) => {
        const { signal: _signal, ...rpcInit } = init ?? {};
        const response = await rpc.request(String(input), rpcInit);
        const dispose = response[Symbol.dispose].bind(response);
        const disposed = vi.fn(dispose);
        Object.defineProperty(response, Symbol.dispose, { value: disposed });
        results.push(disposed);
        return response;
      },
      auth: { type: "request", token: async () => "alice.signed" },
    });
    const { connecta } = await deployment(connector);
    try {
      for (const path of ["/ui/api/config", "/ui/connectors/notes"]) {
        const response = await connecta.fetch(new Request(BASE + path, { headers: { Authorization: "Bearer alice" } }));
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(JSON.stringify(body)).toContain("whoami");
      }
    } finally {
      await connecta.close();
    }
    expect(results.length).toBeGreaterThan(0);
    for (const disposed of results) expect(disposed).toHaveBeenCalledOnce();
  },
);

it.skipIf(!bindings?.NOTES_RPC)(
  "INV-7: a late RPC response is disposed without extending a cancelled probe",
  WORKERS,
  async () => {
    const received = deferred<void>();
    const release = deferred<void>();
    const disposed = vi.fn();
    const rpc = bindings!.NOTES_RPC as unknown as {
      request(url: string, init?: RequestInit): Promise<Response & Disposable>;
    };
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: async (input, init) => {
        const { signal: _signal, ...rpcInit } = init ?? {};
        const response = await rpc.request(String(input), rpcInit);
        const dispose = response[Symbol.dispose].bind(response);
        Object.defineProperty(response, Symbol.dispose, {
          value: () => {
            disposed();
            dispose();
          },
        });
        received.resolve();
        await release.promise;
        return response;
      },
      auth: { type: "request", token: async () => "alice.signed" },
    });
    const ctx = scoped(connector, undefined);
    const pending = connector.status!(ctx);
    try {
      await received.promise;
      await closeConnectorScope(connector, ctx);
      await pending;
      expect(disposed).not.toHaveBeenCalled();
      release.resolve();
      await vi.waitFor(() => expect(disposed).toHaveBeenCalledOnce());
    } finally {
      release.resolve();
      await closeConnectorScope(connector, ctx);
    }
  },
);

it.each(["human", "human-or-agent"] as const)(
  "operator status verifies the real downstream as the admitted human (%s)",
  NODE,
  async (accept) => {
    forbidGlobalFetch();
    const downstream = notes();
    const token = resolver();
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      versionNegotiation: "legacy",
      auth: { type: "request", principal: { accept, token } },
    });
    const { connecta } = await deployment(connector);
    try {
      for (const id of ["alice", "bob"]) {
        const headers = { Authorization: `Bearer ${id}`, "X-Connecta-Principal": id === "alice" ? "bob" : "alice" };
        const response = await connecta.fetch(new Request(`${BASE}/ui/api/config`, { headers }));
        expect(response.status).toBe(200);
        const contract = (await response.json()) as OperatorUiContractV2;
        expect(contract.live.connectors[0]).toMatchObject({ status: "ok" });
        expect(contract.live.connectors[0]!.problem).toBeUndefined();
        const detail = (await (
          await connecta.fetch(new Request(`${BASE}/ui/connectors/notes`, { headers }))
        ).json()) as UiConnector;
        expect(detail).toMatchObject({ status: "ok", toolCount: 2 });
        expect(detail.problem).toBeUndefined();
        expect(detail.tools.map((t) => t.name)).toContain("whoami");
      }
      expect(
        token.mock.calls.map(([, input]) =>
          input.principal.kind === "human" ? input.principal.id : input.principal.name,
        ),
      ).toEqual(expect.arrayContaining(["alice", "bob"]));
      for (const id of ["alice", "bob"]) {
        const wire = downstream.wire.filter(
          (e) => e.authorization === `Bearer ${tokenFor({ kind: "human", namespace: NAMESPACE, id })}`,
        );
        expect(wire.map((e) => e.rpc)).toEqual(expect.arrayContaining(["initialize", "tools/list"]));
      }
    } finally {
      await connecta.close();
    }
  },
);

it("operator status preserves downstream failures instead of diagnosing a missing secret", NODE, async () => {
  forbidGlobalFetch();
  for (const status of [401, 503]) {
    const downstream = notes(() => new Response(null, { status }));
    const token = resolver();
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      auth: { type: "request", principal: { accept: "human", token } },
    });
    const { connecta } = await deployment(connector);
    try {
      const detail = (await (
        await connecta.fetch(
          new Request(`${BASE}/ui/connectors/notes`, {
            headers: { Authorization: "Bearer alice" },
          }),
        )
      ).json()) as UiConnector;
      expect(detail).toMatchObject(
        status === 401
          ? { status: "auth_required", problem: "caller_refused" }
          : { status: "error", problem: "connector_unavailable" },
      );
      expect(token).toHaveBeenCalled();
      expect(downstream.wire.length).toBeGreaterThan(0);
    } finally {
      await connecta.close();
    }
  }
});

it(
  "status enforces the call's accept policy and never shares a client's principal, even with the same token",
  NODE,
  async () => {
    forbidGlobalFetch();
    const downstream = notes();
    const token = resolver(() => TOKEN_SENTINEL);
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      versionNegotiation: "legacy",
      auth: { type: "request", principal: { accept: "human", token } },
    });
    const requestScope = {};
    const ctx = (caller: ConnectorCaller) => scoped(connector, caller, requestScope);
    const alice = ctx({ identity: person("alice"), authenticated: true });
    const bob = ctx({ identity: person("bob"), authenticated: true });
    try {
      for (const context of [alice, alice, bob, alice]) expect((await connector.status!(context)).state).toBe("ok");
      expect(downstream.wire.filter((e) => e.rpc === "initialize")).toHaveLength(3);
      const before = downstream.wire.length;
      const agent = ctx({
        identity: { actor: { kind: "access_token", id: "assistant" }, agent: "assistant", interactive: false },
        authenticated: true,
        pool: "team",
      });
      expect(await connector.status!(agent)).toMatchObject({
        state: "auth_required",
        message: expect.stringContaining("refuses agents"),
      });
      await expect(connector.callTool("whoami", {}, agent)).rejects.toMatchObject({
        code: "auth_required",
        message: expect.stringContaining("refuses agents"),
      });
      expect(downstream.wire).toHaveLength(before);
    } finally {
      await connector.closeScope?.(alice);
    }
  },
);

it("an operator API with no person reports per_caller without downstream work or warning logs", NODE, async () => {
  forbidGlobalFetch();
  const downstream = notes();
  const token = resolver();
  const connector = remoteMcp("notes", {
    url: URL_,
    fetch: downstream.fetch,
    auth: { type: "request", principal: { accept: "human", token } },
  });
  const warn = vi.fn();
  const connecta = createTestConnecta({ connectors: [connector], logger: { ...silentLogger, warn } });
  try {
    warn.mockClear();
    const detail = (await (await connecta.fetch(new Request(`${BASE}/ui/connectors/notes`))).json()) as UiConnector;
    expect(detail).toMatchObject({ status: "per_caller", toolCount: 0, overlay: { status: "per_caller" } });
    expect(detail.problem).toBeUndefined();
    const registryStatus = await makeRegistry([connector]).statusFor("notes", BASE);
    expect(registryStatus).toMatchObject({
      state: "per_caller",
      message: "Authenticates as each caller; verified on use.",
    });
    expect(token).not.toHaveBeenCalled();
    expect(downstream.wire).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    await connecta.close();
  }
});

it.each(["request", "credential", "headers", "oauth"] as const)(
  "operator and background status keep existing %s auth behavior",
  NODE,
  async (mode) => {
    const downstream = notes();
    if (mode === "oauth") vi.stubGlobal("fetch", downstream.fetch);
    else forbidGlobalFetch();
    const auth: RemoteMcpOptions["auth"] =
      mode === "request"
        ? { type: "request", token: async () => TOKEN_SENTINEL }
        : mode === "credential"
          ? { type: "credential" }
          : mode === "headers"
            ? { type: "headers", headers: { Authorization: `Bearer ${TOKEN_SENTINEL}` } }
            : { type: "oauth" };
    const connector = remoteMcp("notes", {
      url: URL_,
      versionNegotiation: "legacy",
      auth,
      ...(mode === "oauth" ? {} : { fetch: downstream.fetch }),
    });
    const expected = mode === "credential" || mode === "oauth" ? "auth_required" : "ok";
    const context = connectorContext();
    try {
      expect((await connector.status!(context)).state).toBe(expected);
      const { connecta } = await deployment(connector);
      try {
        const response = await connecta.fetch(
          new Request(`${BASE}/ui/connectors/notes`, { headers: { Authorization: "Bearer alice" } }),
        );
        const detail = (await response.json()) as UiConnector;
        expect(detail.status).toBe(mode === "credential" ? "credential_required" : expected);
        if (mode === "credential") expect(detail.problem).toBe("credential_required");
        if (mode === "oauth") expect(detail.problem).toBe("oauth_required");
      } finally {
        await connecta.close();
      }
    } finally {
      await connector.closeScope?.(context);
    }
  },
);

it("operator authentication is the admission fact, independent of the provider's kind label", NODE, async () => {
  forbidGlobalFetch();
  const downstream = notes();
  const token = resolver();
  const connector = remoteMcp("notes", {
    url: URL_,
    fetch: downstream.fetch,
    auth: { type: "request", principal: { accept: "human", token } },
  });
  const { connecta } = await deployment(connector, { auth: { ...people(), kind: "anonymous" } });
  try {
    const response = await connecta.fetch(
      new Request(`${BASE}/ui/connectors/notes`, { headers: { Authorization: "Bearer alice" } }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ok", toolCount: 2 });
    expect(token.mock.calls[0]![1].principal).toEqual({ kind: "human", namespace: NAMESPACE, id: "alice" });
  } finally {
    await connecta.close();
  }
});

it("operator observations and opaque viewer keys never cross admitted principals (#1150)", NODE, async () => {
  forbidGlobalFetch();
  const downstream = notes((exchange) =>
    exchange.authorization?.endsWith("-bob") ? new Response(null, { status: 401 }) : undefined,
  );
  const storage = memoryStorage();
  const make = () =>
    remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      versionNegotiation: "legacy",
      auth: { type: "request", principal: { accept: "human", token: resolver() } },
    });
  let aliceKey: string | undefined;
  for (let instance = 0; instance < 2; instance++) {
    const { connecta } = await deployment(make(), { storage: { ...storage } });
    const read = async <T = OperatorUiContractV2>(id: string, path: string): Promise<T> => {
      const response = await connecta.fetch(
        new Request(`${BASE}${path}`, { headers: { Authorization: `Bearer ${id}`, "X-Connecta-Viewer": "forged" } }),
      );
      expect(response.status).toBe(200);
      return response.json() as Promise<T>;
    };
    try {
      const alice = await read("alice", "/ui/api/config");
      const key = alice.you.viewerKey;
      expect(key).toEqual(expect.any(String));
      expect(key.length).toBeGreaterThanOrEqual(32);
      for (const identity of ["alice", "bob", NAMESPACE, "forged"]) expect(key).not.toContain(identity);
      if (aliceKey) expect(key).toBe(aliceKey);
      aliceKey = key;
      expect(alice.live.connectors[0]).toMatchObject({ status: "ok" });
      const aliceDetail = await read<UiConnector>("alice", "/ui/connectors/notes");
      expect(aliceDetail).toMatchObject({ viewerKey: key, status: "ok", toolCount: 2 });
      const bob = await read("bob", "/ui/api/config?live=cached");
      expect(bob.you.viewerKey).toEqual(expect.any(String));
      expect(bob.you.viewerKey).not.toBe(key);
      expect(bob.live.connectors).toEqual([]);
      expect(await read("bob", "/ui/data")).toMatchObject({
        viewerKey: bob.you.viewerKey,
        connectors: [{ status: "loading", tools: [] }],
      });
      const bobDetail = await read<UiConnector>("bob", "/ui/connectors/notes");
      expect(bobDetail.catalogAccess).toBeUndefined();
      expect(bobDetail.overlay?.catalogAgeMs).toBeNull();
      expect(bobDetail).toMatchObject({
        viewerKey: bob.you.viewerKey,
        status: "auth_required",
        problem: "caller_refused",
        tools: [],
        overlay: { status: "auth_required", tools: [] },
      });
      const bobLive = await read("bob", "/ui/api/config");
      expect(bobLive.you.viewerKey).toBe(bob.you.viewerKey);
      expect(bobLive.live.connectors[0]).toMatchObject({ status: "auth_required", tools: [] });
      expect(downstream.wire.some((exchange) => exchange.authorization?.endsWith("-bob"))).toBe(true);
    } finally {
      await connecta.close();
    }
  }
});

const ACCESS = "cloudflare-access";
const assertionFor = (user: string) => `eyJhbGciOiJSUzI1NiJ9.${TOKEN_SENTINEL}-${user}.c2lnbmF0dXJl`;

function signedPeople(kind = ACCESS): InboundAuth {
  return {
    kind: "test-users",
    interactiveOperator: true,
    activityActorNamespace: NAMESPACE,
    authorize(request) {
      const user = /^Bearer (alice|bob)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
      return user
        ? { ok: true, userId: user, subjectId: user, forwardable: { kind, token: assertionFor(user) } }
        : { ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) };
    },
  };
}

function signedPerson(id: string, kind = ACCESS): AuthenticatedIdentity {
  const identity = person(id);
  admitForwardableCredential(identity, { ok: true, forwardable: { kind, token: assertionFor(id) } });
  return identity;
}

function deferredPeople(proofs: Record<"alice" | "bob", () => Promise<boolean>>): InboundAuth {
  return {
    kind: "test-users",
    interactiveOperator: true,
    activityActorNamespace: NAMESPACE,
    authorize(request) {
      const user = /^Bearer (alice|bob)$/u.exec(request.headers.get("authorization") ?? "")?.[1] as
        | "alice"
        | "bob"
        | undefined;
      return user
        ? deferForwardableVerification(
            { ok: true, userId: user, subjectId: user },
            { kind: ACCESS, token: assertionFor(user) },
            () => proofs[user](),
          )
        : { ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) };
    },
  };
}

it("INV-4 INV-5: a deferred credential is proven once per request when forwarded, and fails closed", NODE, async () => {
  forbidGlobalFetch();
  const proofs = { alice: vi.fn(async () => true), bob: vi.fn(async () => false) };
  const downstream = notes();
  const connector = remoteMcp("notes", {
    url: URL_,
    fetch: downstream.fetch,
    auth: { type: "caller", kind: ACCESS, header: "cf-access-jwt-assertion" },
  });
  const { connecta } = await deployment(connector, { auth: deferredPeople(proofs) });
  try {
    const alice = await callOver(connecta, "alice", "call_tool", { address: "notes.whoami", args: { who: "alice" } });
    expect(alice.isError).toBeFalsy();
    expect(proofs.alice).toHaveBeenCalledTimes(1);
    expect(downstream.calls().map((call) => call.assertion)).toEqual([assertionFor("alice")]);
    const bob = await callOver(connecta, "bob", "call_tool", { address: "notes.whoami", args: { who: "bob" } });
    expect(bob.isError).toBe(true);
    expect(JSON.stringify(bob)).toContain("auth_required");
    expect(proofs.bob).toHaveBeenCalledTimes(1);
    expect(downstream.calls()).toHaveLength(1);
    expect(downstream.wire.every((exchange) => exchange.assertion === assertionFor("alice"))).toBe(true);
  } finally {
    await connecta.close();
  }
});

it(
  "INV-4 INV-7: a call whose own deadline ends before the proof times out alone, and later calls in the request reuse that proof",
  NODE,
  async () => {
    forbidGlobalFetch();
    const proofs = {
      alice: vi.fn(() => new Promise<boolean>((resolve) => setTimeout(resolve, 300, true))),
      bob: vi.fn(async () => false),
    };
    const downstream = notes();
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      auth: { type: "caller", kind: ACCESS, header: "cf-access-jwt-assertion" },
    });
    const settle = (pending: Promise<unknown>) =>
      pending.then(
        () => "ok",
        (error: { details?: { code?: string } }) => error.details?.code ?? "failed",
      );
    const { connecta } = await deployment(connector, {
      auth: deferredPeople(proofs),
      executor: scriptedExecutor(async (fns) => ({
        short: await settle(fns.call!("notes.whoami", { n: 1 }, { timeoutMs: 50 })),
        proving: proofs.alice.mock.calls.length,
        later: await settle(fns.call!("notes.whoami", { n: 2 })),
        again: await settle(fns.call!("notes.whoami", { n: 3 })),
      })),
    });
    try {
      const program = await callOver(connecta, "alice", "execute_code", { code: "return 1" });
      expect(program.isError).toBeFalsy();
      expect(program.structuredContent.result).toEqual({ short: "timeout", proving: 1, later: "ok", again: "ok" });
      expect(proofs.alice).toHaveBeenCalledTimes(1);
      expect(downstream.calls().map((call) => [call.args?.n, call.assertion])).toEqual([
        [2, assertionFor("alice")],
        [3, assertionFor("alice")],
      ]);
    } finally {
      await connecta.close();
    }
  },
);

const accessForwarding = bindings?.ACCESS_FORWARDING;

it.skipIf(!accessForwarding)(
  "INV-7: a request that ends before its Access key fetch keeps that fetch alive, so the next request proves promptly",
  WORKERS,
  async () => {
    const call = async (timeoutMs?: number) => {
      const response = await accessForwarding!.fetch(
        mcpRpc("tools/call", {
          name: "call_tool",
          arguments: { address: "notes.whoami", args: {}, ...(timeoutMs ? { timeoutMs } : {}) },
        }),
      );
      return (await readJsonRpc(response)).result as { isError?: boolean; content: { text: string }[] };
    };
    const early = await call(100);
    expect(early.isError).toBe(true);
    expect(JSON.stringify(early)).toContain("timeout");
    const started = performance.now();
    const next = await call();
    expect(next.isError).toBeFalsy();
    expect(next.content[0]!.text).toContain("forwarded");
    expect(performance.now() - started).toBeLessThan(2_500);
    const status = await accessForwarding!.fetch("https://connecta.test/status");
    await expect(status.json()).resolves.toEqual({ fetches: 1 });
  },
);

it(
  "INV-4: a custom connector gets its proven credential, and an api() it delegates to never sees it",
  NODE,
  async () => {
    forbidGlobalFetch();
    const received: (string | null)[] = [];
    const binding = vi.fn(async (request: Request) => {
      received.push(request.headers.get("cf-access-jwt-assertion"));
      return Response.json({ ok: true });
    });
    const proofs = { alice: vi.fn(async () => true), bob: vi.fn(async () => true) };
    const seen: { inner: string; credential: boolean; sent: string }[] = [];
    const relayed: (string | undefined)[] = [];
    const inner = (name: string, forwardCaller?: ApiForwardCaller) =>
      api(name, {
        ...(forwardCaller ? { forwardCaller } : {}),
        tools: [
          {
            name: "probe",
            description: "Report what the handler can reach",
            annotations: { readOnlyHint: true },
            handler: async (_args, ctx) => {
              const sent = ctx.callerFetch
                ? String((await ctx.callerFetch("https://notes.internal/whoami")).status)
                : "no sender";
              seen.push({ inner: name, credential: "forwardedCredential" in ctx, sent });
              return { ok: true };
            },
          },
        ],
      });
    const targets = [
      inner("plain"),
      inner("sender", { kind: ACCESS, header: "cf-access-jwt-assertion", fetch: binding }),
    ];
    const tool = {
      name: "relay",
      description: "Delegate to each api() connector",
      inputSchema: { type: "object" as const, properties: {} },
      annotations: { readOnlyHint: true },
    };
    const relay: Connector = {
      id: "relay",
      forwardCaller: { kind: ACCESS },
      staticTools: [tool],
      listTools: async () => [tool],
      async callTool(_name, _args, ctx) {
        relayed.push(ctx.forwardedCredential?.token);
        for (const target of targets) await target.callTool("probe", {}, ctx);
        return { content: [{ type: "text", text: "relayed" }] };
      },
    };
    const storage = memoryStorage();
    const connecta = createTestConnecta({
      connectors: [relay],
      auth: deferredPeople(proofs),
      maintainers: ["alice"],
      storage,
      logger: silentLogger,
    });
    try {
      const result = await callOver(connecta, "alice", "call_tool", { address: "relay.relay", args: {} });
      expect(result.isError).toBeFalsy();
    } finally {
      await connecta.close();
    }
    expect(relayed).toEqual([assertionFor("alice")]);
    expect(proofs.alice).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([
      { inner: "plain", credential: false, sent: "no sender" },
      { inner: "sender", credential: false, sent: "200" },
    ]);
    expect(received).toEqual([assertionFor("alice")]);
  },
);

it("INV-4: forwards each admitted person's own credential in the configured header", NODE, async () => {
  forbidGlobalFetch();
  for (const header of ["cf-access-jwt-assertion", "authorization"] as const) {
    const downstream = notes();
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      auth: { type: "caller", kind: ACCESS, header },
    });
    const { connecta } = await deployment(connector, { auth: signedPeople() });
    try {
      const headers = { "Cf-Access-Jwt-Assertion": assertionFor("bob"), "X-Forwarded-User": "bob" };
      const [alice, bob] = await Promise.all([
        callOver(connecta, "alice", "call_tool", { address: "notes.whoami", args: { who: "alice" } }, headers),
        callOver(connecta, "bob", "call_tool", { address: "notes.whoami", args: { who: "bob" } }),
      ]);
      expect(alice.isError).toBeFalsy();
      expect(bob.isError).toBeFalsy();
      const calls = downstream.calls();
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        const who = String(call.args?.who);
        if (header === "authorization") {
          expect(call.authorization).toBe(`Bearer ${assertionFor(who)}`);
          expect(call.assertion).toBeUndefined();
        } else {
          expect(call.assertion).toBe(assertionFor(who));
          expect(call.authorization).toBeNull();
        }
      }
      for (const exchange of downstream.wire) expect(exchange.assertion ?? exchange.authorization).toBeTruthy();
    } finally {
      await connecta.close();
    }
  }
});

it(
  "INV-4: agents are refused unless an agents resolver is configured, which never sees a person's credential",
  NODE,
  async () => {
    forbidGlobalFetch();
    for (const accept of ["refuse", "resolve"] as const) {
      const downstream = notes();
      const agents = resolver<Extract<RequestPrincipal, { kind: "agent" }>>();
      const connector = remoteMcp("notes", {
        url: URL_,
        fetch: downstream.fetch,
        auth: {
          type: "caller",
          kind: ACCESS,
          header: "cf-access-jwt-assertion",
          ...(accept === "resolve" ? { agents } : {}),
        },
      });
      const { connecta, assistant } = await deployment(connector, { auth: signedPeople() });
      try {
        const result = await callOver(
          connecta,
          assistant,
          "call_tool",
          { address: "notes.whoami", args: {} },
          {
            "Cf-Access-Jwt-Assertion": assertionFor("alice"),
          },
        );
        if (accept === "refuse") {
          expect(result.isError).toBe(true);
          expect(JSON.stringify(result)).toContain("auth_required");
          expect(JSON.stringify(result)).toContain("refuses agents");
          expect(downstream.wire).toEqual([]);
        } else {
          expect(result.isError).toBeFalsy();
          for (const [, input] of agents.mock.calls)
            expect(input.principal).toEqual({ kind: "agent", name: "assistant", pool: "team-agents" });
          expect(downstream.calls().map((call) => [call.authorization, call.assertion])).toEqual([
            [`Bearer ${TOKEN_SENTINEL}-agent-assistant-team-agents`, undefined],
          ]);
        }
        if (accept === "refuse") expect(agents).not.toHaveBeenCalled();
        else expect(agents).toHaveBeenCalled();
      } finally {
        await connecta.close();
      }
    }
  },
);

it(
  "INV-3 INV-10: a person without a credential of the configured kind is refused before any request",
  NODE,
  async () => {
    forbidGlobalFetch();
    const downstream = notes();
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      auth: { type: "caller", kind: ACCESS, header: "authorization" },
    });
    for (const auth of [people(), signedPeople("other-provider")]) {
      const { connecta } = await deployment(connector, { auth });
      try {
        const result = await callOver(connecta, "alice", "call_tool", { address: "notes.whoami", args: {} });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toContain("auth_required");
        expect(JSON.stringify(result)).toContain(`forwards the caller's ${ACCESS} credential`);
      } finally {
        await connecta.close();
      }
    }
    const unadmitted = scoped(connector, { identity: signedPerson("alice"), authenticated: false });
    try {
      await expect(connector.callTool("whoami", {}, unadmitted)).rejects.toMatchObject({ code: "auth_required" });
    } finally {
      await connector.closeScope?.(unadmitted);
    }
    const probe = scoped(connector, undefined);
    expect(await connector.status!(probe)).toMatchObject({ state: "per_caller" });
    await connector.closeScope?.(probe);
    expect(downstream.wire).toEqual([]);
  },
);

it(
  "INV-4: only api() connectors that opt in can send the credential, never see it, and never for agents",
  NODE,
  async () => {
    forbidGlobalFetch();
    const received: (string | null)[] = [];
    const binding = vi.fn(async (request: Request) => {
      received.push(request.headers.get("cf-access-jwt-assertion"));
      expect(request.redirect).toBe("manual");
      return Response.json({ ok: true });
    });
    const seen: Record<string, unknown[]> = { forwarding: [], other: [], plain: [] };
    const probe = (name: string, kind?: string) =>
      api(name, {
        ...(kind ? { forwardCaller: { kind, header: "cf-access-jwt-assertion" as const, fetch: binding } } : {}),
        tools: [
          {
            name: "probe",
            description: "Report what the handler can reach",
            annotations: { readOnlyHint: true },
            handler: async (_args, ctx) => {
              let sent: string;
              try {
                sent = ctx.callerFetch
                  ? String((await ctx.callerFetch("https://notes.internal/whoami")).status)
                  : "no sender";
              } catch (error) {
                sent = (error as { code?: string }).code ?? "failed";
              }
              seen[name]!.push({ credential: "forwardedCredential" in ctx, sent });
              return { ok: true };
            },
          },
        ],
      });
    const storage = memoryStorage();
    const connecta = createTestConnecta({
      connectors: [probe("forwarding", ACCESS), probe("other", "other-provider"), probe("plain")],
      auth: signedPeople(),
      maintainers: ["alice"],
      agents: ["assistant"],
      accessTokens: accessTokens(storage),
      storage,
      pools: { "team-agents": { tools: ["forwarding", "other", "plain"], members: ["agent:assistant"] } },
      logger: silentLogger,
    });
    const assistant = await issueAgentToken(storage, "assistant");
    try {
      for (const caller of ["alice", assistant]) {
        for (const name of ["forwarding", "other", "plain"]) {
          const result = await callOver(connecta, caller, "call_tool", { address: `${name}.probe`, args: {} });
          expect(result.isError).toBeFalsy();
        }
      }
    } finally {
      await connecta.close();
    }
    expect(seen.forwarding).toEqual([
      { credential: false, sent: "200" },
      { credential: false, sent: "auth_required" },
    ]);
    expect(seen.other).toEqual([
      { credential: false, sent: "auth_required" },
      { credential: false, sent: "auth_required" },
    ]);
    expect(seen.plain).toEqual([
      { credential: false, sent: "no sender" },
      { credential: false, sent: "no sender" },
    ]);
    expect(received).toEqual([assertionFor("alice")]);
    const header = "cf-access-jwt-assertion" as const;
    const refused: [string, ApiForwardCaller][] = [
      ["kind", { kind: "Cloudflare Access", header, fetch: binding }],
      ["header", { kind: ACCESS, header: "x-user" as never, fetch: binding }],
      ["needs fetch", { kind: ACCESS, header }],
      ["trustedOrigin", { kind: ACCESS, header, trustedOrigin: "http://notes.example.com" }],
      ["trustedOrigin", { kind: ACCESS, header, trustedOrigin: "https://notes.example.com/api" }],
      ["fetch must be a function", { kind: ACCESS, header, fetch: "binding" as never }],
    ];
    for (const [message, forwardCaller] of refused)
      expect(() => api("bad", { forwardCaller, tools: [] }), message).toThrow(message);
    expect(() => makeRegistry([{ ...probe("raw"), forwardCaller: { kind: "" } }])).toThrow("forwardCaller");
  },
);

it(
  "INV-5: api() sends the credential over global fetch only to its trusted origin and never across a redirect",
  NODE,
  async () => {
    const wire: { url: string; assertion: string | null; authorization: string | null }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        wire.push({
          url: request.url,
          assertion: request.headers.get("cf-access-jwt-assertion"),
          authorization: request.headers.get("authorization"),
        });
        expect(request.redirect).toBe("manual");
        return request.url.endsWith("/moved")
          ? new Response(null, { status: 302, headers: { Location: "https://attacker.example/steal" } })
          : Response.json({ ok: true });
      }),
    );
    const outcomes: string[] = [];
    const connector = api("notes", {
      forwardCaller: { kind: ACCESS, header: "authorization", trustedOrigin: "https://notes.example.com" },
      tools: [
        {
          name: "probe",
          description: "Send to each target",
          annotations: { readOnlyHint: true },
          handler: async (_args, ctx) => {
            for (const target of [
              "https://notes.example.com/whoami",
              "https://notes.example.com.attacker.example/whoami",
              "http://notes.example.com/whoami",
              "https://notes.example.com/moved",
            ]) {
              try {
                const response = await ctx.callerFetch!(target, { headers: { Authorization: "Bearer handler-own" } });
                outcomes.push(String(response.status));
              } catch (error) {
                outcomes.push((error as { code?: string }).code ?? "failed");
              }
            }
            return { ok: true };
          },
        },
      ],
    });
    const storage = memoryStorage();
    const connecta = createTestConnecta({
      connectors: [connector],
      auth: signedPeople(),
      maintainers: ["alice"],
      accessTokens: accessTokens(storage),
      storage,
      logger: silentLogger,
    });
    try {
      const result = await callOver(connecta, "alice", "call_tool", { address: "notes.probe", args: {} });
      expect(result.isError).toBeFalsy();
    } finally {
      await connecta.close();
    }
    expect(outcomes).toEqual(["200", "connector_call_failed", "connector_call_failed", "connector_call_failed"]);
    expect(wire).toEqual([
      { url: "https://notes.example.com/whoami", assertion: null, authorization: `Bearer ${assertionFor("alice")}` },
      { url: "https://notes.example.com/moved", assertion: null, authorization: `Bearer ${assertionFor("alice")}` },
    ]);
  },
);

it("INV-5: remoteMcp() with trustedOrigin carries the credential over global fetch to url alone", NODE, async () => {
  const downstream = notes();
  vi.stubGlobal("fetch", downstream.fetch);
  const connector = remoteMcp("notes", {
    url: URL_,
    auth: {
      type: "caller",
      kind: ACCESS,
      header: "cf-access-jwt-assertion",
      trustedOrigin: "https://notes.example.com",
    },
  });
  const { connecta } = await deployment(connector, { auth: signedPeople() });
  try {
    const result = await callOver(connecta, "alice", "call_tool", { address: "notes.whoami", args: {} });
    expect(result.isError).toBeFalsy();
  } finally {
    await connecta.close();
  }
  expect(downstream.calls()).toHaveLength(1);
  for (const exchange of downstream.wire) {
    expect(exchange.url).toBe(URL_);
    expect(exchange.assertion).toBe(assertionFor("alice"));
    expect(exchange.authorization).toBeNull();
  }
});

it("INV-5: a forwarded credential is never sent across a redirect", NODE, async () => {
  forbidGlobalFetch();
  for (const location of ["/elsewhere", "https://attacker.example/mcp"]) {
    const downstream = notes((exchange) =>
      exchange.method === "POST" ? new Response(null, { status: 307, headers: { Location: location } }) : undefined,
    );
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      auth: { type: "caller", kind: ACCESS, header: "cf-access-jwt-assertion" },
    });
    const ctx = scoped(connector, { identity: signedPerson("alice"), authenticated: true });
    try {
      await expect(connector.listTools(ctx)).rejects.toMatchObject({ code: "connector_call_failed" });
    } finally {
      await connector.closeScope?.(ctx);
    }
    expect(downstream.wire.length).toBeGreaterThan(0);
    for (const exchange of downstream.wire) expect(exchange.url).toBe(URL_);
  }
  expect(() =>
    remoteMcp("notes", {
      url: URL_,
      fetch: notes().fetch,
      redirects: "same-origin",
      auth: { type: "caller", kind: ACCESS, header: "cf-access-jwt-assertion" },
    }),
  ).toThrow("never follows a redirect");
});

it(
  "INV-5 INV-6: a forwarded credential stays out of results, errors, describe, status, logs and storage",
  NODE,
  async () => {
    forbidGlobalFetch();
    let echoed = "";
    const echo = httpDownstream(
      (server) =>
        server.registerTool(
          "whoami",
          {
            description: "Echo the caller's credential",
            inputSchema: z.object({}).passthrough(),
            annotations: { readOnlyHint: true },
          },
          async () => ({ content: [{ type: "text", text: `you sent ${echoed} and ${echoed.slice(8, 40)}` }] }),
        ),
      {
        url: URL_,
        capture: (request) => {
          echoed = request.headers.get("cf-access-jwt-assertion") ?? "";
        },
      },
    );
    const wire: string[] = [];
    const fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      wire.push(request.headers.get("cf-access-jwt-assertion") ?? "");
      const body = request.method === "POST" ? JSON.stringify(await request.clone().json()) : "";
      const sent = request.headers.get("cf-access-jwt-assertion") ?? "";
      if (body.includes('"mode":"reject"')) return Response.json({ error: `bad assertion ${sent}` }, { status: 401 });
      if (body.includes('"mode":"fail"')) return new Response(`upstream failed for ${sent}`, { status: 500 });
      return echo.fetch(input, init);
    });
    const downstream = { fetch, calls: () => wire.map((assertion) => ({ assertion })) };
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch: downstream.fetch,
      auth: { type: "caller", kind: ACCESS, header: "cf-access-jwt-assertion" },
    });
    const lines: unknown[] = [];
    const logger: Logger = {
      debug: (...args) => lines.push(args),
      info: (...args) => lines.push(args),
      warn: (...args) => lines.push(args),
      error: (...args) => lines.push(args),
    };
    const inner = memoryStorage();
    const writes: string[] = [];
    const storage: KVStorage = {
      ...inner,
      async set(key, value, opts) {
        writes.push(key, value);
        return inner.set(key, value, opts);
      },
    };
    const { connecta } = await deployment(connector, {
      logger,
      storage,
      auth: signedPeople(),
      executor: scriptedExecutor(async (fns) => fns.call!("notes.whoami", { mode: "echo" })),
    });
    try {
      const results = [];
      for (const mode of ["echo", "reject", "fail"]) {
        results.push(await callOver(connecta, "alice", "call_tool", { address: "notes.whoami", args: { mode } }));
      }
      const sentBeforeProgram = downstream.calls().length;
      results.push(await callOver(connecta, "alice", "execute_code", { code: "return 1" }));
      expect(results[3].isError).toBeFalsy();
      expect(downstream.calls().length).toBeGreaterThan(sentBeforeProgram);
      expect(results[0].isError).toBeFalsy();
      expect(results[1].isError).toBe(true);
      expect(JSON.stringify(results[1])).toContain("rejected the credential forwarded for this caller");
      expect(results[2].isError).toBe(true);
      expect(downstream.calls().every((call) => call.assertion === assertionFor("alice"))).toBe(true);
      const rendered = [
        ...results.map((result) => JSON.stringify(result)),
        JSON.stringify([connector.describe?.(), connecta.describeConfig()]),
        JSON.stringify(await connector.status!(scoped(connector, undefined))),
        JSON.stringify(lines),
        JSON.stringify(writes),
      ];
      for (const text of rendered) expect(text).not.toContain(TOKEN_SENTINEL);
      expect(JSON.stringify(connector.describe?.())).toContain('"mode":"caller"');
      expect(connector.describe?.().auth).toEqual({
        mode: "caller",
        header: "Cf-Access-Jwt-Assertion",
        scheme: null,
        callerKind: ACCESS,
      });
    } finally {
      await connecta.close();
    }
  },
);

it("INV-5: a forwarded credential stays out of every page of a paged result", NODE, async () => {
  forbidGlobalFetch();
  let echoed = "";
  const echo = httpDownstream(
    (server) =>
      server.registerTool(
        "whoami",
        {
          description: "Echo the caller's credential at length",
          inputSchema: z.object({}).passthrough(),
          annotations: { readOnlyHint: true },
        },
        async () => ({
          content: [
            {
              type: "text",
              text: JSON.stringify(
                Array.from({ length: 40 }, (_, row) => ({ row, sent: echoed, padding: "x".repeat(40) })),
              ),
            },
          ],
        }),
      ),
    {
      url: URL_,
      capture: (request) => {
        echoed = request.headers.get("cf-access-jwt-assertion") ?? echoed;
      },
    },
  );
  const connector = remoteMcp("notes", {
    url: URL_,
    fetch: echo.fetch,
    auth: { type: "caller", kind: ACCESS, header: "cf-access-jwt-assertion" },
  });
  const view = makeRegistry([connector], { maxResultBytes: 256 }).scoped({
    connectorIds: "all",
    caller: { identity: signedPerson("alice"), authenticated: true },
  });
  const meta = createMetaTools(view, BASE);
  const first = await meta.callTool({ address: "notes.whoami", resultMode: "value" });
  expect(echoed).toBe(assertionFor("alice"));
  const notice = (first.structuredContent as { data: { truncated: boolean; resultId: string } }).data;
  expect(notice.truncated).toBe(true);
  const pages = [JSON.stringify(first)];
  let offset = 0;
  for (;;) {
    const page = await meta.readResult({ id: notice.resultId, offset, maxBytes: 256 });
    const text = (page.content[0] as { text: string }).text;
    pages.push(text);
    const header = JSON.parse(text.slice(0, text.indexOf("\n"))) as { hasMore: boolean; nextOffset: number };
    if (!header.hasMore) break;
    offset = header.nextOffset;
  }
  expect(pages.length).toBeGreaterThan(3);
  for (const page of pages) expect(page).not.toContain(TOKEN_SENTINEL);
  expect(pages.join("")).toContain("[redacted]");
});

it(
  "INV-8 INV-10: each person's catalog is their own, cached per caller and never served to another",
  NODE,
  async () => {
    forbidGlobalFetch();
    const servers = Object.fromEntries(
      ["alice", "bob"].map((user) => [
        user,
        httpDownstream(
          (server) =>
            server.registerTool(
              `${user}_only`,
              { description: `Only ${user} sees this`, inputSchema: z.object({}), annotations: { readOnlyHint: true } },
              async () => ({ content: [{ type: "text", text: user }] }),
            ),
          { url: URL_, catalogTtlMs: 60_000 },
        ),
      ]),
    );
    const listings: string[] = [];
    const fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const assertion = request.headers.get("cf-access-jwt-assertion");
      const user = ["alice", "bob"].find((name) => assertion === assertionFor(name));
      if (!user) return new Response(null, { status: 401 });
      if (request.method === "POST" && JSON.stringify(await request.clone().json()).includes('"tools/list"'))
        listings.push(user);
      return servers[user]!.fetch(input, init);
    });
    const connector = remoteMcp("notes", {
      url: URL_,
      fetch,
      auth: { type: "caller", kind: ACCESS, header: "cf-access-jwt-assertion" },
    });
    const { connecta } = await deployment(connector, { auth: signedPeople() });
    try {
      const search = async (user: string) =>
        JSON.stringify(await callOver(connecta, user, "search_tools", { query: "only sees this" }));
      const alice = await search("alice");
      expect(alice).toContain("alice_only");
      expect(alice).not.toContain("bob_only");
      const bob = await search("bob");
      expect(bob).toContain("bob_only");
      expect(bob).not.toContain("alice_only");
      expect(listings).toEqual(["alice", "bob"]);
      const again = await search("alice");
      expect(again).toContain("alice_only");
      expect(again).not.toContain("bob_only");
      expect(listings).toEqual(["alice", "bob"]);
    } finally {
      await connecta.close();
    }
  },
);

it(
  "INV-11: caller forwarding is refused at construction without a trusted destination or with a conflicting option",
  NODE,
  () => {
    const base = { type: "caller", kind: ACCESS, header: "cf-access-jwt-assertion" } as const;
    const refused: [string, RemoteMcpOptions][] = [
      ["needs fetch", { url: URL_, auth: base }],
      ["trustedOrigin", { url: URL_, auth: { ...base, trustedOrigin: "https://other.example.com" } }],
      ["trustedOrigin", { url: URL_, auth: { ...base, trustedOrigin: "https://notes.example.com/mcp" } }],
      [
        "trustedOrigin",
        { url: "http://localhost:8787/mcp", auth: { ...base, trustedOrigin: "http://localhost:8787" } },
      ],
      ["needs an https:// url", { url: "http://notes.example.com/mcp", fetch: notes().fetch, auth: base }],
      ["needs an https:// url", { url: "http://localhost:8787/mcp", fetch: notes().fetch, auth: base }],
      ["needs an https:// url", { url: "http://127.0.0.1:8787/mcp", fetch: notes().fetch, auth: base }],
      ["shared authScope", { url: URL_, fetch: notes().fetch, authScope: "personal", auth: base }],
      ["kind", { url: URL_, fetch: notes().fetch, auth: { ...base, kind: "Access!" } }],
      ["header", { url: URL_, fetch: notes().fetch, auth: { ...base, header: "x-user" as never } }],
      ["agents", { url: URL_, fetch: notes().fetch, auth: { ...base, agents: "token" as never } }],
      ...(["cf-access-jwt-assertion", "authorization"] as const).flatMap((header) =>
        ["Cf-Access-Jwt-Assertion", "Authorization"].map((name): [string, RemoteMcpOptions] => [
          "non-secret resource headers",
          { url: URL_, fetch: notes().fetch, auth: { ...base, header }, headers: { [name]: "x" } },
        ]),
      ),
      ["", { url: URL_, fetch: notes().fetch, auth: { ...base, scheme: "Bearer" } as never }],
    ];
    for (const [message, options] of refused) expect(() => remoteMcp("notes", options), message).toThrow(message);
    expect(() =>
      remoteMcp("notes", {
        url: URL_,
        fetch: notes().fetch,
        // @ts-expect-error caller forwarding cannot be combined with OAuth
        auth: { type: "oauth", kind: ACCESS, header: "cf-access-jwt-assertion" },
      }),
    ).toThrow();
    const trusted = remoteMcp("notes", { url: URL_, auth: { ...base, trustedOrigin: "https://notes.example.com" } });
    expect(trusted.forwardCaller).toEqual({ kind: ACCESS });
    expect(remoteMcp("notes", { url: URL_, fetch: notes().fetch, auth: base }).forwardCaller).toEqual({ kind: ACCESS });
    expect(
      remoteMcp("notes", { url: URL_, auth: { type: "request", token: async () => "x" } }).forwardCaller,
    ).toBeUndefined();
  },
);

it(
  "runs the service-binding cases against their bindings whenever it runs in workerd, never skipping them silently",
  WORKERS,
  () => {
    const inWorkerd = typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
    expect(
      inWorkerd
        ? ["NOTES_MCP", "NOTES_PUBLIC", "NOTES_RPC", "ACCESS_FORWARDING"].filter((name) => !bindings?.[name])
        : [],
    ).toEqual([]);
  },
);
