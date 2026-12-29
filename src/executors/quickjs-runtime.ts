import { utf8Length } from "../bytes.js";
import type { CallErrorDetails } from "../errors.js";

import { getQuickJS, type QuickJSContext, type QuickJSDeferredPromise, type QuickJSHandle } from "quickjs-emscripten";
import type { ExecuteResult, ExecutorProvider } from "../types.js";
import { InvocationFailure } from "../invocation-failure.js";
import { msg, tokenPrefix } from "../errors.js";
import { withoutProgramTerminator } from "../program-source.js";
import { installTextCodec, TEXT_GLOBALS_SCRIPT } from "./quickjs-text.js";
import { hostCallLabel, MAX_QUICKJS_LOG_TRANSPORT_BYTES, serializedBytes } from "./quickjs-protocol.js";

export interface QuickJsRuntimeOptions {
  timeoutMs: number;
  cpuTimeMs: number;
  memoryLimitBytes: number;
  maxStackSizeBytes: number;
}

const ENGINE_WARM_UP = `async () => {
  const { rows } = await engine.rows();
  const copy = JSON.parse(JSON.stringify(rows.map((row) => ({ ...row, text: row.text.replace(/x/g, "y") }))));
  try {
    throw new TypeError(copy.map((row) => row.text).join(""));
  } catch (error) {
    return { length: error.message.length, copy };
  }
}`;

/** Load the shared QuickJS WASM module and run it once, so its lazy compilation is over before a run budget starts. */
export async function prepareQuickJs(): Promise<void> {
  const rows = Array.from({ length: 200 }, (_, index) => ({ index, text: "x".repeat(80) }));
  const { tornDown } = await executeQuickJs(
    ENGINE_WARM_UP,
    [{ name: "engine", fns: { rows: async () => ({ rows }) } }],
    { timeoutMs: 5_000, cpuTimeMs: 5_000, memoryLimitBytes: 4 * 1024 * 1024, maxStackSizeBytes: 128 * 1024 },
  );
  await tornDown;
}

const LONGEST_CLOCK_TICK_MS = 10;
const CLOCK_PROBE_READINGS = 20;

function threadCpuMs(): number {
  if (typeof process.threadCpuUsage !== "function") return 0;
  // Upstream: https://github.com/torvalds/linux/blob/v6.12/kernel/sched/cputime.c#L320-L329 brings the running thread's CPU time up to date only when its process total is read.
  process.cpuUsage();
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1_000;
}

function threadCpuLagMs(): number {
  if (typeof process.threadCpuUsage !== "function") return Infinity;
  const readings = new Set(Array.from({ length: CLOCK_PROBE_READINGS }, threadCpuMs));
  return readings.size > CLOCK_PROBE_READINGS / 2 ? 0 : LONGEST_CLOCK_TICK_MS;
}

function guestStopwatch(): { start(): void; chargedMs(): number } {
  const lagMs = threadCpuLagMs();
  let startedAt = 0;
  let cpuAtStart = 0;
  return {
    start: () => {
      startedAt = performance.now();
      cpuAtStart = threadCpuMs();
    },
    chargedMs: () => Math.min(performance.now() - startedAt, threadCpuMs() - cpuAtStart + lagMs),
  };
}

const MAX_LOG_ENTRIES = 200;
const MAX_LOG_ENTRY_CHARS = 8_000;
const MAX_LOG_TOTAL_CHARS = 256_000;
const LOG_ENTRY_LIMIT_MARKER = `[log truncated after ${MAX_LOG_ENTRIES} entries]`;
const LOG_SIZE_LIMIT_MARKER = "[log truncated: size budget exceeded]";
const MAX_LOG_MARKER_TRANSPORT_BYTES = Math.max(
  logTransportBytes(LOG_ENTRY_LIMIT_MARKER),
  logTransportBytes(LOG_SIZE_LIMIT_MARKER),
);
const MAX_HOST_RESULT_BYTES = 256 * 1024;
const TEXT_CHUNK_CHARS = 16_384;

function logTransportBytes(entry: string): number {
  return serializedBytes(JSON.stringify(JSON.stringify(entry)));
}

/** Normalize model output into an async-arrow expression: strip markdown fences, wrap bare bodies. */
export function normalizeCode(code: string): string {
  let c = code.trim();
  const fence = /^```[\w-]*\s*\n([\s\S]*?)\n?```$/.exec(c);
  const fencedCode = fence?.[1];
  if (fencedCode !== undefined) c = fencedCode.trim();
  const head = c.replace(/^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/, "");
  if (/^async\b/.test(head) || head.startsWith("(")) {
    return withoutProgramTerminator(c);
  }
  return `async () => {\n${c}\n}`;
}

function setupScript(providers: ExecutorProvider[]): string {
  const lines: string[] = [
    TEXT_GLOBALS_SCRIPT,
    `(() => {
  const call = globalThis.__call;
  const log = globalThis.__log;
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const slice = Function.prototype.call.bind(String.prototype.slice);
  const freeze = Object.freeze;
  const ProxyConstructor = Proxy;
  const create = Object.create;
  delete globalThis.__call;
  delete globalThis.__log;
  globalThis.console = (() => {
    const fmt = (x) => { if (typeof x === "string") return x; try { return stringify(x); } catch { return String(x); } };
    const emit = (...a) => log(stringify(slice(a.map(fmt).join(" "), 0, ${MAX_LOG_ENTRY_CHARS + 1})));
    return { log: emit, info: emit, warn: emit, error: emit, debug: emit };
  })();
  const invoke = async (ns, fn, args) => {
    const r = parse(await call(ns, fn, stringify(args)));
    return r.value;
  };
  const namespace = (ns) => freeze(new ProxyConstructor(create(null), {
    get: (_target, key) => typeof key === "string" ? (...args) => invoke(ns, key, args) : undefined
  }));`,
  ];
  for (const p of providers) {
    const ns = JSON.stringify(p.name);
    lines.push(`globalThis[${ns}] = namespace(${ns});`);
  }
  for (const p of providers) {
    if (p.prelude) lines.push(p.prelude);
  }
  lines.push(`})();`);
  return lines.join("\n");
}

function formatGuestError(dumped: unknown): string {
  if (dumped && typeof dumped === "object") {
    const e = dumped as { name?: unknown; message?: unknown };
    if (e.message != null) {
      return e.name != null && e.name !== "Error" ? `${String(e.name)}: ${String(e.message)}` : String(e.message);
    }
  }
  return typeof dumped === "string" ? dumped : JSON.stringify(dumped);
}

type GuestRunner = <T>(operation: () => T) => T;

interface HostBridge {
  pending: number;
  aborted: boolean;
  wake: () => void;
  waitForSettle: Promise<void>;
  failures: Array<{ error: QuickJSHandle; call: CallErrorDetails }>;
}

function armWake(bridge: HostBridge): void {
  bridge.waitForSettle = new Promise((resolve) => {
    bridge.wake = resolve;
  });
}

function waitForHostOrDeadline(waitForSettle: Promise<void>, remainingMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      resolve(false);
    }, remainingMs);
    void waitForSettle.then(() => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function installBridge(
  ctx: QuickJSContext,
  providers: ExecutorProvider[],
  logs: string[],
  runGuest: GuestRunner,
  onLog?: (entry: string) => void,
): HostBridge {
  const bridge: HostBridge = {
    pending: 0,
    aborted: false,
    wake: () => {},
    waitForSettle: Promise.resolve(),
    failures: [],
  };
  armWake(bridge);

  const captureLog = (entry: string) => {
    logs.push(entry);
    onLog?.(entry);
  };
  let logTotalChars = 0;
  let logTotalTransportBytes = 0;
  let logBudgetSpent = false;
  const logFn = ctx.newFunction("__log", (h) => {
    if (logs.length >= MAX_LOG_ENTRIES) {
      if (logs.length === MAX_LOG_ENTRIES) {
        captureLog(LOG_ENTRY_LIMIT_MARKER);
      }
      return;
    }
    if (logBudgetSpent) return;
    let entry = JSON.parse(ctx.getString(h)) as string;
    if (entry.length > MAX_LOG_ENTRY_CHARS) {
      entry = `${tokenPrefix(entry, MAX_LOG_ENTRY_CHARS)}…[entry truncated]`;
    }
    const entryTransportBytes = logTransportBytes(entry);
    if (
      logTotalChars + entry.length > MAX_LOG_TOTAL_CHARS ||
      logTotalTransportBytes + entryTransportBytes > MAX_QUICKJS_LOG_TRANSPORT_BYTES - MAX_LOG_MARKER_TRANSPORT_BYTES
    ) {
      captureLog(LOG_SIZE_LIMIT_MARKER);
      logBudgetSpent = true;
      return;
    }
    captureLog(entry);
    logTotalChars += entry.length;
    logTotalTransportBytes += entryTransportBytes;
  });
  ctx.setProp(ctx.global, "__log", logFn);
  logFn.dispose();

  const byName = new Map(providers.map((p) => [p.name, p]));
  const invoke = async (ns: string, fn: string, argsJson: string): Promise<{ json: string } | { error: unknown }> => {
    try {
      const provider = byName.get(ns);
      const f = provider && Object.hasOwn(provider.fns, fn) ? provider.fns[fn] : undefined;
      if (!f) throw new Error(`Unknown function ${ns}.${fn}`);
      const args = JSON.parse(argsJson) as unknown[];
      const label = hostCallLabel({ namespace: ns, functionName: fn, args });
      const value = await f(...args);
      let json: string;
      try {
        json = JSON.stringify({ ok: true, value });
      } catch (err) {
        throw new Error(`Host result from ${label} could not be serialized: ${msg(err)}`, { cause: err });
      }
      if (utf8Length(json, MAX_HOST_RESULT_BYTES) > MAX_HOST_RESULT_BYTES) {
        throw new Error(`Host result from ${label} exceeds the ${MAX_HOST_RESULT_BYTES}-byte serialized bridge limit.`);
      }
      return { json };
    } catch (err) {
      return { error: err };
    }
  };

  const callFn = ctx.newFunction("__call", (nsH, fnH, argsH) => {
    const ns = ctx.getString(nsH);
    const fn = ctx.getString(fnH);
    const argsJson = ctx.getString(argsH);
    const deferred: QuickJSDeferredPromise = ctx.newPromise();
    bridge.pending++;
    void invoke(ns, fn, argsJson).then((reply) => {
      bridge.pending--;
      if (bridge.aborted) {
        deferred.dispose();
      } else {
        if ("json" in reply) {
          const h = ctx.newString(reply.json);
          deferred.resolve(h);
          h.dispose();
        } else {
          const error = ctx.newError();
          const message = ctx.unwrapResult(ctx.evalCode(JSON.stringify(tokenPrefix(msg(reply.error), 4_000))));
          runGuest(() => ctx.setProp(error, "message", message));
          message.dispose();
          if (reply.error instanceof InvocationFailure) {
            const call = reply.error.details;
            bridge.failures.push({ error: error.dup(), call });
            for (const [key, value] of Object.entries({
              code: call.code,
              retryable: call.retryable,
              details: call,
              data: call,
            })) {
              const property = ctx.unwrapResult(ctx.evalCode(`(${JSON.stringify(value)})`));
              runGuest(() => ctx.setProp(error, key, property));
              property.dispose();
            }
          }
          deferred.reject(error);
          error.dispose();
        }
      }
      bridge.wake();
    });
    return deferred.handle;
  });
  ctx.setProp(ctx.global, "__call", callFn);
  callFn.dispose();

  return bridge;
}

/**
 * ExecuteResult plus a structural wall-expiry marker. A guest can throw the
 * timeout's message text itself, so `timedOut` is set only when the runtime
 * finds its own wall deadline passed, never from a guest value.
 */
export interface QuickJsExecutionResult extends ExecuteResult {
  timedOut?: boolean;
  /** Settles once the run's runtime is freed; false when freeing it failed. */
  tornDown?: Promise<boolean>;
}

/**
 * Execute one program inside the child. Wall time includes host waits; guest
 * CPU is this thread's own CPU time (elapsed time before Node 22.19) and
 * accrues only while the runtime synchronously drives QuickJS (evaluating
 * code, running pending jobs, calling a guest function, dumping a guest value
 * or delivering a failed host call), so a slow downstream does not consume the
 * short CPU budget. A run whose CPU or wall budget is spent never returns a
 * result.
 */
export async function executeQuickJs(
  code: string,
  providers: ExecutorProvider[],
  options: QuickJsRuntimeOptions,
  onLog?: (entry: string) => void,
  watchGuest?: (remainingMs: number | null) => void,
): Promise<QuickJsExecutionResult> {
  const { timeoutMs, cpuTimeMs, memoryLimitBytes, maxStackSizeBytes } = options;
  const QuickJS = await getQuickJS();
  const ctx = QuickJS.newContext();
  // Upstream: https://github.com/justjake/quickjs-emscripten/issues/240 memory growth during executePendingJobs detaches its context out-pointer view, so its context lookup falls back to newContext and makes a context nothing can dispose
  ctx.runtime.newContext = () => ctx;
  const deadline = Date.now() + timeoutMs;
  const timeoutError = `Execution timed out after ${timeoutMs}ms.`;
  const cpuTimeoutError = `Execution exceeded the ${cpuTimeMs}ms guest CPU budget.`;
  let cpuUsedMs = 0;
  const segment = guestStopwatch();
  let inGuest = false;
  let watched = false;
  const pauseWatch = () => {
    if (watched) watchGuest?.(null);
    watched = false;
  };
  let cpuInterrupted = false;
  let wallInterrupted = false;
  const runGuest: GuestRunner = (operation) => {
    if (!watched) {
      watchGuest?.(Math.max(0, cpuTimeMs - cpuUsedMs));
      watched = true;
    }
    segment.start();
    inGuest = true;
    try {
      return operation();
    } finally {
      cpuUsedMs += segment.chargedMs();
      inGuest = false;
    }
  };
  ctx.runtime.setMemoryLimit(memoryLimitBytes);
  ctx.runtime.setMaxStackSize(Math.min(maxStackSizeBytes, 128 * 1024));
  ctx.runtime.setInterruptHandler(() => {
    if (!inGuest) return false;
    wallInterrupted = Date.now() >= deadline;
    cpuInterrupted = cpuUsedMs + segment.chargedMs() >= cpuTimeMs;
    return wallInterrupted || cpuInterrupted;
  });

  let describeError: QuickJSHandle | undefined;
  let encodeTextChunk: QuickJSHandle | undefined;
  let serializeValue: QuickJSHandle | undefined;
  const logs: string[] = [];
  const bridge = installBridge(ctx, providers, logs, runGuest, onLog);
  const dispose = (): boolean => {
    try {
      ctx.dispose();
      return true;
    } catch {
      return false;
    }
  };
  const finish = <T extends ExecuteResult>(r: T): T & { tornDown: Promise<boolean> } => {
    pauseWatch();
    bridge.aborted = true;
    describeError?.dispose();
    encodeTextChunk?.dispose();
    serializeValue?.dispose();
    for (const failure of bridge.failures) failure.error.dispose();
    bridge.failures.length = 0;
    const tornDown =
      bridge.pending === 0
        ? Promise.resolve(dispose())
        : (async () => {
            armWake(bridge);
            while (bridge.pending > 0) {
              await bridge.waitForSettle;
              armWake(bridge);
            }
            return dispose();
          })();
    return { ...r, ...(logs.length > 0 ? { logs } : {}), tornDown };
  };
  const spentBudget = (): QuickJsExecutionResult | undefined => {
    if (wallInterrupted || Date.now() >= deadline) return timedOut();
    if (cpuInterrupted || cpuUsedMs >= cpuTimeMs) return { result: undefined, error: cpuTimeoutError };
    return undefined;
  };
  const rejected = (error: QuickJSHandle): QuickJsExecutionResult => {
    const spentBefore = spentBudget();
    if (spentBefore) return spentBefore;
    const call = bridge.failures.find((failure) => ctx.eq(failure.error, error))?.call;
    let description: unknown = { name: "Error", message: "Program threw a value." };
    const type = ctx.typeof(error);
    if (type === "string") description = tokenPrefix(ctx.getString(error), 4000);
    else if (type === "number") description = ctx.getNumber(error);
    else if (type === "undefined") description = "undefined";
    else if (type === "boolean") description = ctx.eq(error, ctx.true);
    else if (ctx.eq(error, ctx.null)) description = null;
    else if (describeError) {
      const describe = describeError;
      const described = runGuest(() => ctx.callFunction(describe, ctx.undefined, error));
      if (described.error) described.error.dispose();
      else {
        const parsed = JSON.parse(ctx.getString(described.value)) as { name?: unknown } | null;
        if (typeof parsed?.name === "string") parsed.name = tokenPrefix(parsed.name, 64);
        description = parsed ?? description;
        described.value.dispose();
      }
      const spentDescribing = spentBudget();
      if (spentDescribing) return spentDescribing;
    }
    const name =
      description && typeof description === "object" && "name" in description && typeof description.name === "string"
        ? description.name
        : "Error";
    const stack =
      description && typeof description === "object" && "stack" in description && typeof description.stack === "string"
        ? description.stack
        : "";
    const location = /:(\d+)(?::\d+)?\)?(?:\n|$)/.exec(stack);
    return {
      result: undefined,
      error: tokenPrefix(formatGuestError(description), 4000),
      failure: {
        name,
        ...(call ? { call } : {}),
        ...(location ? { line: Math.max(1, Number(location[1]) - 1) } : {}),
      },
    };
  };
  const timedOut = (): QuickJsExecutionResult => ({
    result: undefined,
    error: timeoutError,
    failure: {
      name: "TimeoutError",
      timeout: { elapsedMs: Date.now() - (deadline - timeoutMs), deadlineMs: timeoutMs },
    },
    timedOut: true,
  });

  const described = runGuest(() =>
    ctx.evalCode(`(() => {
        const isError = Error.isError;
        const descriptor = Object.getOwnPropertyDescriptor;
        const prototypeOf = Object.getPrototypeOf;
        const hasOwn = Function.prototype.call.bind(Object.prototype.hasOwnProperty);
        const slice = Function.prototype.call.bind(String.prototype.slice);
        const stringify = JSON.stringify;
        const prototypes = [
          [Error.prototype, "Error"], [TypeError.prototype, "TypeError"],
          [SyntaxError.prototype, "SyntaxError"], [ReferenceError.prototype, "ReferenceError"],
          [RangeError.prototype, "RangeError"], [EvalError.prototype, "EvalError"],
          [URIError.prototype, "URIError"], [AggregateError.prototype, "AggregateError"]
        ];
        return (error) => {
          if (!isError(error)) return "null";
          const text = (key, fallback, limit) => {
            const own = descriptor(error, key);
            return own && hasOwn(own, "value") && typeof own.value === "string"
              ? slice(own.value, 0, limit) : fallback;
          };
          const prototype = prototypeOf(error);
          let name = "Error";
          for (let i = 0; i < prototypes.length; i++) {
            if (prototype === prototypes[i][0]) { name = prototypes[i][1]; break; }
          }
          return stringify({ __proto__: null, name: text("name", name, 65),
            message: text("message", "Program threw a value.", 4001), stack: text("stack", "", 1000) });
        };
      })()`),
  );
  if (described.error) {
    const rejection = rejected(described.error);
    described.error.dispose();
    return finish(rejection);
  }
  describeError = described.value;

  const textEncoder = runGuest(() =>
    ctx.evalCode(`(() => {
        const stringify = JSON.stringify;
        const slice = Function.prototype.call.bind(String.prototype.slice);
        return (text, start) => stringify(slice(text, start, start + ${TEXT_CHUNK_CHARS}));
      })()`),
  );
  if (textEncoder.error) {
    const rejection = rejected(textEncoder.error);
    textEncoder.error.dispose();
    return finish(rejection);
  }
  const encodeChunk = textEncoder.value;
  encodeTextChunk = encodeChunk;
  const serializer = runGuest(() =>
    ctx.evalCode(`(() => {
        const stringify = JSON.stringify;
        const parse = JSON.parse;
        const text = String;
        const isError = Error.isError;
        const descriptor = Object.getOwnPropertyDescriptor;
        const prototypeOf = Object.getPrototypeOf;
        const hasOwn = Function.prototype.call.bind(Object.prototype.hasOwnProperty);
        const internalError = InternalError.prototype;
        const copied = ["name", "message", "stack"];
        const exhausted = (error) => {
          if (!isError(error) || prototypeOf(error) !== internalError) return false;
          const message = descriptor(error, "message");
          if (!message || !hasOwn(message, "value")) return false;
          return message.value === "stack overflow" || message.value === "out of memory" || message.value === "interrupted";
        };
        return (value) => {
          let json;
          try { json = stringify(value); } catch (error) { if (exhausted(error)) throw error; }
          if (typeof json !== "string") {
            try { return text(value); } catch (error) { if (exhausted(error)) throw error; return ""; }
          }
          const props = parse(json);
          for (let i = 0; i < copied.length; i++) {
            const key = copied[i];
            try {
              if (props[key] === undefined) {
                const own = value[key];
                if (own !== undefined) props[key] = own;
              }
            } catch (error) { if (exhausted(error)) throw error; }
          }
          try { return text(stringify(props)); } catch (error) { if (exhausted(error)) throw error; return ""; }
        };
      })()`),
  );
  if (serializer.error) {
    const rejection = rejected(serializer.error);
    serializer.error.dispose();
    return finish(rejection);
  }
  const serialize = serializer.value;
  serializeValue = serialize;
  const readText = (
    text: QuickJSHandle,
  ): { value: string } | { error: QuickJSHandle } | { spent: QuickJsExecutionResult } => {
    const parts: string[] = [];
    for (let start = 0; ; start += TEXT_CHUNK_CHARS) {
      const startHandle = ctx.newNumber(start);
      const encoded = runGuest(() => ctx.callFunction(encodeChunk, ctx.undefined, text, startHandle));
      startHandle.dispose();
      if (encoded.error) return { error: encoded.error };
      pauseWatch();
      const part = JSON.parse(ctx.getString(encoded.value)) as string;
      encoded.value.dispose();
      const spent = spentBudget();
      if (spent) return { spent };
      parts.push(part);
      if (part.length < TEXT_CHUNK_CHARS) return { value: parts.join("") };
    }
  };

  installTextCodec(ctx);
  const setup = runGuest(() => ctx.evalCode(setupScript(providers)));
  if (setup.error) {
    const rejection = rejected(setup.error);
    setup.error.dispose();
    return finish(
      rejection.timedOut || cpuInterrupted
        ? rejection
        : { ...rejection, error: `Sandbox setup failed: ${rejection.error}` },
    );
  }
  setup.value.dispose();

  const evaluated = runGuest(() => ctx.evalCode(`Promise.resolve((\n${normalizeCode(code)}\n)())`));
  if (evaluated.error) {
    const rejection = rejected(evaluated.error);
    evaluated.error.dispose();
    return finish(rejection);
  }
  const promiseHandle = evaluated.value;

  const drive = async (): Promise<QuickJsExecutionResult> => {
    for (;;) {
      if (Date.now() >= deadline) {
        return timedOut();
      }
      const spent = spentBudget();
      if (spent) return spent;
      const jobs = runGuest(() => ctx.runtime.executePendingJobs(64));
      if (jobs.error) {
        const rejection = rejected(jobs.error);
        jobs.error.dispose();
        return rejection;
      }
      const spentInJobs = spentBudget();
      if (spentInJobs) return spentInJobs;
      const state = ctx.getPromiseState(promiseHandle);
      if (state.type === "fulfilled") {
        const type = ctx.typeof(state.value);
        if (type !== "string" && type !== "object" && type !== "function" && type !== "boolean") {
          const result: unknown = runGuest(() => ctx.dump(state.value));
          state.value.dispose();
          return spentBudget() ?? { result };
        }
        const serialized =
          type === "string"
            ? { value: state.value, error: undefined }
            : runGuest(() => ctx.callFunction(serialize, ctx.undefined, state.value));
        if (type !== "string") state.value.dispose();
        if (serialized.error) {
          const rejection = rejected(serialized.error);
          serialized.error.dispose();
          return rejection;
        }
        const text = readText(serialized.value);
        serialized.value.dispose();
        if ("spent" in text) return text.spent;
        if ("error" in text) {
          const rejection = rejected(text.error);
          text.error.dispose();
          return rejection;
        }
        const json = text.value;
        let result: unknown = json;
        if (type !== "string") {
          try {
            result = JSON.parse(json);
          } catch {}
        }
        return spentBudget() ?? { result };
      }
      if (state.type === "rejected") {
        const rejection = rejected(state.error);
        state.error.dispose();
        return rejection;
      }
      if (ctx.runtime.hasPendingJob()) continue;
      if (bridge.pending === 0) {
        return {
          result: undefined,
          error: "Execution stalled: code awaits something that can never settle.",
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return timedOut();
      }
      pauseWatch();
      const settled = await waitForHostOrDeadline(bridge.waitForSettle, remaining);
      if (settled) armWake(bridge);
      else {
        return timedOut();
      }
    }
  };

  let outcome: QuickJsExecutionResult;
  try {
    outcome = await drive();
  } finally {
    promiseHandle.dispose();
  }
  return finish(outcome);
}
