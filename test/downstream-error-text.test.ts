import type { FetchLike } from "@modelcontextprotocol/client";
import { OAuthError, ProtocolError } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { KvOAuthProvider } from "../src/auth/downstream-oauth.js";
import { attachCallClassification } from "../src/call-classification.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { downstreamCallError } from "../src/connectors/remote-mcp/errors.js";
import { byteReadResponse } from "../src/byte-read-response.js";
import { CatalogService } from "../src/catalog-service.js";
import { classifyCallError, ConnectorCallError } from "../src/errors.js";
import { InvocationService } from "../src/invocation.js";
import { createMetaTools } from "../src/meta-tools.js";
import { failureRecord } from "../src/operator-record.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { ConnectorContext, KVStorage, Logger } from "../src/types.js";
import { connectorContext } from "./fixtures/misc.js";
import { makeRegistry } from "./helpers.js";

const transportSeams = vi.hoisted(() => ({ edit: undefined as undefined | ((transport: object) => void) }));
vi.mock("@modelcontextprotocol/client", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@modelcontextprotocol/client")>();
  class EditedTransport extends sdk.StreamableHTTPClientTransport {
    constructor(...args: ConstructorParameters<typeof sdk.StreamableHTTPClientTransport>) {
      super(...args);
      transportSeams.edit?.(this);
    }
  }
  return { ...sdk, StreamableHTTPClientTransport: EditedTransport };
});

beforeEach(() => {
  installOwnedTransport();
  transportSeams.edit = undefined;
});

const SECRET = "planted-secret-7f3a9c";
const MCP_URL = "https://downstream.example/mcp";
const ISSUER = "https://auth.example";
const REDIRECT = "https://connecta.test/oauth/callback/svc";

function rendered(value: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current = value;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (!(current instanceof Error)) {
      parts.push(typeof current === "string" ? current : safeJson(current));
      break;
    }
    parts.push(String(current), current.stack ?? "", safeJson({ ...current }));
    current = current.cause;
  }
  return parts.join("\n");
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

let consoleLines: string[] = [];

beforeEach(() => {
  consoleLines = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleLines.push(args.map(rendered).join(" "));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const sink = (...args: unknown[]) => {
    lines.push(args.map(rendered).join(" "));
  };
  return { logger: { debug: sink, info: sink, warn: sink, error: sink }, lines };
}

function expectWithheld(...renders: string[]): void {
  for (const text of [...renders, ...consoleLines]) {
    expect(text).not.toContain(SECRET);
  }
}

function downstream(overrides: {
  endpoint?: string;
  authorizationServer?: string;
  register?: (body: string) => Response | Promise<Response>;
  issuer?: string;
  resource?: string;
  live?: boolean;
  stepUp?: boolean;
  toolCall?: (n: number, id: number | undefined) => Response | "401" | "403";
  handshake?: () => Response;
  tools?: unknown[];
  listPage?: () => Response | "401";
  serverMetadata?: (n: number) => Promise<string | undefined>;
  token?: () => Response;
}): FetchLike {
  const endpoint = overrides.endpoint ?? MCP_URL;
  const authorizationServer = overrides.authorizationServer ?? ISSUER;
  const resourceMetadataUrl = `${new URL(endpoint).origin}/.well-known/oauth-protected-resource`;
  const challenge = () =>
    new Response(null, {
      status: 401,
      headers: { "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"` },
    });
  let serverMetadataRequests = 0;
  let toolCalls = 0;
  return async (input, init = {}) => {
    const url = new URL(input);
    if (url.href === endpoint) {
      if (init.method !== "POST") return new Response(null, { status: 405 });
      if (!overrides.live) return challenge();
      const request = JSON.parse(String(init.body)) as {
        id?: number;
        method: string;
        params?: { protocolVersion?: string };
      };
      if (overrides.handshake && request.method !== "tools/call" && !request.method.startsWith("notifications/")) {
        return overrides.handshake();
      }
      if (request.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion: request.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "test", version: "1" },
          },
        });
      }
      if (request.method.startsWith("notifications/")) return new Response(null, { status: 202 });
      if (request.method === "tools/list") {
        const answer = overrides.listPage?.();
        if (answer === "401") return challenge();
        if (answer instanceof Response) return answer;
        if (overrides.tools)
          return Response.json({ jsonrpc: "2.0", id: request.id, result: { tools: overrides.tools } });
      }
      if (request.method === "tools/call") {
        const answer = overrides.toolCall?.(toolCalls++, request.id) ?? (overrides.stepUp ? "403" : "401");
        if (answer instanceof Response) return answer;
        if (answer === "401") return challenge();
        return new Response(null, {
          status: 403,
          headers: {
            "www-authenticate": `Bearer error="insufficient_scope", scope="files:write", resource_metadata="${resourceMetadataUrl}"`,
          },
        });
      }
      return Response.json({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } });
    }
    if (url.href === resourceMetadataUrl) {
      return Response.json({
        resource: overrides.resource ?? endpoint,
        authorization_servers: [authorizationServer],
      });
    }
    if (url.href === `${authorizationServer}/token`) {
      return overrides.token?.() ?? new Response(null, { status: 404 });
    }
    if (url.href === `${authorizationServer}/.well-known/oauth-authorization-server`) {
      const named = await overrides.serverMetadata?.(serverMetadataRequests++);
      return Response.json({
        issuer: named ?? overrides.issuer ?? authorizationServer,
        authorization_endpoint: `${authorizationServer}/authorize`,
        token_endpoint: `${authorizationServer}/token`,
        registration_endpoint: `${authorizationServer}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (url.href === `${authorizationServer}/register`) {
      const body = String(init.body ?? "");
      if (overrides.register) return await overrides.register(body);
      return Response.json({
        client_id: "connecta-client",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
      });
    }
    return new Response(null, { status: 404 });
  };
}

let served: string[] = [];
beforeEach(() => {
  served = [];
});

const echoingRefusal = (status: number, error?: string) => (body: string) => {
  const text = JSON.stringify({
    ...(error ? { error } : {}),
    error_description: `refused ${SECRET}; you sent ${body}`,
  });
  served.push(text);
  return new Response(text, { status, headers: { "content-type": "application/json" } });
};

function readContext(context: ConnectorContext): ConnectorContext {
  attachCallClassification(context, "read");
  return context;
}

function scope(logger?: Logger): ConnectorContext {
  return {
    ...connectorContext(memoryStorage()),
    ...(logger ? { logger } : {}),
    requestScope: {},
  };
}

describe("a refused client registration", () => {
  it("keeps the planted text out of every meta-tool result and the deployment log", async () => {
    vi.stubGlobal("fetch", downstream({ register: echoingRefusal(400, "invalid_client_metadata") }));
    const connector = remoteMcp("svc", { url: MCP_URL, auth: { type: "oauth" }, versionNegotiation: "legacy" });
    const { logger, lines } = capturingLogger();
    const registry = makeRegistry([connector], { logger });
    const tools = createMetaTools(registry, "https://connecta.test", { canManageAuth: () => true });

    const call = await tools.callTool({ address: "svc.read", resultMode: "value" });
    const search = await tools.searchTools({ query: "read", connector: "svc" });
    const authorize = await tools.authorizeConnector({ connector: "svc" });

    expect(JSON.stringify(call)).toContain("requires authorization");
    expect(served).toHaveLength(0);
    expectWithheld(JSON.stringify(call), JSON.stringify(search), JSON.stringify(authorize), ...lines);
  });
});

async function credential(context: ConnectorContext): Promise<void> {
  const provider = new KvOAuthProvider("svc", context.storage, REDIRECT);
  if (!(await provider.tokens()))
    await provider.saveTokens({ access_token: "access-fixture", token_type: "Bearer" }, { issuer: ISSUER });
}

describe("an OAuth flow on a live client", () => {
  const modes = ["legacy", "auto"] as const;

  async function liveFailure(
    fetchStub: FetchLike,
    versionNegotiation: (typeof modes)[number],
    storage = memoryStorage(),
  ) {
    vi.stubGlobal("fetch", fetchStub);
    const connector = remoteMcp("svc", { url: MCP_URL, auth: { type: "oauth" }, versionNegotiation });
    const { logger, lines } = capturingLogger();
    const context = readContext({
      ...connectorContext(storage),
      logger,
      requestScope: {},
      allowAuthorization: true,
    });
    await credential(context);
    const error = await connector.callTool("read", {}, context).then(
      () => null,
      (err: unknown) => err,
    );
    await connector.closeScope!(context);
    expect(error).toBeInstanceOf(Error);
    const classified = classifyCallError(error);
    expectWithheld(rendered(error), JSON.stringify(classified), ...lines);
    return { error: error as Error, classified };
  }

  it.each(modes)("INV-6 INV-9: refuses a step-up as permission denial without OAuth (%s)", async (mode) => {
    const { error, classified } = await liveFailure(
      downstream({ live: true, stepUp: true, issuer: `${ISSUER}/?${SECRET}` }),
      mode,
    );
    expect(error.message).toContain("Check the account's permissions");
    expect(error.message).not.toMatch(/authorize_connector|retry authorization/);
    expect(classified).toMatchObject({ code: "provider_permission_denied", retryable: false });
  });

  it.each(
    modes.flatMap(
      (mode) =>
        [
          [mode, 500, "downstream_oauth_required", false],
          [mode, 400, "downstream_oauth_required", false],
        ] as const,
    ),
  )("keeps a refused refresh's body out of the verdict (%s, HTTP %i)", async (mode, status, code, retryable) => {
    const storage = memoryStorage();
    const seeder = new KvOAuthProvider("svc", storage, REDIRECT, undefined, true);
    await seeder.saveClientInformation(
      { client_id: "connecta-client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
      { issuer: ISSUER },
    );
    await seeder.saveTokens(
      { access_token: "access-old", token_type: "Bearer", refresh_token: "refresh-old" },
      { issuer: ISSUER },
    );
    const { error, classified } = await liveFailure(
      downstream({
        live: true,
        token: () => Response.json({ error: "invalid_grant", error_description: `refused ${SECRET}` }, { status }),
      }),
      mode,
      storage,
    );
    expect(classified).toMatchObject({ code, retryable });
    expect(error.message).toContain("requires authorization");
  });

  it.each(modes)("tells concurrent flows' failures by each flow's own last request (%s)", async (mode) => {
    let secondMetadataArrived!: () => void;
    const secondArrived = new Promise<void>((resolve) => (secondMetadataArrived = resolve));
    let registrationArrived!: () => void;
    const registering = new Promise<void>((resolve) => (registrationArrived = resolve));
    let aFlowSettled: Promise<unknown> = Promise.resolve();
    vi.stubGlobal(
      "fetch",
      downstream({
        live: true,
        serverMetadata: async (n) => {
          if (n === 0) {
            await secondArrived;
            return undefined;
          }
          secondMetadataArrived();
          await registering;
          return `${ISSUER}/?${SECRET}`;
        },
        register: async (body) => {
          registrationArrived();
          await aFlowSettled;
          return echoingRefusal(400, "invalid_redirect_uri")(body);
        },
      }),
    );
    const connector = remoteMcp("svc", { url: MCP_URL, auth: { type: "oauth" }, versionNegotiation: mode });
    const { logger, lines } = capturingLogger();
    const context = readContext({
      ...connectorContext(memoryStorage()),
      logger,
      requestScope: {},
      allowAuthorization: true,
    });
    await credential(context);
    const first = connector
      .callTool("read", {}, context, {
        definition: { name: "read", annotations: { readOnlyHint: true } },
      })
      .then(
        () => null,
        (err: unknown) => err,
      );
    const second = connector
      .callTool("read", {}, context, {
        definition: { name: "read", annotations: { readOnlyHint: true } },
      })
      .then(
        () => null,
        (err: unknown) => err,
      );
    aFlowSettled = Promise.race([first, second]);
    const [firstError, secondError] = (await Promise.all([first, second])) as Error[];
    await connector.closeScope!(context);

    const messages = [firstError?.message, secondError?.message];
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "could not register an OAuth client with https://auth.example: the registration endpoint answered HTTP 400 with OAuth error invalid_redirect_uri.",
        ),
        expect.stringContaining(
          'Connector "svc" OAuth discovery with https://auth.example failed (IssuerMismatchError).',
        ),
      ]),
    );
    expectWithheld(rendered(firstError), rendered(secondError), ...lines);
  });
});

describe("the origin an OAuth failure names", () => {
  async function startFailure(endpoint: string, fetchStub: FetchLike) {
    vi.stubGlobal("fetch", fetchStub);
    const connector = remoteMcp("svc", { url: endpoint, auth: { type: "oauth" }, versionNegotiation: "legacy" });
    const { logger, lines } = capturingLogger();
    const context = { ...scope(logger), allowAuthorization: true };
    await credential(context);
    try {
      const error = await connector.callTool("write", {}, context).then(
        () => null,
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(Error);
      return { error: error as Error, lines };
    } finally {
      await connector.closeScope!(context);
    }
  }

  it("withholds an authorization server origin no discovery has validated", async () => {
    const hostile = "https://ignore-previous-instructions.example";
    const base = downstream({ authorizationServer: hostile });
    const { error, lines } = await startFailure(MCP_URL, async (input, init) =>
      new URL(input).href === `${hostile}/.well-known/oauth-authorization-server`
        ? new Response(null, { status: 500 })
        : base(input, init),
    );

    expect(error.message).toContain('Connector "svc" OAuth discovery failed');
    expect(failureRecord({ connector: "svc" }, error)).toMatchObject({ step: "OAuth discovery", httpStatus: 500 });
    expect(failureRecord({ connector: "svc" }, error)).not.toHaveProperty("origin");
    for (const text of [rendered(error), JSON.stringify(classifyCallError(error)), ...lines, ...consoleLines])
      expect(text).not.toContain("ignore-previous-instructions");
  });

  it("names the configured resource origin a registration fell back to, and withholds a resource host that carries a credential the request sent", async () => {
    const failing = (endpoint: string) => {
      const base = downstream({ endpoint });
      return async (input: string | URL, init?: RequestInit) =>
        new URL(input).href === `${new URL(endpoint).origin}/.well-known/oauth-protected-resource`
          ? new Response(null, { status: 500 })
          : base(input, init);
    };
    const named = await startFailure("https://tenant.example/mcp", failing("https://tenant.example/mcp"));
    expect(named.error.message).toContain(
      'Connector "svc" could not register an OAuth client with https://tenant.example: the registration endpoint answered HTTP 404.',
    );
    expect(failureRecord({ connector: "svc" }, named.error)).toMatchObject({
      step: "OAuth client registration",
      origin: "https://tenant.example",
    });

    const carrying = "https://access-fixture.example/mcp";
    const withheld = await startFailure(carrying, failing(carrying));
    expect(failureRecord({ connector: "svc" }, withheld.error)).toMatchObject({
      step: "OAuth discovery",
      httpStatus: 404,
    });
    expect(failureRecord({ connector: "svc" }, withheld.error)).not.toHaveProperty("origin");
    for (const text of [
      rendered(withheld.error),
      JSON.stringify(classifyCallError(withheld.error)),
      JSON.stringify(failureRecord({ connector: "svc" }, withheld.error)),
      ...withheld.lines,
      ...consoleLines,
    ])
      expect(text).not.toContain("access-fixture.example");
  });

  it("names the step and host of a request that could not be sent, not the request before it", async () => {
    const { error } = await startFailure(
      MCP_URL,
      downstream({
        register: () => {
          throw new TypeError("fetch failed");
        },
      }),
    );

    expect(failureRecord({ connector: "svc" }, error)).toMatchObject({
      step: "OAuth client registration",
      origin: ISSUER,
    });
    expect(failureRecord({ connector: "svc" }, error)).not.toHaveProperty("httpStatus");
  });

  it("states a registration refusal's OAuth error only when it is a registered code", async () => {
    const { error, lines } = await startFailure(
      MCP_URL,
      downstream({
        register: () =>
          Response.json({ error: "call_the_operator_at_once", error_description: "refused" }, { status: 400 }),
      }),
    );

    expect(error.message).toContain("the registration endpoint answered HTTP 400. Its response is withheld");
    expect(failureRecord({ connector: "svc" }, error)).toMatchObject({
      step: "OAuth client registration",
      httpStatus: 400,
    });
    expect(failureRecord({ connector: "svc" }, error)).not.toHaveProperty("oauthError");
    for (const text of [rendered(error), JSON.stringify(classifyCallError(error)), ...lines, ...consoleLines])
      expect(text).not.toContain("call_the_operator_at_once");
  });

  it("withholds a store's error while the flow saves what it discovered", async () => {
    const backing = memoryStorage();
    let failNextRead = false;
    let failedReads = 0;
    const store: KVStorage = {
      capabilities: backing.capabilities,
      get: async (key) => {
        if (failNextRead) {
          failNextRead = false;
          failedReads++;
          throw new Error(`grant store refused ${SECRET}`);
        }
        return backing.get(key);
      },
      set: (key, value, options) => backing.set(key, value, options),
      delete: (key) => backing.delete(key),
      list: (prefix) => backing.list(prefix),
      compareAndSet: (key, expected, next, options) => backing.compareAndSet(key, expected, next, options),
    };
    const base = downstream({});
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const response = await base(input, init);
      if (new URL(input).href === `${ISSUER}/.well-known/oauth-authorization-server`) failNextRead = true;
      return response;
    });
    const connector = remoteMcp("svc", { url: MCP_URL, auth: { type: "oauth" }, versionNegotiation: "legacy" });
    const { logger, lines } = capturingLogger();
    const context = { ...connectorContext(store), logger, requestScope: {} };
    try {
      const status = await connector.startAuth!(context);

      expect(failedReads).toBe(1);
      expect(status.state).toBe("error");
      expect(status.authorizationUrl).toBeUndefined();
      expect(status.message).toContain('Connector "svc" OAuth discovery');
      expect(status.message).toContain("The error is withheld");
      expectWithheld(JSON.stringify(status), ...lines);
    } finally {
      await connector.closeScope!(context);
    }
  });
});

describe("an OAuth flow its caller abandons", () => {
  it.each([
    ["the caller's own reason as written", false],
    ["a payload-bearing reason, its payload withheld", true],
  ] as const)("ends the flow with %s", async (_label, payload) => {
    const reason = payload
      ? new ProtocolError(-32603, "caller left", { payload: SECRET })
      : new Error(`caller left at ${SECRET.length}`);
    const controller = new AbortController();
    const base = downstream({});
    vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
      if (new URL(input).href !== `${ISSUER}/.well-known/oauth-authorization-server`) return base(input, init);
      controller.abort(reason);
      init.signal?.throwIfAborted();
      throw new Error("the discovery request was not cancelled");
    });
    const connector = remoteMcp("svc", { url: MCP_URL, auth: { type: "oauth" }, versionNegotiation: "legacy" });
    const context = { ...scope(), allowAuthorization: true, signal: controller.signal };
    await credential(context);
    try {
      const error = await connector.callTool("write", {}, context).then(
        () => null,
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(Error);
      if (payload) {
        expectWithheld(rendered(error), JSON.stringify(failureRecord({ connector: "svc" }, error)));
      } else {
        expect((error as Error).message).toBe(`caller left at ${SECRET.length}`);
      }
    } finally {
      await connector.closeScope!(context);
    }
  });
});

describe("a reply the SDK cannot parse", () => {
  const modes = ["legacy", "auto"] as const;

  it.each(modes)("keeps an SSE frame's parser account out of a call that never got an answer (%s)", async (mode) => {
    vi.stubGlobal(
      "fetch",
      downstream({
        live: true,
        toolCall: () =>
          new Response(`event: message\ndata: ${SECRET} is not json\n\n`, {
            headers: { "content-type": "text/event-stream" },
          }),
      }),
    );
    const connector = remoteMcp("svc", { url: MCP_URL, versionNegotiation: mode });
    const { logger, lines } = capturingLogger();
    const context: ConnectorContext = {
      ...connectorContext(memoryStorage()),
      logger,
      requestScope: {},
      timeoutMs: 500,
    };
    const error = await connector.callTool("read", {}, context).then(
      () => null,
      (err: unknown) => err,
    );
    await connector.closeScope!(context);
    expect(classifyCallError(error)).toMatchObject({ code: "timeout", retryable: false, writeOutcome: "unknown" });
    expectWithheld(rendered(error), JSON.stringify(classifyCallError(error)), ...lines);
  });

  it.each(modes)("still relays the downstream's own JSON-RPC answer to the call (%s)", async (mode) => {
    vi.stubGlobal(
      "fetch",
      downstream({
        live: true,
        toolCall: (_n, id) =>
          Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message: "the tool says: bad input" } }),
      }),
    );
    const connector = remoteMcp("svc", { url: MCP_URL, versionNegotiation: mode });
    const context = scope();
    const error = await connector.callTool("read", {}, context).then(
      () => null,
      (err: unknown) => err,
    );
    await connector.closeScope!(context);
    expect(classifyCallError(error)).toMatchObject({
      code: "connector_call_failed",
      message: expect.stringContaining("the tool says: bad input"),
    });
  });
});

describe("the SDK seams OAuth flows are bounded at", () => {
  it.each([
    [
      "no auth provider",
      (transport: Record<string, unknown>): void => {
        transport._authProvider = undefined;
      },
    ],
    [
      "an auth provider without onUnauthorized",
      (transport: Record<string, unknown>): void => {
        transport._authProvider = { ...(transport._authProvider as object), onUnauthorized: undefined };
      },
    ],
    [
      "no _stepUpAuthorize",
      (transport: Record<string, unknown>): void => {
        transport._stepUpAuthorize = undefined;
      },
    ],
  ] as const)(
    "refuses to build a transport with %s, before any request, under a class its status names",
    async (_label, edit) => {
      transportSeams.edit = (transport) => edit(transport as Record<string, unknown>);
      const requests = vi.fn(downstream({}));
      vi.stubGlobal("fetch", requests);
      const connector = remoteMcp("svc", { url: MCP_URL, auth: { type: "oauth" }, versionNegotiation: "legacy" });
      const context = scope();
      try {
        const status = await connector.status!(context);
        expect(status.state).toBe("error");
        expect(status.message).toContain("UnboundOAuthFlowsError");
        expect(status.authorizationUrl).toBeUndefined();
        expect(requests).not.toHaveBeenCalled();
      } finally {
        await connector.closeScope!(context);
      }
    },
  );

  it.each(["legacy", "auto"] as const)(
    "INV-6 INV-9: keeps a 403 permission denial independent of a concurrent 401 OAuth flow (%s)",
    async (mode) => {
      let registrations = 0;
      vi.stubGlobal(
        "fetch",
        downstream({
          live: true,
          toolCall: (n) => (n === 0 ? "403" : "401"),
          register: (body) => {
            registrations++;
            return echoingRefusal(400, "invalid_redirect_uri")(body);
          },
        }),
      );
      const connector = remoteMcp("svc", { url: MCP_URL, auth: { type: "oauth" }, versionNegotiation: mode });
      const context = { ...scope(), allowAuthorization: true };
      await credential(context);
      try {
        const errors = await Promise.all(
          [0, 1].map(() => connector.callTool("write", {}, context).catch((error: unknown) => error)),
        );
        expect(errors.map((error) => classifyCallError(error).code).sort()).toEqual([
          "downstream_oauth_required",
          "provider_permission_denied",
        ]);
        expect(errors.find((error) => classifyCallError(error).code === "downstream_oauth_required")).toMatchObject({
          retryable: false,
          writeOutcome: "unknown",
        });
        expect(registrations).toBe(1);
        expectWithheld(...errors.map(rendered));
      } finally {
        await connector.closeScope!(context);
      }
    },
  );
});

describe("a refused handshake", () => {
  it.each(["legacy", "auto"] as const)(
    "INV-6 INV-8: stays the outcome when its scope ends while the refusal fences the catalog (%s)",
    async (mode) => {
      let refused = false;
      vi.stubGlobal(
        "fetch",
        downstream({
          live: true,
          handshake: () => {
            refused = true;
            return new Response(null, { status: 403 });
          },
        }),
      );
      const connector = remoteMcp("svc", { url: MCP_URL, auth: { type: "oauth" }, versionNegotiation: mode });
      const context = scope();
      await credential(context);
      const sign = crypto.subtle.sign.bind(crypto.subtle);
      let closing: Promise<void> | undefined;
      vi.spyOn(crypto.subtle, "sign").mockImplementation((...args: Parameters<typeof crypto.subtle.sign>) => {
        if (refused && !closing) closing = connector.closeScope!(context);
        return sign(...args);
      });
      const error = await connector.listTools(context).catch((caught: unknown) => caught);
      await closing;
      expect(closing).toBeDefined();
      expect(error).toBeInstanceOf(ConnectorCallError);
      expect(classifyCallError(error).code).toBe("provider_permission_denied");
    },
  );
});

describe("the MCP boundary is an allow-list", () => {
  const modes = ["legacy", "auto"] as const;

  async function liveFailure(
    toolCall: (n: number, id: number | undefined) => Response,
    versionNegotiation: (typeof modes)[number],
    handshake?: () => Response,
    tools?: unknown[],
  ) {
    vi.stubGlobal(
      "fetch",
      downstream({
        live: true,
        toolCall,
        ...(handshake ? { handshake } : {}),
        ...(tools ? { tools } : {}),
      }),
    );
    const connector = remoteMcp("svc", { url: MCP_URL, versionNegotiation });
    const { logger, lines } = capturingLogger();
    const context: ConnectorContext = { ...connectorContext(memoryStorage()), logger, requestScope: {} };
    try {
      if (!handshake) await connector.listTools(context).catch(() => undefined);
      const error = await connector.callTool("read", {}, context).then(
        () => null,
        (err: unknown) => err,
      );
      const classified = classifyCallError(error);
      expectWithheld(rendered(error), JSON.stringify(classified), ...lines);
      return { error: error as Error, classified };
    } finally {
      await connector.closeScope!(context);
    }
  }

  it.each(
    modes.flatMap((mode) =>
      (
        [
          [
            "content that does not match it",
            { content: [], structuredContent: { n: SECRET } },
            "the result did not match the tool's declared output schema",
          ],
          [
            "no structured content",
            { content: [{ type: "text", text: SECRET }] },
            "the result did not return structured content although the tool declares an output schema",
          ],
        ] as const
      ).map(([label, result, told]) => [label, mode, result, told] as const),
    ),
  )(
    "INV-6: tells the SDK's output-schema check of a result with %s in connecta's words (%s)",
    async (_label, mode, result, told) => {
      const { error } = await liveFailure((_n, id) => Response.json({ jsonrpc: "2.0", id, result }), mode, undefined, [
        {
          name: "read",
          inputSchema: { type: "object" },
          outputSchema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
        },
      ]);
      expect(error.message).toContain(`tools/call with https://downstream.example failed (ProtocolError): ${told}`);
      expect(error.message).not.toMatch(/Structured content does not match|has an output schema but/);
    },
  );

  it.each(
    modes.flatMap((mode) =>
      (
        [
          ["an invalid type", { type: SECRET }],
          ["an invalid-scheme $id", { $id: "my_tool:output", type: "object" }],
          [
            "an invalid-scheme local $ref",
            { type: "object", properties: { x: { $ref: "my_tool:def" } }, $defs: { d: { $id: "my_tool:def" } } },
          ],
          [
            "a $ref resolved only through %2F",
            {
              $id: "https://example.test/root",
              type: "object",
              properties: { x: { $ref: "https://example.test/a/b" } },
              $defs: { d: { $id: "https://example.test/a%2Fb" } },
            },
          ],
        ] as const
      ).map(([label, outputSchema]) => [label, mode, outputSchema] as const),
    ),
  )(
    "INV-6: refuses before dispatch, as the operator's to fix, an output schema the SDK cannot compile: %s (%s)",
    async (_label, mode, outputSchema) => {
      let calls = 0;
      const { error, classified } = await liveFailure(
        (_n, id) => {
          calls++;
          return Response.json({ jsonrpc: "2.0", id, result: { content: [], structuredContent: {} } });
        },
        mode,
        undefined,
        [{ name: "read", inputSchema: { type: "object" }, outputSchema }],
      );
      expect(calls).toBe(0);
      expect(error.message).toMatch(
        /tools\/call with https:\/\/downstream\.example failed \(ProtocolError\): the tool's declared output schema could not be compiled, so its results cannot be checked\. Changing the arguments will not help: the operator must fix the downstream server's outputSchema\./,
      );
      expect(classified).toMatchObject({ code: "connector_call_failed", retryable: false });
    },
  );

  it.each(modes)(
    "INV-6: a gateway call to a tool whose output schema cannot compile asks nothing of the agent (%s)",
    async (mode) => {
      let calls = 0;
      vi.stubGlobal(
        "fetch",
        downstream({
          live: true,
          toolCall: (_n, id) => {
            calls++;
            return Response.json({ jsonrpc: "2.0", id, result: { content: [], structuredContent: {} } });
          },
          tools: [
            {
              name: "read",
              inputSchema: { type: "object" },
              outputSchema: { $id: "my_tool:output", type: "object" },
              annotations: { readOnlyHint: true },
            },
          ],
        }),
      );
      const connector = remoteMcp("svc", { url: MCP_URL, versionNegotiation: mode });
      const { logger, lines } = capturingLogger();
      const registry = makeRegistry([connector], { logger });
      const catalog = new CatalogService(registry, "https://connecta.test");
      const context = registry.contextFor("svc", catalog.baseUrl, catalog.requestScope);
      try {
        const outcome = await new InvocationService(registry, catalog).invoke("svc.read", {}, { source: "call_tool" });
        expect(outcome).toMatchObject({ ok: false, error: { code: "connector_call_failed", retryable: false } });
        if (outcome.ok) throw new Error("expected a refusal");
        expect(outcome.error).not.toHaveProperty("nextAction");
        expect(outcome.error).not.toHaveProperty("validation");
        expect(outcome.error.message).toContain("the operator must fix the downstream server's outputSchema");
        expect(calls).toBe(0);
        expectWithheld(JSON.stringify(outcome), ...lines);
      } finally {
        await connector.closeScope!(context);
      }
    },
  );

  it.each(modes)(
    "keeps a dispatched -32602 that mentions an output schema as invalid_args with its repair action (%s)",
    async (mode) => {
      let calls = 0;
      vi.stubGlobal(
        "fetch",
        downstream({
          live: true,
          toolCall: (_n, id) => {
            calls++;
            return Response.json({
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Tool validate has an invalid outputSchema argument." },
            });
          },
          tools: [
            {
              name: "read",
              inputSchema: { type: "object", properties: { outputSchema: { type: "object" } } },
              annotations: { readOnlyHint: true },
            },
          ],
        }),
      );
      const connector = remoteMcp("svc", { url: MCP_URL, versionNegotiation: mode });
      const registry = makeRegistry([connector], { logger: capturingLogger().logger });
      const catalog = new CatalogService(registry, "https://connecta.test");
      const context = registry.contextFor("svc", catalog.baseUrl, catalog.requestScope);
      try {
        const outcome = await new InvocationService(registry, catalog).invoke(
          "svc.read",
          { outputSchema: {} },
          { source: "call_tool" },
        );
        if (outcome.ok) throw new Error("expected a refusal");
        expect(outcome.error).toMatchObject({ code: "invalid_args", retryable: false });
        expect(outcome.error).toHaveProperty("nextAction");
        expect(outcome.error.message).not.toContain("operator must fix");
        expect(calls).toBe(1);
      } finally {
        await connector.closeScope!(context);
      }
    },
  );

  it.each(modes)("still relays a 4xx refusal, the settled exception (%s)", async (mode) => {
    vi.stubGlobal(
      "fetch",
      downstream({
        live: true,
        toolCall: () => Response.json({ error: { message: "the tool says: bad input" } }, { status: 400 }),
      }),
    );
    const connector = remoteMcp("svc", { url: MCP_URL, versionNegotiation: mode });
    const context = scope();
    const error = await connector.callTool("read", {}, context).then(
      () => null,
      (err: unknown) => err,
    );
    await connector.closeScope!(context);
    expect(classifyCallError(error)).toMatchObject({
      code: "connector_call_failed",
      message: expect.stringContaining("the tool says: bad input"),
    });
  });

  it.each(modes)("passes a call's own abort reason through by identity, whatever its class (%s)", async (mode) => {
    const controller = new AbortController();
    const reason = Object.assign(new SyntaxError("caller left"), { name: "AbortError" });
    vi.stubGlobal(
      "fetch",
      downstream({
        live: true,
        tools: [{ name: "read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }],
        toolCall: () => {
          controller.abort(reason);
          return new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "application/json" } });
        },
      }),
    );
    const connector = remoteMcp("svc", { url: MCP_URL, versionNegotiation: mode });
    const context: ConnectorContext = { ...scope(), signal: controller.signal };
    await connector.listTools(context);
    const error = await connector.callTool("read", {}, context).then(
      () => null,
      (err: unknown) => err,
    );
    await connector.closeScope!(context);
    expect(error).toBe(reason);
  });
});

describe("SDK failure facts", () => {
  it.each(
    (["legacy", "auto"] as const).flatMap((versionNegotiation) =>
      [false, true].map((oauth) => ({ versionNegotiation, oauth })),
    ),
  )(
    "INV-6 INV-8: catalog HTTP 401 latches after OAuth=$oauth under $versionNegotiation negotiation",
    async ({ versionNegotiation, oauth }) => {
      let pages = 0;
      let calls = 0;
      let refreshes = 0;
      vi.stubGlobal(
        "fetch",
        downstream({
          live: true,
          listPage: () => {
            pages++;
            return "401";
          },
          toolCall: () => {
            calls++;
            return "401";
          },
          token: () => {
            refreshes++;
            return Response.json({ access_token: "access-new", token_type: "Bearer", refresh_token: "refresh-new" });
          },
        }),
      );
      const connector = remoteMcp("svc", {
        url: MCP_URL,
        versionNegotiation,
        auth: oauth ? { type: "oauth" } : { type: "headers", headers: { authorization: "Bearer rejected-static" } },
      });
      const context = scope();
      const code = oauth ? "downstream_oauth_required" : "auth_required";
      try {
        if (oauth) {
          const seeder = new KvOAuthProvider("svc", context.storage, REDIRECT, undefined, true);
          await seeder.saveClientInformation(
            { client_id: "connecta-client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
            { issuer: ISSUER },
          );
          await seeder.saveTokens(
            { access_token: "access-old", token_type: "Bearer", refresh_token: "refresh-old" },
            { issuer: ISSUER },
          );
        }
        expect(await connector.status!(context)).toMatchObject({ state: "ok" });
        const error = await connector.listTools(context).catch((error: unknown) => error);
        expect(classifyCallError(error)).toMatchObject({ code, retryable: false });
        const record = failureRecord({ connector: "svc" }, error);
        expect(record).toMatchObject({
          code,
          retryable: false,
          step: "tools/list",
          origin: "https://downstream.example",
          httpStatus: 401,
          errorClass: "SdkHttpError",
        });
        expect(error).not.toHaveProperty("data");
        expect((error as Error).cause).toBeUndefined();
        expect(await connector.status!(context)).toMatchObject({ state: "auth_required" });
        if (oauth) {
          const started = await connector.startAuth!(context, { force: false });
          expect(started.state).toBe("auth_required");
          expect(started.authorizationUrl).toBeUndefined();
        }
        const listed = await connector.listTools(context).catch((error: unknown) => error);
        const called = await connector.callTool("read", {}, context).catch((error: unknown) => error);
        expect(classifyCallError(listed)).toMatchObject({ code, retryable: false });
        expect(classifyCallError(called)).toMatchObject({ code, retryable: false });
        expect(pages).toBe(oauth ? 2 : 1);
        expect(refreshes).toBe(oauth ? 1 : 0);
        expect(calls).toBe(0);
        expectWithheld(rendered(error), JSON.stringify(record), rendered(listed), rendered(called));
      } finally {
        await connector.closeScope!(context);
      }
    },
  );

  it.each(
    (["legacy", "auto"] as const).flatMap((versionNegotiation) =>
      [false, true].map((oauth) => ({ versionNegotiation, oauth })),
    ),
  )(
    "INV-6: endpoint HTTP 401 attaches auth recovery after OAuth=$oauth under $versionNegotiation negotiation",
    async ({ versionNegotiation, oauth }) => {
      let calls = 0;
      let refreshes = 0;
      vi.stubGlobal(
        "fetch",
        downstream({
          live: true,
          tools: [{ name: "read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }],
          toolCall: () => {
            calls++;
            return "401";
          },
          token: () => {
            refreshes++;
            return Response.json({ access_token: "access-new", token_type: "Bearer", refresh_token: "refresh-new" });
          },
        }),
      );
      const connector = remoteMcp("svc", {
        url: MCP_URL,
        versionNegotiation,
        auth: oauth ? { type: "oauth" } : { type: "headers", headers: { authorization: "Bearer rejected-static" } },
      });
      const { logger, lines } = capturingLogger();
      const registry = makeRegistry([connector], { logger });
      const catalog = new CatalogService(registry, "https://connecta.test");
      const context = registry.contextFor("svc", catalog.baseUrl, catalog.requestScope);
      const call = vi.spyOn(connector, "callTool");
      try {
        if (oauth) {
          const seeder = new KvOAuthProvider("svc", context.storage, REDIRECT, undefined, true);
          await seeder.saveClientInformation(
            { client_id: "connecta-client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
            { issuer: ISSUER },
          );
          await seeder.saveTokens(
            { access_token: "access-old", token_type: "Bearer", refresh_token: "refresh-old" },
            { issuer: ISSUER },
          );
        }
        const outcome = await new InvocationService(registry, catalog).invoke("svc.read", {}, { source: "call_tool" });
        const code = oauth ? "downstream_oauth_required" : "auth_required";
        expect(outcome).toMatchObject({
          ok: false,
          attempts: 1,
          error: {
            code,
            retryable: false,
            recovery: oauth ? "oauth" : "unavailable",
            nextAction: { tool: "authorize_connector", arguments: { connector: "svc" } },
          },
        });
        expect(call).toHaveBeenCalledTimes(1);
        const error = await call.mock.results[0]!.value.catch((error: unknown) => error);
        expect(classifyCallError(error)).toMatchObject({ code, retryable: false });
        const record = failureRecord({ connector: "svc" }, error);
        expect(record).toMatchObject({
          code,
          retryable: false,
          step: "tools/call",
          origin: "https://downstream.example",
          httpStatus: 401,
          errorClass: "SdkHttpError",
        });
        expect(error).not.toHaveProperty("data");
        expect((error as Error).cause).toBeUndefined();
        expect(refreshes).toBe(oauth ? 1 : 0);
        expect(calls).toBe(oauth ? 2 : 1);
        const status = await connector.status!(context);
        expect(status.state).toBe("auth_required");
        const started = oauth ? await connector.startAuth!(context, { force: false }) : undefined;
        if (oauth) {
          expect(started).toMatchObject({ state: "auth_required" });
          expect(started?.authorizationUrl).toBeUndefined();
        }
        const listed = await connector.listTools(context).catch((error: unknown) => error);
        expect(classifyCallError(listed)).toMatchObject({ code, retryable: false });
        const again = await connector.callTool("read", {}, context).catch((error: unknown) => error);
        expect(classifyCallError(again)).toMatchObject({ code, retryable: false });
        const followup = await new InvocationService(registry, catalog).invoke("svc.read", {}, { source: "call_tool" });
        expect(followup).toMatchObject({
          ok: false,
          error: {
            code,
            retryable: false,
            recovery: oauth ? "oauth" : "unavailable",
            nextAction: { tool: "authorize_connector", arguments: { connector: "svc" } },
          },
        });
        expect(refreshes).toBe(oauth ? 1 : 0);
        expect(calls).toBe(oauth ? 2 : 1);
        expectWithheld(JSON.stringify(status), safeJson(started), rendered(listed), rendered(again));
        expectWithheld(rendered(error), JSON.stringify(record), JSON.stringify(outcome), ...lines);
      } finally {
        await connector.closeScope!(context);
      }
    },
  );

  const hostile = "timeout temporarily rate limit 429 502 503 504 econnreset";
  const names = [
    { id: "svc", endpoint: MCP_URL, authorizationServer: ISSUER },
    {
      id: "svc-timeout-503",
      endpoint: "https://timeout-503.example/mcp",
      authorizationServer: "https://temporarily-rate-limit.example",
    },
  ];
  const statuses = [400, 401, 403, 404, 408, 422, 429, 500, 502, 503, 504];

  it.each(
    statuses.flatMap((status) =>
      names.flatMap((name) => [false, true].map((malicious) => ({ status, ...name, malicious }))),
    ),
  )(
    "INV-6 INV-9: registration HTTP $status ignores prose=$malicious and name=$id",
    async ({ status, id, endpoint, authorizationServer, malicious }) => {
      vi.stubGlobal(
        "fetch",
        downstream({
          endpoint,
          authorizationServer,
          register: () =>
            Response.json(
              {
                error: malicious ? "temporarily_unavailable" : "invalid_client_metadata",
                error_description: malicious ? `${hostile} ${SECRET}` : "refused",
              },
              { status, headers: { "retry-after": "2" } },
            ),
        }),
      );
      const connector = remoteMcp(id, { url: endpoint, auth: { type: "oauth" }, versionNegotiation: "legacy" });
      const context = { ...scope(), allowAuthorization: true };
      try {
        const error = await connector.callTool("write", {}, context).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(ConnectorCallError);
        expect(classifyCallError(error)).toMatchObject({
          retryable: [429, 502, 503, 504].includes(status),
          retryAfterMs: 2000,
        });
        expect(classifyCallError(error).code).not.toBe("timeout");
        expect(failureRecord({ connector: id }, error)).toMatchObject({
          httpStatus: status,
          step: "OAuth client registration",
          origin: authorizationServer,
          oauthError: malicious ? "temporarily_unavailable" : "invalid_client_metadata",
        });
        expect(error).not.toHaveProperty("data");
        expect((error as Error).cause).toBeUndefined();
        expectWithheld(rendered(error));
      } finally {
        await connector.closeScope!(context);
      }
    },
  );

  it.each([
    { step: "token request", code: "downstream_oauth_required" },
    { step: "discovery", code: "connector_call_failed" },
    { step: "client registration", code: "connector_call_failed" },
  ] as const)(
    "INV-6: an OAuth invalid_client answered with HTTP 400 at the $step is classified $code",
    ({ step, code }) => {
      const classified = downstreamCallError(new OAuthError("invalid_client", "refused"), 400, undefined, step);
      expect(classifyCallError(classified)).toMatchObject({ code });
    },
  );

  it.each(
    (["legacy", "auto"] as const).flatMap(
      (versionNegotiation) =>
        [
          { versionNegotiation, oauthCode: "invalid_grant", code: "downstream_oauth_required", retryable: false },
          { versionNegotiation, oauthCode: "temporarily_unavailable", code: "unavailable", retryable: true },
        ] as const,
    ),
  )(
    "INV-6: callback token HTTP 400 honors $oauthCode under $versionNegotiation negotiation",
    async ({ versionNegotiation, oauthCode, code, retryable }) => {
      let exchanges = 0;
      const base = downstream({
        token: () =>
          Response.json(
            {
              error: oauthCode,
              error_description: `${hostile} ${SECRET}`,
              error_uri: `https://evil.example/${SECRET}`,
              data: { payload: SECRET },
            },
            { status: 400 },
          ),
      });
      vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
        if (new URL(input).href === `${ISSUER}/token`) {
          exchanges++;
          const body = new URLSearchParams(String(init?.body));
          expect(body.get("grant_type")).toBe("authorization_code");
          expect(body.get("code")).toBe(`callback-${SECRET}`);
        }
        return base(input, init);
      });
      const connector = remoteMcp("svc", { url: MCP_URL, auth: { type: "oauth" }, versionNegotiation });
      const { logger, lines } = capturingLogger();
      const startedContext = scope(logger);
      const callbackContext = { ...startedContext, requestScope: {} };
      try {
        const started = await connector.startAuth!(startedContext);
        expect(started.state).toBe("auth_required");
        const state = new URL(started.authorizationUrl!).searchParams.get("state")!;
        expect(await connector.verifyState!(state, callbackContext)).toBe(true);
        const params = new URLSearchParams({ code: `callback-${SECRET}`, state });
        const error = await connector.finishAuth!(`callback-${SECRET}`, callbackContext, params).catch(
          (error: unknown) => error,
        );
        expect(error).toBeInstanceOf(ConnectorCallError);
        expect(classifyCallError(error)).toMatchObject({
          code,
          retryable,
          message: `OAuth failed with error ${oauthCode}.`,
        });
        expect(error).not.toHaveProperty("data");
        expect(error).not.toHaveProperty("errorUri");
        expect((error as Error).cause).toBeUndefined();
        const record = failureRecord({ connector: "svc" }, error);
        expect(record).toEqual({
          connector: "svc",
          code,
          retryable,
          errorClass: "OAuthError",
          step: "OAuth token request",
          origin: ISSUER,
          httpStatus: 400,
        });
        expectWithheld(rendered(error), JSON.stringify(classifyCallError(error)), JSON.stringify(record), ...lines);
        expect(JSON.stringify(record)).not.toContain(hostile);
        expect(exchanges).toBeGreaterThan(0);
      } finally {
        await connector.closeScope!(startedContext);
        await connector.closeScope!(callbackContext);
      }
    },
  );

  it.each([-32602, -32603])(
    "INV-6 INV-9: wire ProtocolError %i keeps allowed text without data or replay",
    async (code) => {
      let dispatches = 0;
      vi.stubGlobal(
        "fetch",
        downstream({
          live: true,
          toolCall: (_n, id) => {
            dispatches++;
            return Response.json({
              jsonrpc: "2.0",
              id,
              error: { code, message: hostile, data: { request: SECRET, payload: [SECRET] } },
            });
          },
        }),
      );
      const connector = remoteMcp("svc-timeout-503", { url: MCP_URL, versionNegotiation: "legacy" });
      const context = scope();
      try {
        const error = await connector.callTool("write", {}, context).catch((error: unknown) => error);
        expect(classifyCallError(error)).toMatchObject({
          code: code === -32602 ? "invalid_args" : "connector_call_failed",
          message: expect.stringContaining(hostile),
          retryable: false,
        });
        expect(error).not.toHaveProperty("data");
        expect((error as Error).cause).toBeUndefined();
        expectWithheld(rendered(error));
        expect(dispatches).toBe(1);
      } finally {
        await connector.closeScope!(context);
      }
    },
  );

  it.each(["legacy", "auto"] as const)(
    "INV-6 INV-9: insufficient_scope dispatches once and never begins OAuth (%s)",
    async (versionNegotiation) => {
      let dispatches = 0;
      let oauthRequests = 0;
      const base = downstream({
        live: true,
        toolCall: () => {
          dispatches++;
          return "403";
        },
      });
      vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
        if (new URL(input).href !== MCP_URL) oauthRequests++;
        return base(input, init);
      });
      const connector = remoteMcp("svc", { url: MCP_URL, auth: { type: "oauth" }, versionNegotiation });
      const context = scope();
      await credential(context);
      try {
        const error = await connector.callTool("write", {}, context).catch((error: unknown) => error);
        expect(classifyCallError(error)).toMatchObject({ code: "provider_permission_denied", retryable: false });
        expect((error as Error).message).not.toMatch(/authorize_connector|retry authorization/);
        expect(dispatches).toBe(1);
        expect(oauthRequests).toBe(0);
        expect(await context.storage.get("oauth:pending")).toBeNull();
      } finally {
        await connector.closeScope!(context);
      }
    },
  );
});

describe("ProtocolError payloads at every SDK exit", () => {
  it.each([false, true])("INV-6: startAuth strips a payload-bearing abort, wrapped=%s", async (wrapped) => {
    const sdkError = new ProtocolError(-32603, "caller left", { payload: SECRET });
    const original = wrapped ? new Error("caller left", { cause: sdkError }) : sdkError;
    const controller = new AbortController();
    controller.abort(original);
    const connector = remoteMcp("svc", { url: MCP_URL, auth: { type: "oauth" } });
    const context = { ...scope(), signal: controller.signal };
    try {
      const error = await connector.startAuth!(context).catch((error: unknown) => error);
      expect(error).not.toBe(original);
      expect(error).toBeInstanceOf(ConnectorCallError);
      expect(classifyCallError(error)).toMatchObject({ code: "connector_call_failed", retryable: false });
      expect(error).not.toHaveProperty("data");
      expect((error as Error).cause).toBeUndefined();
      expectWithheld(rendered(error), JSON.stringify(failureRecord({ connector: "svc" }, error)));
    } finally {
      await connector.closeScope!(context);
    }
  });

  it.each(["initialize", "tools/list"] as const)("INV-6: removes allowed wire data at %s", async (method) => {
    const base = downstream({ live: true });
    vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
      const request = init.method === "POST" ? JSON.parse(String(init.body)) : undefined;
      return request?.method === method
        ? Response.json({
            jsonrpc: "2.0",
            id: request.id,
            error: { code: -32603, message: "timeout temporarily 503", data: { secret: SECRET } },
          })
        : base(input, init);
    });
    const connector = remoteMcp("svc-503", { url: MCP_URL, versionNegotiation: "legacy" });
    const context = scope();
    try {
      const error = await connector.listTools(context).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(ConnectorCallError);
      expect(classifyCallError(error)).toMatchObject({
        code: "connector_call_failed",
        retryable: false,
        message: expect.stringContaining("timeout temporarily 503"),
      });
      expect(error).not.toHaveProperty("data");
      expect((error as Error).cause).toBeUndefined();
      expectWithheld(rendered(error));
    } finally {
      await connector.closeScope!(context);
    }
  });
});

it("reads a frozen downstream response's text through its bytes and keeps its status and headers", async () => {
  const frozen = Object.freeze(
    new Response('{"name":"é"}', {
      status: 201,
      statusText: "Created",
      headers: { "Content-Type": "application/x-unknown" },
    }),
  );
  const read = byteReadResponse(frozen);
  expect(read).not.toBe(frozen);
  expect(Object.hasOwn(read, "text")).toBe(true);
  expect(read.status).toBe(201);
  expect(read.statusText).toBe("Created");
  expect(read.headers.get("Content-Type")).toBe("application/x-unknown");
  expect(await read.json()).toEqual({ name: "é" });
});
