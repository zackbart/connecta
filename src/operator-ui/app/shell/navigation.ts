import { Component } from "@effect/ui";
import { Effect, Scheduler } from "effect";

let generation = 0;

export const navigationGeneration = (): number => generation;

export const issueNavigation = (): number => ++generation;

interface NavigationTarget {
  readonly history: Pick<History, "pushState" | "replaceState">;
  readonly addEventListener: (type: "popstate", listener: () => void, capture: boolean) => void;
}

export function trackNavigation(target: NavigationTarget): void {
  const history = target.history;
  for (const method of ["pushState", "replaceState"] as const) {
    const write = history[method];
    history[method] = function (this: History, ...args: Parameters<History["pushState"]>) {
      generation++;
      return write.apply(this, args);
    };
  }
  target.addEventListener("popstate", () => void generation++, true);
}

export const writeIfCurrent = (
  issuedAt: number,
  write: () => Effect.Effect<unknown> | undefined,
): Effect.Effect<Component.Noop> =>
  Effect.suspend(() => {
    const effect = issuedAt === generation ? write() : undefined;
    return effect === undefined ? Effect.succeed(Component.noop) : Effect.as(effect, Component.noop);
  }).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true));
