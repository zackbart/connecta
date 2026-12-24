import { KV_SCHEMA } from "./sql-schema.js";
import { MAX_CATALOG_LOCATOR_SUFFIXES } from "../catalog-limits.js";
import { Effect } from "effect";
import type { NativeStorage, NativeActivityStore } from "../runtime/native-storage.js";
import type { NativeSqlDriver } from "./sql-driver.js";
import type { SqlStatement, SqlKind, SqlActivityOptions } from "./sql.js";
import type { ActivityPage, ActivityStore, ToolCallActivityEvent } from "../activity.js";
import {
  activityBehaviorFacts,
  activityPackageVersion,
  activityClientFact,
  InvalidActivityCursorError,
} from "../activity.js";
import { assertKnownOptions, ConfigError, keys, optionsOf } from "../config-schema.js";
import { agentFrictionForCode } from "../activity-friction.js";
import type { KVStorage } from "../types.js";
import { accessTokenKeys, responseCacheKeys, validateStorageKey } from "./keys.js";
type SqlValue = string | number | null;
const sql = (text: string, ...params: SqlValue[]): SqlStatement => ({
  sql: text,
  params,
});
// Upstream: https://developers.cloudflare.com/d1/worker-api/#type-conversion D1 returns a BLOB column as an array of numbers, so values are read as TEXT
type TextBytes = Uint8Array | readonly number[];
const textColumn = (column: string) => `${column}, CASE WHEN instr(CAST(${column} AS BLOB), x'00') > 0
    THEN CAST(${column} AS BLOB) END AS ${column}_bytes`;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function textOf(text: string | null, bytes: TextBytes | null | undefined, what: string): string | null {
  if (bytes == null) return text;
  try {
    return utf8.decode(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes));
  } catch {
    throw new TypeError(`${what} is not valid UTF-8`);
  }
}
function schemaOnce(
  driver: NativeSqlDriver,
  ddl: (driver: NativeSqlDriver) => Effect.Effect<void, unknown>,
): () => Effect.Effect<void, unknown> {
  let ready = false;
  return () =>
    Effect.gen(function* () {
      if (ready) return;
      yield* ddl(driver);
      ready = true;
    });
}
const GET_MANY_KEYS = 64;
function keyAbovePrefix(prefix: string): string | undefined {
  const points = Array.from(prefix);
  while (points.length > 0) {
    const last = points.pop()!.codePointAt(0)!;
    if (last >= 0xd800 && last <= 0xdfff) return undefined;
    if ((last & 0xff) !== 0xff) return points.join("") + String.fromCodePoint(last + 1);
  }
  return undefined;
}
const SWEEP_ROWS = 16;
function ttlMillis(ttlSeconds?: number): number | null {
  if (ttlSeconds === undefined || ttlSeconds === 0) return null;
  if (!Number.isFinite(ttlSeconds) || !Number.isFinite(ttlSeconds * 1000)) {
    throw new RangeError("ttlSeconds must produce a finite expiration timestamp");
  }
  return Math.ceil(ttlSeconds * 1000);
}
/** `KVStorage` over one `connecta_kv` table. */
export function nativeSqlStorage(driver: NativeSqlDriver): NativeStorage {
  const ensure = schemaOnce(driver, (d) => Effect.asVoid(d.batch(KV_SCHEMA.map((statement) => sql(statement)))));
  const now = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
  const live = `(expires_at_ms IS NULL OR expires_at_ms > ${now})`;
  const expirySweep = () =>
    sql(`DELETE FROM connecta_kv WHERE key IN (
      SELECT key FROM connecta_kv WHERE expires_at_ms <= ${now} LIMIT ${SWEEP_ROWS}
    )`);
  const runCas = (statement: SqlStatement) =>
    Effect.map(driver.batch([expirySweep(), statement]), (changes) => changes[1] ?? 0);
  const expiryOptions = (opts?: Parameters<KVStorage["set"]>[2]) => {
    if (opts?.expiresAtMs !== undefined) {
      if (!Number.isSafeInteger(opts.expiresAtMs) || opts.ttlSeconds !== undefined) {
        throw new RangeError("expiresAtMs must be a safe integer epoch timestamp without ttlSeconds");
      }
      return { value: opts.expiresAtMs, expression: "?" };
    }
    return { value: ttlMillis(opts?.ttlSeconds), expression: `(${now} + ?)` };
  };
  const current = (key: string) =>
    Effect.gen(function* () {
      const [row] = yield* driver.all<{
        value: string;
        value_bytes: TextBytes | null;
      }>(sql(`SELECT ${textColumn("value")} FROM connecta_kv WHERE key = ? AND ${live}`, key));
      return row ? textOf(row.value, row.value_bytes, `the stored value of ${JSON.stringify(key)}`) : null;
    });
  return {
    get(key) {
      return Effect.gen(function* () {
        validateStorageKey(key);
        yield* ensure();
        return yield* current(key);
      });
    },
    accessToken(hash) {
      return Effect.gen(function* () {
        const key = accessTokenKeys.lookup(hash);
        yield* ensure();
        const rows = yield* driver.all<{ key: string; value: string; value_bytes: TextBytes | null }>(
          sql(
            `WITH lookup AS (
            SELECT key, value FROM connecta_kv WHERE key = ? AND ${live}
          ), record AS (
            SELECT key, value FROM connecta_kv WHERE key = ? ||
              (SELECT CASE WHEN json_valid(value) THEN json_extract(value, '$.id') END FROM lookup)
              AND ${live}
          ), slot AS (
            SELECT key, value FROM connecta_kv WHERE key = ? ||
              (SELECT CASE WHEN json_valid(value) THEN json_extract(value, '$.agent') END FROM record)
              AND ${live}
          )
          SELECT key, ${textColumn("value")} FROM lookup
          UNION ALL SELECT key, ${textColumn("value")} FROM record
          UNION ALL SELECT key, ${textColumn("value")} FROM slot`,
            key,
            accessTokenKeys.recordPrefix,
            accessTokenKeys.agent(""),
          ),
        );
        return new Map(
          rows.map((row) => [row.key, textOf(row.value, row.value_bytes, "Stored access token metadata")]),
        );
      });
    },
    catalogSnapshot(keys, generationKey, prefix, suffixes) {
      return Effect.gen(function* () {
        if (keys.length < 1 || keys.length > 4 || suffixes.length > MAX_CATALOG_LOCATOR_SUFFIXES)
          throw new RangeError("Catalog locator exceeds bounds");
        for (const key of [...keys, generationKey, prefix, ...suffixes]) validateStorageKey(key);
        yield* ensure();
        const rows = yield* driver.all<{ key: string; value: string; value_bytes: TextBytes | null }>(
          sql(
            `WITH initial AS (
            SELECT key, value FROM connecta_kv WHERE key IN (${keys.map(() => "?").join(",")}) AND ${live}
          ), suffixes(suffix) AS (VALUES ${suffixes.map(() => "(?)").join(",") || "(NULL)"}), wanted(key) AS (
            SELECT key FROM initial UNION ALL
            SELECT ? || (SELECT value FROM initial WHERE key = ?) || ? || suffix FROM suffixes
          ) SELECT key, ${textColumn("value")} FROM connecta_kv
            WHERE key IN (SELECT key FROM wanted) AND ${live}`,
            ...keys,
            ...suffixes,
            prefix,
            generationKey,
            responseCacheKeys.locatorSeparator,
          ),
        );
        const values = new Map(
          rows.map((row) => [row.key, textOf(row.value, row.value_bytes, "Stored catalog locator")]),
        );
        for (const key of keys) if (!values.has(key)) values.set(key, null);
        const generation = values.get(generationKey);
        if (generation)
          for (const suffix of suffixes) {
            const key = responseCacheKeys.locatedEntry(prefix, generation, suffix);
            if (!values.has(key)) values.set(key, null);
          }
        return values;
      });
    },
    getMany(keys) {
      return Effect.gen(function* () {
        for (const key of keys) validateStorageKey(key);
        if (keys.length === 0) return [];
        yield* ensure();
        // Upstream: https://developers.cloudflare.com/d1/platform/limits/ D1 binds at most 100 parameters per query, so GET_MANY_KEYS stays below it
        const values: (string | null)[] = keys.map(() => null);
        for (let offset = 0; offset < keys.length; offset += GET_MANY_KEYS) {
          const batch = keys.slice(offset, offset + GET_MANY_KEYS);
          const rows = yield* driver.all<{
            position: number;
            value: string;
            value_bytes: TextBytes | null;
          }>({
            sql: `WITH wanted (position, key) AS (VALUES ${batch.map((_, i) => `(${i}, ?)`).join(", ")})
             SELECT wanted.position AS position, ${textColumn("value")}
             FROM wanted JOIN connecta_kv ON connecta_kv.key = wanted.key AND ${live}`,
            params: batch,
          });
          for (const row of rows)
            values[offset + row.position] = textOf(
              row.value,
              row.value_bytes,
              `the stored value of ${JSON.stringify(keys[offset + row.position])}`,
            );
        }
        return values;
      });
    },
    setMany(entries, opts) {
      return Effect.gen(function* () {
        if (entries.length > 64) throw new RangeError("setMany accepts at most 64 rows");
        for (const [key] of entries) validateStorageKey(key);
        const expiry = expiryOptions(opts);
        if (!entries.length) return;
        yield* ensure();
        const changes = yield* driver.batch([
          expirySweep(),
          ...entries.map(([key, value]) =>
            sql(
              `INSERT INTO connecta_kv (key, value, expires_at_ms) VALUES (?, ?, ${expiry.expression})
           ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at_ms = excluded.expires_at_ms`,
              key,
              value,
              expiry.value,
            ),
          ),
        ]);
        if (changes.length !== entries.length + 1 || changes.slice(1).some((changed) => changed !== 1))
          throw new Error("SQL multi-set confirmation is incomplete");
      });
    },
    set(key, value, opts) {
      return Effect.gen(function* () {
        validateStorageKey(key);
        yield* ensure();
        const expiry = expiryOptions(opts);
        yield* driver.batch([
          expirySweep(),
          sql(
            `INSERT INTO connecta_kv (key, value, expires_at_ms)
           VALUES (?, ?, ${expiry.expression})
           ON CONFLICT (key) DO UPDATE SET
             value = excluded.value, expires_at_ms = excluded.expires_at_ms`,
            key,
            value,
            expiry.value,
          ),
        ]);
      });
    },
    delete(key) {
      return Effect.gen(function* () {
        validateStorageKey(key);
        yield* ensure();
        yield* driver.run(sql("DELETE FROM connecta_kv WHERE key = ?", key));
      });
    },
    list(prefix) {
      return Effect.gen(function* () {
        validateStorageKey(prefix);
        yield* ensure();
        const end = keyAbovePrefix(prefix);
        const rows = yield* driver.all<{
          key: string;
        }>(
          sql(
            `SELECT key FROM connecta_kv
           WHERE key >= ? ${end === undefined ? "" : "AND key < ?"}
             AND substr(CAST(key AS BLOB), 1, length(CAST(? AS BLOB))) = CAST(? AS BLOB)
             AND ${live}`,
            prefix,
            ...(end === undefined ? [] : [end]),
            prefix,
            prefix,
          ),
        );
        return rows.map((row) => row.key).sort();
      });
    },
    compareAndSet(key, expected, next, opts) {
      return Effect.gen(function* () {
        validateStorageKey(key);
        yield* ensure();
        if (next === null && expected === null) {
          return (yield* current(key)) === null;
        }
        if (next === null) {
          return (
            (yield* runCas(sql(`DELETE FROM connecta_kv WHERE key = ? AND ${live} AND value = ?`, key, expected))) > 0
          );
        }
        let expiry: ReturnType<typeof expiryOptions>;
        try {
          expiry = expiryOptions(opts);
        } catch (error) {
          if ((yield* current(key)) !== expected) return false;
          throw error;
        }
        if (expected === null) {
          return (
            (yield* runCas(
              sql(
                `INSERT INTO connecta_kv (key, value, expires_at_ms)
           VALUES (?, ?, ${expiry.expression})
           ON CONFLICT (key) DO UPDATE SET
             value = excluded.value, expires_at_ms = excluded.expires_at_ms
           WHERE connecta_kv.expires_at_ms IS NOT NULL
             AND connecta_kv.expires_at_ms <= ${now}`,
                key,
                next,
                expiry.value,
              ),
            )) > 0
          );
        }
        return (
          (yield* runCas(
            sql(
              `UPDATE connecta_kv SET value = ?, expires_at_ms = ${expiry.expression}
         WHERE key = ? AND ${live} AND value = ?`,
              next,
              expiry.value,
              key,
              expected,
            ),
          )) > 0
        );
      });
    },
  };
}
const ACTIVITY_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS tool_call_activity (
    id              TEXT PRIMARY KEY,
    occurred_at_ms  INTEGER NOT NULL,
    request_id      TEXT NOT NULL,
    actor_kind      TEXT NOT NULL,
    actor_id        TEXT,
    actor_namespace TEXT,
    connector_id    TEXT NOT NULL,
    tool_name       TEXT NOT NULL,
    source          TEXT NOT NULL,
    outcome         TEXT NOT NULL,
    duration_ms     INTEGER NOT NULL,
    attempts        INTEGER NOT NULL,
    error_code      TEXT,
    friction        TEXT,
    approval        TEXT,
    package_version TEXT,
    server_name     TEXT NOT NULL,
    server_version  TEXT NOT NULL,
    client_name     TEXT,
    client_version  TEXT,
    deployment_id   TEXT,
    classification  TEXT,
    result_bytes    INTEGER,
    event_kind      TEXT,
    drift_kind      TEXT,
    added_tools     INTEGER,
    removed_tools   INTEGER,
    changed_tools   INTEGER,
    pool_name       TEXT,
    actor_basis     TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS tool_call_activity_recent
    ON tool_call_activity (occurred_at_ms DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS tool_call_activity_connector_recent
    ON tool_call_activity (connector_id, occurred_at_ms DESC, id DESC)`,
];
const LATER_ACTIVITY_COLUMNS = [
  "actor_namespace",
  "friction",
  "approval",
  "client_name",
  "client_version",
  "package_version",
  "classification",
  "result_bytes",
  "event_kind",
  "drift_kind",
  "added_tools",
  "removed_tools",
  "changed_tools",
  "pool_name",
  "actor_basis",
];
interface ActivityRow {
  classification: string | null;
  result_bytes: number | null;
  event_kind: string | null;
  drift_kind: string | null;
  added_tools: number | null;
  removed_tools: number | null;
  changed_tools: number | null;
  pool_name: string | null;
  actor_basis: string | null;
  id: string;
  occurred_at_ms: number;
  request_id: string;
  actor_kind: string;
  actor_id: string | null;
  actor_namespace: string | null;
  connector_id: string;
  tool_name: string;
  source: ToolCallActivityEvent["source"];
  outcome: ToolCallActivityEvent["outcome"];
  duration_ms: number;
  attempts: number;
  error_code: string | null;
  friction: ToolCallActivityEvent["friction"] | null;
  approval: ToolCallActivityEvent["approval"] | null;
  package_version: string | null;
  server_name: string;
  server_version: string;
  client_name: string | null;
  client_version: string | null;
  deployment_id: string | null;
}
const ACTIVITY_TEXT_COLUMNS = [
  "id",
  "request_id",
  "actor_kind",
  "actor_id",
  "actor_namespace",
  "connector_id",
  "tool_name",
  "source",
  "outcome",
  "error_code",
  "friction",
  "approval",
  "package_version",
  "server_name",
  "server_version",
  "client_name",
  "client_version",
  "deployment_id",
  "classification",
  "event_kind",
  "drift_kind",
  "pool_name",
  "actor_basis",
] as const;
const ACTIVITY_SELECT = `SELECT occurred_at_ms, duration_ms, attempts, result_bytes, added_tools, removed_tools, changed_tools,
  ${ACTIVITY_TEXT_COLUMNS.map(textColumn).join(",\n  ")}
  FROM tool_call_activity`;
function activityRow(read: Record<string, unknown>): ActivityRow {
  const row: Record<string, unknown> = {
    occurred_at_ms: read.occurred_at_ms,
    duration_ms: read.duration_ms,
    attempts: read.attempts,
    result_bytes: read.result_bytes,
    added_tools: read.added_tools,
    removed_tools: read.removed_tools,
    changed_tools: read.changed_tools,
  };
  for (const column of ACTIVITY_TEXT_COLUMNS) {
    row[column] = textOf(
      read[column] as string | null,
      read[`${column}_bytes`] as TextBytes | null,
      `activity column ${column}`,
    );
  }
  return row as unknown as ActivityRow;
}
function parseOperation(raw: string | null): unknown {
  try {
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function rowToEvent(row: ActivityRow): ToolCallActivityEvent {
  const friction =
    row.event_kind === "operation" ? undefined : (row.friction ?? agentFrictionForCode(row.error_code ?? undefined));
  const packageVersion = activityPackageVersion(row.package_version);
  const clientName = activityClientFact(row.client_name, "name");
  const clientVersion = activityClientFact(row.client_version, "version");
  return {
    schemaVersion: 1,
    id: row.id,
    occurredAt: new Date(row.occurred_at_ms).toISOString(),
    requestId: row.request_id,
    ...activityBehaviorFacts({
      classification: row.classification,
      resultBytes: row.result_bytes,
      kind: row.event_kind,
      operation: row.event_kind === "operation" ? parseOperation(row.drift_kind) : undefined,
      pool: row.pool_name,
      actorBasis: row.actor_basis,
      drift: {
        kind: row.drift_kind,
        addedTools: row.added_tools,
        removedTools: row.removed_tools,
        changedTools: row.changed_tools,
      },
    }),
    actor: {
      kind: row.actor_kind as ToolCallActivityEvent["actor"]["kind"],
      ...(row.actor_id ? { id: row.actor_id } : {}),
      ...(row.actor_namespace ? { namespace: row.actor_namespace } : {}),
    },
    connectorId: row.connector_id,
    toolName: row.tool_name,
    address: `${row.connector_id}.${row.tool_name}`,
    source: row.source,
    outcome: row.outcome,
    durationMs: row.duration_ms,
    attempts: row.attempts,
    ...(row.error_code ? { errorCode: row.error_code } : {}),
    ...(friction ? { friction } : {}),
    ...(row.approval ? { approval: row.approval } : {}),
    ...(packageVersion !== undefined ? { packageVersion } : {}),
    serverName: row.server_name,
    serverVersion: row.server_version,
    ...(clientName !== undefined ? { clientName } : {}),
    ...(clientVersion !== undefined ? { clientVersion } : {}),
    ...(row.deployment_id ? { deploymentId: row.deployment_id } : {}),
  };
}
function encodeCursor(occurredAtMs: number, id: string): string {
  return btoa(`${occurredAtMs}:${id}`);
}
function decodeCursor(value: string): {
  occurredAtMs: number;
  id: string;
} {
  let decoded: string;
  try {
    decoded = atob(value);
  } catch {
    throw new InvalidActivityCursorError();
  }
  const separator = decoded.indexOf(":");
  const occurredAtMs = Number(decoded.slice(0, separator));
  const id = decoded.slice(separator + 1);
  if (separator < 1 || !Number.isSafeInteger(occurredAtMs) || occurredAtMs < 0 || !/^[0-9a-f-]{36}$/i.test(id)) {
    throw new InvalidActivityCursorError();
  }
  return { occurredAtMs, id };
}
const SQL_ACTIVITY_OPTIONS = optionsOf<SqlActivityOptions>()(keys("retentionDays"));
const RETENTION_SWEEP_ROWS = 16;
const DEFAULT_ACTIVITY_PAGE_ROWS = 50;
/**
 * One append-only row per completed downstream call. Rows carry no arguments,
 * results, generated code, or raw error messages — the store never has a
 * payload to leak.
 */
export function nativeSqlActivityStore(
  driver: NativeSqlDriver,
  kind: SqlKind,
  options: SqlActivityOptions = {},
): NativeActivityStore & Required<Pick<ActivityStore, "describe">> {
  const factory = kind === "d1" ? "d1ActivityStore()" : "sqliteActivityStore()";
  const { retentionDays = 90 } = assertKnownOptions(options, factory, SQL_ACTIVITY_OPTIONS);
  if (typeof retentionDays !== "number" || !(retentionDays > 0) || !Number.isFinite(retentionDays)) {
    throw new ConfigError(`${factory}.retentionDays must be a positive number of days.`);
  }
  const retentionMs = retentionDays * 24 * 60 * 60 * 1000;
  const ensure = schemaOnce(driver, (d) =>
    Effect.gen(function* () {
      yield* d.batch(ACTIVITY_SCHEMA.map((statement) => sql(statement)));
      const columns = () =>
        Effect.gen(function* () {
          return new Set(
            (yield* d.all<{
              name: string;
            }>(sql("PRAGMA table_info(tool_call_activity)"))).map((column) => column.name),
          );
        });
      let present = yield* columns();
      for (const name of LATER_ACTIVITY_COLUMNS) {
        if (present.has(name)) continue;
        const altered = yield* Effect.result(
          d.run(
            sql(
              `ALTER TABLE tool_call_activity ADD COLUMN ${name} ${["result_bytes", "added_tools", "removed_tools", "changed_tools"].includes(name) ? "INTEGER" : "TEXT"}`,
            ),
          ),
        );
        if (altered._tag === "Failure") {
          present = yield* columns();
          if (!present.has(name)) return yield* Effect.fail(altered.failure);
        }
      }
    }),
  );
  return {
    describe: () => ({
      kind,
      retentionDays,
      optionSources: { retentionDays: options.retentionDays === undefined ? "default" : "config" },
    }),
    record(event) {
      return Effect.gen(function* () {
        yield* ensure();
        const occurredAtMs = Date.parse(event.occurredAt);
        const facts = activityBehaviorFacts(event);
        yield* driver.batch([
          sql(
            `INSERT INTO tool_call_activity (
            id, occurred_at_ms, request_id, actor_kind, actor_id,
            actor_namespace, connector_id, tool_name, source, outcome,
            duration_ms, attempts, error_code, friction, approval,
            package_version, server_name, server_version, client_name, client_version, deployment_id,
            classification, result_bytes, event_kind, drift_kind, added_tools, removed_tools, changed_tools, pool_name, actor_basis
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            event.id,
            occurredAtMs,
            event.requestId,
            event.actor.kind,
            event.actor.id ?? null,
            event.actor.namespace ?? null,
            event.connectorId,
            event.toolName,
            event.source,
            event.outcome,
            event.durationMs,
            event.attempts,
            event.errorCode ?? null,
            event.kind === "operation" ? null : (event.friction ?? null),
            event.approval ?? null,
            activityPackageVersion(event.packageVersion) ?? null,
            event.serverName,
            event.serverVersion,
            activityClientFact(event.clientName, "name") ?? null,
            activityClientFact(event.clientVersion, "version") ?? null,
            event.deploymentId ?? null,
            facts.classification ?? null,
            facts.resultBytes ?? null,
            facts.kind ?? null,
            facts.kind === "operation" ? JSON.stringify(facts.operation ?? null) : (facts.drift?.kind ?? null),
            facts.drift?.addedTools ?? null,
            facts.drift?.removedTools ?? null,
            facts.drift?.changedTools ?? null,
            facts.pool ?? null,
            facts.actorBasis ?? null,
          ),
          sql(
            `DELETE FROM tool_call_activity WHERE id IN (
            SELECT id FROM tool_call_activity
            WHERE occurred_at_ms < ?
            ORDER BY occurred_at_ms ASC
            LIMIT ${RETENTION_SWEEP_ROWS}
          )`,
            Date.now() - retentionMs,
          ),
        ]);
      });
    },
    cursorAfter: (event) => encodeCursor(Date.parse(event.occurredAt), event.id),
    list({ cursor, limit, connectorId }): Effect.Effect<ActivityPage, unknown> {
      return Effect.gen(function* () {
        const boundedLimit = Number.isFinite(limit)
          ? Math.min(100, Math.max(1, Math.trunc(limit)))
          : DEFAULT_ACTIVITY_PAGE_ROWS;
        const pageSize = boundedLimit + 1;
        const position = cursor ? decodeCursor(cursor) : undefined;
        const conditions: string[] = [];
        const params: (string | number)[] = [];
        if (connectorId !== undefined) {
          conditions.push("connector_id = ?");
          params.push(connectorId);
        }
        if (position) {
          conditions.push("(occurred_at_ms < ? OR (occurred_at_ms = ? AND id < ?))");
          params.push(position.occurredAtMs, position.occurredAtMs, position.id);
        }
        yield* ensure();
        const rows = (yield* driver.all<Record<string, unknown>>(
          sql(
            `${ACTIVITY_SELECT}
             ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
             ORDER BY occurred_at_ms DESC, id DESC
             LIMIT ?`,
            ...params,
            pageSize,
          ),
        )).map(activityRow);
        const hasMore = rows.length > boundedLimit;
        const visible = hasMore ? rows.slice(0, boundedLimit) : rows;
        const last = visible.at(-1);
        return {
          events: visible.map(rowToEvent),
          ...(hasMore && last ? { nextCursor: encodeCursor(last.occurred_at_ms, last.id) } : {}),
        };
      });
    },
  };
}
