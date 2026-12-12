import { ConfigError } from "../src/config-schema.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { authenticate, authenticationSnapshot } from "../src/auth-admission.js";
import { cloudflareAccessAuth } from "../src/auth/cloudflare-access.js";
import { admitForwardableCredential, verifiedForwardedCredential } from "../src/forwarded-credential.js";
import { failureRecord } from "../src/operator-record.js";
import { operationView } from "../src/runtime/call.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { AuthResult, InboundAuthRuntimeContext } from "../src/types.js";
import { makeDeployment, mcpRpc } from "./fixtures/http.js";
import { connectorContext } from "./fixtures/misc.js";
import { oauthVault } from "./fixtures/oauth.js";

const BASE = "https://connecta.test";
const request = new Request(`${BASE}/mcp`);

function runtime(identity?: Record<string, unknown>): InboundAuthRuntimeContext {
  return {
    access: {
      aud: "access-app",
      getIdentity: async () => identity,
    },
  };
}

function forwarded(result: AuthResult) {
  const reference = { namespace: "cloudflare-access", id: "operator-1" };
  const identity = { actor: { kind: "cloudflare-access", ...reference }, principal: reference, interactive: true };
  admitForwardableCredential(identity, result);
  const ctx = operationView(connectorContext(), { identity, authenticated: true });
  return verifiedForwardedCredential(ctx, "cloudflare-access");
}

function workerRuntime(identity?: Record<string, unknown>) {
  return {
    ...runtime(identity),
    waitUntil() {},
  };
}

describe("cloudflareAccessAuth", () => {
  it.each(["/ui/connectors/calc", "/ui/api/config", "/mcp"])(
    "fails retryably before connector work when the first %s request has an assertion but no Access context",
    async (path) => {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const deployment = makeDeployment({ auth: cloudflareAccessAuth(), maintainers: ["operator-1"], logger });
      const listTools = vi.spyOn(deployment.registry.getConnector("calc")!, "listTools");
      const request = () => {
        const value = path === "/mcp" ? mcpRpc("tools/list", {}) : new Request(`${BASE}${path}`);
        value.headers.set("Cf-Access-Jwt-Assertion", "untrusted-assertion-must-not-be-logged");
        return value;
      };
      try {
        const first = await deployment.fetch(request(), undefined, { waitUntil() {} });
        expect(first.status).toBe(503);
        expect(first.headers.get("Retry-After")).toBe("1");
        expect(first.headers.get("Cache-Control")).toBe("no-store");
        expect(first.headers.has("WWW-Authenticate")).toBe(false);
        await expect(first.json()).resolves.toMatchObject({ problem: "access_context_unavailable" });
        expect(listTools).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith("[connecta] Cloudflare Access verification unavailable", {
          reason: "access_context_unavailable",
          accessContext: false,
          authorizationHeader: "absent",
        });

        const next = await deployment.fetch(request(), undefined, workerRuntime({ user_uuid: "operator-1" }));
        expect(next.status).toBe(200);
        await next.body?.cancel();
        const missingAgain = await deployment.fetch(request(), undefined, { waitUntil() {} });
        expect(missingAgain.status).toBe(503);
      } finally {
        listTools.mockRestore();
        await deployment.close();
      }
    },
  );

  it("does not treat an assertion header as verified identity or fall back while its context is unavailable", async () => {
    const fallback = vi.fn(() => ({ ok: true as const, userId: "operator-1" }));
    const deployment = makeDeployment({
      auth: [{ kind: "fallback", authorize: fallback }, cloudflareAccessAuth()],
      maintainers: [{ namespace: "cloudflare-access", id: "operator-1" }],
      logger: "silent",
    });
    try {
      const response = await deployment.fetch(
        new Request(`${BASE}/ui/data`, { headers: { "Cf-Access-Jwt-Assertion": "forged" } }),
      );
      expect(response.status).toBe(503);
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      await deployment.close();
    }
  });

  it("admits the first request of a fresh instance with trusted context without consulting caller assertions", async () => {
    const deployment = makeDeployment({ auth: cloudflareAccessAuth(), maintainers: ["operator-1"], logger: "silent" });
    try {
      const response = await deployment.fetch(
        new Request(`${BASE}/ui/connectors/calc`, { headers: { "Cf-Access-Jwt-Assertion": "not-a-jwt" } }),
        undefined,
        workerRuntime({ user_uuid: "operator-1" }),
      );
      expect(response.status).toBe(200);
    } finally {
      await deployment.close();
    }
  });

  it.each(["/ui/data", "/ui/api/config", "/ui/connectors/calc", "/ui/oauth/calc"])(
    "logs classified facts once for every operator 401 at %s without reading provider text",
    async (path) => {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const deployment = makeDeployment({
        auth: {
          kind: "fixture",
          interactiveOperator: true,
          authorize: () => ({
            ok: false,
            response: Response.json({ error: "provider-secret", code: "secret-code" }, { status: 401 }),
          }),
        },
        maintainers: [{ namespace: "fixture", id: "operator-1" }],
        logger,
      });
      try {
        for (const [authorization, kind] of [
          [undefined, "absent"],
          ["Bearer secret-token", "bearer"],
          ["Basic secret-credentials", "invalid"],
        ] as const) {
          logger.warn.mockClear();
          const headers = {
            Origin: BASE,
            Cookie: "secret-cookie",
            ...(authorization ? { Authorization: authorization } : {}),
          };
          const response = await deployment.fetch(
            new Request(`${BASE}${path}?secret=query`, { method: path.includes("/oauth/") ? "POST" : "GET", headers }),
            undefined,
            workerRuntime({ user_uuid: "secret-user", email: "secret@example.com" }),
          );
          expect(response.status).toBe(401);
          expect(logger.warn.mock.calls).toEqual([
            [
              "[connecta] operator_refused",
              {
                reason: kind === "invalid" ? "authorization_header_invalid" : "authentication_failed",
                accessContext: true,
                authorizationHeader: kind,
              },
            ],
          ]);
        }
      } finally {
        await deployment.close();
      }
    },
  );

  it("uses the trusted Worker identity as ambient operator auth", async () => {
    const auth = cloudflareAccessAuth();
    expect(auth).toMatchObject({
      kind: "cloudflare-access",
      interactiveOperator: true,
      uiAuth: { kind: "cloudflare-access" },
    });
    await expect(
      auth.authorize(request, BASE, runtime({ user_uuid: "user-123", email: "ada@example.com" })),
    ).resolves.toEqual({
      ok: true,
      userId: "user-123",
      subjectId: "user-123",
    });
  });

  it("INV-4: refuses Access service identities; machines need cta_ tokens", async () => {
    for (const identity of [
      undefined,
      { common_name: "service-client-id.access" },
      { service_token_id: "service-id" },
      { user_uuid: "human", service_token_status: true },
    ]) {
      const result = await cloudflareAccessAuth().authorize(request, BASE, runtime(identity));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.response.status).toBe(403);
    }
  });

  it("INV-7: disposes each RPC identity result once, admitted or refused, despite a failed disposer", async () => {
    for (const [identity, ok] of [
      [{ user_uuid: "user-123" }, true],
      [{ user_uuid: "human", service_token_status: true }, false],
    ] as const) {
      for (const fails of [false, true]) {
        const dispose = vi.fn(() => {
          if (fails) throw new Error("broken identity disposer");
        });
        const result = await cloudflareAccessAuth().authorize(request, BASE, {
          access: {
            aud: "access-app",
            getIdentity: async () => Object.defineProperty({ ...identity }, Symbol.dispose, { value: dispose }),
          },
        });
        expect(result.ok).toBe(ok);
        if (result.ok) expect(result).toMatchObject({ userId: "user-123" });
        else expect(result.response.status).toBe(403);
        expect(dispose).toHaveBeenCalledOnce();
      }
    }
  });

  it.each(["valid", "expired"])(
    "INV-4: refuses %s caller JWTs without edge-validated context on Node and Workers",
    async (verdict) => {
      const header = btoa(JSON.stringify({ alg: "none" }));
      const payload = btoa(
        JSON.stringify({
          sub: "human",
          aud: "access-app",
          exp: verdict === "expired" ? 1 : 9999999999,
        }),
      );
      const jwt = `${header}.${payload}.signature`;
      const fetcher = vi.spyOn(globalThis, "fetch");
      const result = await cloudflareAccessAuth().authorize(
        new Request(`${BASE}/mcp`, { headers: { "Cf-Access-Jwt-Assertion": jwt, Authorization: `Bearer ${jwt}` } }),
        BASE,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.response.status).toBe(401);
        expect(result.response.headers.get("WWW-Authenticate")).toBe('Bearer scope="openid email"');
      }
      expect(fetcher).not.toHaveBeenCalled();
      fetcher.mockRestore();
    },
  );

  it.each([undefined, "bad aud"])(
    "INV-4: refuses malformed trusted application AUD %j before identity lookup",
    async (aud) => {
      const getIdentity = vi.fn(async () => ({ user_uuid: "human" }));
      const result = await cloudflareAccessAuth().authorize(request, BASE, {
        access: { aud: aud as string, getIdentity },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.response.status).toBe(503);
        expect(result.response.headers.get("Retry-After")).toBe("1");
        expect(result.response.headers.has("WWW-Authenticate")).toBe(false);
        await expect(result.response.json()).resolves.toMatchObject({ problem: "access_audience_invalid" });
      }
      expect(getIdentity).not.toHaveBeenCalled();
    },
  );

  it("logs the missing-context 401 without an assertion and preserves explicit-header precedence", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const deployment = makeDeployment({ auth: cloudflareAccessAuth(), maintainers: ["operator-1"], logger });
    const getIdentity = vi.fn(async () => ({ user_uuid: "operator-1" }));
    try {
      const missing = await deployment.fetch(new Request(`${BASE}/ui/data`), undefined, { waitUntil() {} });
      expect(missing.status).toBe(401);
      expect(missing.headers.has("WWW-Authenticate")).toBe(true);
      expect(logger.warn).toHaveBeenLastCalledWith("[connecta] operator_refused", {
        reason: "access_context_missing",
        accessContext: false,
        authorizationHeader: "absent",
      });

      const explicit = await deployment.fetch(
        new Request(`${BASE}/ui/data`, {
          headers: {
            Authorization: "Bearer untrusted-token",
            "Cf-Access-Jwt-Assertion": "untrusted-assertion",
          },
        }),
        undefined,
        { waitUntil() {}, access: { aud: "app", getIdentity } },
      );
      expect(explicit.status).toBe(401);
      expect(getIdentity).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenLastCalledWith("[connecta] operator_refused", {
        reason: "access_authorization_header_rejected",
        accessContext: true,
        authorizationHeader: "bearer",
      });
    } finally {
      await deployment.close();
    }
  });

  it("classifies an unavailable first identity lookup, never logs its exception, and admits a later verified request", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const deployment = makeDeployment({ auth: cloudflareAccessAuth(), maintainers: ["operator-1"], logger });
    const getIdentity = vi
      .fn()
      .mockRejectedValueOnce(new Error("identity-lookup-secret"))
      .mockRejectedValueOnce(new Error("identity-lookup-secret"))
      .mockResolvedValue({ user_uuid: "operator-1" });
    const context = { waitUntil() {}, access: { aud: "app", getIdentity } };
    try {
      const first = await deployment.fetch(new Request(`${BASE}/ui/connectors/calc`), undefined, context);
      expect(first.status).toBe(503);
      expect(first.headers.has("WWW-Authenticate")).toBe(false);
      await expect(first.json()).resolves.toMatchObject({ problem: "identity_unavailable" });
      expect(logger.warn.mock.calls).toEqual([
        [
          "[connecta] Cloudflare Access verification unavailable",
          {
            reason: "access_identity_unavailable",
            identityLookup: {
              outcome: "rejected",
              durationMs: expect.any(Number),
              cold: expect.any(Boolean),
              inFlight: expect.any(Number),
            },
            accessContext: true,
            authorizationHeader: "absent",
          },
        ],
      ]);
      const next = await deployment.fetch(new Request(`${BASE}/ui/connectors/calc`), undefined, context);
      expect(next.status).toBe(200);
    } finally {
      await deployment.close();
    }
  });

  it("INV-4 INV-7: returns at the native Access deadline, never admits its late result, and disposes it", async () => {
    vi.useFakeTimers();
    try {
      const dispose = vi.fn();
      let resolve!: (identity: Record<string, unknown>) => void;
      const pending = cloudflareAccessAuth().authorize(request, BASE, {
        access: {
          aud: "access-app",
          getIdentity: () =>
            new Promise((done) => {
              resolve = done;
            }),
        },
      });
      await vi.advanceTimersByTimeAsync(5001);
      const result = await pending;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.response.status).toBe(503);
        expect(result.response.headers.get("Cache-Control")).toBe("no-store");
      }
      resolve(Object.defineProperty({ user_uuid: "late-human" }, Symbol.dispose, { value: dispose }));
      await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses Access-only machine MCP calls and operator mutation", async () => {
    const deployment = makeDeployment({
      auth: cloudflareAccessAuth(),
      maintainers: ["operator-1"],
      connectors: [
        {
          id: "oauth",
          kind: "mcp",
          listTools: async () => [],
          callTool: async () => null,
          startAuth: async () => ({ state: "ok" }),
          finishAuth: async () => {},
          verifyState: async () => true,
          disconnectAuth: async () => {},
        },
      ],
    });
    const context = workerRuntime();

    const mcpRequest = mcpRpc("tools/list", {});
    const mcp = await deployment.fetch(mcpRequest, undefined, context);
    expect(mcp.status).toBe(403);

    const mutation = await deployment.fetch(
      new Request(`${BASE}/ui/oauth/oauth`, {
        method: "POST",
        headers: {
          Origin: BASE,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "forbidden" }),
      }),
      undefined,
      context,
    );
    expect(mutation.status).toBe(403);
    await expect(mutation.json()).resolves.toEqual({
      error: "Cloudflare Access human identity required",
    });
  });

  it("lets a human Access identity use same-origin operator mutation", async () => {
    const deployment = makeDeployment({
      auth: cloudflareAccessAuth(),
      maintainers: ["operator-1"],
      vault: oauthVault(memoryStorage()),
      connectors: [
        {
          id: "oauth",
          kind: "mcp",
          listTools: async () => [],
          callTool: async () => null,
          startAuth: async () => ({ state: "ok" }),
          finishAuth: async () => {},
          verifyState: async () => true,
          disconnectAuth: async () => {},
        },
      ],
    });
    const context = workerRuntime({ user_uuid: "operator-1" });
    const crossOrigin = await deployment.fetch(
      new Request(`${BASE}/ui/oauth/oauth`, {
        method: "POST",
        headers: {
          Origin: "https://attacker.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "forbidden" }),
      }),
      undefined,
      context,
    );
    expect(crossOrigin.status).toBe(403);

    const response = await deployment.fetch(
      new Request(`${BASE}/ui/oauth/oauth`, {
        method: "POST",
        headers: {
          Origin: BASE,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "agent" }),
      }),
      undefined,
      context,
    );
    expect(response.status).toBe(200);
  });
});

describe("Access identity lookup recovery", () => {
  it.each(["lookup", "backoff", "deadline", "deadline-then-abort", "rejected-then-abort"] as const)(
    "INV-7: distinguishes cancellation during %s from an identity deadline",
    async (phase) => {
      vi.useFakeTimers();
      try {
        const controller = new AbortController();
        const dispose = vi.fn();
        let resolve!: (identity: Record<string, unknown>) => void;
        const getIdentity = vi.fn(
          () =>
            new Promise<Record<string, unknown>>((done) => {
              resolve = done;
            }),
        );
        if (phase === "backoff" || phase === "rejected-then-abort")
          getIdentity.mockRejectedValueOnce(new Error("private lookup failure"));
        if (phase === "rejected-then-abort") getIdentity.mockRejectedValueOnce(new Error("private lookup failure"));
        const settlesFirst = phase === "deadline" || phase === "deadline-then-abort" || phase === "rejected-then-abort";
        const pending = cloudflareAccessAuth().authorize(
          new Request(`${BASE}/mcp`, { signal: controller.signal }),
          BASE,
          { access: { aud: "app", getIdentity } },
        );
        await vi.advanceTimersByTimeAsync(1);
        expect(getIdentity).toHaveBeenCalledOnce();
        if (!settlesFirst) controller.abort(new Error("private cancellation reason"));
        await vi.advanceTimersByTimeAsync(phase === "rejected-then-abort" ? 300 : settlesFirst ? 5000 : 0);
        if (phase !== "deadline" && settlesFirst) controller.abort(new Error("private cancellation reason"));
        const result = await pending;
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.response.status).toBe(503);
          expect(result.response.headers.get("Retry-After")).toBe("1");
          expect(result.response.headers.get("Cache-Control")).toBe("no-store");
          expect(result.response.headers.has("WWW-Authenticate")).toBe(false);
          await expect(result.response.json()).resolves.toEqual({
            error: "Cloudflare Access identity unavailable",
            problem: "identity_unavailable",
          });
          expect(failureRecord({}, result.response)).toEqual({
            reason: "access_identity_unavailable",
            identityLookup: {
              outcome:
                phase === "rejected-then-abort"
                  ? "rejected"
                  : phase === "deadline" || phase === "deadline-then-abort"
                    ? "timeout"
                    : "cancelled",
              durationMs: expect.any(Number),
              cold: expect.any(Boolean),
              inFlight: expect.any(Number),
            },
          });
        }
        expect(getIdentity).toHaveBeenCalledTimes(phase === "rejected-then-abort" ? 2 : 1);
        if (phase !== "backoff" && phase !== "rejected-then-abort") {
          resolve(Object.defineProperty({ user_uuid: "late-human" }, Symbol.dispose, { value: dispose }));
          await vi.advanceTimersByTimeAsync(0);
          expect(dispose).toHaveBeenCalledOnce();
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("INV-4: 20 concurrent admitted contexts recover transient rejection without crossing identities", async () => {
    vi.useFakeTimers();
    try {
      const auth = cloudflareAccessAuth();
      const lookups = Array.from({ length: 20 }, (_, i) =>
        vi
          .fn()
          .mockRejectedValueOnce(new Error("private identity failure"))
          .mockResolvedValue({ user_uuid: `human-${i}` }),
      );
      const pending = Promise.all(
        lookups.map((getIdentity, i) =>
          auth.authorize(
            new Request(`${BASE}/mcp`, { headers: { "Cf-Access-Jwt-Assertion": "same-caller-supplied-header" } }),
            BASE,
            { access: { aud: `app-${i % 2}`, getIdentity } },
          ),
        ),
      );
      await vi.advanceTimersByTimeAsync(300);
      const results = await pending;
      results.forEach((result, i) => {
        expect(result).toMatchObject({ ok: true, userId: `human-${i}` });
        expect(lookups[i]).toHaveBeenCalledTimes(2);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("INV-4: one retry cannot admit a failed identity or reuse an earlier success", async () => {
    vi.useFakeTimers();
    try {
      const auth = cloudflareAccessAuth();
      const getIdentity = vi
        .fn()
        .mockResolvedValueOnce({ user_uuid: "alice" })
        .mockRejectedValue(new Error("private vendor failure"));
      const context = { access: { aud: "app", getIdentity } };
      expect(await auth.authorize(request, BASE, context)).toMatchObject({ ok: true, userId: "alice" });
      for (let i = 0; i < 2; i++) {
        const pending = auth.authorize(request, BASE, context);
        await vi.advanceTimersByTimeAsync(300);
        const result = await pending;
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.response.status).toBe(503);
          expect(result.response.headers.get("Retry-After")).toBe("1");
          expect(failureRecord({}, result.response)).toMatchObject({
            reason: "access_identity_unavailable",
            identityLookup: { outcome: "rejected" },
          });
          expect(await result.response.text()).not.toContain("private vendor failure");
        }
      }
      expect(getIdentity).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("INV-7: a rejected lookup followed by a stall shares the original deadline", async () => {
    vi.useFakeTimers();
    try {
      const getIdentity = vi
        .fn()
        .mockRejectedValueOnce(new Error("transient"))
        .mockImplementation(() => new Promise(() => {}));
      const pending = cloudflareAccessAuth().authorize(request, BASE, { access: { aud: "app", getIdentity } });
      await vi.advanceTimersByTimeAsync(5001);
      const result = await pending;
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.response.status).toBe(503);
      expect(getIdentity).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Access assertion verification without context", () => {
  const TEAM = "https://team.cloudflareaccess.com";
  const CERTS = `${TEAM}/cdn-cgi/access/certs`;
  const AUD = "a".repeat(64);
  const assertion = { teamDomain: "team.cloudflareaccess.com", audience: AUD };
  let current: CryptoKeyPair;
  let next: CryptoKeyPair;
  let publicCurrent: JsonWebKey;
  let publicNext: JsonWebKey;
  const now = () => Math.floor(Date.now() / 1000);
  const b64 = (value: Uint8Array) =>
    btoa(String.fromCharCode(...value))
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
  const json = (value: unknown) => b64(new TextEncoder().encode(JSON.stringify(value)));

  beforeAll(async () => {
    const generate = () =>
      crypto.subtle.generateKey(
        { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
        true,
        ["sign", "verify"],
      ) as Promise<CryptoKeyPair>;
    current = await generate();
    next = await generate();
    publicCurrent = (await crypto.subtle.exportKey("jwk", current.publicKey)) as JsonWebKey;
    publicNext = (await crypto.subtle.exportKey("jwk", next.publicKey)) as JsonWebKey;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function token(
    changes: Record<string, unknown> = {},
    header: Record<string, unknown> = {},
    key = current.privateKey,
  ) {
    const claims = {
      aud: [AUD],
      email: "alice@example.com",
      exp: now() + 3600,
      iat: now(),
      nbf: now(),
      iss: TEAM,
      type: "app",
      identity_nonce: "nonce",
      sub: "operator-1",
      country: "US",
      ...changes,
    };
    const input = `${json({ alg: "RS256", kid: "current", typ: "JWT", ...header })}.${json(claims)}`;
    const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input));
    return `${input}.${b64(new Uint8Array(signature))}`;
  }

  function certs(keys: () => JsonWebKey[] = () => [{ ...publicCurrent, kid: "current", alg: "RS256", use: "sig" }]) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(new Request(url, init).url).toBe(CERTS);
      expect(init?.redirect).toBe("manual");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Response.json({ keys: keys(), public_cert: { kid: "current", cert: "PEM" } });
    });
  }

  const asserted = (value: string, path = "/mcp") =>
    new Request(`${BASE}${path}`, { headers: { "Cf-Access-Jwt-Assertion": value } });

  async function refused(result: Awaited<ReturnType<ReturnType<typeof cloudflareAccessAuth>["authorize"]>>) {
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(503);
    expect(result.response.headers.get("Retry-After")).toBe("1");
    expect(result.response.headers.get("Cache-Control")).toBe("no-store");
    expect(result.response.headers.has("WWW-Authenticate")).toBe(false);
    await expect(result.response.json()).resolves.toEqual({
      error: "Cloudflare Access identity unavailable",
      problem: "access_context_unavailable",
    });
  }

  it("INV-4: admits a verified assertion with the principal trusted context yields, and only without context", async () => {
    const fetcher = certs();
    const auth = cloudflareAccessAuth({ assertion });
    const value = await token();
    const expected = { ok: true, userId: "operator-1", subjectId: "operator-1" };
    const verified = { ...expected, forwardable: { kind: "cloudflare-access", token: value } };
    await expect(auth.authorize(asserted(value), BASE)).resolves.toEqual(verified);
    await expect(auth.authorize(asserted(value), BASE, { waitUntil() {} } as never)).resolves.toEqual(verified);
    await expect(
      auth.authorize(asserted(value), BASE, runtime({ user_uuid: "operator-1", email: "alice@example.com" })),
    ).resolves.toEqual(expected);
    await expect(auth.authorize(asserted("not-a-jwt"), BASE, runtime({ user_uuid: "operator-1" }))).resolves.toEqual(
      expected,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(
      auth.authorize(asserted(await token({ sub: undefined, email: "alice@example.com" })), BASE),
    ).resolves.toMatchObject({ ok: true, userId: "alice@example.com" });
  });

  it("forwards a context request's assertion only once its signature verifies and it names the admitted person", async () => {
    const fetcher = certs();
    const context = (identity: Record<string, unknown>): InboundAuthRuntimeContext => ({
      access: { aud: AUD, getIdentity: async () => identity },
    });
    const person = { user_uuid: "operator-1" };
    const admitted = { ok: true, userId: "operator-1", subjectId: "operator-1" };
    const value = await token();
    const unconfigured = await cloudflareAccessAuth().authorize(asserted(value), BASE, context(person));
    expect(unconfigured).toEqual(admitted);
    await expect(forwarded(unconfigured)).resolves.toBeUndefined();
    const auth = cloudflareAccessAuth({ assertion });
    const result = await auth.authorize(asserted(value), BASE, context(person));
    expect(result).toEqual(admitted);
    expect(fetcher).not.toHaveBeenCalled();
    await expect(forwarded(result)).resolves.toEqual({ kind: "cloudflare-access", token: value });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [header, claims] = value.split(".");
    const unbound: [string, string, Record<string, unknown>][] = [
      ["another person", value, { user_uuid: "operator-2" }],
      ["an identity without user_uuid", value, { email: "alice@example.com" }],
      ["another application", await token({ aud: ["other-application"] }), person],
      ["an org session token", await token({ type: "org" }), person],
      ["an expired token", await token({ exp: now() - 31, iat: now() - 3600 }), person],
      ["a non-Access issuer", await token({ iss: "https://attacker.example" }), person],
      ["another Access team", await token({ iss: "https://other.cloudflareaccess.com" }), person],
      ["an HS256 header", await token({}, { alg: "HS256" }), person],
      ["an unsigned token with matching claims", `${header}.${claims}.c2lnbmF0dXJl`, person],
      ["a token signed by an unpublished key", await token({}, {}, next.privateKey), person],
      ["a malformed assertion", "not-a-jwt", person],
    ];
    for (const [label, assertionValue, identity] of unbound) {
      const refused = await auth.authorize(asserted(assertionValue), BASE, context(identity));
      expect(refused.ok, label).toBe(true);
      expect(refused, label).not.toHaveProperty("forwardable");
      await expect(forwarded(refused), label).resolves.toBeUndefined();
    }
    await expect(forwarded(await auth.authorize(new Request(`${BASE}/mcp`), BASE, context(person)))).resolves.toBe(
      undefined,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("down", { status: 503 }));
    const down = await cloudflareAccessAuth({ assertion }).authorize(asserted(value), BASE, context(person));
    expect(down).toEqual(admitted);
    await expect(forwarded(down)).resolves.toBeUndefined();
    const service = await auth.authorize(asserted(await token({ sub: "", common_name: "robot.access" })), BASE);
    expect(service.ok).toBe(false);
  });

  it("INV-7: a stalled key set never delays or holds admission, and forwarding fails closed within its deadline", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        }),
    );
    const auth = cloudflareAccessAuth({ assertion });
    const value = await token();
    const context: InboundAuthRuntimeContext = {
      access: { aud: AUD, getIdentity: async () => ({ user_uuid: "operator-1" }) },
    };
    const baseline = authenticationSnapshot();
    const started = performance.now();
    const admissions = await Promise.all(
      Array.from({ length: 32 }, () =>
        authenticate(auth, asserted(value), BASE, context, { debug() {}, info() {}, warn() {}, error() {} }),
      ),
    );
    expect(performance.now() - started).toBeLessThan(1_000);
    for (const admission of admissions) expect(admission).toMatchObject({ admitted: true, result: { ok: true } });
    expect(fetcher).not.toHaveBeenCalled();
    expect(authenticationSnapshot()).toMatchObject({ active: baseline.active, queued: 0 });
    const result = admissions[0]!.admitted ? admissions[0]!.result : undefined;
    vi.useFakeTimers();
    const reference = { namespace: "cloudflare-access", id: "operator-1" };
    const identity = { actor: { kind: "cloudflare-access", ...reference }, principal: reference, interactive: true };
    admitForwardableCredential(identity, result!);
    const ctx = operationView(connectorContext(), { identity, authenticated: true });
    let outcome: unknown = "pending";
    const first = verifiedForwardedCredential(ctx, "cloudflare-access").then((credential) => (outcome = credential));
    const joined = verifiedForwardedCredential(ctx, "cloudflare-access");
    await vi.advanceTimersByTimeAsync(2_900);
    expect(outcome).toBe("pending");
    expect(authenticationSnapshot()).toMatchObject({ active: baseline.active, queued: 0 });
    await vi.advanceTimersByTimeAsync(100);
    await first;
    expect(outcome).toBeUndefined();
    await expect(joined).resolves.toBeUndefined();
    await expect(verifiedForwardedCredential(ctx, "cloudflare-access")).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
  });

  it.each([
    ["the wrong audience", { aud: ["other-application"] }, {}],
    ["a string audience for another application", { aud: "other-application" }, {}],
    ["the wrong issuer", { iss: "https://other.cloudflareaccess.com" }, {}],
    ["a look-alike issuer", { iss: `${TEAM}.attacker.test` }, {}],
    ["an org session token", { type: "org" }, {}],
    ["an expired token", { exp: now() - 31, iat: now() - 3600 }, {}],
    ["a token not valid yet", { nbf: now() + 120 }, {}],
    ["a token without iat", { iat: undefined }, {}],
    ["an HS256 header", {}, { alg: "HS256" }],
    ["an unsigned header", {}, { alg: "none" }],
    ["a missing kid", {}, { kid: undefined }],
    ["a critical extension", {}, { crit: ["exp"] }],
  ])("INV-4: refuses %s retryably without identity or a key fetch", async (_label, claims, header) => {
    const fetcher = certs();
    const auth = cloudflareAccessAuth({ assertion });
    await refused(await auth.authorize(asserted(await token(claims, header)), BASE));
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("INV-4: refuses bad signatures, unknown keys and malformed assertions without identity", async () => {
    const fetcher = certs();
    const auth = cloudflareAccessAuth({ assertion });
    const valid = await token();
    const [head, body] = valid.split(".");
    for (const value of [
      await token({}, {}, next.privateKey),
      `${head}.${json({ ...JSON.parse(atob(body!.replace(/-/g, "+").replace(/_/g, "/"))), sub: "operator-2" })}.${valid.split(".")[2]}`,
      `${head}.${body}.not*base64`,
      `${head}.${body}.`,
      `${head}.${body}`,
      "",
      "forged",
      `${valid}, ${valid}`,
    ]) {
      await refused(await auth.authorize(asserted(value), BASE));
    }
    await refused(await auth.authorize(asserted(await token({}, { kid: "unknown" })), BASE));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("INV-4: refuses verified service-token assertions as it refuses their trusted identities", async () => {
    certs();
    const auth = cloudflareAccessAuth({ assertion });
    for (const claims of [
      { sub: "", email: undefined, common_name: "client-id.access" },
      { sub: "", email: undefined },
      { common_name: "client-id.access" },
    ]) {
      const result = await auth.authorize(asserted(await token(claims)), BASE);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.response.status).toBe(403);
        await expect(result.response.json()).resolves.toEqual({ error: "Cloudflare Access human identity required" });
      }
    }
    const nobody = await auth.authorize(asserted(await token({ sub: undefined, email: undefined })), BASE);
    expect(nobody.ok).toBe(false);
    if (!nobody.ok) expect(nobody.response.status).toBe(403);
  });

  it("INV-4: keeps the missing-header 401 and explicit-header precedence without fetching keys", async () => {
    const fetcher = certs();
    const auth = cloudflareAccessAuth({ assertion });
    const missing = await auth.authorize(new Request(`${BASE}/mcp`), BASE);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.response.status).toBe(401);
    const value = await token();
    const explicit = await auth.authorize(
      new Request(`${BASE}/mcp`, { headers: { Authorization: `Bearer ${value}`, "Cf-Access-Jwt-Assertion": value } }),
      BASE,
    );
    expect(explicit.ok).toBe(false);
    if (!explicit.ok) expect(explicit.response.status).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("INV-4 INV-7: fails closed with a retryable 503 when the key set cannot be read, then recovers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const value = await token({ exp: now() + 7200 });
    const auth = cloudflareAccessAuth({ assertion });
    const outages: Array<() => Promise<Response>> = [
      async () => new Response("unavailable", { status: 503 }),
      async () => {
        throw new TypeError("network failure");
      },
      async () => new Response("{not json", { status: 200 }),
      async () => new Response(null, { status: 302, headers: { Location: "https://attacker.test/certs" } }),
      async () => Response.json({ keys: [{ ...publicCurrent, kid: "current", d: "private" }] }),
      async () => Response.json({ keys: [] }),
    ];
    for (const outage of outages) {
      const fetcher = vi.spyOn(globalThis, "fetch").mockImplementationOnce(outage);
      await refused(await auth.authorize(asserted(value), BASE));
      expect(fetcher).toHaveBeenCalledTimes(1);
      fetcher.mockRestore();
      vi.setSystemTime(Date.now() + 1_001);
    }
    const fetcher = certs();
    await expect(auth.authorize(asserted(value), BASE)).resolves.toMatchObject({ ok: true, userId: "operator-1" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("INV-7: ends a hanging key fetch at its own deadline, and callers during the backoff share the next attempt", async () => {
    const value = await token({ exp: now() + 7200 });
    vi.useFakeTimers();
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        }),
    );
    const auth = cloudflareAccessAuth({ assertion });
    const pending = auth.authorize(asserted(value), BASE);
    await vi.advanceTimersByTimeAsync(4_001);
    await refused(await pending);
    expect(fetcher.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    fetcher.mockImplementation(async () => Response.json({ keys: [{ ...publicCurrent, kid: "current" }] }));
    const waiting = Array.from({ length: 5 }, () => auth.authorize(asserted(value), BASE));
    await vi.advanceTimersByTimeAsync(500);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    for (const result of await Promise.all(waiting)) expect(result).toMatchObject({ ok: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("INV-4 INV-7: 20 concurrent assertions on a cold verifier share one key fetch and all verify", async () => {
    const fetcher = certs();
    const auth = cloudflareAccessAuth({ assertion });
    const value = await token();
    const results = await Promise.all(Array.from({ length: 20 }, () => auth.authorize(asserted(value), BASE)));
    for (const result of results)
      expect(result).toMatchObject({ ok: true, userId: "operator-1", subjectId: "operator-1" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("INV-4 INV-7: a failed shared fetch fails its waiters together, leaves nothing running, and allows one new attempt", async () => {
    vi.useFakeTimers();
    const value = await token({ exp: now() + 7200 });
    const auth = cloudflareAccessAuth({ assertion });
    let fail!: () => void;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          fail = () => reject(new TypeError("network failure"));
        }),
    );
    const failed = Array.from({ length: 20 }, () => auth.authorize(asserted(value), BASE));
    await vi.advanceTimersByTimeAsync(10);
    expect(fetcher).toHaveBeenCalledTimes(1);
    fail();
    for (const result of await Promise.all(failed)) await refused(result);
    expect(fetcher.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockImplementation(async () => Response.json({ keys: [{ ...publicCurrent, kid: "current" }] }));
    const recovered = await Promise.all(Array.from({ length: 20 }, () => auth.authorize(asserted(value), BASE)));
    for (const result of recovered) expect(result).toMatchObject({ ok: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("INV-7: a waiter that leaves, starter or not, never aborts the shared fetch", async () => {
    const auth = cloudflareAccessAuth({ assertion });
    const value = await token();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      await gate;
      init?.signal?.throwIfAborted();
      return Response.json({ keys: [{ ...publicCurrent, kid: "current" }] });
    });
    const leaving = (controller: AbortController) =>
      auth.authorize(
        new Request(`${BASE}/mcp`, { headers: { "Cf-Access-Jwt-Assertion": value }, signal: controller.signal }),
        BASE,
      );
    const starter = new AbortController();
    const joiner = new AbortController();
    const first = leaving(starter);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    const second = leaving(joiner);
    const staying = auth.authorize(asserted(value), BASE);
    starter.abort();
    joiner.abort();
    await refused(await first);
    await refused(await second);
    expect(fetcher.mock.calls[0]![1]?.signal?.aborted).toBe(false);
    release();
    await expect(staying).resolves.toMatchObject({ ok: true, userId: "operator-1" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("INV-4 INV-7: a JWKS fetch past its monotonic bounds is replaced, as workerd drops a cancelled invocation's I/O, its waiters follow, and its late keys are discarded", async () => {
    const retired = await token({ exp: now() + 7200 });
    const rotated = await token({ exp: now() + 7200 }, { kid: "next" }, next.privateKey);
    const auth = cloudflareAccessAuth({ assertion });
    let releaseOld!: (response: Response) => void;
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            releaseOld = resolve;
          }),
      )
      .mockImplementation(async () => Response.json({ keys: [{ ...publicNext, kid: "next" }] }));
    const monotonic = performance.now.bind(performance);
    let skipped = 0;
    vi.spyOn(performance, "now").mockImplementation(() => monotonic() + skipped);
    const stranded = auth.authorize(asserted(rotated), BASE);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    const wall = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const joined = auth.authorize(asserted(rotated), BASE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetcher).toHaveBeenCalledTimes(1);
    wall.mockRestore();
    skipped = 5_001;
    await expect(auth.authorize(asserted(rotated), BASE)).resolves.toMatchObject({ ok: true });
    for (const result of await Promise.all([stranded, joined])) expect(result).toMatchObject({ ok: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    releaseOld(Response.json({ keys: [{ ...publicCurrent, kid: "current" }] }));
    await vi.waitFor(() => expect(fetcher.mock.calls[0]![1]?.signal?.aborted).toBe(true));
    await refused(await auth.authorize(asserted(retired), BASE));
    await expect(auth.authorize(asserted(rotated), BASE)).resolves.toMatchObject({ ok: true });
  });

  it("INV-7: repeated disconnects start one key fetch, charged to its starter until it fills the cache", async () => {
    const deployment = makeDeployment({
      auth: cloudflareAccessAuth({ assertion }),
      maintainers: ["operator-1"],
      logger: "silent",
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      await gate;
      init?.signal?.throwIfAborted();
      return Response.json({ keys: [{ ...publicCurrent, kid: "current" }] });
    });
    const kept: Promise<unknown>[] = [];
    const context = { waitUntil: (pending: Promise<unknown>) => void kept.push(pending) };
    const baseline = authenticationSnapshot().active;
    try {
      const value = await token();
      for (let i = 0; i < 20; i++) {
        const controller = new AbortController();
        const request = new Request(`${BASE}/ui/connectors/calc`, {
          headers: { "Cf-Access-Jwt-Assertion": value },
          signal: controller.signal,
        });
        const pending = deployment.fetch(request, undefined, context);
        await new Promise((resolve) => setTimeout(resolve, 0));
        controller.abort();
        await pending.then(
          (response) => response.body?.cancel(),
          () => {},
        );
      }
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls[0]![1]?.signal?.aborted).toBe(false);
      expect(authenticationSnapshot().active).toBe(baseline + 1);
      release();
      await Promise.all(kept);
      expect(authenticationSnapshot().active).toBe(baseline);
      const admitted = await deployment.fetch(
        new Request(`${BASE}/ui/connectors/calc`, { headers: { "Cf-Access-Jwt-Assertion": value } }),
        undefined,
        { waitUntil() {} },
      );
      expect(admitted.status).toBe(200);
      await admitted.body?.cancel();
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await deployment.close();
    }
  });

  it("INV-7: a key fetch that outlives its deadline stays charged and kept until the fetch and its body settle", async () => {
    vi.useFakeTimers();
    const deployment = makeDeployment({
      auth: cloudflareAccessAuth({ assertion }),
      maintainers: ["operator-1"],
      logger: "silent",
    });
    let respond!: (response: Response) => void;
    const cancelled = vi.fn();
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    const kept: Promise<unknown>[] = [];
    const baseline = authenticationSnapshot().active;
    try {
      const value = await token();
      const pending = deployment.fetch(
        new Request(`${BASE}/ui/connectors/calc`, { headers: { "Cf-Access-Jwt-Assertion": value } }),
        undefined,
        { waitUntil: (work: Promise<unknown>) => void kept.push(work) },
      );
      await vi.advanceTimersByTimeAsync(4_001);
      const response = await pending;
      expect(response.status).toBe(503);
      await response.body?.cancel();
      expect(fetcher.mock.calls[0]![1]?.signal?.aborted).toBe(true);
      let settled = false;
      void Promise.all(kept).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(authenticationSnapshot().active).toBe(baseline + 1);
      expect(settled).toBe(false);
      respond(new Response(new ReadableStream({ pull() {}, cancel: cancelled })));
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all(kept);
      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(authenticationSnapshot().active).toBe(baseline);
    } finally {
      respond?.(new Response(null));
      await deployment.close();
    }
  });

  it("INV-7: a key body still open at the deadline stays charged and kept until its cancellation settles", async () => {
    vi.useFakeTimers();
    const deployment = makeDeployment({
      auth: cloudflareAccessAuth({ assertion }),
      maintainers: ["operator-1"],
      logger: "silent",
    });
    let finishCancel: (() => void) | undefined;
    const cancelling = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishCancel = resolve;
        }),
    );
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(
        new Response(new ReadableStream({ pull: () => new Promise<void>(() => undefined), cancel: cancelling })),
      ),
    );
    const kept: Promise<unknown>[] = [];
    const baseline = authenticationSnapshot().active;
    try {
      const value = await token();
      const pending = Array.from({ length: 3 }, () =>
        deployment.fetch(
          new Request(`${BASE}/ui/connectors/calc`, { headers: { "Cf-Access-Jwt-Assertion": value } }),
          undefined,
          { waitUntil: (work: Promise<unknown>) => void kept.push(work) },
        ),
      );
      await vi.advanceTimersByTimeAsync(4_001);
      const responses = await Promise.all(pending);
      expect(responses.map((response) => response.status)).toEqual([503, 503, 503]);
      await Promise.all(responses.map((response) => response.body?.cancel()));
      expect(cancelling).toHaveBeenCalledTimes(1);
      let settled = false;
      void Promise.all(kept).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(authenticationSnapshot().active).toBe(baseline + 1);
      expect(settled).toBe(false);
      finishCancel!();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all(kept);
      expect(authenticationSnapshot().active).toBe(baseline);
    } finally {
      finishCancel?.();
      await deployment.close();
    }
  });

  it("INV-4 INV-7: follows key rotation with one bounded refresh and keeps the previous key", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let keys = [{ ...publicCurrent, kid: "current" }];
    const fetcher = certs(() => keys);
    const auth = cloudflareAccessAuth({ assertion });
    const before = await token({ exp: now() + 7200 });
    await expect(auth.authorize(asserted(before), BASE)).resolves.toMatchObject({ ok: true });
    expect(fetcher).toHaveBeenCalledTimes(1);

    keys = [
      { ...publicNext, kid: "next" },
      { ...publicCurrent, kid: "current" },
    ];
    const rotated = await token({ exp: now() + 7200 }, { kid: "next" }, next.privateKey);
    await expect(auth.authorize(asserted(rotated), BASE)).resolves.toMatchObject({ ok: true });
    await expect(auth.authorize(asserted(before), BASE)).resolves.toMatchObject({ ok: true });
    expect(fetcher).toHaveBeenCalledTimes(2);

    const unknown = await token({ exp: now() + 7200 }, { kid: "unknown" });
    await refused(await auth.authorize(asserted(unknown), BASE));
    await refused(await auth.authorize(asserted(unknown), BASE));
    expect(fetcher).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 30_001);
    await refused(await auth.authorize(asserted(unknown), BASE));
    expect(fetcher).toHaveBeenCalledTimes(3);

    keys = [{ ...publicNext, kid: "next" }];
    vi.setSystemTime(Date.now() + 300_001);
    await refused(await auth.authorize(asserted(before), BASE));
    await expect(auth.authorize(asserted(rotated), BASE)).resolves.toMatchObject({ ok: true });
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  const fakeBothClocks = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });

  it.each([
    ["set back ten minutes", -600_000, 299_999],
    ["left alone", 0, 299_999],
    ["set forward to a millisecond before the end", 299_999, 0],
    ["set forward past the end", 600_000, undefined],
  ])(
    "INV-7: keeps a key set five minutes of elapsed time, ending sooner only once the wall clock passes that end, with the wall clock %s",
    async (_clock, step, held) => {
      fakeBothClocks();
      const fetcher = certs();
      const auth = cloudflareAccessAuth({ assertion });
      await expect(auth.authorize(asserted(await token()), BASE)).resolves.toMatchObject({ ok: true });
      vi.setSystemTime(Date.now() + step);
      const value = await token();
      if (held !== undefined) {
        await vi.advanceTimersByTimeAsync(held);
        await expect(auth.authorize(asserted(value), BASE)).resolves.toMatchObject({ ok: true });
        expect(fetcher).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
      }
      await expect(auth.authorize(asserted(value), BASE)).resolves.toMatchObject({ ok: true });
      expect(fetcher).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ["set back ten minutes", -600_000, 29_999],
    ["left alone", 0, 29_999],
    ["set forward to a millisecond before the end", 29_999, 0],
    ["set forward past the end", 60_000, undefined],
  ])(
    "INV-7: holds off a refresh for an unknown kid 30 seconds of elapsed time, ending sooner only once the wall clock passes that end, with the wall clock %s",
    async (_clock, step, held) => {
      fakeBothClocks();
      const fetcher = certs();
      const auth = cloudflareAccessAuth({ assertion });
      await expect(auth.authorize(asserted(await token()), BASE)).resolves.toMatchObject({ ok: true });
      await refused(await auth.authorize(asserted(await token({}, { kid: "unknown" })), BASE));
      expect(fetcher).toHaveBeenCalledTimes(2);
      vi.setSystemTime(Date.now() + step);
      const unknown = await token({}, { kid: "unknown" });
      if (held !== undefined) {
        await vi.advanceTimersByTimeAsync(held);
        await refused(await auth.authorize(asserted(unknown), BASE));
        expect(fetcher).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
      }
      await refused(await auth.authorize(asserted(unknown), BASE));
      expect(fetcher).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    ["set back ten minutes", -600_000, 999],
    ["left alone", 0, 999],
    ["set forward to a millisecond before the end", 999, 0],
    ["set forward past the end", 600_000, undefined],
  ])(
    "INV-7: holds the next key read after a failed one for one second of elapsed time, ending sooner only once the wall clock passes that end, with the wall clock %s",
    async (_clock, step, held) => {
      fakeBothClocks();
      const fetcher = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => Response.json({ keys: [{ ...publicCurrent, kid: "current" }] }))
        .mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
      const auth = cloudflareAccessAuth({ assertion });
      await refused(await auth.authorize(asserted(await token()), BASE));
      expect(fetcher).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + step);
      const value = await token();
      if (held !== undefined) await vi.advanceTimersByTimeAsync(held);
      const pending = auth.authorize(asserted(value), BASE);
      await vi.advanceTimersByTimeAsync(0);
      if (held !== undefined) {
        expect(fetcher).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(fetcher).toHaveBeenCalledTimes(2);
      await expect(pending).resolves.toMatchObject({ ok: true });
    },
  );

  it("INV-7: times the unknown-kid refresh hold-off from the refresh's start, not from when its read settles", async () => {
    fakeBothClocks();
    const fetcher = certs();
    const auth = cloudflareAccessAuth({ assertion });
    await expect(auth.authorize(asserted(await token()), BASE)).resolves.toMatchObject({ ok: true });
    const unknown = await token({}, { kid: "unknown" });
    fetcher.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return Response.json({ keys: [{ ...publicCurrent, kid: "current", alg: "RS256", use: "sig" }] });
    });
    const refreshing = auth.authorize(asserted(unknown), BASE);
    await vi.advanceTimersByTimeAsync(2_000);
    await refused(await refreshing);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(27_999);
    await refused(await auth.authorize(asserted(unknown), BASE));
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await refused(await auth.authorize(asserted(unknown), BASE));
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("admits a fresh isolate's first request and logs classified assertion failures through the route", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const deployment = makeDeployment({
      auth: cloudflareAccessAuth({ assertion }),
      maintainers: ["operator-1"],
      logger,
    });
    const listTools = vi.spyOn(deployment.registry.getConnector("calc")!, "listTools");
    const fetcher = certs();
    try {
      const value = await token();
      for (const path of ["/ui/connectors/calc", "/mcp"]) {
        const request = path === "/mcp" ? mcpRpc("tools/list", {}) : new Request(`${BASE}${path}`);
        request.headers.set("Cf-Access-Jwt-Assertion", value);
        const response = await deployment.fetch(request, undefined, { waitUntil() {} });
        expect(response.status).toBe(200);
        await response.body?.cancel();
      }
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(logger.warn).not.toHaveBeenCalled();

      listTools.mockClear();
      const forged = await token({ aud: ["other-application"] });
      const refusedResponse = await deployment.fetch(
        new Request(`${BASE}/ui/connectors/calc`, { headers: { "Cf-Access-Jwt-Assertion": forged } }),
        undefined,
        { waitUntil() {} },
      );
      expect(refusedResponse.status).toBe(503);
      expect(listTools).not.toHaveBeenCalled();
      expect(logger.warn.mock.calls).toEqual([
        [
          "[connecta] Cloudflare Access verification unavailable",
          { reason: "access_assertion_invalid", accessContext: false, authorizationHeader: "absent" },
        ],
      ]);
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(forged);

      logger.warn.mockClear();
      const outage = cloudflareAccessAuth({ assertion });
      const unreadable = makeDeployment({ auth: outage, maintainers: ["operator-1"], logger });
      fetcher.mockImplementation(async () => new Response("unavailable", { status: 500 }));
      try {
        const response = await unreadable.fetch(
          new Request(`${BASE}/ui/connectors/calc`, { headers: { "Cf-Access-Jwt-Assertion": value } }),
          undefined,
          { waitUntil() {} },
        );
        expect(response.status).toBe(503);
        expect(logger.warn.mock.calls).toEqual([
          [
            "[connecta] Cloudflare Access verification unavailable",
            { reason: "access_keys_unavailable", accessContext: false, authorizationHeader: "absent" },
          ],
        ]);
      } finally {
        await unreadable.close();
      }
    } finally {
      listTools.mockRestore();
      await deployment.close();
    }
  });

  it("INV-11: rejects partial or malformed assertion settings without echoing them", () => {
    const secretish = "https://attacker.example";
    for (const options of [
      { assertion: { teamDomain: "team.cloudflareaccess.com" } },
      { assertion: { audience: AUD } },
      { assertion: { teamDomain: secretish, audience: AUD } },
      { assertion: { teamDomain: "team.cloudflareaccess.com.attacker.example", audience: AUD } },
      { assertion: { teamDomain: "https://team.cloudflareaccess.com/path", audience: AUD } },
      { assertion: { teamDomain: "http://team.cloudflareaccess.com", audience: AUD } },
      { assertion: { teamDomain: "team.cloudflareaccess.com", audience: "" } },
      { assertion: { teamDomain: "team.cloudflareaccess.com", audience: `${AUD} ` } },
      { assertion: { teamDomain: "team.cloudflareaccess.com", audience: AUD, issuer: secretish } },
      { assertion: "team.cloudflareaccess.com" },
      { teamDomain: "team.cloudflareaccess.com", audience: AUD },
    ]) {
      expect(() => cloudflareAccessAuth(options as never)).toThrow(ConfigError);
      try {
        cloudflareAccessAuth(options as never);
      } catch (error) {
        expect(String(error)).not.toContain("attacker");
      }
    }
    for (const teamDomain of [
      "team.cloudflareaccess.com",
      "https://team.cloudflareaccess.com",
      "https://Team.cloudflareaccess.com/",
    ])
      expect(() => cloudflareAccessAuth({ assertion: { teamDomain, audience: AUD } })).not.toThrow();
    expect(() => cloudflareAccessAuth({})).not.toThrow();
  });
});
