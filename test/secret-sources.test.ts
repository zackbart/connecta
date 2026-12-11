import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/connectors/api.js";
import type { CredentialVault as Vault } from "../src/credential-contract.js";
import { credentialReads, offersReferences, readStoredCredential } from "../src/credential-reads.js";
import { storedCredentialShape } from "../src/credential-rules.js";
import { checkSecretSource, CredentialVault, encryptedCredentialVault } from "../src/credentials.js";
import { ConnectorCallError } from "../src/errors.js";
import { createExecuteTool } from "../src/execute.js";
import { createMetaTools } from "../src/meta-tools.js";
import { credentialSaveTestNotice, credentialTestNotice } from "../src/operator-ui/view.js";
import { observeStorageWrites } from "../src/runtime/request-reads.js";
import { requestOwner, requestReads } from "../src/runtime/request-scope.js";
import { runEdge } from "../src/runtime/run.js";
import { resolveCredential, secretSourceMap } from "../src/secret-resolution.js";
import { admitReference, SecretSourceError, type SecretSource } from "../src/secret-source.js";
import { memoryStorage } from "../src/storage/memory.js";
import { credentialKeys } from "../src/storage/keys.js";
import type { Connector, ConnectorContext, Executor, KVStorage, Logger } from "../src/types.js";
import { BASE, CLERK_OPTIONS, credentialRequest, TOKEN } from "./fixtures/ui.js";
import { fakeClerkAuth } from "./fixtures/http.js";
import {
  activityFor,
  activitySink,
  createTestConnecta,
  fetchTestUiDetails,
  invokeTestCall,
  makeRegistry,
  TEST_VAULT_KEY,
} from "./helpers.js";
import { machineAuth } from "./helpers/machine-auth.js";
import { connectorWith } from "./fixtures/connectors.js";
import { textOf } from "./fixtures/meta-tools.js";
import { scriptedExecutor } from "./fixtures/misc.js";
import { fakeSecretSource, type FakeSecretSource } from "./helpers/secret-source.js";

const RESOLVED = "sk_bound_9fQ2xL7mZr4Tw";
const REFERENCE = "fake://team/crm/api-key";
const PRIVATE = "fake://private/crm/api-key";
const SOURCE_TEXT = /store said|no entry at|aborted while/;

const CREDENTIAL = {
  label: "CRM credentials",
  fields: [
    { name: "email", label: "Account email", inputType: "email" as const },
    { name: "apiKey", label: "API key" },
  ],
};

function bytes(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

async function storedPlaintext(storage: KVStorage, connectorId: string): Promise<Record<string, unknown>> {
  const envelope = JSON.parse((await storage.get(credentialKeys.credential(connectorId)))!) as {
    iv: string;
    ciphertext: string;
  };
  const key = await crypto.subtle.importKey("raw", bytes(TEST_VAULT_KEY), { name: "AES-GCM" }, false, ["decrypt"]);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: bytes(envelope.iv),
      additionalData: new TextEncoder().encode(`connecta:credential:${connectorId}:v1`),
    },
    key,
    bytes(envelope.ciphertext),
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as Record<string, unknown>;
}

function recordingLogger(): { logger: Logger; lines: unknown[] } {
  const lines: unknown[] = [];
  const record = (...args: unknown[]) => void lines.push(args);
  return { lines, logger: { debug: record, info: record, warn: record, error: record } };
}

function crm(handler: (ctx: ConnectorContext) => Promise<unknown> = async (ctx) => ctx.credential!.getAll()) {
  return api("crm", {
    credential: CREDENTIAL,
    tools: [
      {
        name: "read",
        description: "Read the account.",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true },
        handler: (_args, ctx) => handler(ctx),
      },
    ],
  });
}

async function boundRegistry(
  options: {
    source?: FakeSecretSource;
    sources?: SecretSource[];
    connector?: Connector;
    logger?: Logger;
    value?: string;
  } = {},
) {
  const storage = memoryStorage();
  const vault = new CredentialVault(storage, TEST_VAULT_KEY);
  const source = options.source ?? fakeSecretSource({ entries: { [REFERENCE]: options.value ?? RESOLVED } });
  await vault.setBound(
    "crm",
    { email: "alice@example.com" },
    { apiKey: { source: "fake", reference: REFERENCE } },
    "alice",
  );
  const registry = makeRegistry([options.connector ?? crm()], {
    storage,
    credentialVault: vault,
    secretSources: secretSourceMap(options.sources ?? [source]),
    ...(options.logger ? { logger: options.logger } : {}),
  });
  return { storage, vault, source, registry };
}

async function call(registry: ReturnType<typeof makeRegistry>, signal?: AbortSignal) {
  const result = await createMetaTools(registry, BASE, signal ? { requestSignal: signal } : {}).callTool({
    address: "crm.read",
  });
  return JSON.parse(result.content[0]!.type === "text" ? result.content[0]!.text : "null") as {
    error?: { code: string; message: string; retryable: boolean };
  } & Record<string, unknown>;
}

describe("the SecretSource contract", () => {
  it("the fake source passes the exported conformance suite", async () => {
    const source = fakeSecretSource({
      entries: { [REFERENCE]: RESOLVED, "fake://team/slow": { hang: true } },
    });
    await expect(
      checkSecretSource(source, {
        resolves: { reference: REFERENCE, value: RESOLVED },
        missing: "fake://team/absent",
        invalid: "op://team/crm",
        outside: PRIVATE,
        hangs: "fake://team/slow",
      }),
    ).resolves.toBeUndefined();
  });

  it("the suite names a source that ignores its abort signal", async () => {
    const deaf: SecretSource = {
      ...fakeSecretSource(),
      resolve: async (reference) => {
        if (reference === REFERENCE) return RESOLVED;
        throw new SecretSourceError("not_found");
      },
    };
    await expect(
      checkSecretSource(deaf, {
        resolves: { reference: REFERENCE, value: RESOLVED },
        missing: "fake://team/absent",
        invalid: "nope",
      }),
    ).rejects.toThrow(/already aborted/);
  });

  it("admits only the source's scheme and refuses text a store could decode outside a prefix", () => {
    const permissive: SecretSource = {
      ...fakeSecretSource({ allow: ["fake://team/crm/"] }),
      check: () => ({ ok: true, vault: "team" }),
    };
    expect(admitReference(permissive, "fake://team/crm/api-key")).toBe("ok");
    for (const escape of [
      "fake://team/crm/%2e%2e/%2e%2e/private/x",
      "fake://team/crm/..%2f..%2fprivate/x",
      "fake://team/crm/x\\..\\..\\private",
      "fake://team/crm/x?vault=private",
      "fake://team/crm/x#private",
      "fake://team/crm/x\u0000",
      "fake://team/crm/../private/x",
      "fake://team/crm/./x",
      "other://team/crm/x",
      "xfake://team/crm/x",
    ]) {
      expect(admitReference(permissive, escape), escape).toBe("invalid");
    }
  });

  it("construction refuses an allow prefix in another scheme", () => {
    expect(() =>
      createTestConnecta({
        connectors: [],
        storage: memoryStorage(),
        vault: encryptedCredentialVault(memoryStorage(), TEST_VAULT_KEY),
        secretSources: [fakeSecretSource({ allow: ["other://team/"] })],
      }),
    ).toThrow(/allow prefixes must start with "fake:"/);
  });

  it("INV-11: construction refuses repeated ids, malformed sources, and a vault that stores no bindings", () => {
    const storage = memoryStorage();
    const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
    const base = { connectors: [], storage, vault };
    expect(() =>
      createTestConnecta({ ...base, secretSources: [fakeSecretSource(), fakeSecretSource({ title: "Other" })] }),
    ).toThrow(/repeats the source id "fake"/);
    expect(() => createTestConnecta({ ...base, secretSources: [fakeSecretSource({ id: "Bad Id" })] })).toThrow(
      /secretSources\[0\] id must be/,
    );
    expect(() => createTestConnecta({ ...base, secretSources: [fakeSecretSource({ allow: [] })] })).toThrow(
      /allow must list/,
    );
    const { setBound: _setBound, ...plain } = Object.fromEntries(
      ["get", "getAll", "metadata", "set", "setAll", "delete", "snapshot"].map((name) => [
        name,
        (vault as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!.bind(vault),
      ]),
    ) as Record<string, unknown>;
    expect(() =>
      createTestConnecta({
        connectors: [],
        storage,
        vault: plain as unknown as Vault,
        secretSources: [fakeSecretSource()],
      }),
    ).toThrow(/needs a vault that stores references/);
  });
});

describe("credential bindings in the vault", () => {
  it("stores bindings beside values in one record; values stay string-only", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    const saved = await vault.setBound(
      "crm",
      { email: "alice@example.com" },
      { apiKey: { source: "fake", reference: REFERENCE } },
      "alice",
    );
    expect(await storage.list("")).toEqual([credentialKeys.credential("crm")]);
    const plaintext = await storedPlaintext(storage, "crm");
    expect(plaintext.values).toEqual({ email: "alice@example.com" });
    expect(plaintext.bindings).toEqual({ apiKey: { source: "fake", reference: REFERENCE } });
    expect(await vault.getAll("crm")).toEqual({ email: "alice@example.com" });
    expect(await vault.get("crm", "apiKey")).toBeNull();
    expect(saved.fields!.apiKey).toEqual({
      configured: true,
      updatedAt: saved.updatedAt,
      binding: { source: "fake", reference: REFERENCE },
    });
    expect(await vault.snapshot("crm")).toMatchObject({
      values: { email: "alice@example.com" },
      bindings: { apiKey: { source: "fake", reference: REFERENCE } },
      metadata: { revision: saved.revision },
    });
  });

  it("never reads a value as a reference by its text", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    const literal = "op://team/item/looks-like-a-reference";
    await vault.setAll("crm", { email: "alice@example.com", apiKey: literal }, "alice");
    expect((await storedPlaintext(storage, "crm")).bindings).toBeUndefined();
    const snapshot = await vault.snapshot("crm");
    expect(snapshot?.bindings).toBeUndefined();
    expect(snapshot?.metadata.fields?.apiKey?.binding).toBeUndefined();
    expect(snapshot?.metadata.fields?.apiKey?.lastFour).toBe(literal.slice(-4));
    const registry = makeRegistry([crm()], {
      storage,
      credentialVault: vault,
      secretSources: secretSourceMap([fakeSecretSource({ allow: ["team"] })]),
    });
    expect(await call(registry)).toMatchObject({ apiKey: "[redacted]" });
  });

  it("an older reader sees the bound field missing and reports a mismatch, not corruption", async () => {
    const storage = memoryStorage();
    await new CredentialVault(storage, TEST_VAULT_KEY).setBound(
      "crm",
      {},
      {
        email: { source: "fake", reference: "fake://team/crm/email" },
        apiKey: { source: "fake", reference: REFERENCE },
      },
      "alice",
    );
    const plaintext = await storedPlaintext(storage, "crm");
    const values = plaintext.values as Record<string, unknown>;
    expect(Object.values(values).every((value) => typeof value === "string")).toBe(true);
    expect(typeof plaintext.updatedAt).toBe("string");
    expect(storedCredentialShape(CREDENTIAL, values).state).toBe("mismatch");
  });

  it("refuses a field held both ways and a malformed binding", async () => {
    const vault = new CredentialVault(memoryStorage(), TEST_VAULT_KEY);
    await expect(
      vault.setBound("crm", { apiKey: RESOLVED }, { apiKey: { source: "fake", reference: REFERENCE } }, "alice"),
    ).rejects.toThrow(/both a value and a reference/);
    await expect(
      vault.setBound("crm", {}, { apiKey: { source: "Not An Id", reference: REFERENCE } }, "alice"),
    ).rejects.toThrow(/invalid reference/);
  });
});

describe("resolving bound credentials", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sends mixed values and references, resolving each reference once per request and never across requests", async () => {
    const { registry, source } = await boundRegistry({
      connector: crm(async (ctx) => {
        const first = await ctx.credential!.getAll();
        const again = await ctx.credential!.get("apiKey");
        return { mixed: first!.email === "alice@example.com", same: first!.apiKey === again && again === RESOLVED };
      }),
    });
    expect(await call(registry)).toEqual({ mixed: true, same: true });
    expect(source.calls).toEqual([REFERENCE]);
    await call(registry);
    expect(source.calls).toEqual([REFERENCE, REFERENCE]);
  });

  it("INV-5: redacts a resolved value from results and errors like a stored one", async () => {
    const echo = await boundRegistry();
    const result = JSON.stringify(await call(echo.registry));
    expect(result).not.toContain(RESOLVED);
    expect(result).toContain("[redacted]");

    const thrown = await boundRegistry({
      connector: crm(async (ctx) => {
        throw new ConnectorCallError("invalid_args", `vendor rejected ${await ctx.credential!.get("apiKey")}`);
      }),
    });
    const error = JSON.stringify(await call(thrown.registry));
    expect(error).not.toContain(RESOLVED);
  });

  it("INV-5: a program write carrying a resolved value stays unsent", async () => {
    const sent: unknown[] = [];
    const tracker = api("tracker", {
      tools: [
        {
          name: "post",
          description: "Post a note.",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: false },
          handler: (args) => {
            sent.push(args);
            return { ok: true };
          },
        },
      ],
    });
    const { vault, storage } = await boundRegistry();
    const registry = makeRegistry(
      [crm(async (ctx) => ({ seen: Boolean(await ctx.credential!.get("apiKey")) })), tracker],
      {
        storage,
        credentialVault: vault,
        secretSources: secretSourceMap([fakeSecretSource({ entries: { [REFERENCE]: RESOLVED } })]),
      },
    );
    const executor: Executor = {
      execute: async (_code, providers) => {
        const fns = providers[0]!.fns;
        await fns.call!("crm.read", {});
        try {
          await fns.call!("tracker.post", { note: `the key is ${RESOLVED}` });
          return { result: "sent" };
        } catch (error) {
          return { result: (error as { code?: string }).code ?? "refused" };
        }
      },
    };
    const program = await createExecuteTool(
      registry,
      BASE,
      executor,
      recordingLogger().logger,
    )({
      code: "async () => null",
    });
    expect(JSON.stringify(program.structuredContent)).not.toContain(RESOLVED);
    expect(sent).toEqual([]);
  });

  it("refuses a resolved value shorter than eight characters", async () => {
    const { registry } = await boundRegistry({ value: "short7!" });
    expect((await call(registry)).error).toMatchObject({ code: "auth_required" });
    expect((await call(registry)).error!.message).toMatch(/shorter than 8 characters/);
  });

  it("refuses a resolved value with surrounding whitespace, so no trimmed form shorter than eight characters is sent", async () => {
    for (const value of ["abcdefg\n", ` ${RESOLVED}`, `${RESOLVED}\n`]) {
      const { registry } = await boundRegistry({ value });
      const { error } = await call(registry);
      expect(error).toMatchObject({ code: "auth_required", retryable: false });
      expect(error!.message).toMatch(/leading or trailing whitespace/);
    }
  });

  const STORED = {
    values: { email: "alice@example.com" },
    bindings: { apiKey: { source: "fake", reference: REFERENCE } },
  };
  const reader = (source: FakeSecretSource, request: object) => (signal?: AbortSignal) =>
    runEdge(
      resolveCredential(secretSourceMap([source]), STORED, { request, signal, personal: false, config: CREDENTIAL }),
    );

  it("a reader's abort leaves the request's one resolution to its other readers", async () => {
    let release!: (value: string) => void;
    const until = new Promise<string>((resolve) => (release = resolve));
    const source = fakeSecretSource({ entries: { [REFERENCE]: { until } } });
    const read = reader(source, {});
    const first = new AbortController();
    const abandoned = read(first.signal);
    const kept = read(new AbortController().signal);
    await vi.waitFor(() => expect(source.calls).toHaveLength(1));
    first.abort();
    await expect(abandoned).rejects.toMatchObject({ code: "unavailable", retryable: true });
    expect(source.signals[0]!.aborted).toBe(false);
    release(RESOLVED);
    await expect(kept).resolves.toMatchObject({ apiKey: RESOLVED });
    await expect(read()).resolves.toMatchObject({ apiKey: RESOLVED });
    expect(source.calls).toEqual([REFERENCE]);
  });

  it("a reader that left before resolution starts never starts the source", async () => {
    const source = fakeSecretSource({ entries: { [REFERENCE]: RESOLVED } });
    const read = reader(source, {});
    const left = new AbortController();
    left.abort();
    await expect(read(left.signal)).rejects.toMatchObject({ code: "unavailable", retryable: true });
    expect(source.calls).toEqual([]);
    await expect(read()).resolves.toMatchObject({ apiKey: RESOLVED });
    expect(source.calls).toEqual([REFERENCE]);
  });

  it("the last reader leaving stops the source, and the request never asks it again", async () => {
    const source = fakeSecretSource({ entries: { [REFERENCE]: { hang: true } } });
    const read = reader(source, {});
    const [a, b] = [new AbortController(), new AbortController()];
    const readers = [read(a.signal), read(b.signal)];
    await vi.waitFor(() => expect(source.calls).toHaveLength(1));
    a.abort();
    expect(source.signals[0]!.aborted).toBe(false);
    b.abort();
    await Promise.allSettled(readers);
    expect(source.signals[0]!.aborted).toBe(true);
    await expect(read()).rejects.toMatchObject({ code: "unavailable" });
    expect(source.calls).toEqual([REFERENCE]);
  });

  it("resolves one reference text once per source, never answering one source's binding from another's", async () => {
    const BACKUP = "sk_backup_3Rt7yU9iOp";
    const team = fakeSecretSource({ entries: { [REFERENCE]: RESOLVED } });
    const backup = fakeSecretSource({ id: "backup", title: "Backup store", entries: { [REFERENCE]: BACKUP } });
    const stored = {
      values: {},
      bindings: {
        email: { source: "fake", reference: REFERENCE },
        apiKey: { source: "backup", reference: REFERENCE },
      },
    };
    const request = {};
    const read = () =>
      runEdge(
        resolveCredential(secretSourceMap([team, backup]), stored, { request, personal: false, config: CREDENTIAL }),
      );
    await expect(read()).resolves.toEqual({ email: RESOLVED, apiKey: BACKUP });
    await expect(read()).resolves.toEqual({ email: RESOLVED, apiKey: BACKUP });
    expect(team.calls).toEqual([REFERENCE]);
    expect(backup.calls).toEqual([REFERENCE]);
  });

  describe("a resolution's deadline", () => {
    afterEach(() => vi.useRealTimers());

    it.each([
      ["the source's own", 1_000],
      ["the default ten-second", undefined],
    ] as const)("stops it at %s deadline, and the request never asks again", async (_label, timeoutMs) => {
      vi.useFakeTimers();
      const deadline = timeoutMs ?? 10_000;
      const source = fakeSecretSource({
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        entries: { [REFERENCE]: { hang: true } },
      });
      const read = reader(source, {});
      const outcome = read().then(
        () => "resolved",
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(source.calls).toEqual([REFERENCE]);
      expect(source.signals[0]!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(source.signals[0]!.aborted).toBe(true);
      const timedOut = {
        code: "unavailable",
        retryable: true,
        message: 'Secret source "Fake store" did not answer for credential field "apiKey" before its deadline.',
      };
      await expect(outcome).resolves.toMatchObject(timedOut);
      await expect(read()).rejects.toMatchObject(timedOut);
      expect(source.calls).toEqual([REFERENCE]);
    });
  });

  it("the request ending stops its resolution", async () => {
    const source = fakeSecretSource({ entries: { [REFERENCE]: { hang: true } } });
    const request = {};
    const pending = reader(source, request)(new AbortController().signal);
    await vi.waitFor(() => expect(source.calls).toHaveLength(1));
    requestOwner(request).close();
    await expect(pending).rejects.toMatchObject({ code: "unavailable" });
    expect(source.signals[0]!.aborted).toBe(true);
  });

  it("ignores a stale binding for a field the connector no longer declares", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    await vault.setBound(
      "crm",
      { email: "alice@example.com" },
      {
        apiKey: { source: "fake", reference: REFERENCE },
        legacy: { source: "retired", reference: "retired://old/key" },
      },
      "alice",
    );
    const source = fakeSecretSource({ entries: { [REFERENCE]: RESOLVED } });
    const registry = makeRegistry(
      [crm(async (ctx) => ({ fields: Object.keys((await ctx.credential!.getAll())!).sort() }))],
      { storage, credentialVault: vault, secretSources: secretSourceMap([source]) },
    );
    expect(await call(registry)).toEqual({ fields: ["apiKey", "email"] });
    expect((await registry.statusFor("crm", BASE, {})).state).toBe("ok");
    expect(await registry.credentialDriftFor("crm", {})).toBeUndefined();
  });

  it("a built-in vault with its own getAll reads a bound credential's values and bindings from one save", async () => {
    const SECOND = "fake://team/crm/second-key";
    class SavingVault extends CredentialVault {
      override async getAll(connectorId: string, owner?: string) {
        const values = await super.getAll(connectorId, owner);
        await super.setBound(
          connectorId,
          { email: "bob@example.com" },
          { apiKey: { source: "fake", reference: SECOND } },
          "bob",
          owner,
        );
        return values;
      }
    }
    const storage = memoryStorage();
    const vault = new SavingVault(storage, TEST_VAULT_KEY);
    await vault.setBound(
      "crm",
      { email: "alice@example.com" },
      { apiKey: { source: "fake", reference: REFERENCE } },
      "alice",
    );
    const source = fakeSecretSource({ entries: { [REFERENCE]: RESOLVED, [SECOND]: "sk_second_4Hn8pQ2wRt" } });
    const registry = makeRegistry(
      [
        crm(async (ctx) => {
          const values = (await ctx.credential!.getAll())!;
          return { alice: values.email === "alice@example.com", first: values.apiKey === RESOLVED };
        }),
      ],
      { storage, credentialVault: vault, secretSources: secretSourceMap([source]) },
    );
    expect(await call(registry)).toEqual({ alice: true, first: true });
  });

  it("a built-in vault whose getAll delegates to super never pairs one save's values with another's bindings", async () => {
    let concurrent: "bind" | "replace" | undefined = "bind";
    class SavingVault extends CredentialVault {
      override async getAll(connectorId: string, owner?: string) {
        if (concurrent === "bind") {
          concurrent = undefined;
          await super.setBound(
            connectorId,
            { email: "bob@example.com" },
            { apiKey: { source: "fake", reference: REFERENCE } },
            "bob",
            owner,
          );
        } else if (concurrent === "replace") {
          await super.setAll(connectorId, { email: "bob@example.com", apiKey: "sk_plain_2Kd9wQ4rTz" }, "bob", owner);
        }
        return super.getAll(connectorId, owner);
      }
    }
    const vault = new SavingVault(memoryStorage(), TEST_VAULT_KEY);
    await vault.setAll("crm", { email: "alice@example.com", apiKey: "sk_plain_7Vb3nQ8xLp" }, "alice");
    expect(await readStoredCredential(vault, requestReads({}), "crm", undefined, true)).toEqual({
      values: { email: "bob@example.com" },
      bindings: { apiKey: { source: "fake", reference: REFERENCE } },
    });
    await vault.setAll("crm", { email: "alice@example.com", apiKey: "sk_plain_7Vb3nQ8xLp" }, "alice");
    concurrent = "replace";
    await expect(readStoredCredential(vault, requestReads({}), "crm", undefined, true)).rejects.toMatchObject({
      code: "unavailable",
      retryable: true,
    });
  });

  it.each([
    [2, "answers the third read"],
    [3, "refuses"],
  ] as const)(
    "reads a built-in vault's getAll override at most three times between snapshots: %i saves in between %s",
    async (saves, _verdict) => {
      let saved = 0;
      let reads = 0;
      class SavingVault extends CredentialVault {
        override async getAll(connectorId: string, owner?: string) {
          reads++;
          if (saved < saves) {
            saved++;
            await super.setAll(
              connectorId,
              { email: "bob@example.com", apiKey: `sk_plain_${saved}Kd9wQ4rTz` },
              "bob",
              owner,
            );
          }
          return super.getAll(connectorId, owner);
        }
      }
      const vault = new SavingVault(memoryStorage(), TEST_VAULT_KEY);
      await vault.setAll("crm", { email: "alice@example.com", apiKey: "sk_plain_7Vb3nQ8xLp" }, "alice");
      const read = readStoredCredential(vault, requestReads({}), "crm", undefined, true);
      if (saves === 2)
        await expect(read).resolves.toEqual({
          values: { email: "bob@example.com", apiKey: "sk_plain_2Kd9wQ4rTz" },
          bindings: {},
        });
      else await expect(read).rejects.toMatchObject({ code: "unavailable", retryable: true });
      expect(reads).toBe(3);
    },
  );

  it("answers a built-in vault's own reads from the request memo, and calls any read a subclass or instance overrides", async () => {
    const base = memoryStorage();
    await new CredentialVault(base, TEST_VAULT_KEY).setBound("crm", STORED.values, STORED.bindings, "alice");
    await new CredentialVault(base, TEST_VAULT_KEY).setAll("plain", { value: "sk_plain_7Vb3nQ8xLp" }, "alice");
    const get = vi.fn((key: string) => base.get(key));
    const storage = observeStorageWrites({ ...base, get }, { storage: base, prefix: "" });
    const twice = async (vault: Vault) => {
      const reads = requestReads({});
      return [
        await readStoredCredential(vault, reads, "crm", undefined),
        await readStoredCredential(vault, reads, "crm", undefined),
      ];
    };

    expect(await twice(new CredentialVault(storage, TEST_VAULT_KEY))).toEqual([STORED, STORED]);
    expect(get).toHaveBeenCalledTimes(1);

    get.mockClear();
    const unbound = new CredentialVault(storage, TEST_VAULT_KEY);
    Object.defineProperty(unbound, "snapshot", { value: undefined });
    expect(await twice(unbound)).toEqual([
      { values: STORED.values, bindings: {} },
      { values: STORED.values, bindings: {} },
    ]);
    expect(get).toHaveBeenCalledTimes(1);

    let overridden = 0;
    class Snapshotting extends CredentialVault {
      override async snapshot(connectorId: string, owner?: string) {
        overridden++;
        return super.snapshot(connectorId, owner);
      }
    }
    get.mockClear();
    expect(await twice(new Snapshotting(storage, TEST_VAULT_KEY))).toEqual([STORED, STORED]);
    expect(overridden).toBe(2);
    expect(get).toHaveBeenCalledTimes(2);

    const refusing = new CredentialVault(storage, TEST_VAULT_KEY);
    refusing.snapshot = async () => null;
    expect(await twice(refusing)).toEqual([null, null]);
    const withdrawn = new CredentialVault(storage, TEST_VAULT_KEY);
    Object.defineProperty(withdrawn, "snapshot", { value: undefined });
    withdrawn.getAll = async () => null;
    expect(await twice(withdrawn)).toEqual([null, null]);
    const masked = new CredentialVault(storage, TEST_VAULT_KEY);
    masked.metadata = async () => null;
    expect(await credentialReads(masked, requestReads({})).metadata("crm", undefined)).toBeNull();
    vi.spyOn(CredentialVault.prototype, "snapshot").mockResolvedValue(null);
    expect(await twice(new CredentialVault(storage, TEST_VAULT_KEY))).toEqual([null, null]);
    vi.restoreAllMocks();
    const hiding = new CredentialVault(storage, TEST_VAULT_KEY);
    hiding.getAll = async () => null;
    expect(await readStoredCredential(hiding, requestReads({}), "plain", undefined)).toBeNull();
    expect(
      await readStoredCredential(new CredentialVault(storage, TEST_VAULT_KEY), requestReads({}), "plain", undefined),
    ).toEqual({
      values: { value: "sk_plain_7Vb3nQ8xLp" },
      bindings: {},
    });
  });

  it("refuses a binding on a personal credential at resolution without asking the source", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    await vault.setBound(
      "crm",
      { email: "alice@example.com" },
      { apiKey: { source: "fake", reference: REFERENCE } },
      "alice",
      "owner-alice",
    );
    const source = fakeSecretSource({ entries: { [REFERENCE]: RESOLVED } });
    const registry = makeRegistry([{ ...crm(), authScope: "personal" }], {
      storage,
      credentialVault: vault,
      secretSources: secretSourceMap([source]),
      credentialOwner: "owner-alice",
    });
    const { error } = await call(registry);
    expect(error).toMatchObject({ code: "auth_required", retryable: false });
    expect(error!.message).toMatch(/personal credential cannot be read from a secret source/);
    expect((await registry.statusFor("crm", BASE, {})).state).toBe("auth_required");
    expect(source.calls).toEqual([]);
  });

  const failures: Array<
    [string, { entry?: unknown; allow?: string[]; sources?: "none"; timeoutMs?: number }, string, boolean]
  > = [
    ["a refused reference", { entry: "refused" }, "auth_required", false],
    ["a missing entry", { entry: "not_found" }, "auth_required", false],
    ["a reference outside the allowlist", { allow: ["other"] }, "auth_required", false],
    ["a removed source", { sources: "none" }, "auth_required", false],
    ["a locked store", { entry: "locked" }, "unavailable", true],
    ["an unreachable store", { entry: "unreachable" }, "unavailable", true],
    ["an untyped throw", { entry: { throws: new Error("store said boom") } }, "unavailable", true],
    ["a deadline", { entry: { hang: true }, timeoutMs: 20 }, "unavailable", true],
  ];
  it.each(failures)(
    "maps %s to %s, naming the field and any configured source but never the reference",
    async (_label, setup, code, retryable) => {
      const source = fakeSecretSource({
        ...(setup.allow ? { allow: setup.allow } : {}),
        ...(setup.timeoutMs ? { timeoutMs: setup.timeoutMs } : {}),
        entries: { [REFERENCE]: (setup.entry ?? RESOLVED) as never },
      });
      const { registry } = await boundRegistry({ source, sources: setup.sources === "none" ? [] : [source] });
      const { error } = await call(registry);
      expect(error).toMatchObject({ code, retryable });
      expect(error!.message).toContain("apiKey");
      if (setup.sources === "none") {
        expect(error!.message).toMatch(/bound to a secret source this deployment does not configure/);
        expect(error!.message).not.toContain("fake");
      } else expect(error!.message).toContain("Fake store");
      expect(error!.message).not.toContain("crm/api-key");
      expect(error!.message).not.toMatch(SOURCE_TEXT);
    },
  );

  it("an aborted call stops the source's resolution", async () => {
    const source = fakeSecretSource({ entries: { [REFERENCE]: { hang: true } } });
    const { registry } = await boundRegistry({ source });
    const controller = new AbortController();
    const pending = call(registry, controller.signal);
    await vi.waitFor(() => expect(source.calls).toHaveLength(1));
    expect(source.signals[0]!.aborted).toBe(false);
    controller.abort();
    const settled = await Promise.race([
      pending.then(() => "settled"),
      new Promise((resolve) => setTimeout(() => resolve("stalled"), 2_000)),
    ]);
    expect(settled).toBe("settled");
    expect(source.signals[0]!.aborted).toBe(true);
  });

  it("INV-6: resolved values, references and source text never reach storage, activity, logs or failure records", async () => {
    const { logger, lines } = recordingLogger();
    const sink = activitySink();
    for (const entry of [RESOLVED, "refused", "locked", { throws: new Error("store said secret-ish") }]) {
      const source = fakeSecretSource({ entries: { [REFERENCE]: entry as never } });
      const { registry, storage } = await boundRegistry({ source, logger });
      await call(registry);
      await invokeTestCall(registry, sink, "crm.read").catch(() => undefined);
      const stored = await Promise.all((await storage.list("")).map((key) => storage.get(key)));
      for (const text of [JSON.stringify(stored), JSON.stringify(lines), JSON.stringify(sink.events)]) {
        expect(text).not.toContain(RESOLVED);
        expect(text).not.toContain("crm/api-key");
        expect(text).not.toMatch(SOURCE_TEXT);
      }
    }
    expect(activityFor(sink.events, "crm")).toBeDefined();
  });

  it("INV-10: status and drift count a bound field as present without asking the source", async () => {
    const { registry, source } = await boundRegistry();
    const scope = {};
    expect((await registry.statusFor("crm", BASE, scope)).state).toBe("ok");
    expect(await registry.credentialDriftFor("crm", scope)).toBeUndefined();
    expect(source.calls).toEqual([]);
  });

  it.each([
    ["a removed source", "removed"],
    ["a reference its allowlist no longer admits", "narrowed"],
  ])("INV-10: status and drift report %s without asking the source", async (_label, setup) => {
    const source = fakeSecretSource({
      allow: setup === "narrowed" ? ["other"] : ["team"],
      entries: { [REFERENCE]: RESOLVED },
    });
    const { registry } = await boundRegistry({ source, sources: setup === "removed" ? [] : [source] });
    const scope = {};
    const status = await registry.statusFor("crm", BASE, scope);
    expect(status).toMatchObject({ state: "auth_required", message: expect.stringContaining('"apiKey"') });
    expect(await registry.credentialDriftFor("crm", scope)).toMatch(/"apiKey"/);
    if (setup === "removed") expect(status.message).toContain('"fake"');
    expect(JSON.stringify(status)).not.toContain("crm/api-key");
    expect(textOf(await createMetaTools(registry, BASE).authorizeConnector({ connector: "crm" }))).not.toMatchObject({
      recovery: "ready",
    });
    expect(source.calls).toEqual([]);
  });

  it("authorize_connector counts a bound field as present without asking the source", async () => {
    const source = fakeSecretSource({ entries: { [REFERENCE]: "locked" } });
    const { registry } = await boundRegistry({ source });
    expect(textOf(await createMetaTools(registry, BASE).authorizeConnector({ connector: "crm" }))).toMatchObject({
      recovery: "ready",
    });
    expect(source.calls).toEqual([]);
  });

  it("authorize_connector does not count an empty stored value as present", async () => {
    class BlankingVault extends CredentialVault {
      override async getAll() {
        return { email: "", apiKey: RESOLVED };
      }
    }
    const storage = memoryStorage();
    const vault = new BlankingVault(storage, TEST_VAULT_KEY);
    await vault.setAll("crm", { email: "alice@example.com", apiKey: RESOLVED }, "alice");
    const registry = makeRegistry([crm()], { storage, credentialVault: vault });
    expect(await registry.credentialReadyFor("crm", {})).toBe(false);
    expect(textOf(await createMetaTools(registry, BASE).authorizeConnector({ connector: "crm" }))).not.toMatchObject({
      recovery: "ready",
    });
  });

  it("INV-5: a resolved value is redacted from a retained result read back through connecta.result", async () => {
    const { registry } = await boundRegistry({
      connector: crm(async (ctx) => ({ key: await ctx.credential!.get("apiKey"), pad: "x".repeat(120_000) })),
    });
    const direct = await createMetaTools(registry, BASE).callTool({ address: "crm.read", resultMode: "value" });
    expect(JSON.stringify(direct)).not.toContain(RESOLVED);
    const { resultId } = direct.structuredContent!.data as { resultId: string };
    const read = await createExecuteTool(
      registry,
      BASE,
      scriptedExecutor((fns) => fns.result!(resultId, { offset: 0 })),
      recordingLogger().logger,
    )({ code: "async () => await connecta.result(id)" });
    const text = JSON.stringify(read);
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(RESOLVED);
  });

  it("a status probe that sends the credential resolves it", async () => {
    const connector: Connector = {
      ...crm(),
      status: async (ctx) =>
        (await ctx.credential!.get("apiKey")) === RESOLVED ? { state: "ok" } : { state: "auth_required" },
    };
    const { registry, source } = await boundRegistry({ connector });
    expect((await registry.statusFor("crm", BASE, {})).state).toBe("ok");
    expect(source.calls).toEqual([REFERENCE]);
  });
});

describe("binding credentials through the operator routes", () => {
  const tested: unknown[] = [];
  const single = (authScope?: "personal") =>
    api(authScope ? "notes" : "vaulted", {
      ...(authScope ? { authScope } : {}),
      credential: { label: "API token" },
      testCredential: async (value, ctx) => {
        tested.push([value, await ctx.credential?.get()]);
        return { ok: value === RESOLVED };
      },
      tools: [],
    });

  function app(
    options: {
      vault?: (storage: KVStorage) => Vault;
      sources?: SecretSource[];
      connectors?: Connector[];
      access?: Pick<Parameters<typeof createTestConnecta>[0], "maintainers" | "pools">;
      storage?: KVStorage;
    } = {},
  ) {
    const storage = options.storage ?? memoryStorage();
    const source = fakeSecretSource({
      entries: { [REFERENCE]: RESOLVED, "fake://team/wrong": "a-wrong-secret-value", "fake://team/locked": "locked" },
    });
    tested.length = 0;
    const connecta = createTestConnecta({
      connectors: options.connectors ?? [single(), single("personal")],
      auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
      storage,
      publicUrl: BASE,
      vault: options.vault?.(storage) ?? encryptedCredentialVault(storage, TEST_VAULT_KEY),
      ...(options.sources !== undefined ? { secretSources: options.sources } : { secretSources: [source] }),
      ...options.access,
    });
    return { connecta, storage, source };
  }

  const put = (connecta: ReturnType<typeof createTestConnecta>, path: string, body: unknown) =>
    credentialRequest(connecta, path, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  it("saves a reference with verify skip without resolving it, and shows it without a masked value", async () => {
    const { connecta, source } = app();
    const saved = await put(connecta, "/ui/credentials/vaulted", {
      binding: { source: "fake", reference: REFERENCE },
      verify: "skip",
    });
    expect(saved.status).toBe(200);
    expect(JSON.stringify(await saved.json())).not.toContain("lastFour");
    expect(source.calls).toEqual([]);

    const data = (await (
      await fetchTestUiDetails(
        connecta,
        new Request(`${BASE}/ui/data`, { headers: { Authorization: "Bearer clerk-token" } }),
      )
    ).json()) as { connectors: Array<{ id: string; credential?: Record<string, unknown> }> };
    const card = data.connectors.find((connector) => connector.id === "vaulted")!.credential!;
    expect(card).toMatchObject({
      configured: true,
      testable: true,
      binding: { source: "fake", sourceTitle: "Fake store", reference: REFERENCE },
    });
    expect(card).not.toHaveProperty("lastFour");
    expect(source.calls).toEqual([]);
  });

  it("test-then-save resolves the candidate and tests the resolved value; a refusal stores nothing", async () => {
    const { connecta, source, storage } = app();
    const failed = await put(connecta, "/ui/credentials/vaulted", {
      binding: { source: "fake", reference: "fake://team/absent" },
      verify: "test",
    });
    expect(await failed.json()).toEqual({
      saved: false,
      failure: "source",
      message:
        'Secret source "Fake store" refused the reference bound to credential field "value". An operator must fix the entry or replace the reference.',
      retryable: false,
    });
    expect(await storage.list("")).not.toContain(credentialKeys.credential("vaulted"));

    const saved = await put(connecta, "/ui/credentials/vaulted", {
      binding: { source: "fake", reference: REFERENCE },
      verify: "test",
    });
    expect(await saved.json()).toMatchObject({ saved: true, verification: { outcome: "ok" } });
    expect(tested).toEqual([[RESOLVED, RESOLVED]]);
    expect(source.calls).toEqual(["fake://team/absent", REFERENCE]);
  });

  it("the Test route resolves the stored binding once and hands the test its value", async () => {
    const { connecta, source } = app();
    await put(connecta, "/ui/credentials/vaulted", {
      binding: { source: "fake", reference: REFERENCE },
      verify: "skip",
    });
    const response = await credentialRequest(connecta, "/ui/credentials/vaulted/test", { method: "POST" });
    expect(await response.json()).toEqual({ ok: true });
    expect(tested).toEqual([[RESOLVED, RESOLVED]]);
    expect(source.calls).toEqual([REFERENCE]);
  });

  it.each(["test", "skip"])(
    "refuses an unknown source, a malformed reference and one outside the allowlist at save (verify %s)",
    async (verify) => {
      const { connecta, source, storage } = app();
      for (const [binding, message, problem] of [
        [{ source: "missing", reference: REFERENCE }, /unknown secret source/, "secret_source_unknown"],
        [
          { source: "fake", reference: "not a reference" },
          /not valid for secret source "Fake store"/,
          "secret_reference_invalid",
        ],
        [{ source: "fake", reference: PRIVATE }, /does not allow that reference/, "secret_reference_not_allowed"],
        [{ source: "fake", reference: "fake://team/../private/crm" }, /not valid/, "secret_reference_invalid"],
        [{ source: "fake", reference: "fake://team/%2e%2e/private/crm" }, /not valid/, "secret_reference_invalid"],
        [{ source: "fake", reference: "  " }, /needs a reference/, "secret_reference_invalid"],
      ] as const) {
        const response = await put(connecta, "/ui/credentials/vaulted", { binding, verify });
        expect(response.status).toBe(400);
        const body = (await response.json()) as { error: string; problem: string };
        expect(body.error).toMatch(message);
        if (binding.reference.trim()) expect(body.error).not.toContain(binding.reference);
        expect(body.problem).toBe(problem);
      }
      expect(source.calls).toEqual([]);
      expect(await storage.list("")).not.toContain(credentialKeys.credential("vaulted"));
    },
  );

  it("the Test route reports a secret source's failure as the store's, not the vendor's, and records nothing", async () => {
    const { connecta, storage } = app();
    for (const [reference, message, retryable] of [
      ["fake://team/absent", /refused the reference bound to credential field "value"/, false],
      ["fake://team/locked", /is locked, so credential field "value" could not be read/, true],
    ] as const) {
      await put(connecta, "/ui/credentials/vaulted", { binding: { source: "fake", reference }, verify: "skip" });
      const before = await Promise.all((await storage.list("")).map((key) => storage.get(key)));
      const response = await credentialRequest(connecta, "/ui/credentials/vaulted/test", { method: "POST" });
      const answer = (await response.json()) as Record<string, unknown>;
      expect(answer).toMatchObject({
        ok: false,
        failure: "source",
        message: expect.stringMatching(message),
        retryable,
      });
      expect(JSON.stringify(answer)).not.toContain(reference);
      expect(await Promise.all((await storage.list("")).map((key) => storage.get(key)))).toEqual(before);
    }
    expect(tested).toEqual([]);
  });

  it.each([
    ["Test", "/ui/credentials/vaulted/test", "POST", undefined],
    [
      "Test and save",
      "/ui/credentials/vaulted",
      "PUT",
      { binding: { source: "fake", reference: "fake://team/slow" }, verify: "test" },
    ],
  ] as const)(
    "%s reports a source that outlives the probe deadline as the store's, retryable, and records nothing",
    async (_label, path, method, body) => {
      const source = fakeSecretSource({ timeoutMs: 120, entries: { "fake://team/slow": { hang: true } } });
      const storage = memoryStorage();
      const connecta = createTestConnecta({
        connectors: [single()],
        auth: [machineAuth(TOKEN), fakeClerkAuth(CLERK_OPTIONS)],
        storage,
        publicUrl: BASE,
        vault: encryptedCredentialVault(storage, TEST_VAULT_KEY),
        secretSources: [source],
        discovery: { probeTimeoutMs: 20 },
      });
      tested.length = 0;
      if (method === "POST") {
        await put(connecta, "/ui/credentials/vaulted", {
          binding: { source: "fake", reference: "fake://team/slow" },
          verify: "skip",
        });
      }
      const before = await Promise.all((await storage.list("")).map((key) => storage.get(key)));
      const response = await credentialRequest(
        connecta,
        path,
        body ? { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { method },
      );
      expect(await response.json()).toMatchObject({
        failure: "source",
        message: expect.stringMatching(/did not answer for credential field "value" before its deadline/),
        retryable: true,
      });
      expect(await Promise.all((await storage.list("")).map((key) => storage.get(key)))).toEqual(before);
      expect(tested).toEqual([]);
    },
  );

  it("the page shows a secret source's own reason, offering an unverified save only when it may pass", () => {
    const locked = 'Secret source "Fake store" is locked, so credential field "value" could not be read.';
    expect(credentialTestNotice("vaulted", { ok: false, failure: "source", message: locked }).message).toBe(locked);
    expect(credentialSaveTestNotice("vaulted", { failure: "source", message: locked, retryable: true }).message).toBe(
      `Not saved. ${locked} You can save it anyway, unverified.`,
    );
    expect(
      credentialSaveTestNotice("vaulted", { failure: "source", message: "Refused.", retryable: false }).message,
    ).toBe("Not saved. Refused.");
  });

  it("a custom test hook reading ctx.credential sees the candidate, resolved once, never the saved credential", async () => {
    const seen: unknown[] = [];
    const custom = connectorWith({
      id: "custom",
      kind: "api",
      description: "Custom",
      credential: { label: "API token" },
      testCredential: async (value, ctx) => {
        const read = await ctx.credential!.get();
        const again = await ctx.credential!.getAll();
        seen.push(read);
        return { ok: read === value && again?.value === value };
      },
    });
    const { connecta, source } = app({ connectors: [custom] });
    await put(connecta, "/ui/credentials/custom", { value: "old-saved-secret-1", verify: "skip" });
    const plain = await put(connecta, "/ui/credentials/custom", { value: "new-candidate-secret-2", verify: "test" });
    expect(await plain.json()).toMatchObject({ saved: true, verification: { outcome: "ok" } });
    const bound = await put(connecta, "/ui/credentials/custom", {
      binding: { source: "fake", reference: REFERENCE },
      verify: "test",
    });
    expect(await bound.json()).toMatchObject({ saved: true, verification: { outcome: "ok" } });
    expect(source.calls).toEqual([REFERENCE]);
    const stored = await credentialRequest(connecta, "/ui/credentials/custom/test", { method: "POST" });
    expect(await stored.json()).toEqual({ ok: true });
    expect(seen).toEqual(["new-candidate-secret-2", RESOLVED, RESOLVED]);
    expect(source.calls).toEqual([REFERENCE, REFERENCE]);
  });

  it("the Test route names a removed source's id to the operator while the agent's call stays generic", async () => {
    const { connecta: before, storage } = app();
    await put(before, "/ui/credentials/vaulted", { binding: { source: "fake", reference: REFERENCE }, verify: "skip" });
    const { connecta } = app({ storage, sources: [] });
    const response = await credentialRequest(connecta, "/ui/credentials/vaulted/test", { method: "POST" });
    const answer = (await response.json()) as Record<string, unknown>;
    expect(answer).toEqual({
      ok: false,
      failure: "source",
      message:
        'Credential field "value" is bound to secret source "fake", which this deployment does not configure. An operator must configure that source or replace the reference.',
      retryable: false,
    });
    expect(JSON.stringify(answer)).not.toContain(REFERENCE);
    expect(tested).toEqual([]);

    const { registry } = await boundRegistry({ sources: [] });
    const { error } = await call(registry);
    expect(error!.message).toMatch(/bound to a secret source this deployment does not configure/);
    expect(error!.message).not.toContain("fake");
  });

  it("the Test route refuses a personal credential's binding at resolution", async () => {
    class PersonalBindingVault extends CredentialVault {
      override async snapshot(connectorId: string, owner?: string) {
        const saved = await super.snapshot(connectorId, owner);
        return saved && connectorId === "notes"
          ? { ...saved, values: {}, bindings: { value: { source: "fake", reference: REFERENCE } } }
          : saved;
      }
    }
    const { connecta, source } = app({ vault: (storage) => new PersonalBindingVault(storage, TEST_VAULT_KEY) });
    expect((await put(connecta, "/ui/credentials/notes", { value: "personal-secret-1", verify: "skip" })).status).toBe(
      200,
    );
    const response = await credentialRequest(connecta, "/ui/credentials/notes/test", { method: "POST" });
    expect(await response.json()).toMatchObject({
      ok: false,
      failure: "source",
      message: expect.stringMatching(/personal credential cannot be read from a secret source/),
    });
    expect(source.calls).toEqual([]);
    expect(tested).toEqual([]);
  });

  it("INV-4: refuses a binding write from a signed-in person who is not a maintainer", async () => {
    const { connecta, source, storage } = app({
      access: { maintainers: ["user_maintainer"], pools: { team: { tools: ["vaulted"], members: ["user_123"] } } },
    });
    const response = await put(connecta, "/ui/credentials/vaulted", {
      binding: { source: "fake", reference: REFERENCE },
      verify: "skip",
    });
    expect(response.status).toBe(403);
    expect(source.calls).toEqual([]);
    expect(await storage.list("")).not.toContain(credentialKeys.credential("vaulted"));
  });

  it("refuses a reference on a personal credential", async () => {
    const { connecta } = app();
    const response = await put(connecta, "/ui/credentials/notes", {
      binding: { source: "fake", reference: REFERENCE },
      verify: "skip",
    });
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: string }).error).toMatch(/only on shared credentials/);
  });

  it("a vault without the optional members never offers references", async () => {
    const storage = memoryStorage();
    const inner = new CredentialVault(storage, TEST_VAULT_KEY);
    const plain: Vault = {
      get: (...args) => inner.get(...args),
      getAll: (...args) => inner.getAll(...args),
      metadata: (...args) => inner.metadata(...args),
      set: (...args) => inner.set(...args),
      setAll: (...args) => inner.setAll(...args),
      delete: (...args) => inner.delete(...args),
    };
    expect(offersReferences(plain)).toBe(false);
    const { connecta } = app({ vault: () => plain, sources: [] });
    const response = await put(connecta, "/ui/credentials/vaulted", {
      binding: { source: "fake", reference: REFERENCE },
      verify: "skip",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "this credential vault does not store secret references",
      problem: "secret_references_unsupported",
    });
    const data = await uiDetails(connecta);
    expect(data.connectors.find((connector) => connector.id === "vaulted")!.credential).not.toHaveProperty(
      "secretSources",
    );
  });

  const uiDetails = async (connecta: ReturnType<typeof createTestConnecta>) =>
    (await (
      await fetchTestUiDetails(
        connecta,
        new Request(`${BASE}/ui/data`, { headers: { Authorization: "Bearer clerk-token" } }),
      )
    ).json()) as { connectors: Array<{ id: string; credential?: Record<string, unknown> }> };

  it("offers a maintainer the configured sources on a shared credential's card only, without their allowlists", async () => {
    const { connecta, source } = app();
    const data = await uiDetails(connecta);
    const card = (id: string) => data.connectors.find((connector) => connector.id === id)?.credential;
    expect(card("vaulted")!.secretSources).toEqual([{ id: "fake", title: "Fake store", scheme: "fake" }]);
    expect(card("notes")).toBeDefined();
    expect(card("notes")).not.toHaveProperty("secretSources");
    expect(source.calls).toEqual([]);

    const none = await uiDetails(app({ sources: [] }).connecta);
    expect(none.connectors.find((connector) => connector.id === "vaulted")!.credential).not.toHaveProperty(
      "secretSources",
    );
  });
});
