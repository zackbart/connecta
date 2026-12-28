import { describe, expect, it } from "vitest";
import { CONFIG_DEFAULTS } from "../src/config-defaults.js";
import type { AdmittingExecutor } from "../src/types.js";
import {
  checkDispatchGateAfterAuth,
  checkDispatchGateAfterCatalog,
  checkReadDeadlineCancels,
  checkReadDeadlineUtilities,
  checkStallAtCeiling,
  loadWorkerExecutor,
} from "./guest-contract-cases.js";
import { required } from "./helpers.js";

const workerExecutor = await loadWorkerExecutor();
const workerReadDeadlineExecutor = await loadWorkerExecutor({ timeout: 2_000 });

describe.skipIf(!workerExecutor)("guest API contract (Dynamic Worker executor)", { timeout: 60_000 }, () => {
  it("[L3] ends connecta.read, search and describe before the run deadline", async () => {
    await checkReadDeadlineUtilities(required(workerReadDeadlineExecutor));
  });

  it("[L3, INV-9] a stall after a successful write is never retryable", async () => {
    await checkStallAtCeiling(required(workerReadDeadlineExecutor), "await new Promise(() => {});");
  });

  it("[L3, W9, INV-9] the final gate refuses a write its auth step ran out of time, unsent", async () => {
    await checkDispatchGateAfterAuth(required(workerReadDeadlineExecutor));
  }, 60_000);

  it("[L3, W9, INV-9] the final gate refuses a read its catalog ran out of time, unsent", async () => {
    await checkDispatchGateAfterCatalog(required(workerReadDeadlineExecutor));
  }, 60_000);

  it("[L3] the default run deadline ends below the response ceiling", () => {
    expect(required(workerExecutor).deadlineMs).toBe(50_000);
    expect(required(workerExecutor).deadlineMs).toBeLessThan(CONFIG_DEFAULTS.execute.watchdogMs);
  });

  it("[L3] admits two runs and queues eight per executor, each queued run waiting at most 40 s of the 50 s deadline", async () => {
    const executor = required(workerExecutor) as AdmittingExecutor;
    const other = required(workerReadDeadlineExecutor) as AdmittingExecutor;
    const snapshot = required(executor.admissionSnapshot)();
    expect(snapshot).toMatchObject({ concurrency: 2, maxQueueSize: 8, queueTimeoutMs: 40_000, retryAfterMs: 1_000 });
    expect(snapshot.queueTimeoutMs).toBeLessThan(required(executor.deadlineMs));
    const lease = await executor.acquire();
    try {
      expect(required(executor.admissionSnapshot)().active).toBe(1);
      expect(required(other.admissionSnapshot)().active).toBe(0);
    } finally {
      lease.release();
    }
  });

  it("[L3] a read the cap ends stops its downstream work before the program hears", async () => {
    await checkReadDeadlineCancels(required(workerExecutor));
  }, 60_000);
});
