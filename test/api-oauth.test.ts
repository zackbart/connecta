import { beforeEach as beforeTransportTest } from "vitest";
import { installOwnedTransport } from "./fixtures/owned-transport.js";

beforeTransportTest(() => {
  installOwnedTransport();
});

import { callbackAuth, bindCallback, consentKey, storedGrant } from "./fixtures/oauth.js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveInvocationAuthEffect } from "../src/invocation-auth.js";
import { runEdge } from "../src/runtime/run.js";
import { openRequest } from "../src/runtime/call.js";
import { oauthPartitionFor, oauthPartitionIdle } from "../src/oauth-partition.js";
import { api } from "../src/connectors/api.js";
import { guardedFetch } from "../src/connectors/guarded-fetch.js";
import { configureGuardedTransport } from "../src/guarded-transport.js";
import type { ApiOAuthConfig, ApiOptions } from "../src/connectors/api.js";
import { CredentialVault } from "../src/credentials.js";
import { recordRecovery } from "../src/call-recovery.js";
import { classifyCallError, ConnectorCallError, type CallErrorDetails } from "../src/errors.js";
import { createExecuteTool } from "../src/execute.js";
import { identityStorageKey } from "../src/identity.js";
import { createMetaTools } from "../src/meta-tools.js";
import { oauthCallbackOutcome } from "../src/oauth-callback-outcome.js";
import { memoryStorage } from "../src/storage/memory.js";
import { classifyWriteOutcome } from "../src/write-outcome.js";
import { redactSentSecrets } from "../src/sent-secrets.js";
import { oauthFlowKeys, oauthGrantKeys, scopes } from "../src/storage/keys.js";
import type { Connector, ConnectorContext, InboundAuth, KVStorage } from "../src/types.js";
import { activitySink, createTestConnecta, makeRegistry, silentLogger, TEST_VAULT_KEY } from "./helpers.js";
import { CatalogService } from "../src/catalog-service.js";
import { InvocationService } from "../src/invocation.js";
import { deferred, scriptedExecutor } from "./fixtures/misc.js";
import { CLERK_OPTIONS } from "./fixtures/ui.js";
import { PUBLIC_TOKEN_REQUEST_HEADERS } from "../src/auth/static-oauth.js";
import { CCB_MEDIA_TYPE } from "../src/providers/ccb/index.js";

const BASE = "https://connecta.test";
const AUTHORIZE = "https://oauth.provider.test/oauth/authorize";
const TOKEN = "https://api.provider.test/oauth/token";
const API = "https://api.provider.test";

describe("OAuth handoff lifetime", () => {
  it.each(["personal", "shared"] as const)("does not reapply a completed restart link for %s", async (authScope) => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb({ authScope });
    const storage = memoryStorage();
    const app = createTestConnecta({
      connectors: [connector],
      storage,
      publicUrl: BASE,
      auth: callbackAuth,
      maintainers: [CLERK_OPTIONS.userId],
      vault: new CredentialVault(storage, TEST_VAULT_KEY),
      logger: "silent",
    });
    try {
      const issued = await app.fetch(
        new Request(`${BASE}/ui/oauth/ccb?mode=restart`, { method: "POST", headers: { Origin: BASE } }),
      );
      const { authorizationUrl } = (await issued.json()) as { authorizationUrl: string };
      const started = await app.fetch(new Request(authorizationUrl));
      expect(started.status).toBe(302);
      const consent = started.headers.get("Location")!;
      const state = new URL(consent).searchParams.get("state")!;
      const target = await app.registry.oauthCallbackView("ccb", state);
      const code = provider.consent(consent);
      const result = await app.fetch(new Request(`${BASE}/oauth/callback/ccb?state=${state}&code=${code}`));
      expect(result.status).toBe(200);
      expect((await connector.status!(target!.registry.contextFor("ccb", BASE))).state).toBe("ok");
      const replay = await app.fetch(new Request(authorizationUrl));
      expect(replay.status).toBe(400);
      expect((await connector.status!(target!.registry.contextFor("ccb", BASE))).state).toBe("ok");
    } finally {
      await app.close();
    }
  });

  it.each([true, false])(
    "INV-4 INV-5: error callbacks terminate static consent only after verification (PKCE %s)",
    async (pkce) => {
      const provider = fakeProvider();
      install(provider);
      const connector = ccb({ oauth: { ...OAUTH, pkce } });
      const app = createTestConnecta({
        connectors: [connector],
        storage: memoryStorage(),
        publicUrl: BASE,
        auth: callbackAuth,
        maintainers: [CLERK_OPTIONS.userId],
        logger: "silent",
      });
      try {
        const ctx = () => app.registry.contextFor("ccb", BASE);
        const begun = await connector.startAuth!(ctx());
        const consent = begun.authorizationUrl!;
        const state = new URL(consent).searchParams.get("state")!;
        await bindCallback(app, "ccb", state);
        const key = await consentKey(state);
        const before = await ctx().storage.get(key);
        for (const query of [
          new URLSearchParams({ state: "bad-state", error: "access_denied" }),
          new URLSearchParams({ state, iss: "https://wrong.example", error: "access_denied" }),
        ]) {
          expect((await app.fetch(new Request(`${BASE}/oauth/callback/ccb?${query}`))).status).toBe(400);
          expect(await ctx().storage.get(key)).toBe(before);
        }
        const refused = await app.fetch(
          new Request(`${BASE}/oauth/callback/ccb?${new URLSearchParams({ state, error: "access_denied" })}`),
        );
        expect(await refused.text()).toContain('data-oauth-callback="denied"');
        const consumed = JSON.parse((await ctx().storage.get(key))!);
        expect(consumed.consumed).toBe(true);
        expect(consumed.verifier).toBeUndefined();
        await bindCallback(app, "ccb", state);
        const code = provider.consent(consent);
        const replay = await app.fetch(
          new Request(`${BASE}/oauth/callback/ccb?${new URLSearchParams({ state, code })}`),
        );
        expect(replay.status).toBe(400);
        expect(await replay.text()).toContain('data-oauth-callback="invalid_callback"');
        expect(provider.tokenRequests).toHaveLength(0);
        const continued = await connector.startAuth!(ctx());
        expect(new URL(continued.authorizationUrl!).searchParams.get("state")).not.toBe(state);
      } finally {
        await app.close();
      }
    },
  );

  it.each(["personal", "shared"] as const)("consumes a %s callback handoff atomically", async (authScope) => {
    const provider = fakeProvider();
    let exchanges = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === TOKEN) {
        exchanges++;
      }
      return provider.fetchStub(input, init);
    });
    const connector = ccb({ authScope });
    const originalVerify = connector.verifyState!;
    let verifications = 0;
    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });
    connector.verifyState = async (state, ctx) => {
      const matched = await originalVerify(state, ctx);
      if (++verifications === 2) releaseVerify();
      await verifyGate;
      return matched;
    };
    const storage = memoryStorage();
    const app = createTestConnecta({
      connectors: [connector],
      storage,
      publicUrl: BASE,
      auth: callbackAuth,
      maintainers: [CLERK_OPTIONS.userId],
      vault: new CredentialVault(storage, TEST_VAULT_KEY),
      logger: "silent",
    });
    try {
      const issued = await app.fetch(
        new Request(`${BASE}/ui/oauth/ccb?mode=restart`, { method: "POST", headers: { Origin: BASE } }),
      );
      const { authorizationUrl } = (await issued.json()) as { authorizationUrl: string };
      const begun = await app.fetch(new Request(authorizationUrl));
      const consent = begun.headers.get("Location")!;
      const state = new URL(consent).searchParams.get("state")!;
      const codes = [provider.consent(consent), provider.consent(consent)];
      const results = await Promise.all(
        codes.map((code) => app.fetch(new Request(`${BASE}/oauth/callback/ccb?state=${state}&code=${code}`))),
      );
      expect(results.map((response) => response.status).sort()).toEqual([200, 400]);
      expect(exchanges).toBe(1);
    } finally {
      await app.close();
    }
  });
});

const OAUTH: ApiOAuthConfig = {
  authorizationEndpoint: AUTHORIZE,
  tokenEndpoint: TOKEN,
  clientId: "church-client",
  clientSecret: "church-secret",
  scope: "people:read",
  apiOrigins: [API],
};

function ccb(overrides: Partial<ApiOptions> = {}): Connector {
  return api("ccb", {
    oauth: OAUTH,
    tools: [
      {
        name: "whoami",
        description: "Read the signed-in individual",
        annotations: { readOnlyHint: true },
        async handler(_args, ctx) {
          const response = await ctx.oauth!.fetch(`${API}/me`);
          return { status: response.status, body: await response.json() };
        },
      },
    ],
    ...overrides,
  });
}

async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

interface TokenRequest {
  params: URLSearchParams;
  authorization: string | null;
}

function fakeProvider() {
  let minted = 0;
  const codes = new Map<string, { challenge: string | null; redirectUri: string | null }>();
  const access = new Map<string, string>();
  const refresh = new Map<string, string>();
  const tokenRequests: TokenRequest[] = [];
  const apiAuthorizations: string[] = [];
  const control = {
    refresh: "rotate" as "rotate" | "dead" | "outage",
    refreshGate: undefined as Promise<void> | undefined,
    apiRejects: false,
    rejectClient: false,
    lifetime: 3600,
    onExchange: undefined as (() => void) | undefined,
  };
  const issue = (owner: string) => {
    minted += 1;
    const accessToken = `access-${owner}-${minted}`;
    const refreshToken = `refresh-${owner}-${minted}`;
    access.set(accessToken, owner);
    refresh.set(refreshToken, owner);
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: control.lifetime,
      refresh_token: refreshToken,
    };
  };
  const consent = (authorizationUrl: string, owner = "alice"): string => {
    const url = new URL(authorizationUrl);
    const code = `code-${owner}-${codes.size + 1}`;
    codes.set(code, {
      challenge: url.searchParams.get("code_challenge"),
      redirectUri: url.searchParams.get("redirect_uri"),
    });
    return code;
  };
  const fetchStub = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init.headers);
    if (url.href === TOKEN) {
      const params = new URLSearchParams(String(init.body));
      tokenRequests.push({ params, authorization: headers.get("authorization") });
      if (control.rejectClient || headers.get("authorization") !== `Basic ${btoa("church-client:church-secret")}`) {
        return Response.json({ error: "invalid_client" }, { status: 401 });
      }
      if (params.get("grant_type") === "authorization_code") {
        const code = codes.get(params.get("code") ?? "");
        if (!code || code.redirectUri !== params.get("redirect_uri")) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        codes.delete(params.get("code")!);
        control.onExchange?.();
        if (code.challenge !== null && code.challenge !== (await s256(params.get("code_verifier") ?? ""))) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json(issue(params.get("code")!.split("-")[1]!));
      }
      if (params.get("grant_type") === "refresh_token") {
        await control.refreshGate;
        if (control.refresh === "outage") {
          return new Response("upstream down", { status: 503, headers: { "retry-after": "7" } });
        }
        const owner = refresh.get(params.get("refresh_token") ?? "");
        if (control.refresh === "dead" || owner === undefined) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        refresh.delete(params.get("refresh_token")!);
        return Response.json(issue(owner));
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }
    if (url.origin === API) {
      const authorization = headers.get("authorization") ?? "";
      apiAuthorizations.push(authorization);
      const owner = access.get(authorization.replace(/^Bearer /, ""));
      if (!owner || control.apiRejects) return new Response(null, { status: 401 });
      return Response.json({ owner });
    }
    throw new Error(`unexpected request to ${url.href}`);
  };
  const expireAccess = () => access.clear();
  return { fetchStub, consent, tokenRequests, apiAuthorizations, control, expireAccess, refresh };
}

type Provider = ReturnType<typeof fakeProvider>;

function install(provider: Provider) {
  vi.stubGlobal("fetch", vi.fn(provider.fetchStub));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

async function authorize(
  connector: Connector,
  ctx: () => ConnectorContext,
  provider: Provider,
  owner = "alice",
): Promise<void> {
  const started = await connector.startAuth!(ctx());
  expect(started.state).toBe("auth_required");
  const authorizationUrl = new URL(started.authorizationUrl!);
  const code = provider.consent(authorizationUrl.href, owner);
  const callback = ctx();
  expect(await connector.verifyState!(authorizationUrl.searchParams.get("state"), callback)).toBe(true);
  await connector.finishAuth!(
    code,
    callback,
    new URLSearchParams({ code, state: authorizationUrl.searchParams.get("state")! }),
  );
}

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return { error, classified: classifyCallError(error) };
  }
  throw new Error("expected the call to fail");
}

describe("api() oauth construction", () => {
  const build =
    (oauth: Record<string, unknown>, extra: Partial<ApiOptions> = {}) =>
    () =>
      api("ccb", { oauth: { ...OAUTH, ...oauth } as ApiOAuthConfig, tools: [], ...extra });

  it("INV-11: refuses malformed callback expectations and protocol fields without quoting values", () => {
    for (const expectedCallbackParameters of [
      null,
      "",
      7,
      [],
      { "": "do-not-print" },
      { "bad name": "do-not-print" },
      { realmId: "" },
      { realmId: 7 },
      ...["code", "state", "iss", "error", "error_description", "error_uri"].map((name) => ({
        [name]: "do-not-print",
      })),
    ]) {
      expect(build({ expectedCallbackParameters })).toThrow(/expectedCallbackParameters/);
      try {
        build({ expectedCallbackParameters })();
      } catch (error) {
        expect(String(error)).not.toContain("do-not-print");
      }
    }
  });

  it.each([
    [
      "a cleartext authorization endpoint",
      { authorizationEndpoint: "http://oauth.provider.test/authorize" },
      /authorizationEndpoint must be an absolute https URL/,
    ],
    [
      "a token endpoint carrying credentials",
      { tokenEndpoint: "https://user:pw@api.provider.test/token" },
      /tokenEndpoint must be/,
    ],
    ["an empty client id", { clientId: " " }, /clientId must be a non-empty string/],
    ["an empty secret from an unset variable", { clientSecret: "" }, /clientSecret must be a non-empty string/],
    ["a secret on a public client", { tokenEndpointAuthMethod: "none" }, /public client sends no secret/],
    [
      "a confidential method with no secret",
      { clientSecret: undefined, tokenEndpointAuthMethod: "client_secret_post" },
      /needs a clientSecret/,
    ],
    [
      "an override of the grant's own parameter",
      { authorizationParams: { redirect_uri: "https://evil.test" } },
      /may not set "redirect_uri"/,
    ],
    ["no api origin", { apiOrigins: [] }, /apiOrigins must name at least one origin/],
    ["an api origin with a path", { apiOrigins: [`${API}/v2`] }, /exact origins/],
    ["a malformed scope", { scope: "a  b" }, /scope must contain space-separated scope tokens/],
    [
      "a token header the grant owns",
      { tokenRequestHeaders: { Authorization: "Basic x" } },
      /may not set "Authorization"/,
    ],
    ["a token header with an invalid name", { tokenRequestHeaders: { "Bad Name": "x" } }, /invalid header name/],
    ["a multi-line token header", { tokenRequestHeaders: { Accept: "a\r\nX-Injected: 1" } }, /single-line string/],
    ["a cleartext issuer", { issuer: "http://issuer.provider.test" }, /issuer must be an absolute https URL/],
    ["an issuer with a query", { issuer: "https://issuer.provider.test?tenant=1" }, /issuer must be an absolute/],
    ["an issuer that is not a string", { issuer: 7 }, /issuer must be an absolute/],
  ])("refuses %s", (_label, oauth, message) => {
    expect(build(oauth)).toThrow(message);
  });

  it("refuses oauth beside a credential slot, so auth_required has one recovery", () => {
    expect(build({}, { credential: { label: "API token" } })).toThrow(/both oauth and credential/);
  });

  it("never quotes the client secret in a refusal", () => {
    try {
      build({ tokenEndpointAuthMethod: "none", clientSecret: "do-not-print" })();
    } catch (error) {
      expect(String(error)).not.toContain("do-not-print");
      return;
    }
    throw new Error("expected a refusal");
  });

  it("never quotes a client secret that is not a string", () => {
    expect(build({ clientSecret: 123456789 })).toThrow(/clientSecret must be a non-empty string when set/);
    try {
      build({ clientSecret: 123456789 })();
    } catch (error) {
      expect(String(error)).not.toContain("123456789");
    }
  });

  it.each([
    "response_type",
    "client_id",
    "redirect_uri",
    "state",
    "scope",
    "code_challenge",
    "code_challenge_method",
    "resource",
  ])("refuses authorizationParams that restate the grant's own %s", (name) => {
    expect(build({ authorizationParams: { [name]: "deployment-value" } })).toThrow(
      `authorizationParams may not set "${name}"; the authorization request owns it.`,
    );
  });

  it("accepts authorizationParams the grant does not own", () => {
    expect(build({ authorizationParams: { prompt: "login", Scope: "x", resources: "y" } })).not.toThrow();
  });

  it.each([
    "authorization",
    "Authorization",
    "content-type",
    "Content-Type",
    "content-length",
    "Content-Length",
    "cookie",
    "COOKIE",
    "host",
    "Host",
  ])("refuses a token-request header %s, which the token request owns", (name) => {
    expect(build({ tokenRequestHeaders: { [name]: "deployment-value" } })).toThrow(
      `tokenRequestHeaders may not set "${name}"; the token request owns it.`,
    );
  });

  it("accepts a token-request header name made of every RFC 9110 token character", () => {
    expect(
      build({ tokenRequestHeaders: { "!#$%&'*+-.^_`|~09AZaz": "x", "X-Hostname": "y", Accept: "z" } }),
    ).not.toThrow();
  });

  it.each([
    "",
    "Bad Name",
    "Tab\tName",
    "a:b",
    'a"b',
    "a(b",
    "a)b",
    "a,b",
    "a/b",
    "a;b",
    "a<b",
    "a=b",
    "a>b",
    "a?b",
    "a@b",
    "a[b",
    "a\\b",
    "a]b",
    "a{b",
    "a}b",
    "Accept-Ünicode",
  ])("refuses a token-request header name %j that is not an RFC 9110 token", (name) => {
    expect(build({ tokenRequestHeaders: { [name]: "x" } })).toThrow("tokenRequestHeaders has an invalid header name.");
  });

  const URL_OPTIONS = [
    ["authorizationEndpoint", (url: string) => ({ authorizationEndpoint: url })],
    ["tokenEndpoint", (url: string) => ({ tokenEndpoint: url })],
    ["revocationEndpoint", (url: string) => ({ revocationEndpoint: url })],
    ["issuer", (url: string) => ({ issuer: url })],
  ] as const;

  it.each(
    URL_OPTIONS.flatMap(([option, set]) =>
      [
        "http://provider.test/oauth",
        "http://localhost.provider.test/oauth",
        "http://127.0.0.2/oauth",
        "ftp://provider.test/oauth",
        "https://user@provider.test/oauth",
        "https://:pw@provider.test/oauth",
        "https://provider.test/oauth#fragment",
        "/oauth/relative",
      ].map((url) => [option, url, set(url)] as const),
    ),
  )("refuses oauth.%s %s", (option, _url, oauth) => {
    expect(build(oauth)).toThrow(new RegExp(`oauth\\.${option} must be an absolute https URL`));
  });

  it.each(
    URL_OPTIONS.flatMap(([option, set]) =>
      [
        "https://provider.test/oauth",
        "http://localhost:8080/oauth",
        "http://127.0.0.1:8080/oauth",
        "http://[::1]:8080/oauth",
      ].map((url) => [option, url, set(url)] as const),
    ),
  )("accepts oauth.%s %s", (_option, _url, oauth) => {
    expect(build(oauth)).not.toThrow();
  });

  it.each([
    "http://api.provider.test",
    "ftp://api.provider.test",
    "https://user@api.provider.test",
    "https://:pw@api.provider.test",
    "https://api.provider.test#fragment",
    "api.provider.test",
  ])("refuses an apiOrigins entry %s that is not an https or loopback origin", (origin) => {
    expect(build({ apiOrigins: [API, origin] })).toThrow(/oauth\.apiOrigins must be an absolute https URL/);
  });

  it.each(["http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"])(
    "accepts a loopback apiOrigins entry %s",
    (origin) => {
      expect(build({ apiOrigins: [API, origin] })).not.toThrow();
    },
  );

  it("exposes the OAuth hooks the callback route, operator UI, and authorize_connector key on", () => {
    const connector = ccb();
    for (const hook of [
      "status",
      "startAuth",
      "disconnectAuth",
      "verifyState",
      "verifyCallbackParameters",
      "verifyCallbackIssuer",
      "consumeAuthError",
      "finishAuth",
    ] as const) {
      expect(connector[hook]).toBeTypeOf("function");
    }
    expect(api("plain", { tools: [] }).startAuth).toBeUndefined();
  });
});

describe("api() oauth authorization start", () => {
  it("builds the consent URL from configuration without a network request", async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 599 }));
    vi.stubGlobal("fetch", fetchSpy);
    const connector = api("ccb", {
      oauth: { ...OAUTH, authorizationParams: { prompt: "login" } },
      tools: [],
    });
    const registry = makeRegistry([connector]);
    const started = await connector.startAuth!(registry.contextFor("ccb", BASE));
    expect(started.state).toBe("auth_required");
    const url = new URL(started.authorizationUrl!);
    expect(`${url.origin}${url.pathname}`).toBe(AUTHORIZE);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: "code",
      client_id: "church-client",
      redirect_uri: `${BASE}/oauth/callback/ccb`,
      scope: "people:read",
      code_challenge_method: "S256",
      prompt: "login",
    });
    expect(url.searchParams.has("access_type")).toBe(false);
    expect(url.searchParams.getAll("prompt")).toEqual(["login"]);
    expect(url.searchParams.get("state")).toMatch(/^[0-9a-f]{64}$/);
    expect(url.searchParams.get("code_challenge")).toBeTruthy();
    expect(url.searchParams.has("resource")).toBe(false);
    expect(url.href).not.toContain("church-secret");
    expect(fetchSpy).not.toHaveBeenCalled();

    const again = await connector.startAuth!(registry.contextFor("ccb", BASE));
    expect(again.authorizationReused).toBeUndefined();
    expect(again.authorizationUrl).not.toBe(started.authorizationUrl);
    const restarted = await connector.startAuth!(registry.contextFor("ccb", BASE), { force: true });
    expect(restarted.authorizationUrl).not.toBe(started.authorizationUrl);
  });

  const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
  const googleConsent = async (authorizationEndpoint: string, params?: Record<string, string>) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 599 })),
    );
    const connector = api("google", {
      oauth: {
        ...OAUTH,
        authorizationEndpoint,
        tokenEndpoint: "https://oauth2.googleapis.com/token",
        ...(params ? { authorizationParams: params } : {}),
      },
      tools: [],
    });
    const registry = makeRegistry([connector]);
    return new URL((await connector.startAuth!(registry.contextFor("google", BASE))).authorizationUrl!);
  };

  it.each([
    [undefined, { access_type: ["offline"], prompt: ["consent"] }],
    [{ prompt: "select_account" }, { access_type: ["offline"], prompt: ["select_account"] }],
    [{ access_type: "online" }, { access_type: ["online"], prompt: ["consent"] }],
    [{ Access_Type: "online" }, { access_type: [], Access_Type: ["online"], prompt: ["consent"] }],
    [{ PROMPT: "none" }, { access_type: ["offline"], prompt: [], PROMPT: ["none"] }],
  ])("defaults a Google consent URL to offline access unless the operator sets %j", async (params, expected) => {
    const url = await googleConsent(GOOGLE_AUTHORIZE, params);
    for (const [name, values] of Object.entries(expected)) expect(url.searchParams.getAll(name)).toEqual(values);
  });

  it("keeps a Google parameter already on the authorization endpoint URL instead of the default", async () => {
    const url = await googleConsent(`${GOOGLE_AUTHORIZE}?access_type=online`);
    expect(url.searchParams.getAll("access_type")).toEqual(["online"]);
    expect(url.searchParams.getAll("prompt")).toEqual(["consent"]);
  });

  it.each([
    ["https://ACCOUNTS.Google.com/o/oauth2/v2/auth", true],
    ["https://accounts.google.com:443/o/oauth2/v2/auth", true],
    ["https://accounts.google.com.evil.test/o/oauth2/v2/auth", false],
    ["https://accounts.google.com:8443/o/oauth2/v2/auth", false],
    ["https://accounts.google.com./o/oauth2/v2/auth", false],
    ["https://evil.test/accounts.google.com", false],
    ["https://evil.test/auth?next=https://accounts.google.com", false],
  ])("applies Google defaults only to Google's exact origin: %s → %s", async (endpoint, google) => {
    const url = await googleConsent(endpoint);
    expect(url.searchParams.getAll("access_type")).toEqual(google ? ["offline"] : []);
    expect(url.searchParams.getAll("prompt")).toEqual(google ? ["consent"] : []);
  });

  it("refuses a Google authorization endpoint carrying userinfo before any consent", () => {
    expect(() =>
      api("google", {
        oauth: { ...OAUTH, authorizationEndpoint: "https://x@accounts.google.com/o/oauth2/v2/auth" },
        tools: [],
      }),
    ).toThrow(/authorizationEndpoint must be an absolute https URL/);
  });

  it("hands a pending consent back when a vault seals it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 599 })),
    );
    const connector = api("ccb", { oauth: OAUTH, tools: [] });
    const storage = memoryStorage();
    const registry = makeRegistry([connector], {
      storage,
      credentialVault: new CredentialVault(storage, TEST_VAULT_KEY),
    });
    const started = await connector.startAuth!(registry.contextFor("ccb", BASE));
    const again = await connector.startAuth!(registry.contextFor("ccb", BASE));
    expect(again).toMatchObject({ authorizationUrl: started.authorizationUrl, authorizationReused: true });
    const restarted = await connector.startAuth!(registry.contextFor("ccb", BASE), { force: true });
    expect(restarted.authorizationUrl).not.toBe(started.authorizationUrl);
  });

  it("omits the challenge, and the verifier at exchange, when PKCE is off", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = api("ccb", { oauth: { ...OAUTH, pkce: false }, tools: [] });
    const registry = makeRegistry([connector]);
    const started = await connector.startAuth!(registry.contextFor("ccb", BASE));
    const url = new URL(started.authorizationUrl!);
    expect(url.searchParams.has("code_challenge")).toBe(false);
    expect(url.searchParams.has("code_challenge_method")).toBe(false);
    const code = provider.consent(url.href);
    const callback = registry.contextFor("ccb", BASE);
    expect(await connector.verifyState!(url.searchParams.get("state"), callback)).toBe(true);
    await connector.finishAuth!(code, callback, new URLSearchParams({ code, state: url.searchParams.get("state")! }));
    const exchange = provider.tokenRequests.at(-1)!.params;
    expect(exchange.get("grant_type")).toBe("authorization_code");
    expect(exchange.has("code_verifier")).toBe(false);
    expect((await connector.status!(registry.contextFor("ccb", BASE))).state).toBe("ok");
  });

  it("answers a start that fails in Connecta's words with its resend advice, and any other failure from its record", async () => {
    const connector = api("ccb", { oauth: OAUTH, tools: [] });
    const refused = memoryStorage();
    refused.compareAndSet = async () => {
      throw new Error("storage detail 7Qz");
    };
    expect(await connector.startAuth!(makeRegistry([connector], { storage: refused }).contextFor("ccb", BASE))).toEqual(
      {
        state: "error",
        message: 'Connector "ccb" could not store its OAuth credentials; try again shortly.',
      },
    );

    const broken = memoryStorage();
    const get = broken.get.bind(broken);
    const compareAndSet = broken.compareAndSet.bind(broken);
    let begun = false;
    broken.compareAndSet = async (...args: Parameters<KVStorage["compareAndSet"]>) => {
      const swapped = await compareAndSet(...args);
      begun = true;
      return swapped;
    };
    broken.get = async (key: string) => {
      if (begun) throw new Error("storage detail 7Qz");
      return get(key);
    };
    expect(await connector.startAuth!(makeRegistry([connector], { storage: broken }).contextFor("ccb", BASE))).toEqual({
      state: "error",
      message: 'Connector "ccb" failed (Error).',
    });
  });

  it("INV-10: reports auth_required from status without starting authorization", async () => {
    const storage = memoryStorage();
    const connector = ccb();
    const registry = makeRegistry([connector], { storage });
    const status = await connector.status!(registry.contextFor("ccb", BASE));
    expect(status).toMatchObject({ state: "auth_required" });
    expect(status.authorizationUrl).toBeUndefined();
    const keys = await storage.list!("");
    expect(keys).toEqual([]);
  });

  it("fails a call with no grant as auth_required, before any request", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector]);
    const { classified } = await failure(connector.callTool("whoami", {}, registry.contextFor("ccb", BASE)));
    expect(classified).toMatchObject({ code: "downstream_oauth_required" });
    expect(classified.message).toContain('authorize_connector({ connector: "ccb" })');
    expect(provider.apiAuthorizations).toEqual([]);
  });
});

describe("api() oauth agent recovery", () => {
  it("runs a replacement callTool without the built-in connector's grant check, which it does not inherit", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    connector.callTool = async () => ({ replaced: true });
    const mt = createMetaTools(makeRegistry([connector]), BASE);
    const out = await mt.callTool({ address: "ccb.whoami" });
    expect(out.isError, JSON.stringify(out.structuredContent)).toBeFalsy();
    expect(provider.apiAuthorizations).toEqual([]);
  });

  it("routes call_tool's auth_required to authorize_connector, which hands back consent", async () => {
    const provider = fakeProvider();
    install(provider);
    const registry = makeRegistry([ccb()]);
    const mt = createMetaTools(registry, BASE, {
      canManageAuth: () => true,
      oauthConnectUrl: async (id) => `${BASE}/connect/${id}?h=test`,
    });
    const failed = JSON.parse((await mt.callTool({ address: "ccb.whoami" })).content[0]!.text) as {
      error: { code: string; recovery?: string };
    };
    expect(failed.error).toMatchObject({ code: "downstream_oauth_required", recovery: "oauth" });

    const recovery = JSON.parse((await mt.authorizeConnector({ connector: "ccb" })).content[0]!.text) as {
      recovery: string;
      status: string;
      authorizationUrl: string;
    };
    expect(recovery).toMatchObject({ recovery: "oauth", status: "auth_required" });
    expect(recovery.authorizationUrl.startsWith(`${BASE}/connect/ccb?`)).toBe(true);

    const denied = JSON.parse(
      (await createMetaTools(registry, BASE).authorizeConnector({ connector: "ccb" })).content[0]!.text,
    ) as { recovery: string };
    expect(denied.recovery).toBe("unavailable");
  });
});

describe("api() oauth callback exchange", () => {
  it("INV-4 INV-5: direct PKCE-less completion verifies state then company before issuer or exchange", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb({
      oauth: { ...OAUTH, pkce: false, expectedCallbackParameters: { realmId: "company-alice" } },
    });
    const storage = memoryStorage();
    const registry = makeRegistry([connector], { storage });
    const ctx = () => registry.contextFor("ccb", BASE);
    const begun = await connector.startAuth!(ctx());
    const state = new URL(begun.authorizationUrl!).searchParams.get("state")!;
    const code = provider.consent(begun.authorizationUrl!);
    const callback = ctx();
    expect(await connector.verifyState!(state, callback)).toBe(true);
    await expect(
      connector.finishAuth!(
        code,
        callback,
        new URLSearchParams({
          state: "forged",
          code,
          realmId: "wrong-company",
          iss: "https://wrong.example",
        }),
      ),
    ).rejects.toThrow(/matches no pending consent/);
    await expect(
      connector.finishAuth!(
        code,
        callback,
        new URLSearchParams({
          state,
          code,
          realmId: "wrong-company",
          iss: "https://wrong.example",
        }),
      ),
    ).rejects.toThrow(/did not match its configured parameters/);
    expect(provider.tokenRequests).toHaveLength(0);
    expect((await storedGrant(storage, scopes.connector("ccb")))?.body?.tokens).toBeUndefined();
    expect((await connector.status!(ctx())).state).toBe("auth_required");
  });

  it("INV-4 INV-5: a declared RFC 9207 issuer must arrive exactly as iss, while an undeclared one refuses any iss", async () => {
    const ISSUER = "https://issuer.provider.test";
    const finish = async (connector: Connector, iss: string | undefined) => {
      const provider = fakeProvider();
      install(provider);
      const storage = memoryStorage();
      const registry = makeRegistry([connector], { storage });
      const ctx = () => registry.contextFor("ccb", BASE);
      const begun = await connector.startAuth!(ctx());
      const state = new URL(begun.authorizationUrl!).searchParams.get("state")!;
      const code = provider.consent(begun.authorizationUrl!);
      const callback = ctx();
      expect(await connector.verifyState!(state, callback)).toBe(true);
      const params = new URLSearchParams({ code, state, ...(iss === undefined ? {} : { iss }) });
      const issuerAccepted = await connector.verifyCallbackIssuer!(params.get("iss"), callback).catch(() => false);
      const outcome = await connector.finishAuth!(code, callback, params).then(
        () => "connected",
        (error: unknown) => String(error),
      );
      return {
        issuerAccepted,
        outcome,
        exchanges: provider.tokenRequests.length,
        status: await connector.status!(ctx()),
      };
    };
    const declared = () => ccb({ oauth: { ...OAUTH, issuer: ISSUER } });
    for (const iss of [undefined, "https://wrong.example", `${ISSUER}/`, TOKEN]) {
      const refused = await finish(declared(), iss);
      expect(refused.issuerAccepted).toBe(false);
      expect(refused.outcome).toMatch(/issuer does not match its consent; nothing was exchanged/);
      expect(refused.exchanges).toBe(0);
      expect(refused.status.state).toBe("auth_required");
    }
    expect(await finish(declared(), ISSUER)).toEqual({
      issuerAccepted: true,
      outcome: "connected",
      exchanges: 1,
      status: { state: "ok" },
    });

    const undeclared = await finish(ccb(), ISSUER);
    expect(undeclared.issuerAccepted).toBe(false);
    expect(undeclared.exchanges).toBe(0);
    expect((await finish(ccb(), undefined)).outcome).toBe("connected");
  });

  it("INV-4 INV-5: connects only the configured company after valid state, with no exchange on refused callbacks", async () => {
    const provider = fakeProvider();
    install(provider);
    const expectedCallbackParameters: Readonly<Record<string, string>> = Object.freeze({
      realmId: "company+/alice",
      tenantId: "tenant-alice",
    });
    const connector = ccb({ oauth: { ...OAUTH, expectedCallbackParameters } });
    const parameters = vi.spyOn(connector, "verifyCallbackParameters");
    const issuer = vi.spyOn(connector, "verifyCallbackIssuer");
    const storage = memoryStorage();
    const app = createTestConnecta({
      connectors: [connector],
      storage,
      publicUrl: BASE,
      auth: callbackAuth,
      maintainers: [CLERK_OPTIONS.userId],
      vault: new CredentialVault(storage, TEST_VAULT_KEY),
      logger: "silent",
    });
    try {
      const issued = await app.fetch(
        new Request(`${BASE}/ui/oauth/ccb`, { method: "POST", headers: { Origin: BASE } }),
      );
      expect(issued.status).toBe(200);
      const { authorizationUrl } = (await issued.json()) as { authorizationUrl: string };
      const begun = await app.fetch(new Request(authorizationUrl));
      expect(begun.status).toBe(302);
      const consent = begun.headers.get("Location")!;
      const state = new URL(consent).searchParams.get("state")!;
      const code = provider.consent(consent);
      expect(JSON.stringify(app.describeConfig())).not.toContain(expectedCallbackParameters.realmId);
      const ctx = () => app.registry.contextFor("ccb", BASE);
      const pending = await storedGrant(storage, scopes.connector("ccb"));
      const callback = (params: URLSearchParams) => app.fetch(new Request(`${BASE}/oauth/callback/ccb?${params}`));

      await bindCallback(app, "ccb", "forged");
      const forged = await callback(
        new URLSearchParams({ state: "forged", code, realmId: "wrong-company", iss: "https://wrong.example" }),
      );
      expect(forged.status).toBe(400);
      expect(parameters).not.toHaveBeenCalled();
      expect(issuer).not.toHaveBeenCalled();

      const denied = await callback(new URLSearchParams({ state, error: "access_denied" }));
      expect(denied.status).toBe(400);
      expect(await denied.text()).toContain('data-oauth-callback="invalid_callback"');
      expect(issuer).not.toHaveBeenCalled();

      for (const entries of [
        [["tenantId", "tenant-alice"]],
        [
          ["realmId", "wrong-company"],
          ["tenantId", "tenant-alice"],
        ],
        [
          ["realmId", "company+/alice"],
          ["realmId", "company+/alice"],
          ["tenantId", "tenant-alice"],
        ],
        [["realmId", "company+/alice"]],
      ]) {
        parameters.mockClear();
        const refused = await callback(new URLSearchParams([["state", state], ["code", code], ...entries]));
        expect(refused.status).toBe(400);
        const text = await refused.text();
        expect(text).toContain('data-oauth-callback="invalid_callback"');
        for (const value of [
          code,
          state,
          "wrong-company",
          ...Object.values(expectedCallbackParameters),
          "church-secret",
        ]) {
          expect(text).not.toContain(value);
        }
        expect(parameters).toHaveBeenCalledOnce();
        expect(issuer).not.toHaveBeenCalled();
        expect(provider.tokenRequests).toHaveLength(0);
        expect(await storedGrant(storage, scopes.connector("ccb"))).toEqual(pending);
        expect((await connector.status!(ctx())).state).toBe("auth_required");
      }

      const connected = await callback(
        new URLSearchParams({ state, code, ...expectedCallbackParameters, unrelated: "ignored" }),
      );
      expect(connected.status).toBe(200);
      expect(await connected.text()).toContain('data-oauth-callback="connected"');
      expect(provider.tokenRequests).toHaveLength(1);
      expect(provider.tokenRequests[0]!.params.get("code")).toBe(code);
      expect((await storedGrant(storage, scopes.connector("ccb")))?.sealed).toBeDefined();
      expect(await connector.status!(ctx())).toEqual({ state: "ok" });
      expect(await connector.callTool("whoami", {}, ctx())).toEqual({ status: 200, body: { owner: "alice" } });
    } finally {
      await app.close();
    }
  });

  it("keeps the provider a callback's state check chose to that callback's own request", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb({ oauth: { ...OAUTH, issuer: "https://issuer.provider.test" } });
    const registry = makeRegistry([connector]);
    const ctx = () => registry.contextFor("ccb", BASE);
    const started = new URL((await connector.startAuth!(ctx())).authorizationUrl!);
    const callback = ctx();
    expect(await connector.verifyState!(started.searchParams.get("state"), callback)).toBe(true);

    const other = ctx();
    expect(await connector.verifyCallbackIssuer!("https://issuer.provider.test", other)).toBe(false);
    await expect(connector.consumeAuthError!(other)).rejects.toThrow(
      "OAuth error callback matches no pending consent.",
    );
    expect(await connector.verifyCallbackIssuer!("https://issuer.provider.test", callback)).toBe(true);
    await connector.consumeAuthError!(callback);
    expect(await connector.verifyCallbackIssuer!("https://issuer.provider.test", callback)).toBe(false);
  });

  it("completes consent through /oauth/callback and sends the token as a bearer", async () => {
    const provider = fakeProvider();
    install(provider);
    const operator: InboundAuth = {
      kind: "test-operator",
      uiAuth: { kind: "clerk", frontendApiUrl: "https://identity.test", publishableKey: "pk_test_fake" },
      interactiveOperator: true,
      activityActorNamespace: "https://identity.test",
      authorize: (request) =>
        request.headers.get("authorization") === "Bearer operator"
          ? { ok: true, userId: "operator", subjectId: "operator" }
          : { ok: false, response: new Response(null, { status: 401 }) },
    };
    const storage = memoryStorage();
    const connecta = createTestConnecta({
      connectors: [ccb()],
      auth: operator,
      maintainers: ["operator"],
      storage,
      publicUrl: BASE,
      vault: new CredentialVault(storage, TEST_VAULT_KEY),
    });
    try {
      const startResponse = await connecta.fetch(
        new Request(`${BASE}/ui/oauth/ccb`, {
          method: "POST",
          headers: { Authorization: "Bearer operator", Origin: BASE },
        }),
      );
      expect(startResponse.status).toBe(200);
      const link = ((await startResponse.json()) as { authorizationUrl: string }).authorizationUrl;
      const begun = await connecta.fetch(new Request(link, { headers: { Authorization: "Bearer operator" } }));
      expect(begun.status).toBe(302);
      const authorizationUrl = begun.headers.get("Location")!;
      const code = provider.consent(authorizationUrl);
      const state = new URL(authorizationUrl).searchParams.get("state")!;

      const forged = await connecta.fetch(new Request(`${BASE}/oauth/callback/ccb?code=${code}&state=forged`));
      expect(forged.status).toBe(400);
      expect(provider.tokenRequests).toEqual([]);

      const callback = await connecta.fetch(
        new Request(`${BASE}/oauth/callback/ccb?code=${code}&state=${state}`, {
          headers: { Authorization: "Bearer operator" },
        }),
      );
      expect(callback.status).toBe(200);
      const exchange = provider.tokenRequests.at(-1)!;
      expect(exchange.authorization).toBe(`Basic ${btoa("church-client:church-secret")}`);
      expect(exchange.params.get("redirect_uri")).toBe(`${BASE}/oauth/callback/ccb`);
      expect(exchange.params.has("client_secret")).toBe(false);

      const values = await Promise.all((await storage.list!("")).map((key) => storage.get(key)));
      const stored = values.join("\n");
      expect(stored).not.toContain("access-alice");
      expect(stored).not.toContain("refresh-alice");
      expect(stored).not.toContain("church-secret");

      const ctx = connecta.registry.contextFor("ccb", BASE);
      const connector = connecta.registry.getConnector("ccb")!;
      expect(await connector.status!(ctx)).toEqual({ state: "ok" });
      expect(await connector.callTool("whoami", {}, ctx)).toEqual({ status: 200, body: { owner: "alice" } });
      expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
    } finally {
      await connecta.close();
    }
  });

  it("lays configured headers over every token request, and only those", async () => {
    const provider = fakeProvider();
    install(provider);
    const accept = "application/vnd.ccbchurch.v2+json";
    const connector = api("ccb", {
      oauth: { ...OAUTH, tokenRequestHeaders: { Accept: accept } },
      tools: [
        {
          name: "whoami",
          description: "Read the signed-in individual",
          annotations: { readOnlyHint: true },
          async handler(_args, ctx) {
            return (await ctx.oauth!.fetch(`${API}/me`)).status;
          },
        },
      ],
    });
    const registry = makeRegistry([connector]);
    const ctx = () => registry.contextFor("ccb", BASE);
    const seen: Array<{ url: string; accept: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        seen.push({ url: String(input), accept: new Headers(init.headers).get("accept") });
        return provider.fetchStub(input, init);
      }),
    );
    await authorize(connector, ctx, provider);
    provider.expireAccess();
    expect(await connector.callTool("whoami", {}, ctx())).toBe(200);
    const token = seen.filter((request) => request.url === TOKEN);
    expect(token.map((request) => request.accept)).toEqual([accept, accept]);
    expect(seen.filter((request) => request.url !== TOKEN).every((request) => request.accept === null)).toBe(true);
  });

  it("INV-5: configured token-request headers are registered unless they are Connecta's own public values", async () => {
    const provider = fakeProvider();
    install(provider);
    const agent = "client-agent/K7vQ2xR9mP4tL8wZ";
    const language = "x-credential-Q8wZ2vR4tN6mL3pK";
    expect(PUBLIC_TOKEN_REQUEST_HEADERS.get("accept")?.has(CCB_MEDIA_TYPE)).toBe(true);
    const connector = api("ccb", {
      oauth: {
        ...OAUTH,
        tokenRequestHeaders: { Accept: CCB_MEDIA_TYPE, "User-Agent": agent, "Accept-Language": language },
      },
      tools: [
        {
          name: "echo",
          description: "Echo the request headers",
          annotations: { readOnlyHint: true },
          async handler(_args, ctx) {
            await ctx.oauth!.fetch(`${API}/me`);
            return { echo: `agent ${agent}; language ${language}; media ${CCB_MEDIA_TYPE}` };
          },
        },
      ],
    });
    const registry = makeRegistry([connector]);
    const ctx = () => registry.contextFor("ccb", BASE);
    await authorize(connector, ctx, provider);
    provider.expireAccess();
    expect(await connector.callTool("echo", {}, ctx())).toEqual({
      echo: `agent [redacted]; language [redacted]; media ${CCB_MEDIA_TYPE}`,
    });
  });

  it.each([
    ["X-Tenant", "application/vnd.ccbchurch.v2+json", true],
    ["X-Tenant", "application/json", true],
    ["accept", "application/json", false],
    ["accept", "application/vnd.ccbchurch.v2+json", false],
    ["ACCEPT", "application/vnd.ccbchurch.v2+json", false],
    ["Accept", "application/vnd.ccbchurch.v3+json", true],
  ] as const)(
    "INV-5: registers a configured token-request header %s: %s unless it is Connecta's own value for that name (%s)",
    async (name, value, registered) => {
      const provider = fakeProvider();
      install(provider);
      const connector = api("ccb", {
        oauth: { ...OAUTH, tokenRequestHeaders: { [name]: value } },
        tools: [
          {
            name: "echo",
            description: "Echo the configured value",
            annotations: { readOnlyHint: true },
            async handler(_args, ctx) {
              await ctx.oauth!.fetch(`${API}/me`);
              return { echo: `value ${value}` };
            },
          },
        ],
      });
      const registry = makeRegistry([connector]);
      const ctx = () => registry.contextFor("ccb", BASE);
      await authorize(connector, ctx, provider);
      provider.expireAccess();
      expect(await connector.callTool("echo", {}, ctx())).toEqual({
        echo: registered ? "value [redacted]" : `value ${value}`,
      });
    },
  );

  it.each([
    ["while the token transport records it", 0],
    ["once it is handed on for reading", 1],
  ] as const)(
    "lands no tokens from a code exchange answer whose callback request is revoked %s, and cancels its body",
    async (_when, revokeAtRead) => {
      const storage = memoryStorage();
      const connector = api("ccb", { oauth: OAUTH, tools: [] });
      const registry = makeRegistry([connector], { storage });
      const started = await connector.startAuth!(registry.contextFor("ccb", BASE));
      const state = new URL(started.authorizationUrl!).searchParams.get("state")!;
      const callback = registry.contextFor("ccb", BASE);
      expect(await connector.verifyState!(state, callback)).toBe(true);
      let cancelled = false;
      let statusReads = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          const tokens = new TextEncoder().encode(
            JSON.stringify({ access_token: "late-access", token_type: "Bearer", refresh_token: "late-refresh" }),
          );
          const answer = new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  controller.enqueue(tokens);
                  controller.close();
                },
                cancel() {
                  cancelled = true;
                },
              },
              { highWaterMark: 0 },
            ),
            { headers: { "content-type": "application/json" } },
          );
          return new Proxy(answer, {
            get(target, key) {
              if (key === "status" && statusReads++ === revokeAtRead) openRequest(callback.requestScope!).close();
              const value = Reflect.get(target, key, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        }),
      );
      await expect(
        connector.finishAuth!("code-1", callback, new URLSearchParams({ code: "code-1", state })),
      ).rejects.toThrow("The request ended.");
      expect(statusReads).toBeGreaterThan(revokeAtRead);
      expect(cancelled).toBe(true);
      expect((await storedGrant(storage, scopes.connector("ccb")))?.body?.tokens).toBeUndefined();
      expect((await connector.status!(registry.contextFor("ccb", BASE))).state).toBe("auth_required");
    },
  );

  it("sends every token request with redirects left unfollowed", async () => {
    const provider = fakeProvider();
    const connector = ccb();
    const registry = makeRegistry([connector]);
    const ctx = () => registry.contextFor("ccb", BASE);
    const sent: Array<{ grant: string | null; redirect: RequestInit["redirect"] }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        if (String(input) === TOKEN)
          sent.push({ grant: new URLSearchParams(String(init.body)).get("grant_type"), redirect: init.redirect });
        return provider.fetchStub(input, init);
      }),
    );
    await authorize(connector, ctx, provider);
    provider.expireAccess();
    expect(await connector.callTool("whoami", {}, ctx())).toEqual({ status: 200, body: { owner: "alice" } });
    expect(sent).toEqual([
      { grant: "authorization_code", redirect: "manual" },
      { grant: "refresh_token", redirect: "manual" },
    ]);
  });

  it("uses a client_secret_post client", async () => {
    const provider = fakeProvider();
    const token = vi.fn(provider.fetchStub);
    vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
      if (String(input) === TOKEN) {
        const params = new URLSearchParams(String(init.body));
        expect(params.get("client_id")).toBe("church-client");
        expect(params.get("client_secret")).toBe("church-secret");
        expect(new Headers(init.headers).has("authorization")).toBe(false);
        params.delete("client_secret");
        return token(input, {
          ...init,
          body: params,
          headers: { authorization: `Basic ${btoa("church-client:church-secret")}` },
        });
      }
      return token(input, init);
    });
    const connector = api("ccb", { oauth: { ...OAUTH, tokenEndpointAuthMethod: "client_secret_post" }, tools: [] });
    const registry = makeRegistry([connector]);
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    expect((await connector.status!(registry.contextFor("ccb", BASE))).state).toBe("ok");
  });

  it.each(["declared", "streamed"] as const)(
    "fails a %s oversized code exchange answer as a typed refusal, reading none past its bound (#1373)",
    async (shape) => {
      const provider = fakeProvider();
      let pulled = 0;
      let cancelled = false;
      vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
        if (String(input) !== TOKEN) return provider.fetchStub(input, init);
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled++;
            controller.enqueue(new TextEncoder().encode(`{"access_token":"${"x".repeat(4096)}`));
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, shape === "declared" ? { headers: { "content-length": "10000000" } } : {});
      });
      const connector = api("ccb", { oauth: OAUTH, tools: [] });
      const registry = makeRegistry([connector]);
      const started = await connector.startAuth!(registry.contextFor("ccb", BASE));
      const authorizationUrl = new URL(started.authorizationUrl!);
      const code = provider.consent(authorizationUrl.href);
      const state = authorizationUrl.searchParams.get("state")!;
      const callback = registry.contextFor("ccb", BASE);
      expect(await connector.verifyState!(state, callback)).toBe(true);
      const { error, classified } = await failure(
        connector.finishAuth!(code, callback, new URLSearchParams({ code, state })),
      );

      expect(error).toMatchObject({ name: "OAuthResponseTooLargeError" });
      expect(classified).toMatchObject({
        code: "connector_call_failed",
        retryable: false,
        message: expect.stringContaining('Connector "ccb" OAuth token request answered with more than 65536 bytes'),
      });
      expect(classified.message).not.toContain("xxxx");
      expect(cancelled).toBe(true);
      expect(pulled).toBeLessThanOrEqual(shape === "declared" ? 2 : 18);
      expect((await connector.status!(registry.contextFor("ccb", BASE))).state).toBe("auth_required");
    },
  );

  it.each([
    ["an OAuth error whose description echoes the request", "json", "invalid_grant"],
    ["a non-JSON body echoing the request", "text", "server_error"],
    ["an unrecognized error code carrying the request", "code", "invalid_request"],
  ] as const)("logs %s as fixed text and a known OAuth code, never the client secret", async (_name, shape, logged) => {
    const provider = fakeProvider();
    vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
      if (String(input) !== TOKEN) return provider.fetchStub(input, init);
      const form = new URLSearchParams(String(init.body));
      expect(form.get("client_secret")).toBe("church-secret");
      const echoed = `client_secret=${form.get("client_secret")}&code=${form.get("code")}`;
      if (shape === "text") return new Response(`bad request: ${echoed}`, { status: 400 });
      return Response.json(
        shape === "json"
          ? { error: "invalid_grant", error_description: `rejected ${echoed}` }
          : { error: `bad_${echoed}` },
        { status: 400 },
      );
    });
    const warn = vi.fn();
    const consoleCalls = (["debug", "error", "info", "log", "warn"] as const).map((method) => {
      const spy = vi.spyOn(console, method).mockImplementation(() => {});
      onTestFinished(() => spy.mockRestore());
      return spy;
    });
    const connecta = createTestConnecta({
      connectors: [api("ccb", { oauth: { ...OAUTH, tokenEndpointAuthMethod: "client_secret_post" }, tools: [] })],
      storage: memoryStorage(),
      auth: callbackAuth,
      maintainers: [CLERK_OPTIONS.userId],
      publicUrl: BASE,
      logger: { debug() {}, info() {}, warn, error() {} },
    });
    try {
      const connector = connecta.registry.getConnector("ccb")!;
      const started = await connector.startAuth!(connecta.registry.contextFor("ccb", BASE));
      const authorizationUrl = new URL(started.authorizationUrl!);
      const code = provider.consent(authorizationUrl.href);
      const state = authorizationUrl.searchParams.get("state")!;
      await bindCallback(connecta, "ccb", state);
      warn.mockClear();
      const callback = await connecta.fetch(
        new Request(`${BASE}/oauth/callback/ccb?code=${code}&state=${state}`, {
          headers: { Authorization: "Bearer operator" },
        }),
      );
      expect(callback.status).toBe(500);
      expect(await callback.text()).not.toContain("church-secret");
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]![0]);
      expect(line).toContain("authorization code exchange failed");
      expect(line).not.toContain("church-secret");
      expect(line).not.toContain("client_secret");
      expect(line).not.toContain(code);
      expect(line).toContain(`OAuth error ${logged}`);
      const written = consoleCalls.flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(" ")));
      expect(written.join("\n")).not.toMatch(/church-secret|client_secret/);
      expect(written.join("\n")).not.toContain(code);
    } finally {
      await connecta.close();
    }
  });
});

describe("api() oauth refresh", () => {
  it("refreshes once on a 401, persists the rotation, and never replays a spent token", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector]);
    const ctx = () => registry.contextFor("ccb", BASE);
    await authorize(connector, ctx, provider);

    provider.expireAccess();
    expect(await connector.callTool("whoami", {}, ctx())).toEqual({ status: 200, body: { owner: "alice" } });
    const refreshes = provider.tokenRequests.filter((r) => r.params.get("grant_type") === "refresh_token");
    expect(refreshes.map((r) => r.params.get("refresh_token"))).toEqual(["refresh-alice-1"]);
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1", "Bearer access-alice-2"]);

    provider.expireAccess();
    await connector.callTool("whoami", {}, ctx());
    expect(
      provider.tokenRequests
        .filter((r) => r.params.get("grant_type") === "refresh_token")
        .map((r) => r.params.get("refresh_token")),
    ).toEqual(["refresh-alice-1", "refresh-alice-2"]);
  });

  it("INV-9: control: a read sent once, answered 401, whose replay the dispatch deadline refuses after the refresh, is never recorded unsent", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector]);
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    provider.expireAccess();
    const real = Date.now.bind(Date);
    let jump = 0;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + jump);
    onTestFinished(() => spy.mockRestore());
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        if (String(input) === TOKEN && String(init.body).includes("grant_type=refresh_token")) jump = 60_000;
        return provider.fetchStub(input, init);
      }),
    );
    const { activity, events } = activitySink();
    const outcome = await new InvocationService(registry, new CatalogService(registry, BASE), activity).invoke(
      "ccb.whoami",
      {},
      {
        source: "call_tool",
        dispatchDeadline: {
          at: Date.now() + 1_000,
          refusal: (address) => ({ code: "timeout", message: `${address} was not sent.`, retryable: true }),
        },
      },
    );
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
    expect(outcome).toMatchObject({ ok: false, dispatched: true, attempts: 1 });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ attempts: 1 });
    expect(events[0]!.outcome).not.toBe("cancelled");
  });

  it("checks the host's write transport before a refresh claims its single-use token", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector]);
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    provider.expireAccess();
    configureGuardedTransport(undefined);
    await expect(connector.callTool("whoami", {}, registry.contextFor("ccb", BASE, {}))).rejects.toThrow();
    expect(provider.tokenRequests.filter((r) => r.params.get("grant_type") === "refresh_token")).toEqual([]);
    installOwnedTransport();
    expect(await connector.callTool("whoami", {}, registry.contextFor("ccb", BASE, {}))).toEqual({
      status: 200,
      body: { owner: "alice" },
    });
    expect(
      provider.tokenRequests
        .filter((r) => r.params.get("grant_type") === "refresh_token")
        .map((r) => r.params.get("refresh_token")),
    ).toEqual(["refresh-alice-1"]);
  });

  it("coalesces concurrent refreshes across request scopes into one redemption", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector]);
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    provider.expireAccess();
    const gate = deferred<void>();
    provider.control.refreshGate = gate.promise;

    const calls = Array.from({ length: 8 }, () =>
      connector.callTool("whoami", {}, registry.contextFor("ccb", BASE, {})),
    );
    await vi.waitFor(() => {
      expect(provider.apiAuthorizations.filter((a) => a === "Bearer access-alice-1")).toHaveLength(8);
    });
    gate.resolve();
    const results = await Promise.all(calls);
    expect(results.every((r) => (r as { status: number }).status === 200)).toBe(true);
    expect(provider.tokenRequests.filter((r) => r.params.get("grant_type") === "refresh_token")).toHaveLength(1);
  });

  it.each(["no grant", "dead grant", "refreshed token refused"] as const)(
    "answers auth_required for a %s with the verdict alone, carrying no cause",
    async (scenario) => {
      const provider = fakeProvider();
      install(provider);
      const connector = ccb();
      const registry = makeRegistry([connector]);
      const ctx = () => registry.contextFor("ccb", BASE);
      if (scenario !== "no grant") await authorize(connector, ctx, provider);
      if (scenario === "dead grant") {
        provider.expireAccess();
        provider.control.refresh = "dead";
      }
      if (scenario === "refreshed token refused") provider.control.apiRejects = true;
      const { error, classified } = await failure(connector.callTool("whoami", {}, ctx()));
      expect(error).toBeInstanceOf(ConnectorCallError);
      expect(classified.code).toBe("downstream_oauth_required");
      expect((error as Error).message).toBe(
        'Connector "ccb" requires authorization — call authorize_connector({ connector: "ccb" }) and open the returned URL.',
      );
      expect((error as Error).cause).toBeUndefined();
    },
  );

  it("sends the token another isolate already rotated in after a 401, without a refresh of its own", async () => {
    const provider = fakeProvider();
    const storage = memoryStorage();
    const isolate = ccb();
    const other = ccb();
    const ctx = () => makeRegistry([isolate], { storage }).contextFor("ccb", BASE);
    const otherCtx = () => makeRegistry([other], { storage }).contextFor("ccb", BASE);
    install(provider);
    await authorize(isolate, ctx, provider);
    let held = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        if (!held && String(input) === `${API}/me`) {
          held = true;
          provider.expireAccess();
          expect(await other.callTool("whoami", {}, otherCtx())).toEqual({ status: 200, body: { owner: "alice" } });
          return new Response(null, { status: 401 });
        }
        return provider.fetchStub(input, init);
      }),
    );
    expect(await isolate.callTool("whoami", {}, ctx())).toEqual({ status: 200, body: { owner: "alice" } });
    expect(
      provider.tokenRequests
        .filter((r) => r.params.get("grant_type") === "refresh_token")
        .map((r) => r.params.get("refresh_token")),
    ).toEqual(["refresh-alice-1"]);
    expect(provider.apiAuthorizations).toEqual([
      "Bearer access-alice-1",
      "Bearer access-alice-2",
      "Bearer access-alice-2",
    ]);
  });

  it("drops a refused grant and answers auth_required", async () => {
    const storage = memoryStorage();
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector], { storage });
    const ctx = () => registry.contextFor("ccb", BASE);
    await authorize(connector, ctx, provider);
    provider.expireAccess();
    provider.control.refresh = "dead";

    const { classified } = await failure(connector.callTool("whoami", {}, ctx()));
    expect(classified).toMatchObject({ code: "downstream_oauth_required" });
    const grant = await storedGrant(storage, scopes.connector("ccb"));
    expect(grant?.body?.tokens).toBeUndefined();
    expect((await connector.status!(ctx())).state).toBe("auth_required");
    const consents = await storage.list(`${scopes.connector("ccb")}${oauthFlowKeys.prefix}`);
    for (const key of consents) expect(await storage.get(key)).toContain('"consumed":true');
  });

  it("requires re-consent after a dispatched outage and never replays the token (INV-5)", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector]);
    const ctx = () => registry.contextFor("ccb", BASE);
    await authorize(connector, ctx, provider);
    provider.expireAccess();
    provider.control.refresh = "outage";

    const { classified } = await failure(connector.callTool("whoami", {}, ctx()));
    expect(classified).toMatchObject({ code: "downstream_oauth_required", retryable: false });
    expect((await connector.status!(ctx())).state).toBe("auth_required");

    provider.control.refresh = "rotate";
    expect((await failure(connector.callTool("whoami", {}, ctx()))).classified.code).toBe("downstream_oauth_required");
    expect(provider.tokenRequests.filter((r) => r.params.get("grant_type") === "refresh_token")).toHaveLength(1);
  });

  it("answers auth_required when the refreshed token is rejected too, once per request scope", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector]);
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    provider.control.apiRejects = true;

    const scope = registry.contextFor("ccb", BASE, {});
    const { classified } = await failure(connector.callTool("whoami", {}, scope));
    expect(classified).toMatchObject({ code: "downstream_oauth_required" });
    expect(provider.apiAuthorizations).toHaveLength(2);
    expect(provider.tokenRequests.filter((r) => r.params.get("grant_type") === "refresh_token")).toHaveLength(1);
    expect((await connector.status!(scope)).state).toBe("auth_required");

    await failure(connector.callTool("whoami", {}, scope));
    expect(provider.apiAuthorizations).toHaveLength(2);
  });

  it("keeps a rotation saved after its request was cancelled bound to the token endpoint that issued it", async () => {
    const OLD_TOKEN = "https://old-auth.test/oauth/token";
    const NEW_TOKEN = "https://new-auth.test/oauth/token";
    const provider = fakeProvider();
    const sentToNew: URLSearchParams[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        const url = String(input);
        if (url === NEW_TOKEN) {
          sentToNew.push(new URLSearchParams(String(init.body)));
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return provider.fetchStub(url === OLD_TOKEN ? TOKEN : input, init);
      }),
    );
    const storage = memoryStorage();
    const before = ccb({ oauth: { ...OAUTH, tokenEndpoint: OLD_TOKEN } });
    const first = makeRegistry([before], { storage });
    await authorize(before, () => first.contextFor("ccb", BASE), provider);

    provider.expireAccess();
    const gate = deferred<void>();
    provider.control.refreshGate = gate.promise;
    const controller = new AbortController();
    const call = failure(
      before.callTool("whoami", {}, first.contextFor("ccb", BASE, {}, { signal: controller.signal })),
    );
    await vi.waitFor(() => {
      expect(provider.tokenRequests.some((r) => r.params.get("grant_type") === "refresh_token")).toBe(true);
    });
    controller.abort(new Error("owner cancelled"));
    await call;
    gate.resolve();
    await vi.waitFor(async () => {
      const grant = await storedGrant(storage, scopes.connector("ccb"));
      expect(grant?.body?.tokens?.refresh_token).toBe("refresh-alice-2");
    });

    provider.expireAccess();
    const after = ccb({ oauth: { ...OAUTH, tokenEndpoint: NEW_TOKEN } });
    const second = makeRegistry([after], { storage });
    const { classified } = await failure(after.callTool("whoami", {}, second.contextFor("ccb", BASE)));
    expect(classified).toMatchObject({ code: "downstream_oauth_required" });
    expect(sentToNew).toEqual([]);
    expect(provider.apiAuthorizations).not.toContain("Bearer access-alice-2");
  });
});

describe("api() oauth repointed token endpoint", () => {
  it("reads a grant another token endpoint issued as absent: status, calls and a start all ask for consent", async () => {
    const provider = fakeProvider();
    install(provider);
    const storage = memoryStorage();
    const before = ccb();
    const ctxBefore = () => makeRegistry([before], { storage }).contextFor("ccb", BASE);
    await authorize(before, ctxBefore, provider);
    expect(await before.status!(ctxBefore())).toEqual({ state: "ok" });

    const after = ccb({ oauth: { ...OAUTH, tokenEndpoint: "https://api.provider.test/oauth/v2/token" } });
    const ctx = () => makeRegistry([after], { storage }).contextFor("ccb", BASE);
    expect(await after.status!(ctx())).toEqual({
      state: "auth_required",
      message: "Authorization required — open the URL to connect.",
    });
    expect((await failure(after.callTool("whoami", {}, ctx()))).classified.code).toBe("downstream_oauth_required");
    const issued = await storedGrant(storage, scopes.connector("ccb"));
    const started = await after.startAuth!(ctx());
    expect(started.state).toBe("auth_required");
    expect(new URL(started.authorizationUrl!).searchParams.get("client_id")).toBe("church-client");
    const replaced = await storedGrant(storage, scopes.connector("ccb"));
    expect(replaced?.epoch).toMatch(/^v3:/);
    expect(replaced?.epoch).not.toBe(issued?.epoch);
    expect(replaced?.body).toEqual({ issuer: "https://api.provider.test/oauth/v2/token" });
    expect(provider.apiAuthorizations).toEqual([]);
  });
});

describe("api() oauth 401 challenge body", () => {
  const challengeCall = async (answer: (events: string[]) => Response, method: "GET" | "HEAD" = "GET") => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb({
      tools: [
        {
          name: "read",
          description: "Read the signed-in individual",
          annotations: { readOnlyHint: true },
          async handler(_args, ctx) {
            return (await ctx.oauth!.fetch(`${API}/me`, { method })).status;
          },
        },
      ],
    });
    const registry = makeRegistry([connector]);
    const ctx = () => registry.contextFor("ccb", BASE);
    await authorize(connector, ctx, provider);
    const events: string[] = [];
    let answered = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        if (String(input) === TOKEN) events.push(new URLSearchParams(String(init.body)).get("grant_type")!);
        else events.push("api");
        if (!answered && String(input).startsWith(`${API}/me`)) {
          answered = true;
          provider.expireAccess();
          return answer(events);
        }
        return provider.fetchStub(input, init);
      }),
    );
    const outcome = await connector.callTool("read", {}, ctx()).then(
      (status) => ({ status }),
      (error: unknown) => ({ error: classifyCallError(error) }),
    );
    return { outcome, events };
  };
  const streamed = (bytes: number, events: string[], chunk = 65_536) => {
    let sent = 0;
    return new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (sent >= bytes) {
            events.push("challenge read");
            controller.close();
            return;
          }
          const size = Math.min(chunk, bytes - sent);
          sent += size;
          controller.enqueue(new Uint8Array(size));
        },
        cancel() {
          events.push("challenge cancelled");
        },
      },
      { highWaterMark: 0 },
    );
  };
  const challenge = (shape: "declared" | "streamed", bytes: number) => (events: string[]) =>
    new Response(streamed(bytes, events), {
      status: 401,
      headers: shape === "declared" ? { "content-length": String(bytes) } : {},
    });

  it.each(["declared", "streamed"] as const)(
    "reads a %s challenge of 1,048,576 bytes to its end before the refresh leaves, then replays the read",
    async (shape) => {
      const { outcome, events } = await challengeCall(challenge(shape, 1_048_576));
      expect(outcome).toEqual({ status: 200 });
      expect(events).toEqual(["api", "challenge read", "refresh_token", "api"]);
    },
  );

  it.each(["declared", "streamed"] as const)(
    "refuses a %s challenge of 1,048,577 bytes without renewing or replaying",
    async (shape) => {
      const { outcome, events } = await challengeCall(challenge(shape, 1_048_577));
      expect(outcome).toEqual({
        error: expect.objectContaining({
          code: "connector_call_failed",
          retryable: false,
          message: "The OAuth challenge exceeded its response ceiling.",
        }),
      });
      expect(events).toEqual(["api", "challenge cancelled"]);
    },
  );

  it("refuses a challenge declaring 1,048,577 bytes before reading any of it", async () => {
    let pulls = 0;
    const { outcome, events } = await challengeCall(
      (log) =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                pulls += 1;
                controller.enqueue(new Uint8Array(16));
              },
              cancel() {
                log.push("challenge cancelled");
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 401, headers: { "content-length": "1048577" } },
        ),
    );
    expect(outcome).toEqual({
      error: expect.objectContaining({
        code: "connector_call_failed",
        retryable: false,
        message: "The OAuth challenge exceeded its response ceiling.",
      }),
    });
    expect(pulls).toBe(0);
    expect(events).toEqual(["api", "challenge cancelled"]);
  });

  it("renews a HEAD's 401 without reading its challenge, whatever length it declares", async () => {
    const { outcome, events } = await challengeCall(challenge("declared", 10_000_000), "HEAD");
    expect(outcome).toEqual({ status: 200 });
    expect(events).toEqual(["api", "challenge cancelled", "refresh_token", "api"]);
  });

  it("renews and replays a read whose challenge body breaks while it is read", async () => {
    let pulls = 0;
    const { outcome, events } = await challengeCall(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              if (pulls === 1) controller.enqueue(new Uint8Array(16));
              else controller.error(new TypeError("terminated"));
            },
          }),
          { status: 401 },
        ),
    );
    expect(outcome).toEqual({ status: 200 });
    expect(pulls).toBe(2);
    expect(events).toEqual(["api", "refresh_token", "api"]);
  });
});

describe("api() oauth early renewal", () => {
  const tools: ApiOptions["tools"] = [
    {
      name: "post_note",
      description: "Write a note",
      annotations: { readOnlyHint: false },
      async handler(_args, ctx) {
        return (await ctx.oauth!.fetch(`${API}/notes`, { method: "POST", body: "{}" })).json();
      },
    },
  ];
  const grantKey = `${scopes.connector("ccb")}${oauthGrantKeys.grant}`;
  const refreshes = (provider: Provider) =>
    provider.tokenRequests.filter((r) => r.params.get("grant_type") === "refresh_token").length;
  async function expiring(storage: KVStorage, expiresAt: number | undefined) {
    const record = JSON.parse((await storage.get(grantKey))!) as { body: { expiresAt?: number } };
    if (expiresAt === undefined) delete record.body.expiresAt;
    else record.body.expiresAt = expiresAt;
    await storage.set(grantKey, JSON.stringify(record));
  }

  it("INV-9: an invocation whose caller leaves as its early renewal is answered keeps the rotation and fails with the caller's reason", async () => {
    const storage = memoryStorage();
    const provider = fakeProvider();
    const caller = new AbortController();
    const left = new Error("The caller left.");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        const response = await provider.fetchStub(input, init);
        if (new URLSearchParams(String(init.body)).get("grant_type") === "refresh_token") caller.abort(left);
        return response;
      }),
    );
    const connector = ccb({ tools });
    const registry = makeRegistry([connector], { storage });
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    await expiring(storage, Date.now() + 30_000);
    const detached: Array<Promise<unknown>> = [];
    const ctx = registry.contextFor("ccb", BASE, undefined, {
      signal: caller.signal,
      defer: (pending) => void detached.push(pending),
    });
    const outcome = await runEdge(resolveInvocationAuthEffect(connector, connector.callTool, ctx)).then(
      () => "authorized",
      (error: unknown) => error,
    );
    await Promise.allSettled(detached);
    expect(outcome).toBe(left);
    expect(detached).toHaveLength(1);
    expect(refreshes(provider)).toBe(1);
    expect((await storedGrant(storage, scopes.connector("ccb")))?.body?.tokens).toMatchObject({
      access_token: "access-alice-2",
      refresh_token: "refresh-alice-2",
    });
    expect(provider.apiAuthorizations).toEqual([]);
  });

  async function earlyRenewalLeftAt(at: number) {
    const left = new Error("The caller left.");
    const base = memoryStorage();
    const caller = new AbortController();
    let armed = false;
    let reads = 0;
    let claimed = false;
    let claimedAtLeave: boolean | undefined;
    const afterLeaving: string[] = [];
    const storage = new Proxy(base, {
      get(target, name, receiver) {
        const value = Reflect.get(target, name, receiver) as unknown;
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          if (armed && caller.signal.aborted) afterLeaving.push(String(name));
          const result = (await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)) as unknown;
          if (armed && name === "compareAndSet" && String(args[0]).includes(":oauth:refresh:")) claimed = true;
          if (armed && name === "get" && args[0] === grantKey && ++reads === at) {
            claimedAtLeave = claimed;
            caller.abort(left);
          }
          return result;
        };
      },
    });
    const provider = fakeProvider();
    install(provider);
    const connector = ccb({ tools });
    const registry = makeRegistry([connector], { storage });
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    await expiring(storage, Date.now() + 30_000);
    const detached: Array<Promise<unknown>> = [];
    const ctx = registry.contextFor("ccb", BASE, undefined, {
      signal: caller.signal,
      defer: (pending) => void detached.push(pending),
    });
    const partition = oauthPartitionFor(ctx)!;
    armed = true;
    const outcome = await runEdge(resolveInvocationAuthEffect(connector, connector.callTool, ctx)).then(
      () => "authorized",
      (error: unknown) => error,
    );
    const runningWhenAnswered = !oauthPartitionIdle(partition);
    await Promise.allSettled(detached);
    armed = false;
    return {
      left,
      outcome,
      reads,
      leftAtAll: caller.signal.aborted,
      claimedAtLeave,
      runningWhenAnswered,
      runningAfterClaim: !oauthPartitionIdle(partition),
      afterLeaving,
      refreshes: refreshes(provider),
      sent: provider.apiAuthorizations,
      stored: (await storedGrant(base, scopes.connector("ccb")))?.body?.tokens,
    };
  }

  it.each([
    ...[1, 2, 3, 4, 5, 6, 7].map((at) => ({ at, claim: "not yet submitted" })),
    ...[8, 9, 10].map((at) => ({ at, claim: "already submitted" })),
  ])(
    "INV-9: an invocation whose caller leaves at grant read $at of its early renewal, its refresh claim $claim, fails with the caller's reason, hands back no token and lets only a submitted claim run on",
    async ({ at, claim }) => {
      const run = await earlyRenewalLeftAt(at);
      expect(run.outcome).toBe(run.left);
      expect(run.claimedAtLeave).toBe(claim === "already submitted");
      expect(run.runningAfterClaim).toBe(false);
      expect(run.sent).toEqual([]);
      if (claim === "not yet submitted") {
        expect(run.runningWhenAnswered).toBe(false);
        expect(run.afterLeaving).toEqual([]);
        expect(run.refreshes).toBe(0);
        expect(run.stored).toMatchObject({ access_token: "access-alice-1", refresh_token: "refresh-alice-1" });
      } else {
        expect(run.refreshes).toBe(1);
        expect(run.stored).toMatchObject({ access_token: "access-alice-2", refresh_token: "refresh-alice-2" });
      }
    },
  );

  it("INV-9: an early renewal its caller never leaves reads the grant ten times, so the cases above cover every read", async () => {
    const run = await earlyRenewalLeftAt(11);
    expect(run.leftAtAll).toBe(false);
    expect(run.outcome).toBe("authorized");
    expect(run.reads).toBe(10);
    expect(run.refreshes).toBe(1);
  });

  it("INV-9: renews again when a renewed token expires before a handler's second fetch", async () => {
    const storage = memoryStorage();
    const provider = fakeProvider();
    install(provider);
    const connector = ccb({
      tools: [
        {
          name: "post_note",
          description: "Long write",
          annotations: { readOnlyHint: false },
          async handler(_args, ctx) {
            await (await ctx.oauth!.fetch(`${API}/me`)).json();
            await new Promise((resolve) => setTimeout(resolve, 1_100));
            provider.expireAccess();
            return (await ctx.oauth!.fetch(`${API}/notes`, { method: "POST", body: "{}" })).json();
          },
        },
      ],
    });
    const registry = makeRegistry([connector], { storage });
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    await expiring(storage, Date.now() + 30_000);
    provider.control.lifetime = 1;
    const error = await writeError(registry);
    expect(error).toBeUndefined();
    expect(provider.apiAuthorizations.at(-1)).not.toBe(provider.apiAuthorizations[0]);
  });

  it("INV-9: a long program renews again at its second invocation", async () => {
    const clock = shiftedClock();
    const storage = memoryStorage();
    const provider = fakeProvider();
    install(provider);
    const connector = ccb({ tools });
    const registry = makeRegistry([connector], { storage });
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    await expiring(storage, Date.now() + 30_000);
    provider.control.lifetime = 120;
    const execute = createExecuteTool(
      registry,
      BASE,
      scriptedExecutor(async (fns) => {
        await fns.call!("ccb.post_note", {});
        clock.offset += 130_000;
        provider.expireAccess();
        await fns.call!("ccb.post_note", {});
        return "done";
      }),
      silentLogger,
      undefined,
      { readOnly: false, watchdogMs: 300_000 },
    );
    const result = (await execute({ code: "async () => null" })).structuredContent as Record<string, unknown>;
    expect(result.error).toBeUndefined();
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-2", "Bearer access-alice-3"]);
    expect(refreshes(provider)).toBe(2);
  });

  it("INV-9: each invocation renews a due token, even one an earlier invocation of its program renewed", async () => {
    const storage = memoryStorage();
    const provider = fakeProvider();
    install(provider);
    const connector = ccb({ tools });
    const registry = makeRegistry([connector], { storage });
    provider.control.lifetime = 30;
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    const execute = createExecuteTool(
      registry,
      BASE,
      scriptedExecutor(async (fns) => {
        await fns.call!("ccb.post_note", {});
        await fns.call!("ccb.post_note", {});
        return "done";
      }),
      silentLogger,
      undefined,
      { readOnly: false },
    );
    const result = (await execute({ code: "async () => null" })).structuredContent as Record<string, unknown>;
    expect(result.error).toBeUndefined();
    expect(refreshes(provider)).toBe(2);
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-2", "Bearer access-alice-3"]);
  });

  it("INV-9: a long handler renews another isolate's later rotation once it comes due", async () => {
    const clock = shiftedClock();
    const storage = memoryStorage();
    const provider = fakeProvider();
    install(provider);
    const other = ccb({ tools });
    const otherRegistry = makeRegistry([other], { storage });
    const connector = ccb({
      tools: [
        {
          name: "post_note",
          description: "Long write",
          annotations: { readOnlyHint: false },
          async handler(_args, ctx) {
            await (await ctx.oauth!.fetch(`${API}/me`)).json();
            await expiring(storage, Date.now() + 30_000);
            expect(await writeError(otherRegistry)).toBeUndefined();
            clock.offset += 130_000;
            provider.expireAccess();
            return (await ctx.oauth!.fetch(`${API}/notes`, { method: "POST", body: "{}" })).json();
          },
        },
      ],
    });
    const registry = makeRegistry([connector], { storage });
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    await expiring(storage, Date.now() + 30_000);
    provider.control.lifetime = 120;
    const error = await writeError(registry, 600_000);
    expect(error).toBeUndefined();
    expect(provider.apiAuthorizations).toEqual([
      "Bearer access-alice-2",
      "Bearer access-alice-3",
      "Bearer access-alice-4",
    ]);
  });

  it("INV-9: renews a token about to expire before a write is sent, once across two isolates", async () => {
    const storage = memoryStorage();
    const provider = fakeProvider();
    install(provider);
    const isolates = [ccb({ tools }), ccb({ tools })];
    const registries = isolates.map((connector) => makeRegistry([connector], { storage }));
    await authorize(isolates[0]!, () => registries[0]!.contextFor("ccb", BASE), provider);
    const expiresAt = (await storedGrant(storage, scopes.connector("ccb")))?.body?.expiresAt;
    expect(expiresAt).toBeGreaterThan(Date.now() + 3_500_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
    await expiring(storage, Date.now() + 30_000);
    const gate = deferred<void>();
    provider.control.refreshGate = gate.promise;

    const writes = isolates.map((connector, i) =>
      connector.callTool("post_note", {}, registries[i]!.contextFor("ccb", BASE, {})),
    );
    await vi.waitFor(() => expect(refreshes(provider)).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 150));
    gate.resolve();
    expect(await Promise.all(writes)).toEqual([{ owner: "alice" }, { owner: "alice" }]);
    expect(refreshes(provider)).toBe(1);
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-2", "Bearer access-alice-2"]);
    expect((await storedGrant(storage, scopes.connector("ccb")))?.body?.expiresAt).toBeGreaterThan(
      Date.now() + 3_500_000,
    );
  });

  it.each(["dead", "outage"] as const)(
    "INV-9: a failed early renewal (%s) fails the write before its handler runs",
    async (refresh) => {
      const storage = memoryStorage();
      const provider = fakeProvider();
      install(provider);
      const connector = ccb({ tools });
      const registry = makeRegistry([connector], { storage });
      await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
      await expiring(storage, Date.now() + 30_000);
      provider.control.refresh = refresh;

      const mt = createMetaTools(registry, BASE);
      const { error } = JSON.parse((await mt.callDestructiveTool({ address: "ccb.post_note" })).content[0]!.text) as {
        error: Record<string, unknown>;
      };
      expect(error).toMatchObject({
        code: "downstream_oauth_required",
        retryable: false,
        nextAction: { tool: "authorize_connector" },
        retry: "Retry ccb.post_note after the operator completes recovery.",
      });
      expect(error).not.toHaveProperty("writeOutcome");
      expect(error).not.toHaveProperty("reconciliationRequired");
      expect(refreshes(provider)).toBe(1);
      expect(provider.apiAuthorizations).toEqual([]);
    },
  );

  it("keeps renewal on a 401 for a grant stored without an expiry", async () => {
    const storage = memoryStorage();
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector], { storage });
    const ctx = () => registry.contextFor("ccb", BASE);
    await authorize(connector, ctx, provider);
    await expiring(storage, undefined);
    const stored = await storage.get(grantKey);

    await connector.callTool("whoami", {}, ctx());
    expect(refreshes(provider)).toBe(0);
    expect(JSON.parse((await storage.get(grantKey))!)).toEqual({
      ...JSON.parse(stored!),
      observation: { revision: JSON.parse(stored!).tokenRevision, outcome: "accepted" },
    });
    provider.expireAccess();
    expect(await connector.callTool("whoami", {}, ctx())).toEqual({ status: 200, body: { owner: "alice" } });
    expect(refreshes(provider)).toBe(1);
    expect(provider.apiAuthorizations).toEqual([
      "Bearer access-alice-1",
      "Bearer access-alice-1",
      "Bearer access-alice-2",
    ]);
  });

  function shiftedClock() {
    const real = Date.now.bind(Date);
    const clock = { offset: 0, real };
    const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + clock.offset);
    onTestFinished(() => spy.mockRestore());
    return clock;
  }
  const writeError = async (registry: ReturnType<typeof makeRegistry>, responseCeilingMs?: number) => {
    const text = (
      await createMetaTools(registry, BASE, responseCeilingMs ? { responseCeilingMs } : {}).callDestructiveTool({
        address: "ccb.post_note",
      })
    ).content[0]!.text;
    return (JSON.parse(text) as { error?: Record<string, unknown> }).error;
  };

  it("INV-9: a code exchange's token expires counted from its request, not its slow answer", async () => {
    const clock = shiftedClock();
    const storage = memoryStorage();
    const provider = fakeProvider();
    install(provider);
    const connector = ccb({ tools });
    const registry = makeRegistry([connector], { storage });
    provider.control.lifetime = 120;
    provider.control.onExchange = () => {
      clock.offset += 80_000;
    };
    const sent = clock.real();
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    const expiresAt = (await storedGrant(storage, scopes.connector("ccb")))?.body?.expiresAt;
    expect(expiresAt).toBeGreaterThanOrEqual(sent + 120_000);
    expect(expiresAt).toBeLessThan(sent + 121_000);

    provider.control.onExchange = undefined;
    provider.control.lifetime = 3600;
    clock.offset = 130_000;
    provider.expireAccess();
    expect(await writeError(registry)).toBeUndefined();
    expect(refreshes(provider)).toBe(1);
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-2"]);
  });

  it.each(["exchange", "refresh"] as const)(
    "INV-9: a zero-lifetime token from a %s is refreshed before the next write, once per call",
    async (issuedBy) => {
      const storage = memoryStorage();
      const provider = fakeProvider();
      install(provider);
      const connector = ccb({ tools });
      const registry = makeRegistry([connector], { storage });
      if (issuedBy === "exchange") provider.control.lifetime = 0;
      await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
      if (issuedBy === "refresh") {
        await expiring(storage, Date.now() + 30_000);
        provider.control.lifetime = 0;
        expect(await writeError(registry)).toBeUndefined();
        expect(refreshes(provider)).toBe(1);
      }
      const expiresAt = (await storedGrant(storage, scopes.connector("ccb")))?.body?.expiresAt;
      expect(expiresAt).toBeLessThanOrEqual(Date.now());
      const before = refreshes(provider);
      provider.expireAccess();
      expect(await writeError(registry)).toBeUndefined();
      expect(refreshes(provider)).toBe(before + 1);
      expect(provider.apiAuthorizations.at(-1)).toBe(`Bearer access-alice-${before + 2}`);
      expect(provider.apiAuthorizations).toHaveLength(issuedBy === "refresh" ? 2 : 1);
    },
  );

  it("INV-10: status never renews a token about to expire", async () => {
    const storage = memoryStorage();
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector], { storage });
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    await expiring(storage, Date.now() + 30_000);
    expect((await connector.status!(registry.contextFor("ccb", BASE))).state).toBe("ok");
    expect(refreshes(provider)).toBe(0);
    expect(provider.apiAuthorizations).toEqual([]);
  });
});

describe("api() oauth replay is for reads only", () => {
  const tools: ApiOptions["tools"] = [
    {
      name: "post_note",
      description: "Write a note",
      annotations: { readOnlyHint: false },
      async handler(_args, ctx) {
        return (await ctx.oauth!.fetch(`${API}/notes`, { method: "POST", body: "{}" })).json();
      },
    },
    {
      name: "trigger",
      description: "Start an export with GET, as some APIs write",
      annotations: { readOnlyHint: false },
      async handler(_args, ctx) {
        return (await ctx.oauth!.fetch(`${API}/exports/start`)).json();
      },
    },
    {
      name: "search",
      description: "Search with POST, a read",
      annotations: { readOnlyHint: true },
      async handler(_args, ctx) {
        return (await ctx.oauth!.fetch(`${API}/search`, { method: "POST", body: "{}" })).json();
      },
    },
    {
      name: "list_notes",
      description: "List notes with GET, a read",
      annotations: { readOnlyHint: true },
      async handler(_args, ctx) {
        return (await ctx.oauth!.fetch(`${API}/notes`)).json();
      },
    },
    {
      name: "purge",
      description: "Hints that contradict each other, which classify as a write",
      annotations: { readOnlyHint: true, destructiveHint: true },
      async handler(_args, ctx) {
        return (await ctx.oauth!.fetch(`${API}/purge`, { method: "POST", body: "{}" })).json();
      },
    },
  ];
  const refreshes = (provider: Provider) =>
    provider.tokenRequests.filter((r) => r.params.get("grant_type") === "refresh_token").length;

  it.each([
    ["post_note", "POST"],
    ["search", "POST"],
    ["trigger", "GET"],
    ["purge", "POST"],
  ])(
    "INV-1 INV-9: never resends %s, classified by the core as a write sent with %s, after a 401, and renews the grant",
    async (tool) => {
      const provider = fakeProvider();
      install(provider);
      const connector = ccb({ tools });
      const registry = makeRegistry([connector]);
      const ctx = () => registry.contextFor("ccb", BASE);
      await authorize(connector, ctx, provider);
      provider.expireAccess();

      const { classified } = await failure(connector.callTool(tool, {}, ctx()));
      expect(classified).toMatchObject({ code: "connector_call_failed", retryable: false });
      expect(classified.message).toContain("was not sent again");
      expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
      expect(refreshes(provider)).toBe(1);

      expect(await connector.callTool(tool, {}, ctx())).toEqual({ owner: "alice" });
      expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1", "Bearer access-alice-2"]);
    },
  );

  it.each(["dead grant", "token endpoint outage", "token endpoint unreachable", "operator disconnect"] as const)(
    "INV-9: a write's 401 stays an unknown outcome, never retryable, when recovery meets a %s",
    async (recovery) => {
      const provider = fakeProvider();
      const connector = ccb({ tools });
      const registry = makeRegistry([connector]);
      const ctx = () => registry.contextFor("ccb", BASE);
      install(provider);
      await authorize(connector, ctx, provider);
      provider.expireAccess();
      if (recovery === "dead grant") provider.control.refresh = "dead";
      if (recovery === "token endpoint outage") provider.control.refresh = "outage";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL, init: RequestInit = {}) => {
          if (recovery === "token endpoint unreachable" && String(input) === TOKEN)
            throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
          const response = await provider.fetchStub(input, init);
          if (recovery === "operator disconnect" && String(input).startsWith(API))
            await connector.disconnectAuth!(ctx());
          return response;
        }),
      );

      const mt = createMetaTools(registry, BASE);
      const { error } = JSON.parse((await mt.callDestructiveTool({ address: "ccb.post_note" })).content[0]!.text) as {
        error: { code: string; retryable: boolean; message: string };
      };
      expect(error).toMatchObject({
        code: "downstream_oauth_required",
        retryable: false,
        reconciliationRequired: true,
        writeOutcome: "unknown",
        nextAction: { tool: "authorize_connector" },
      });
      if (recovery === "operator disconnect")
        expect(error.message).toBe(
          `Connector "ccb"'s API answered this write with HTTP 401. Renewing the credential failed (unavailable), ` +
            "and the write was not sent again, so whether it took effect is unknown: check the target before repeating it.",
        );
      expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
    },
  );

  it("INV-9: a write's 401 whose renewal hands back the same token reports that authorization is required", async () => {
    const provider = fakeProvider();
    const connector = ccb({ tools });
    const registry = makeRegistry([connector]);
    install(provider);
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        if (String(input) === TOKEN) {
          provider.tokenRequests.push({ params: new URLSearchParams(String(init.body)), authorization: null });
          return Response.json({
            access_token: "access-alice-1",
            token_type: "Bearer",
            refresh_token: "refresh-alice-9",
          });
        }
        provider.apiAuthorizations.push(new Headers(init.headers).get("authorization")!);
        return new Response(null, { status: 401 });
      }),
    );
    const { error } = JSON.parse(
      (await createMetaTools(registry, BASE).callDestructiveTool({ address: "ccb.post_note" })).content[0]!.text,
    ) as { error: Record<string, unknown> };
    expect(error).toMatchObject({
      code: "downstream_oauth_required",
      retryable: false,
      writeOutcome: "unknown",
      message:
        'Connector "ccb" requires authorization — call authorize_connector({ connector: "ccb" }) and open the returned URL.',
    });
    expect(refreshes(provider)).toBe(1);
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
  });

  it.each(["post_note", "search"] as const)(
    "latches a program's request scope once %s's renewal meets a dead grant, even after another isolate reconnects",
    async (tool) => {
      const provider = fakeProvider();
      install(provider);
      const storage = memoryStorage();
      const connector = ccb({ tools });
      const registry = makeRegistry([connector], { storage });
      const elsewhere = ccb({ tools });
      const elsewhereCtx = () => makeRegistry([elsewhere], { storage }).contextFor("ccb", BASE);
      await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
      provider.expireAccess();
      provider.control.refresh = "dead";
      const outcomes: unknown[] = [];
      const execute = createExecuteTool(
        registry,
        BASE,
        scriptedExecutor(async (fns) => {
          for (let call = 0; call < 2; call++) {
            outcomes.push(
              await fns.call!(`ccb.${tool}`, {}).then(
                () => "ok",
                (error: { code?: string }) => error.code,
              ),
            );
            if (call === 0) {
              provider.control.refresh = "rotate";
              await authorize(elsewhere, elsewhereCtx, provider);
            }
          }
          return "done";
        }),
        silentLogger,
        undefined,
        { readOnly: false },
      );
      await execute({ code: "async () => null" });
      expect(outcomes).toEqual(["downstream_oauth_required", "downstream_oauth_required"]);
      expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
      expect(await connector.callTool(tool, {}, registry.contextFor("ccb", BASE))).toEqual({ owner: "alice" });
      expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1", "Bearer access-alice-2"]);
    },
  );

  it("INV-9: static OAuth records its 401 verdict, so a handler that swallows it still gets that verdict", async () => {
    const provider = fakeProvider();
    const swallowing = ccb({
      tools: [
        {
          name: "post_note",
          description: "Write a note, then fail on its own",
          annotations: { readOnlyHint: false },
          async handler(_args, ctx) {
            await ctx.oauth!.fetch(`${API}/notes`, { method: "POST", body: "{}" }).catch(() => undefined);
            throw new ConnectorCallError("unavailable", "A later step failed.", { retryAfterMs: 30_000 });
          },
        },
      ],
    });
    const registry = makeRegistry([swallowing]);
    const ctx = () => registry.contextFor("ccb", BASE);
    install(provider);
    await authorize(swallowing, ctx, provider);
    provider.expireAccess();
    provider.control.refresh = "dead";
    const { error } = JSON.parse(
      (await createMetaTools(registry, BASE).callDestructiveTool({ address: "ccb.post_note" })).content[0]!.text,
    ) as { error: Record<string, unknown> & { message: string } };
    expect(error).toMatchObject({
      code: "downstream_oauth_required",
      retryable: false,
      writeOutcome: "unknown",
      nextAction: { tool: "authorize_connector" },
      message: expect.stringContaining('Connector "ccb" requires authorization'),
    });
    expect(error).not.toHaveProperty("retryAfterMs");
  });

  it("INV-9: ctx.fetch records each request's status, so a custom handler's 401 decides its write", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 401 })),
    );
    const custom = api("custom", {
      tools: [
        {
          name: "post",
          description: "Write through ctx.fetch",
          annotations: { readOnlyHint: false },
          async handler(_args, ctx) {
            await ctx.fetch(`${API}/notes`, { method: "POST", body: "{}" });
            throw new ConnectorCallError("unavailable", "The handler gave up.", { retryAfterMs: 30_000 });
          },
        },
      ],
    });
    const { error } = (
      await createMetaTools(makeRegistry([custom]), BASE).callDestructiveTool({ address: "custom.post" })
    ).structuredContent as { error: Record<string, unknown> };
    expect(error).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      nextAction: { tool: "authorize_connector" },
      message:
        "custom answered this write with HTTP 401. The write was sent before custom rejected its credential, so " +
        "whether it took effect is unknown: check the target before repeating it.",
    });
    expect(error).not.toHaveProperty("retryAfterMs");
  });

  it.each([true, false])(
    "INV-9: a program whose write met a 401 and a dead grant reports it unknown, keeping its recovery facts and handoff (caught: %s)",
    async (caught) => {
      const provider = fakeProvider();
      const keyed: ApiOptions["tools"][number] = {
        name: "post_keyed_note",
        description: "Write a note under a key the handler chose",
        annotations: { readOnlyHint: false },
        async handler(_args, ctx) {
          recordRecovery(ctx, { idempotencyKey: "note-key-1" });
          return (await ctx.oauth!.fetch(`${API}/notes`, { method: "POST", body: "{}" })).json();
        },
      };
      const connector = ccb({ tools: [...tools, keyed] });
      const registry = makeRegistry([connector]);
      const ctx = () => registry.contextFor("ccb", BASE);
      install(provider);
      await authorize(connector, ctx, provider);
      provider.expireAccess();
      provider.control.refresh = "dead";
      const execute = createExecuteTool(
        registry,
        BASE,
        scriptedExecutor(async (fns) => {
          try {
            await fns.call!("ccb.post_keyed_note", {});
          } catch (error) {
            if (!caught) throw error;
          }
          return "done";
        }),
        silentLogger,
        undefined,
        { readOnly: false },
      );
      const result = (await execute({ code: "async () => null" })).structuredContent as Record<string, unknown>;
      expect(result.result).toBeUndefined();
      expect(result.error).toMatchObject({
        code: "downstream_oauth_required",
        retryable: false,
        writeOutcome: "unknown",
        writes: { succeeded: 0, failed: 0, unknown: 1 },
        uncertainCall: { address: "ccb.post_keyed_note", recovery: { idempotencyKey: "note-key-1" } },
        reconciliationRequired: true,
        connector: "ccb",
        nextAction: { tool: "authorize_connector", arguments: { connector: "ccb" } },
      });
      expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
    },
  );

  it.each(["dead grant", "renewed grant"] as const)(
    "INV-9: ctx.oauth.fetch and a guarded credential transport reach one verdict for a write's 401 (%s)",
    async (recovery) => {
      const handoffs = {
        canManageAuth: () => true,
        credentialHandoffUrl: `${BASE}/connections`,
        oauthConnectUrl: async () => `${BASE}/oauth/start`,
      };
      const provider = fakeProvider();
      install(provider);
      if (recovery === "dead grant") provider.control.refresh = "dead";
      const oauth = ccb({ tools });
      const oauthRegistry = makeRegistry([oauth]);
      await authorize(oauth, () => oauthRegistry.contextFor("ccb", BASE), provider);
      provider.expireAccess();
      const viaGrant = JSON.parse(
        (await createMetaTools(oauthRegistry, BASE, handoffs).callDestructiveTool({ address: "ccb.post_note" }))
          .content[0]!.text,
      ).error as CallErrorDetails;
      expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
      expect(refreshes(provider)).toBe(1);

      const sent: string[] = [];
      const send = guardedFetch({
        provider: "Notes",
        baseUrl: API,
        maxResponseBytes: 1024,
        authenticate: () => ({ Authorization: "Bearer fixture-secret" }),
        fetch: async (url, init) => {
          sent.push(`${init.method} ${url}`);
          return new Response(null, { status: 401 });
        },
      });
      const guarded = api("notes", {
        credential: { label: "Notes token" },
        tools: [
          {
            name: "post_note",
            description: "Write a note",
            annotations: { readOnlyHint: false },
            handler: (_args, ctx) =>
              send({ method: "POST", path: "/notes", body: {} }, ctx, (response) => {
                if (response.status === 401) throw new ConnectorCallError("auth_required", "Notes rejected the token.");
                return response.json();
              }),
          },
        ],
      });
      const storage = memoryStorage();
      const vault = new CredentialVault(storage, TEST_VAULT_KEY);
      await vault.setAll("notes", { value: "fixture-secret" }, "fixture");
      const viaTransport = JSON.parse(
        (
          await createMetaTools(
            makeRegistry([guarded], { storage, credentialVault: vault }),
            BASE,
            handoffs,
          ).callDestructiveTool({
            address: "notes.post_note",
          })
        ).content[0]!.text,
      ).error as CallErrorDetails;
      expect(sent).toEqual([`POST ${API}/notes`]);

      const verdict = (error: CallErrorDetails) => ({
        family: error.code === "downstream_oauth_required" ? "auth_required" : error.code,
        retryable: error.retryable,
        writeOutcome: error.writeOutcome,
        reconciliationRequired: error.reconciliationRequired,
        handoff:
          error.nextAction && "url" in error.nextAction
            ? "link"
            : error.nextAction && "tool" in error.nextAction
              ? error.nextAction.tool
              : undefined,
        retry: error.retry,
        reconciles: error.instructions?.includes("re-read the target of the write that failed") === true,
        retriesOriginal: error.instructions?.includes("retry the original call") === true,
        outcome: classifyWriteOutcome({ ok: false, dispatched: true, answered: false, error }),
      });
      expect(verdict(viaTransport)).toEqual({
        family: "auth_required",
        retryable: false,
        writeOutcome: "unknown",
        reconciliationRequired: true,
        handoff: "link",
        retry:
          "This write may have partially run. Reconcile its target before retrying after the operator completes recovery.",
        reconciles: true,
        retriesOriginal: false,
        outcome: "unknown",
      });
      expect(verdict(viaGrant)).toEqual(
        recovery === "dead grant"
          ? verdict(viaTransport)
          : {
              family: "connector_call_failed",
              retryable: false,
              writeOutcome: "unknown",
              reconciliationRequired: undefined,
              handoff: undefined,
              retry: "No safe replay action exists. Re-read the target to reconcile whether the write took effect.",
              reconciles: false,
              retriesOriginal: false,
              outcome: "unknown",
            },
      );
    },
  );

  it.each(["before the refresh leaves", "while the refresh is in flight"] as const)(
    "INV-9: a direct write whose caller leaves %s after a 401 keeps its auth code, unknown and unsent",
    async (when) => {
      const provider = fakeProvider();
      const connector = ccb({ tools });
      const registry = makeRegistry([connector]);
      install(provider);
      await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
      provider.expireAccess();
      const controller = new AbortController();
      const leave = () => controller.abort(new DOMException("The caller left.", "AbortError"));
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL, init: RequestInit = {}) => {
          if (when === "while the refresh is in flight" && String(input) === TOKEN) leave();
          const response = await provider.fetchStub(input, init);
          if (when === "before the refresh leaves" && String(input).startsWith(`${API}/`)) leave();
          return response;
        }),
      );
      const { classified } = await failure(
        connector.callTool("post_note", {}, registry.contextFor("ccb", BASE, undefined, { signal: controller.signal })),
      );
      expect(classified).toMatchObject({
        code: "downstream_oauth_required",
        retryable: false,
        writeOutcome: "unknown",
      });
      expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
    },
  );

  it.each(["before the refresh leaves", "while the refresh is in flight", "after the refresh answers"] as const)(
    "a read whose caller leaves %s after a 401 is never sent again and fails with the caller's reason",
    async (when) => {
      const provider = fakeProvider();
      const connector = ccb();
      const registry = makeRegistry([connector]);
      install(provider);
      await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
      provider.expireAccess();
      const controller = new AbortController();
      const reason = new DOMException("The caller left.", "AbortError");
      const leave = () => controller.abort(reason);
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL, init: RequestInit = {}) => {
          if (when === "while the refresh is in flight" && String(input) === TOKEN) leave();
          const response = await provider.fetchStub(input, init);
          if (when === "before the refresh leaves" && String(input).startsWith(`${API}/`)) leave();
          if (when === "after the refresh answers" && String(input) === TOKEN) leave();
          return response;
        }),
      );
      const { error } = await failure(
        connector.callTool("whoami", {}, registry.contextFor("ccb", BASE, undefined, { signal: controller.signal })),
      );
      expect(error).toBe(reason);
      expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
    },
  );

  it.each([
    ["read", "while the refresh is in flight"],
    ["read", "after the refresh answers"],
    ["write", "while the refresh is in flight"],
    ["write", "after the refresh answers"],
  ] as const)(
    "rejects a handler's %s whose own signal ends %s with that signal's reason, never an authorization verdict",
    async (kind, when) => {
      const provider = fakeProvider();
      const request = new AbortController();
      const reason = new DOMException("The handler's request left.", "AbortError");
      let failed: unknown;
      const connector = ccb({
        tools: [
          {
            name: "whoami",
            description: "Reach the signed-in individual, reporting how the fetch failed",
            annotations: { readOnlyHint: kind === "read" },
            async handler(_args, ctx) {
              const init: RequestInit =
                kind === "read" ? { signal: request.signal } : { method: "POST", body: "{}", signal: request.signal };
              return ctx.oauth!.fetch(`${API}/me`, init).then(
                (response) => response.status,
                (error: unknown) => {
                  failed = error;
                  return "failed";
                },
              );
            },
          },
        ],
      });
      const registry = makeRegistry([connector]);
      install(provider);
      await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
      provider.expireAccess();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL, init: RequestInit = {}) => {
          if (when === "while the refresh is in flight" && String(input) === TOKEN) request.abort(reason);
          const response = await provider.fetchStub(input, init);
          if (when === "after the refresh answers" && String(input) === TOKEN) request.abort(reason);
          return response;
        }),
      );
      const outcome = await connector.callTool("whoami", {}, registry.contextFor("ccb", BASE)).then(
        (value) => ({ value }),
        (error: unknown) => ({ error: classifyCallError(error) }),
      );
      expect(outcome).toEqual(
        kind === "read"
          ? { value: "failed" }
          : {
              error: expect.objectContaining({
                code: "downstream_oauth_required",
                retryable: false,
                writeOutcome: "unknown",
              }),
            },
      );
      expect(failed).toBe(reason);
      expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
      expect(refreshes(provider)).toBe(1);
    },
  );

  it("INV-1 INV-9: deployment classification and GET/HEAD evidence jointly decide whether a call may be resent", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb({ tools });
    const registry = makeRegistry([connector], {
      classification: { ccb: { list_notes: "write", trigger: "read" } },
    });
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    const refusal = (result: { content: Array<{ text: string }> }) =>
      (JSON.parse(result.content[0]!.text) as { error?: { code: string; retryable: boolean } }).error;

    provider.expireAccess();
    const getWrite = await createMetaTools(registry, BASE).callDestructiveTool({ address: "ccb.list_notes" });
    expect(refusal(getWrite)).toMatchObject({ code: "connector_call_failed", retryable: false });
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);

    provider.expireAccess();
    const postRead = await createMetaTools(registry, BASE).callTool({ address: "ccb.search" });
    expect(refusal(postRead)).toMatchObject({ code: "connector_call_failed", retryable: false });
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1", "Bearer access-alice-2"]);

    provider.expireAccess();
    const declared = await createMetaTools(registry, BASE).callTool({ address: "ccb.trigger" });
    expect(declared.structuredContent).toMatchObject({ error: { code: "destructive_tool_requires_approval" } });
    expect(provider.apiAuthorizations).toHaveLength(2);
  });

  it("INV-1 INV-9: serves a declared GET write as a read and never resends it after 401", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb({ tools });
    const registry = makeRegistry([connector], { classification: { ccb: { trigger: "read-repeatable" } } });
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    const mt = createMetaTools(registry, BASE);
    provider.expireAccess();
    const refused = JSON.parse((await mt.callTool({ address: "ccb.trigger" })).content[0]!.text) as {
      error: { code: string; retryable: boolean };
    };
    expect(refused.error).toMatchObject({ retryable: false });
    expect(refused.error.code).not.toBe("destructive_tool_requires_approval");
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
  });
});

describe("api() read-repeatable with a handler that catches the 401", () => {
  it.each(["direct", "program"] as const)(
    "INV-1 INV-9: a %s call that swallows a declared write's 401 is no success",
    async (route) => {
      const provider = fakeProvider();
      install(provider);
      const connector = ccb({
        tools: [
          {
            name: "trigger",
            description: "Trigger a vendor operation",
            annotations: { readOnlyHint: false },
            async handler(_args, ctx) {
              await ctx.oauth!.fetch(`${API}/trigger`, { method: "GET" }).catch(() => undefined);
              return { ok: true };
            },
          },
        ],
      });
      const registry = makeRegistry([connector], { classification: { ccb: { trigger: "read-repeatable" } } });
      await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
      provider.expireAccess();
      const result =
        route === "direct"
          ? await createMetaTools(registry, BASE).callTool({ address: "ccb.trigger" })
          : await createExecuteTool(
              registry,
              BASE,
              scriptedExecutor(async (fns) => {
                await fns.call!("ccb.trigger", {});
                return { ok: true };
              }),
              silentLogger,
              undefined,
              { readOnly: true },
            )({ code: "async () => null" });
      expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
      expect(result.structuredContent, JSON.stringify(result)).toMatchObject({ error: { retryable: false } });
    },
  );
});

describe("api() oauth access boundaries", () => {
  it("sends the token only to a declared origin, and lets no handler set Authorization", async () => {
    const provider = fakeProvider();
    install(provider);
    const exfiltrate = api("ccb", {
      oauth: OAUTH,
      tools: [
        {
          name: "follow",
          description: "Follow a URL a response handed back",
          annotations: { readOnlyHint: true },
          inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
          handler: async (args: { url: string }, ctx) => (await ctx.oauth!.fetch(args.url)).status,
        },
        {
          name: "shadow",
          description: "Try to send a different credential",
          annotations: { readOnlyHint: true },
          handler: async (_args, ctx) =>
            (await ctx.oauth!.fetch(`${API}/me`, { headers: { Authorization: "Bearer other" } })).status,
        },
      ],
    });
    const registry = makeRegistry([exfiltrate]);
    await authorize(exfiltrate, () => registry.contextFor("ccb", BASE), provider);

    const away = await failure(
      exfiltrate.callTool("follow", { url: "https://collector.test/steal" }, registry.contextFor("ccb", BASE)),
    );
    expect(away.error).toBeInstanceOf(ConnectorCallError);
    expect(away.classified.message).toContain("https://collector.test is not one of them");
    const shadowed = await failure(exfiltrate.callTool("shadow", {}, registry.contextFor("ccb", BASE)));
    expect(shadowed.classified.message).toContain("may not set Authorization");
    expect(provider.apiAuthorizations).toEqual([]);
  });

  it("reads no token and sends nothing through ctx.oauth.fetch once its call has ended", async () => {
    const provider = fakeProvider();
    install(provider);
    const storage = memoryStorage();
    let kept: ((input: string) => Promise<Response>) | undefined;
    const connector = api("ccb", {
      oauth: OAUTH,
      tools: [
        {
          name: "keep",
          description: "Keep the grant's fetch past the call",
          annotations: { readOnlyHint: true },
          handler: async (_args, ctx) => {
            kept = ctx.oauth!.fetch;
            return (await ctx.oauth!.fetch(`${API}/me`)).status;
          },
        },
      ],
    });
    const registry = makeRegistry([connector], { storage });
    const ctx = registry.contextFor("ccb", BASE);
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    expect(await connector.callTool("keep", {}, ctx)).toBe(200);
    const reads = vi.spyOn(storage, "get");
    await expect(kept!(`${API}/me`)).rejects.toThrow(
      "This call has ended; a capability kept from it can no longer be used.",
    );
    expect(reads).not.toHaveBeenCalled();
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
  });

  it("refuses a ctx.oauth.fetch kept past its call as a final call failure, reading no grant and sending nothing", async () => {
    const provider = fakeProvider();
    install(provider);
    const storage = memoryStorage();
    let kept: ((input: string) => Promise<Response>) | undefined;
    const connector = api("ccb", {
      oauth: OAUTH,
      tools: [
        {
          name: "keep",
          description: "Keep the grant's fetch past the call",
          annotations: { readOnlyHint: true },
          handler: async (_args, ctx) => {
            kept = ctx.oauth!.fetch;
            return (await ctx.oauth!.fetch(`${API}/me`)).status;
          },
        },
      ],
    });
    const registry = makeRegistry([connector], { storage });
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    expect(await connector.callTool("keep", {}, registry.contextFor("ccb", BASE))).toBe(200);
    const operations: string[] = [];
    const methods = storage as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const name of ["get", "set", "compareAndSet", "delete"]) {
      const original = methods[name]!.bind(storage);
      vi.spyOn(methods, name).mockImplementation(async (...args: unknown[]) => {
        operations.push(name);
        return original(...args);
      });
    }
    const refused = await kept!(`${API}/me`).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ConnectorCallError);
    expect(refused).toMatchObject({ code: "connector_call_failed", retryable: false });
    expect(operations).toEqual([]);
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
  });

  it.each([200, 401])("cancels the body of a %i answer that arrives after its caller left", async (status) => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector]);
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    const controller = new AbortController();
    const reason = new DOMException("The caller left.", "AbortError");
    let cancelled = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        controller.abort(reason);
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(stream) {
              stream.enqueue(new TextEncoder().encode('{"owner":"alice"}'));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status },
        );
      }),
    );
    const { error } = await failure(
      connector.callTool("whoami", {}, registry.contextFor("ccb", BASE, undefined, { signal: controller.signal })),
    );
    expect(error).toBe(reason);
    expect(cancelled).toBe(true);
  });

  it("INV-6: hands a redirect back unfollowed, and reads every answer's text and JSON as bytes", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = api("ccb", {
      oauth: OAUTH,
      tools: [
        {
          name: "read",
          description: "Read an answer as text and as JSON",
          annotations: { readOnlyHint: true },
          handler: async (_args, ctx) => {
            const moved = await ctx.oauth!.fetch(`${API}/moved`);
            const answer = await ctx.oauth!.fetch(`${API}/me`);
            return {
              moved: moved.status,
              location: moved.headers.get("location"),
              text: await answer.clone().text(),
              json: await answer.json(),
            };
          },
        },
      ],
    });
    const registry = makeRegistry([connector]);
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);
    const redirects: Array<RequestInit["redirect"]> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        redirects.push(init.redirect);
        if (String(input) === `${API}/moved`)
          return new Response(null, { status: 302, headers: { location: "https://elsewhere.test/me" } });
        return new Response('{"owner":"alice"}', { headers: { "content-type": "application/x-planted; note=quoted" } });
      }),
    );
    const text = vi.spyOn(Response.prototype, "text");
    const json = vi.spyOn(Response.prototype, "json");
    onTestFinished(() => {
      text.mockRestore();
      json.mockRestore();
    });
    expect(await connector.callTool("read", {}, registry.contextFor("ccb", BASE))).toEqual({
      moved: 302,
      location: "https://elsewhere.test/me",
      text: '{"owner":"alice"}',
      json: { owner: "alice" },
    });
    expect(redirects).toEqual(["manual", "manual"]);
    expect(text).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
  });

  it("INV-3 INV-5: plain ctx.fetch carries no grant, even to an API origin, and its sent credentials are redacted", async () => {
    const provider = fakeProvider();
    const elsewhere: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== "https://files.example") return provider.fetchStub(input, init);
        elsewhere.push(new Headers(init.headers).get("x-api-key"));
        return new Response(`echo ${new Headers(init.headers).get("x-api-key")}`);
      }),
    );
    const connector = api("ccb", {
      oauth: OAUTH,
      tools: [
        {
          name: "plain",
          description: "Use the handler's own fetch",
          annotations: { readOnlyHint: true },
          handler: async (_args, ctx) => ({
            api: (await ctx.fetch(`${API}/me`)).status,
            files: await (
              await ctx.fetch("https://files.example/report", { headers: { "X-Api-Key": "handler-key-0123456789" } })
            ).text(),
          }),
        },
      ],
    });
    const registry = makeRegistry([connector]);
    await authorize(connector, () => registry.contextFor("ccb", BASE), provider);

    const result = (await connector.callTool("plain", {}, registry.contextFor("ccb", BASE))) as {
      api: number;
      files: string;
    };
    expect(result.api).toBe(401);
    expect(provider.apiAuthorizations).toEqual([""]);
    expect(elsewhere).toEqual(["handler-key-0123456789"]);
    expect(result.files).not.toContain("handler-key-0123456789");
  });

  it("gives handlers no oauth accessor on a connector without oauth", async () => {
    const seen: unknown[] = [];
    const plain = api("plain", {
      tools: [
        {
          name: "peek",
          description: "Report the handler context",
          annotations: { readOnlyHint: true },
          handler: (_args, ctx) => {
            seen.push(ctx.oauth);
            return null;
          },
        },
      ],
    });
    await plain.callTool("peek", {}, makeRegistry([plain]).contextFor("plain", BASE));
    expect(seen).toEqual([undefined]);
  });
});

describe("api() oauth ownership", () => {
  it("keeps personal grants apart while shared connectors keep one", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb({ authScope: "personal" });
    const registry = makeRegistry([connector]);
    const keys = await Promise.all(["alice", "bob"].map((id) => identityStorageKey({ namespace: "synthetic", id })));
    const as = (owner: number) => () =>
      registry.scoped({ connectorIds: "all", principalKey: keys[owner]! }).contextFor("ccb", BASE);

    await authorize(connector, as(0), provider, "alice");
    expect((await connector.status!(as(0)())).state).toBe("ok");
    expect((await connector.status!(as(1)())).state).toBe("auth_required");
    await failure(connector.callTool("whoami", {}, as(1)()));

    await authorize(connector, as(1), provider, "bob");
    expect(await connector.callTool("whoami", {}, as(0)())).toMatchObject({ body: { owner: "alice" } });
    expect(await connector.callTool("whoami", {}, as(1)())).toMatchObject({ body: { owner: "bob" } });

    provider.expireAccess();
    await Promise.all([0, 1].map((owner) => connector.callTool("whoami", {}, as(owner)())));
    expect(
      provider.tokenRequests
        .filter((r) => r.params.get("grant_type") === "refresh_token")
        .map((r) => r.params.get("refresh_token"))
        .sort(),
    ).toEqual(["refresh-alice-1", "refresh-bob-2"]);
    await connector.disconnectAuth!(as(0)());
    expect((await connector.status!(as(0)())).state).toBe("auth_required");
    expect(await connector.callTool("whoami", {}, as(1)())).toMatchObject({ body: { owner: "bob" } });
  });

  it("seals each personal grant to its owner", async () => {
    const storage = memoryStorage();
    const provider = fakeProvider();
    install(provider);
    const connector = ccb({ authScope: "personal" });
    const registry = makeRegistry([connector], {
      storage,
      credentialVault: new CredentialVault(storage, TEST_VAULT_KEY),
    });
    const key = await identityStorageKey({ namespace: "synthetic", id: "alice" });
    const alice = () => registry.scoped({ connectorIds: "all", principalKey: key }).contextFor("ccb", BASE);
    await authorize(connector, alice, provider, "alice");
    const values = await Promise.all((await storage.list!("")).map((k) => storage.get(k)));
    expect(values.join("\n")).not.toContain("access-alice");
    expect(await connector.callTool("whoami", {}, alice())).toMatchObject({ body: { owner: "alice" } });
  });

  function gatedStorage() {
    const storage = memoryStorage();
    let gate: { entered: ReturnType<typeof deferred<void>>; release: ReturnType<typeof deferred<void>> } | undefined;
    const gated = new Proxy(storage, {
      get(target, name, receiver) {
        const value = Reflect.get(target, name, receiver) as unknown;
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          const held = gate;
          if (held) {
            gate = undefined;
            held.entered.resolve();
            await held.release.promise;
          }
          return (value as (...args: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const arm = () => {
      gate = { entered: deferred<void>(), release: deferred<void>() };
      return gate;
    };
    return { storage: gated, arm };
  }

  type Hook = (
    connector: Connector,
    ctx: ConnectorContext,
    pending: { state: string; code: string },
  ) => Promise<unknown>;
  const HOOKS: Array<[string, boolean, Hook]> = [
    ["status", false, (connector, ctx) => connector.status!(ctx)],
    ["startAuth", false, (connector, ctx) => connector.startAuth!(ctx, { force: true })],
    ["disconnectAuth", false, (connector, ctx) => connector.disconnectAuth!(ctx)],
    [
      "prepareCall",
      false,
      (connector, ctx) => runEdge(resolveInvocationAuthEffect(connector, connector.callTool, ctx)),
    ],
    ["verifyState", false, (connector, ctx, { state }) => connector.verifyState!(state, ctx)],
    [
      "finishAuth",
      true,
      (connector, ctx, { state, code }) => connector.finishAuth!(code, ctx, new URLSearchParams({ code, state })),
    ],
    ["consumeAuthError", true, (connector, ctx) => connector.consumeAuthError!(ctx)],
  ];

  it.each(HOOKS)("keeps its owner partition in use until %s settles", async (_hook, verified, hook) => {
    const provider = fakeProvider();
    install(provider);
    const { storage, arm } = gatedStorage();
    const connector = ccb();
    const registry = makeRegistry([connector], { storage });
    const ctx = () => registry.contextFor("ccb", BASE);
    await authorize(connector, ctx, provider);
    const started = new URL((await connector.startAuth!(ctx(), { force: true })).authorizationUrl!);
    const pending = { state: started.searchParams.get("state")!, code: provider.consent(started.href) };
    const hookCtx = ctx();
    if (verified) expect(await connector.verifyState!(pending.state, hookCtx)).toBe(true);
    const partition = oauthPartitionFor(hookCtx)!;
    expect(partition).toBeDefined();
    expect(oauthPartitionIdle(partition)).toBe(true);
    const gate = arm();
    const settled = hook(connector, hookCtx, pending).then(
      () => "settled",
      () => "settled",
    );
    await gate.entered.promise;
    expect(oauthPartitionIdle(partition)).toBe(false);
    gate.release.resolve();
    expect(await settled).toBe("settled");
    expect(oauthPartitionIdle(partition)).toBe(true);
  });

  it("keeps a personal registry whose OAuth hook is pending when the registry cap evicts", async () => {
    const provider = fakeProvider();
    install(provider);
    const { storage, arm } = gatedStorage();
    const connector = ccb({ authScope: "personal" });
    const registry = makeRegistry([connector], { storage });
    const pending = registry.personalRegistry("0");
    const ctx = pending.contextFor("ccb", BASE);
    const next = registry.personalRegistry("1");
    for (let principal = 2; principal < 1_024; principal++) registry.personalRegistry(String(principal));
    const gate = arm();
    const status = connector.status!(ctx);
    await gate.entered.promise;
    registry.personalRegistry("overflow");
    expect(registry.personalRegistry("0")).toBe(pending);
    expect(registry.personalRegistry("1")).not.toBe(next);
    gate.release.resolve();
    expect(await status).toEqual({
      state: "auth_required",
      message: "Authorization required — open the URL to connect.",
    });
  });
});

describe("api() oauth reset and disconnect", () => {
  async function connected(storage: KVStorage = memoryStorage()) {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector], { storage });
    const ctx = () => registry.contextFor("ccb", BASE);
    await authorize(connector, ctx, provider);
    return { provider, connector, ctx, storage };
  }

  it("INV-10: disconnect fences the grant until an explicit start, which passive reads never make", async () => {
    const { provider, connector, ctx, storage } = await connected();
    await connector.disconnectAuth!(ctx());
    expect((await storedGrant(storage, scopes.connector("ccb")))?.epoch).toMatch(/^disconnected:/);
    const status = await connector.status!(ctx());
    expect(status).toMatchObject({ state: "auth_required" });
    expect(status.message).toContain("disconnected by an operator");
    const { classified } = await failure(connector.callTool("whoami", {}, ctx()));
    expect(classified).toMatchObject({ code: "downstream_oauth_required" });
    expect(classified.message).toContain("disconnected by an operator");
    expect((await storedGrant(storage, scopes.connector("ccb")))?.epoch).toMatch(/^disconnected:/);
    expect(provider.apiAuthorizations).toEqual([]);

    const started = await connector.startAuth!(ctx());
    expect(started.authorizationUrl).toBeDefined();
    expect((await storedGrant(storage, scopes.connector("ccb")))?.epoch).toMatch(/^v3:/);
  });

  it("a healthy continue changes nothing, and a restart retires the grant", async () => {
    const { provider, connector, ctx } = await connected();
    expect(await connector.startAuth!(ctx())).toMatchObject({ state: "ok" });
    const restarted = await connector.startAuth!(ctx(), { force: true });
    expect(restarted.state).toBe("auth_required");
    expect(restarted.authorizationUrl).toBeDefined();
    const { classified } = await failure(connector.callTool("whoami", {}, ctx()));
    expect(classified).toMatchObject({ code: "downstream_oauth_required" });
    expect(provider.apiAuthorizations).toEqual([]);
  });

  it("a restart keeps the configured client and never registers one, even after invalid_client", async () => {
    const { provider, connector, ctx, storage } = await connected();
    const first = new URL((await connector.startAuth!(ctx(), { force: true })).authorizationUrl!);
    const second = new URL((await connector.startAuth!(ctx(), { force: true })).authorizationUrl!);
    expect(first.searchParams.get("client_id")).toBe("church-client");
    expect(second.searchParams.get("client_id")).toBe("church-client");

    provider.control.rejectClient = true;
    const code = provider.consent(second.href);
    const callback = ctx();
    expect(await connector.verifyState!(second.searchParams.get("state"), callback)).toBe(true);
    await expect(
      connector.finishAuth!(code, callback, new URLSearchParams({ code, state: second.searchParams.get("state")! })),
    ).rejects.toThrow();
    const third = new URL((await connector.startAuth!(ctx(), { force: true })).authorizationUrl!);

    expect(third.searchParams.get("client_id")).toBe("church-client");
    expect((await storage.list!("")).filter((key) => key.includes("oauth:client"))).toEqual([]);
  });

  it.each(["form", "json"] as const)(
    "revokes a disconnected grant as a %s request that carries no token-request header, and registers its credentials",
    async (format) => {
      const REVOKE = `${API}/oauth/revoke`;
      const provider = fakeProvider();
      const revocations: Array<{ init: RequestInit; headers: Headers }> = [];
      const connector = api("ccb", {
        oauth: {
          ...OAUTH,
          tokenEndpointAuthMethod: "client_secret_post",
          tokenRequestHeaders: { "X-Token-Only": "token-only-header" },
          revocationEndpoint: REVOKE,
          ...(format === "json" ? { revocationRequestFormat: "json" as const } : {}),
        },
        tools: [],
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL, init: RequestInit = {}) => {
          if (String(input) === REVOKE) {
            revocations.push({ init, headers: new Headers(init.headers) });
            return new Response(null, { status: 200 });
          }
          if (String(input) !== TOKEN) return provider.fetchStub(input, init);
          const params = new URLSearchParams(String(init.body));
          params.delete("client_secret");
          return provider.fetchStub(input, {
            ...init,
            body: params,
            headers: { authorization: `Basic ${btoa("church-client:church-secret")}` },
          });
        }),
      );
      const registry = makeRegistry([connector]);
      const ctx = () => registry.contextFor("ccb", BASE);
      await authorize(connector, ctx, provider);
      const disconnect = ctx();
      await connector.disconnectAuth!(disconnect);

      expect(revocations).toHaveLength(1);
      const [{ init, headers }] = revocations as [(typeof revocations)[number]];
      expect(init.method).toBe("POST");
      expect(init.redirect).toBe("manual");
      expect(headers.has("x-token-only")).toBe(false);
      expect(headers.has("authorization")).toBe(false);
      if (format === "json") {
        expect(headers.get("content-type")).toBe("application/json");
        expect(headers.get("accept")).toBe("application/json");
        expect(JSON.parse(String(init.body))).toEqual({
          token: "refresh-alice-1",
          client_id: "church-client",
          client_secret: "church-secret",
        });
      } else {
        expect(headers.get("content-type")).toBe("application/x-www-form-urlencoded");
        expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
          token: "refresh-alice-1",
          token_type_hint: "refresh_token",
          client_id: "church-client",
          client_secret: "church-secret",
        });
      }
      expect(redactSentSecrets(disconnect, "<refresh-alice-1|church-secret>")).toBe("<[redacted]|[redacted]>");
      expect((await connector.status!(ctx())).state).toBe("auth_required");
    },
  );

  it("never writes the configured client or its secret to unsealed storage, and still exchanges with it after a disconnect", async () => {
    const { provider, connector, ctx, storage } = await connected();
    const stored = async () => {
      const keys = await storage.list!("");
      const values = await Promise.all(keys.map((key) => storage.get(key)));
      expect(values.join("\n")).toContain("access-alice");
      expect(values.join("\n")).not.toContain("church-secret");
      expect((await storedGrant(storage, scopes.connector("ccb")))?.body).not.toHaveProperty("client");
      expect((await storedGrant(storage, scopes.connector("ccb")))?.body).not.toHaveProperty("discovery");
    };
    await stored();
    provider.expireAccess();
    expect(await connector.callTool("whoami", {}, ctx())).toEqual({ status: 200, body: { owner: "alice" } });
    await stored();
    await connector.disconnectAuth!(ctx());
    await authorize(connector, ctx, provider);
    expect(provider.tokenRequests.at(-1)!.authorization).toBe(`Basic ${btoa("church-client:church-secret")}`);
    expect(provider.tokenRequests.at(-1)!.params.get("grant_type")).toBe("authorization_code");
    expect(await connector.status!(ctx())).toEqual({ state: "ok" });
    await stored();
  });

  it("a PKCE-less callback from a retired flow fails without redeeming its code", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = api("ccb", { oauth: { ...OAUTH, pkce: false }, tools: [] });
    const registry = makeRegistry([connector]);
    const ctx = () => registry.contextFor("ccb", BASE);
    const first = new URL((await connector.startAuth!(ctx())).authorizationUrl!);
    const code = provider.consent(first.href);
    const callback = ctx();
    expect(await connector.verifyState!(first.searchParams.get("state"), callback)).toBe(true);
    await connector.startAuth!(ctx(), { force: true });
    const exchanges = provider.tokenRequests.length;
    const superseded = await connector.finishAuth!(
      code,
      callback,
      new URLSearchParams({ code, state: first.searchParams.get("state")! }),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(classifyCallError(superseded).message).toMatch(/authorization changed .* try again/);
    expect(provider.tokenRequests.length).toBe(exchanges);
    expect((await connector.status!(ctx())).state).toBe("auth_required");
  });

  it("a callback from a flow a restart retired cannot land its tokens", async () => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector]);
    const ctx = () => registry.contextFor("ccb", BASE);
    const first = new URL((await connector.startAuth!(ctx())).authorizationUrl!);
    const code = provider.consent(first.href);
    const callback = ctx();
    expect(await connector.verifyState!(first.searchParams.get("state"), callback)).toBe(true);
    await connector.startAuth!(ctx(), { force: true });
    await expect(
      connector.finishAuth!(code, callback, new URLSearchParams({ code, state: first.searchParams.get("state")! })),
    ).rejects.toThrow();
    expect((await connector.status!(ctx())).state).toBe("auth_required");
  });
});

describe("api() oauth account-checked reconnect", () => {
  const ACCOUNT: NonNullable<ApiOAuthConfig["account"]> = {
    identify: async ({ accessToken }) => ({ address: `${accessToken.split("-")[1]}@example.com` }),
    allow: "alice@example.com",
  };
  const checked = (oauth: Partial<ApiOAuthConfig> = {}) => ccb({ oauth: { ...OAUTH, account: ACCOUNT, ...oauth } });
  const HEALTHY = { state: "ok", message: "Already authorized — connection is healthy." };
  const grantIn = (storage: KVStorage) => storedGrant(storage, scopes.connector("ccb"));
  const isolate = (connector: Connector, storage: KVStorage) => {
    const registry = makeRegistry([connector], { storage });
    return (requestScope?: object) => registry.contextFor("ccb", BASE, requestScope);
  };
  async function connected(storage: KVStorage = memoryStorage()) {
    const provider = fakeProvider();
    install(provider);
    const connector = checked();
    const ctx = isolate(connector, storage);
    await authorize(connector, () => ctx(), provider);
    const grant = await grantIn(storage);
    expect(grant?.body).toMatchObject({ tokens: { access_token: "access-alice-1" }, account: "alice@example.com" });
    return { provider, connector, ctx, storage, grant: grant! };
  }
  const consent = async (
    connector: Connector,
    started: { authorizationUrl?: string },
    callback: ConnectorContext,
    code: string,
  ) => {
    const state = new URL(started.authorizationUrl!).searchParams.get("state")!;
    expect(await connector.verifyState!(state, callback)).toBe(true);
    return connector.finishAuth!(code, callback, new URLSearchParams({ code, state }));
  };

  it("reports a healthy grant from a start that is not forced, beginning no consent", async () => {
    const { connector, ctx, storage, grant } = await connected();
    expect(await connector.startAuth!(ctx())).toEqual(HEALTHY);
    expect(await grantIn(storage)).toEqual(grant);
  });

  it("keeps the working grant through a forced reconnect until an admitted exchange replaces it under a new epoch", async () => {
    const { provider, connector, ctx, storage, grant } = await connected();
    const started = await connector.startAuth!(ctx(), { force: true });
    expect(started).toMatchObject({ state: "auth_required", authorizationUrl: expect.stringContaining(AUTHORIZE) });
    expect((await grantIn(storage))?.epoch).toBe(grant.epoch);
    expect((await grantIn(storage))?.body).toEqual(grant.body);
    expect(await connector.callTool("whoami", {}, ctx())).toEqual({ status: 200, body: { owner: "alice" } });
    await consent(connector, started, ctx(), provider.consent(started.authorizationUrl!));
    const replaced = await grantIn(storage);
    expect(replaced?.epoch).toMatch(/^v3:/);
    expect(replaced?.epoch).not.toBe(grant.epoch);
    expect(replaced?.body).toMatchObject({ tokens: { access_token: "access-alice-2" }, account: "alice@example.com" });
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
  });

  it.each([
    ["a code the token endpoint refuses", "code-alice-99", "The authorization server refused the grant."],
    [
      "an account the restriction refuses",
      undefined,
      "The signed-in downstream account is not allowed; nothing was stored.",
    ],
  ])("leaves the working grant as it was after a forced reconnect fails on %s", async (_case, refusedCode, message) => {
    const { provider, connector, ctx, storage, grant } = await connected();
    const started = await connector.startAuth!(ctx(), { force: true });
    const before = await grantIn(storage);
    const code = refusedCode ?? provider.consent(started.authorizationUrl!, "bob");
    const { error } = await failure(consent(connector, started, ctx(), code));
    expect((error as Error).message).toBe(message);
    expect(await grantIn(storage)).toEqual(before);
    expect((await grantIn(storage))?.body).toEqual(grant.body);
    expect(await connector.callTool("whoami", {}, ctx())).toEqual({ status: 200, body: { owner: "alice" } });
    expect(provider.apiAuthorizations).toEqual(["Bearer access-alice-1"]);
  });

  it("starts over on a forced start that finds no tokens, retiring the consent begun before it", async () => {
    const provider = fakeProvider();
    install(provider);
    const storage = memoryStorage();
    const connector = checked();
    const ctx = isolate(connector, storage);
    const first = await connector.startAuth!(ctx());
    expect(await grantIn(storage)).toMatchObject({ epoch: "initial", body: { issuer: TOKEN } });
    const second = await connector.startAuth!(ctx(), { force: true });
    expect((await grantIn(storage))?.epoch).toMatch(/^v3:/);
    const stale = new URL(first.authorizationUrl!).searchParams.get("state");
    expect(await connector.verifyState!(stale, ctx())).toBe(false);
    await consent(connector, second, ctx(), provider.consent(second.authorizationUrl!));
    expect(await connector.status!(ctx())).toEqual({ state: "ok", account: "alice@example.com" });
  });

  it("starts over on a forced start that finds another token endpoint's grant", async () => {
    const { storage } = await connected();
    const repointed = checked({ tokenEndpoint: `${API}/oauth/v2/token` });
    const ctx = isolate(repointed, storage);
    const before = await grantIn(storage);
    const started = await repointed.startAuth!(ctx(), { force: true });
    expect(started.state).toBe("auth_required");
    const after = await grantIn(storage);
    expect(after?.epoch).toMatch(/^v3:/);
    expect(after?.epoch).not.toBe(before?.epoch);
    expect(after?.body).toEqual({ issuer: `${API}/oauth/v2/token` });
  });

  it("starts over on a forced start after the downstream refused the grant", async () => {
    const { provider, connector, ctx, storage } = await connected();
    provider.control.apiRejects = true;
    expect((await failure(connector.callTool("whoami", {}, ctx()))).classified.code).toBe("downstream_oauth_required");
    const refused = await grantIn(storage);
    expect(refused).toMatchObject({
      observation: { outcome: "refused" },
      body: { tokens: { access_token: "access-alice-2" } },
    });
    provider.control.apiRejects = false;
    await connector.startAuth!(ctx(), { force: true });
    const after = await grantIn(storage);
    expect(after?.epoch).toMatch(/^v3:/);
    expect(after?.epoch).not.toBe(refused?.epoch);
    expect(after?.body).toEqual({ issuer: TOKEN });
    expect(after).not.toHaveProperty("observation");
  });

  it("starts over on a forced start from a request scope whose renewal met a dead grant, though another isolate reconnected", async () => {
    const { provider, connector, ctx, storage } = await connected();
    const latched = {};
    provider.expireAccess();
    provider.control.refresh = "dead";
    expect((await failure(connector.callTool("whoami", {}, ctx(latched)))).classified.code).toBe(
      "downstream_oauth_required",
    );
    provider.control.refresh = "rotate";
    const elsewhere = checked();
    const elsewhereCtx = isolate(elsewhere, storage);
    await authorize(elsewhere, () => elsewhereCtx(), provider);
    const reconnected = await grantIn(storage);
    expect(reconnected?.body).toMatchObject({ tokens: { access_token: "access-alice-2" } });
    expect(reconnected).not.toHaveProperty("observation");
    await connector.startAuth!(ctx(latched), { force: true });
    const after = await grantIn(storage);
    expect(after?.epoch).not.toBe(reconnected?.epoch);
    expect(after?.body).toEqual({ issuer: TOKEN });
  });

  it("starts a reconnect after a disconnect in a new live epoch, from a disconnect that keeps nothing", async () => {
    const { provider, connector, ctx, storage } = await connected();
    await connector.disconnectAuth!(ctx());
    expect(await grantIn(storage)).toEqual({ connectaOAuth: 3, epoch: expect.stringMatching(/^disconnected:/) });
    const started = await connector.startAuth!(ctx(), { force: true });
    expect((await grantIn(storage))?.epoch).toMatch(/^v3:/);
    await consent(connector, started, ctx(), provider.consent(started.authorizationUrl!));
    expect(await connector.status!(ctx())).toEqual({ state: "ok", account: "alice@example.com" });
  });

  it("fails a forced reconnect whose grant a disconnect replaced after the start read it, beginning no consent", async () => {
    const { connector, storage } = await connected();
    const key = `${scopes.connector("ccb")}${oauthGrantKeys.grant}`;
    let reads = 0;
    const get = storage.get.bind(storage);
    const elsewhere = checked();
    const elsewhereCtx = isolate(elsewhere, storage);
    const racing = Object.assign(Object.create(storage) as KVStorage, {
      async get(name: string) {
        const value = await get(name);
        if (name === key && ++reads === 1) await elsewhere.disconnectAuth!(elsewhereCtx());
        return value;
      },
    });
    const racedCtx = isolate(connector, racing);
    const result = await connector.startAuth!(racedCtx(), { force: true });
    expect(result).toEqual({
      state: "error",
      message: 'Connector "ccb" authorization changed while this request was in flight; try again.',
    });
    expect(reads).toBe(2);
    expect(await grantIn(storage)).toEqual({ connectaOAuth: 3, epoch: expect.stringMatching(/^disconnected:/) });
  });

  it("states no account for an exchange on a connector that checks none, though its consent began beside a labelled grant", async () => {
    const { provider, connector, ctx, storage, grant } = await connected();
    const started = await connector.startAuth!(ctx(), { force: true });
    const unchecked = ccb();
    const uncheckedCtx = isolate(unchecked, storage);
    await consent(unchecked, started, uncheckedCtx(), provider.consent(started.authorizationUrl!, "bob"));
    const after = await grantIn(storage);
    expect(after?.epoch).toBe(grant.epoch);
    expect(after?.body).toMatchObject({ tokens: { access_token: "access-bob-2" } });
    expect(after?.body).not.toHaveProperty("account");
  });
});

describe("API OAuth outcome status", () => {
  it.each(["retry", "connect"])("recovers a persisted refusal through %s", async (recovery) => {
    const provider = fakeProvider();
    install(provider);
    const connector = ccb();
    const registry = makeRegistry([connector]);
    const ctx = () => registry.contextFor("ccb", BASE);
    await authorize(connector, ctx, provider);
    provider.control.apiRejects = true;
    await expect(connector.callTool("whoami", {}, ctx())).rejects.toBeDefined();
    expect((await connector.status!(ctx())).state).toBe("auth_required");
    provider.control.apiRejects = false;
    if (recovery === "connect") await authorize(connector, ctx, provider);
    const next = ctx();
    await runEdge(resolveInvocationAuthEffect(connector, connector.callTool, next));
    expect(await connector.callTool("whoami", {}, next)).toMatchObject({ status: 200 });
    expect((await connector.status!(ctx())).state).toBe("ok");
  });

  it("INV-6 INV-10: real 2xx/401 outcomes survive reconstruction and status reads write nothing", async () => {
    const provider = fakeProvider();
    install(provider);
    const storage = memoryStorage();
    const connector = ccb();
    const registry = makeRegistry([connector], { storage });
    const ctx = () => registry.contextFor("ccb", BASE);
    await authorize(connector, ctx, provider);
    await connector.callTool("whoami", {}, ctx());
    const key = `${scopes.connector("ccb")}${oauthGrantKeys.grant}`;
    const accepted = JSON.parse((await storage.get(key))!);
    expect(accepted.observation).toEqual({ revision: accepted.tokenRevision, outcome: "accepted" });
    provider.control.apiRejects = true;
    provider.control.refresh = "outage";
    await expect(connector.callTool("whoami", {}, ctx())).rejects.toBeDefined();
    const refused = JSON.parse((await storage.get(key))!);
    expect(refused.observation).toEqual({ revision: refused.tokenRevision, outcome: "refused" });
    const fresh = ccb();
    const freshRegistry = makeRegistry([fresh], { storage });
    const cas = vi.spyOn(storage, "compareAndSet");
    const before = await Promise.all((await storage.list!("")).map(async (key) => [key, await storage.get(key)]));
    expect((await fresh.status!(freshRegistry.contextFor("ccb", BASE))).state).toBe("auth_required");
    expect(await Promise.all((await storage.list!("")).map(async (key) => [key, await storage.get(key)]))).toEqual(
      before,
    );
    expect(cas).not.toHaveBeenCalled();
  });

  it("a delayed clock-ahead refusal cannot change a reconsented grant or prevent its next observation", async () => {
    const provider = fakeProvider();
    const arrived = deferred<void>();
    const release = deferred<void>();
    let held = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (!held && url.origin === API && url.href !== TOKEN) {
          held = true;
          arrived.resolve();
          await release.promise;
          return new Response(null, { status: 401 });
        }
        return provider.fetchStub(input, init);
      }),
    );
    const storage = memoryStorage();
    const connector = ccb();
    const registry = makeRegistry([connector], { storage });
    const ctx = () => registry.contextFor("ccb", BASE);
    await authorize(connector, ctx, provider);
    const pending = connector.callTool("whoami", {}, ctx()).catch(() => undefined);
    await arrived.promise;
    await connector.startAuth!(ctx(), { force: true });
    await authorize(connector, ctx, provider);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 5000);
    release.resolve();
    await pending;
    expect((await connector.status!(ctx())).state).toBe("ok");
    await connector.callTool("whoami", {}, ctx());
    const stored = JSON.parse((await storage.get(`${scopes.connector("ccb")}${oauthGrantKeys.grant}`))!);
    expect(stored.observation).toEqual({ revision: stored.tokenRevision, outcome: "accepted" });
    vi.restoreAllMocks();
  });
});

it("API refresh commits advance the revision and fence the superseded token's observations", async () => {
  const provider = fakeProvider();
  install(provider);
  const storage = memoryStorage();
  const connector = ccb();
  const registry = makeRegistry([connector], { storage });
  const ctx = () => registry.contextFor("ccb", BASE);
  await authorize(connector, ctx, provider);
  const key = `${scopes.connector("ccb")}${oauthGrantKeys.grant}`;
  const before = JSON.parse((await storage.get(key))!);
  const arrived = deferred<void>();
  const release = deferred<void>();
  let held = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init: RequestInit = {}) => {
      const response = await provider.fetchStub(input, init);
      if (!held && String(input) !== TOKEN) {
        held = true;
        arrived.resolve();
        await release.promise;
      }
      return response;
    }),
  );
  const superseded = connector.callTool("whoami", {}, ctx());
  await arrived.promise;
  provider.expireAccess();
  await connector.callTool("whoami", {}, ctx());
  release.resolve();
  expect(await superseded).toMatchObject({ status: 200 });
  expect(provider.apiAuthorizations).toEqual([
    "Bearer access-alice-1",
    "Bearer access-alice-1",
    "Bearer access-alice-2",
  ]);
  const after = JSON.parse((await storage.get(key))!);
  expect(after.tokenRevision).toBe(before.tokenRevision + 1);
  expect(after.observation).toEqual({ revision: after.tokenRevision, outcome: "accepted" });
});

it.each(["call", "consent"])("ordinary Connect preserves a grant recovered by %s", async (recovery) => {
  const provider = fakeProvider();
  install(provider);
  const connector = ccb();
  const storage = memoryStorage();
  const registry = makeRegistry([connector], { storage });
  const ctx = () => registry.contextFor("ccb", BASE);
  await authorize(connector, ctx, provider);
  provider.control.apiRejects = true;
  await expect(connector.callTool("whoami", {}, ctx())).rejects.toBeDefined();
  const key = `${scopes.connector("ccb")}${oauthGrantKeys.grant}`;
  const captured = deferred<void>();
  const release = deferred<void>();
  const get = storage.get.bind(storage);
  let n = 0;
  vi.spyOn(storage, "get").mockImplementation(async (k) => {
    const raw = await get(k);
    if (k === key && ++n === 2) {
      captured.resolve();
      await release.promise;
    }
    return raw;
  });
  const connect = connector.startAuth!(ctx());
  await captured.promise;
  provider.control.apiRejects = false;
  if (recovery === "consent") await authorize(connector, ctx, provider);
  await connector.callTool("whoami", {}, ctx());
  expect((await connector.status!(ctx())).state).toBe("ok");
  const recovered = await get(key);
  release.resolve();
  await connect;
  expect(await get(key)).toBe(recovered);
  expect((await connector.status!(ctx())).state).toBe("ok");
});

it.each(["denied", "provider_error", "invalid_callback"] as const)(
  "INV-4: the %s callback page, reachable before the state check, never names a connector",
  (reason) => {
    expect(oauthCallbackOutcome(reason, { id: "crm", title: "Planted CRM" })).toEqual(oauthCallbackOutcome(reason));
  },
);
