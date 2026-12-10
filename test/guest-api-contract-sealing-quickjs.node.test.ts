// Node-only: runs the guest API contract's retained-result sealing on the Node QuickJS executor.

import { afterAll, describe, it, vi } from "vitest";
import { quickJsExecutor } from "../src/executors/quickjs.js";
import {
  checkReclaimAfterSealingBegan,
  checkRetainedResultsPassFinalSet,
  checkRetainedResultsSameRunAndCost,
  checkRetainedResultsUnreadableWhileSealing,
  retainedSealingCases,
  wholeReadSealingCases,
} from "./program-result-cases.js";

vi.setConfig({ testTimeout: 20_000 });

const executor = quickJsExecutor({ cpuTimeMs: 5_000 });

afterAll(async () => {
  await executor.close?.();
});

describe("guest API contract (QuickJS executor)", () => {
  it("INV-5: a retained result is readable from later runs only if it passes its run's final secret set", async () => {
    await checkRetainedResultsPassFinalSet(executor);
  }, 60_000);
  it("INV-5: same-run paging keeps working and a run pays no extra storage to seal", async () => {
    await checkRetainedResultsSameRunAndCost(executor);
  }, 60_000);
  for (const [title, check] of Object.entries(retainedSealingCases)) {
    it(`INV-5 INV-7: ${title}`, () => check(executor), 60_000);
  }
  for (const [title, check] of Object.entries(wholeReadSealingCases)) {
    it(`[S11, R4a] INV-5: ${title}`, () => check(executor), 60_000);
  }
  it("[L6, R4a]: sealing owns an entry from the moment it begins", checkReclaimAfterSealingBegan);
  it("INV-5: at every step of sealing another request reads only what sealing published", async () => {
    await checkRetainedResultsUnreadableWhileSealing(executor);
  }, 60_000);
});
