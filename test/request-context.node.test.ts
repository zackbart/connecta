// Node-only: on Workers a waiter resumed inside the request that released its permit throws, so AsyncLocalStorage pins that rule here (#1106).
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Effect, Exit } from "effect";
import { describe, expect, it, vi } from "vitest";
import { ConnectorCallAdmissionController } from "../src/call-admission.js";
import { AdmissionController } from "../src/executor-admission.js";
import { quickJsExecutor } from "../src/executors/quickjs.js";
import { admit } from "../src/runtime/admission.js";
import { startCallAdmission } from "../src/runtime/call-admission.js";
import { runEdge } from "../src/runtime/run.js";
import { Settlement } from "../src/runtime/settlement.js";

const request = new AsyncLocalStorage<string>();

function waitIn<A>(name: string, effect: Effect.Effect<A, unknown>, events: string[]): Promise<A> {
  return request.run(name, () =>
    runEdge(
      effect.pipe(
        Effect.tap(() => Effect.sync(() => events.push(`${name} resumed in ${request.getStore()}`))),
        Effect.tapError(() => Effect.sync(() => events.push(`${name} refused in ${request.getStore()}`))),
      ),
    ),
  );
}

describe("a Settlement", () => {
  it("INV-7: wakes each waiter after the settling call returns, in the waiter's own context", async () => {
    const settlement = new Settlement<string>();
    const events: string[] = [];
    const bob = waitIn("bob", settlement.wait(), events);
    const carol = waitIn("carol", settlement.wait(), events);
    request.run("alice", () => {
      expect(settlement.settle(Exit.succeed("granted"))).toBe(true);
      expect(settlement.settle(Exit.succeed("again"))).toBe(false);
      events.push("alice settled");
    });
    expect(await bob).toBe("granted");
    expect(await carol).toBe("granted");
    expect(events).toEqual(["alice settled", "bob resumed in bob", "carol resumed in carol"]);
    expect(await runEdge(settlement.wait())).toBe("granted");
  });

  it("INV-7: forgets a waiter that left before the outcome arrived", async () => {
    const settlement = new Settlement<string, Error>();
    const controller = new AbortController();
    const left = runEdge(settlement.wait(), { signal: controller.signal }).catch((error: unknown) => error);
    controller.abort("left");
    expect(await left).toBe("left");
    settlement.settle(Exit.fail(new Error("too late")));
    expect(settlement.outcome).toMatchObject({ _tag: "Failure" });
  });
});

describe("shared admission queues hand a permit across requests", () => {
  it("INV-7: a queued execution resumes in its own request after the releasing call returns", async () => {
    const admission = new AdmissionController({ concurrency: 1, maxQueueSize: 2, queueTimeoutMs: 1_000 });
    const events: string[] = [];
    const held = await request.run("alice", () => runEdge(admit(admission)));
    const bob = waitIn("bob", admit(admission), events);
    expect(admission.queuedCount).toBe(1);
    request.run("alice", () => {
      held.release();
      events.push("alice released");
    });
    const lease = await bob;
    expect(events).toEqual(["alice released", "bob resumed in bob"]);
    const carol = waitIn("carol", admit(admission), events).catch((error: unknown) => error);
    request.run("alice", () => {
      admission.close();
      events.push("alice closed");
    });
    expect(await carol).toMatchObject({ code: "executor_closed" });
    expect(events.slice(2)).toEqual(["alice closed", "carol refused in carol"]);
    lease.release();
    expect(admission.activeCount).toBe(0);
  });

  it("INV-7: a waiter pruned by another request's admission is refused in its own request", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const admission = new AdmissionController({ concurrency: 1, maxQueueSize: 2, queueTimeoutMs: 1_000 });
      const events: string[] = [];
      const held = await request.run("alice", () => runEdge(admit(admission)));
      const bob = waitIn("bob", admit(admission), events).catch((error: unknown) => error);
      vi.setSystemTime(Date.now() + 1_000);
      request.run("alice", () => {
        admission.snapshot();
        events.push("alice pruned");
      });
      expect(await bob).toMatchObject({ code: "executor_overloaded", retryable: true });
      expect(events).toEqual(["alice pruned", "bob refused in bob"]);
      held.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it("INV-7: a queued connector call resumes in its own request after the releasing call returns", async () => {
    const admission = new ConnectorCallAdmissionController("limited", { rules: [{ maxConcurrency: 1 }] });
    const events: string[] = [];
    const held = await request.run("alice", () =>
      runEdge(startCallAdmission(admission, { toolName: "read", args: {} })),
    );
    const bob = waitIn("bob", startCallAdmission(admission, { toolName: "read", args: {} }), events);
    request.run("alice", () => {
      held.release();
      events.push("alice released");
    });
    (await bob).release();
    expect(events).toEqual(["alice released", "bob resumed in bob"]);
    expect(admission.snapshot()).toMatchObject({ active: 0, queued: 0 });
  });
});

describe("a queued connector call", () => {
  it("INV-7: is granted by another request's release without that request reading the waiter's signal", async () => {
    const admission = new ConnectorCallAdmissionController("limited", {
      rules: [{ maxConcurrency: 1, queueTimeoutMs: 60_000 }],
    });
    const events: string[] = [];
    const held = await request.run("alice", () =>
      runEdge(startCallAdmission(admission, { toolName: "read", args: {} })),
    );
    const caller = new AbortController();
    const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;
    const reads: string[] = [];
    Object.defineProperty(caller.signal, "aborted", {
      get() {
        reads.push(String(request.getStore()));
        if (request.getStore() !== "bob") throw new Error("Cannot read an AbortSignal another request created.");
        return aborted.call(this);
      },
    });
    const bob = request.run("bob", () =>
      waitIn("bob", startCallAdmission(admission, { toolName: "read", args: {}, signal: caller.signal }), events),
    );
    request.run("alice", () => {
      expect(() => held.release()).not.toThrow();
      events.push("alice released");
    });
    (await bob).release();
    expect(events).toEqual(["alice released", "bob resumed in bob"]);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((store) => store === "bob")).toBe(true);
    expect(admission.snapshot()).toMatchObject({ active: 0, queued: 0, totals: { admitted: 2 } });
  });

  it("INV-7: re-enters its waiting fibers only from inside its own request when another request releases its slot", async () => {
    const admission = new ConnectorCallAdmissionController("limited", {
      rules: [{ maxConcurrency: 1, queueTimeoutMs: 60_000 }],
    });
    const enter = AsyncResource.prototype.runInAsyncScope;
    const entries: string[] = [];
    AsyncResource.prototype.runInAsyncScope = function (this: AsyncResource, ...call: unknown[]) {
      const owner: unknown = Reflect.apply(enter, this, [() => request.getStore()]);
      if (owner !== undefined) entries.push(`${String(owner)} entered from ${String(request.getStore())}`);
      return Reflect.apply(enter, this, call);
    } as typeof enter;
    try {
      const held = await request.run("alice", () =>
        runEdge(startCallAdmission(admission, { toolName: "read", args: {} })),
      );
      const bob = request.run("bob", () => runEdge(startCallAdmission(admission, { toolName: "read", args: {} })));
      request.run("alice", () => held.release());
      (await bob).release();
    } finally {
      AsyncResource.prototype.runInAsyncScope = enter;
    }
    expect(entries).toContain("bob entered from bob");
    expect(entries.filter((entry) => !["alice entered from alice", "bob entered from bob"].includes(entry))).toEqual(
      [],
    );
  });

  describe("garbage collection", () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const collected = new Set<string>();
    const registry = new FinalizationRegistry<string>((name) => collected.add(name));
    const collect = async (name: string) => {
      for (let attempt = 0; attempt < 50 && !collected.has(name); attempt++) {
        gc();
        await new Promise((resolve) => setImmediate(resolve));
      }
      return collected.has(name);
    };

    it("INV-7: does not keep its arguments reachable while it waits", async () => {
      const admission = new ConnectorCallAdmissionController("limited", {
        rules: [
          {
            maxConcurrency: 1,
            queueTimeoutMs: 60_000,
            partitionKey: ({ args }) => (args as { tenant: string }).tenant,
          },
        ],
      });
      const held = await admission.acquire({ toolName: "read", args: { tenant: "a" } });
      const caller = new AbortController();
      const queued = (() => {
        const args = { tenant: "a", payload: "x".repeat(1_024) };
        registry.register(args, "queued args");
        return admission.acquire({ toolName: "read", args, signal: caller.signal });
      })();
      expect(admission.snapshot()).toMatchObject({ partitions: 1, queued: 1 });
      expect(await collect("queued args")).toBe(true);
      expect(admission.snapshot()).toMatchObject({ queued: 1 });
      held.release();
      (await queued).release();
    });

    it("INV-7: reports a queued call's arguments as held while the test still holds them", async () => {
      const admission = new ConnectorCallAdmissionController("limited", {
        rules: [{ maxConcurrency: 1, queueTimeoutMs: 60_000 }],
      });
      const held = await admission.acquire({ toolName: "read", args: {} });
      const kept: unknown[] = [];
      const queued = (() => {
        const args = { payload: "y".repeat(1_024) };
        kept.push(args);
        registry.register(args, "retained args");
        return admission.acquire({ toolName: "read", args });
      })();
      expect(await collect("retained args")).toBe(false);
      expect(kept).toHaveLength(1);
      held.release();
      (await queued).release();
    });
  });
});

describe("a permit granted before its waiter hears of it", () => {
  it("INV-7: is given back when execution admission closes first", async () => {
    const admission = new AdmissionController({ concurrency: 1, maxQueueSize: 1, queueTimeoutMs: 1_000 });
    const held = await runEdge(admit(admission));
    const bob = runEdge(admit(admission)).catch((error: unknown) => error);
    held.release();
    admission.close();
    expect(await bob).toMatchObject({ code: "executor_closed", retryable: false });
    expect(admission.snapshot()).toMatchObject({ active: 0, queued: 0, totals: { admitted: 2, closed: 1 } });
  });

  it("INV-7: is given back when connector call admission closes first", async () => {
    const admission = new ConnectorCallAdmissionController("limited", { rules: [{ maxConcurrency: 1 }] });
    const call = () => runEdge(startCallAdmission(admission, { toolName: "read", args: {} }));
    const held = await call();
    const bob = call().catch((error: unknown) => error);
    held.release();
    admission.close();
    expect(await bob).toMatchObject({ admissionKind: "closed", code: "unavailable" });
    expect(admission.snapshot()).toMatchObject({ active: 0, queued: 0 });
  });

  it("INV-7: never becomes a QuickJS lease after the executor closes", async () => {
    const executor = quickJsExecutor({ concurrency: 1 });
    const held = await executor.acquire();
    const queued = executor.acquire().catch((error: unknown) => error);
    held.release();
    await executor.close?.();
    expect(await queued).toMatchObject({ code: "executor_closed" });
    expect(executor.admissionSnapshot?.()).toMatchObject({ active: 0, queued: 0, closed: true });
  });
});

describe("QuickJS host calls", () => {
  it("INV-7: run in the context of the request that runs the program, not the one that spawned its child", async () => {
    const executor = quickJsExecutor({ concurrency: 1 });
    const seen: string[] = [];
    const host = (name: string) => [
      {
        name: "host",
        fns: {
          read: async () => {
            seen.push(`${name} called in ${request.getStore()}`);
            return name;
          },
        },
      },
    ];
    try {
      expect(
        await request.run("alice", () => executor.execute("async () => host.read()", host("alice"))),
      ).toMatchObject({ result: "alice" });
      expect(await request.run("bob", () => executor.execute("async () => host.read()", host("bob")))).toMatchObject({
        result: "bob",
      });
      const [carol, dave] = await Promise.all([
        request.run("carol", () =>
          executor.execute("async () => { await host.read(); return host.read(); }", host("carol")),
        ),
        request.run("dave", () => executor.execute("async () => host.read()", host("dave"))),
      ]);
      expect([carol.result, dave.result]).toEqual(["carol", "dave"]);
      expect(seen).toEqual([
        "alice called in alice",
        "bob called in bob",
        "carol called in carol",
        "carol called in carol",
        "dave called in dave",
      ]);
    } finally {
      await executor.close?.();
    }
  }, 60_000);
});
