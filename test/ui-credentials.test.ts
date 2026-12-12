import { describe, expect, it, vi } from "vitest";
import { api } from "../src/connectors/api.js";
import { STORED_CREDENTIAL_SHAPE_MISMATCH_ERROR } from "../src/credential-rules.js";
import { readVerification } from "../src/credential-verification.js";
import { CredentialVault, encryptedCredentialVault } from "../src/credentials.js";
import { ConnectorCallError, unavailableCallError } from "../src/errors.js";
import { responseCacheKeys } from "../src/storage/keys.js";
import { memoryStorage } from "../src/storage/memory.js";
import { buildUiData } from "../src/ui.js";
import { openRequest } from "../src/runtime/call.js";
import type { ConnectorContext } from "../src/types.js";
import { fakeClerkAuth } from "./fixtures/http.js";
import {
  BASE,
  CLERK_OPTIONS,
  credentialConnector,
  credentialRequest,
  makeCredentialConnecta,
  makeMultiCredentialConnecta,
  makeShapeDriftConnecta,
  TOKEN,
} from "./fixtures/ui.js";
import { createTestConnecta, fetchTestUiDetails, TEST_VAULT_KEY } from "./helpers.js";
import { machineAuth } from "./helpers/machine-auth.js";
import { carries, recordingLogger, refusingStorage } from "./helpers/refusing-storage.js";
import { fakeSecretSource } from "./helpers/secret-source.js";

describe("status UI credential management", () => {
  it("keeps a stored superset usable, testable, and flagged as leftover", async () => {
    const storage = memoryStorage();
    await new CredentialVault(storage, TEST_VAULT_KEY).setAll(
      "superset",
      { email: "operator@example.com", apiKey: "live-key-secret" },
      "user_123",
    );
    const testCredentials = vi.fn(async () => ({ ok: true }));
    const connecta = createTestConnecta({
      connectors: [
        api("superset", {
          description: "Dropped a field",
          credential: {
            label: "Service credentials",
            fields: [{ name: "apiKey", label: "API key" }],
          },
          testCredentials,
          tools: [],
        }),
      ],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage,
      publicUrl: BASE,
      vault: encryptedCredentialVault(storage, TEST_VAULT_KEY),
    });

    const data = await fetchTestUiDetails(
      connecta,
      new Request(`${BASE}/ui/data`, {
        headers: { Authorization: "Bearer clerk-token" },
      }),
    );
    const credential = ((await data.json()) as any).connectors[0].credential;
    expect(credential).toMatchObject({
      configured: true,
      removable: true,
      testable: true,
      fields: [{ name: "apiKey", configured: true }],
    });
    expect(credential).not.toHaveProperty("error");
    expect(credential.notice).toContain("email");
    expect(credential.notice).toContain("keeps working");

    const html = await (
      await connecta.fetch(
        new Request(`${BASE}/`, {
          headers: { Authorization: "Bearer clerk-token" },
        }),
      )
    ).text();
    expect(html).not.toContain("live-key-secret");
    expect(html).toMatch(/src="\/ui\/assets\/[^" ]+\.js"/);

    const test = await credentialRequest(connecta, "/ui/credentials/superset/test", { method: "POST" });
    expect(test.status).toBe(200);
    await expect(test.json()).resolves.toEqual({ ok: true });
    expect(testCredentials).toHaveBeenCalledWith(
      { email: "operator@example.com", apiKey: "live-key-secret" },
      expect.anything(),
    );
  });

  it("names at most five leftover fields, sorted, and counts the rest", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    const leftovers = ["gamma", "zeta", "alpha", "eta", "epsilon", "delta", "beta"];
    const stores = { one: 1, five: 5, six: 6, seven: 7 };
    for (const [id, count] of Object.entries(stores)) {
      await vault.setAll(
        id,
        {
          apiKey: `${id}-key-secret`,
          ...Object.fromEntries(leftovers.slice(0, count).map((name) => [name, `${id}-${name}-secret`])),
        },
        "user_123",
      );
    }
    const connecta = createTestConnecta({
      connectors: Object.keys(stores).map((id) =>
        api(id, {
          description: "Dropped fields",
          credential: { label: "Service credentials", fields: [{ name: "apiKey", label: "API key" }] },
          tools: [],
        }),
      ),
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage,
      publicUrl: BASE,
      vault: encryptedCredentialVault(storage, TEST_VAULT_KEY),
    });

    const data = await fetchTestUiDetails(
      connecta,
      new Request(`${BASE}/ui/data`, { headers: { Authorization: "Bearer clerk-token" } }),
    );
    const notices = Object.fromEntries(
      ((await data.json()) as any).connectors.map((connector: any) => [connector.id, connector.credential.notice]),
    );
    const plural = (named: string) =>
      `Stored credential also holds fields this connector no longer declares (${named}). It keeps working; replace the credential to drop them.`;
    expect(notices).toEqual({
      one: "Stored credential also holds a field this connector no longer declares (gamma). It keeps working; replace the credential to drop it.",
      five: plural("alpha, epsilon, eta, gamma, zeta"),
      six: plural("alpha, delta, epsilon, eta, gamma, and 1 more"),
      seven: plural("alpha, beta, delta, epsilon, eta, and 2 more"),
    });
    expect(JSON.stringify(notices)).not.toContain("secret");
  });

  it("detects named-to-single storage drift and recovers after replacement", async () => {
    const storage = memoryStorage();
    await new CredentialVault(storage, TEST_VAULT_KEY).setAll(
      "drift",
      { email: "operator@example.com", apiKey: "old-key-secret" },
      "user_123",
    );
    const { connecta, testCredential } = makeShapeDriftConnecta(storage, "single");

    const data = await fetchTestUiDetails(
      connecta,
      new Request(`${BASE}/ui/data`, {
        headers: { Authorization: "Bearer clerk-token" },
      }),
    );
    const payload = (await data.json()) as any;
    expect(payload.connectors[0].credential).toMatchObject({
      configured: false,
      removable: true,
      testable: false,
      error: STORED_CREDENTIAL_SHAPE_MISMATCH_ERROR,
    });
    expect(payload.connectors[0]).toMatchObject({
      status: "auth_required",
      problem: "credential_mismatch",
    });
    expect(payload.connectors[0]).not.toHaveProperty("message");

    const driftedTest = await credentialRequest(connecta, "/ui/credentials/drift/test", { method: "POST" });
    expect(driftedTest.status).toBe(409);
    await expect(driftedTest.json()).resolves.toEqual({
      error: STORED_CREDENTIAL_SHAPE_MISMATCH_ERROR,
      problem: "credential_mismatch",
    });
    expect(testCredential).not.toHaveBeenCalled();

    const replacement = await credentialRequest(connecta, "/ui/credentials/drift", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: "replacement-secret" }),
    });
    expect(replacement.status).toBe(200);
    const recoveredData = await fetchTestUiDetails(
      connecta,
      new Request(`${BASE}/ui/data`, {
        headers: { Authorization: "Bearer clerk-token" },
      }),
    );
    const recoveredPayload = (await recoveredData.json()) as any;
    expect(recoveredPayload.connectors[0].credential).toMatchObject({
      configured: true,
      removable: true,
      testable: true,
    });
    expect(recoveredPayload.connectors[0].credential).not.toHaveProperty("error");
    expect(recoveredPayload.connectors[0].status).not.toBe("auth_required");
    const recoveredTest = await credentialRequest(connecta, "/ui/credentials/drift/test", { method: "POST" });
    expect(recoveredTest.status).toBe(200);
    expect(testCredential).toHaveBeenCalledWith("replacement-secret", expect.anything());
  });

  it("stores, renders, tests, and exposes named credential fields", async () => {
    const { connecta, storage } = makeMultiCredentialConnecta();
    const values = {
      email: "operator@example.com",
      apiKey: "api-key-secret-1234",
    };

    const save = await credentialRequest(connecta, "/ui/credentials/multi", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ values }),
    });
    expect(save.status).toBe(200);
    expect(await save.json()).toMatchObject({
      credential: {
        configured: true,
        fields: {
          email: { lastFour: ".com" },
          apiKey: { lastFour: "1234" },
        },
      },
    });
    expect(await storage.get("conn:multi:credential:v1")).not.toContain("operator@example.com");

    const data = await fetchTestUiDetails(
      connecta,
      new Request(`${BASE}/ui/data`, {
        headers: { Authorization: "Bearer clerk-token" },
      }),
    );
    const payload = (await data.json()) as any;
    expect(payload.connectors[0].credential.fields).toMatchObject([
      { name: "email", inputType: "email", configured: true },
      { name: "apiKey", inputType: "password", configured: true },
    ]);
    expect(JSON.stringify(payload)).not.toContain("operator@example.com");

    const configured = connecta.registry.getConnector("multi")!;
    await expect(configured.callTool("credentials", {}, connecta.registry.contextFor("multi", BASE))).resolves.toEqual({
      email: "[redacted]",
      apiKey: "[redacted]",
    });

    const test = await credentialRequest(connecta, "/ui/credentials/multi/test", { method: "POST" });
    await expect(test.json()).resolves.toEqual({ ok: true });
  });

  it("requires the Clerk provider, its user identity, and the same origin", async () => {
    const { connecta } = makeCredentialConnecta();
    const body = JSON.stringify({ value: "secret" });

    const bearerOnly = await connecta.fetch(
      new Request(`${BASE}/ui/credentials/vaulted`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          Origin: BASE,
          "Content-Type": "application/json",
        },
        body,
      }),
    );
    expect(bearerOnly.status).toBe(403);

    const crossOrigin = await connecta.fetch(
      new Request(`${BASE}/ui/credentials/vaulted`, {
        method: "PUT",
        headers: {
          Authorization: "Bearer clerk-token",
          Origin: "https://evil.example",
          "Content-Type": "application/json",
        },
        body,
      }),
    );
    expect(crossOrigin.status).toBe(403);

    const noOrigin = await connecta.fetch(
      new Request(`${BASE}/ui/credentials/vaulted`, {
        method: "PUT",
        headers: {
          Authorization: "Bearer clerk-token",
          "Content-Type": "application/json",
        },
        body,
      }),
    );
    expect(noOrigin.status).toBe(403);

    const bearerData = await fetchTestUiDetails(
      connecta,
      new Request(`${BASE}/ui/data`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      }),
    );
    const bearerPayload = (await bearerData.json()) as any;
    expect(bearerPayload.connectors[0].credential).toBeUndefined();
  });
});

it.each(["resolves", "throws", "never settles"] as const)(
  "INV-7: closes the credential test scope once when the hook %s",
  async (hook) => {
    const storage = memoryStorage();
    await new CredentialVault(storage, TEST_VAULT_KEY).set("key", "test-secret", "operator");
    let active = 0;
    const testCredential = vi.fn(async (_value: string, _ctx: ConnectorContext) => {
      active++;
      if (hook === "throws") throw new Error("test failed");
      if (hook === "never settles") return new Promise<never>(() => {});
      return { ok: true };
    });
    const closeScope = vi.fn(async () => {
      active--;
      throw new Error("cleanup failed");
    });
    const connector = { ...credentialConnector(), id: "key", testCredential, closeScope };
    const connecta = createTestConnecta({
      connectors: [connector],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage,
      publicUrl: BASE,
      discovery: { probeTimeoutMs: 100 },
      vault: encryptedCredentialVault(storage, TEST_VAULT_KEY),
    });
    const expected: { ok: boolean; failure?: string } = {
      resolves: { ok: true },
      throws: { ok: false, failure: "failed" },
      "never settles": { ok: false, failure: "timeout" },
    }[hook];
    const response = await credentialRequest(connecta, "/ui/credentials/key/test", { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expected);
    const saved = await credentialRequest(connecta, "/ui/credentials/key", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: "candidate-secret", verify: "test" }),
    });
    expect(await saved.json()).toMatchObject(
      hook === "resolves" ? { saved: true } : { saved: false, failure: expected.failure },
    );
    expect(closeScope).toHaveBeenCalledTimes(2);
    for (const [index, [, ctx]] of testCredential.mock.calls.entries()) {
      expect(closeScope.mock.calls[index]).toEqual([ctx]);
      expect(openRequest(ctx.requestScope!).signal.aborted).toBe(true);
    }
    expect(active).toBe(0);
  },
);

async function detailRow(registry: Parameters<typeof buildUiData>[0], id: string, vault?: CredentialVault) {
  const data = await buildUiData(registry, BASE, { name: "test", version: "0" }, vault);
  return data.connectors.find((connector) => connector.id === id)!;
}

describe("credential writes", () => {
  it("INV-7: a save or clear whose caller leaves mid-write still finishes and invalidates the connector's cache", async () => {
    const storage = memoryStorage();
    const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
    let entered!: () => void;
    let release!: () => void;
    const gate = () => {
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { reached, released };
    };
    let pending: ReturnType<typeof gate> | undefined;
    const held =
      <T>(write: () => Promise<T>) =>
      async () => {
        const current = pending;
        if (!current) return write();
        entered();
        await current.released;
        return write();
      };
    const slow = new Proxy(vault, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as unknown;
        if (typeof value !== "function") return value;
        if (key === "set" || key === "delete")
          return (...args: unknown[]) =>
            held(() => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args))();
        return value.bind(target);
      },
    });
    const connecta = createTestConnecta({
      connectors: [credentialConnector()],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage,
      publicUrl: BASE,
      vault: slow,
    });
    const generation = responseCacheKeys.generation("vaulted");
    const abandoned = async (init: RequestInit) => {
      await storage.set(generation, "stale");
      pending = gate();
      const browser = new AbortController();
      const writing = credentialRequest(connecta, "/ui/credentials/vaulted", { ...init, signal: browser.signal });
      writing.catch(() => {});
      await pending.reached;
      browser.abort();
      release();
      pending = undefined;
      await vi.waitFor(async () => expect(await storage.get(generation)).not.toBe("stale"));
    };
    try {
      await abandoned({
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "valid-secret-9876" }),
      });
      expect(await vault.metadata("vaulted")).not.toBeNull();
      await abandoned({ method: "DELETE" });
      expect(await vault.metadata("vaulted")).toBeNull();
    } finally {
      await connecta.close();
    }
  });

  it("records no verification for a vault that keeps no save revision, so a record can never vouch for another save", async () => {
    const storage = memoryStorage();
    const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
    const unrevised = new Proxy(vault, {
      get(target, key) {
        if (key === "snapshot") return undefined;
        const value = Reflect.get(target, key, target) as unknown;
        if (key === "set")
          return async (...args: Parameters<typeof vault.set>) => {
            const { revision: _revision, ...metadata } = await vault.set(...args);
            return metadata;
          };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const connecta = createTestConnecta({
      connectors: [credentialConnector()],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage,
      publicUrl: BASE,
      vault: unrevised,
    });
    try {
      const saved = await credentialRequest(connecta, "/ui/credentials/vaulted", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "valid-secret-9876" }),
      });
      const body = (await saved.json()) as Record<string, unknown>;
      expect(body.saved).toBe(true);
      expect(body).not.toHaveProperty("verification");
      const tested = await credentialRequest(connecta, "/ui/credentials/vaulted/test", { method: "POST" });
      expect(await tested.json()).toEqual({ ok: true });
      expect((await storage.list("")).filter((key) => key.includes("verification:v1"))).toEqual([]);
    } finally {
      await connecta.close();
    }
  });

  it("INV-10: a stored detail still reads the credential's verification fresh, beside the observation it answers from", async () => {
    const storage = memoryStorage();
    const connecta = createTestConnecta({
      connectors: [credentialConnector()],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage,
      publicUrl: BASE,
      vault: encryptedCredentialVault(storage, TEST_VAULT_KEY),
    });
    try {
      const saved = await credentialRequest(connecta, "/ui/credentials/vaulted", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "valid-secret-9876", verify: "test" }),
      });
      expect(await saved.json()).toMatchObject({ saved: true, verification: { outcome: "ok" } });
      const read = async () =>
        (await (await credentialRequest(connecta, "/ui/connectors/vaulted?observation=stored")).json()) as {
          observedAgeMs?: number;
          verification?: { outcome: string };
        };
      const live = await read();
      expect(live.observedAgeMs).toBeUndefined();
      expect(live.verification).toMatchObject({ outcome: "ok" });
      const stored = await read();
      expect(stored.observedAgeMs).toBeGreaterThanOrEqual(0);
      expect(stored.verification).toMatchObject({ outcome: "ok" });
    } finally {
      await connecta.close();
    }
  });

  it("clears a stored credential that cannot be read, since removing it is how one recovers", async () => {
    const storage = memoryStorage();
    const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
    await vault.set("vaulted", "valid-secret-9876", "alice");
    const unreadable = new Proxy(vault, {
      get(target, key) {
        if (key === "metadata") return async () => Promise.reject(new Error("undecryptable record"));
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const connecta = createTestConnecta({
      connectors: [credentialConnector()],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage,
      publicUrl: BASE,
      vault: unreadable,
    });
    try {
      const cleared = await credentialRequest(connecta, "/ui/credentials/vaulted", { method: "DELETE" });
      expect(cleared.status).toBe(204);
      expect(await vault.metadata("vaulted")).toBeNull();
    } finally {
      await connecta.close();
    }
  });

  it("answers a save or clear the vault cannot complete with fixed text and 500, and its own input refusals with 400", async () => {
    const marker = "backend-detail-6d1f";
    const value = "valid-secret-9876";
    const reference = "fake://team/crm/api-key";
    const base = memoryStorage();
    const { storage, refuse } = refusingStorage(base, marker);
    const { logger, lines } = recordingLogger();
    const connecta = createTestConnecta({
      connectors: [
        credentialConnector(),
        api("multi", {
          credential: {
            label: "Service credentials",
            fields: [
              { name: "email", label: "Account email" },
              { name: "apiKey", label: "API key" },
            ],
          },
          tools: [],
        }),
      ],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage,
      publicUrl: BASE,
      logger,
      vault: encryptedCredentialVault(storage, TEST_VAULT_KEY),
      secretSources: [fakeSecretSource({ entries: { [reference]: "resolved-secret-5521" } })],
    });
    const put = (path: string, body: unknown) =>
      credentialRequest(connecta, path, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const answer = async (response: Response) => ({
      status: response.status,
      body: await response.text(),
      headers: response.headers,
    });
    try {
      expect((await put("/ui/credentials/vaulted", { value: "stored-before-7310" })).status).toBe(200);
      refuse(true);
      const saveRefused = { status: 500, body: '{"error":"credential could not be saved"}' };
      const attempts: Array<[() => Promise<Response>, { status: number; body: string }]> = [
        [() => put("/ui/credentials/vaulted", { value }), saveRefused],
        [() => put("/ui/credentials/vaulted", { value, verify: "test" }), saveRefused],
        [() => put("/ui/credentials/multi", { values: { email: "alice@example.com", apiKey: value } }), saveRefused],
        [() => put("/ui/credentials/vaulted", { binding: { source: "fake", reference } }), saveRefused],
        [
          () => credentialRequest(connecta, "/ui/credentials/vaulted", { method: "DELETE" }),
          { status: 500, body: '{"error":"credential could not be cleared"}' },
        ],
        [
          () => credentialRequest(connecta, "/ui/credentials/vaulted/test", { method: "POST" }),
          { status: 200, body: '{"ok":false,"failure":"failed"}' },
        ],
      ];
      for (const [send, expected] of attempts) {
        const response = await send().then(answer, () => ({ status: 0, body: "unanswered", headers: new Headers() }));
        expect({ status: response.status, body: response.body }).toEqual(expected);
        expect(carries(response.headers, marker)).toBe(false);
      }
      expect(lines.filter(([event]) => event === "[connecta] credential save failed")).toEqual(
        ["vaulted", "vaulted", "multi", "vaulted"].map((connector) => [
          "[connecta] credential save failed",
          expect.objectContaining({ connector }),
        ]),
      );
      expect(lines.filter(([event]) => event === "[connecta] credential clear failed")).toEqual([
        ["[connecta] credential clear failed", expect.objectContaining({ connector: "vaulted" })],
      ]);
      expect(carries(lines, marker)).toBe(false);
      expect(carries(lines, value)).toBe(false);
      expect(carries(lines, "alice@example.com")).toBe(false);

      refuse(false);
      expect(await new CredentialVault(base, TEST_VAULT_KEY).getAll("vaulted")).toEqual({
        value: "stored-before-7310",
      });
      const oversized = `sk_oversize_${"z".repeat(16_400)}`;
      const tooLarge = await answer(await put("/ui/credentials/vaulted", { value: oversized }));
      expect({ status: tooLarge.status, body: tooLarge.body }).toEqual({
        status: 400,
        body: '{"error":"Credential cannot exceed 16384 bytes"}',
      });
      const tooLargeFields = await answer(
        await put("/ui/credentials/multi", { values: { email: "alice@example.com", apiKey: oversized } }),
      );
      expect({ status: tooLargeFields.status, body: tooLargeFields.body }).toEqual({
        status: 400,
        body: '{"error":"Credential cannot exceed 16384 bytes"}',
      });
      expect(carries(lines, "sk_oversize_")).toBe(false);
      expect(await new CredentialVault(base, TEST_VAULT_KEY).getAll("vaulted")).toEqual({
        value: "stored-before-7310",
      });
    } finally {
      await connecta.close();
    }
  });

  it("refuses a body of JSON null as invalid JSON", async () => {
    const { connecta } = makeCredentialConnecta();
    try {
      const response = await credentialRequest(connecta, "/ui/credentials/vaulted", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: "null",
      });
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 400,
        body: { error: "invalid JSON body" },
      });
    } finally {
      await connecta.close();
    }
  });

  it("INV-7: a test hook that turns its deadline's abort into a pass still reports a timeout", async () => {
    const storage = memoryStorage();
    const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
    const connecta = createTestConnecta({
      connectors: [
        api("late", {
          credential: { label: "Token" },
          testCredential: (_value, ctx) =>
            new Promise((resolve) =>
              ctx.signal?.addEventListener("abort", () => resolve({ ok: true }), { once: true }),
            ),
          tools: [],
        }),
      ],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage,
      publicUrl: BASE,
      vault,
      discovery: { probeTimeoutMs: 50 },
    });
    try {
      await vault.set("late", "stored-secret-1234", "alice");
      const tested = await credentialRequest(connecta, "/ui/credentials/late/test", { method: "POST" });
      expect(await tested.json()).toEqual({ ok: false, failure: "timeout" });
    } finally {
      await connecta.close();
    }
  });
});

describe("test then save", () => {
  const STORED = "stored-secret-value-1234";
  const CANDIDATE = "candidate-secret-value-5678";

  async function bearer(
    outcome: (value: string, ctx: ConnectorContext) => Promise<{ ok: boolean; message?: string; failure?: any }>,
  ) {
    const storage = memoryStorage();
    await new CredentialVault(storage, TEST_VAULT_KEY).set("key", STORED, "operator");
    const logged: unknown[] = [];
    const logger = {
      debug: (...args: unknown[]) => logged.push(args),
      info: (...args: unknown[]) => logged.push(args),
      warn: (...args: unknown[]) => logged.push(args),
      error: (...args: unknown[]) => logged.push(args),
    };
    const testCredential = vi.fn(async (value: string, ctx: ConnectorContext) =>
      value === STORED ? { ok: true } : outcome(value, ctx),
    );
    const connecta = createTestConnecta({
      connectors: [
        api("key", {
          credential: { label: "API token" },
          testCredential,
          tools: [],
        }),
      ],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage,
      publicUrl: BASE,
      logger,
      discovery: { probeTimeoutMs: 100 },
      vault: encryptedCredentialVault(storage, TEST_VAULT_KEY),
    });
    const put = async (body: unknown) => {
      const response = await credentialRequest(connecta, "/ui/credentials/key", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, text, body: JSON.parse(text) };
    };
    const vault = () => new CredentialVault(storage, TEST_VAULT_KEY);
    const stored = () => vault().getAll("key");
    const everything = async () =>
      JSON.stringify(
        [await Promise.all((await storage.list("")).map(async (key) => [key, await storage.get(key)])), logged],
        (_key, value: unknown) =>
          value instanceof Error ? { ...value, message: value.message, stack: value.stack, cause: value.cause } : value,
      );
    return { connecta, storage, put, stored, vault, everything, testCredential, logged };
  }

  it.each([
    ["rejected", async () => Promise.reject(new ConnectorCallError("auth_required", `refused ${CANDIDATE}`))],
    ["scope", async () => Promise.reject(new ConnectorCallError("provider_permission_denied", `scope ${CANDIDATE}`))],
    ["unreachable", async () => Promise.reject(unavailableCallError(new Error(CANDIDATE)))],
    ["unreachable", async () => Promise.reject(new ConnectorCallError("rate_limited", "slow down"))],
    [
      "rejected",
      async () => Promise.reject(new ConnectorCallError("downstream_oauth_required", `relink ${CANDIDATE}`)),
    ],
    [
      "failed",
      async () => Promise.reject(new ConnectorCallError("invalid_args", `refused: access denied for ${CANDIDATE}`)),
    ],
    ["failed", async () => Promise.reject(new ConnectorCallError("not_found", `missing ${CANDIDATE}`))],
    ["timeout", async () => Promise.reject(new ConnectorCallError("timeout", "slow"))],
    ["timeout", (_value: string, ctx: ConnectorContext) => new Promise<never>(() => void ctx)],
    [
      "timeout",
      (_value: string, ctx: ConnectorContext) =>
        new Promise<{ ok: boolean }>((resolve) =>
          ctx.signal?.addEventListener("abort", () => resolve({ ok: false }), { once: true }),
        ),
    ],
    ["failed", async () => ({ ok: false, message: `vendor said ${CANDIDATE}` })],
    ["scope", async () => ({ ok: false, message: `vendor said ${CANDIDATE}`, failure: "scope" })],
    ["failed", async () => ({ ok: false, failure: "not-a-class" })],
    ["failed", async () => ({ ok: false, failure: "ok" })],
    ["failed", async () => ({ ok: false, failure: "unverified" })],
    ["failed", async () => Promise.reject(new Error(`boom ${CANDIDATE}`))],
  ] as const)("a %s candidate is never stored or echoed", async (failure, outcome) => {
    const { connecta, put, stored, vault, everything } = await bearer(outcome as any);
    const result = await put({ value: CANDIDATE, verify: "test" });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ saved: false, failure });
    expect(result.text).not.toContain(CANDIDATE);
    await expect(stored()).resolves.toEqual({ value: STORED });
    expect(await everything()).not.toContain(CANDIDATE);
    expect((await detailRow(connecta.registry, "key", vault())).verification).toBeUndefined();
  });

  it("INV-10: shows a connector's verification record only when well formed and about the current save, as outcome and time alone, and reading it writes nothing", async () => {
    const { connecta, storage, put, vault } = await bearer(async () => ({ ok: true }));
    const everything = async () =>
      JSON.stringify(await Promise.all((await storage.list("")).map(async (name) => [name, await storage.get(name)])));
    const unrecorded = await everything();
    expect((await detailRow(connecta.registry, "key", vault())).verification).toBeUndefined();
    expect(await everything()).toBe(unrecorded);
    expect((await put({ value: "passing-secret-value-0000", verify: "test" })).body).toMatchObject({
      saved: true,
      verification: { outcome: "ok" },
    });
    const key = "conn:key:verification:v1";
    expect((await storage.list("")).filter((name) => name.includes("verification"))).toEqual([key]);
    const record = JSON.parse((await storage.get(key))!) as { outcome: string; observedAt: string; credential: string };
    expect(Object.keys(record).sort()).toEqual(["credential", "observedAt", "outcome"]);
    const before = await everything();
    expect((await detailRow(connecta.registry, "key", vault())).verification).toEqual({
      outcome: "ok",
      observedAt: record.observedAt,
    });
    expect(await everything()).toBe(before);

    const shown = async (stored: unknown) => {
      await storage.set(key, typeof stored === "string" ? stored : JSON.stringify(stored));
      return (await detailRow(connecta.registry, "key", vault())).verification;
    };
    const dated = (length: number) => `Fri Dec 11 2026 00:00:00 GMT+0000 (${"x".repeat(length - 36)})`;
    expect([dated(63).length, dated(64).length]).toEqual([63, 64]);
    expect(await shown({ ...record, message: "vendor said hello", raw: { token: "abc" } })).toEqual({
      outcome: "ok",
      observedAt: record.observedAt,
    });
    for (const outcome of ["unverified", "rejected", "scope", "unreachable", "timeout", "failed"])
      expect(await shown({ ...record, outcome })).toEqual({ outcome, observedAt: record.observedAt });
    expect(await shown({ ...record, observedAt: dated(63) })).toEqual({ outcome: "ok", observedAt: dated(63) });
    for (const malformed of [
      "not json",
      "null",
      "[]",
      { ...record, outcome: "passed" },
      { ...record, outcome: undefined },
      { ...record, observedAt: [record.observedAt] },
      { ...record, observedAt: Date.parse(record.observedAt) },
      { ...record, observedAt: "yesterday" },
      { ...record, observedAt: dated(64) },
      { ...record, credential: "another-save" },
      { outcome: record.outcome, observedAt: record.observedAt },
    ]) {
      await storage.set(key, typeof malformed === "string" ? malformed : JSON.stringify(malformed));
      const stored = await everything();
      expect(
        (await detailRow(connecta.registry, "key", vault())).verification,
        JSON.stringify(malformed),
      ).toBeUndefined();
      expect(await everything(), JSON.stringify(malformed)).toBe(stored);
    }
    const connectorStorage = connecta.registry.contextFor("key", BASE).storage;
    await storage.set(key, "not json");
    await expect(readVerification(connectorStorage, record.credential)).resolves.toBeUndefined();
    await expect(readVerification(connectorStorage)).resolves.toBeUndefined();
    vi.spyOn(storage, "get").mockRejectedValue(new Error("storage offline"));
    await expect(readVerification(connectorStorage, record.credential)).resolves.toBeUndefined();
  });

  it("INV-10: still lists a connector whose credential metadata cannot be read, with its status and no verification", async () => {
    const { connecta, put, vault } = await bearer(async () => ({ ok: true }));
    expect((await put({ value: "passing-secret-value-0000", verify: "test" })).body).toMatchObject({
      verification: { outcome: "ok" },
    });
    const readable = await detailRow(connecta.registry, "key", vault());
    expect(readable.verification).toMatchObject({ outcome: "ok" });
    const unreadable = vault();
    unreadable.metadata = async () => Promise.reject(new Error("vault offline"));
    const row = await detailRow(connecta.registry, "key", unreadable);
    expect(row).toMatchObject({ id: "key", status: readable.status, toolCount: readable.toolCount });
    expect(row.verification).toBeUndefined();
  });

  it("saves anyway unverified, and a passing candidate verified", async () => {
    const { connecta, put, stored, vault, testCredential, logged } = await bearer(async (value) => ({
      ok: value === "passing-secret-value-0000",
    }));
    const failed = await put({ value: CANDIDATE, verify: "test" });
    expect(failed.body).toEqual({ saved: false, failure: "failed" });
    expect(logged.some((line) => JSON.stringify(line).includes("credential test failed"))).toBe(true);

    const anyway = await put({ value: CANDIDATE, verify: "skip" });
    expect(anyway.body).toMatchObject({ saved: true, credential: { configured: true, lastFour: "5678" } });
    expect(anyway.body.verification).toEqual({ outcome: "unverified", observedAt: expect.any(String) });
    await expect(stored()).resolves.toEqual({ value: CANDIDATE });
    expect(await detailRow(connecta.registry, "key", vault())).toMatchObject({
      status: "ok",
      verification: anyway.body.verification,
    });

    const passing = await put({ value: "passing-secret-value-0000", verify: "test" });
    expect(passing.body).toMatchObject({ saved: true, verification: { outcome: "ok" } });
    await expect(stored()).resolves.toEqual({ value: "passing-secret-value-0000" });
    expect((await detailRow(connecta.registry, "key", vault())).verification).toMatchObject({ outcome: "ok" });
    expect(testCredential.mock.calls.map(([value]) => value)).toEqual([CANDIDATE, "passing-secret-value-0000"]);
    const plain = await put({ value: STORED });
    expect(plain.body).toMatchObject({ saved: true, verification: { outcome: "unverified" } });
    expect(testCredential).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(logged)).not.toContain("passing-secret-value");
  });

  it("refuses an unknown verify mode and testing a connector without a hook", async () => {
    const { put } = await bearer(async () => ({ ok: true }));
    expect((await put({ value: CANDIDATE, verify: "maybe" })).status).toBe(400);
    const untestable = createTestConnecta({
      connectors: [api("plain", { credential: { label: "Token" }, tools: [] })],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage: memoryStorage(),
      publicUrl: BASE,
      vault: encryptedCredentialVault(memoryStorage(), TEST_VAULT_KEY),
    });
    const refused = await credentialRequest(untestable, "/ui/credentials/plain", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: CANDIDATE, verify: "test" }),
    });
    expect(refused.status).toBe(400);
    expect(await refused.text()).not.toContain(CANDIDATE);
  });

  it("a passing candidate's delayed save never verifies a concurrent untested replacement", async () => {
    const { connecta, storage, put, stored, vault } = await bearer(async () => ({ ok: true }));
    const key = "conn:key:credential:v1";
    const set = storage.set.bind(storage);
    let hold: Promise<void> | undefined;
    let reached!: () => void;
    const written = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    hold = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(storage, "set").mockImplementation(async (name, value, options) => {
      await set(name, value, options);
      if (name !== key || !hold) return;
      const gate = hold;
      hold = undefined;
      reached();
      await gate;
    });
    const a = put({ value: CANDIDATE, verify: "test" });
    await written;
    const b = await put({ value: "replacement-secret-value-0000" });
    expect(b.body).toMatchObject({ saved: true, verification: { outcome: "unverified" } });
    release();
    const saved = (await a).body;
    expect(saved).toMatchObject({ saved: true, credential: { lastFour: "5678" }, verification: { outcome: "ok" } });
    expect(saved.credential).not.toHaveProperty("revision");
    await expect(stored()).resolves.toEqual({ value: "replacement-secret-value-0000" });
    expect((await detailRow(connecta.registry, "key", vault())).verification?.outcome).not.toBe("ok");
  });

  it("a Test of the stored value never verifies a save that replaced it mid-read", async () => {
    const { connecta, storage, stored, vault, testCredential } = await bearer(async () => ({ ok: false }));
    const key = "conn:key:credential:v1";
    const get = storage.get.bind(storage);
    let armed = true;
    vi.spyOn(storage, "get").mockImplementation(async (name) => {
      const raw = await get(name);
      if (name === key && armed) {
        armed = false;
        await vault().set("key", CANDIDATE, "operator-b");
      }
      return raw;
    });
    const test = await credentialRequest(connecta, "/ui/credentials/key/test", { method: "POST" });
    expect(await test.json()).toEqual({ ok: true });
    expect(testCredential.mock.calls.map(([value]) => value)).toEqual([STORED]);
    await expect(stored()).resolves.toEqual({ value: CANDIDATE });
    expect((await detailRow(connecta.registry, "key", vault())).verification).toBeUndefined();
  });

  it("tests a multi-field candidate as a set and removes its record with the credential", async () => {
    const { connecta, storage } = makeMultiCredentialConnecta();
    const values = { email: "operator@example.com", apiKey: "api-key-secret-1234" };
    const save = await credentialRequest(connecta, "/ui/credentials/multi", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ values, verify: "test" }),
    });
    expect(await save.json()).toMatchObject({ saved: true, verification: { outcome: "ok" } });
    expect(
      (await detailRow(connecta.registry, "multi", new CredentialVault(storage, TEST_VAULT_KEY))).verification,
    ).toMatchObject({ outcome: "ok" });
    const removed = await credentialRequest(connecta, "/ui/credentials/multi", { method: "DELETE" });
    expect(removed.status).toBe(204);
    expect(await storage.list(`conn:multi:verification`)).toEqual([]);
  });
});
