import type { InboundAuth } from "../src/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccessTokenError, AccessTokenManager, accessTokens, isSlotRevision } from "../src/access-tokens.js";
import { ConfigError } from "../src/config-schema.js";
import { CredentialVault } from "../src/credentials.js";
import { authorize, authorizeAgent } from "../src/routes/shared.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { AuthResult, Connector, KVStorage } from "../src/types.js";
import fixture from "./fixtures/access-tokens-v023.json";
import { calcApi, fakeClerkAuth, mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { createTestConnecta, TEST_VAULT_KEY } from "./helpers.js";
import { machineAuth, TEST_MACHINE_NAMESPACE } from "./helpers/machine-auth.js";
import { carries, recordingLogger, refusingStorage } from "./helpers/refusing-storage.js";

const BASE = "https://connecta.test";
const REVISION = expect.stringMatching(/^[A-Za-z0-9_-]{22}$/u);
const UNKNOWN_REVISION = "A".repeat(22);
const NAMESPACE = "connecta:access-tokens:v1";
const owner = { namespace: "clerk:test", id: "owner" };
const human = { ...fakeClerkAuth({ userId: "owner" }), activityActorNamespace: owner.namespace };
const maintainers = [owner];
const recordKey = `access-token:v1:record:${fixture.unbound.accessToken.id}`;
function request(token: string, path = "/mcp", method = "GET", body?: unknown) {
  return new Request(BASE + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: BASE,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function legacyStorage() {
  const storage = memoryStorage();
  for (const [key, value] of Object.entries(fixture.records)) await storage.set(key, value);
  return storage;
}
async function snapshot(storage: KVStorage) {
  const keys = await storage.list("");
  return Object.fromEntries(await Promise.all(keys.map(async (key) => [key, await storage.get(key)] as const)));
}
const admits = async (manager: AccessTokenManager, token: string) =>
  (await manager.auth.authorize(request(token), BASE)).ok;
async function refusal(result: AuthResult) {
  if (result.ok) throw new Error("admitted");
  return {
    status: result.response.status,
    challenge: result.response.headers.get("WWW-Authenticate"),
    body: await result.response.text(),
  };
}
function barrierStorage(base: KVStorage, key: string, count: number): KVStorage {
  let waiting = 0;
  let release!: () => void;
  const all = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    ...base,
    get: async (candidate) => {
      const raw = await base.get(candidate);
      if (candidate === key && waiting < count) {
        if (++waiting === count) release();
        await all;
      }
      return raw;
    },
  };
}

describe("agent token slots", () => {
  it("INV-5: issues, rotates and revokes one slot per declared agent and never lists secret material", async () => {
    const storage = await legacyStorage();
    const app = createTestConnecta({
      connectors: [],
      auth: human,
      maintainers,
      agents: ["simon", "ci"],
      accessTokens: accessTokens(storage),
    });
    const manager = new AccessTokenManager(storage, { agents: ["simon", "ci"] });
    const list = async () => {
      const response = await app.fetch(request("clerk-operator", "/ui/access-tokens"));
      expect(response.headers.get("cache-control")).toContain("no-store");
      return { text: await response.clone().text(), body: (await response.json()) as { agents: unknown[] } };
    };
    const send = async (method: "POST" | "DELETE", name = "simon") => {
      const { agents } = (await list()).body as { agents: Array<{ name: string; revision: string }> };
      const revision = agents.find((agent) => agent.name === name)?.revision ?? UNKNOWN_REVISION;
      return app.fetch(request("clerk-operator", `/ui/access-tokens/${name}`, method, { expect: revision }));
    };
    try {
      expect((await list()).body).toEqual({
        agents: [
          { name: "simon", state: "none", revision: REVISION },
          { name: "ci", state: "none", revision: REVISION },
        ],
      });

      const issued = await send("POST");
      expect(issued.status).toBe(200);
      expect(issued.headers.get("cache-control")).toContain("no-store");
      const first = (await issued.json()) as { token: string; agent: { name: string; issuedAt: string } };
      expect(first.token).toMatch(/^cta_[A-Za-z0-9_-]{43}$/);
      expect(first.agent).toEqual({ name: "simon", state: "issued", issuedAt: expect.any(String), revision: REVISION });
      expect(await admits(manager, first.token)).toBe(true);

      const rotated = (await (await send("POST")).json()) as { token: string };
      expect(rotated.token).not.toBe(first.token);
      expect(await admits(manager, first.token)).toBe(false);
      expect(await admits(manager, rotated.token)).toBe(true);

      const listed = await list();
      const [simon, ci] = listed.body.agents as Array<Record<string, unknown>>;
      expect(Object.keys(simon!).sort()).toEqual(["issuedAt", "name", "revision", "state"]);
      expect(ci).toEqual({ name: "ci", state: "none", revision: REVISION });
      for (const secret of [
        first.token,
        rotated.token,
        rotated.token.slice(0, 12),
        "tokenHash",
        "tokenPrefix",
        "tokenId",
      ]) {
        expect(listed.text).not.toContain(secret);
      }
      for (const [, value] of Object.entries(await snapshot(storage))) {
        expect(value).not.toContain(first.token);
        expect(value).not.toContain(rotated.token);
      }

      const revoked = await send("DELETE");
      expect(await revoked.json()).toEqual({
        agent: { name: "simon", state: "revoked", revokedAt: expect.any(String), revision: REVISION },
      });
      expect(await admits(manager, rotated.token)).toBe(false);
      const reissued = (await (await send("POST")).json()) as { token: string };
      expect(await admits(manager, reissued.token)).toBe(true);

      expect((await send("POST", "nobody")).status).toBe(404);
      expect((await app.fetch(request("clerk-operator", "/ui/access-tokens", "POST", { name: "x" }))).status).toBe(405);
      expect(
        (await app.fetch(request("clerk-operator", "/ui/access-tokens/simon", "PUT", { name: "renamed" }))).status,
      ).toBe(405);
      expect((await send("DELETE", fixture.unbound.accessToken.id)).status).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("INV-4: token management is interactive-maintainer only; agents, machines and members are refused", async () => {
    const storage = memoryStorage();
    const agentToken = (await new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon")).token;
    const member = { ...fakeClerkAuth({ token: "member", userId: "member" }), activityActorNamespace: owner.namespace };
    const app = createTestConnecta({
      connectors: [calcApi()],
      vault: new CredentialVault(storage, TEST_VAULT_KEY),
      auth: [human, member, machineAuth("static")],
      maintainers: [owner, { namespace: TEST_MACHINE_NAMESPACE, id: "machine" }],
      agents: ["simon"],
      accessTokens: accessTokens(storage),
      pools: {
        team: { tools: ["calc"], members: [{ ...owner, id: "member" }] },
        "team-agents": { tools: ["calc"], members: ["agent:simon"] },
      },
    });
    try {
      const expected: Record<string, number> = { static: 403, [agentToken]: 403, member: 404 };
      for (const [token, status] of Object.entries(expected)) {
        expect((await app.fetch(request(token, "/ui/access-tokens/simon", "POST"))).status, token).toBe(status);
        expect((await app.fetch(request(token, "/ui/access-tokens"))).status, token).toBe(status);
        expect((await app.fetch(request(token, "/ui/access-tokens/simon", "DELETE"))).status, token).toBe(status);
      }
      expect(await new AccessTokenManager(storage, { agents: ["simon"] }).list()).toEqual([
        { name: "simon", state: "issued", issuedAt: expect.any(String), revision: REVISION },
      ]);
      expect((await app.fetch(request("clerk-operator", "/ui/access-tokens"))).status).toBe(200);
      const foreign = request("clerk-operator", "/ui/access-tokens/simon", "POST");
      foreign.headers.set("Origin", "https://evil.test");
      expect((await app.fetch(foreign)).status).toBe(403);
      expect((await app.fetch(request("clerk-operator", "/ui/access-tokens", "OPTIONS"))).status).toBe(403);
      expect(await new AccessTokenManager(storage, { agents: ["simon"] }).list()).toEqual([
        { name: "simon", state: "issued", issuedAt: expect.any(String), revision: REVISION },
      ]);
    } finally {
      await app.close();
    }
  });
});

describe("rotation and revocation", () => {
  it("INV-4: of concurrent rotations exactly one returns a secret, and it is the only live one", async () => {
    const base = memoryStorage();
    const seed = new AccessTokenManager(base, { agents: ["simon"] });
    const previous = await seed.rotate("simon");
    const storage = barrierStorage(base, "access-token:v1:agent:simon", 6);
    const managers = Array.from({ length: 6 }, () => new AccessTokenManager(storage, { agents: ["simon"] }));
    const results = await Promise.allSettled(managers.map((manager) => manager.rotate("simon")));
    const won = results.filter((result) => result.status === "fulfilled");
    expect(won).toHaveLength(1);
    for (const result of results) {
      if (result.status === "rejected") {
        expect(result.reason).toBeInstanceOf(AccessTokenError);
        expect((result.reason as AccessTokenError).code).toBe("conflict");
      }
    }
    const winner = (won[0] as PromiseFulfilledResult<{ token: string }>).value.token;
    expect(await admits(seed, winner)).toBe(true);
    expect(await admits(seed, previous.token)).toBe(false);
    expect(await base.list("access-token:v1:lookup:")).toHaveLength(2);
  });

  it("INV-4: an agent removed from code refuses on the next request with no storage write", async () => {
    const storage = memoryStorage();
    const { token } = await new AccessTokenManager(storage, { agents: ["simon", "ci"] }).rotate("simon");
    const before = await snapshot(storage);
    const writes: string[] = [];
    const watched: KVStorage = {
      ...storage,
      set: async (key, ...rest) => {
        writes.push(key);
        return storage.set(key, ...rest);
      },
      delete: async (key) => {
        writes.push(key);
        return storage.delete(key);
      },
      compareAndSet: async (key, ...rest) => {
        writes.push(key);
        return storage.compareAndSet(key, ...rest);
      },
    };
    const app = createTestConnecta({
      connectors: [calcApi()],
      storage: watched,
      agents: ["ci"],
      accessTokens: accessTokens(watched),
    });
    try {
      expect((await mcpRpc(app, "tools/list", {}, { token })).status).toBe(401);
      expect(writes.filter((key) => key.startsWith("access-token:"))).toEqual([]);
      for (const [key, value] of Object.entries(before)) expect(await storage.get(key)).toBe(value);
    } finally {
      await app.close();
    }
    expect(await admits(new AccessTokenManager(storage, { agents: ["simon"] }), token)).toBe(true);
  });
});

describe("token slot mutations over HTTP", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const SLOT = "access-token:v1:agent:simon";
  function mutation(
    method: string,
    path: string,
    init: { body?: string; contentType?: string; token?: string; signal?: AbortSignal } = {},
  ) {
    return new Request(BASE + path, {
      method,
      headers: {
        Authorization: `Bearer ${init.token ?? "clerk-operator"}`,
        Origin: BASE,
        ...(init.contentType === undefined ? {} : { "Content-Type": init.contentType }),
      },
      ...(init.body === undefined ? {} : { body: init.body }),
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    });
  }
  function tokenApp(storage: KVStorage) {
    const member = { ...fakeClerkAuth({ token: "member", userId: "member" }), activityActorNamespace: owner.namespace };
    return createTestConnecta({
      connectors: [],
      auth: [human, member],
      maintainers,
      agents: ["simon"],
      accessTokens: accessTokens(storage),
    });
  }
  async function revision(app: ReturnType<typeof createTestConnecta>) {
    const body = (await (await app.fetch(request("clerk-operator", "/ui/access-tokens"))).json()) as {
      agents: Array<{ revision: string; state: string }>;
    };
    return body.agents[0]!;
  }
  const answer = async (response: Response) => ({ status: response.status, body: await response.json() });

  it("answers a list, rotation or revocation the store cannot serve with fixed text and 500", async () => {
    const marker = "backend-detail-3a8e";
    const { storage, refuse } = refusingStorage(memoryStorage(), marker);
    const { logger, lines } = recordingLogger();
    const app = createTestConnecta({
      connectors: [],
      auth: human,
      maintainers,
      agents: ["simon"],
      storage,
      logger,
      accessTokens: accessTokens(storage),
    });
    try {
      const { revision: rev } = await revision(app);
      refuse(true);
      const json = "application/json";
      for (const request of [
        mutation("GET", "/ui/access-tokens"),
        mutation("POST", "/ui/access-tokens/simon", { body: JSON.stringify({ expect: rev }), contentType: json }),
        mutation("DELETE", "/ui/access-tokens/simon", { body: JSON.stringify({ expect: rev }), contentType: json }),
      ]) {
        const response = await app.fetch(request);
        expect({ status: response.status, body: await response.text() }, request.method).toEqual({
          status: 500,
          body: '{"error":"Access token operation failed; check storage"}',
        });
        expect(carries(response.headers, marker)).toBe(false);
      }
      expect(lines.filter(([event]) => event === "[connecta] access token operation failed")).toHaveLength(3);
      expect(carries(lines, marker)).toBe(false);
      refuse(false);
      expect(await revision(app)).toEqual({ name: "simon", state: "none", revision: rev });
    } finally {
      await app.close();
    }
  });

  it("INV-4: names the slot revision once, as a small JSON body or a DELETE query, read only for an authorized maintainer", async () => {
    const storage = memoryStorage();
    const app = tokenApp(storage);
    const json = "application/json";
    try {
      const { revision: rev } = await revision(app);
      const refusals: Array<[Request, number, string]> = [
        [mutation("POST", `/ui/access-tokens/simon?expect=${rev}`), 400, "expect belongs in the JSON body"],
        [
          mutation("DELETE", `/ui/access-tokens/simon?expect=${rev}`, {
            body: JSON.stringify({ expect: rev }),
            contentType: json,
          }),
          400,
          "give expect once, in the body or the query",
        ],
        [
          mutation("DELETE", `/ui/access-tokens/simon?expect=${rev}&expect=${rev}`),
          400,
          "expect is required: the slot revision from GET /ui/access-tokens",
        ],
        [
          mutation("POST", "/ui/access-tokens/simon"),
          400,
          "expect is required: the slot revision from GET /ui/access-tokens",
        ],
        [
          mutation("POST", "/ui/access-tokens/simon", {
            body: JSON.stringify({ expect: rev, padding: "x".repeat(1_024) }),
            contentType: json,
          }),
          413,
          "request body is too large",
        ],
        [
          mutation("POST", "/ui/access-tokens/simon", {
            body: JSON.stringify({ expect: rev }),
            contentType: "text/plain",
          }),
          415,
          "Content-Type must be application/json",
        ],
        [mutation("POST", "/ui/access-tokens/simon", { body: "{", contentType: json }), 400, "invalid JSON body"],
        [
          mutation("POST", "/ui/access-tokens/simon", { body: JSON.stringify([rev]), contentType: json }),
          400,
          "invalid JSON body",
        ],
        [
          mutation("POST", "/ui/access-tokens/simon", { body: JSON.stringify(rev), contentType: json }),
          400,
          "invalid JSON body",
        ],
        [
          mutation("POST", "/ui/access-tokens/simon", { body: JSON.stringify({ expect: "stale" }), contentType: json }),
          400,
          "expect is not a slot revision",
        ],
        [
          mutation("POST", "/ui/access-tokens/simon", {
            token: "member",
            body: JSON.stringify({ padding: "x".repeat(4_096) }),
            contentType: "text/plain",
          }),
          404,
          "not found",
        ],
      ];
      for (const [candidate, status, error] of refusals) {
        expect(await answer(await app.fetch(candidate)), `${candidate.method} ${candidate.url}`).toEqual({
          status,
          body: { error },
        });
      }
      expect(await storage.get(SLOT)).toBeNull();

      const issued = await app.fetch(
        mutation("POST", "/ui/access-tokens/simon", {
          body: JSON.stringify({ expect: rev }),
          contentType: "application/json; charset=utf-8",
        }),
      );
      expect(issued.status).toBe(200);
      const current = await revision(app);
      expect(current.state).toBe("issued");
      const stale = await app.fetch(mutation("DELETE", `/ui/access-tokens/simon?expect=${rev}`));
      expect(await answer(stale)).toEqual({
        status: 409,
        body: { error: "The agent's token slot changed; reload and retry", code: "slot_changed" },
      });
      const revoked = await app.fetch(mutation("DELETE", `/ui/access-tokens/simon?expect=${current.revision}`));
      expect(await answer(revoked)).toEqual({
        status: 200,
        body: { agent: { name: "simon", state: "revoked", revokedAt: expect.any(String), revision: REVISION } },
      });
    } finally {
      await app.close();
    }
  });

  it("INV-7: a maintainer who leaves before the commit publishes nothing, and one who leaves after it gets the slot revoked", async () => {
    const base = memoryStorage();
    const early = new AbortController();
    const late = new AbortController();
    let leaving: AbortController | undefined;
    let lookupReads = 0;
    const storage: KVStorage = {
      ...base,
      get: async (key) => {
        const raw = await base.get(key);
        if (key.startsWith("access-token:v1:lookup:")) lookupReads++;
        if (key === SLOT && leaving === early) early.abort();
        return raw;
      },
      compareAndSet: async (key, ...rest) => {
        const result = await base.compareAndSet(key, ...rest);
        if (key === SLOT && leaving === late) late.abort();
        return result;
      },
    };
    const app = tokenApp(storage);
    try {
      const before = await revision(app);
      const rotate = (signal: AbortSignal) =>
        app
          .fetch(
            mutation("POST", "/ui/access-tokens/simon", {
              body: JSON.stringify({ expect: before.revision }),
              contentType: "application/json",
              signal,
            }),
          )
          .catch((error: unknown) => error);
      leaving = early;
      await rotate(early.signal);
      expect(lookupReads).toBe(1);
      expect(await base.list("")).toEqual([]);

      leaving = late;
      await rotate(late.signal);
      await vi.waitFor(async () => expect((await revision(app)).state).toBe("revoked"));
    } finally {
      await app.close();
    }
  });

  it("INV-6: a commit that stalls past the two-second operation window answers 503 with the fixed rotate-again sentence", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const base = memoryStorage();
    let commits = 0;
    const storage: KVStorage = {
      ...base,
      compareAndSet: (key, ...rest) => {
        if (key !== SLOT) return base.compareAndSet(key, ...rest);
        commits++;
        return new Promise<boolean>(() => {});
      },
    };
    const app = tokenApp(storage);
    try {
      const { revision: rev } = await revision(app);
      let settled = false;
      const pending = app.fetch(
        mutation("POST", "/ui/access-tokens/simon", {
          body: JSON.stringify({ expect: rev }),
          contentType: "application/json",
        }),
      );
      void pending.finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(commits).toBe(1), { interval: 0 });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await answer(await pending)).toEqual({
        status: 503,
        body: { error: "Rotation outcome unknown: no secret was returned, so rotate again for a replacement" },
      });
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });
});

describe("tokens issued before agents", () => {
  it("INV-4: refuses human-bound, unbound and revoked v0.23 tokens exactly as an unknown token, with no rewrite", async () => {
    const storage = await legacyStorage();
    const manager = new AccessTokenManager(storage, { agents: ["legacy"] });
    const unknown = await refusal(await manager.auth.authorize(request("cta_" + "x".repeat(43)), BASE));
    for (const entry of [fixture.bound, fixture.unbound, fixture.revoked]) {
      expect(await refusal(await manager.auth.authorize(request(entry.token), BASE))).toEqual(unknown);
      const authz = await authorizeAgent(request(entry.token, "/agent/pool"), BASE, [manager.auth]);
      expect(authz.ok).toBe(false);
    }
    expect(await storage.list("access-token:")).toEqual(Object.keys(fixture.records).sort());
    for (const [key, value] of Object.entries(fixture.records)) expect(await storage.get(key)).toBe(value);
  });

  it("INV-4: adopt keeps a legacy token's secret for one agent without rewriting the legacy record", async () => {
    const storage = await legacyStorage();
    const manager = new AccessTokenManager(storage, { agents: ["legacy", "other"] });
    expect(await manager.adopt(fixture.unbound.accessToken.id, "legacy")).toEqual({
      name: "legacy",
      state: "issued",
      issuedAt: fixture.unbound.accessToken.createdAt,
      revision: REVISION,
    });
    const authz = await authorizeAgent(request(fixture.unbound.token, "/agent/pool"), BASE, [manager.auth]);
    expect(authz).toMatchObject({ ok: true, identity: { agent: "legacy" } });
    expect(await storage.get(recordKey)).toBe(fixture.records[recordKey as keyof typeof fixture.records]);
    await expect(manager.adopt(fixture.unbound.accessToken.id, "legacy")).resolves.toMatchObject({ state: "issued" });
    for (const [tokenId, agent] of [
      [fixture.unbound.accessToken.id, "other"],
      [fixture.bound.accessToken.id, "other"],
      [fixture.revoked.accessToken.id, "other"],
      ["00000000-0000-4000-8000-000000000000", "other"],
    ] as const) {
      await expect(manager.adopt(tokenId, agent)).rejects.toMatchObject({ code: "not_adoptable" });
    }
    expect(await admits(manager, fixture.bound.token)).toBe(false);
    expect((await manager.unboundTokens()).map((token) => token.id)).not.toContain(fixture.unbound.accessToken.id);
    const fresh = new AccessTokenManager(await legacyStorage(), { agents: ["other"] });
    await fresh.rotate("other");
    await expect(fresh.adopt(fixture.unbound.accessToken.id, "other")).rejects.toMatchObject({
      code: "not_adoptable",
    });
    const replacement = await manager.rotate("legacy");
    expect(await admits(manager, fixture.unbound.token)).toBe(false);
    expect(await admits(manager, replacement.token)).toBe(true);
    await expect(manager.adopt(fixture.unbound.accessToken.id, "other")).rejects.toMatchObject({
      code: "not_adoptable",
    });
  });

  it("INV-4: concurrent adoptions of one token by two agents leave exactly one admitting", async () => {
    const base = await legacyStorage();
    const storage = barrierStorage(base, recordKey, 2);
    const results = await Promise.allSettled(
      (["legacy", "other"] as const).map((agent) =>
        new AccessTokenManager(storage, { agents: ["legacy", "other"] }).adopt(fixture.unbound.accessToken.id, agent),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const manager = new AccessTokenManager(base, { agents: ["legacy", "other"] });
    expect((await manager.list()).map((slot) => slot.state).sort()).toEqual(["issued", "none"]);
    expect(await admits(manager, fixture.unbound.token)).toBe(true);
  });

  it("INV-4: fails closed on a corrupt, unbound or rebound record after adoption", async () => {
    const storage = await legacyStorage();
    const manager = new AccessTokenManager(storage, { agents: ["legacy", "other"] });
    await manager.adopt(fixture.unbound.accessToken.id, "legacy");
    const adoptedKey = `access-token:v1:record:${JSON.parse((await storage.get("access-token:v1:agent:legacy"))!).tokenId}`;
    const adopted = (await storage.get(adoptedKey))!;
    const record = JSON.parse(adopted) as Record<string, unknown>;
    const { agent: _agent, ...unbound } = record;
    for (const raw of [
      "not json",
      JSON.stringify({ ...record, revokedAt: "2026-10-01T00:00:00.000Z" }),
      JSON.stringify({ ...record, agent: "other" }),
      JSON.stringify({ ...record, id: fixture.bound.accessToken.id }),
      JSON.stringify({ ...record, principal: owner }),
      JSON.stringify({ ...record, tokenHash: "0".repeat(64) }),
      JSON.stringify(unbound),
    ]) {
      await storage.set(adoptedKey, raw);
      expect(await admits(manager, fixture.unbound.token), raw).toBe(false);
    }
    await storage.set(adoptedKey, adopted);
    expect(await admits(manager, fixture.unbound.token)).toBe(true);
  });
});

describe("agent identity", () => {
  it("INV-4: an admitted agent carries identity.agent, an agent subject and actor, and no principal", async () => {
    const storage = memoryStorage();
    const manager = new AccessTokenManager(storage, { agents: ["simon"] });
    const { token } = await manager.rotate("simon");
    const authz = await authorizeAgent(request(token, "/agent/pool"), BASE, [manager.auth, human]);
    if (!authz.ok) throw new Error("not admitted");
    expect((await authorize(request(token), BASE, [manager.auth, human])).ok).toBe(false);
    expect(authz.identity).toEqual({
      actor: { kind: "access_token", id: "simon", namespace: NAMESPACE },
      subject: { namespace: NAMESPACE, id: "agent:simon" },
      agent: "simon",
      interactive: false,
    });
    expect(authz.actor).toEqual({ kind: "access_token", id: "simon", namespace: NAMESPACE });
    expect(authz.subjectKey).toEqual(expect.any(String));
    expect(authz.principalKey).toBeUndefined();
    expect(await manager.auth.activityActorLabel?.("simon")).toBe("simon");
    expect(await manager.auth.activityActorLabel?.(fixture.unbound.accessToken.id)).toBeUndefined();
  });

  it("INV-4: an agent claim from any other inbound provider is refused like an unknown token", async () => {
    const claim = (kind: string, extra: Partial<Extract<AuthResult, { ok: true }>> = {}): InboundAuth => ({
      kind,
      recognizesCredential: (candidate) => candidate.headers.get("authorization") === "Bearer custom",
      authorize: () => ({ ok: true, subjectId: "service", agent: "simon", ...extra }),
    });
    for (const provider of [claim("custom"), claim("access_token"), claim("custom", { principal: owner })]) {
      const authz = await authorize(request("custom"), BASE, [provider]);
      expect(authz.ok).toBe(false);
      if (!authz.ok) expect(authz.response.status).toBe(401);
      const app = createTestConnecta({ connectors: [calcApi()], auth: provider, maintainers });
      try {
        expect((await mcpRpc(app, "tools/list", {}, { token: "custom" })).status).toBe(401);
      } finally {
        await app.close();
      }
    }
    const plain: InboundAuth = { ...claim("custom"), authorize: () => ({ ok: true, subjectId: "service" }) };
    expect((await authorize(request("custom"), BASE, [plain])).ok).toBe(true);
  });

  it("INV-5: an agent has no principal, so personal connectors are absent for it", async () => {
    const storage = memoryStorage();
    const { token } = await new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon");
    const personal: Connector = {
      id: "mine",
      description: "Mine — personal records",
      authScope: "personal",
      listTools: async () => [
        {
          name: "read",
          description: "Read mine",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
        },
      ],
      callTool: async () => ({ content: [{ type: "text", text: "personal data" }] }),
    };
    const app = createTestConnecta({
      connectors: [calcApi(), personal],
      auth: human,
      maintainers,
      agents: ["simon"],
      accessTokens: accessTokens(storage),
      pools: { "shared-agents": { tools: ["calc", "mine"], members: ["agent:simon"] } },
    });
    try {
      const call = (address: string, credential: string) =>
        mcpRpc(
          app,
          "tools/call",
          { name: "call_tool", arguments: { address, args: {} } },
          { token: credential, ...(credential === token ? { agentPool: "shared-agents" } : {}) },
        );
      const denied = await readJsonRpc(await call("mine.read", token));
      expect(denied.result.isError).toBe(true);
      expect(JSON.stringify(denied)).not.toContain("personal data");
      const search = await readJsonRpc(
        await mcpRpc(
          app,
          "tools/call",
          { name: "search_tools", arguments: { query: "read" } },
          { token, agentPool: "shared-agents" },
        ),
      );
      expect(JSON.stringify(search)).not.toContain("mine");
      expect(JSON.stringify(await readJsonRpc(await call("mine.read", "clerk-operator")))).toContain("personal data");
    } finally {
      await app.close();
    }
  });
});

it.each([1, 2, 3])(
  "INV-7: an agent deadline at storage read %i refuses promptly and starts no later read",
  async (stage) => {
    vi.useFakeTimers();
    const { authenticate } = await import("../src/auth-admission.js");
    const storage = memoryStorage();
    const manager = new AccessTokenManager(storage, { agents: ["assistant"] });
    const { token } = await manager.rotate("assistant");
    const nativeGet = storage.get.bind(storage);
    let release!: () => void;
    let count = 0;
    let settlement: Promise<unknown> | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const get = vi.spyOn(storage, "get").mockImplementation(async (key) => {
      if (++count === stage) await held;
      return nativeGet(key);
    });
    const caller = new AbortController();
    const pending = authenticate(
      manager.auth,
      new Request(request(token), { signal: caller.signal }),
      BASE,
      undefined,
      { info() {}, warn() {}, error() {}, debug() {} },
      (work) => {
        settlement = work;
      },
    );
    try {
      await vi.waitFor(() => expect(count).toBe(stage));
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;
      expect(result.admitted).toBe(true);
      if (result.admitted) expect(result.result.ok).toBe(false);
      release();
      await settlement;
      expect(get).toHaveBeenCalledTimes(stage);
    } finally {
      caller.abort();
      release();
      await pending;
      await settlement;
      get.mockRestore();
      vi.useRealTimers();
    }
  },
);

const SIMON_SLOT = "access-token:v1:agent:simon";
const LEGACY_SLOT = "access-token:v1:agent:legacy";
const CLAIM = `access-token:v1:adopted:${fixture.unbound.accessToken.id}`;
const LEGACY_RECORD = JSON.parse(fixture.records[recordKey as keyof typeof fixture.records]) as Record<
  string,
  unknown
> & {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: string;
};
const LEGACY_LOOKUP = `access-token:v1:lookup:${LEGACY_RECORD.tokenHash}`;
const LEGACY_RECORD_KEYS = Object.keys(fixture.records)
  .filter((key) => key.startsWith("access-token:v1:record:"))
  .sort();
const encoder = new TextEncoder();
async function sha256Hex(text: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function expectedRevision(agent: string, raw: string | null) {
  const input = `connecta:access-token-slot-revision:v1\n${agent}\n${raw === null ? "none" : `slot:${raw}`}`;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(input)));
  return btoa(String.fromCharCode(...digest.subarray(0, 16)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}
type StorageCall = { method: "get" | "set" | "compareAndSet" | "delete"; key: string; index: number };
function intercepted(base: KVStorage, intercept: (call: StorageCall, proceed: () => Promise<unknown>) => unknown) {
  const calls: string[] = [];
  const through =
    (method: StorageCall["method"]) =>
    (key: string, ...rest: unknown[]) => {
      const index = calls.push(`${method} ${key}`) - 1;
      const proceed = () => (base[method] as (...args: unknown[]) => Promise<unknown>)(key, ...rest);
      return Promise.resolve(intercept({ method, key, index }, proceed));
    };
  const storage = {
    ...base,
    get: through("get"),
    set: through("set"),
    compareAndSet: through("compareAndSet"),
    delete: through("delete"),
  } as KVStorage;
  return { calls, storage };
}
const never = () => new Promise<never>(() => {});
const codeOf = (error: unknown) => (error as AccessTokenError).code;
function track<T>(pending: Promise<T>) {
  const state: { settled: boolean; error?: unknown; value?: T } = { settled: false };
  void pending.then(
    (value) => Object.assign(state, { settled: true, value }),
    (error: unknown) => Object.assign(state, { settled: true, error }),
  );
  return state;
}
async function issuedLegacyRecordId(storage: KVStorage, agent = "legacy") {
  return (JSON.parse((await storage.get(`access-token:v1:agent:${agent}`))!) as { tokenId: string }).tokenId;
}

describe("token store and slot revisions", () => {
  it("refuses, at construction, a store without list or compareAndSet", () => {
    const complete = memoryStorage();
    const message =
      "accessTokens requires storage that implements list and compareAndSet (d1Storage, sqliteStorage, or memoryStorage)";
    for (const missing of ["list", "compareAndSet"] as const) {
      const store = { ...complete, [missing]: undefined } as unknown as KVStorage;
      expect(() => new AccessTokenManager(store, { agents: ["simon"] }), missing).toThrow(message);
      expect(() => accessTokens(store), missing).toThrow(message);
    }
    expect(() => accessTokens(complete)).not.toThrow();
  });

  it("takes no options: maxActive names its removal and any other option is refused", () => {
    const storage = memoryStorage();
    expect(() => accessTokens(storage, { maxActive: 2 } as never)).toThrow(
      new ConfigError(
        "accessTokens().maxActive was removed: each agent declared in ConnectaConfig.agents has exactly one token slot.",
      ),
    );
    expect(() => accessTokens(storage, { agents: ["simon"] } as never)).toThrow(ConfigError);
    expect(() => accessTokens(storage, {})).not.toThrow();
  });

  it("indexes a rotated token by the SHA-256 digest of its 256-bit secret and binds its record to the agent", async () => {
    const storage = memoryStorage();
    const { token } = await new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon");
    expect(
      Uint8Array.from(atob(token.slice(4).replaceAll("-", "+").replaceAll("_", "/") + "="), (c) => c.charCodeAt(0)),
    ).toHaveLength(32);
    const digest = await sha256Hex(token);
    const slot = JSON.parse((await storage.get(SIMON_SLOT))!) as { tokenId: string; issuedAt: string };
    expect(await storage.list("access-token:v1:lookup:")).toEqual([`access-token:v1:lookup:${digest}`]);
    expect(JSON.parse((await storage.get(`access-token:v1:lookup:${digest}`))!)).toEqual({
      version: 1,
      id: slot.tokenId,
    });
    expect(JSON.parse((await storage.get(`access-token:v1:record:${slot.tokenId}`))!)).toEqual({
      version: 1,
      id: slot.tokenId,
      name: "simon",
      tokenHash: digest,
      tokenPrefix: token.slice(0, 12),
      createdAt: slot.issuedAt,
      createdBy: "operator",
      agent: "simon",
    });
  });

  it("derives a slot's revision from its agent and stored slot, changing on every commit and never otherwise", async () => {
    const storage = memoryStorage();
    const manager = new AccessTokenManager(storage, { agents: ["simon", "ci"] });
    expect(await manager.list()).toEqual([
      { name: "simon", state: "none", revision: await expectedRevision("simon", null) },
      { name: "ci", state: "none", revision: await expectedRevision("ci", null) },
    ]);
    const first = await manager.rotate("simon");
    expect(first.agent.revision).toBe(await expectedRevision("simon", await storage.get(SIMON_SLOT)));
    expect((await manager.list())[0]).toEqual(first.agent);
    expect((await manager.list())[0]).toEqual(first.agent);
    const second = await manager.rotate("simon");
    expect(second.agent.revision).toBe(await expectedRevision("simon", await storage.get(SIMON_SLOT)));
    expect(second.agent.revision).not.toBe(first.agent.revision);
    const revoked = await manager.revoke("simon");
    expect(revoked.revision).toBe(await expectedRevision("simon", await storage.get(SIMON_SLOT)));
    expect(revoked.revision).not.toBe(second.agent.revision);
    const before = await snapshot(storage);
    expect(await manager.revoke("simon")).toEqual(revoked);
    expect(await snapshot(storage)).toEqual(before);
    const listed = JSON.stringify(await manager.list());
    for (const key of await storage.list("access-token:v1:record:")) {
      const record = JSON.parse((await storage.get(key))!) as { id: string; tokenHash: string };
      expect(listed).not.toContain(record.id);
      expect(listed).not.toContain(record.tokenHash);
    }
  });

  it("accepts as a slot revision exactly 22 base64url characters", () => {
    for (const value of ["A".repeat(22), "z9_-".repeat(5) + "Az"]) expect(isSlotRevision(value), value).toBe(true);
    for (const value of ["A".repeat(21), "A".repeat(23), "A".repeat(21) + "+", "A".repeat(21) + "=", 1, null])
      expect(isSlotRevision(value), String(value)).toBe(false);
  });

  it("labels an activity row written before agents with its token record's name, and an unreadable record with none", async () => {
    const storage = await legacyStorage();
    const manager = new AccessTokenManager(storage, { agents: ["simon"] });
    const label = (id: string) => manager.auth.activityActorLabel?.(id);
    expect(await label("simon")).toBe("simon");
    expect(await label(fixture.unbound.accessToken.id)).toBe(fixture.unbound.accessToken.name);
    expect(await label(fixture.bound.accessToken.id)).toBe(fixture.bound.accessToken.name);
    await storage.set(recordKey, "not json");
    expect(await label(fixture.unbound.accessToken.id)).toBeUndefined();
  });

  it("refuses a token whose agent left the code exactly as an unknown token", async () => {
    const storage = memoryStorage();
    const { token } = await new AccessTokenManager(storage, { agents: ["simon", "ci"] }).rotate("simon");
    const manager = new AccessTokenManager(storage, { agents: ["ci"] });
    const unknown = await refusal(await manager.auth.authorize(request("cta_" + "x".repeat(43)), BASE));
    expect(await refusal(await manager.auth.authorize(request(token), BASE))).toEqual(unknown);
  });

  it("lists a slot revoked before revocation ids as revoked, and rotates from it", async () => {
    const storage = memoryStorage();
    const legacyRevoked = JSON.stringify({
      version: 1,
      agent: "simon",
      state: "revoked",
      revokedAt: "2026-10-01T00:00:00.000Z",
    });
    await storage.set(SIMON_SLOT, legacyRevoked);
    const manager = new AccessTokenManager(storage, { agents: ["simon"] });
    expect(await manager.list()).toEqual([
      {
        name: "simon",
        state: "revoked",
        revokedAt: "2026-10-01T00:00:00.000Z",
        revision: await expectedRevision("simon", legacyRevoked),
      },
    ]);
    const { token } = await manager.rotate("simon", "operator", { expect: (await manager.list())[0]!.revision });
    expect(await admits(manager, token)).toBe(true);
  });
});

describe("token operation commit points", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses a stale expect with slot_changed before minting a secret, claiming or writing anything", async () => {
    const storage = await legacyStorage();
    const manager = new AccessTokenManager(storage, { agents: ["legacy", "simon"] });
    await manager.rotate("simon");
    const before = await snapshot(storage);
    const random = vi.spyOn(crypto, "getRandomValues");
    try {
      const stale = { expect: UNKNOWN_REVISION };
      await expect(manager.rotate("simon", "operator", stale)).rejects.toMatchObject({ code: "slot_changed" });
      await expect(manager.revoke("simon", stale)).rejects.toMatchObject({ code: "slot_changed" });
      await expect(manager.adopt(fixture.unbound.accessToken.id, "legacy", stale)).rejects.toMatchObject({
        code: "slot_changed",
      });
      expect(random).not.toHaveBeenCalled();
    } finally {
      random.mockRestore();
    }
    expect(await snapshot(storage)).toEqual(before);
  });

  describe("a rotation that lands between an operation's slot read and its commit", () => {
    function raced(base: KVStorage, slotKey: string, competitor: () => Promise<unknown>) {
      let raced = false;
      return intercepted(base, async ({ method, key }, proceed) => {
        const value = await proceed();
        if (method === "get" && key === slotKey && !raced) {
          raced = true;
          await competitor();
        }
        return value;
      }).storage;
    }

    it("refuses a rotation under expect with slot_changed and removes its own record and lookup", async () => {
      const base = memoryStorage();
      const other = new AccessTokenManager(base, { agents: ["simon"] });
      const expectNone = (await other.list())[0]!.revision;
      let winner = "";
      const storage = raced(base, SIMON_SLOT, async () => {
        winner = (await other.rotate("simon")).token;
      });
      await expect(
        new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon", "operator", { expect: expectNone }),
      ).rejects.toMatchObject({ code: "slot_changed" });
      expect(await admits(other, winner)).toBe(true);
      expect(await base.list("access-token:v1:record:")).toHaveLength(1);
      expect(await base.list("access-token:v1:lookup:")).toHaveLength(1);
    });

    it("refuses a revocation under expect with slot_changed and leaves the new token admitting", async () => {
      const base = memoryStorage();
      const other = new AccessTokenManager(base, { agents: ["simon"] });
      await other.rotate("simon");
      const revision = (await other.list())[0]!.revision;
      let winner = "";
      const storage = raced(base, SIMON_SLOT, async () => {
        winner = (await other.rotate("simon")).token;
      });
      await expect(
        new AccessTokenManager(storage, { agents: ["simon"] }).revoke("simon", { expect: revision }),
      ).rejects.toMatchObject({ code: "slot_changed" });
      expect(await admits(other, winner)).toBe(true);
    });

    it("revokes, without expect, whatever the slot names by the commit", async () => {
      const base = memoryStorage();
      const other = new AccessTokenManager(base, { agents: ["simon"] });
      await other.rotate("simon");
      let winner = "";
      const storage = raced(base, SIMON_SLOT, async () => {
        winner = (await other.rotate("simon")).token;
      });
      await expect(new AccessTokenManager(storage, { agents: ["simon"] }).revoke("simon")).resolves.toMatchObject({
        state: "revoked",
      });
      expect(await admits(other, winner)).toBe(false);
    });

    it("keeps, without expect, a revocation that lands between its retry's read and its write", async () => {
      const base = memoryStorage();
      const other = new AccessTokenManager(base, { agents: ["simon"] });
      await other.rotate("simon");
      let commits = 0;
      let landed: string | null = null;
      const { storage } = intercepted(base, async ({ method, key }, proceed) => {
        if (method === "compareAndSet" && key === SIMON_SLOT && ++commits === 1) throw new Error("connection reset");
        const value = await proceed();
        if (method === "get" && key === SIMON_SLOT && commits === 1 && landed === null) {
          await other.revoke("simon");
          landed = await base.get(SIMON_SLOT);
        }
        return value;
      });
      const revoked = await new AccessTokenManager(storage, { agents: ["simon"] }).revoke("simon");
      expect(landed).not.toBeNull();
      expect(await base.get(SIMON_SLOT)).toBe(landed);
      expect(revoked).toEqual((await other.list())[0]);
    });

    it("refuses an adoption with slot_changed under expect and a conflict without, removing its own record", async () => {
      for (const conditional of [true, false]) {
        const base = await legacyStorage();
        const other = new AccessTokenManager(base, { agents: ["legacy"] });
        const expectNone = (await other.list())[0]!.revision;
        const storage = raced(base, LEGACY_SLOT, () => other.rotate("legacy"));
        await expect(
          new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(
            fixture.unbound.accessToken.id,
            "legacy",
            conditional ? { expect: expectNone } : {},
          ),
        ).rejects.toMatchObject({ code: conditional ? "slot_changed" : "conflict" });
        expect(await base.list("access-token:v1:record:")).toHaveLength(LEGACY_RECORD_KEYS.length + 1);
        expect(await admits(other, fixture.unbound.token)).toBe(false);
      }
    });
  });

  it("of concurrent rotations under one expect exactly one commits; the others refuse slot_changed and remove only their own", async () => {
    const base = memoryStorage();
    const seed = new AccessTokenManager(base, { agents: ["simon"] });
    const previous = await seed.rotate("simon");
    const revision = previous.agent.revision;
    const storage = barrierStorage(base, SIMON_SLOT, 4);
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon", "operator", { expect: revision }),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected").map((result) => codeOf(result.reason))).toEqual([
      "slot_changed",
      "slot_changed",
      "slot_changed",
    ]);
    expect(await base.list("access-token:v1:record:")).toHaveLength(2);
    expect(await base.list("access-token:v1:lookup:")).toHaveLength(2);
    expect(await base.get(`access-token:v1:lookup:${await sha256Hex(previous.token)}`)).not.toBeNull();
  });

  it("removes an uncommitted rotation's record and lookup only while they hold what it wrote", async () => {
    const base = memoryStorage();
    let record = "";
    const { storage } = intercepted(base, async ({ method, key }, proceed) => {
      if (method === "set" && key.startsWith("access-token:v1:record:")) record = key;
      if (method === "compareAndSet" && key === SIMON_SLOT) {
        await base.set(record, "foreign");
        return false;
      }
      return proceed();
    });
    await expect(new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon")).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await base.get(record)).toBe("foreign");
    expect(await base.list("access-token:v1:lookup:")).toEqual([]);
  });

  it("races each removal of an uncommitted rotation on its own, so a stalled first never starts the second after the window", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const base = memoryStorage();
    const { calls, storage } = intercepted(base, ({ method, key }, proceed) => {
      if (method === "compareAndSet" && key === SIMON_SLOT) return false;
      if (method === "compareAndSet" && key.startsWith("access-token:v1:lookup:"))
        return new Promise((resolve) => setTimeout(resolve, 2_500)).then(proceed);
      return proceed();
    });
    const outcome = track(new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon"));
    await vi.waitFor(
      () => expect(calls.some((call) => call.startsWith("compareAndSet access-token:v1:lookup:"))).toBe(true),
      {
        interval: 0,
      },
    );
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.waitFor(() => expect(outcome.settled).toBe(true), { interval: 0, timeout: 500 });
    expect(codeOf(outcome.error)).toBe("conflict");
    expect(calls.filter((call) => call.startsWith("compareAndSet access-token:v1:record:"))).toEqual([]);
  });

  describe("a rotation whose commit goes unanswered", () => {
    it("reads the slot back instead of replaying the commit, and leaves an uncommitted record in place", async () => {
      const base = memoryStorage();
      const reset = new Error("connection reset");
      let commits = 0;
      const { storage } = intercepted(base, ({ method, key }, proceed) => {
        if (method !== "compareAndSet" || key !== SIMON_SLOT) return proceed();
        commits++;
        throw reset;
      });
      const manager = new AccessTokenManager(storage, { agents: ["simon"] });
      await expect(manager.rotate("simon")).rejects.toBe(reset);
      expect(commits).toBe(1);
      expect(await base.get(SIMON_SLOT)).toBeNull();
      expect(await base.list("access-token:v1:record:")).toHaveLength(1);
      expect(await base.list("access-token:v1:lookup:")).toHaveLength(1);
    });

    it("succeeds once the read-back finds the slot naming its record", async () => {
      const base = memoryStorage();
      let commits = 0;
      const { storage } = intercepted(base, async ({ method, key }, proceed) => {
        if (method !== "compareAndSet" || key !== SIMON_SLOT) return proceed();
        commits++;
        await proceed();
        throw new Error("connection reset");
      });
      const manager = new AccessTokenManager(storage, { agents: ["simon"] });
      const { token, agent } = await manager.rotate("simon");
      expect(commits).toBe(1);
      expect(await admits(manager, token)).toBe(true);
      expect(agent).toEqual((await manager.list())[0]);
    });
  });

  describe("reconciliation makes at most 8 attempts", () => {
    type Loop = {
      setup: () => Promise<{
        base: KVStorage;
        unanswered: (call: StorageCall) => boolean;
        retried: (call: StorageCall) => boolean;
      }>;
      run: (storage: KVStorage) => Promise<unknown>;
      settled: (base: KVStorage) => Promise<void>;
    };
    const unansweredCommitThenSlotReads = (key: string) => {
      let fired = false;
      return {
        unanswered: (call: StorageCall) => {
          if (fired || call.method !== "compareAndSet" || call.key !== key) return false;
          fired = true;
          return true;
        },
        retried: (call: StorageCall) => fired && call.method === "get" && call.key === key,
      };
    };
    const loops: Record<string, Loop> = {
      "reading back an unanswered rotation commit": {
        setup: async () => ({ base: memoryStorage(), ...unansweredCommitThenSlotReads(SIMON_SLOT) }),
        run: (storage) => new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon"),
        settled: async (base) => expect(await base.get(SIMON_SLOT)).toBeNull(),
      },
      "revoking an unanswered revocation without expect": {
        setup: async () => {
          const base = memoryStorage();
          await new AccessTokenManager(base, { agents: ["simon"] }).rotate("simon");
          return { base, ...unansweredCommitThenSlotReads(SIMON_SLOT) };
        },
        run: (storage) => new AccessTokenManager(storage, { agents: ["simon"] }).revoke("simon"),
        settled: async (base) => expect(JSON.parse((await base.get(SIMON_SLOT))!)).toMatchObject({ state: "revoked" }),
      },
      "settling an unanswered revocation under expect": {
        setup: async () => {
          const base = memoryStorage();
          await new AccessTokenManager(base, { agents: ["simon"] }).rotate("simon");
          return { base, ...unansweredCommitThenSlotReads(SIMON_SLOT) };
        },
        run: async (storage) => {
          const manager = new AccessTokenManager(storage, { agents: ["simon"] });
          const revision = await expectedRevision("simon", await storage.get(SIMON_SLOT));
          return manager.revoke("simon", { expect: revision });
        },
        settled: async (base) => expect(JSON.parse((await base.get(SIMON_SLOT))!)).toMatchObject({ state: "revoked" }),
      },
      "completing an adoption's lookup": {
        setup: async () => {
          const base = await legacyStorage();
          let committed = false;
          return {
            base,
            unanswered: (call) => {
              if (call.method === "compareAndSet" && call.key === LEGACY_SLOT) committed = true;
              return false;
            },
            retried: (call) => committed && call.method === "get" && call.key === LEGACY_LOOKUP,
          };
        },
        run: (storage) =>
          new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy"),
        settled: async (base) =>
          expect(JSON.parse((await base.get(LEGACY_LOOKUP))!)).toEqual({
            version: 1,
            id: await issuedLegacyRecordId(base),
          }),
      },
    };

    it.each(Object.keys(loops))("%s", async (name) => {
      const loop = loops[name]!;
      for (const failures of [7, 8]) {
        const { base, unanswered, retried } = await loop.setup();
        let attempts = 0;
        const { storage } = intercepted(base, async (call, proceed) => {
          if (unanswered(call)) throw new Error("connection reset");
          if (retried(call) && attempts++ < failures) throw new Error("connection reset");
          return proceed();
        });
        const outcome = await loop.run(storage).then(
          () => "settled",
          (error: unknown) => (error instanceof AccessTokenError ? error.code : (error as Error).message),
        );
        if (failures === 8) {
          expect(outcome, `${failures}`).toBe("outcome_unknown");
          expect(attempts, `${failures}`).toBe(8);
        } else {
          expect(outcome, `${failures}`).toBe(
            name === "reading back an unanswered rotation commit" ? "connection reset" : "settled",
          );
          expect(attempts, `${failures}`).toBe(8);
          await loop.settled(base);
        }
      }
    });

    it("revoking a rotation whose caller left after its commit", async () => {
      for (const failures of [7, 8]) {
        const base = memoryStorage();
        const left = new AbortController();
        let attempts = 0;
        const { storage } = intercepted(base, async (call, proceed) => {
          if (left.signal.aborted && call.method === "get" && call.key === SIMON_SLOT && attempts++ < failures)
            throw new Error("connection reset");
          const value = await proceed();
          if (call.method === "compareAndSet" && call.key === SIMON_SLOT && !left.signal.aborted) left.abort();
          return value;
        });
        const error = await new AccessTokenManager(storage, { agents: ["simon"] })
          .rotate("simon", "operator", { signal: left.signal })
          .catch((caught: unknown) => caught);
        expect(attempts, `${failures}`).toBe(8);
        if (failures === 8) {
          expect(error).toMatchObject({
            code: "outcome_unknown",
            message: "Rotation outcome unknown: no secret was returned, so rotate again for a replacement",
          });
          expect(JSON.parse((await base.get(SIMON_SLOT))!)).toMatchObject({ state: "issued" });
        } else {
          expect(codeOf(error)).toBe("aborted");
          expect(JSON.parse((await base.get(SIMON_SLOT))!)).toMatchObject({ state: "revoked" });
        }
      }
    });
  });

  it("completes, on a retry, an adoption whose commit landed but whose lookup move did not", async () => {
    const base = await legacyStorage();
    let committed = false;
    const { storage } = intercepted(base, async (call, proceed) => {
      if (committed && call.key === LEGACY_LOOKUP && call.method === "compareAndSet")
        throw new Error("connection reset");
      const value = await proceed();
      if (call.method === "compareAndSet" && call.key === LEGACY_SLOT) committed = true;
      return value;
    });
    await expect(
      new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy"),
    ).rejects.toMatchObject({
      code: "outcome_unknown",
      message: "Adoption outcome unknown; run the same adoption again",
    });
    const manager = new AccessTokenManager(base, { agents: ["legacy"] });
    expect(await admits(manager, fixture.unbound.token)).toBe(false);
    await expect(manager.adopt(fixture.unbound.accessToken.id, "legacy")).resolves.toMatchObject({ state: "issued" });
    expect(await admits(manager, fixture.unbound.token)).toBe(true);
  });

  describe("a revocation under expect whose commit goes unanswered", () => {
    async function seeded() {
      const base = memoryStorage();
      const other = new AccessTokenManager(base, { agents: ["simon"] });
      const { token } = await other.rotate("simon");
      return { base, other, token, revision: (await other.list())[0]!.revision };
    }

    it("succeeds when the slot carries its own revocation, even after a second unanswered attempt", async () => {
      for (const landsOn of [1, 2]) {
        const { base, other, token, revision } = await seeded();
        let commits = 0;
        const { storage } = intercepted(base, async ({ method, key }, proceed) => {
          if (method !== "compareAndSet" || key !== SIMON_SLOT) return proceed();
          if (++commits === landsOn) await proceed();
          throw new Error("connection reset");
        });
        const revoked = await new AccessTokenManager(storage, { agents: ["simon"] }).revoke("simon", {
          expect: revision,
        });
        expect(revoked).toEqual((await other.list())[0]);
        expect(revoked.state).toBe("revoked");
        expect(commits).toBe(landsOn);
        expect(await admits(other, token)).toBe(false);
      }
    });

    it("refuses with slot_changed when another call's revocation, made in the same millisecond, holds the slot", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { base, other, revision } = await seeded();
      const { storage } = intercepted(base, async ({ method, key }, proceed) => {
        if (method !== "compareAndSet" || key !== SIMON_SLOT) return proceed();
        await other.revoke("simon");
        throw new Error("connection reset");
      });
      await expect(
        new AccessTokenManager(storage, { agents: ["simon"] }).revoke("simon", { expect: revision }),
      ).rejects.toMatchObject({ code: "slot_changed" });
    });

    it("refuses with slot_changed when a rotation holds the slot, and leaves it admitting", async () => {
      const { base, other, revision } = await seeded();
      let winner = "";
      const { storage } = intercepted(base, async ({ method, key }, proceed) => {
        if (method !== "compareAndSet" || key !== SIMON_SLOT) return proceed();
        winner = (await other.rotate("simon")).token;
        throw new Error("connection reset");
      });
      await expect(
        new AccessTokenManager(storage, { agents: ["simon"] }).revoke("simon", { expect: revision }),
      ).rejects.toMatchObject({ code: "slot_changed" });
      expect(await admits(other, winner)).toBe(true);
    });

    it("succeeds when its unanswered commit lands just before its retry from the slot as read", async () => {
      const { base, other, token, revision } = await seeded();
      let late: (() => Promise<unknown>) | undefined;
      let commits = 0;
      const { storage } = intercepted(base, async ({ method, key }, proceed) => {
        if (method !== "compareAndSet" || key !== SIMON_SLOT) return proceed();
        if (++commits === 1) {
          late = proceed;
          throw new Error("connection reset");
        }
        await late!();
        return proceed();
      });
      const revoking = new AccessTokenManager(storage, { agents: ["simon"] }).revoke("simon", { expect: revision });
      await expect(revoking).resolves.toMatchObject({ state: "revoked" });
      const revoked = await revoking;
      expect(revoked).toEqual((await other.list())[0]);
      expect(commits).toBe(2);
      expect(await admits(other, token)).toBe(false);
    });
  });

  it("revokes nothing, and leaves record and lookup in place, beyond the one slot write", async () => {
    const storage = memoryStorage();
    const manager = new AccessTokenManager(storage, { agents: ["simon", "ci"] });
    expect(await manager.revoke("simon")).toEqual((await manager.list())[0]);
    expect(await storage.list("")).toEqual([]);
    await manager.rotate("simon");
    const before = await snapshot(storage);
    await manager.revoke("simon");
    const after = await snapshot(storage);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    for (const [key, value] of Object.entries(before)) if (key !== SIMON_SLOT) expect(after[key], key).toBe(value);
  });

  describe("a caller that leaves", () => {
    it("before a rotation's commit publishes nothing", async () => {
      const base = memoryStorage();
      const left = new AbortController();
      const { storage } = intercepted(base, async ({ method, key }, proceed) => {
        const value = await proceed();
        if (method === "set" && key.startsWith("access-token:v1:lookup:")) left.abort();
        return value;
      });
      await expect(
        new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon", "operator", { signal: left.signal }),
      ).rejects.toMatchObject({ code: "aborted" });
      expect(await base.list("")).toEqual([]);
    });

    it("between a revocation's read and its commit revokes nothing", async () => {
      const base = memoryStorage();
      const manager = new AccessTokenManager(base, { agents: ["simon"] });
      const { token } = await manager.rotate("simon");
      const left = new AbortController();
      const { storage } = intercepted(base, async (_call, proceed) => {
        const value = await proceed();
        left.abort();
        return value;
      });
      await expect(
        new AccessTokenManager(storage, { agents: ["simon"] }).revoke("simon", { signal: left.signal }),
      ).rejects.toMatchObject({ code: "aborted" });
      expect(await admits(manager, token)).toBe(true);
    });

    it("after a rotation's commit leaves a slot another rotation has since taken", async () => {
      const base = memoryStorage();
      const other = new AccessTokenManager(base, { agents: ["simon"] });
      const left = new AbortController();
      let winner = "";
      const { storage } = intercepted(base, async ({ method, key }, proceed) => {
        const value = await proceed();
        if (method === "compareAndSet" && key === SIMON_SLOT && !left.signal.aborted) {
          left.abort();
          winner = (await other.rotate("simon")).token;
        }
        return value;
      });
      await expect(
        new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon", "operator", { signal: left.signal }),
      ).rejects.toMatchObject({ code: "aborted" });
      expect(await admits(other, winner)).toBe(true);
    });

    it("after a rotation's commit leaves a slot another rotation takes between its read and its revocation", async () => {
      const base = memoryStorage();
      const other = new AccessTokenManager(base, { agents: ["simon"] });
      const left = new AbortController();
      let winner = "";
      const { storage } = intercepted(base, async ({ method, key }, proceed) => {
        const value = await proceed();
        if (method === "compareAndSet" && key === SIMON_SLOT && !left.signal.aborted) left.abort();
        else if (method === "get" && key === SIMON_SLOT && left.signal.aborted && winner === "")
          winner = (await other.rotate("simon")).token;
        return value;
      });
      await expect(
        new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon", "operator", { signal: left.signal }),
      ).rejects.toMatchObject({ code: "aborted" });
      expect(winner).not.toBe("");
      expect(await admits(other, winner)).toBe(true);
    });

    it("after an adoption's claim keeps the token for that agent alone", async () => {
      const base = await legacyStorage();
      const left = new AbortController();
      const { storage } = intercepted(base, async ({ method, key }, proceed) => {
        const value = await proceed();
        if (method === "set" && key.startsWith("access-token:v1:record:")) left.abort();
        return value;
      });
      await expect(
        new AccessTokenManager(storage, { agents: ["legacy", "other"] }).adopt(
          fixture.unbound.accessToken.id,
          "legacy",
          {
            signal: left.signal,
          },
        ),
      ).rejects.toMatchObject({ code: "aborted" });
      expect(await base.get(LEGACY_SLOT)).toBeNull();
      expect(await base.list("access-token:v1:record:")).toEqual(LEGACY_RECORD_KEYS);
      expect(JSON.parse((await base.get(CLAIM))!)).toEqual({ version: 1, agent: "legacy" });
      const manager = new AccessTokenManager(base, { agents: ["legacy", "other"] });
      expect(await manager.unboundTokens()).toEqual([]);
      await expect(manager.adopt(fixture.unbound.accessToken.id, "other")).rejects.toMatchObject({
        code: "not_adoptable",
        message: 'That access token was already adopted by "legacy"',
      });
      await expect(manager.adopt(fixture.unbound.accessToken.id, "legacy")).resolves.toMatchObject({ state: "issued" });
      expect(await admits(manager, fixture.unbound.token)).toBe(true);
    });

    it("after an adoption's commit still completes the adoption", async () => {
      const base = await legacyStorage();
      const left = new AbortController();
      const { storage } = intercepted(base, async ({ method, key }, proceed) => {
        const value = await proceed();
        if (method === "compareAndSet" && key === LEGACY_SLOT) left.abort();
        return value;
      });
      const manager = new AccessTokenManager(storage, { agents: ["legacy"] });
      await expect(
        manager.adopt(fixture.unbound.accessToken.id, "legacy", { signal: left.signal }),
      ).resolves.toMatchObject({ state: "issued" });
      expect(await admits(manager, fixture.unbound.token)).toBe(true);
    });
  });
});

describe("the token operation window", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  type Stalls = Array<[call: string, aborted: "aborted" | "outcome_unknown"]>;
  const operations: Record<
    string,
    {
      stalls: Stalls;
      start: (storage: KVStorage, signal: AbortSignal) => Promise<unknown>;
      base: () => Promise<KVStorage>;
    }
  > = {
    rotate: {
      base: async () => memoryStorage(),
      start: (storage, signal) =>
        new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon", "operator", { signal }),
      stalls: [
        [`get ${SIMON_SLOT}`, "aborted"],
        ["get access-token:v1:lookup:", "aborted"],
        ["set access-token:v1:record:", "aborted"],
        ["set access-token:v1:lookup:", "aborted"],
        [`compareAndSet ${SIMON_SLOT}`, "outcome_unknown"],
      ],
    },
    revoke: {
      base: async () => {
        const base = memoryStorage();
        await new AccessTokenManager(base, { agents: ["simon"] }).rotate("simon");
        return base;
      },
      start: (storage, signal) => new AccessTokenManager(storage, { agents: ["simon"] }).revoke("simon", { signal }),
      stalls: [
        [`get ${SIMON_SLOT}`, "aborted"],
        [`compareAndSet ${SIMON_SLOT}`, "outcome_unknown"],
      ],
    },
    adopt: {
      base: legacyStorage,
      start: (storage, signal) =>
        new AccessTokenManager(storage, { agents: ["legacy", "other"] }).adopt(
          fixture.unbound.accessToken.id,
          "legacy",
          {
            signal,
          },
        ),
      stalls: [
        [`get ${recordKey}`, "aborted"],
        [`get ${CLAIM}`, "aborted"],
        [`get ${LEGACY_SLOT}`, "aborted"],
        [`get ${LEGACY_LOOKUP}`, "aborted"],
        [`get ${LEGACY_SLOT}`, "aborted"],
        ["get access-token:v1:agent:other", "aborted"],
        [`compareAndSet ${CLAIM}`, "outcome_unknown"],
        ["set access-token:v1:record:", "aborted"],
        [`compareAndSet ${LEGACY_SLOT}`, "outcome_unknown"],
        [`get ${LEGACY_LOOKUP}`, "outcome_unknown"],
        [`compareAndSet ${LEGACY_LOOKUP}`, "outcome_unknown"],
      ],
    },
  };
  const cases = Object.entries(operations).flatMap(([name, operation]) =>
    operation.stalls.flatMap(([call, aborted], index) => [
      { name, index, call, leaves: false, code: "outcome_unknown" },
      { name, index, call, leaves: true, code: aborted },
    ]),
  );

  it.each(cases)(
    "$name: a stall at storage call $index ($call), with the caller leaving: $leaves, ends at two seconds as $code",
    async ({ name, index, call, leaves, code }) => {
      const operation = operations[name]!;
      const base = await operation.base();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const caller = new AbortController();
      const { calls, storage } = intercepted(base, (storageCall, proceed) => {
        if (storageCall.index !== index) return proceed();
        if (leaves) caller.abort();
        return never();
      });
      const outcome = track(operation.start(storage, caller.signal));
      await vi.waitFor(() => expect(calls).toHaveLength(index + 1), { interval: 0 });
      expect(calls[index]!.startsWith(call)).toBe(true);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(outcome.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(outcome.settled).toBe(true), { interval: 0, timeout: 500 });
      expect(codeOf(outcome.error)).toBe(code);
      expect(calls).toHaveLength(index + 1);
    },
  );

  type Drive = (call: StorageCall, proceed: () => Promise<unknown>) => Promise<unknown>;
  const reset = () => Promise.reject(new Error("connection reset"));
  const throwAt =
    (index: number): Drive =>
    (call, proceed) =>
      call.index === index ? reset() : proceed();
  const issuedSimon = async () => {
    const base = memoryStorage();
    await new AccessTokenManager(base, { agents: ["simon"] }).rotate("simon");
    return base;
  };
  const reconciliations: Record<
    string,
    {
      base: () => Promise<KVStorage>;
      drive: (base: KVStorage, leave: () => void) => Drive;
      start: (storage: KVStorage, base: KVStorage, signal: AbortSignal) => Promise<unknown>;
      stalls: Array<[index: number, call: string]>;
    }
  > = {
    "rotate reading back its unanswered commit": {
      base: async () => memoryStorage(),
      drive: () => throwAt(4),
      start: (storage) => new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon"),
      stalls: [[5, `get ${SIMON_SLOT}`]],
    },
    "rotate revoking the slot its departed caller cannot receive": {
      base: async () => memoryStorage(),
      drive: (_base, leave) => async (call, proceed) => {
        const value = await proceed();
        if (call.index === 4) leave();
        return value;
      },
      start: (storage, _base, signal) =>
        new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon", "operator", { signal }),
      stalls: [
        [5, `get ${SIMON_SLOT}`],
        [6, `compareAndSet ${SIMON_SLOT}`],
      ],
    },
    "revoke retrying its unanswered commit": {
      base: issuedSimon,
      drive: () => throwAt(1),
      start: (storage) => new AccessTokenManager(storage, { agents: ["simon"] }).revoke("simon"),
      stalls: [
        [2, `get ${SIMON_SLOT}`],
        [3, `compareAndSet ${SIMON_SLOT}`],
      ],
    },
    "revoke settling its unanswered commit under expect": {
      base: issuedSimon,
      drive: () => throwAt(1),
      start: async (storage, base) =>
        new AccessTokenManager(storage, { agents: ["simon"] }).revoke("simon", {
          expect: await expectedRevision("simon", await base.get(SIMON_SLOT)),
        }),
      stalls: [
        [2, `get ${SIMON_SLOT}`],
        [3, `compareAndSet ${SIMON_SLOT}`],
      ],
    },
    "adopt re-reading a claim its compare-and-set lost": {
      base: legacyStorage,
      drive: (base) => async (call, proceed) => {
        if (call.method === "compareAndSet" && call.key === CLAIM)
          await base.set(CLAIM, JSON.stringify({ version: 1, agent: "legacy" }));
        return proceed();
      },
      start: (storage) =>
        new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy"),
      stalls: [[6, `get ${CLAIM}`]],
    },
    "adopt checking the record another agent's slot names": {
      base: async () => {
        const base = await legacyStorage();
        await new AccessTokenManager(base, { agents: ["legacy", "other"] }).rotate("other");
        return base;
      },
      drive: () => (_call, proceed) => proceed(),
      start: (storage) =>
        new AccessTokenManager(storage, { agents: ["legacy", "other"] }).adopt(
          fixture.unbound.accessToken.id,
          "legacy",
        ),
      stalls: [[6, "get access-token:v1:record:"]],
    },
    "adopt losing its commit to the same agent's adoption": {
      base: legacyStorage,
      drive: (base) => async (call, proceed) => {
        const value = await proceed();
        if (call.index === 6)
          await new AccessTokenManager(base, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy");
        return value;
      },
      start: (storage) =>
        new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy"),
      stalls: [
        [8, "compareAndSet access-token:v1:record:"],
        [9, `get ${LEGACY_SLOT}`],
        [10, "get access-token:v1:record:"],
        [11, `get ${LEGACY_LOOKUP}`],
      ],
    },
    "adopt retrying an adoption whose slot already names it": {
      base: async () => {
        const base = await legacyStorage();
        const { storage } = intercepted(base, (call, proceed) =>
          call.method === "compareAndSet" && call.key === LEGACY_LOOKUP ? reset() : proceed(),
        );
        await expect(
          new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy"),
        ).rejects.toMatchObject({ code: "outcome_unknown" });
        return base;
      },
      drive: () => (_call, proceed) => proceed(),
      start: (storage) =>
        new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy"),
      stalls: [[3, "get access-token:v1:record:"]],
    },
  };
  const reconciliationCases = Object.entries(reconciliations).flatMap(([name, operation]) =>
    operation.stalls.map(([index, call]) => ({ name, index, call })),
  );

  it.each(reconciliationCases)(
    "$name: a stall at storage call $index ($call) ends at two seconds as outcome_unknown",
    async ({ name, index, call }) => {
      const operation = reconciliations[name]!;
      const base = await operation.base();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const caller = new AbortController();
      const drive = operation.drive(base, () => caller.abort());
      const { calls, storage } = intercepted(base, (storageCall, proceed) =>
        storageCall.index === index ? never() : drive(storageCall, proceed),
      );
      const outcome = track(operation.start(storage, base, caller.signal));
      await vi.waitFor(() => expect(calls).toHaveLength(index + 1), { interval: 0 });
      expect(calls[index]!.startsWith(call), calls.join("\n")).toBe(true);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(outcome.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(outcome.settled).toBe(true), { interval: 0, timeout: 500 });
      expect(codeOf(outcome.error)).toBe("outcome_unknown");
      expect(calls).toHaveLength(index + 1);
    },
  );

  it("ends revoking an undeliverable rotation when its window's timer fires, even after the clock steps back", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const left = new AbortController();
    const { calls, storage } = intercepted(memoryStorage(), async ({ method, key, index }, proceed) => {
      if (index === 5) {
        vi.setSystemTime(Date.now() - 1_000);
        return never();
      }
      const value = await proceed();
      if (method === "compareAndSet" && key === SIMON_SLOT) left.abort();
      return value;
    });
    const outcome = track(
      new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon", "operator", { signal: left.signal }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(6), { interval: 0 });
    expect(calls[5]).toBe(`get ${SIMON_SLOT}`);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(outcome.settled).toBe(true), { interval: 0, timeout: 500 });
    expect(codeOf(outcome.error)).toBe("outcome_unknown");
    expect(calls).toHaveLength(6);
  });

  const settledAfter = (pending: Promise<unknown>) => {
    const startedAt = performance.now();
    return pending.then(
      () => performance.now() - startedAt,
      () => performance.now() - startedAt,
    );
  };
  const commits: Array<[name: string, index: number, call: string]> = [
    ["rotate", 4, `compareAndSet ${SIMON_SLOT}`],
    ["revoke", 1, `compareAndSet ${SIMON_SLOT}`],
    ["adopt", 8, `compareAndSet ${LEGACY_SLOT}`],
  ];

  it.each(commits)(
    "%s: ends two seconds of elapsed time after it starts, whatever the wall clock does",
    async (name, index, call) => {
      const operation = operations[name]!;
      const base = await operation.base();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const { calls, storage } = intercepted(base, (storageCall, proceed) => {
        if (storageCall.index === 0) vi.setSystemTime(Date.now() - 10_000);
        return storageCall.index === index ? never() : proceed();
      });
      const pending = operation.start(storage, new AbortController().signal);
      const outcome = track(pending);
      const settled = settledAfter(pending);
      await vi.waitFor(() => expect(calls).toHaveLength(index + 1), { interval: 0 });
      expect(calls[index]).toBe(call);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await settled).toBe(2_000);
      expect(codeOf(outcome.error)).toBe("outcome_unknown");
      expect(calls).toHaveLength(index + 1);
    },
  );

  it.each(commits)(
    "%s: ends two seconds of elapsed time after it starts when the wall clock steps back as it starts",
    async (name, index, call) => {
      const operation = operations[name]!;
      const base = await operation.base();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const now = Date.now.bind(Date);
      const entry = vi.spyOn(Date, "now").mockImplementationOnce(() => {
        const startedAt = now();
        vi.setSystemTime(startedAt - 10_000);
        return startedAt;
      });
      try {
        const { calls, storage } = intercepted(base, (storageCall, proceed) =>
          storageCall.index === index ? never() : proceed(),
        );
        const pending = operation.start(storage, new AbortController().signal);
        const outcome = track(pending);
        const settled = settledAfter(pending);
        await vi.waitFor(() => expect(calls).toHaveLength(index + 1), { interval: 0 });
        expect(calls[index]).toBe(call);
        expect(entry).toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await settled).toBe(2_000);
        expect(codeOf(outcome.error)).toBe("outcome_unknown");
        expect(calls).toHaveLength(index + 1);
      } finally {
        entry.mockRestore();
      }
    },
  );

  it.each(
    commits.flatMap(([name, index]) => [
      { name, index, after: 1_999, reported: true },
      { name, index, after: 2_000, reported: false },
    ]),
  )(
    "$name: a commit acknowledged $after ms of elapsed time after it starts is reported: $reported, whatever the wall clock does",
    async ({ name, index, after, reported }) => {
      const operation = operations[name]!;
      const base = await operation.base();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const { calls, storage } = intercepted(base, (storageCall, proceed) => {
        if (storageCall.index === 0) vi.setSystemTime(Date.now() - 10_000);
        if (storageCall.index === index) return new Promise((resolve) => setTimeout(resolve, after)).then(proceed);
        return proceed();
      });
      const outcome = track(operation.start(storage, new AbortController().signal));
      await vi.waitFor(() => expect(calls).toHaveLength(index + 1), { interval: 0 });
      await vi.advanceTimersByTimeAsync(after);
      await vi.waitFor(() => expect(outcome.settled).toBe(true), { interval: 0, timeout: 500 });
      expect(Object.hasOwn(outcome, "value")).toBe(reported);
      if (!reported) expect(codeOf(outcome.error)).toBe("outcome_unknown");
    },
  );

  it.each(commits)(
    "%s: a stalled storage call ends at whichever end, wall-clock or elapsed, is nearer as it starts",
    async (name, index, call) => {
      const operation = operations[name]!;
      const base = await operation.base();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const { calls, storage } = intercepted(base, async (storageCall, proceed) => {
        if (storageCall.index === index) return never();
        const value = await proceed();
        if (storageCall.index === 0) vi.setSystemTime(Date.now() + 1_500);
        return value;
      });
      const pending = operation.start(storage, new AbortController().signal);
      const outcome = track(pending);
      const settled = settledAfter(pending);
      await vi.waitFor(() => expect(calls).toHaveLength(index + 1), { interval: 0 });
      expect(calls[index]).toBe(call);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await settled).toBe(500);
      expect(codeOf(outcome.error)).toBe("outcome_unknown");
      expect(calls).toHaveLength(index + 1);
    },
  );

  it("rotate: starts no storage call after two seconds of elapsed time, whatever the wall clock does", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const base = memoryStorage();
    const { calls, storage } = intercepted(base, ({ index }, proceed) => {
      if (index === 0) vi.setSystemTime(Date.now() - 10_000);
      if (index === 1) return new Promise((resolve) => setTimeout(resolve, 5_000)).then(proceed);
      return proceed();
    });
    const pending = new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon");
    const outcome = track(pending);
    const settled = settledAfter(pending);
    await vi.waitFor(() => expect(calls).toHaveLength(2), { interval: 0 });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await settled).toBe(2_000);
    expect(codeOf(outcome.error)).toBe("outcome_unknown");
    expect(calls).toEqual([`get ${SIMON_SLOT}`, expect.stringMatching(/^get access-token:v1:lookup:/u)]);
    expect(await base.list("")).toEqual([]);
  });

  it.each(Object.keys(operations))(
    "%s: ends once the wall clock passes two seconds after it starts, before that much time has elapsed",
    async (name) => {
      const operation = operations[name]!;
      const base = await operation.base();
      const before = await snapshot(base);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const { calls, storage } = intercepted(base, async ({ index }, proceed) => {
        const value = await proceed();
        if (index === 0) vi.setSystemTime(Date.now() + 2_000);
        return value;
      });
      await expect(operation.start(storage, new AbortController().signal)).rejects.toMatchObject({
        code: "outcome_unknown",
      });
      expect(calls).toHaveLength(1);
      expect(await snapshot(base)).toEqual(before);
    },
  );

  it("counts the window from the operation's entry, not from its commit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const { calls, storage } = intercepted(memoryStorage(), ({ method, key }, proceed) => {
      if (method === "get" && key === SIMON_SLOT)
        return new Promise((resolve) => setTimeout(resolve, 1_500)).then(proceed);
      if (method === "compareAndSet" && key === SIMON_SLOT) return never();
      return proceed();
    });
    const outcome = track(new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon"));
    await vi.advanceTimersByTimeAsync(1_500);
    await vi.waitFor(() => expect(calls.at(-1)).toBe(`compareAndSet ${SIMON_SLOT}`), { interval: 0 });
    await vi.advanceTimersByTimeAsync(499);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(outcome.settled).toBe(true), { interval: 0, timeout: 500 });
    expect(codeOf(outcome.error)).toBe("outcome_unknown");
  });

  it.each([
    [500, 500],
    [5_000, 2_000],
  ])("with a request deadline %i ms away, ends at %i ms", async (deadline, endsAt) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const { calls, storage } = intercepted(memoryStorage(), ({ method, key }, proceed) =>
      method === "compareAndSet" && key === SIMON_SLOT ? never() : proceed(),
    );
    const outcome = track(
      new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon", "operator", {
        deadline: Date.now() + deadline,
      }),
    );
    await vi.waitFor(() => expect(calls.at(-1)).toBe(`compareAndSet ${SIMON_SLOT}`), { interval: 0 });
    await vi.advanceTimersByTimeAsync(endsAt - 1);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(outcome.settled).toBe(true), { interval: 0, timeout: 500 });
    expect(codeOf(outcome.error)).toBe("outcome_unknown");
  });

  it("with a request deadline of Infinity, ends at the two-second bound", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const { calls, storage } = intercepted(memoryStorage(), ({ method, key }, proceed) =>
      method === "compareAndSet" && key === SIMON_SLOT ? never() : proceed(),
    );
    const outcome = track(
      new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon", "operator", {
        deadline: Number.POSITIVE_INFINITY,
      }),
    );
    await vi.waitFor(() => expect(calls.at(-1)).toBe(`compareAndSet ${SIMON_SLOT}`), { interval: 0 });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(outcome.settled).toBe(true), { interval: 0, timeout: 500 });
    expect(codeOf(outcome.error)).toBe("outcome_unknown");
  });

  const deadlineOperations: Record<
    string,
    {
      message: string;
      setup: () => Promise<{ base: KVStorage; keeps: (base: KVStorage) => Promise<void> }>;
      start: (storage: KVStorage, deadline: number) => Promise<unknown>;
      success: Record<string, unknown>;
    }
  > = {
    rotate: {
      message: "Rotation outcome unknown: no secret was returned, so rotate again for a replacement",
      setup: async () => {
        const base = memoryStorage();
        const { token } = await new AccessTokenManager(base, { agents: ["simon"] }).rotate("simon");
        return {
          base,
          keeps: async (after) =>
            expect(await admits(new AccessTokenManager(after, { agents: ["simon"] }), token)).toBe(true),
        };
      },
      start: (storage, deadline) =>
        new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon", "operator", { deadline }),
      success: { token: expect.stringMatching(/^cta_/u), agent: { state: "issued" } },
    },
    revoke: {
      message: "Revocation outcome unknown; revoke again",
      setup: async () => {
        const base = memoryStorage();
        const { token } = await new AccessTokenManager(base, { agents: ["simon"] }).rotate("simon");
        return {
          base,
          keeps: async (after) =>
            expect(await admits(new AccessTokenManager(after, { agents: ["simon"] }), token)).toBe(true),
        };
      },
      start: (storage, deadline) =>
        new AccessTokenManager(storage, { agents: ["simon"] }).revoke("simon", { deadline }),
      success: { state: "revoked" },
    },
    adopt: {
      message: "Adoption outcome unknown; run the same adoption again",
      setup: async () => ({
        base: await legacyStorage(),
        keeps: async (after) => {
          const manager = new AccessTokenManager(after, { agents: ["legacy"] });
          expect((await manager.unboundTokens()).map(({ id }) => id)).toContain(fixture.unbound.accessToken.id);
          await expect(manager.adopt(fixture.unbound.accessToken.id, "legacy")).resolves.toMatchObject({
            state: "issued",
          });
          expect(await admits(manager, fixture.unbound.token)).toBe(true);
        },
      }),
      start: (storage, deadline) =>
        new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy", {
          deadline,
        }),
      success: { state: "issued" },
    },
  };
  const unusableDeadlines: Array<[kind: string, deadline: () => unknown]> = [
    ["NaN", () => Number.NaN],
    ["a string", () => "tomorrow"],
    ["a numeric string", () => String(Date.now() + 60_000)],
    ["null", () => null],
    ["a Date", () => new Date(Date.now() + 60_000)],
    ["a bigint", () => BigInt(Date.now() + 60_000)],
    ["a boxed number", () => new Number(Date.now() + 60_000)],
    ["an object whose valueOf is a time", () => ({ valueOf: () => Date.now() + 60_000 })],
    ["a boolean", () => true],
  ];
  const attempt = async (name: string, deadline: unknown) => {
    const operation = deadlineOperations[name]!;
    const { base, keeps } = await operation.setup();
    const before = await snapshot(base);
    const { calls, storage } = intercepted(base, (_call, proceed) => proceed());
    const error = await operation.start(storage, deadline as number).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    return { base, before, calls, error, keeps, message: operation.message };
  };

  it.each(
    Object.keys(deadlineOperations).flatMap((name) =>
      unusableDeadlines.map(([kind, deadline]) => ({ name, kind, deadline })),
    ),
  )(
    "$name: a deadline that is $kind is refused with a TypeError before any storage call, and the current token keeps its standing",
    async ({ name, deadline }) => {
      const { base, before, calls, error, keeps } = await attempt(name, deadline());
      expect(calls).toEqual([]);
      expect(await snapshot(base)).toEqual(before);
      expect(error).toBeInstanceOf(TypeError);
      expect(error).toBeInstanceOf(ConfigError);
      expect(error).toMatchObject({ message: "deadline must be a time in epoch milliseconds" });
      await keeps(base);
    },
  );

  it.each([
    {
      name: "rotate",
      start: (manager: AccessTokenManager, options: Record<string, unknown>) =>
        manager.rotate("ghost", "operator", options),
    },
    {
      name: "revoke",
      start: (manager: AccessTokenManager, options: Record<string, unknown>) => manager.revoke("ghost", options),
    },
    {
      name: "adopt",
      start: (manager: AccessTokenManager, options: Record<string, unknown>) =>
        manager.adopt(fixture.unbound.accessToken.id, "ghost", options),
    },
  ])(
    "$name: an aborted signal, then an undeclared agent, is refused ahead of an unusable deadline, with no storage call",
    async ({ start }) => {
      const { calls, storage } = intercepted(await legacyStorage(), (_call, proceed) => proceed());
      const manager = new AccessTokenManager(storage, { agents: ["legacy"] });
      const left = new AbortController();
      left.abort();
      await expect(start(manager, { deadline: Number.NaN, signal: left.signal })).rejects.toMatchObject({
        code: "aborted",
      });
      await expect(start(manager, { deadline: Number.NaN })).rejects.toMatchObject({ code: "unknown_agent" });
      expect(calls).toEqual([]);
    },
  );

  it.each(
    Object.keys(deadlineOperations).flatMap((name) => [
      { name, kind: "a millisecond ago", deadline: () => Date.now() - 1 },
      { name, kind: "-Infinity", deadline: () => Number.NEGATIVE_INFINITY },
    ]),
  )(
    "$name: a deadline that passed ($kind) reports outcome_unknown before any storage call, and the current token keeps its standing",
    async ({ name, deadline }) => {
      const { base, before, calls, error, keeps, message } = await attempt(name, deadline());
      expect(calls).toEqual([]);
      expect(await snapshot(base)).toEqual(before);
      expect(error).toBeInstanceOf(AccessTokenError);
      expect(error).toMatchObject({ code: "outcome_unknown", message });
      await keeps(base);
    },
  );

  it.each(
    Object.keys(deadlineOperations).flatMap((name) => [
      { name, kind: "a minute away", deadline: () => Date.now() + 60_000 },
      { name, kind: "Infinity", deadline: () => Number.POSITIVE_INFINITY },
    ]),
  )("$name: a deadline $kind leaves the operation to complete", async ({ name, deadline }) => {
    const operation = deadlineOperations[name]!;
    const { base } = await operation.setup();
    await expect(operation.start(base, deadline())).resolves.toMatchObject(operation.success);
  });

  it.each(Object.keys(deadlineOperations))(
    "%s: with a request deadline 500 ms away, ends 500 ms of elapsed time after it starts, whatever the wall clock does",
    async (name) => {
      const operation = deadlineOperations[name]!;
      const { base } = await operation.setup();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const { calls, storage } = intercepted(base, ({ method, key, index }, proceed) => {
        if (index === 0) vi.setSystemTime(Date.now() - 10_000);
        return method === "compareAndSet" && key.startsWith("access-token:v1:agent:") ? never() : proceed();
      });
      const pending = operation.start(storage, Date.now() + 500);
      const outcome = track(pending);
      const settled = settledAfter(pending);
      await vi.waitFor(() => expect(calls.at(-1)).toMatch(/^compareAndSet access-token:v1:agent:/u), { interval: 0 });
      const started = calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await settled).toBe(500);
      expect(codeOf(outcome.error)).toBe("outcome_unknown");
      expect(calls).toHaveLength(started);
    },
  );

  const stalledRemovals: Record<
    string,
    {
      base: () => Promise<KVStorage>;
      drive: (base: KVStorage) => Drive;
      start: (storage: KVStorage) => Promise<unknown>;
      stall: [index: number, call: string];
      code: string;
    }
  > = {
    "rotate removing its own lookup after its lookup write stalls": {
      base: async () => memoryStorage(),
      drive: () => (_call, proceed) => proceed(),
      start: (storage) => new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon"),
      stall: [3, "set access-token:v1:lookup:"],
      code: "outcome_unknown",
    },
    "rotate removing its own record after its lookup removal stalls": {
      base: async () => memoryStorage(),
      drive: (base) => async (call, proceed) => {
        const value = await proceed();
        if (call.index === 3) await new AccessTokenManager(base, { agents: ["simon"] }).rotate("simon");
        return value;
      },
      start: (storage) => new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon"),
      stall: [5, "compareAndSet access-token:v1:lookup:"],
      code: "conflict",
    },
    "adopt removing its own record after its record write stalls": {
      base: legacyStorage,
      drive: () => (_call, proceed) => proceed(),
      start: (storage) =>
        new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy"),
      stall: [6, "set access-token:v1:record:"],
      code: "outcome_unknown",
    },
    "adopt reading its slot after the removal of its lost commit's record stalls": {
      base: legacyStorage,
      drive: (base) => async (call, proceed) => {
        const value = await proceed();
        if (call.index === 6)
          await new AccessTokenManager(base, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy");
        return value;
      },
      start: (storage) =>
        new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy"),
      stall: [8, "compareAndSet access-token:v1:record:"],
      code: "outcome_unknown",
    },
  };

  it.each(Object.keys(stalledRemovals))(
    "%s starts no storage call and reports no success once its window's timer fires, whatever either clock reads",
    async (name) => {
      const removal = stalledRemovals[name]!;
      const [index, call] = removal.stall;
      const base = await removal.base();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const elapsed = performance.now.bind(performance);
      let lagging: { mockRestore: () => void } | undefined;
      try {
        const drive = removal.drive(base);
        const { calls, storage } = intercepted(base, (storageCall, proceed) => {
          if (storageCall.index !== index) return drive(storageCall, proceed);
          vi.setSystemTime(Date.now() - 1_000);
          lagging = vi.spyOn(performance, "now").mockImplementation(() => elapsed() - 1);
          return never();
        });
        const outcome = track(removal.start(storage));
        await vi.waitFor(() => expect(calls).toHaveLength(index + 1), { interval: 0 });
        expect(calls[index]!.startsWith(call), calls.join("\n")).toBe(true);
        await vi.advanceTimersByTimeAsync(1_999);
        expect(outcome.settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(outcome.settled).toBe(true), { interval: 0, timeout: 500 });
        expect(calls, calls.join("\n")).toHaveLength(index + 1);
        expect(Object.hasOwn(outcome, "value")).toBe(false);
        expect(codeOf(outcome.error)).toBe(removal.code);
      } finally {
        lagging?.mockRestore();
      }
    },
  );

  it.each([
    ["rotate", "Rotation outcome unknown: no secret was returned, so rotate again for a replacement"],
    ["revoke", "Revocation outcome unknown; revoke again"],
    ["adopt", "Adoption outcome unknown; run the same adoption again"],
  ])("does not report a %s whose commit is acknowledged after the window closed", async (name, message) => {
    const base = await operations[name]!.base();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const slot = name === "adopt" ? LEGACY_SLOT : SIMON_SLOT;
    const { storage } = intercepted(base, async ({ method, key }, proceed) => {
      const value = await proceed();
      if (method === "compareAndSet" && key === slot) vi.setSystemTime(Date.now() + 2_000);
      return value;
    });
    await expect(operations[name]!.start(storage, new AbortController().signal)).rejects.toMatchObject({
      code: "outcome_unknown",
      message,
    });
  });

  it.each([
    ["rotate", { token: expect.stringMatching(/^cta_/u), agent: { state: "issued" } }],
    ["revoke", { state: "revoked" }],
    ["adopt", { state: "issued" }],
  ])("reports a %s whose commit is acknowledged a millisecond before the window closes", async (name, result) => {
    const base = await operations[name]!.base();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const slot = name === "adopt" ? LEGACY_SLOT : SIMON_SLOT;
    const { storage } = intercepted(base, async ({ method, key }, proceed) => {
      const value = await proceed();
      if (method === "compareAndSet" && key === slot) vi.setSystemTime(Date.now() + 1_999);
      return value;
    });
    await expect(operations[name]!.start(storage, new AbortController().signal)).resolves.toMatchObject(result);
  });

  type Late = (call: StorageCall, proceed: () => Promise<unknown>, jump: () => void) => Promise<unknown>;
  const ADOPT = "Adoption outcome unknown; run the same adoption again";
  const REVOKE = "Revocation outcome unknown; revoke again";
  const isCommit = (call: StorageCall) => call.method === "compareAndSet" && call.key === SIMON_SLOT;
  const adoptLookupMove: () => Late = () => async (call, proceed, jump) => {
    const value = await proceed();
    if (call.method === "compareAndSet" && call.key === LEGACY_LOOKUP) jump();
    return value;
  };
  const unansweredCommitThen = (landed: boolean, late: (call: StorageCall) => boolean): Late => {
    let commits = 0;
    return async (call, proceed, jump) => {
      if (isCommit(call) && ++commits === 1) {
        if (landed) await proceed();
        throw new Error("connection reset");
      }
      const value = await proceed();
      if (commits > 0 && late(call)) jump();
      return value;
    };
  };
  const issued = async () => {
    const base = memoryStorage();
    await new AccessTokenManager(base, { agents: ["simon"] }).rotate("simon");
    return base;
  };
  const revokeUnder = (expectation: boolean) => async (storage: KVStorage, base: KVStorage) =>
    new AccessTokenManager(storage, { agents: ["simon"] }).revoke(
      "simon",
      expectation ? { expect: await expectedRevision("simon", await base.get(SIMON_SLOT)) } : {},
    );
  const adoptLegacy = (storage: KVStorage) =>
    new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy");
  const lateSuccesses: Record<
    string,
    {
      message: string;
      base: () => Promise<KVStorage>;
      late: (base: KVStorage) => Late;
      start: (storage: KVStorage, base: KVStorage) => Promise<unknown>;
    }
  > = {
    "an adoption's lookup move": { message: ADOPT, base: legacyStorage, late: adoptLookupMove, start: adoptLegacy },
    "a retried adoption's lookup move": {
      message: ADOPT,
      base: async () => {
        const base = await legacyStorage();
        const { storage } = intercepted(base, async (call, proceed) => {
          if (call.method === "compareAndSet" && call.key === LEGACY_LOOKUP) throw new Error("connection reset");
          return proceed();
        });
        await expect(adoptLegacy(storage)).rejects.toMatchObject({ code: "outcome_unknown" });
        return base;
      },
      late: adoptLookupMove,
      start: adoptLegacy,
    },
    "an adoption that a concurrent adoption by the same agent committed first": {
      message: ADOPT,
      base: legacyStorage,
      late: (base) => {
        let raced = false;
        let lost = false;
        return async (call, proceed, jump) => {
          const value = await proceed();
          if (call.method === "set" && call.key.startsWith("access-token:v1:record:") && !raced) {
            raced = true;
            await adoptLegacy(base);
          }
          if (call.method === "compareAndSet" && call.key === LEGACY_SLOT) lost = value === false;
          if (lost && call.method === "get" && call.key === LEGACY_LOOKUP) jump();
          return value;
        };
      },
      start: adoptLegacy,
    },
    "a revocation of a slot that names no token": {
      message: REVOKE,
      base: async () => memoryStorage(),
      late: () => async (call, proceed, jump) => {
        const value = await proceed();
        if (call.method === "get" && call.key === SIMON_SLOT) jump();
        return value;
      },
      start: revokeUnder(false),
    },
    "an unconditional revocation's retried commit": {
      message: REVOKE,
      base: issued,
      late: () => unansweredCommitThen(false, isCommit),
      start: revokeUnder(false),
    },
    "an unconditional revocation's read-back of its landed commit": {
      message: REVOKE,
      base: issued,
      late: () => unansweredCommitThen(true, (call) => call.method === "get" && call.key === SIMON_SLOT),
      start: revokeUnder(false),
    },
    "a conditional revocation's retried commit": {
      message: REVOKE,
      base: issued,
      late: () => unansweredCommitThen(false, isCommit),
      start: revokeUnder(true),
    },
    "a conditional revocation's read-back of its landed commit": {
      message: REVOKE,
      base: issued,
      late: () => unansweredCommitThen(true, (call) => call.method === "get" && call.key === SIMON_SLOT),
      start: revokeUnder(true),
    },
  };

  it.each(Object.keys(lateSuccesses))("does not report %s acknowledged after the window closed", async (name) => {
    const operation = lateSuccesses[name]!;
    const base = await operation.base();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    let jumped = false;
    const late = operation.late(base);
    const { storage } = intercepted(base, (call, proceed) =>
      late(call, proceed, () => {
        if (jumped) return;
        jumped = true;
        vi.setSystemTime(Date.now() + 2_000);
      }),
    );
    await expect(operation.start(storage, base)).rejects.toMatchObject({
      code: "outcome_unknown",
      message: operation.message,
    });
    expect(jumped).toBe(true);
  });

  const loops: Record<
    string,
    {
      message: string;
      base: () => Promise<KVStorage>;
      drive: Drive;
      start: (storage: KVStorage, base: KVStorage) => Promise<unknown>;
      stall: [index: number, call: string];
    }
  > = {
    "reading back a rotation commit that landed unanswered": {
      message: "Rotation outcome unknown: no secret was returned, so rotate again for a replacement",
      base: async () => memoryStorage(),
      drive: (call, proceed) => (call.index === 4 ? proceed().then(reset) : proceed()),
      start: (storage) => new AccessTokenManager(storage, { agents: ["simon"] }).rotate("simon"),
      stall: [5, `get ${SIMON_SLOT}`],
    },
    "retrying an unanswered revocation without expect": {
      message: REVOKE,
      base: issued,
      drive: throwAt(1),
      start: revokeUnder(false),
      stall: [2, `get ${SIMON_SLOT}`],
    },
    "settling an unanswered revocation under expect": {
      message: REVOKE,
      base: issued,
      drive: throwAt(1),
      start: revokeUnder(true),
      stall: [2, `get ${SIMON_SLOT}`],
    },
    "moving an adoption's lookup": {
      message: ADOPT,
      base: legacyStorage,
      drive: (_call, proceed) => proceed(),
      start: adoptLegacy,
      stall: [8, `get ${LEGACY_LOOKUP}`],
    },
  };

  it.each(Object.keys(loops))(
    "ends %s when its window's timer fires, even after the clock steps back",
    async (name) => {
      const loop = loops[name]!;
      const [index, call] = loop.stall;
      const base = await loop.base();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const { calls, storage } = intercepted(base, (storageCall, proceed) => {
        if (storageCall.index !== index) return loop.drive(storageCall, proceed);
        vi.setSystemTime(Date.now() - 1_000);
        return never();
      });
      const outcome = track(loop.start(storage, base));
      await vi.waitFor(() => expect(calls).toHaveLength(index + 1), { interval: 0 });
      expect(calls[index]).toBe(call);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(outcome.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(outcome.settled).toBe(true), { interval: 0, timeout: 500 });
      expect(outcome).toMatchObject({ error: { code: "outcome_unknown", message: loop.message } });
      expect(calls).toHaveLength(index + 1);
    },
  );
});

describe("adoption claims and completion", () => {
  it("refuses every agent, the would-be claimant too, when the claim is unreadable", async () => {
    for (const claim of [
      "not json",
      JSON.stringify({ version: 2, agent: "legacy" }),
      JSON.stringify({ version: 1, agent: "Not An Agent" }),
      JSON.stringify({ version: 1 }),
    ]) {
      const storage = await legacyStorage();
      await storage.set(CLAIM, claim);
      const before = await snapshot(storage);
      const manager = new AccessTokenManager(storage, { agents: ["legacy"] });
      await expect(manager.adopt(fixture.unbound.accessToken.id, "legacy"), claim).rejects.toMatchObject({
        code: "not_adoptable",
        message: 'That access token was already adopted by "<unreadable claim>"',
      });
      expect(await snapshot(storage)).toEqual(before);
    }
  });

  it("reports outcome_unknown when a leaving caller's claim goes unacknowledged, and the claim that lands keeps the token for that agent", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    try {
      const base = await legacyStorage();
      const caller = new AbortController();
      let land!: () => void;
      const { calls, storage } = intercepted(base, ({ method, key }, proceed) => {
        if (method !== "compareAndSet" || key !== CLAIM) return proceed();
        caller.abort();
        return new Promise<void>((resolve) => {
          land = resolve;
        }).then(proceed);
      });
      const outcome = track(
        new AccessTokenManager(storage, { agents: ["legacy", "other"] }).adopt(
          fixture.unbound.accessToken.id,
          "legacy",
          {
            signal: caller.signal,
          },
        ),
      );
      await vi.waitFor(() => expect(calls.at(-1)).toBe(`compareAndSet ${CLAIM}`), { interval: 0 });
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(outcome.settled).toBe(true), { interval: 0, timeout: 500 });
      expect(outcome.error).toMatchObject({
        code: "outcome_unknown",
        message: "Adoption outcome unknown; run the same adoption again",
      });
      land();
      await vi.waitFor(async () => expect(await base.get(CLAIM)).not.toBeNull(), { interval: 0 });
      vi.useRealTimers();
      const manager = new AccessTokenManager(base, { agents: ["legacy", "other"] });
      await expect(manager.adopt(fixture.unbound.accessToken.id, "other")).rejects.toMatchObject({
        code: "not_adoptable",
      });
      await expect(manager.adopt(fixture.unbound.accessToken.id, "legacy")).resolves.toMatchObject({ state: "issued" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("completes both of two concurrent adoptions of one token by the same agent", async () => {
    const base = await legacyStorage();
    const storage = barrierStorage(base, LEGACY_SLOT, 2);
    const results = await Promise.allSettled(
      [0, 1].map(() =>
        new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy"),
      ),
    );
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const manager = new AccessTokenManager(base, { agents: ["legacy"] });
    expect(await admits(manager, fixture.unbound.token)).toBe(true);
    expect(await base.list("access-token:v1:record:")).toHaveLength(LEGACY_RECORD_KEYS.length + 1);
  });

  it.each([
    ["removed", null],
    ["moved to another record", JSON.stringify({ version: 1, id: fixture.bound.accessToken.id })],
  ])(
    "revokes the slot and refuses with a conflict when the legacy lookup is %s before the adoption completes",
    async (_case, lookup) => {
      const base = await legacyStorage();
      const { storage } = intercepted(base, async ({ method, key }, proceed) => {
        const value = await proceed();
        if (method === "compareAndSet" && key === LEGACY_SLOT) {
          if (lookup === null) await base.delete(LEGACY_LOOKUP);
          else await base.set(LEGACY_LOOKUP, lookup);
        }
        return value;
      });
      await expect(
        new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy"),
      ).rejects.toMatchObject({
        code: "conflict",
        message: "That access token was adopted by another agent; this agent's slot is revoked",
      });
      expect(JSON.parse((await base.get(LEGACY_SLOT))!)).toMatchObject({ state: "revoked" });
    },
  );

  it("refuses to adopt, or list as adoptable, a legacy token whose digest another agent's slot carries", async () => {
    const storage = await legacyStorage();
    const id = "11111111-1111-4111-8111-111111111111";
    const legacy = LEGACY_RECORD;
    await storage.set(
      `access-token:v1:record:${id}`,
      JSON.stringify({ ...legacy, id, name: "legacy", createdBy: "adoption", agent: "legacy" }),
    );
    await storage.set(
      LEGACY_SLOT,
      JSON.stringify({ version: 1, agent: "legacy", state: "issued", tokenId: id, issuedAt: legacy.createdAt }),
    );
    const manager = new AccessTokenManager(storage, { agents: ["legacy", "other"] });
    expect(await manager.unboundTokens()).toEqual([]);
    await expect(manager.adopt(legacy.id, "other")).rejects.toMatchObject({
      code: "not_adoptable",
      message: 'That access token is being adopted by "legacy"',
    });
    expect(await storage.get(CLAIM)).toBeNull();
  });

  it.each([
    ["removed", null],
    ["moved to another record", JSON.stringify({ version: 1, id: fixture.bound.accessToken.id })],
  ])("refuses to adopt, claiming nothing, a legacy token whose lookup was %s", async (_case, lookup) => {
    const storage = await legacyStorage();
    if (lookup === null) await storage.delete(LEGACY_LOOKUP);
    else await storage.set(LEGACY_LOOKUP, lookup);
    const before = await snapshot(storage);
    await expect(
      new AccessTokenManager(storage, { agents: ["legacy"] }).adopt(fixture.unbound.accessToken.id, "legacy"),
    ).rejects.toMatchObject({
      code: "not_adoptable",
      message: "That access token is already adopted or no longer authenticates",
    });
    expect(await snapshot(storage)).toEqual(before);
  });

  it("refuses to adopt a record an agent's rotation wrote", async () => {
    const storage = memoryStorage();
    const manager = new AccessTokenManager(storage, { agents: ["simon", "other"] });
    await manager.rotate("simon");
    await expect(manager.adopt(await issuedLegacyRecordId(storage, "simon"), "other")).rejects.toMatchObject({
      code: "not_adoptable",
      message: "That record belongs to an agent and cannot be adopted",
    });
  });

  it("lists as adoptable, oldest first and by id, name and creation time only, the unbound, unrevoked, unclaimed legacy records that still own their lookup", async () => {
    const storage = await legacyStorage();
    const legacy = LEGACY_RECORD;
    const extra = async (
      id: string,
      createdAt: string,
      digit: string,
      options: { lookup?: string; claim?: boolean; revokedAt?: string } = {},
    ) => {
      const tokenHash = digit.repeat(64);
      const revoked = options.revokedAt === undefined ? {} : { revokedAt: options.revokedAt, revokedBy: "operator" };
      await storage.set(
        `access-token:v1:record:${id}`,
        JSON.stringify({ ...legacy, id, name: `n-${digit}`, tokenHash, createdAt, ...revoked }),
      );
      await storage.set(
        `access-token:v1:lookup:${tokenHash}`,
        JSON.stringify({ version: 1, id: options.lookup ?? id }),
      );
      if (options.claim)
        await storage.set(`access-token:v1:adopted:${id}`, JSON.stringify({ version: 1, agent: "legacy" }));
    };
    await extra("00000000-0000-4000-8000-00000000000a", "2026-09-28T00:00:00.000Z", "a");
    await extra("ffffffff-0000-4000-8000-00000000000b", "2026-09-01T00:00:00.000Z", "b");
    await extra("00000000-0000-4000-8000-00000000000c", "2026-09-02T00:00:00.000Z", "c", {
      lookup: fixture.bound.accessToken.id,
    });
    await extra("00000000-0000-4000-8000-00000000000d", "2026-09-03T00:00:00.000Z", "d", { claim: true });
    await extra("00000000-0000-4000-8000-00000000000f", "2026-09-04T00:00:00.000Z", "f", {
      revokedAt: "2026-09-05T00:00:00.000Z",
    });
    await storage.set("access-token:v1:record:00000000-0000-4000-8000-00000000000e", "not json");
    const manager = new AccessTokenManager(storage, { agents: ["legacy", "simon"] });
    await manager.rotate("simon");
    await manager.rotate("simon");
    expect(await manager.unboundTokens()).toEqual([
      { id: "ffffffff-0000-4000-8000-00000000000b", name: "n-b", createdAt: "2026-09-01T00:00:00.000Z" },
      { id: legacy.id, name: legacy.name, createdAt: legacy.createdAt },
      { id: "00000000-0000-4000-8000-00000000000a", name: "n-a", createdAt: "2026-09-28T00:00:00.000Z" },
    ]);
    await expect(manager.adopt("00000000-0000-4000-8000-00000000000f", "legacy")).rejects.toMatchObject({
      code: "not_adoptable",
      message: "That access token is revoked",
    });
  });
});
