import type { UiConnector } from "../src/operator-ui/model.js";
import { z } from "zod";
import { httpDownstream } from "./fixtures/downstream-mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accessTokens } from "../src/access-tokens.js";
import { activityHistory, type ToolCallActivityEvent } from "../src/activity.js";
import { AGENT_NAMESPACE } from "../src/agent-identity.js";
import { api } from "../src/connectors/api.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { encryptedCredentialVault } from "../src/credentials.js";
import type { DescribedMember } from "../src/describe-config.js";
import { identityStorageKey } from "../src/identity.js";
import type { ConnectaConfig } from "../src/index.js";
import type {
  OperatorGrant,
  OperatorMember,
  OperatorMemberManage,
  OperatorPoolV2,
  OperatorUiContract,
  OperatorUiContractV2,
} from "../src/operator-ui/contract.js";
import { endpointRows, matrixCell } from "../src/operator-ui/endpoints.js";
import { drive } from "../src/providers/drive/index.js";
import { gmail } from "../src/providers/gmail/index.js";
import { accessTokenKeys, agentObservationKeys } from "../src/storage/keys.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { Connector, InboundAuth, KVStorage } from "../src/types.js";
import { createTestConnecta, silentLogger, TEST_VAULT_KEY } from "./helpers.js";
import { machineAuth, TEST_MACHINE_NAMESPACE } from "./helpers/machine-auth.js";
import {
  expectMemberViewWithholds,
  memberViewExpectation,
  type MemberPartition,
} from "./helpers/operator-member-view.js";

const BASE = "https://connecta.test";
const NAMESPACE = "https://directory.test";
const PEOPLE = ["alice", "bob", "lin", "carol", "dave"] as const;
const LABELS: Record<string, string> = { alice: "Alice Example", bob: "Bob Example" };

const keys = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer);
const SERVICE_ACCOUNT = {
  clientEmail: "operator@project.iam.gserviceaccount.com",
  privateKey: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`,
};

function people(labels = true): InboundAuth {
  return {
    kind: "test-people",
    interactiveOperator: true,
    uiAuth: { kind: "clerk", frontendApiUrl: NAMESPACE, publishableKey: "pk_test_fake" },
    activityActorNamespace: NAMESPACE,
    ...(labels ? { activityActorLabel: (id: string) => LABELS[id] } : {}),
    recognizesCredential: (request) => PEOPLE.some((user) => request.headers.get("authorization") === `Bearer ${user}`),
    authorize(request) {
      const user = PEOPLE.find((candidate) => request.headers.get("authorization") === `Bearer ${candidate}`);
      return user
        ? { ok: true, userId: user }
        : { ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) };
    },
  };
}

const READ = { annotations: { readOnlyHint: true } };

function oauthConnector(id: string, authScope: "shared" | "personal", granted = false): Connector {
  return {
    id,
    authScope,
    listTools: async () => [
      { name: "read", ...READ },
      { name: "send", annotations: { readOnlyHint: false } },
    ],
    callTool: async () => null,
    status: async (ctx) => (granted || (await ctx.storage.get("token")) ? { state: "ok" } : { state: "auth_required" }),
    startAuth: async () => ({ state: "auth_required", authorizationUrl: "https://provider.test/authorize?state=s" }),
    verifyState: async () => true,
    finishAuth: async (_code, ctx) => ctx.storage.set("token", "granted"),
    disconnectAuth: async (ctx) => ctx.storage.delete("token"),
  };
}

const calendar: Connector = {
  id: "calendar",
  authScope: "personal",
  listTools: async () => [{ name: "list", ...READ }],
  callTool: async () => null,
  status: async () => ({ state: "ok" }),
  disconnectAuth: async () => {},
};

const NOTES_SLOT = {
  label: "Integration token",
  fields: [
    { name: "workspace", label: "Workspace" },
    { name: "token", label: "Token", description: "An internal integration secret" },
  ],
};
const notes = () =>
  api("notes", {
    authScope: "personal",
    credential: NOTES_SLOT,
    testCredentials: async () => ({ ok: true }),
    tools: [{ name: "query", description: "Query notes", ...READ, handler: () => null }],
  });

const wiki = () =>
  api("wiki", {
    tools: [
      { name: "read", description: "Read the wiki", ...READ, handler: () => null },
      { name: "edit", description: "Edit the wiki", annotations: { readOnlyHint: false }, handler: () => null },
    ],
  });

const apps: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function deploy(config: Omit<ConnectaConfig, "executor" | "readOnly"> & { readOnly?: boolean }) {
  const app = createTestConnecta({ logger: silentLogger, publicUrl: BASE, ...config });
  apps.push(app);
  return app;
}

function sender(app: ReturnType<typeof createTestConnecta>) {
  return (user: string | null, path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (user) headers.set("Authorization", `Bearer ${user}`);
    headers.set("Origin", BASE);
    if (init.body) headers.set("Content-Type", "application/json");
    return app.fetch(new Request(`${BASE}${path}`, { ...init, headers }));
  };
}

const principalKey = (id: string) => identityStorageKey({ namespace: NAMESPACE, id });

type Vault = ReturnType<typeof encryptedCredentialVault>;

function withMetadata(vault: Vault, metadata: Vault["metadata"]): Vault {
  return new Proxy(vault, {
    get(target, key) {
      if (key === "metadata") return metadata;
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const stalled = () => new Promise<never>(() => {});

async function team(
  options: {
    activity?: ToolCallActivityEvent[];
    storage?: KVStorage;
    probeTimeoutMs?: number;
  } = {},
) {
  const storage: KVStorage = options.storage ?? memoryStorage();
  const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
  const app = deploy({
    ...(options.probeTimeoutMs ? { discovery: { probeTimeoutMs: options.probeTimeoutMs } } : {}),
    connectors: [wiki(), oauthConnector("mail", "personal"), notes(), calendar, api("hidden", { tools: [] })],
    auth: [people(), machineAuth("machine")],
    maintainers: ["alice", { namespace: TEST_MACHINE_NAMESPACE, id: "machine" }],
    agents: ["bot", "idle", "gone"],
    accessTokens: accessTokens(storage),
    classification: { mail: { read: "read", send: "write" }, calendar: { list: "read" } },
    pools: {
      team: {
        tools: ["wiki.read", "mail", "notes", "calendar"],
        owner: "team@example.com",
        members: ["bob", "lin"],
      },
      "team-agents": {
        tools: ["wiki.read", "mail", "notes", "calendar"],
        owner: "team@example.com",
        members: ["agent:bot"],
      },
      ops: { tools: ["wiki", "hidden"], members: ["carol"] },
      "ops-agents": { tools: ["wiki", "hidden"], members: ["agent:gone"] },
    },
    ...(options.activity
      ? {
          activity: activityHistory({
            store: { record() {}, list: async () => ({ events: options.activity! }) },
          }),
        }
      : {}),
    storage,
    vault,
  });
  await vault.setAll("notes", { workspace: "acme", token: "secret-notes-token" }, "bob", await principalKey("bob"));
  return { app, storage, vault, send: sender(app) };
}

async function read(send: ReturnType<typeof sender>, user: string | null): Promise<OperatorUiContract> {
  const response = await send(user, "/ui/api/config");
  expect(response.status, String(user)).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return (await response.json()) as OperatorUiContract;
}

function poolGrants(entries: readonly string[]): OperatorGrant[] {
  const grants = new Map<string, OperatorGrant>();
  for (const entry of entries) {
    const dot = entry.indexOf(".");
    const connectorId = dot < 0 ? entry : entry.slice(0, dot);
    const current = grants.get(connectorId);
    if (dot < 0 || current?.tools === "all") {
      grants.set(connectorId, { connectorId, tools: "all" });
      continue;
    }
    const tool = { name: entry.slice(dot + 1), requireReadOnly: false };
    grants.set(connectorId, { connectorId, tools: [...(current?.tools ?? []), tool] });
  }
  return [...grants.values()];
}

function describedPools(app: ReturnType<typeof createTestConnecta>): OperatorPoolV2[] {
  const member = (reference: DescribedMember): OperatorMember =>
    reference.kind === "agent" ? reference : { ...reference, label: null };
  return app.describeConfig().pools.map((pool) => ({
    name: pool.name,
    humanPath: pool.path === "/mcp" ? pool.path : null,
    agentPath: pool.path === "/mcp" ? null : pool.path,
    readOnly: pool.readOnly,
    surface: pool.surface,
    executeCode: pool.executeCode,
    owner: pool.owner,
    tools: poolGrants([...pool.tools, ...pool.writes]),
    writes: pool.writes,
    readOnlyConnectors: pool.readOnlyConnectors,
    unlisted: pool.unlisted,
    members: (pool.members ?? []).map(member),
  }));
}

const notesManage = (actions: Array<"save" | "test" | "clear">): OperatorMemberManage => ({
  kind: "credential",
  ...NOTES_SLOT,
  actions,
});

describe("operator contract v2 server", () => {
  it("advertises kept-grant reconnect only for account-checked api OAuth (#1385)", async () => {
    const oauth = {
      authorizationEndpoint: "https://provider.test/authorize",
      tokenEndpoint: "https://provider.test/token",
      clientId: "client",
      apiOrigins: ["https://provider.test"],
    };
    const connectors = [
      api("checked", {
        authScope: "personal",
        oauth: {
          ...oauth,
          account: { identify: async () => ({ address: "bob@example.com" }), allow: "bob@example.com" },
        },
        tools: [],
      }),
      api("unchecked", { authScope: "personal", oauth, tools: [] }),
      Object.assign(remoteMcp("remote", { url: "https://provider.test/mcp", authScope: "personal" }), {
        status: async () => ({ state: "auth_required" as const }),
        listTools: async () => [],
      }),
      notes(),
    ];
    const storage = memoryStorage();
    const app = deploy({
      connectors,
      storage,
      auth: people(),
      maintainers: ["alice"],
      vault: encryptedCredentialVault(storage, TEST_VAULT_KEY),
      pools: { team: { tools: ["checked", "unchecked", "remote", "notes"], members: ["bob"] } },
    });
    const send = sender(app);
    const member = await read(send, "bob");
    expect(member.connectors.find((c) => c.id === "checked")!.manage).toEqual({
      kind: "oauth",
      actions: ["connect", "restart", "disconnect"],
      reconnectKeepsGrant: true,
    });
    for (const connector of member.connectors.filter((c) => c.id !== "checked"))
      expect(connector.manage).not.toHaveProperty("reconnectKeepsGrant");
    const response = await send("alice", "/ui/data");
    expect(response.status).toBe(200);
    const data = (await response.json()) as { connectors: UiConnector[] };
    expect(data.connectors.find((c) => c.id === "checked")).toHaveProperty("reconnectKeepsGrant", true);
    for (const connector of data.connectors.filter((c) => c.id !== "checked"))
      expect(connector).not.toHaveProperty("reconnectKeepsGrant");
  });

  it("advertises kept-grant reconnect only to someone who may manage the connector (#1385)", async () => {
    const restricted = api("restricted", {
      authScope: "personal",
      members: ["bob"],
      oauth: {
        authorizationEndpoint: "https://provider.test/authorize",
        tokenEndpoint: "https://provider.test/token",
        clientId: "client",
        apiOrigins: ["https://provider.test"],
        account: { identify: async () => ({ address: "bob@example.com" }), allow: "bob@example.com" },
      },
      tools: [],
    });
    const storage = memoryStorage();
    const app = deploy({
      connectors: [restricted],
      storage,
      auth: people(),
      maintainers: ["alice"],
      vault: encryptedCredentialVault(storage, TEST_VAULT_KEY),
      pools: { team: { tools: ["restricted"], members: ["bob"] } },
    });
    const send = sender(app);
    const summary = (await (await send("alice", "/ui/data")).json()) as { connectors: UiConnector[] };
    const row = summary.connectors.find((c) => c.id === "restricted");
    const detail = (await (await send("alice", "/ui/connectors/restricted")).json()) as UiConnector;
    expect(detail.id).toBe("restricted");
    for (const seen of [row!, detail]) {
      expect(seen.permissions).toEqual({ use: false, manageSharedAuth: false, connectPersonal: false });
      expect(seen).not.toHaveProperty("reconnectKeepsGrant");
    }
    const member = await read(send, "bob");
    expect(member.connectors.find((c) => c.id === "restricted")!.manage).toHaveProperty("reconnectKeepsGrant", true);
  });

  it("INV-4 INV-5 INV-6: each member's real view is exactly their projection from config, membership and partition", async () => {
    const { app, send } = await team();
    const pools = describedPools(app);
    const connectors = app.describeConfig().connectors;
    type Tool = { address: string; classification: "read" | "write" };
    const tools: Record<"wiki" | "mail" | "notes" | "calendar", Tool[]> = {
      wiki: [
        { address: "wiki.read", classification: "read" },
        { address: "wiki.edit", classification: "write" },
      ],
      mail: [
        { address: "mail.read", classification: "read" },
        { address: "mail.send", classification: "write" },
      ],
      notes: [{ address: "notes.query", classification: "read" }],
      calendar: [{ address: "calendar.list", classification: "read" }],
    };
    const catalog = (connected: Array<keyof typeof tools>) => connected.flatMap((id) => tools[id]);
    const mail: MemberPartition = {
      connection: { state: "auth_required", problem: "oauth_required" },
      manage: { kind: "oauth", actions: ["connect", "restart", "disconnect"] },
    };
    const calendarPartition: MemberPartition = {
      connection: { state: "ok" },
      manage: { kind: "oauth", actions: ["disconnect"] },
    };
    const bob = await read(send, "bob");
    expectMemberViewWithholds(
      bob,
      memberViewExpectation({
        member: { namespace: NAMESPACE, id: "bob" },
        pools,
        connectors,
        catalog: catalog(["wiki", "notes", "calendar"]),
        personal: {
          mail,
          notes: { connection: { state: "ok" }, manage: notesManage(["save", "test", "clear"]) },
          calendar: calendarPartition,
        },
      }),
    );
    const lin = await read(send, "lin");
    expectMemberViewWithholds(
      lin,
      memberViewExpectation({
        member: { namespace: NAMESPACE, id: "lin" },
        pools,
        connectors,
        catalog: catalog(["wiki", "calendar"]),
        personal: {
          mail,
          notes: {
            connection: { state: "credential_required", problem: "credential_required" },
            manage: notesManage(["save"]),
          },
          calendar: calendarPartition,
        },
      }),
    );
    const carol = await read(send, "carol");
    expectMemberViewWithholds(
      carol,
      memberViewExpectation({
        member: { namespace: NAMESPACE, id: "carol" },
        pools,
        connectors,
        catalog: catalog(["wiki"]),
        personal: {},
      }),
    );
    expect(bob.connectors.map((c) => `${c.id}:${c.authScope}:${c.manage.kind}`)).toEqual([
      "wiki:shared:none",
      "mail:personal:oauth",
      "notes:personal:credential",
      "calendar:personal:oauth",
    ]);
    const body = JSON.stringify([bob, lin, carol]);
    for (const absent of ["team@example.com", '"bot"', '"gone"', "alice", "secret-notes-token", "acme", "lastFour"])
      expect(body, absent).not.toContain(absent);
    expect(JSON.stringify(lin)).not.toContain('"bob"');
    expect(JSON.stringify([bob, lin])).not.toContain("hidden");
  });

  it("INV-4 INV-5: the maintainer sees owners, labelled people, every agent and the whole matrix; a member sees no owner", async () => {
    const { send } = await team();
    const alice = await read(send, "alice");
    expect(alice.root).toEqual({
      path: "/mcp",
      readOnly: false,
      maintainers: [
        { kind: "human", namespace: NAMESPACE, id: "alice", label: "Alice Example" },
        { kind: "human", namespace: TEST_MACHINE_NAMESPACE, id: "machine", label: null },
      ],
    });
    const peoplePools = [
      {
        name: "team",
        humanPath: "/mcp",
        agentPath: null,
        readOnly: false,
        surface: "meta",
        executeCode: true,
        owner: "team@example.com",
        writes: [],
        readOnlyConnectors: [],
        unlisted: [],
        tools: [
          { connectorId: "wiki", tools: [{ name: "read", requireReadOnly: false }] },
          { connectorId: "mail", tools: "all" },
          { connectorId: "notes", tools: "all" },
          { connectorId: "calendar", tools: "all" },
        ],
        members: [
          { kind: "human", namespace: NAMESPACE, id: "bob", label: "Bob Example" },
          { kind: "human", namespace: NAMESPACE, id: "lin", label: null },
        ],
      },
      {
        name: "ops",
        humanPath: "/mcp",
        agentPath: null,
        readOnly: false,
        surface: "meta",
        executeCode: true,
        owner: null,
        writes: [],
        readOnlyConnectors: [],
        unlisted: [],
        tools: [
          { connectorId: "wiki", tools: "all" },
          { connectorId: "hidden", tools: "all" },
        ],
        members: [{ kind: "human", namespace: NAMESPACE, id: "carol", label: null }],
      },
    ];
    const agentPool = (index: number, name: string) => ({
      ...peoplePools[index],
      name: peoplePools[index]!.name + "-agents",
      humanPath: null,
      agentPath: `/agent/${peoplePools[index]!.name}-agents`,
      members: [{ kind: "agent", name }],
    });
    expect(alice.pools).toEqual([peoplePools[0], agentPool(0, "bot"), peoplePools[1], agentPool(1, "gone")]);
    expect(alice.agents.map((agent) => [agent.name, agent.pools])).toEqual([
      ["bot", ["team-agents"]],
      ["idle", []],
      ["gone", ["ops-agents"]],
    ]);
    expect(alice.connectors).toEqual([]);
    expect(alice.live.connectors.map((c) => c.id)).toEqual(["wiki", "mail", "notes", "calendar", "hidden"]);
    expect(alice.matrix.map((cell) => [cell.connectorId, cell.pool, cell.tools])).toEqual([
      ["wiki", null, "all"],
      ["wiki", "team", ["read"]],
      ["wiki", "team-agents", ["read"]],
      ["wiki", "ops", "all"],
      ["wiki", "ops-agents", "all"],
      ["mail", null, "all"],
      ["mail", "team", "all"],
      ["mail", "team-agents", "all"],
      ["notes", null, "all"],
      ["notes", "team", "all"],
      ["notes", "team-agents", "all"],
      ["calendar", null, "all"],
      ["calendar", "team", "all"],
      ["calendar", "team-agents", "all"],
      ["hidden", null, "all"],
      ["hidden", "ops", "all"],
      ["hidden", "ops-agents", "all"],
    ]);
    const machine = await read(send, "machine");
    expect(machine.root?.maintainers.map((m) => m.kind === "human" && m.label)).toEqual([null, null]);
    expect((await read(send, "bob")).pools.find((pool) => pool.name === "team")).toMatchObject({
      owner: null,
      members: [],
    });
  });

  it("INV-4 INV-5 INV-6: matrix runsAs covers every variant, from real config", async () => {
    const storage = memoryStorage();
    const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
    const open = Object.assign(remoteMcp("open_mcp", { url: "https://open.example/mcp" }), {
      status: async () => ({ state: "ok" as const }),
      listTools: async () => [],
    });
    const app = deploy({
      connectors: [
        api("vaulted", { credential: { label: "API key" }, tools: [] }),
        api("bound", { credential: { label: "API key" }, tools: [] }),
        api("slot", { credential: { label: "API key" }, tools: [] }),
        oauthConnector("needs_grant", "shared"),
        oauthConnector("granted", "shared", true),
        open,
        api("coded", { tools: [] }),
        notes(),
        gmail("gmail", { purpose: "Mail", serviceAccount: SERVICE_ACCOUNT, subject: () => undefined }),
        drive("drive", { purpose: "Files", serviceAccount: SERVICE_ACCOUNT, subject: "shared@example.com" }),
      ],
      auth: people(),
      maintainers: ["alice"],
      pools: {
        owned: { tools: ["gmail", "notes"], owner: "owner@example.com", members: ["bob", "lin"] },
        group: { tools: ["gmail", "drive.search_files"], members: ["carol"] },
      },
      storage,
      vault,
    });
    const saved = await vault.set("vaulted", "secret-api-key", "alice");
    const bound = await vault.setBound!(
      "bound",
      {},
      { value: { source: "store", reference: "store://team/api-key" } },
      "alice",
    );
    await vault.setAll("notes", { workspace: "acme", token: "secret-notes-token" }, "bob", await principalKey("bob"));
    const view = await read(sender(app), "alice");
    const cell = (id: string, pool: string | null = null) =>
      view.matrix.find((c) => c.connectorId === id && c.pool === pool)?.runsAs;
    expect(cell("vaulted")).toEqual({ kind: "shared", source: "vault", savedAt: saved.updatedAt });
    expect(cell("bound")).toEqual({ kind: "shared", source: "secret", savedAt: bound.updatedAt });
    expect(cell("slot")).toEqual({ kind: "shared", source: "missing", savedAt: null });
    expect(cell("needs_grant")).toEqual({ kind: "shared", source: "missing", savedAt: null });
    expect(cell("granted")).toEqual({ kind: "shared", source: "oauth", savedAt: null });
    expect(cell("open_mcp")).toEqual({ kind: "shared", source: "unauthenticated", savedAt: null });
    expect(cell("coded")).toEqual({ kind: "shared", source: "config", savedAt: null });
    expect(cell("notes", "owned")).toEqual({ kind: "personal", connectedMembers: 1, members: 2 });
    expect(cell("notes")).toEqual({ kind: "personal", connectedMembers: 0, members: 1 });
    expect(cell("gmail")).toEqual({ kind: "workspace", humans: "self", agents: null });
    expect(cell("gmail", "owned")).toEqual({ kind: "workspace", humans: "self", agents: "owner@example.com" });
    expect(cell("gmail", "group")).toEqual({ kind: "workspace", humans: "self", agents: null });
    expect(cell("drive")).toEqual({ kind: "workspaceFixed", subject: "shared@example.com" });
    expect(cell("drive", "group")).toEqual({ kind: "workspaceFixed", subject: "shared@example.com" });
    expect(view.matrix.find((c) => c.connectorId === "drive" && c.pool === "group")?.tools).toEqual(["search_files"]);
    const body = JSON.stringify(view);
    for (const secret of ["secret-api-key", "secret-notes-token", "acme", SERVICE_ACCOUNT.privateKey])
      expect(body).not.toContain(secret);
  });

  it("INV-4: an agent pool's personal cells count no people, since agents are never members of a personal connection", async () => {
    const { send } = await team();
    const view = await read(send, "alice");
    const cell = (pool: string | null) =>
      view.matrix.find((entry) => entry.connectorId === "notes" && entry.pool === pool)?.runsAs;
    expect(cell("team")).toEqual({ kind: "personal", connectedMembers: 1, members: 2 });
    expect(cell("team-agents")).toEqual({ kind: "personal", connectedMembers: 0, members: 0 });
  });

  it("INV-4: a connector-filtered read narrows the config connectors, classification, config pool tool grants, live rows and matrix to that connector", async () => {
    const { send } = await team();
    const response = await send("alice", "/ui/api/config?connector=mail");
    expect(response.status).toBe(200);
    const view = (await response.json()) as OperatorUiContractV2;
    expect(view.config!.connectors.map((c) => c.id)).toEqual(["mail"]);
    expect(Object.keys(view.config!.classification)).toEqual(["mail"]);
    expect(view.config!.pools.map((pool) => [pool.name, pool.tools])).toEqual([
      ["team", ["mail"]],
      ["team-agents", ["mail"]],
      ["ops", []],
      ["ops-agents", []],
    ]);
    expect(view.live.connectors.map((c) => c.id)).toEqual(["mail"]);
    expect([...new Set(view.matrix.map((cell) => cell.connectorId))]).toEqual(["mail"]);
    const missing = await send("alice", "/ui/api/config?connector=ghost");
    expect({ status: missing.status, body: await missing.json() }).toEqual({
      status: 404,
      body: { error: "unknown connector" },
    });
  });

  it("INV-4 INV-5: a cell counts only the people its connector's members admit, connected only by a whole credential", async () => {
    const storage = memoryStorage();
    const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
    const failing: Connector = { ...oauthConnector("failing", "shared"), status: async () => ({ state: "error" }) };
    const app = deploy({
      connectors: [{ ...notes(), members: ["bob", "lin", "alice"] }, failing],
      auth: people(),
      maintainers: ["alice"],
      pools: { owned: { tools: ["notes", "failing"], members: ["bob", "lin", "carol"] } },
      storage,
      vault,
    });
    await vault.setAll("notes", { workspace: "acme", token: "secret-notes-token" }, "bob", await principalKey("bob"));
    await vault.setAll("notes", { workspace: "acme" }, "lin", await principalKey("lin"));
    const view = await read(sender(app), "alice");
    const cell = (id: string, pool: string | null = null) =>
      view.matrix.find((entry) => entry.connectorId === id && entry.pool === pool)?.runsAs;
    expect(cell("notes", "owned")).toEqual({ kind: "personal", connectedMembers: 1, members: 2 });
    expect(cell("failing")).toEqual({ kind: "shared", source: "oauth", savedAt: null });
  });

  it("INV-4: a configured activity read gate still withholds agent admissions when the history store cannot list", async () => {
    const seen = "2026-07-23T12:00:00.000Z";
    for (const passes of [false, true]) {
      const storage = memoryStorage();
      await storage.set(agentObservationKeys.agent("assistant"), seen);
      const app = deploy({
        connectors: [],
        auth: people(),
        maintainers: ["alice"],
        agents: ["assistant"],
        accessTokens: accessTokens(storage),
        activity: activityHistory({ store: { record() {} }, readGate: () => passes }),
        storage,
      });
      const view = await read(sender(app), "alice");
      expect(view.live.activity).toBe("unconfigured");
      expect(
        view.agents.map((agent) => agent.lastSeenAt),
        String(passes),
      ).toEqual([passes ? seen : null]);
    }
  });

  const historyRow = (
    actor: ToolCallActivityEvent["actor"],
    extra: Partial<ToolCallActivityEvent> = {},
  ): ToolCallActivityEvent =>
    ({
      schemaVersion: 1,
      id: "00000000-0000-4000-8000-000000000001",
      occurredAt: "2026-07-23T12:00:00.000Z",
      requestId: "request-1",
      actor,
      connectorId: "wiki",
      toolName: "read",
      address: "wiki.read",
      source: "call_tool",
      outcome: "success",
      durationMs: 1,
      attempts: 1,
      serverName: "connecta",
      serverVersion: "1.0.0",
      ...extra,
    }) as ToolCallActivityEvent;

  it("INV-4: a read gate that refuses or fails withholds every last call and agent sighting before any history is listed", async () => {
    const seen = "2026-07-23T12:00:00.000Z";
    const gates = {
      refuses: () => false,
      throws: () => {
        throw new Error("SENTINEL-gate");
      },
      passes: () => true,
    };
    for (const [name, readGate] of Object.entries(gates)) {
      const storage = memoryStorage();
      await storage.set(agentObservationKeys.agent("assistant"), seen);
      let lists = 0;
      const app = deploy({
        connectors: [wiki()],
        auth: people(),
        maintainers: ["alice"],
        agents: ["assistant"],
        accessTokens: accessTokens(storage),
        activity: activityHistory({
          store: {
            record() {},
            list: async () => {
              lists++;
              return { events: [historyRow({ kind: "human", namespace: NAMESPACE, id: "alice" })] };
            },
          },
          readGate,
        }),
        storage,
      });
      const view = await read(sender(app), "alice");
      const passes = name === "passes";
      expect(view.live.activity, name).toBe(passes ? "available" : "forbidden");
      expect(lists > 0, name).toBe(passes);
      expect(
        view.live.connectors.map((row) => row.lastCall),
        name,
      ).toEqual([passes ? { at: seen, outcome: "success" } : null]);
      expect(
        view.agents.map((agent) => agent.lastSeenAt),
        name,
      ).toEqual([passes ? seen : null]);
    }
  });

  it("reads one page of history once every agent has an admission, keeps the newer time, and searches on for an agent without one", async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 6, 23, 12) + minute * 60_000).toISOString();
    const sighting = (id: string, minute: number) =>
      historyRow({ kind: "access_token", namespace: AGENT_NAMESPACE, id }, { pool: "crew", occurredAt: at(minute) });
    const history = Array.from({ length: 350 }, (_, index) => sighting("assistant", 1000 - index));
    history.push(sighting("idle", 5));
    const names = ["assistant", "idle"];
    const view = async (admitted: Record<string, string>, failing = false) => {
      const storage = memoryStorage();
      for (const [name, value] of Object.entries(admitted)) await storage.set(agentObservationKeys.agent(name), value);
      let lists = 0;
      const app = deploy({
        connectors: [wiki()],
        auth: people(),
        maintainers: ["alice"],
        agents: names,
        accessTokens: accessTokens(storage),
        pools: { crew: { tools: ["wiki"], members: names.map((name) => `agent:${name}` as const) } },
        activity: activityHistory({
          store: {
            record() {},
            list: async (options) => {
              if (options.connectorId) return { events: [] };
              lists++;
              if (failing) throw new Error("SENTINEL-history");
              const start = Number(options.cursor ?? 0);
              const end = start + options.limit;
              return {
                events: history.slice(start, end),
                ...(end < history.length ? { nextCursor: String(end) } : {}),
              };
            },
          },
        }),
        storage,
      });
      const { agents, live } = await read(sender(app), "alice");
      return { lists, activity: live.activity, seen: agents.map((agent) => agent.lastSeenAt) };
    };
    const admitted = { assistant: at(999), idle: at(4) };
    expect(await view(admitted)).toEqual({ lists: 1, activity: "available", seen: [at(1000), at(4)] });
    expect(await view({ assistant: at(999) })).toEqual({ lists: 4, activity: "available", seen: [at(1000), at(5)] });
    expect(await view({ ...admitted, idle: "unreadable" })).toEqual({
      lists: 4,
      activity: "available",
      seen: [at(1000), at(5)],
    });
    expect(await view(admitted, true)).toEqual({ lists: 1, activity: "unavailable", seen: [at(999), at(4)] });
  });

  it("INV-4: an agent's catalog refresh row counts as a sighting, though only calls count as a last call", async () => {
    const storage = memoryStorage();
    const app = deploy({
      connectors: [wiki()],
      auth: people(),
      maintainers: ["alice"],
      agents: ["assistant"],
      accessTokens: accessTokens(storage),
      pools: { crew: { tools: ["wiki"], members: ["agent:assistant"] } },
      activity: activityHistory({
        store: {
          record() {},
          list: async () => ({
            events: [
              historyRow({ kind: "access_token", namespace: AGENT_NAMESPACE, id: "assistant" }, {
                pool: "crew",
                kind: "catalog_drift",
                drift: { kind: "catalog_changed", addedTools: 1, removedTools: 0, changedTools: 0 },
              } as Partial<ToolCallActivityEvent>),
            ],
          }),
        },
      }),
      storage,
    });
    const view = await read(sender(app), "alice");
    expect(view.live.activity).toBe("available");
    expect(view.live.connectors.map((row) => row.lastCall)).toEqual([null]);
    expect(view.agents.map((agent) => agent.lastSeenAt)).toEqual(["2026-07-23T12:00:00.000Z"]);
  });

  it("INV-2: a matrix cell refuses exactly the writes its endpoint refuses, exact write grants and a pool's read-only connectors included", async () => {
    const tool = (name: string, readOnlyHint: boolean) => ({
      name,
      description: `Run ${name}`,
      annotations: { readOnlyHint },
      handler: async () => ({}),
    });
    const app = deploy({
      connectors: [
        api("crm", { tools: [tool("find", true), tool("save", false), tool("drop", false)] }),
        api("ledger", { readOnly: true, tools: [tool("post", false)] }),
        api("desk", { tools: [tool("send", false)] }),
      ],
      auth: people(),
      maintainers: ["alice"],
      pools: {
        team: { tools: ["crm", "ledger"], readOnly: true, writes: ["crm.save"], members: ["bob"] },
        mixed: {
          tools: ["crm", "ledger", "desk"],
          readOnly: ["crm"],
          writes: ["crm.save"],
          members: ["carol"],
        },
      },
    });
    const view = (await read(sender(app), "alice")) as OperatorUiContractV2;
    const refused = (id: string, pool: string | null) => {
      const cell = matrixCell(view, id, { pool });
      return cell.kind === "none" ? null : cell.tools.map((tool) => [tool.name, tool.refused]);
    };
    expect(refused("crm", "team")).toEqual([
      ["find", false],
      ["save", false],
      ["drop", true],
    ]);
    expect(refused("crm", null)).toEqual([
      ["find", false],
      ["save", false],
      ["drop", false],
    ]);
    expect(refused("ledger", null)).toEqual([["post", true]]);
    const served = endpointRows(view)
      .find((row) => row.pool === "team")!
      .groups.flatMap((group) => group.tools.map((tool) => `${group.config.id}.${tool.name}`));
    expect(served).toEqual(["crm.find", "crm.save"]);

    expect(refused("crm", "mixed")).toEqual([
      ["find", false],
      ["save", false],
      ["drop", true],
    ]);
    expect(refused("desk", "mixed")).toEqual([["send", false]]);
    expect(refused("ledger", "mixed")).toEqual([["post", true]]);
    const listed = (id: string, pool: string | null) => {
      const cell = matrixCell(view, id, { pool });
      return cell.kind !== "none" && cell.readOnly;
    };
    expect([listed("crm", "mixed"), listed("desk", "mixed"), listed("crm", "team"), listed("crm", null)]).toEqual([
      true,
      false,
      false,
      false,
    ]);
    const mixed = endpointRows(view).find((row) => row.pool === "mixed")!;
    expect(mixed.readOnly).toBe(false);
    expect(
      mixed.groups.map((group) => [group.config.id, group.readOnly, group.tools.map((tool) => tool.name)]),
    ).toEqual([
      ["crm", true, ["find", "save"]],
      ["ledger", false, []],
      ["desk", false, ["send"]],
    ]);
    const reported = { readOnly: false, readOnlyConnectors: ["crm"], writes: ["crm.save"] };
    expect(view.pools.find((pool) => pool.name === "mixed")).toMatchObject(reported);
    expect(view.config!.pools.find((pool) => pool.name === "mixed")).toMatchObject(reported);
    expect((await read(sender(app), "carol")).pools).toMatchObject([{ name: "mixed", ...reported }]);
  });

  it("INV-2: until a catalog loads, a matrix cell calls no granted tool refused or allowed where its endpoint refuses writes", async () => {
    const tool = (name: string, readOnlyHint: boolean) => ({
      name,
      description: `Run ${name}`,
      annotations: { readOnlyHint },
      handler: async () => ({}),
    });
    const app = deploy({
      connectors: [api("crm", { tools: [tool("find", true), tool("save", false), tool("drop", false)] })],
      auth: people(),
      maintainers: ["alice"],
      pools: {
        team: { tools: ["crm.find", "crm.drop"], readOnly: true, writes: ["crm.save"], members: ["bob"] },
        open: { tools: ["crm.drop"], members: ["carol"] },
      },
    });
    const view = (await read(sender(app), "alice")) as OperatorUiContractV2;
    const row = view.live.connectors[0]!;
    const cell = (live: OperatorUiContractV2["live"]["connectors"], pool: string) => {
      const found = matrixCell({ ...view, live: { ...view.live, connectors: live } }, "crm", { pool });
      if (found.kind === "none") throw new Error("The pool serves no crm tools.");
      return { coverage: found.coverage, refused: Object.fromEntries(found.tools.map((t) => [t.name, t.refused])) };
    };
    expect(cell([row], "team")).toEqual({
      coverage: { granted: 3, total: 3 },
      refused: { find: false, drop: true, save: false },
    });
    const unloaded: Array<OperatorUiContractV2["live"]["connectors"]> = [
      [],
      [{ ...row, tools: [], observedAgeMs: 1_000, observedAt: 1 }],
      [{ ...row, tools: [], status: "error", problem: "connector_unavailable" }],
    ];
    for (const live of unloaded) {
      expect(cell(live, "team")).toEqual({ coverage: null, refused: { find: null, drop: null, save: false } });
      expect(cell(live, "open")).toEqual({ coverage: null, refused: { drop: false } });
    }
  });

  it("INV-7: a stalled vault never hangs the maintainer matrix; its cells read conservatively", async () => {
    const storage = memoryStorage();
    const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
    const app = deploy({
      connectors: [api("vaulted", { credential: { label: "API key" }, tools: [] }), notes()],
      auth: people(),
      maintainers: ["alice"],
      pools: { owned: { tools: ["notes"], members: ["bob"] } },
      discovery: { probeTimeoutMs: 100 },
      storage,
      vault: withMetadata(vault, stalled),
    });
    await vault.set("vaulted", "secret-api-key", "alice");
    await vault.setAll("notes", { workspace: "acme", token: "secret-notes-token" }, "bob", await principalKey("bob"));
    const started = Date.now();
    const view = await read(sender(app), "alice");
    expect(Date.now() - started).toBeLessThan(3_000);
    const cell = (id: string, pool: string | null = null) =>
      view.matrix.find((c) => c.connectorId === id && c.pool === pool)?.runsAs;
    expect(cell("vaulted")).toEqual({ kind: "shared", source: "missing", savedAt: null });
    expect(cell("notes", "owned")).toEqual({ kind: "personal", connectedMembers: 0, members: 1 });
  });

  it("INV-4 INV-7: a failed or stalled token slot read answers the maintainer 503, never a partial agents list", async () => {
    for (const mode of ["fails", "stalls"] as const) {
      const memory = memoryStorage();
      let broken = false;
      const slot = accessTokenKeys.agent("bot");
      const storage: KVStorage = {
        ...memory,
        capabilities: memory.capabilities,
        get: (key) =>
          broken && key === slot
            ? mode === "fails"
              ? Promise.reject(new Error("SENTINEL-storage"))
              : stalled()
            : memory.get(key),
        set: (key, value, options) => memory.set(key, value, options),
        delete: (key) => memory.delete(key),
        list: (prefix) => memory.list(prefix),
        compareAndSet: (key, expected, next, options) => memory.compareAndSet(key, expected, next, options),
      };
      const { send } = await team({ storage, probeTimeoutMs: 100 });
      broken = true;
      const response = await send("alice", "/ui/api/config");
      expect(response.status, mode).toBe(503);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "agent token slots could not be read" });
      expect((await send("bob", "/ui/api/config")).status).toBe(200);
    }
  });

  it("INV-4: a member's personal credential verification is recorded beside that member's credential alone", async () => {
    const storage = memoryStorage();
    const { send } = await team({ storage });
    for (const user of ["lin", "bob"]) {
      const saved = await send(user, "/ui/credentials/notes", {
        method: "PUT",
        body: JSON.stringify({ values: { workspace: "acme", token: `secret-notes-token-${user}` }, verify: "test" }),
      });
      expect(await saved.json()).toMatchObject({ saved: true, verification: { outcome: "ok" } });
    }
    const keys = await storage.list("");
    const credentials = keys.filter((key) => key.endsWith(":conn:notes:credential:v1"));
    expect(credentials).toEqual(
      (await Promise.all(["bob", "lin"].map(principalKey)))
        .map((owner) => `principal:${owner}:conn:notes:credential:v1`)
        .sort(),
    );
    expect(keys.filter((key) => key.includes("verification"))).toEqual(
      credentials.map((key) => key.replace(":credential:v1", ":verification:v1")),
    );
  });

  it("INV-4 INV-5: the routes accept exactly the actions manage lists, for every kind", async () => {
    const { send, vault } = await team();
    const bob = await read(send, "bob");
    const manage = (id: string) => bob.connectors.find((c) => c.id === id)!.manage;
    const json = (body: unknown) => ({ method: "PUT", body: JSON.stringify(body) });
    const notesValues = { values: { workspace: "acme", token: "secret-notes-token-2" } };
    const lin = await read(send, "lin");
    expect(lin.connectors.find((c) => c.id === "notes")!.manage).toMatchObject({ actions: ["save"] });
    const clearEmpty = await send("lin", "/ui/credentials/notes", { method: "DELETE" });
    expect(clearEmpty.status).toBe(409);
    expect(await clearEmpty.json()).toEqual({
      error: "no credential is stored to clear",
      problem: "credential_required",
    });
    const testEmpty = await send("lin", "/ui/credentials/notes/test", { method: "POST" });
    expect(testEmpty.status).toBe(409);
    expect(await testEmpty.json()).toMatchObject({ problem: "credential_required" });
    expect((await send("lin", "/ui/credentials/notes", json(notesValues))).status).toBe(200);
    expect(manage("notes")).toMatchObject({ actions: ["save", "test", "clear"] });
    expect((await send("bob", "/ui/credentials/notes", json(notesValues))).status).toBe(200);
    const tested = await send("bob", "/ui/credentials/notes/test", { method: "POST" });
    expect(tested.status).toBe(200);
    expect(await tested.json()).toEqual({ ok: true });
    expect((await send("bob", "/ui/credentials/notes", { method: "DELETE" })).status).toBe(204);
    expect(await vault.metadata("notes", await principalKey("bob"))).toBeNull();
    expect(manage("mail")).toEqual({ kind: "oauth", actions: ["connect", "restart", "disconnect"] });
    expect((await send("bob", "/ui/oauth/mail?mode=continue", { method: "POST" })).status).toBe(200);
    expect((await send("bob", "/ui/oauth/mail?mode=restart", { method: "POST" })).status).toBe(200);
    expect((await send("bob", "/ui/oauth/mail", { method: "DELETE" })).status).toBe(204);
    expect(manage("calendar")).toEqual({ kind: "oauth", actions: ["disconnect"] });
    expect((await send("bob", "/ui/oauth/calendar?mode=continue", { method: "POST" })).status).toBe(404);
    expect((await send("bob", "/ui/oauth/calendar?mode=restart", { method: "POST" })).status).toBe(404);
    expect((await send("bob", "/ui/oauth/calendar", { method: "DELETE" })).status).toBe(204);
    expect(manage("wiki")).toEqual({ kind: "none" });
    expect((await send("bob", "/ui/credentials/wiki", json({ value: "x" }))).status).toBe(404);
    expect((await send("bob", "/ui/oauth/wiki?mode=continue", { method: "POST" })).status).toBe(404);
    expect((await send("bob", "/ui/oauth/wiki", { method: "DELETE" })).status).toBe(404);
  });

  it("INV-7: a member's credential card offers only save while their own vault partition cannot be read", async () => {
    for (const mode of ["fails", "stalls"] as const) {
      const storage = memoryStorage();
      const vault = encryptedCredentialVault(storage, TEST_VAULT_KEY);
      const app = deploy({
        discovery: { probeTimeoutMs: 100 },
        connectors: [notes()],
        auth: [people()],
        maintainers: ["alice"],
        pools: { team: { tools: ["notes"], members: ["bob"] } },
        storage,
        vault: withMetadata(vault, () => (mode === "fails" ? Promise.reject(new Error("SENTINEL-vault")) : stalled())),
      });
      await vault.setAll("notes", { workspace: "acme", token: "secret-notes-token" }, "bob", await principalKey("bob"));
      const view = await read(sender(app), "bob");
      expect(
        view.connectors.map((connector) => connector.manage),
        mode,
      ).toEqual([{ kind: "credential", label: NOTES_SLOT.label, fields: NOTES_SLOT.fields, actions: ["save"] }]);
    }
  });

  it("INV-4: a member's tool list withholds a name outside the record grammar entirely and never reads a shared connector's status", async () => {
    let statusReads = 0;
    const crm: Connector = {
      id: "crm",
      listTools: async () => [
        { name: "search", ...READ },
        { name: "bad name", ...READ },
      ],
      callTool: async () => null,
      status: async () => {
        statusReads++;
        throw new Error("SENTINEL-status");
      },
    };
    const app = deploy({
      connectors: [crm],
      auth: [people()],
      maintainers: ["alice"],
      pools: { team: { tools: ["crm"], members: ["bob"] } },
    });
    const view = await read(sender(app), "bob");
    expect(view.connectors.map((connector) => [connector.id, connector.tools])).toEqual([
      ["crm", [{ address: "crm.search", classification: "read" }]],
    ]);
    expect(JSON.stringify(view)).not.toContain("bad name");
    expect(statusReads).toBe(0);
  });

  it("INV-4: a token slot list that misses a declared agent answers the maintainer 503, never a partial agents list", async () => {
    const storage = memoryStorage();
    const tokens = accessTokens(storage);
    const app = deploy({
      connectors: [],
      auth: [people()],
      maintainers: ["alice"],
      agents: ["assistant", "reviewer"],
      accessTokens: {
        ...tokens,
        forAgents: (declared) => {
          const bound = tokens.forAgents(declared);
          return { ...bound, slots: async () => (await bound.slots()).filter((slot) => slot.name !== "reviewer") };
        },
      },
      storage,
    });
    const response = await sender(app)("alice", "/ui/api/config");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "agent token slots could not be read" });
  });
});

describe("cached maintainer admission", () => {
  it("INV-7 INV-10: admits without probing even a blocked personal connector or any person's status", async () => {
    let probes = 0;
    const connector = oauthConnector("crm", "personal");
    connector.status = async () => {
      probes++;
      return stalled();
    };
    connector.listTools = async () => {
      probes++;
      return stalled();
    };
    const app = deploy({
      connectors: [connector, wiki()],
      auth: [people()],
      maintainers: ["alice"],
      pools: { team: { tools: ["crm"], members: ["bob", "lin"] } },
    });
    const send = sender(app);
    const response = await send("alice", "/ui/api/config?live=cached");
    expect(response.status).toBe(200);
    const view = (await response.json()) as OperatorUiContract;
    expect(view.live.connectors).toEqual([]);
    expect(view.matrix.filter((cell) => cell.connectorId === "crm").map((cell) => cell.runsAs)).toEqual([
      { kind: "personal", connectedMembers: 0, members: 1 },
      { kind: "personal", connectedMembers: 0, members: 2 },
    ]);
    expect(probes).toBe(0);
    const detail = await send("alice", "/ui/connectors/wiki");
    expect(((await detail.json()) as { overlay: { tools: unknown[] } }).overlay.tools).toHaveLength(2);
    expect(probes).toBe(0);
  });

  it("keeps the default v2 shape and the member projection unchanged", async () => {
    const { send } = await team();
    const normal = await read(send, "alice");
    const cached = (await (await send("alice", "/ui/api/config?live=cached")).json()) as OperatorUiContract;
    expect(Object.keys(cached)).toEqual(Object.keys(normal));
    expect(cached.schemaVersion).toBe(2);
    expect(normal.live.connectors).not.toHaveLength(0);
    expect(cached.live.connectors).toEqual([]);
    const member = await read(send, "bob");
    expect(await (await send("bob", "/ui/api/config?live=cached")).json()).toEqual(member);
  });

  it("bounds essential token slots below the browser deadline and retains 503", async () => {
    const memory = memoryStorage();
    let broken = false;
    const storage: KVStorage = {
      ...memory,
      get: (key) => (broken && key === accessTokenKeys.agent("assistant") ? stalled() : memory.get(key)),
    };
    const tokens = accessTokens(storage);
    const app = deploy({
      connectors: [],
      auth: [people()],
      maintainers: ["alice"],
      agents: ["assistant"],
      accessTokens: tokens,
      storage,
    });
    broken = true;
    const before = Date.now();
    expect((await sender(app)("alice", "/ui/api/config?live=cached")).status).toBe(503);
    expect(Date.now() - before).toBeLessThan(3000);
  });

  it("INV-7: answers 503 at five seconds once the whole build runs long, though each read stays inside its own bound", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const storage = memoryStorage();
      const members = Array.from({ length: 14 }, (_, index) => `member${index}`);
      let reads = 0;
      const app = deploy({
        discovery: { concurrency: 1 },
        connectors: [notes()],
        auth: [people()],
        maintainers: ["alice"],
        pools: { team: { tools: ["notes"], members } },
        storage,
        vault: withMetadata(encryptedCredentialVault(storage, TEST_VAULT_KEY), () => {
          reads++;
          return stalled();
        }),
      });
      let settled = false;
      const pending = sender(app)("alice", "/ui/api/config?live=cached");
      void pending.finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(reads).toBeGreaterThan(0), { interval: 0 });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const response = await pending;
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "operator metadata could not be read" });
    } finally {
      vi.useRealTimers();
    }
  });
});

it("INV-7 INV-8: one legacy session and complete listing per connector per browser load", async () => {
  const counts = new Map<string, number>();
  const downstream = httpDownstream(
    (server) =>
      server.registerTool(
        "search",
        {
          inputSchema: z.object({ query: z.string() }),
          outputSchema: z.object({ found: z.boolean() }),
          annotations: { readOnlyHint: true },
        },
        async () => ({ content: [], structuredContent: { found: true } }),
      ),
    {
      capture: async (request) => {
        const method =
          request.method === "POST" ? ((await request.json()) as { method: string }).method : request.method;
        counts.set(method, (counts.get(method) ?? 0) + 1);
      },
    },
  );
  const app = deploy({
    connectors: Array.from({ length: 6 }, (_, i) =>
      remoteMcp(`crm${i}`, {
        url: downstream.url,
        _transportFactory: downstream.transport,
        versionNegotiation: "legacy",
      }),
    ),
  });
  const send = sender(app);
  expect((await send(null, "/ui/api/config?live=cached")).status).toBe(200);
  expect(counts.size).toBe(0);
  expect((await send(null, "/ui/data")).status).toBe(200);
  const details = await Promise.all(
    Array.from(
      { length: 6 },
      async (_, i) => (await send(null, `/ui/connectors/crm${i}`)).json() as Promise<UiConnector>,
    ),
  );
  for (const detail of details)
    expect(detail.overlay!.tools[0]).toMatchObject({
      classification: "read",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      outputSchema: { type: "object", properties: { found: { type: "boolean" } } },
    });
  expect(counts.get("initialize")).toBe(6);
  expect(counts.get("notifications/initialized")).toBe(6);
  expect(counts.get("GET")).toBe(6);
  expect(counts.get("tools/list")).toBe(6);
});
