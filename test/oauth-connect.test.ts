import { afterEach, describe, expect, it, vi } from "vitest";
import { accessTokens } from "../src/access-tokens.js";
import { cloudflareAccessAuth } from "../src/auth/cloudflare-access.js";
import { machineAuth } from "./helpers/machine-auth.js";
import { encryptedCredentialVault } from "../src/credentials.js";
import { identityStorageKey } from "../src/identity.js";
import { tagGrantOwner } from "../src/oauth-grant-owner.js";
import { sha256Hex } from "../src/bytes.js";
import { oauthConnectKeys, responseCacheKeys } from "../src/storage/keys.js";
import { memoryStorage } from "../src/storage/memory.js";
import { gmail, type GoogleWorkspaceSubject } from "../src/providers/gmail/index.js";
import type { Connector } from "../src/types.js";
import { createTestConnecta, TEST_VAULT_KEY } from "./helpers.js";
import { fakeClerkAuth, mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { appRequestOrigin } from "../src/app-origin.js";
import { authenticate } from "../src/auth-admission.js";
import type { AuthResult, InboundAuth } from "../src/types.js";
import { silentLogger } from "./helpers.js";

const BASE = "https://connecta.test";
const AS = "https://consent.example/authorize";
const serviceAccount = async () => {
  const { privateKey } = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", privateKey)) as ArrayBuffer);
  return {
    clientEmail: "directory@project.iam.gserviceaccount.com",
    privateKey: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`,
  };
};
const deployments: ReturnType<typeof createTestConnecta>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(deployments.splice(0).map((app) => app.close()));
});

async function storedLink(flow: ReturnType<typeof setup>, token: string) {
  return flow.app.registry
    .contextFor("service", BASE)
    .storage.get(oauthConnectKeys.link(await sha256Hex(JSON.stringify(["service", token]))));
}

function setup(
  provider: "clerk" | "access",
  authScope: "personal" | "shared",
  options: {
    vault?: boolean;
    interactive?: boolean;
    bobAdmin?: boolean;
    bobMember?: boolean;
    hostedSignIn?: boolean;
    clerkFrontend?: string;
    ui?: boolean;
    sibling?: boolean;
    appOrigins?: readonly string[];
    sharedAppOrigins?: readonly string[];
    beside?: readonly Connector[];
    colleagues?: readonly string[];
    probeTimeoutMs?: number;
    hooks?: Partial<
      Pick<
        Connector,
        "verifyCallbackIssuer" | "verifyCallbackParameters" | "consumeAuthError" | "credential" | "testCredential"
      >
    >;
    warnings?: string[];
  } = {},
) {
  const storage = memoryStorage();
  const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
  let state = "";
  const startAuth = vi.fn(async (ctx, opts) => {
    state = crypto.randomUUID();
    await ctx.storage.set("state", state);
    return { state: "auth_required" as const, authorizationUrl: `${AS}?state=${state}&force=${opts?.force}` };
  });
  const finishAuth = vi.fn(async () => {});
  const connector: Connector = {
    id: "service",
    kind: "mcp",
    authScope,
    listTools: async () => [],
    callTool: async () => null,
    status: async () => ({ state: "auth_required", authorizationUrl: `${AS}?private` }),
    startAuth,
    finishAuth,
    verifyState: async (candidate, ctx) => candidate !== null && candidate === (await ctx.storage.get("state")),
    disconnectAuth: async () => {},
    ...options.hooks,
  };
  const grant = {};
  const connectors = options.sibling
    ? [
        tagGrantOwner(connector, "service", grant),
        tagGrantOwner({ ...connector, id: "service_drive" }, "service", grant),
      ]
    : [connector, ...(options.beside ?? [])];
  const auth =
    options.interactive === false
      ? machineAuth("machine")
      : provider === "access"
        ? cloudflareAccessAuth()
        : ["alice", "bob", ...(options.colleagues ?? [])].map((user) => ({
            ...fakeClerkAuth({
              token: user,
              userId: user,
              ...(options.hostedSignIn === false ? {} : { signInUrl: "https://accounts.example/sign-in" }),
              ...(options.clerkFrontend ? { frontendApiUrl: options.clerkFrontend } : {}),
            }),
            activityActorNamespace: "https://clerk.example.test",
            ...(options.appOrigins ? { appOrigins: options.appOrigins } : {}),
            ...(options.sharedAppOrigins ? { sharedAppOrigins: options.sharedAppOrigins } : {}),
          }));
  const namespace = provider === "access" ? "cloudflare-access" : "https://clerk.example.test";
  const build = (maintainerIds: string[]) => {
    const deployment = createTestConnecta({
      ...(options.ui === false ? { ui: undefined } : {}),
      connectors,
      auth,
      ...(options.interactive === false ? {} : { maintainers: maintainerIds.map((id) => ({ namespace, id })) }),
      ...(options.bobMember
        ? {
            pools: {
              team: {
                tools: [
                  "service",
                  ...(options.beside ?? []).map(({ id }) => id).filter((id) => !id.startsWith("unpooled_")),
                ],
                members: ["bob", ...(options.colleagues ?? [])].map((id) => ({ namespace, id })),
              },
            },
          }
        : {}),
      storage,
      publicUrl: BASE,
      ...(options.probeTimeoutMs === undefined ? {} : { discovery: { probeTimeoutMs: options.probeTimeoutMs } }),
      logger: options.warnings
        ? {
            ...silentLogger,
            warn: (...args: unknown[]) =>
              void options.warnings!.push(
                args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "),
              ),
          }
        : "silent",
      ...(options.vault === false ? {} : { vault }),
    });
    deployments.push(deployment);
    return deployment;
  };
  let app = build(options.bobAdmin && !options.bobMember ? ["alice", "bob"] : ["alice"]);
  const runtime = (user?: string) =>
    provider === "access"
      ? {
          waitUntil() {},
          access: { aud: "test-app", getIdentity: async () => (user ? { user_uuid: user } : undefined) },
        }
      : undefined;
  const headers = (user?: string) => (user && provider === "clerk" ? { Cookie: `__session=${user}` } : {});
  const browser = async (url: string, user?: string) => {
    const response = await app.fetch(new Request(url, { headers: headers(user) }), undefined, runtime(user));
    const location = response.headers.get("Location");
    if (user && location && new URL(location).pathname === "/connectors/service") {
      const start = new URL(url);
      start.searchParams.set("start", "1");
      return app.fetch(new Request(start, { headers: headers(user) }), undefined, runtime(user));
    }
    return response;
  };
  const authorize = async (user = "alice", force = false) => {
    const result = await readJsonRpc(
      await app.fetch(
        mcpRpc(
          "tools/call",
          {
            name: "authorize_connector",
            arguments: { connector: "service", force },
          },
          options.interactive === false ? { token: "machine" } : provider === "clerk" ? { token: user } : {},
        ),
        undefined,
        runtime(user),
      ),
    );
    return JSON.parse(result.result.content[0].text);
  };
  const callback = (user?: string, candidate = state) =>
    browser(`${BASE}/oauth/callback/service?code=code&state=${candidate}`, user);
  return {
    get app() {
      return app;
    },
    browser,
    authorize,
    callback,
    startAuth,
    finishAuth,
    storage,
    vault,
    headers,
    runtime,
    revoke: () => {
      app = build(["bob"]);
    },
  };
}

it("INV-7 INV-9: a dispatched OAuth callback commits once after its caller aborts", async () => {
  const flow = setup("clerk", "personal", { ui: false });
  const { authorizationUrl } = await flow.authorize();
  const begun = await flow.browser(authorizationUrl, "alice");
  const state = new URL(begun.headers.get("Location")!).searchParams.get("state")!;
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let committed = 0;
  flow.finishAuth.mockImplementationOnce(async () => {
    enter();
    await held;
    committed++;
  });
  const controller = new AbortController();
  const reason = new Error("callback caller left");
  let settled = false;
  const waiting = flow.app
    .fetch(
      new Request(`${BASE}/oauth/callback/service?code=code&state=${state}`, {
        headers: flow.headers("alice"),
        signal: controller.signal,
      }),
    )
    .then(
      () => {
        settled = true;
        return undefined;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
  try {
    await entered;
    controller.abort(reason);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(committed).toBe(0);
  } finally {
    release();
  }
  expect(await waiting).toBe(reason);
  expect(committed).toBe(1);
  expect(flow.finishAuth).toHaveBeenCalledTimes(1);
  expect((await flow.callback("alice", state)).status).toBe(400);
  expect(flow.finishAuth).toHaveBeenCalledTimes(1);
});

it("INV-4: /connect refuses an authorization URL that is not plain http(s) or carries userinfo, before binding a handoff", async () => {
  for (const unsafe of [
    "javascript:alert(1)",
    "data:text/html,x",
    "https://user:pw@auth.example/authorize?state=s",
    "not a url",
  ]) {
    const flow = setup("clerk", "personal");
    const { authorizationUrl } = await flow.authorize();
    flow.startAuth.mockImplementation(async () => ({ state: "auth_required" as const, authorizationUrl: unsafe }));
    const response = await flow.browser(authorizationUrl, "alice");
    expect(response.status, unsafe).toBe(502);
    expect(response.headers.get("Location"), unsafe).toBeNull();
    expect(await response.text(), unsafe).toContain(
      "OAuth authorization requires consent but no safe URL is available",
    );
    expect(await flow.storage.list("oauth-handoff:v1:"), unsafe).toEqual([]);
  }
});

describe("OAuth callback parameters", () => {
  const ISS = "https://consent.example";
  const refused = { status: 400, reason: "invalid_callback" };
  async function begin(hooks?: NonNullable<Parameters<typeof setup>[2]>["hooks"]) {
    const flow = setup("clerk", "personal", { ui: false, ...(hooks ? { hooks } : {}) });
    const { authorizationUrl } = await flow.authorize();
    const begun = await flow.browser(authorizationUrl, "alice");
    const state = new URL(begun.headers.get("Location")!).searchParams.get("state")!;
    const visit = async (query: string) => {
      const response = await flow.app.fetch(
        new Request(`${BASE}/oauth/callback/service?${query.replaceAll("{state}", state)}`, {
          headers: flow.headers("alice"),
        }),
      );
      return { status: response.status, reason: /data-oauth-callback="([a-z_]+)"/.exec(await response.text())?.[1] };
    };
    return { flow, visit };
  }

  it("INV-4: a connector without callback hooks refuses a repeated parameter, any iss, and an error it cannot consume, keeping the consent", async () => {
    const { flow, visit } = await begin();
    for (const query of [
      "code=code&state={state}&state={state}",
      "code=code&code=other&state={state}",
      `code=code&state={state}&iss=${ISS}`,
      "error=access_denied&state={state}",
    ])
      expect(await visit(query), query).toEqual(refused);
    expect(flow.finishAuth).not.toHaveBeenCalled();
    expect((await visit("code=code&state={state}")).status).toBe(200);
    expect(flow.finishAuth).toHaveBeenCalledTimes(1);
  });

  it("INV-6: logs only a standard OAuth error code from a failed exchange, never its text, and invalidates the catalog on success", async () => {
    const warnings: string[] = [];
    const flow = setup("clerk", "personal", { ui: false, warnings });
    const generation = responseCacheKeys.generation("service");
    const exchange = async () => {
      const { authorizationUrl } = await flow.authorize();
      const begun = await flow.browser(authorizationUrl, "alice");
      await flow.storage.set(generation, "stale catalog");
      const response = await flow.callback("alice", new URL(begun.headers.get("Location")!).searchParams.get("state")!);
      return { status: response.status, reason: /data-oauth-callback="([a-z_]+)"/.exec(await response.text())?.[1] };
    };
    const detail = "provider-echoed-client-secret";
    for (const [code, logged] of [
      [`invalid_grant ${detail}`, false],
      ["invalid_grant", true],
    ] as const) {
      flow.finishAuth.mockRejectedValueOnce(Object.assign(new Error(detail), { code }));
      warnings.length = 0;
      expect(await exchange()).toEqual({ status: 500, reason: "exchange_failed" });
      const log = warnings.join("\n");
      expect(log).toContain("the authorization code exchange failed");
      expect(log).not.toContain(detail);
      expect(log.includes("with OAuth error invalid_grant")).toBe(logged);
    }
    expect(await exchange()).toEqual({ status: 200, reason: "connected" });
    expect(await flow.storage.get(generation)).not.toBe("stale catalog");
  });

  it("INV-4: reads an error callback only after state and iss verify, and refuses when a callback hook throws", async () => {
    const consumeAuthError = vi.fn(async () => {});
    const { flow, visit } = await begin({
      verifyCallbackIssuer: async (issuer) => {
        if (issuer === "throw") throw new Error("issuer hook");
        return issuer === ISS;
      },
      verifyCallbackParameters: async (params) => {
        if (params.has("boom")) throw new Error("parameter hook");
        return true;
      },
      consumeAuthError,
    });
    for (const query of [
      `code=code&state={state}&iss=${ISS}&iss=${ISS}`,
      `error=access_denied&error=access_denied&state={state}&iss=${ISS}`,
      "code=code&state={state}&iss=throw",
      `code=code&state={state}&iss=${ISS}&boom=1`,
      "error=access_denied&state={state}",
    ])
      expect(await visit(query), query).toEqual(refused);
    expect(consumeAuthError).not.toHaveBeenCalled();
    expect(flow.finishAuth).not.toHaveBeenCalled();
    expect(await visit(`error=access_denied&state={state}&iss=${ISS}`)).toMatchObject({ reason: "denied" });
    expect(consumeAuthError).toHaveBeenCalledTimes(1);
    expect(await visit(`code=code&state={state}&iss=${ISS}`)).toEqual(refused);
    expect(flow.finishAuth).not.toHaveBeenCalled();
  });
});

it("INV-7: connection starts and callbacks preserve retryable pre-auth refusals without consuming consent", async () => {
  const flow = setup("access", "personal");
  const { authorizationUrl } = await flow.authorize();
  const begun = await flow.browser(authorizationUrl, "alice");
  expect(begun.status).toBe(302);
  const retryLink = await flow.authorize();
  const release: Array<(result: AuthResult) => void> = [];
  const pending = Array.from({ length: 16 }, () =>
    authenticate(
      { kind: "test", authorize: () => new Promise<AuthResult>((resolve) => release.push(resolve)) },
      new Request(BASE),
      BASE,
      undefined,
      silentLogger,
    ),
  );
  try {
    for (const response of [await flow.browser(retryLink.authorizationUrl, "alice"), await flow.callback("alice")]) {
      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("1");
      expect(await response.json()).toMatchObject({ error: { code: "authentication_busy", retryable: true } });
    }
    expect(flow.finishAuth).not.toHaveBeenCalled();
  } finally {
    release.forEach((resolve) => resolve({ ok: false, response: new Response(null, { status: 401 }) }));
    await Promise.all(pending);
  }
  expect((await flow.callback("alice")).status).toBe(200);
  expect(flow.finishAuth).toHaveBeenCalledTimes(1);
}, 60_000);

async function operatorLink(flow: ReturnType<typeof setup>): Promise<{ authorizationUrl: string }> {
  const response = await flow.app.fetch(
    new Request(`${BASE}/ui/oauth/service?mode=continue`, {
      method: "POST",
      headers: { ...flow.headers("alice"), Origin: BASE },
    }),
    undefined,
    flow.runtime("alice"),
  );
  return (await response.json()) as { authorizationUrl: string };
}

it("INV-4: rejects re-encoded payloads with the original valid signature and requests a fresh link", async () => {
  const flow = setup("clerk", "personal");
  const { authorizationUrl } = await operatorLink(flow);
  const url = new URL(authorizationUrl);
  const [version, body, signature] = url.searchParams.get("h")!.split(".");
  expect(version).toBe("v3");
  const signatureText = atob(signature!.replace(/-/g, "+").replace(/_/g, "/"));
  expect(await flow.vault.verifyOAuthHandoff!(`${version}.${body}`, signatureText)).toBe(true);
  const compact = atob(body!.replace(/-/g, "+").replace(/_/g, "/"));
  expect(compact.endsWith("1:00:")).toBe(true);
  const changed = btoa(compact.slice(0, -5) + "1:10:")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  for (const encoded of [changed, body + "="]) {
    url.searchParams.set("h", `${version}.${encoded}.${signature}`);
    const response = await flow.browser(url.href, "alice");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Invalid or expired connection link. Request a new link from connecta.",
    });
  }
  expect(flow.startAuth).not.toHaveBeenCalled();
});

it("INV-4: accepts pre-upgrade JSON tokens only with their original signature and expiry", async () => {
  const flow = setup("clerk", "personal");
  const principal = await identityStorageKey({ namespace: "https://clerk.example.test", id: "alice" });
  const handoff = {
    connector: "service",
    owner: principal,
    principal,
    origin: BASE,
    expiresAt: Date.now() + 15 * 60_000,
    nonce: crypto.randomUUID(),
    force: false,
  };
  const json = JSON.stringify(handoff);
  const payload = btoa(json);
  const signature = await flow.vault.signOAuthHandoff!(payload);
  const url = new URL(`${BASE}/connect/service`);
  url.searchParams.set("h", `${payload}.${signature}`);
  const fresh = await operatorLink(flow);
  expect(fresh.authorizationUrl).toContain("?h=v3.");
  expect(fresh.authorizationUrl.length).toBeLessThan(url.href.length * 0.9);
  const modified = new URL(url);
  modified.searchParams.set("h", `${btoa(json.replace('"force":false', '"force":0'))}.${signature}`);
  const refused = await flow.browser(modified.href, "alice");
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({
    error: "Invalid or expired connection link. Request a new link from connecta.",
  });
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 16 * 60_000);
  expect((await flow.browser(url.href, "alice")).status).toBe(400);
  clock.mockRestore();
  expect((await flow.browser(url.href, "alice")).status).toBe(302);
  expect(flow.startAuth).toHaveBeenCalledWith(expect.anything(), { force: false });
  expect((await flow.browser(url.href, "alice")).status).toBe(400);
});

it("INV-4: refuses a signed link presented at another connector's connect route, starting nothing", async () => {
  const flow = setup("clerk", "personal", { sibling: true });
  const principal = await identityStorageKey({ namespace: "https://clerk.example.test", id: "alice" });
  const payload = btoa(
    JSON.stringify({
      connector: "service",
      owner: principal,
      principal,
      origin: BASE,
      expiresAt: Date.now() + 15 * 60_000,
      nonce: crypto.randomUUID(),
      force: false,
    }),
  );
  const preUpgrade = `${payload}.${await flow.vault.signOAuthHandoff!(payload)}`;
  const signed = new URL((await operatorLink(flow)).authorizationUrl).searchParams.get("h")!;
  expect(signed).toMatch(/^v3\./);
  for (const token of [signed, preUpgrade]) {
    const elsewhere = new URL(`${BASE}/connect/service_drive`);
    elsewhere.searchParams.set("h", token);
    expect((await flow.browser(elsewhere.href, "alice")).status).toBe(400);
  }
  expect(flow.startAuth).not.toHaveBeenCalled();
  const home = new URL(`${BASE}/connect/service`);
  home.searchParams.set("h", signed);
  expect((await flow.browser(home.href, "alice")).status).toBe(302);
});

it("INV-4: verifies a pre-upgrade token's exact text, so whitespace around a signed payload is refused", async () => {
  const flow = setup("clerk", "personal");
  const principal = await identityStorageKey({ namespace: "https://clerk.example.test", id: "alice" });
  const payload = btoa(
    JSON.stringify({
      connector: "service",
      owner: principal,
      principal,
      origin: BASE,
      expiresAt: Date.now() + 15 * 60_000,
      nonce: crypto.randomUUID(),
      force: false,
    }),
  );
  const signature = await flow.vault.signOAuthHandoff!(payload);
  const padded = new URL(`${BASE}/connect/service`);
  padded.searchParams.set("h", ` ${payload} . ${signature} `);
  expect((await flow.browser(padded.href, "alice")).status).toBe(400);
  expect(flow.startAuth).not.toHaveBeenCalled();
  const exact = new URL(`${BASE}/connect/service`);
  exact.searchParams.set("h", `${payload}.${signature}`);
  expect((await flow.browser(exact.href, "alice")).status).toBe(302);
});

describe.each([
  ["clerk", "personal"],
  ["access", "shared"],
] as const)("%s %s OAuth connection", (provider, scope) => {
  it("INV-4: round-trips a compact handoff bound to its initiating user, including another admin", async () => {
    const flow = setup(provider, scope, { bobAdmin: true });
    const handoff = await flow.authorize();
    expect(handoff.authorizationUrl).toMatch(new RegExp(`^${BASE}/connect/service\\?h=`));
    expect(JSON.stringify(handoff)).not.toContain(AS);
    expect(handoff.authorizationUrl).not.toContain("%");
    const token = new URL(handoff.authorizationUrl).searchParams.get("h")!;
    expect(token).toMatch(/^[a-z2-7]{26}$/);
    expect(handoff.authorizationUrl).toBe(`${BASE}/connect/service?h=${token}`);
    const stored = await storedLink(flow, token);
    expect(stored).toMatch(/^v4\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const compact = atob(stored!.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"));
    expect(() => JSON.parse(compact)).toThrow();
    expect(compact).not.toContain("alice");
    expect((await flow.storage.list("")).join("\n")).not.toContain(token);
    expect(flow.startAuth).not.toHaveBeenCalled();
    expect((await flow.browser(handoff.authorizationUrl, "bob")).status).toBe(403);
    expect(flow.startAuth).not.toHaveBeenCalled();
    const begun = await flow.browser(handoff.authorizationUrl, "alice");
    expect(begun.status).toBe(302);
    expect(begun.headers.get("Location")).toContain(AS);
    expect((await flow.callback()).status).toBe(400);
    expect((await flow.callback("bob")).status).toBe(400);
    expect((await flow.callback("alice", "wrong")).status).toBe(400);
    expect(flow.finishAuth).not.toHaveBeenCalled();
    expect((await flow.callback("alice")).status).toBe(200);
    expect(flow.finishAuth).toHaveBeenCalledOnce();
    expect((await flow.callback("alice")).status).toBe(400);
  });

  it("INV-4: refuses unknown, altered, misrouted, expired and spent short links alike", async () => {
    const flow = setup(provider, scope);
    const { authorizationUrl } = await flow.authorize();
    const token = new URL(authorizationUrl).searchParams.get("h")!;
    const altered = `${token.slice(0, 25)}${token.endsWith("a") ? "b" : "a"}`;
    const refusals = [
      `${BASE}/connect/service?h=${"a".repeat(26)}`,
      `${BASE}/connect/service?h=${altered}`,
      `${BASE}/connect/service?h=${token.toUpperCase()}`,
      `${BASE}/connect/other?h=${token}`,
    ];
    const refused = await Promise.all(refusals.map((url) => flow.browser(url, "alice")));
    expect(flow.startAuth).not.toHaveBeenCalled();
    expect((await flow.browser(authorizationUrl, "alice")).status).toBe(302);
    refused.push(await flow.browser(authorizationUrl, "alice"));
    const later = (await flow.authorize()).authorizationUrl;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
    refused.push(await flow.browser(later, "alice"));
    clock.mockRestore();
    for (const response of refused) {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "Invalid or expired connection link. Request a new link from connecta.",
      });
    }
    expect(flow.startAuth).toHaveBeenCalledOnce();
  });

  it("INV-4: every refused short link costs the same storage work, configured connector or not", async () => {
    const flow = setup(provider, scope);
    const { authorizationUrl } = await flow.authorize();
    const token = new URL(authorizationUrl).searchParams.get("h")!;
    const altered = `${token.slice(0, 25)}${token.endsWith("a") ? "b" : "a"}`;
    const operations: string[] = [];
    for (const method of ["get", "set", "delete", "list", "compareAndSet"] as const) {
      const original = flow.storage[method].bind(flow.storage) as (...args: unknown[]) => unknown;
      vi.spyOn(flow.storage, method).mockImplementation(((...args: unknown[]) => {
        operations.push(method);
        return original(...args);
      }) as never);
    }
    const cost = async (url: string) => {
      operations.length = 0;
      const response = await flow.browser(url, "alice");
      expect(response.status).toBe(400);
      return [...operations];
    };
    const unknownId = await cost(`${BASE}/connect/service?h=${"a".repeat(26)}`);
    expect(unknownId).toEqual(["get", "get"]);
    expect(await cost(`${BASE}/connect/unconfigured?h=${"a".repeat(26)}`)).toEqual(unknownId);
    expect(await cost(`${BASE}/connect/unconfigured?h=${token}`)).toEqual(unknownId);
    expect(await cost(`${BASE}/connect/service?h=${altered}`)).toEqual(unknownId);
    const later = (await flow.authorize()).authorizationUrl;
    expect((await flow.browser(authorizationUrl, "alice")).status).toBe(302);
    expect(await cost(authorizationUrl)).toEqual(unknownId);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
    expect(await cost(later)).toEqual(unknownId);
    clock.mockRestore();
  });

  it("INV-4: a sibling sharing the grant resolves no other account's short link, at the same storage cost", async () => {
    const flow = setup(provider, scope, { sibling: true });
    const { authorizationUrl } = await flow.authorize();
    const token = new URL(authorizationUrl).searchParams.get("h")!;
    expect(authorizationUrl).toBe(`${BASE}/connect/service?h=${token}`);
    const operations: string[] = [];
    for (const method of ["get", "set", "delete", "list", "compareAndSet"] as const) {
      const original = flow.storage[method].bind(flow.storage) as (...args: unknown[]) => unknown;
      vi.spyOn(flow.storage, method).mockImplementation(((...args: unknown[]) => {
        operations.push(method);
        return original(...args);
      }) as never);
    }
    const verify = vi.spyOn(flow.vault, "verifyOAuthHandoff");
    const open = vi.spyOn(flow.vault, "open");
    const cost = async (url: string) => {
      operations.length = 0;
      const response = await flow.browser(url, "alice");
      expect(response.status).toBe(400);
      return [...operations];
    };
    const unconfigured = await cost(`${BASE}/connect/unconfigured?h=${token}`);
    expect(unconfigured).toEqual(["get", "get"]);
    expect(await cost(`${BASE}/connect/service_drive?h=${token}`)).toEqual(unconfigured);
    expect(await cost(`${BASE}/connect/service_drive?h=${"a".repeat(26)}`)).toEqual(unconfigured);
    expect(verify).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect((await flow.browser(authorizationUrl, "alice")).status).toBe(302);
    expect(verify).toHaveBeenCalled();
  });

  it("INV-4: falls back to the sealed link when storage refuses the short one, and still accepts it", async () => {
    const flow = setup(provider, scope);
    const compareAndSet = flow.storage.compareAndSet.bind(flow.storage);
    vi.spyOn(flow.storage, "compareAndSet").mockImplementation(async (key, ...rest) => {
      if (key.includes("oauth:connect-link:")) throw new Error("storage unavailable");
      return compareAndSet(key, ...rest);
    });
    const { authorizationUrl } = await flow.authorize();
    expect(new URL(authorizationUrl).searchParams.get("h")).toMatch(/^v4\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect((await flow.browser(authorizationUrl, "bob")).status).toBe(403);
    expect((await flow.browser(authorizationUrl, "alice")).status).toBe(302);
    expect((await flow.browser(authorizationUrl, "alice")).status).toBe(400);
    expect(flow.startAuth).toHaveBeenCalledOnce();
  });
});

describe("clerk OAuth connection", () => {
  it("claims one callback when state verification completes concurrently", async () => {
    const flow = setup("clerk", "personal");
    const { authorizationUrl } = await flow.authorize();
    await flow.browser(authorizationUrl, "alice");
    const connector = flow.app.registry.getConnector("service")!;
    const verify = connector.verifyState!;
    let arrivals = 0;
    let release!: () => void;
    const bothVerified = new Promise<void>((resolve) => {
      release = resolve;
    });
    connector.verifyState = async (state, ctx) => {
      const matched = await verify(state, ctx);
      if (++arrivals === 2) release();
      await bothVerified;
      return matched;
    };
    const responses = await Promise.all([flow.callback("alice"), flow.callback("alice")]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
    expect(flow.finishAuth).toHaveBeenCalledOnce();
  });

  it("starts one flow when two visits claim the same connect link at once", async () => {
    const flow = setup("clerk", "personal");
    const { authorizationUrl } = await flow.authorize();
    const compareAndSet = flow.storage.compareAndSet.bind(flow.storage);
    let arrivals = 0;
    let release!: () => void;
    const bothClaiming = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(flow.storage, "compareAndSet").mockImplementation(async (key, ...rest) => {
      if (key.includes("oauth:connect-used:") && rest[0] === null) {
        if (++arrivals === 2) release();
        await bothClaiming;
      }
      return compareAndSet(key, ...rest);
    });
    const responses = await Promise.all([
      flow.browser(authorizationUrl, "alice"),
      flow.browser(authorizationUrl, "alice"),
    ]);
    expect(arrivals).toBe(2);
    expect(responses.map((response) => response.status).sort()).toEqual([
      302,
      expect.toSatisfy((s) => s === 400 || s === 409),
    ]);
    expect(flow.startAuth).toHaveBeenCalledOnce();
  });

  it("uses a restart link only once, including before completion", async () => {
    const flow = setup("clerk", "personal");
    const { authorizationUrl } = await flow.authorize("alice", true);
    const responses = await Promise.all([
      flow.browser(authorizationUrl, "alice"),
      flow.browser(authorizationUrl, "alice"),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      302,
      expect.toSatisfy((s) => s === 400 || s === 409),
    ]);
    expect(flow.startAuth).toHaveBeenCalledOnce();
    expect((await flow.callback("alice")).status).toBe(200);
    expect((await flow.browser(authorizationUrl, "alice")).status).toBe(400);
    expect(flow.startAuth).toHaveBeenCalledOnce();
  });

  it("keeps status reads passive and replaces a connector's consent URL", async () => {
    const flow = setup("clerk", "personal");
    const response = await flow.app.fetch(
      new Request(`${BASE}/ui/connectors/service`, { headers: flow.headers("alice") }),
      undefined,
      flow.runtime("alice"),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain(`${BASE}/connect/service?h=`);
    expect(text).not.toContain(AS);
    expect(flow.startAuth).not.toHaveBeenCalled();
    const started = await flow.app.fetch(
      new Request(`${BASE}/ui/oauth/service?mode=restart`, {
        method: "POST",
        headers: { ...flow.headers("alice"), Origin: BASE },
      }),
      undefined,
      flow.runtime("alice"),
    );
    const payload = (await started.json()) as { authorizationUrl: string };
    expect(payload.authorizationUrl).toContain(`${BASE}/connect/service?h=`);
    expect(flow.startAuth).not.toHaveBeenCalled();
    expect((await flow.browser(payload.authorizationUrl, "alice")).status).toBe(302);
    expect(flow.startAuth).toHaveBeenCalledWith(expect.anything(), { force: true });
  });

  it("rechecks permission at the browser visit and at completion", async () => {
    const beforeStart = setup("clerk", "shared");
    const first = await beforeStart.authorize();
    beforeStart.revoke();
    expect((await beforeStart.browser(first.authorizationUrl, "alice")).status).toBe(403);
    expect(beforeStart.startAuth).not.toHaveBeenCalled();
    const beforeCallback = setup("clerk", "shared");
    const second = await beforeCallback.authorize();
    expect((await beforeCallback.browser(second.authorizationUrl, "alice")).status).toBe(302);
    beforeCallback.revoke();
    expect((await beforeCallback.callback("alice")).status).toBe(400);
    expect(beforeCallback.finishAuth).not.toHaveBeenCalled();
  });

  it("rechecks a personal connector's permission at completion, after its callback view drops member filtering", async () => {
    const kept = setup("clerk", "personal");
    expect((await kept.browser((await kept.authorize()).authorizationUrl, "alice")).status).toBe(302);
    expect((await kept.callback("alice")).status).toBe(200);
    expect(kept.finishAuth).toHaveBeenCalledOnce();
    const revoked = setup("clerk", "personal");
    expect((await revoked.browser((await revoked.authorize()).authorizationUrl, "alice")).status).toBe(302);
    revoked.revoke();
    expect((await revoked.callback("alice")).status).toBe(400);
    expect(revoked.finishAuth).not.toHaveBeenCalled();
    const consumeAuthError = vi.fn(async () => {});
    const denied = setup("clerk", "personal", { hooks: { consumeAuthError } });
    const begun = await denied.browser((await denied.authorize()).authorizationUrl, "alice");
    const state = new URL(begun.headers.get("Location")!).searchParams.get("state")!;
    denied.revoke();
    expect(
      (await denied.browser(`${BASE}/oauth/callback/service?error=access_denied&state=${state}`, "alice")).status,
    ).toBe(400);
    expect(consumeAuthError).not.toHaveBeenCalled();
  });

  it("INV-4: clerk starts a pool member's personal link directly, while a maintainer's hops through the UI", async () => {
    const flow = setup("clerk", "personal", { bobMember: true });
    const member = await flow.authorize("bob");
    const direct = await flow.app.fetch(
      new Request(member.authorizationUrl, { headers: flow.headers("bob") }),
      undefined,
      flow.runtime("bob"),
    );
    expect(direct.status).toBe(302);
    expect(direct.headers.get("Location")).toContain(AS);
    expect(flow.startAuth).toHaveBeenCalledOnce();
    expect((await flow.callback("bob")).status).toBe(200);
    expect(flow.finishAuth).toHaveBeenCalledOnce();
    const maintainer = await flow.authorize("alice");
    const hop = await flow.app.fetch(
      new Request(maintainer.authorizationUrl, { headers: flow.headers("alice") }),
      undefined,
      flow.runtime("alice"),
    );
    expect(hop.status).toBe(302);
    expect(new URL(hop.headers.get("Location")!, BASE).pathname).toBe("/connectors/service");
    expect(flow.startAuth).toHaveBeenCalledOnce();
  });

  it("INV-4 INV-5: clerk refuses a pool member every step of shared auth", async () => {
    const flow = setup("clerk", "shared", { bobMember: true });
    expect((await flow.authorize("bob")).recovery).toBe("unavailable");
    const link = await flow.authorize("alice");
    const start = new URL(link.authorizationUrl);
    start.searchParams.set("start", "1");
    const refused = await flow.app.fetch(
      new Request(start, { headers: flow.headers("bob") }),
      undefined,
      flow.runtime("bob"),
    );
    expect(refused.status).toBe(403);
    expect(flow.startAuth).not.toHaveBeenCalled();
    expect((await flow.browser(link.authorizationUrl, "alice")).status).toBe(302);
    expect(flow.startAuth).toHaveBeenCalledOnce();
    expect((await flow.callback("bob")).status).toBe(400);
    expect(flow.finishAuth).not.toHaveBeenCalled();
    expect((await flow.callback("alice")).status).toBe(200);
    expect(flow.finishAuth).toHaveBeenCalledOnce();
  });

  it("INV-4: an unauthenticated visit without a Clerk sign-in page goes to the operator UI only when one is mounted", async () => {
    for (const ui of [true, false]) {
      const flow = setup("clerk", "personal", { ui, hostedSignIn: false, clerkFrontend: "http://clerk.example.test" });
      const link = await flow.authorize();
      const visit = await flow.app.fetch(new Request(link.authorizationUrl));
      if (ui) {
        expect(visit.status).toBe(302);
        const target = new URL(visit.headers.get("Location")!, BASE);
        expect([target.pathname, target.hash]).toEqual(["/connectors/service", "#auth"]);
        expect(target.searchParams.get("h")).toBe(new URL(link.authorizationUrl).searchParams.get("h"));
      } else {
        expect(visit.status).toBe(401);
      }
      expect(flow.startAuth).not.toHaveBeenCalled();
    }
  });

  it("INV-6: logs a failed start's checked state, never the message its connector returned", async () => {
    const warnings: string[] = [];
    const flow = setup("clerk", "personal", { ui: false, warnings });
    const link = await flow.authorize();
    flow.startAuth.mockImplementationOnce(
      async () => ({ state: "error", message: "downstream-refusal-text" }) as never,
    );
    const refused = await flow.browser(link.authorizationUrl, "alice");
    expect(refused.status).toBe(502);
    expect(warnings.join("\n")).toContain("OAuth start failed");
    expect(warnings.join("\n")).toContain('"state":"error"');
    expect(warnings.join("\n")).not.toContain("downstream-refusal-text");
  });

  it("clerk refuses connection without a signing key", async () => {
    const flow = setup("clerk", "personal", { vault: false });
    expect((await flow.authorize()).message).toContain("handoff signing key");
    expect((await flow.browser(`${BASE}/connect/service?h=anything`, "alice")).status).toBe(403);
    expect(flow.startAuth).not.toHaveBeenCalled();
  });
});

it("INV-4: behind Cloudflare Access, an unauthenticated Clerk visit keeps its refusal, with no sign-in page or operator UI hop", async () => {
  const flow = setup("clerk", "personal");
  const link = await flow.authorize();
  const visit = await flow.app.fetch(new Request(link.authorizationUrl), undefined, {
    waitUntil() {},
    access: { aud: "test-app", getIdentity: async () => undefined },
  });
  expect(visit.status).toBe(401);
  expect(visit.headers.get("Location")).toBeNull();
  expect(flow.startAuth).not.toHaveBeenCalled();
});

it("requires Clerk or Cloudflare Access rather than a machine bearer", async () => {
  const flow = setup("clerk", "shared", { interactive: false });
  const result = await flow.authorize();
  expect(result.message).toBe(
    "An interactive provider (Clerk or Cloudflare Access) is required to connect OAuth connectors.",
  );
  const response = await flow.browser(`${BASE}/connect/service?h=anything`);
  expect(response.status).toBe(403);
  expect(await response.text()).toContain(result.message);
  expect(flow.startAuth).not.toHaveBeenCalled();
});

it("returns an unauthenticated Clerk browser from hosted sign-in to the same connect link (ui true)", async () => {
  const flow = setup("clerk", "personal", { ui: true });
  const link = await flow.authorize();
  const response = await flow.browser(link.authorizationUrl);
  expect(response.status).toBe(302);
  const signin = new URL(response.headers.get("Location")!);
  expect(signin.origin).toBe("https://accounts.example");
  expect(signin.searchParams.get("redirect_url")).toBe(link.authorizationUrl);
  expect(flow.startAuth).not.toHaveBeenCalled();
});

it("serves local Clerk sign-in when no hosted page is configured (ui false)", async () => {
  const flow = setup("clerk", "personal", { hostedSignIn: false, ui: false });
  const link = await flow.authorize();
  const response = await flow.browser(link.authorizationUrl);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Content-Security-Policy")).toContain("script-src 'nonce-");
  const body = await response.text();
  expect(body).toContain("window.Clerk.mountSignIn");
  expect(body).toContain("forceRedirectUrl:");
  expect(body).toContain("/connect/service?h=");
  expect(body).not.toContain(AS);
  expect(flow.startAuth).not.toHaveBeenCalled();
});

describe("OAuth identity and signature boundaries", () => {
  it.each(["clerk", "access"] as const)(
    "INV-4: explicit header refusals stay 401 on %s connect and callback routes",
    async (provider) => {
      const flow = setup(provider, "personal");
      const { authorizationUrl } = await flow.authorize();
      const headers = [
        "",
        "Basic unknown",
        "Unknown unknown",
        "Bearer",
        "Bearer  malformed",
        "bearer invalid",
        "Bearer a, Bearer b",
      ];
      const challenge = provider === "clerk" ? "Bearer" : 'Bearer scope="openid email"';
      for (const authorization of headers) {
        const response = await flow.app.fetch(
          new Request(authorizationUrl, {
            headers: { Authorization: authorization, Cookie: "__session=alice" },
          }),
          undefined,
          flow.runtime("alice"),
        );
        expect(response.status).toBe(401);
        expect(response.headers.get("WWW-Authenticate")).toBe(challenge);
        expect(response.headers.has("location")).toBe(false);
      }
      expect(flow.startAuth).not.toHaveBeenCalled();
      const begun = await flow.browser(authorizationUrl, "alice");
      expect(begun.status).toBe(302);
      const state = new URL(begun.headers.get("Location")!).searchParams.get("state")!;
      for (const authorization of headers) {
        const response = await flow.app.fetch(
          new Request(`${BASE}/oauth/callback/service?code=code&state=${state}`, {
            headers: { Authorization: authorization, Cookie: "__session=alice" },
          }),
          undefined,
          flow.runtime("alice"),
        );
        expect(response.status).toBe(401);
        expect(response.headers.get("WWW-Authenticate")).toBe(challenge);
      }
      expect(flow.finishAuth).not.toHaveBeenCalled();
      expect((await flow.callback("alice")).status).toBe(200);
    },
  );

  it("refuses Access service identities for personal starts and callbacks", async () => {
    const flow = setup("access", "personal");
    const { authorizationUrl } = await flow.authorize();
    const pending = await flow.authorize();
    const begun = await flow.browser(pending.authorizationUrl, "alice");
    const state = new URL(begun.headers.get("Location")!).searchParams.get("state")!;
    for (const identity of [
      undefined,
      { common_name: "service" },
      { user_uuid: "alice", service_token_id: "service", service_token_status: true },
    ]) {
      const runtime = { waitUntil() {}, access: { aud: "test-app", getIdentity: async () => identity } };
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
        const headers = { "CF-Access-Client-Id": "service", "CF-Access-Client-Secret": "secret" };
        expect(
          (await flow.app.fetch(new Request(authorizationUrl, { method, headers }), undefined, runtime)).status,
        ).toBe(method === "GET" ? 403 : 405);
        expect(
          (
            await flow.app.fetch(
              new Request(`${BASE}/oauth/callback/service?code=code&state=${state}`, { method, headers }),
              undefined,
              runtime,
            )
          ).status,
        ).toBe(method === "GET" ? 400 : 405);
        expect(flow.finishAuth).not.toHaveBeenCalled();
      }
    }
    expect((await flow.callback("alice")).status).toBe(200);
  });

  it.each([
    ["clerk", "personal"],
    ["access", "shared"],
  ] as const)("INV-4: keeps agent tokens out of %s %s browser consent", async (provider, authScope) => {
    const { AccessTokenManager } = await import("../src/access-tokens.js");
    const storage = memoryStorage();
    const manager = new AccessTokenManager(storage, { agents: ["machine"] });
    const { token } = await manager.rotate("machine");
    let state = "";
    const startAuth = vi.fn(async (ctx) => {
      state = crypto.randomUUID();
      await ctx.storage.set("state", state);
      return { state: "auth_required" as const, authorizationUrl: `${AS}?state=${state}` };
    });
    const finishAuth = vi.fn(async () => {});
    const connector: Connector = {
      id: "service",
      authScope,
      listTools: async () => [],
      callTool: async () => null,
      startAuth,
      verifyState: async (candidate, ctx) => candidate === (await ctx.storage.get("state")),
      finishAuth,
    };
    const humanAuth =
      provider === "clerk" ? fakeClerkAuth({ token: "alice", userId: "alice" }) : cloudflareAccessAuth();
    const runtime = (human = false) =>
      provider === "access"
        ? {
            waitUntil() {},
            access: { aud: "test-app", getIdentity: async () => (human ? { user_uuid: "alice" } : undefined) },
          }
        : undefined;
    const app = createTestConnecta({
      connectors: [connector],
      auth: [humanAuth],
      agents: ["machine"],
      accessTokens: accessTokens(storage),
      maintainers: ["alice"],
      pools: { agents: { tools: ["service"], members: ["agent:machine"] } },
      storage,
      publicUrl: BASE,
      vault: encryptedCredentialVault(storage, TEST_VAULT_KEY),
      logger: "silent",
    });
    deployments.push(app);
    const rpc = await readJsonRpc(
      await mcpRpc(
        app,
        "tools/call",
        { name: "authorize_connector", arguments: { connector: "service" } },
        { token, agentPool: "agents" },
      ),
    );
    if (authScope === "personal") expect(rpc.result.content[0].text).toMatch(/^Unknown connector/);
    else expect(JSON.parse(rpc.result.content[0].text).recovery).toBe("unavailable");
    const humanRpc = await readJsonRpc(
      await app.fetch(
        mcpRpc(
          "tools/call",
          { name: "authorize_connector", arguments: { connector: "service" } },
          provider === "clerk" ? { token: "alice" } : {},
        ),
        undefined,
        runtime(true),
      ),
    );
    const link = JSON.parse(humanRpc.result.content[0].text).authorizationUrl;
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      const response = await app.fetch(
        new Request(link, { method, headers: { Authorization: `Bearer ${token}` } }),
        undefined,
        runtime(),
      );
      expect(response.status).toBe(method === "GET" ? 403 : 405);
    }
    expect(startAuth).not.toHaveBeenCalled();
    expect(
      (await app.fetch(new Request(link, { headers: { Cookie: "__session=alice" } }), undefined, runtime(true))).status,
    ).toBe(302);
    expect(startAuth).not.toHaveBeenCalled();
    expect(
      (
        await app.fetch(
          new Request(`${link}&start=1`, { headers: { Cookie: "__session=alice" } }),
          undefined,
          runtime(true),
        )
      ).status,
    ).toBe(302);
    const callback = `${BASE}/oauth/callback/service?code=code&state=${state}`;
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      const response = await app.fetch(
        new Request(callback, { method, headers: { Authorization: `Bearer ${token}` } }),
        undefined,
        runtime(),
      );
      expect(response.status).toBe(method === "GET" ? 400 : 405);
    }
    expect(finishAuth).not.toHaveBeenCalled();
    expect(
      (await app.fetch(new Request(callback, { headers: { Cookie: "__session=alice" } }), undefined, runtime(true)))
        .status,
    ).toBe(200);
  });

  it("binds signatures to payload bytes, deployment origin, and vault key", async () => {
    const flow = setup("clerk", "personal");
    const { authorizationUrl } = await operatorLink(flow);
    const original = new URL(authorizationUrl);
    const [version, payload, signature] = original.searchParams.get("h")!.split(".");
    expect(version).toBe("v3");
    const altered = new URL(original);
    altered.searchParams.set("h", `${version}.${payload}x.${signature}`);
    expect((await flow.browser(altered.href, "alice")).status).toBe(400);
    const crossOrigin = new URL(original);
    crossOrigin.hostname = "another-deployment.test";
    const withoutFixedOrigin = createTestConnecta({
      connectors: [flow.app.registry.getConnector("service")!],
      auth: fakeClerkAuth({ token: "alice", userId: "alice" }),
      vault: encryptedCredentialVault(memoryStorage(), TEST_VAULT_KEY),
      logger: "silent",
    });
    deployments.push(withoutFixedOrigin);
    expect(
      (await withoutFixedOrigin.fetch(new Request(crossOrigin, { headers: { Cookie: "__session=alice" } }))).status,
    ).toBe(400);
    const wrongKey = createTestConnecta({
      connectors: [flow.app.registry.getConnector("service")!],
      auth: fakeClerkAuth({ token: "alice", userId: "alice" }),
      publicUrl: BASE,
      vault: encryptedCredentialVault(memoryStorage(), btoa(String.fromCharCode(...new Uint8Array(32).fill(93)))),
      logger: "silent",
    });
    deployments.push(wrongKey);
    expect((await wrongKey.fetch(new Request(original, { headers: { Cookie: "__session=alice" } }))).status).toBe(400);
    expect(flow.startAuth).not.toHaveBeenCalled();
    expect((await flow.browser(original.href, "alice")).status).toBe(302);
  });
});

describe("connections managed from a trusted app origin", () => {
  const APP = "https://app.example.test";
  const PAGE = `${APP}/team/connections?view=mine`;
  const fromApp = (user: string, method = "GET", origin = APP) => ({
    method,
    headers: { Origin: origin, Authorization: `Bearer ${user}` },
  });
  const connect = (returnTo?: string) =>
    `${BASE}/ui/oauth/service?mode=continue${returnTo === undefined ? "" : `&return_to=${encodeURIComponent(returnTo)}`}`;
  const appFlow = (authScope: "personal" | "shared" = "personal", options: Parameters<typeof setup>[2] = {}) =>
    setup("clerk", authScope, { bobMember: true, appOrigins: [APP], ...options });
  const started = async (flow: ReturnType<typeof setup>, user = "bob") => {
    const response = await flow.app.fetch(new Request(connect(PAGE), fromApp(user, "POST")));
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(APP);
    return ((await response.json()) as { authorizationUrl: string }).authorizationUrl;
  };
  const landing = (response: Response) => {
    expect(response.status).toBe(303);
    const url = new URL(response.headers.get("Location")!);
    return { page: `${url.origin}${url.pathname}`, ...Object.fromEntries(url.searchParams) };
  };
  const landed = (result: string) => ({
    page: `${APP}/team/connections`,
    view: "mine",
    connection: "service",
    connection_result: result,
  });

  it.each(["bob", "alice"])("lists, connects and returns %s to the app that asked", async (user) => {
    const flow = appFlow();
    const listed = await flow.app.fetch(new Request(`${BASE}/ui/api/connections`, fromApp(user)));
    expect(listed.headers.get("Access-Control-Allow-Origin")).toBe(APP);
    expect(listed.headers.get("Vary")).toContain("Origin");
    expect(await listed.json()).toMatchObject({
      schemaVersion: 1,
      connectors: [
        {
          id: "service",
          authScope: "personal",
          connection: { state: "auth_required" },
          manage: { kind: "oauth", actions: ["connect", "restart", "disconnect"] },
        },
      ],
    });
    const begun = await flow.browser(await started(flow, user), user);
    expect(begun.headers.get("Location")).toContain(AS);
    expect(landing(await flow.callback(user))).toEqual(landed("connected"));
    expect(flow.finishAuth).toHaveBeenCalledTimes(1);
    const removed = await flow.app.fetch(new Request(`${BASE}/ui/oauth/service`, fromApp(user, "DELETE")));
    expect(removed.status).toBe(204);
  });

  const mailbox = async () => {
    const account = await serviceAccount();
    return (id: string, subject: GoogleWorkspaceSubject, members?: Connector["members"]) =>
      gmail(id, {
        title: "Mail",
        purpose: "Mail",
        serviceAccount: account,
        subject,
        ...(members ? { members } : {}),
      });
  };
  const delegatedTo = async (flow: ReturnType<typeof setup>, user: string) => {
    const response = await flow.app.fetch(new Request(`${BASE}/ui/api/connections`, fromApp(user)));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { connectors: { id: string }[]; delegated: unknown };
    expect(body.connectors.map(({ id }) => id)).toEqual(["service"]);
    return body.delegated;
  };

  it("lists each person's own delegated Workspace account, and nothing they don't reach", async () => {
    const accounts: Record<string, string> = {
      alice: "alice@example.com",
      bob: " bob@example.com ",
      carol: "carol@example.com",
    };
    const mapped = await mailbox();
    const only = (id: string) => [{ namespace: "https://clerk.example.test", id }];
    const own: GoogleWorkspaceSubject = ({ principal }) => accounts[principal!.id];
    const flow = appFlow("personal", {
      colleagues: ["carol"],
      beside: [
        mapped("mail", own),
        mapped("fixed", "shared@example.com"),
        mapped("team_mail", (person) => (person.principal!.id === "alice" ? undefined : own(person, {}))),
        mapped("alices", own, only("alice")),
        mapped("bobs", own, only("bob")),
        mapped("unpooled_mail", own),
      ],
    });
    const outbound = vi.spyOn(globalThis, "fetch");
    const reached = (account: string, ids: string[]) => ids.map((id) => ({ id, title: "Mail", account }));
    const [bob, carol, alice] = await Promise.all(["bob", "carol", "alice"].map((user) => delegatedTo(flow, user)));
    expect(bob).toEqual(reached("bob@example.com", ["mail", "bobs", "team_mail"]));
    expect(carol).toEqual(reached("carol@example.com", ["mail", "team_mail"]));
    expect(alice).toEqual(reached("alice@example.com", ["mail", "alices", "unpooled_mail"]));
    expect(outbound).not.toHaveBeenCalled();
    outbound.mockRestore();
  });

  it("leaves out a Workspace account whose mapping fails, hangs or answers with anything but an address", async () => {
    const mapped = await mailbox();
    const hanging = vi.fn((_person: unknown, _context: { signal?: AbortSignal }) => new Promise<undefined>(() => {}));
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const warnings: string[] = [];
    const flow = appFlow("personal", {
      warnings,
      probeTimeoutMs: 50,
      beside: [
        mapped("mail", () => "bob@example.com"),
        mapped("unmapped", () => undefined),
        mapped("invalid", () => "not an address"),
        mapped("boxed", (() => new String("alice@example.com")) as unknown as GoogleWorkspaceSubject),
        mapped("broken", () => {
          throw new Error("directory down: private detail");
        }),
        mapped("hostile", () => {
          throw revoked.proxy;
        }),
        ...Array.from({ length: 9 }, (_, index) => mapped(`hanging_${index}`, hanging)),
      ],
    });
    expect(await delegatedTo(flow, "bob")).toEqual([{ id: "mail", title: "Mail", account: "bob@example.com" }]);
    expect(hanging).toHaveBeenCalledOnce();
    expect(hanging.mock.calls[0]![1].signal!.aborted).toBe(true);
    for (const id of ["broken", "hostile", "hanging_0", "hanging_8"]) expect(warnings.join()).toContain(`"${id}"`);
    expect(warnings.join()).not.toMatch(/private detail|@example\.com/);
  });

  it("returns a declined consent, a failed exchange and a failed start to the app", async () => {
    const declined = appFlow("personal", { hooks: { consumeAuthError: async () => {} } });
    const begun = await declined.browser(await started(declined), "bob");
    const state = new URL(begun.headers.get("Location")!).searchParams.get("state")!;
    const refused = await declined.browser(`${BASE}/oauth/callback/service?error=access_denied&state=${state}`, "bob");
    expect(landing(refused)).toEqual(landed("denied"));

    const failed = appFlow();
    await failed.browser(await started(failed), "bob");
    failed.finishAuth.mockRejectedValueOnce(new Error("exchange refused"));
    expect(landing(await failed.callback("bob"))).toEqual(landed("exchange_failed"));

    const unstarted = appFlow();
    unstarted.startAuth.mockRejectedValueOnce(new Error("provider down"));
    expect(landing(await unstarted.browser(await started(unstarted), "bob"))).toEqual(landed("start_failed"));
  });

  it("INV-4: never sends another person, or an unknown callback, to the app", async () => {
    const flow = appFlow();
    const link = await started(flow);
    expect((await flow.browser(link, "alice")).status).toBe(403);
    await flow.browser(link, "bob");
    expect((await flow.callback("alice")).status).toBe(400);
    expect((await flow.callback("bob", "forged")).status).toBe(400);
    expect(flow.finishAuth).not.toHaveBeenCalled();
  });

  it.each([
    "https://evil.example.test/",
    "https://app.example.test.evil.test/",
    `${APP}@evil.test/`,
    "javascript:alert(1)",
    "/team",
    `${APP}/#fragment`,
    `blob:${APP}/page`,
    `${APP}/${"a".repeat(1100)}`,
  ])("refuses to return to %s", async (returnTo) => {
    const response = await appFlow().app.fetch(new Request(connect(returnTo), fromApp("bob", "POST")));
    expect(response.status).toBe(400);
  });

  it("returns to the normalized form of an unencoded page", async () => {
    const flow = appFlow();
    const response = await flow.app.fetch(new Request(connect(APP), fromApp("bob", "POST")));
    const { authorizationUrl } = (await response.json()) as { authorizationUrl: string };
    await flow.browser(authorizationUrl, "bob");
    expect(landing(await flow.callback("bob"))).toMatchObject({ page: `${APP}/`, connection_result: "connected" });
  });

  it("keeps a flow restarted on Connecta's own page out of the app, though the provider reuses the state", async () => {
    const flow = appFlow();
    const startAuth = flow.startAuth.getMockImplementation()!;
    let pending: ReturnType<typeof startAuth> | undefined;
    flow.startAuth.mockImplementation((...args) => (pending ??= startAuth(...args)));
    const abandoned = await flow.browser(await started(flow), "bob");
    const own = await flow.app.fetch(new Request(connect(), fromApp("bob", "POST", BASE)));
    const again = await flow.browser(((await own.json()) as { authorizationUrl: string }).authorizationUrl, "bob");
    expect(again.headers.get("Location")).toBe(abandoned.headers.get("Location"));
    const finished = await flow.callback("bob");
    expect(finished.status).toBe(200);
    expect(finished.headers.get("Location")).toBeNull();
  });

  it("INV-4: another person's start never moves where someone lands, though the provider reuses the state", async () => {
    const flow = appFlow();
    const startAuth = flow.startAuth.getMockImplementation()!;
    let pending: ReturnType<typeof startAuth> | undefined;
    flow.startAuth.mockImplementation((...args) => (pending ??= startAuth(...args)));
    await flow.browser(await started(flow), "bob");
    const other = await flow.app.fetch(new Request(connect(`${APP}/someone-else`), fromApp("alice", "POST")));
    const { authorizationUrl } = (await other.json()) as { authorizationUrl: string };
    await flow.browser(authorizationUrl, "alice");
    expect(landing(await flow.callback("bob"))).toMatchObject({ page: `${APP}/team/connections` });
  });

  it("never touches the return page's storage when no app is trusted", async () => {
    const flow = setup("clerk", "personal", { bobMember: true });
    const get = flow.storage.get.bind(flow.storage);
    vi.spyOn(flow.storage, "get").mockImplementation(async (key) => {
      if (key.includes("oauth-return:")) throw new Error("return page storage is down");
      return get(key);
    });
    const own = await flow.app.fetch(new Request(connect(), fromApp("bob", "POST", BASE)));
    await flow.browser(((await own.json()) as { authorizationUrl: string }).authorizationUrl, "bob");
    expect((await flow.callback("bob")).status).toBe(200);
    expect(flow.finishAuth).toHaveBeenCalledTimes(1);
  });

  it("refuses a return page to Connecta's own pages and a link whose app is no longer trusted", async () => {
    const flow = appFlow();
    const own = await flow.app.fetch(new Request(connect(PAGE), fromApp("bob", "POST", BASE)));
    expect(own.status).toBe(400);
    const link = await started(flow);
    const removed = setup("clerk", "personal", { bobMember: true });
    expect((await removed.browser(link, "bob")).status).toBe(400);
  });

  it("INV-4: an app reaches no shared connection, not even a maintainer's", async () => {
    const flow = appFlow("shared");
    const listed = await flow.app.fetch(new Request(`${BASE}/ui/api/connections`, fromApp("alice")));
    expect(await listed.json()).toMatchObject({ connectors: [], shared: [] });
    for (const method of ["POST", "DELETE"]) {
      const response = await flow.app.fetch(new Request(`${BASE}/ui/oauth/service`, fromApp("alice", method)));
      expect(response.status, method).toBe(403);
    }
  });

  const staffFlow = (options: Parameters<typeof setup>[2] = {}) =>
    appFlow("shared", { sharedAppOrigins: [APP], ...options });

  it("lets a maintainer list, connect, return from and disconnect a shared connection in a staff app", async () => {
    const flow = staffFlow({
      beside: [
        { id: "configured", kind: "api", authScope: "shared", listTools: async () => [], callTool: async () => null },
        {
          id: "unfinished",
          kind: "api",
          authScope: "shared",
          listTools: async () => [],
          callTool: async () => null,
          startAuth: async () => ({ state: "auth_required" }),
        },
      ],
    });
    const listed = await flow.app.fetch(new Request(`${BASE}/ui/api/connections`, fromApp("alice")));
    expect(await listed.json()).toMatchObject({
      connectors: [],
      shared: [
        {
          id: "service",
          authScope: "shared",
          connection: { state: "auth_required", problem: "oauth_required" },
          manage: { kind: "oauth", actions: ["connect", "restart", "disconnect"] },
        },
      ],
    });
    const begun = await flow.browser(await started(flow, "alice"), "alice");
    expect(begun.headers.get("Location")).toContain(AS);
    expect(landing(await flow.callback("alice"))).toEqual(landed("connected"));
    expect(flow.finishAuth).toHaveBeenCalledTimes(1);
    const removed = await flow.app.fetch(new Request(`${BASE}/ui/oauth/service`, fromApp("alice", "DELETE")));
    expect(removed.status).toBe(204);
  });

  it("INV-4: a staff app gives a member no shared connection, and another listed app gives a maintainer none", async () => {
    const other = "https://other.example.test";
    const flow = staffFlow({ appOrigins: [APP, other] });
    for (const [user, origin] of [
      ["bob", APP],
      ["alice", other],
    ] as const) {
      const listed = await flow.app.fetch(new Request(`${BASE}/ui/api/connections`, fromApp(user, "GET", origin)));
      expect(await listed.json(), user).toMatchObject({ connectors: [], shared: [] });
      for (const method of ["POST", "DELETE"]) {
        const response = await flow.app.fetch(new Request(`${BASE}/ui/oauth/service`, fromApp(user, method, origin)));
        expect(response.status, `${user} ${method}`).toBe(403);
      }
    }
    const link = await started(flow, "alice");
    expect((await flow.browser(link, "bob")).status).toBe(403);
    expect(flow.startAuth).not.toHaveBeenCalled();
  });

  const customProvider = (appOrigins: readonly string[]) => {
    const auth: InboundAuth = {
      kind: "custom",
      interactiveOperator: true,
      activityActorNamespace: "https://people.example.test",
      appOrigins,
      sharedAppOrigins: appOrigins,
      recognizesCredential: (request) => appRequestOrigin(request, appOrigins) !== undefined,
      authorize: async (request) =>
        appRequestOrigin(request, appOrigins) && request.headers.get("Authorization") === "Bearer app-token"
          ? { ok: true, userId: "alice" }
          : { ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) },
    };
    return createTestConnecta({
      connectors: [],
      auth,
      maintainers: [{ namespace: "https://people.example.test", id: "alice" }],
    });
  };

  it("INV-4: a custom provider's app token opens the connection routes and nothing else", async () => {
    const app = customProvider([APP]);
    const headers = { Origin: APP, Authorization: "Bearer app-token" };
    expect((await app.fetch(new Request(`${BASE}/ui/api/connections`, { headers }))).status).toBe(200);
    for (const path of ["/mcp", "/ui/api/config", "/ui/data"]) {
      const refused = await app.fetch(
        new Request(`${BASE}${path}`, { headers: { Authorization: headers.Authorization } }),
      );
      expect(refused.status, path).toBe(401);
      expect((await app.fetch(new Request(`${BASE}${path}`, { headers }))).status, path).not.toBe(200);
    }
  });

  it.each([["null"], ["*"], ["http://app.example.test"], [`${APP}/`], [APP, APP]])(
    "refuses a custom provider's app origins %s %s",
    (...origins) => {
      expect(() => customProvider(origins)).toThrow("appOrigins");
    },
  );

  it("refuses a shared app origin its provider does not list", () => {
    expect(() => staffFlow({ appOrigins: ["https://other.example.test"] })).toThrow("sharedAppOrigins");
  });

  it.each([
    { authScope: "personal" as const, staff: false, listed: "connectors" as const },
    { authScope: "shared" as const, staff: false, listed: undefined },
    { authScope: "shared" as const, staff: true, listed: "shared" as const },
  ])(
    "INV-4: a maintainer's session on a $authScope credential, staff app $staff",
    async ({ authScope, staff, listed }) => {
      const flow = appFlow(authScope, {
        ...(staff ? { sharedAppOrigins: [APP] } : {}),
        hooks: { credential: { label: "Key" }, testCredential: async () => ({ ok: true }) },
      });
      const send = async (method: string, path = "", body?: unknown) => {
        const request = fromApp("alice", method);
        const response = await flow.app.fetch(
          new Request(`${BASE}/ui/credentials/service${path}`, {
            method,
            headers: { ...request.headers, "Content-Type": "application/json" },
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
        );
        return [response.status, response.status === 204 ? null : await response.json()];
      };
      const list = async () => {
        const response = await flow.app.fetch(new Request(`${BASE}/ui/api/connections`, fromApp("alice")));
        const { connectors, shared } = (await response.json()) as Record<"connectors" | "shared", object[]>;
        return { connectors, shared };
      };
      const offering = (...actions: string[]) => ({
        connectors: [],
        shared: [],
        ...(listed ? { [listed]: [{ id: "service", manage: { kind: "credential", testable: true, actions } }] } : {}),
      });
      const refused = [403, { error: "credential management is not permitted" }];
      expect(await list()).toMatchObject(offering("save"));
      expect(await send("PUT", "", { value: "app-credential-value", verify: "test" })).toMatchObject(
        listed ? [200, { saved: true }] : refused,
      );
      expect(await list()).toMatchObject(offering("save", "test", "clear"));
      expect(await send("POST", "/test")).toEqual(listed ? [200, { ok: true }] : refused);
      expect(await send("DELETE")).toEqual(listed ? [204, null] : refused);
      expect(await list()).toMatchObject(offering("save"));
    },
  );

  it("INV-4: an unlisted origin and a cookie session from the app change nothing", async () => {
    const flow = appFlow();
    const foreign = await flow.app.fetch(new Request(connect(), fromApp("bob", "POST", "https://evil.example.test")));
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const cookie = await flow.app.fetch(
      new Request(connect(), { method: "POST", headers: { Origin: APP, Cookie: "__session=bob" } }),
    );
    expect(cookie.status).toBe(403);
    const list = (headers: Record<string, string>) =>
      flow.app.fetch(new Request(`${BASE}/ui/api/connections`, { headers }));
    expect((await list({ Origin: APP, Cookie: "__session=bob" })).status).toBe(403);
    expect((await list({ Origin: "https://evil.example.test", Authorization: "Bearer bob" })).status).toBe(403);
    expect((await list({ Cookie: "__session=bob" })).status).toBe(200);
  });

  it("answers preflight and grants CORS on the connection routes only", async () => {
    const flow = appFlow();
    const preflight = (path: string, origin = APP) =>
      flow.app.fetch(new Request(`${BASE}${path}`, { method: "OPTIONS", headers: { Origin: origin } }));
    const allowed = await preflight("/ui/oauth/service");
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("Access-Control-Allow-Origin")).toBe(APP);
    expect(allowed.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    expect(
      (await preflight("/ui/oauth/service", "https://evil.example.test")).headers.get("Access-Control-Allow-Origin"),
    ).toBeNull();
    for (const path of ["/ui/api/config", "/ui/data", "/ui/access-tokens", "/ui/connectors/service"]) {
      const response = await flow.app.fetch(new Request(`${BASE}${path}`, fromApp("alice")));
      expect(response.headers.get("Access-Control-Allow-Origin"), path).toBeNull();
    }
  });
});
