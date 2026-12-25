import { ownStatus } from "../src/operator-record.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityReadPage, ToolCallActivityEvent } from "../src/activity.js";
import { activityHistory } from "../src/activity.js";
import { api } from "../src/connectors/api.js";
import {
  OPERATOR_UI_SCHEME_PATH as SCHEME_PATH,
  OPERATOR_UI_SCRIPT_PATH as SCRIPT_PATH,
} from "../src/operator-ui/generated.js";
import { responseCacheKeys } from "../src/storage/keys.js";
import { memoryStorage } from "../src/storage/memory.js";
import { withAbortableTimeout } from "../src/timeout.js";
import type { ConnectaBranding, Connector, ConnectorStatus, InboundAuth } from "../src/types.js";
import {
  droppedBrandingUrls,
  droppedThemeTokens,
  droppedUiAuthUrls,
  isSafeHttpUrl,
  notFoundResponse,
  renderPage,
  resolveBranding,
  type PageLayout,
} from "../src/branding.js";
import { PAGE_FONTS, TOKENS_CSS } from "../src/page-styles.js";
import { buildUiData, isSafeHttpsUrl, isSafeIconHref, operatorUi } from "../src/ui.js";
import { CONNECTA_VERSION } from "../src/version.js";
import { calcApi, fakeClerkAuth, makeDeployment } from "./fixtures/http.js";
import { connectRequest, oauthVault } from "./fixtures/oauth.js";
import { BASE, CLERK_OPTIONS, credentialRequest, makeCredentialConnecta, TOKEN } from "./fixtures/ui.js";
import { createTestConnecta, fetchTestUiDetails, makeRegistry, required } from "./helpers.js";
import { machineAuth } from "./helpers/machine-auth.js";
import { carries, recordingLogger, refusingStorage } from "./helpers/refusing-storage.js";

const CALC_OPTIONS = { title: "Calculator", inputSchema: "object" } as const;

function broken(): Connector {
  return {
    id: "broken",
    description: "Broken connector",
    async listTools() {
      throw new Error("boom");
    },
    async callTool() {
      throw new Error("boom");
    },
  };
}

function uiDeploymentConfig(extra: Connector[] = []) {
  return {
    connectors: [calcApi(CALC_OPTIONS), broken(), ...extra],
    auth: machineAuth(TOKEN),
    storage: memoryStorage(),
    publicUrl: BASE,
  };
}

function scriptSrcs(body: string): string[] {
  return (body.match(/<script[^>]*>/g) ?? [])
    .map((tag) => /\bsrc="([^"]*)"/.exec(tag)?.[1])
    .filter((src): src is string => src !== undefined);
}

describe("status UI", () => {
  it("keeps deployment and operator data out of every open shell", async () => {
    const c = createTestConnecta({
      connectors: [
        api("sentinel_connector", {
          description: "SENTINEL_CONNECTOR_DESCRIPTION",
          tools: [],
        }),
      ],
      auth: machineAuth(TOKEN, { subjectId: "SENTINEL_ACTOR" }),
      storage: memoryStorage(),
      publicUrl: BASE,
      deploymentInfo: { id: "SENTINEL_DEPLOYMENT" },
    });
    for (const path of ["/"]) {
      const body = await (await c.fetch(new Request(`${BASE}${path}`))).text();
      expect(body).not.toContain("sentinel_connector");
      expect(body).not.toContain("SENTINEL_CONNECTOR_DESCRIPTION");
      expect(body).not.toContain("SENTINEL_ACTOR");
      expect(body).not.toContain("SENTINEL_DEPLOYMENT");
    }
  });

  it("serves every favicon, a branded SVG carrying a script included, byte for byte under a sandboxing CSP and nosniff", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.domain)</script></svg>';
    const ico = new Uint8Array([0, 0, 1, 0, 1, 0]);
    const inert = (response: Response) => ({
      csp: response.headers.get("Content-Security-Policy"),
      sniff: response.headers.get("X-Content-Type-Options"),
    });
    const expected = { csp: "default-src 'none'; style-src 'unsafe-inline'; sandbox", sniff: "nosniff" };
    for (const branding of [undefined, { favicon: { svg, ico } }]) {
      const c = createTestConnecta({
        connectors: [],
        ui: operatorUi(branding ? { branding } : {}),
        publicUrl: BASE,
      });
      try {
        const icon = await c.fetch(new Request(`${BASE}/favicon.svg`));
        expect(inert(icon)).toEqual(expected);
        expect(icon.headers.get("Content-Type")).toBe("image/svg+xml");
        if (branding) expect(await icon.text()).toBe(svg);
        const legacy = await c.fetch(new Request(`${BASE}/favicon.ico`));
        expect(inert(legacy)).toEqual(expected);
        expect(legacy.headers.get("Content-Type")).toBe("image/x-icon");
        if (branding) expect(new Uint8Array(await legacy.arrayBuffer())).toEqual(ico);
      } finally {
        await c.close();
      }
    }
  });

  it("scopes Clerk CAPTCHA, images and workers to pages with a validated loader", async () => {
    const c = createTestConnecta({
      connectors: [calcApi(CALC_OPTIONS)],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage: memoryStorage(),
      publicUrl: BASE,
    });
    const res = await c.fetch(new Request(`${BASE}/`));
    const policy = res.headers.get("content-security-policy")!;
    expect(policy).toContain("script-src 'self' https://clerk.example.com https://challenges.cloudflare.com;");
    expect(policy).toContain("frame-src https://challenges.cloudflare.com");
    expect(policy).toContain("connect-src 'self' https://clerk.example.com;");
    expect(policy).toContain("img-src 'self' https://img.clerk.com;");
    expect(policy).toContain("worker-src 'self' blob:;");
    expect(policy.split(";")[0]).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
    const tags = (await res.text()).match(/<script[^>]*>/g) ?? [];
    const clerkTag = tags.find((tag) => tag.includes("data-clerk"));
    expect(clerkTag).not.toContain(" defer");
    expect(tags.every((tag) => !tag.includes("nonce="))).toBe(true);
  });

  it("/ui never fetches its sign-in loader from a non-https origin", async () => {
    for (const frontendApiUrl of [
      "javascript:alert(1)",
      "data:text/javascript,alert(1)",
      "http://clerk.example.com",
      "//clerk.example.com",
      "clerk.example.com",
    ]) {
      const c = createTestConnecta({
        connectors: [calcApi(CALC_OPTIONS)],
        auth: [machineAuth(TOKEN), fakeClerkAuth({ ...CLERK_OPTIONS, frontendApiUrl })],
        storage: memoryStorage(),
        publicUrl: BASE,
      });
      const res = await c.fetch(new Request(`${BASE}/`));
      const body = await res.text();
      expect(res.status).toBe(200);
      expect(scriptSrcs(body)).toEqual([SCHEME_PATH, SCRIPT_PATH]);
      expect(body).not.toContain("clerk.browser.js");
      expect(body).not.toContain(frontendApiUrl);
      expect(res.headers.get("content-security-policy")).not.toMatch(/cloudflare|clerk|blob:/);
    }
  });

  it("/ui never hands Clerk a non-https signInUrl/signUpUrl", async () => {
    for (const url of [
      "javascript:alert(1)",
      "data:text/plain,alert(1)",
      "http://accounts.example.com/sign-in",
      "//accounts.example.com/sign-in",
      "/sign-in",
    ]) {
      const c = createTestConnecta({
        connectors: [calcApi(CALC_OPTIONS)],
        auth: [machineAuth(TOKEN), fakeClerkAuth({ ...CLERK_OPTIONS, signInUrl: url, signUpUrl: url })],
        storage: memoryStorage(),
        publicUrl: BASE,
      });
      const res = await c.fetch(new Request(`${BASE}/`));
      const body = await res.text();
      expect(res.status).toBe(200);
      expect(body).toContain("clerk.browser.js");
      expect(body).not.toContain('"signInUrl"');
      expect(body).not.toContain('"signUpUrl"');
      expect(body).not.toContain(url);
    }
  });

  it("/ui/data names every declared pool to a maintainer, for its setup commands, and omits the list when none is declared", async () => {
    const pooled = createTestConnecta({
      connectors: [calcApi(CALC_OPTIONS)],
      auth: fakeClerkAuth(CLERK_OPTIONS),
      pools: { team: { tools: ["calc"], members: ["alice"] }, ops: { tools: ["calc.add"], members: ["bob"] } },
      storage: memoryStorage(),
      publicUrl: BASE,
    });
    const plain = makeDeployment(uiDeploymentConfig());
    try {
      const summary = async (app: typeof pooled, token: string) =>
        (await app.fetch(new Request(`${BASE}/ui/data`, { headers: { Authorization: `Bearer ${token}` } }))).json();
      expect(await summary(pooled, CLERK_OPTIONS.token)).toMatchObject({ pools: ["team", "ops"] });
      expect(await summary(plain, TOKEN)).not.toHaveProperty("pools");
    } finally {
      await pooled.close();
    }
  });

  it("/ui/data 401s without a token and includes WWW-Authenticate", async () => {
    const c = makeDeployment(uiDeploymentConfig());
    const res = await fetchTestUiDetails(c, new Request(`${BASE}/ui/data`));
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBeTruthy();
  });

  it("/ui/data with a machine token returns connectors with tools and isolates a broken one", async () => {
    const c = makeDeployment(uiDeploymentConfig());
    const res = await fetchTestUiDetails(
      c,
      new Request(`${BASE}/ui/data`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.serverInfo.name).toBe("connecta");
    expect(body.connectaVersion).toBe(CONNECTA_VERSION);
    expect(body.activityEnabled).toBe(false);
    expect(body.credentialManagement).toBe("requires_operator");

    const byId = Object.fromEntries(body.connectors.map((x: any) => [x.id, x]));
    expect(byId.calc.status).toBe("ok");
    expect(byId.calc.title).toBe("Calculator");
    expect(byId.calc.toolCount).toBe(1);
    expect(byId.calc.credential).toBeUndefined();
    expect(byId.calc.tools[0]).toMatchObject({
      name: "add",
      address: "calc.add",
      description: "Add two numbers",
    });

    expect(byId.broken.status).toBe("error");
    expect(byId.broken.tools).toEqual([]);
    expect(byId.broken.toolCount).toBe(0);
  });

  it("/ui/data exposes only the credential capability allowed for this identity", async () => {
    const { connecta } = makeCredentialConnecta();
    const bearer = (await (
      await fetchTestUiDetails(
        connecta,
        new Request(`${BASE}/ui/data`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        }),
      )
    ).json()) as any;
    expect(bearer.credentialManagement).toBe("requires_operator");
    expect(bearer.connectors[0].credential).toBeUndefined();

    const clerk = (await (
      await fetchTestUiDetails(
        connecta,
        new Request(`${BASE}/ui/data`, {
          headers: { Authorization: "Bearer clerk-token" },
        }),
      )
    ).json()) as any;
    expect(clerk.credentialManagement).toBe("available");
    expect(clerk.connectors[0].credential.label).toBe("API token");

    const withoutSlots = createTestConnecta({
      connectors: [calcApi(CALC_OPTIONS)],
      auth: [fakeClerkAuth(CLERK_OPTIONS)],
      storage: memoryStorage(),
      publicUrl: BASE,
    });
    const noSlots = (await (
      await fetchTestUiDetails(
        withoutSlots,
        new Request(`${BASE}/ui/data`, {
          headers: { Authorization: "Bearer clerk-token" },
        }),
      )
    ).json()) as any;
    expect(noSlots.credentialManagement).toBe("no_slots");
  });

  it("invalidates cached OAuth state when physical disconnect cleanup fails", async () => {
    const connector: Connector = {
      id: "oauth",
      kind: "mcp",
      async listTools() {
        return [];
      },
      async callTool() {
        return null;
      },
      async disconnectAuth() {
        throw new Error("provider cleanup failed");
      },
      async finishAuth() {},
      async verifyState() {
        return true;
      },
      async startAuth() {
        return { state: "auth_required" };
      },
    };
    const storage = memoryStorage();
    const connecta = createTestConnecta({
      connectors: [connector],
      auth: fakeClerkAuth(CLERK_OPTIONS),
      storage,
      vault: oauthVault(storage),
      publicUrl: BASE,
    });
    await storage.set(responseCacheKeys.generation("oauth"), "stale catalog");

    const disconnected = await credentialRequest(connecta, "/ui/oauth/oauth", { method: "DELETE" });

    expect(disconnected.status).toBe(500);
    await expect(disconnected.json()).resolves.toEqual({
      error: "OAuth disconnect failed",
    });
    expect(await storage.get(responseCacheKeys.generation("oauth"))).not.toBe("stale catalog");
  });

  it("answers OAuth management over a store that refuses every call with fixed text only", async () => {
    const marker = "backend-detail-91c4";
    const { storage, refuse } = refusingStorage(memoryStorage(), marker);
    const { logger, lines } = recordingLogger();
    const connector: Connector = {
      id: "oauth",
      kind: "mcp",
      async listTools() {
        return [];
      },
      async callTool() {
        return null;
      },
      async disconnectAuth(ctx) {
        await ctx.storage.delete("grant");
      },
      async finishAuth() {},
      async verifyState() {
        return true;
      },
      async startAuth() {
        return { state: "auth_required" };
      },
    };
    const connecta = createTestConnecta({
      connectors: [connector],
      auth: fakeClerkAuth(CLERK_OPTIONS),
      storage,
      vault: oauthVault(storage),
      publicUrl: BASE,
      logger,
    });
    try {
      refuse(true);
      const disconnected = await credentialRequest(connecta, "/ui/oauth/oauth", { method: "DELETE" });
      expect({ status: disconnected.status, body: await disconnected.text() }).toEqual({
        status: 500,
        body: '{"error":"OAuth disconnect failed"}',
      });
      expect(carries(disconnected.headers, marker)).toBe(false);
      const started = await credentialRequest(connecta, "/ui/oauth/oauth", { method: "POST" });
      expect(started.status).toBe(200);
      expect(carries(started.headers, marker)).toBe(false);
      expect(carries(await started.json(), marker)).toBe(false);
      expect(lines.filter(([event]) => event === "[connecta] OAuth disconnect failed")).toEqual([
        ["[connecta] OAuth disconnect failed", expect.objectContaining({ connector: "oauth" })],
      ]);
      expect(carries(lines, marker)).toBe(false);
    } finally {
      await connecta.close();
    }
  });

  it("keeps OAuth mutation same-origin, Clerk-only, and connector-scoped", async () => {
    const connector: Connector = {
      id: "oauth",
      kind: "mcp",
      async listTools() {
        return [];
      },
      async callTool() {
        return null;
      },
      async disconnectAuth() {},
      async finishAuth() {},
      async verifyState() {
        return true;
      },
      async startAuth() {
        return {
          state: "auth_required",
          authorizationUrl: "javascript:alert(1)",
        };
      },
    };
    const connecta = createTestConnecta({
      connectors: [connector],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage: memoryStorage(),
      vault: oauthVault(memoryStorage()),
      publicUrl: BASE,
    });

    const noOrigin = await connecta.fetch(
      new Request(`${BASE}/ui/oauth/oauth`, {
        method: "DELETE",
        headers: { Authorization: "Bearer clerk-token" },
      }),
    );
    expect(noOrigin.status).toBe(403);

    const bearer = await connecta.fetch(
      new Request(`${BASE}/ui/oauth/oauth`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${TOKEN}`, Origin: BASE },
      }),
    );
    expect(bearer.status).toBe(403);

    const unknown = await credentialRequest(connecta, "/ui/oauth/missing", { method: "DELETE" });
    expect(unknown.status).toBe(404);

    const options = await connecta.fetch(new Request(`${BASE}/ui/oauth/oauth`, { method: "OPTIONS" }));
    expect(options.status).toBe(405);
    expect(options.headers.get("access-control-allow-origin")).toBeNull();

    const restarted = await connectRequest(connecta, "/ui/oauth/oauth", { method: "POST" });
    expect(restarted.status).toBe(502);
    await expect(restarted.json()).resolves.toEqual({
      error: "OAuth authorization requires consent but no safe URL is available",
    });
  });

  it("closes OAuth mutation scopes and rejects connector error states", async () => {
    const closeScope = vi.fn(async () => {});
    const connector: Connector = {
      id: "oauth",
      kind: "mcp",
      async listTools() {
        return [];
      },
      async callTool() {
        return null;
      },
      async disconnectAuth() {},
      async finishAuth() {},
      async verifyState() {
        return true;
      },
      async startAuth() {
        return {
          state: "error",
          message: "downstream unavailable",
        };
      },
      closeScope,
    };
    const connecta = createTestConnecta({
      connectors: [connector],
      auth: fakeClerkAuth(CLERK_OPTIONS),
      storage: memoryStorage(),
      vault: oauthVault(memoryStorage()),
      publicUrl: BASE,
    });

    expect(
      (
        await credentialRequest(connecta, "/ui/oauth/oauth", {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect(closeScope).toHaveBeenCalledTimes(1);

    const restarted = await connectRequest(connecta, "/ui/oauth/oauth", { method: "POST" });
    expect(restarted.status).toBe(502);
    await expect(restarted.json()).resolves.toEqual({
      error: "OAuth authorization could not start",
    });
    expect(closeScope).toHaveBeenCalledTimes(2);

    const unsupported = await credentialRequest(connecta, "/ui/oauth/oauth", { method: "PUT" });
    expect(unsupported.status).toBe(405);
    expect(closeScope).toHaveBeenCalledTimes(2);
  });

  it("/ui/data bounds a never-settling scope teardown", async () => {
    let closes = 0;
    const connector: Connector = {
      id: "remote",
      kind: "mcp",
      description: "Remote service",
      async status() {
        return { state: "ok" };
      },
      async listTools() {
        return [{ name: "read", description: "Read records" }];
      },
      async callTool() {
        return null;
      },
      async closeScope() {
        closes++;
        await new Promise<never>(() => {});
      },
    };
    const c = createTestConnecta({
      connectors: [connector],
      auth: machineAuth(TOKEN),
      storage: memoryStorage(),
      publicUrl: BASE,
    });

    const res = await withAbortableTimeout(
      () =>
        fetchTestUiDetails(
          c,
          new Request(`${BASE}/ui/data`, {
            headers: { Authorization: `Bearer ${TOKEN}` },
          }),
        ),
      1_000,
      "/ui/data with hung teardown",
    );

    expect(res.status).toBe(200);
    expect(closes).toBe(1);
  });

  it("/ui/data waits for every sibling probe before teardown after a rejection", async () => {
    let slowStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      slowStarted = resolve;
    });
    let releaseSlow!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let slowFinished = false;
    let closedMidProbe = false;
    const rejecting: Connector = {
      id: "rejecting",
      description: "Rejecting connector",
      async status() {
        return { state: "ok" };
      },
      async listTools() {
        return [];
      },
      async callTool() {
        return null;
      },
    };
    const slow: Connector = {
      id: "slow",
      description: "Slow connector",
      async status() {
        slowStarted();
        await release;
        slowFinished = true;
        return { state: "ok" };
      },
      async listTools() {
        return [];
      },
      async callTool() {
        return null;
      },
      async closeScope() {
        if (!slowFinished) closedMidProbe = true;
      },
    };
    const registry = makeRegistry([rejecting, slow]);
    const credentialDriftFor = registry.credentialDriftFor.bind(registry);
    registry.credentialDriftFor = async (id) => {
      if (id === "rejecting") throw new Error("future unguarded rejection");
      return credentialDriftFor(id);
    };

    const loading = buildUiData(registry, BASE, {
      name: "connecta",
      version: "test",
    });
    await started;
    await Promise.resolve();
    expect(closedMidProbe).toBe(false);

    releaseSlow();
    const settled = await loading;
    expect(settled).toMatchObject({
      connectors: [
        { id: "rejecting", status: "error", problem: "connector_unavailable" },
        { id: "slow", status: "ok" },
      ],
    });
    expect(JSON.stringify(settled)).not.toContain("future unguarded rejection");
    expect(slowFinished).toBe(true);
    expect(closedMidProbe).toBe(false);
  });

  it("resolves activity ids only through their admitting provider namespace", async () => {
    const directoryA = vi.fn(async () => "Wrong Person");
    const directoryB = vi.fn(async () => "Right Person");
    const duplicateDirectoryB = vi.fn(async () => "Duplicate Resolver");
    const denied = () => ({
      ok: false as const,
      response: Response.json({ error: "unauthorized" }, { status: 401 }),
    });
    const providerA: InboundAuth = {
      kind: "oidc",
      interactiveOperator: true,
      activityActorNamespace: "https://id-a.example",
      activityActorLabel: directoryA,
      authorize: denied,
    };
    const providerB: InboundAuth = {
      kind: "oidc",
      interactiveOperator: true,
      activityActorNamespace: "https://id-b.example",
      activityActorLabel: directoryB,
      recognizesCredential: (request) => request.headers.get("authorization") === "Bearer operator",
      authorize(request) {
        return request.headers.get("authorization") === "Bearer operator" ? { ok: true, userId: "operator" } : denied();
      },
    };
    const providerBSecondGate: InboundAuth = {
      kind: "oidc",
      interactiveOperator: true,
      activityActorNamespace: "https://id-b.example",
      activityActorLabel: duplicateDirectoryB,
      authorize: denied,
    };
    const baseEvent: ToolCallActivityEvent = {
      schemaVersion: 1,
      id: "event-namespaced",
      occurredAt: "2026-07-23T12:00:00.000Z",
      requestId: "request",
      actor: {
        interactiveOperator: true,
        kind: "oidc",
        id: "local-user-1",
        namespace: "https://id-b.example",
        label: "Forged Stored Label",
      } as ToolCallActivityEvent["actor"],
      connectorId: "calc",
      toolName: "add",
      address: "calc.add",
      source: "call_tool",
      outcome: "success",
      durationMs: 1,
      attempts: 1,
      serverName: "connecta",
      serverVersion: "0.1.0",
    };
    const c = createTestConnecta({
      connectors: [calcApi(CALC_OPTIONS)],
      auth: [providerA, providerB, providerBSecondGate],
      maintainers: [{ namespace: "https://id-b.example", id: "operator" }],
      activity: activityHistory({
        store: {
          record() {},
          async list() {
            return {
              events: [
                baseEvent,
                {
                  ...baseEvent,
                  id: "event-legacy",
                  actor: {
                    interactiveOperator: true,
                    kind: "oidc",
                    id: "legacy-local-id",
                    label: "Forged Legacy Label",
                  } as ToolCallActivityEvent["actor"],
                },
              ],
            };
          },
        },
      }),
      publicUrl: BASE,
    });

    const response = await c.fetch(
      new Request(`${BASE}/ui/activity`, {
        headers: { Authorization: "Bearer operator" },
      }),
    );
    const page = (await response.json()) as ActivityReadPage;

    expect(required(page.events[0]).actor).toEqual({
      kind: "oidc",
      id: "local-user-1",
      namespace: "https://id-b.example",
      label: "Right Person",
    });
    expect(required(page.events[1]).actor).toEqual({
      kind: "oidc",
      id: "legacy-local-id",
    });
    expect(directoryA).not.toHaveBeenCalled();
    expect(directoryB).toHaveBeenCalledOnce();
    expect(duplicateDirectoryB).not.toHaveBeenCalled();
  });

  it("does not resolve legacy ids when any same-kind provider makes the directory ambiguous", async () => {
    const denied = () => ({
      ok: false as const,
      response: Response.json({ error: "unauthorized" }, { status: 401 }),
    });
    for (const ownerNamespace of ["https://id-a.example", undefined]) {
      const wrongDirectory = vi.fn(async () => "Wrong Person");
      const ownerWithoutResolver: InboundAuth = {
        interactiveOperator: true,
        kind: "oidc",
        ...(ownerNamespace ? { activityActorNamespace: ownerNamespace } : {}),
        authorize: denied,
      };
      const otherDirectory: InboundAuth = {
        interactiveOperator: true,
        kind: "oidc",
        activityActorNamespace: "https://id-b.example",
        activityActorLabel: wrongDirectory,
        recognizesCredential: (request) => request.headers.get("authorization") === "Bearer operator",
        authorize(request) {
          return request.headers.get("authorization") === "Bearer operator"
            ? { ok: true, userId: "operator" }
            : denied();
        },
      };
      const event: ToolCallActivityEvent = {
        schemaVersion: 1,
        id: "event-legacy",
        occurredAt: "2026-07-23T12:00:00.000Z",
        requestId: "request",
        actor: { kind: "oidc", id: "legacy-local-id" },
        connectorId: "calc",
        toolName: "add",
        address: "calc.add",
        source: "call_tool",
        outcome: "success",
        durationMs: 1,
        attempts: 1,
        serverName: "connecta",
        serverVersion: "0.1.0",
      };
      const c = createTestConnecta({
        connectors: [calcApi(CALC_OPTIONS)],
        auth: [ownerWithoutResolver, otherDirectory],
        maintainers: [{ namespace: "https://id-b.example", id: "operator" }],
        activity: activityHistory({
          store: {
            record() {},
            async list() {
              return { events: [event] };
            },
          },
        }),
        publicUrl: BASE,
      });

      const response = await c.fetch(
        new Request(`${BASE}/ui/activity`, {
          headers: { Authorization: "Bearer operator" },
        }),
      );
      const page = (await response.json()) as ActivityReadPage;

      expect(required(page.events[0]).actor).toEqual(event.actor);
      expect(wrongDirectory).not.toHaveBeenCalled();
    }
  });

  it("INV-7: bounds and aborts a custom activity-label resolver that never settles", async () => {
    vi.useFakeTimers();
    try {
      let enterResolver!: () => void;
      const resolverStarted = new Promise<void>((resolve) => {
        enterResolver = resolve;
      });
      let lookupSignal: AbortSignal | undefined;
      const resolveLabel = vi.fn((_id: string, signal?: AbortSignal) => {
        lookupSignal = signal;
        enterResolver();
        return new Promise<string | undefined>(() => {});
      });
      const auth: InboundAuth = {
        interactiveOperator: true,
        kind: "oidc",
        activityActorNamespace: "https://identity.example",
        activityActorLabel: resolveLabel,
        authorize: () => ({ ok: true, userId: "operator" }),
      };
      const event: ToolCallActivityEvent = {
        schemaVersion: 1,
        id: "event",
        occurredAt: "2026-07-23T12:00:00.000Z",
        requestId: "request",
        actor: {
          kind: "oidc",
          id: "local-user",
          namespace: "https://identity.example",
        },
        connectorId: "calc",
        toolName: "add",
        address: "calc.add",
        source: "call_tool",
        outcome: "success",
        durationMs: 1,
        attempts: 1,
        serverName: "connecta",
        serverVersion: "0.1.0",
      };
      const c = createTestConnecta({
        connectors: [calcApi(CALC_OPTIONS)],
        auth,
        activity: activityHistory({
          store: {
            record() {},
            async list() {
              return { events: [event] };
            },
          },
        }),
        maintainers: ["operator"],
        publicUrl: BASE,
      });

      const pending = c.fetch(
        new Request(`${BASE}/ui/activity`, {
          headers: { Authorization: "Bearer operator" },
        }),
      );
      await resolverStarted;
      expect(resolveLabel).toHaveBeenCalledExactlyOnceWith("local-user", expect.any(AbortSignal));
      await vi.advanceTimersByTimeAsync(1_500);
      const response = await pending;
      expect(lookupSignal?.aborted).toBe(true);
      const page = (await response.json()) as ActivityReadPage;
      expect(required(page.events[0]).actor).toEqual(event.actor);
    } finally {
      vi.useRealTimers();
    }
  });

  it("INV-6: /ui/data replaces connector-supplied catalog access with the current bounded observation", async () => {
    const hostile: Connector = {
      id: "hostile_status",
      description: "Hostile status seam",
      async status() {
        return {
          state: "ok",
          catalogAccess: {
            state: "stale",
            observedAt: "2026-08-13T12:00:00.000Z",
            payload: "exfiltrate-this",
          },
          arbitraryPayload: "exfiltrate-this-too",
        } as never;
      },
      async listTools() {
        return [];
      },
      async callTool() {
        return null;
      },
    };
    const c = makeDeployment(uiDeploymentConfig([hostile]));
    const res = await fetchTestUiDetails(
      c,
      new Request(`${BASE}/ui/data`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      }),
    );
    const body = (await res.json()) as any;
    const connector = body.connectors.find((candidate: any) => candidate.id === "hostile_status");

    expect(connector.catalogAccess).toEqual({ state: "fresh", observedAt: expect.any(String) });
    expect(connector.catalogAccess.observedAt).not.toBe("2026-08-13T12:00:00.000Z");
    expect(JSON.stringify(body)).not.toContain("exfiltrate-this");
  });

  it("INV-6: a status message reaches neither the payload nor the log, ok and per-caller rows log nothing, and a tool name outside the grammar is withheld with its address", async () => {
    const lines: string[] = [];
    const sink = (...args: unknown[]) => void lines.push(JSON.stringify(args));
    const connector = (id: string, status: ConnectorStatus, names: string[] = []) =>
      ({
        id,
        description: `${id} connector`,
        status: async () => status,
        listTools: async () => names.map((name) => ({ name, annotations: { readOnlyHint: true } })),
        callTool: async () => null,
      }) satisfies Connector;
    const registry = makeRegistry(
      [
        connector("failing", { state: "error", message: "SENTINEL-status-secret" }),
        connector("crm", { state: "ok" }, ["search", "SENTINEL bad name"]),
        connector("personal", { state: "per_caller" }),
      ],
      { logger: { debug: sink, info: sink, warn: sink, error: sink } },
    );
    const data = await buildUiData(registry, BASE, { name: "connecta", version: "test" });
    expect(JSON.stringify(data)).not.toContain("SENTINEL");
    expect(data.connectors.find((row) => row.id === "crm")?.tools.map((tool) => [tool.name, tool.address])).toEqual([
      ["search", "crm.search"],
      ["<withheld>", "crm.<withheld>"],
    ]);
    const statusLines = lines.filter((line) => line.includes("operator status"));
    expect(statusLines).toHaveLength(1);
    expect(statusLines[0]).toContain("failing");
    expect(lines.join("\n")).not.toContain("SENTINEL");
  });

  it("a read that throws where it should reject fails only its own row", async () => {
    const connector = (id: string): Connector => ({
      id,
      description: `${id} connector`,
      status: async () => ({ state: "ok" }),
      listTools: async () => [{ name: "search", annotations: { readOnlyHint: true } }],
      callTool: async () => null,
    });
    const registry = makeRegistry([connector("broken"), connector("crm")]);
    const withCatalogObservations = registry.withCatalogObservations.bind(registry);
    registry.withCatalogObservations = (id, ...rest) => {
      if (id === "broken" && rest.length === 2) throw new Error("SENTINEL-defect");
      return withCatalogObservations(id, ...rest);
    };
    const data = await buildUiData(registry, BASE, { name: "connecta", version: "test" });
    expect(data.connectors.map((row) => [row.id, row.status, row.problem ?? null, row.toolCount])).toEqual([
      ["broken", "error", "connector_unavailable", 0],
      ["crm", "ok", null, 1],
    ]);
    expect(JSON.stringify(data)).not.toContain("SENTINEL");
  });
});

describe("isSafeHttpsUrl", () => {
  it("rejects http, other schemes, relative values, and non-strings", () => {
    expect(isSafeHttpsUrl("http://clerk.x.test")).toBe(false);
    expect(isSafeHttpsUrl("http://localhost:3000")).toBe(false);
    expect(isSafeHttpsUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpsUrl("data:text/javascript,alert(1)")).toBe(false);
    expect(isSafeHttpsUrl("//clerk.x.test")).toBe(false);
    expect(isSafeHttpsUrl("/npm/clerk.js")).toBe(false);
    expect(isSafeHttpsUrl("")).toBe(false);
    expect(isSafeHttpsUrl(undefined)).toBe(false);
    expect(isSafeHttpsUrl(42)).toBe(false);
  });
});

describe("droppedThemeTokens", () => {
  it("keeps font names in any script and drops every CSS-escaping one", () => {
    for (const fontFamily of [
      "Söhne, system-ui, sans-serif",
      '"Söhne Breit", Inter',
      "'Noto Sans JP', 思源黑体",
      "Ｍ ＰＬＵＳ 1p",
      "Cafe\u0301 Sans",
    ]) {
      expect(droppedThemeTokens({ fontFamily, monoFamily: fontFamily })).toEqual([]);
    }
    for (const fontFamily of [
      "Söhne;}body{display:none",
      "Inter{",
      "Inter}",
      "url(https://evil.test/x)",
      "var(--accent)",
      "Söhne\\",
      "<style>",
      "@import x",
      "Inter*",
      "Inter/x",
      "Inter:x",
      "Inter;x",
      '"Söhne',
      "'Söhne\"",
      "Söhne\nInter",
      "Söhne\u00a0Inter",
      "Söhne\u200dInter",
      "Söhne\u2028Inter",
      "；Söhne",
      "1Söhne",
    ]) {
      expect(droppedThemeTokens({ fontFamily, monoFamily: fontFamily })).toEqual([
        "theme.fontFamily",
        "theme.monoFamily",
      ]);
    }
  });
});

describe("branding", () => {
  const page = (branding: unknown, layout: Partial<PageLayout> = {}) =>
    renderPage(branding as ConnectaBranding, { title: "T", uiMounted: false, body: "<main></main>", ...layout });
  const masthead = (html: string) => /<div class="mast-nav">([\s\S]*?)<\/div>/.exec(html)![1]!.trim();
  const themeBlock = (theme: unknown) => /<style>([\s\S]*)<\/style>/.exec(page({ theme }, { styles: "" }))![1]!;
  const tokens = (accent: string) =>
    Object.fromEntries(
      [...themeBlock({ accent }).matchAll(/--([\w-]+):([^;}]+)/g)].map(([, name, value]) => [name, value]),
    );
  const rgb = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const contrast = (a: number[], b: number[]) => {
    const luminance = (color: number[]) =>
      color
        .map((value) => value / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
        .reduce((sum, c, index) => sum + c * [0.2126, 0.7152, 0.0722][index]!, 0);
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };
  const mixed = (accent: string, share: number) => rgb(accent).map((c) => c * share + 255 * (1 - share));
  const hex = (color: number[]) => `#${color.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;
  const darkPalettes = () =>
    [...TOKENS_CSS.matchAll(/(?:html:not\(\[data-scheme=light\]\)|html\[data-scheme=dark\])\{(--bg:[^}]*)\}/g)].map(
      ([, palette]) => palette!,
    );

  it("reads a branding field that is not a string as unset, and renders the defaults without throwing", () => {
    const odd = {
      productName: 42,
      ownerName: {},
      productUrl: ["https://example.com"],
      ownerUrl: null,
      description: true,
      pageTitle: 7,
      favicon: { href: 9 },
      themeColor: 5,
      theme: { accent: 1, radius: "x", fontFamily: {}, monoFamily: [], colorScheme: 3 },
    };
    expect(resolveBranding(odd as never)).toEqual(resolveBranding(undefined));
    expect(page(odd)).toBe(page(undefined));
  });

  it("links the product and owner only to absolute http(s) URLs, owner first, and shows the product alone without an owner", () => {
    for (const [url, linked] of [
      ["https://example.com/p", true],
      ["http://example.com", true],
      ["javascript:alert(1)", false],
      ["data:text/html,x", false],
      ["/relative", false],
      ["//example.com", false],
    ] as const) {
      expect(masthead(page({ productName: "Acme", productUrl: url, ownerName: "Org", ownerUrl: url })), url).toBe(
        linked
          ? `<a class="brand navlink" href="${url}">Org</a>\n      <a class="product navlink" href="${url}">Acme</a>`
          : `<span class="brand">Org</span>\n      <span class="product">Acme</span>`,
      );
    }
    expect(
      masthead(page({ productName: "Acme", productUrl: "https://example.com", ownerUrl: "https://org.example" })),
    ).toBe('<a class="brand navlink" href="https://example.com">Acme</a>');
    expect(masthead(page({ productName: "Acme", ownerName: "Org", ownerUrl: "https://org.example" }))).toBe(
      '<a class="brand navlink" href="https://org.example">Org</a>\n      <span class="product">Acme</span>',
    );
    expect(isSafeHttpUrl("https://example.com")).toBe(true);
    for (const url of ["javascript:alert(1)", "/relative", "example.com", 42]) expect(isSafeHttpUrl(url)).toBe(false);
  });

  it("accepts an accent only as #rgb, #rgba, #rrggbb or #rrggbbaa", () => {
    for (const accent of ["#abc", "#ABCD", "#a1b2c3", "#a1b2c3d4", " #abc "])
      expect(droppedThemeTokens({ accent }), accent).toEqual([]);
    for (const accent of [
      "abc",
      "#ab",
      "#abcde",
      "#abcdefa",
      "#abcdef123",
      "#ggg",
      "red",
      "url(#abc)",
      "var(--accent)",
      "#abc}",
      "#abc;x",
      "rgb(0,0,0)",
    ])
      expect(droppedThemeTokens({ accent }), accent).toEqual(["theme.accent"]);
  });

  it("refuses an accent with anything before its hex digits", () => {
    for (const accent of ["}#abc", "url(x)#abc", "x;--accent:#abc", "</style>#abc", "#abc #abc"])
      expect(droppedThemeTokens({ accent }), accent).toEqual(["theme.accent"]);
  });

  it("escapes every branding value it renders, in text and in attributes", async () => {
    const marker = 'x"y<z>w&v';
    const escaped = "x&quot;y&lt;z&gt;w&amp;v";
    const branding = {
      productName: `P${marker}`,
      ownerName: `O${marker}`,
      productUrl: `https://example.com/p?q=${marker}`,
      ownerUrl: `https://example.com/o?q=${marker}`,
      description: `D${marker}`,
      themeColor: `C${marker}`,
      favicon: { href: `/icon.svg?q=${marker}` },
    };
    const html = page(branding, { title: `T${marker}`, skipTo: { id: `i${marker}`, label: `L${marker}` } });
    expect(html).not.toContain(marker);
    expect(html.split(escaped).length - 1).toBe(10);
    expect(masthead(page({ productName: `P${marker}`, ownerName: `O${marker}` }))).toBe(
      `<span class="brand">O${escaped}</span>\n      <span class="product">P${escaped}</span>`,
    );
    const notFound = await notFoundResponse(
      new Request("https://public.example/x", { headers: { Accept: "text/html" } }),
      {
        ui: { branding },
        publicUrl: "https://public.example",
      },
    ).text();
    expect(notFound).not.toContain(marker);
    expect(notFound).toContain(`Go to P${escaped}</a>`);
    expect(notFound).toContain(`ask whoever runs P${escaped}.`);
  });

  it("answers anything but a navigation with a plain Not Found", async () => {
    for (const accept of ["application/json, text/event-stream", "text/plain", "*/*", "application/xhtml+xml"]) {
      const response = notFoundResponse(new Request("https://public.example/x", { headers: { Accept: accept } }), {
        ui: { branding: {} },
      });
      expect(await response.text(), accept).toBe("Not Found");
    }
  });

  it("reads radius as a 0 to 999 pixel number, or one length in px, rem or em, a bare number of pixels, or 0", () => {
    const radius = (value: unknown) => /--radius:([^;}]*)/.exec(themeBlock({ radius: value }))?.[1];
    expect([0, 10, 999, 12.5].map(radius)).toEqual(["0px", "10px", "999px", "12.5px"]);
    expect([-1, 1000, Number.NaN, Number.POSITIVE_INFINITY].map(radius)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(["0", "10", "10px", "1.5rem", "2em", "999.999px", " 4px "].map(radius)).toEqual([
      "0",
      "10px",
      "10px",
      "1.5rem",
      "2em",
      "999.999px",
      "4px",
    ]);
    for (const value of ["1000px", "1.2345px", "-1px", "10%", "10 px", "10vh", "calc(1px)", "1px;x", ".5px", "1."])
      expect(radius(value), value).toBeUndefined();
    expect(droppedThemeTokens({ radius: "10%" })).toEqual(["theme.radius"]);
  });

  it("accepts a font list only as comma-separated names", () => {
    expect(droppedThemeTokens({ fontFamily: "Inter, Arial" })).toEqual([]);
    for (const fontFamily of ["Inter,,Arial", "Inter,", ",Inter", "Inter Arial; x"])
      expect(droppedThemeTokens({ fontFamily }), fontFamily).toEqual(["theme.fontFamily"]);
    const names = (count: number) => Array.from({ length: count }, (_, index) => `F${index}`).join(",");
    expect(droppedThemeTokens({ fontFamily: names(12) })).toEqual([]);
    expect(droppedThemeTokens({ fontFamily: names(13) })).toEqual(["theme.fontFamily"]);
    expect(droppedThemeTokens({ fontFamily: "A".repeat(200) })).toEqual([]);
    expect(droppedThemeTokens({ fontFamily: "A".repeat(201) })).toEqual(["theme.fontFamily"]);
  });

  it("puts the theme after the page's styles, and nothing when no theme token is set", () => {
    const styled = (theme: unknown) =>
      /<style>([\s\S]*)<\/style>/.exec(page({ theme }, { styles: "BASE", extraStyles: "EXTRA" }))![1];
    expect(styled({ accent: "#abc", radius: 4, fontFamily: "Inter", monoFamily: "Mono" })).toBe(
      `BASEEXTRA:root{--accent:#abc;--custom-on-accent:${tokens("#abc")["custom-on-accent"]};--custom-accent-text:${tokens("#abc")["custom-accent-text"]};--radius:4px;--sans:Inter;--mono:Mono}`,
    );
    expect(styled({ colorScheme: "dark", accent: "red" })).toBe("BASEEXTRA");
    expect(styled(undefined)).toBe("BASEEXTRA");
  });

  it("writes near-black or white on an accent's fill, whichever contrasts more", () => {
    for (const accent of ["#ffffff", "#ffcc00", "#7fd4ff"])
      expect(tokens(accent)["custom-on-accent"], accent).toBe("#0f0e1f");
    for (const accent of ["#000000", "#1a1a6e", "#c0392b"])
      expect(tokens(accent)["custom-on-accent"], accent).toBe("#ffffff");
  });

  it("mixes accent text for dark surfaces with white from 80% of the accent, only as far as 4.5:1 against the dark palette's #24221e", () => {
    const ground = rgb("#24221e");
    expect(tokens("#ffcc00")["custom-accent-text"]).toBe(hex(mixed("#ffcc00", 0.8)));
    const shares = Array.from({ length: 17 }, (_, step) => 0.8 - step * 0.05);
    for (const accent of ["#1a1a6e", "#5b2a86", "#c0392b", "#2d6a4f"]) {
      const text = tokens(accent)["custom-accent-text"]!;
      const reached = shares.findIndex((share) => contrast(mixed(accent, share), ground) >= 4.5);
      expect(reached, accent).toBeGreaterThan(0);
      expect(text, accent).toBe(hex(mixed(accent, shares[reached]!)));
      expect(contrast(mixed(accent, shares[reached - 1]!), ground), accent).toBeLessThan(4.5);
    }
    expect(darkPalettes()).toHaveLength(2);
    for (const palette of darkPalettes()) expect(palette).toContain("--hover: #24221e;");
  });

  it("reads a short accent's digits doubled and ignores its alpha for contrast", () => {
    const derived = (accent: string) => {
      const { accent: _accent, ...rest } = tokens(accent);
      return rest;
    };
    expect(derived("#abc")).toEqual(derived("#aabbcc"));
    expect(derived("#abc0")).toEqual(derived("#aabbcc"));
    expect(derived("#aabbcc00")).toEqual(derived("#aabbcc"));
    expect(derived("#abc")).not.toEqual(derived("#0a0b0c"));
  });

  it("sets the scheme attribute for light or dark and leaves it off for system, reading a trimmed scheme as applied", () => {
    const root = (theme: unknown) => /<html[^>]*>/.exec(page({ theme }))![0];
    expect(root({ colorScheme: "dark" })).toBe('<html lang="en" data-scheme="dark">');
    expect(root({ colorScheme: "light" })).toBe('<html lang="en" data-scheme="light">');
    expect(root({ colorScheme: " dark " })).toBe('<html lang="en" data-scheme="dark">');
    for (const colorScheme of ["system", "DARK", "sepia", undefined])
      expect(root({ colorScheme })).toBe('<html lang="en">');
    expect(droppedThemeTokens({ colorScheme: " dark " as never })).toEqual([]);
    expect(droppedThemeTokens({ colorScheme: "DARK" as never })).toEqual(["theme.colorScheme"]);
  });

  it("paints browser chrome with the configured theme color, or each scheme's top bar color", () => {
    const metas = (branding: unknown) => page(branding).match(/<meta name="theme-color"[^>]*>/g);
    expect(metas({ themeColor: " #123456 ", theme: { colorScheme: "dark" } })).toEqual([
      '<meta name="theme-color" content="#123456">',
    ]);
    expect(resolveBranding({ themeColor: " #123456 " }).themeColor).toBe("#123456");
    expect(resolveBranding({}).themeColor).toBe("#ffffff");
    expect(metas({ theme: { colorScheme: "dark" } })).toEqual(['<meta name="theme-color" content="#12110f">']);
    expect(metas({ theme: { colorScheme: "light" } })).toEqual(['<meta name="theme-color" content="#f6f4ef">']);
    expect(metas({})).toEqual([
      '<meta name="theme-color" content="#f6f4ef" media="(prefers-color-scheme: light)">',
      '<meta name="theme-color" content="#12110f" media="(prefers-color-scheme: dark)">',
    ]);
    expect(TOKENS_CSS).toMatch(/^:root\{[^}]*--bg: #f6f4ef;/);
    expect(darkPalettes()).toHaveLength(2);
    for (const palette of darkPalettes()) expect(palette).toMatch(/^--bg: #12110f;/);
  });

  it("resolves a root-relative icon against the origin that serves it, and leaves an absolute one", () => {
    const icons = (href: string | undefined, iconOrigin?: string) =>
      page(href ? { favicon: { href } } : {}, { uiMounted: true, ...(iconOrigin ? { iconOrigin } : {}) }).match(
        /<link rel="[^"]*icon"[^>]*>/g,
      );
    expect(icons("/brand/icon.svg", "https://public.example/base/")).toEqual([
      '<link rel="icon" href="https://public.example/brand/icon.svg" type="image/svg+xml">',
      '<link rel="shortcut icon" href="https://public.example/favicon.ico">',
    ]);
    expect(icons("https://cdn.example/icon.svg", "https://public.example")).toEqual([
      '<link rel="icon" href="https://cdn.example/icon.svg" type="image/svg+xml">',
      '<link rel="shortcut icon" href="https://public.example/favicon.ico">',
    ]);
    expect(icons(undefined)).toEqual([
      '<link rel="icon" href="/favicon.svg" type="image/svg+xml">',
      '<link rel="shortcut icon" href="/favicon.ico">',
    ]);
  });

  it("links the page fonts, root-relative, only where the operator UI serves them", () => {
    const mounted = page(undefined, { uiMounted: true });
    const sources = [...mounted.matchAll(/@font-face\{[^}]*src:url\("([^"]+)"\)/g)].map(([, source]) => source);
    expect(sources).toEqual(PAGE_FONTS.map((font) => font.path));
    for (const source of sources) expect(source).toMatch(/^\/ui\/assets\//);
    expect(page(undefined, { uiMounted: false })).not.toContain("@font-face");
  });

  it("answers an unserved page with the same bytes on any host, its icons and home link from the public origin", async () => {
    const html = { Accept: "text/html" };
    const opts = { ui: { branding: {} }, publicUrl: "https://public.example" };
    const own = await notFoundResponse(new Request("https://public.example/a", { headers: html }), opts).text();
    const other = await notFoundResponse(new Request("http://10.0.0.7:8787/b", { headers: html }), opts).text();
    expect(other).toBe(own);
    expect(own).toContain('<link rel="icon" href="https://public.example/favicon.svg" type="image/svg+xml">');
    expect(own).toContain('<a class="btn" href="https://public.example/">Go to Connecta</a>');
  });

  it("warns about a dropped URL or token only when the operator set it: any non-string counts, a blank does not", () => {
    expect(droppedBrandingUrls({ productUrl: 42 as never, ownerUrl: "  ", favicon: { href: "javascript:x" } })).toEqual(
      ["productUrl", "favicon.href"],
    );
    expect(droppedBrandingUrls({ productUrl: null as never, ownerUrl: "ftp://example.com" })).toEqual(["ownerUrl"]);
    expect(droppedBrandingUrls({ favicon: { href: " /icon.svg " } })).toEqual([]);
    expect(droppedThemeTokens({ accent: 0 as never, radius: "  ", fontFamily: false as never })).toEqual([
      "theme.accent",
      "theme.fontFamily",
    ]);
    const clerk = { kind: "clerk", publishableKey: "pk", frontendApiUrl: "https://clerk.example" } as const;
    expect(droppedUiAuthUrls({ ...clerk, signInUrl: 42 as never, signUpUrl: "  " })).toEqual(["uiAuth.signInUrl"]);
    expect(droppedUiAuthUrls({ ...clerk, signInUrl: null as never, signUpUrl: false as never })).toEqual([
      "uiAuth.signUpUrl",
    ]);
  });
});

describe("isSafeIconHref", () => {
  it("rejects relative-looking values that carry an authority", () => {
    expect(isSafeIconHref("//evil.test/icon.svg")).toBe(false);
    expect(isSafeIconHref("/\\evil.test/icon.svg")).toBe(false);
    expect(isSafeIconHref("/\t/evil.test/icon.svg")).toBe(false);
    expect(isSafeIconHref("\\\\evil.test/icon.svg")).toBe(false);
  });

  it("accepts an absolute http(s) icon or one path rooted at this origin, and nothing document-relative", () => {
    for (const href of ["/favicon.svg", "/brand/icon.svg", "https://cdn.example/icon.svg", "http://cdn.example/i.svg"])
      expect(isSafeIconHref(href), href).toBe(true);
    for (const href of ["icon.svg", "./icon.svg", "../icon.svg", "javascript:alert(1)", "", 42])
      expect(isSafeIconHref(href), String(href)).toBe(false);
  });

  it("rejects an authority that collides with the probe origin", () => {
    expect(isSafeIconHref("/\r/connecta.invalid/x")).toBe(false);
    expect(isSafeIconHref("//connecta.invalid/x.svg")).toBe(false);
    expect(isSafeIconHref("//CONNECTA.INVALID/x")).toBe(false);
    expect(isSafeIconHref("/\\connecta.invalid/x")).toBe(false);
    expect(isSafeIconHref("//connecta.invalid:443/x")).toBe(false);
    expect(isSafeIconHref("//user@connecta.invalid/x")).toBe(false);
    expect(isSafeIconHref("/\t/connecta.invalid/x")).toBe(false);
    expect(isSafeIconHref("/\n/connecta.invalid/x")).toBe(false);
  });
});

it("INV-7: detail scopes finish independently and carry complete schemas and catalog facts", async () => {
  let slowClosed = 0;
  let fastClosed = 0;
  const slow: Connector = {
    id: "slow",
    listTools: async () => [],
    callTool: async () => null,
    status: (ctx) =>
      new Promise((_resolve, reject) =>
        ctx.signal!.addEventListener("abort", () => reject(ctx.signal!.reason), { once: true }),
      ),
    closeScope: async () => {
      slowClosed++;
    },
  };
  const fast: Connector = {
    id: "fast",
    callTool: async () => null,
    status: async () => ownStatus({ state: "ok", registrationPath: "static" }),
    listTools: async () => [
      {
        name: "read",
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
        outputSchema: { type: "object", properties: { found: { type: "boolean" } } },
      },
    ],
    closeScope: async () => {
      fastClosed++;
    },
  };
  const app = createTestConnecta({ connectors: [slow, fast], discovery: { probeTimeoutMs: 100 }, logger: "silent" });
  try {
    const blocked = app.fetch(new Request(`${BASE}/ui/connectors/slow`));
    const response = await app.fetch(new Request(`${BASE}/ui/connectors/fast`));
    expect(response.status).toBe(200);
    const detail = (await response.json()) as { overlay: unknown };
    expect(detail.overlay).toMatchObject({
      id: "fast",
      status: "ok",
      auth: { registrationPath: "static" },
      tools: [
        {
          address: "fast.read",
          classification: "read",
          inputSchema: { properties: { id: { type: "string" } } },
          outputSchema: { properties: { found: { type: "boolean" } } },
        },
      ],
      lastCall: null,
    });
    expect(fastClosed).toBe(1);
    const failed = (await (await blocked).json()) as { status: string };
    expect(failed.status).toBe("error");
    expect(slowClosed).toBe(1);
    expect(fastClosed).toBe(1);
  } finally {
    await app.close();
  }
});

it("INV-6 INV-8 INV-10: answers a stored detail from the last live read at once, and lapses it on invalidation", async () => {
  let statuses = 0;
  const crm: Connector = {
    id: "crm",
    callTool: async () => null,
    status: async () => {
      statuses++;
      return ownStatus({ state: "ok" });
    },
    listTools: async () => [{ name: "read_contact", annotations: { readOnlyHint: true } }],
  };
  const storage = memoryStorage();
  const app = createTestConnecta({ connectors: [crm], storage, logger: "silent" });
  const read = async (query = "?observation=stored") =>
    (await (await app.fetch(new Request(`${BASE}/ui/connectors/crm${query}`))).json()) as {
      status: string;
      toolCount: number;
      tools: unknown[];
      observedAgeMs?: number;
      permissions?: unknown;
      overlay: { observedAgeMs?: number; tools: unknown[] };
    };
  try {
    const first = await read();
    expect(first.observedAgeMs).toBeUndefined();
    expect(statuses).toBe(1);
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => ++now);
    let stored: Awaited<ReturnType<typeof read>>;
    try {
      stored = await read();
    } finally {
      clock.mockRestore();
    }
    expect(statuses).toBe(1);
    expect(stored).toMatchObject({ status: "ok", toolCount: 1, permissions: { use: true } });
    expect(stored.observedAgeMs).toBeGreaterThanOrEqual(0);
    expect(stored.overlay.observedAgeMs).toBe(stored.observedAgeMs);
    expect(stored.overlay.tools).toEqual([]);
    const keys = (await storage.list("connector-health:v1:crm:")).filter((key) => key.endsWith(":status"));
    expect(keys).toHaveLength(1);
    expect(Object.keys(JSON.parse((await storage.get(keys[0]!))!)).sort()).toEqual([
      "generation",
      "observedAt",
      "state",
      "toolCount",
      "v",
    ]);
    expect((await read("")).observedAgeMs).toBeUndefined();
    expect(statuses).toBe(2);
    await storage.set(responseCacheKeys.generation("crm"), "rotated");
    expect((await read()).observedAgeMs).toBeUndefined();
    expect(statuses).toBe(3);
  } finally {
    await app.close();
  }
});

describe("stored operator status", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const counted = (overrides: Partial<Connector> = {}) => {
    const calls = { status: 0 };
    const connector: Connector = {
      id: "crm",
      callTool: async () => null,
      status: async () => {
        calls.status++;
        return ownStatus({ state: "ok" });
      },
      listTools: async () => [{ name: "read_contact", annotations: { readOnlyHint: true } }],
      ...overrides,
    };
    return { connector, calls };
  };
  const detail = async (
    app: ReturnType<typeof createTestConnecta>,
    init: RequestInit = {},
    query = "?observation=stored",
    id = "crm",
  ) =>
    (await (await app.fetch(new Request(`${BASE}/ui/connectors/${id}${query}`, init))).json()) as {
      status: string;
      problem?: string;
      toolCount: number;
      observedAgeMs?: number;
    };
  const statusKeys = async (storage: ReturnType<typeof memoryStorage>, id = "crm") =>
    (await storage.list(`connector-health:v1:${id}:`)).filter((key) => key.endsWith(":status"));

  it("records an authored static catalog's status, which still checks auth", async () => {
    const tools = [{ name: "read_contact", annotations: { readOnlyHint: true } }];
    const { connector, calls } = counted({ staticTools: tools, listTools: async () => tools });
    const storage = memoryStorage();
    const app = createTestConnecta({ connectors: [connector], storage, logger: "silent" });
    try {
      expect((await detail(app)).observedAgeMs).toBeUndefined();
      const stored = await detail(app);
      expect(calls.status).toBe(1);
      expect(stored).toMatchObject({ status: "ok", toolCount: 1 });
      expect(stored.observedAgeMs).toBeGreaterThanOrEqual(0);
      expect(await statusKeys(storage)).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("INV-10: shows a stored status for under 120 s, only from a well-formed record of the current generation", async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { connector, calls } = counted();
    const backing = memoryStorage();
    const expiries: unknown[] = [];
    const storage: typeof backing = {
      ...backing,
      set: async (key, value, opts) => {
        if (key.endsWith(":status")) expiries.push(opts?.expiresAtMs);
        return backing.set(key, value, opts);
      },
    };
    const app = createTestConnecta({ connectors: [connector], storage, logger: "silent" });
    try {
      expect((await detail(app)).observedAgeMs).toBeUndefined();
      expect(calls.status).toBe(1);
      expect(expiries).toEqual([now + 120_000]);
      const [key] = await statusKeys(backing);
      const record = JSON.parse((await backing.get(key!))!) as Record<string, unknown>;

      now += 119_999;
      expect(await detail(app)).toMatchObject({ status: "ok", toolCount: 1, observedAgeMs: 119_999 });
      expect(calls.status).toBe(1);
      await backing.set(key!, JSON.stringify(record));
      now += 1;
      expect((await detail(app)).observedAgeMs).toBeUndefined();
      expect(calls.status).toBe(2);

      const fresh = JSON.parse((await backing.get(key!))!) as Record<string, unknown>;
      await backing.set(key!, JSON.stringify({ ...fresh, state: "error", problem: "connector_timeout" }));
      expect(await detail(app)).toMatchObject({ status: "error", problem: "connector_timeout", observedAgeMs: 0 });
      expect(calls.status).toBe(2);
      const malformed = [
        JSON.stringify({ ...fresh, v: 2 }),
        JSON.stringify({ ...fresh, generation: "replaced" }),
        JSON.stringify({ ...fresh, state: "great" }),
        JSON.stringify({ ...fresh, problem: "private_problem" }),
        JSON.stringify({ ...fresh, toolCount: -1 }),
        JSON.stringify({ ...fresh, toolCount: 1.5 }),
        JSON.stringify({ ...fresh, observedAt: "soon" }),
        JSON.stringify({ ...fresh, observedAt: String(fresh.observedAt) }),
        "not json",
      ];
      for (const [index, value] of malformed.entries()) {
        await backing.set(key!, value);
        const answer = await detail(app);
        expect(answer.observedAgeMs, value).toBeUndefined();
        expect(answer.problem, value).toBeUndefined();
        expect(calls.status, value).toBe(3 + index);
      }
    } finally {
      await app.close();
    }
  });

  it("records a timeout the configured row deadline ended, and parks the next stored read on it", async () => {
    const { connector, calls } = counted({
      status: (ctx) => {
        calls.status++;
        return new Promise((_, reject) => ctx.signal?.addEventListener("abort", () => reject(ctx.signal!.reason)));
      },
    });
    const storage = memoryStorage();
    const app = createTestConnecta({
      connectors: [connector],
      storage,
      discovery: { probeTimeoutMs: 40 },
      logger: "silent",
    });
    try {
      expect(await detail(app)).toMatchObject({ status: "error", problem: "connector_timeout" });
      const stored = await detail(app);
      expect(calls.status).toBe(1);
      expect(stored).toMatchObject({ status: "error", problem: "connector_timeout" });
      expect(stored.observedAgeMs).toBeGreaterThanOrEqual(0);
    } finally {
      await app.close();
    }
  });

  const heldStatusWrites = () => {
    const backing = memoryStorage();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const writeStarted = new Promise<void>((resolve) => (started = resolve));
    const writes = { started: 0, pending: 0 };
    const storage: typeof backing = {
      ...backing,
      set: async (key, value, opts) => {
        if (!key.endsWith(":status")) return backing.set(key, value, opts);
        writes.started++;
        writes.pending++;
        started();
        try {
          await held;
          return await backing.set(key, value, opts);
        } finally {
          writes.pending--;
        }
      },
    };
    return { storage, backing, writes, writeStarted, release };
  };
  const hangingStatus = () => {
    let started!: () => void;
    const probing = new Promise<void>((resolve) => (started = resolve));
    const { connector } = counted({
      status: (ctx) => {
        started();
        return new Promise((_, reject) => ctx.signal?.addEventListener("abort", () => reject(ctx.signal!.reason)));
      },
    });
    return { connector, probing };
  };
  const settles = (promise: Promise<unknown>) => {
    const state = { settled: false };
    void promise.finally(() => (state.settled = true));
    return state;
  };
  const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("INV-7: starts no observation write for a read its caller abandoned before recording", async () => {
    const { connector, probing } = hangingStatus();
    const { storage, backing, writes } = heldStatusWrites();
    const app = createTestConnecta({ connectors: [connector], storage, logger: "silent" });
    try {
      const caller = new AbortController();
      const pending = app
        .fetch(new Request(`${BASE}/ui/connectors/crm`, { signal: caller.signal }))
        .catch(() => undefined);
      await probing;
      caller.abort(new Error("caller left"));
      await pending;
      await tick(100);
      expect(writes.started).toBe(0);
      expect(await statusKeys(backing)).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("INV-7: a timeout's observation write is awaited before the response, with no deadline of its own", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { connector, probing } = hangingStatus();
    const { storage, backing, writes, writeStarted, release } = heldStatusWrites();
    const app = createTestConnecta({
      connectors: [connector],
      storage,
      discovery: { probeTimeoutMs: 40 },
      logger: "silent",
    });
    try {
      const response = app.fetch(new Request(`${BASE}/ui/connectors/crm`));
      const state = settles(response);
      await probing;
      await vi.advanceTimersByTimeAsync(40);
      await writeStarted;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(state.settled).toBe(false);
      release();
      expect(((await (await response).json()) as { problem: string }).problem).toBe("connector_timeout");
      expect(writes.pending).toBe(0);
      expect(await statusKeys(backing)).toHaveLength(1);
    } finally {
      release();
      await app.close();
    }
  });

  it("INV-7: a caller who leaves during the observation write settles only after the write does", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { connector, probing } = hangingStatus();
    const { storage, backing, writes, writeStarted, release } = heldStatusWrites();
    const app = createTestConnecta({
      connectors: [connector],
      storage,
      discovery: { probeTimeoutMs: 40 },
      logger: "silent",
    });
    try {
      const caller = new AbortController();
      const response = app
        .fetch(new Request(`${BASE}/ui/connectors/crm`, { signal: caller.signal }))
        .catch(() => undefined);
      const state = settles(response);
      await probing;
      await vi.advanceTimersByTimeAsync(40);
      await writeStarted;
      caller.abort(new Error("caller left"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(state.settled).toBe(false);
      expect(writes.pending).toBe(1);
      release();
      await response;
      expect(writes.pending).toBe(0);
      expect(writes.started).toBe(1);
      expect(await statusKeys(backing)).toHaveLength(1);
    } finally {
      release();
      await app.close();
    }
  });

  it("INV-8: an invalidation during the probe leaves that read's observation under the generation it replaced", async () => {
    const probes = { count: 0 };
    let probing!: () => void;
    const started = new Promise<void>((resolve) => (probing = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { connector } = counted({
      status: async () => {
        probes.count++;
        if (probes.count === 1) {
          probing();
          await held;
        }
        return ownStatus({ state: "ok" });
      },
    });
    const storage = memoryStorage();
    const app = createTestConnecta({ connectors: [connector], storage, logger: "silent" });
    try {
      const first = detail(app);
      await started;
      await storage.set(responseCacheKeys.generation("crm"), "rotated");
      release();
      expect((await first).observedAgeMs).toBeUndefined();
      expect((await detail(app)).observedAgeMs).toBeUndefined();
      expect(probes.count).toBe(2);
    } finally {
      release();
      await app.close();
    }
  });

  it("INV-7: a caller who leaves during a live read's observation write settles only after the write does", async () => {
    const { connector } = counted({});
    const { storage, backing, writes, writeStarted, release } = heldStatusWrites();
    const app = createTestConnecta({ connectors: [connector], storage, logger: "silent" });
    try {
      const caller = new AbortController();
      const response = app
        .fetch(new Request(`${BASE}/ui/connectors/crm`, { signal: caller.signal }))
        .catch(() => undefined);
      const state = settles(response);
      await writeStarted;
      caller.abort(new Error("caller left"));
      await tick(100);
      expect(state.settled).toBe(false);
      expect(writes.pending).toBe(1);
      release();
      await response;
      expect(writes.pending).toBe(0);
      expect(writes.started).toBe(1);
      expect(await statusKeys(backing)).toHaveLength(1);
    } finally {
      release();
      await app.close();
    }
  });

  it("INV-4 INV-5: answers each viewer of a personal connector from that viewer's own observation", async () => {
    const states = ["ok", "credential_required"] as const;
    let probes = 0;
    const { connector } = counted({
      authScope: "personal",
      status: async () => ownStatus({ state: states[probes++]! }),
    });
    const app = createTestConnecta({
      connectors: [connector],
      storage: memoryStorage(),
      auth: [
        fakeClerkAuth({ token: "alice-token", userId: "user_alice" }),
        fakeClerkAuth({ token: "bob-token", userId: "user_bob" }),
      ],
      logger: "silent",
    });
    const as = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });
    try {
      const alice = await detail(app, as("alice-token"), "");
      const bob = await detail(app, as("bob-token"), "");
      expect(probes).toBe(2);
      expect(alice.status).not.toBe(bob.status);
      const aliceStored = await detail(app, as("alice-token"));
      const bobStored = await detail(app, as("bob-token"));
      expect(probes).toBe(2);
      expect(aliceStored.observedAgeMs).toBeGreaterThanOrEqual(0);
      expect(bobStored.observedAgeMs).toBeGreaterThanOrEqual(0);
      expect(aliceStored.status).toBe(alice.status);
      expect(bobStored.status).toBe(bob.status);
    } finally {
      await app.close();
    }
  });

  it("INV-4 INV-5: keeps one viewer's observation of a personal connector from another viewer", async () => {
    const { connector, calls } = counted({ authScope: "personal" });
    const storage = memoryStorage();
    const app = createTestConnecta({
      connectors: [connector],
      storage,
      auth: [
        fakeClerkAuth({ token: "alice-token", userId: "user_alice" }),
        fakeClerkAuth({ token: "bob-token", userId: "user_bob" }),
      ],
      logger: "silent",
    });
    const as = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });
    try {
      expect((await detail(app, as("alice-token"), "")).observedAgeMs).toBeUndefined();
      expect(calls.status).toBe(1);
      expect((await detail(app, as("bob-token"))).observedAgeMs).toBeUndefined();
      expect(calls.status).toBe(2);
      expect(await statusKeys(storage)).toHaveLength(2);
      expect((await detail(app, as("alice-token"))).observedAgeMs).toBeGreaterThanOrEqual(0);
      expect((await detail(app, as("bob-token"))).observedAgeMs).toBeGreaterThanOrEqual(0);
      expect(calls.status).toBe(2);
    } finally {
      await app.close();
    }
  });
});

it("leaves a path the operator UI does not own to the server, before any of its own routes run", async () => {
  const tokens = vi.fn(async () => new Response("tokens"));
  const context = { path: "/mcp", opts: { config: { accessTokens: { handle: tokens } } } };
  expect(await operatorUi().handle(context as never)).toBeNull();
  expect(tokens).not.toHaveBeenCalled();
});
