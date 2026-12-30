import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authenticateRequest: vi.fn(),
  getUser: vi.fn(),
  fetch: vi.fn(),
  bundledSdk: false,
}));

vi.mock("../src/auth/clerk-transport.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/auth/clerk-transport.js")>();
  return {
    ...actual,
    createByteReadingClerkClient: (...args: Parameters<typeof actual.createByteReadingClerkClient>) =>
      mocks.bundledSdk
        ? actual.createByteReadingClerkClient(...args)
        : {
            authenticateRequest: mocks.authenticateRequest,
            users: { getUser: (id: string) => mocks.getUser(id, args[1]) },
          },
  };
});

import { clerkAuth } from "../src/auth/clerk.js";
import { api } from "../src/connectors/api.js";
import { memoryStorage } from "../src/storage/memory.js";
import { createTestConnecta } from "./helpers.js";

import type { Connector, InboundAuth } from "../src/types.js";
import { mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { oauthVault } from "./fixtures/oauth.js";

describe("OAuth browser token policy", () => {
  it("requires a browser session on every callback method", async () => {
    const authScope = "personal";
    mocks.authenticateRequest.mockReset();
    mocks.authenticateRequest.mockImplementation(
      async (request: Request, options: { acceptsToken: string | string[] }) => {
        const oauth = request.headers.get("authorization") === "Bearer mcp-oauth-token";
        const session = request.headers.get("cookie") === "__session=alice";
        const accepted = session || (oauth && [options.acceptsToken].flat().includes("oauth_token"));
        return {
          status: accepted ? "signed-in" : "signed-out",
          headers: new Headers(),
          toAuth: () =>
            accepted
              ? session
                ? { isAuthenticated: true, userId: "alice", tokenType: "session_token", sessionClaims: { azp: BASE } }
                : browserFlowMcpAuth("alice")
              : { isAuthenticated: false },
        };
      },
    );
    const finishAuth = vi.fn(async () => {});
    const connector: Connector = {
      id: "service",
      authScope,
      listTools: async () => [],
      callTool: async () => null,
      startAuth: async (ctx) => {
        await ctx.storage.set("state", "flow-state");
        return { state: "auth_required", authorizationUrl: "https://consent.example/authorize?state=flow-state" };
      },
      verifyState: async (state, ctx) => state === (await ctx.storage.get("state")),
      finishAuth,
    };
    const storage = memoryStorage();
    const app = createTestConnecta({
      connectors: [connector],
      storage,
      publicUrl: BASE,
      logger: "silent",
      vault: oauthVault(storage),
      auth: clerkAuth({ publishableKey, secretKey: "sk_test_fake", publicUrl: BASE }),
      maintainers: ["alice"],
    });
    try {
      const rpc = await readJsonRpc(
        await mcpRpc(
          app,
          "tools/call",
          { name: "authorize_connector", arguments: { connector: "service" } },
          { token: "mcp-oauth-token" },
        ),
      );
      const link = JSON.parse(rpc.result.content[0].text).authorizationUrl;
      const refusedStart = await app.fetch(new Request(link, { headers: { Authorization: "Bearer mcp-oauth-token" } }));
      expect(refusedStart.status).toBe(401);
      expect(refusedStart.headers.get("WWW-Authenticate")).toContain('scope="openid profile email"');
      expect((await app.fetch(new Request(`${link}&start=1`, { headers: { Cookie: "__session=alice" } }))).status).toBe(
        302,
      );
      const callback = `${BASE}/oauth/callback/service?code=code&state=flow-state`;
      const refusedCallback = await app.fetch(
        new Request(callback, { headers: { Authorization: "Bearer mcp-oauth-token" } }),
      );
      expect(refusedCallback.status).toBe(401);
      expect(refusedCallback.headers.get("WWW-Authenticate")).toContain('scope="openid profile email"');
      expect(finishAuth).not.toHaveBeenCalled();
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
        const result = await app.fetch(
          new Request(callback, { method, headers: { Authorization: "Bearer mcp-oauth-token" } }),
        );
        expect(result.status).toBe(405);
        expect(result.headers.get("Allow")).toBe("GET");
        expect(finishAuth).not.toHaveBeenCalled();
      }
      expect((await app.fetch(new Request(callback, { headers: { Cookie: "__session=alice" } }))).status).toBe(200);
      expect(finishAuth).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });
});

const BASE = "https://connecta.test";
const domain = "clerk.example.com$";
const publishableKey = "pk_test_" + Buffer.from(domain, "utf8").toString("base64");
function browserFlowMcpAuth(userId: string, audience = `${BASE}/mcp`) {
  const token = [
    btoa(JSON.stringify({ alg: "RS256", typ: "at+jwt" })),
    btoa(JSON.stringify({ sub: userId, aud: audience })),
    btoa("signature"),
  ]
    .map((part) => part.replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_"))
    .join(".");
  return {
    isAuthenticated: true,
    userId,
    tokenType: "oauth_token",
    clientId: "client_connecta",
    getToken: async () => token,
  };
}

const opaqueVerification = (claims: Record<string, unknown> = {}) => ({
  object: "clerk_idp_oauth_access_token",
  id: "oat_verified",
  client_id: "client_connecta",
  subject: "user_123",
  scopes: ["openid", "profile", "email"],
  revoked: false,
  revocation_reason: null,
  expired: false,
  expiration: Date.now() + 300_000,
  created_at: Date.now(),
  updated_at: Date.now(),
  ...claims,
});

describe("clerkAuth inbound auth", () => {
  beforeEach(() => {
    mocks.authenticateRequest.mockReset();
    mocks.getUser.mockReset();
    mocks.fetch.mockReset();
    mocks.fetch.mockImplementation(async () => {
      const state = await mocks.authenticateRequest.mock.results.at(-1)!.value;
      const auth = state.toAuth();
      return Response.json(opaqueVerification({ subject: auth.userId, client_id: auth.clientId }));
    });
    vi.stubGlobal("fetch", mocks.fetch);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("resolves and caches friendly activity labels without affecting auth", async () => {
    const auth = clerkAuth({
      publishableKey,
      secretKey: "sk_test_fake",
      allowedOAuthClientIds: ["client_connecta"],
      publicUrl: BASE,
    });
    mocks.getUser.mockResolvedValue({
      fullName: "  Zack   Bart ",
      firstName: "Zack",
      lastName: "Bart",
      username: "zack",
      primaryEmailAddressId: "primary",
      emailAddresses: [
        {
          id: "primary",
          emailAddress: "zack@example.com",
          verification: { status: "verified" },
        },
      ],
    });

    await expect(auth.activityActorLabel!("user_123")).resolves.toBe("Zack Bart");
    await expect(auth.activityActorLabel!("user_123")).resolves.toBe("Zack Bart");
    expect(mocks.getUser).toHaveBeenCalledTimes(1);

    mocks.getUser.mockResolvedValue({
      fullName: null,
      firstName: null,
      lastName: null,
      username: null,
      primaryEmailAddressId: "primary",
      emailAddresses: [
        {
          id: "primary",
          emailAddress: "operator@example.com",
          verification: { status: "verified" },
        },
      ],
    });
    await expect(auth.activityActorLabel!("user_email")).resolves.toBe("operator@example.com");

    mocks.getUser.mockRejectedValue(new Error("Clerk unavailable"));
    await expect(auth.activityActorLabel!("user_offline")).resolves.toBeUndefined();
    const callsAfterFailure = mocks.getUser.mock.calls.length;
    await expect(auth.activityActorLabel!("user_offline")).resolves.toBeUndefined();
    expect(mocks.getUser).toHaveBeenCalledTimes(callsAfterFailure);
  });

  it("INV-7: aborts the Clerk label transport and refuses a late cache write", async () => {
    let release!: (user: { fullName: string }) => void;
    mocks.getUser.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const auth = clerkAuth({ publishableKey, secretKey: "sk_test_fake" });
    const owner = new AbortController();
    const lookup = auth.activityActorLabel!("alice", owner.signal);
    await Promise.resolve();
    const signal = mocks.getUser.mock.calls.at(-1)![1] as AbortSignal;
    owner.abort();
    await expect(lookup).resolves.toBeUndefined();
    expect(signal.aborted).toBe(true);
    release({ fullName: "Late name" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    mocks.getUser.mockResolvedValueOnce({ fullName: "Current name" });
    await expect(auth.activityActorLabel!("alice")).resolves.toBe("Current name");
  });

  it("caps hung Clerk activity lookups across concurrent readers", async () => {
    vi.useFakeTimers();
    mocks.getUser.mockImplementation(() => new Promise(() => {}));
    const auth = clerkAuth({
      publishableKey,
      secretKey: "sk_test_fake",
      allowedOAuthClientIds: ["client_connecta"],
    });

    const lookups = Array.from({ length: 12 }, (_, index) => auth.activityActorLabel!(`user_${index}`));
    await Promise.resolve();
    expect(mocks.getUser).toHaveBeenCalledTimes(8);
    await vi.advanceTimersByTimeAsync(1_250);
    await expect(Promise.all(lookups)).resolves.toEqual(Array(12).fill(undefined));

    await vi.advanceTimersByTimeAsync(30_000);
    await expect(auth.activityActorLabel!("user_after_timeout")).resolves.toBeUndefined();
    expect(mocks.getUser).toHaveBeenCalledTimes(8);
  });

  it("refreshes Clerk browser sessions on connect and callback for OAuth", async () => {
    const authScope = "personal";
    const signedIn = () => ({
      status: "signed-in",
      headers: new Headers({ "Set-Cookie": "__session=fresh; Secure; HttpOnly" }),
      toAuth: () => ({
        isAuthenticated: true,
        userId: "alice",
        tokenType: "session_token",
        sessionClaims: { azp: BASE },
      }),
    });
    mocks.authenticateRequest.mockImplementation(async (request: Request) => {
      if (request.headers.get("authorization") === "Bearer alice") {
        return { status: "signed-in", headers: new Headers(), toAuth: () => browserFlowMcpAuth("alice") };
      }
      if (request.headers.get("cookie") === "__session=expired") {
        return {
          status: "handshake",
          headers: new Headers({
            Location: `https://clerk.example.com/v1/client/handshake?redirect_url=${encodeURIComponent(request.url)}`,
            "Set-Cookie": "__clerk_hs=refresh; Secure",
          }),
          toAuth: () => {
            throw new Error("handshake is not an identity");
          },
        };
      }
      return signedIn();
    });
    const finishAuth = vi.fn(async () => {});
    const connector: Connector = {
      id: "service",
      authScope,
      listTools: async () => [],
      callTool: async () => null,
      startAuth: async (ctx) => {
        await ctx.storage.set("state", "flow-state");
        return { state: "auth_required", authorizationUrl: "https://consent.example/authorize?state=flow-state" };
      },
      verifyState: async (state, ctx) => state === (await ctx.storage.get("state")),
      finishAuth,
    };
    const storage = memoryStorage();
    const app = createTestConnecta({
      connectors: [connector],
      storage,
      publicUrl: BASE,
      logger: "silent",
      vault: oauthVault(storage),
      auth: clerkAuth({ publishableKey, secretKey: "sk_test_fake", publicUrl: BASE }),
      maintainers: ["alice"],
    });
    try {
      const rpc = await readJsonRpc(
        await mcpRpc(
          app,
          "tools/call",
          { name: "authorize_connector", arguments: { connector: "service" } },
          { token: "alice" },
        ),
      );
      const link = JSON.parse(rpc.result.content[0].text).authorizationUrl;
      const handshake = await app.fetch(new Request(link, { headers: { Cookie: "__session=expired" } }));
      expect(handshake.status).toBe(307);
      expect(handshake.headers.get("Set-Cookie")).toContain("__clerk_hs=refresh");
      const started = await app.fetch(new Request(`${link}&start=1`, { headers: { Cookie: "__session=fresh" } }));
      expect(started.status).toBe(302);
      expect(mocks.authenticateRequest).toHaveBeenLastCalledWith(expect.any(Request), {
        acceptsToken: "session_token",
      });
      expect(started.headers.get("Location")).toContain("https://consent.example/authorize?");
      expect(started.headers.get("Set-Cookie")).toContain("__session=fresh");
      const callbackUrl = `${BASE}/oauth/callback/service?code=code&state=flow-state`;
      const refresh = await app.fetch(new Request(callbackUrl, { headers: { Cookie: "__session=expired" } }));
      expect(refresh.status).toBe(307);
      expect(new URL(refresh.headers.get("Location")!).searchParams.get("redirect_url")).toBe(callbackUrl);
      expect(finishAuth).not.toHaveBeenCalled();
      const completed = await app.fetch(new Request(callbackUrl, { headers: { Cookie: "__session=fresh" } }));
      expect(completed.status).toBe(200);
      expect(completed.headers.get("Set-Cookie")).toContain("__session=fresh");
      expect(finishAuth).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  describe("MCP OAuth resource binding", () => {
    const jwt = (claims: Record<string, unknown>) =>
      [
        btoa(JSON.stringify({ alg: "RS256", typ: "at+jwt", kid: "test" })),
        btoa(JSON.stringify({ sub: "user_123", ...claims })),
        btoa("signature"),
      ]
        .map((part) => part.replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_"))
        .join(".");

    function deployment(
      allowedOAuthClientIds: readonly string[] | undefined = ["client_connecta"],
      caller: "maintainer" | "member" = "maintainer",
    ) {
      const auth = clerkAuth({
        publishableKey,
        secretKey: "sk_test_fake",
        publicUrl: BASE,
        allowedOAuthClientIds,
      });
      return createTestConnecta({
        publicUrl: BASE,
        auth,
        storage: memoryStorage(),
        connectors: [
          api("calc", {
            description: "Test calculator",
            tools: [
              {
                name: "ping",
                description: "Return a test response",
                inputSchema: { type: "object", properties: {} },
                annotations: { readOnlyHint: true },
                handler: async () => "pong",
              },
            ],
          }),
        ],
        ...(caller === "maintainer"
          ? { maintainers: ["user_123"] }
          : { maintainers: ["user_maintainer"], pools: { support: { tools: ["calc"], members: ["user_123"] } } }),
      });
    }

    function authenticateOAuth(token: string, clientId = "client_connecta") {
      mocks.authenticateRequest.mockResolvedValue({
        toAuth: () => ({
          isAuthenticated: true,
          tokenType: "oauth_token",
          userId: "user_123",
          clientId,
          scopes: ["openid", "profile", "email"],
          getToken: async () => token,
        }),
      });
    }

    function mcpRequest(path: string) {
      return new Request(`${BASE}${path}`, {
        method: "POST",
        headers: {
          Authorization: "Bearer supplied-token",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
        }),
      });
    }

    async function expectUnauthorized(c: ReturnType<typeof deployment>) {
      const response = await c.fetch(mcpRequest("/mcp"));
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe(
        `Bearer error="invalid_token", resource_metadata="${BASE}/.well-known/oauth-protected-resource", scope="openid profile email"`,
      );
      expect(await response.json()).toMatchObject({ error: { code: "host_auth_required", retryable: false } });
      const metadata = await c.fetch(new Request(`${BASE}/.well-known/oauth-protected-resource`));
      expect(await metadata.json()).toMatchObject({ resource: `${BASE}/mcp` });
    }

    it.each([
      { aud: "https://other.test/mcp" },
      { aud: [] },
      { aud: [123, `${BASE}/mcp`] },
      { aud: `${BASE}/mcp`, resource: "https://other.test/mcp" },
    ])("rejects an unmatched or malformed binding even for an allowlisted client: %j", async (claims) => {
      authenticateOAuth(jwt(claims));
      await expectUnauthorized(deployment());
    });

    it("rejects another OAuth application on the same instance", async () => {
      authenticateOAuth("oat_verified", "client_other");
      await expectUnauthorized(deployment());
    });

    it.each(["maintainer", "member"] as const)(
      "accepts the canonical resource audience at /mcp for a %s without a fallback allowlist",
      async (caller) => {
        authenticateOAuth(jwt({ aud: `${BASE}/mcp` }));
        const response = await deployment([], caller).fetch(mcpRequest("/mcp"));
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('"serverInfo"');
        expect(mocks.authenticateRequest).toHaveBeenCalledWith(expect.any(Request), { acceptsToken: "oauth_token" });
      },
    );

    it("INV-4: refuses a pool-path audience at /mcp and serves no pool-path metadata", async () => {
      authenticateOAuth(jwt({ aud: `${BASE}/mcp/support` }));
      await expectUnauthorized(deployment(undefined, "member"));
      const metadata = await deployment(undefined, "member").fetch(
        new Request(`${BASE}/.well-known/oauth-protected-resource/mcp/support`),
      );
      expect(metadata.status).toBe(404);
      expect(await metadata.text()).not.toContain(`${BASE}/mcp/support`);
    });

    it.each(["maintainer", "member"] as const)("keeps allowlisted unbound tokens working for a %s", async (caller) => {
      authenticateOAuth("oat_verified");
      const response = await deployment(undefined, caller).fetch(mcpRequest("/mcp"));
      expect(response.status).toBe(200);
      await response.text();
    });

    it("rejects session tokens on MCP and keeps the same session working through authorizeUiIdentity", async () => {
      mocks.authenticateRequest.mockResolvedValue({
        toAuth: () => ({
          isAuthenticated: true,
          tokenType: "session_token",
          userId: "user_123",
          sessionClaims: { azp: BASE },
        }),
      });
      const c = deployment([]);
      await expectUnauthorized(c);
      const response = await c.fetch(
        new Request(`${BASE}/ui/data`, {
          headers: { Authorization: "Bearer supplied-token" },
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ connectors: [{ id: "calc" }] });
      expect(mocks.authenticateRequest).toHaveBeenLastCalledWith(expect.any(Request), {
        acceptsToken: "session_token",
      });
    });

    it("INV-4: accepts an app origin's session only as a Bearer from that origin on connection routes", async () => {
      const APP = "https://app.example.com";
      mocks.authenticateRequest.mockResolvedValue({
        toAuth: () => ({
          isAuthenticated: true,
          tokenType: "session_token",
          userId: "user_123",
          sessionClaims: { azp: APP },
        }),
      });
      const auth = clerkAuth({
        publishableKey,
        secretKey: "sk_test_fake",
        publicUrl: BASE,
        appOrigins: [APP, "http://localhost:5173"],
      });
      const status = async (path: string, headers: Record<string, string>) => {
        const result = await auth.authorize(new Request(`${BASE}${path}`, { headers }), BASE);
        return result.ok ? 200 : result.response.status;
      };
      const bearer = { Authorization: "Bearer app-session" };
      for (const path of [
        "/ui/api/connections",
        "/ui/oauth/notes",
        "/ui/credentials/notes",
        "/ui/credentials/notes/test",
      ])
        expect(await status(path, { ...bearer, Origin: APP }), path).toBe(200);
      for (const path of ["/ui/api/config", "/ui/data", "/ui/access-tokens", "/connect/notes", "/oauth/callback/notes"])
        expect(await status(path, { ...bearer, Origin: APP }), path).toBe(401);
      expect(await status("/ui/api/connections", bearer)).toBe(401);
      expect(await status("/ui/api/connections", { ...bearer, Origin: BASE })).toBe(401);
      expect(await status("/ui/api/connections", { ...bearer, Origin: "http://localhost:5173" })).toBe(401);
      expect(await status("/ui/api/connections", { Origin: APP, Cookie: "__session=app-session" })).toBe(401);
    });

    it.each([
      ["http://app.example.com"],
      ["https://app.example.com/"],
      ["https://*.example.com"],
      ["null"],
      ["https://app.example.com", "https://app.example.com"],
      [new URL(BASE).origin],
    ])("refuses the app origins %s", (...appOrigins) => {
      expect(() => clerkAuth({ publishableKey, secretKey: "sk_test_fake", publicUrl: BASE, appOrigins })).toThrow(
        "appOrigins",
      );
    });

    it("refuses a shared app origin that is not an app origin", () => {
      const options = { publishableKey, secretKey: "sk_test_fake", publicUrl: BASE };
      const APP = "https://app.example.com";
      expect(() => clerkAuth({ ...options, sharedAppOrigins: [APP] })).toThrow("sharedAppOrigins");
      expect(clerkAuth({ ...options, appOrigins: [APP], sharedAppOrigins: [APP] }).sharedAppOrigins).toEqual([APP]);
    });

    it("refuses the deployment's own origin when only the config names it", () => {
      const auth = clerkAuth({ publishableKey, secretKey: "sk_test_fake", appOrigins: [new URL(BASE).origin] });
      expect(() => createTestConnecta({ auth, publicUrl: BASE, storage: memoryStorage(), connectors: [] })).toThrow(
        /must not list this deployment's own publicUrl/,
      );
    });

    it.each([{ expired: true }, { subject: "user_other" }, { client_id: "client_other" }])(
      "rejects an opaque verification response that disagrees with SDK authentication: %j",
      async (claims) => {
        authenticateOAuth("oat_verified");
        mocks.fetch.mockResolvedValue(Response.json(opaqueVerification({ aud: [`${BASE}/mcp`], ...claims })));
        await expectUnauthorized(deployment());
      },
    );

    it.each([
      () => Response.json({ message: "oat_private" }, { status: 503 }),
      () =>
        Response.json(opaqueVerification({ aud: [`${BASE}/mcp`] }), {
          status: 302,
          headers: { Location: "https://api.clerk.com/oat_private" },
        }),
      () => {
        throw new Error("oat_private");
      },
    ])("fails closed on opaque verification failure without logging response contents", async (response) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        authenticateOAuth("oat_private");
        mocks.fetch.mockImplementation(response);
        await expectUnauthorized(deployment());
        expect(warn.mock.calls).toEqual([["[connecta] Clerk request denied", { reason: "oauth_verification_failed" }]]);
      } finally {
        warn.mockRestore();
      }
    });

    it("INV-6: does not log SDK rejection details or thrown errors", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        mocks.authenticateRequest.mockResolvedValue({
          status: "private-status",
          reason: "private-reason",
          message: "oat_private",
          toAuth: () => ({ isAuthenticated: false }),
        });
        await expectUnauthorized(deployment());
        mocks.authenticateRequest.mockRejectedValue(new Error("oat_private"));
        await expectUnauthorized(deployment());
        expect(warn.mock.calls).toEqual([
          ["[connecta] Clerk request denied", { reason: "authentication_failed" }],
          ["[connecta] Clerk request denied", { reason: "authentication_failed" }],
        ]);
        expect(mocks.fetch).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it("INV-4: rechecks opaque revocation on every request without an audience cache", async () => {
      authenticateOAuth("oat_verified");
      mocks.fetch
        .mockResolvedValueOnce(Response.json(opaqueVerification({ aud: `${BASE}/mcp` })))
        .mockResolvedValueOnce(Response.json(opaqueVerification({ aud: `${BASE}/mcp`, revoked: true })));
      const auth = clerkAuth({ publishableKey, secretKey: "sk_test_fake", publicUrl: BASE });
      expect((await auth.authorize(mcpRequest("/mcp"), BASE)).ok).toBe(true);
      expect((await auth.authorize(mcpRequest("/mcp"), BASE)).ok).toBe(false);
      expect(mocks.fetch).toHaveBeenCalledTimes(2);
    });

    it("checks token binding on every request even after caching an admitted user", async () => {
      const gate = vi.fn(() => true);
      const auth = clerkAuth({
        publishableKey,
        secretKey: "sk_test_fake",
        publicUrl: BASE,
        allowedOAuthClientIds: ["client_connecta"],
        gate,
      });
      authenticateOAuth("oat_verified");
      expect((await auth.authorize(mcpRequest("/mcp"), BASE)).ok).toBe(true);
      authenticateOAuth(jwt({ aud: "https://other.test/mcp" }));
      const result = await auth.authorize(mcpRequest("/mcp"), BASE);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.response.status).toBe(401);
      expect(gate).toHaveBeenCalledTimes(1);
    });

    it("never caches a gate verdict reached after its request was cancelled", async () => {
      const caller = new AbortController();
      const gate = vi.fn(() => {
        if (gate.mock.calls.length > 1) return true;
        caller.abort();
        return false;
      });
      const auth = clerkAuth({
        publishableKey,
        secretKey: "sk_test_fake",
        publicUrl: BASE,
        allowedOAuthClientIds: ["client_connecta"],
        gate,
      });
      authenticateOAuth("oat_verified");
      const cancelled = new Request(mcpRequest("/mcp"), { signal: caller.signal });
      expect((await auth.authorize(cancelled, BASE)).ok).toBe(false);
      expect((await auth.authorize(mcpRequest("/mcp"), BASE)).ok).toBe(true);
      expect(gate).toHaveBeenCalledTimes(2);
    });

    it("refuses a wildcard among unbound OAuth client IDs at construction", () => {
      expect(() =>
        clerkAuth({ publishableKey, secretKey: "sk_test_fake", publicUrl: BASE, allowedOAuthClientIds: ["*"] }),
      ).toThrowError(/non-wildcard/);
    });
  });

  describe("gate verdict cache under clock steps", () => {
    const start = new Date("2026-10-20T12:00:00Z").getTime();
    const HOUR = 60 * 60 * 1000;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date", "performance"] });
      vi.setSystemTime(start);
      mocks.authenticateRequest.mockResolvedValue({ toAuth: () => browserFlowMcpAuth("alice") });
    });

    function deployment(check: "gate" | "allowedDomains" = "gate") {
      let admitted = true;
      let email = "alice@example.com";
      const gate = vi.fn((userId: string): boolean | Promise<boolean> => userId === "alice" && admitted);
      mocks.getUser.mockImplementation(async () => ({
        primaryEmailAddressId: "idn_primary",
        emailAddresses: [{ id: "idn_primary", emailAddress: email, verification: { status: "verified" } }],
      }));
      const auth = clerkAuth({
        publishableKey,
        secretKey: "sk_test_fake",
        publicUrl: BASE,
        ...(check === "gate" ? { gate } : { allowedDomains: ["example.com"] }),
      });
      return {
        gate,
        authorize: async (user = "alice") => {
          mocks.authenticateRequest.mockResolvedValueOnce({ toAuth: () => browserFlowMcpAuth(user) });
          const request = new Request(`${BASE}/mcp`, {
            method: "POST",
            headers: { Authorization: "Bearer oauth-token" },
          });
          const result = await auth.authorize(request, BASE);
          return result.ok ? 200 : result.response.status;
        },
        setAdmitted: (value: boolean) => {
          if (check === "gate") admitted = value;
          else email = value ? "alice@example.com" : "alice@example.org";
        },
        asked: () => (check === "gate" ? gate : mocks.getUser).mock.calls.length,
      };
    }

    it.each([
      ["no step, at the lookup's start", 0, 200, 1],
      ["no step, a millisecond before 60 seconds", 59_999, 200, 1],
      ["a step forward to 60 seconds", 60_000, 403, 2],
      ["a step forward of an hour", HOUR, 403, 2],
      ["a step back of a millisecond", -1, 403, 2],
      ["a step back of an hour", -HOUR, 403, 2],
    ])(
      "INV-4: serves a cached admission only inside its 60-second window: %s",
      async (_label, offset, status, asked) => {
        const alice = deployment();
        expect(await alice.authorize()).toBe(200);
        alice.setAdmitted(false);
        vi.setSystemTime(start + offset);
        expect(await alice.authorize()).toBe(status);
        expect(alice.asked()).toBe(asked);
      },
    );

    it.each([
      ["no step, a millisecond before 30 seconds", 29_999, 403, 1],
      ["a step forward to 30 seconds", 30_000, 200, 2],
      ["a step back of a millisecond", -1, 200, 2],
    ])("serves a cached refusal only inside its 30-second window: %s", async (_label, offset, status, asked) => {
      const alice = deployment();
      alice.setAdmitted(false);
      expect(await alice.authorize()).toBe(403);
      alice.setAdmitted(true);
      vi.setSystemTime(start + offset);
      expect(await alice.authorize()).toBe(status);
      expect(alice.asked()).toBe(asked);
    });

    it.each(["gate", "allowedDomains"] as const)(
      "INV-4: asks %s again after the clock steps back an hour and refuses a user it now denies",
      async (check) => {
        const alice = deployment(check);
        expect(await alice.authorize()).toBe(200);
        alice.setAdmitted(false);
        for (const minutes of [0, 30, 59]) {
          vi.setSystemTime(start - HOUR + minutes * 60_000);
          expect(await alice.authorize()).toBe(403);
        }
        expect(alice.asked()).toBe(4);
      },
    );

    it.each([
      ["runs for ten seconds", 10_000, start + 60_000],
      ["sees the clock step back an hour", -HOUR, start - HOUR],
    ])("INV-4: measures an admission from its lookup's start when the lookup %s", async (_label, step, next) => {
      const alice = deployment();
      alice.gate.mockImplementationOnce(() => {
        vi.setSystemTime(start + step);
        return true;
      });
      expect(await alice.authorize()).toBe(200);
      alice.setAdmitted(false);
      vi.setSystemTime(next);
      expect(await alice.authorize()).toBe(403);
      expect(alice.asked()).toBe(2);
    });

    it.each(["monotonic", "wall-following"] as const)(
      "INV-4: caches no verdict when the clock steps back during its lookup, with a %s performance clock",
      async (model) => {
        const performanceNow =
          model === "wall-following" ? vi.spyOn(performance, "now").mockImplementation(() => Date.now()) : undefined;
        try {
          const alice = deployment();
          alice.gate.mockImplementationOnce(() => {
            vi.setSystemTime(start - HOUR);
            return true;
          });
          expect(await alice.authorize()).toBe(200);
          alice.setAdmitted(false);
          vi.setSystemTime(start + 30_000);
          expect(await alice.authorize()).toBe(403);
          expect(alice.asked()).toBe(2);
        } finally {
          performanceNow?.mockRestore();
        }
      },
    );

    it("INV-4: an admission past its window that no request read is not revived by a step back into it", async () => {
      const alice = deployment();
      expect(await alice.authorize()).toBe(200);
      alice.setAdmitted(false);
      vi.advanceTimersByTime(61_000);
      vi.setSystemTime(start + 30_000);
      expect(await alice.authorize()).toBe(403);
      expect(alice.asked()).toBe(2);
    });

    it.each([
      ["monotonic", "lookup"],
      ["monotonic", "cache"],
      ["wall", "lookup"],
      ["wall", "cache"],
    ] as const)(
      "INV-4: asks the gate again when the %s clock read at the %s is not a number",
      async (clock, reading) => {
        const alice = deployment();
        const nan = () =>
          (clock === "wall" ? vi.spyOn(Date, "now") : vi.spyOn(performance, "now")).mockReturnValue(Number.NaN);
        const atLookup = reading === "lookup" ? nan() : undefined;
        try {
          expect(await alice.authorize()).toBe(200);
        } finally {
          atLookup?.mockRestore();
        }
        alice.setAdmitted(false);
        const atCache = reading === "cache" ? nan() : undefined;
        try {
          expect(await alice.authorize()).toBe(403);
        } finally {
          atCache?.mockRestore();
        }
        expect(alice.asked()).toBe(2);
      },
    );

    it.each([
      ["the newer refusal settles first", [1, 0]],
      ["the older admission settles first", [0, 1]],
    ])("INV-4: a newer gate refusal outlives an older admission for the same user when %s", async (_label, order) => {
      const alice = deployment();
      const answers: ((allowed: boolean) => void)[] = [];
      let asked!: () => void;
      const nextAsk = () => new Promise<void>((resolve) => (asked = resolve));
      alice.gate.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            answers.push(resolve);
            asked();
          }),
      );
      let ask = nextAsk();
      const older = alice.authorize();
      await ask;
      ask = nextAsk();
      const newer = alice.authorize();
      await ask;
      const requests = [older, newer];
      const statuses: number[] = [];
      for (const index of order) {
        answers[index]!(index === 0);
        statuses[index] = await requests[index]!;
      }
      expect(statuses).toEqual([200, 403]);
      alice.gate.mockImplementation(() => true);
      expect(await alice.authorize()).toBe(403);
      expect(alice.asked()).toBe(2);
    });

    it.each([
      ['the string "no"', "no"],
      ['the string "true"', "true"],
      ["the number 1", 1],
      ["an object", {}],
      ['a promise of the string "yes"', Promise.resolve("yes")],
    ])("refuses when gate returns %s instead of true", async (_label, value) => {
      const alice = deployment();
      alice.gate.mockImplementation(() => value as unknown as boolean);
      expect(await alice.authorize()).toBe(403);
      expect(await alice.authorize()).toBe(403);
    });

    it("INV-4: caches each user's verdict apart from every other user's", async () => {
      const users = deployment();
      expect(await users.authorize("alice")).toBe(200);
      expect(await users.authorize("bob")).toBe(403);
      expect(await users.authorize("alice")).toBe(200);
      expect(await users.authorize("bob")).toBe(403);
      expect(users.gate.mock.calls.map(([user]) => user)).toEqual(["alice", "bob"]);
    });

    it("INV-4: an admission found expired stays expired when the clock steps back", async () => {
      const alice = deployment();
      expect(await alice.authorize()).toBe(200);
      vi.setSystemTime(start + 61_000);
      alice.gate.mockImplementationOnce(() => {
        throw new Error("gate unavailable");
      });
      expect(await alice.authorize()).toBe(403);
      alice.setAdmitted(false);
      vi.setSystemTime(start + 30_000);
      expect(await alice.authorize()).toBe(403);
      expect(alice.asked()).toBe(3);
    });
  });

  describe("allowedDomains", () => {
    const userWithEmail = (emailAddress: string, status: string | null = "verified") => ({
      primaryEmailAddressId: "idn_primary",
      emailAddresses: [
        {
          id: "idn_primary",
          emailAddress,
          verification: status === null ? null : { status },
        },
      ],
    });

    const authorize = async (options: Partial<Parameters<typeof clerkAuth>[0]>) => {
      mocks.authenticateRequest.mockResolvedValue({
        toAuth: () => ({
          isAuthenticated: true,
          userId: "user_123",
          tokenType: "oauth_token",
          clientId: "client_connecta",
          getToken: async () => "oat_verified",
        }),
      });
      const auth = clerkAuth({
        publishableKey,
        secretKey: "sk_test_fake",
        allowedOAuthClientIds: ["client_connecta"],
        publicUrl: BASE,
        ...options,
      });
      return auth.authorize(
        new Request(`${BASE}/mcp`, {
          method: "POST",
          headers: { Authorization: "Bearer oauth-token" },
        }),
        BASE,
      );
    };

    it("rejects lookalikes, subdomains and substrings of an allowed domain", async () => {
      for (const email of [
        "dev@evil-acme.com",
        "dev@acme.com.evil.com",
        "dev@mail.acme.com",
        "dev@acme.co",
        "dev@xacme.com",
        '"dev@acme.com"@evil.com',
      ]) {
        mocks.getUser.mockResolvedValue(userWithEmail(email));
        const result = await authorize({ allowedDomains: ["acme.com"] });
        expect(result.ok, email).toBe(false);
      }
    });

    it("fails closed when the email is missing, unverified or malformed", async () => {
      const cases = [
        { primaryEmailAddressId: null, emailAddresses: [] },
        { primaryEmailAddressId: "idn_primary", emailAddresses: [] },
        userWithEmail("dev@acme.com", "unverified"),
        userWithEmail("dev@acme.com", null),
        userWithEmail("not-an-email"),
        userWithEmail("@acme.com"),
      ];
      for (const user of cases) {
        mocks.getUser.mockResolvedValue(user);
        const result = await authorize({ allowedDomains: ["acme.com"] });
        expect(result.ok, JSON.stringify(user)).toBe(false);
        if (!result.ok) expect(result.response.status).toBe(403);
      }
    });

    it("denies an email domain that only matches once trimmed, dot-stripped or case-folded", async () => {
      for (const [allowed, email] of [
        ["acme.com", "dev@acme.com."],
        ["acme.com", "dev@ acme.com"],
        ["acme.com", "dev@acme.com\n"],
        ["akme.com", "dev@a\u212Ame.com"],
        ["bücher.example", "dev@bücher.example"],
      ]) {
        mocks.getUser.mockResolvedValue(userWithEmail(email!));
        const result = await authorize({
          allowedDomains: [allowed === "bücher.example" ? "xn--bcher-kva.example" : allowed!],
        });
        expect(result.ok, JSON.stringify(email)).toBe(false);
        if (!result.ok) expect(result.response.status).toBe(403);
      }
    });

    it.each([
      ["an empty list", [], /is empty/],
      ["one malformed entry beside a valid one", ["acme.com", "not a domain"], /is not a domain/],
      ["an internationalized domain not in punycode", ["bücher.example"], /is not a domain/],
    ])("refuses %s at construction", (_label, allowedDomains, error) => {
      expect(() =>
        clerkAuth({ publishableKey, secretKey: "sk_test_fake", publicUrl: BASE, allowedDomains }),
      ).toThrowError(error);
    });

    it("trims surrounding whitespace from an operator's allowlist entry", async () => {
      mocks.getUser.mockResolvedValue(userWithEmail("dev@acme.com"));
      expect((await authorize({ allowedDomains: [" acme.com "] })).ok).toBe(true);
    });

    it("answers 403 after a failed Clerk lookup without caching the refusal", async () => {
      mocks.authenticateRequest.mockResolvedValue({
        toAuth: () => ({
          isAuthenticated: true,
          userId: "user_123",
          tokenType: "oauth_token",
          clientId: "client_connecta",
          getToken: async () => "oat_verified",
        }),
      });
      const auth = clerkAuth({
        publishableKey,
        secretKey: "sk_test_fake",
        allowedOAuthClientIds: ["client_connecta"],
        publicUrl: BASE,
        allowedDomains: ["acme.com"],
      });
      const request = () =>
        auth.authorize(
          new Request(`${BASE}/mcp`, { method: "POST", headers: { Authorization: "Bearer oauth-token" } }),
          BASE,
        );
      mocks.getUser.mockReset();
      mocks.getUser.mockRejectedValueOnce(new Error("clerk 500")).mockResolvedValue(userWithEmail("dev@acme.com"));
      const refused = await request();
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.response.status).toBe(403);
      expect((await request()).ok).toBe(true);
      expect(mocks.getUser).toHaveBeenCalledTimes(2);
    });

    it("composes with `gate` — either one can deny", async () => {
      mocks.getUser.mockResolvedValue(userWithEmail("dev@acme.com"));
      await expect(authorize({ allowedDomains: ["acme.com"], gate: () => true })).resolves.toEqual({
        ok: true,
        userId: "user_123",
      });

      expect((await authorize({ allowedDomains: ["acme.com"], gate: () => false })).ok).toBe(false);

      const gate = vi.fn(() => true);
      mocks.getUser.mockResolvedValue(userWithEmail("dev@other.com"));
      expect((await authorize({ allowedDomains: ["acme.com"], gate })).ok).toBe(false);
      expect(gate).not.toHaveBeenCalled();
    });

    it("INV-6: logs checked domain denial reasons without user IDs, addresses, or domains", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const domain = `${"a".repeat(60)}.${"b".repeat(60)}.example.com`;
      mocks.getUser.mockResolvedValue(userWithEmail(`secret-person@${domain}`));
      await authorize({ allowedDomains: ["acme.com"] });
      expect(warn.mock.calls).toEqual([["[connecta] Clerk request denied", { reason: "email_domain_denied" }]]);
      const denied = JSON.stringify(warn.mock.calls);
      for (const canary of ["user_123", "secret-person", domain]) expect(denied).not.toContain(canary);

      warn.mockClear();
      mocks.getUser.mockResolvedValue(userWithEmail("secret-person@evil.com\n[connecta] forged"));
      await authorize({ allowedDomains: ["acme.com"] });
      expect(warn.mock.calls).toEqual([["[connecta] Clerk request denied", { reason: "verified_email_invalid" }]]);
      const malformed = JSON.stringify(warn.mock.calls);
      for (const canary of ["user_123", "secret-person", "evil.com", "forged"]) expect(malformed).not.toContain(canary);
      warn.mockRestore();
    });
  });

  describe("publishableKey validation", () => {
    const construct = (key: unknown) =>
      clerkAuth({
        publishableKey: key as string,
        secretKey: "sk_test_fake",
        allowedOAuthClientIds: ["client_connecta"],
        publicUrl: BASE,
      });

    it.each([
      ["the shipped placeholder", "pk_test_replace-me"],
      ["a key whose payload is not decodable base64", "pk_test_A"],
      ["a key that decodes to a non-domain", `pk_test_${btoa("localhost$")}`],
      ["a secret key in the publishable slot", "sk_test_deadbeef"],
    ])("refuses %s at construction", (_label, key) => {
      expect(() => construct(key)).toThrowError(/^clerkAuth: `publishableKey`/);
      expect(() => construct(key)).not.toThrowError(/atob|base64-encoded data/);
      if (typeof key === "string" && key !== "") {
        expect(() => construct(key)).not.toThrowError(new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      }
    });
  });
});

describe("Clerk SDK transport", () => {
  const transport = () =>
    vi.importActual<typeof import("../src/auth/clerk-transport.js")>("../src/auth/clerk-transport.js");
  const options = { publishableKey: `pk_test_${btoa("clerk.example.com$")}`, secretKey: "sk_test_fake" };

  afterEach(() => vi.unstubAllGlobals());

  it("stops reading an SDK response past its byte bound and cancels the upstream body", async () => {
    let pulls = 0;
    const cancel = vi.fn();
    const chunk = new Uint8Array(64 * 1024).fill(32);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (++pulls > 32) controller.close();
                else controller.enqueue(chunk);
              },
              cancel,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    const client = (await transport()).createByteReadingClerkClient(options);
    await expect(client.users.getUser("user_123")).rejects.toBeDefined();
    expect(pulls).toBeLessThanOrEqual(18);
    expect(cancel).toHaveBeenCalled();
  });

  it("sends no SDK log records, which telemetry.disabled does not cover", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    const client = (await transport()).createByteReadingClerkClient(options);
    client.telemetry.record({ event: "connecta-test", payload: {} });
    client.telemetry.recordLog({ level: "error", message: "connecta-test", timestamp: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Clerk signing keys", () => {
  const start = Date.parse("2026-12-11T12:00:00Z");
  const HOUR = 60 * 60 * 1000;
  const ALICE_SECRET = "sk_test_alice";
  const BOB_SECRET = "sk_test_bob";
  type PublicKey = { kid: string; kty: string; alg: string; use: string; n?: string; e?: string };
  type SigningKey = { kid: string; jwk: PublicKey; private: CryptoKey; pem: string };
  const keys: Record<"a" | "b" | "c" | "d", SigningKey> = {} as Record<"a" | "b" | "c" | "d", SigningKey>;

  beforeAll(async () => {
    for (const name of ["a", "b", "c", "d"] as const) {
      const pair = (await crypto.subtle.generateKey(
        { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
        true,
        ["sign", "verify"],
      )) as CryptoKeyPair;
      const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
      const spki = Buffer.from((await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer).toString(
        "base64",
      );
      const kid = `ins_key_${name}`;
      keys[name] = {
        kid,
        jwk: { kid, kty: "RSA", alg: "RS256", use: "sig", n: exported.n!, e: exported.e! },
        private: pair.privateKey,
        pem: `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----`,
      };
    }
  }, 30_000);

  let served: Map<string, () => Response | Promise<Response>>;
  let calls: string[];

  beforeEach(() => {
    mocks.bundledSdk = true;
    served = new Map();
    calls = [];
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.setSystemTime(start);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const secret = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        if (url !== "https://api.clerk.com/v1/jwks") return new Response(null, { status: 404 });
        calls.push(secret);
        const answer = served.get(secret);
        if (!answer) return new Response(null, { status: 401 });
        const response = answer();
        if (!(response instanceof Promise)) return response;
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
          void response.then(resolve, reject);
        });
      }),
    );
  });

  afterEach(() => {
    mocks.bundledSdk = false;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const timersWithSleep = () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(start);
  };

  const outcome = async (pending: Promise<number>) => {
    const settled: { status?: number } = {};
    void pending.then((status) => (settled.status = status));
    for (let turn = 0; turn < 1_000 && settled.status === undefined; turn++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    return settled.status ?? "pending";
  };

  const fetchesReach = async (count: number) => {
    while (calls.length < count) await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toHaveLength(count);
  };

  const serve = (secret: string, ...set: SigningKey[]) =>
    served.set(secret, () => Response.json({ keys: set.map((key) => key.jwk) }));

  const deployment = (secret = ALICE_SECRET, frontend = "clerk.example.com") =>
    clerkAuth({ publishableKey: `pk_test_${btoa(`${frontend}$`)}`, secretKey: secret, publicUrl: BASE });

  type Carrier = "session token" | "OAuth access token";

  const base64url = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes))
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
  const encoded = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));

  const claims = (carrier: Carrier) => {
    const now = Math.floor(Date.now() / 1000);
    const times = { iat: now - 5, nbf: now - 5, exp: now + 60 };
    return carrier === "session token"
      ? { sub: "user_alice", sid: "sess_alice", iss: "https://clerk.example.com", azp: BASE, ...times }
      : {
          sub: "user_alice",
          client_id: "client_assistant",
          iss: "https://clerk.example.com",
          aud: `${BASE}/mcp`,
          scope: "openid",
          jti: "oat_jwt_alice",
          ...times,
        };
  };

  const typ = (carrier: Carrier) => (carrier === "session token" ? "JWT" : "at+jwt");

  const signingInput = (kid: string, carrier: Carrier) =>
    `${encoded({ alg: "RS256", typ: typ(carrier), kid })}.${encoded(claims(carrier))}`;

  const signed = async (key: SigningKey, carrier: Carrier = "session token") => {
    const input = signingInput(key.kid, carrier);
    const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.private, new TextEncoder().encode(input));
    return `${input}.${base64url(new Uint8Array(signature))}`;
  };

  const unsigned = (kid: string, carrier: Carrier = "session token") => `${signingInput(kid, carrier)}.c2lnbmF0dXJl`;

  const verdict = async (
    auth: InboundAuth,
    token: string,
    carrier: Carrier = "session token",
    signal?: AbortSignal,
  ) => {
    const request = new Request(carrier === "session token" ? `${BASE}/ui/api/config` : `${BASE}/mcp`, {
      method: carrier === "session token" ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}` },
      ...(signal ? { signal } : {}),
    });
    const result = await auth.authorize(request, BASE);
    return result.ok ? 200 : result.response.status;
  };

  it.each<Carrier>(["session token", "OAuth access token"])(
    "INV-4: refuses a %s signed by a key Clerk withdrew once an unknown kid refetches the set",
    async (carrier) => {
      const alice = deployment();
      serve(ALICE_SECRET, keys.a, keys.b);
      expect(await verdict(alice, await signed(keys.b, carrier), carrier)).toBe(200);
      expect(await verdict(alice, await signed(keys.a, carrier), carrier)).toBe(200);
      expect(calls).toHaveLength(1);
      serve(ALICE_SECRET, keys.a);
      vi.advanceTimersByTime(30_000);
      expect(await verdict(alice, await signed(keys.b, carrier), carrier)).toBe(200);
      expect(calls).toHaveLength(1);
      expect(await verdict(alice, unsigned("ins_key_unseen", carrier), carrier)).toBe(401);
      expect(calls).toHaveLength(2);
      expect(await verdict(alice, await signed(keys.b, carrier), carrier)).toBe(401);
      expect(await verdict(alice, await signed(keys.a, carrier), carrier)).toBe(200);
      expect(calls).toHaveLength(2);
    },
  );

  it("INV-4: unseen kids inside the refetch limit share one fetch and are refused while cached keys keep verifying", async () => {
    const alice = deployment();
    serve(ALICE_SECRET, keys.a);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    expect(calls).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    let release!: () => void;
    served.set(
      ALICE_SECRET,
      () => new Promise<Response>((resolve) => (release = () => resolve(Response.json({ keys: [keys.a.jwk] })))),
    );
    const burst = Promise.all(Array.from({ length: 8 }, (_, i) => verdict(alice, unsigned(`ins_burst_${i}`))));
    await fetchesReach(2);
    for (let turn = 0; turn < 200; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toHaveLength(2);
    release();
    expect(await burst).toEqual(Array(8).fill(401));
    expect(calls).toHaveLength(2);
    serve(ALICE_SECRET, keys.a);
    for (let i = 0; i < 8; i++) expect(await verdict(alice, unsigned(`ins_serial_${i}`))).toBe(401);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    expect(calls).toHaveLength(2);
    vi.advanceTimersByTime(29_999);
    expect(await verdict(alice, unsigned("ins_late"))).toBe(401);
    expect(calls).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(await verdict(alice, unsigned("ins_later"))).toBe(401);
    expect(calls).toHaveLength(3);
  });

  it("trusts a key Clerk adds after the next refetch even while unknown kids take every refetch slot", async () => {
    const alice = deployment();
    serve(ALICE_SECRET, keys.a);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    for (let slot = 0; slot < 3; slot++) {
      vi.advanceTimersByTime(30_000);
      expect(await verdict(alice, unsigned(`ins_unseen_${slot}`))).toBe(401);
    }
    expect(calls).toHaveLength(4);
    serve(ALICE_SECRET, keys.a, keys.d);
    vi.advanceTimersByTime(10_000);
    expect(await verdict(alice, await signed(keys.d))).toBe(401);
    expect(calls).toHaveLength(4);
    vi.advanceTimersByTime(20_000);
    expect(await verdict(alice, unsigned("ins_unseen_next"))).toBe(401);
    expect(calls).toHaveLength(5);
    expect(await verdict(alice, await signed(keys.d))).toBe(200);
    expect(calls).toHaveLength(5);
  });

  it.each([
    ["a millisecond before five minutes", 299_999, 1],
    ["at five minutes", 300_000, 2],
  ])("keeps a fetched key set %s from the fetch's start", async (_label, age, fetches) => {
    const alice = deployment();
    let release!: () => void;
    served.set(
      ALICE_SECRET,
      () => new Promise<Response>((resolve) => (release = () => resolve(Response.json({ keys: [keys.a.jwk] })))),
    );
    const first = verdict(alice, await signed(keys.a));
    await fetchesReach(1);
    vi.advanceTimersByTime(5_000);
    release();
    expect(await first).toBe(200);
    serve(ALICE_SECRET, keys.a);
    vi.advanceTimersByTime(age - 5_000);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    expect(calls).toHaveLength(fetches);
  });

  it.each([
    ["the wall clock steps back a millisecond", () => vi.setSystemTime(start - 1)],
    ["the wall clock steps back an hour", () => vi.setSystemTime(start - HOUR)],
    ["the wall clock steps forward an hour", () => vi.setSystemTime(start + HOUR)],
    [
      "the monotonic clock reaches five minutes while the wall clock reads the fetch time",
      () => {
        vi.advanceTimersByTime(300_000);
        vi.setSystemTime(start);
      },
    ],
  ])("refetches the key set before trusting it again when %s", async (_label, step) => {
    const alice = deployment();
    serve(ALICE_SECRET, keys.a, keys.b);
    expect(await verdict(alice, await signed(keys.b))).toBe(200);
    serve(ALICE_SECRET, keys.a);
    step();
    expect(await verdict(alice, await signed(keys.b))).toBe(401);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it.each([
    ["the wall clock", () => vi.spyOn(Date, "now")],
    ["performance.now()", () => vi.spyOn(performance, "now")],
  ])("trusts no key and fetches nothing while %s reads no number", async (_label, spy) => {
    const alice = deployment();
    serve(ALICE_SECRET, keys.a);
    const token = await signed(keys.a);
    expect(await verdict(alice, token)).toBe(200);
    const clock = spy().mockReturnValue(Number.NaN);
    expect(await verdict(alice, token)).toBe(401);
    expect(await verdict(alice, unsigned("ins_key_unseen"))).toBe(401);
    clock.mockRestore();
    expect(calls).toHaveLength(1);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("fetches nothing for a token whose kid is missing, empty or not a string", async () => {
    const alice = deployment();
    serve(ALICE_SECRET, keys.a);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    vi.advanceTimersByTime(30_000);
    const headed = (header: Record<string, unknown>) =>
      `${encoded({ alg: "RS256", typ: "JWT", ...header })}.${encoded(claims("session token"))}.c2lnbmF0dXJl`;
    expect(await verdict(alice, headed({}))).toBe(401);
    expect(await verdict(alice, headed({ kid: "" }))).toBe(401);
    expect(await verdict(alice, headed({ kid: 7 }))).toBe(401);
    expect(calls).toHaveLength(1);
    expect(await verdict(alice, headed({ kid: "__proto__" }))).toBe(401);
    expect(calls).toHaveLength(2);
  });

  it("resolves keys from the instance's own set even when an untyped jwtKey is passed", async () => {
    const alice = clerkAuth({
      publishableKey: `pk_test_${btoa("clerk.example.com$")}`,
      secretKey: ALICE_SECRET,
      publicUrl: BASE,
      jwtKey: keys.b.pem,
    } as Parameters<typeof clerkAuth>[0]);
    serve(ALICE_SECRET, keys.a);
    expect(await verdict(alice, await signed(keys.b))).toBe(401);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("INV-4: never verifies one Clerk instance's tokens with another instance's keys in the same process", async () => {
    const alice = deployment(ALICE_SECRET, "clerk.example.com");
    const bob = deployment(BOB_SECRET, "clerk.example.org");
    serve(ALICE_SECRET, keys.a);
    serve(BOB_SECRET, keys.b);
    const aliceToken = await signed(keys.a);
    expect(await verdict(alice, aliceToken)).toBe(200);
    expect(await verdict(bob, aliceToken)).toBe(401);
    expect(await verdict(bob, await signed(keys.b))).toBe(200);
    expect(await verdict(alice, await signed(keys.b))).toBe(401);
    expect(calls).toEqual([ALICE_SECRET, BOB_SECRET]);
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["an error status", () => Response.json({ keys: [keys.c.jwk] }, { status: 500 })],
    ["a rate limit", () => Response.json({ keys: [keys.c.jwk] }, { status: 429, headers: { "Retry-After": "1" } })],
    ["a redirect", () => new Response(null, { status: 302, headers: { Location: "https://keys.example/jwks" } })],
    ["a network failure", () => Promise.reject(new TypeError("fetch failed"))],
    [
      "a key set with no usable key",
      () => Response.json({ keys: [{ kid: "ins_key_bare" }, { ...keys.c.jwk, kid: "" }] }),
    ],
    ["a key set naming one kid twice", () => Response.json({ keys: [keys.c.jwk, keys.c.jwk] })],
    ["an empty key set", () => Response.json({ keys: [] })],
    ["a body that is not a key set", () => Response.json([keys.c.jwk])],
  ])("INV-4: keeps the previous key set until its own expiry after %s", async (_label, failure) => {
    const alice = deployment();
    serve(ALICE_SECRET, keys.a, keys.b);
    expect(await verdict(alice, await signed(keys.b))).toBe(200);
    vi.advanceTimersByTime(30_000);
    served.set(ALICE_SECRET, failure);
    expect(await verdict(alice, unsigned("ins_key_unseen"))).toBe(401);
    expect(calls).toHaveLength(2);
    expect(await verdict(alice, await signed(keys.c))).toBe(401);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    expect(await verdict(alice, await signed(keys.b))).toBe(200);
    vi.advanceTimersByTime(269_999);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    expect(calls).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(await verdict(alice, await signed(keys.a))).toBe(401);
    expect(calls).toHaveLength(3);
  });

  it("skips a fetched entry without a string kid and kty and trusts the set's other keys", async () => {
    const alice = deployment();
    served.set(ALICE_SECRET, () => Response.json({ keys: [{ ...keys.c.jwk, kty: ["RSA"] }, keys.a.jwk] }));
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    expect(await verdict(alice, await signed(keys.c))).toBe(401);
    expect(calls).toHaveLength(1);
  });

  it("waits a second after a failed fetch before fetching again", async () => {
    timersWithSleep();
    const alice = deployment();
    served.set(ALICE_SECRET, () => new Response(null, { status: 500 }));
    expect(await verdict(alice, await signed(keys.a))).toBe(401);
    expect(calls).toHaveLength(1);
    serve(ALICE_SECRET, keys.a);
    const retried = verdict(alice, await signed(keys.a));
    expect(await outcome(retried)).toBe("pending");
    vi.advanceTimersByTime(999);
    expect(await outcome(retried)).toBe("pending");
    expect(calls).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(await retried).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("waits out a rate limit's Retry-After and refuses callers that would wait more than a second", async () => {
    timersWithSleep();
    const alice = deployment();
    served.set(ALICE_SECRET, () => new Response(null, { status: 429, headers: { "Retry-After": "5" } }));
    expect(await verdict(alice, await signed(keys.a))).toBe(401);
    expect(calls).toHaveLength(1);
    serve(ALICE_SECRET, keys.a);
    expect(await verdict(alice, await signed(keys.a))).toBe(401);
    vi.advanceTimersByTime(3_999);
    expect(await verdict(alice, await signed(keys.a))).toBe(401);
    expect(calls).toHaveLength(1);
    vi.advanceTimersByTime(1);
    const retried = verdict(alice, await signed(keys.a));
    expect(await outcome(retried)).toBe("pending");
    vi.advanceTimersByTime(999);
    expect(await outcome(retried)).toBe("pending");
    expect(calls).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(await retried).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("replaces a fetch still unsettled a second past its deadline and discards its late answer", async () => {
    const alice = deployment();
    serve(ALICE_SECRET, keys.a);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    vi.advanceTimersByTime(300_000);
    const releases: ((set: SigningKey[]) => void)[] = [];
    served.set(
      ALICE_SECRET,
      () =>
        new Promise<Response>((resolve) =>
          releases.push((set) => resolve(Response.json({ keys: set.map((key) => key.jwk) }))),
        ),
    );
    const stalled = verdict(alice, await signed(keys.a));
    await fetchesReach(2);
    vi.advanceTimersByTime(11_999);
    const joined = verdict(alice, await signed(keys.a));
    for (let turn = 0; turn < 200; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toHaveLength(2);
    vi.advanceTimersByTime(1);
    const replacing = verdict(alice, await signed(keys.a));
    await fetchesReach(3);
    releases[1]!([keys.a]);
    expect(await replacing).toBe(200);
    expect(await joined).toBe(200);
    releases[0]!([keys.b]);
    expect(await stalled).toBe(200);
    expect(await verdict(alice, await signed(keys.b))).toBe(401);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    expect(calls).toHaveLength(3);
  });

  it("resolves a browser handshake's signing key from the same key set", async () => {
    const alice = deployment();
    serve(ALICE_SECRET, keys.a);
    const handshake = async (key: SigningKey, kid = key.kid) => {
      const input = `${encoded({ alg: "RS256", typ: "JWT", kid })}.${encoded({
        handshake: [`__session=${await signed(keys.a)}; Path=/; SameSite=Lax`],
      })}`;
      const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.private, new TextEncoder().encode(input));
      const request = new Request(
        `${BASE}/connect/crm?__clerk_handshake=${input}.${base64url(new Uint8Array(signature))}`,
        { headers: { Accept: "text/html", "Sec-Fetch-Dest": "document" } },
      );
      const result = await alice.authorize(request, BASE);
      return result.ok ? 200 : result.response.status;
    };
    expect(await handshake(keys.a)).toBe(200);
    expect(await handshake(keys.b)).not.toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("INV-7: a caller that leaves does not cancel the refetch other callers are waiting for", async () => {
    const alice = deployment();
    serve(ALICE_SECRET, keys.a);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    vi.advanceTimersByTime(30_000);
    let release!: () => void;
    served.set(
      ALICE_SECRET,
      () => new Promise<Response>((resolve) => (release = () => resolve(Response.json({ keys: [keys.d.jwk] })))),
    );
    const starter = new AbortController();
    const leaving = verdict(alice, unsigned("ins_key_unseen"), "session token", starter.signal);
    await fetchesReach(2);
    const waiting = verdict(alice, await signed(keys.d));
    starter.abort();
    release();
    expect(await leaving).toBe(401);
    expect(await waiting).toBe(200);
    expect(await verdict(alice, await signed(keys.a))).toBe(401);
    expect(calls).toHaveLength(2);
  });

  it("INV-7: a caller that joins a refetch and leaves is refused before the refetch settles", async () => {
    const alice = deployment();
    serve(ALICE_SECRET, keys.a);
    expect(await verdict(alice, await signed(keys.a))).toBe(200);
    vi.advanceTimersByTime(300_000);
    let release!: () => void;
    served.set(
      ALICE_SECRET,
      () => new Promise<Response>((resolve) => (release = () => resolve(Response.json({ keys: [keys.a.jwk] })))),
    );
    const starter = verdict(alice, await signed(keys.a));
    await fetchesReach(2);
    const joiner = new AbortController();
    const joining = verdict(alice, await signed(keys.a), "session token", joiner.signal);
    expect(await outcome(joining)).toBe("pending");
    joiner.abort();
    expect(await joining).toBe(401);
    expect(calls).toHaveLength(2);
    release();
    expect(await starter).toBe(200);
    expect(calls).toHaveLength(2);
  });
});

describe("resolved publicUrl", () => {
  const auth = (publicUrl?: string) =>
    clerkAuth({ publishableKey, secretKey: "sk_test_fake", ...(publicUrl !== undefined ? { publicUrl } : {}) });
  const deployment = (config: Partial<Parameters<typeof createTestConnecta>[0]>) =>
    createTestConnecta({ connectors: [], logger: "silent", maintainers: ["alice"], ...config });

  it("INV-11: refuses Clerk with neither its own publicUrl nor the deployment's", () => {
    expect(() => deployment({ auth: auth() })).toThrow(/publicUrl is required with clerkAuth/);
    expect(() => deployment({ auth: [auth()] })).toThrow(/clerkAuth\({ publicUrl }\)/);
  });

  it.each(["", "not a url", "ftp://connecta.example", "https://user:pass@connecta.example"])(
    "INV-11: refuses the clerkAuth publicUrl %j",
    (publicUrl) => {
      expect(() => auth(publicUrl)).toThrow(/clerkAuth: `publicUrl` must be an absolute http\(s\) URL/);
    },
  );

  it.each([
    ["the deployment's", { publicUrl: BASE, auth: auth() }, BASE],
    ["Clerk's own", { auth: auth(BASE) }, BASE],
    ["an explicit loopback", { publicUrl: "http://localhost:8787", auth: auth() }, "http://localhost:8787"],
  ])("resolves %s publicUrl whatever Host the request names", async (_name, config, resource) => {
    const app = deployment(config);
    try {
      const response = await app.fetch(
        new Request("https://attacker.example/.well-known/oauth-protected-resource/mcp"),
      );
      expect(await response.json()).toMatchObject({ resource: `${resource}/mcp` });
    } finally {
      await app.close();
    }
  });

  it("INV-4: checks a token's resource against the configured URL, not the Host", async () => {
    const attacker = "https://attacker.example";
    const app = deployment({ publicUrl: BASE, auth: auth() });
    const post = () =>
      app.fetch(
        new Request(`${attacker}/mcp`, {
          method: "POST",
          headers: { Authorization: "Bearer mcp-oauth-token", "Content-Type": "application/json" },
          body: "{}",
        }),
      );
    const signedInWith = (audience: string) =>
      mocks.authenticateRequest.mockResolvedValue({
        status: "signed-in",
        headers: new Headers(),
        toAuth: () => browserFlowMcpAuth("alice", audience),
      });
    try {
      signedInWith(`${attacker}/mcp`);
      expect((await post()).status).toBe(401);
      signedInWith(`${BASE}/mcp`);
      expect((await post()).status).not.toBe(401);
    } finally {
      await app.close();
    }
  });

  it("INV-4: pins a session's azp to the configured URL, not the Host", async () => {
    const attacker = "https://attacker.example";
    const provider = auth();
    const authorize = vi.spyOn(provider, "authorize");
    const app = deployment({ publicUrl: BASE, auth: provider });
    const signedInWith = (azp: string) =>
      mocks.authenticateRequest.mockResolvedValue({
        toAuth: () => ({ isAuthenticated: true, userId: "alice", tokenType: "session_token", sessionClaims: { azp } }),
      });
    try {
      signedInWith(attacker);
      await app.fetch(new Request(`${attacker}/mcp`, { method: "POST", headers: { Authorization: "Bearer session" } }));
      expect(authorize.mock.calls.at(-1)?.[1]).toBe(BASE);
      const session = () =>
        provider.authorize(
          new Request(`${attacker}/ui/data`, { method: "POST", headers: { Authorization: "Bearer session" } }),
          BASE,
        );
      const refused = await session();
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.response.status).toBe(401);
      signedInWith(BASE);
      expect((await session()).ok).toBe(true);
    } finally {
      await app.close();
    }
  });
});
