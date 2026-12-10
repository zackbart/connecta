import { operatorUi } from "../src/ui.js";
import { recordToolActivity } from "../src/activity.js";
import { Registry } from "../src/registry.js";
import { createConnecta as createRuntimeConnecta, customExecutor, type ConnectaConfig } from "../src/index.js";
import { memoryStorage } from "../src/storage/memory.js";
import { testMaintainerOf } from "./helpers/machine-auth.js";
import type { CredentialVault } from "../src/credentials.js";
import type { ActivityRequestContext, ToolCallActivityEvent } from "../src/activity.js";
import type { Connector, Executor, IdentityReference, KVStorage, Logger } from "../src/types.js";
import { fingerprintSerializedCatalog } from "../src/catalog-fingerprint.js";
import { CatalogService } from "../src/catalog-service.js";
import { InvocationService } from "../src/invocation.js";
import type { RegistryView } from "../src/registry.js";

export const TEST_VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

/** Minimal executor for server tests that do not exercise generated code. */
const stubExecutor: Executor = {
  execute: async () => ({ result: null }),
};

/**
 * Construct a valid deployment while allowing a test to override the executor.
 *
 * Deliberately not named `createConnecta`: shadowing the real export while
 * silently supplying an executor would hide the required-executor contract
 * from every suite that imports it. A suite that wants to observe that
 * refusal must call the real `createConnecta` from `../src/index.js`.
 */
/**
 * Writable unless a test chooses `readOnly`; deployments must choose it
 * themselves. With inbound auth and no `maintainers`, every principal the
 * test's auth fixtures admit is a maintainer unless a pool lists it, so a
 * suite about something other than access reaches plain `/mcp` as before
 * (#837) and a pool's people reach their pool there. When pools list every
 * such principal, a principal no test signs in as is the maintainer.
 */
export function createTestConnecta(
  config: Omit<ConnectaConfig, "executor" | "readOnly"> & { executor?: Executor; readOnly?: boolean },
) {
  const auth = config.auth === undefined ? [] : Array.isArray(config.auth) ? config.auth : [config.auth];
  const pooled = Object.values(config.pools ?? {}).flatMap((pool) => (Array.isArray(pool.members) ? pool.members : []));
  const inPool = (principal: IdentityReference): boolean =>
    pooled.some((member) =>
      typeof member === "string"
        ? member === principal.id
        : member.namespace === principal.namespace && member.id === principal.id,
    );
  const admitted = [
    ...new Map(
      auth.flatMap((provider) => {
        const principal = testMaintainerOf(provider);
        return principal ? [[`${principal.namespace}\0${principal.id}`, principal] as const] : [];
      }),
    ).values(),
  ];
  const unpooled = admitted.filter((principal) => !inPool(principal));
  const maintainers =
    unpooled.length > 0 || admitted.length === 0
      ? unpooled
      : [{ namespace: admitted[0]!.namespace, id: "test-maintainer" }];
  return createRuntimeConnecta({
    ui: operatorUi(),
    ...(maintainers.length > 0 ? { maintainers } : {}),
    ...config,
    readOnly: config.readOnly ?? false,
    executor: customExecutor(config.executor ?? stubExecutor, { lifecycle: "self-managed" }),
  });
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

export function activitySink(requestId = "test-request"): {
  activity: ActivityRequestContext;
  events: ToolCallActivityEvent[];
} {
  const events: ToolCallActivityEvent[] = [];
  return {
    events,
    activity: {
      recordTool: recordToolActivity,
      sink: {
        record: (event) => {
          events.push(event);
        },
      },
      actor: { kind: "test" },
      requestId,
      serverInfo: { name: "connecta-test", version: "0" },
      logger: silentLogger,
    },
  };
}

export function activityFor(events: ToolCallActivityEvent[], connectorId: string): ToolCallActivityEvent | undefined {
  return [...events].reverse().find((event) => event.connectorId === connectorId);
}

export async function invokeTestCall(
  registry: RegistryView,
  target: ReturnType<typeof activitySink>,
  address: string,
  args: Record<string, unknown> = {},
): Promise<void> {
  await new InvocationService(
    registry,
    new CatalogService(registry, "https://connecta.example"),
    target.activity,
  ).invoke(address, args, {
    source: "call_destructive_tool",
  });
}

export async function seedCatalog(storage: KVStorage, id: string, toolName: string): Promise<void> {
  const now = Date.now();
  const tools = [{ name: toolName, annotations: { readOnlyHint: true } }];
  const snapshot = await fingerprintSerializedCatalog(JSON.stringify(tools));
  const serialized = JSON.stringify(tools);
  await storage.set(`catalog:${id}:chunk:${snapshot.fingerprint}:0`, serialized);
  await storage.set(
    `catalog:${id}`,
    JSON.stringify({
      version: 3,
      revision: snapshot.fingerprint,
      toolCount: 1,
      byteCount: snapshot.byteLength,
      chunkCount: 1,
      fetchedAt: now,
      expiresAt: now + 600_000,
      staleUntil: now + 1_200_000,
    }),
  );
}

/**
 * Return an expected test fixture value or fail with a useful message.
 *
 * This keeps indexed fixture access honest under `noUncheckedIndexedAccess`:
 * an unexpectedly missing item fails the test instead of being asserted away.
 */
export function required<T>(value: T | undefined, label = "test fixture value"): T {
  if (value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

/**
 * A registry over `connectors`. `opts` carries the flat internal settings that
 * `ConnectaConfig` adapts into — including the `ConnectaConfig.calls` result
 * cap — so cap tests configure them exactly the way production does.
 */
export function makeRegistry(
  connectors: Connector[],
  opts: {
    classification?: import("../src/registry.js").RegistryOptions["classification"];
    toolCacheTtlSeconds?: number;
    maxResultBytes?: number;
    results?: import("../src/registry.js").RegistryOptions["results"];
    /** Share one store between a registry and a credential vault. */
    storage?: KVStorage;
    credentialVault?: CredentialVault;
    secretSources?: import("../src/registry.js").RegistryOptions["secretSources"];
    credentialOwner?: string;
    logger?: Logger;
  } = {},
): Registry {
  const { storage = memoryStorage(), ...rest } = opts;
  return new Registry(connectors, {
    storage,
    logger: silentLogger,
    ...rest,
  });
}

/** An in-code API-style connector (kind "api"). */
export const calcConnector: Connector = {
  id: "calc",
  kind: "api",
  description: "Calculator",
  async listTools() {
    return [
      {
        name: "add",
        description: "Add two numbers",
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: "object",
          properties: { a: { type: "number" }, b: { type: "number" } },
          required: ["a", "b"],
        },
      },
    ];
  },
  async callTool(name, args) {
    if (name === "add") {
      const { a, b } = args as { a: number; b: number };
      return { sum: a + b };
    }
    throw new Error(`Unknown tool "${name}" on connector "calc"`);
  },
};

/** A remote-MCP-style connector (kind "mcp") returning a content array. */
export const remoteConnector: Connector = {
  id: "remote",
  kind: "mcp",
  description: "Remote echo",
  async listTools() {
    return [
      {
        name: "echo",
        description: "Echo the given text",
        annotations: { readOnlyHint: true },
      },
    ];
  },
  async callTool(_name, args) {
    return {
      content: [{ type: "text", text: `echo:${(args as { text: string }).text}` }],
    };
  },
};

/** Always throws — exercises broken-connector isolation. */
export const brokenConnector: Connector = {
  id: "broken",
  description: "Broken",
  async listTools() {
    throw new Error("boom");
  },
  async callTool() {
    throw new Error("boom");
  },
};

/** Reports auth_required via its own status(); startAuth records force calls. */
export const authConnector: Connector & { startAuthCalls: unknown[] } = {
  id: "needsauth",
  kind: "mcp",
  description: "Needs auth",
  startAuthCalls: [],
  async listTools() {
    throw new Error("unauthorized");
  },
  async callTool() {
    throw new Error("unauthorized");
  },
  async status() {
    return {
      state: "auth_required",
      authorizationUrl: "https://auth.example/authorize?x=1",
    };
  },
  async startAuth(_ctx, opts) {
    this.startAuthCalls.push(opts);
    return {
      state: "auth_required",
      authorizationUrl: "https://auth.example/authorize?x=1",
      message: "Authorization required — open the URL to connect.",
    };
  },
};

/** Follow the same list-then-detail sequence as the browser for detailed assertions. */
export async function fetchTestUiDetails(
  deployment: { fetch(request: Request, env?: unknown, ctx?: unknown): Promise<Response> },
  request: Request,
  env?: unknown,
  ctx?: unknown,
): Promise<Response> {
  const response = await deployment.fetch(request, env, ctx);
  if (!response.ok) return response;
  const data = (await response.json()) as import("../src/operator-ui/model.js").UiData;
  data.connectors = await Promise.all(
    data.connectors.map(async (connector) => {
      const detail = await deployment.fetch(
        new Request(new URL(`/ui/connectors/${connector.id}`, request.url), { headers: request.headers }),
        env,
        ctx,
      );
      if (!detail.ok) throw new Error(`detail request failed: ${detail.status}`);
      return (await detail.json()) as import("../src/operator-ui/model.js").UiConnector;
    }),
  );
  return Response.json(data);
}
