import { Effect } from "effect";
import { operationActivity } from "../src/operation-activity.js";
import { InvocationFailure } from "../src/invocation-failure.js";
import { runEdge } from "../src/runtime/run.js";
import { describe, expect, it, vi } from "vitest";
import {
  activityBehaviorFacts,
  activityClientFact,
  activityHistory,
  recordToolActivity,
  type ActivityPage,
  type ActivityRequestContext,
  type ActivityStore,
  type ToolCallActivityEvent,
} from "../src/activity.js";
import { api } from "../src/connectors/api.js";
import { createExecuteTool } from "../src/execute.js";
import { createMetaTools } from "../src/meta-tools.js";
import { openSqlite, sqliteActivityStore } from "../src/sqlite.js";
import type { Connector, InboundAuth } from "../src/types.js";
import { scriptedExecutor } from "./fixtures/misc.js";
import { createTestConnecta, makeRegistry, required, silentLogger } from "./helpers.js";
import { machineAuth, TEST_MACHINE_NAMESPACE } from "./helpers/machine-auth.js";

const EVENT: ToolCallActivityEvent = {
  schemaVersion: 1,
  id: "11111111-1111-4111-8111-111111111111",
  occurredAt: "2026-07-23T12:00:00.000Z",
  requestId: "22222222-2222-4222-8222-222222222222",
  actor: { kind: "clerk", id: "user_123" },
  connectorId: "notes",
  toolName: "search",
  address: "notes.search",
  source: "call_tool",
  outcome: "success",
  durationMs: 42,
  attempts: 1,
  serverName: "connecta",
  serverVersion: "0.1.0",
  deploymentId: "test",
};

describe("activity delivery", () => {
  it("attaches rejected async writes to waitUntil without throwing", async () => {
    const deferred: Promise<unknown>[] = [];
    const warnings: unknown[][] = [];
    const context: ActivityRequestContext = {
      recordTool: recordToolActivity,
      sink: {
        async record() {
          throw new Error("D1 unavailable");
        },
      },
      actor: { kind: "clerk", id: "user_123" },
      requestId: EVENT.requestId,
      serverInfo: { name: "connecta", version: "0.1.0" },
      defer(promise) {
        deferred.push(promise);
      },
      logger: {
        ...silentLogger,
        warn: (...args) => warnings.push(args),
      },
    };

    expect(() =>
      recordToolActivity(context, {
        connectorId: "notes",
        toolName: "search",
        address: "notes.search",
        source: "call_tool",
        outcome: "success",
        durationMs: 12,
        attempts: 1,
      }),
    ).not.toThrow();
    expect(deferred).toHaveLength(1);
    await Promise.all(deferred);
    expect(warnings).toHaveLength(1);
  });

  it("clamps an invented identity so the event cannot carry a payload", async () => {
    const events: ToolCallActivityEvent[] = [];
    const activity: ActivityRequestContext = {
      recordTool: recordToolActivity,
      sink: {
        record(event) {
          events.push(event);
        },
      },
      actor: { kind: "bearer" },
      requestId: EVENT.requestId,
      serverInfo: { name: "connecta", version: "0.1.0" },
      logger: silentLogger,
    };
    const tools = createMetaTools(
      makeRegistry([
        api("real", {
          tools: [
            {
              name: "read",
              description: "Read a value",
              annotations: { readOnlyHint: true },
              handler: () => ({ ok: true }),
            },
          ],
        }),
      ]),
      "https://connecta.test",
      { activity },
    );

    await tools.callTool({ address: `${"z".repeat(40_000)}.read` });

    const event = required(events[0]);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(event).length).toBeLessThan(1_000);
    expect(event.connectorId.startsWith("zzzz")).toBe(true);
    expect(event.connectorId.endsWith("…")).toBe(true);
    expect(event.toolName).toBe("read");
    expect(event.address.endsWith("…")).toBe(true);
    expect(event.errorCode).toBe("unknown_address");
    expect(event.friction).toBe("tool_not_found");
  });
});

describe("the record boundary", () => {
  const record = (
    input: Partial<Parameters<typeof recordToolActivity>[1]> = {},
    context: Partial<ActivityRequestContext> = {},
  ) => {
    const events: ToolCallActivityEvent[] = [];
    recordToolActivity(
      {
        sink: { record: (event) => void events.push(event) },
        actor: { kind: "clerk", id: "user_123" },
        requestId: EVENT.requestId,
        serverInfo: { name: "connecta", version: "0.1.0" },
        logger: silentLogger,
        ...context,
      },
      {
        connectorId: "notes",
        toolName: "search",
        address: "notes.search",
        source: "call_tool",
        outcome: "success",
        durationMs: 1,
        attempts: 1,
        ...input,
      },
    );
    expect(events).toHaveLength(1);
    return events[0]!;
  };

  it("keeps a connector or tool name of 128 bytes and an address of 257 whole, and cuts one byte more to its first bytes and a marker", () => {
    const whole = record({ connectorId: "c".repeat(128), toolName: "t".repeat(128), address: "a".repeat(257) });
    expect([whole.connectorId, whole.toolName, whole.address]).toEqual([
      "c".repeat(128),
      "t".repeat(128),
      "a".repeat(257),
    ]);
    const cut = record({ connectorId: "c".repeat(129), toolName: "t".repeat(129), address: "a".repeat(258) });
    expect([cut.connectorId, cut.toolName, cut.address]).toEqual([
      `${"c".repeat(128)}…`,
      `${"t".repeat(128)}…`,
      `${"a".repeat(257)}…`,
    ]);
  });

  it("accepts client names of 1 to 64 characters and versions of 1 to 32 in their grammars, and nothing else", () => {
    const names = {
      accepted: ["a", "@", "9", "@scope/client", "My Client 1.0_beta+x-y", "n".repeat(64)],
      refused: [
        "",
        "n".repeat(65),
        ".lead",
        "-lead",
        " lead",
        "/lead",
        "_lead",
        "+lead",
        "name:x",
        "naïve",
        "tab\tname",
        "name\n",
        "name\r",
        "constructor",
        "prototype",
        "__proto__",
      ],
    };
    const versions = {
      accepted: ["1", "v", "1.0.0-beta+build_2", "9".repeat(32)],
      refused: [
        "",
        "9".repeat(33),
        ".1",
        "-1",
        "_1",
        "+1",
        "@1",
        "1 0",
        "1/0",
        "1@0",
        "1:0",
        "1.0\n",
        "constructor",
        "prototype",
      ],
    };
    for (const [field, cases] of [
      ["name", names],
      ["version", versions],
    ] as const) {
      for (const value of cases.accepted) expect(activityClientFact(value, field), `${field} ${value}`).toBe(value);
      for (const value of cases.refused) expect(activityClientFact(value, field), `${field} ${value}`).toBeUndefined();
      expect(activityClientFact(42, field)).toBeUndefined();
    }
  });

  it("re-checks client facts as it records and copies nothing else from the client's envelope", () => {
    const clientInfo = {
      name: "client",
      version: "1.0.0",
      title: "planted-title",
    } as NonNullable<ActivityRequestContext["clientInfo"]>;
    const event = record({}, { clientInfo });
    expect(event).toMatchObject({ clientName: "client", clientVersion: "1.0.0" });
    expect(JSON.stringify(event)).not.toContain("planted-");
    const refused = record({}, { clientInfo: { name: "client\n", version: "1.0\n" } });
    expect(refused).not.toHaveProperty("clientName");
    expect(refused).not.toHaveProperty("clientVersion");
    const agent = record({}, { userAgent: { name: "curl", version: "8.0.1" } });
    expect(agent).toMatchObject({ clientName: "curl", clientVersion: "8.0.1" });
    expect(
      record({}, { clientInfo: { name: "client", version: "1.0.0" }, userAgent: { name: "curl", version: "8.0.1" } }),
    ).toMatchObject({
      clientName: "client",
      clientVersion: "1.0.0",
    });
  });

  it("keeps a pool name of any length in its grammar, and withholds an invalid one rather than recording no pool", () => {
    expect(record({}, { pool: "team-1_a" }).pool).toBe("team-1_a");
    expect(record({}, { pool: "p".repeat(300) }).pool).toBe("p".repeat(300));
    expect(record({}).pool).toBeUndefined();
    for (const pool of ["", "Team", "team.a", "team\n", 42])
      expect(activityBehaviorFacts({ pool }).pool, JSON.stringify(pool)).toBe("<withheld>");
    expect(activityBehaviorFacts({ pool: null })).not.toHaveProperty("pool");
  });

  it("records only connecta's own error codes, and a caller's friction class over the code's", () => {
    expect(record({ outcome: "error", errorCode: "unknown_address" })).toMatchObject({
      errorCode: "unknown_address",
      friction: "tool_not_found",
    });
    const planted = record({ outcome: "error", errorCode: "planted-vendor-code" as never });
    expect(planted).not.toHaveProperty("errorCode");
    expect(planted).not.toHaveProperty("friction");
    expect(record({ outcome: "error", errorCode: "unknown_address", friction: "schema_retry" }).friction).toBe(
      "schema_retry",
    );
    expect(record({ friction: "result_too_large" })).toMatchObject({
      outcome: "success",
      friction: "result_too_large",
    });
    expect(record({ kind: "operation", friction: "result_too_large" })).not.toHaveProperty("friction");
  });

  it("leaves the caller unaffected when a sink throws as it records, and logs the failure", () => {
    const warnings: unknown[][] = [];
    expect(() =>
      recordToolActivity(
        {
          sink: {
            record() {
              throw new Error("store refused");
            },
          },
          actor: { kind: "clerk" },
          requestId: EVENT.requestId,
          serverInfo: { name: "connecta", version: "0.1.0" },
          logger: { ...silentLogger, warn: (...args) => void warnings.push(args) },
        },
        {
          connectorId: "notes",
          toolName: "search",
          address: "notes.search",
          source: "call_tool",
          outcome: "success",
          durationMs: 1,
          attempts: 1,
        },
      ),
    ).not.toThrow();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]![0]).toBe("[connecta] activity record failed");
  });
});

it("refuses an option activityHistory() does not define", () => {
  expect(() => activityHistory({ store: { record() {} }, retention: 30 } as never)).toThrow(
    "Unknown option: activityHistory().retention.",
  );
});

it("operation metadata never carries planted query, code, identifiers or errors and keeps off-state unchanged", () => {
  expect(activityHistory({ store: { record() {} } }).recordOperation).toBeUndefined();
  expect(() => activityHistory({ store: { record() {} }, operations: "yes" as never })).toThrow(/boolean/);
  const rows: ToolCallActivityEvent[] = [];
  const module = activityHistory({
    operations: true,
    store: {
      record: (event) => {
        rows.push(event);
      },
    },
  });
  const context: ActivityRequestContext = {
    sink: module.store,
    recordOperation: module.recordOperation,
    actor: { kind: "access_token", id: "assistant" },
    requestId: "request",
    serverInfo: { name: "connecta", version: "0.1.0" },
    logger: silentLogger,
  };
  module.recordOperation!(context, {
    operation: {
      name: "search",
      connectors: ["notes"],
      personal: false,
      query: "planted-query",
      code: "planted-code",
      id: "planted-result-id",
    } as never,
    durationMs: 3,
    outcome: "error",
    errorCode: "planted-error" as never,
  });
  expect(rows[0]).toMatchObject({
    kind: "operation",
    toolName: "search",
    source: "execute_code",
    operation: { name: "search", connectors: ["notes"], personal: false },
  });
  expect(JSON.stringify(rows)).not.toContain("planted-");
  for (const writes of [{ succeeded: 1, failed: -1, unknown: 0 }, { succeeded: 1, failed: 0 }, "planted-writes"]) {
    module.recordOperation!(context, {
      operation: { name: "program", connectors: ["notes"], personal: false, writes } as never,
      durationMs: 1,
      outcome: "success",
    });
  }
  expect(rows).toHaveLength(1);
  module.recordOperation!(context, {
    operation: {
      name: "program",
      connectors: ["notes"],
      personal: false,
      writes: { succeeded: 2, failed: 1, unknown: 0, address: "planted-address" },
    } as never,
    durationMs: 1,
    outcome: "success",
  });
  expect(rows[1]?.operation?.writes).toEqual({ succeeded: 2, failed: 1, unknown: 0 });
  expect(JSON.stringify(rows)).not.toContain("planted-");
});

it("INV-9: a sent write whose failure cannot be recorded still answers as an unknown outcome", async () => {
  const context: ActivityRequestContext = {
    sink: { record: () => undefined },
    recordTool: () => {
      throw new Error("activity store down");
    },
    actor: { kind: "access_token", id: "assistant" },
    requestId: "request",
    serverInfo: { name: "connecta", version: "0.1.0" },
    logger: silentLogger,
  };
  let sends = 0;
  const registry = makeRegistry([
    api("notes", {
      tools: [
        {
          name: "save",
          description: "Save a note",
          annotations: { readOnlyHint: false },
          handler: () => {
            sends++;
            throw new Error("connection reset");
          },
        },
      ],
    }),
  ]);
  const result = await createExecuteTool(
    registry,
    "https://connecta.test",
    scriptedExecutor(async (fns) => {
      await fns.call!("notes.save", { text: "hello" }).catch(() => undefined);
      return "saved";
    }),
    silentLogger,
    context,
  )({ code: "async () => 'saved'" });

  expect(sends).toBe(1);
  expect(result.structuredContent).toMatchObject({
    error: { code: "write_outcome_unknown", retryable: false, writes: { succeeded: 0, failed: 0, unknown: 1 } },
  });
  expect(JSON.stringify(result.structuredContent)).not.toContain('"result"');
});

it.each([false, true])(
  "records a terminal budget stop as one program row with route and write counts (operations %s)",
  async (operations) => {
    const rows: ToolCallActivityEvent[] = [];
    const module = activityHistory({ operations, store: { record: (event) => void rows.push(event) } });
    const context: ActivityRequestContext = {
      sink: module.store,
      recordTool: module.recordTool,
      recordOperation: module.recordOperation,
      actor: { kind: "access_token", id: "assistant" },
      requestId: "request",
      serverInfo: { name: "connecta", version: "0.1.0" },
      logger: silentLogger,
    };
    const registry = makeRegistry([
      api("notes", {
        tools: [
          { name: "read", description: "Read a note", annotations: { readOnlyHint: true }, handler: () => ({ ok: 1 }) },
          {
            name: "save",
            description: "Save a note",
            annotations: { readOnlyHint: false },
            handler: () => {
              if (saveFails) throw new Error("planted-write-failure");
              return { saved: true };
            },
          },
        ],
      }),
    ]);
    let saveFails = false;
    const program = (calls: number, readProgram = false) =>
      createExecuteTool(
        registry,
        "https://connecta.test",
        scriptedExecutor(async (fns) => {
          if (!readProgram) await fns.call!("notes.save", { text: "planted-argument" }).catch(() => undefined);
          for (let n = readProgram ? 0 : 1; n < calls; n++) await fns.call!("notes.read", {});
          return "planted-return";
        }),
        silentLogger,
        context,
        { maxHostCalls: 2, readProgram },
      )({ code: "async () => 'planted-code'" });

    const stopped = await program(3);
    expect(stopped.structuredContent).toMatchObject({ error: { code: "budget_exceeded" } });
    const programRows = rows.filter((row) => row.kind === "operation");
    expect(programRows).toHaveLength(1);
    expect(programRows[0]).toMatchObject({
      toolName: "program",
      source: "execute_code",
      outcome: "error",
      errorCode: "budget_exceeded",
      operation: {
        name: "program",
        connectors: ["notes"],
        hostCalls: { attempted: 3, admitted: 2, succeeded: 2, failed: 1 },
        writes: { succeeded: 1, failed: 0, unknown: 0 },
      },
    });
    expect(rows.filter((row) => row.kind === undefined).map((row) => row.address)).toEqual([
      "notes.save",
      "notes.read",
    ]);

    rows.splice(0);
    saveFails = true;
    const unknown = await program(3);
    saveFails = false;
    expect(unknown.structuredContent).toMatchObject({ error: { code: "write_outcome_unknown" } });
    expect(rows.filter((row) => row.kind === "operation")).toMatchObject([
      { errorCode: "budget_exceeded", operation: { writes: { succeeded: 0, failed: 0, unknown: 1 } } },
    ]);

    rows.splice(0);
    expect((await program(2)).isError).not.toBe(true);
    expect((await program(2, true)).isError).not.toBe(true);
    const finished = rows.filter((row) => row.kind === "operation");
    if (!operations) expect(finished).toHaveLength(0);
    else {
      expect(finished.map((row) => [row.source, row.outcome, row.operation?.writes])).toEqual([
        ["execute_code", "success", { succeeded: 1, failed: 0, unknown: 0 }],
        ["execute_read_code", "success", { succeeded: 0, failed: 0, unknown: 0 }],
      ]);
      expect(finished.every((row) => row.errorCode === undefined && row.durationMs >= 0)).toBe(true);
    }
    expect(JSON.stringify(rows)).not.toContain("planted-");
  },
);

it("records top-level search, skill, result, authorize and refresh operations once, including refusals", async () => {
  const rows: ToolCallActivityEvent[] = [];
  const module = activityHistory({
    operations: true,
    store: {
      record: (event) => {
        rows.push(event);
      },
    },
  });
  const context: ActivityRequestContext = {
    sink: module.store,
    recordOperation: module.recordOperation,
    actor: { kind: "access_token", id: "assistant" },
    requestId: "request",
    serverInfo: { name: "connecta", version: "0.1.0" },
    logger: silentLogger,
  };
  const registry = makeRegistry([
    api("notes", {
      tools: [
        {
          name: "read",
          description: "Read a note",
          annotations: { readOnlyHint: true },
          handler: () => ({ ok: true }),
        },
      ],
    }),
  ]);
  const tools = createMetaTools(registry, "https://connecta.test", { activity: context });
  await tools.searchTools({ query: "planted-query" });
  await tools.skills({ name: "usage" });
  expect((await tools.readResult({ id: "planted-result-id" })).isError).toBe(true);
  expect((await tools.authorizeConnector({ connector: "planted-connector" })).isError).toBe(true);
  expect((await tools.refreshCatalog({ connector: "planted-connector" })).isError).toBe(true);
  expect((await tools.refreshCatalog({ connector: "notes" })).isError).toBeFalsy();
  expect(rows.map((row) => row.operation?.name)).toEqual([
    "search",
    "skill",
    "result",
    "authorize",
    "refresh",
    "refresh",
  ]);
  expect(rows.map((row) => row.outcome)).toEqual(["success", "success", "error", "error", "error", "success"]);
  expect(rows[4]).toMatchObject({ connectorId: "notes", toolName: "refresh", address: "notes.refresh" });
  expect(rows[3]).toMatchObject({ connectorId: "notes", toolName: "authorize", address: "notes.authorize" });
  expect(rows.every((row) => row.friction === undefined)).toBe(true);
  expect(JSON.stringify(rows)).not.toContain("planted-");
});

it("marks an operation personal for a principal or when a catalog check throws, and a throwing recorder leaves its result", async () => {
  const personal: boolean[] = [];
  const context: ActivityRequestContext = {
    sink: { record: () => {} },
    recordOperation: (_context, input) => {
      personal.push(input.operation.personal);
    },
    actor: { kind: "access_token", id: "assistant" },
    requestId: "request",
    serverInfo: { name: "connecta", version: "0.1.0" },
    logger: silentLogger,
  };
  const registry = (describe: () => unknown) =>
    ({ listConnectors: () => [{ id: "notes", staticTools: [], describe }] }) as unknown as Parameters<
      typeof operationActivity
    >[1];
  const open = registry(() => ({ auth: { mode: "none" } }));
  await runEdge(operationActivity(context, open, "search", Effect.succeed(1)));
  await runEdge(
    operationActivity(
      { ...context, principalActor: { kind: "access_token", id: "alice" } },
      open,
      "search",
      Effect.succeed(1),
    ),
  );
  const failing = registry(() => {
    throw new Error("planted-describe");
  });
  await runEdge(operationActivity(context, failing, "search", Effect.succeed(1)));
  expect(personal).toEqual([false, true, true]);
  const throwing = {
    ...context,
    recordOperation: () => {
      throw new Error("planted-recorder");
    },
  };
  expect(await runEdge(operationActivity(throwing, open, "search", Effect.succeed(1)))).toBe(1);
});

it("reads each static connector's description once per operation and never its tools", async () => {
  const tools = vi.fn(() => []);
  const describe = vi.fn(() => ({
    auth: { mode: "none" },
    get tools() {
      return tools();
    },
  }));
  const context: ActivityRequestContext = {
    sink: { record: () => {} },
    recordOperation: () => {},
    actor: { kind: "access_token", id: "assistant" },
    requestId: "request",
    serverInfo: { name: "connecta", version: "0.1.0" },
    logger: silentLogger,
  };
  const registry = {
    listConnectors: () => ["notes", "crm"].map((id) => ({ id, staticTools: [], describe })),
  } as unknown as Parameters<typeof operationActivity>[1];
  await runEdge(operationActivity(context, registry, "search", Effect.succeed(1)));
  expect(describe).toHaveBeenCalledTimes(2);
  expect(tools).not.toHaveBeenCalled();
});

it("records an interrupted meta operation as cancelled without its abort payload", async () => {
  const rows: ToolCallActivityEvent[] = [];
  const module = activityHistory({
    operations: true,
    store: {
      record: (event) => {
        rows.push(event);
      },
    },
  });
  const context: ActivityRequestContext = {
    sink: module.store,
    recordOperation: module.recordOperation,
    actor: { kind: "access_token", id: "assistant" },
    requestId: "request",
    serverInfo: { name: "connecta", version: "0.1.0" },
    logger: silentLogger,
  };
  const controller = new AbortController();
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const pending = runEdge(
    operationActivity(context, makeRegistry([]), "describe", Effect.sync(entered).pipe(Effect.andThen(Effect.never))),
    { signal: controller.signal },
  );
  const refused = expect(pending).rejects.toThrow("planted-abort-reason");
  await ready;
  controller.abort(new Error("planted-abort-reason"));
  await refused;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: "operation", outcome: "cancelled", errorCode: "cancelled" });
  expect(JSON.stringify(rows)).not.toContain("planted-");
});

it.each(["invalid_args", "cancelled"])("preserves the internal %s operation failure", async (code) => {
  const rows: ToolCallActivityEvent[] = [];
  const module = activityHistory({
    operations: true,
    store: {
      record: (row) => {
        rows.push(row);
      },
    },
  });
  const context: ActivityRequestContext = {
    sink: module.store,
    recordOperation: module.recordOperation,
    actor: { kind: "access_token", id: "assistant" },
    requestId: "request",
    serverInfo: { name: "connecta", version: "0.1.0" },
    logger: silentLogger,
  };
  const failure = new InvocationFailure({ code, message: "planted-private-message", retryable: false });
  await expect(runEdge(operationActivity(context, makeRegistry([]), "result", Effect.fail(failure)))).rejects.toBe(
    failure,
  );
  expect(rows).toMatchObject([{ errorCode: code, outcome: code === "cancelled" ? "cancelled" : "error" }]);
  expect(JSON.stringify(rows)).not.toContain("planted-");
  let serializations = 0;
  const value = {
    toJSON() {
      serializations++;
      throw new Error("activity must not serialize a return");
    },
  };
  expect(await runEdge(operationActivity(context, makeRegistry([]), "search", Effect.succeed(value)))).toBe(value);
  expect(rows[1]?.resultBytes).toBeUndefined();
  expect(serializations).toBe(0);
});

describe("activity reads", () => {
  const BASE = "https://connecta.test";
  const DIRECTORY = "https://identity.test";
  const READ = { annotations: { readOnlyHint: true }, handler: async () => ({ ok: true }) };
  const DRIFT = { kind: "catalog_changed" as const, addedTools: 1, removedTools: 0, changedTools: 0 };
  type Row = ActivityPage["events"][number];
  type Listing = { cursor?: string; limit?: number };

  function people(label: (id: string) => string | undefined = () => undefined): InboundAuth {
    return {
      kind: "people",
      interactiveOperator: true,
      activityActorNamespace: DIRECTORY,
      activityActorLabel: async (id) => label(id),
      recognizesCredential: (request) => /^Bearer (alice|bob)$/u.test(request.headers.get("authorization") ?? ""),
      authorize(request) {
        const user = /^Bearer (alice|bob)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
        return user
          ? { ok: true, userId: user }
          : { ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) };
      },
    };
  }

  const journal: Connector = {
    id: "journal",
    description: "Journal",
    authScope: "personal",
    async listTools() {
      return [];
    },
    async callTool() {},
    async status() {
      return { state: "ok" };
    },
  };

  function row(id: string, overrides: Partial<Row> = {}): Row {
    return {
      ...EVENT,
      id,
      actor: { kind: "people", id: "bob", namespace: DIRECTORY },
      ...overrides,
    } as Row;
  }

  function reader(
    list: (listing: Listing) => ActivityPage | Promise<ActivityPage>,
    options: {
      label?: (id: string) => string | undefined;
      readGate?: (actor: { id?: string }) => boolean;
      auth?: InboundAuth[];
      store?: ActivityStore;
    } = {},
  ) {
    const listings: Listing[] = [];
    const app = createTestConnecta({
      connectors: [
        api("notes", {
          description: "Notes",
          tools: [
            { name: "search", description: "Search notes", ...READ },
            { name: "fetch", description: "Fetch a note", ...READ },
          ],
        }),
        api("wiki", { description: "Wiki", tools: [{ name: "read", description: "Read the wiki", ...READ }] }),
        api("ledger", { description: "Ledger", tools: [{ name: "read", description: "Read the ledger", ...READ }] }),
        journal,
      ],
      auth: [...(options.auth ?? []), people(options.label), machineAuth("machine")],
      maintainers: ["alice", { namespace: TEST_MACHINE_NAMESPACE, id: "machine" }],
      pools: { team: { tools: ["notes.search", "wiki"], members: ["bob"] } },
      activity: activityHistory({
        ...(options.readGate ? { readGate: options.readGate } : {}),
        store: options.store ?? {
          record() {},
          list: async (listing) => {
            listings.push(listing as Listing);
            return list(listing as Listing);
          },
        },
      }),
      publicUrl: BASE,
      logger: silentLogger,
    });
    const read = async (query = "", token = "alice") => {
      const response = await app.fetch(
        new Request(`${BASE}/ui/api/activity${query}`, { headers: { Authorization: `Bearer ${token}` } }),
      );
      return { status: response.status, body: (await response.json()) as any };
    };
    return { app, read, listings };
  }

  const ids = (body: { events: Array<{ id: string }> }) => body.events.map((event) => event.id);

  it("INV-4: shows a row only inside its endpoint's grant, a declared pool and its owner's partition", async () => {
    const operation = (connector: string, pool?: string) => ({
      kind: "operation" as const,
      toolName: "search",
      connectorId: connector,
      operation: { name: "search" as const, connectors: [connector], personal: false },
      ...(pool ? { pool } : {}),
    });
    const owned = (actor: string) => ({
      actorBasis: "principal" as const,
      actor: { kind: "people", id: actor, namespace: DIRECTORY },
    });
    const rows = [
      row("plain"),
      row("ungrammatical", { toolName: "search notes", address: "notes.search notes" }),
      row("granted-tool", { pool: "team" }),
      row("ungranted-tool", { pool: "team", toolName: "fetch", address: "notes.fetch" }),
      row("ungranted-connector", { pool: "team", connectorId: "ledger", toolName: "read", address: "ledger.read" }),
      row("undeclared-pool", { pool: "gone" }),
      row("drift-in-tool-grant", { pool: "team", kind: "catalog_drift", drift: DRIFT }),
      row("drift-in-whole-grant", { pool: "team", kind: "catalog_drift", drift: DRIFT, connectorId: "wiki" }),
      row("own-drift", { kind: "catalog_drift", drift: DRIFT, connectorId: "wiki", ...owned("alice") }),
      row("others-drift", { kind: "catalog_drift", drift: DRIFT, connectorId: "wiki", ...owned("bob") }),
      row("own-personal", { connectorId: "journal", toolName: "read", address: "journal.read", ...owned("alice") }),
      row("others-personal", { connectorId: "journal", toolName: "read", address: "journal.read", ...owned("bob") }),
      row("operation-in-tool-grant", operation("notes", "team")),
      row("operation-in-whole-grant", operation("wiki", "team")),
    ];
    const { app, read } = reader(() => ({ events: rows }));
    try {
      const { status, body } = await read();
      expect(status).toBe(200);
      expect(ids(body)).toEqual([
        "plain",
        "granted-tool",
        "drift-in-whole-grant",
        "own-drift",
        "own-personal",
        "operation-in-whole-grant",
      ]);
    } finally {
      await app.close();
    }
  });

  it("INV-6: re-checks every stored row, so stored labels, malformed client facts and operation friction never reach the reader", async () => {
    const rows = [
      row("call", {
        actor: { kind: "people", id: "bob", namespace: DIRECTORY, label: "Stored Label" } as Row["actor"],
        packageVersion: "1.2.3\nforged",
        clientName: "client\u0000name",
        clientVersion: "1.0 forged",
        friction: "tool_not_found",
      }),
      row("search", {
        kind: "operation",
        toolName: "search",
        operation: { name: "search", connectors: ["notes"], personal: false },
        friction: "tool_not_found",
        packageVersion: "1.2.3",
        clientName: "@scope/client",
        clientVersion: "1.0.0",
      }),
    ];
    const { app, read } = reader(() => ({ events: rows }));
    try {
      const [call, search] = (await read()).body.events;
      expect(call.actor).toEqual({ kind: "people", id: "bob", namespace: DIRECTORY });
      expect(call).not.toHaveProperty("packageVersion");
      expect(call).not.toHaveProperty("clientName");
      expect(call).not.toHaveProperty("clientVersion");
      expect(call.friction).toBe("tool_not_found");
      expect(search).not.toHaveProperty("friction");
      expect(search).toMatchObject({ packageVersion: "1.2.3", clientName: "@scope/client", clientVersion: "1.0.0" });
    } finally {
      await app.close();
    }
  });

  it("reads back the history-only sources, outcomes and approval that rows from older deployments carry, as stored", async () => {
    const rows = [
      row("batch", { source: "batch_call" }),
      row("resumed", { source: "resume_execution", outcome: "approved", approval: "call" }),
      row("paused", { source: "execute_code", outcome: "paused" }),
    ];
    const { app, read } = reader(() => ({ events: rows }));
    try {
      const { events } = (await read()).body;
      expect(events.map((event: Row) => [event.id, event.source, event.outcome, event.approval])).toEqual([
        ["batch", "batch_call", "success", undefined],
        ["resumed", "resume_execution", "approved", "call"],
        ["paused", "execute_code", "paused", undefined],
      ]);
    } finally {
      await app.close();
    }
  });

  it("INV-6: labels actors only on an interactive maintainer's read", async () => {
    const label = vi.fn((id: string) => (id === "bob" ? "Bob" : undefined));
    const { app, read } = reader(() => ({ events: [row("call")] }), { label });
    try {
      expect((await read("", "machine")).body.events[0].actor).toEqual({
        kind: "people",
        id: "bob",
        namespace: DIRECTORY,
      });
      expect(label).not.toHaveBeenCalled();
      expect((await read()).body.events[0].actor).toEqual({
        kind: "people",
        id: "bob",
        namespace: DIRECTORY,
        label: "Bob",
      });
    } finally {
      await app.close();
    }
  });

  it("INV-6: resolves each label from the provider of the actor's own kind, compacted and capped, and leaves a failed lookup unlabelled", async () => {
    const stranger = vi.fn(async () => "Stranger");
    const other: InboundAuth = {
      kind: "other",
      activityActorNamespace: DIRECTORY,
      activityActorLabel: stranger,
      recognizesCredential: () => false,
      authorize: () => ({ ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) }),
    };
    const label = (id: string) => {
      if (id === "carol") throw new Error("directory unavailable");
      return id === "bob" ? `  Bob \n\t Example ${"x".repeat(200)}  ` : undefined;
    };
    const rows = [row("bob"), row("carol", { actor: { kind: "people", id: "carol", namespace: DIRECTORY } })];
    const { app, read } = reader(() => ({ events: rows }), { label, auth: [other] });
    try {
      const { status, body } = await read();
      expect(status).toBe(200);
      expect(body.events[0].actor.label).toBe(`Bob Example ${"x".repeat(148)}`);
      expect(body.events[1].actor).toEqual({ kind: "people", id: "carol", namespace: DIRECTORY });
      expect(stranger).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("steps past a page boundary the reader may not see one row at a time, so its cursor never names a withheld row", async () => {
    const pages: Record<string, ActivityPage> = {
      "": { events: [row("first"), row("hidden-1", { pool: "gone" })], nextCursor: "after-hidden-1" },
      "after-hidden-1": { events: [row("hidden-2", { pool: "gone" })], nextCursor: "after-hidden-2" },
      "after-hidden-2": { events: [row("second")], nextCursor: "after-second" },
    };
    const { app, read, listings } = reader((listing) => pages[listing.cursor ?? ""]!);
    try {
      expect((await read()).body).toEqual({
        events: [expect.objectContaining({ id: "first" }), expect.objectContaining({ id: "second" })],
        nextCursor: "after-second",
      });
      expect(listings).toEqual([
        { limit: 50 },
        { cursor: "after-hidden-1", limit: 1 },
        { cursor: "after-hidden-2", limit: 1 },
      ]);
    } finally {
      await app.close();
    }
  });

  it.each([1, 2, 50])(
    "answers past withheld rows from the built-in store exactly as a custom reader stepping one row at a time, %i a page",
    async (limit) => {
      const store = sqliteActivityStore(openSqlite(":memory:"));
      const start = Date.now();
      for (let index = 0; index < 320; index++)
        await store.record(
          row(crypto.randomUUID(), {
            occurredAt: new Date(start - Math.floor(index / 3) * 1_000).toISOString(),
            ...([0, 1, 251, 252, 319].includes(index) ? {} : { pool: "gone" }),
          }),
        );
      const pagesFrom = async (options: { store?: ActivityStore }) => {
        const { app, read } = reader((listing) => store.list!({ limit, ...listing }), options);
        const pages: Array<{ events: Array<{ id: string }>; nextCursor?: string }> = [];
        try {
          do {
            const cursor = pages.at(-1)?.nextCursor;
            const { status, body } = await read(
              `?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
            );
            expect(status).toBe(200);
            pages.push(body);
          } while (pages.at(-1)!.nextCursor);
        } finally {
          await app.close();
        }
        return pages;
      };
      const stepped = await pagesFrom({});
      expect(stepped.flatMap((page) => page.events)).toHaveLength(5);
      expect(await pagesFrom({ store })).toEqual(stepped);
    },
  );

  it("INV-7: stops a built-in store's read after a thousand withheld rows", async () => {
    const store = sqliteActivityStore(openSqlite(":memory:"));
    const start = Date.now();
    for (let index = 0; index < 1_052; index++)
      await store.record(
        row(crypto.randomUUID(), {
          occurredAt: new Date(start - index * 1_000).toISOString(),
          ...(index === 1_051 ? {} : { pool: "gone" }),
        }),
      );
    const { app, read } = reader(() => ({ events: [] }), { store });
    try {
      expect((await read("?limit=50")).status).toBe(503);
      expect((await read("?limit=52")).body.events).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("bounds the cursor and page size a reader may ask for", async () => {
    const { app, read, listings } = reader(() => ({ events: [] }));
    try {
      expect(await read(`?cursor=${"c".repeat(501)}`)).toEqual({ status: 400, body: { error: "invalid cursor" } });
      for (const query of ["?limit=1000", "?limit=0", "?limit=7.9", "?limit=many"])
        expect((await read(query)).status).toBe(200);
      expect(listings).toEqual([{ limit: 100 }, { limit: 1 }, { limit: 7 }, { limit: 50 }]);
    } finally {
      await app.close();
    }
  });

  it("INV-4: an open deployment has no maintainer, so its anonymous caller reads no history", async () => {
    const list = vi.fn(async () => ({ events: [row("call")] }));
    const app = createTestConnecta({
      connectors: [
        api("notes", { description: "Notes", tools: [{ name: "search", description: "Search notes", ...READ }] }),
      ],
      activity: activityHistory({ store: { record() {}, list } }),
      publicUrl: BASE,
      logger: silentLogger,
    });
    try {
      const response = await app.fetch(new Request(`${BASE}/ui/api/activity`));
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 404,
        body: { error: "not found" },
      });
      expect(list).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("INV-4: a configured read gate refuses a maintainer it does not pass before any history is read", async () => {
    const { app, read, listings } = reader(() => ({ events: [row("call")] }), {
      readGate: (actor) => actor.id === "alice",
    });
    try {
      expect(await read("", "machine")).toEqual({ status: 403, body: { error: "forbidden" } });
      expect(listings).toEqual([]);
      expect(ids((await read()).body)).toEqual(["call"]);
    } finally {
      await app.close();
    }
  });

  it("INV-7: fails a read whose store repeats a cursor, never stops advancing, or answers a malformed page", async () => {
    let fresh = 0;
    const stores: Record<string, (listing: Listing) => ActivityPage> = {
      repeating: () => ({ events: [row("hidden", { pool: "gone" })], nextCursor: "again" }),
      endless: () => ({ events: [row("hidden", { pool: "gone" })], nextCursor: `page-${++fresh}` }),
      malformed: () => ({ events: "rows" }) as unknown as ActivityPage,
    };
    for (const [name, list] of Object.entries(stores)) {
      const { app, read, listings } = reader(list);
      try {
        expect(await read(), name).toEqual({
          status: 503,
          body: { error: "activity history is temporarily unavailable" },
        });
        expect(listings, name).toHaveLength({ repeating: 2, endless: 1_001, malformed: 1 }[name]!);
      } finally {
        await app.close();
      }
    }
  });
});
