import { ConfigError } from "../src/config-schema.js";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AdmissionLease,
  AdmissionController,
  ExecutorAdmissionError,
  executorName,
} from "../src/executor-admission.js";
import { admit } from "../src/runtime/admission.js";
import { runEdge } from "../src/runtime/run.js";

describe("AdmissionController", () => {
  it("reports invalid admission limits as configuration errors", () => {
    expect(() => new AdmissionController({ concurrency: 0, maxQueueSize: 1, queueTimeoutMs: 100 })).toThrow(
      ConfigError,
    );
  });

  it("reclaims an expired response lease before a new admission without releasing its successor", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const admission = new AdmissionController({
        concurrency: 1,
        maxQueueSize: 0,
        queueTimeoutMs: 1_000,
        maxDurationMs: 50,
      });
      const old = await admission.acquire();
      vi.setSystemTime(1_049);
      await expect(admission.acquire()).rejects.toMatchObject({ code: "executor_overloaded" });

      vi.setSystemTime(1_050);
      const next = await admission.acquire();
      expect(admission.activeCount).toBe(1);
      old.release();
      old.release();
      expect(old.remainingMs()).toBe(0);
      expect(admission.activeCount).toBe(1);
      next.release();
      expect(admission.activeCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reclaims an orphan promoted before its queue timeout", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const admission = new AdmissionController({
        concurrency: 1,
        maxQueueSize: 1,
        queueTimeoutMs: 500,
        maxDurationMs: 50,
      });
      const old = await admission.acquire();
      const orphaned = admission.acquire();
      vi.setSystemTime(1_050);
      expect(admission.snapshot()).toMatchObject({ active: 1, queued: 0 });
      vi.setSystemTime(1_100);
      const successor = await admission.acquire();
      old.release();
      (await orphaned).release();
      expect(admission.activeCount).toBe(1);
      successor.release();
      expect(admission.activeCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("bounds active work and admits queued callers in FIFO order", async () => {
    const admission = new AdmissionController({
      concurrency: 1,
      maxQueueSize: 2,
      queueTimeoutMs: 1_000,
    });
    const first = await admission.acquire();
    const order: number[] = [];
    const second = admission.acquire().then((lease) => {
      order.push(2);
      return lease;
    });
    const third = admission.acquire().then((lease) => {
      order.push(3);
      return lease;
    });

    expect(admission.activeCount).toBe(1);
    expect(admission.queuedCount).toBe(2);
    first.release();
    const secondLease = await second;
    expect(order).toEqual([2]);
    secondLease.release();
    const thirdLease = await third;
    expect(order).toEqual([2, 3]);
    thirdLease.release();
    expect(admission.activeCount).toBe(0);
  });

  it("closes queued and future admission while active leases release safely", async () => {
    const admission = new AdmissionController({
      concurrency: 1,
      maxQueueSize: 1,
      queueTimeoutMs: 1_000,
    });
    const active = await admission.acquire();
    const queued = admission.acquire();
    admission.close();

    await expect(queued).rejects.toBeInstanceOf(ExecutorAdmissionError);
    await expect(admission.acquire()).rejects.toMatchObject({
      code: "executor_closed",
      retryable: false,
    });
    active.release();
    active.release();
    expect(admission.activeCount).toBe(0);
  });

  it("gives back a slot handed over in the same turn as close(), so nothing granted before close starts after it", async () => {
    const admission = new AdmissionController({ concurrency: 1, maxQueueSize: 1, queueTimeoutMs: 1_000 });
    const first = await admission.acquire();
    const queued = admission.acquire();
    await vi.waitFor(() => expect(admission.queuedCount).toBe(1));
    first.release();
    admission.close();

    await expect(queued).rejects.toMatchObject({ code: "executor_closed" });
    expect(admission.activeCount).toBe(0);
  });

  it("keeps a slot granted before the caller's abort as the caller's to release", async () => {
    const admission = new AdmissionController({ concurrency: 1, maxQueueSize: 1, queueTimeoutMs: 1_000 });
    const first = await admission.acquire();
    const abort = new AbortController();
    const queued = admission.acquire({ signal: abort.signal });
    await vi.waitFor(() => expect(admission.queuedCount).toBe(1));
    first.release();
    abort.abort();

    const lease = await queued;
    expect(admission.activeCount).toBe(1);
    lease.release();
    expect(admission.activeCount).toBe(0);
  });

  it("gives back a slot handed to a waiter whose fiber was interrupted before it heard the grant", async () => {
    const admission = new AdmissionController({ concurrency: 1, maxQueueSize: 1, queueTimeoutMs: 1_000 });
    const first = await admission.acquire();
    const interrupt = new AbortController();
    const queued = Effect.runPromise(admit(admission), { signal: interrupt.signal });
    await vi.waitFor(() => expect(admission.queuedCount).toBe(1));
    first.release();
    interrupt.abort();

    await expect(queued).rejects.toBeDefined();
    expect(admission.activeCount).toBe(0);
  });

  describe("with fake timers", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("hands the lease to a caller whose queue timeout fires after its slot is granted but before it hears the grant", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const admission = new AdmissionController({ concurrency: 1, maxQueueSize: 1, queueTimeoutMs: 10_000 });
      const first = await admission.acquire();
      const queued = admission.acquire();
      expect(admission.queuedCount).toBe(1);
      first.release();
      vi.advanceTimersByTime(10_000);

      const lease = await queued;
      expect(admission.activeCount).toBe(1);
      lease.release();
      expect(admission.snapshot()).toMatchObject({ active: 0, queued: 0, totals: { admitted: 2, rejected: 0 } });
    });

    it("admits a queued caller when the lease ahead of it outlives its lifetime, on the queued caller's own timer", async () => {
      vi.useFakeTimers();
      const admission = new AdmissionController({
        concurrency: 1,
        maxQueueSize: 1,
        queueTimeoutMs: 1_000,
        maxDurationMs: 50,
      });
      const expired = await admission.acquire();
      let granted: AdmissionLease | undefined;
      const queued = admission.acquire().then((lease) => (granted = lease));
      await vi.advanceTimersByTimeAsync(49);
      expect(granted).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);

      expect(granted).toBeDefined();
      expect(expired.remainingMs()).toBe(0);
      expect(admission.activeCount).toBe(1);
      expect(admission.queuedCount).toBe(0);
      (await queued).release();
      expect(admission.activeCount).toBe(0);
    });
  });

  it("withdraws a queued waiter whose fiber was interrupted before any grant, so the next release leaves no slot held", async () => {
    const admission = new AdmissionController({ concurrency: 1, maxQueueSize: 1, queueTimeoutMs: 1_000 });
    const first = await admission.acquire();
    const interrupt = new AbortController();
    const queued = runEdge(admit(admission), { signal: interrupt.signal });
    expect(admission.queuedCount).toBe(1);
    interrupt.abort();

    await expect(queued).rejects.toBeDefined();
    expect(admission.queuedCount).toBe(0);
    first.release();
    expect(admission.snapshot()).toMatchObject({ active: 0, queued: 0, totals: { admitted: 1, cancelled: 1 } });
  });
});

describe("executorName", () => {
  const execute = async () => ({ result: undefined });

  it("reports a declared name as at most 40 word, space, dot, plus and hyphen characters", () => {
    expect(executorName({ name: "  Sandbox\u001b[31m<script>\n" + "x".repeat(100), execute })).toBe(
      "Sandbox 31m script " + "x".repeat(21),
    );
    expect(executorName({ name: "a".repeat(39) + " b", execute })).toBe("a".repeat(39));
  });

  it("falls back to a class name, and reports nothing for an anonymous or unprintable executor", () => {
    class EdgeSandbox {
      execute = execute;
    }
    expect(executorName(new EdgeSandbox())).toBe("EdgeSandbox");
    expect(executorName({ name: " \u0000 ", execute })).toBeUndefined();
    expect(executorName({ execute })).toBeUndefined();
  });
});
