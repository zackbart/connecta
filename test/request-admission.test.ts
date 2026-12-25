import { NODE, WORKERS } from "./fixtures/runtime-tags.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Connector, Executor, InboundAuth } from "../src/types.js";
import { calcConnector, createTestConnecta, silentLogger } from "./helpers.js";
import { mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { connectorWith } from "./fixtures/connectors.js";
import { deferred, scriptedExecutor } from "./fixtures/misc.js";
import { memoryStorage } from "../src/storage/memory.js";
import { scopes, stashLedgerKeys } from "../src/storage/keys.js";
import { registerTestMaintainer } from "./helpers/machine-auth.js";
import { CONFIG_DEFAULTS } from "../src/config-defaults.js";
import { recordRecovery } from "../src/call-recovery.js";
import { customExecutor } from "../src/executor-contract.js";
import { accessTokens } from "../src/access-tokens.js";
import { issueAgentToken } from "./helpers/agent-tokens.js";

const BASE = "https://connecta.test";
const PRINCIPAL = { namespace: "connecta:test", id: "operator" };

function blockingAuth() {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const auth: InboundAuth = registerTestMaintainer(
    {
      kind: "test",
      async authorize() {
        calls++;
        await blocked;
        return { ok: true, principal: PRINCIPAL };
      },
    },
    PRINCIPAL,
  );
  return { auth, release, calls: () => calls };
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await predicate()) return;
    await settle();
  }
  throw new Error("Condition was not reached.");
}

function tracked(pending: Promise<Response>) {
  let done = false;
  const response = pending.then(
    (value) => value,
    (error: unknown) => error,
  );
  void response.finally(() => {
    done = true;
  });
  return { response, done: () => done };
}

async function expectLifetimeRefusal(response: unknown, origin?: string): Promise<void> {
  expect(response).toBeInstanceOf(Response);
  if (!(response instanceof Response)) return;
  expect(response.status).toBe(504);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  if (origin !== undefined) expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  expect(await response.json()).toEqual({
    jsonrpc: "2.0",
    error: { code: -33003, message: "MCP request lifetime exceeded." },
  });
}

async function expectIdle(connecta: { fetch(request: Request): Promise<Response> }): Promise<void> {
  const health = await connecta.fetch(new Request(`${BASE}/health`));
  expect(await health.json()).toMatchObject({ admission: { requests: { active: 0 } } });
}

function signalledCall() {
  let aborted = 0;
  const started = deferred<void>();
  const connector: Connector = {
    ...calcConnector,
    callTool(_name, _args, ctx) {
      started.resolve();
      return new Promise((resolve) => {
        ctx.signal?.addEventListener(
          "abort",
          () => {
            aborted++;
            resolve({ stopped: true });
          },
          { once: true },
        );
      });
    },
  };
  return { connector, started: started.promise, aborted: () => aborted };
}

function lifetimeAgentDeployment(connector: Connector = calcConnector) {
  const memory = memoryStorage();
  let stalled = false;
  const stalledRead = deferred<void>();
  const storage = new Proxy(memory, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (!stalled) return Reflect.apply(value, target, args);
        stalledRead.resolve();
        return new Promise(() => {});
      };
    },
  });
  const connecta = createTestConnecta({
    connectors: [connector],
    auth: registerTestMaintainer({ kind: "test", authorize: () => ({ ok: true, principal: PRINCIPAL }) }, PRINCIPAL),
    storage,
    agents: ["assistant"],
    accessTokens: accessTokens(storage),
    pools: { team: { tools: [connector.id], members: ["agent:assistant"] } },
    logger: silentLogger,
    admission: { requests: { concurrency: 1, maxQueueSize: 0, queueTimeoutMs: 1_000, maxDurationMs: 100 } },
  });
  return {
    connecta,
    storage: memory,
    stall: () => {
      stalled = true;
    },
    stalledRead: stalledRead.promise,
  };
}

describe("request admission", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("INV-7/INV-9: the request deadline stops a held final program-return stash", WORKERS, async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const backing = memoryStorage();
    const storage = {
      ...backing,
      get: vi.fn(async (key: string) => {
        if (key === stashLedgerKeys.ledger) {
          entered.resolve();
          await release.promise;
        }
        return backing.get(key);
      }),
      set: vi.fn(backing.set),
      delete: vi.fn(backing.delete),
      list: vi.fn(backing.list),
      compareAndSet: vi.fn(backing.compareAndSet),
    };
    let writes = 0;
    const deployment = createTestConnecta({
      connectors: [
        connectorWith({
          id: "notes",
          kind: "api",
          tools: [{ name: "save", annotations: { readOnlyHint: false } }],
          call: async () => {
            writes++;
            return { saved: true };
          },
        }),
      ],
      storage,
      logger: silentLogger,
      executor: scriptedExecutor(async (fns) => {
        await fns.call!("notes.save", {});
        return "x".repeat(300_000);
      }),
      admission: {
        requests: { concurrency: 1, maxQueueSize: 0, maxDurationMs: 100 },
        code: { concurrency: 1, maxQueueSize: 0 },
      },
    });
    let ended = false;
    const pending = deployment
      .fetch(
        mcpRpc("tools/call", {
          name: "execute_code",
          arguments: { code: "async () => { await connecta.call('notes.save', {}); return 'x'.repeat(300000); }" },
        }),
      )
      .then((response) => {
        ended = true;
        return response;
      });
    try {
      await entered.promise;
      expect(writes).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(ended).toBe(true);
      const health = await deployment.fetch(new Request(`${BASE}/health`));
      expect(await health.json()).toMatchObject({ admission: { requests: { active: 0 }, code: { active: 0 } } });
      const callsAtEnd = [storage.get, storage.set, storage.delete, storage.list, storage.compareAndSet].map(
        (operation) => operation.mock.calls.length,
      );
      release.resolve();
      await settle();
      expect(
        [storage.get, storage.set, storage.delete, storage.list, storage.compareAndSet].map(
          (operation) => operation.mock.calls.length,
        ),
      ).toEqual(callsAtEnd);
      expect(writes).toBe(1);
    } finally {
      release.resolve();
      await settle();
      await pending;
    }
  });

  it.each([
    { route: "execute_code", earlyReturn: false },
    { route: "execute_code", earlyReturn: true },
    { route: "call_destructive_tool", earlyReturn: false },
    { route: "call_tool", earlyReturn: false },
  ])(
    "INV-7/INV-9: $route (early return: $earlyReturn) releases admission while result reservation stalls",
    { ...WORKERS, timeout: 30_000 },
    async ({ route, earlyReturn }) => {
      const entered = deferred<void>();
      const release = deferred<void>();
      const backing = memoryStorage();
      const get = vi.fn(async (key: string) => {
        if (key === stashLedgerKeys.ledger) {
          entered.resolve();
          await release.promise;
        }
        return backing.get(key);
      });
      let writes = 0;
      const read = route === "call_tool";
      const connector = connectorWith({
        id: "notes",
        kind: "api",
        maxResultBytes: 1_024,
        tools: [{ name: "save", annotations: { readOnlyHint: read } }],
        call: async () => {
          if (!read) writes++;
          return { text: "x".repeat(300_000) };
        },
      });
      const deployment = createTestConnecta({
        connectors: [connector],
        storage: { ...backing, get },
        logger: silentLogger,
        executor: scriptedExecutor(async (fns) => {
          const pending = fns.call!("notes.save", {});
          if (!earlyReturn) return await pending;
          void pending.catch(() => {});
          await entered.promise;
          return "returned before result processing";
        }),
        execute: { hostCallTimeoutMs: 20, watchdogMs: 35 },
        admission: {
          requests: { concurrency: 1, maxQueueSize: 0, maxDurationMs: 100 },
          code: { concurrency: 1, maxQueueSize: 0 },
        },
      });
      let ended = false;
      const pending = deployment
        .fetch(
          mcpRpc("tools/call", {
            name: route,
            arguments:
              route === "execute_code"
                ? { code: "async () => await connecta.call('notes.save', {})" }
                : { address: "notes.save", args: {}, timeoutMs: 20 },
          }),
        )
        .then(async (response) => {
          const rpc = await readJsonRpc(response);
          ended = true;
          return { status: response.status, rpc };
        });
      try {
        await entered.promise;
        expect(writes).toBe(read ? 0 : 1);
        await vi.advanceTimersByTimeAsync(20);
        expect(ended).toBe(true);
        await vi.advanceTimersByTimeAsync(80);
        expect(ended).toBe(true);
        const health = await deployment.fetch(new Request(`${BASE}/health`));
        expect(await health.json()).toMatchObject({ admission: { requests: { active: 0 }, code: { active: 0 } } });
        const response = await pending;
        expect(response.status).toBe(200);
        if (!earlyReturn) {
          expect(response.rpc.result).toMatchObject({
            isError: true,
            structuredContent: { error: { code: "result_processing_failed", retryable: false } },
          });
          if (route === "execute_code") {
            expect(response.rpc.result.structuredContent.error.writes).toEqual({ succeeded: 1, failed: 0, unknown: 0 });
          }
          expect(response.rpc.result.structuredContent.error.writeOutcome).toBeUndefined();
          expect(response.rpc.result.structuredContent.error.message).toContain("completed");
        }
        const readsAtEnd = get.mock.calls.length;
        release.resolve();
        await settle();
        expect(get).toHaveBeenCalledTimes(readsAtEnd);
        expect(await backing.list(scopes.results)).toEqual([]);
        expect(writes).toBe(read ? 0 : 1);
      } finally {
        release.resolve();
        await settle();
        await pending;
      }
    },
  );

  describe("a 65-second downstream behind a 60-second client", () => {
    const CLIENT_LIMIT_MS = 60_000;
    const DOWNSTREAM_MS = 65_000;
    const TRANSPORT_TIMEOUT = "The operation timed out.";
    const PROGRAM = { code: "async () => null" };
    type Fns = Parameters<Parameters<typeof scriptedExecutor>[0]>[0];

    function world(
      program: (fns: Fns) => Promise<unknown> = async () => null,
      config: { watchdogMs?: number; deadlineMs?: number } = {},
    ) {
      const calls = { read: 0, write: 0 };
      const connector = connectorWith({
        id: "slow",
        kind: "api",
        tools: [
          { name: "read", annotations: { readOnlyHint: true } },
          { name: "write", annotations: { readOnlyHint: false } },
        ],
        call: async (name) => {
          calls[name as "read" | "write"]++;
          await new Promise((resolve) => setTimeout(resolve, DOWNSTREAM_MS));
          return { answered: true };
        },
      });
      const deployment = createTestConnecta({
        connectors: [connector],
        logger: silentLogger,
        ...(config.watchdogMs !== undefined ? { execute: { watchdogMs: config.watchdogMs } } : {}),
        executor: Object.assign(scriptedExecutor(program), { deadlineMs: config.deadlineMs ?? 50_000 }),
      });
      return { calls, deployment };
    }

    async function underClientLimit(
      deployment: ReturnType<typeof createTestConnecta>,
      name: string,
      args: Record<string, unknown>,
    ) {
      const clientLimit = new Promise<typeof TRANSPORT_TIMEOUT>((resolve) => {
        setTimeout(() => resolve(TRANSPORT_TIMEOUT), CLIENT_LIMIT_MS);
      });
      const answered = deployment.fetch(mcpRpc("tools/call", { name, arguments: args })).then(readJsonRpc);
      const outcome = Promise.race([answered, clientLimit]);
      await vi.advanceTimersByTimeAsync(DOWNSTREAM_MS + 1_000);
      return await outcome;
    }

    function typed(outcome: Awaited<ReturnType<typeof underClientLimit>>) {
      if (outcome === TRANSPORT_TIMEOUT) throw new Error("The client's limit won the race.");
      expect(outcome.result.isError).toBe(true);
      return outcome.result.structuredContent;
    }

    it("a program's read ends as a typed timeout with its host-call counts", NODE, async () => {
      const { calls, deployment } = world((fns) => fns.call!("slow.read", {}, { timeoutMs: 600_000 }));
      const content = typed(await underClientLimit(deployment, "execute_code", PROGRAM));
      expect(content.error).toMatchObject({ code: "timeout", retryable: true, details: { operation: "slow.read" } });
      expect(content.error.details.elapsedMs).toBeLessThan(CLIENT_LIMIT_MS);
      expect(content.hostCalls).toMatchObject({ attempted: 1, failed: 1 });
      expect(calls.read).toBe(1);
    });

    it("a program's write resolves as unknown before the client gives up, and is not replayed", NODE, async () => {
      const { calls, deployment } = world((fns) => fns.call!("slow.write", {}, { timeoutMs: 600_000 }));
      const content = typed(await underClientLimit(deployment, "execute_code", PROGRAM));
      expect(content.error).toMatchObject({
        code: "write_outcome_unknown",
        retryable: false,
        writes: { succeeded: 0, failed: 0, unknown: 1 },
      });
      expect(content.error.details.elapsedMs).toBeLessThan(CLIENT_LIMIT_MS);
      expect(calls.write).toBe(1);
    });

    it.each([
      { name: "call_tool", address: "slow.read", code: "timeout", tool: "read" as const },
      { name: "call_destructive_tool", address: "slow.write", code: "write_outcome_unknown", tool: "write" as const },
    ])("$name cuts an explicit deadline past the ceiling", NODE, async ({ name, address, code, tool }) => {
      const { calls, deployment } = world();
      const args = { address, args: {}, timeoutMs: 600_000 };
      const content = typed(await underClientLimit(deployment, name, args));
      expect(content.error).toMatchObject({ code, details: { deadlineMs: 55_000 } });
      expect(calls[tool]).toBe(1);
    });

    it("a queue configured to outwait the client still refuses in time", NODE, async () => {
      let waiter: AbortSignal | undefined;
      const deployment = createTestConnecta({
        connectors: [calcConnector],
        logger: silentLogger,
        executor: customExecutor(
          {
            execute: async () => ({ result: null }),
            acquire: async ({ signal }: { signal?: AbortSignal } = {}) => {
              waiter = signal;
              return await new Promise<never>(() => {});
            },
          } as unknown as Executor,
          { lifecycle: "self-managed" },
        ),
      });
      const content = typed(await underClientLimit(deployment, "execute_code", PROGRAM));
      expect(content.error).toMatchObject({ code: "executor_overloaded", retryable: true });
      expect(content.error.message).toContain("Executor admission timed out");
      expect(waiter?.aborted).toBe(true);
    });

    it.each([{ deadlineMs: 50_000 }, { deadlineMs: undefined }])(
      "time spent queued counts: a late run ends at the ceiling, retryable ($deadlineMs)",
      NODE,
      async ({ deadlineMs }) => {
        let runs = 0;
        const deployment = createTestConnecta({
          connectors: [calcConnector],
          logger: silentLogger,
          admission: { code: { concurrency: 1, maxQueueSize: 1, queueTimeoutMs: 600_000 } },
          executor: Object.assign(
            scriptedExecutor(async () => {
              if (++runs === 1) return await new Promise((resolve) => setTimeout(resolve, 10_000));
              return await new Promise<never>(() => {});
            }),
            deadlineMs === undefined ? {} : { deadlineMs },
          ),
        });
        const first = deployment.fetch(mcpRpc("tools/call", { name: "execute_code", arguments: PROGRAM }));
        await settle();
        const content = typed(await underClientLimit(deployment, "execute_code", PROGRAM));
        expect(content.error).toMatchObject({
          code: "timeout",
          retryable: true,
          details: { stage: "response ceiling", deadlineMs: 55_000 },
        });
        expect(content.error.details.elapsedMs).toBeLessThan(CLIENT_LIMIT_MS);
        await first;
      },
    );

    it.each([
      {
        route: "execute_code",
        program: (fns: Fns) => fns.call!("slow.write", {}, { timeoutMs: 600_000 }),
        args: PROGRAM,
      },
      {
        route: "call_tool",
        program: undefined,
        args: { address: "slow.read", args: {}, timeoutMs: 600_000 },
      },
      {
        route: "call_destructive_tool",
        program: undefined,
        args: { address: "slow.write", args: {}, timeoutMs: 600_000 },
      },
    ])("$route loses to the client under the old 120-second ceiling", NODE, async ({ route, program, args }) => {
      const { deployment } = world(program, { watchdogMs: 120_000, deadlineMs: 60_000 });
      expect(await underClientLimit(deployment, route, args)).toBe(TRANSPORT_TIMEOUT);
      await vi.advanceTimersByTimeAsync(120_000);
    });

    it(
      "call_destructive_tool returns the recovery facts a write recorded before the deadline cut it",
      NODE,
      async () => {
        const connector = connectorWith({
          id: "slow",
          kind: "api",
          tools: [{ name: "write", annotations: { readOnlyHint: false } }],
          call: async (_name, _args, ctx) => {
            recordRecovery(ctx, { idempotencyKey: "recovery-key-7f3a9c", attempt: "first" });
            await new Promise((resolve) => setTimeout(resolve, DOWNSTREAM_MS));
            return { answered: true };
          },
        });
        const deployment = createTestConnecta({
          connectors: [connector],
          logger: silentLogger,
          executor: Object.assign(
            scriptedExecutor(async () => null),
            { deadlineMs: 50_000 },
          ),
        });
        const content = typed(
          await underClientLimit(deployment, "call_destructive_tool", {
            address: "slow.write",
            args: {},
            timeoutMs: 600_000,
          }),
        );
        expect(content.error).toMatchObject({
          code: "write_outcome_unknown",
          details: { deadlineMs: 55_000 },
          uncertainCall: {
            address: "slow.write",
            recovery: { idempotencyKey: "recovery-key-7f3a9c", attempt: "first" },
          },
        });
      },
    );

    it("the shipped ceiling leaves time to send a result", NODE, () => {
      expect(CONFIG_DEFAULTS.execute.watchdogMs).toBeLessThanOrEqual(CLIENT_LIMIT_MS - 5_000);
    });
  });

  it("aborts an in-flight connector call at the total request deadline", WORKERS, async () => {
    let started = 0;
    let aborted = 0;
    let markStarted!: () => void;
    const callStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const connector: Connector = {
      ...calcConnector,
      async callTool(_name, _args, ctx) {
        started++;
        await new Promise<void>((resolve) => {
          if (ctx.signal?.aborted) {
            aborted++;
            resolve();
          } else {
            ctx.signal?.addEventListener(
              "abort",
              () => {
                aborted++;
                resolve();
              },
              { once: true },
            );
          }
          markStarted();
        });
        return { stopped: true };
      },
    };
    const connecta = createTestConnecta({
      connectors: [connector],
      logger: silentLogger,
      admission: {
        requests: { concurrency: 1, maxQueueSize: 0, queueTimeoutMs: 1_000, maxDurationMs: 100 },
      },
    });
    const first = connecta.fetch(
      mcpRpc(
        "tools/call",
        {
          name: "call_tool",
          arguments: { address: "calc.add", args: { a: 1, b: 2 } },
        },
        { id: 1 },
      ),
    );
    await callStarted;
    expect(started).toBe(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(aborted).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toBe(1);
    await first.catch(() => undefined);
    const health = await connecta.fetch(new Request(`${BASE}/health`));
    expect(await health.json()).toMatchObject({ admission: { requests: { active: 0 } } });
  });

  it("ends stalled authorization before a response and returns its permit", WORKERS, async () => {
    const gate = blockingAuth();
    const connecta = createTestConnecta({
      connectors: [],
      auth: gate.auth,
      logger: silentLogger,
      admission: {
        requests: { concurrency: 1, maxQueueSize: 0, queueTimeoutMs: 1_000, maxDurationMs: 100 },
      },
    });
    let settled = false;
    const first = connecta.fetch(mcpRpc("tools/list", {}, { id: 1 }));
    void first.finally(() => {
      settled = true;
    });
    await waitFor(() => gate.calls() === 1);
    await vi.advanceTimersByTimeAsync(99);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    const response = await first;
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      error: { code: -33003, message: "MCP request lifetime exceeded." },
    });
    const health = await connecta.fetch(new Request(`${BASE}/health`));
    expect(await health.json()).toMatchObject({ admission: { requests: { active: 0 } } });
    gate.release();
  });

  it("answers 504 -33003 at the lifetime when authentication observes the request signal", WORKERS, async () => {
    let started = 0;
    const auth: InboundAuth = registerTestMaintainer(
      {
        kind: "test",
        authorize(request) {
          started++;
          return new Promise((_, reject) => {
            request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
          });
        },
      },
      PRINCIPAL,
    );
    const connecta = createTestConnecta({
      connectors: [],
      auth,
      logger: silentLogger,
      admission: { requests: { concurrency: 1, maxQueueSize: 0, queueTimeoutMs: 1_000, maxDurationMs: 100 } },
    });
    const settled = tracked(connecta.fetch(mcpRpc("tools/list", {}, { id: 1 })));
    await waitFor(() => started === 1);
    await vi.advanceTimersByTimeAsync(99);
    expect(settled.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled.done()).toBe(true);
    await expectLifetimeRefusal(await settled.response);
    await expectIdle(connecta);
  });

  it(
    "answers 504 -33003 at the lifetime when authentication answers on abort, and cancels that answer",
    WORKERS,
    async () => {
      let started = 0;
      let cancellations = 0;
      const auth: InboundAuth = registerTestMaintainer(
        {
          kind: "test",
          authorize(request) {
            started++;
            return new Promise((resolve) => {
              request.signal.addEventListener(
                "abort",
                () =>
                  resolve({
                    ok: false,
                    response: new Response(
                      new ReadableStream<Uint8Array>({
                        start(controller) {
                          controller.enqueue(new TextEncoder().encode("open"));
                        },
                        cancel() {
                          cancellations++;
                        },
                      }),
                      { status: 401 },
                    ),
                  }),
                { once: true },
              );
            });
          },
        },
        PRINCIPAL,
      );
      const connecta = createTestConnecta({
        connectors: [],
        auth,
        logger: silentLogger,
        admission: { requests: { concurrency: 1, maxQueueSize: 0, queueTimeoutMs: 1_000, maxDurationMs: 100 } },
      });
      const settled = tracked(connecta.fetch(mcpRpc("tools/list", {}, { id: 1 })));
      await waitFor(() => started === 1);
      await vi.advanceTimersByTimeAsync(99);
      expect(settled.done()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled.done()).toBe(true);
      await expectLifetimeRefusal(await settled.response);
      expect(cancellations).toBe(1);
      await expectIdle(connecta);
    },
  );

  it("answers 504 -33003 at the lifetime while an agent token lookup is pending", WORKERS, async () => {
    const pending = lifetimeAgentDeployment();
    const token = await issueAgentToken(pending.storage, "assistant");
    pending.stall();
    const settled = tracked(pending.connecta.fetch(mcpRpc("ping", {}, { id: 1, token, path: "/agent/team" })));
    await pending.stalledRead;
    await vi.advanceTimersByTimeAsync(99);
    expect(settled.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled.done()).toBe(true);
    await expectLifetimeRefusal(await settled.response);
    await expectIdle(pending.connecta);
  });

  it.each(["/mcp", "/agent/team"])(
    "answers 504 -33003 at the lifetime during a tool call on %s and stops the call",
    WORKERS,
    async (path) => {
      const call = signalledCall();
      const deployment = lifetimeAgentDeployment(call.connector);
      const token = await issueAgentToken(deployment.storage, "assistant");
      const settled = tracked(
        deployment.connecta.fetch(
          mcpRpc(
            "tools/call",
            { name: "call_tool", arguments: { address: "calc.add", args: { a: 1, b: 2 } } },
            {
              id: 1,
              headers: { Origin: "http://localhost:3000" },
              ...(path === "/mcp" ? {} : { token, path }),
            },
          ),
        ),
      );
      await call.started;
      await vi.advanceTimersByTimeAsync(99);
      expect(call.aborted()).toBe(0);
      expect(settled.done()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(call.aborted()).toBe(1);
      expect(settled.done()).toBe(true);
      await expectLifetimeRefusal(await settled.response, "http://localhost:3000");
      await expectIdle(deployment.connecta);
    },
  );

  it("ends a caller's own disconnect during a tool call with the caller's reason, not -33003", WORKERS, async () => {
    const call = signalledCall();
    const deployment = lifetimeAgentDeployment(call.connector);
    const controller = new AbortController();
    const settled = tracked(
      deployment.connecta.fetch(
        mcpRpc(
          "tools/call",
          { name: "call_tool", arguments: { address: "calc.add", args: { a: 1, b: 2 } } },
          { id: 1, signal: controller.signal },
        ),
      ),
    );
    await call.started;
    await vi.advanceTimersByTimeAsync(50);
    const reason = new Error("caller left");
    controller.abort(reason);
    await settle();
    expect(call.aborted()).toBe(1);
    expect(await settled.response).toBe(reason);
    await vi.advanceTimersByTimeAsync(100);
    await expectIdle(deployment.connecta);
  });

  it("ends a still-live response at its configured lifetime and frees admission", WORKERS, async () => {
    let cancellations = 0;
    const auth: InboundAuth = {
      kind: "streaming",
      authorize() {
        return {
          ok: false,
          response: new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("open"));
              },
              cancel() {
                cancellations++;
              },
            }),
            { status: 401 },
          ),
        };
      },
    };
    const connecta = createTestConnecta({
      connectors: [],
      auth,
      maintainers: [PRINCIPAL],
      logger: silentLogger,
      admission: {
        requests: { concurrency: 1, maxQueueSize: 0, queueTimeoutMs: 1_000, maxDurationMs: 100 },
      },
    });

    const first = await connecta.fetch(mcpRpc("tools/list", {}, { id: 1 }));
    expect(first.status).toBe(401);
    const blocked = await connecta.fetch(mcpRpc("tools/list", {}, { id: 2 }));
    expect(blocked.status).toBe(503);
    await blocked.text();
    await vi.advanceTimersByTimeAsync(99);
    expect(cancellations).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(cancellations).toBe(1);

    const next = await connecta.fetch(mcpRpc("tools/list", {}, { id: 3 }));
    expect(next.status).toBe(401);
    await next.body?.cancel();
    const health = await connecta.fetch(new Request(`${BASE}/health`));
    expect(await health.json()).toMatchObject({ admission: { requests: { active: 0, maxDurationMs: 100 } } });
    await first.body?.cancel().catch(() => {});
  });

  it("bounds /mcp before auth and leaves health/operator routes responsive", NODE, async () => {
    const gate = blockingAuth();
    const logger = {
      ...silentLogger,
      warn: vi.fn(),
      debug: vi.fn(),
    };
    const connecta = createTestConnecta({
      connectors: [calcConnector],
      auth: gate.auth,
      logger,
      admission: {
        requests: {
          concurrency: 1,
          maxQueueSize: 1,
          queueTimeoutMs: 1_000,
          retryAfterMs: 250,
        },
      },
    });

    const first = connecta.fetch(mcpRpc("tools/list", {}, { id: 1 }));
    await waitFor(() => gate.calls() === 1);
    const second = connecta.fetch(mcpRpc("tools/list", {}, { id: 1 }));
    await waitFor(async () => {
      const health = await connecta.fetch(new Request(`${BASE}/health`));
      const body = (await health.json()) as any;
      return body.admission.requests.queued === 1;
    });

    const overloaded = await connecta.fetch(mcpRpc("tools/list", {}, { id: 1 }));
    expect(overloaded.status).toBe(503);
    expect(overloaded.headers.get("Retry-After")).toBe("1");
    expect(overloaded.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(await overloaded.json()).toEqual({
      jsonrpc: "2.0",
      error: {
        code: -33001,
        message: "Server capacity is exhausted. Retry later.",
        data: {
          code: "server_overloaded",
          retryable: true,
          retryAfterMs: 250,
        },
      },
    });

    const health = await connecta.fetch(new Request(`${BASE}/health`));
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      admission: {
        policy: "global-fifo",
        requests: {
          concurrency: 1,
          active: 1,
          queued: 1,
          totals: { admitted: 1, queued: 1, rejected: 1 },
        },
      },
    });
    const operator = await connecta.fetch(new Request(`${BASE}/`));
    expect(operator.status).toBe(200);
    await operator.body?.cancel();
    expect(logger.warn).toHaveBeenCalledWith(
      "[connecta] MCP request admission rejected",
      expect.objectContaining({ active: 1, queued: 1 }),
    );

    gate.release();
    const firstResponse = await first;
    await firstResponse.text();
    const secondResponse = await second;
    await secondResponse.text();

    const drained = await connecta.fetch(new Request(`${BASE}/health`));
    expect(await drained.json()).toMatchObject({
      admission: {
        requests: {
          active: 0,
          queued: 0,
          totals: { admitted: 2, queued: 1, rejected: 1 },
          queueWaitMs: { count: 1 },
        },
      },
    });
  });

  it("withdraws a timed-out listen candidate's fallback waiter before a slot is released", WORKERS, async () => {
    let releaseCandidate!: () => void;
    const candidateAuth = new Promise<void>((resolve) => {
      releaseCandidate = resolve;
    });
    let authCalls = 0;
    const connecta = createTestConnecta({
      connectors: [],
      auth: registerTestMaintainer(
        {
          kind: "listen-candidate",
          async authorize() {
            if (++authCalls === 1) {
              await candidateAuth;
              return { ok: true, principal: PRINCIPAL };
            }
            return { ok: false, response: new Response(new ReadableStream(), { status: 401 }) };
          },
        },
        PRINCIPAL,
      ),
      logger: silentLogger,
      admission: {
        requests: { concurrency: 1, maxQueueSize: 1, queueTimeoutMs: 500, maxDurationMs: 100 },
      },
    });
    const request = mcpRpc("tools/list", {}, { id: 1 });
    request.headers.set("Mcp-Method", "subscriptions/listen");
    const candidate = connecta.fetch(request);
    let held: Response | undefined;
    const snapshot = async () => {
      const health = await connecta.fetch(new Request(`${BASE}/health`));
      return health.json();
    };
    try {
      await waitFor(() => authCalls === 1);
      await vi.advanceTimersByTimeAsync(50);
      held = await connecta.fetch(mcpRpc("tools/list", {}, { id: 2 }));
      expect(held.status).toBe(401);
      releaseCandidate();
      await waitFor(async () => {
        const health = (await snapshot()) as any;
        return health.admission.requests.queued === 1;
      });
      expect(await snapshot()).toMatchObject({
        admission: { requests: { active: 1, queued: 1, totals: { admitted: 1, cancelled: 0 } } },
      });

      await vi.advanceTimersByTimeAsync(50);
      const response = await candidate;
      expect(response.status).toBe(504);
      expect(await response.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -33003 } });
      expect(await snapshot()).toMatchObject({
        admission: { requests: { active: 1, queued: 0, totals: { admitted: 1, cancelled: 1 } } },
      });

      await held.body?.cancel();
      await settle();
      expect(await snapshot()).toMatchObject({
        admission: { requests: { active: 0, queued: 0, totals: { admitted: 1, cancelled: 1 } } },
      });
      expect(authCalls).toBe(2);
    } finally {
      releaseCandidate();
      await held?.body?.cancel();
      await connecta.close();
      await candidate.catch(() => undefined);
    }
  });

  it("removes a cancelled queued request without consuming a permit", WORKERS, async () => {
    const gate = blockingAuth();
    const connecta = createTestConnecta({
      connectors: [],
      auth: gate.auth,
      logger: silentLogger,
      admission: {
        requests: {
          concurrency: 1,
          maxQueueSize: 2,
          queueTimeoutMs: 1_000,
        },
      },
    });
    const first = connecta.fetch(mcpRpc("tools/list", {}, { id: 1 }));
    await waitFor(() => gate.calls() === 1);
    const controller = new AbortController();
    const cancelled = connecta.fetch(mcpRpc("tools/list", {}, { id: 1, signal: controller.signal }));
    await settle();
    controller.abort(new Error("caller left"));
    await expect(cancelled).rejects.toThrow("caller left");

    const health = await connecta.fetch(new Request(`${BASE}/health`));
    expect(await health.json()).toMatchObject({
      admission: {
        requests: {
          active: 1,
          queued: 0,
          totals: { cancelled: 1 },
        },
      },
    });
    gate.release();
    await (await first).text();
  });

  it("absorbs a rejecting response-stream cancellation and releases once", WORKERS, async () => {
    let cancellations = 0;
    const auth: InboundAuth = {
      kind: "rejecting-stream",
      authorize() {
        return {
          ok: false,
          response: new Response(
            new ReadableStream({
              cancel() {
                cancellations++;
                return Promise.reject(new Error("cancel failed"));
              },
            }),
            { status: 401 },
          ),
        };
      },
    };
    const connecta = createTestConnecta({
      connectors: [],
      auth,
      maintainers: [PRINCIPAL],
      logger: silentLogger,
      admission: {
        requests: {
          concurrency: 1,
          maxQueueSize: 0,
          queueTimeoutMs: 1_000,
        },
      },
    });
    const controller = new AbortController();
    await connecta.fetch(mcpRpc("tools/list", {}, { id: 1, signal: controller.signal }));
    controller.abort(new Error("caller left"));
    await settle();

    const health = await connecta.fetch(new Request(`${BASE}/health`));
    expect(await health.json()).toMatchObject({
      admission: {
        requests: {
          active: 0,
          queued: 0,
          totals: { admitted: 1 },
        },
      },
    });
    expect(cancellations).toBe(1);
  });

  it("gives a one-method executor its own smaller bounded pool", NODE, async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const executor: Executor = {
      async execute() {
        started++;
        await blocked;
        return { result: "ok" };
      },
    };
    const connecta = createTestConnecta({
      connectors: [calcConnector],
      executor,
      logger: silentLogger,
      admission: {
        requests: { concurrency: 8, maxQueueSize: 8, queueTimeoutMs: 1_000 },
        code: {
          concurrency: 1,
          maxQueueSize: 1,
          queueTimeoutMs: 1_000,
          retryAfterMs: 400,
        },
      },
    });

    const first = connecta.fetch(
      mcpRpc(
        "tools/call",
        {
          name: "execute_code",
          arguments: { code: "() => 1" },
        },
        { id: 1 },
      ),
    );
    await waitFor(() => started === 1);
    const second = connecta.fetch(
      mcpRpc(
        "tools/call",
        {
          name: "execute_code",
          arguments: { code: "() => 2" },
        },
        { id: 1 },
      ),
    );
    await settle();
    const third = await connecta.fetch(
      mcpRpc(
        "tools/call",
        {
          name: "execute_code",
          arguments: { code: "() => 3" },
        },
        { id: 1 },
      ),
    );
    const thirdBody = (await third.json()) as any;
    const error = JSON.parse(thirdBody.result.content[0].text);
    expect(error).toEqual({
      error: {
        code: "executor_overloaded",
        message: "Executor queue is full.",
        retryable: true,
        retryAfterMs: 400,
      },
      hostCalls: { attempted: 0, admitted: 0, succeeded: 0, failed: 0 },
    });
    expect(thirdBody.result.isError).toBe(true);

    const health = await connecta.fetch(new Request(`${BASE}/health`));
    expect(await health.json()).toMatchObject({
      admission: {
        requests: { concurrency: 8 },
        code: {
          concurrency: 1,
          active: 1,
          queued: 1,
          totals: { rejected: 1 },
        },
      },
    });

    release();
    await (await first).text();
    await (await second).text();
    expect(started).toBe(2);
  });
});
