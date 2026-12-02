import { Component } from "@effect/ui";
import { Effect, Scheduler } from "effect";
import { navigationIssue, recordNavigation, type NavigationIssue } from "../services/acts.js";

let generation = 0;
let issued: { readonly generation: number; readonly issue: NavigationIssue } | null = null;
let writing: NavigationIssue | null = null;

export const navigationGeneration = (): number => generation;

export const issueNavigation = (): number => {
  issued = { generation: ++generation, issue: navigationIssue() };
  return generation;
};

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
      recordNavigation(writing ?? navigationIssue());
      return write.apply(this, args);
    };
  }
  target.addEventListener(
    "popstate",
    () => {
      generation++;
      recordNavigation(navigationIssue());
    },
    true,
  );
}

export const tryWrite = (
  issuedAt: number,
  write: () => Effect.Effect<unknown> | undefined,
): Effect.Effect<number | null> =>
  Effect.suspend(() => {
    const effect = issuedAt === generation ? write() : undefined;
    if (effect === undefined) return Effect.succeed(null);
    const issue = issued !== null && issued.generation === issuedAt ? issued.issue : navigationIssue();
    return Effect.ensuring(
      Effect.andThen(
        Effect.sync(() => {
          writing = issue;
        }),
        Effect.map(effect, () => generation),
      ),
      Effect.sync(() => {
        writing = null;
      }),
    );
  }).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true));

export const writeIfCurrent = (
  issuedAt: number,
  write: () => Effect.Effect<unknown> | undefined,
): Effect.Effect<Component.Noop> => Effect.as(tryWrite(issuedAt, write), Component.noop);
