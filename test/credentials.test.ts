import { describe, expect, it, vi } from "vitest";
import { STORED_CREDENTIAL_SHAPE_MISMATCH_ERROR, storedCredentialShape } from "../src/credential-rules.js";
import { CredentialVault } from "../src/credentials.js";
import { identityStorageKey } from "../src/identity.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { ConnectorCredentialConfig } from "../src/types.js";
import { connectorWith } from "./fixtures/connectors.js";
import { makeRegistry, required, TEST_VAULT_KEY } from "./helpers.js";

const OAUTH_BASE = "https://connecta.test";

describe("storedCredentialShape", () => {
  const single: ConnectorCredentialConfig = { label: "API token" };
  const named: ConnectorCredentialConfig = {
    label: "Service credentials",
    fields: [
      { name: "email", label: "Account email" },
      { name: "apiKey", label: "API key" },
    ],
  };
  const cases: Array<{
    name: string;
    declaration: ConnectorCredentialConfig;
    stored: Record<string, unknown> | null;
    state: "missing" | "valid" | "mismatch";
    undeclared?: string[];
  }> = [
    {
      name: "reports no stored credential",
      declaration: single,
      stored: null,
      state: "missing",
    },
    {
      name: "accepts exactly the reserved single-value field",
      declaration: single,
      stored: { value: "secret" },
      state: "valid",
      undeclared: [],
    },
    {
      name: "rejects an old named field for a single declaration",
      declaration: single,
      stored: { apiKey: "secret" },
      state: "mismatch",
    },
    {
      name: "accepts an exact named set regardless of order",
      declaration: named,
      stored: { apiKey: "secret", email: "operator@example.com" },
      state: "valid",
      undeclared: [],
    },
    {
      name: "rejects an old single value for a named declaration",
      declaration: named,
      stored: { value: "secret" },
      state: "mismatch",
    },
    {
      name: "rejects missing named fields",
      declaration: named,
      stored: { apiKey: "secret" },
      state: "mismatch",
    },
    {
      name: "accepts a stored superset of the declared named fields",
      declaration: {
        label: "Service credential",
        fields: [{ name: "apiKey", label: "API key" }],
      },
      stored: { apiKey: "secret", email: "operator@example.com" },
      state: "valid",
      undeclared: ["email"],
    },
  ];

  for (const { name, ...testCase } of cases) {
    it(name, () => {
      const result = storedCredentialShape(testCase.declaration, testCase.stored);
      expect(result.state).toBe(testCase.state);
      if (result.state === "mismatch") {
        expect(result.message).toBe(STORED_CREDENTIAL_SHAPE_MISMATCH_ERROR);
      }
      if (result.state === "valid") {
        expect(result.undeclared).toEqual(testCase.undeclared);
      }
    });
  }
});

describe("CredentialVault", () => {
  it("INV-5: keeps connector credential access limited to stored own fields", async () => {
    const vault = new CredentialVault(memoryStorage(), TEST_VAULT_KEY);
    await vault.set("service", "synthetic-secret", "operator");
    const registry = makeRegistry([connectorWith({ id: "service", credential: { label: "API token" } })], {
      credentialVault: vault,
    });
    const credential = required(registry.contextFor("service", OAUTH_BASE).credential);
    expect(await credential.get()).toBe("synthetic-secret");
    for (const field of ["constructor", "toString", "hasOwnProperty"]) {
      expect(await credential.get(field)).toBeNull();
    }
    await vault.setAll("service", { value: "synthetic-secret", constructor: "explicit-secret" }, "operator");
    expect(await credential.get("constructor")).toBe("explicit-secret");
  });

  it("INV-5: encrypts credentials in the existing KV storage and decrypts on demand", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);

    const metadata = await vault.set("service", "secret-token-1234", "user_123");

    expect(metadata).toMatchObject({
      configured: true,
      lastFour: "1234",
    });
    expect(await vault.get("service")).toBe("secret-token-1234");

    const raw = await storage.get("conn:service:credential:v1");
    expect(raw).toBeTruthy();
    expect(raw).not.toContain("secret-token-1234");
    expect(JSON.parse(raw!)).toMatchObject({
      version: 1,
      algorithm: "AES-GCM",
    });
  });

  it("INV-5: returns masked metadata without returning the credential", async () => {
    const vault = new CredentialVault(memoryStorage(), TEST_VAULT_KEY);
    await vault.set("service", "abcdefghij9876", "user_123");

    const metadata = await vault.metadata("service");
    expect(metadata?.lastFour).toBe("9876");
    expect(metadata).not.toHaveProperty("value");
  });

  it("encrypts and retrieves named multi-field credentials", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);

    const metadata = await vault.setAll(
      "cloudflare",
      {
        apiEmail: "operator@example.com",
        apiKey: "global-key-5678",
      },
      "user_123",
    );

    expect(metadata.fields).toMatchObject({
      apiEmail: { configured: true, lastFour: ".com" },
      apiKey: { configured: true, lastFour: "5678" },
    });
    await expect(vault.getAll("cloudflare")).resolves.toEqual({
      apiEmail: "operator@example.com",
      apiKey: "global-key-5678",
    });
    await expect(vault.get("cloudflare", "apiKey")).resolves.toBe("global-key-5678");
    expect(await storage.get("conn:cloudflare:credential:v1")).not.toContain("operator@example.com");
  });

  it("INV-5: binds ciphertext to its connector id", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    await vault.set("one", "token-one", "user_123");
    const raw = await storage.get("conn:one:credential:v1");
    await storage.set("conn:two:credential:v1", raw!);

    await expect(vault.get("two")).rejects.toThrow("Stored credential could not be decrypted");
  });

  it("INV-5: binds a personal credential's ciphertext to its owner and its connector id", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    const [alice, bob] = await Promise.all(
      ["alice", "bob"].map((id) => identityStorageKey({ namespace: "https://clerk.example.test", id })),
    );
    await vault.set("svc", "alice-secret-value", "alice", alice);
    expect(await vault.get("svc", "value", alice)).toBe("alice-secret-value");
    const ciphertext = (await storage.get(`principal:${alice}:conn:svc:credential:v1`))!;
    await storage.set(`principal:${bob}:conn:svc:credential:v1`, ciphertext);
    await storage.set(`principal:${alice}:conn:other:credential:v1`, ciphertext);
    await expect(vault.get("svc", "value", bob)).rejects.toThrow("Stored credential could not be decrypted");
    await expect(vault.get("other", "value", alice)).rejects.toThrow("Stored credential could not be decrypted");
  });

  it("cannot decrypt with a different key", async () => {
    const storage = memoryStorage();
    await new CredentialVault(storage, TEST_VAULT_KEY).set("service", "top-secret", "user_123");
    const otherKey = Buffer.alloc(32, 9).toString("base64");

    await expect(new CredentialVault(storage, otherKey).get("service")).rejects.toThrow(
      "Stored credential could not be decrypted",
    );
  });

  it("reveals a value's last four characters only from twelve characters up", async () => {
    const vault = new CredentialVault(memoryStorage(), TEST_VAULT_KEY);
    const short = "abcdefg5678";
    const long = "abcdefgh1234";
    expect([short.length, long.length]).toEqual([11, 12]);
    const named = await vault.setAll("named", { short, long }, "user_123");
    expect(named.fields).toEqual({
      short: { configured: true, updatedAt: named.updatedAt },
      long: { configured: true, lastFour: "1234", updatedAt: named.updatedAt },
    });
    expect(await vault.set("single", short, "user_123")).not.toHaveProperty("lastFour");
    expect(await vault.metadata("single")).not.toHaveProperty("lastFour");
    expect((await vault.set("single", long, "user_123")).lastFour).toBe("1234");
    expect(JSON.stringify([named, await vault.metadata("named")])).not.toContain(short.slice(-4));
  });

  it("gives every save its own random revision, and a row saved before revisions its envelope IV", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    const first = await vault.set("service", "same-secret-value", "user_123");
    const second = await vault.set("service", "same-secret-value", "user_123");
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(first.revision).toMatch(uuid);
    expect(second.revision).toMatch(uuid);
    expect(second.revision).not.toBe(first.revision);
    expect((await vault.metadata("service"))?.revision).toBe(second.revision);
    expect((await vault.snapshot("service"))?.metadata.revision).toBe(second.revision);

    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await crypto.subtle.importKey(
      "raw",
      Uint8Array.from(atob(TEST_VAULT_KEY), (char) => char.charCodeAt(0)),
      { name: "AES-GCM" },
      false,
      ["encrypt"],
    );
    const legacy = { values: { value: "legacy-secret-value" }, updatedAt: "2025-01-01T00:00:00.000Z", updatedBy: "u" };
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode("connecta:credential:legacy:v1") },
      key,
      new TextEncoder().encode(JSON.stringify(legacy)),
    );
    const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    await storage.set(
      "conn:legacy:credential:v1",
      JSON.stringify({
        version: 1,
        algorithm: "AES-GCM",
        iv: base64(iv),
        ciphertext: base64(new Uint8Array(ciphertext)),
      }),
    );
    expect(await vault.get("legacy")).toBe("legacy-secret-value");
    expect((await vault.metadata("legacy"))?.revision).toBe(base64(iv));
    expect((await vault.snapshot("legacy"))?.metadata.revision).toBe(base64(iv));
  });

  it("reports the save it wrote, never one that replaced it before the write returned", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    const other = new CredentialVault(storage, TEST_VAULT_KEY);
    const set = storage.set.bind(storage);
    let racing = true;
    let replaced: Awaited<ReturnType<CredentialVault["set"]>> | undefined;
    vi.spyOn(storage, "set").mockImplementation(async (name, value, options) => {
      await set(name, value, options);
      if (!racing) return;
      racing = false;
      replaced = await other.set("service", "replacement-secret-value", "user_456");
    });
    const saved = await vault.set("service", "first-secret-value-abcd", "user_123");
    expect(saved.lastFour).toBe("abcd");
    expect(saved.revision).not.toBe(replaced?.revision);
    expect((await vault.metadata("service"))?.revision).toBe(replaced?.revision);
    expect(await vault.get("service")).toBe("replacement-secret-value");
  });

  it("INV-5: seals OAuth state as v1.<iv>.<ciphertext> that opens only for its connector, owner and purpose", async () => {
    const vault = new CredentialVault(memoryStorage(), TEST_VAULT_KEY);
    const alice = await identityStorageKey({ namespace: "https://clerk.example.test", id: "alice" });
    const bob = await identityStorageKey({ namespace: "https://clerk.example.test", id: "bob" });
    expect([alice, bob]).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/)]);
    const sealed = await vault.seal("svc", "oauth:grant", "state-text", alice);
    expect(sealed).toMatch(/^v1\.[A-Za-z0-9+/]{16}\.[A-Za-z0-9+/]+=*$/);
    expect(sealed).not.toContain("state-text");
    await expect(vault.open("svc", "oauth:grant", sealed, alice)).resolves.toBe("state-text");
    for (const [connector, purpose, owner] of [
      ["other", "oauth:grant", alice],
      ["svc", "oauth:other", alice],
      ["svc", "oauth:grant", bob],
      ["svc", "oauth:grant", undefined],
      ["sv", "coauth:grant", alice],
      [`svc${alice}`, "oauth:grant", undefined],
      ["svc", `${alice}oauth:grant`, undefined],
    ] as const)
      await expect(vault.open(connector, purpose, sealed, owner), `${connector} ${purpose} ${owner}`).rejects.toThrow(
        "Sealed OAuth state could not be decrypted",
      );
    const unowned = await vault.seal("svc", "oauth:grant", "state-text");
    await expect(vault.open("svc", "oauth:grant", unowned)).resolves.toBe("state-text");
    await expect(vault.open("svc", "oauth:grant", unowned, alice)).rejects.toThrow("could not be decrypted");
    for (const tampered of [
      sealed.replace(/^v1\./, "v2."),
      `${sealed}.extra`,
      sealed.split(".").slice(0, 2).join("."),
      sealed.slice(3),
    ])
      await expect(vault.open("svc", "oauth:grant", tampered, alice), tampered).rejects.toThrow(
        "Sealed OAuth state is invalid or corrupted",
      );
  });

  it("rejects invalid keys, empty values, and oversized values", async () => {
    expect(() => new CredentialVault(memoryStorage(), "not-base64")).toThrow("base64-encoded 32-byte key");
    const vault = new CredentialVault(memoryStorage(), TEST_VAULT_KEY);
    const empty = await vault.set("service", "  ", "user_123").then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(empty?.message).toContain("cannot be empty");
    const oversized = await vault.set("service", "x".repeat(16_385), "user_123").then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(oversized?.message).toContain("cannot exceed");
  });
});
