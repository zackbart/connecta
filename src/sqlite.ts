import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { effectSqlDriver, sqlDriverEdge, sqlSync } from "./storage/sql-driver.js";
import type { ActivityStore } from "./activity.js";
import type { KVStorage } from "./types.js";
import {
  sqlActivityStore,
  type SqlActivityOptions,
  type SqlDriver,
  type SqlStatement,
  sqlStorage,
} from "./storage/sql.js";
import { bestEffort } from "./failure.js";

export type SqliteActivityOptions = SqlActivityOptions;

/** A database path, or a `DatabaseSync` that `openSqlite` (or you) opened. */
export type SqliteDatabase = string | DatabaseSync;

const BUSY_TIMEOUT_MS = 5_000;
const PREPARED_STATEMENTS = 256;

type ClosableStatement = StatementSync & { close?(): void };

/**
 * Open (creating if needed) a SQLite database for connecta. The directory is
 * created owner-only and the file is owner-only before SQLite first writes
 * it, because it holds downstream OAuth state and sealed credentials; SQLite
 * gives its `-wal` and `-shm` files the database file's mode. Write-ahead
 * logging lets activity reads proceed beside writes, and a busy timeout lets a
 * second process on the same file wait for a lock instead of failing.
 *
 * `":memory:"` opens a private in-memory database, for tests.
 */
export function openSqlite(path: string): DatabaseSync {
  if (path !== ":memory:") {
    path = resolve(path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "a", 0o600));
    bestEffort(() => chmodSync(path, 0o600));
  }
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  return db;
}

const drivers = new WeakMap<DatabaseSync, SqlDriver>();

function sqliteDriver(database: SqliteDatabase): SqlDriver {
  const db = typeof database === "string" ? openSqlite(database) : database;
  const existing = drivers.get(db);
  if (existing) return existing;
  const statements = new Map<string, ClosableStatement>();
  const prepare = (statement: SqlStatement) => {
    const cached = statements.get(statement.sql);
    if (cached) {
      statements.delete(statement.sql);
      statements.set(statement.sql, cached);
      return cached;
    }
    const prepared: ClosableStatement = db.prepare(statement.sql);
    statements.set(statement.sql, prepared);
    for (const [sql, oldest] of statements) {
      if (statements.size <= PREPARED_STATEMENTS) break;
      statements.delete(sql);
      bestEffort(() => oldest.close?.());
    }
    return prepared;
  };
  const run = (statement: SqlStatement) => {
    return Number(prepare(statement).run(...statement.params).changes);
  };
  const driver = sqlDriverEdge(
    effectSqlDriver({
      all: (statement) => sqlSync(() => prepare(statement).all(...statement.params)),
      run: (statement) => sqlSync(() => run(statement)),
      batch: (batch) =>
        sqlSync(() => {
          db.exec("BEGIN IMMEDIATE");
          try {
            const changes = batch.map(run);
            db.exec("COMMIT");
            return changes;
          } catch (error) {
            bestEffort(() => db.exec("ROLLBACK"));
            throw error;
          }
        }),
    }),
  );
  drivers.set(db, driver);
  return driver;
}

/**
 * `KVStorage` in a SQLite file, with the atomic `compareAndSet` every
 * subsystem relies on. Each write commits one row; nothing rewrites the file.
 */
export function sqliteStorage(database: SqliteDatabase): KVStorage {
  return sqlStorage(sqliteDriver(database), "sqlite");
}

/**
 * Payload-free activity history in the same SQLite file, for
 * `activityHistory({ store })`. Each write prunes a bounded batch of rows
 * older than `retentionDays`.
 */
export function sqliteActivityStore(database: SqliteDatabase, options?: SqliteActivityOptions): ActivityStore {
  return sqlActivityStore(sqliteDriver(database), "sqlite", options);
}
