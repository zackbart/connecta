import { beforeEach as beforeTransportTest } from "vitest";
import { installOwnedTransport } from "./fixtures/owned-transport.js";

beforeTransportTest(() => {
  installOwnedTransport();
});

import { UnauthorizedError } from "@modelcontextprotocol/client";
import type { FetchLike, OAuthTokens } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  earlyRenewalFetch,
  KvOAuthProvider,
  OAuthRefreshCoordinator,
  oauthStateDigest,
} from "../src/auth/downstream-oauth.js";
import { refreshTokensDigest, refreshWait } from "../src/auth/downstream-oauth/refresh-coordinator.js";
import { classifyCallError } from "../src/errors.js";
import { refreshResponseOutcome, sdkSafeTokenResponse } from "../src/auth/oauth-token-response.js";
import { invalidateCatalogCache } from "../src/catalog-cache.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { identityStorageKey } from "../src/identity.js";
import { memoryStorage } from "../src/storage/memory.js";
import {
  oauthGrantKeys,
  oauthRefreshActiveKeys,
  oauthRefreshKeys,
  oauthRefreshSpentKeys,
  scopes as keyScopes,
} from "../src/storage/keys.js";
import type { KVStorage } from "../src/types.js";
import { makeRegistry } from "./helpers.js";
import { httpDownstream } from "./fixtures/downstream-mcp.js";
import { connectorContext as ctx, deferred } from "./fixtures/misc.js";
import { seedGrant, storedGrant } from "./fixtures/oauth.js";

const BASE = "https://connecta.test";
const REDIRECT = `${BASE}/oauth/callback/svc`;
const GRANT = oauthGrantKeys.grant;
const issuer = "https://auth.example";
const ISSUER = { issuer };
const TOKEN_URL = `${issuer}/token`;
const mcpUrl = "https://downstream.example/mcp";
const resourceMetadataUrl = "https://downstream.example/.well-known/oauth-protected-resource";

const bearer = (access: string, refresh?: string): OAuthTokens => ({
  access_token: access,
  token_type: "Bearer",
  ...(refresh !== undefined ? { refresh_token: refresh } : {}),
});

const refreshInit = (token: string): RequestInit => ({
  method: "POST",
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token }),
});

const drain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function grantStore(tokens: OAuthTokens = bearer("access-old", "refresh-old")): Promise<KVStorage> {
  const storage = memoryStorage();
  await seedGrant(storage, { issuer, tokens: tokens as NonNullable<Parameters<typeof seedGrant>[1]["tokens"]> });
  return storage;
}

async function flow(
  storage: KVStorage,
  coordinator: OAuthRefreshCoordinator,
  options: { passive?: boolean; signal?: AbortSignal } = {},
): Promise<KvOAuthProvider> {
  const provider = new KvOAuthProvider(
    "svc",
    storage,
    REDIRECT,
    coordinator,
    !options.passive,
    undefined,
    options.signal,
  );
  await provider.beginFlow();
  await provider.tokens(ISSUER);
  return provider;
}

const refresh = (
  coordinator: OAuthRefreshCoordinator,
  provider: KvOAuthProvider,
  fetch: FetchLike,
  token = "refresh-old",
  signal?: AbortSignal,
) => coordinator.coordinatedFetch(provider, fetch, signal)(TOKEN_URL, refreshInit(token));

function tokenServer(
  answer: (n: number, token: string) => Response | Promise<Response> = () =>
    Response.json(bearer("access-new", "refresh-new")),
) {
  const redeemed: string[] = [];
  const entered = deferred<void>();
  const fetch: FetchLike = async (_input, init) => {
    const token = new URLSearchParams(init?.body as URLSearchParams).get("refresh_token") ?? "";
    redeemed.push(token);
    entered.resolve();
    return answer(redeemed.length, token);
  };
  return { fetch, redeemed, entered: entered.promise };
}

function holdingStore(backing: KVStorage, hold: (next: string | null) => boolean) {
  const entered = deferred<void>();
  const release = deferred<void>();
  let armed = true;
  const storage: KVStorage = {
    ...backing,
    compareAndSet: async (key, expected, next, options) => {
      if (armed && key === GRANT && hold(next)) {
        armed = false;
        entered.resolve();
        await release.promise;
      }
      return backing.compareAndSet(key, expected, next, options);
    },
  };
  return { storage, entered: entered.promise, release: () => release.resolve() };
}

function discovery(input: string | URL): Response | undefined {
  const url = new URL(input);
  if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
    return Response.json({ resource: mcpUrl, authorization_servers: [issuer] });
  }
  if (url.href === `${issuer}/.well-known/oauth-authorization-server`) {
    return Response.json({
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: TOKEN_URL,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  }
  return undefined;
}

const unauthorized = () =>
  new Response(null, {
    status: 401,
    headers: { "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"` },
  });

function mcpAnswer(init: RequestInit): Response {
  const message = JSON.parse(String(init.body)) as {
    id?: number | string;
    method: string;
    params?: { protocolVersion?: string };
  };
  if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
  return Response.json({
    jsonrpc: "2.0",
    id: message.id,
    result:
      message.method === "initialize"
        ? {
            protocolVersion: message.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "rotating", version: "1" },
          }
        : { tools: [] },
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("OAuthRefreshCoordinator", () => {
  it.each([
    ["a rotating answer", bearer("access-new", "refresh-new"), bearer("access-new", "refresh-new")],
    ["an answer that keeps the refresh token", bearer("access-new"), bearer("access-new", "refresh-old")],
  ])(
    "coordinates eight scopes and permits the next successful refresh generation after %s",
    async (_name, answer, expected) => {
      const storage = await grantStore();
      const coordinator = new OAuthRefreshCoordinator();
      const gate = deferred<void>();
      const nextGate = deferred<void>();
      const server = tokenServer(async (n) => {
        await (n === 1 ? gate.promise : nextGate.promise);
        return Response.json(n === 1 ? answer : bearer("access-next", expected.refresh_token));
      });
      const flows = await Promise.all(Array.from({ length: 8 }, () => flow(storage, coordinator)));
      const refreshes = flows.map((provider) => refresh(coordinator, provider, server.fetch));
      await server.entered;
      await drain();
      expect(server.redeemed).toEqual(["refresh-old"]);
      gate.resolve();
      const bodies = await Promise.all(
        (await Promise.all(refreshes)).map((response) => response.json() as Promise<OAuthTokens>),
      );
      for (const body of bodies) expect(body).toEqual(expected);
      expect((await storedGrant(storage))?.body?.tokens).toEqual({ ...expected, issuer });
      const writes = vi.spyOn(storage, "compareAndSet");
      await Promise.all(flows.map((provider, i) => provider.saveTokens(bodies[i]!, ISSUER)));
      expect(writes).not.toHaveBeenCalled();
      const coordinators = [new OAuthRefreshCoordinator(), new OAuthRefreshCoordinator()];
      const next = await Promise.all(coordinators.map((c) => flow(storage, c)));
      const following = next.map((provider, i) =>
        refresh(coordinators[i]!, provider, server.fetch, expected.refresh_token),
      );
      await drain();
      nextGate.resolve();
      for (const response of await Promise.all(following)) expect(response.status).toBe(200);
      expect(server.redeemed).toEqual(["refresh-old", expected.refresh_token]);
    },
  );

  it("INV-5 INV-9: recovers a reusable refresh after an unsent successor loses one grant read", async () => {
    const backing = await grantStore();
    const server = tokenServer((n) => Response.json(bearer(`access-${n}`, "refresh-old")));
    const first = new OAuthRefreshCoordinator();
    await refresh(first, await flow(backing, first), server.fetch);
    let armed = true;
    let failRead = false;
    const storage: KVStorage = {
      ...backing,
      get: async (key) => {
        if (failRead && key === GRANT) {
          failRead = false;
          throw new Error("transient grant read");
        }
        return backing.get(key);
      },
      compareAndSet: async (key, expected, next, options) => {
        const won = await backing.compareAndSet(key, expected, next, options);
        if (armed && won && key.startsWith(oauthRefreshKeys.prefix) && next) {
          const lease = JSON.parse(next);
          if (lease.state === "claimed" && lease.predecessor) {
            armed = false;
            failRead = true;
          }
        }
        return won;
      },
    };
    const unsent = new OAuthRefreshCoordinator();
    await expect(refresh(unsent, await flow(storage, unsent), server.fetch)).rejects.toThrow("transient grant read");
    expect(server.redeemed).toEqual(["refresh-old"]);
    expect((await storedGrant(backing))?.body?.tokens?.access_token).toBe("access-1");
    const retry = new OAuthRefreshCoordinator();
    expect((await refresh(retry, await flow(storage, retry), server.fetch)).status).toBe(200);
    expect(server.redeemed).toEqual(["refresh-old", "refresh-old"]);
    expect((await storedGrant(backing))?.body?.tokens?.access_token).toBe("access-2");
  });

  it("redeems the refresh token its caller passed, even when the caller rewrites the form afterwards", async () => {
    const storage = await grantStore();
    const coordinator = new OAuthRefreshCoordinator();
    const server = tokenServer();
    const init = refreshInit("refresh-old");
    const pending = coordinator.coordinatedFetch(await flow(storage, coordinator), server.fetch)(TOKEN_URL, init);
    (init.body as URLSearchParams).set("refresh_token", "refresh-forged");
    expect((await pending).status).toBe(200);
    expect(server.redeemed).toEqual(["refresh-old"]);
    expect((await storedGrant(storage))?.body?.tokens).toEqual({ ...bearer("access-new", "refresh-new"), issuer });
  });

  it("sends every credential-bearing token request with redirects unfollowed, and a redirect sends nothing again", async () => {
    const storage = await grantStore();
    const coordinator = new OAuthRefreshCoordinator();
    const sent: RequestInit[] = [];
    const redirecting: FetchLike = async (_input, init) => {
      sent.push(init!);
      return new Response(null, { status: 302, headers: { Location: `${issuer}/elsewhere` } });
    };
    const provider = await flow(storage, coordinator);
    const forms = [
      new URLSearchParams({ grant_type: "client_credentials", client_secret: "secret" }),
      new URLSearchParams({ token: "refresh-old", token_type_hint: "refresh_token" }),
    ];
    for (const body of forms)
      await coordinator
        .coordinatedFetch(provider, redirecting)(TOKEN_URL, { method: "POST", body })
        .catch(() => {});
    await refresh(coordinator, provider, redirecting).catch(() => {});
    expect(sent).toHaveLength(3);
    for (const init of sent) expect(init.redirect).toBe("manual");
  });

  it("judges each refresh by its own verdict, never one an earlier refresh on the same flow recorded", async () => {
    const storage = await grantStore();
    const coordinator = new OAuthRefreshCoordinator();
    const provider = await flow(storage, coordinator, { passive: true });
    provider.recordRefreshFailure({ kind: "contended" });
    expect(classifyCallError(provider.authorizationRefused())).toMatchObject({ retryable: true });
    expect((await refresh(coordinator, provider, tokenServer().fetch)).status).toBe(200);
    expect(provider.authorizationRefused()).toBeInstanceOf(UnauthorizedError);
  });

  it("INV-7: gives a commit that never lands one bounded budget, then answers that the outcome is unknown", async () => {
    const backing = await grantStore();
    const held = holdingStore(backing, (next) => next !== null && next.includes("refresh-new"));
    const released = vi.fn();
    const coordinator = new OAuthRefreshCoordinator(() => released);
    const provider = await flow(held.storage, coordinator);
    const joiner = await flow(held.storage, coordinator);
    const server = tokenServer();
    const unknown = new UnauthorizedError("OAuth refresh outcome is unknown; authorization required.");
    vi.useFakeTimers();
    try {
      const settle = (work: Promise<Response>) =>
        work.then(
          () => undefined,
          (error: unknown) => error,
        );
      const refreshing = settle(refresh(coordinator, provider, server.fetch));
      await server.entered;
      const joined = settle(refresh(coordinator, joiner, server.fetch));
      await held.entered;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await refreshing).toEqual(unknown);
      expect(await joined).toEqual(unknown);
    } finally {
      vi.useRealTimers();
    }
    expect(released).toHaveBeenCalledOnce();
    expect(server.redeemed).toEqual(["refresh-old"]);
  });

  it("hands a scope whose token read predates a rotation the stored result without a token request", async () => {
    const expected = bearer("access-new", "refresh-new");
    const storage = await grantStore();
    const coordinator = new OAuthRefreshCoordinator();
    const server = tokenServer(() => Response.json(expected));
    const stale = await flow(storage, coordinator);
    const owner = await flow(storage, coordinator);
    const owned = (await (await refresh(coordinator, owner, server.fetch)).json()) as OAuthTokens;
    await owner.saveTokens(owned, ISSUER);
    const handed = (await (await refresh(coordinator, stale, server.fetch)).json()) as OAuthTokens;
    expect(handed).toEqual(expected);
    await stale.saveTokens(handed, ISSUER);
    expect(server.redeemed).toEqual(["refresh-old"]);
    expect((await storedGrant(storage))?.body?.tokens).toEqual({ ...expected, issuer });
  });

  it("settles joined scopes with re-consent after HTTP 503 and never resends (INV-5)", async () => {
    const storage = await grantStore();
    const coordinator = new OAuthRefreshCoordinator();
    const gate = deferred<void>();
    const server = tokenServer(async () => {
      await gate.promise;
      return Response.json({ error: "server_error" }, { status: 503 });
    });
    const owner = await flow(storage, coordinator, { passive: true });
    const follower = await flow(storage, coordinator, { passive: true });
    const owning = refresh(coordinator, owner, server.fetch);
    await server.entered;
    const following = refresh(coordinator, follower, server.fetch).catch((error: unknown) => error);
    await drain();
    gate.resolve();
    expect(await (await owning).json()).toMatchObject({ error: "invalid_grant" });
    expect(await following).toBeInstanceOf(Error);
    for (const provider of [owner, follower]) await expect(provider.state()).rejects.toBeInstanceOf(UnauthorizedError);
    expect((await storedGrant(storage))?.body?.tokens).toBeUndefined();
    const retry = await flow(storage, coordinator);
    expect((await refresh(coordinator, retry, server.fetch)).status).toBe(400);
    expect(server.redeemed).toEqual(["refresh-old"]);
  });

  it.each(["redirects to consent", "invalidates its tokens"])(
    "stores an accepted rotation before release when the owner %s instead of saving",
    async (ending) => {
      const storage = await grantStore();
      const coordinator = new OAuthRefreshCoordinator();
      const server = tokenServer((n) =>
        Response.json(n === 1 ? bearer("access-new", "refresh-new") : bearer("access-next", "refresh-next")),
      );
      const stale = await flow(storage, coordinator);
      const owner = await flow(storage, coordinator);
      const owned = (await (await refresh(coordinator, owner, server.fetch)).json()) as OAuthTokens;
      expect((await storedGrant(storage))?.body?.tokens).toEqual({ ...bearer("access-new", "refresh-new"), issuer });
      if (ending === "invalidates its tokens") {
        await owner.invalidateCredentials("tokens");
      } else {
        await owner.state();
        await owner.redirectToAuthorization(new URL(`${issuer}/authorize?state=s`));
      }
      expect((await storedGrant(storage))?.body?.tokens).toMatchObject({ refresh_token: "refresh-new" });
      expect(await (await refresh(coordinator, stale, server.fetch)).json()).toEqual(
        bearer("access-new", "refresh-new"),
      );
      expect(server.redeemed).toEqual(["refresh-old"]);
      const next = await flow(storage, coordinator);
      await refresh(coordinator, next, server.fetch, "refresh-new");
      await owner.saveTokens(owned, ISSUER);
      expect(server.redeemed).toEqual(["refresh-old", "refresh-new"]);
      expect((await storedGrant(storage))?.body?.tokens).toMatchObject({ refresh_token: "refresh-next" });
    },
  );

  it.each(["the epoch is still live", "a disconnect landed before the answer"])(
    "commits an answer that arrives after its owner left only into its own epoch: %s",
    async (phase) => {
      const backing = await grantStore();
      const coordinator = new OAuthRefreshCoordinator();
      const gate = deferred<void>();
      const server = tokenServer(async () => {
        await gate.promise;
        return Response.json(bearer("access-new", "refresh-new"));
      });
      const controller = new AbortController();
      const owner = await flow(backing, coordinator, { signal: controller.signal });
      const committing = vi.spyOn(owner, "storeRefresh");
      const owning = refresh(coordinator, owner, server.fetch, "refresh-old", controller.signal);
      await server.entered;
      const reason = new Error("owner left");
      controller.abort(reason);
      await expect(owning).rejects.toBe(reason);
      const resetter = new KvOAuthProvider("svc", backing, REDIRECT, coordinator);
      if (phase !== "the epoch is still live") await resetter.resetAuthorization(true);
      gate.resolve();
      await vi.waitFor(() => expect(committing).toHaveBeenCalledTimes(1));
      await committing.mock.results[0]!.value;
      const grant = await storedGrant(backing);
      if (phase === "the epoch is still live") {
        expect(grant).toMatchObject({ epoch: "v3:seeded", body: { tokens: { refresh_token: "refresh-new", issuer } } });
        return;
      }
      expect(grant?.epoch).not.toBe("v3:seeded");
      expect(grant?.body?.tokens).toBeUndefined();
      expect(await resetter.operatorDisconnected()).toBe(true);
    },
  );

  it("stamps a rotation with the issuer its refresh answered to, never one the token endpoint wrote", async () => {
    const storage = await grantStore();
    const coordinator = new OAuthRefreshCoordinator();
    const server = tokenServer(() =>
      Response.json({ ...bearer("access-new", "refresh-new"), issuer: "https://elsewhere.example" }),
    );
    const owner = await flow(storage, coordinator);
    const answer = await (await refresh(coordinator, owner, server.fetch)).json();
    expect(answer).not.toHaveProperty("issuer");
    expect((await storedGrant(storage))?.body?.tokens).toEqual({ ...bearer("access-new", "refresh-new"), issuer });
    expect(await storage.get(GRANT)).not.toContain("elsewhere");
    const repointed = new KvOAuthProvider("svc", storage, REDIRECT, new OAuthRefreshCoordinator());
    expect(await repointed.tokens({ issuer: "https://new-as.example" })).toBeUndefined();
  });

  it.each(["a newer rotation another isolate stored", "another server's grant"])(
    "does not store a late rotation over %s",
    async (landed) => {
      const storage = await grantStore();
      const coordinator = new OAuthRefreshCoordinator();
      const gate = deferred<void>();
      const slow = tokenServer(async () => {
        await gate.promise;
        return Response.json(bearer("access-slow", "refresh-slow"));
      });
      const owner = await flow(storage, coordinator);
      const owning = refresh(coordinator, owner, slow.fetch);
      await slow.entered;
      if (landed === "another server's grant") {
        await new KvOAuthProvider("svc", storage, REDIRECT).saveClientInformation(
          { client_id: "other", redirect_uris: [REDIRECT] },
          { issuer: "https://other-as.example" },
        );
      } else {
        await new KvOAuthProvider("svc", storage, REDIRECT).saveTokens(bearer("access-fast", "refresh-fast"), ISSUER);
      }
      const before = await storage.get(GRANT);
      gate.resolve();
      if (landed === "another server's grant") {
        await expect(owning).rejects.toBeInstanceOf(UnauthorizedError);
      } else {
        const answered = (await (await owning).json()) as OAuthTokens;
        await owner.saveTokens(answered, ISSUER);
      }
      expect(await storage.get(GRANT)).toBe(before);
      expect(before).not.toContain("refresh-slow");
    },
  );

  it("INV-7: sends and commits a refresh whose caller left after its claim was submitted", async () => {
    const backing = await grantStore();
    const submitted = deferred<void>();
    const release = deferred<void>();
    let armed = true;
    const storage: KVStorage = {
      ...backing,
      compareAndSet: async (key, expected, next, options) => {
        if (armed && key.startsWith(oauthRefreshKeys.prefix)) {
          armed = false;
          submitted.resolve();
          await release.promise;
        }
        return backing.compareAndSet(key, expected, next, options);
      },
    };
    const coordinator = new OAuthRefreshCoordinator();
    const server = tokenServer();
    const controller = new AbortController();
    const reason = new Error("caller left");
    const owner = await flow(storage, coordinator, { signal: controller.signal });
    const committing = vi.spyOn(owner, "storeRefresh");
    const owning = refresh(coordinator, owner, server.fetch, "refresh-old", controller.signal);
    await submitted.promise;
    controller.abort(reason);
    await expect(owning).rejects.toBe(reason);
    release.resolve();
    await vi.waitFor(() => expect(committing).toHaveBeenCalledTimes(1));
    await committing.mock.results[0]!.value;
    expect(server.redeemed).toEqual(["refresh-old"]);
    expect((await storedGrant(backing))?.body?.tokens).toEqual({ ...bearer("access-new", "refresh-new"), issuer });
  });

  it("INV-9: records a sent refresh's refusal before dropping its tokens, so an interrupted drop still refuses the token at once", async () => {
    const backing = await grantStore();
    const held = holdingStore(backing, (next) => next !== null && !next.includes("refresh-old"));
    const coordinator = new OAuthRefreshCoordinator();
    const owner = await flow(held.storage, coordinator);
    const lost: FetchLike = async () => {
      throw new TypeError("connection reset after send");
    };
    vi.useFakeTimers();
    try {
      const owning = refresh(coordinator, owner, lost).then(
        () => undefined,
        (error: unknown) => error,
      );
      await held.entered;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await owning).toBeInstanceOf(UnauthorizedError);
      expect((await storedGrant(backing))?.body?.tokens?.refresh_token).toBe("refresh-old");
      const server = tokenServer();
      const isolate = new OAuthRefreshCoordinator();
      const later = await flow(backing, isolate);
      await expect(refresh(isolate, later, server.fetch)).rejects.toBeInstanceOf(UnauthorizedError);
      expect(server.redeemed).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("INV-7: a cleanup whose every write fails still releases joined scopes and the owner partition", async () => {
    const backing = await grantStore();
    let answered = false;
    const storage: KVStorage = {
      ...backing,
      compareAndSet: async (key, expected, next, options) => {
        if (answered) throw new Error("storage unavailable");
        return backing.compareAndSet(key, expected, next, options);
      },
    };
    const released = vi.fn();
    const coordinator = new OAuthRefreshCoordinator(() => released);
    const gate = deferred<void>();
    const server = tokenServer(async () => {
      await gate.promise;
      answered = true;
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    });
    const owning = refresh(coordinator, await flow(storage, coordinator), server.fetch);
    await server.entered;
    const joined = refresh(coordinator, await flow(storage, coordinator), server.fetch).then(
      () => undefined,
      (error: unknown) => error,
    );
    await drain();
    gate.resolve();
    await owning.catch(() => undefined);
    expect(await joined).toBeInstanceOf(Error);
    expect(released).toHaveBeenCalledOnce();
    expect(server.redeemed).toEqual(["refresh-old"]);
  });

  it.each(["the grant still holds them", "a consent landed meanwhile"])(
    "drops refused tokens by compare-and-set before releasing joiners when %s",
    async (phase) => {
      const backing = await grantStore();
      const discarding = phase === "the grant still holds them";
      const held = holdingStore(backing, (next) => discarding && next !== null && !next.includes("refresh-old"));
      const coordinator = new OAuthRefreshCoordinator();
      const gate = deferred<void>();
      const server = tokenServer(async () => {
        await gate.promise;
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      });
      const ownerScope = new AbortController();
      const owner = await flow(held.storage, coordinator, { passive: true, signal: ownerScope.signal });
      const owning = refresh(coordinator, owner, server.fetch, "refresh-old", ownerScope.signal).catch(() => undefined);
      await server.entered;
      const follower = await flow(backing, coordinator, { passive: true });
      const outcomes = [
        refresh(coordinator, follower, server.fetch).then(
          () => undefined,
          (error: unknown) => error,
        ),
      ];
      await drain();
      if (!discarding)
        await new KvOAuthProvider("svc", backing, REDIRECT).saveTokens(bearer("access-fresh", "refresh-fresh"), ISSUER);
      gate.resolve();
      if (discarding) {
        await held.entered;
        ownerScope.abort(new DOMException("Owner scope ended", "AbortError"));
        const late = await flow(backing, coordinator, { passive: true });
        outcomes.push(
          refresh(coordinator, late, server.fetch).then(
            () => undefined,
            (error: unknown) => error,
          ),
        );
        await drain();
        held.release();
      }
      await owning;
      for (const outcome of await Promise.all(outcomes)) {
        expect(outcome).toEqual(new Error("OAuth refresh failed with HTTP 400."));
      }
      expect(server.redeemed).toEqual(["refresh-old"]);
      await expect(follower.invalidateCredentials("tokens")).rejects.toBeInstanceOf(UnauthorizedError);
      const tokens = (await storedGrant(backing))?.body?.tokens;
      if (discarding) expect(tokens).toBeUndefined();
      else expect(tokens).toMatchObject({ refresh_token: "refresh-fresh" });
    },
  );

  it.each(["streamed", "declared"] as const)(
    "bounds a successful token response's read and permanently refuses its ambiguous %s oversized answer (#1373)",
    async (shape) => {
      const storage = await grantStore();
      const coordinator = new OAuthRefreshCoordinator();
      let pulled = 0;
      let cancelled = false;
      const oversized: FetchLike = async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              pulled++;
              controller.enqueue(new Uint8Array(4096).fill(32));
              if (pulled === 100) controller.close();
            },
            cancel() {
              cancelled = true;
            },
          }),
          shape === "declared" ? { headers: { "content-length": String(100 * 4096) } } : {},
        );
      const owner = await flow(storage, coordinator, { passive: true });
      await expect(refresh(coordinator, owner, oversized)).rejects.toBeInstanceOf(UnauthorizedError);
      expect(cancelled).toBe(true);
      expect(pulled).toBeLessThanOrEqual(shape === "declared" ? 1 : 18);
      await expect(owner.state()).rejects.toThrow("Authorization required");
      const server = tokenServer();
      expect((await storedGrant(storage))?.body?.tokens).toBeUndefined();
      expect((await refresh(coordinator, await flow(storage, coordinator), server.fetch)).status).toBe(400);
      expect(server.redeemed).toEqual([]);
    },
  );

  it("shares exactly one rotating-token grant in each of two waves of eight scopes", async () => {
    const storage = memoryStorage();
    await seedGrant(storage, {
      issuer,
      client: {
        value: { client_id: "connecta-client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
      },
      tokens: { access_token: "access-old", token_type: "Bearer", refresh_token: "refresh-old" },
    });
    let wave = 0;
    let oldTokenRequests = 0;
    const redeemed: string[] = [];
    let rejected = deferred<void>();
    let tokenEntered = deferred<void>();
    let tokenGate = deferred<void>();
    vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
      const known = discovery(input);
      if (known) return known;
      const url = new URL(input);
      if (url.href === TOKEN_URL) {
        const token = (init.body as URLSearchParams).get("refresh_token")!;
        expect(redeemed).not.toContain(token);
        redeemed.push(token);
        expect(token).toBe(wave === 0 ? "refresh-old" : "refresh-new");
        tokenEntered.resolve();
        await tokenGate.promise;
        return Response.json(
          wave === 0 ? bearer("access-new", "refresh-new") : bearer("access-second", "refresh-second"),
        );
      }
      if (url.href !== mcpUrl) throw new Error(`Unexpected OAuth test request: ${url.href}`);
      if (init.method !== "POST") return new Response(null, { status: 405 });
      const authorization = new Headers(init.headers).get("authorization");
      if (authorization === (wave === 0 ? "Bearer access-old" : "Bearer access-new")) {
        if (++oldTokenRequests === 8) rejected.resolve();
        return unauthorized();
      }
      expect(authorization).toBe(wave === 0 ? "Bearer access-new" : "Bearer access-second");
      return mcpAnswer(init);
    });
    const connector = remoteMcp("svc", { url: mcpUrl, auth: { type: "oauth" }, versionNegotiation: "legacy" });
    try {
      for (wave = 0; wave < 2; wave++) {
        await invalidateCatalogCache(storage, "svc");
        oldTokenRequests = 0;
        rejected = deferred<void>();
        tokenEntered = deferred<void>();
        tokenGate = deferred<void>();
        const scopes = Array.from({ length: 8 }, () => ({ ...ctx(storage), requestScope: {} }));
        const calls = Promise.all(scopes.map((scope) => connector.listTools(scope)));
        await Promise.all([rejected.promise, tokenEntered.promise]);
        expect(redeemed).toHaveLength(wave + 1);
        tokenGate.resolve();
        await expect(calls).resolves.toEqual(Array.from({ length: 8 }, () => []));
        expect(oldTokenRequests).toBe(8);
        expect(redeemed).toHaveLength(wave + 1);
        expect((await storedGrant(storage))?.body?.tokens).toMatchObject(
          wave === 0 ? bearer("access-new", "refresh-new") : bearer("access-second", "refresh-second"),
        );
        await Promise.all(scopes.map((scope) => connector.closeScope?.(scope)));
      }
    } finally {
      vi.unstubAllGlobals();
    }
    expect(redeemed).toEqual(["refresh-old", "refresh-new"]);
  });

  it.each(["status", "late-answer"])(
    "retains a personal registry during %s and recovers idle eviction capacity",
    async (phase) => {
      const owner = await identityStorageKey({ namespace: "synthetic", id: "alice" });
      const grantKey = `${keyScopes.principal(owner)}${keyScopes.connector("svc")}${GRANT}`;
      const backing = memoryStorage();
      const entered = deferred<void>();
      const release = deferred<void>();
      const writeEntered = deferred<void>();
      const writeRelease = deferred<void>();
      let grantReads = 0;
      const storage: KVStorage = {
        ...backing,
        async get(key) {
          if (key === grantKey) grantReads++;
          return backing.get(key);
        },
        async compareAndSet(key, expected, next, options) {
          if (phase === "late-answer" && key === grantKey && next?.includes("rotated-refresh")) {
            writeEntered.resolve();
            await writeRelease.promise;
          }
          return backing.compareAndSet(key, expected, next, options);
        },
      };
      const connector = remoteMcp("svc", {
        url: mcpUrl,
        auth: { type: "oauth" },
        authScope: "personal",
        versionNegotiation: "legacy",
      });
      const root = makeRegistry([connector], { storage });
      const active = root.personalRegistry(owner);
      const view = () => root.scoped({ connectorIds: "all", principalKey: owner });
      const seeder = new KvOAuthProvider("svc", view().contextFor("svc", BASE).storage, REDIRECT);
      await seeder.saveClientInformation(
        { client_id: "synthetic", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
        ISSUER,
      );
      await seeder.saveTokens(bearer("old", "old-refresh"), ISSUER);
      const downstream = httpDownstream(() => {}, { url: mcpUrl });
      let redemptions = 0;
      let refusals = 0;
      const bothRefused = deferred<void>();
      vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
        const known = discovery(input);
        if (known) return known;
        if (new URL(input).href === TOKEN_URL) {
          redemptions++;
          expect((init.body as URLSearchParams).get("refresh_token")).toBe("old-refresh");
          entered.resolve();
          await release.promise;
          return Response.json(bearer("new", "rotated-refresh"));
        }
        if (new Headers(init.headers).get("authorization") !== "Bearer new") {
          if (++refusals === 2) bothRefused.resolve();
          return unauthorized();
        }
        return downstream.fetch(input, init);
      });
      const controller = new AbortController();
      const statusScopes = [{}, {}, {}];
      const pending: Promise<unknown>[] = [];
      try {
        const first = view().statusFor("svc", BASE, statusScopes[0], { signal: controller.signal });
        pending.push(first);
        await entered.promise;
        if (phase === "late-answer") {
          controller.abort(new Error("synthetic owner left before answer"));
          await first;
        }
        for (let i = 0; i < 1_024; i++) root.personalRegistry(`filler:${i}`);
        expect(root.personalRegistry(owner)).toBe(active);
        if (phase === "late-answer") {
          release.resolve();
          await writeEntered.promise;
          for (let i = 0; i < 1_024; i++) root.personalRegistry(`late:${i}`);
          expect(root.personalRegistry(owner)).toBe(active);
          writeRelease.resolve();
          await vi.waitFor(async () =>
            expect(await seeder.tokens()).toMatchObject({ refresh_token: "rotated-refresh" }),
          );
        }
        const second = view().statusFor("svc", BASE, statusScopes[1]);
        pending.push(second);
        if (phase !== "late-answer") await bothRefused.promise;
        let reads = -1;
        while (reads !== grantReads) {
          reads = grantReads;
          for (let i = 0; i < 5; i++) await drain();
        }
        release.resolve();
        await Promise.all(pending);
        expect((await view().statusFor("svc", BASE, statusScopes[2])).state).toBe("ok");
        expect(redemptions).toBe(1);
        for (let i = 0; i < 1_024; i++) root.personalRegistry(`idle:${i}`);
        expect(root.personalRegistry(owner)).not.toBe(active);
      } finally {
        release.resolve();
        writeRelease.resolve();
        await Promise.allSettled(pending);
        await Promise.all(statusScopes.map((scope) => connector.closeScope?.(active.contextFor("svc", BASE, scope))));
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(["initial", "disconnect"])(
    "isolates personal registry refreshes with %s epochs while coalescing each owner's scopes",
    async (epoch) => {
      const connector = remoteMcp("svc", {
        url: mcpUrl,
        auth: { type: "oauth" },
        authScope: "personal",
        versionNegotiation: "legacy",
      });
      const registry = makeRegistry([connector]);
      const principalKeys = await Promise.all(
        ["alice", "bob"].map((id) => identityStorageKey({ namespace: "synthetic", id })),
      );
      const ownerViews = principalKeys.map((principalKey) => registry.scoped({ connectorIds: "all", principalKey }));
      const scopes = ownerViews.map((view, owner) => [
        view.contextFor("svc", BASE),
        registry.scoped({ connectorIds: "all", principalKey: principalKeys[owner]! }).contextFor("svc", BASE),
      ]);
      const gates = [deferred<void>(), deferred<void>()];
      const entered = [deferred<void>(), deferred<void>()];
      const rejected = [deferred<void>(), deferred<void>()];
      const counts = [0, 0];
      const oldRequests = [0, 0];
      const outcomes: Promise<unknown>[] = [];
      for (let owner = 0; owner < 2; owner++) {
        const p = new KvOAuthProvider("svc", scopes[owner]![0]!.storage, REDIRECT);
        if (epoch !== "initial") await p.resetAuthorization();
        await p.saveClientInformation(
          { client_id: `client-${owner}`, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
          ISSUER,
        );
        await p.saveTokens(bearer(`old-${owner}`, `refresh-${owner}`), ISSUER);
      }
      vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
        const known = discovery(input);
        if (known) return known;
        if (new URL(input).href === TOKEN_URL) {
          const owner = Number((init.body as URLSearchParams).get("refresh_token")!.slice(-1));
          counts[owner] = counts[owner]! + 1;
          entered[owner]!.resolve();
          await gates[owner]!.promise;
          return Response.json(bearer(`new-${owner}`, `rotated-${owner}`));
        }
        if (init.method !== "POST") return new Response(null, { status: 405 });
        const authorization = new Headers(init.headers).get("authorization")!;
        const owner = Number(authorization.slice(-1));
        if (authorization === `Bearer old-${owner}`) {
          if (++oldRequests[owner]! === 2) rejected[owner]!.resolve();
          return unauthorized();
        }
        expect(authorization).toBe(`Bearer new-${owner}`);
        return mcpAnswer(init);
      });
      try {
        const a = Promise.all(scopes[0]!.map((scope) => connector.listTools(scope)));
        const aOutcome = a.then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        outcomes.push(aOutcome);
        await Promise.all([entered[0]!.promise, rejected[0]!.promise]);
        const b = Promise.all(scopes[1]!.map((scope) => connector.listTools(scope)));
        const bOutcome = b.then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        outcomes.push(bOutcome);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.all([entered[1]!.promise, rejected[1]!.promise]),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("Bob's refresh waited on Alice's partition")), 1_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        expect(counts).toEqual([1, 1]);
        if (epoch === "disconnect") await connector.disconnectAuth!(ownerViews[0]!.contextFor("svc", BASE));
        gates[1]!.resolve();
        expect(await bOutcome).toEqual({ value: [[], []] });
        gates[0]!.resolve();
        if (epoch === "disconnect") expect(await aOutcome).toHaveProperty("error");
        else expect(await aOutcome).toEqual({ value: [[], []] });
        expect(counts).toEqual([1, 1]);
        for (let owner = 0; owner < 2; owner++) {
          const saved = await new KvOAuthProvider("svc", scopes[owner]![0]!.storage, REDIRECT).tokens();
          if (epoch === "disconnect" && owner === 0) expect(saved).toBeUndefined();
          else expect(saved).toMatchObject({ access_token: `new-${owner}`, refresh_token: `rotated-${owner}` });
        }
      } finally {
        gates.forEach((gate) => gate.resolve());
        await Promise.all(outcomes);
        await Promise.all(scopes.flat().map((scope) => connector.closeScope?.(scope)));
        vi.unstubAllGlobals();
      }
    },
  );
});

describe("refresh response classification", () => {
  it.each([
    ["an access token", { access_token: "issued" }],
    ["a refresh token", { refresh_token: "rotated" }],
  ])("treats a failure status whose body carries %s as a possible rotation, not a dead grant", async (_label, body) => {
    await expect(refreshResponseOutcome(Response.json(body, { status: 500 }))).rejects.toThrow(
      /may contain a rotation/,
    );
  });

  it("refuses a non-JSON failure as a dead grant", async () => {
    const outcome = await refreshResponseOutcome(new Response("<html>bad gateway</html>", { status: 502 }));
    expect(outcome).toMatchObject({ verdict: { kind: "dead" } });
  });
});

describe("a refreshed token's lifetime", () => {
  it.each<[unknown, number | undefined]>([
    [3600, 3600],
    ["3600", 3600],
    ["0", 0],
    [undefined, undefined],
    [null, undefined],
    ["", undefined],
    [" ", undefined],
    [-1, undefined],
    ["-1", undefined],
    ["1e3", undefined],
    ["0x10", undefined],
    ["120.0", 120],
    ["120.5", 120],
    ["120.99999999999999999999", 120],
    [120.5, 120],
    ["120.", undefined],
    [".5", undefined],
    ["+120", undefined],
    [" 120", undefined],
    [true, undefined],
    [[], undefined],
    [1e20, undefined],
    ["99999999999999999999", undefined],
  ])("reads expires_in %j as %j seconds", async (sent, seconds) => {
    const answer = () => Response.json({ ...bearer("a1", "r1"), expires_in: sent });
    const read = { ...bearer("a1", "r1"), ...(seconds === undefined ? {} : { expires_in: seconds }) };
    expect((await refreshResponseOutcome(answer())).tokens).toEqual(read);
    const signIn = await sdkSafeTokenResponse(answer());
    expect(signIn.refused).toBe(false);
    expect(await signIn.forSdk.json()).toEqual(read);
  });

  it.each(["soon", "3600s", {}, "9".repeat(400)])(
    "still refuses a token response whose expires_in is %j",
    async (sent) => {
      const answer = () => Response.json({ ...bearer("a1", "r1"), expires_in: sent });
      await expect(refreshResponseOutcome(answer())).rejects.toThrow(/did not match the token schema/);
      expect((await sdkSafeTokenResponse(answer())).refused).toBe(true);
    },
  );

  it("stores the expiry of a lifetime sent as text, so the next call renews before it lapses", async () => {
    const storage = await grantStore();
    const coordinator = new OAuthRefreshCoordinator();
    const provider = await flow(storage, coordinator);
    const server = tokenServer(() => Response.json({ ...bearer("access-new", "refresh-new"), expires_in: "3600" }));
    const sentAt = Date.now();
    await refresh(coordinator, provider, server.fetch);
    const body = (await storedGrant(storage))?.body;
    expect(body?.tokens?.expires_in).toBe(3600);
    expect(body?.expiresAt).toBeGreaterThanOrEqual(sentAt + 3_600_000);
    const later = await flow(storage, new OAuthRefreshCoordinator());
    expect(later.renewalDue()).toBeUndefined();
    expect(later.renewalDue(sentAt + 3_600_000)).toBe("access-new");
  });
});

describe("a caller's wait on refresh preparation", () => {
  it("INV-7: starts no preparation read once its caller has left, and rejects with the caller's reason", async () => {
    const controller = new AbortController();
    const reason = new Error("caller left");
    const waiting = refreshWait(controller.signal);
    controller.abort(reason);
    const read = vi.fn(async () => "grant");
    await expect(waiting.run(read)).rejects.toBe(reason);
    expect(read).not.toHaveBeenCalled();
    waiting.close();
  });

  it("INV-7: hands back no preparation read that settles as its caller leaves", async () => {
    const controller = new AbortController();
    const reason = new Error("caller left");
    const waiting = refreshWait(controller.signal);
    const settledAsCallerLeaves = () =>
      Promise.resolve("grant").then((value) => {
        controller.abort(reason);
        return value;
      });
    await expect(waiting.run(settledAsCallerLeaves)).rejects.toBe(reason);
    waiting.close();
  });

  it("INV-7: cancellation stops reaching the wait once the claim is submitted, while the wait's own deadline still runs", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const waiting = refreshWait(controller.signal, 1_000);
      waiting.transfer();
      controller.abort(new Error("caller left"));
      expect(waiting.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(waiting.signal.aborted).toBe(true);
      waiting.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("INV-7: bounds a preparation read that never answers by the caller's cancellation", async () => {
    const backing = await grantStore();
    let reads = Infinity;
    const storage: KVStorage = {
      ...backing,
      get: (key) => (key === GRANT && reads-- <= 0 ? new Promise<never>(() => {}) : backing.get(key)),
    };
    const coordinator = new OAuthRefreshCoordinator();
    const provider = await flow(storage, coordinator);
    const server = tokenServer();
    const controller = new AbortController();
    const reason = new Error("caller left");
    reads = 0;
    const refreshing = refresh(coordinator, provider, server.fetch, "refresh-old", controller.signal);
    await drain();
    controller.abort(reason);
    await expect(refreshing).rejects.toBe(reason);
    expect(server.redeemed).toEqual([]);
  });

  it("INV-7: a joined scope that leaves before the flight answers rejects with its own reason and adopts nothing", async () => {
    const storage = await grantStore();
    const coordinator = new OAuthRefreshCoordinator();
    const gate = deferred<void>();
    const server = tokenServer(async () => {
      await gate.promise;
      return Response.json(bearer("access-new", "refresh-new"));
    });
    const owning = refresh(coordinator, await flow(storage, coordinator), server.fetch);
    await server.entered;
    const controller = new AbortController();
    const reason = new Error("joiner left");
    const joiner = await flow(storage, coordinator);
    const joined = refresh(coordinator, joiner, server.fetch, "refresh-old", controller.signal);
    await drain();
    gate.resolve();
    controller.abort(reason);
    await expect(joined).rejects.toBe(reason);
    expect((await owning).status).toBe(200);
    expect(server.redeemed).toEqual(["refresh-old"]);
  });
});

describe("waiting on another isolate's refresh", () => {
  const untimed = () => new AbortController().signal;
  const HOLDER_ALIVE = { ttlSeconds: 120 };
  async function records(epoch = "v3:seeded") {
    const backing = await grantStore();
    const digest = await oauthStateDigest("refresh-old");
    return {
      backing,
      lease: oauthRefreshKeys.lease(epoch, digest),
      spent: oauthRefreshSpentKeys.spent(digest),
      active: (holder: string, at = epoch) => oauthRefreshActiveKeys.holder(at, holder),
      tokens: await refreshTokensDigest(bearer("access-old", "refresh-old")),
    };
  }
  const leaseRecord = (fields: Record<string, unknown>) =>
    JSON.stringify({ connectaOAuthRefresh: 1, expiresAt: Date.now() + 120_000, ...fields });
  const spentRecord = (fields: Record<string, unknown>) =>
    JSON.stringify({ connectaOAuthRefreshSpent: 1, epoch: "v3:seeded", ...fields });

  it("takes over another isolate's unsent claim once its lease has expired", async () => {
    const { backing, lease } = await records();
    await backing.set(lease, leaseRecord({ holder: "elsewhere", state: "claimed", expiresAt: Date.now() - 1 }));
    const provider = await flow(backing, new OAuthRefreshCoordinator());
    const claim = await provider.claimRefresh("v3:seeded", "refresh-old", untimed());
    expect(claim).toMatchObject({ key: lease });
    expect(JSON.parse((await backing.get(lease))!)).toMatchObject({ state: "claimed" });
    expect(JSON.parse((await backing.get(lease))!).holder).not.toBe("elsewhere");
  });

  it("INV-9: keeps waiting on a sent refresh whose holder is alive, whatever the lease's clock says", async () => {
    const { backing, lease, spent, active } = await records();
    const sent = leaseRecord({
      holder: "elsewhere",
      state: "dispatched",
      activeKey: active("elsewhere"),
      expiresAt: 0,
    });
    await backing.set(lease, sent);
    await backing.set(active("elsewhere"), JSON.stringify({ connectaOAuthRefresh: 1 }), HOLDER_ALIVE);
    await backing.set(
      spent,
      spentRecord({ holder: "elsewhere", activeKey: active("elsewhere"), state: "outstanding" }),
    );
    let polls = 0;
    const storage: KVStorage = {
      ...backing,
      get: (key) => {
        if (key === lease) polls++;
        return backing.get(key);
      },
    };
    const provider = await flow(storage, new OAuthRefreshCoordinator());
    const caller = new AbortController();
    vi.useFakeTimers();
    try {
      let settled = false;
      const claiming = provider.claimRefresh("v3:seeded", "refresh-old", caller.signal).finally(() => {
        settled = true;
      });
      claiming.catch(() => {});
      await vi.waitFor(() => expect(polls).toBeGreaterThanOrEqual(4), { timeout: 10_000, interval: 50 });
      expect(settled).toBe(false);
      expect(await backing.get(lease)).toBe(sent);
      caller.abort(new Error("caller left"));
      await expect(claiming).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      vi.useRealTimers();
    }
    expect(await backing.get(lease)).toBe(sent);
  }, 20_000);

  it("INV-9: leaves a live holder's outstanding send outstanding after a reset swept its lease", async () => {
    const { backing, spent, active } = await records();
    const outstanding = spentRecord({
      epoch: "v3:before-reset",
      holder: "elsewhere",
      activeKey: active("elsewhere", "v3:before-reset"),
      state: "outstanding",
    });
    await backing.set(spent, outstanding);
    await backing.set(
      active("elsewhere", "v3:before-reset"),
      JSON.stringify({ connectaOAuthRefresh: 1 }),
      HOLDER_ALIVE,
    );
    const provider = await flow(backing, new OAuthRefreshCoordinator());
    await expect(provider.claimRefresh("v3:seeded", "refresh-old", untimed())).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    expect(await backing.get(spent)).toBe(outstanding);
  });

  it.each([
    ["the holder that completed it", "done", "claims"],
    ["another holder", "other", "refuses"],
  ] as const)(
    "INV-9: reuses a completed refresh's token only when its resolved send belongs to %s",
    async (_name, resolvedBy, verdict) => {
      const { backing, lease, spent, active, tokens } = await records();
      await backing.set(
        lease,
        leaseRecord({ holder: "done", state: "dispatched", completed: true, tokenDigest: tokens }),
      );
      await backing.set(
        spent,
        spentRecord({ holder: resolvedBy, activeKey: active(resolvedBy), state: "resolved", resolvedAt: Date.now() }),
      );
      const provider = await flow(backing, new OAuthRefreshCoordinator());
      const claiming = provider.claimRefresh("v3:seeded", "refresh-old", untimed());
      if (verdict === "claims") await expect(claiming).resolves.toMatchObject({ key: lease });
      else await expect(claiming).rejects.toBeInstanceOf(UnauthorizedError);
    },
  );

  it("INV-9: an isolate whose unsent claim another isolate took over sends nothing", async () => {
    const { backing, lease } = await records();
    const provider = await flow(backing, new OAuthRefreshCoordinator());
    const claim = await provider.claimRefresh("v3:seeded", "refresh-old", untimed());
    if (claim instanceof Response) throw new Error("expected a lease");
    const takenOver = leaseRecord({ holder: "elsewhere", state: "claimed" });
    await backing.set(lease, takenOver);
    const send = vi.fn(async () => Response.json(bearer("access-new", "refresh-new")));
    const waiting = refreshWait(untimed());
    try {
      await expect(provider.dispatchRefresh(claim, send, waiting)).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      waiting.close();
    }
    expect(send).not.toHaveBeenCalled();
    expect(await backing.get(lease)).toBe(takenOver);
  });

  it("INV-9: rereads a lease that a newer generation advanced between its reads instead of refusing a live grant", async () => {
    const { backing, lease, spent, active, tokens } = await records();
    const completedBy = (holder: string) =>
      leaseRecord({ holder, state: "dispatched", completed: true, tokenDigest: tokens });
    await backing.set(lease, completedBy("first"));
    await backing.set(
      spent,
      spentRecord({ holder: "second", activeKey: active("second"), state: "resolved", resolvedAt: Date.now() }),
    );
    let leaseReads = 0;
    const storage: KVStorage = {
      ...backing,
      get: async (key) => {
        if (key === lease && ++leaseReads === 2) await backing.set(lease, completedBy("second"));
        return backing.get(key);
      },
    };
    const provider = await flow(storage, new OAuthRefreshCoordinator());
    await expect(provider.claimRefresh("v3:seeded", "refresh-old", untimed())).resolves.toMatchObject({
      key: lease,
    });
  });

  it("INV-9: sends nothing when another isolate spends the refresh token between its claim and its send", async () => {
    const { backing, spent, active } = await records();
    const elsewhere = spentRecord({ holder: "elsewhere", activeKey: active("elsewhere"), state: "outstanding" });
    const storage: KVStorage = {
      ...backing,
      compareAndSet: async (key, expected, next, options) => {
        if (key === spent && (await backing.get(spent)) === null) await backing.set(spent, elsewhere);
        return backing.compareAndSet(key, expected, next, options);
      },
    };
    const coordinator = new OAuthRefreshCoordinator();
    const server = tokenServer();
    await expect(refresh(coordinator, await flow(storage, coordinator), server.fetch)).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    expect(server.redeemed).toEqual([]);
    expect(await backing.get(spent)).toBe(elsewhere);
  });

  it("INV-9: answers a committed refresh even when recording its send as resolved fails", async () => {
    const { backing, spent } = await records();
    const storage: KVStorage = {
      ...backing,
      compareAndSet: async (key, expected, next, options) => {
        if (key === spent && next?.includes('"resolved"')) throw new Error("storage unavailable");
        return backing.compareAndSet(key, expected, next, options);
      },
    };
    const coordinator = new OAuthRefreshCoordinator();
    const server = tokenServer();
    const answer = await refresh(coordinator, await flow(storage, coordinator), server.fetch);
    expect(answer.status).toBe(200);
    expect(server.redeemed).toEqual(["refresh-old"]);
    expect((await storedGrant(backing))?.body?.tokens).toMatchObject({ refresh_token: "refresh-new" });
    expect(JSON.parse((await backing.get(spent))!)).toMatchObject({ state: "outstanding" });
  });

  it("INV-9: commits a refresh whose grant write landed but whose answer was lost, with one token request", async () => {
    const backing = await grantStore();
    let lost = true;
    const storage: KVStorage = {
      ...backing,
      compareAndSet: async (key, expected, next, options) => {
        const written = await backing.compareAndSet(key, expected, next, options);
        if (lost && key === GRANT && next?.includes("refresh-new")) {
          lost = false;
          throw new Error("answer lost");
        }
        return written;
      },
    };
    const coordinator = new OAuthRefreshCoordinator();
    const server = tokenServer();
    const answer = await refresh(coordinator, await flow(storage, coordinator), server.fetch);
    expect(answer.status).toBe(200);
    expect(server.redeemed).toEqual(["refresh-old"]);
    expect((await storedGrant(backing))?.body?.tokens).toMatchObject({ refresh_token: "refresh-new" });
  });

  it("INV-9: answers a refused refresh as refused even when dropping the refused tokens fails", async () => {
    const backing = await grantStore();
    let answered = false;
    const storage: KVStorage = {
      ...backing,
      compareAndSet: async (key, expected, next, options) => {
        if (answered && key === GRANT) throw new Error("storage unavailable");
        return backing.compareAndSet(key, expected, next, options);
      },
    };
    const coordinator = new OAuthRefreshCoordinator();
    const server = tokenServer(() => {
      answered = true;
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    });
    const answer = await refresh(coordinator, await flow(storage, coordinator), server.fetch);
    expect(answer.status).toBe(400);
    expect(server.redeemed).toEqual(["refresh-old"]);
  });

  it("INV-9: tells a later isolate that a refused refresh was refused, not that its outcome is unknown", async () => {
    const backing = await grantStore();
    const epoch = (await storedGrant(backing))!.epoch;
    let answered = false;
    const storage: KVStorage = {
      ...backing,
      compareAndSet: async (key, expected, next, options) => {
        if (answered && key === GRANT) throw new Error("storage unavailable");
        return backing.compareAndSet(key, expected, next, options);
      },
    };
    const coordinator = new OAuthRefreshCoordinator();
    const server = tokenServer(() => {
      answered = true;
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    });
    expect((await refresh(coordinator, await flow(storage, coordinator), server.fetch)).status).toBe(400);
    const later = await flow(backing, new OAuthRefreshCoordinator());
    await expect(later.claimRefresh(epoch, "refresh-old", untimed())).rejects.toThrow(
      "OAuth refresh grant is no longer active.",
    );
    expect(server.redeemed).toEqual(["refresh-old"]);
  });

  it("INV-7: sends nothing when the refresh's own deadline passes while its send is being recorded", async () => {
    const { backing, spent } = await records();
    const recording = deferred<void>();
    const release = deferred<void>();
    const storage: KVStorage = {
      ...backing,
      compareAndSet: async (key, expected, next, options) => {
        if (key === spent && next?.includes('"outstanding"')) {
          recording.resolve();
          await release.promise;
        }
        return backing.compareAndSet(key, expected, next, options);
      },
    };
    const coordinator = new OAuthRefreshCoordinator();
    const server = tokenServer();
    const owner = await flow(storage, coordinator);
    vi.useFakeTimers();
    try {
      const owning = refresh(coordinator, owner, server.fetch).then(
        () => undefined,
        (error: unknown) => error,
      );
      await recording.promise;
      await vi.advanceTimersByTimeAsync(40_000);
      release.resolve();
      await vi.advanceTimersByTimeAsync(40_000);
      expect(await owning).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }
    expect(server.redeemed).toEqual([]);
  });

  it("INV-9: a reset keeps the liveness of a refresh still in flight in the replaced epoch", async () => {
    const backing = await grantStore();
    const provider = await flow(backing, new OAuthRefreshCoordinator());
    const replaced = (await storedGrant(backing))!.epoch;
    const { lease, active } = await records(replaced);
    await backing.set(lease, leaseRecord({ holder: "elsewhere", state: "dispatched", activeKey: active("elsewhere") }));
    await backing.set(active("elsewhere"), JSON.stringify({ connectaOAuthRefresh: 1 }), HOLDER_ALIVE);
    await provider.resetAuthorization(false);
    expect((await storedGrant(backing))!.epoch).not.toBe(replaced);
    expect(await backing.get(lease)).toBeNull();
    expect(await backing.get(active("elsewhere"))).not.toBeNull();
  });

  it("INV-7: polls one batch of lease, grant and spent record, backing off until the caller's deadline", async () => {
    const backing = await grantStore();
    const digest = await oauthStateDigest("refresh-old");
    const lease = oauthRefreshKeys.lease("v3:seeded", digest);
    await backing.set(
      lease,
      JSON.stringify({
        connectaOAuthRefresh: 1,
        holder: "elsewhere",
        state: "claimed",
        expiresAt: Date.now() + 120_000,
      }),
    );
    const reads: { key: string; at: number }[] = [];
    const storage: KVStorage = {
      ...backing,
      get: async (key) => {
        reads.push({ key, at: Date.now() });
        return backing.get(key);
      },
    };
    const provider = await flow(storage, new OAuthRefreshCoordinator());
    reads.length = 0;
    const started = Date.now();
    await expect(provider.claimRefresh("v3:seeded", "refresh-old", AbortSignal.timeout(1_600))).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(Date.now() - started).toBeLessThan(1_900);
    const polls = reads.filter(({ key }) => key === lease);
    expect(reads.map(({ key }) => key)).toEqual(
      polls.flatMap(() => [lease, GRANT, oauthRefreshSpentKeys.spent(digest)]),
    );
    expect(polls.length).toBeGreaterThanOrEqual(4);
    expect(polls.length).toBeLessThanOrEqual(6);
    polls.slice(1).forEach((poll, i) => expect(poll.at - polls[i]!.at).toBeGreaterThanOrEqual(50 * 2 ** i - 5));
  });
});

describe("early renewal through the coordinator", () => {
  const near = { access_token: "a0", refresh_token: "r0", token_type: "Bearer", expires_in: 30 };
  const renewed = { access_token: "a1", refresh_token: "r1", token_type: "Bearer", expires_in: 3600 };
  async function nearExpiry(): Promise<KVStorage> {
    const storage = memoryStorage();
    await seedGrant(storage, { issuer, tokens: near, expiresAt: Date.now() + 30_000 });
    return storage;
  }
  const renew = (
    coordinator: OAuthRefreshCoordinator,
    provider: KvOAuthProvider,
    fetch: FetchLike,
    refreshToken = "r0",
    due = "a0",
  ) => earlyRenewalFetch(coordinator.coordinatedFetch(provider, fetch), due)(TOKEN_URL, refreshInit(refreshToken));

  it("eight isolates spend one rotating refresh token, and a later early renewal adopts it", async () => {
    const storage = await nearExpiry();
    const coordinators = Array.from({ length: 8 }, () => new OAuthRefreshCoordinator());
    const flows = await Promise.all(coordinators.map((c) => flow(storage, c, { passive: true })));
    const held = deferred<void>();
    const server = tokenServer(async () => {
      await held.promise;
      return Response.json(renewed);
    });
    const renewals = flows.map((provider, i) => renew(coordinators[i]!, provider, server.fetch));
    await server.entered;
    held.resolve();
    const answers = await Promise.all((await Promise.all(renewals)).map((r) => r.json() as Promise<OAuthTokens>));
    expect(answers).toEqual(Array.from({ length: 8 }, () => renewed));
    expect(server.redeemed).toEqual(["r0"]);
    const coordinator = new OAuthRefreshCoordinator();
    const late = await flow(storage, coordinator, { passive: true });
    expect(await late.tokens(ISSUER)).toMatchObject(renewed);
    expect(await (await renew(coordinator, late, server.fetch, "r1")).json()).toEqual(renewed);
    expect(server.redeemed).toEqual(["r0"]);
    expect((await storedGrant(storage))?.body?.tokens).toMatchObject(renewed);
  });

  it("a disconnect while an early renewal is in flight fences its commit", async () => {
    const storage = await nearExpiry();
    const coordinator = new OAuthRefreshCoordinator();
    const provider = await flow(storage, coordinator, { passive: true });
    const held = deferred<void>();
    const server = tokenServer(async () => {
      await held.promise;
      return Response.json(renewed);
    });
    const renewal = expect(renew(coordinator, provider, server.fetch)).rejects.toThrow();
    await server.entered;
    const operator = new KvOAuthProvider("svc", storage, REDIRECT, new OAuthRefreshCoordinator());
    await operator.resetAuthorization(true);
    held.resolve();
    await renewal;
    expect(await operator.operatorDisconnected()).toBe(true);
    expect((await storedGrant(storage))?.body?.tokens).toBeUndefined();
  });
});
