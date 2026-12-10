import { Effect } from "effect";
import type { AdmissionController, AdmissionLease, ExecutorAdmissionError } from "../executor-admission.js";

type AdmissionProgram = (
  controller: AdmissionController,
  signal: AbortSignal | undefined,
  wait: boolean,
) => Effect.Effect<AdmissionLease, ExecutorAdmissionError>;

let program: AdmissionProgram | undefined;

/**
 * Install the controller's admission program. Called once, by
 * AdmissionController's static block, when that module evaluates — which any
 * importer of this module's value exports has already caused, since they need
 * a controller to pass in.
 */
export function provideAdmissionProgram(admit: AdmissionProgram): void {
  program = admit;
}

export interface AdmitOptions {
  /** Refuse immediately when there is no free slot. Default true. */
  wait?: boolean | undefined;
  /** Cancels a queued wait as `executor_cancelled`, as `acquire()` does. */
  signal?: AbortSignal | undefined;
}

/**
 * Admit one unit of work, as `controller.acquire()` does, without a Promise.
 *
 * Fails with the same ExecutorAdmissionError objects, bumps the same counters,
 * and honours the same queue bound and timeout. Interrupting the fiber while
 * it is queued withdraws it (counted as cancelled); interrupting it after a
 * slot was handed over releases that slot rather than stranding it.
 */
export function admit(
  controller: AdmissionController,
  options: AdmitOptions = {},
): Effect.Effect<AdmissionLease, ExecutorAdmissionError> {
  if (!program) {
    throw new Error("AdmissionController's admission program was never installed.");
  }
  return program(controller, options.signal, options.wait !== false);
}
