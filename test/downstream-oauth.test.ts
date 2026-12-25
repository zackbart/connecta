import type { OAuthClientInformationFull, OAuthDiscoveryState, OAuthTokens } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { META_ROUTES } from "../src/agent-routes.js";
import { KvOAuthProvider, oauthStateDigest } from "../src/auth/downstream-oauth.js";
import { CredentialVault } from "../src/credentials.js";
import { classifyCallError, ConnectorCallError } from "../src/errors.js";
import { vaultOAuthSealer, type OAuthStateSealer } from "../src/oauth-sealing.js";
import { memoryStorage } from "../src/storage/memory.js";
import {
  OAUTH_FLOW_TTL_SECONDS,
  oauthConnectKeys,
  oauthFlowKeys,
  oauthGrantKeys,
  oauthRefreshSpentKeys,
} from "../src/storage/keys.js";
import type { KVStorage, Logger } from "../src/types.js";
import { required, silentLogger, TEST_VAULT_KEY } from "./helpers.js";
import { deferred, spyLogger } from "./fixtures/misc.js";
import { consentKey, storedGrant } from "./fixtures/oauth.js";

const BASE = "https://connecta.test";
const REDIRECT = `${BASE}/oauth/callback/svc`;
const GRANT = oauthGrantKeys.grant;
const ISSUER = "https://auth.example";
const ctxA = { issuer: ISSUER };
const ctxB = { issuer: "https://auth-b.example" };
const BINDING = "same-config";
const OTHER_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
const SUPERSEDED = /authorization changed while this request was in flight\./;

const tokens: OAuthTokens = {
  access_token: "secret-access",
  token_type: "Bearer",
  refresh_token: "secret-refresh",
};
const client: OAuthClientInformationFull = {
  client_id: "dcr-client",
  client_secret: "dcr-secret",
  redirect_uris: [REDIRECT],
};
const discovery: OAuthDiscoveryState = { authorizationServerUrl: ISSUER };

function provider(
  storage: KVStorage = memoryStorage(),
  opts: {
    sealer?: OAuthStateSealer;
    signal?: AbortSignal;
    binding?: string;
  } = {},
): KvOAuthProvider {
  return new KvOAuthProvider("svc", storage, REDIRECT, undefined, true, opts.sealer, opts.signal, opts.binding);
}

function sealerFor(
  key = TEST_VAULT_KEY,
  logger: Logger = silentLogger,
  connectorId = "svc",
  owner?: string,
): OAuthStateSealer {
  return required(vaultOAuthSealer(new CredentialVault(memoryStorage(), key), connectorId, owner, logger));
}

async function publish(
  p: KvOAuthProvider,
  verifier = "verifier",
  authorize = `${ISSUER}/authorize?client_id=dcr-client`,
): Promise<{ state: string; url: string }> {
  const state = await p.state();
  await p.saveCodeVerifier(verifier);
  const url = new URL(authorize);
  url.searchParams.set("state", state);
  await p.redirectToAuthorization(url);
  return { state, url: url.toString() };
}

async function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => undefined,
    (error: unknown) => error,
  );
}

function expectSuperseded(error: unknown): void {
  expect(error).toBeInstanceOf(ConnectorCallError);
  expect(String(error)).toMatch(SUPERSEDED);
  expect(classifyCallError(error)).toMatchObject({ code: "unavailable", retryable: true });
}

afterEach(() => {
  vi.restoreAllMocks();
});

async function claimedCodeExchange() {
  const backing = memoryStorage();
  const publisher = provider(backing);
  await publisher.saveDiscoveryState({
    authorizationServerUrl: ISSUER,
    authorizationServerMetadata: {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      response_types_supported: ["code"],
    },
  });
  await publisher.saveClientInformation(client, ctxA);
  const { state } = await publish(publisher, "secret-verifier");
  const sending: { onRecheckRead?: () => unknown } = {};
  let grantReads: number | undefined;
  let rechecked = false;
  const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const storage: KVStorage = {
    ...backing,
    get: async (key) => {
      if (rechecked) await nextTask();
      if (grantReads !== undefined && key === GRANT && ++grantReads === 2) {
        rechecked = true;
        await sending.onRecheckRead?.();
      }
      return backing.get(key);
    },
    set: async (...args) => {
      if (rechecked) await nextTask();
      return backing.set(...args);
    },
    compareAndSet: async (...args) => {
      if (rechecked) await nextTask();
      return backing.compareAndSet(...args);
    },
  };
  const reader = provider(storage);
  expect(await reader.verifyState(state)).toBe(true);
  reader.validateCallbackIssuer(ISSUER);
  await reader.bindFlow();
  await reader.claimCodeExchange();
  grantReads = 0;
  return { backing, reader, sending };
}

describe("KvOAuthProvider over memoryStorage", () => {
  it("persists discovery state across OAuth callback request scopes", async () => {
    const storage = memoryStorage();
    const state: OAuthDiscoveryState = {
      authorizationServerUrl: ISSUER,
      resourceMetadataUrl: "https://downstream.example/.well-known/custom-protected-resource",
      resourceMetadata: {
        resource: "https://downstream.example/mcp",
        authorization_servers: [ISSUER],
      },
    };
    await provider(storage).saveDiscoveryState(state);
    await expect(provider(storage).discoveryState()).resolves.toEqual(state);
    expect((await storedGrant(storage))?.body).toEqual({ issuer: ISSUER, discovery: state });
  });

  it("binds client registration and tokens to the validated authorization issuer", async () => {
    const storage = memoryStorage();
    const p = provider(storage);
    await p.saveClientInformation(client, ctxA);
    await p.saveTokens(tokens, ctxA);

    expect(await p.clientInformation(ctxA)).toEqual({ ...client, ...ctxA });
    expect(await p.tokens(ctxA)).toEqual({ ...tokens, ...ctxA });
    expect(await p.tokens()).toEqual(tokens);
    expect(await storedGrant(storage)).toEqual({
      connectaOAuth: 3,
      epoch: "initial",
      tokenRevision: 1,
      body: { issuer: ISSUER, client: { value: client, registrationPath: "dcr" }, tokens },
    });
  });

  it("keeps one server per grant: another issuer's write replaces the body, and its reads get nothing", async () => {
    const storage = memoryStorage();
    const p = provider(storage);
    await p.saveClientInformation(client, ctxA);
    await p.saveTokens(tokens, ctxA);
    await p.saveDiscoveryState(discovery);
    const before = await storage.get(GRANT);

    expect(await p.clientInformation(ctxB)).toBeUndefined();
    expect(await p.tokens(ctxB)).toBeUndefined();
    expect(await storage.get(GRANT)).toBe(before);
    expect((await storedGrant(storage))?.body).toEqual({
      issuer: ISSUER,
      client: { value: client, registrationPath: "dcr" },
      tokens,
      discovery,
    });

    const other = { access_token: "b-access", token_type: "Bearer" };
    await p.saveTokens(other, ctxB);
    expect((await storedGrant(storage))?.body).toEqual({ issuer: ctxB.issuer, tokens: other });
    expect(await p.clientInformation()).toBeUndefined();
    expect(await p.tokens(ctxA)).toBeUndefined();

    await p.saveDiscoveryState({ authorizationServerUrl: "https://auth-c.example" });
    expect((await storedGrant(storage))?.body).toEqual({
      issuer: "https://auth-c.example",
      discovery: { authorizationServerUrl: "https://auth-c.example" },
    });
    expect(await p.tokens()).toBeUndefined();
    expect((await storedGrant(storage))?.epoch).toMatch(/^v3:/);
  });

  it("keeps the expiry an access token was issued with when the same token is saved again", async () => {
    const storage = memoryStorage();
    const p = provider(storage);
    const real = Date.now.bind(Date);
    let later = 0;
    vi.spyOn(Date, "now").mockImplementation(() => real() + later);
    await p.saveTokens({ ...tokens, expires_in: 3600 }, ctxA);
    const issued = (await storedGrant(storage))?.body?.expiresAt;
    expect(issued).toBeTypeOf("number");
    later = 1_800_000;
    await p.saveTokens({ ...tokens, expires_in: 3600 }, ctxA);
    expect((await storedGrant(storage))?.body?.expiresAt).toBe(issued);
    await p.saveTokens({ ...tokens, access_token: "secret-access-2", expires_in: 3600 }, ctxA);
    expect((await storedGrant(storage))?.body?.expiresAt).toBeGreaterThan(issued!);
  });

  it("round-trips the PKCE code verifier and throws when missing", async () => {
    const storage = memoryStorage();
    const p = provider(storage);
    await expect(p.codeVerifier()).rejects.toThrow(/verifier/i);
    await p.saveCodeVerifier("v-123");
    expect(await p.codeVerifier()).toBe("v-123");

    const { state } = await publish(p, "v-456");
    const callback = provider(storage);
    await expect(callback.codeVerifier()).rejects.toThrow(/verifier/i);
    expect(await callback.verifyState(state)).toBe(true);
    expect(await callback.codeVerifier()).toBe("v-456");
  });

  it("state() mints a random opaque value its stored consent verifies by digest", async () => {
    const storage = memoryStorage();
    const p = provider(storage);
    expect(await p.verifyState("anything")).toBe(false);
    const s = await p.state();
    expect(s).toMatch(/^[0-9a-f]{64}$/);
    expect(await provider(storage).verifyState(s)).toBe(false);
    await p.saveCodeVerifier("v");
    await p.redirectToAuthorization(new URL(`${ISSUER}/authorize?state=${s}`));

    const digest = await oauthStateDigest(s);
    expect(await storage.list(oauthFlowKeys.prefix)).toEqual([oauthFlowKeys.flow(digest)]);
    expect((await storedGrant(storage))?.flow).toBe(digest);
    expect(await storage.list("")).not.toContainEqual(expect.stringContaining(s));

    const callback = provider(storage);
    expect(await callback.verifyState(s)).toBe(true);
    expect(await callback.verifyState(`${s}x`)).toBe(false);
    const differentLast = s.endsWith("0") ? "1" : "0";
    expect(await callback.verifyState(s.slice(0, -1) + differentLast)).toBe(false);
    expect(await callback.verifyState(null)).toBe(false);
    expect(callback.verified()).toBe(false);
  });

  it("stores each consent with the link's fifteen-minute lifetime", async () => {
    const backing = memoryStorage();
    const ttls: Array<number | undefined> = [];
    const storage: KVStorage = {
      ...backing,
      compareAndSet(key, expected, next, options) {
        if (key.startsWith(oauthFlowKeys.prefix) && next !== null) ttls.push(options?.ttlSeconds);
        return backing.compareAndSet(key, expected, next, options);
      },
    };
    const before = Date.now();
    const { state } = await publish(provider(storage));
    const flow = JSON.parse(required((await backing.get(await consentKey(state))) ?? undefined)) as { at: number };
    expect(OAUTH_FLOW_TTL_SECONDS).toBe(900);
    expect(ttls).toEqual([OAUTH_FLOW_TTL_SECONDS]);
    expect(flow.at).toBeGreaterThanOrEqual(before);
    expect(flow.at).toBeLessThanOrEqual(Date.now());

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + (OAUTH_FLOW_TTL_SECONDS + 1) * 1000);
    expect(await provider(storage).verifyState(state)).toBe(false);
  });

  it("hands the latest consent back for Continue only while fresh and naming the grant's client", async () => {
    const storage = memoryStorage();
    const sealed = () => provider(storage, { sealer: sealerFor() });
    const p = sealed();
    await p.saveClientInformation(client, ctxA);
    const { url } = await publish(p);
    expect(await sealed().reusablePendingAuthorizationUrl()).toBe(url);

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 10 * 60 * 1000);
    expect(await sealed().reusablePendingAuthorizationUrl()).toBeUndefined();
    expect(await sealed().pendingAuthorizationUrl()).toBe(url);
    vi.restoreAllMocks();

    const other = await publish(sealed(), "v", `${ISSUER}/authorize?client_id=other`);
    expect(await sealed().reusablePendingAuthorizationUrl()).toBeUndefined();
    expect(await sealed().pendingAuthorizationUrl()).toBe(other.url);
  });
});

describe("KvOAuthProvider epochs", () => {
  it("fails a bound flow's reads and writes after a restart with the retryable supersession", async () => {
    const storage = memoryStorage();
    const flow = provider(storage);
    const epoch = await flow.beginFlow();
    const restarter = provider(storage);
    await restarter.resetAuthorization();
    expect(await restarter.liveEpoch()).not.toBe(epoch);

    for (const work of [
      () => flow.saveTokens(tokens, ctxA),
      () => flow.saveClientInformation(client, ctxA),
      () => flow.saveDiscoveryState(discovery),
      () => flow.tokens(),
      () => flow.clientInformation(ctxA),
      () => flow.discoveryState(),
    ]) {
      expectSuperseded(await rejection(work()));
    }
    expectSuperseded(await rejection(publish(flow)));
    expect(await storage.list(oauthFlowKeys.prefix)).toEqual([]);
    expect((await storedGrant(storage))?.body).toBeUndefined();
  });

  it("drops an unbound flow's write that a restart overtook, even mid-write", async () => {
    const backing = memoryStorage();
    const reached = deferred<void>();
    const release = deferred<void>();
    let hold = true;
    const storage: KVStorage = {
      ...backing,
      async compareAndSet(key, expected, next, options) {
        if (key === GRANT && hold) {
          hold = false;
          reached.resolve();
          await release.promise;
        }
        return backing.compareAndSet(key, expected, next, options);
      },
    };
    const stale = provider(storage);
    const late = stale.saveTokens({ access_token: "stale", token_type: "Bearer" });
    await reached.promise;
    const fresh = provider(backing);
    await fresh.resetAuthorization();
    await fresh.saveTokens(tokens);
    release.resolve();
    await late;

    expect((await storedGrant(backing))?.body).toEqual({ tokens });
    await stale.saveTokens({ access_token: "resurrected", token_type: "Bearer" });
    await stale.saveClientInformation({ client_id: "resurrected" });
    expect((await storedGrant(backing))?.body).toEqual({ tokens });
    expect(await stale.tokens()).toEqual(tokens);
  });

  it("stores nothing a cancelled request was still writing", async () => {
    const backing = memoryStorage();
    const reached = deferred<void>();
    const release = deferred<void>();
    let hold = true;
    const storage: KVStorage = {
      ...backing,
      async get(key) {
        const value = await backing.get(key);
        if (key === GRANT && hold) {
          hold = false;
          reached.resolve();
          await release.promise;
        }
        return value;
      },
    };
    const controller = new AbortController();
    const p = provider(storage, { signal: controller.signal, binding: BINDING });
    const save = p.saveClientInformation({ client_id: "late" }, ctxA);
    await reached.promise;
    controller.abort();
    release.resolve();
    await save;
    const state = await p.state();
    await p.redirectToAuthorization(new URL(`${ISSUER}/authorize?state=${state}`));
    expect(await p.consentUrl()).toBeUndefined();
    expect(await backing.list("")).toEqual([]);
  });

  it("disconnects to a tombstone epoch nothing passive writes into until a restart replaces it", async () => {
    const storage = memoryStorage();
    const p = provider(storage, { binding: BINDING });
    await p.saveClientInformation(client, ctxA);
    await p.saveTokens(tokens, ctxA);
    await p.resetAuthorization(true, true);
    const tombstone = required(await storedGrant(storage));
    expect(tombstone).toEqual({ connectaOAuth: 3, epoch: expect.stringMatching(/^disconnected:/) });
    expect(await p.operatorDisconnected()).toBe(true);
    expect(p.isOperatorDisconnectedEpoch(tombstone.epoch)).toBe(true);

    const passive = provider(storage);
    expect(await passive.beginFlow()).toBe(tombstone.epoch);
    await passive.saveTokens(tokens, ctxA);
    await provider(storage).saveDiscoveryState(discovery);
    expect(await storedGrant(storage)).toEqual(tombstone);

    await provider(storage).resetAuthorization();
    expect(await p.operatorDisconnected()).toBe(false);
  });

  async function granted(storage: KVStorage) {
    const p = provider(storage, { binding: BINDING });
    await p.saveDiscoveryState(discovery);
    await p.saveClientInformation(client, ctxA);
    await p.saveTokens(tokens, ctxA);
  }

  it.each<{ held: string; carried: boolean; setup: (storage: KVStorage) => Promise<void> }>([
    { held: "an issuer-bound client registered under this configuration", carried: true, setup: (s) => granted(s) },
    {
      held: "a client stored with no issuer",
      carried: false,
      setup: (s) => provider(s, { binding: BINDING }).saveClientInformation(client),
    },
    {
      held: "a client registered under another configuration",
      carried: false,
      setup: (s) => provider(s, { binding: "old-config" }).saveClientInformation(client, ctxA),
    },
  ])("a restart that preserves the client, holding $held, carries it: $carried", async ({ carried, setup }) => {
    const storage = memoryStorage();
    await setup(storage);
    const before = (await storedGrant(storage))?.body?.client;
    await provider(storage, { binding: BINDING }).resetAuthorization(false, true);
    const grant = required(await storedGrant(storage));
    expect(grant.epoch).toMatch(/^v3:/);
    if (!carried) {
      expect(grant.body).toBeUndefined();
      return;
    }
    expect(grant.body).toEqual({
      issuer: ISSUER,
      client: { value: required(before).value, binding: BINDING, carried: true, registrationPath: "dcr" },
    });
    expect(await provider(storage).clientInformation(ctxA)).toMatchObject({ client_id: client.client_id });
  });

  it("lets a flow invalidate the client and tokens it wrote itself", async () => {
    const storage = memoryStorage();
    const flow = provider(storage);
    await flow.saveClientInformation(client, ctxA);
    await flow.saveTokens(tokens, ctxA);
    await flow.invalidateCredentials("all");
    expect((await storedGrant(storage))?.body).toEqual({ issuer: ISSUER });
  });

  it("commits an exchange under a fresh epoch even when sweeping the replaced epoch's records fails", async () => {
    const backing = memoryStorage();
    await provider(backing).saveTokens(tokens, ctxA);
    const replaced = required(await storedGrant(backing)).epoch;
    const storage: KVStorage = {
      ...backing,
      list: async () => {
        throw new Error("list unavailable");
      },
    };
    const exchange = provider(storage);
    exchange.exchangeNewEpoch = true;
    const fresh = { access_token: "fresh-access", token_type: "Bearer", refresh_token: "fresh-refresh" };
    await exchange.saveTokens(fresh, ctxA);
    const grant = required(await storedGrant(backing));
    expect(grant.epoch).not.toBe(replaced);
    expect(grant.body?.tokens).toMatchObject(fresh);
  });

  it("completes a reset whose sweep of the replaced epoch's consents and leases fails", async () => {
    const backing = memoryStorage();
    await provider(backing).saveTokens(tokens, ctxA);
    const replaced = required(await storedGrant(backing)).epoch;
    const storage: KVStorage = {
      ...backing,
      list: async () => {
        throw new Error("list unavailable");
      },
    };
    await provider(storage).resetAuthorization(false);
    const grant = required(await storedGrant(backing));
    expect(grant.epoch).not.toBe(replaced);
    expect(grant.body).toBeUndefined();
  });

  it("invalidates only the client and tokens this flow saw, and nothing in a newer epoch", async () => {
    const storage = memoryStorage();
    const writer = provider(storage);
    await writer.saveClientInformation(client, ctxA);
    await writer.saveTokens(tokens, ctxA);
    await writer.saveDiscoveryState(discovery);

    const flow = provider(storage);
    await flow.beginFlow();
    await flow.clientInformation(ctxA);
    await flow.tokens(ctxA);
    const newer = { access_token: "newer", token_type: "Bearer", refresh_token: "newer-refresh" };
    await provider(storage).saveTokens(newer, ctxA);
    await flow.invalidateCredentials("all");
    expect((await storedGrant(storage))?.body).toEqual({ issuer: ISSUER, tokens: newer });

    await provider(storage).invalidateCredentials("tokens");
    expect((await storedGrant(storage))?.body?.tokens).toEqual(newer);

    const stale = provider(storage);
    await stale.beginFlow();
    await stale.tokens(ctxA);
    const fresh = provider(storage);
    await fresh.resetAuthorization();
    await fresh.saveTokens(newer, ctxA);
    await fresh.saveDiscoveryState(discovery);
    await expect(stale.invalidateCredentials("all")).resolves.toBeUndefined();
    expect((await storedGrant(storage))?.body).toEqual({ issuer: ISSUER, tokens: newer, discovery });
  });

  it("fails a superseded consent link once its epoch is no longer live", async () => {
    const storage = memoryStorage();
    const start = provider(storage);
    await start.beginFlow();
    const { url } = await publish(start);
    expect(await start.consentUrl()).toBe(url);
    await provider(storage).resetAuthorization();
    expectSuperseded(await rejection(start.consentUrl()));
  });
});

describe("KvOAuthProvider pending flow without a vault", () => {
  const SECRET = "config-secret";
  const metadata = (token_endpoint: string) =>
    ({
      authorizationServerUrl: ISSUER,
      authorizationServerMetadata: {
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint,
        response_types_supported: ["code"],
      },
    }) as OAuthDiscoveryState;
  const secretDiscovery = metadata(`https://user:${SECRET}@auth.example/token?key=${SECRET}#${SECRET}`);

  it("stores no consent URL and no URL secret in the binding or its digest", async () => {
    const storage = memoryStorage();
    const p = provider(storage);
    await p.saveDiscoveryState(secretDiscovery);
    await p.saveClientInformation({ ...client, client_id: `https://client.example/meta?key=${SECRET}` }, ctxA);
    const { state, url } = await publish(p, "secret-verifier", `${ISSUER}/authorize?resource=${SECRET}`);
    expect(await p.consentUrl()).toBe(url);

    const raw = required((await storage.get(await consentKey(state))) ?? undefined);
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain(state);
    const stored = JSON.parse(raw) as Record<string, unknown>;
    expect(stored).toEqual({
      connectaOAuthFlow: 1,
      epoch: "initial",
      at: expect.any(Number),
      verifier: "secret-verifier",
      binding: {
        issuer: ISSUER,
        clientId: "https://client.example/meta",
        tokenEndpoint: "https://auth.example/token",
        discovery: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect(raw).not.toContain(await oauthStateDigest(JSON.stringify(secretDiscovery)));
    expect(await provider(storage).pendingAuthorizationUrl()).toBeUndefined();
    expect(await provider(storage).reusablePendingAuthorizationUrl()).toBeUndefined();
  });

  it("completes its callback against the minimized binding and fences a changed server", async () => {
    const storage = memoryStorage();
    const p = provider(storage);
    await p.saveDiscoveryState(secretDiscovery);
    await p.saveClientInformation(client, ctxA);
    const { state } = await publish(p, "secret-verifier");

    const callback = provider(storage);
    expect(await callback.verifyState(state)).toBe(true);
    expect(await callback.codeVerifier()).toBe("secret-verifier");
    callback.validateCallbackIssuer(ISSUER);
    expect(() => callback.validateCallbackIssuer("https://other.example")).toThrow(/issuer does not match/);
    await expect(callback.consumeAuthError()).resolves.toBeUndefined();

    const moved = provider(storage);
    const next = await publish(moved, "v2", `${ISSUER}/authorize?client_id=dcr-client`);
    await provider(storage).saveDiscoveryState(metadata("https://auth.example/elsewhere"));
    const late = provider(storage);
    expect(await late.verifyState(next.state)).toBe(true);
    await expect(late.consumeAuthError()).rejects.toMatchObject({ code: expect.any(String) });
  });
  it.each([
    "https://user:legacy-secret@auth.example/token",
    "https://auth.example/token?key=legacy-secret",
    "https://auth.example/token#legacy-secret",
  ])("requires fresh consent for a no-vault 0.40.0 discovery URL: %s", async (endpoint) => {
    const storage = memoryStorage();
    const previousDiscovery = metadata(endpoint);
    const p = provider(storage);
    await p.saveDiscoveryState(previousDiscovery);
    await p.saveClientInformation(client, ctxA);
    const { state, url } = await publish(p, "legacy-verifier");
    const key = await consentKey(state);
    const { epoch, at } = JSON.parse(required((await storage.get(key)) ?? undefined)) as { epoch: string; at: number };
    const raw = JSON.stringify({
      connectaOAuthFlow: 1,
      epoch,
      at,
      url,
      binding: {
        issuer: ISSUER,
        tokenEndpoint: endpoint,
        clientId: client.client_id,
        discovery: await oauthStateDigest(JSON.stringify(previousDiscovery)),
      },
      verifier: "legacy-verifier",
    });
    await storage.set(key, raw);
    const callback = provider(storage);
    expect(await callback.verifyState(state)).toBe(true);
    callback.validateCallbackIssuer(ISSUER);
    const error = await rejection(callback.bindFlow());
    expectSuperseded(error);
    expect(String(error)).not.toContain("legacy-secret");
    expect(await storage.get(key)).toBe(raw);
    expect(await callback.tokens()).toBeUndefined();

    await provider(storage).resetAuthorization();
    expect(await provider(storage).verifyState(state)).toBe(false);
    const restarted = provider(storage);
    await restarted.saveDiscoveryState(previousDiscovery);
    await restarted.saveClientInformation(client, ctxA);
    const fresh = await publish(restarted, "fresh-verifier");
    const renewed = provider(storage);
    expect(await renewed.verifyState(fresh.state)).toBe(true);
    renewed.validateCallbackIssuer(ISSUER);
    await renewed.bindFlow();
    expect(await renewed.codeVerifier()).toBe("fresh-verifier");
    await expect(renewed.claimCodeExchange()).resolves.toBeUndefined();
  });
});

describe("KvOAuthProvider sealed state", () => {
  it("seals the grant body and the whole pending flow; only its epoch and time stay plaintext", async () => {
    const storage = memoryStorage();
    const sealer = sealerFor();
    const p = provider(storage, { sealer });
    await p.saveDiscoveryState(discovery);
    await p.saveClientInformation(client, ctxA);
    await p.saveTokens(tokens, ctxA);
    const { state, url } = await publish(p, "secret-verifier");

    const grantRaw = required((await storage.get(GRANT)) ?? undefined);
    const flowRaw = required((await storage.get(await consentKey(state))) ?? undefined);
    expect(JSON.parse(grantRaw)).toEqual({
      connectaOAuth: 3,
      epoch: "initial",
      tokenRevision: 1,
      flow: await oauthStateDigest(state),
      sealed: expect.stringMatching(/^v1\./),
    });
    expect(JSON.parse(flowRaw)).toEqual({
      connectaOAuthFlow: 1,
      epoch: "initial",
      at: expect.any(Number),
      record: expect.stringMatching(/^v1\./),
    });
    for (const secret of ["secret-access", "secret-refresh", "dcr-secret", "dcr-client", ISSUER]) {
      expect(grantRaw).not.toContain(secret);
    }
    for (const secret of [
      "secret-verifier",
      "dcr-client",
      ISSUER,
      url,
      state,
      await oauthStateDigest(JSON.stringify(discovery)),
    ]) {
      expect(flowRaw).not.toContain(secret);
    }

    const reader = provider(storage, { sealer: sealerFor() });
    expect(await reader.tokens(ctxA)).toEqual({ ...tokens, ...ctxA });
    expect(await reader.clientInformation(ctxA)).toEqual({ ...client, ...ctxA });
    expect(await reader.discoveryState()).toEqual(discovery);
    expect(await reader.verifyState(state)).toBe(true);
    expect(await reader.codeVerifier()).toBe("secret-verifier");
    expect(await reader.pendingAuthorizationUrl()).toBe(url);

    const unsealed = provider(storage);
    expect(await unsealed.tokens()).toBeUndefined();
    expect(await unsealed.clientInformation()).toBeUndefined();
    expect(await unsealed.discoveryState()).toBeUndefined();
    expect(await unsealed.verifyState(state)).toBe(false);
    expect(await unsealed.pendingAuthorizationUrl()).toBeUndefined();
  });

  it("completes and spends a sealed 0.40.0 consent after upgrade", async () => {
    const storage = memoryStorage();
    const sealer = sealerFor();
    const p = provider(storage, { sealer });
    const previousDiscovery: OAuthDiscoveryState = {
      authorizationServerUrl: ISSUER,
      authorizationServerMetadata: {
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token?key=discovery-secret`,
        response_types_supported: ["code"],
        authorization_response_iss_parameter_supported: true,
      },
    };
    await p.saveDiscoveryState(previousDiscovery);
    await p.saveClientInformation(client, ctxA);
    const { state, url } = await publish(p, "secret-verifier");
    const key = await consentKey(state);
    const writtenToday = JSON.parse(required((await storage.get(key)) ?? undefined)) as { epoch: string; at: number };
    const { epoch, at } = writtenToday;
    const writtenBy040 = {
      connectaOAuthFlow: 1,
      epoch,
      at,
      url,
      binding: {
        issuer: ISSUER,
        tokenEndpoint: previousDiscovery.authorizationServerMetadata!.token_endpoint,
        issRequired: true,
        discovery: await oauthStateDigest(JSON.stringify(previousDiscovery)),
        clientId: client.client_id,
      },
      verifier: await sealer.seal(`${key}:${epoch}`, "secret-verifier"),
      sealed: true,
    };
    expect(
      writtenToday,
      "Spell the 0.40.0 record out by hand: only its verifier was sealed and its digest covered the whole discovery JSON",
    ).not.toMatchObject({ url, binding: { discovery: writtenBy040.binding.discovery } });
    await storage.set(key, JSON.stringify(writtenBy040));
    const reader = provider(storage, { sealer: sealerFor() });
    expect(await reader.pendingAuthorizationUrl()).toBe(url);
    expect(await reader.verifyState(state)).toBe(true);
    expect(() => reader.validateCallbackIssuer(null)).toThrow(/issuer does not match/);
    expect(() => reader.validateCallbackIssuer("https://other.example")).toThrow(/issuer does not match/);
    reader.validateCallbackIssuer(ISSUER);
    await reader.bindFlow();
    expect(await reader.codeVerifier()).toBe("secret-verifier");
    await expect(reader.claimCodeExchange()).resolves.toBeUndefined();
    expect(JSON.parse(required((await storage.get(key)) ?? undefined))).toEqual({
      connectaOAuthFlow: 1,
      epoch,
      at,
      consumed: true,
    });
    const send = vi.fn(async () => new Response(JSON.stringify(tokens)));
    const response = await reader.dispatchCodeExchange(send, `${ISSUER}/token?key=discovery-secret`);
    expect(await response.json()).toEqual(tokens);
    await reader.saveTokens(tokens, ctxA);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await provider(storage, { sealer: sealerFor() }).tokens(ctxA)).toEqual({ ...tokens, ...ctxA });
    expect(await provider(storage, { sealer: sealerFor() }).verifyState(state)).toBe(false);
    await expect(reader.claimCodeExchange()).rejects.toThrow(/already used/);
  });

  it("sends no code exchange when the grant changes while its record is being opened", async () => {
    const { backing, reader, sending } = await claimedCodeExchange();
    const send = vi.fn(async () => new Response(JSON.stringify(tokens)));
    sending.onRecheckRead = () => provider(backing).saveTokens(tokens, ctxA);
    expectSuperseded(await rejection(reader.dispatchCodeExchange(send)));
    expect(send).not.toHaveBeenCalled();
  });

  it("sends a code exchange in the same reaction that rechecked its grant, before any other task runs", async () => {
    const { reader, sending } = await claimedCodeExchange();
    let otherTaskRan = false;
    const sentAfterOtherTask: boolean[] = [];
    sending.onRecheckRead = () => {
      setTimeout(() => {
        otherTaskRan = true;
      }, 0);
      setImmediate(() => {
        otherTaskRan = true;
      });
    };
    const send = vi.fn(async () => {
      sentAfterOtherTask.push(otherTaskRan);
      return new Response(JSON.stringify(tokens));
    });
    await reader.dispatchCodeExchange(send);
    expect(sentAfterOtherTask).toEqual([false]);
  });

  it("does not open a sealed verifier moved into the record slot, or a record into the verifier slot", async () => {
    const storage = memoryStorage();
    const { state } = await publish(provider(storage, { sealer: sealerFor() }), "secret-verifier");
    const key = await consentKey(state);
    const stored = JSON.parse(required((await storage.get(key)) ?? undefined)) as {
      epoch: string;
      at: number;
      record: string;
    };
    await storage.set(
      key,
      JSON.stringify({
        connectaOAuthFlow: 1,
        epoch: stored.epoch,
        at: stored.at,
        verifier: stored.record,
        sealed: true,
      }),
    );
    expect(await provider(storage, { sealer: sealerFor() }).verifyState(state)).toBe(false);

    const sealer = sealerFor();
    const contents = await sealer.open(`${key}:${stored.epoch}:record`, stored.record);
    const sealedAsVerifier = await sealer.seal(`${key}:${stored.epoch}`, contents);
    await storage.set(key, JSON.stringify({ ...stored, record: sealedAsVerifier }));
    expect(await provider(storage, { sealer: sealerFor() }).verifyState(state)).toBe(false);
  });

  it("reads tampered or foreign-key ciphertext as absent, and warns without the secret", async () => {
    const storage = memoryStorage();
    const { state } = await publish(provider(storage, { sealer: sealerFor() }), "secret-verifier");
    await provider(storage, { sealer: sealerFor() }).saveTokens(tokens, ctxA);
    const sealed = required((await storage.get(GRANT)) ?? undefined);

    const wrongKey = spyLogger();
    expect(await provider(storage, { sealer: sealerFor(OTHER_KEY, wrongKey.logger) }).tokens()).toBeUndefined();
    expect(wrongKey.warnings().join("\n")).toMatch(/"svc" has a sealed OAuth grant/);

    const flip = (value: string) => {
      const at = Math.floor(value.length * 0.75);
      return value.slice(0, at) + (value[at] === "A" ? "B" : "A") + value.slice(at + 1);
    };
    const envelope = JSON.parse(sealed) as { sealed: string };
    await storage.set(GRANT, JSON.stringify({ ...envelope, sealed: flip(envelope.sealed) }));
    const tampered = spyLogger();
    expect(await provider(storage, { sealer: sealerFor(TEST_VAULT_KEY, tampered.logger) }).tokens()).toBeUndefined();
    expect(tampered.warnings()).toHaveLength(1);

    const key = await consentKey(state);
    const flow = JSON.parse(required((await storage.get(key)) ?? undefined)) as { record: string };
    await storage.set(key, JSON.stringify({ ...flow, record: flip(flow.record) }));
    const consent = spyLogger();
    expect(await provider(storage, { sealer: sealerFor(TEST_VAULT_KEY, consent.logger) }).verifyState(state)).toBe(
      false,
    );
    expect(consent.warnings().join("\n")).toMatch(/"svc" has a sealed OAuth consent/);

    for (const warning of [...wrongKey.warnings(), ...tampered.warnings(), ...consent.warnings()]) {
      expect(warning).not.toContain("secret-access");
      expect(warning).not.toContain("secret-verifier");
      expect(warning).not.toContain(envelope.sealed);
      expect(warning).not.toContain(flow.record);
    }
  });

  it("does not open a sealed grant moved to another connector, owner, or epoch", async () => {
    const storage = memoryStorage();
    await provider(storage, { sealer: sealerFor() }).saveTokens(tokens, ctxA);
    const raw = required((await storage.get(GRANT)) ?? undefined);
    expect(await provider(storage, { sealer: sealerFor() }).tokens()).toEqual(tokens);

    for (const sealer of [
      sealerFor(TEST_VAULT_KEY, silentLogger, "other"),
      sealerFor(TEST_VAULT_KEY, silentLogger, "svc", "owner-a"),
    ]) {
      const elsewhere = memoryStorage();
      await elsewhere.set(GRANT, raw);
      expect(await provider(elsewhere, { sealer }).tokens()).toBeUndefined();
    }
    await storage.set(GRANT, JSON.stringify({ ...JSON.parse(raw), epoch: "v3:elsewhere" }));
    expect(await provider(storage, { sealer: sealerFor() }).tokens()).toBeUndefined();
  });

  it("reseals a carried registration under the new epoch", async () => {
    const storage = memoryStorage();
    const p = provider(storage, { sealer: sealerFor(), binding: BINDING });
    await p.saveClientInformation(client, ctxA);
    const first = required(await storedGrant(storage));

    await p.resetAuthorization(false, true);
    const second = required(await storedGrant(storage));
    expect(second.epoch).toMatch(/^v3:/);
    expect(second.sealed).toEqual(expect.stringMatching(/^v1\./));
    expect(second.sealed).not.toBe(first.sealed);
    expect(second.body).toBeUndefined();
    await expect(p.clientInformation(ctxA)).resolves.toEqual({ ...client, ...ctxA });

    await p.resetAuthorization(true);
    expect(await p.clientInformation(ctxA)).toBeUndefined();
  });
});

describe("retired OAuth layouts", () => {
  it.each(["legacy", "v2:live"])(
    "refuses %s layout-2 grants without reading credentials or leaking token text",
    async (generation) => {
      const backing = memoryStorage();
      const suffix = generation === "legacy" ? "" : `:epoch:${generation}`;
      const secret = "SENTINEL-retired-token";
      await backing.set("oauth:generation", generation);
      for (const [field, value] of Object.entries({ client, tokens: { ...tokens, access_token: secret }, discovery }))
        await backing.set(
          `oauth:${field}${suffix}`,
          JSON.stringify({ connectaOAuthVersion: 2, generation, issuer: ISSUER, value }),
        );
      const before = await backing.list("");
      const storage = {
        ...backing,
        get: vi.fn(backing.get),
        compareAndSet: vi.fn(backing.compareAndSet),
        delete: vi.fn(backing.delete),
      };
      const logger = spyLogger();
      const sealer = sealerFor(TEST_VAULT_KEY, logger.logger);
      const open = vi.spyOn(sealer, "open");
      const p = provider(storage, { sealer });
      await expect(p.tokens(ctxA)).resolves.toBeUndefined();
      await expect(p.clientInformation(ctxA)).resolves.toBeUndefined();
      await expect(p.discoveryState()).resolves.toBeUndefined();
      await expect(p.storedAuthorization(ISSUER)).resolves.toBe(false);
      await expect(p.liveEpoch()).resolves.toBe("initial");
      expect(storage.get.mock.calls.every(([key]) => key === GRANT)).toBe(true);
      expect(open).not.toHaveBeenCalled();
      expect(storage.compareAndSet).not.toHaveBeenCalled();
      expect(storage.delete).not.toHaveBeenCalled();
      expect(await backing.list("")).toEqual(before);
      const warnings = JSON.stringify(logger.warn.mock.calls);
      expect(warnings).toContain("unsupported pre-layout-3 OAuth grant");
      expect(warnings).toContain("Connect again to authorize");
      expect(warnings).toContain("0.37.1");
      expect(warnings).toContain("documentation/upgrading.md");
      expect(warnings).not.toContain(secret);
      await p.saveTokens(tokens, ctxA);
      expect(await p.tokens(ctxA)).toEqual({ ...tokens, ...ctxA });
      await p.resetAuthorization(true);
      expect(await p.tokens(ctxA)).toBeUndefined();
      expect(await p.operatorDisconnected()).toBe(true);
    },
  );

  it("keeps layout-3 grants with an obsolete cleanup marker readable without touching old keys", async () => {
    const backing = memoryStorage();
    await backing.set(
      GRANT,
      JSON.stringify({
        connectaOAuth: 3,
        epoch: "v3:existing",
        cleanupPending: true,
        body: { issuer: ISSUER, tokens },
      }),
    );
    await backing.set("oauth:tokens", "SENTINEL-retired-token");
    const storage = { ...backing, list: vi.fn(backing.list), delete: vi.fn(backing.delete) };
    await expect(provider(storage).tokens(ctxA)).resolves.toEqual({ ...tokens, ...ctxA });
    expect(storage.list).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
    expect(await backing.get("oauth:tokens")).toBe("SENTINEL-retired-token");
  });

  it("reports retired OAuth state without a vault and does not open malformed stored text", async () => {
    const storage = memoryStorage();
    const secret = "SENTINEL-malformed-retired-token";
    await storage.set("oauth:tokens", `{${secret}`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(provider(storage).tokens(ctxA)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Connect again to authorize"));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    expect(await storage.get(GRANT)).toBeNull();
  });

  it("writes nothing when a never-authorized connector's grant is read (INV-10)", async () => {
    const storage = memoryStorage();
    const used = oauthConnectKeys.used("spent-nonce");
    await storage.set(used, "1");
    const p = provider(storage);
    expect(await p.tokens(ctxA)).toBeUndefined();
    expect(await p.clientInformation(ctxA)).toBeUndefined();
    expect(await p.discoveryState()).toBeUndefined();
    expect(await p.liveEpoch()).toBe("initial");
    expect(await p.operatorDisconnected()).toBe(false);
    expect(await p.pendingAuthorizationUrl()).toBeUndefined();
    expect(await p.reusablePendingAuthorizationUrl()).toBeUndefined();
    expect(await p.verifyState("anything")).toBe(false);
    expect(await storage.list("")).toEqual([used]);
  });
});

describe("grant revision observations", () => {
  it("INV-6 INV-10: same-epoch reconsent fences clock-ahead refusal with one atomic token commit", async () => {
    const storage = memoryStorage();
    const a = provider(storage);
    await a.saveTokens(tokens, ctxA);
    await a.tokens(ctxA);
    const old = { epoch: a.observed!.epoch, revision: a.observed!.revision };
    const b = provider(storage);
    await b.saveTokens(tokens, ctxA);
    await b.tokens(ctxA);
    const current = { epoch: b.observed!.epoch, revision: b.observed!.revision };
    expect(current.epoch).toBe(old.epoch);
    expect(current.revision).toBe(old.revision + 1);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 5000);
    await a.recordTokenOutcome(old, "refused");
    await b.recordTokenOutcome(current, "accepted");
    const raw = await storage.get(GRANT);
    expect(JSON.parse(raw!).observation).toEqual({ revision: current.revision, outcome: "accepted" });
    await b.peekGrant();
    expect(await storage.get(GRANT)).toBe(raw);
    vi.restoreAllMocks();
  });

  it("a delayed old observation CAS cannot overwrite the replacement's fence or block its observations", async () => {
    const inner = memoryStorage();
    const entered = deferred<void>();
    const release = deferred<void>();
    let held = false;
    const storage: KVStorage = {
      ...inner,
      compareAndSet: async (key, expected, value, options) => {
        if (!held && key === GRANT && value && JSON.parse(value).observation?.outcome === "refused") {
          held = true;
          entered.resolve();
          await release.promise;
        }
        return inner.compareAndSet!(key, expected, value, options);
      },
    };
    const a = provider(storage);
    await a.saveTokens(tokens, ctxA);
    await a.tokens(ctxA);
    const pending = a.recordTokenOutcome({ epoch: a.observed!.epoch, revision: a.observed!.revision }, "refused");
    await entered.promise;
    const b = provider(storage);
    await b.saveTokens({ ...tokens, access_token: "replacement-access" }, ctxA);
    await b.tokens(ctxA);
    const snapshot = { epoch: b.observed!.epoch, revision: b.observed!.revision };
    await b.recordTokenOutcome(snapshot, "accepted");
    release.resolve();
    await pending;
    expect(JSON.parse((await inner.get(GRANT))!).observation).toEqual({
      revision: snapshot.revision,
      outcome: "accepted",
    });
    await b.recordTokenOutcome(snapshot, "refused");
    expect(JSON.parse((await inner.get(GRANT))!).observation.outcome).toBe("refused");
  });

  it("a reset for a refused grant rechecks the refusal on every write attempt, so a recovery between them survives", async () => {
    const inner = memoryStorage();
    const a = provider(inner);
    await a.saveTokens(tokens, ctxA);
    await a.tokens(ctxA);
    const refused = { epoch: a.observed!.epoch, revision: a.observed!.revision };
    await a.recordTokenOutcome(refused, "refused");
    const recovered = { ...tokens, access_token: "recovered-access", refresh_token: "recovered-refresh" };
    let raced = false;
    const storage: KVStorage = {
      ...inner,
      compareAndSet: async (key, expected, value, options) => {
        if (!raced && key === GRANT) {
          raced = true;
          await provider(inner).saveTokens(recovered, ctxA);
        }
        return inner.compareAndSet!(key, expected, value, options);
      },
    };
    await provider(storage).resetAuthorization(false, true, refused);
    const grant = required(await storedGrant(inner));
    expect(grant.epoch).toBe(refused.epoch);
    expect(grant.body?.tokens).toEqual(recovered);
  });
});

describe("stored grant shape", () => {
  it.each([
    ["drops a legacy client named by the client metadata URL", undefined, false],
    ["keeps a recorded dynamic registration whose client ID equals that URL", "dcr", true],
  ] as const)("a forced restart %s", async (_name, registrationPath, carried) => {
    const storage = memoryStorage();
    const metadataUrl = `${BASE}/oauth/client-metadata.json`;
    await storage.set(
      GRANT,
      JSON.stringify({
        connectaOAuth: 3,
        epoch: "v3:seeded",
        body: {
          issuer: ISSUER,
          client: {
            value: { client_id: metadataUrl, redirect_uris: [REDIRECT] },
            binding: BINDING,
            ...(registrationPath ? { registrationPath } : {}),
          },
          tokens,
        },
      }),
    );
    const flow = new KvOAuthProvider(
      "svc",
      storage,
      REDIRECT,
      undefined,
      true,
      undefined,
      undefined,
      BINDING,
      undefined,
      metadataUrl,
    );
    await flow.resetAuthorization(false, true);
    const grant = required(await storedGrant(storage));
    expect(grant.epoch).not.toBe("v3:seeded");
    if (carried) expect(grant.body?.client?.value).toMatchObject({ client_id: metadataUrl });
    else expect(grant.body?.client).toBeUndefined();
  });

  it.each([
    ["resolved", true],
    ["outstanding", false],
    ["ambiguous", false],
  ] as const)(
    "INV-9: a code exchange lets a spent refresh token start again only when its send is %s",
    async (state, eligible) => {
      const storage = memoryStorage();
      const spent = oauthRefreshSpentKeys.spent(await oauthStateDigest("secret-refresh"));
      const record = JSON.stringify({
        connectaOAuthRefreshSpent: 1,
        epoch: "v3:earlier",
        holder: "elsewhere",
        activeKey: "oauth:refresh-active:v3:earlier:elsewhere",
        state,
        ...(state === "resolved" ? { resolvedAt: 1 } : {}),
      });
      await storage.set(spent, record);
      const exchange = provider(storage);
      await exchange.recordCodeExchangeTokens(tokens);
      await exchange.saveTokens(tokens, ctxA);
      const consent = JSON.parse(required((await storage.get(GRANT)) ?? undefined)).body.refreshConsent;
      if (eligible) expect(consent).toEqual({ digest: await oauthStateDigest("secret-refresh"), resolution: record });
      else expect(consent).toBeUndefined();
    },
  );

  it("labels a grant with the account its code exchange states, and a refresh keeps that label", async () => {
    const storage = memoryStorage();
    const exchange = provider(storage);
    exchange.exchangeAccount = "alice@example.com";
    await exchange.saveTokens(tokens, ctxA);
    expect(required(await storedGrant(storage)).body).toMatchObject({ account: "alice@example.com" });
    await provider(storage).saveTokens({ ...tokens, access_token: "renewed-access" }, ctxA);
    expect(required(await storedGrant(storage)).body).toMatchObject({ account: "alice@example.com" });
    const unlabeled = provider(storage);
    unlabeled.exchangeAccount = null;
    await unlabeled.saveTokens({ ...tokens, access_token: "unlabeled-access" }, ctxA);
    expect(required(await storedGrant(storage)).body).not.toHaveProperty("account");
  });

  it("names the authorize route in a refusal, and answers one raised after its caller left with the caller's own reason", () => {
    const controller = new AbortController();
    const reason = new Error("caller left");
    const flow = provider(memoryStorage(), { signal: controller.signal });
    expect(flow.authorizationRefused().message).toContain(META_ROUTES.authorize);
    controller.abort(reason);
    expect(() => flow.authorizationRefused()).toThrow(reason);
  });

  it.each([
    ["no tokens", undefined],
    ["tokens without an access token", { token_type: "Bearer", refresh_token: "stale-refresh" }],
  ])("drops an expiry and account stored beside %s", async (_name, stored) => {
    const storage = memoryStorage();
    await storage.set(
      GRANT,
      JSON.stringify({
        connectaOAuth: 3,
        epoch: "v3:seeded",
        body: { issuer: ISSUER, expiresAt: Date.now() + 60_000, account: "alice@example.com", tokens: stored },
      }),
    );
    const flow = provider(storage);
    await expect(flow.tokens(ctxA)).resolves.toBeUndefined();
    await flow.saveDiscoveryState(discovery);
    expect(required(await storedGrant(storage)).body).toEqual({ issuer: ISSUER, discovery });
  });

  it("refuses a grant write the store rejects without quoting the store's error", async () => {
    const inner = memoryStorage();
    const storage: KVStorage = {
      ...inner,
      compareAndSet: async () => {
        throw new Error("refused value secret-access");
      },
    };
    const error = await rejection(provider(storage).saveTokens(tokens, ctxA));
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain("secret-access");
    expect(JSON.stringify(classifyCallError(error))).not.toContain("secret-access");
  });
});
