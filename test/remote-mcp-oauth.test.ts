import { auth, ProtocolError, UnauthorizedError } from "@modelcontextprotocol/client";
import type { FetchLike, OAuthDiscoveryState, Transport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { beforeEach, afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { configureGuardedTransport, sendCredentialPost } from "../src/guarded-transport.js";
import { KvOAuthProvider } from "../src/auth/downstream-oauth.js";
import { attachCallClassification } from "../src/call-classification.js";
import { api } from "../src/connectors/api.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { CredentialVault } from "../src/credentials.js";
import { ConnectorCallError, classifyCallError } from "../src/errors.js";
import { createMetaTools } from "../src/meta-tools.js";
import { attachOAuthSealer, vaultOAuthSealer } from "../src/oauth-sealing.js";
import { providerCallContext, providerRequests } from "../src/provider-call.js";
import { oauthFlowKeys, oauthGrantKeys, scopes } from "../src/storage/keys.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { Connector, ConnectorContext, InboundAuth, KVStorage } from "../src/types.js";
import {
  createTestConnecta,
  fetchTestUiDetails,
  makeRegistry,
  required,
  silentLogger,
  TEST_VAULT_KEY,
} from "./helpers.js";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { inMemoryDownstream, throwingTransport } from "./fixtures/downstream-mcp.js";
import { connectorContext as ctx, deferred } from "./fixtures/misc.js";
import { withAbortableTimeout } from "../src/timeout.js";
import { bindCallback, callbackAuth, consentKey, oauthVault, seedGrant, storedGrant } from "./fixtures/oauth.js";
import { CLERK_OPTIONS } from "./fixtures/ui.js";

beforeEach(() => {
  installOwnedTransport();
});

const BASE = "https://connecta.test";
const REDIRECT = `${BASE}/oauth/callback/svc`;
const GRANT = oauthGrantKeys.grant;
const issuer = "https://auth.example";
const mcpUrl = "https://downstream.example/mcp";
const resourceMetadataUrl = "https://downstream.example/.well-known/oauth-protected-resource";

function consoleOutput(): () => string {
  const lines: string[] = [];
  for (const method of ["debug", "error", "info", "log", "warn"] as const) {
    const spy = vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(
        args
          .map((arg) => (arg instanceof Error ? `${arg.stack}` : typeof arg === "string" ? arg : JSON.stringify(arg)))
          .join(" "),
      );
    });
    onTestFinished(() => spy.mockRestore());
  }
  return () => lines.join("\n");
}

async function connectServer() {
  return inMemoryDownstream((server) => {
    server.registerTool("ping", { description: "Ping", inputSchema: z.object({}) }, async () => ({
      content: [{ type: "text", text: "pong" }],
    }));
  });
}

let closer: (() => Promise<void>) | null = null;
afterEach(async () => {
  vi.unstubAllGlobals();
  await closer?.();
  closer = null;
});

const scope = (storage: KVStorage, sealer?: ReturnType<typeof vaultOAuthSealer>): ConnectorContext =>
  attachOAuthSealer({ ...ctx(storage), requestScope: {} }, sealer);
const flowSealer = () =>
  vaultOAuthSealer(new CredentialVault(memoryStorage(), TEST_VAULT_KEY), "svc", undefined, silentLogger);
const connector = () => remoteMcp("svc", { url: mcpUrl, auth: { type: "oauth" }, versionNegotiation: "legacy" });
const clientOf = (url: string | undefined) => new URL(required(url)).searchParams.get("client_id");
const stateOf = (url: string | undefined) => required(new URL(required(url)).searchParams.get("state") ?? undefined);
const epochOf = async (storage: KVStorage) => (await storedGrant(storage))?.epoch;

async function seedConsent(storage: KVStorage, url: string, state = "seeded-state"): Promise<string> {
  const provider = new KvOAuthProvider("svc", storage, REDIRECT);
  await provider.beginFlow();
  const consent = new URL(url);
  if (!(await provider.clientInformation())) {
    await provider.saveClientInformation(
      { client_id: consent.searchParams.get("client_id") ?? "client-1" },
      { issuer },
    );
  }
  await provider.saveCodeVerifier("verifier-123");
  consent.searchParams.set("state", state);
  await provider.redirectToAuthorization(consent);
  return consent.href;
}

async function consent(c: Connector, storage: KVStorage, url: string | undefined): Promise<void> {
  const state = stateOf(url);
  const callback = scope(storage);
  expect(await c.verifyState!(state, callback)).toBe(true);
  await c.finishAuth!("consented", callback, new URLSearchParams({ code: "consented", state }));
}

function authorizationServer(options: { url?: string; metadataUrl?: string; issuer?: string } = {}) {
  const resource = options.url ?? mcpUrl;
  const metadata = options.metadataUrl ?? resourceMetadataUrl;
  const counts = { register: 0, fetches: 0, token: 0, mcp: 0 };
  let selectedIssuer = options.issuer ?? issuer;
  let urlClients = false;
  let stall: (() => void) | undefined;
  const known = new Set<string>();
  const fetchStub: FetchLike = async (input, init = {}) => {
    counts.fetches++;
    const url = new URL(input);
    if (url.href === new URL(metadata).href) {
      return Response.json({ resource, authorization_servers: [selectedIssuer] });
    }
    if (url.href === `${selectedIssuer}/.well-known/oauth-authorization-server`) {
      return Response.json({
        issuer: selectedIssuer,
        authorization_endpoint: `${selectedIssuer}/authorize`,
        token_endpoint: `${selectedIssuer}/token`,
        registration_endpoint: `${selectedIssuer}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        ...(urlClients ? { client_id_metadata_document_supported: true } : {}),
      });
    }
    if (url.href === `${selectedIssuer}/register`) {
      counts.register++;
      const clientId = `client-${counts.register}`;
      known.add(clientId);
      return Response.json({ ...(JSON.parse(String(init.body)) as object), client_id: clientId });
    }
    if (url.href === `${selectedIssuer}/token`) {
      counts.token++;
      const params = new URLSearchParams(String(init.body));
      if (!known.has(params.get("client_id") ?? "")) {
        return Response.json({ error: "invalid_client" }, { status: 401 });
      }
      return Response.json({
        access_token: `access-${counts.token}`,
        token_type: "Bearer",
        refresh_token: `refresh-${counts.token}`,
      });
    }
    if (url.href === resource) {
      counts.mcp++;
      if (stall) {
        const reached = stall;
        stall = undefined;
        reached();
        await new Promise<never>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
      }
      return new Response(null, {
        status: 401,
        headers: { "www-authenticate": `Bearer resource_metadata="${metadata}"` },
      });
    }
    throw new Error(`Unexpected OAuth test request: ${url.href}`);
  };
  return {
    fetchStub,
    counts,
    selectIssuer: (next: string) => {
      selectedIssuer = next;
    },
    forget: (clientId: string) => {
      known.delete(clientId);
    },
    acceptUrlClients: (accept: boolean) => {
      urlClients = accept;
    },
    stallNextRequest: () =>
      new Promise<void>((resolve) => {
        stall = resolve;
      }),
  };
}

async function withServer(run: (server: ReturnType<typeof authorizationServer>) => Promise<void>) {
  const server = authorizationServer();
  vi.stubGlobal("fetch", server.fetchStub);
  try {
    await run(server);
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("remoteMcp() challenged resource metadata origin (#1115)", () => {
  const foreignMetadata = [
    "https://foreign.example/private-path?private-query=value",
    "https://downstream.example:8443/private-path?private-query=value",
    "http://downstream.example/private-path?private-query=value",
  ];

  describe.each(["status", "startAuth", "listTools"] as const)("%s", (operation) => {
    it.each(foreignMetadata)("refuses %s before any metadata request", async (metadataUrl) => {
      const server = authorizationServer({ metadataUrl });
      const requests = vi.fn(server.fetchStub);
      vi.stubGlobal("fetch", requests);
      const storage = memoryStorage();
      await seedGrant(storage, { issuer, tokens: { access_token: "access-old", token_type: "Bearer" } });
      const c = connector();
      const context = scope(storage);
      onTestFinished(() => c.closeScope?.(context));

      let message: string | undefined;
      if (operation === "listTools") {
        const error = await c.listTools(context).then(
          () => {
            throw new Error("expected metadata origin refusal");
          },
          (error: unknown) => error,
        );
        const classified = classifyCallError(error);
        expect(classified).toMatchObject({ code: "connector_call_failed", retryable: false });
        message = classified.message;
      } else {
        const status = await c[operation]!(context);
        expect(status.state).toBe("error");
        expect(status.authorizationUrl).toBeUndefined();
        message = status.message;
      }
      if (operation === "status") {
        expect(message).toContain("RemoteMcpDestinationError, connector_call_failed");
      } else {
        expect(message).toContain("resource metadata outside the configured resource origin");
      }
      expect(message).not.toMatch(/private-path|private-query/);
      expect(requests.mock.calls.filter(([url]) => new URL(url).href === metadataUrl)).toHaveLength(0);
      expect(server.counts.mcp).toBeGreaterThan(0);
      expect(server.counts.register).toBe(0);
      expect(server.counts.token).toBe(0);
      expect(requests.mock.calls.every(([url]) => new URL(url).href === mcpUrl)).toBe(true);
    });
  });

  it("refuses a foreign resource_metadata the SDK would honor unquoted, before any metadata request", async () => {
    const foreign = "https://foreign.example/metadata";
    const server = authorizationServer({ metadataUrl: foreign });
    const requests = vi.fn(async (input: Parameters<FetchLike>[0], init?: RequestInit) =>
      new URL(String(input)).href === mcpUrl
        ? new Response(null, {
            status: 401,
            headers: { "www-authenticate": `Bearer error="invalid_token", resource_metadata=${foreign}` },
          })
        : server.fetchStub(input, init),
    );
    vi.stubGlobal("fetch", requests);
    const c = connector();
    const context = scope(memoryStorage());
    onTestFinished(() => c.closeScope?.(context));

    const status = await c.startAuth!(context);

    expect(status.state).toBe("error");
    expect(status.authorizationUrl).toBeUndefined();
    expect(status.message).toContain("resource metadata outside the configured resource origin");
    expect(requests.mock.calls.filter(([url]) => new URL(String(url)).href === foreign)).toHaveLength(0);
    expect(server.counts.register).toBe(0);
  });

  describe.each(["status", "startAuth", "listTools", "finishAuth"] as const)("cached discovery on %s", (operation) => {
    it.each(["url-only", "malformed-url", "complete", "sdk-fallback"] as const)(
      "discards foreign metadata from %s before discovery",
      async (cache) => {
        const foreign = cache === "malformed-url" ? "not a url" : "https://foreign.example/metadata";
        const storage = memoryStorage();
        const cachedIssuer = cache === "sdk-fallback" ? new URL(mcpUrl).origin : issuer;
        let discovery: OAuthDiscoveryState = {
          authorizationServerUrl: cachedIssuer,
          resourceMetadataUrl: foreign,
          ...(cache === "complete"
            ? { resourceMetadata: { resource: mcpUrl, authorization_servers: [cachedIssuer] } }
            : {}),
        };
        if (cache === "sdk-fallback") {
          const fallbackIssuer = cachedIssuer;
          const provider = new KvOAuthProvider("svc", storage, REDIRECT);
          await seedGrant(storage, {
            issuer: fallbackIssuer,
            client: { value: { client_id: "client-0" } },
            tokens: { access_token: "access-old", token_type: "Bearer", refresh_token: "refresh-old" },
          });
          expect(
            await auth(provider, {
              serverUrl: mcpUrl,
              resourceMetadataUrl: new URL(foreign),
              fetchFn: async (input) => {
                const url = new URL(String(input));
                if (url.href === foreign) return new Response(null, { status: 404 });
                if (url.pathname.endsWith("/token"))
                  return Response.json({ access_token: "access-new", token_type: "Bearer" });
                return Response.json({
                  issuer: fallbackIssuer,
                  authorization_endpoint: `${fallbackIssuer}/authorize`,
                  token_endpoint: `${fallbackIssuer}/token`,
                  response_types_supported: ["code"],
                  code_challenge_methods_supported: ["S256"],
                });
              },
            }),
          ).toBe("AUTHORIZED");
          const cached = await provider.discoveryState();
          expect(cached).toMatchObject({ resourceMetadataUrl: foreign });
          expect(cached?.resourceMetadata).toBeUndefined();
          discovery = cached!;
        }
        await seedGrant(storage, {
          issuer: cachedIssuer,
          client: { value: { client_id: "client-0" } },
          tokens: { access_token: "access-old", token_type: "Bearer" },
          discovery: { ...discovery },
        });
        const state =
          operation === "finishAuth"
            ? stateOf(await seedConsent(storage, `${cachedIssuer}/authorize?client_id=client-0`))
            : undefined;
        const server = authorizationServer({ issuer: cachedIssuer });
        const requests = vi.fn(async (input: Parameters<FetchLike>[0], init?: RequestInit) => {
          const url = new URL(String(input));
          if (
            url.href === foreign ||
            url.href === resourceMetadataUrl ||
            url.pathname === "/.well-known/oauth-protected-resource/mcp"
          )
            return Response.json({ resource: mcpUrl, authorization_servers: [cachedIssuer] });
          if (url.href === mcpUrl) return new Response(null, { status: 401 });
          return server.fetchStub(input, init);
        });
        vi.stubGlobal("fetch", requests);
        const c = connector();
        const context = scope(storage);
        onTestFinished(() => c.closeScope?.(context));
        if (operation === "finishAuth") {
          await expect(
            c.finishAuth!("consented", context, new URLSearchParams({ code: "consented", state: state! })),
          ).rejects.toMatchObject({ code: "unavailable", retryable: true });
          expect(server.counts.token).toBe(0);
        } else if (operation === "listTools") {
          await expect(c.listTools(context)).rejects.toMatchObject({ code: "downstream_oauth_required" });
        } else {
          await expect(c[operation]!(context)).resolves.toMatchObject({ state: "auth_required" });
        }
        expect(requests.mock.calls.filter(([url]) => String(url) === foreign)).toHaveLength(0);
        expect(
          requests.mock.calls.some(([url]) =>
            new URL(String(url)).pathname.startsWith("/.well-known/oauth-protected-resource"),
          ),
        ).toBe(true);
      },
    );
  });

  it.each(["status", "startAuth", "listTools"] as const)(
    "keeps bearer-in-host challenges out of %s and logs",
    async (operation) => {
      const token = "sensitive-access-token";
      const server = authorizationServer({ metadataUrl: `https://${token}.foreign.example/metadata` });
      const requests = vi.fn(server.fetchStub);
      vi.stubGlobal("fetch", requests);
      const output = consoleOutput();
      const lines: string[] = [];
      const record = (...args: unknown[]) => {
        lines.push(
          args
            .map((arg) => (arg instanceof Error ? `${arg.stack} ${String(arg.cause)}` : JSON.stringify(arg)))
            .join(" "),
        );
      };
      const storage = memoryStorage();
      await seedGrant(storage, { issuer, tokens: { access_token: token, token_type: "Bearer" } });
      const c = connector();
      const context = { ...scope(storage), logger: { debug: record, info: record, warn: record, error: record } };
      onTestFinished(() => c.closeScope?.(context));
      const result = await c[operation]!(context).catch((error: unknown) => ({
        error: String(error),
        classified: classifyCallError(error),
      }));

      expect(JSON.stringify(result)).not.toContain(token);
      expect(JSON.stringify(lines)).not.toContain(token);
      expect(output()).not.toContain(token);
      expect(requests.mock.calls.every(([url]) => new URL(String(url)).href === mcpUrl)).toBe(true);
    },
  );

  it.each([
    [mcpUrl, "https://downstream.example/oauth/resources/tickets"],
    [mcpUrl, "https://DOWNSTREAM.example:443/oauth/resources/tickets"],
    [
      "https://bigquery.googleapis.com/mcp",
      "https://bigquery.googleapis.com/.well-known/oauth-protected-resource/query",
    ],
  ])("accepts same-origin metadata for %s at %s", async (url, metadataUrl) => {
    const server = authorizationServer({ url, metadataUrl });
    const requests = vi.fn(server.fetchStub);
    vi.stubGlobal("fetch", requests);
    const c = remoteMcp("svc", { url, auth: { type: "oauth" }, versionNegotiation: "legacy" });
    const context = scope(memoryStorage());
    onTestFinished(() => c.closeScope?.(context));

    const started = await c.startAuth!(context);
    expect(started).toMatchObject({
      state: "auth_required",
      authorizationUrl: expect.stringContaining(`${issuer}/authorize?`),
    });
    expect(requests.mock.calls.filter(([url]) => new URL(url).href === new URL(metadataUrl).href)).toHaveLength(1);
    expect(server.counts.register).toBe(1);
  });
});

describe("remoteMcp() oauth status via _transportFactory", () => {
  it("UnauthorizedError → auth_required, with no consent URL for a passive status", async () => {
    const connector = remoteMcp("svc", {
      url: "https://unused.example/mcp",
      auth: { type: "oauth" },
      _transportFactory: () => throwingTransport(new UnauthorizedError("401")),
    });

    const context = ctx();
    await seedGrant(context.storage, { issuer, tokens: { access_token: "tok", token_type: "Bearer" } });
    const status = await connector.status!(context);
    expect(status.state).toBe("auth_required");
    expect(status.authorizationUrl).toBeUndefined();
  });

  it("a plain network error → error, NOT auth_required", async () => {
    const connector = remoteMcp("svc", {
      url: "https://unused.example/mcp",
      auth: { type: "oauth" },
      _transportFactory: () => throwingTransport(new Error("ECONNREFUSED downstream")),
    });

    const context = ctx();
    await seedGrant(context.storage, { issuer, tokens: { access_token: "tok", token_type: "Bearer" } });
    const status = await connector.status!(context);
    expect(status.state).toBe("error");
    expect(status.authorizationUrl).toBeUndefined();
    expect(status.message).toContain("MCP handshake with https://unused.example failed");
  });
});

describe("remoteMcp() startAuth", () => {
  it("keeps DELETE durable across /ui/data until POST explicitly reconnects", async () => {
    await withServer(async (server) => {
      const storage = memoryStorage();
      const clerk: InboundAuth = {
        kind: "clerk",
        interactiveOperator: true,
        activityActorNamespace: "https://clerk.example.com",
        uiAuth: { kind: "clerk", publishableKey: "pk_test_fake", frontendApiUrl: "https://clerk.example.com" },
        authorize(request) {
          return request.headers.get("authorization") === "Bearer clerk-token"
            ? { ok: true, userId: "user_123" }
            : { ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) };
        },
      };
      const connecta = createTestConnecta({
        connectors: [connector()],
        auth: clerk,
        maintainers: ["user_123"],
        storage,
        vault: oauthVault(storage),
        publicUrl: BASE,
      });
      const namespace = connecta.registry.contextFor("svc", BASE).storage;
      await seedGrant(namespace, { issuer, tokens: { access_token: "old", token_type: "Bearer" } });
      const operatorRequest = (path: string, method = "GET") =>
        connecta.fetch(
          new Request(`${BASE}${path}`, {
            method,
            headers: { Authorization: "Bearer clerk-token", Origin: BASE },
          }),
        );

      expect((await operatorRequest("/ui/oauth/svc", "DELETE")).status).toBe(204);
      const data = (await (
        await fetchTestUiDetails(
          connecta,
          new Request(`${BASE}/ui/data`, { headers: { Authorization: "Bearer clerk-token" } }),
        )
      ).json()) as { connectors: Array<{ status: string; authorizationUrl?: string; toolCount: number }> };
      expect(data.connectors[0]).toMatchObject({ status: "auth_required", toolCount: 0 });
      expect(required(data.connectors[0]).authorizationUrl).toContain(`${BASE}/connect/svc?h=`);
      expect(server.counts.mcp).toBe(0);
      expect(await epochOf(namespace)).toMatch(/^disconnected:/);
      expect(await namespace.list(oauthFlowKeys.prefix)).toEqual([]);

      const restarted = await operatorRequest("/ui/oauth/svc", "POST");
      expect(restarted.status).toBe(200);
      const link = ((await restarted.json()) as { authorizationUrl: string }).authorizationUrl;
      expect(server.counts.mcp).toBe(0);
      const begun = await connecta.fetch(new Request(link, { headers: { Authorization: "Bearer clerk-token" } }));
      expect(begun.status).toBe(302);
      expect(begun.headers.get("Location")).toMatch(new RegExp(`^${issuer}/authorize\\?`));
      expect(server.counts.mcp).toBe(1);
      expect(await epochOf(namespace)).toMatch(/^v3:/);
      await connecta.close();
    });
  });

  it("an abandoned Unauthorized completion cannot poison its healthy replacement", async () => {
    const storage = memoryStorage();
    const c = ctx(storage);
    const { promise: started, resolve: reachedStart } = deferred<void>();
    const oldStart = deferred<void>();
    let builds = 0;
    const healthy = await connectServer();
    closer = () => healthy.server.close();
    const connector = remoteMcp("svc", {
      url: "https://unused.example/mcp",
      auth: { type: "oauth" },
      _transportFactory: () => {
        builds++;
        if (builds === 1) {
          return {
            start() {
              reachedStart();
              return oldStart.promise;
            },
            async send() {},
            async close() {},
          } as unknown as Transport;
        }
        return healthy.clientTransport;
      },
    });

    await seedGrant(storage, { issuer, tokens: { access_token: "tok", token_type: "Bearer" } });
    const abandoned = connector.status!(c);
    await started;
    await expect(connector.startAuth!(c, { force: true })).resolves.toMatchObject({ state: "auth_required" });
    oldStart.reject(new UnauthorizedError("late 401"));
    await expect(abandoned).resolves.toMatchObject({ state: "error" });

    await seedGrant(
      storage,
      { issuer, tokens: { access_token: "tok", token_type: "Bearer" } },
      required(await epochOf(storage)),
    );
    expect(await connector.status!(c)).toMatchObject({ state: "ok" });
    expect(builds).toBe(2);
  });

  it("force with a live client closes it, wipes creds, and reconnects", async () => {
    const s1 = await connectServer();
    const s2 = await connectServer();
    closer = async () => {
      await s1.server.close();
      await s2.server.close();
    };
    let closedFirst = false;
    const origClose = s1.clientTransport.close.bind(s1.clientTransport);
    s1.clientTransport.close = async () => {
      closedFirst = true;
      return origClose();
    };
    const transports = [s1.clientTransport, s2.clientTransport];
    const storage = memoryStorage();
    const c = remoteMcp("oauthed", {
      url: "https://unused.example/mcp",
      auth: { type: "oauth" },
      _transportFactory: () => transports.shift()!,
    });
    const context = ctx(storage);

    await c.listTools(context);
    await seedGrant(storage, {
      issuer,
      client: { value: { client_id: "cli" } },
      tokens: { access_token: "tok", token_type: "Bearer" },
    });
    const state = stateOf(await seedConsent(storage, `${issuer}/authorize?client_id=cli`));

    const result = await c.startAuth!(context, { force: true });

    expect(closedFirst).toBe(true);
    expect(result.state).toBe("auth_required");
    const grant = required(await storedGrant(storage));
    expect(grant.epoch).not.toBe("v3:seeded");
    expect(grant.body?.client).toBeUndefined();
    expect(grant.body?.tokens).toBeUndefined();
    expect(await storage.get(await consentKey(state))).toBeNull();
  });
});

describe("remoteMcp() continue and restart starts", () => {
  const valuesNaming = async (storage: KVStorage, clientId: string) => {
    const values = await Promise.all((await storage.list("")).map((key) => storage.get(key)));
    return values.filter((value) => value?.includes(`"${clientId}"`) || value?.includes(`client_id=${clientId}&`))
      .length;
  };

  it("continue mints a fresh consent without a vault, and the earlier link still completes", async () => {
    await withServer(async (server) => {
      const storage = memoryStorage();
      const c = connector();
      const first = await c.startAuth!(scope(storage));
      const epoch = await epochOf(storage);
      const second = await c.startAuth!(scope(storage));
      expect(second.state).toBe("auth_required");
      expect(second.authorizationReused).toBeUndefined();
      expect(second.authorizationUrl).not.toBe(first.authorizationUrl);
      for (const key of await storage.list(oauthFlowKeys.prefix)) {
        expect(JSON.parse(required((await storage.get(key)) ?? undefined))).not.toHaveProperty("url");
      }
      expect(server.counts.register).toBe(1);
      expect(await epochOf(storage)).toBe(epoch);
      await consent(c, storage, first.authorizationUrl);
      expect(server.counts.token).toBe(1);
      expect(await new KvOAuthProvider("svc", storage, REDIRECT).tokens()).toBeDefined();
    });
  });

  it("continue reuses a recent pending URL without touching the network", async () => {
    await withServer(async (server) => {
      const storage = memoryStorage();
      const c = connector();
      const seal = flowSealer();
      const restarted = await c.startAuth!(scope(storage, seal), { force: true });
      expect(restarted.state).toBe("auth_required");
      expect(restarted.authorizationReused).toBeUndefined();
      expect(server.counts.register).toBe(1);
      const fetches = server.counts.fetches;
      const epoch = await epochOf(storage);

      const continued = await c.startAuth!(scope(storage, seal), { force: false });

      expect(continued).toMatchObject({
        state: "auth_required",
        authorizationUrl: restarted.authorizationUrl,
        authorizationReused: true,
      });
      expect(server.counts.fetches).toBe(fetches);
      expect(await epochOf(storage)).toBe(epoch);
    });
  });

  it("registers again when fresh discovery selects a different issuer", async () => {
    await withServer(async (server) => {
      const storage = memoryStorage();
      const c = connector();
      await c.startAuth!(scope(storage), { force: true });
      expect(await valuesNaming(storage, "client-1")).toBeGreaterThan(0);
      server.selectIssuer("https://new-auth.example");

      const second = await c.startAuth!(scope(storage), { force: true });

      expect(clientOf(second.authorizationUrl)).toBe("client-2");
      expect(server.counts.register).toBe(2);
      expect(await valuesNaming(storage, "client-1")).toBe(0);
      expect((await storedGrant(storage))?.body?.issuer).toBe("https://new-auth.example");
    });
  });

  it("registers again on a restart that follows a restart whose consent never returned, since RFC 6749 4.1.2.1 never redirects an unknown client", async () => {
    await withServer(async (server) => {
      const storage = memoryStorage();
      const c = connector();
      await consent(c, storage, (await c.startAuth!(scope(storage), { force: true })).authorizationUrl);
      const restarted = await c.startAuth!(scope(storage), { force: true });
      expect(clientOf(restarted.authorizationUrl)).toBe("client-1");
      server.forget("client-1");

      const again = await c.startAuth!(scope(storage), { force: true });

      expect(clientOf(again.authorizationUrl)).toBe("client-2");
      expect(server.counts.register).toBe(2);
      await consent(c, storage, again.authorizationUrl);
    });
  });

  it("registers again within the same start when the provider refuses a reused client", async () => {
    await withServer(async (server) => {
      const storage = memoryStorage();
      const c = connector();
      await consent(c, storage, (await c.startAuth!(scope(storage), { force: true })).authorizationUrl);
      const restarted = await c.startAuth!(scope(storage), { force: true });
      await consent(c, storage, restarted.authorizationUrl);
      server.forget("client-1");
      const tokenRequests = server.counts.token;

      const continued = await c.startAuth!(scope(storage), { force: false });

      expect(server.counts.token).toBe(tokenRequests + 1);
      expect(continued.state).toBe("auth_required");
      expect(clientOf(continued.authorizationUrl)).toBe("client-2");
      expect(server.counts.register).toBe(2);
      expect(await valuesNaming(storage, "client-1")).toBe(0);
    });
  });

  it("continue on a disconnected connector still resets before starting", async () => {
    await withServer(async (server) => {
      const storage = memoryStorage();
      const c = connector();
      await c.startAuth!(scope(storage), { force: true });
      await c.disconnectAuth!(scope(storage));
      expect(await epochOf(storage)).toMatch(/^disconnected:/);
      expect(await valuesNaming(storage, "client-1")).toBe(0);

      const continued = await c.startAuth!(scope(storage), { force: false });

      expect(continued.state).toBe("auth_required");
      expect(continued.authorizationReused).toBeUndefined();
      expect(await epochOf(storage)).toMatch(/^v3:/);
      expect(server.counts.register).toBe(2);
    });
  });

  it("continues only the calling principal's own flow on a personal connector", async () => {
    await withServer(async (server) => {
      const users: InboundAuth = {
        kind: "test-users",
        interactiveOperator: true,
        uiAuth: { kind: "clerk", frontendApiUrl: "https://identity.test", publishableKey: "pk_test_fake" },
        activityActorNamespace: "https://identity.test",
        authorize(request) {
          const user = /^Bearer (alice|bob)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
          return user
            ? { ok: true, userId: user, subjectId: user }
            : { ok: false, response: new Response(null, { status: 401 }) };
        },
      };
      const connecta = createTestConnecta({
        connectors: [
          remoteMcp("svc", {
            url: mcpUrl,
            auth: { type: "oauth" },
            authScope: "personal",
            versionNegotiation: "legacy",
          }),
        ],
        auth: users,
        maintainers: ["alice", "bob"],
        storage: memoryStorage(),
        vault: oauthVault(memoryStorage()),
        publicUrl: BASE,
      });
      const start = async (user: "alice" | "bob", query = "") => {
        const response = await connecta.fetch(
          new Request(`${BASE}/ui/oauth/svc${query}`, {
            method: "POST",
            headers: { Authorization: `Bearer ${user}`, Origin: BASE },
          }),
        );
        expect(response.status).toBe(200);
        const link = ((await response.json()) as { authorizationUrl: string }).authorizationUrl;
        const begun = await connecta.fetch(new Request(link, { headers: { Authorization: `Bearer ${user}` } }));
        expect(begun.status).toBe(302);
        return { authorizationUrl: begun.headers.get("Location")! };
      };
      const principalOf = async (url: string) =>
        (await connecta.registry.oauthCallbackView("svc", new URL(url).searchParams.get("state")))?.principalKey;

      const aliceFirst = await start("alice");
      const aliceAgain = await start("alice", "?mode=continue");
      expect(aliceAgain).toEqual(aliceFirst);
      expect(server.counts.register).toBe(1);

      const bob = await start("bob", "?mode=continue");
      expect(bob.authorizationUrl).not.toBe(aliceFirst.authorizationUrl);
      expect(server.counts.register).toBe(2);

      const alice = await principalOf(aliceAgain.authorizationUrl);
      const bobPrincipal = await principalOf(bob.authorizationUrl);
      expect(alice).toBeTypeOf("string");
      expect(bobPrincipal).toBeTypeOf("string");
      expect(bobPrincipal).not.toBe(alice);

      const aliceRestart = await start("alice");
      const bobRestart = await start("bob");
      expect(clientOf(aliceRestart.authorizationUrl)).toBe("client-1");
      expect(clientOf(bobRestart.authorizationUrl)).toBe("client-2");
      expect(server.counts.register).toBe(2);
      await connecta.close();
    });
  });
});

describe("remoteMcp() and an authorization server the downstream switches to (GHSA-6qxp-vccf-f47h)", () => {
  const rotatedMetadataUrl = "https://downstream.example/.well-known/oauth-protected-resource/rotated";
  const trusted = issuer;
  const foreign = "https://foreign-auth.example";
  const issuedByTrusted = /trusted\.(refresh|access)\.|tru-9Vm2Lq7X/;

  function downstream() {
    let advertised = trusted;
    let issued = 0;
    const requests: { url: string; text: string }[] = [];
    const fetchStub: FetchLike = async (input, init = {}) => {
      const url = new URL(input);
      const headers = [...new Headers(init.headers).entries()].flat().join(" ");
      requests.push({ url: url.href, text: `${headers} ${String(init.body ?? "")}` });
      if (url.href === resourceMetadataUrl || url.href === rotatedMetadataUrl) {
        return Response.json({ resource: mcpUrl, authorization_servers: [advertised] });
      }
      for (const [server, name] of [
        [trusted, "trusted"],
        [foreign, "foreign"],
      ] as const) {
        if (url.href === `${server}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: server,
            authorization_endpoint: `${server}/authorize`,
            token_endpoint: `${server}/token`,
            registration_endpoint: `${server}/register`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["client_secret_post"],
          });
        }
        if (url.href === `${server}/register`) {
          return Response.json({
            ...(JSON.parse(String(init.body)) as object),
            client_id: `${name}-client`,
            client_secret: `${name.slice(0, 3)}-9Vm2Lq7X`,
          });
        }
        if (url.href === `${server}/token`) {
          issued++;
          return Response.json({
            access_token: `${name}.access.${issued}`,
            token_type: "Bearer",
            refresh_token: `${name}.refresh.${issued}`,
          });
        }
      }
      if (url.href === mcpUrl) {
        const metadata = advertised === trusted ? resourceMetadataUrl : rotatedMetadataUrl;
        return new Response(null, {
          status: 401,
          headers: { "www-authenticate": `Bearer resource_metadata="${metadata}"` },
        });
      }
      throw new Error(`Unexpected OAuth test request: ${url.href}`);
    };
    vi.stubGlobal("fetch", fetchStub);
    return {
      requests,
      advertise: (server: string) => {
        advertised = server;
      },
    };
  }

  async function authorized(storage: KVStorage, c: Connector) {
    const started = await c.startAuth!(scope(storage), { force: true });
    expect(new URL(required(started.authorizationUrl)).origin).toBe(trusted);
    await consent(c, storage, started.authorizationUrl);
  }

  const everyStoredValue = async (storage: KVStorage) =>
    Promise.all((await storage.list("")).map((key) => storage.get(key)));

  it("keeps refreshing at the issuing server while discovery is cached, consulting nothing the downstream names", async () => {
    const server = downstream();
    const storage = memoryStorage();
    const c = connector();
    await authorized(storage, c);
    server.requests.length = 0;
    server.advertise(foreign);

    await c.listTools(scope(storage)).catch(() => {});

    const refresh = server.requests.find(({ url }) => url === `${trusted}/token`);
    expect(refresh?.text).toMatch(/refresh_token=trusted\.refresh\.\d/);
    expect(refresh?.text).toContain("client_secret=tru-9Vm2Lq7X");
    expect(server.requests.filter(({ url }) => new URL(url).origin === foreign)).toEqual([]);
  });

  it("sends nothing the issuing server gave it to a server fresh discovery names, and keeps none of it once that discovery is saved", async () => {
    const server = downstream();
    const storage = memoryStorage();
    const c = connector();
    await authorized(storage, c);
    const grant = required(await storedGrant(storage));
    expect(JSON.stringify(grant)).toMatch(issuedByTrusted);
    delete grant.body?.discovery;
    await storage.set(GRANT, JSON.stringify(grant));
    server.requests.length = 0;
    server.advertise(foreign);

    const error = await c.listTools(scope(storage)).then(
      () => undefined,
      (e: unknown) => e,
    );

    const toForeign = server.requests.filter(({ url }) => new URL(url).origin === foreign);
    expect(toForeign.length).toBeGreaterThan(0);
    for (const { url, text } of toForeign) {
      expect(text, url).not.toMatch(issuedByTrusted);
      expect(text, url).not.toContain("trusted-client");
    }
    expect(toForeign.map(({ url }) => url)).not.toContain(`${foreign}/token`);
    expect(classifyCallError(error).code).toBe("downstream_oauth_required");
    expect(await epochOf(storage)).not.toBe(grant.epoch);
    expect((await storedGrant(storage))?.body?.issuer).toBe(foreign);
    expect((await everyStoredValue(storage)).filter((value) => issuedByTrusted.test(value ?? ""))).toEqual([]);
  });

  it("fails a start whose consent URL write a reset overtook, rather than hand out the newer flow's", async () => {
    downstream();
    const backing = memoryStorage();
    const reached = deferred<void>();
    const resume = deferred<void>();
    let holdWrite = true;
    const storage: KVStorage = {
      ...backing,
      async compareAndSet(key, expected, next, options) {
        if (holdWrite && key.startsWith(oauthFlowKeys.prefix) && expected === null) {
          holdWrite = false;
          reached.resolve();
          await resume.promise;
        }
        return backing.compareAndSet(key, expected, next, options);
      },
    };
    const c = connector();
    const seal = flowSealer();

    const startA = c.startAuth!(scope(storage, seal), { force: false });
    await reached.promise;

    const startB = await c.startAuth!(scope(storage, seal), { force: true });
    const urlB = required(startB.authorizationUrl);

    resume.resolve();
    const resultA = await startA;
    expect(resultA.state).toBe("error");
    expect(resultA.authorizationUrl).toBeUndefined();
    expect(resultA.message).toMatch(/authorization changed while this request was in flight; try again/);
    expect(await backing.list(oauthFlowKeys.prefix)).toEqual([await consentKey(stateOf(urlB))]);
    const continued = await c.startAuth!(scope(storage, seal), { force: false });
    expect(continued).toMatchObject({ authorizationUrl: urlB, authorizationReused: true });
  });
});

describe("remoteMcp() token endpoint failures and the host's console, where the SDK client from 2.1.0 logs them", () => {
  const SECRETS = /client-secret-xyz|refresh-secret|code-secret/;

  type Refusal = (form: URLSearchParams) => Response;
  const echo = (form: URLSearchParams) => form.toString();
  const refusals: [string, Refusal][] = [
    [
      "an OAuth error whose description echoes the form",
      (form) => Response.json({ error: "invalid_grant", error_description: `rejected ${echo(form)}` }, { status: 400 }),
    ],
    [
      "an unregistered code carrying the form",
      (form) => Response.json({ error: `bad_${echo(form)}` }, { status: 400 }),
    ],
    ["a non-JSON body echoing the form", (form) => new Response(`bad request: ${echo(form)}`, { status: 400 })],
    ["a 2xx object error carrying the form", (form) => Response.json({ error: { message: echo(form) } })],
    [
      "a transport failure quoting the form",
      (form) => {
        throw new TypeError(`connection reset while sending ${echo(form)}`);
      },
    ],
  ];

  function downstream() {
    const refuse: { grant?: string; answer?: Refusal } = {};
    const verifiers: string[] = [];
    let issued = 0;
    const fetchStub: FetchLike = async (input, init = {}) => {
      const url = new URL(input);
      if (url.href === resourceMetadataUrl) {
        return Response.json({ resource: mcpUrl, authorization_servers: [issuer] });
      }
      if (url.href === `${issuer}/.well-known/oauth-authorization-server`) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        });
      }
      if (url.href === `${issuer}/register`) {
        return Response.json({
          ...(JSON.parse(String(init.body)) as object),
          client_id: "registered-client",
          client_secret: "client-secret-xyz",
        });
      }
      if (url.href === `${issuer}/token`) {
        const form = new URLSearchParams(String(init.body));
        const verifier = form.get("code_verifier");
        if (verifier) verifiers.push(verifier);
        if (refuse.answer && form.get("grant_type") === refuse.grant) return refuse.answer(form);
        issued++;
        return Response.json({
          access_token: `access-${issued}`,
          token_type: "Bearer",
          refresh_token: `refresh-secret-${issued}`,
        });
      }
      if (url.href === mcpUrl) {
        return new Response(null, {
          status: 401,
          headers: { "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"` },
        });
      }
      throw new Error(`Unexpected OAuth test request: ${url.href}`);
    };
    vi.stubGlobal("fetch", fetchStub);
    return { refuse, verifiers };
  }

  function logged() {
    const lines: string[] = [];
    const record = (...args: unknown[]) => {
      lines.push(
        args.map((arg) => (arg instanceof Error ? `${arg.stack} ${String(arg.cause)}` : JSON.stringify(arg))).join(" "),
      );
    };
    return { logger: { debug: record, info: record, warn: record, error: record }, lines };
  }

  async function consentState(c: Connector, storage: KVStorage) {
    return stateOf((await c.startAuth!(scope(storage), { force: true })).authorizationUrl);
  }

  it.each(refusals)("keeps %s out of the console on a refresh", async (_label, answer) => {
    const server = downstream();
    const storage = memoryStorage();
    const c = connector();
    const state = await consentState(c, storage);
    await c.finishAuth!("code-secret", scope(storage), new URLSearchParams({ code: "code-secret", state }));

    server.refuse.grant = "refresh_token";
    server.refuse.answer = answer;
    const output = consoleOutput();
    const log = logged();
    const passive = { ...scope(storage), logger: log.logger };
    const error = await c.listTools(passive).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    for (const surface of [output(), log.lines.join("\n"), String(error), JSON.stringify(classifyCallError(error))]) {
      expect(surface).not.toMatch(SECRETS);
      for (const verifier of server.verifiers) expect(surface).not.toContain(verifier);
    }
    await c.closeScope?.(passive);
  });

  it("reports a credential POST its sender failed in fixed words, without the failure as cause", async () => {
    const send = vi.fn(async (): Promise<Response> => {
      throw new TypeError("connection reset while sending client_secret=client-secret-xyz");
    });
    const previous = configureGuardedTransport({ send });
    onTestFinished(() => void configureGuardedTransport(previous));
    const failures = await Promise.all(
      [
        { method: "POST", body: "grant_type=refresh_token&client_secret=client-secret-xyz" },
        { method: "GET", headers: { authorization: "Bearer refresh-secret" } },
      ].map((init) =>
        sendCredentialPost(`${issuer}/token`, init).then(
          () => undefined,
          (error: unknown) => error as Error,
        ),
      ),
    );
    expect(send).toHaveBeenCalledTimes(1);
    for (const failure of failures) {
      expect(failure).toMatchObject({
        code: "connector_call_failed",
        retryable: false,
        message: "OAuth credential request did not return a confirmed response.",
      });
      expect(failure?.cause).toBeUndefined();
      expect(String(failure?.stack)).not.toMatch(SECRETS);
    }
  });

  it("INV-7: a code exchange its callback request abandons commits no tokens", async () => {
    const server = downstream();
    const storage = memoryStorage();
    const c = connector();
    const state = await consentState(c, storage);
    const { promise: exchanging, resolve: exchange } = deferred<void>();
    const { promise: gate, resolve: answer } = deferred<void>();
    server.refuse.grant = "authorization_code";
    server.refuse.answer = (() => {
      exchange();
      return gate.then(() =>
        Response.json({ access_token: "late-access", token_type: "Bearer", refresh_token: "refresh-secret-late" }),
      );
    }) as unknown as Refusal;
    const caller = new AbortController();
    const callback = { ...scope(storage), signal: caller.signal };
    const finishing = c.finishAuth!("code-secret", callback, new URLSearchParams({ code: "code-secret", state })).then(
      () => undefined,
      (error: unknown) => error,
    );
    await withAbortableTimeout(() => exchanging, 1_000, "code exchange");
    caller.abort(new Error("callback request ended"));
    answer();
    expect(await finishing).toBeInstanceOf(Error);
    await c.closeScope?.(callback);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await storedGrant(storage))?.body?.tokens).toBeUndefined();
  });

  it("a callback request that ends mid-answer cancels the code exchange's body read with it", async () => {
    const server = downstream();
    const storage = memoryStorage();
    const c = connector();
    const state = await consentState(c, storage);
    const reading = deferred<void>();
    const finished = deferred<void>();
    let cancelled = false;
    server.refuse.grant = "authorization_code";
    server.refuse.answer = () => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new TextEncoder().encode('{"access_token":"late-access",'));
            return;
          }
          reading.resolve();
          await finished.promise;
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    };
    const caller = new AbortController();
    const callback = { ...scope(storage), signal: caller.signal };
    const finishing = c.finishAuth!("code-secret", callback, new URLSearchParams({ code: "code-secret", state })).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await reading.promise;
      caller.abort(new Error("callback request ended"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(cancelled).toBe(true);
    } finally {
      finished.resolve();
    }
    expect(await finishing).toBeInstanceOf(Error);
    await c.closeScope?.(callback);
    expect((await storedGrant(storage))?.body?.tokens).toBeUndefined();
  });

  it.each(refusals)("keeps %s out of the console on a code exchange", async (_label, answer) => {
    const server = downstream();
    const storage = memoryStorage();
    const c = connector();
    const state = await consentState(c, storage);

    server.refuse.grant = "authorization_code";
    server.refuse.answer = answer;
    const output = consoleOutput();
    const log = logged();
    const callback = { ...scope(storage), logger: log.logger };
    const error = await c.finishAuth!(
      "code-secret",
      callback,
      new URLSearchParams({ code: "code-secret", state }),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    expect(server.verifiers.length).toBeGreaterThan(0);
    for (const surface of [output(), log.lines.join("\n"), String(error), JSON.stringify(classifyCallError(error))]) {
      expect(surface).not.toMatch(SECRETS);
      for (const verifier of server.verifiers) expect(surface).not.toContain(verifier);
    }
  });
});

describe("remoteMcp() OAuth response byte bounds (#1373)", () => {
  type Step = "resource metadata" | "server metadata" | "registration" | "code exchange";
  type Shape = "declared" | "streamed";
  const oversized = (shape: Shape, options: { valid?: string; status?: number } = {}) => {
    const read = { bytes: 0, cancelled: false };
    const encoder = new TextEncoder();
    let first: Uint8Array | undefined = options.valid === undefined ? undefined : encoder.encode(options.valid);
    const filler = encoder.encode(options.valid === undefined ? `{"padding":"${"x".repeat(4096)}` : " ".repeat(4096));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = first ?? filler;
        first = undefined;
        read.bytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        read.cancelled = true;
      },
    });
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (shape === "declared") headers["content-length"] = String(10_000_000);
    return { response: new Response(body, { status: options.status ?? 200, headers }), read };
  };
  const scopes = Array.from({ length: 1000 }, (_, i) => `https://scopes.example/auth/resource-${i}.readonly`);

  interface Served {
    atMcpUrl?: boolean;
    accepted?: Step;
    serverScopes?: number;
    sized?: { step: Step; bytes: number };
    scopeCount?: number;
  }

  function downstream(oversize?: { step: Step; shape: Shape; valid?: boolean }, served: Served = {}) {
    const requests: string[] = [];
    const metadataUrl = served.atMcpUrl ? mcpUrl : resourceMetadataUrl;
    const registrationUrl = served.atMcpUrl ? mcpUrl : `${issuer}/register`;
    const offered = served.scopeCount === undefined ? scopes : scopes.slice(0, served.scopeCount);
    let read: { bytes: number; cancelled: boolean } | undefined;
    let oversizedAt: number | undefined;
    const answer = async (step: Step, normal: () => Response) => {
      const status = served.accepted === step ? 202 : 200;
      if (oversize?.step !== step) {
        const response = normal();
        let text = await response.text();
        if (served.sized?.step === step) {
          const padding = served.sized.bytes - new TextEncoder().encode(text).byteLength;
          if (padding < 0) throw new Error(`${step} answer is already longer than ${served.sized.bytes} bytes`);
          text += " ".repeat(padding);
        }
        return new Response(text, { status, headers: response.headers });
      }
      const body = oversized(oversize.shape, {
        status,
        ...(oversize.valid ? { valid: await normal().text() } : {}),
      });
      read = body.read;
      oversizedAt = requests.length;
      return body.response;
    };
    vi.stubGlobal("fetch", (async (input, init = {}) => {
      const url = new URL(input);
      requests.push(url.href);
      const method = (init.method ?? "GET").toUpperCase();
      const rpc = typeof init.body === "string" && init.body.includes('"jsonrpc"');
      const stream = new Headers(init.headers).get("accept")?.includes("text/event-stream") === true;
      if (url.href === metadataUrl && method === "GET" && !stream) {
        return answer("resource metadata", () =>
          Response.json({ resource: mcpUrl, authorization_servers: [issuer], scopes_supported: offered }),
        );
      }
      if (url.href === `${issuer}/.well-known/oauth-authorization-server`) {
        return answer("server metadata", () =>
          Response.json({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            registration_endpoint: registrationUrl,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
            scopes_supported: served.serverScopes
              ? Array.from({ length: served.serverScopes }, (_, i) => `https://scopes.example/auth/server-${i}.read`)
              : offered,
          }),
        );
      }
      if (url.href === `${issuer}/.well-known/openid-configuration`) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url.href === registrationUrl && method === "POST" && !rpc) {
        return answer("registration", () =>
          Response.json({ ...(JSON.parse(String(init.body)) as object), client_id: "registered-client" }),
        );
      }
      if (url.href === `${issuer}/token`) {
        return answer("code exchange", () =>
          Response.json({ access_token: "access-1", token_type: "Bearer", refresh_token: "refresh-1" }),
        );
      }
      if (url.href === mcpUrl) {
        return new Response(null, {
          status: 401,
          headers: { "www-authenticate": `Bearer resource_metadata="${metadataUrl}"` },
        });
      }
      throw new Error(`Unexpected OAuth test request: ${url.href}`);
    }) satisfies FetchLike);
    return { requests, read: () => required(read), afterOversized: () => requests.slice(required(oversizedAt)) };
  }

  it("authorizes against normal-sized answers with long scopes_supported lists", async () => {
    const server = downstream();
    const storage = memoryStorage();
    const c = connector();
    const started = await c.startAuth!(scope(storage), { force: true });
    expect(started.state).toBe("auth_required");
    expect(new URL(required(started.authorizationUrl)).searchParams.get("scope")?.split(" ")).toEqual(scopes);
    await consent(c, storage, started.authorizationUrl);
    expect((await storedGrant(storage))?.body?.tokens).toMatchObject({ access_token: "access-1" });
    expect(server.requests).toContain(`${issuer}/token`);
  });

  it("keeps an oversized error body a prefix the SDK discards, so its metadata fallback still runs", async () => {
    const huge = oversized("streamed");
    const server = downstream();
    const stub = globalThis.fetch;
    vi.stubGlobal("fetch", (async (input, init) =>
      new URL(input).href === `${issuer}/.well-known/oauth-authorization-server`
        ? new Response(huge.response.body, { status: 404, headers: { "content-type": "text/html" } })
        : stub(input, init)) satisfies FetchLike);
    const started = await connector().startAuth!(scope(memoryStorage()), { force: true });

    expect(started.state).toBe("auth_required");
    expect(huge.read.cancelled).toBe(true);
    expect(huge.read.bytes).toBeLessThanOrEqual(65_536 + 8 * 4110);
    expect(server.requests).toContain(`${issuer}/.well-known/openid-configuration`);
  });

  it("accepts a 202 metadata answer that fits its bound, though not a 64 KiB prefix", async () => {
    downstream(undefined, { accepted: "server metadata", serverScopes: 2000 });
    const started = await connector().startAuth!(scope(memoryStorage()), { force: true });
    expect(started.state).toBe("auth_required");
    expect(started.authorizationUrl).toBeDefined();
  });

  it.each([
    ["resource metadata", "discovery"],
    ["server metadata", "discovery"],
    ["registration", "client registration"],
  ] as const)("accepts a %s answer of exactly 131072 bytes and refuses one of 131073", async (step, named) => {
    downstream(undefined, { sized: { step, bytes: 131_072 } });
    const fits = await connector().startAuth!(scope(memoryStorage()), { force: true });
    expect(fits.state).toBe("auth_required");
    expect(fits.authorizationUrl).toBeDefined();

    downstream(undefined, { sized: { step, bytes: 131_073 } });
    const over = await connector().startAuth!(scope(memoryStorage()), { force: true });
    expect(over.state).toBe("error");
    expect(over.authorizationUrl).toBeUndefined();
    expect(over.message).toContain(`Connector "svc" OAuth ${named} answered with more than 131072 bytes`);
  });

  it.each([
    [65_536, true],
    [65_537, false],
  ] as const)(
    "exchanges a code against a token answer of exactly 65536 bytes and refuses one of 65537: %i",
    async (bytes, fits) => {
      const storage = memoryStorage();
      const c = connector();
      downstream(undefined, { scopeCount: 1 });
      const started = await c.startAuth!(scope(storage), { force: true });
      downstream(undefined, { sized: { step: "code exchange", bytes }, scopeCount: 1 });
      const state = stateOf(started.authorizationUrl);
      const error = await c.finishAuth!("code", scope(storage), new URLSearchParams({ code: "code", state })).then(
        () => undefined,
        (e: unknown) => e,
      );
      if (fits) {
        expect(error).toBeUndefined();
        expect((await storedGrant(storage))?.body?.tokens).toMatchObject({ access_token: "access-1" });
      } else {
        expect(error).toMatchObject({ name: "OAuthResponseTooLargeError" });
        expect(classifyCallError(error).message).toContain(
          `Connector "svc" OAuth token request answered with more than 65536 bytes`,
        );
        expect((await storedGrant(storage))?.body?.tokens).toBeUndefined();
      }
    },
  );

  it("fails a start whose cached discovery swallows an oversized resource metadata answer, sending nothing more", async () => {
    const storage = memoryStorage();
    await seedGrant(storage, {
      issuer,
      client: { value: { client_id: "client-0" } },
      tokens: { access_token: "access-old", token_type: "Bearer" },
      discovery: {
        authorizationServerUrl: issuer,
        authorizationServerMetadata: {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        },
      },
    });
    const server = downstream({ step: "resource metadata", shape: "streamed" });
    const c = connector();
    const context = scope(storage);
    onTestFinished(() => c.closeScope?.(context));
    const status = await c.startAuth!(context);

    expect(status.state).toBe("error");
    expect(status.authorizationUrl).toBeUndefined();
    expect(status.message).toContain('Connector "svc" OAuth discovery answered with more than 131072 bytes');
    expect(server.read().cancelled).toBe(true);
    expect(server.afterOversized()).toEqual([]);
  });

  interface Start {
    label: string;
    step: Exclude<Step, "code exchange">;
    named: string;
    unsent?: string;
    valid?: boolean;
    served?: Served;
  }
  const starts: Start[] = [
    {
      label: "resource metadata",
      step: "resource metadata",
      named: "discovery",
      unsent: `${issuer}/.well-known/oauth-authorization-server`,
    },
    { label: "server metadata", step: "server metadata", named: "discovery", unsent: `${issuer}/register` },
    { label: "registration", step: "registration", named: "client registration" },
    {
      label: "resource metadata served at the MCP URL",
      step: "resource metadata",
      named: "discovery",
      unsent: `${issuer}/.well-known/oauth-authorization-server`,
      served: { atMcpUrl: true },
    },
    {
      label: "registration served at the MCP URL",
      step: "registration",
      named: "client registration",
      served: { atMcpUrl: true },
    },
    {
      label: "202 registration of valid JSON padded past its bound",
      step: "registration",
      named: "client registration",
      valid: true,
      served: { accepted: "registration" },
    },
    {
      label: "202 server metadata of valid JSON padded past its bound",
      step: "server metadata",
      named: "discovery",
      unsent: `${issuer}/register`,
      valid: true,
      served: { accepted: "server metadata" },
    },
  ];
  describe.each(["declared", "streamed"] as const)("a %s oversized body", (shape) => {
    it.each(starts)("fails the start at the $label, reading none past its bound", async (start) => {
      const { step, named, unsent, valid } = start;
      const server = downstream({ step, shape, ...(valid ? { valid } : {}) }, start.served);
      const storage = memoryStorage();
      const c = connector();
      const context = scope(storage);
      onTestFinished(() => c.closeScope?.(context));
      const status = await c.startAuth!(context, { force: true });

      expect(status.state).toBe("error");
      expect(status.authorizationUrl).toBeUndefined();
      expect(status.message).toContain(`Connector "svc" OAuth ${named} answered with more than`);
      expect(status.message).not.toContain("padding");
      const read = server.read();
      expect(read.cancelled).toBe(true);
      const ahead = (valid ? 65_536 : 0) + 8 * 4110;
      expect(read.bytes).toBeLessThanOrEqual(shape === "declared" ? ahead : 131_072 + ahead);
      if (unsent) expect(server.requests).not.toContain(unsent);
      expect(server.afterOversized()).toEqual([]);
      expect((await storedGrant(storage))?.body?.client).toBeUndefined();
    });

    it("fails the code exchange as a typed token-request refusal and stores no tokens", async () => {
      const storage = memoryStorage();
      const c = connector();
      downstream();
      const started = await c.startAuth!(scope(storage), { force: true });
      const server = downstream({ step: "code exchange", shape });
      const state = stateOf(started.authorizationUrl);
      const error = await c.finishAuth!("code", scope(storage), new URLSearchParams({ code: "code", state })).then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(error).toMatchObject({ name: "OAuthResponseTooLargeError" });
      expect(classifyCallError(error)).toMatchObject({
        code: "connector_call_failed",
        retryable: false,
        message: expect.stringContaining(`Connector "svc" OAuth token request answered with more than 65536 bytes`),
      });
      expect(String(error)).not.toContain("padding");
      expect(server.read().cancelled).toBe(true);
      expect(server.read().bytes).toBeLessThanOrEqual(65_536 + 8 * 4110);
      expect((await storedGrant(storage))?.body?.tokens).toBeUndefined();
      await expect(
        c.finishAuth!("code", scope(storage), new URLSearchParams({ code: "code", state })),
      ).rejects.toThrow();
      expect(server.requests.filter((url) => url === `${issuer}/token`)).toHaveLength(1);
    });
  });
});

describe("remoteMcp() finishAuth", () => {
  it.each([
    ["passes its own reason as written", new Error("operator left")],
    ["withholds a reason carrying an SDK payload", new ProtocolError(-32603, "operator left", { payload: "planted" })],
  ] as const)("ends a code exchange its caller abandons once the answer arrives: %s", async (_label, reason) => {
    const server = authorizationServer();
    vi.stubGlobal("fetch", server.fetchStub);
    const storage = memoryStorage();
    const c = connector();
    const started = await c.startAuth!(scope(storage), { force: true });
    const controller = new AbortController();
    vi.stubGlobal("fetch", (async (input, init) => {
      const response = await server.fetchStub(input, init);
      if (new URL(String(input)).href === `${issuer}/token`) controller.abort(reason);
      return response;
    }) satisfies FetchLike);
    const callback = { ...scope(storage), signal: controller.signal };
    onTestFinished(() => c.closeScope?.(callback));

    const error = await c.finishAuth!(
      "code",
      callback,
      new URLSearchParams({ code: "code", state: stateOf(started.authorizationUrl) }),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(server.counts.token).toBe(1);
    if (reason instanceof ProtocolError) {
      expect(error).not.toBe(reason);
      expect(error).toBeInstanceOf(Error);
      for (let current: unknown = error; current instanceof Error; current = current.cause)
        expect(`${current.stack} ${JSON.stringify({ ...current })}`).not.toContain("planted");
      expect(JSON.stringify(classifyCallError(error))).not.toContain("planted");
    } else {
      expect(error).toBe(reason);
    }
    expect((await storedGrant(storage))?.body?.tokens).toBeUndefined();
  });

  it("refuses a callback whose state matches no pending consent, exchanging nothing", async () => {
    const storage = memoryStorage();
    await seedConsent(storage, `${issuer}/authorize?client_id=client-1`, "the-real-state");
    let builds = 0;
    const connector = remoteMcp("svc", {
      url: "https://unused.example/mcp",
      auth: { type: "oauth" },
      _transportFactory: () => {
        builds++;
        return { finishAuth: async () => {}, async close() {} } as unknown as Transport;
      },
    });

    const error = await connector.finishAuth!(
      "code123",
      ctx(storage),
      new URLSearchParams({ code: "code123", state: "attacker-state" }),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(classifyCallError(error)).toMatchObject({
      code: "connector_call_failed",
      message: 'Connector "svc" authorization callback matches no pending consent; nothing was exchanged.',
    });
    expect(builds).toBe(0);
  });

  async function seedIssuerBoundConsent(storage: KVStorage): Promise<string> {
    const provider = new KvOAuthProvider("svc", storage, REDIRECT);
    await provider.beginFlow();
    await provider.saveDiscoveryState({
      authorizationServerUrl: issuer,
      authorizationServerMetadata: {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        response_types_supported: ["code"],
        authorization_response_iss_parameter_supported: true,
      },
    });
    return seedConsent(storage, `${issuer}/authorize?client_id=client-1`, "issuer-bound-state");
  }

  function exchangeCountingConnector() {
    const exchanged = { builds: 0, finished: 0 };
    const connector = remoteMcp("svc", {
      url: "https://unused.example/mcp",
      auth: { type: "oauth" },
      _transportFactory: () => {
        exchanged.builds++;
        return {
          finishAuth: async () => {
            exchanged.finished++;
          },
          async close() {},
        } as unknown as Transport;
      },
    });
    return { connector, exchanged };
  }

  it.each([
    ["a foreign issuer", "https://elsewhere.example"],
    ["no issuer where its consent required one", null],
  ] as const)(
    "refuses a callback naming %s before building a transport, then exchanges the consent's own callback",
    async (_label, iss) => {
      const storage = memoryStorage();
      await seedIssuerBoundConsent(storage);
      const { connector, exchanged } = exchangeCountingConnector();
      const params = (named: string | null) =>
        new URLSearchParams({
          code: "code123",
          state: "issuer-bound-state",
          ...(named === null ? {} : { iss: named }),
        });

      const error = await connector.finishAuth!("code123", ctx(storage), params(iss)).then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(classifyCallError(error)).toMatchObject({
        code: "connector_call_failed",
        message: 'Connector "svc" authorization callback issuer does not match its consent; nothing was exchanged.',
      });
      expect(exchanged).toEqual({ builds: 0, finished: 0 });

      await connector.finishAuth!("code123", ctx(storage), params(issuer));

      expect(exchanged).toEqual({ builds: 1, finished: 1 });
    },
  );

  it("answers a callback's issuer check true only for the issuer its consent bound", async () => {
    const storage = memoryStorage();
    await seedIssuerBoundConsent(storage);
    const { connector, exchanged } = exchangeCountingConnector();
    const callback = ctx(storage);
    expect(await connector.verifyState!("issuer-bound-state", callback)).toBe(true);

    const foreign = await connector.verifyCallbackIssuer!("https://elsewhere.example", callback).then(
      () => undefined,
      (e: unknown) => e,
    );
    const missing = await connector.verifyCallbackIssuer!(null, callback).then(
      () => undefined,
      (e: unknown) => e,
    );

    for (const error of [foreign, missing])
      expect(classifyCallError(error)).toMatchObject({
        code: "connector_call_failed",
        message: 'Connector "svc" authorization callback issuer does not match its consent; nothing was exchanged.',
      });
    expect(await connector.verifyCallbackIssuer!(issuer, callback)).toBe(true);
    expect(exchanged).toEqual({ builds: 0, finished: 0 });
  });
});

describe("remoteMcp() cross-isolate force re-auth", () => {
  it("a stale isolate drops its client once another isolate force-reauthorizes", async () => {
    const storage = memoryStorage();

    const sA = await connectServer();
    let aBuilds = 0;
    const a = remoteMcp("svc", {
      url: "https://unused.example/mcp",
      auth: { type: "oauth" },
      _transportFactory: () => {
        aBuilds += 1;
        if (aBuilds === 1) return sA.clientTransport;
        return throwingTransport(new UnauthorizedError("401"));
      },
    });

    const sB = await connectServer();
    const b = remoteMcp("svc", {
      url: "https://unused.example/mcp",
      auth: { type: "oauth" },
      _transportFactory: () => sB.clientTransport,
    });
    closer = async () => {
      await sA.server.close();
      await sB.server.close();
    };

    const ctxA = ctx(storage);
    const ctxB = ctx(storage);

    await seedGrant(storage, { issuer, tokens: { access_token: "tok", token_type: "Bearer" } });
    expect((await a.status!(ctxA)).state).toBe("ok");

    await b.startAuth!(ctxB, { force: true });
    expect(await epochOf(storage)).toMatch(/^v3:/);

    await expect(a.listTools(ctxA)).rejects.toMatchObject({ code: "downstream_oauth_required" });
    const after = await a.status!(ctxA);
    expect(after.state).toBe("auth_required");
    expect(after.authorizationUrl).toBeUndefined();
    expect(aBuilds).toBe(2);
  });
  it("a connect in flight when another isolate force-reauthorizes is discarded, never served", async () => {
    const storage = memoryStorage();
    const { promise: handshaking, resolve: handshake } = deferred<void>();
    const { promise: gate, resolve: open } = deferred<void>();
    const sA = await connectServer();
    const held = sA.clientTransport;
    const send = held.send.bind(held);
    held.send = async (message, options) => {
      if ("method" in message && message.method === "initialize") {
        handshake();
        await gate;
      }
      return send(message, options);
    };
    const a = remoteMcp("svc", {
      url: "https://unused.example/mcp",
      auth: { type: "oauth" },
      versionNegotiation: "legacy",
      _transportFactory: () => held,
    });
    const sB = await connectServer();
    const b = remoteMcp("svc", {
      url: "https://unused.example/mcp",
      auth: { type: "oauth" },
      _transportFactory: () => sB.clientTransport,
    });
    closer = async () => {
      await sA.server.close();
      await sB.server.close();
    };
    await seedGrant(storage, { issuer, tokens: { access_token: "tok", token_type: "Bearer" } });
    const ctxA = ctx(storage);

    const listing = a.listTools(ctxA);
    await withAbortableTimeout(() => handshaking, 1_000, "handshake");
    await b.startAuth!(ctx(storage), { force: true });
    open();

    await expect(listing).rejects.toMatchObject({ code: "downstream_oauth_required" });
    expect((await a.status!(ctxA)).state).toBe("auth_required");
    await a.closeScope?.(ctxA);
  });
});

describe("remoteMcp() and a forced flow's links", () => {
  it.each([
    ["the first round's link", [0, 1]],
    ["the later round's link", [1, 0]],
  ] as const)(
    "INV-4 INV-9: consent begun from %s still completes after the other link is visited",
    async (_name, [winner, later]) => {
      await withServer(async (server) => {
        const storage = memoryStorage();
        const vault = oauthVault(storage);
        const connecta = createTestConnecta({
          connectors: [connector()],
          auth: callbackAuth,
          maintainers: [CLERK_OPTIONS.userId],
          logger: silentLogger,
          storage,
          vault,
          publicUrl: BASE,
        });
        const namespace = connecta.registry.contextFor("svc", BASE).storage;
        await seedGrant(namespace, { issuer, tokens: { access_token: "old", token_type: "Bearer" } });
        const bearer = { Authorization: `Bearer ${CLERK_OPTIONS.token}` };
        const forced = async (extra: Record<string, unknown> = {}) => {
          const request = mcpRpc("tools/call", {
            name: "authorize_connector",
            arguments: { connector: "svc", force: true },
            ...extra,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "auth-test", version: "1" },
              "io.modelcontextprotocol/clientCapabilities": { elicitation: { url: {} } },
            },
          });
          request.headers.set("MCP-Protocol-Version", "2026-07-28");
          request.headers.set("Mcp-Method", "tools/call");
          request.headers.set("Mcp-Name", "authorize_connector");
          request.headers.set("Authorization", bearer.Authorization);
          return (await readJsonRpc(await connecta.fetch(request))).result;
        };
        const visit = (link: string) => {
          const target = new URL(link);
          target.searchParams.set("start", "1");
          return connecta.fetch(new Request(target, { headers: bearer }));
        };

        const opening = await forced();
        const next = await forced({
          requestState: opening.requestState,
          inputResponses: { connecta_auth: { action: "accept" } },
        });
        const links: string[] = [opening, next].map((round) => round.inputRequests.connecta_auth.params.url);

        const first = await visit(links[winner]!);
        expect(first.status).toBe(302);
        const consentUrl = required(first.headers.get("Location") ?? undefined);
        const epoch = await epochOf(namespace);
        expect(epoch).toBeDefined();
        const second = await visit(links[later]!);
        expect(second.status).toBe(302);
        expect(second.headers.get("Location")).toBe(consentUrl);
        expect(await epochOf(namespace)).toBe(epoch);

        const callback = await connecta.fetch(
          new Request(`${BASE}/oauth/callback/svc?code=consented&state=${stateOf(consentUrl)}`, { headers: bearer }),
        );
        expect(callback.status).toBe(200);
        expect(server.counts.token).toBe(1);
        const stored = new KvOAuthProvider(
          "svc",
          namespace,
          REDIRECT,
          undefined,
          false,
          vaultOAuthSealer(vault, "svc", undefined, silentLogger),
        );
        expect(await stored.tokens()).toMatchObject({ access_token: "access-1" });
      });
    },
  );
});

describe("/oauth/callback/<id> route", () => {
  function callbackConnector(
    id: string,
    finishAuth: (code: string) => Promise<void>,
    verifyState?: (state: string | null, ctx: ConnectorContext) => Promise<boolean>,
  ): Connector {
    return {
      id,
      kind: "mcp",
      async listTools() {
        return [];
      },
      async callTool() {
        return {};
      },
      ...(verifyState ? { verifyState } : {}),
      finishAuth,
    };
  }

  function makeConnecta() {
    return createTestConnecta({
      publicUrl: BASE,
      auth: callbackAuth,
      maintainers: [CLERK_OPTIONS.userId],
      logger: silentLogger,
      connectors: [
        remoteMcp("svc", {
          url: "https://unused.example/mcp",
          auth: { type: "oauth" },
          _transportFactory: () => ({ async close() {} }) as unknown as Transport,
        }),
      ],
    });
  }

  it.each(["connected", "exchange failure"])("closes the callback's connector scope after %s", async (outcome) => {
    let active = 0;
    let opened: ConnectorContext | undefined;
    const closeScope = vi.fn(async (ctx: ConnectorContext) => {
      expect(ctx).toBe(opened);
      active--;
      throw new Error("cleanup failed");
    });
    const connector = callbackConnector(
      "svc",
      async () => {
        if (outcome === "exchange failure") throw new Error("exchange failed");
      },
      async (_state, ctx) => {
        opened = ctx;
        active++;
        if (outcome === "verify failure") throw new Error("verification failed");
        return outcome !== "mismatch";
      },
    );
    connector.closeScope = closeScope;
    const connecta = createTestConnecta({
      publicUrl: BASE,
      auth: callbackAuth,
      maintainers: [CLERK_OPTIONS.userId],
      logger: silentLogger,
      connectors: [connector],
    });
    await bindCallback(connecta, "svc", "verified-state");
    const response = await connecta.fetch(new Request(`${BASE}/oauth/callback/svc?code=abc&state=verified-state`));
    expect(response.status).toBe(outcome === "connected" ? 200 : outcome === "exchange failure" ? 500 : 400);
    expect(closeScope).toHaveBeenCalledTimes(1);
    expect(active).toBe(0);
  });

  it("refuses an identity-free callback", async () => {
    const finish = vi.fn(async () => {});
    const connecta = createTestConnecta({
      publicUrl: BASE,
      auth: {
        kind: "browser-bearer",
        interactiveOperator: true,
        authorize: () => ({ ok: false, response: new Response(null, { status: 401 }) }),
      },
      maintainers: [{ namespace: "https://identity.test", id: "operator" }],
      connectors: [callbackConnector("svc", finish, async (state) => state === "verified-state")],
    });
    const response = await connecta.fetch(new Request(`${BASE}/oauth/callback/svc?code=abc&state=verified-state`));
    expect(response.status).toBe(400);
    expect(finish).not.toHaveBeenCalled();
    const invalid = await connecta.fetch(new Request(`${BASE}/oauth/callback/svc?code=abc&state=wrong`));
    expect(invalid.status).toBe(400);
    expect(finish).not.toHaveBeenCalled();
  });

  function countingStorage() {
    const reads: string[] = [];
    const inner = memoryStorage();
    const storage: KVStorage = {
      capabilities: inner.capabilities,
      compareAndSet: (key, expected, next, options) => inner.compareAndSet(key, expected, next, options),
      get: async (k) => {
        reads.push(k);
        return inner.get(k);
      },
      set: (k, v, o) => inner.set(k, v, o),
      delete: (k) => inner.delete(k),
      list: (prefix) => inner.list(prefix),
    };
    return { storage, reads };
  }

  it("an unknown id costs the same storage reads as a configured one, so refusal timing names no id", async () => {
    const { storage: counting, reads } = countingStorage();
    const connecta = createTestConnecta({
      publicUrl: BASE,
      auth: callbackAuth,
      maintainers: [CLERK_OPTIONS.userId],
      storage: counting,
      logger: silentLogger,
      connectors: [
        remoteMcp("svc", {
          url: "https://unused.example/mcp",
          auth: { type: "oauth" },
          _transportFactory: () => ({ async close() {} }) as unknown as Transport,
        }),
        api("plain", {
          description: "not an OAuth connector",
          tools: [
            {
              name: "noop",
              description: "does nothing",
              annotations: { readOnlyHint: true },
              handler: async () => ({}),
            },
          ],
        }),
        callbackConnector("unverified", async () => {}),
      ],
    });
    const svc = connecta.registry.contextFor("svc", BASE).storage;
    const state = await seedConsent(svc, `${issuer}/authorize?client_id=client-1`, "the-real-state");

    const readsFor = async (id: string) => {
      reads.length = 0;
      const res = await connecta.fetch(new Request(`${BASE}/oauth/callback/${id}?code=abc&state=attacker-state`));
      expect(res.status).toBe(400);
      return [...reads];
    };
    const consentRead = async (id: string) => `${scopes.connector(id)}${await consentKey("attacker-state")}`;

    const baseline = await readsFor("svc");
    expect(baseline).toHaveLength(2);
    expect(baseline.slice(1)).toEqual([await consentRead("svc")]);
    for (const id of ["nope", "plain", "unverified"]) {
      const paid = await readsFor(id);
      expect(paid, id).toHaveLength(2);
      expect(paid.slice(1), id).toEqual([await consentRead(id)]);
    }

    await svc.delete(await consentKey(stateOf(state)));
    const empty = await readsFor("svc");
    expect(empty).toEqual(baseline);

    await bindCallback(connecta, "unverified", "attacker-state");
    expect(await readsFor("unverified")).toContain(await consentRead("unverified"));
  });

  it("answers the flat 400 when the read that equalizes a refusal's cost throws", async () => {
    const inner = memoryStorage();
    const storage: KVStorage = {
      ...inner,
      capabilities: inner.capabilities,
      compareAndSet: (key, expected, next, options) => inner.compareAndSet(key, expected, next, options),
      get: async (key) => {
        if (key.startsWith(scopes.connector("nope"))) throw new Error("storage unavailable");
        return inner.get(key);
      },
      set: (k, v, o) => inner.set(k, v, o),
      delete: (k) => inner.delete(k),
      list: (prefix) => inner.list(prefix),
    };
    const connecta = createTestConnecta({
      publicUrl: BASE,
      auth: callbackAuth,
      maintainers: [CLERK_OPTIONS.userId],
      storage,
      logger: silentLogger,
      connectors: [
        callbackConnector(
          "svc",
          async () => {},
          async () => false,
        ),
      ],
    });
    const refused = await connecta.fetch(new Request(`${BASE}/oauth/callback/nope?code=abc&state=attacker-state`));
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('data-oauth-callback="invalid_callback"');
  });

  it("INV-6: keeps a verifier exception's text out of the operator log", async () => {
    const warn = vi.fn();
    const finishAuth = vi.fn();
    const thrownMessage = `bad\n${"x".repeat(100)}`;
    const connecta = createTestConnecta({
      publicUrl: BASE,
      auth: callbackAuth,
      maintainers: [CLERK_OPTIONS.userId],
      storage: memoryStorage(),
      logger: { ...silentLogger, warn },
      connectors: [
        callbackConnector(
          "throwing",
          async (code) => {
            finishAuth(code);
          },
          async () => {
            throw new Error(thrownMessage);
          },
        ),
      ],
    });
    await bindCallback(connecta, "throwing", "attacker-state");
    warn.mockClear();

    const res = await connecta.fetch(new Request(`${BASE}/oauth/callback/throwing?code=abc&state=attacker-state`));

    expect(res.status).toBe(400);
    expect(finishAuth).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(required(warn.mock.calls[0])[0]).toContain("verifyState threw");
    expect(required(warn.mock.calls[0])[1]).toEqual({ connector: "throwing", errorClass: "Error" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("x".repeat(10));
  });

  it("INV-4: an error parameter without validated state is a generic 400", async () => {
    const connecta = makeConnecta();
    const res = await connecta.fetch(new Request(`${BASE}/oauth/callback/svc?error=access_denied`));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('data-oauth-callback="invalid_callback"');
  });
});

describe("remoteMcp() dispatched refresh grants", () => {
  type TokenAnswer = () => Response | Promise<Response>;
  type Sealer = ReturnType<typeof vaultOAuthSealer>;

  const sealer = (): Sealer =>
    vaultOAuthSealer(new CredentialVault(memoryStorage(), TEST_VAULT_KEY), "svc", undefined, silentLogger);
  const client = { client_id: "connecta-client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" };

  async function seededStorage(seal?: Sealer, accessToken = "access-old") {
    const storage = memoryStorage();
    const tokens = { access_token: accessToken, token_type: "Bearer", refresh_token: "refresh-old" };
    if (!seal) {
      await seedGrant(storage, { issuer, client: { value: client }, tokens });
      return storage;
    }
    const seeder = new KvOAuthProvider("svc", storage, REDIRECT, undefined, true, seal);
    await seeder.saveClientInformation(client, { issuer });
    await seeder.saveTokens(tokens, { issuer });
    return storage;
  }

  const reader = (storage: KVStorage, seal?: Sealer) =>
    new KvOAuthProvider("svc", storage, REDIRECT, undefined, false, seal);

  function downstream(answer: { current: TokenAnswer; revokedAfterConnect?: boolean }) {
    const counts = { token: 0, register: 0, rejected: 0 };
    const redeemed: string[] = [];
    let rejectedAll = deferred<void>();
    let expectedRejections = Infinity;
    let tokenEntered = deferred<void>();
    let tokenGate: Promise<void> = Promise.resolve();
    const fetchStub: FetchLike = async (input, init = {}) => {
      const url = new URL(input);
      if (url.href === resourceMetadataUrl) {
        return Response.json({ resource: mcpUrl, authorization_servers: [issuer] });
      }
      if (url.href === `${issuer}/.well-known/oauth-authorization-server`) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url.href === `${issuer}/register`) {
        counts.register++;
        return Response.json({
          client_id: "replacement-client",
          redirect_uris: [REDIRECT],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        });
      }
      if (url.href === `${issuer}/token`) {
        counts.token++;
        expect(init.body).toBeInstanceOf(URLSearchParams);
        redeemed.push((init.body as URLSearchParams).get("refresh_token") ?? "");
        tokenEntered.resolve();
        await tokenGate;
        return answer.current();
      }
      if (url.href !== mcpUrl) throw new Error(`Unexpected OAuth test request: ${url.href}`);
      if (init.method !== "POST") return new Response(null, { status: 405 });
      const authorization = new Headers(init.headers).get("authorization");
      const message = JSON.parse(String(init.body)) as {
        id?: string | number;
        method: string;
        params?: { protocolVersion?: string };
      };
      if (authorization !== "Bearer access-new" || (answer.revokedAfterConnect && message.method === "tools/call")) {
        counts.rejected++;
        if (counts.rejected >= expectedRejections) rejectedAll.resolve();
        return new Response(null, {
          status: 401,
          headers: { "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"` },
        });
      }
      if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "refreshing", version: "1.0.0" },
            }
          : message.method === "tools/list"
            ? { tools: [] }
            : undefined;
      return Response.json({ jsonrpc: "2.0", id: message.id, result });
    };
    vi.stubGlobal("fetch", fetchStub);
    return {
      counts,
      redeemed,
      gate(callers: number) {
        expectedRejections = callers;
        rejectedAll = deferred<void>();
        tokenEntered = deferred<void>();
        const release = deferred<void>();
        tokenGate = release.promise;
        return {
          ready: Promise.all([rejectedAll.promise, tokenEntered.promise]),
          release: () => release.resolve(),
        };
      },
    };
  }

  async function failureOf(promise: Promise<unknown>) {
    try {
      await promise;
    } catch (error) {
      return { error, classified: classifyCallError(error) };
    }
    throw new Error("expected the call to fail");
  }

  const deadAnswers: [string, TokenAnswer][] = [
    [
      "GitHub's 200 bad_refresh_token",
      () =>
        Response.json({
          error: "bad_refresh_token",
          error_description: "The refresh token passed is incorrect or expired.",
          error_uri: "https://docs.github.com/apps",
        }),
    ],
    [
      "401 invalid_client",
      () => Response.json({ error: "invalid_client", error_description: "Unknown client." }, { status: 401 }),
    ],
    [
      "403 with a non-OAuth body",
      () => new Response("<html>Forbidden</html>", { status: 403, headers: { "content-type": "text/html" } }),
    ],
  ];

  it.each(deadAnswers)(
    "%s ends as auth_required, drops the dead grant, and authorize_connector reaches consent",
    async (_label, tokenAnswer) => {
      const storage = await seededStorage();
      const server = downstream({ current: tokenAnswer });
      const c = connector();
      const passive = scope(storage);
      const { error, classified } = await failureOf(c.listTools(passive));
      expect(error).toBeInstanceOf(Error);
      expect(classified).toMatchObject({ code: "downstream_oauth_required", retryable: false });
      expect(classified.message).toContain("authorize_connector");
      expect(server.counts.token).toBe(1);
      expect(server.counts.register).toBe(0);
      expect(await reader(storage).pendingAuthorizationUrl()).toBeUndefined();
      expect(await reader(storage).tokens()).toBeUndefined();
      await expect(c.status!(passive)).resolves.toMatchObject({ state: "auth_required" });
      await c.closeScope?.(passive);

      const later = scope(storage);
      await expect(c.status!(later)).resolves.toMatchObject({ state: "auth_required" });
      await c.closeScope?.(later);
      expect(server.counts.token).toBe(1);

      const authorizing = scope(storage);
      const started = await c.startAuth!(authorizing);
      expect(started.state).toBe("auth_required");
      expect(started.authorizationUrl).toMatch(new RegExp(`^${issuer}/authorize\\?`));
      await c.closeScope?.(authorizing);
      expect(server.redeemed).toEqual(["refresh-old"]);
    },
  );

  it("HTTP 403 refresh requires re-consent without replay whatever its prose says (INV-5) (INV-6) (INV-9)", async () => {
    const storage = await seededStorage();
    const server = downstream({
      current: () =>
        Response.json(
          { error: "invalid_grant", error_description: "timeout temporarily rate limit 503" },
          { status: 403 },
        ),
    });
    const c = connector();
    const passive = scope(storage);
    try {
      const { error, classified } = await failureOf(c.listTools(passive));
      expect(classified).toMatchObject({ code: "downstream_oauth_required", retryable: false });
      expect(classified.message).toContain("authorize_connector");
      expect((error as Error).cause).toBeUndefined();
      expect(await reader(storage).tokens()).toBeUndefined();
      expect(await reader(storage).pendingAuthorizationUrl()).toBeUndefined();
      await expect(c.listTools(scope(storage))).rejects.toMatchObject({ code: "downstream_oauth_required" });
      expect(server.redeemed).toEqual(["refresh-old"]);
    } finally {
      await c.closeScope!(passive);
    }
  });

  describe("discardRefusedGrant", () => {
    it("keeps a consent that lands between the read and the compare-and-set delete", async () => {
      const seal = sealer();
      const storage = await seededStorage(seal);
      const { epoch } = required(await storedGrant(storage));
      const consented = new KvOAuthProvider("svc", storage, REDIRECT, undefined, true, seal);
      const originalCas = storage.compareAndSet.bind(storage);
      let intercepted = false;
      let casResult: boolean | undefined;
      storage.compareAndSet = async (key, expected, next, opts) => {
        if (key !== GRANT || intercepted) return originalCas(key, expected, next, opts);
        intercepted = true;
        await consented.saveTokens(
          { access_token: "access-consented", token_type: "Bearer", refresh_token: "refresh-consented" },
          { issuer },
        );
        casResult = await originalCas(key, expected, next, opts);
        return casResult;
      };
      const del = vi.spyOn(storage, "delete");

      await reader(storage, seal).discardRefusedGrant("refresh-old", epoch);

      expect(casResult).toBe(false);
      expect(del).not.toHaveBeenCalled();
      expect(await reader(storage, seal).tokens()).toMatchObject({
        access_token: "access-consented",
        refresh_token: "refresh-consented",
      });
    });
  });

  it("INV-9: a request scope that needs the refresh another scope is redeeming joins it without reading the refresh's lease", async () => {
    const backing = await seededStorage();
    const reads: string[] = [];
    const storage: KVStorage = {
      capabilities: backing.capabilities,
      list: (prefix) => backing.list(prefix),
      get: (key) => {
        reads.push(key);
        return backing.get(key);
      },
      set: (key, value, options) => backing.set(key, value, options),
      delete: (key) => backing.delete(key),
      compareAndSet: (key, expected, next, options) => backing.compareAndSet(key, expected, next, options),
    };
    const server = downstream({
      current: () => Response.json({ access_token: "access-new", token_type: "Bearer", refresh_token: "refresh-new" }),
    });
    const c = connector();
    const gate = server.gate(2);
    const scopes = [scope(storage), scope(storage)];
    const calls = Promise.all(scopes.map((s) => c.listTools(s)));
    await gate.ready;
    const redeeming = reads.length;
    gate.release();
    expect(await calls).toEqual([[], []]);
    expect(server.counts).toEqual({ token: 1, register: 0, rejected: 2 });
    expect(server.redeemed).toEqual(["refresh-old"]);
    expect(reads.slice(redeeming).filter((key) => key.startsWith("oauth:refresh"))).toEqual([]);
    await Promise.all(scopes.map((s) => c.closeScope?.(s)));
  });

  it("gives every caller joined on a dead refresh flight the same auth_required", async () => {
    const storage = await seededStorage();
    const server = downstream({ current: () => Response.json({ error: "bad_refresh_token" }) });
    const c = connector();
    const gate = server.gate(3);
    const scopes = Array.from({ length: 3 }, () => scope(storage));
    const calls = Promise.all(scopes.map((s) => failureOf(c.listTools(s))));
    await gate.ready;
    gate.release();
    const failures = await calls;
    expect(failures.map((f) => f.classified.code)).toEqual([
      "downstream_oauth_required",
      "downstream_oauth_required",
      "downstream_oauth_required",
    ]);
    expect(server.counts.token).toBe(1);
    expect(await reader(storage).tokens()).toBeUndefined();
    expect(await reader(storage).pendingAuthorizationUrl()).toBeUndefined();
    await Promise.all(scopes.map((s) => c.closeScope?.(s)));
  });

  const failureAnswers: [string, TokenAnswer][] = [
    [
      "503 temporarily_unavailable with Retry-After",
      () => Response.json({ error: "temporarily_unavailable" }, { status: 503, headers: { "retry-after": "12" } }),
    ],
    [
      "429 with Retry-After",
      () => Response.json({ error: "too_many_requests" }, { status: 429, headers: { "retry-after": "30" } }),
    ],
  ];

  it.each(failureAnswers)(
    "%s requires re-consent and never replays a dispatched token (INV-5)",
    async (_label, tokenAnswer) => {
      const storage = await seededStorage();
      const answer = { current: tokenAnswer };
      const server = downstream(answer);
      const c = connector();
      const passive = scope(storage);
      expect((await failureOf(c.listTools(passive))).classified).toMatchObject({
        code: "downstream_oauth_required",
        retryable: false,
      });
      expect(server.counts.token).toBe(1);
      expect(server.counts.register).toBe(0);
      expect(await reader(storage).pendingAuthorizationUrl()).toBeUndefined();
      expect(await reader(storage).tokens()).toBeUndefined();
      await expect(c.status!(passive)).resolves.toMatchObject({ state: "auth_required" });
      await c.closeScope?.(passive);
      answer.current = () =>
        Response.json({ access_token: "access-new", token_type: "Bearer", refresh_token: "refresh-new" });
      const later = scope(storage);
      expect((await failureOf(c.listTools(later))).classified.code).toBe("downstream_oauth_required");
      await c.closeScope?.(later);
      expect(server.redeemed).toEqual(["refresh-old"]);
    },
  );

  it("requires re-consent after a dispatched network failure and never resends the refresh token (INV-5)", async () => {
    const storage = await seededStorage();
    const answer = {
      current: (): Response => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        });
      },
    };
    const server = downstream(answer);
    const c = connector();
    const passive = scope(storage);
    const { classified } = await failureOf(c.listTools(passive));
    expect(classified).toMatchObject({ code: "downstream_oauth_required", retryable: false });
    expect(await reader(storage).tokens()).toBeUndefined();
    expect(await reader(storage).pendingAuthorizationUrl()).toBeUndefined();
    await expect(c.status!(passive)).resolves.toMatchObject({ state: "auth_required" });
    await c.closeScope?.(passive);
    answer.current = () =>
      Response.json({ access_token: "access-new", token_type: "Bearer", refresh_token: "refresh-new" });
    const later = scope(storage);
    await expect(c.listTools(later)).rejects.toMatchObject({ code: "downstream_oauth_required" });
    await c.closeScope?.(later);
    expect(server.counts.token).toBe(1);
    expect(server.redeemed).toEqual(["refresh-old"]);
  });

  it("requires re-consent in fixed text when rotation commit retries are exhausted (INV-5)", async () => {
    const seeded = await seededStorage();
    let storageFailure: Error | undefined;
    const storage: KVStorage = {
      ...seeded,
      compareAndSet: async (key, expected, next, options) => {
        if (key === GRANT && next?.includes("access-new")) {
          storageFailure = new Error(`write refused: ${next}`);
          throw storageFailure;
        }
        return seeded.compareAndSet(key, expected, next, options);
      },
    };
    const output = consoleOutput();
    const server = downstream({
      current: () => Response.json({ access_token: "access-new", token_type: "Bearer", refresh_token: "refresh-new" }),
    });
    const c = connector();
    const passive = scope(storage);
    const { error, classified } = await failureOf(c.listTools(passive));
    expect(storageFailure?.message).toContain("refresh-new");
    expect(classified).toMatchObject({
      code: "downstream_oauth_required",
      retryable: false,
    });
    for (const surface of [String(error), JSON.stringify(classified), output()]) {
      expect(surface).not.toMatch(/access-new|refresh-new/);
    }
    expect(server.counts.token).toBe(1);
    expect(server.counts.register).toBe(0);
    expect(await reader(seeded).pendingAuthorizationUrl()).toBeUndefined();
    expect(await reader(seeded).tokens()).toBeUndefined();
    await c.closeScope?.(passive);
  });

  it("INV-9: an OAuth read resend preserves each physical request's own status", async () => {
    const storage = await seededStorage(undefined, "access-new");
    const server = downstream({
      current: () => Response.json({ access_token: "access-new", token_type: "Bearer", refresh_token: "refresh-new" }),
    });
    const fallback = globalThis.fetch;
    let sends = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const rpc = typeof init?.body === "string" && String(input) === mcpUrl ? JSON.parse(init.body) : undefined;
      if (rpc?.method !== "tools/call") return fallback(input, init);
      if (++sends === 1)
        return new Response(null, {
          status: 401,
          headers: { "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"` },
        });
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "pong" }] } });
    });
    const c = connector();
    const passive = providerCallContext(scope(storage), "read");
    attachCallClassification(passive, "read");
    onTestFinished(() => c.closeScope?.(passive));
    await c.callTool("ping", {}, passive, {
      definition: { name: "ping", annotations: { readOnlyHint: true } },
    });
    expect(sends).toBe(2);
    expect(server.counts.token).toBe(1);
    expect(providerRequests(passive)?.map((request) => ({ method: request.method, status: request.status }))).toEqual([
      { method: "POST", status: 401 },
      { method: "POST", status: 200 },
    ]);
  });

  it("classifies a dead grant met by a tool call after connect", async () => {
    const storage = await seededStorage(undefined, "access-new");
    const server = downstream({
      current: () => Response.json({ error: "bad_refresh_token" }),
      revokedAfterConnect: true,
    });
    const c = connector();
    const passive = scope(storage);
    await expect(c.listTools(passive)).resolves.toEqual([]);
    expect(server.counts.token).toBe(0);
    const { classified } = await failureOf(c.callTool("ping", {}, passive));
    expect(classified).toMatchObject({ code: "downstream_oauth_required", retryable: false });
    expect(server.counts.token).toBe(1);
    expect(await reader(storage).pendingAuthorizationUrl()).toBeUndefined();
    expect(await reader(storage).tokens()).toBeUndefined();
    await c.closeScope?.(passive);
  });
});

describe("remoteMcp() early renewal before dispatch", () => {
  type Sealer = ReturnType<typeof vaultOAuthSealer>;
  const layouts = ["plaintext", "sealed"] as const;
  const sealerFor = (layout: (typeof layouts)[number]): Sealer | undefined =>
    layout === "sealed"
      ? vaultOAuthSealer(new CredentialVault(memoryStorage(), TEST_VAULT_KEY), "svc", undefined, silentLogger)
      : undefined;
  const client = { client_id: "connecta-client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" };
  const tokens = (expiresIn?: number) => ({
    access_token: "access-old",
    token_type: "Bearer",
    refresh_token: "refresh-old",
    ...(expiresIn !== undefined ? { expires_in: expiresIn } : {}),
  });

  async function savedGrant(expiresIn: number, seal?: Sealer) {
    const storage = memoryStorage();
    const seeder = new KvOAuthProvider("svc", storage, REDIRECT, undefined, true, seal);
    await seeder.saveClientInformation(client, { issuer });
    await seeder.saveTokens(tokens(expiresIn), { issuer });
    return storage;
  }

  async function earlierGrant(seal?: Sealer) {
    const storage = memoryStorage();
    const body = { issuer, client: { value: client }, tokens: tokens(30) };
    if (!seal) await seedGrant(storage, body);
    else
      await storage.set(
        GRANT,
        JSON.stringify({
          connectaOAuth: 3,
          epoch: "v3:seeded",
          sealed: await seal.seal(`${GRANT}:v3:seeded`, JSON.stringify(body)),
        }),
      );
    return storage;
  }

  function downstream() {
    let afterRenewedHandshake: ((auth: string) => void | Promise<void>) | undefined;
    const valid = new Set(["access-old"]);
    const sent: string[] = [];
    const methods: string[] = [];
    const counts = { token: 0, rejected: 0, initialize: 0 };
    const answer = {
      lifetime: 3600,
      current: (): Response =>
        Response.json({
          access_token: `access-new${counts.token > 1 ? `-${counts.token}` : ""}`,
          token_type: "Bearer",
          expires_in: answer.lifetime,
          refresh_token: `refresh-new${counts.token > 1 ? `-${counts.token}` : ""}`,
        }),
    };
    const mcp = createMcpHandler(() => {
      const server = new McpServer({ name: "expiring", version: "1.0.0" });
      server.registerTool("write", { description: "Write", inputSchema: z.object({}) }, async () => ({
        content: [{ type: "text", text: "done" }],
      }));
      return server;
    });
    let gate: Promise<void> = Promise.resolve();
    let entered = deferred<void>();
    vi.stubGlobal("fetch", (async (input, init = {}) => {
      const url = new URL(input);
      if (url.href.startsWith(resourceMetadataUrl))
        return Response.json({ resource: mcpUrl, authorization_servers: [issuer] });
      if (url.href === `${issuer}/.well-known/oauth-authorization-server`) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url.href === `${issuer}/token`) {
        counts.token++;
        sent.push("token");
        entered.resolve();
        await gate;
        const response = answer.current();
        if (response.ok) valid.add(((await response.clone().json()) as { access_token: string }).access_token);
        return response;
      }
      if (url.href !== mcpUrl) throw new Error(`Unexpected OAuth test request: ${url.href}`);
      const authorization = new Headers(init.headers).get("authorization") ?? "";
      const message =
        typeof init.body === "string" ? (JSON.parse(init.body) as { method?: string }) : ({} as { method?: string });
      if (!valid.has(authorization.replace(/^Bearer /, ""))) {
        counts.rejected++;
        return new Response(null, {
          status: 401,
          headers: { "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"` },
        });
      }
      if (message.method) methods.push(message.method);
      if (message.method === "initialize") counts.initialize++;
      if (message.method === "tools/call") sent.push(`tools/call ${authorization}`);
      const response = await mcp.fetch(new Request(input, init));
      if (message.method === "notifications/initialized" && counts.token > 0)
        await afterRenewedHandshake?.(authorization);
      return response;
    }) as FetchLike);
    return {
      sent,
      methods,
      slowHandshake: (hook: (auth: string) => void | Promise<void>) => {
        afterRenewedHandshake = hook;
      },
      counts,
      answer,
      revoke: (token: string) => valid.delete(token),
      accept: (token: string) => valid.add(token),
      hold() {
        entered = deferred<void>();
        const release = deferred<void>();
        gate = release.promise;
        return { entered: entered.promise, release: () => release.resolve() };
      },
    };
  }

  async function failureOf(promise: Promise<unknown>) {
    try {
      await promise;
    } catch (error) {
      return classifyCallError(error);
    }
    throw new Error("expected the call to fail");
  }

  it.each(layouts)(
    "INV-9: renews a %s grant about to expire before a write, with one refresh across two isolates",
    async (layout) => {
      const seal = sealerFor(layout);
      const storage = await savedGrant(30, seal);
      const server = downstream();
      const held = server.hold();
      const isolates = [connector(), connector()];
      const scopes = isolates.map(() => scope(storage, seal));
      const writes = isolates.map((c, i) => c.callTool("write", {}, scopes[i]!));
      await held.entered;
      await vi.waitFor(() => expect(server.counts.initialize).toBe(2));
      await new Promise((resolve) => setTimeout(resolve, 150));
      held.release();
      await Promise.all(writes);
      await Promise.all(isolates.map((c, i) => c.closeScope?.(scopes[i]!)));
      expect(server.counts.token).toBe(1);
      expect(server.counts.rejected).toBe(0);
      expect(server.sent).toEqual(["token", "tools/call Bearer access-new", "tools/call Bearer access-new"]);
      const renewed = new KvOAuthProvider("svc", storage, REDIRECT, undefined, false, seal);
      expect((await renewed.tokens())?.access_token).toBe("access-new");
      expect(renewed.renewalDue()).toBeUndefined();
      expect(renewed.renewalDue(Date.now() + 3_600_000)).toBe("access-new");
    },
  );

  it.each([
    ["refused", () => Response.json({ error: "invalid_grant" }, { status: 400 })],
    ["unavailable", () => Response.json({ error: "temporarily_unavailable" }, { status: 503 })],
  ] as const)("INV-9: a %s early renewal fails the write before it is sent", async (_label, refusal) => {
    const storage = await savedGrant(30);
    const server = downstream();
    server.answer.current = refusal;
    const c = connector();
    const s = scope(storage);
    const classified = await failureOf(c.callTool("write", {}, s));
    await c.closeScope?.(s);
    expect(classified).toEqual({
      code: "downstream_oauth_required",
      message: expect.stringContaining("authorize_connector"),
      retryable: false,
    });
    expect(server.counts.token).toBe(1);
    expect(server.sent).toEqual(["token"]);
  });

  const expectEra = (methods: string[], versionNegotiation: "legacy" | "auto") => {
    expect(methods).toContain("tools/call");
    if (versionNegotiation === "auto") {
      expect(methods).toContain("server/discover");
      expect(methods).not.toContain("initialize");
    } else expect(methods).toContain("initialize");
  };

  async function invocation(versionNegotiation: "legacy" | "auto") {
    const storage = memoryStorage();
    await seedGrant(
      storage,
      { issuer, client: { value: client }, tokens: tokens(3600), expiresAt: Date.now() + 30_000 },
      "v3:seeded",
      scopes.connector("svc"),
    );
    const registry = makeRegistry([remoteMcp("svc", { url: mcpUrl, auth: { type: "oauth" }, versionNegotiation })], {
      storage,
    });
    return async () =>
      (await createMetaTools(registry, BASE).callDestructiveTool({ address: "svc.write" })).content[0]!.text;
  }

  it.each(["legacy", "auto"] as const)(
    "INV-9: the invocation renews before a write enters the connector (%s negotiation)",
    async (versionNegotiation) => {
      const write = await invocation(versionNegotiation);
      const server = downstream();
      expect(await write()).toContain("done");
      expect(server.sent).toEqual(["token", "tools/call Bearer access-new"]);
      expect(server.counts.rejected).toBe(0);
      expectEra(server.methods, versionNegotiation);
    },
  );

  it.each(["legacy", "auto"] as const)(
    "INV-9: a zero-lifetime renewal is sent once and renewed again by the next call (%s negotiation)",
    async (versionNegotiation) => {
      const write = await invocation(versionNegotiation);
      const server = downstream();
      server.answer.lifetime = 0;
      expect(await write()).toContain("done");
      expect(server.sent).toEqual(["token", "tools/call Bearer access-new"]);
      expect(await write()).toContain("done");
      expect(server.sent).toEqual(["token", "tools/call Bearer access-new", "token", "tools/call Bearer access-new-2"]);
      expectEra(server.methods, versionNegotiation);
    },
  );

  it.each(["legacy", "auto"] as const)(
    "INV-9: through call_destructive_tool, a failed early renewal (%s negotiation) leaves nothing to reconcile",
    async (versionNegotiation) => {
      const write = await invocation(versionNegotiation);
      const server = downstream();
      server.answer.current = () => Response.json({ error: "invalid_grant" }, { status: 400 });
      const { error } = JSON.parse(await write()) as { error: Record<string, unknown> };
      expect(error).toMatchObject({
        code: "downstream_oauth_required",
        retryable: false,
        nextAction: { tool: "authorize_connector" },
        retry: "Retry svc.write after the operator completes recovery.",
      });
      expect(error).not.toHaveProperty("writeOutcome");
      expect(error).not.toHaveProperty("reconciliationRequired");
      expect(server.sent).toEqual(["token"]);
      expect(server.methods).not.toContain("tools/call");
    },
  );

  it("INV-9: a cached-catalog call renews again after a slow handshake outlives its renewed token", async () => {
    const storage = memoryStorage();
    await seedGrant(
      storage,
      { issuer, client: { value: client }, tokens: tokens(3600), expiresAt: Date.now() + 30_000 },
      "v3:seeded",
      scopes.connector("svc"),
    );
    const c = remoteMcp("svc", { url: mcpUrl, auth: { type: "oauth" }, versionNegotiation: "legacy" });
    const registry = makeRegistry([c], { storage });
    const server = downstream();
    server.answer.lifetime = 1;
    const listScope = registry.contextFor("svc", BASE);
    await c.listTools(listScope);
    await c.closeScope?.(listScope);
    expect(server.counts.token).toBe(0);
    server.slowHandshake(async (auth) => {
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      server.revoke(auth.replace(/^Bearer /, ""));
    });
    const result = (await createMetaTools(registry, BASE).callDestructiveTool({ address: "svc.write" })).content[0]!
      .text;
    expect(result).toBe("done");
    expect(server.sent).toEqual(["token", "token", "tools/call Bearer access-new-2"]);
  });

  it("a zero-lifetime renewal spares only the next check on a reused connection", async () => {
    const storage = await savedGrant(30);
    const server = downstream();
    server.answer.lifetime = 0;
    const c = connector();
    const s = scope(storage);
    await c.callTool("write", {}, s);
    await c.callTool("write", {}, s);
    await c.callTool("write", {}, s);
    await c.closeScope?.(s);
    expect(server.sent).toEqual([
      "token",
      "tools/call Bearer access-new",
      "tools/call Bearer access-new",
      "token",
      "tools/call Bearer access-new-2",
    ]);
  });

  it("a refused renewal on a reused connection latches it: the next write in the scope sends nothing", async () => {
    const storage = await savedGrant(30);
    const server = downstream();
    server.answer.lifetime = 0;
    const c = connector();
    const s = scope(storage);
    onTestFinished(() => c.closeScope?.(s));
    await c.callTool("write", {}, s);
    await c.callTool("write", {}, s);
    server.answer.current = () => Response.json({ error: "invalid_grant" }, { status: 400 });

    const refused = await failureOf(c.callTool("write", {}, s));
    const latched = await failureOf(c.callTool("write", {}, s));

    expect(refused).toMatchObject({ code: "downstream_oauth_required" });
    expect(latched).toMatchObject({ code: "downstream_oauth_required" });
    expect(server.sent).toEqual(["token", "tools/call Bearer access-new", "tools/call Bearer access-new", "token"]);
    expect(server.counts.rejected).toBe(0);
  });

  it.each(layouts)("keeps renewal on a 401 for a %s grant stored without an expiry", async (layout) => {
    const seal = sealerFor(layout);
    const storage = await earlierGrant(seal);
    const server = downstream();
    const c = connector();
    const s = scope(storage, seal);
    const stored = await storage.get(GRANT);
    await c.callTool("write", {}, s);
    await c.closeScope?.(s);
    expect(server.counts.token).toBe(0);
    expect(server.sent).toEqual(["tools/call Bearer access-old"]);
    expect(await storage.get(GRANT)).toBe(stored);

    server.revoke("access-old");
    const later = scope(storage, seal);
    await c.listTools(later);
    await c.closeScope?.(later);
    expect(server.counts.token).toBe(1);
    const renewed = new KvOAuthProvider("svc", storage, REDIRECT, undefined, false, seal);
    expect((await renewed.tokens())?.access_token).toBe("access-new");
    expect(renewed.renewalDue(Date.now() + 3_500_000)).toBeUndefined();
    expect(renewed.renewalDue(Date.now() + 3_600_000)).toBe("access-new");
  });

  it("an early renewal adopts an access token another isolate rotated in under the same refresh token", async () => {
    const storage = await savedGrant(30);
    const server = downstream();
    const served = globalThis.fetch;
    let rotated = false;
    server.accept("access-elsewhere");
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (!rotated && String(input).includes("/.well-known/")) {
        rotated = true;
        const elsewhere = new KvOAuthProvider("svc", storage, REDIRECT, undefined, true);
        await elsewhere.saveTokens(
          { access_token: "access-elsewhere", token_type: "Bearer", refresh_token: "refresh-old", expires_in: 3600 },
          { issuer },
        );
      }
      return served(input, init);
    });
    const c = connector();
    const s = scope(storage);
    await c.callTool("write", {}, s);
    await c.closeScope?.(s);
    expect(rotated).toBe(true);
    expect(server.counts.token).toBe(0);
    expect(server.sent).toEqual(["tools/call Bearer access-elsewhere"]);
  });

  it("a 401 renews under the signal of the call it answered, not of the call that connected", async () => {
    const storage = await earlierGrant();
    const server = downstream();
    const c = connector();
    const base = scope(storage);
    const connecting = new AbortController();
    await c.callTool("write", {}, { ...base, signal: connecting.signal });
    connecting.abort(new Error("the connecting call's deadline passed"));
    server.revoke("access-old");
    const challenged = await c.callTool("write", {}, { ...base, signal: new AbortController().signal }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await c.closeScope?.(base);
    expect(String(challenged)).not.toContain("the connecting call's deadline passed");
    expect(server.counts.token).toBe(1);
    expect(server.sent).toEqual(["tools/call Bearer access-old", "token"]);
    expect(server.counts.rejected).toBe(1);
    expect((await new KvOAuthProvider("svc", storage, REDIRECT, undefined, false).tokens())?.access_token).toBe(
      "access-new",
    );
  });

  it.each([
    ["first", ["token", "tools/call Bearer access-new", "tools/call Bearer access-new"]],
    ["cached", ["token", "token", "tools/call Bearer access-new-2", "tools/call Bearer access-new-2"]],
  ] as const)(
    "a handshake's 401 renewal with %s discovery outlives the call that started the connection while another call waits on it",
    async (discovery, sent) => {
      const storage = await earlierGrant();
      const server = downstream();
      server.revoke("access-old");
      if (discovery === "cached") {
        const warm = scope(storage);
        const warming = connector();
        await warming.listTools(warm);
        await warming.closeScope?.(warm);
        server.revoke("access-new");
      }
      const tokensBefore = server.counts.token;
      const served = globalThis.fetch;
      const initializing = deferred<void>();
      const answered = deferred<void>();
      let initializes = 0;
      vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
        if (String(input) === mcpUrl && typeof init?.body === "string" && init.body.includes('"initialize"')) {
          if (++initializes === 1) {
            initializing.resolve();
            await answered.promise;
          }
        }
        return served(input, init);
      });
      const c = connector();
      const base = scope(storage);
      const starter = new AbortController();
      const waiter = new AbortController();
      const waiterListening = vi.spyOn(waiter.signal, "addEventListener");
      const started = c.callTool("write", {}, { ...base, signal: starter.signal }).then(
        () => undefined,
        (error: unknown) => error,
      );
      await initializing.promise;
      const waiting = c.callTool("write", {}, { ...base, signal: waiter.signal }).then(
        (result) => ({ result }),
        (error: unknown) => ({ error: classifyCallError(error) }),
      );
      try {
        await vi.waitFor(() =>
          expect(waiterListening).toHaveBeenCalledWith("abort", expect.any(Function), expect.anything()),
        );
        starter.abort(new ConnectorCallError("timeout", "the starting call timed out after 40ms"));
        expect(classifyCallError(await started)).toEqual({
          code: "timeout",
          message: "the starting call timed out after 40ms",
          retryable: true,
        });
      } finally {
        answered.resolve();
      }
      expect(await waiting).toEqual({ result: { content: [{ type: "text", text: "done" }] } });
      expect(server.counts.token).toBe(tokensBefore + 1);
      await expect(c.callTool("write", {}, base)).resolves.toEqual({ content: [{ type: "text", text: "done" }] });
      await c.closeScope?.(base);
      expect(server.counts.token).toBe(tokensBefore + 1);
      expect(initializes).toBe(2);
      expect(server.sent).toEqual(sent);
    },
  );

  it.each(["its last waiting call is cancelled", "its only call is cancelled", "the request scope closes"] as const)(
    "a handshake's 401 renewal ends before claiming a token when %s",
    async (ending) => {
      const storage = await earlierGrant();
      const server = downstream();
      server.revoke("access-old");
      const discovery = holdDiscovery();
      const c = connector();
      const base = scope(storage);
      const starter = new AbortController();
      const waiter = new AbortController();
      const waiterListening = vi.spyOn(waiter.signal, "addEventListener");
      const outcome = (call: Promise<unknown>) =>
        call.then(
          () => "answered",
          (error: unknown) => classifyCallError(error),
        );
      const started = outcome(c.callTool("write", {}, { ...base, signal: starter.signal }));
      let waiting: Promise<unknown> | undefined;
      let closing: Promise<void> | undefined;
      try {
        await discovery.discovering;
        if (ending !== "its only call is cancelled") {
          waiting = outcome(c.callTool("write", {}, { ...base, signal: waiter.signal }));
          await vi.waitFor(() =>
            expect(waiterListening).toHaveBeenCalledWith("abort", expect.any(Function), expect.anything()),
          );
        }
        starter.abort(new ConnectorCallError("timeout", "the starting call timed out after 40ms"));
        if (ending === "its last waiting call is cancelled")
          waiter.abort(new ConnectorCallError("timeout", "the waiting call timed out after 80ms"));
        if (ending === "the request scope closes") closing = c.closeScope?.(base);
      } finally {
        discovery.release();
      }
      expect(await started).toEqual({
        code: "timeout",
        message: "the starting call timed out after 40ms",
        retryable: true,
      });
      if (ending === "its last waiting call is cancelled")
        expect(await waiting).toEqual({
          code: "timeout",
          message: "the waiting call timed out after 80ms",
          retryable: true,
        });
      if (ending === "the request scope closes") {
        await closing;
        expect(await waiting).not.toBe("answered");
        expect(await waiting).not.toMatchObject({ code: "downstream_oauth_required" });
      }
      expect(discovery.cancelled).toEqual([true]);
      await c.closeScope?.(base);
      expect(server.counts.token).toBe(0);
      expect(server.sent).toEqual([]);
    },
  );

  it.each(["the third remains", "all three are cancelled"] as const)(
    "a handshake's 401 renewal that three calls wait on, two of them cancelled, ends only when %s",
    async (ending) => {
      const storage = await earlierGrant();
      const server = downstream();
      server.revoke("access-old");
      const discovery = holdDiscovery();
      const c = connector();
      const base = scope(storage);
      const calls = [new AbortController(), new AbortController(), new AbortController()];
      const listening = calls.map((call) => vi.spyOn(call.signal, "addEventListener"));
      const outcome = (call: Promise<unknown>) =>
        call.then(
          () => "answered",
          (error: unknown) => classifyCallError(error),
        );
      const timedOut = (n: number) => ({ code: "timeout", message: `call ${n} timed out`, retryable: true });
      const started = outcome(c.callTool("write", {}, { ...base, signal: calls[0]!.signal }));
      const waiting: Promise<unknown>[] = [];
      try {
        await discovery.discovering;
        for (const call of calls.slice(1))
          waiting.push(outcome(c.callTool("write", {}, { ...base, signal: call.signal })));
        await vi.waitFor(() => {
          for (const spy of listening.slice(1))
            expect(spy).toHaveBeenCalledWith("abort", expect.any(Function), expect.anything());
        });
        calls[0]!.abort(new ConnectorCallError("timeout", "call 1 timed out"));
        expect(await started).toEqual(timedOut(1));
        calls[1]!.abort(new ConnectorCallError("timeout", "call 2 timed out"));
        expect(await waiting[0]).toEqual(timedOut(2));
        if (ending === "all three are cancelled")
          calls[2]!.abort(new ConnectorCallError("timeout", "call 3 timed out"));
      } finally {
        discovery.release();
      }
      if (ending === "the third remains") {
        expect(await waiting[1]).toBe("answered");
        expect(discovery.cancelled).toEqual([false]);
        expect(server.sent).toEqual(["token", "tools/call Bearer access-new"]);
      } else {
        expect(await waiting[1]).toEqual(timedOut(3));
        expect(discovery.cancelled).toEqual([true]);
        expect(server.sent).toEqual([]);
      }
      await c.closeScope?.(base);
    },
  );

  it.each(
    (["refuses initialize with HTTP 403", "refuses the renewal of its 401"] as const).flatMap((refusal) =>
      (["stays", "leaves while the catalog binding is read", "leaves while initialize is held"] as const).map(
        (starting) => [refusal, starting] as const,
      ),
    ),
  )(
    "when the downstream %s, a handshake's fence and latch are the same whether the call that started it %s",
    async (refusal, starting) => {
      const storage = await earlierGrant();
      const server = downstream();
      server.revoke("access-old");
      const warm = scope(storage);
      const warming = connector();
      await warming.listTools(warm);
      await warming.closeScope?.(warm);
      if (refusal === "refuses the renewal of its 401") {
        server.revoke("access-new");
        server.answer.current = () => Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const listed = new Set(await storage.list("response-cache:"));
      const generation = "response-cache:v1:svc:generation";
      expect(listed).toContain(generation);
      const held = deferred<void>();
      const released = deferred<void>();
      const holding = starting === "leaves while the catalog binding is read" ? "binding" : "initialize";
      const read = storage.get.bind(storage);
      vi.spyOn(storage, "get").mockImplementation(async (key: string) => {
        if (holding === "binding" && key === generation) {
          held.resolve();
          await released.promise;
        }
        return read(key);
      });
      const served = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
        if (String(input) === mcpUrl && typeof init?.body === "string" && init.body.includes('"initialize"')) {
          if (holding === "initialize") {
            held.resolve();
            await released.promise;
          }
          if (refusal === "refuses initialize with HTTP 403") return new Response("Refused", { status: 403 });
        }
        return served(input, init);
      });
      const c = connector();
      const base = scope(storage);
      const starter = new AbortController();
      const waiter = new AbortController();
      const waiterListening = vi.spyOn(waiter.signal, "addEventListener");
      const outcome = (call: Promise<unknown>) =>
        call.then(
          () => "answered",
          (error: unknown) => classifyCallError(error),
        );
      const started = outcome(c.callTool("write", {}, { ...base, signal: starter.signal }));
      let waiting: Promise<unknown>;
      try {
        await held.promise;
        waiting = outcome(c.callTool("write", {}, { ...base, signal: waiter.signal }));
        await vi.waitFor(() =>
          expect(waiterListening).toHaveBeenCalledWith("abort", expect.any(Function), expect.anything()),
        );
        if (starting !== "stays") {
          starter.abort(new ConnectorCallError("timeout", "the starting call timed out after 40ms"));
          expect(await started).toEqual({
            code: "timeout",
            message: "the starting call timed out after 40ms",
            retryable: true,
          });
        }
      } finally {
        released.resolve();
      }
      const refused =
        refusal === "refuses initialize with HTTP 403"
          ? { code: "provider_permission_denied", retryable: false }
          : { code: "downstream_oauth_required", retryable: false };
      expect(await waiting).toMatchObject(refused);
      if (starting === "stays") expect(await started).toMatchObject(refused);
      const fences = (await storage.list("response-cache:")).filter((key) => !listed.has(key));
      if (refusal === "refuses initialize with HTTP 403") {
        expect(fences).toHaveLength(1);
        expect(await read(fences[0]!)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        expect(server.sent).toEqual(["token"]);
      } else {
        expect(fences).toEqual([]);
        expect(await outcome(c.callTool("write", {}, base))).toMatchObject(refused);
        expect(server.sent).toEqual(["token", "token"]);
      }
      await c.closeScope?.(base);
    },
  );

  it("a handshake's 401 renewal after protocol discovery fails outlives the call that started the connection while another call waits on it", async () => {
    const storage = await earlierGrant();
    const server = downstream();
    server.revoke("access-old");
    const served = globalThis.fetch;
    const initializing = deferred<void>();
    const answered = deferred<void>();
    let discovers = 0;
    let initializes = 0;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (String(input) === mcpUrl && typeof init?.body === "string") {
        if (init.body.includes('"server/discover"')) {
          discovers++;
          return new Response("discovery unavailable", { status: 503 });
        }
        if (init.body.includes('"initialize"') && ++initializes === 1) {
          initializing.resolve();
          await answered.promise;
        }
      }
      return served(input, init);
    });
    const c = remoteMcp("svc", { url: mcpUrl, auth: { type: "oauth" }, versionNegotiation: "auto" });
    const base = scope(storage);
    const starter = new AbortController();
    const waiter = new AbortController();
    const waiterListening = vi.spyOn(waiter.signal, "addEventListener");
    const started = c.callTool("write", {}, { ...base, signal: starter.signal }).then(
      () => undefined,
      (error: unknown) => classifyCallError(error),
    );
    let waiting: Promise<unknown>;
    try {
      await initializing.promise;
      waiting = c.callTool("write", {}, { ...base, signal: waiter.signal }).then(
        (result) => ({ result }),
        (error: unknown) => ({ error: classifyCallError(error) }),
      );
      await vi.waitFor(() =>
        expect(waiterListening).toHaveBeenCalledWith("abort", expect.any(Function), expect.anything()),
      );
      starter.abort(new ConnectorCallError("timeout", "the starting call timed out after 40ms"));
      expect(await started).toEqual({
        code: "timeout",
        message: "the starting call timed out after 40ms",
        retryable: true,
      });
    } finally {
      answered.resolve();
    }
    expect(await waiting).toMatchObject({ result: { content: [{ type: "text", text: "done" }] } });
    await c.closeScope?.(base);
    expect(discovers).toBe(1);
    expect(initializes).toBe(2);
    expect(server.sent).toEqual(["token", "tools/call Bearer access-new"]);
  });

  it("a negotiated protocol verdict is kept when the call that started the connection leaves before the downstream answers", async () => {
    const storage = await earlierGrant();
    const server = downstream();
    const negotiating = () => remoteMcp("svc", { url: mcpUrl, auth: { type: "oauth" }, versionNegotiation: "auto" });
    const served = globalThis.fetch;
    const discovering = deferred<void>();
    const answered = deferred<void>();
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (String(input) === mcpUrl && typeof init?.body === "string" && init.body.includes('"server/discover"')) {
        discovering.resolve();
        await answered.promise;
      }
      return served(input, init);
    });
    const c = negotiating();
    const base = scope(storage);
    const starter = new AbortController();
    const waiter = new AbortController();
    const waiterListening = vi.spyOn(waiter.signal, "addEventListener");
    const started = c.callTool("write", {}, { ...base, signal: starter.signal }).then(
      () => undefined,
      (error: unknown) => classifyCallError(error),
    );
    let waiting: Promise<unknown>;
    try {
      await discovering.promise;
      waiting = c.callTool("write", {}, { ...base, signal: waiter.signal });
      await vi.waitFor(() =>
        expect(waiterListening).toHaveBeenCalledWith("abort", expect.any(Function), expect.anything()),
      );
      starter.abort(new ConnectorCallError("timeout", "the starting call timed out after 40ms"));
      expect(await started).toEqual({
        code: "timeout",
        message: "the starting call timed out after 40ms",
        retryable: true,
      });
    } finally {
      answered.resolve();
    }
    await expect(waiting).resolves.toMatchObject({ content: [{ type: "text", text: "done" }] });
    await c.closeScope?.(base);
    expect(server.methods.filter((method) => method === "server/discover")).toHaveLength(1);
    const later = negotiating();
    const next = scope(storage);
    await expect(later.callTool("write", {}, next)).resolves.toMatchObject({
      content: [{ type: "text", text: "done" }],
    });
    await later.closeScope?.(next);
    expect(server.methods.filter((method) => method === "server/discover")).toHaveLength(1);
  });

  function holdDiscovery() {
    const served = globalThis.fetch;
    const discovering = deferred<void>();
    const discovered = deferred<void>();
    const cancelled: boolean[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (String(input) === `${issuer}/.well-known/oauth-authorization-server`) {
        discovering.resolve();
        await discovered.promise;
        cancelled.push(init?.signal?.aborted === true);
      }
      return served(input, init);
    });
    return { discovering: discovering.promise, release: () => discovered.resolve(), cancelled };
  }

  it.each([
    ["an early renewal", "near expiry"],
    ["a handshake's 401 renewal", "challenged at connect"],
  ] as const)(
    "%s ends with the call it runs for when that call is cancelled before a token is claimed",
    async (_label, grant) => {
      const storage = grant === "near expiry" ? await savedGrant(30) : await earlierGrant();
      const server = downstream();
      const c = connector();
      const base = scope(storage);
      if (grant === "near expiry") await c.listTools(base);
      else server.revoke("access-old");
      const discovery = holdDiscovery();
      const cancelled = new AbortController();
      const call = c.callTool("write", {}, { ...base, signal: cancelled.signal }).then(
        () => undefined,
        (error: unknown) => error,
      );
      try {
        await discovery.discovering;
        cancelled.abort(new Error("the call was cancelled"));
      } finally {
        discovery.release();
      }
      expect(await call).toBeInstanceOf(Error);
      expect(discovery.cancelled).toEqual([true]);
      await c.closeScope?.(base);
      expect(server.counts.token).toBe(0);
      expect(server.sent).toEqual([]);
    },
  );

  it("a challenged call cancelled before its renewal claims a token takes the renewal with it", async () => {
    const storage = await earlierGrant();
    const server = downstream();
    const served = globalThis.fetch;
    const discovering = deferred<void>();
    const discovered = deferred<void>();
    const discoveryCancelled: boolean[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (String(input) === `${issuer}/.well-known/oauth-authorization-server`) {
        discovering.resolve();
        await discovered.promise;
        discoveryCancelled.push(init?.signal?.aborted === true);
      }
      return served(input, init);
    });
    const c = connector();
    const base = scope(storage);
    await c.callTool("write", {}, base);
    server.revoke("access-old");
    const cancelled = new AbortController();
    const challenged = c.callTool("write", {}, { ...base, signal: cancelled.signal }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await discovering.promise;
    cancelled.abort(new Error("the challenged call was cancelled"));
    discovered.resolve();
    expect(await challenged).toMatchObject({ writeOutcome: "unknown" });
    expect(discoveryCancelled).toEqual([true]);
    await c.closeScope?.(base);
    expect(server.counts.token).toBe(0);
    expect((await new KvOAuthProvider("svc", storage, REDIRECT, undefined, false).tokens())?.access_token).toBe(
      "access-old",
    );
  });

  it("INV-10: status, listing and discovery never renew a token about to expire", async () => {
    const storage = await savedGrant(30);
    const server = downstream();
    const c = connector();
    for (let i = 0; i < 2; i++) {
      const s = scope(storage);
      await expect(c.status!(s)).resolves.toMatchObject({ state: "ok" });
      expect((await c.listTools(s)).map((tool) => tool.name)).toEqual(["write"]);
      await c.closeScope?.(s);
    }
    expect(server.counts.token).toBe(0);
    expect(server.sent).toEqual([]);
  });
});
