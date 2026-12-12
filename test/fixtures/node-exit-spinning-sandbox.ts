import childProcess, { type ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { quickJsExecutor } from "../../src/executors/quickjs.js";

childProcess.fork = new Proxy(childProcess.fork, {
  apply(fork, receiver, args) {
    const child = Reflect.apply(fork, receiver, args) as ChildProcess;
    console.log(`sandbox pid ${child.pid}`);
    return child;
  },
});
syncBuiltinESMExports();

const executor = quickJsExecutor({ timeoutMs: 60_000, cpuTimeMs: 20_000 });
let guestEntered!: () => void;
const entered = new Promise<void>((resolve) => { guestEntered = resolve; });
void executor
  .execute("async () => { await host.entered(); for (;;) {} }", [
    { name: "host", fns: { entered: async () => { guestEntered(); return null; } } },
  ])
  .catch(() => {});
await entered;
await delay(300);
console.log("exiting while the guest spins");
process.exit(1);
