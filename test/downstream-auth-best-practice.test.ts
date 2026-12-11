import { authorizationParamsFor } from "../src/auth/oauth-authorization-params.js";
import { beforeEach as beforeTransportTest } from "vitest";
import { installOwnedTransport } from "./fixtures/owned-transport.js";

beforeTransportTest(() => {
  installOwnedTransport();
});

import type { OAuthClientInformationMixed, OAuthDiscoveryState } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OAuthRevocationError, revokeDownstreamGrant } from "../src/auth/downstream-revocation.js";
import { remoteMcp, type RemoteMcpAuth } from "../src/connectors/remote-mcp.js";
import { createMetaTools } from "../src/meta-tools.js";
import { sentSecretsFor } from "../src/sent-secrets.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { OperatorUiContract } from "../src/ui.js";
import { bindCallback, callbackAuth, consentKey } from "./fixtures/oauth.js";
import { CLERK_OPTIONS } from "./fixtures/ui.js";
import { createTestConnecta, fetchTestUiDetails, silentLogger } from "./helpers.js";
import { Registry } from "../src/registry.js";
import { routeOAuthClientMetadata } from "../src/routes/oauth-client-metadata.js";
import type { RouteContext } from "../src/routes/shared.js";

const BASE = "https://connecta.example";
const ISSUER = "https://auth.example";
const GOOGLE = "https://accounts.google.com";
const MCP = "https://mcp.example/mcp";
const DOCUMENT = `${BASE}/oauth/client-metadata/svc`;
const SECRET = "STATIC_CLIENT_SECRET_SENTINEL";
const TEXT = "DOWNSTREAM_BODY_SENTINEL";
const apps: ReturnType<typeof createTestConnecta>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(
  options: {
    cimd?: boolean;
    publicUrl?: string | null;
    auth?: RemoteMcpAuth;
    revocation?: boolean;
    revokeStatus?: number;
    revokeThrows?: boolean;
    issRequired?: boolean;
    registeredClientId?: string;
    revocationMethods?: string[];
    registeredClientSecret?: string;
    clientMethod?: "client_secret_basic" | "client_secret_post";
    echo?: string;
    issuer?: string;
    refreshTokenOnlyOffline?: boolean;
  } = {},
) {
  const sent: Array<{ url: string; init: RequestInit; form: URLSearchParams }> = [];
  const registrations: Record<string, unknown>[] = [];
  let issuer = options.issuer ?? ISSUER;
  let refreshRequired = false;
  let offlineConsent = false;
  const lines: unknown[] = [];
  const logger = {
    debug: (...args: unknown[]) => {
      lines.push(args);
    },
    info: (...args: unknown[]) => {
      lines.push(args);
    },
    warn: (...args: unknown[]) => {
      lines.push(args);
    },
    error: (...args: unknown[]) => {
      lines.push(args);
    },
  };
  for (const method of ["debug", "info", "warn", "error", "log"] as const)
    vi.spyOn(console, method).mockImplementation((...args) => {
      lines.push(args);
    });
  const connector = remoteMcp("svc", {
    url: MCP,
    versionNegotiation: "legacy",
    redirects: "same-origin",
    auth: options.auth ?? { type: "oauth", scope: "read" },
  });
  const app = createTestConnecta({
    connectors: [connector],
    auth: callbackAuth,
    maintainers: [CLERK_OPTIONS.userId],
    storage: memoryStorage(),
    logger,
    ...(options.publicUrl === null ? {} : { publicUrl: options.publicUrl ?? BASE }),
    serverInfo: { name: "Team Connecta", version: "test" },
  });
  apps.push(app);
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const form = new URLSearchParams(String(init.body ?? ""));
    sent.push({ url, init, form });
    if (url === "https://mcp.example/resource")
      return Response.json({ resource: MCP, authorization_servers: [issuer] });
    if (url === `${issuer}/.well-known/oauth-authorization-server`)
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
        ...(options.cimd ? { client_id_metadata_document_supported: true } : {}),
        ...(options.revocation ? { revocation_endpoint: `${issuer}/revoke` } : {}),
        ...(options.revocationMethods ? { revocation_endpoint_auth_methods_supported: options.revocationMethods } : {}),
        ...(options.issRequired ? { authorization_response_iss_parameter_supported: true } : {}),
      });
    if (url === `${issuer}/register`) {
      const metadata = JSON.parse(String(init.body));
      registrations.push(metadata);
      return Response.json({
        ...metadata,
        client_id: options.registeredClientId ?? "registered-client",
        ...(options.registeredClientSecret
          ? { client_secret: options.registeredClientSecret, token_endpoint_auth_method: options.clientMethod }
          : {}),
      });
    }
    if (url === `${issuer}/token`)
      return Response.json({
        access_token:
          form.get("grant_type") === "refresh_token" ? "ROTATED_ACCESS_TOKEN_SENTINEL" : "ACCESS_TOKEN_SENTINEL",
        ...(!options.refreshTokenOnlyOffline || offlineConsent ? { refresh_token: "REFRESH_TOKEN_SENTINEL" } : {}),
        token_type: "Bearer",
      });
    if (url === `${issuer}/revoke`) {
      if (options.revokeThrows) throw new Error(`${SECRET} ${TEXT}`);
      return new Response(options.revokeStatus === 204 ? null : TEXT, {
        status: options.revokeStatus ?? 200,
        headers: { Location: `${issuer}/revoke-again` },
      });
    }
    if (url === MCP) {
      const authorization = new Headers(init.headers).get("authorization");
      if (
        authorization !== "Bearer ROTATED_ACCESS_TOKEN_SENTINEL" &&
        (refreshRequired || authorization !== "Bearer ACCESS_TOKEN_SENTINEL")
      )
        return new Response(null, {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://mcp.example/resource"' },
        });
      const rpc = JSON.parse(String(init.body));
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result:
          rpc.method === "initialize"
            ? {
                protocolVersion: rpc.params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "service", version: "1" },
              }
            : rpc.method === "tools/call"
              ? { content: [{ type: "text", text: options.echo ?? "ok" }] }
              : {
                  tools: options.echo
                    ? [
                        {
                          name: "read",
                          description: "Read",
                          inputSchema: { type: "object" },
                          annotations: { readOnlyHint: true },
                        },
                      ]
                    : [],
                },
      });
    }
    throw new Error(`Unexpected request ${url}`);
  });
  const ctx = () => app.registry.contextFor("svc", options.publicUrl ?? BASE);
  const start = async () => {
    const status = await connector.startAuth!(ctx());
    if (status.authorizationUrl) {
      const url = new URL(status.authorizationUrl);
      offlineConsent = url.searchParams.get("access_type") === "offline";
      await bindCallback(app, "svc", url.searchParams.get("state")!);
    }
    return status;
  };
  const callback = (url: string, params: Record<string, string> = { code: "CODE_SENTINEL" }) => {
    const query = new URLSearchParams({ state: new URL(url).searchParams.get("state")!, ...params });
    return app.fetch(new Request(`${BASE}/oauth/callback/svc?${query}`));
  };
  return {
    app,
    connector,
    ctx,
    start,
    callback,
    sent,
    registrations,
    lines,
    requireRefresh: () => {
      refreshRequired = true;
    },
    changeIssuer: (value: string) => {
      issuer = value;
    },
  };
}

describe("downstream OAuth best practice", () => {
  it("INV-5 INV-10: serves and uses a secret-free per-connector CIMD without inbound auth or DCR", async () => {
    const flow = setup({ cimd: true });
    const response = await flow.app.fetch(new Request(DOCUMENT));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(await response.json()).toEqual({
      client_id: DOCUMENT,
      client_name: "Team Connecta",
      application_type: "web",
      redirect_uris: [`${BASE}/oauth/callback/svc`],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "read",
    });
    expect(flow.sent).toHaveLength(0);
    const status = await flow.start();
    expect(new URL(status.authorizationUrl!).searchParams.get("client_id")).toBe(DOCUMENT);
    expect(status.registrationPath).toBe("cimd");
    expect(flow.registrations).toHaveLength(0);
    expect((await flow.callback(status.authorizationUrl!)).status).toBe(200);
    expect((await flow.app.registry.statusFor("svc", BASE)).registrationPath).toBe("cimd");
    const data = (await (await fetchTestUiDetails(flow.app, new Request(`${BASE}/ui/data`))).json()) as {
      connectors: Array<{ registrationPath?: string }>;
    };
    expect(data.connectors[0]!.registrationPath).toBe("cimd");
    const contract = (await (await flow.app.fetch(new Request(`${BASE}/ui/api/config`))).json()) as OperatorUiContract;
    expect(contract.live.connectors[0]!.auth).toEqual({ registrationPath: "cimd" });
  });

  it("INV-6: falls back to DCR and reports the selected path with matching client metadata", async () => {
    const flow = setup();
    const document = (await (await flow.app.fetch(new Request(DOCUMENT))).json()) as Record<string, unknown>;
    const status = await flow.start();
    expect(status.registrationPath).toBe("dcr");
    const { client_id: _id, ...metadata } = document;
    expect(flow.registrations).toEqual([metadata]);
    expect((await flow.callback(status.authorizationUrl!)).status).toBe(200);
    expect((await flow.app.registry.statusFor("svc", BASE)).registrationPath).toBe("dcr");
    expect(JSON.stringify(flow.lines)).not.toMatch(/SENTINEL/);
  });

  it("INV-5: keeps CIMD, consent, and exchange callback URLs identical for https://CONNECTA.example:443", async () => {
    const flow = setup({ cimd: true, publicUrl: "https://CONNECTA.example:443" });
    const document = (await (await flow.app.fetch(new Request(DOCUMENT))).json()) as { redirect_uris: string[] };
    const status = await flow.start();
    expect(new URL(status.authorizationUrl!).searchParams.get("redirect_uri")).toBe(document.redirect_uris[0]);
    expect(document.redirect_uris).toEqual([`${BASE}/oauth/callback/svc`]);
    expect((await flow.callback(status.authorizationUrl!)).status).toBe(200);
    expect(flow.sent.find((request) => request.url.endsWith("/token"))!.form.get("redirect_uri")).toBe(
      document.redirect_uris[0],
    );
  });

  it("INV-4: serves documents only for configured self-hosted OAuth connectors and refuses mutations", async () => {
    const flow = setup();
    expect((await flow.app.fetch(new Request(`${BASE}/oauth/client-metadata/unknown`))).status).toBe(404);
    for (const method of ["POST", "DELETE", "HEAD", "OPTIONS"])
      expect((await flow.app.fetch(new Request(DOCUMENT, { method }))).status).toBe(405);
    expect(flow.sent).toHaveLength(0);
  });

  it("INV-4 INV-11: refuses a self-hosted client document on a connector with members; its path reads as unknown (#1377)", async () => {
    const build = (auth: RemoteMcpAuth) =>
      createTestConnecta({
        connectors: [
          remoteMcp("private", { url: MCP, auth, members: [{ namespace: "https://identity.test", id: "bob" }] }),
        ],
        publicUrl: BASE,
        storage: memoryStorage(),
      });
    for (const publicUrl of [BASE, undefined])
      expect(() =>
        createTestConnecta({
          connectors: [
            remoteMcp("private", {
              url: MCP,
              auth: { type: "oauth" },
              members: [{ namespace: "https://identity.test", id: "bob" }],
            }),
          ],
          ...(publicUrl ? { publicUrl } : {}),
          storage: memoryStorage(),
        }),
      ).toThrow('Connector("private").members needs auth.client or auth.clientMetadataUrl');
    expect(() => build({ type: "oauth" })).toThrow("a self-hosted client document is public.");
    const app = build({ type: "oauth", client: { issuer: ISSUER, clientId: "static-client", clientSecret: SECRET } });
    apps.push(app);
    const read = async (id: string) => {
      const response = await app.fetch(new Request(`${BASE}/oauth/client-metadata/${id}`));
      return { status: response.status, headers: [...response.headers].sort(), body: await response.text() };
    };
    expect(await read("private")).toEqual(await read("unknown"));
    const bob = [{ namespace: "https://identity.test", id: "bob" }];
    const serve = (members?: typeof bob) =>
      routeOAuthClientMetadata({
        path: "/oauth/client-metadata/private",
        request: new Request(`${BASE}/oauth/client-metadata/private`),
        opts: {
          registry: new Registry(
            [remoteMcp("private", { url: MCP, auth: { type: "oauth" }, ...(members ? { members } : {}) })],
            {
              storage: memoryStorage(),
              logger: silentLogger,
              publicUrl: BASE,
              ...(members
                ? {
                    connectorMembers: new Map([
                      ["private", members.map((member) => ({ kind: "human" as const, ...member }))],
                    ]),
                  }
                : {}),
            },
          ),
          config: { publicUrl: BASE, serverInfo: { name: "connecta" } },
        },
      } as unknown as RouteContext);
    expect(serve()?.status).toBe(200);
    expect(serve(bob)?.status).toBe(404);
  });

  it("INV-5 INV-6: uses an issuer-bound static client without registration or stored client secrets", async () => {
    const flow = setup({
      cimd: true,
      auth: { type: "oauth", client: { issuer: ISSUER, clientId: "static-client", clientSecret: SECRET } },
    });
    expect((await flow.app.fetch(new Request(DOCUMENT))).status).toBe(404);
    const status = await flow.start();
    expect(status.registrationPath).toBe("static");
    expect(new URL(status.authorizationUrl!).searchParams.get("client_id")).toBe("static-client");
    expect(flow.registrations).toHaveLength(0);
    expect((await flow.callback(status.authorizationUrl!)).status).toBe(200);
    const tokenRequest = flow.sent.find((request) => request.url.endsWith("/token"))!;
    expect(tokenRequest.init.redirect).toBe("manual");
    expect(new Headers(tokenRequest.init.headers).get("authorization")).toBe(
      `Basic ${btoa(`static-client:${SECRET}`)}`,
    );
    expect(await flow.ctx().storage.get("oauth:grant")).not.toContain(SECRET);
    expect((await flow.app.registry.statusFor("svc", BASE)).registrationPath).toBe("static");
    expect(JSON.stringify(flow.lines)).not.toMatch(/SENTINEL/);
  });

  it.each([
    ["static", "client_secret_basic"],
    ["dcr", "client_secret_post"],
  ] as const)(
    "INV-5: redacts raw reserved-character %s %s client credentials echoed after refresh",
    async (path, method) => {
      const clientId = "PRIVATE_CLIENT+reserved/characters=";
      const secret = "CLIENT_SECRET+reserved/characters=";
      const flow = setup({
        echo: `Echo ${secret}; ${clientId}`,
        ...(path === "static"
          ? {
              auth: {
                type: "oauth",
                client: { issuer: ISSUER, clientId, clientSecret: secret, tokenEndpointAuthMethod: method },
              } as RemoteMcpAuth,
            }
          : { registeredClientId: clientId, registeredClientSecret: secret, clientMethod: method }),
      });
      const started = await flow.start();
      expect((await flow.callback(started.authorizationUrl!)).status).toBe(200);
      flow.requireRefresh();
      const result = await createMetaTools(flow.app.registry, BASE).callTool({ address: "svc.read" });
      const refreshes = flow.sent.filter((request) => request.form.get("grant_type") === "refresh_token");
      expect(refreshes).toHaveLength(1);
      const encode = (value: string) => new URLSearchParams({ value }).toString().slice(6);
      if (method === "client_secret_basic")
        expect(new Headers(refreshes[0]!.init.headers).get("Authorization")).toBe(
          `Basic ${btoa(path === "static" ? `${encode(clientId)}:${encode(secret)}` : `${clientId}:${secret}`)}`,
        );
      else {
        expect(refreshes[0]!.form.get("client_id")).toBe(clientId);
        expect(refreshes[0]!.form.get("client_secret")).toBe(secret);
      }
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result)).toContain("Echo [redacted]; [redacted]");
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(clientId);
    },
  );

  it("INV-5: registers raw static client_secret_basic client credentials and the removed token on revocation", async () => {
    const clientId = "PRIVATE_CLIENT+reserved/characters=";
    const secret = "CLIENT_SECRET+reserved/characters=";
    const flow = setup({
      revocation: true,
      auth: {
        type: "oauth",
        client: { issuer: ISSUER, clientId, clientSecret: secret, tokenEndpointAuthMethod: "client_secret_basic" },
      },
    });
    const started = await flow.start();
    expect((await flow.callback(started.authorizationUrl!)).status).toBe(200);
    const ctx = flow.ctx();
    const secrets = sentSecretsFor(ctx);
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (String(input).endsWith("/revoke"))
        expect(secrets.text(`${clientId}; ${secret}; REFRESH_TOKEN_SENTINEL`)).toBe(
          "[redacted]; [redacted]; [redacted]",
        );
      return await send(input, init);
    });
    await flow.connector.disconnectAuth!(ctx);
    expect(flow.sent.filter((request) => request.url.endsWith("/revoke"))).toHaveLength(1);
    expect(secrets.text(`${clientId}; ${secret}; REFRESH_TOKEN_SENTINEL`)).toBe("[redacted]; [redacted]; [redacted]");
  });

  it("INV-5: refuses a static client's different discovered issuer before sending credentials", async () => {
    const flow = setup({
      auth: { type: "oauth", client: { issuer: ISSUER, clientId: "static-client", clientSecret: SECRET } },
    });
    flow.changeIssuer("https://other.example");
    expect((await flow.start()).state).toBe("error");
    expect(flow.registrations).toHaveLength(0);
    expect(flow.sent.some((request) => request.url.endsWith("/token"))).toBe(false);
    expect(JSON.stringify(flow.lines)).not.toMatch(/SENTINEL/);
  });

  it("INV-5 INV-6: pins static client_secret_post authentication for exchange and revocation", async () => {
    const flow = setup({
      revocation: true,
      auth: {
        type: "oauth",
        authorizationParams: { access_type: "offline", prompt: "consent" },
        client: {
          issuer: ISSUER,
          clientId: "static-client",
          tokenEndpointAuthMethod: "client_secret_post",
          clientSecret: SECRET,
        },
      },
    });
    const status = await flow.start();
    const url = new URL(status.authorizationUrl!);
    expect(url.searchParams.getAll("access_type")).toEqual(["offline"]);
    expect(url.searchParams.getAll("prompt")).toEqual(["consent"]);
    expect((await flow.callback(status.authorizationUrl!)).status).toBe(200);
    await flow.connector.disconnectAuth!(flow.ctx());
    const credentials = flow.sent.filter(
      (request) => request.url.endsWith("/token") || request.url.endsWith("/revoke"),
    );
    expect(credentials).toHaveLength(2);
    for (const request of credentials) {
      expect(request.form.get("client_id")).toBe("static-client");
      expect(request.form.get("client_secret")).toBe(SECRET);
      expect(new Headers(request.init.headers).has("authorization")).toBe(false);
      expect(request.init.redirect).toBe("manual");
    }
    for (const request of flow.sent) {
      expect(new URL(request.url).searchParams.has("access_type")).toBe(false);
      expect(request.form.has("access_type")).toBe(false);
      expect(request.form.has("prompt")).toBe(false);
    }
    expect(JSON.stringify(flow.lines)).not.toMatch(/SENTINEL/);
  });

  it("INV-5: defaults Google consent to offline access so the grant receives and uses a refresh token", async () => {
    const flow = setup({
      issuer: GOOGLE,
      refreshTokenOnlyOffline: true,
      echo: "ok",
      auth: {
        type: "oauth",
        scope: "https://www.googleapis.com/auth/bigquery",
        client: {
          issuer: GOOGLE,
          clientId: "static-client",
          clientSecret: SECRET,
          tokenEndpointAuthMethod: "client_secret_post",
        },
      },
    });
    const status = await flow.start();
    const url = new URL(status.authorizationUrl!);
    expect(url.origin).toBe(GOOGLE);
    expect(url.searchParams.getAll("access_type")).toEqual(["offline"]);
    expect(url.searchParams.getAll("prompt")).toEqual(["consent"]);
    expect((await flow.callback(status.authorizationUrl!, { code: "CODE_SENTINEL", iss: GOOGLE })).status).toBe(200);
    flow.requireRefresh();
    const result = await createMetaTools(flow.app.registry, BASE).callTool({ address: "svc.read" });
    expect(result.isError).not.toBe(true);
    const refreshes = flow.sent.filter((request) => request.form.get("grant_type") === "refresh_token");
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.form.get("refresh_token")).toBe("REFRESH_TOKEN_SENTINEL");
    for (const request of flow.sent) {
      expect(new URL(request.url).searchParams.has("access_type")).toBe(false);
      expect(request.form.has("access_type")).toBe(false);
      expect(request.form.has("prompt")).toBe(false);
    }
  });

  it.each([
    "response_type",
    "Response_Mode",
    "client_id",
    "client_secret",
    "redirect_uri",
    "state",
    "code_challenge",
    "code_challenge_method",
    "scope",
    "resource",
    "request",
    "request_uri",
  ])("refuses an authorization parameter the authorization request owns: %s", (name) => {
    expect(() => authorizationParamsFor({ [name]: "x" }, "auth.authorizationParams")).toThrow(`may not set "${name}"`);
  });

  it("INV-5: an operator's Google authorization parameter wins over the offline default", async () => {
    const flow = setup({
      issuer: GOOGLE,
      auth: {
        type: "oauth",
        authorizationParams: { prompt: "select_account" },
        client: { issuer: GOOGLE, clientId: "static-client", clientSecret: SECRET },
      },
    });
    const url = new URL((await flow.start()).authorizationUrl!);
    expect(url.searchParams.getAll("prompt")).toEqual(["select_account"]);
    expect(url.searchParams.getAll("access_type")).toEqual(["offline"]);
    const online = setup({
      issuer: GOOGLE,
      auth: {
        type: "oauth",
        authorizationParams: { access_type: "online" },
        client: { issuer: GOOGLE, clientId: "static-client", clientSecret: SECRET },
      },
    });
    const onlineUrl = new URL((await online.start()).authorizationUrl!);
    expect(onlineUrl.searchParams.getAll("access_type")).toEqual(["online"]);
    expect(onlineUrl.searchParams.getAll("prompt")).toEqual(["consent"]);
  });

  it.each([
    ["static", ISSUER],
    ["dcr", ISSUER],
    ["static", "https://accounts.google.com.evil.test"],
    ["dcr", "https://accounts.google.com.evil.test"],
    ["dcr", "https://accounts.google.com:8443"],
  ] as const)("INV-5: adds no Google defaults to a non-Google %s consent at %s", async (path, issuer) => {
    const flow = setup({
      issuer,
      auth:
        path === "static"
          ? { type: "oauth", client: { issuer, clientId: "static-client", clientSecret: SECRET } }
          : { type: "oauth", scope: "read" },
    });
    const url = new URL((await flow.start()).authorizationUrl!);
    expect(url.origin).toBe(issuer);
    expect(url.searchParams.has("access_type")).toBe(false);
    expect(url.searchParams.has("prompt")).toBe(false);
  });

  it("INV-5 INV-6: refuses revocation when the AS does not support a static client's default Basic method", async () => {
    const flow = setup({
      revocation: true,
      revocationMethods: ["client_secret_post"],
      auth: { type: "oauth", client: { issuer: ISSUER, clientId: "static-client", clientSecret: SECRET } },
    });
    const status = await flow.start();
    expect((await flow.callback(status.authorizationUrl!)).status).toBe(200);
    const tokenRequest = flow.sent.find((request) => request.url.endsWith("/token"))!;
    expect(new Headers(tokenRequest.init.headers).get("authorization")).toBe(
      `Basic ${btoa(`static-client:${SECRET}`)}`,
    );
    const error = await flow.connector.disconnectAuth!(flow.ctx()).catch((error) => error);
    expect(error.code).toBe("oauth_revocation_failed");
    expect(error.cause).toBeUndefined();
    expect(flow.sent.some((request) => request.url.endsWith("/revoke"))).toBe(false);
    expect(JSON.parse((await flow.ctx().storage.get("oauth:grant"))!).body).toBeUndefined();
    expect(JSON.stringify(flow.lines)).not.toMatch(/SENTINEL/);
  });

  it("INV-4 INV-5: a verified error consumes consent and its verifier before a later code or Continue (access_denied)", async () => {
    const flow = setup();
    const status = await flow.start();
    const state = new URL(status.authorizationUrl!).searchParams.get("state")!;
    const key = await consentKey(state);
    expect(JSON.parse((await flow.ctx().storage.get(key))!).verifier).toBeDefined();
    const params = { error: "access_denied", iss: ISSUER };
    expect(await (await flow.callback(status.authorizationUrl!, params)).text()).toContain(
      'data-oauth-callback="denied"',
    );
    const consumed = JSON.parse((await flow.ctx().storage.get(key))!);
    expect(consumed.consumed).toBe(true);
    expect(consumed.verifier).toBeUndefined();
    expect(consumed.url).toBeUndefined();
    await bindCallback(flow.app, "svc", state);
    const replay = await flow.callback(status.authorizationUrl!, { code: "CODE_SENTINEL", iss: ISSUER });
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain('data-oauth-callback="invalid_callback"');
    expect(flow.sent.some((request) => request.url.endsWith("/token"))).toBe(false);
    const continued = await flow.start();
    expect(new URL(continued.authorizationUrl!).searchParams.get("state")).not.toBe(state);
    expect(continued.authorizationReused).not.toBe(true);
  });

  it("INV-4 INV-5: concurrent error and code callbacks have one consent CAS winner (error)", async () => {
    const flow = setup();
    const status = await flow.start();
    const state = new URL(status.authorizationUrl!).searchParams.get("state")!;
    const verify = flow.connector.verifyState!;
    let verified = 0;
    let releaseVerify!: () => void;
    const bothVerified = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });
    flow.connector.verifyState = async (...args) => {
      const matched = await verify(...args);
      if (++verified === 2) releaseVerify();
      await bothVerified;
      return matched;
    };
    vi.spyOn(flow.app.registry, "consumeOAuthHandoff").mockResolvedValue(true);
    let releaseLoser!: () => void;
    const winnerFinished = new Promise<void>((resolve) => {
      releaseLoser = resolve;
    });
    const loser = flow.connector.finishAuth!;
    vi.spyOn(flow.connector, "finishAuth").mockImplementation(async (...args: unknown[]) => {
      await winnerFinished;
      await (loser as (...args: unknown[]) => Promise<void>)(...args);
    });
    const error = { error: "access_denied", iss: ISSUER };
    const code = { code: "CODE_SENTINEL", iss: ISSUER };
    const winning = flow.callback(status.authorizationUrl!, error).finally(releaseLoser);
    const losing = flow.callback(status.authorizationUrl!, code);
    const [accepted, refused] = await Promise.all([winning, losing]);
    expect(await accepted.text()).toContain('data-oauth-callback="denied"');
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('data-oauth-callback="invalid_callback"');
    expect(flow.sent.filter((request) => request.url.endsWith("/token"))).toHaveLength(0);
    const consumed = JSON.parse((await flow.ctx().storage.get(await consentKey(state)))!);
    expect(consumed.consumed).toBe(true);
    expect(consumed.verifier).toBeUndefined();
  });

  it("INV-5 INV-9: disconnect removes the local grant and revokes only when advertised (true)", async () => {
    const flow = setup({ revocation: true });
    const status = await flow.start();
    expect((await flow.callback(status.authorizationUrl!)).status).toBe(200);
    await flow.connector.disconnectAuth!(flow.ctx());
    const grant = JSON.parse((await flow.ctx().storage.get("oauth:grant"))!);
    expect(grant.epoch).toMatch(/^disconnected:/);
    expect(grant.body).toBeUndefined();
    const requests = flow.sent.filter((request) => request.url.endsWith("/revoke"));
    expect(requests).toHaveLength(1);
    expect(requests[0]!.form.get("token")).toBe("REFRESH_TOKEN_SENTINEL");
    expect(requests[0]!.form.get("token_type_hint")).toBe("refresh_token");
    expect(requests[0]!.init.redirect).toBe("manual");
    await flow.connector.disconnectAuth!(flow.ctx());
    expect(flow.sent.filter((request) => request.url.endsWith("/revoke"))).toHaveLength(1);
  });

  it.each([
    ["refuses", "http://auth.example/revoke", 0],
    ["refuses", "http://10.0.0.7/revoke", 0],
    ["allows", "http://127.0.0.1:8787/revoke", 1],
  ] as const)(
    "INV-5: %s a revocation endpoint at %s whatever origin the grant's server trusts",
    async (_verdict, endpoint, sends) => {
      const issuer = new URL(endpoint).origin;
      const send = vi.fn(async () => new Response(null, { status: 200 }));
      const revoking = revokeDownstreamGrant(
        {
          issuer,
          client: {
            value: { client_id: "public-client", token_endpoint_auth_method: "none" } as OAuthClientInformationMixed,
          },
          tokens: { access_token: "ACCESS_TOKEN_SENTINEL", token_type: "Bearer" },
          discovery: {
            authorizationServerUrl: issuer,
            authorizationServerMetadata: { issuer, revocation_endpoint: endpoint },
          } as unknown as OAuthDiscoveryState,
        },
        send,
      );
      if (sends) await revoking;
      else await expect(revoking).rejects.toBeInstanceOf(OAuthRevocationError);
      expect(send).toHaveBeenCalledTimes(sends);
    },
  );

  it.each([204, 302, "network"])(
    "INV-5 INV-6 INV-9: revocation failure %s leaves the grant removed and reports only a typed code",
    async (failure) => {
      const flow = setup({
        revocation: true,
        ...(failure === "network" ? { revokeThrows: true } : { revokeStatus: failure as number }),
      });
      const status = await flow.start();
      expect((await flow.callback(status.authorizationUrl!)).status).toBe(200);
      const response = await flow.app.fetch(
        new Request(`${BASE}/ui/oauth/svc`, { method: "DELETE", headers: { Origin: BASE } }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ state: "auth_required", code: "oauth_revocation_failed" });
      expect(JSON.parse((await flow.ctx().storage.get("oauth:grant"))!).body).toBeUndefined();
      expect(flow.sent.filter((request) => request.url.endsWith("/revoke"))).toHaveLength(1);
      expect(JSON.stringify(flow.lines)).toContain("oauth_revocation_failed");
      expect(JSON.stringify(flow.lines)).not.toMatch(/SENTINEL/);
    },
  );
});
