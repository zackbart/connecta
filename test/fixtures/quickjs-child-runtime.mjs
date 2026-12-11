import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === "./quickjs-runtime.js" && context.parentURL?.endsWith("/src/executors/quickjs-child.ts")
      ? { url: import.meta.url, shortCircuit: true }
      : nextResolve(specifier, context);
  },
});

const report = (step, fields = {}) => process.send({ type: "fixture", step, ...fields });
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
let earlierCall;

export async function prepareQuickJs() {
  await nextTurn();
  report("prepared");
}

const scenarios = {
  "unanswered host call": async ([host]) => {
    let settled = false;
    host.fns.wait().catch((error) => {
      settled = error.message;
    });
    return {
      result: "answer",
      tornDown: nextTurn().then(() => {
        report("torn down", { settled });
        return true;
      }),
    };
  },
  "host call, then a runtime failure": async ([host]) => {
    earlierCall = host.fns.wait().then(
      () => "answered",
      (error) => error.message,
    );
    throw new Error("runtime failed");
  },
  "earlier host call": async () => ({
    result: await Promise.race([earlierCall, nextTurn().then(() => "still pending")]),
    tornDown: Promise.resolve(true),
  }),
  "failed free": async () => ({
    result: "kept",
    tornDown: nextTurn().then(() => {
      report("free failed");
      return false;
    }),
  }),
  "log over the envelope bound": async (_providers, onLog) => {
    try {
      onLog('"'.repeat(400_000));
      report("large log sent");
    } catch (error) {
      report("large log refused", { message: error.message });
    }
    onLog("small");
    return { result: "done", tornDown: Promise.resolve(true) };
  },
};

export async function executeQuickJs(code, providers, _options, onLog) {
  return scenarios[code](providers, onLog);
}
