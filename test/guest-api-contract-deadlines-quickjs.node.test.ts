// Node-only: runs the guest API contract's run deadlines on the Node QuickJS executor.

import { afterAll, describe, expect, it, vi } from "vitest";
import { CONFIG_DEFAULTS } from "../src/config-defaults.js";
import { quickJsExecutor } from "../src/executors/quickjs.js";
import {
  checkDispatchGateAfterAuth,
  checkDispatchGateAfterCatalog,
  checkReadDeadlineCancels,
  checkReadDeadlineUtilities,
  checkStallAtCeiling,
} from "./guest-contract-cases.js";

vi.setConfig({ testTimeout: 20_000 });

const executor = quickJsExecutor({ cpuTimeMs: 5_000 });
const readDeadlineExecutor = quickJsExecutor({
  timeoutMs: 2_000,
  cpuTimeMs: 5_000,
});

afterAll(async () => {
  await executor.close?.();
  await readDeadlineExecutor.close?.();
});

describe("guest API contract (QuickJS executor)", () => {
  it("[L3] ends connecta.read, search and describe before the run deadline", async () => {
    await checkReadDeadlineUtilities(readDeadlineExecutor);
  });

  it("[L3, INV-9] a stall after a successful write is never retryable", async () => {
    await checkStallAtCeiling(readDeadlineExecutor, "for (;;) {}");
  });

  it("[L3, W9, INV-9] the final gate refuses a write its auth step ran out of time, unsent", async () => {
    await checkDispatchGateAfterAuth(readDeadlineExecutor);
  }, 60_000);

  it("[L3, W9, INV-9] the final gate refuses a read its catalog ran out of time, unsent", async () => {
    await checkDispatchGateAfterCatalog(readDeadlineExecutor);
  }, 60_000);

  it("[L3] the default run deadline ends below the response ceiling", () => {
    expect(executor.deadlineMs).toBe(30_000);
    expect(executor.deadlineMs).toBeLessThan(CONFIG_DEFAULTS.execute.watchdogMs);
  });

  it("[L3] a read the cap ends stops its downstream work before the program hears", async () => {
    await checkReadDeadlineCancels(readDeadlineExecutor);
  }, 60_000);
});
