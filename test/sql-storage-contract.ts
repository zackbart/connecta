import { AccessTokenManager } from "../src/access-tokens.js";
import { agentAdmissionFixture } from "./helpers/agent-tokens.js";
import { accessTokenKeys, agentObservationKeys, responseCacheKeys } from "../src/storage/keys.js";
import { nativeSqlDriver } from "../src/storage/sql-driver.js";
import { sqlEffectContract } from "./sql-effect-contract.js";
import { INVALID_CLIENT_FACTS, VALID_CLIENT_IDENTITIES } from "./fixtures/client-identity.js";
import { activityFixtureTime } from "./fixtures/activity-time.js";
import { afterEach, expect, it, vi } from "vitest";
import type { ActivityStore, KVStorage, ToolCallActivityEvent } from "../src/index.js";
import { skewedRefresh } from "./fixtures/oauth-refresh-clock.js";
import { stashChargeContract } from "./stash-charge-contract.js";
import { compareAndSetContract } from "./storage-contract.js";
import * as sqlStores from "../src/storage/sql.js";
import { getNativeStorage } from "../src/runtime/native-storage.js";
import { runEdge } from "../src/runtime/run.js";
import { MAX_CATALOG_LOCATOR_SUFFIXES } from "../src/catalog-limits.js";

export function sqlBatchRollbackContract(open: () => Promise<Pick<SqlFixture, "storage" | "exec" | "rows">>): void {
  async function setup() {
    const db = await open();
    const factory = vi.spyOn(sqlStores, "sqlStorage");
    let storage: KVStorage;
    let driver: sqlStores.SqlDriver;
    try {
      storage = db.storage();
      const captured = factory.mock.calls[0]?.[0];
      if (!captured) throw new Error("The SQL adapter did not construct sqlStorage");
      driver = captured;
    } finally {
      factory.mockRestore();
    }
    await storage.set("existing", "original", { expiresAtMs: 4_000_000_000_000 });
    await storage.set("remove", "keep");
    const rows = () => db.rows("SELECT key, value, expires_at_ms FROM connecta_kv ORDER BY key");
    return { db, storage, driver, rows, before: await rows() };
  }

  it.each([
    ["first", 0],
    ["middle", 2],
    ["last", 4],
  ] as const)("rolls back the entire SQL batch when the %s statement fails", async (_position, index) => {
    const { driver, rows, before } = await setup();
    const writes = [
      { sql: "INSERT INTO connecta_kv (key, value) VALUES (?, ?)", params: ["new:first", "first"] },
      { sql: "UPDATE connecta_kv SET value = ?, expires_at_ms = NULL WHERE key = ?", params: ["changed", "existing"] },
      { sql: "INSERT INTO connecta_kv (key, value) VALUES (?, ?)", params: ["new:middle", "middle"] },
      { sql: "DELETE FROM connecta_kv WHERE key = ?", params: ["remove"] },
      { sql: "INSERT INTO connecta_kv (key, value) VALUES (?, ?)", params: ["new:last", "last"] },
    ];
    const failing: sqlStores.SqlStatement[] = [...writes];
    failing[index] = { sql: "INSERT INTO connecta_kv (key, value) VALUES (?, ?)", params: ["invalid", null] };
    await expect(driver.batch(failing)).rejects.toThrow(/NOT NULL constraint failed: connecta_kv.value/);
    expect(await rows()).toEqual(before);

    await expect(driver.batch(writes)).resolves.toEqual([1, 1, 1, 1, 1]);
    expect(await rows()).toEqual([
      { key: "existing", value: "changed", expires_at_ms: null },
      { key: "new:first", value: "first", expires_at_ms: null },
      { key: "new:last", value: "last", expires_at_ms: null },
      { key: "new:middle", value: "middle", expires_at_ms: null },
    ]);
  });

  it("rolls back trailing multi-set rows and sweep, then recovers", async () => {
    const { db, storage, rows } = await setup();
    const native = getNativeStorage(storage)!;
    await db.exec("INSERT INTO connecta_kv (key, value, expires_at_ms) VALUES (?, ?, ?)", "expired", "old", 1);
    await db.exec(`CREATE TRIGGER fail_multi BEFORE INSERT ON connecta_kv
      WHEN NEW.key = 'last' BEGIN SELECT RAISE(ABORT, 'injected multi failure'); END`);
    const before = await rows();
    const entries = [
      ["first", "one"],
      ["last", "two"],
    ] as const;
    await expect(runEdge(native.setMany!(entries))).rejects.toThrow("injected multi failure");
    expect(await rows()).toEqual(before);
    await db.exec("DROP TRIGGER fail_multi");
    await runEdge(native.setMany!(entries));
    expect(await rows()).not.toContainEqual({ key: "expired", value: "old", expires_at_ms: 1 });
    expect(await storage.get("first")).toBe("one");
    expect(await storage.get("last")).toBe("two");
    await expect(runEdge(native.setMany!(Array.from({ length: 65 }, () => ["extra", "x"] as const)))).rejects.toThrow(
      RangeError,
    );
  });

  it("rolls back the expiry sweep when the later storage.set write fails", async () => {
    const { db, storage, rows } = await setup();
    await db.exec("INSERT INTO connecta_kv (key, value, expires_at_ms) VALUES (?, ?, ?)", "expired", "old", 1);
    const before = await rows();
    await db.exec(`CREATE TRIGGER fail_set BEFORE INSERT ON connecta_kv
      WHEN NEW.key = 'existing' BEGIN SELECT RAISE(ABORT, 'injected set failure'); END`);
    await expect(storage.set("existing", "changed")).rejects.toThrow(/injected set failure/);
    expect(await rows()).toEqual(before);

    await db.exec("DROP TRIGGER fail_set");
    await storage.set("existing", "changed");
    expect(await rows()).toEqual([
      { key: "existing", value: "changed", expires_at_ms: null },
      { key: "remove", value: "keep", expires_at_ms: null },
    ]);
  });
}

export function sqlActivityRollbackContract(open: () => Promise<SqlFixture>): void {
  it("rolls back the activity insert when retention pruning fails and recovers on the same store", async () => {
    const db = await open();
    const activity = db.activity({ retentionDays: 1 });
    const now = Date.now();
    const retained = event(0, { occurredAt: new Date(now - 3_600_000).toISOString() });
    const expired = event(1, { occurredAt: new Date(now - 1_800_000).toISOString() });
    await activity.record(retained);
    await activity.record(expired);
    await db.exec("UPDATE tool_call_activity SET occurred_at_ms = ? WHERE id = ?", now - 3 * 86_400_000, expired.id);
    const rows = () => db.rows("SELECT * FROM tool_call_activity ORDER BY id");
    const before = await rows();
    await db.exec(`CREATE TRIGGER fail_activity_prune BEFORE DELETE ON tool_call_activity
      BEGIN SELECT RAISE(ABORT, 'injected activity retention failure'); END`);

    const rejected = event(2, { occurredAt: new Date(now).toISOString() });
    await expect(activity.record(rejected)).rejects.toThrow(/injected activity retention failure/);
    expect(await rows()).toEqual(before);
    expect(await db.rows("SELECT id FROM tool_call_activity WHERE id = ?", rejected.id)).toEqual([]);

    await db.exec("DROP TRIGGER fail_activity_prune");
    const recovered = event(3, { occurredAt: new Date(now + 1).toISOString() });
    await expect(activity.record(recovered)).resolves.toBeUndefined();
    expect((await activity.list!({ limit: 10 })).events).toEqual([recovered, retained]);
    expect(await rows()).toEqual([before[0], expect.objectContaining({ id: recovered.id, occurred_at_ms: now + 1 })]);
  });

  it.each([
    ["key-value", "sqlStorage", "connecta_kv", "connecta_kv_expiry"],
    ["activity", "sqlActivityStore", "tool_call_activity", "tool_call_activity_recent"],
  ] as const)(
    "rolls back %s schema initialization midway and retries on the same store",
    async (kind, factoryName, table, index) => {
      const db = await open();
      await db.exec("CREATE TABLE batch_failure_probe (value TEXT NOT NULL)");
      try {
        const schema = () => db.rows("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name");
        const before = await schema();
        const factory = vi.spyOn(sqlStores, factoryName);
        let driver: sqlStores.SqlDriver;
        let initialize: () => Promise<void>;
        const recorded = event(0, { occurredAt: new Date().toISOString() });
        try {
          if (kind === "activity") {
            const activity = db.activity();
            initialize = async () => activity.record(recorded);
          } else {
            const storage = db.storage();
            initialize = () => storage.set("recovered", "value");
          }
          const captured = factory.mock.calls[0]?.[0];
          if (!captured) throw new Error("The SQL adapter did not construct its store");
          driver = captured;
        } finally {
          factory.mockRestore();
        }
        const native = nativeSqlDriver(driver);
        const batch = native.batch.bind(native);
        const injection = vi
          .spyOn(native, "batch")
          .mockImplementationOnce((statements) =>
            batch([
              statements[0]!,
              { sql: "INSERT INTO batch_failure_probe (value) VALUES (?)", params: [null] },
              ...statements.slice(1),
            ]),
          );
        try {
          await expect(initialize()).rejects.toThrow(/NOT NULL constraint failed: batch_failure_probe.value/);
        } finally {
          injection.mockRestore();
        }
        expect(await schema()).toEqual(before);
        expect(await db.rows("SELECT name FROM sqlite_master WHERE name IN (?, ?)", table, index)).toEqual([]);

        await expect(initialize()).resolves.toBeUndefined();
        expect(
          await db.rows("SELECT name FROM sqlite_master WHERE name IN (?, ?) ORDER BY name", table, index),
        ).toEqual([{ name: table }, { name: index }]);
        if (kind === "activity") {
          expect((await db.activity().list!({ limit: 10 })).events).toEqual([recorded]);
        } else {
          expect(await db.storage().get("recovered")).toBe("value");
        }
      } finally {
        await db.exec("DROP TABLE batch_failure_probe");
      }
    },
  );
}

export interface SqlFixture {
  storage(): KVStorage;
  activity(options?: { retentionDays?: number }): ActivityStore;
  exec(sql: string, ...params: (string | number | null)[]): Promise<void>;
  rows<Row>(sql: string, ...params: (string | number | null)[]): Promise<Row[]>;
}

export function sqlCasExpiryContract(open: () => Promise<Pick<SqlFixture, "storage" | "exec" | "rows">>): void {
  it("reclaims expired unique keys under CAS-only traffic", async () => {
    const db = await open();
    const storage = db.storage();
    for (let index = 0; index < 200; index++) {
      expect(await storage.compareAndSet(`nonce:${index}`, null, "claimed", { expiresAtMs: 1 })).toBe(true);
    }
    expect(await storage.list("")).toEqual([]);
    expect(await db.rows("SELECT COUNT(*) AS count FROM connecta_kv")).toEqual([{ count: 1 }]);
    expect(await storage.compareAndSet("live", null, "held")).toBe(true);
    expect(await db.rows("SELECT key, value FROM connecta_kv")).toEqual([{ key: "live", value: "held" }]);
  });

  it.each([
    ["insert", null, "new", true, "new"],
    ["refused insert", null, "new", false, "held"],
    ["update", "held", "new", true, "new"],
    ["refused update", "other", "new", false, "held"],
    ["delete", "held", null, true, null],
    ["refused delete", "other", null, false, "held"],
  ] as const)(
    "bounds the expiry sweep on %s and preserves the CAS result",
    async (kind, expected, next, result, value) => {
      const db = await open();
      const storage = db.storage();
      await storage.get("warm");
      if (kind !== "insert") expect(await storage.compareAndSet("target", null, "held")).toBe(true);
      for (let index = 0; index < 40; index++) {
        await db.exec(
          "INSERT INTO connecta_kv (key, value, expires_at_ms) VALUES (?, ?, ?)",
          `expired:${index}`,
          "old",
          1,
        );
      }
      expect(await storage.compareAndSet("target", expected, next)).toBe(result);
      expect(await storage.get("target")).toBe(value);
      expect(await db.rows("SELECT COUNT(*) AS count FROM connecta_kv WHERE expires_at_ms = 1")).toEqual([
        { count: 24 },
      ]);

      await db.exec("DELETE FROM connecta_kv WHERE expires_at_ms = 1");
      expect(await storage.compareAndSet("target", value, "again")).toBe(true);
      expect(await storage.compareAndSet("target", "again", null)).toBe(true);
      expect(await storage.get("target")).toBeNull();
    },
  );

  it("keeps null-to-null comparisons read-only", async () => {
    const db = await open();
    const storage = db.storage();
    expect(await storage.compareAndSet("expired", null, "old", { expiresAtMs: 1 })).toBe(true);
    expect(await storage.compareAndSet("expired", null, null)).toBe(true);
    expect(await db.rows("SELECT key FROM connecta_kv")).toEqual([{ key: "expired" }]);
  });
}

export async function sqlStashFixture(db: Pick<SqlFixture, "storage" | "exec" | "rows">) {
  const inner = db.storage();
  await inner.get("warm");
  let offset = 0;
  const options = (opts?: Parameters<KVStorage["set"]>[2]) =>
    opts?.expiresAtMs === undefined ? opts : { ...opts, expiresAtMs: opts.expiresAtMs - offset };
  return {
    storage: {
      ...inner,
      set: (key, value, opts) => inner.set(key, value, options(opts)),
      compareAndSet: (key, expected, next, opts) => inner.compareAndSet(key, expected, next, options(opts)),
    } satisfies KVStorage,
    advance: async (ms: number) => {
      offset += ms;
      await db.exec("UPDATE connecta_kv SET expires_at_ms = expires_at_ms - ? WHERE expires_at_ms IS NOT NULL", ms);
    },
    expiries: async () =>
      (await db.rows<{ expires_at_ms: number | null }>("SELECT expires_at_ms FROM connecta_kv")).map((row) =>
        row.expires_at_ms === null ? null : row.expires_at_ms + offset,
      ),
  };
}

export function sqlGetManyContract(open: () => Promise<Pick<SqlFixture, "storage" | "exec" | "rows">>): void {
  it("locates bounded generation-derived candidates including absent partitions", async () => {
    const db = await open();
    const storage = db.storage();
    const generationKey = responseCacheKeys.generation("crm");
    const prefix = responseCacheKeys.locatorPrefix("crm", "config");
    const entry = (generation: string, partition: string) =>
      responseCacheKeys.entry(responseCacheKeys.namespace("crm", "config", generation), partition);
    await storage.set(generationKey, "first");
    await storage.set(entry("first", "public"), "complete\0manifest");
    await storage.set(entry("first", "other-owner"), "private");
    const snapshot = () =>
      runEdge(
        getNativeStorage(storage)!.catalogSnapshot!([generationKey], generationKey, prefix, ["private", "public"]),
      );
    expect(await snapshot()).toEqual(
      new Map([
        [generationKey, "first"],
        [entry("first", "private"), null],
        [entry("first", "public"), "complete\0manifest"],
      ]),
    );
    await storage.set(generationKey, "second");
    const after = await snapshot();
    expect(after.get(generationKey)).toBe("second");
    expect(after.has(entry("first", "public"))).toBe(false);
    expect(after.get(entry("second", "public"))).toBeNull();
    const tooMany = Array.from({ length: MAX_CATALOG_LOCATOR_SUFFIXES + 1 }, (_, i) => `p${i}`);
    await expect(
      runEdge(getNativeStorage(storage)!.catalogSnapshot!([generationKey], generationKey, prefix, tooMany)),
    ).rejects.toThrow(RangeError);
  });

  it("locates a revision's chunks under the stored generation only", async () => {
    const db = await open();
    const storage = db.storage();
    const generationKey = responseCacheKeys.generation("crm");
    const prefix = responseCacheKeys.locatorPrefix("crm", "config");
    const namespace = (generation: string) => responseCacheKeys.namespace("crm", "config", generation);
    const chunk = (generation: string, index: number) =>
      responseCacheKeys.chunk(responseCacheKeys.entry(namespace(generation), "private"), "rev-1", index);
    await storage.set(generationKey, "first");
    await storage.set(chunk("first", 0), "chunk 0");
    await storage.set(chunk("other", 1), "another generation's chunk");
    const suffixes = [0, 1].map((index) => responseCacheKeys.chunkSuffix("private", "rev-1", index));
    expect(responseCacheKeys.entry(namespace("first"), suffixes[0]!)).toBe(chunk("first", 0));
    const located = await runEdge(
      getNativeStorage(storage)!.catalogSnapshot!([generationKey], generationKey, prefix, [
        "private",
        ...suffixes,
        ...Array.from({ length: MAX_CATALOG_LOCATOR_SUFFIXES - 3 }, (_, i) => `absent${i}`),
      ]),
    );
    expect(located.get(chunk("first", 0))).toBe("chunk 0");
    expect(located.get(chunk("first", 1))).toBeNull();
    expect(located.has(chunk("other", 1))).toBe(false);
  });

  it("excludes expired generations and manifests from locating snapshots", async () => {
    const db = await open();
    const storage = db.storage();
    const generationKey = responseCacheKeys.generation("crm");
    const prefix = responseCacheKeys.locatorPrefix("crm", "config");
    const key = responseCacheKeys.entry(responseCacheKeys.namespace("crm", "config", "gen"), "private");
    await storage.set(generationKey, "gen");
    await storage.set(key, "manifest");
    const snapshot = () =>
      runEdge(getNativeStorage(storage)!.catalogSnapshot!([generationKey], generationKey, prefix, ["private"]));
    expect((await snapshot()).get(key)).toBe("manifest");
    await db.exec("UPDATE connecta_kv SET expires_at_ms = 1 WHERE key = ?", key);
    expect(await snapshot()).toEqual(
      new Map([
        [generationKey, "gen"],
        [key, null],
      ]),
    );
    await db.exec("UPDATE connecta_kv SET expires_at_ms = NULL WHERE key = ?", key);
    await db.exec("UPDATE connecta_kv SET expires_at_ms = 1 WHERE key = ?", generationKey);
    expect(await snapshot()).toEqual(new Map([[generationKey, null]]));
  });

  it("locates literal punctuation in every key component without matching adjacent partitions", async () => {
    const db = await open();
    const storage = db.storage();
    const id = "crm:%_?'";
    const config = "config:%_?'";
    const generation = "gen:%_?'";
    const partitions = ["owner:%_?'", "public:%_?'"];
    const generationKey = responseCacheKeys.generation(id);
    const prefix = responseCacheKeys.locatorPrefix(id, config);
    const entry = (partition: string) =>
      responseCacheKeys.entry(responseCacheKeys.namespace(id, config, generation), partition);
    await storage.set(generationKey, generation);
    await storage.set(entry(partitions[0]!), "private");
    await storage.set(entry(partitions[1]!), "public");
    await storage.set(entry("owner:other"), "other owner");
    await storage.set(
      responseCacheKeys.entry(responseCacheKeys.namespace(id, "other config", generation), partitions[0]!),
      "other config",
    );
    expect(
      await runEdge(getNativeStorage(storage)!.catalogSnapshot!([generationKey], generationKey, prefix, partitions)),
    ).toEqual(
      new Map([
        [generationKey, generation],
        [entry(partitions[0]!), "private"],
        [entry(partitions[1]!), "public"],
      ]),
    );
  });

  it("reads several keys in one statement, as one get each would", async () => {
    const db = await open();
    const storage = db.storage();
    await storage.set("a", "1");
    await storage.set("nul", "before\0after");
    await storage.set("gone", "expired");
    await db.exec("UPDATE connecta_kv SET expires_at_ms = 1 WHERE key = ?", "gone");
    const many = (keys: readonly string[]) => runEdge(getNativeStorage(storage)!.getMany!(keys));
    expect(await many([])).toEqual([]);
    expect(await many(["nul", "absent", "a", "gone", "a"])).toEqual(["before\0after", null, "1", null, "1"]);
    const keys = Array.from({ length: 150 }, (_, i) => `k${i}`);
    for (const key of keys.filter((_, i) => i % 7 === 0)) await storage.set(key, `v-${key}`);
    expect(await many(keys)).toEqual(await Promise.all(keys.map((key) => storage.get(key))));
    await expect(many(["a", "bad\0key"])).rejects.toThrow(TypeError);
  });

  it.each([0, 1, 63, 64, 65, 128, 200])(
    "answers getMany for %i keys with repeats and absent keys in the caller's order",
    async (count) => {
      const storage = (await open()).storage();
      for (let n = 0; n < 90; n += 3) await storage.set(`key-${n}`, `value-${n}`);
      await storage.set("key-6", "expired", { expiresAtMs: 1 });
      const keys = Array.from({ length: count }, (_, i) => `key-${(i * 7 + count) % 90}`);
      const values = await runEdge(getNativeStorage(storage)!.getMany!(keys));
      expect(values).toHaveLength(count);
      expect(values).toEqual(
        keys.map((key) => {
          const n = Number(key.slice(4));
          return n % 3 === 0 && n !== 6 ? `value-${n}` : null;
        }),
      );
      expect(values).toEqual(await Promise.all(keys.map((key) => storage.get(key))));
    },
  );

  it("answers getMany through a replaced get, one key at a time", async () => {
    const storage = (await open()).storage();
    await storage.set("a", "1");
    const native = getNativeStorage(storage)!;
    const original = storage.get;
    storage.get = async (key) => (key === "a" ? "replaced" : original.call(storage, key));
    try {
      expect(await runEdge(native.getMany!(["a", "b"]))).toEqual(["replaced", null]);
    } finally {
      storage.get = original;
    }
  });
}

export function sqlListContract(open: () => Promise<SqlFixture>): void {
  it("lists exactly the live keys under a prefix, sorted by UTF-16 code unit", async () => {
    const storage = (await open()).storage();
    const keys = [
      "conn:crm",
      "conn:crm:",
      "conn:crm:a",
      "conn:crm:z",
      "conn:crm;",
      "conn:crn:",
      "p~",
      "p\x7f",
      "p\x7f~",
      "p\x7f\x7f",
      "p\x7f\u00e9",
      "p\x80",
      "n:\u00e8",
      "n:\u00e9",
      "n:\u00e9\u20ac",
      "n:\u00e9\u20ad",
      "n:\u00e9\u20ac\u{1f600}",
      "n:\u00e9\u20ac\u{1f600}a",
      "n:\u00e9\u20ac\u{1f600}\u{1f601}",
      "n:\u00e9\u20ac\u{1f600}\uff61",
      "n:\u00e9\u20ac\u{1f601}",
      "n:\u00ea",
      "a%_\\",
      "a%_\\x",
      "a%_]",
      "a%x\\x",
      "aX_\\x",
      "m\u{10fffe}",
      "m\u{10ffff}",
      "m\u{10ffff}a",
      "n",
      "h\ud7fe",
      "h\ud7ff",
      "h\ud7ffa",
      "h\ue000",
    ];
    for (const key of keys) await storage.set(key, "v");
    await storage.set("conn:crm:expired", "v", { expiresAtMs: 1 });
    await storage.set("n:\u00e9\u20ac\u{1f600}expired", "v", {
      expiresAtMs: 1,
    });

    expect(await storage.list("")).toEqual([...keys].sort());
    expect(await storage.list("conn:crm:")).toEqual(["conn:crm:", "conn:crm:a", "conn:crm:z"]);
    expect(await storage.list("p\x7f")).toEqual(["p\x7f", "p\x7f\x7f", "p\x7f~", "p\x7f\u00e9"].sort());
    expect(await storage.list("n:\u00e9")).toEqual([
      "n:\u00e9",
      "n:\u00e9\u20ac",
      "n:\u00e9\u20ac\u{1f600}",
      "n:\u00e9\u20ac\u{1f600}a",
      "n:\u00e9\u20ac\u{1f600}\u{1f601}",
      "n:\u00e9\u20ac\u{1f600}\uff61",
      "n:\u00e9\u20ac\u{1f601}",
      "n:\u00e9\u20ad",
    ]);
    expect(await storage.list("n:\u00e9\u20ac")).toEqual([
      "n:\u00e9\u20ac",
      "n:\u00e9\u20ac\u{1f600}",
      "n:\u00e9\u20ac\u{1f600}a",
      "n:\u00e9\u20ac\u{1f600}\u{1f601}",
      "n:\u00e9\u20ac\u{1f600}\uff61",
      "n:\u00e9\u20ac\u{1f601}",
    ]);
    expect(await storage.list("n:\u00e9\u20ac\u{1f600}")).toEqual([
      "n:\u00e9\u20ac\u{1f600}",
      "n:\u00e9\u20ac\u{1f600}a",
      "n:\u00e9\u20ac\u{1f600}\u{1f601}",
      "n:\u00e9\u20ac\u{1f600}\uff61",
    ]);
    expect(await storage.list("a%_\\")).toEqual(["a%_\\", "a%_\\x"]);
    expect(await storage.list("m\u{10ffff}")).toEqual(["m\u{10ffff}", "m\u{10ffff}a"]);
    expect(await storage.list("h\ud7ff")).toEqual(["h\ud7ff", "h\ud7ffa"]);
  });

  it("lists a prefix by searching the primary key between the prefix and a key above it", async () => {
    const db = await open();
    const factory = vi.spyOn(sqlStores, "sqlStorage");
    let storage: KVStorage;
    let driver: sqlStores.SqlDriver;
    try {
      storage = db.storage();
      driver = factory.mock.calls[0]![0];
    } finally {
      factory.mockRestore();
    }
    for (let index = 0; index < 40; index++) {
      await storage.set(`conn:crm:${index}`, "v", index % 2 ? undefined : { expiresAtMs: 4_000_000_000_000 });
      await storage.set(`results:result:${index}`, "v", { expiresAtMs: index % 3 ? 4_000_000_000_000 : 1 });
    }
    const all = vi.spyOn(nativeSqlDriver(driver), "all");
    expect(await storage.list("conn:crm:2")).toEqual([
      "conn:crm:2",
      ...Array.from({ length: 10 }, (_, i) => `conn:crm:2${i}`),
    ]);
    expect(all).toHaveBeenCalledTimes(1);
    const { sql, params } = all.mock.calls[0]![0];
    all.mockRestore();
    const plan = async () =>
      (await db.rows<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)).map((row) => row.detail);
    const bounded = ["SEARCH connecta_kv USING INDEX sqlite_autoindex_connecta_kv_1 (key>? AND key<?)"];
    expect(await plan()).toEqual(bounded);
    await db.exec("ANALYZE");
    expect(await plan()).toEqual(bounded);
  });

  it.each(["\ud800", "\udbff", "\udc00", "\udfff"])(
    "lists the keys whose stored bytes start with a prefix that ends in the lone surrogate %j",
    async (surrogate) => {
      const db = await open();
      const storage = db.storage();
      await storage.set(`s${surrogate}x`, "v");
      await storage.set("s\ufffdy", "v");
      await storage.set("s\ufffe", "v");
      const stored = await db.rows<{ key: string }>(
        "SELECT key FROM connecta_kv WHERE substr(CAST(key AS BLOB), 1, length(CAST(? AS BLOB))) = CAST(? AS BLOB)",
        `s${surrogate}`,
        `s${surrogate}`,
      );
      expect(stored.length).toBeGreaterThanOrEqual(1);
      expect(await storage.list(`s${surrogate}`)).toEqual(stored.map((row) => row.key).sort());
    },
  );

  it("reads activity pages of 1 to 100 rows, and 50 for a limit that is not a finite number", async () => {
    const activity = (await open()).activity();
    for (let index = 0; index < 120; index++) await activity.record(event(index));
    const newest = (count: number) => Array.from({ length: count }, (_, i) => id(119 - i));
    for (const [limit, rows] of [
      [0, 1],
      [1, 1],
      [1.9, 1],
      [-3, 1],
      [2, 2],
      [100, 100],
      [101, 100],
      [Number.NaN, 50],
      [Number.POSITIVE_INFINITY, 50],
      [Number.NEGATIVE_INFINITY, 50],
      [undefined, 50],
    ] as const) {
      await expect(activity.list!({ limit: limit as number })).resolves.toEqual({
        events: newest(rows).map((eventId) => expect.objectContaining({ id: eventId })),
        nextCursor: expect.any(String),
      });
    }
  });
}

export function sqlStorageContract(open: () => Promise<SqlFixture>): void {
  sqlOperationActivityContract(open);
  sqlListContract(open);
  sqlGetManyContract(open);
  sqlCasExpiryContract(open);
  sqlBatchRollbackContract(open);
  sqlActivityRollbackContract(open);
  sqlEffectContract(open);
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  stashChargeContract(async () => sqlStashFixture(await open()));

  let casDatabase: SqlFixture;
  compareAndSetContract(
    async () => {
      casDatabase = await open();
      return casDatabase.storage();
    },
    async (ms) => {
      await casDatabase.exec(
        "UPDATE connecta_kv SET expires_at_ms = expires_at_ms - ? WHERE expires_at_ms IS NOT NULL",
        ms,
      );
    },
  );

  it("keeps a live dispatched refresh with caller clock skew across SQL adapters (INV-5)", async () => {
    const db = await open();
    await skewedRefresh(db.storage(), db.storage());
  });

  it("creates and checks TTLs with database time despite skewed caller clocks (INV-5)", async () => {
    const db = await open();
    const a = db.storage();
    const b = db.storage();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now - 300_000);
    await a.set("holder", "active", { ttlSeconds: 120 });
    vi.spyOn(Date, "now").mockReturnValue(now + 300_000);
    expect(await b.get("holder")).toBe("active");
    expect(await b.list("holder")).toEqual(["holder"]);
    expect(await b.compareAndSet("holder", null, "takeover")).toBe(false);
    expect(await b.compareAndSet("holder", "active", "still-active", { ttlSeconds: 120 })).toBe(true);
    vi.spyOn(Date, "now").mockReturnValue(now - 300_000);
    expect(await a.get("holder")).toBe("still-active");
    await db.exec("UPDATE connecta_kv SET expires_at_ms = 1 WHERE key = ?", "holder");
    expect(await a.get("holder")).toBeNull();
    expect(await a.compareAndSet("holder", null, "fresh", { ttlSeconds: 120 })).toBe(true);
  });

  it("refuses a stored value holding NUL that is not UTF-8 instead of reading it wrong", async () => {
    const db = await open();
    const storage = db.storage();
    await storage.set("bad", "placeholder");
    await db.exec("UPDATE connecta_kv SET value = CAST(x'ff00' AS TEXT) WHERE key = ?", "bad");
    await expect(storage.get("bad")).rejects.toThrow(new TypeError('the stored value of "bad" is not valid UTF-8'));
  });

  it("treats a list prefix literally, never as a pattern", async () => {
    const storage = (await open()).storage();
    await storage.set("a%b", "1");
    await storage.set("a_b", "2");
    await storage.set("axb", "3");
    expect(await storage.list("a%")).toEqual(["a%b"]);
    expect(await storage.list("a_")).toEqual(["a_b"]);
  });

  it("reads a key-value table the 0.28 Worker example created", async () => {
    const db = await open();
    await db.exec(`CREATE TABLE IF NOT EXISTS connecta_kv (
      key           TEXT PRIMARY KEY,
      value         TEXT NOT NULL,
      expires_at_ms INTEGER
    )`);
    await db.exec("CREATE INDEX IF NOT EXISTS connecta_kv_expiry ON connecta_kv (expires_at_ms)");
    await db.exec(
      "INSERT INTO connecta_kv (key, value, expires_at_ms) VALUES (?, ?, NULL)",
      "conn:notes:oauth:tokens",
      "sealed",
    );
    const storage = db.storage();
    expect(await storage.get("conn:notes:oauth:tokens")).toBe("sealed");
    expect(await storage.compareAndSet("conn:notes:oauth:tokens", "sealed", "next")).toBe(true);
  });

  it("pages activity newest first without repeating or skipping an event", async () => {
    const activity = (await open()).activity();
    for (let index = 0; index < 7; index++) await activity.record(event(index));
    await activity.record(event(7, { occurredAt: event(6).occurredAt }));
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await activity.list!({ limit: 3, ...(cursor ? { cursor } : {}) });
      expect(page.events.length).toBeLessThanOrEqual(3);
      seen.push(...page.events.map((entry) => entry.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([7, 6, 5, 4, 3, 2, 1, 0].map((index) => id(index)));
  });

  it("pages one connector's activity newest first past other connectors' rows", async () => {
    const activity = (await open()).activity();
    for (let index = 0; index < 9; index++)
      await activity.record(event(index, { connectorId: index % 3 === 0 ? "crm" : "notes" }));
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await activity.list!({ limit: 2, connectorId: "crm", ...(cursor ? { cursor } : {}) });
      expect(page.events.every((entry) => entry.connectorId === "crm")).toBe(true);
      seen.push(...page.events.map((entry) => entry.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([6, 3, 0].map((index) => id(index)));
    expect((await activity.list!({ limit: 5, connectorId: "tickets" })).events).toEqual([]);
  });

  it("INV-6: validates package versions on SQL writes and historical reads", async () => {
    const db = await open();
    const activity = db.activity();
    for (const value of [...INVALID_CLIENT_FACTS, "1.2.3\n", "1.2.3-" + "x".repeat(128)]) {
      await activity.record(event(1, { packageVersion: value as string }));
      expect(await db.rows("SELECT package_version FROM tool_call_activity WHERE id = ?", id(1))).toEqual([
        { package_version: null },
      ]);
      expect((await activity.list!({ limit: 1 })).events[0]).not.toHaveProperty("packageVersion");
      await db.exec("DELETE FROM tool_call_activity");
    }
    await activity.record(event(1, { packageVersion: "0.29.0-rc.1+build.2" }));
    expect((await activity.list!({ limit: 1 })).events[0]?.packageVersion).toBe("0.29.0-rc.1+build.2");
    await db.exec("UPDATE tool_call_activity SET package_version = ?", "1.2.3\nPAYLOAD");
    expect((await activity.list!({ limit: 1 })).events[0]).not.toHaveProperty("packageVersion");
  });

  it("INV-6: persists only allowlisted client identity facts in activity", async () => {
    const db = await open();
    const activity = db.activity();
    for (const [index, value] of INVALID_CLIENT_FACTS.entries()) {
      await activity.record(event(index, { clientName: value as string, clientVersion: value as string }));
      expect(
        await db.rows("SELECT client_name, client_version FROM tool_call_activity WHERE id = ?", id(index)),
      ).toEqual([{ client_name: null, client_version: null }]);
      const stored = (await activity.list!({ limit: 1 })).events[0]!;
      expect(stored).not.toHaveProperty("clientName");
      expect(stored).not.toHaveProperty("clientVersion");
    }
    await activity.record(event(50, { clientName: "valid", clientVersion: "v".repeat(33) }));
    expect(await db.rows("SELECT client_name, client_version FROM tool_call_activity WHERE id = ?", id(50))).toEqual([
      { client_name: "valid", client_version: null },
    ]);
    for (const [index, clientInfo] of VALID_CLIENT_IDENTITIES.entries()) {
      const full = event(100 + index, { clientName: clientInfo.name, clientVersion: clientInfo.version });
      await activity.record(full);
      expect((await activity.list!({ limit: 1 })).events).toEqual([full]);
    }
  });

  it("INV-6: withholds invalid client facts in historical SQL rows", async () => {
    const db = await open();
    const activity = db.activity();
    await activity.record(event(1));
    for (const value of INVALID_CLIENT_FACTS.filter((value) => typeof value === "string")) {
      await db.exec(
        "UPDATE tool_call_activity SET client_name = ?, client_version = ? WHERE id = ?",
        value,
        value,
        id(1),
      );
      const stored = (await activity.list!({ limit: 1 })).events[0]!;
      expect(stored).not.toHaveProperty("clientName");
      expect(stored).not.toHaveProperty("clientVersion");
    }
  });

  it("INV-6: stores only checked nullable behavior facts, including discrete drift events", async () => {
    const db = await open();
    const activity = db.activity();
    const modern = event(1, { classification: "write", resultBytes: 42, pool: "support", actorBasis: "principal" });
    const drift = event(2, {
      kind: "catalog_drift",
      source: "catalog_refresh",
      toolName: "<catalog>",
      address: "notes.<catalog>",
      drift: { kind: "catalog_changed", addedTools: 1, removedTools: 2, changedTools: 3 },
    });
    await activity.record(modern);
    await activity.record(drift);
    const rows = (await activity.list!({ limit: 10 })).events;
    expect(rows).toContainEqual(modern);
    expect(rows).toContainEqual(drift);
    await activity.record(
      event(3, {
        actorBasis: "payload" as "principal",
        classification: "payload" as "read",
        resultBytes: NaN,
        kind: "catalog_drift",
        drift: { kind: "payload" as "catalog_changed", addedTools: 1, removedTools: -1, changedTools: Infinity },
      }),
    );
    const invalid = (await activity.list!({ limit: 10 })).events.find((e) => e.id === id(3));
    for (const field of ["classification", "resultBytes", "kind", "drift", "actorBasis"])
      expect(invalid).not.toHaveProperty(field);
    await db.exec(
      "UPDATE tool_call_activity SET classification = ?, result_bytes = ?, drift_kind = ?, actor_basis = ?",
      "downstream-text",
      -1,
      "payload",
      "subject",
    );
    for (const row of (await activity.list!({ limit: 10 })).events) {
      for (const field of ["classification", "resultBytes", "kind", "drift", "actorBasis"])
        expect(row).not.toHaveProperty(field);
    }
  });

  it("round-trips activity text holding NUL (U+0000)", async () => {
    const activity = (await open()).activity();
    const recorded = event(4, {
      requestId: "request\0é",
      actor: { kind: "clerk", id: "\0user", namespace: "https://clerk.example\0" },
      connectorId: "notes\0",
      toolName: "list\0😀hidden",
      address: "notes\0.list\0😀hidden",
      serverVersion: "0.29.0\0",
      deploymentId: "\0",
    });
    await activity.record(recorded);
    expect((await activity.list!({ limit: 1 })).events).toEqual([recorded]);
  });

  it("INV-6: upgrades old activity rows without inventing package or client facts and derives friction", async () => {
    const db = await open();
    await db.exec(LEGACY_ACTIVITY_TABLE);
    const codes = ["unknown_tool", "invalid_args", "auth_required", "not_found", "rate_limited"];
    for (const [index, code] of codes.entries()) {
      await db.exec(
        `INSERT INTO tool_call_activity (id, occurred_at_ms, request_id, actor_kind,
          connector_id, tool_name, source, outcome, duration_ms, attempts, error_code,
          server_name, server_version)
         VALUES (?, ?, 'request', 'bearer', 'notes', 'list', 'call_tool', 'error', 4, 1, ?,
          'connecta', '0.10.5')`,
        id(index),
        Date.parse("2026-07-27T12:34:56.000Z") + index,
        code,
      );
    }
    const activity = db.activity();
    const events = (await activity.list!({ limit: 10 })).events;
    expect(events.map((entry) => [entry.id, entry.errorCode, entry.friction])).toEqual([
      [id(4), "rate_limited", undefined],
      [id(3), "not_found", undefined],
      [id(2), "auth_required", "auth_required"],
      [id(1), "invalid_args", "schema_retry"],
      [id(0), "unknown_tool", "tool_not_found"],
    ]);
    for (const entry of events) {
      expect(entry).not.toHaveProperty("approval");
      expect(entry).not.toHaveProperty("packageVersion");
      expect(entry).not.toHaveProperty("clientName");
      expect(entry).not.toHaveProperty("clientVersion");
    }
    await activity.record(
      event(9, {
        actor: { kind: "clerk", namespace: "https://clerk.example" },
      }),
    );
    expect((await activity.list!({ limit: 1 })).events[0]?.actor.namespace).toBe("https://clerk.example");
  });

  it("upgrades a 0.28 activity table from many first uses at once", async () => {
    const db = await open();
    await db.exec(LEGACY_ACTIVITY_TABLE);
    const stores = Array.from({ length: 8 }, () => db.activity());
    await Promise.all(
      stores.map((store, index) =>
        index % 2
          ? store.list!({ limit: 1 })
          : store.record(event(index, { actor: { kind: "clerk", namespace: `ns-${index}` } })),
      ),
    );
    const columns = (await db.rows<{ name: string }>("PRAGMA table_info(tool_call_activity)")).map(
      (column) => column.name,
    );
    for (const name of [
      "actor_namespace",
      "friction",
      "approval",
      "client_name",
      "client_version",
      "package_version",
    ]) {
      expect(columns.filter((column) => column === name)).toHaveLength(1);
    }
    expect((await db.activity().list!({ limit: 10 })).events.map((entry) => entry.actor.namespace)).toEqual([
      "ns-6",
      "ns-4",
      "ns-2",
      "ns-0",
    ]);
  });

  it("prunes activity older than the retention window as it writes", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-07-27T00:00:00.000Z") });
    const activity = (await open()).activity({ retentionDays: 1 });
    for (let index = 0; index < 3; index++) {
      await activity.record(event(index, { occurredAt: "2026-07-20T00:00:00.000Z" }));
    }
    await activity.record(event(5, { occurredAt: "2026-07-26T12:00:00.000Z" }));
    expect((await activity.list!({ limit: 10 })).events.map((entry) => entry.id)).toEqual([id(5)]);
  });

  it("prunes a bounded batch of expired rows per write, so writes catch up on a backlog", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-07-27T00:00:00.000Z") });
    const db = await open();
    const backlog = db.activity({ retentionDays: 30 });
    for (let index = 0; index < 20; index++) {
      await backlog.record(event(index, { occurredAt: "2026-07-20T00:00:00.000Z" }));
    }
    const activity = db.activity({ retentionDays: 1 });
    await activity.record(event(30, { occurredAt: "2026-07-26T12:00:00.000Z" }));
    expect((await backlog.list!({ limit: 50 })).events).toHaveLength(5);
    await activity.record(event(31, { occurredAt: "2026-07-26T12:00:00.000Z" }));
    expect((await backlog.list!({ limit: 50 })).events.map((entry) => entry.id)).toEqual([id(31), id(30)]);
  });

  it("keeps the friction of a successful call that has no error code", async () => {
    const activity = (await open()).activity();
    await activity.record(event(1, { friction: "result_too_large" }));
    const [entry] = (await activity.list!({ limit: 1 })).events;
    expect(entry).toMatchObject({ outcome: "success", friction: "result_too_large" });
    expect(entry!.errorCode).toBeUndefined();
  });
}

const LEGACY_ACTIVITY_TABLE = `CREATE TABLE tool_call_activity (
  id TEXT PRIMARY KEY, occurred_at_ms INTEGER NOT NULL,
  request_id TEXT NOT NULL, actor_kind TEXT NOT NULL, actor_id TEXT,
  connector_id TEXT NOT NULL, tool_name TEXT NOT NULL, source TEXT NOT NULL,
  outcome TEXT NOT NULL, duration_ms INTEGER NOT NULL, attempts INTEGER NOT NULL,
  error_code TEXT, server_name TEXT NOT NULL, server_version TEXT NOT NULL,
  deployment_id TEXT
)`;

function id(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function event(index: number, overrides: Partial<ToolCallActivityEvent> = {}): ToolCallActivityEvent {
  return {
    schemaVersion: 1,
    id: id(index),
    occurredAt: activityFixtureTime(index),
    requestId: `request-${index}`,
    actor: { kind: "bearer", id: "operator" },
    connectorId: "notes",
    toolName: "list",
    address: "notes.list",
    source: "call_tool",
    outcome: "success",
    durationMs: 17,
    attempts: 1,
    serverName: "connecta",
    serverVersion: "0.29.0",
    ...overrides,
  };
}

export function sqlAgentAdmissionContract(open: () => Promise<SqlFixture>): void {
  it("INV-4 INV-10: fresh admission refuses rotated, revoked and wrong-pool tokens without recording them", async () => {
    const f = await open();
    const storage = f.storage();
    const manager = new AccessTokenManager(f.storage(), { agents: ["assistant", "other"] });
    const { app, ping } = agentAdmissionFixture(storage);
    try {
      const first = (await manager.rotate("assistant")).token;
      const other = (await manager.rotate("other")).token;
      expect((await ping(first)).status).toBe(200);
      expect((await ping(other)).status).toBe(404);
      expect(await storage.get(agentObservationKeys.agent("other"))).toBeNull();
      await storage.delete(agentObservationKeys.agent("assistant"));
      const second = (await manager.rotate("assistant")).token;
      expect((await ping(first)).status).toBe(401);
      expect(await storage.get(agentObservationKeys.agent("assistant"))).toBeNull();
      expect((await ping(second)).status).toBe(200);
      await storage.delete(agentObservationKeys.agent("assistant"));
      await manager.revoke("assistant");
      expect((await ping(second)).status).toBe(401);
      expect(await storage.get(agentObservationKeys.agent("assistant"))).toBeNull();
      expect((await ping(other, "other")).status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("INV-4: replacing a built-in get cannot be bypassed by the native token snapshot", async () => {
    const f = await open();
    const storage = f.storage();
    const token = (await new AccessTokenManager(storage, { agents: ["assistant"] }).rotate("assistant")).token;
    const { app, ping } = agentAdmissionFixture(storage);
    try {
      expect((await ping(token)).status).toBe(200);
      const selected = getNativeStorage(storage)!.accessToken!("0".repeat(64));
      storage.get = vi.fn(async () => null);
      expect(await runEdge(selected)).toBeUndefined();
      expect((await ping(token)).status).toBe(401);
      expect(storage.get).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it.each(["lookup", "record", "slot"] as const)(
    "INV-4: an expired %s cannot admit from the SQL snapshot",
    async (part) => {
      const f = await open();
      const storage = f.storage();
      const manager = new AccessTokenManager(storage, { agents: ["assistant"] });
      const token = (await manager.rotate("assistant")).token;
      const slotKey = accessTokenKeys.agent("assistant");
      const id = JSON.parse((await storage.get(slotKey))!).tokenId;
      const key =
        part === "slot"
          ? slotKey
          : part === "record"
            ? accessTokenKeys.record(id)
            : (await storage.list("access-token:v1:lookup:"))[0]!;
      await f.exec("UPDATE connecta_kv SET expires_at_ms = 1 WHERE key = ?", key);
      const { app, ping } = agentAdmissionFixture(storage);
      try {
        expect((await ping(token)).status).toBe(401);
      } finally {
        await app.close();
      }
    },
  );

  it("INV-4: malformed JSON and duplicate link fields fail closed", async () => {
    const f = await open();
    const storage = f.storage();
    const token = (await new AccessTokenManager(storage, { agents: ["assistant"] }).rotate("assistant")).token;
    const slot = JSON.parse((await storage.get(accessTokenKeys.agent("assistant")))!);
    const key = accessTokenKeys.record(slot.tokenId);
    const raw = (await storage.get(key))!;
    const { app, ping } = agentAdmissionFixture(storage);
    try {
      for (const damaged of ["{broken", raw.slice(0, -1) + ',"agent":"other"}', raw + "\0"]) {
        await storage.set(key, damaged);
        expect((await ping(token)).status).toBe(401);
      }
      await storage.set(key, raw);
      expect((await ping(token)).status).toBe(200);
    } finally {
      await app.close();
    }
  });
}

export function sqlOperationActivityContract(open: () => Promise<SqlFixture>): void {
  it("INV-6: operation rows reuse existing columns and persist only checked metadata", async () => {
    const fixture = await open();
    const oldStore = fixture.activity();
    await oldStore.record(event(1));
    const columns = await fixture.rows("PRAGMA table_info(tool_call_activity)");
    const store = fixture.activity();
    await store.record(
      event(2, {
        kind: "operation",
        connectorId: "$operation",
        toolName: "program",
        address: "$operation.program",
        source: "execute_code",
        operation: {
          name: "program",
          connectors: ["notes", "tickets"],
          personal: false,
          hostCalls: { attempted: 4, admitted: 4, succeeded: 4, failed: 0 },
          query: "planted-query",
          code: "planted-code",
          arguments: "planted-arguments",
        } as never,
      }),
    );
    expect(await fixture.rows("PRAGMA table_info(tool_call_activity)")).toEqual(columns);
    const recorded = (await store.list!({ limit: 10 })).events.find((row) => row.kind === "operation")!;
    expect(recorded.operation).toEqual({
      name: "program",
      connectors: ["notes", "tickets"],
      personal: false,
      hostCalls: { attempted: 4, admitted: 4, succeeded: 4, failed: 0 },
    });
    expect(JSON.stringify(await fixture.rows("SELECT * FROM tool_call_activity"))).not.toContain("planted-");
    await fixture.exec(
      "UPDATE tool_call_activity SET drift_kind = ? WHERE event_kind = ?",
      '{"name":"planted-name","connectors":[],"personal":false}',
      "operation",
    );
    const malformed = (await store.list!({ limit: 10 })).events.find((row) => row.kind === "operation")!;
    expect(malformed.kind).toBe("operation");
    expect(malformed.operation).toBeUndefined();
  });
}
