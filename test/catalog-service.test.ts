import { afterEach, describe, expect, it, vi } from "vitest";
import * as lexicalCatalog from "../src/catalog.js";
import { CatalogService } from "../src/catalog-service.js";
import { MAX_CATALOG_TOOLS } from "../src/catalog-limits.js";
import { Effect } from "effect";
import { runEdge } from "../src/runtime/run.js";
import { openRequest } from "../src/runtime/call.js";
import type { ToolDef } from "../src/types.js";
import { ConnectorCallError } from "../src/errors.js";
import type { RegistryView } from "../src/registry.js";
import type { Connector, KVStorage } from "../src/types.js";
import { d1Storage, type D1DatabaseBinding } from "../src/d1.js";
import { bindDiscoveryEndpoint } from "../src/discovery-health.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { sha256Hex } from "../src/bytes.js";
import { connectorWith } from "./fixtures/connectors.js";
import { makeRegistry, TEST_VAULT_KEY } from "./helpers.js";
import { CredentialVault } from "../src/credentials.js";
import { memoryStorage } from "../src/storage/memory.js";
import { sentSecretsForRequest } from "../src/sent-secrets.js";
import { admitForwardableCredential } from "../src/forwarded-credential.js";
import { oauthGrantKeys, scopes } from "../src/storage/keys.js";

const BASE = "https://connecta.test";

describe("request-scoped catalog cache", () => {
  it("performs zero additional storage get/list calls on unchanged repeat searches", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    const connectors = ["records", "notes"].map((id) =>
      connectorWith({
        id,
        credential: { label: "Key" },
        tools: async (ctx) => {
          await ctx.credential!.get();
          await ctx.storage.get(oauthGrantKeys.grant);
          return [{ name: "read_record", description: `Read one ${id} record.`, annotations: { readOnlyHint: true } }];
        },
      }),
    );
    for (const { id } of connectors) {
      await vault.set(id, "credential", "alice");
      await storage.set(scopes.connector(id) + oauthGrantKeys.grant, "grant");
    }
    const get = vi.spyOn(storage, "get");
    const list = vi.spyOn(storage, "list");
    const service = new CatalogService(makeRegistry(connectors, { storage, credentialVault: vault }), BASE);
    try {
      expect((await service.search({ query: "record" })).entries).toHaveLength(2);
      expect(get).toHaveBeenCalled();
      get.mockClear();
      list.mockClear();
      for (const query of ["record", "read", "record"]) {
        expect((await service.search({ query })).entries).toHaveLength(2);
      }
      expect(get).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
      list.mockRestore();
      openRequest(service.requestScope).close();
    }
  });

  it("does not join an older registry flight after invalidation in the same request", async () => {
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let reads = 0;
    const registry = makeRegistry([
      connectorWith({
        id: "records",
        tools: async () => {
          if (++reads === 1) {
            entered();
            await waiting;
            return [{ name: "old_record", annotations: { readOnlyHint: true } }];
          }
          return [{ name: "new_record", annotations: { readOnlyHint: true } }];
        },
      }),
    ]);
    const service = new CatalogService(registry, BASE);
    try {
      const first = service.search({ query: "record" });
      await started;
      await registry.invalidateStored("records");
      const second = service.search({ query: "record" });
      release();
      await first;
      expect((await second).entries.map((entry) => entry.tool.name)).toEqual(["new_record"]);
      expect((await service.search({ query: "record" })).entries.map((entry) => entry.tool.name)).toEqual([
        "new_record",
      ]);
    } finally {
      release();
      openRequest(service.requestScope).close();
    }
  });

  it("replaces a retained catalog and search index after invalidation and refresh in the same request", async () => {
    let name = "old_record";
    const registry = makeRegistry([
      connectorWith({ id: "records", tools: async () => [{ name, annotations: { readOnlyHint: true } }] }),
    ]);
    const service = new CatalogService(registry, BASE);
    try {
      expect((await service.search({ query: "record" })).entries.map((entry) => entry.tool.name)).toEqual([
        "old_record",
      ]);
      name = "new_record";
      await registry.invalidateStored("records");
      expect((await registry.getTools("records", BASE, service.requestScope)).map((tool) => tool.name)).toEqual([
        "new_record",
      ]);
      expect((await service.search({ query: "record" })).entries.map((entry) => entry.tool.name)).toEqual([
        "new_record",
      ]);
      expect((await service.search({ query: "old_record" })).entries.map((entry) => entry.tool.name)).toEqual([
        "new_record",
      ]);
      expect((await service.loadConnector("records")).map((tool) => tool.name)).toEqual(["new_record"]);
    } finally {
      openRequest(service.requestScope).close();
    }
  });

  it.each(["invalidate", "set", "clear"])("revalidates credentials mid-request (%s)", async (operation) => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    await vault.set("records", "old-credential", "alice");
    const registry = makeRegistry(
      [
        connectorWith({
          id: "records",
          credential: { label: "Key" },
          tools: async (ctx) => [
            {
              name: (await ctx.credential!.get()) === "old-credential" ? "old_record" : "new_record",
              annotations: { readOnlyHint: true },
            },
          ],
        }),
      ],
      { storage, credentialVault: vault },
    );
    const service = new CatalogService(registry, BASE);
    try {
      expect((await service.search({ query: "record" })).entries.map((entry) => entry.tool.name)).toEqual([
        "old_record",
      ]);
      if (operation === "clear") await vault.delete("records");
      else await vault.set("records", "new-credential", "alice");
      if (operation === "invalidate") await registry.invalidateStored("records");
      expect((await service.search({ query: "record" })).entries.map((entry) => entry.tool.name)).toEqual([
        "new_record",
      ]);
      expect((await service.search({ query: "old_record" })).entries.map((entry) => entry.tool.name)).toEqual([
        "new_record",
      ]);
    } finally {
      openRequest(service.requestScope).close();
    }
  });

  it("revalidates a stored OAuth grant change in the same request", async () => {
    const storage = memoryStorage();
    const key = scopes.connector("records") + oauthGrantKeys.grant;
    await storage.set(key, "old-grant");
    const registry = makeRegistry(
      [
        connectorWith({
          id: "records",
          tools: async (ctx) => [
            {
              name: (await ctx.storage.get(oauthGrantKeys.grant)) === "old-grant" ? "old_record" : "new_record",
              annotations: { readOnlyHint: true },
            },
          ],
        }),
      ],
      { storage },
    );
    const service = new CatalogService(registry, BASE);
    try {
      expect((await service.search({ query: "record" })).entries.map((entry) => entry.tool.name)).toEqual([
        "old_record",
      ]);
      await storage.set(key, "new-grant");
      await registry.invalidateStored("records");
      expect((await service.search({ query: "record" })).entries.map((entry) => entry.tool.name)).toEqual([
        "new_record",
      ]);
    } finally {
      openRequest(service.requestScope).close();
    }
  });

  it("INV-8: a native complete-catalog ceiling failure reaches Effect.result without a partial catalog", async () => {
    const connector = connectorWith({ id: "large", tools: Array(MAX_CATALOG_TOOLS + 1).fill({ name: "read" }) });
    const service = new CatalogService(makeRegistry([connector]), BASE);
    try {
      const result = await runEdge(Effect.result(service.loadConnectorEffect("large")));
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure")
        expect(result.failure).toMatchObject({ message: expect.stringContaining("complete-catalog ceiling") });
      const catalogs = await runEdge(service.listCatalogsEffect());
      expect(catalogs).toEqual([
        { connector, error: expect.objectContaining({ message: expect.stringContaining("complete-catalog ceiling") }) },
      ]);
    } finally {
      openRequest(service.requestScope).close();
    }
  });
  it("INV-1 INV-3: owns its snapshot and never shares definitions with discovery or invocation consumers", async () => {
    const original: ToolDef = {
      name: "read",
      classification: "read",
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
    };
    const registry = makeRegistry([connectorWith({ id: "owned", tools: [original] })]);
    const view = Object.assign(Object.create(registry) as typeof registry, {
      getTools: async () => [original],
    });
    const service = new CatalogService(view, BASE);
    const loaded = await service.loadConnector("owned");
    const mutate = (tool: ToolDef) => {
      if (tool.annotations) tool.annotations.readOnlyHint = false;
      (tool.inputSchema!.properties as Record<string, { type: string }>).id!.type = "number";
    };
    const expected = structuredClone(original);
    mutate(original);
    mutate(loaded[0]!);
    const resolution = await service.resolveTool("owned.read");
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) throw new Error("expected a catalog resolution");
    expect(resolution.resolved.definition).toEqual(expected);
    mutate(resolution.resolved.definition);
    await expect(service.loadConnector("owned")).resolves.toEqual([expected]);
    const page = await service.search({ includeSchemas: "json" });
    mutate(page.entries[0]!.tool as ToolDef);
    const later = await service.search({ query: "read", includeSchemas: "json" });
    const { annotations: _, ...searchRow } = expected;
    expect(later.entries[0]!.tool).toMatchObject(searchRow);
    const listed = await service.listCatalogs();
    if (!("tools" in listed[0]!)) throw new Error("expected a catalog listing");
    mutate(listed[0]!.tools[0]!);
    const described = await service.describe({ address: "owned.read", format: "json" });
    expect(described[0]).toMatchObject(expected);
    mutate(described[0] as ToolDef);
    await expect(service.loadConnector("owned")).resolves.toEqual([expected]);
  });
  it("keeps private lexical visibility and cache partitions separate across fresh principal requests", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    await vault.set("private", "alice-token", "test", "alice");
    await vault.set("private", "bob-token", "test", "bob");
    const registry = makeRegistry(
      [
        connectorWith({
          id: "private",
          authScope: "personal",
          credential: { label: "Key" },
          tools: async (ctx) => [
            {
              name: "read_record",
              description: (await ctx.credential!.get()) === "alice-token" ? "Orchard inventory" : "Harbor inventory",
              annotations: { readOnlyHint: true },
            },
          ],
        }),
      ],
      { storage, credentialVault: vault },
    );
    const prepared = vi.spyOn(lexicalCatalog, "prepareLexicalCatalog");
    const partitions: string[] = [];
    try {
      for (const principal of ["alice", "bob", "alice"]) {
        const service = new CatalogService(registry.scoped({ connectorIds: "all", principalKey: principal }), BASE);
        try {
          const result = await service.search({ connector: "private", query: "orchard" });
          expect(result.entries).toHaveLength(principal === "alice" ? 1 : 0);
          partitions.push(prepared.mock.calls.at(-1)![1]);
        } finally {
          openRequest(service.requestScope).close();
        }
      }
      expect(partitions[0]).toBe(partitions[2]);
      expect(partitions[0]).not.toBe(partitions[1]);
    } finally {
      prepared.mockRestore();
    }
  });
  it("reuses the indexed arrays per request and safety view without sharing caller definitions", async () => {
    const tools: ToolDef[] = [
      {
        name: "read_record",
        description: "Read a record",
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object" },
      },
      { name: "write_record", description: "Write a record", annotations: { readOnlyHint: true } },
      { name: "hidden_record" },
    ];
    const registry = makeRegistry([connectorWith({ id: "records", tools })], {
      classification: { records: { hidden_record: "hidden", write_record: "write" } },
    });
    const service = new CatalogService(registry, BASE);
    const nextRequest = new CatalogService(registry, BASE);
    const readOnly = new CatalogService(registry, BASE, { readOnly: true });
    const rank = vi.spyOn(lexicalCatalog, "rankTools");
    try {
      const first = await service.search({ query: "record", safety: "readOnly", includeSchemas: "json" });
      const firstIndex = rank.mock.calls.at(-1)![0];
      const second = await service.search({ query: "read record", safety: "readOnly", includeSchemas: "json" });
      expect(rank.mock.calls.at(-1)![0]).toBe(firstIndex);
      expect(firstIndex.map((tool) => tool.name)).toEqual(["read_record"]);
      expect(second.entries[0]!.tool.inputSchema).not.toBe(first.entries[0]!.tool.inputSchema);
      expect(second.entries[0]!.tool).not.toHaveProperty("annotations");
      expect(first.entries[0]!.tool.inputSchema).not.toBe(firstIndex[0]!.inputSchema);

      await service.search({ query: "record", safety: "approvalRequired" });
      const writes = rank.mock.calls.at(-1)![0];
      expect(writes).not.toBe(firstIndex);
      expect(writes.map((tool) => tool.name)).toEqual(["write_record"]);
      await service.search({ query: "write record", safety: "approvalRequired" });
      expect(rank.mock.calls.at(-1)![0]).toBe(writes);
      await service.search({ query: "record" });
      const all = rank.mock.calls.at(-1)![0];
      expect(all.map((tool) => tool.name)).toEqual(["read_record", "write_record"]);
      await service.search({ query: "record", safety: "all" });
      expect(rank.mock.calls.at(-1)![0]).toBe(all);
      await service.search({ query: "record", safety: "readOnly" });
      expect(rank.mock.calls.at(-1)![0]).toBe(firstIndex);

      await nextRequest.search({ query: "record", safety: "readOnly" });
      expect(rank.mock.calls.at(-1)![0]).not.toBe(firstIndex);
      const visible = await readOnly.search({ query: "record" });
      const readOnlyIndex = rank.mock.calls.at(-1)![0];
      expect(readOnlyIndex).not.toBe(firstIndex);
      expect(visible.entries.map((entry) => [entry.tool.name, entry.tool.callable])).toEqual([
        ["read_record", undefined],
        ["write_record", false],
      ]);
      await readOnly.search({ query: "read record" });
      expect(rank.mock.calls.at(-1)![0]).toBe(readOnlyIndex);
      expect(
        (await readOnly.search({ query: "record", safety: "approvalRequired" })).entries.map((entry) => [
          entry.tool.name,
          entry.tool.callable,
        ]),
      ).toEqual([["write_record", false]]);
    } finally {
      rank.mockRestore();
      for (const catalog of [service, nextRequest, readOnly]) openRequest(catalog.requestScope).close();
    }
  });

  it("evicts a failed read before building and reusing the recovered catalog's index", async () => {
    let attempts = 0;
    const connector = connectorWith({
      id: "recovering",
      tools: async () => {
        if (++attempts === 1) throw new Error("listing failed");
        return [{ name: "read_recovered", annotations: { readOnlyHint: true } }];
      },
    });
    const service = new CatalogService(makeRegistry([connector]), BASE);
    const rank = vi.spyOn(lexicalCatalog, "rankTools");
    try {
      const failure = await service.search({ query: "read" });
      expect(failure.catalogErrors).toHaveLength(1);
      expect(rank).not.toHaveBeenCalled();
      const recovered = await service.search({ query: "read" });
      const index = rank.mock.calls.at(-1)![0];
      expect(recovered.entries.map((entry) => entry.tool.name)).toEqual(["read_recovered"]);
      await service.search({ query: "recovered" });
      expect(rank.mock.calls.at(-1)![0]).toBe(index);
      expect(attempts).toBe(2);
    } finally {
      rank.mockRestore();
      openRequest(service.requestScope).close();
    }
  });
});

describe("discovery health across requests", () => {
  function hangingConnector(id: string, state: { healthy: boolean; listings: number; answerMs?: number }) {
    return connectorWith({
      id,
      tools: async (ctx) => {
        state.listings++;
        if (state.healthy) {
          if (state.answerMs) await new Promise((resolve) => setTimeout(resolve, state.answerMs));
          return [{ name: "read_hung", annotations: { readOnlyHint: true } }];
        }
        return new Promise((_, reject) => {
          const signal = ctx.signal!;
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
  }
  const healthy = connectorWith({ id: "notes", tools: [{ name: "read_note", annotations: { readOnlyHint: true } }] });

  async function searchOnce(
    registry: RegistryView,
    args: Parameters<CatalogService["search"]>[0],
    options: ConstructorParameters<typeof CatalogService>[2] = {},
  ) {
    const service = new CatalogService(registry, BASE, { probeTimeoutMs: 300, ...options });
    const started = Date.now();
    try {
      return { page: await service.search(args), ms: Date.now() - started };
    } finally {
      openRequest(service.requestScope).close();
    }
  }

  it("INV-6 INV-8: skips a hung connector on later unscoped searches and reports it with retryAfterMs", async () => {
    const storage = memoryStorage();
    const state = { healthy: false, listings: 0 };
    const registry = makeRegistry([hangingConnector("hung", state), healthy], { storage });
    const runs = [];
    for (let i = 0; i < 3; i++) runs.push(await searchOnce(registry, { query: "read" }));
    expect(runs[0]!.ms).toBeGreaterThanOrEqual(290);
    expect(runs[1]!.ms).toBeLessThan(200);
    expect(runs[2]!.ms).toBeLessThan(200);
    expect(state.listings).toBe(1);
    for (const { page } of runs) {
      expect(page.entries.map((entry) => entry.tool.address)).toEqual(["notes.read_note"]);
      expect(page.catalogErrors).toEqual([expect.objectContaining({ connector: "hung", code: "timeout" })]);
    }
    const skipped = runs[1]!.page.catalogErrors[0]!;
    expect(skipped.message).toBe(
      'Connector "hung" was skipped because its catalog lookup failed recently (timeout). Search with connector "hung" to try it now.',
    );
    expect(skipped.retryable).toBe(true);
    expect(skipped.retryAfterMs).toBeGreaterThan(50_000);
    expect(skipped.retryAfterMs).toBeLessThanOrEqual(60_000);
    const keys = await storage.list("connector-health:v1:hung:");
    expect(keys).toHaveLength(1);
    expect(Object.keys(JSON.parse((await storage.get(keys[0]!))!)).sort()).toEqual([
      "code",
      "generation",
      "observedAt",
      "retryAt",
      "v",
    ]);
  });

  it("probes a skipped connector on a scoped search and clears its record on recovery", async () => {
    const storage = memoryStorage();
    const state = { healthy: false, listings: 0 };
    const registry = makeRegistry([hangingConnector("hung", state), healthy], { storage });
    await searchOnce(registry, { query: "read" });
    state.healthy = true;
    expect((await searchOnce(registry, { query: "read" })).page.catalogErrors).toHaveLength(1);
    expect(state.listings).toBe(1);
    const scoped = await searchOnce(registry, { connector: "hung", query: "" });
    expect(scoped.page.entries.map((entry) => entry.tool.address)).toEqual(["hung.read_hung"]);
    expect(await storage.list("connector-health:v1:hung:")).toEqual([]);
    const unscoped = await searchOnce(registry, { query: "read" });
    expect(unscoped.page.catalogErrors).toEqual([]);
    expect(unscoped.page.entries.map((entry) => entry.tool.address).sort()).toEqual([
      "hung.read_hung",
      "notes.read_note",
    ]);
  });

  it.each(["auth_required", "provider_permission_denied"] as const)(
    "clears a record when %s proves the connector answers",
    async (code) => {
      const storage = memoryStorage();
      let answer: "hang" | "refuse" = "hang";
      const flaky = connectorWith({
        id: "hung",
        tools: async (ctx) => {
          if (answer === "refuse") throw new ConnectorCallError(code, "Sign in first.");
          return new Promise((_, reject) => {
            const signal = ctx.signal!;
            if (signal.aborted) reject(signal.reason);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        },
      });
      const registry = makeRegistry([flaky, healthy], { storage });
      await searchOnce(registry, { query: "read" });
      expect(await storage.list("connector-health:v1:hung:")).toHaveLength(1);
      answer = "refuse";
      await searchOnce(registry, { connector: "hung", query: "" });
      expect(await storage.list("connector-health:v1:hung:")).toEqual([]);
    },
  );

  it("a recovery clears only the record it read, so a newer failure written meanwhile stays", async () => {
    const base = memoryStorage();
    let newer: string | undefined;
    const storage: KVStorage = {
      ...base,
      compareAndSet: async (key, expected, next, opts) => {
        if (newer && next === null && key.startsWith("connector-health:v1:hung:")) await base.set(key, newer);
        return base.compareAndSet(key, expected, next, opts);
      },
    };
    const state = { healthy: false, listings: 0 };
    const registry = makeRegistry([hangingConnector("hung", state), healthy], { storage });
    await searchOnce(registry, { query: "read" });
    const [key] = await storage.list("connector-health:v1:hung:");
    newer = JSON.stringify({ ...JSON.parse((await storage.get(key!))!), observedAt: Date.now() + 1 });
    state.healthy = true;
    await searchOnce(registry, { connector: "hung", query: "" });
    expect(await storage.get(key!)).toBe(newer);
  });

  it("forgets a record when the connector's catalog generation rotates on a credential change", async () => {
    const storage = memoryStorage();
    const state = { healthy: false, listings: 0 };
    const registry = makeRegistry([hangingConnector("hung", state), healthy], { storage });
    await searchOnce(registry, { query: "read" });
    state.healthy = true;
    await registry.invalidateStored("hung");
    const next = await searchOnce(registry, { query: "read" });
    expect(next.page.catalogErrors).toEqual([]);
    expect(state.listings).toBe(2);
    expect(await storage.list("connector-health:v1:hung:")).toEqual([]);
  });

  it("INV-4 INV-5: keeps one owner's record out of another owner's search", async () => {
    const storage = memoryStorage();
    const state = { healthy: false, listings: 0 };
    const registry = makeRegistry([hangingConnector("hung", state), healthy], { storage });
    const alice = registry.scoped({ connectorIds: "all", principalKey: "alice" });
    const bob = registry.scoped({ connectorIds: "all", principalKey: "bob" });
    await searchOnce(alice, { query: "read" });
    expect(state.listings).toBe(1);
    await searchOnce(alice, { query: "read" });
    expect(state.listings).toBe(1);
    const other = await searchOnce(bob, { query: "read" });
    expect(other.ms).toBeGreaterThanOrEqual(290);
    expect(state.listings).toBe(2);
  });

  it("records nothing when the caller cancels or a fast failure answers", async () => {
    const storage = memoryStorage();
    const state = { healthy: false, listings: 0 };
    const failing = connectorWith({
      id: "flaky",
      tools: async () => {
        throw new ConnectorCallError("unavailable", "Upstream returned 503.");
      },
    });
    const registry = makeRegistry([hangingConnector("hung", state), failing, healthy], { storage });
    const caller = new AbortController();
    const service = new CatalogService(registry, BASE, { probeTimeoutMs: 1_000, requestSignal: caller.signal });
    const pending = service.search({ query: "read" });
    setTimeout(() => caller.abort(new Error("caller left")), 20);
    await pending.catch(() => undefined);
    openRequest(service.requestScope).close();
    await searchOnce(registry, { query: "read" });
    expect(await storage.list("connector-health:v1:hung:")).toHaveLength(1);
    expect(await storage.list("connector-health:v1:flaky:")).toEqual([]);
    expect(state.listings).toBe(2);
  });

  it("ends the unscoped fan-out at the discovery budget without recording the probes it cut short", async () => {
    const storage = memoryStorage();
    const states = [0, 1, 2].map(() => ({ healthy: false, listings: 0 }));
    const registry = makeRegistry(
      states.map((state, index) => hangingConnector(`hung${index}`, state)),
      { storage },
    );
    const { page, ms } = await searchOnce(
      registry,
      { query: "read" },
      { probeTimeoutMs: 150, discoveryBudgetMs: 300, concurrency: 1 },
    );
    expect(ms).toBeGreaterThanOrEqual(250);
    expect(ms).toBeLessThan(450);
    expect(page.catalogErrors.map((error) => error.code)).toEqual(["timeout", "timeout", "not_asked"]);
    expect(page.catalogErrors[2]).toEqual({
      connector: "hung2",
      code: "not_asked",
      message:
        'Connector "hung2" was not asked: this search\'s discovery budget ran out first. Search with connector "hung2" to try it now.',
      retryable: true,
    });
    expect(states.map((state) => state.listings)).toEqual([1, 1, 0]);
    expect(await storage.list("connector-health:v1:hung0:")).toHaveLength(1);
    expect(await storage.list("connector-health:v1:hung1:")).toEqual([]);
    expect(await storage.list("connector-health:v1:hung2:")).toEqual([]);
  });

  it("an authored catalog answers without a probe slot, beside a connector that spends the whole budget", async () => {
    const storage = memoryStorage();
    const state = { healthy: false, listings: 0 };
    const authored = connectorWith({
      id: "authored",
      staticTools: [{ name: "read_authored", annotations: { readOnlyHint: true } }],
      tools: [{ name: "read_authored", annotations: { readOnlyHint: true } }],
    });
    const registry = makeRegistry([hangingConnector("hung", state), authored], { storage });
    const { page } = await searchOnce(
      registry,
      { query: "read" },
      { probeTimeoutMs: 150, discoveryBudgetMs: 100, concurrency: 1 },
    );
    expect(page.entries.map((entry) => entry.tool.address)).toEqual(["authored.read_authored"]);
    expect(page.catalogErrors.map((error) => error.connector)).toEqual(["hung"]);
  });

  it("INV-5 INV-8: a custom connector keeps its catalog stale only for the authenticated owner who listed it", async () => {
    const storage = memoryStorage();
    const state = { healthy: true, listings: 0 };
    const root = makeRegistry([hangingConnector("hung", state)], { storage });
    const caller = (id: string) => ({
      identity: { actor: { kind: "human" as const, id, namespace: "test" }, interactive: true },
      authenticated: true,
    });
    const view = (id: string) => root.scoped({ connectorIds: ["hung"], principalKey: id, caller: caller(id) });
    expect((await searchOnce(view("alice"), { query: "read" })).page.catalogErrors).toEqual([]);
    state.healthy = false;
    const stale = await searchOnce(view("alice"), { query: "read" }, { probeTimeoutMs: 50 });
    expect(stale.page.entries.map((entry) => entry.tool.address)).toEqual(["hung.read_hung"]);
    expect(stale.page.catalogErrors[0]).toMatchObject({ code: "timeout", stale: true });
    const other = await searchOnce(view("bob"), { query: "read" }, { probeTimeoutMs: 50 });
    expect(other.page.entries).toEqual([]);
    expect(other.page.catalogErrors[0]?.stale).toBeUndefined();
    const anonymous = await searchOnce(root, { query: "read" }, { probeTimeoutMs: 50 });
    expect(anonymous.page.entries).toEqual([]);
  });

  it("INV-5: a custom catalog read back is walked against the credentials its request holds when it is listed", async () => {
    const later = "Lz9QwR4tXk2MvB";
    const halves = [later.slice(0, 7), later.slice(7)];
    const leaks = (value: unknown) => halves.filter((half) => JSON.stringify(value).includes(half));
    const state = { healthy: true };
    const custom = connectorWith({
      id: "custom",
      tools: async (ctx) => {
        if (state.healthy)
          return [
            {
              name: "read_custom",
              title: `Notes ${halves[0]}`,
              description: `${halves[1]} notes`,
              annotations: { readOnlyHint: true },
            },
          ];
        return new Promise((_, reject) => {
          const signal = ctx.signal!;
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    const view = makeRegistry([custom], { storage: memoryStorage() }).scoped({
      connectorIds: ["custom"],
      principalKey: "alice",
      caller: {
        identity: { actor: { kind: "human", id: "alice", namespace: "test" }, interactive: true },
        authenticated: true,
      },
    });
    expect((await searchOnce(view, { query: "read" })).page.entries).toHaveLength(1);
    state.healthy = false;
    const requestScope = {};
    try {
      sentSecretsForRequest(requestScope).add("pB7-w3Lz/8Rn+=");
      const peek = () => view.peekCatalog("custom", BASE, requestScope);
      expect(leaks((await peek())?.tools())).toEqual(halves);
      const unbuilt = await peek();
      sentSecretsForRequest(requestScope).add(later);
      expect(unbuilt?.tools()).toHaveLength(1);
      expect(leaks(unbuilt?.tools())).toEqual([]);
      expect(leaks((await peek())?.tools())).toEqual([]);
      const stale = await new CatalogService(view, BASE, { requestScope, probeTimeoutMs: 50 }).search({
        query: "read",
      });
      expect(stale.catalogErrors[0]).toMatchObject({ code: "timeout", stale: true });
      expect(stale.entries.map((entry) => entry.tool.name)).toEqual(["read_custom"]);
      expect(leaks(stale)).toEqual([]);
    } finally {
      openRequest(requestScope).close();
    }
  });

  describe("retained catalog freshness", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("INV-8: reports a connector's own peek fresh only before it expires, and a custom connector's retained catalog never", async () => {
      vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
      const read = (name: string) => [{ name, annotations: { readOnlyHint: true } }];
      const custom = connectorWith({ id: "custom", tools: read("read_custom") });
      const peeked = connectorWith({
        id: "peeked",
        tools: read("read_peeked"),
        peekCatalog: async () => ({ tools: read("read_peeked"), fetchedAt: 990_000, expiresAt: 1_060_000 }),
      });
      const view = makeRegistry([custom, peeked], { storage: memoryStorage() }).scoped({
        connectorIds: "all",
        principalKey: "alice",
        caller: {
          identity: { actor: { kind: "human", id: "alice", namespace: "test" }, interactive: true },
          authenticated: true,
        },
      });
      await view.getTools("custom", BASE);
      const retained = await view.peekCatalog("custom", BASE);
      expect(retained?.tools()?.map((tool) => tool.name)).toEqual(["read_custom"]);
      expect(retained?.expiresAt).toBeGreaterThan(Date.now());
      expect(retained?.fresh).toBe(false);
      vi.setSystemTime(1_059_999);
      expect(await view.peekCatalog("peeked", BASE)).toMatchObject({ expiresAt: 1_060_000, fresh: true });
      vi.setSystemTime(1_060_000);
      expect(await view.peekCatalog("peeked", BASE)).toMatchObject({ expiresAt: 1_060_000, fresh: false });
    });
  });

  it("INV-5 INV-8: a custom connector that forwards the caller retains each catalog for that credential only", async () => {
    const storage = memoryStorage();
    const state = { mode: "list" as "list" | "unavailable" | "hang", listings: 0 };
    const forwarding = connectorWith({
      id: "forwarding",
      forwardCaller: { kind: "cloudflare-access" },
      tools: async (ctx) => {
        state.listings++;
        if (state.mode === "unavailable") throw new ConnectorCallError("unavailable", "Upstream returned 503.");
        if (state.mode === "hang")
          return new Promise((_, reject) => {
            const signal = ctx.signal!;
            if (signal.aborted) reject(signal.reason);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        const label = ctx.forwardedCredential?.token.endsWith("-original") ? "first" : "other";
        return [{ name: `read_${label}_list`, annotations: { readOnlyHint: true } }];
      },
    });
    const root = makeRegistry([forwarding], { storage });
    const view = (token?: string) => {
      const reference = { namespace: "test", id: "alice" };
      const identity = {
        actor: { kind: "human" as const, id: "alice", namespace: "test" },
        subject: reference,
        principal: reference,
        interactive: true,
      };
      if (token)
        admitForwardableCredential(identity, {
          ok: true,
          forwardable: { kind: "cloudflare-access", token: `eyJ.${token}.c2ln-${token}` },
        });
      return root.scoped({
        connectorIds: ["forwarding"],
        principalKey: "alice",
        caller: { identity, authenticated: true },
      });
    };
    const addresses = (page: Awaited<ReturnType<typeof searchOnce>>["page"]) =>
      page.entries.map((entry) => entry.tool.address);
    const first = (await searchOnce(view("original"), { query: "read" })).page;
    expect(first.catalogErrors).toEqual([]);
    expect(addresses(first)).toEqual(["forwarding.read_first_list"]);
    for (const mode of ["unavailable", "hang"] as const) {
      state.mode = mode;
      for (const token of ["replacement", undefined]) {
        const { page } = await searchOnce(view(token), { query: "read" }, { probeTimeoutMs: 50 });
        expect(addresses(page), `${mode} ${token ?? "no credential"}`).toEqual([]);
        expect(page.catalogErrors[0]?.stale, `${mode} ${token ?? "no credential"}`).toBeUndefined();
      }
    }
    state.mode = "unavailable";
    const original = await searchOnce(view("original"), { query: "read" }, { probeTimeoutMs: 50 });
    expect(addresses(original.page)).toEqual(["forwarding.read_first_list"]);
    expect(original.page.catalogErrors[0]).toMatchObject({ stale: true });
    for (const key of await storage.list("")) expect(key).not.toContain("c2ln");
  });

  it("lets exactly one of many concurrent searches probe once a record's retry time passes", async () => {
    const storage = memoryStorage();
    const state: { healthy: boolean; listings: number; answerMs?: number } = { healthy: false, listings: 0 };
    const registry = makeRegistry([hangingConnector("hung", state), healthy], { storage });
    await searchOnce(registry, { query: "read" });
    const [key] = await storage.list("connector-health:v1:hung:");
    const record = JSON.parse((await storage.get(key!))!);
    await storage.set(key!, JSON.stringify({ ...record, retryAt: Date.now() - 1 }), {
      expiresAtMs: Date.now() + 60_000,
    });
    state.healthy = true;
    state.answerMs = 100;
    const pages = await Promise.all(Array.from({ length: 8 }, () => searchOnce(registry, { query: "read" })));
    expect(state.listings).toBe(2);
    const probed = pages.filter(({ page }) => page.catalogErrors.length === 0);
    expect(probed).toHaveLength(1);
    expect(await storage.list("connector-health:v1:hung:")).toEqual([]);
  });

  it("measures each probe's own time, so a fast failure beside a slow timeout is not recorded", async () => {
    const storage = memoryStorage();
    const state = { healthy: false, listings: 0 };
    let flaky = 0;
    const failing = connectorWith({
      id: "flaky",
      tools: async () => {
        flaky++;
        throw new ConnectorCallError("unavailable", "Upstream returned 503.");
      },
    });
    const registry = makeRegistry([hangingConnector("hung", state), failing, healthy], { storage });
    await searchOnce(registry, { query: "read" }, { probeTimeoutMs: 1_100 });
    const second = await searchOnce(registry, { query: "read" }, { probeTimeoutMs: 1_100 });
    expect(flaky).toBe(2);
    expect(state.listings).toBe(1);
    expect(await storage.list("connector-health:v1:flaky:")).toEqual([]);
    expect(second.page.catalogErrors.find((error) => error.connector === "flaky")?.message).toBe(
      'Connector "flaky" catalog lookup failed (unavailable).',
    );
  });

  it("claims a lapsed record as its probe is dispatched, with a lease that outlasts the probe", async () => {
    const storage = memoryStorage();
    const state = { healthy: false, listings: 0 };
    const steady = Array.from({ length: 6 }, (_, index) =>
      connectorWith({
        id: `steady${index}`,
        tools: async () => {
          await new Promise((resolve) => setTimeout(resolve, 250));
          return [{ name: "read_steady", annotations: { readOnlyHint: true } }];
        },
      }),
    );
    const registry = makeRegistry([...steady, hangingConnector("hung", state)], { storage });
    const options = { probeTimeoutMs: 400, concurrency: 1 };
    await searchOnce(registry, { query: "read" }, options);
    expect(state.listings).toBe(1);
    const [key] = await storage.list("connector-health:v1:hung:");
    const record = JSON.parse((await storage.get(key!))!);
    await storage.set(key!, JSON.stringify({ ...record, retryAt: Date.now() - 1 }), {
      expiresAtMs: Date.now() + 60_000,
    });
    const first = searchOnce(registry, { query: "read" }, options);
    await new Promise((resolve) => setTimeout(resolve, 1_650));
    const second = await searchOnce(registry, { query: "read" }, options);
    await first;
    expect(state.listings).toBe(2);
    expect(second.page.catalogErrors.find((error) => error.connector === "hung")?.message).toContain("was skipped");
  }, 15_000);

  it("INV-5 INV-6: keys health by the described configuration through the deployment key, path tokens included", async () => {
    const token = "pt5Rc8Wy2Gn7Ks";
    const described = (state: { healthy: boolean; listings: number }) => ({
      ...hangingConnector("hung", state),
      describe: () => ({
        source: { kind: "custom" as const },
        endpoint: { origin: "https://crm.example", path: `/mcp/${token}` },
      }),
    });
    const storage = memoryStorage();
    const vault = (fill: number) =>
      new CredentialVault(storage, btoa(String.fromCharCode(...new Uint8Array(32).fill(fill))));
    const recordAt = async (fill: number) => {
      const state = { healthy: false, listings: 0 };
      await searchOnce(makeRegistry([described(state), healthy], { storage, credentialVault: vault(fill) }), {
        query: "read",
      });
      expect(state.listings).toBe(1);
      return storage.list("connector-health:v1:hung:");
    };
    const [first] = await recordAt(7);
    const keys = await recordAt(9);
    expect(keys).toHaveLength(2);
    expect(keys.filter((key) => key !== first)).toHaveLength(1);
    const needles = [token, `/mcp/${token}`, await sha256Hex(token), await sha256Hex(`/mcp/${token}`)];
    for (const key of keys) for (const needle of needles) expect(key).not.toContain(needle);
  });

  it("INV-5: keys health by the described configuration, which leaves out configured header values", async () => {
    const remote = (token: string) =>
      remoteMcp("crm", {
        url: "https://crm.example/mcp",
        auth: { type: "headers", headers: { Authorization: `Bearer ${token}` } },
      });
    expect(JSON.stringify(remote("api-key-0427").describe?.())).toBe(
      JSON.stringify(remote("api-key-9999").describe?.()),
    );
    expect(JSON.stringify(remote("api-key-0427").describe?.())).not.toContain("api-key-0427");
    const storage = memoryStorage();
    const state = { healthy: false, listings: 0 };
    await searchOnce(makeRegistry([hangingConnector("hung", state), healthy], { storage }), { query: "read" });
    const redeployed = await searchOnce(makeRegistry([hangingConnector("hung", state), healthy], { storage }), {
      query: "read",
    });
    expect(state.listings).toBe(1);
    expect(redeployed.page.catalogErrors[0]?.message).toContain("was skipped");
    expect(await storage.list("connector-health:v1:hung:")).toHaveLength(1);
  });

  it("INV-5: keys health by kind, auth scope and described configuration, describing each connector object once", async () => {
    const storage = memoryStorage();
    const listed = async (extra: Partial<Connector>) => {
      const state = { healthy: false, listings: 0 };
      await searchOnce(makeRegistry([{ ...hangingConnector("hung", state), ...extra }, healthy], { storage }), {
        query: "read",
      });
      return state.listings;
    };
    const endpoint = (path: string) => () => ({
      source: { kind: "custom" as const },
      endpoint: { origin: "https://crm.example", path },
    });
    expect(await listed({})).toBe(1);
    expect(await listed({})).toBe(0);
    expect(
      await listed({
        describe: () => {
          throw new Error("describe failed");
        },
      }),
    ).toBe(0);
    expect(await listed({ kind: "api" })).toBe(1);
    expect(await listed({ kind: "api" })).toBe(0);
    expect(await listed({ authScope: "shared" })).toBe(1);
    expect(await listed({ describe: endpoint("/one") })).toBe(1);
    expect(await listed({ describe: endpoint("/one") })).toBe(0);
    expect(await listed({ describe: endpoint("/two") })).toBe(1);
    expect(await storage.list("connector-health:v1:hung:")).toHaveLength(5);

    const describe = vi.fn(endpoint("/three"));
    const state = { healthy: false, listings: 0 };
    const registry = makeRegistry([{ ...hangingConnector("hung", state), describe }, healthy], { storage });
    await searchOnce(registry, { query: "read" });
    const described = describe.mock.calls.length;
    expect(described).toBeGreaterThan(0);
    await searchOnce(registry, { query: "read" });
    await searchOnce(registry, { query: "read" });
    expect(state.listings).toBe(1);
    expect(describe).toHaveBeenCalledTimes(described);
  });

  it("INV-5: keys health by the package version, so an upgrade does not reuse an older version's record", async () => {
    const storage = memoryStorage();
    const listedUnder = async (version: string) => {
      vi.resetModules();
      vi.doMock("../src/version.js", () => ({ CONNECTA_VERSION: version }));
      try {
        const fresh = await import("../src/catalog-service.js");
        const { makeRegistry: freshRegistry } = await import("./helpers.js");
        const { openRequest: freshOpen } = await import("../src/runtime/call.js");
        const { CredentialVault: FreshVault } = await import("../src/credentials.js");
        const state = { healthy: false, listings: 0 };
        const service = new fresh.CatalogService(
          freshRegistry([hangingConnector("hung", state), healthy], {
            storage,
            credentialVault: new FreshVault(storage, TEST_VAULT_KEY),
          }),
          BASE,
          { probeTimeoutMs: 300 },
        );
        try {
          await service.search({ query: "read" });
        } finally {
          freshOpen(service.requestScope).close();
        }
        return state.listings;
      } finally {
        vi.doUnmock("../src/version.js");
        vi.resetModules();
      }
    };
    expect(await listedUnder("1.0.0")).toBe(1);
    expect(await listedUnder("1.0.0")).toBe(0);
    expect(await listedUnder("1.0.1")).toBe(1);
    expect(await storage.list("connector-health:v1:hung:")).toHaveLength(2);
  });

  it("INV-4: keeps one admitted endpoint's record from skipping the connector on another", async () => {
    const storage = memoryStorage();
    const state = { healthy: false, listings: 0 };
    const registry = makeRegistry([hangingConnector("hung", state), healthy], { storage });
    const at = (endpoint: string) => {
      const requestScope = {};
      bindDiscoveryEndpoint(requestScope, endpoint);
      return { requestScope };
    };
    await searchOnce(registry, { query: "read" }, at('["default",null]'));
    await searchOnce(registry, { query: "read" }, at('["default",null]'));
    expect(state.listings).toBe(1);
    const other = await searchOnce(registry, { query: "read" }, at('["pool","notes"]'));
    expect(state.listings).toBe(2);
    expect(other.page.catalogErrors[0]?.message).not.toContain("was skipped");
  });

  it("INV-7: starts no health storage after the discovery budget and finishes every operation it started", async () => {
    const module = "node:sqlite";
    const { DatabaseSync } = (await import(/* @vite-ignore */ module)) as typeof import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    const ops: Array<{ startedAt: number; settledAt?: number }> = [];
    const delayed = <T>(run: () => T): Promise<T> => {
      const op: { startedAt: number; settledAt?: number } = { startedAt: Date.now() };
      ops.push(op);
      return new Promise<T>((resolve, reject) =>
        setTimeout(() => {
          try {
            resolve(run());
          } catch (error) {
            reject(error);
          } finally {
            op.settledAt = Date.now();
          }
        }, 400),
      );
    };
    type Bound = ReturnType<D1DatabaseBinding["prepare"]> & { sql: string; params: unknown[] };
    const statement = (sql: string, params: unknown[] = []): Bound => ({
      sql,
      params,
      bind: (...values: unknown[]) => statement(sql, values),
      all: () => delayed(() => ({ results: db.prepare(sql).all(...(params as never[])) })),
      run: () => delayed(() => ({ meta: { changes: Number(db.prepare(sql).run(...(params as never[])).changes) } })),
    });
    const binding: D1DatabaseBinding = {
      prepare: (sql) => statement(sql),
      batch: (list) =>
        delayed(() => {
          db.exec("BEGIN");
          try {
            const out = (list as Bound[]).map((s) => ({
              meta: { changes: Number(db.prepare(s.sql).run(...(s.params as never[])).changes) },
            }));
            db.exec("COMMIT");
            return out;
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        }),
    };
    try {
      const storage = d1Storage(binding);
      await storage.get("warm-up");
      const warmed = { healthy: false, listings: 0 };
      await searchOnce(
        makeRegistry([hangingConnector("hung", warmed), healthy], { storage: memoryStorage() }),
        { query: "read" },
        { probeTimeoutMs: 10 },
      );
      expect(warmed.listings).toBe(1);
      const state = { healthy: false, listings: 0 };
      const registry = makeRegistry([hangingConnector("hung", state), healthy], { storage });
      ops.length = 0;
      const started = Date.now();
      const { page } = await searchOnce(registry, { query: "read" }, { probeTimeoutMs: 200, discoveryBudgetMs: 800 });
      const returned = Date.now();
      expect(page.catalogErrors).toEqual([expect.objectContaining({ connector: "hung", code: "timeout" })]);
      expect(ops.length).toBeGreaterThanOrEqual(2);
      for (const op of ops) {
        expect(op.startedAt).toBeLessThan(started + 800);
        expect(op.settledAt).toBeDefined();
        expect(op.settledAt!).toBeLessThanOrEqual(returned);
      }
      expect(Math.max(...ops.map((op) => op.settledAt!))).toBeGreaterThan(started + 800);
      expect(await storage.list("connector-health:v1:hung:")).toHaveLength(1);
      const after = ops.length;
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(ops.length).toBe(after);
      ops.length = 0;
      const slow = await searchOnce(registry, { query: "read" }, { discoveryBudgetMs: 50 });
      expect(ops).toHaveLength(1);
      expect(ops[0]!.settledAt!).toBeLessThanOrEqual(Date.now());
      expect(slow.page.catalogErrors.map((error) => error.code)).toEqual(["timeout", "not_asked"]);
    } finally {
      db.close();
    }
  });

  it("leases a claim to the end of the claimant's budget, however long the claim write takes", async () => {
    const backing = memoryStorage();
    let casDelayMs = 0;
    const storage: KVStorage = {
      ...backing,
      compareAndSet: async (key, expected, next, opts) => {
        if (casDelayMs && key.startsWith("connector-health:")) await new Promise((r) => setTimeout(r, casDelayMs));
        return backing.compareAndSet(key, expected, next, opts);
      },
    };
    const state = { healthy: false, listings: 0 };
    const registry = makeRegistry([hangingConnector("hung", state), healthy], { storage });
    const options = { probeTimeoutMs: 1_000, discoveryBudgetMs: 3_000 };
    await searchOnce(registry, { query: "read" }, options);
    const [key] = await backing.list("connector-health:v1:hung:");
    const record = JSON.parse((await backing.get(key!))!);
    await backing.set(key!, JSON.stringify({ ...record, retryAt: Date.now() - 1 }), {
      expiresAtMs: Date.now() + 60_000,
    });
    casDelayMs = 2_000;
    const first = searchOnce(registry, { query: "read" }, options);
    await new Promise((resolve) => setTimeout(resolve, 2_400));
    casDelayMs = 0;
    const second = await searchOnce(registry, { query: "read" }, options);
    await first;
    expect(state.listings).toBe(2);
    expect(second.page.catalogErrors[0]?.message).toContain("was skipped");
  }, 15_000);
});
