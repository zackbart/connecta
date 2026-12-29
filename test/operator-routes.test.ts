import { responseCacheKeys } from "../src/storage/keys.js";
import { ConnectorCallError } from "../src/errors.js";
import { bindCallback, oauthVault, connectRequest } from "./fixtures/oauth.js";
import { describe, expect, it, vi } from "vitest";
import { activityHistory } from "../src/activity.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import type { ToolCallActivityEvent } from "../src/activity.js";
import { memoryStorage } from "../src/storage/memory.js";
import { oauthGrantKeys, scopes } from "../src/storage/keys.js";
import type { Connector, InboundAuth, KVStorage } from "../src/types.js";
import { createTestConnecta } from "./helpers.js";
import { calcApi, fakeClerkAuth, readJsonRpc } from "./fixtures/http.js";
import { BASE, CLERK_OPTIONS, credentialRequest, makeCredentialConnecta } from "./fixtures/ui.js";

async function settle(turns = 50): Promise<void> {
  for (let turn = 0; turn < turns; turn++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("operator data routes", () => {
  it("stops reading a credential body once it is past the size limit", async () => {
    const { connecta } = makeCredentialConnecta();
    const chunk = new TextEncoder().encode("a".repeat(1_024));
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 5 * 1_024 * 1_024) {
          controller.close();
          return;
        }
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const response = await credentialRequest(connecta, "/ui/credentials/vaulted", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit);

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: "request body is too large",
    });
    expect(pulled).toBeLessThan(200 * 1_024);
  });

  it("a finished sign-in, a visit that finds it connected, a restart, a disconnect, and a saved or deleted credential each make the next search ask a skipped connector", async () => {
    const storage = memoryStorage();
    const started = { state: "auth_required" as "auth_required" | "ok" };
    const listings = { crm: 0, vaulted: 0 };
    const accepted = { crm: false, vaulted: false };
    const listTools = (id: "crm" | "vaulted") => async () => {
      listings[id]++;
      if (accepted[id]) return [{ name: "read", annotations: { readOnlyHint: true } }];
      await new Promise((resolve) => setTimeout(resolve, 260));
      throw new ConnectorCallError(id === "crm" ? "downstream_oauth_required" : "auth_required", "Sign in.");
    };
    const crm: Connector = {
      id: "crm",
      kind: "mcp",
      listTools: listTools("crm"),
      callTool: async () => null,
      startAuth: async () => ({ ...started, authorizationUrl: "https://auth.example/authorize?state=fresh" }),
      disconnectAuth: async () => {},
      verifyState: async () => true,
      finishAuth: async () => {
        accepted.crm = true;
      },
    };
    const vaulted: Connector = {
      id: "vaulted",
      kind: "api",
      credential: { label: "API token" },
      listTools: listTools("vaulted"),
      callTool: async () => null,
    };
    const connecta = createTestConnecta({
      connectors: [crm, vaulted],
      auth: fakeClerkAuth(CLERK_OPTIONS),
      vault: oauthVault(storage),
      storage,
      publicUrl: BASE,
      logger: "silent",
    });
    const refused = async () => {
      const response = await credentialRequest(connecta, "/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "search_tools", arguments: { query: "read" } },
        }),
      });
      const { result } = (await readJsonRpc(response)) as { result: { content: { text: string }[] } };
      const page = JSON.parse(result.content[0]!.text) as { catalogErrors?: { connector: string; message: string }[] };
      return (page.catalogErrors ?? []).map(({ connector, message }) => [connector, message.includes("was skipped")]);
    };
    try {
      expect(await refused()).toEqual([
        ["crm", false],
        ["vaulted", false],
      ]);
      expect(await refused()).toEqual([
        ["crm", true],
        ["vaulted", true],
      ]);
      expect(listings).toEqual({ crm: 1, vaulted: 1 });

      await bindCallback(connecta, "crm", "consented");
      const callback = await credentialRequest(connecta, "/oauth/callback/crm?code=granted&state=consented");
      expect(callback.status).toBe(200);
      expect(await refused()).toEqual([["vaulted", true]]);
      expect(listings).toEqual({ crm: 2, vaulted: 1 });

      const saved = await credentialRequest(connecta, "/ui/credentials/vaulted", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "still-wrong" }),
      });
      expect(saved.status).toBeLessThan(300);
      expect(await refused()).toEqual([["vaulted", false]]);
      expect(await refused()).toEqual([["vaulted", true]]);
      expect(listings.vaulted).toBe(2);

      const deleted = await credentialRequest(connecta, "/ui/credentials/vaulted", { method: "DELETE" });
      expect(deleted.status).toBeLessThan(300);
      expect(await refused()).toEqual([["vaulted", false]]);
      expect(listings.vaulted).toBe(3);

      accepted.vaulted = true;
      await credentialRequest(connecta, "/ui/credentials/vaulted", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "right" }),
      });
      accepted.crm = false;
      const disconnect = () => credentialRequest(connecta, "/ui/oauth/crm", { method: "DELETE" });
      const visit = (mode: string) => connectRequest(connecta, `/ui/oauth/crm?mode=${mode}`, { method: "POST" });
      await visit("restart");
      expect(await refused()).toEqual([["crm", false]]);
      expect(await refused()).toEqual([["crm", true]]);
      for (const change of [
        disconnect,
        () => visit("restart"),
        async () => {
          started.state = "ok";
          return visit("continue");
        },
      ]) {
        expect((await change()).status).toBeLessThan(400);
        expect(await refused()).toEqual([["crm", false]]);
        expect(await refused()).toEqual([["crm", true]]);
      }
    } finally {
      await connecta.close();
    }
  }, 60_000);

  describe("POST /ui/oauth/<id> start modes", () => {
    function oauthConnecta(status: Awaited<ReturnType<NonNullable<Connector["startAuth"]>>>) {
      const starts: Array<{ force?: boolean } | undefined> = [];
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
        async startAuth(_ctx, opts) {
          starts.push(opts);
          return status;
        },
        async finishAuth() {},
        async verifyState() {
          return true;
        },
      };
      const storage = memoryStorage();
      const connecta = createTestConnecta({
        connectors: [connector],
        auth: fakeClerkAuth(CLERK_OPTIONS),
        vault: oauthVault(storage),
        storage,
        publicUrl: BASE,
      });
      return { connecta, storage, starts };
    }
    const fresh = {
      state: "auth_required" as const,
      authorizationUrl: "https://auth.example/authorize?state=fresh",
    };

    it("maps mode=restart to a forced start and mode=continue to an unforced one", async () => {
      const { connecta, starts } = oauthConnecta(fresh);

      for (const mode of ["restart", "continue"]) {
        const response = await connectRequest(connecta, `/ui/oauth/oauth?mode=${mode}`, { method: "POST" });
        expect(response.status).toBe(302);
      }

      expect(starts).toEqual([{ force: true }, { force: false }]);
    });

    it("keeps the catalog when a continued start finds the connection healthy", async () => {
      const { connecta, storage } = oauthConnecta({ state: "ok" });
      await storage.set(responseCacheKeys.generation("oauth"), "still valid catalog");

      const continued = await connectRequest(connecta, "/ui/oauth/oauth?mode=continue", { method: "POST" });
      expect(continued.status).toBe(200);
      expect(await continued.text()).toContain("already connected");
      expect(await storage.get(responseCacheKeys.generation("oauth"))).toBe("still valid catalog");

      const restarted = await connectRequest(connecta, "/ui/oauth/oauth?mode=restart", { method: "POST" });
      expect(restarted.status).toBe(200);
      expect(await storage.get(responseCacheKeys.generation("oauth"))).not.toBe("still valid catalog");
    });

    it("INV-4: refuses to start a connector that cannot verify its callback state, and still disconnects it", async () => {
      const starts: unknown[] = [];
      const disconnects: string[] = [];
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
          disconnects.push("oauth");
        },
        async startAuth() {
          starts.push(true);
          return fresh;
        },
        async finishAuth() {},
      };
      const storage = memoryStorage();
      const connecta = createTestConnecta({
        connectors: [connector],
        auth: fakeClerkAuth(CLERK_OPTIONS),
        vault: oauthVault(storage),
        storage,
        publicUrl: BASE,
      });
      const started = await connectRequest(connecta, "/ui/oauth/oauth?mode=restart", { method: "POST" });
      expect(started.status).toBe(404);
      await expect(started.json()).resolves.toEqual({ error: "unknown OAuth connector" });
      expect(starts).toEqual([]);
      expect((await credentialRequest(connecta, "/ui/oauth/oauth", { method: "DELETE" })).status).toBe(204);
      expect(disconnects).toEqual(["oauth"]);
    });

    it("refuses an unknown or repeated mode before starting anything", async () => {
      const { connecta, starts } = oauthConnecta(fresh);

      for (const query of ["?mode=resume", "?mode=", "?mode=continue&mode=restart"]) {
        const response = await connectRequest(connecta, `/ui/oauth/oauth${query}`, { method: "POST" });
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({
          error: 'mode must be "continue" or "restart"',
        });
      }
      expect(starts).toEqual([]);
    });
  });

  it("drains an uncancellable grant write before returning a timeout", async () => {
    vi.useFakeTimers();
    const inner = memoryStorage();
    let entered!: () => void;
    const reachedWrite = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let stall = true;
    const grantKey = `${scopes.connector("oauth")}${oauthGrantKeys.grant}`;
    const storage: KVStorage = {
      capabilities: inner.capabilities,
      list: (prefix) => inner.list(prefix),
      get: (key) => inner.get(key),
      delete: (key) => inner.delete(key),
      set: (key, value, options) => inner.set(key, value, options),
      async compareAndSet(key, expected, next, options) {
        if (key === grantKey && stall) {
          stall = false;
          entered();
          await blocked;
        }
        return inner.compareAndSet(key, expected, next, options);
      },
    };
    let networkStarts = 0;
    try {
      const connecta = createTestConnecta({
        connectors: [
          remoteMcp("oauth", {
            url: "https://downstream.example/mcp",
            auth: { type: "oauth" },
            _transportFactory: () => {
              networkStarts++;
              throw new Error("network began after cancellation");
            },
          }),
        ],
        auth: fakeClerkAuth(CLERK_OPTIONS),
        vault: oauthVault(storage),
        storage,
        publicUrl: BASE,
      });
      await storage.set(responseCacheKeys.generation("oauth"), "stale");
      const started = connectRequest(connecta, "/ui/oauth/oauth", { method: "POST" });
      let answered = false;
      void started.then(
        () => {
          answered = true;
        },
        () => {
          answered = true;
        },
      );
      await reachedWrite;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(answered).toBe(false);
      release();
      const response = await started;
      expect(response.status).toBe(504);
      expect(networkStarts).toBe(0);
      expect(await storage.get(responseCacheKeys.generation("oauth"))).not.toBe("stale");
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it("cancels a browser-abandoned start but lets disconnect finish", async () => {
    let reachedStart!: () => void;
    const startedHook = new Promise<void>((resolve) => {
      reachedStart = resolve;
    });
    let startAborted = false;
    let finishDisconnect!: () => void;
    const disconnectGate = new Promise<void>((resolve) => {
      finishDisconnect = resolve;
    });
    let reachedDisconnect!: () => void;
    const disconnectStarted = new Promise<void>((resolve) => {
      reachedDisconnect = resolve;
    });
    const connector: Connector = {
      id: "oauth",
      kind: "mcp",
      listTools: async () => [],
      callTool: async () => null,
      finishAuth: async () => {},
      verifyState: async () => true,
      startAuth: (ctx) =>
        new Promise((_, reject) => {
          reachedStart();
          ctx.signal?.addEventListener(
            "abort",
            () => {
              startAborted = true;
              reject(ctx.signal?.reason);
            },
            { once: true },
          );
        }),
      disconnectAuth: () => {
        reachedDisconnect();
        return disconnectGate;
      },
    };
    const storage = memoryStorage();
    await storage.set(responseCacheKeys.generation("oauth"), "stale");
    const connecta = createTestConnecta({
      connectors: [connector],
      auth: fakeClerkAuth(CLERK_OPTIONS),
      vault: oauthVault(storage),
      storage,
      publicUrl: BASE,
    });
    const browser = new AbortController();
    const starting = connectRequest(connecta, "/ui/oauth/oauth", {
      method: "POST",
      signal: browser.signal,
    });
    await startedHook;
    browser.abort();
    await expect(starting).rejects.toMatchObject({ name: "AbortError" });
    expect(startAborted).toBe(true);
    expect(await storage.get(responseCacheKeys.generation("oauth"))).not.toBe("stale");

    await storage.set(responseCacheKeys.generation("oauth"), "stale again");
    const abandonedDisconnect = new AbortController();
    const disconnecting = credentialRequest(connecta, "/ui/oauth/oauth", {
      method: "DELETE",
      signal: abandonedDisconnect.signal,
    });
    await disconnectStarted;
    abandonedDisconnect.abort();
    finishDisconnect();
    await expect(disconnecting).rejects.toMatchObject({ name: "AbortError" });
    await settle(2);
    expect(await storage.get(responseCacheKeys.generation("oauth"))).not.toBe("stale again");
  });

  it("INV-7: aborts activity label lookups once the reader has gone", async () => {
    const pending: Array<() => void> = [];
    const signals: AbortSignal[] = [];
    const activityActorLabel = vi.fn(
      (_id: string, signal?: AbortSignal) =>
        new Promise<string>((_resolve, reject) => {
          signals.push(signal!);
          pending.push(() => reject(new Error("late lookup failure")));
        }),
    );
    const auth: InboundAuth = {
      interactiveOperator: true,
      kind: "oidc",
      activityActorNamespace: "https://identity.example",
      activityActorLabel,
      authorize: () => ({ ok: true, userId: "operator" }),
    };
    const events: ToolCallActivityEvent[] = Array.from({ length: 12 }, (_, i) => ({
      schemaVersion: 1,
      id: `event-${i}`,
      occurredAt: "2026-07-23T12:00:00.000Z",
      requestId: `request-${i}`,
      actor: { kind: "oidc", id: `user-${i}`, namespace: "https://identity.example" },
      connectorId: "calc",
      toolName: "add",
      address: "calc.add",
      source: "call_tool",
      outcome: "success",
      durationMs: 1,
      attempts: 1,
      serverName: "connecta",
      serverVersion: "0.1.0",
    }));
    const connecta = createTestConnecta({
      connectors: [calcApi({ title: "Calculator", inputSchema: "object" })],
      auth,
      maintainers: ["operator"],
      activity: activityHistory({
        store: {
          record() {},
          async list() {
            return { events };
          },
        },
      }),
      publicUrl: BASE,
    });

    const controller = new AbortController();
    const reading = connecta.fetch(
      new Request(`${BASE}/ui/activity`, {
        headers: { Authorization: "Bearer operator" },
        signal: controller.signal,
      }),
    );
    reading.catch(() => {});
    for (let turn = 0; turn < 200 && activityActorLabel.mock.calls.length < 8; turn++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(activityActorLabel).toHaveBeenCalledTimes(8);

    controller.abort();
    await expect(reading).rejects.toBeDefined();
    expect(signals).toHaveLength(8);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    for (const release of pending.splice(0)) release();
    await settle();

    expect(activityActorLabel).toHaveBeenCalledTimes(8);
  });
});
