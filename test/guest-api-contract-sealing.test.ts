import { describe, it } from "vitest";
import { customExecutor } from "../src/executor-contract.js";
import { loadWorkerExecutor } from "./guest-contract-cases.js";
import {
  checkRetainedResultsPassFinalSet,
  checkRetainedResultsSameRunAndCost,
  checkRetainedResultsUnreadableWhileSealing,
  retainedSealingCases,
  wholeReadSealingCases,
} from "./program-result-cases.js";

const workerExecutor = await loadWorkerExecutor();

describe.skipIf(!workerExecutor)("guest API contract (Dynamic Worker executor)", () => {
  for (const custom of [false]) {
    it(`INV-5: ${custom ? "customExecutor: " : ""}a retained result is readable from later runs only if it passes its run's final secret set`, async () => {
      await checkRetainedResultsPassFinalSet(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    }, 60_000);
    it(`INV-5: ${custom ? "customExecutor: " : ""}same-run paging keeps working and a run pays no extra storage to seal`, async () => {
      await checkRetainedResultsSameRunAndCost(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    }, 60_000);
    for (const [title, check] of Object.entries(wholeReadSealingCases)) {
      it(`[S11, R4a] INV-5: ${custom ? "customExecutor: " : ""}${title}`, async () => {
        await check(custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!);
      }, 60_000);
    }
    for (const [title, check] of Object.entries(retainedSealingCases)) {
      it(`INV-5 INV-7: ${custom ? "customExecutor: " : ""}${title}`, async () => {
        await check(custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!);
      }, 60_000);
    }
    it(`INV-5: ${custom ? "customExecutor: " : ""}at every step of sealing another request reads only what sealing published`, async () => {
      await checkRetainedResultsUnreadableWhileSealing(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    }, 60_000);
  }
});
