import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { awaitExecutorLease, executorProgram, provideExecutorProgram } from "../src/runtime/executor.js";
import { runEdge } from "../src/runtime/run.js";
import type { Executor, ExecutorLease } from "../src/types.js";

it.each([false, true])(
  "INV-7: an interrupted queued handoff releases a late lease exactly once (grant first: %s)",
  async (grantFirst) => {
    const controller = new AbortController();
    const reason = { caller: "left" };
    const release = vi.fn(() => {
      throw new Error("broken custom disposer");
    });
    const lease: ExecutorLease = { execute: async () => ({ result: undefined }), release };
    let grant!: (lease: ExecutorLease) => void;
    let signal!: AbortSignal;
    const pending = new Promise<ExecutorLease>((resolve) => {
      grant = resolve;
    });
    const result = runEdge(
      awaitExecutorLease((acquisitionSignal) => {
        signal = acquisitionSignal;
        return pending;
      }),
      { signal: controller.signal },
    ).catch((error: unknown) => error);
    if (grantFirst) grant(lease);
    controller.abort(reason);
    expect(await result).toBe(reason);
    expect(signal.aborted).toBe(true);
    if (!grantFirst) grant(lease);
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  },
);

it("INV-13: native dispatch bypasses the shell while a replaced method may delegate to the saved original", async () => {
  const native = vi.fn(() => Effect.succeed({ result: 42 }));
  const original = vi.fn((..._args: Parameters<Executor["execute"]>) => runEdge(native()));
  const executor: Executor = { execute: original };
  provideExecutorProgram(executor, native);
  expect(await runEdge(executorProgram(executor, "", []))).toEqual({ result: 42 });
  expect(original).not.toHaveBeenCalled();
  executor.execute = vi.fn((code, providers) => original(code, providers));
  expect(await runEdge(executorProgram(executor, "", []))).toEqual({ result: 42 });
  expect(executor.execute).toHaveBeenCalledOnce();
  expect(original).toHaveBeenCalledOnce();
  expect(native).toHaveBeenCalledTimes(2);
});

const inWorkerd = typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
const workerModule = inWorkerd ? await import("../src/worker.js") : undefined;
describe.skipIf(!inWorkerd)("Worker native resource ownership", () => {
  it("refuses request lease expiry for Worker evaluation slots", () => {
    expect(() =>
      workerModule!.workerExecutor({
        loader: {} as WorkerLoader,
        admission: { concurrency: 1, maxQueueSize: 1, queueTimeoutMs: 1_000, maxDurationMs: 1 },
      }),
    ).toThrow(expect.objectContaining({ name: "ConfigError" }));
  });

  async function harness(options: { failEntryDispose?: boolean; failLoad?: unknown } = {}) {
    if (!workerModule) throw new Error("Worker tests require workerd.");
    const { workerExecutor } = workerModule;
    const events: string[] = [];
    let resolve!: (value: { result: unknown }) => void;
    let reject!: (error: unknown) => void;
    let dispatchers!: Record<string, { call(name: string, args: string): Promise<string> }>;
    let evaluations = 0;
    let entered!: () => void;
    const evaluated = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<{ result: unknown }>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    const executor = workerExecutor({
      loader: {
        load() {
          events.push("load");
          if ("failLoad" in options) throw options.failLoad;
          return {
            [Symbol.dispose]() {
              events.push("worker disposed");
            },
            getEntrypoint() {
              return {
                [Symbol.dispose]() {
                  events.push("entry disposed");
                  if (options.failEntryDispose) throw new Error("broken disposer");
                },
                evaluate(fns: typeof dispatchers) {
                  evaluations++;
                  dispatchers = fns;
                  entered();
                  return pending;
                },
              };
            },
          };
        },
      } as unknown as WorkerLoader,
      admission: { concurrency: 1, maxQueueSize: 1, queueTimeoutMs: 1_000 },
    });
    return {
      executor,
      events,
      resolve,
      reject,
      evaluated,
      dispatchers: () => dispatchers,
      evaluations: () => evaluations,
    };
  }

  it("INV-7: release synchronously disposes entrypoint then loader and holds capacity until evaluation settles", async () => {
    const h = await harness({ failEntryDispose: true });
    const lease = await h.executor.acquire();
    const pending = lease.execute("async () => 1", []);
    const settled = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(h.evaluations()).toBe(1));
    lease.release();
    expect(h.events).toEqual(["load", "entry disposed", "worker disposed"]);
    expect(h.executor.admissionSnapshot?.()).toMatchObject({ active: 1 });
    await expect(h.executor.acquire({ wait: false })).rejects.toMatchObject({ code: "executor_overloaded" });
    lease.release();
    expect(h.events).toHaveLength(3);
    expect(await settled).toMatchObject({ code: "executor_cancelled" });
    h.reject(new Error("late native rejection"));
    const successor = await h.executor.acquire();
    successor.release();
    await h.executor.close?.();
    expect(h.events).toHaveLength(3);
  });

  it("INV-7: duplicate execute refusal leaves the first run and its handles alive", async () => {
    const h = await harness();
    const lease = await h.executor.acquire();
    const pending = runEdge(executorProgram(lease, "async () => 1", []));
    await vi.waitFor(() => expect(h.evaluations()).toBe(1));
    await expect(lease.execute("async () => 2", [])).rejects.toThrow("may execute only once");
    expect(h.events).toEqual(["load"]);
    h.resolve({ result: 1 });
    expect(await pending).toEqual({ result: 1 });
    expect(h.events).toEqual(["load", "entry disposed", "worker disposed"]);
    lease.release();
    await h.executor.close?.();
  });

  it("INV-7: a run disposes its RPC result once, before the entrypoint and Loader, despite a failed disposer", async () => {
    const h = await harness();
    const pending = runEdge(executorProgram(h.executor, "async () => 1", []));
    await vi.waitFor(() => expect(h.evaluations()).toBe(1));
    const disposed = vi.fn(() => {
      h.events.push("result disposed");
      throw new Error("broken result disposer");
    });
    h.resolve(Object.defineProperty({ result: { rows: [1, 2] }, logs: ["read"] }, Symbol.dispose, { value: disposed }));
    expect(await pending).toEqual({ result: { rows: [1, 2] }, logs: ["read"] });
    expect(disposed).toHaveBeenCalledOnce();
    expect(h.events).toEqual(["load", "result disposed", "entry disposed", "worker disposed"]);
    await h.executor.close?.();
  });

  it("INV-7: a released Worker detaches never-settling host calls and refuses late dispatch", async () => {
    const h = await harness();
    const called = vi.fn(() => new Promise<never>(() => {}));
    const lease = await h.executor.acquire();
    const pending = lease.execute("async () => 1", [{ name: "host", fns: { wait: called } }]).catch(() => {});
    await vi.waitFor(() => expect(h.evaluations()).toBe(1));
    const dispatcher = h.dispatchers().host!;
    const host = dispatcher.call("wait", "[]");
    await vi.waitFor(() => expect(called).toHaveBeenCalledOnce());
    lease.release();
    const refused = (reply: string) => {
      const value = JSON.parse(reply) as { result?: { ok?: unknown }; error?: unknown };
      return value.result?.ok === false || typeof value.error === "string";
    };
    expect(refused(await host)).toBe(true);
    expect(refused(await dispatcher.call("wait", "[]"))).toBe(true);
    expect(called).toHaveBeenCalledOnce();
    await pending;
    await h.executor.close?.();
  });

  it("INV-7: a released Worker answers a host call in flight and never runs one dispatched in the same turn", async () => {
    const h = await harness();
    let waiting!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    const wait = vi.fn(() => {
      waiting();
      return new Promise<never>(() => {});
    });
    const late = vi.fn(async () => "ran");
    const lease = await h.executor.acquire();
    const pending = lease.execute("async () => 1", [{ name: "host", fns: { wait, late } }]).catch(() => {});
    await h.evaluated;
    const dispatcher = h.dispatchers().host!;
    let inFlightReply: string | undefined;
    const answered = dispatcher.call("wait", "[]").then((reply) => {
      inFlightReply = reply;
    });
    await inFlight;
    lease.release();
    const sameTurnReply = await dispatcher.call("late", "[]");
    expect(late).not.toHaveBeenCalled();
    for (const reply of [sameTurnReply, inFlightReply]) {
      expect(reply).toBeTypeOf("string");
      const value = JSON.parse(reply!) as { result?: { ok?: unknown; value?: unknown }; error?: unknown };
      expect(value.result?.value).toBeUndefined();
      expect(value.result?.ok === false || typeof value.error === "string").toBe(true);
    }
    expect(wait).toHaveBeenCalledOnce();
    await answered;
    await pending;
    await h.executor.close?.();
  });

  it("INV-7: a released lease leaves its host functions collectable while upstream dispatchers outlive it", async () => {
    const gc = (globalThis as { gc?: () => void }).gc;
    if (typeof gc !== "function") throw new Error("workerd runs without --expose-gc");
    const collected = new Set<string>();
    const registry = new FinalizationRegistry<string>((name) => collected.add(name));
    const h = await harness();
    const lease = await h.executor.acquire();
    const pending = (() => {
      const fns = { read: async () => 1 };
      registry.register(fns, "host functions");
      return lease.execute("async () => 1", [{ name: "host", fns }]).catch(() => {});
    })();
    await h.evaluated;
    lease.release();
    h.resolve({ result: 1 });
    await pending;
    const dispatchers = h.dispatchers();
    for (let attempt = 0; attempt < 50 && !collected.has("host functions"); attempt++) {
      gc();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(collected.has("host functions")).toBe(true);
    expect(dispatchers.host).toBeDefined();
    await h.executor.close?.();
  });

  it("INV-7: one executor bounds its own runs at two, queues eight for up to 40 s, and ends guests at 50 s", async () => {
    const h = await harness();
    const executor = workerModule!.workerExecutor({ loader: {} as WorkerLoader });
    expect(executor.deadlineMs).toBe(50_000);
    expect(executor.admissionSnapshot?.()).toMatchObject({
      concurrency: 2,
      maxQueueSize: 8,
      queueTimeoutMs: 40_000,
      retryAfterMs: 1_000,
    });
    const leases = [await executor.acquire(), await executor.acquire()];
    const queued = Array.from({ length: 8 }, () => executor.acquire());
    const outcomes = queued.map((lease) => lease.catch((error: unknown) => error));
    expect(executor.admissionSnapshot?.()).toMatchObject({ active: 2, queued: 8 });
    await expect(executor.acquire()).rejects.toMatchObject({ code: "executor_overloaded", retryAfterMs: 1_000 });
    const other = await h.executor.acquire();
    expect(h.executor.admissionSnapshot?.()).toMatchObject({ active: 1, queued: 0 });
    other.release();
    await executor.close?.();
    for (const lease of leases) lease.release();
    for (const outcome of await Promise.all(outcomes)) expect(outcome).toMatchObject({ code: "executor_closed" });
    await h.executor.close?.();
  });

  it("INV-7: hands an executor's unset 50 s deadline to the guest's own timer", async () => {
    let runner: unknown;
    const executor = workerModule!.workerExecutor({
      loader: {
        load(definition: { modules: Record<string, unknown> }) {
          runner = definition.modules["connecta-runner.js"];
          throw new Error("loader stopped after capture");
        },
      } as unknown as WorkerLoader,
    });
    await expect(executor.execute("async () => 1", [])).rejects.toThrow("loader stopped after capture");
    expect(runner).toContain("nativeSetTimeout(() => reject(timeoutError), 50000)");
    await executor.close?.();
  });

  it("INV-6: returns the guest module's startup SyntaxError as the program's result instead of throwing it", async () => {
    const guest = await harness({
      failLoad: new Error(
        "Failed to start Worker:\nUncaught SyntaxError: Unexpected token '}'\n    at connecta-guest.js:5:3",
      ),
    });
    expect(await guest.executor.execute("async () => 1", []).catch((error: unknown) => error)).toEqual({
      result: undefined,
      error: "Unexpected token '}'",
      failure: { name: "SyntaxError", line: 4 },
    });
    await guest.executor.close?.();
  });

  it("INV-7 INV-13: native acquisition preserves the original thrown value and returns its permit", async () => {
    const reason = { source: "native loader" };
    const h = await harness({ failLoad: reason });
    await expect(h.executor.execute("async () => 1", [])).rejects.toBe(reason);
    expect(h.executor.admissionSnapshot?.()).toMatchObject({ active: 0 });
    await h.executor.close?.();
  });

  it("INV-7 INV-13: native interruption retains the exact caller reason and closes owned handles and admission", async () => {
    const h = await harness({ failEntryDispose: true });
    const controller = new AbortController();
    const reason = { caller: "left" };
    const pending = runEdge(executorProgram(h.executor, "async () => 1", []), { signal: controller.signal });
    const outcome = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(h.evaluations()).toBe(1));
    controller.abort(reason);
    expect(await outcome).toBe(reason);
    expect(h.events).toEqual(["load", "entry disposed", "worker disposed"]);
    expect(h.executor.admissionSnapshot?.()).toMatchObject({ active: 1 });
    const disposed = vi.fn(() => h.events.push("late result disposed"));
    h.resolve(Object.defineProperty({ result: { f: "stub" } }, Symbol.dispose, { value: disposed }));
    await vi.waitFor(() => expect(disposed).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(disposed).toHaveBeenCalledOnce();
    expect(h.executor.admissionSnapshot?.()).toMatchObject({ active: 0 });
    expect(h.events).toEqual(["load", "entry disposed", "worker disposed", "late result disposed"]);
    await h.executor.close?.();
  });

  it("INV-13: saved Worker execution and acquisition shells may be decorated without redispatch recursion", async () => {
    const h = await harness();
    const original = h.executor.execute;
    const acquire = h.executor.acquire;
    h.executor.execute = vi.fn((code, providers) => original(code, providers));
    h.executor.acquire = vi.fn((options) => acquire(options));
    const pending = runEdge(executorProgram(h.executor, "async () => 1", []));
    await vi.waitFor(() => expect(h.evaluations()).toBe(1));
    h.resolve({ result: "wrapped" });
    expect(await pending).toEqual({ result: "wrapped" });
    expect(h.executor.execute).toHaveBeenCalledOnce();
    expect(h.executor.acquire).toHaveBeenCalledOnce();
    await h.executor.close?.();
  });
});

const nativeLoader = inWorkerd
  ? await (async () => {
      const testModule = "cloudflare:test";
      const { env } = (await import(/* @vite-ignore */ testModule)) as { env: { LOADER?: WorkerLoader } };
      return env.LOADER;
    })()
  : undefined;
describe.skipIf(!nativeLoader)("Worker host calls on the native Worker Loader", () => {
  it("INV-7: the upstream call gate stays open while a program awaits sequential and parallel host calls", async () => {
    if (!workerModule || !nativeLoader) throw new Error("Worker tests require workerd and its Loader.");
    const read = vi.fn(async (...args: unknown[]) => {
      const value = Number(args[0]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return value;
    });
    const executor = workerModule.workerExecutor({ loader: nativeLoader });
    const outcome = await executor.execute(
      `async () => {
        const first = await host.read(1);
        const second = await host.read(2);
        const [third, fourth] = await Promise.all([host.read(3), host.read(4)]);
        return first + second + third + fourth;
      }`,
      [{ name: "host", fns: { read } }],
    );
    expect(outcome).toMatchObject({ result: 10 });
    expect(outcome.error).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(4);
    await executor.close?.();
  });
});

describe.skipIf(!nativeLoader)("Worker shutdown on the native Worker Loader", () => {
  it("INV-7: a slot granted just before close() never starts its program", async () => {
    if (!workerModule || !nativeLoader) throw new Error("Worker tests require workerd and its Loader.");
    const write = vi.fn(async () => 42);
    const host = [{ name: "host", fns: { write } }];
    const admission = { concurrency: 1, maxQueueSize: 1, queueTimeoutMs: 5_000 };
    const control = workerModule.workerExecutor({ loader: nativeLoader, admission });
    expect(await control.execute("async () => host.write()", host)).toMatchObject({ result: 42 });
    expect(write).toHaveBeenCalledOnce();
    await control.close?.();
    write.mockClear();

    const executor = workerModule.workerExecutor({ loader: nativeLoader, admission });
    const first = await executor.acquire();
    const queued = executor.acquire();
    await vi.waitFor(() => expect(executor.admissionSnapshot?.()).toMatchObject({ queued: 1 }));
    first.release();
    await executor.close?.();
    const outcome = await queued.then(
      (lease) => lease.execute("async () => host.write()", host),
      (error: unknown) => error,
    );
    expect(outcome).toMatchObject({ code: "executor_closed", retryable: false });
    expect(write).not.toHaveBeenCalled();
    expect(executor.admissionSnapshot?.()).toMatchObject({ active: 0, queued: 0, closed: true });
  });
});

it("INV-7: observes a custom executor's late failure and its logs after the caller's run already lost a race", async () => {
  const controller = new AbortController();
  let fail!: (error: unknown) => void;
  const executor: Executor = {
    execute: () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
  };
  const observed = vi.fn();
  const pending = runEdge(
    executorProgram(executor, "async () => 1", [], {
      result: vi.fn(),
      error: observed,
      interrupted: vi.fn(),
    }),
    { signal: controller.signal },
  ).catch((error: unknown) => error);
  await Promise.resolve();
  controller.abort(new Error("caller left"));
  await pending;
  const late = { error: "late", logs: ["prefix"] };
  fail(late);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(observed).toHaveBeenCalledExactlyOnceWith(late);
});
