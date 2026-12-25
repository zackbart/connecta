import { afterEach, describe, expect, it } from "vitest";
import { activityHistory, type ActivityListOptions, type ToolCallActivityEvent } from "../src/activity.js";
import type { ConnectaConfigDescription } from "../src/describe-config.js";
import { googleAccount } from "../src/google-account.js";
import { createConnecta, customExecutor, type Connector, type InboundAuth } from "../src/index.js";
import { operatorUi, type OperatorUiContract } from "../src/ui.js";
import { SECRETS, VAULT_KEY, secretBearingDeployment } from "./fixtures/describe-config.js";

const BASE = "https://connecta.example";
const executor = customExecutor({ execute: async () => ({ result: null }) }, { lifecycle: "self-managed" });
const apps: Array<ReturnType<typeof createConnecta>> = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});
function deployment(config: Parameters<typeof createConnecta>[0]) {
  const app = createConnecta(config);
  apps.push(app);
  return app;
}
const human: InboundAuth = {
  kind: "human",
  interactiveOperator: true,
  activityActorNamespace: "directory",
  authorize: (request) => ({ ok: true, userId: request.headers.get("X-User") ?? "alice" }),
};
const maintainers = ["alice"];
const tools = [
  { name: "read", description: "Read metadata", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "write" },
];
function connector(
  id: string,
  extra: Partial<Omit<Connector, "staticTools">> & { staticTools?: Connector["staticTools"] | null } = {},
): Connector {
  const { staticTools = tools, ...rest } = extra;
  return {
    id,
    ...(staticTools ? { staticTools } : {}),
    listTools: async () => tools,
    callTool: async () => null,
    ...rest,
  };
}
type MaintainerView = OperatorUiContract & {
  config: ConnectaConfigDescription;
  root: NonNullable<OperatorUiContract["root"]>;
};
async function read(app: ReturnType<typeof createConnecta>, headers?: HeadersInit) {
  const response = await app.fetch(new Request(`${BASE}/ui/api/config`, headers ? { headers } : undefined));
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const body = (await response.json()) as OperatorUiContract;
  expect(body).toMatchObject({ schemaVersion: 2, role: "maintainer" });
  return body as MaintainerView;
}

describe("operator config contract", () => {
  it("INV-5 INV-6: reuses the config sentinel set and excludes secrets, raw status, and credential metadata", async () => {
    const { config, vault, storage } = secretBearingDeployment();
    await vault.set("vaulted_mcp", SECRETS.storedCredential, "operator");
    await storage.set("access-token:sentinel", SECRETS.storedAccessToken);
    for (const c of config.connectors)
      c.status = async () => ({
        state: "error",
        message: SECRETS.headerValue,
        authorizationUrl: SECRETS.storedAccessToken,
      });
    const app = deployment(config);
    const data = await read(app, { Authorization: `Bearer ${SECRETS.machineToken}` });
    const json = JSON.stringify(data);
    for (const [position, secret] of Object.entries(SECRETS)) expect(json, position).not.toContain(secret);
    expect(json).not.toContain(VAULT_KEY);
    expect(json).not.toContain("lastFour");
    expect(json).not.toContain("SENTINEL");
    expect(data.config).toEqual(app.describeConfig());
    expect(data.you.interactive).toBe(false);
    const root = data.matrix.filter((cell) => cell.pool === null);
    expect(root.every((cell) => cell.tools === "all")).toBe(true);
    expect(root.map((cell) => cell.connectorId)).toEqual(app.describeConfig().connectors.map((c) => c.id));
    expect(data.pools).toMatchObject([
      {
        name: "support",
        humanPath: "/mcp",
        agentPath: null,
        readOnly: false,
        tools: [{ connectorId: "static_api", tools: "all" }],
      },
      {
        name: "support-agents",
        humanPath: null,
        agentPath: "/agent/support-agents",
        readOnly: false,
        tools: [{ connectorId: "static_api", tools: "all" }],
      },
    ]);
  });

  it("INV-5: serves pool owner addresses only to an authenticated maintainer, never to an open deployment's anonymous caller", async () => {
    const pools = {
      mine: { tools: ["shared"], owner: "alice@example.com", members: [{ namespace: "directory", id: "bob" }] },
      group: {
        surface: "native" as const,
        executeCode: false as const,
        tools: ["shared"],
        members: [{ namespace: "directory", id: "carol" }],
      },
    };
    const open = deployment({
      connectors: [connector("shared")],
      executor,
      ui: operatorUi(),
      logger: "silent",
      readOnly: true,
      pools,
    });
    const anonymous = await read(open);
    expect(anonymous.config.pools.map((pool) => [pool.name, pool.owner])).toEqual([
      ["mine", null],
      ["group", null],
    ]);
    expect(anonymous.pools.map((pool) => [pool.name, pool.owner])).toEqual([
      ["mine", null],
      ["group", null],
    ]);
    expect(JSON.stringify(anonymous)).not.toContain("alice@example.com");
    expect(anonymous.config.pools.map((pool) => [pool.surface, pool.executeCode])).toEqual([
      ["meta", true],
      ["native", false],
    ]);
    expect(anonymous.pools.map((pool) => [pool.surface, pool.executeCode])).toEqual([
      ["meta", true],
      ["native", false],
    ]);
    expect(open.describeConfig().pools[0]?.owner).toBe("alice@example.com");

    const authenticated = deployment({
      connectors: [connector("shared")],
      executor,
      auth: human,
      maintainers,
      ui: operatorUi(),
      logger: "silent",
      readOnly: true,
      pools,
    });
    const maintainer = await read(authenticated);
    expect(maintainer.config.pools.map((pool) => [pool.name, pool.owner])).toEqual([
      ["mine", "alice@example.com"],
      ["group", null],
    ]);
    expect(maintainer.pools.map((pool) => [pool.name, pool.owner])).toEqual([
      ["mine", "alice@example.com"],
      ["group", null],
    ]);
  });

  it("INV-4: an open deployment's anonymous catalog omits a connector whose members exclude it, everywhere", async () => {
    let probes = 0;
    const restricted = connector("journal", {
      members: [{ namespace: "directory", id: "bob" }],
      listTools: async () => {
        probes++;
        return tools;
      },
      status: async () => {
        probes++;
        return { state: "ok" };
      },
    });
    const config = {
      connectors: [connector("shared"), restricted],
      executor,
      ui: operatorUi(),
      logger: "silent" as const,
      readOnly: true,
      pools: {
        team: {
          tools: ["shared", "journal"],
          writes: ["shared.write", "journal.write"],
          unlisted: ["shared", "journal"],
          members: [{ namespace: "directory", id: "bob" }],
        },
        listed: {
          tools: ["shared", "journal"],
          readOnly: ["shared", "journal"],
          members: [{ namespace: "directory", id: "carol" }],
        },
      },
    };
    const open = deployment(config);
    const anonymous = await read(open);
    expect(anonymous.config.connectors.map((c) => c.id)).toEqual(["shared"]);
    expect(
      anonymous.config.pools.map(({ tools, writes, readOnlyConnectors, unlisted }) => ({
        tools,
        writes,
        readOnlyConnectors,
        unlisted,
      })),
    ).toEqual([
      { tools: ["shared"], writes: ["shared.write"], readOnlyConnectors: [], unlisted: ["shared"] },
      { tools: ["shared"], writes: [], readOnlyConnectors: ["shared"], unlisted: [] },
    ]);
    const all = [{ connectorId: "shared", tools: "all" }];
    expect(
      anonymous.pools.map(({ tools, writes, readOnlyConnectors, unlisted }) => ({
        tools,
        writes,
        readOnlyConnectors,
        unlisted,
      })),
    ).toEqual([
      { tools: all, writes: ["shared.write"], readOnlyConnectors: [], unlisted: ["shared"] },
      { tools: all, writes: [], readOnlyConnectors: ["shared"], unlisted: [] },
    ]);
    expect(anonymous.matrix.map((cell) => cell.connectorId)).not.toContain("journal");
    expect(anonymous.live.connectors.map((row) => row.id)).toEqual(["shared"]);
    expect(JSON.stringify(anonymous)).not.toContain("journal");
    const filtered = await open.fetch(new Request(`${BASE}/ui/api/config?connector=journal`));
    expect(filtered.status).toBe(404);
    const data = await (await open.fetch(new Request(`${BASE}/ui/data`))).text();
    expect(data).toContain("shared");
    expect(data).not.toContain("journal");
    const hidden = await open.fetch(new Request(`${BASE}/ui/connectors/journal`));
    const absent = await open.fetch(new Request(`${BASE}/ui/connectors/ghost`));
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).toBe(await absent.text());
    expect(probes).toBe(0);

    const [account, mail] = googleAccount("work", {
      purpose: "Work",
      oauth: { clientId: "client-1.apps.googleusercontent.com", clientSecret: "client-secret" },
      authScope: "shared",
      products: ["gmail"],
    });
    Object.assign(account!, { members: [{ namespace: "directory", id: "bob" }] });
    const grouped = deployment({ ...config, connectors: [account!, mail!], pools: {} });
    const sharing = (await (
      await grouped.fetch(new Request(`${BASE}/ui/api/config?live=cached`))
    ).json()) as MaintainerView;
    expect(sharing.config.connectors.map((c) => [c.id, c.grantOwner])).toEqual([["work_gmail", undefined]]);
    expect(JSON.stringify(sharing)).not.toContain('"work"');

    const maintained = deployment({ ...config, auth: human, maintainers });
    const maintainer = await read(maintained);
    expect(maintainer.config.connectors.map((c) => c.id)).toEqual(["shared", "journal"]);
    expect(maintainer.pools[0]?.writes).toEqual(["shared.write", "journal.write"]);
    expect(maintainer.live.connectors.map((row) => row.id)).toEqual(["shared", "journal"]);
  });

  it("INV-1 INV-6: allows catalog descriptions and schemas, withholds invalid names, and uses registry classification", async () => {
    const listing = [
      {
        name: "safe",
        description: "Authenticated catalog text",
        inputSchema: { type: "object", description: "schema text" },
        outputSchema: { type: "string" },
        annotations: { readOnlyHint: true },
        arbitrarySecret: "SENTINEL-extra",
      },
      { name: "space SENTINEL-name", description: "Allowed description", inputSchema: { type: "object" } },
      { name: "SENTINEL\ncontrol", description: "Dropped at intake" },
      { name: "contradiction", annotations: { readOnlyHint: true, destructiveHint: true } },
    ];
    const app = deployment({
      readOnly: false,
      connectors: [
        connector("svc", {
          staticTools: null,
          listTools: async () => listing,
          status: async () => ({ state: "ok", message: "SENTINEL-status" }),
        }),
      ],
      executor,
      auth: human,
      maintainers,
      ui: operatorUi(),
      logger: "silent",
      classification: { svc: { safe: "write" } },
    });
    const data = await read(app);
    expect(data.live.connectors[0]?.tools).toEqual([
      {
        name: "safe",
        address: "svc.safe",
        description: "Authenticated catalog text",
        inputSchema: { type: "object", description: "schema text" },
        outputSchema: { type: "string" },
        annotations: { readOnlyHint: false, destructiveHint: true },
        classification: "write",
      },
      {
        name: "<withheld>",
        address: "svc.<withheld>",
        description: "Allowed description",
        inputSchema: { type: "object" },
        classification: "write",
      },
      {
        name: "contradiction",
        address: "svc.contradiction",
        annotations: { readOnlyHint: true, destructiveHint: true },
        classification: "write",
      },
    ]);
    expect(JSON.stringify(data)).not.toContain("SENTINEL");
    expect(data.live.connectors[0]?.catalogAgeMs).toBeGreaterThanOrEqual(0);
  });

  it("INV-6 INV-4: last call includes only validated time/outcome from visible tools and the personal owner", async () => {
    const event = (connectorId: string, toolName: string, occurredAt: string, extra: Record<string, unknown> = {}) =>
      ({
        connectorId,
        toolName,
        occurredAt,
        outcome: "success",
        actor: { kind: "human", id: "alice", namespace: "directory" },
        ...extra,
      }) as unknown as ToolCallActivityEvent;
    const app = deployment({
      readOnly: false,
      connectors: [connector("svc"), connector("personal", { authScope: "personal" })],
      executor,
      auth: human,
      maintainers,
      ui: operatorUi(),
      logger: "silent",
      pools: { reader: { tools: ["svc.read"], members: ["bob"] } },
      activity: activityHistory({
        store: {
          record() {},
          list: async () => ({
            events: [
              event("svc", "program", "2099-10-08T01:03:00.000Z", {
                kind: "operation",
                operation: { name: "program", connectors: ["svc"], personal: false },
              }),
              event("svc", "write", "2026-10-08T01:03:00.000Z", { pool: "reader" }),
              event("svc", "read", "2026-10-08T01:04:00.000Z", { pool: "retired" }),
              event("svc", "read", "SENTINEL-time"),
              event("svc", "read", "2026-10-08T01:02:00.000Z", { outcome: "SENTINEL-outcome" }),
              event("svc", "read", "2026-10-08T01:01:00.000Z", {
                arguments: "SENTINEL-args",
                result: "SENTINEL-result",
                errorCode: "SENTINEL-error",
                outcome: "timeout",
              }),
              event("personal", "read", "2026-10-08T01:02:00.000Z", {
                actorBasis: "principal",
                actor: { kind: "human", id: "bob", namespace: "directory" },
              }),
              event("personal", "read", "2026-10-08T01:01:00.000Z"),
              event("personal", "read", "2026-10-08T01:00:00.000Z", { actorBasis: "principal" }),
            ],
          }),
        },
      }),
    });
    const data = await read(app);
    expect(data.live.connectors.map((c) => c.lastCall)).toEqual([
      { at: "2026-10-08T01:01:00.000Z", outcome: "timeout" },
      { at: "2026-10-08T01:00:00.000Z", outcome: "success" },
    ]);
    expect(data.live.activity).toBe("available");
    for (const row of data.live.connectors) {
      const response = await app.fetch(new Request(`${BASE}/ui/connectors/${row.id}`));
      const detail = (await response.json()) as { overlay: { lastCall: unknown } };
      expect(detail.overlay.lastCall).toEqual(row.lastCall);
      expect(JSON.stringify(detail)).not.toContain("SENTINEL");
    }
    expect(JSON.stringify(data)).not.toContain("SENTINEL");
  });

  it.each(["paused", "approved"] as const)(
    "fills a connector's last call from an older row stored as %s",
    async (outcome) => {
      const occurredAt = "2026-10-08T01:00:00.000Z";
      const app = deployment({
        readOnly: false,
        connectors: [connector("svc")],
        executor,
        auth: human,
        maintainers,
        ui: operatorUi(),
        logger: "silent",
        activity: activityHistory({
          store: {
            record() {},
            list: async () => ({
              events: [
                { connectorId: "svc", toolName: "read", occurredAt, outcome } as unknown as ToolCallActivityEvent,
              ],
            }),
          },
        }),
      });
      const data = await read(app);
      expect(data.live.connectors.map((row) => row.lastCall)).toEqual([{ at: occurredAt, outcome }]);
    },
  );

  it("finds a quiet connector's last call under another connector's history with one read per detail", async () => {
    const at = (index: number) => new Date(Date.UTC(2026, 9, 8) + index * 1000).toISOString();
    const event = (index: number, connectorId: string): ToolCallActivityEvent => ({
      schemaVersion: 1,
      id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      occurredAt: at(index),
      requestId: `request-${index}`,
      actor: { kind: "human", id: "alice", namespace: "directory" },
      connectorId,
      toolName: "read",
      address: `${connectorId}.read`,
      source: "call_tool",
      outcome: "success",
      durationMs: 1,
      attempts: 1,
      serverName: "connecta",
      serverVersion: "1.0.0",
    });
    const history = [event(0, "quiet")];
    for (let index = 1; index <= 1200; index++) history.unshift(event(index, "busy"));
    const reads: ActivityListOptions[] = [];
    const app = deployment({
      readOnly: false,
      connectors: [connector("busy"), connector("quiet")],
      executor,
      auth: human,
      maintainers,
      ui: operatorUi(),
      logger: "silent",
      activity: activityHistory({
        store: {
          record() {},
          list: async (options) => {
            reads.push(options);
            const rows = history.filter((entry) => !options.connectorId || entry.connectorId === options.connectorId);
            const start = options.cursor ? Number(options.cursor) : 0;
            const end = start + options.limit;
            return { events: rows.slice(start, end), ...(end < rows.length ? { nextCursor: String(end) } : {}) };
          },
        },
      }),
    });
    const data = await read(app);
    expect(data.live.activity).toBe("available");
    expect(data.live.connectors.map((row) => [row.id, row.lastCall])).toEqual([
      ["busy", { at: at(1200), outcome: "success" }],
      ["quiet", { at: at(0), outcome: "success" }],
    ]);
    expect(reads.map((options) => options.connectorId).sort()).toEqual(["busy", "quiet"]);
    reads.length = 0;
    const detail = (await (await app.fetch(new Request(`${BASE}/ui/connectors/quiet`))).json()) as {
      overlay: { lastCall: unknown };
    };
    expect(detail.overlay.lastCall).toEqual({ at: at(0), outcome: "success" });
    expect(reads).toEqual([{ limit: 100, connectorId: "quiet" }]);
  });

  it("reads a reader that ignores connectorId once, not once per connector", async () => {
    const ids = Array.from({ length: 17 }, (_, index) => `svc${index}`);
    const at = (index: number) => new Date(Date.UTC(2026, 9, 8) + index * 1000).toISOString();
    const history = ids
      .map(
        (connectorId, index) =>
          ({
            connectorId,
            toolName: "read",
            occurredAt: at(index),
            outcome: "success",
            actor: { kind: "human", id: "alice", namespace: "directory" },
          }) as unknown as ToolCallActivityEvent,
      )
      .reverse();
    let reads = 0;
    const app = deployment({
      readOnly: false,
      connectors: ids.map((id) => connector(id)),
      executor,
      auth: human,
      maintainers,
      ui: operatorUi(),
      logger: "silent",
      activity: activityHistory({
        store: {
          record() {},
          list: async () => {
            reads++;
            return { events: history };
          },
        },
      }),
    });
    const data = await read(app);
    expect(data.live.activity).toBe("available");
    expect(data.live.connectors.map((row) => row.lastCall)).toEqual(
      ids.map((_, index) => ({ at: at(index), outcome: "success" })),
    );
    expect(reads).toBeLessThanOrEqual(8);
    reads = 0;
    const detail = (await (await app.fetch(new Request(`${BASE}/ui/connectors/svc3`))).json()) as {
      overlay: { lastCall: unknown };
    };
    expect(detail.overlay.lastCall).toEqual({ at: at(3), outcome: "success" });
    expect(reads).toBe(1);
  });

  it("INV-7: scans at most ten pages of 100 rows per connector, stops at a repeated cursor, and counts only calls", async () => {
    const at = (index: number) => new Date(Date.UTC(2026, 9, 8) + index * 1000).toISOString();
    const row = (connectorId: string, index: number, kind?: "catalog_drift") =>
      ({
        schemaVersion: 1,
        id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        occurredAt: at(index),
        requestId: `request-${index}`,
        actor: { kind: "human", id: "alice", namespace: "directory" },
        connectorId,
        toolName: "read",
        address: `${connectorId}.read`,
        source: "call_tool",
        outcome: "success",
        durationMs: 1,
        attempts: 1,
        serverName: "connecta",
        serverVersion: "1.0.0",
        ...(kind ? { kind, drift: { kind: "catalog_changed", addedTools: 1, removedTools: 0, changedTools: 0 } } : {}),
      }) as ToolCallActivityEvent;
    const reads: ActivityListOptions[] = [];
    const app = deployment({
      readOnly: false,
      connectors: [connector("endless"), connector("looping"), connector("wide")],
      executor,
      auth: human,
      maintainers,
      ui: operatorUi(),
      logger: "silent",
      activity: activityHistory({
        store: {
          record() {},
          list: async (options) => {
            reads.push(options);
            const page = Number(options.cursor ?? 0) || 0;
            if (options.connectorId === "endless")
              return { events: [row("endless", page, "catalog_drift")], nextCursor: String(page + 1) };
            if (options.connectorId === "looping")
              return { events: [row("looping", page, "catalog_drift")], nextCursor: "again" };
            return {
              events: [
                ...Array.from({ length: 100 }, (_, index) => row("wide", index, "catalog_drift")),
                row("wide", 100),
              ],
            };
          },
        },
      }),
    });
    const data = await read(app);
    expect(data.live.activity).toBe("available");
    expect(data.live.connectors.map((entry) => [entry.id, entry.lastCall])).toEqual([
      ["endless", null],
      ["looping", null],
      ["wide", null],
    ]);
    const count = (id: string) => reads.filter((options) => options.connectorId === id).length;
    expect([count("endless"), count("looping"), count("wide")]).toEqual([10, 2, 1]);
    expect(reads.every((options) => options.limit === 100)).toBe(true);
  });

  it("keeps the fallback's last calls when a redundant filtered read fails afterwards", async () => {
    const at = (index: number) => new Date(Date.UTC(2026, 9, 8) + index * 1000).toISOString();
    const event = (connectorId: string, index: number) =>
      ({
        connectorId,
        toolName: "read",
        occurredAt: at(index),
        outcome: "success",
        actor: { kind: "human", id: "alice", namespace: "directory" },
      }) as unknown as ToolCallActivityEvent;
    let reads = 0;
    const app = deployment({
      readOnly: false,
      connectors: [connector("first"), connector("second")],
      executor,
      auth: human,
      maintainers,
      ui: operatorUi(),
      logger: "silent",
      activity: activityHistory({
        store: {
          record() {},
          list: async () => {
            if (reads++ === 0) {
              await new Promise((resolve) => setTimeout(resolve, 5));
              return { events: [event("second", 2), event("first", 1)] };
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
            throw new Error("store unavailable");
          },
        },
      }),
    });
    const data = await read(app);
    expect(data.live.activity).toBe("available");
    expect(data.live.connectors.map((row) => row.lastCall)).toEqual([
      { at: at(1), outcome: "success" },
      { at: at(2), outcome: "success" },
    ]);
  });

  it("INV-6: status and catalog failures are closed problem codes, and authorization hooks never run", async () => {
    let starts = 0;
    const app = deployment({
      readOnly: false,
      connectors: [
        connector("oauth", {
          status: async () => ({ state: "auth_required", message: "SENTINEL-status" }),
          startAuth: async () => {
            starts++;
            return { state: "error" };
          },
        }),
        connector("broken", {
          status: async () => {
            throw new Error("SENTINEL-status");
          },
        }),
        connector("catalog", {
          staticTools: null,
          status: async () => ({ state: "ok" }),
          listTools: async () => {
            throw new Error("SENTINEL-catalog");
          },
        }),
      ],
      executor,
      auth: human,
      maintainers,
      ui: operatorUi(),
      logger: "silent",
    });
    const data = await read(app);
    expect(data.live.connectors.map((c) => c.problem)).toEqual([
      "oauth_required",
      "connector_unavailable",
      "catalog_failed",
    ]);
    expect(starts).toBe(0);
    expect(JSON.stringify(data)).not.toContain("SENTINEL");
  });
  it("INV-7: a probe deadline produces a typed failure and closes every connector scope", async () => {
    const closed: string[] = [];
    let aborted = false;
    const app = deployment({
      readOnly: false,
      connectors: [
        connector("slow", {
          status: (ctx) =>
            new Promise((_resolve, reject) =>
              ctx.signal!.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  reject(new Error("SENTINEL-abort"));
                },
                { once: true },
              ),
            ),
          closeScope: async () => {
            closed.push("slow");
          },
        }),
        connector("fast", {
          closeScope: async () => {
            closed.push("fast");
          },
        }),
      ],
      executor,
      auth: human,
      maintainers,
      ui: operatorUi(),
      logger: "silent",
      discovery: { probeTimeoutMs: 20, concurrency: 2 },
    });
    const data = await read(app);
    expect(data.live.connectors[0]).toMatchObject({ status: "error", problem: "connector_unavailable", tools: [] });
    expect(data.live.connectors[1]?.status).toBe("ok");
    expect(closed.sort()).toEqual(["fast", "slow"]);
    expect(aborted).toBe(true);
    expect(JSON.stringify(data)).not.toContain("SENTINEL");
  });
});

it("INV-4 INV-6: operation history requires its owner and every full connector grant", async () => {
  const operation = (
    id: string,
    connectors: string[],
    extra: Partial<ToolCallActivityEvent> = {},
  ): ToolCallActivityEvent => ({
    schemaVersion: 1,
    id,
    occurredAt: "2026-10-08T01:00:00.000Z",
    requestId: id,
    actor: { kind: "access_token", id: "assistant" },
    connectorId: connectors.length === 1 ? connectors[0]! : "$operation",
    toolName: "search",
    address: "fixed.search",
    source: "execute_code",
    outcome: "success",
    durationMs: 1,
    attempts: 1,
    serverName: "connecta",
    serverVersion: "0.1.0",
    kind: "operation",
    operation: { name: "search", connectors, personal: false },
    ...extra,
  });
  const owner = { actorBasis: "principal" as const, actor: { kind: "human", id: "alice", namespace: "directory" } };
  const rows = [
    operation("shared", ["crm", "tickets"]),
    operation("missing-pool-connector", ["crm", "tickets"], { pool: "partial" }),
    operation("address-only", ["crm"], { pool: "address" }),
    operation("human", ["crm"], { ...owner, operation: { name: "search", connectors: ["crm"], personal: true } }),
    operation("personal", ["personal"], {
      ...owner,
      operation: { name: "search", connectors: ["personal"], personal: true },
    }),
    operation("mixed-personal", ["crm", "personal"], {
      ...owner,
      operation: { name: "search", connectors: ["crm", "personal"], personal: true },
    }),
    operation("unproved-owner", ["personal"]),
    operation("removed", ["retired"]),
    operation("malformed", ["crm"], {
      operation: { name: "planted-name", connectors: ["crm"], personal: false } as never,
    }),
  ];
  const app = deployment({
    readOnly: false,
    connectors: [connector("crm"), connector("tickets"), connector("personal", { authScope: "personal" })],
    executor,
    auth: human,
    maintainers: ["alice", "bob"],
    ui: operatorUi(),
    logger: "silent",
    pools: { partial: { tools: ["crm"], members: ["carol"] }, address: { tools: ["crm.read"], members: ["dave"] } },
    activity: activityHistory({ operations: true, store: { record() {}, list: async () => ({ events: rows }) } }),
  });
  for (const user of ["alice", "bob"]) {
    const response = await app.fetch(new Request(`${BASE}/ui/activity`, { headers: { "X-User": user } }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { events: ToolCallActivityEvent[] };
    expect(body.events.map((row) => row.id)).toEqual(
      user === "alice" ? ["shared", "human", "personal", "mixed-personal"] : ["shared"],
    );
    expect(JSON.stringify(body)).not.toContain("planted-");
  }
});
