import { runEdge } from "../runtime/run.js";
import { authAll, authFlow, authProgram, registerAuth } from "./native.js";
const startResets = new WeakMap<object, Set<Promise<void>>>();

export function trackOAuthStartReset(scope: object, reset: Promise<void>): void {
  let pending = startResets.get(scope);
  if (!pending) {
    pending = new Set();
    startResets.set(scope, pending);
  }
  pending.add(reset);
  void reset.then(
    () => pending.delete(reset),
    () => pending.delete(reset),
  );
}

export function drainOAuthStartResets(scope: object): Promise<void> {
  return runEdge(authProgram<void>(drainOAuthStartResetsNative, [scope]));
}
const drainOAuthStartResetsNative = /* @__PURE__ */ registerAuth(drainOAuthStartResets, function (scope: object) {
  return authFlow<void>(function* () {
    const pending = startResets.get(scope);
    while (pending && pending.size > 0) yield authAll(pending, true);
  });
});
