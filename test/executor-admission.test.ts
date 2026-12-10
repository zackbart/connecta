import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { AdmissionController, ExecutorAdmissionError } from "../src/executor-admission.js";
import { admit } from "../src/runtime/admission.js";

describe("AdmissionController", () => {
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
});
