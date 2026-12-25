import { quickJsExecutor } from "@zackbart/connecta/quickjs";
import type { Surface } from "../agent/surface.js";
import { observePrograms } from "./observe.js";

export type { ProgramObservation } from "./observe.js";

const LOADED_MACHINE_CPU_MS = 5_000;

export function observedExecutor(surface: Surface = "six", timeoutMs?: number) {
  const limits = timeoutMs === undefined ? {} : { timeoutMs };
  const { maxReadBytes } = quickJsExecutor(limits);
  return observePrograms(
    Object.assign(
      quickJsExecutor({ ...limits, cpuTimeMs: LOADED_MACHINE_CPU_MS }),
      maxReadBytes === undefined ? {} : { maxReadBytes },
    ),
    surface,
  );
}
