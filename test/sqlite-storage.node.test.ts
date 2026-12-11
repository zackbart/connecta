// Node-only: exercises the node:sqlite storage and activity adapters against real files.
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Registry } from "../src/registry.js";
import { openSqlite, sqliteActivityStore, sqliteStorage } from "../src/sqlite.js";
import * as sqlStores from "../src/storage/sql.js";
import { getNativeStorage } from "../src/runtime/native-storage.js";
import { runEdge } from "../src/runtime/run.js";
import { silentLogger } from "./helpers.js";
import { sqlAgentAdmissionContract, sqlStorageContract, type SqlFixture } from "./sql-storage-contract.js";

const directories: string[] = [];
const databases: DatabaseSync[] = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "connecta-sqlite-"));
  directories.push(directory);
  return directory;
}

function track(db: DatabaseSync): DatabaseSync {
  databases.push(db);
  return db;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) {
    if (db.isOpen) db.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fixture(db: DatabaseSync): SqlFixture {
  return {
    storage: () => sqliteStorage(db),
    activity: (options) => sqliteActivityStore(db, options),
    async exec(sql, ...params) {
      db.prepare(sql).run(...params);
    },
    async rows<Row>(sql: string, ...params: (string | number | null)[]) {
      return db.prepare(sql).all(...params) as Row[];
    },
  };
}

describe("sqliteStorage in memory", () => {
  sqlStorageContract(async () => fixture(track(openSqlite(":memory:"))));
  sqlAgentAdmissionContract(async () => fixture(track(openSqlite(":memory:"))));
});

describe("sqliteStorage in a file", () => {
  it("creates an owner-only file in an owner-only directory", async () => {
    const directory = join(tempDirectory(), "state");
    const path = join(directory, "connecta.sqlite");
    const storage = sqliteStorage(track(openSqlite(path)));
    await storage.set("conn:svc:credential:v1", "sealed");
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(directory).mode & 0o777).toBe(0o700);
    }
  });

  it("books 64 simultaneous stash claims from two processes at capacity 64, and refuses the 65th", async () => {
    const path = join(tempDirectory(), "connecta.sqlite");
    const processes = [openSqlite(path), openSqlite(path)].map(
      (db) =>
        new Registry([], {
          logger: silentLogger,
          results: { maxStashEntries: 64 },

          storage: sqliteStorage(track(db)),
        }),
    );
    const accepted = await Promise.all(
      Array.from({ length: 65 }, (_, index) => processes[index % 2]!.stashResult(`claim-${index}`, ["x"], 900)),
    );
    expect(accepted.filter(Boolean)).toHaveLength(64);
    expect(await sqliteStorage(path).list("results:result:")).toHaveLength(64);
  });
});

describe("sqliteStorage text encodings", () => {
  it.each(["UTF-8", "UTF-16le", "UTF-16be"])("lists every key under a prefix in a %s database", async (encoding) => {
    const db = track(new DatabaseSync(":memory:"));
    db.exec(`PRAGMA encoding = '${encoding}'`);
    const storage = sqliteStorage(db);
    const ends = [
      "a",
      "\x7f",
      "\u00fe",
      "\u00ff",
      "\u0100",
      "\u01ff",
      "\ud7ff",
      "\ue000",
      "\uffff",
      "\u{10000}",
      "\u{1f6ff}",
      "\u{1f700}",
      "\u{10ffff}",
    ];
    const keys = ends.flatMap((end) => ends.flatMap((next) => [`k${end}`, `k${end}${next}`, `k${end}${next}z`]));
    for (const key of new Set(keys)) await storage.set(key, "v");
    const stored = [...new Set(keys)];
    for (const end of ends)
      for (const prefix of [`k${end}`, `k${end}\u{10ffff}`])
        expect(await storage.list(prefix)).toEqual(stored.filter((key) => key.startsWith(prefix)).sort());
  });
});

describe("sqliteStorage statements", () => {
  function driverOf(db: DatabaseSync): sqlStores.SqlDriver {
    const factory = vi.spyOn(sqlStores, "sqlStorage");
    try {
      sqliteStorage(db);
      return factory.mock.calls[0]![0];
    } finally {
      factory.mockRestore();
    }
  }

  it("prepares one getMany statement per batch size, whatever the batch offsets", async () => {
    const db = track(openSqlite(":memory:"));
    const native = getNativeStorage(sqliteStorage(db))!;
    await runEdge(native.getMany!(["warm"]));
    const prepare = vi.spyOn(db, "prepare");
    for (let count = 1; count <= 200; count++)
      await runEdge(native.getMany!(Array.from({ length: count }, (_, i) => `k${i}`)));
    expect(prepare).toHaveBeenCalledTimes(63);
    expect(new Set(prepare.mock.calls.map(([text]) => text)).size).toBe(63);
  });

  it("keeps at most 256 prepared statements, dropping the least recently used", async () => {
    const db = track(openSqlite(":memory:"));
    const driver = driverOf(db);
    const prepare = vi.spyOn(db, "prepare");
    const select = (n: number) => driver.all<{ n: number }>({ sql: `SELECT ${n} AS n`, params: [] });
    for (let n = 0; n < 256; n++) await select(n);
    expect(prepare).toHaveBeenCalledTimes(256);
    await select(0);
    expect(prepare).toHaveBeenCalledTimes(256);
    await select(256);
    expect(prepare).toHaveBeenCalledTimes(257);
    await select(0);
    await select(2);
    await select(256);
    expect(prepare).toHaveBeenCalledTimes(257);
    expect(await select(1)).toEqual([{ n: 1 }]);
    expect(prepare).toHaveBeenCalledTimes(258);
    expect(prepare.mock.calls.at(-1)).toEqual(["SELECT 1 AS n"]);
  });

  it.runIf("close" in StatementSync.prototype)("finalizes each prepared statement it drops", async () => {
    const db = track(openSqlite(":memory:"));
    const driver = driverOf(db);
    const prepare = vi.spyOn(db, "prepare");
    for (let n = 0; n <= 256; n++) await driver.all({ sql: `SELECT ${n} AS n`, params: [] });
    const statements = prepare.mock.results.map((result) => result.value as StatementSync);
    expect(() => statements[0]!.all()).toThrow(/finalized/);
    expect(statements[1]!.all()).toEqual([{ n: 1 }]);
    expect(statements[256]!.all()).toEqual([{ n: 256 }]);
  });

  it("answers a new statement after the database is closed and opened again with a full cache", async () => {
    const db = track(openSqlite(":memory:"));
    const driver = driverOf(db);
    for (let n = 0; n < 256; n++) await driver.all({ sql: `SELECT ${n} AS n`, params: [] });
    db.close();
    db.open();
    await expect(driver.all({ sql: "SELECT 256 AS n", params: [] })).resolves.toEqual([{ n: 256 }]);
  });
});
