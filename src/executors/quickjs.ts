import { ConfigError } from "../config-schema.js";
import { AsyncResource } from "node:async_hooks";
import { Buffer } from "node:buffer";
import { fork, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { Deferred, Duration, Effect, Exit, Schedule, Scope } from "effect";
import { AdmissionController, ExecutorAdmissionError, ExecutorExecutionError } from "../executor-admission.js";
import { msg, tokenPrefix } from "../errors.js";
import { InvocationFailure } from "../invocation-failure.js";
import { brandExecutor } from "../executor-contract.js";
import { PROGRAM_RESULT_READ_BYTES } from "../program-result.js";
import { MAX_EXECUTE_LOG_CHARS } from "../executor-result.js";
import { admit } from "../runtime/admission.js";
import { awaitExecutorLease, executorProgram, provideExecutorProgram } from "../runtime/executor.js";
import { detach, forkOwned, fromSignal, runEdge } from "../runtime/run.js";
import type { AdmittingExecutor, AdmissionSnapshot, ExecuteResult, ExecutorLease, ExecutorProvider } from "../types.js";
import {
  hostCallLabel,
  MAX_QUICKJS_IPC_BYTES,
  MAX_QUICKJS_RESULT_BYTES,
  QUICKJS_RESULT_CHUNK_CHARS,
  MAX_QUICKJS_HOST_RPC_BYTES,
  type ChildToParentMessage,
  type ExecutionPayload,
  type HostCallPayload,
  type HostResultPayload,
  type ParentToChildMessage,
  type RunPayload,
  serializedBytes,
  stringifyBounded,
} from "./quickjs-protocol.js";
import type { QuickJsRuntimeOptions } from "./quickjs-runtime.js";

export { normalizeCode } from "./quickjs-runtime.js";

export interface QuickJsExecutorOptions {
  /**
   * Wall-clock budget for the whole execution, host tool calls included.
   * Default 30s.
   */
  timeoutMs?: number;
  /**
   * Cumulative CPU time spent synchronously driving guest JavaScript. Waits for
   * the host or for a processor core do not consume it; before Node 22.19 a wait
   * for a core does. Default 250ms.
   */
  cpuTimeMs?: number;
  /** Guest heap limit per child execution. Default 64 MiB. */
  memoryLimitBytes?: number;
  /** Guest stack limit. Default and ceiling 128 KiB. */
  maxStackSizeBytes?: number;
  /** Maximum simultaneous executions/child processes. Default 1. */
  concurrency?: number;
  /** Maximum callers waiting before provider construction. Default 32. */
  maxQueueSize?: number;
  /** Maximum admission wait. Default 5s. */
  queueTimeoutMs?: number;
}

interface ActiveRun {
  id: number;
  logs: string[];
  logChars: number;
  resultChunks: string[];
  resultBytes: number;
  watchdog: NodeJS.Timeout | undefined;
  providers: Map<string, ExecutorProvider>;
  outcome: Deferred.Deferred<ExecuteResult, Error>;
  readonly hosts: Scope.Closeable;
  readonly owner: AsyncResource;
}

interface Child {
  readonly process: ChildProcess;
  readonly scope: Scope.Closeable;
  readonly ready: Deferred.Deferred<void, Error>;
  readonly exited: Deferred.Deferred<void>;
  retired: boolean;
}

type CrashStep = (crashedAt: number) => Effect.Effect<number>;

interface ChildSlot {
  child?: Child | undefined;
  active?: ActiveRun | undefined;
  crashes: number[];
  backoff?: CrashStep | undefined;
  notBefore: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_CPU_TIME_MS = 250;
const DEFAULT_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const DEFAULT_STACK_LIMIT_BYTES = 128 * 1024;

const liveChildren = new Set<ChildProcess>();
const killLiveChildren = (): void => {
  for (const child of liveChildren) child.kill("SIGKILL");
};
const DEFAULT_CONCURRENCY = 1;
const DEFAULT_MAX_QUEUE_SIZE = 32;
const DEFAULT_QUEUE_TIMEOUT_MS = 5_000;
const CHILD_EXIT_GRACE_MS = 250;
const GUEST_WAIT_FOR_CORE_FACTOR = 4;
const CHILD_STARTUP_TIMEOUT_MS = 10_000;
const CHILD_KILL_GRACE_MS = 1_000;
const MAX_CHILD_STDERR_BYTES = 8 * 1024;
const MAX_ERROR_CHARS = 4_000;

const CRASH_BACKOFF = Schedule.min([Schedule.exponential(Duration.millis(100)), Schedule.spaced(Duration.seconds(5))]);

const crashBackoff: Effect.Effect<CrashStep> = Effect.map(
  Schedule.toStep(CRASH_BACKOFF),
  (step) => (crashedAt) =>
    step(crashedAt, undefined).pipe(
      Effect.map(([, delay]) => crashedAt + Duration.toMillis(delay)),
      Effect.orDie,
    ),
);

function retainStderrTail(current: Buffer, chunk: Buffer | string): Buffer {
  const incoming = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
  if (incoming.length >= MAX_CHILD_STDERR_BYTES) {
    return Buffer.from(incoming.subarray(incoming.length - MAX_CHILD_STDERR_BYTES));
  }
  const combined = Buffer.concat([current, incoming]);
  if (combined.length <= MAX_CHILD_STDERR_BYTES) return combined;
  return Buffer.from(combined.subarray(combined.length - MAX_CHILD_STDERR_BYTES));
}

function childExitError(message: string, stderrTail: Buffer): Error {
  if (stderrTail.length === 0) return new Error(message);
  return new Error(
    `${message}\nRecent child stderr (last ${stderrTail.length} bytes):\n` + stderrTail.toString("utf8"),
  );
}

function positiveWhole(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || !Number.isInteger(resolved) || resolved < 1) {
    throw new ConfigError(`${name} must be a positive whole number.`);
  }
  return resolved;
}

function nonNegativeWhole(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || !Number.isInteger(resolved) || resolved < 0) {
    throw new ConfigError(`${name} must be a non-negative whole number.`);
  }
  return resolved;
}

function errorPayload(error: unknown): string {
  return JSON.stringify({
    ok: false,
    error: tokenPrefix(msg(error), MAX_ERROR_CHARS),
    ...(error instanceof InvocationFailure ? { call: error.details } : {}),
  } satisfies HostResultPayload);
}

function cancelled(message: string): ExecutorAdmissionError {
  return new ExecutorAdmissionError("executor_cancelled", message);
}

function shuttingDown(): ExecutorAdmissionError {
  return new ExecutorAdmissionError("executor_closed", "Executor is shutting down.");
}

function unlessCancelled<A, E>(
  effect: Effect.Effect<A, E>,
  signal: AbortSignal | undefined,
  message: string,
): Effect.Effect<A, E | ExecutorAdmissionError> {
  if (!signal) return effect;
  if (signal.aborted) return Effect.fail(cancelled(message));
  return Effect.raceAllFirst([effect, fromSignal(signal).pipe(Effect.mapError(() => cancelled(message)))]);
}

function terminate(child: Child): Effect.Effect<void> {
  return Effect.suspend(() => {
    if (Deferred.isDoneUnsafe(child.exited)) return Effect.void;
    child.process.kill();
    return Effect.raceAllFirst([
      Deferred.await(child.exited),
      Effect.sleep(Duration.millis(CHILD_KILL_GRACE_MS)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            child.process.kill("SIGKILL");
          }),
        ),
      ),
    ]);
  });
}

let providePoolProgram: (pool: QuickJsChildPool) => void;

class QuickJsChildPool implements AdmittingExecutor {
  readonly name = "QuickJS";
  readonly deadlineMs: number;
  private readonly admission: AdmissionController;
  private readonly slots: ChildSlot[];
  private readonly available: ChildSlot[];
  private readonly runtimeOptions: QuickJsRuntimeOptions;
  readonly maxReadBytes: number;
  private readonly retiring = new Set<Deferred.Deferred<void>>();
  private closed = false;
  private nextJobId = 1;

  constructor(options: QuickJsExecutorOptions) {
    const concurrency = positiveWhole(options.concurrency, DEFAULT_CONCURRENCY, "concurrency");
    const queueTimeoutMs = positiveWhole(options.queueTimeoutMs, DEFAULT_QUEUE_TIMEOUT_MS, "queueTimeoutMs");
    this.admission = new AdmissionController({
      concurrency,
      maxQueueSize: nonNegativeWhole(options.maxQueueSize, DEFAULT_MAX_QUEUE_SIZE, "maxQueueSize"),
      queueTimeoutMs,
      retryAfterMs: queueTimeoutMs,
    });
    this.runtimeOptions = {
      timeoutMs: positiveWhole(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs"),
      cpuTimeMs: positiveWhole(options.cpuTimeMs, DEFAULT_CPU_TIME_MS, "cpuTimeMs"),
      memoryLimitBytes: positiveWhole(options.memoryLimitBytes, DEFAULT_MEMORY_LIMIT_BYTES, "memoryLimitBytes"),
      maxStackSizeBytes: positiveWhole(options.maxStackSizeBytes, DEFAULT_STACK_LIMIT_BYTES, "maxStackSizeBytes"),
    };
    this.deadlineMs = this.runtimeOptions.timeoutMs;
    this.maxReadBytes = Math.min(
      Math.floor((PROGRAM_RESULT_READ_BYTES * this.runtimeOptions.cpuTimeMs) / DEFAULT_CPU_TIME_MS),
      2 * 1024 * 1024,
      Math.floor(this.runtimeOptions.memoryLimitBytes / 16),
    );
    this.slots = Array.from({ length: concurrency }, () => ({
      crashes: [],
      notBefore: 0,
    }));
    this.available = [...this.slots];
  }

  acquire(options: { signal?: AbortSignal; wait?: boolean } = {}): Promise<ExecutorLease> {
    return runEdge(this.acquireProgram(options));
  }

  private acquireProgram(
    options: { signal?: AbortSignal; wait?: boolean } = {},
  ): Effect.Effect<ExecutorLease, unknown> {
    return Effect.gen({ self: this }, function* () {
      const admission = yield* admit(this.admission, options);
      const slot = this.available.shift();
      if (!slot) {
        admission.release();
        return yield* Effect.fail(new Error("Executor admission invariant failed: no child slot."));
      }
      let released = false;
      let executed = false;
      const logs: string[] = [];
      const stopped = Deferred.makeUnsafe<never, Error>();
      const execute = (code: string, providers: ExecutorProvider[]) =>
        Effect.suspend(() => {
          if (released) return Effect.fail(new Error("Executor lease was already released."));
          if (executed) return Effect.fail(new Error("Executor lease may execute only once."));
          executed = true;
          return Effect.raceFirst(this.run(slot, code, providers, options.signal, logs), Deferred.await(stopped));
        });
      const lease: ExecutorLease = {
        waitMs: admission.waitMs,
        execute: (code, providers) => runEdge(execute(code, providers)),
        release: () => {
          if (released) return;
          released = true;
          if (slot.active) {
            this.rejectActive(slot, new Error("Executor lease was released during execution."));
            this.recycle(slot);
          }
          Deferred.doneUnsafe(stopped, Exit.fail(new Error("Executor lease was released during execution.")));
          this.available.push(slot);
          admission.release();
        },
      };
      provideExecutorProgram(lease, execute, () => logs);
      return lease;
    });
  }

  admissionSnapshot(): AdmissionSnapshot {
    return this.admission.snapshot();
  }

  execute(code: string, providers: ExecutorProvider[]): Promise<ExecuteResult> {
    return runEdge(this.executeProgram(code, providers));
  }

  private executeProgram(code: string, providers: ExecutorProvider[]): Effect.Effect<ExecuteResult, unknown> {
    return Effect.scoped(
      Effect.gen({ self: this }, function* () {
        const lease = yield* Effect.acquireRelease(
          Effect.suspend(() =>
            this.acquire !== QuickJsChildPool.prototype.acquire ||
            this.admission.activeCount >= this.admission.concurrency
              ? awaitExecutorLease((signal) => this.acquire({ signal }))
              : this.acquireProgram(),
          ),
          (lease) => Effect.sync(() => lease.release()),
          { interruptible: true },
        );
        return yield* executorProgram(lease, code, providers);
      }),
    );
  }

  close(): Promise<void> {
    return runEdge(
      Effect.gen({ self: this }, function* () {
        if (this.closed) return;
        this.closed = true;
        this.admission.close();
        for (const slot of this.slots) this.stopSlot(slot);
        yield* Effect.forEach([...this.retiring], (finished) => Deferred.await(finished), { discard: true });
      }),
    );
  }

  static {
    providePoolProgram = (pool) =>
      provideExecutorProgram(pool, (code, providers) => pool.executeProgram(code, providers));
  }

  private run(
    slot: ChildSlot,
    code: string,
    providers: ExecutorProvider[],
    signal?: AbortSignal,
    logs: string[] = [],
  ): Effect.Effect<ExecuteResult, Error> {
    return Effect.gen({ self: this }, function* () {
      if (signal?.aborted) {
        return yield* Effect.fail(cancelled("Execution was cancelled before it started."));
      }
      yield* this.ensureChild(slot, signal);
      if (signal?.aborted) {
        return yield* Effect.fail(cancelled("Execution was cancelled before it started."));
      }
      const child = slot.child?.process;
      if (!child?.connected) {
        return yield* Effect.fail(new Error("QuickJS child IPC channel is unavailable."));
      }

      const id = this.nextJobId++;
      const providerMap = new Map(providers.map((item) => [item.name, item]));
      let runMessage: ParentToChildMessage;
      try {
        const payloadJson = stringifyBounded(
          {
            id,
            code,
            providers: providers.map((item) => ({
              name: item.name,
              ...(item.prelude ? { prelude: item.prelude } : {}),
            })),
            options: this.runtimeOptions,
          } satisfies RunPayload,
          "QuickJS run payload",
        );
        runMessage = { type: "run", payloadJson };
        stringifyBounded(runMessage, "QuickJS run IPC envelope");
      } catch (err) {
        return { result: undefined, error: msg(err) };
      }

      child.ref();
      child.channel?.ref();
      const active: ActiveRun = {
        id,
        logs,
        logChars: 0,
        resultChunks: [],
        resultBytes: 0,
        watchdog: undefined,
        providers: providerMap,
        outcome: Deferred.makeUnsafe(),
        hosts: Scope.makeUnsafe(),
        owner: new AsyncResource("connecta.quickjs.run"),
      };
      slot.active = active;
      try {
        child.send(runMessage, (error) => {
          if (!error || slot.active?.id !== id) return;
          this.rejectActive(slot, error);
          this.recycle(slot);
        });
      } catch (err) {
        this.rejectActive(slot, err instanceof Error ? err : new Error(String(err)));
        this.recycle(slot);
      }

      const endWith = (error: Error) =>
        Effect.sync(() => {
          if (slot.active !== active) return;
          this.rejectActive(slot, error);
          this.recycle(slot);
        }).pipe(Effect.andThen(Effect.never));
      const started = Date.now();
      const contenders: Array<Effect.Effect<ExecuteResult, Error>> = [
        Deferred.await(active.outcome),
        Effect.sleep(Duration.millis(this.runtimeOptions.timeoutMs + CHILD_EXIT_GRACE_MS)).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const elapsedMs = Date.now() - started;
              const deadlineMs = this.runtimeOptions.timeoutMs;
              return endWith(
                new InvocationFailure({
                  code: "timeout",
                  message: `Operation "execute_code" timed out during sandbox termination after ${elapsedMs}ms (effective deadline ${deadlineMs}ms).`,
                  retryable: false,
                  details: { operation: "execute_code", stage: "sandbox termination", elapsedMs, deadlineMs },
                }),
              );
            }),
          ),
        ),
      ];
      if (signal) {
        contenders.push(fromSignal(signal).pipe(Effect.catch(() => endWith(cancelled("Execution was cancelled.")))));
      }
      return yield* Effect.raceAllFirst(contenders).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            if (slot.active !== active) return;
            this.rejectActive(slot, new Error("Executor execution was interrupted."));
            this.recycle(slot);
          }),
        ),
      );
    });
  }

  private ensureChild(slot: ChildSlot, signal: AbortSignal | undefined): Effect.Effect<void, Error> {
    return Effect.gen({ self: this }, function* () {
      if (this.closed) return yield* Effect.fail(shuttingDown());
      const current = slot.child;
      if (current?.process.connected) {
        return yield* this.awaitReady(current, signal);
      }
      if (current) this.retire(slot, current);

      for (const crashedAt of slot.crashes.splice(0)) {
        slot.backoff ??= yield* crashBackoff;
        slot.notBefore = yield* slot.backoff(crashedAt);
      }
      const wait = slot.notBefore - Date.now();
      if (wait > 0) {
        yield* unlessCancelled(
          Effect.sleep(Duration.millis(wait)),
          signal,
          "Execution was cancelled while the sandbox was restarting.",
        );
      }
      if (this.closed) return yield* Effect.fail(shuttingDown());

      const child = yield* this.spawn(slot);
      return yield* this.awaitReady(child, signal);
    });
  }

  private awaitReady(child: Child, signal: AbortSignal | undefined): Effect.Effect<void, Error> {
    if (Deferred.isDoneUnsafe(child.ready)) return Deferred.await(child.ready);
    return unlessCancelled(
      Deferred.await(child.ready),
      signal,
      "Execution was cancelled while the sandbox was starting.",
    );
  }

  private spawn(slot: ChildSlot): Effect.Effect<Child, Error> {
    return Effect.suspend(() => {
      const sourceMode = import.meta.url.endsWith(".ts");
      const childUrl = new URL(sourceMode ? "./quickjs-child.ts" : "./quickjs-child.js", import.meta.url);
      const childPath = fileURLToPath(childUrl);
      if (!existsSync(childPath)) {
        return Effect.fail(
          new Error(
            `QuickJS child entry is missing at ${childPath}. ` +
              "The @zackbart/connecta/quickjs subpath requires the package file " +
              "layout on disk; externalize @zackbart/connecta (or at least " +
              "@zackbart/connecta/quickjs) when bundling the server.",
          ),
        );
      }
      const scope = Scope.makeUnsafe();
      return Effect.acquireRelease(
        Effect.sync(() => this.forkChild(slot, scope, childPath, sourceMode)).pipe(
          Effect.tap((child) => forkOwned(this.startupWatchdog(slot, child), scope)),
        ),
        terminate,
      ).pipe(Scope.provide(scope));
    });
  }

  private startupWatchdog(slot: ChildSlot, child: Child): Effect.Effect<void> {
    return Effect.raceFirst(
      Deferred.await(child.ready).pipe(Effect.ignore),
      Effect.sleep(Duration.millis(CHILD_STARTUP_TIMEOUT_MS)).pipe(
        Effect.andThen(
          Effect.sync(() =>
            this.failChildStartup(
              slot,
              child,
              new Error(`QuickJS child did not become ready within ${CHILD_STARTUP_TIMEOUT_MS}ms.`),
            ),
          ),
        ),
      ),
    );
  }

  private forkChild(slot: ChildSlot, scope: Scope.Closeable, childPath: string, sourceMode: boolean): Child {
    const subprocess = fork(childPath, [], {
      env: { TZ: "UTC" },
      execArgv: [
        ...(sourceMode ? ["--import", "tsx"] : []),
        `--wasm-max-mem-pages=${Math.min(32768, Math.ceil(this.runtimeOptions.memoryLimitBytes / 65536) + 256)}`,
      ],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    const child: Child = {
      process: subprocess,
      scope,
      ready: Deferred.makeUnsafe(),
      exited: Deferred.makeUnsafe(),
      retired: false,
    };
    let stderrTail: Buffer = Buffer.alloc(0);
    subprocess.stderr?.on("data", (chunk: Buffer | string) => {
      stderrTail = retainStderrTail(stderrTail, chunk);
    });
    (subprocess.stderr as (NodeJS.ReadableStream & { unref?: () => void }) | null)?.unref?.();
    slot.child = child;
    if (liveChildren.size === 0) process.once("exit", killLiveChildren);
    liveChildren.add(subprocess);
    subprocess.on("message", (message: ChildToParentMessage) => {
      this.onMessage(slot, child, message);
    });
    subprocess.on("error", (error) => {
      if (slot.child !== child) return;
      if (!Deferred.isDoneUnsafe(child.ready)) {
        this.failChildStartup(slot, child, error);
        return;
      }
      this.rejectActive(slot, error);
      this.recycle(slot);
    });
    subprocess.once("exit", () => {
      liveChildren.delete(subprocess);
      if (liveChildren.size === 0) process.removeListener("exit", killLiveChildren);
      Deferred.doneUnsafe(child.exited, Exit.void);
    });
    subprocess.on("close", (code, exitSignal) => {
      Deferred.doneUnsafe(child.exited, Exit.void);
      const expected = child.retired;
      const current = slot.child === child;
      const exitDescription = `${exitSignal ? `signal ${exitSignal}` : `code ${String(code)}`}`;
      if (!expected) this.recordCrash(slot);
      this.retire(
        slot,
        child,
        childExitError(`QuickJS child exited before becoming ready (${exitDescription}).`, stderrTail),
      );
      if (expected || !current) return;
      this.rejectActive(slot, childExitError(`QuickJS child exited unexpectedly (${exitDescription}).`, stderrTail));
    });
    subprocess.unref();
    subprocess.channel?.unref();
    return child;
  }

  private onMessage(slot: ChildSlot, child: Child, message: ChildToParentMessage): void {
    if (!message || typeof message !== "object") return;
    if (message.type === "ready") {
      if (slot.child === child) Deferred.doneUnsafe(child.ready, Exit.void);
      return;
    }
    const active = slot.active;
    if (!active || slot.child !== child) return;
    if (message.type === "guest") {
      if (message.jobId !== active.id) return;
      clearTimeout(active.watchdog);
      active.watchdog = undefined;
      if (message.remainingMs !== null && message.remainingMs < this.runtimeOptions.timeoutMs) {
        active.watchdog = setTimeout(
          () => {
            if (slot.active !== active || slot.child !== child) return;
            this.resolveActive(slot, {
              result: undefined,
              error: `Execution exceeded the ${this.runtimeOptions.cpuTimeMs}ms guest CPU budget.`,
            });
            this.recycle(slot);
          },
          Math.min(2_147_483_647, message.remainingMs * GUEST_WAIT_FOR_CORE_FACTOR + 50),
        );
      }
      return;
    }
    if (typeof message.payloadJson !== "string") return;
    if (message.type === "log") {
      if (message.jobId !== active.id) return;
      if (active.logChars >= MAX_EXECUTE_LOG_CHARS + 1) return;
      if (serializedBytes(message.payloadJson) > MAX_QUICKJS_IPC_BYTES) return;
      try {
        stringifyBounded(message, "QuickJS log IPC envelope");
        const entry: unknown = JSON.parse(message.payloadJson);
        if (typeof entry !== "string") return;
        const separator = active.logs.length > 0 ? 1 : 0;
        const room = MAX_EXECUTE_LOG_CHARS + 1 - active.logChars - separator;
        if (entry.length > room) {
          active.logs.push(`${tokenPrefix(entry, room)}…[entry truncated]`);
          active.logChars = MAX_EXECUTE_LOG_CHARS + 1;
        } else {
          active.logs.push(entry);
          active.logChars += separator + entry.length;
        }
      } catch {}
      return;
    }
    if (message.type === "host-call") {
      if (message.jobId !== active.id) return;
      active.owner.runInAsyncScope(
        () => void detach(forkOwned(this.handleHostCall(slot, child.process, active, message), active.hosts)),
      );
      return;
    }
    if ((message.type !== "result" && message.type !== "result-chunk") || message.jobId !== active.id) return;
    if (
      message.payloadJson.length > QUICKJS_RESULT_CHUNK_CHARS ||
      (message.type === "result-chunk" && message.payloadJson.length !== QUICKJS_RESULT_CHUNK_CHARS) ||
      message.payloadJson.length === 0
    ) {
      this.rejectActive(slot, new Error("QuickJS execution result exceeded the IPC limit."));
      this.recycle(slot);
      return;
    }
    const bytes = serializedBytes(message.payloadJson);
    if (active.resultBytes + bytes > MAX_QUICKJS_RESULT_BYTES) {
      this.rejectActive(slot, new Error("QuickJS execution result exceeded the IPC limit."));
      this.recycle(slot);
      return;
    }
    try {
      stringifyBounded(message, "QuickJS result IPC envelope");
      active.resultBytes += bytes;
      active.resultChunks.push(message.payloadJson);
      if (message.type === "result-chunk") return;
      const payload = JSON.parse(active.resultChunks.join("")) as ExecutionPayload;
      active.resultChunks.length = 0;
      slot.crashes.length = 0;
      slot.backoff = undefined;
      slot.notBefore = 0;
      this.resolveActive(slot, payload.outcome);
      if (payload.retire) {
        console.warn(
          "[connecta] QuickJS could not free a finished run's runtime. Its answer stands; replacing the child.",
        );
      }
      if (payload.timedOut || payload.retire) {
        this.recycle(slot);
      }
    } catch (err) {
      this.rejectActive(slot, new Error(`QuickJS child returned an invalid result: ${msg(err)}`));
      this.recycle(slot);
    }
  }

  private handleHostCall(
    slot: ChildSlot,
    child: ChildProcess,
    active: ActiveRun,
    message: Extract<ChildToParentMessage, { type: "host-call" }>,
  ): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      let payloadJson: string;
      try {
        if (serializedBytes(message.payloadJson) > MAX_QUICKJS_HOST_RPC_BYTES) {
          throw new RangeError("Host call arguments exceeded the IPC limit.");
        }
        const payload = JSON.parse(message.payloadJson) as HostCallPayload;
        const provider = active.providers.get(payload.namespace);
        const fn =
          provider && Object.hasOwn(provider.fns, payload.functionName)
            ? provider.fns[payload.functionName]
            : undefined;
        if (!fn) {
          throw new Error(`Unknown function ${payload.namespace}.${payload.functionName}`);
        }
        const result = yield* Effect.result(
          Effect.tryPromise({ try: () => Promise.resolve(fn(...payload.args)), catch: (error) => error }),
        );
        if (result._tag === "Failure") {
          payloadJson = errorPayload(result.failure);
        } else {
          const value = result.success;
          try {
            payloadJson = stringifyBounded(
              { ok: true, value } satisfies HostResultPayload,
              `Host result from ${hostCallLabel(payload)}`,
              MAX_QUICKJS_HOST_RPC_BYTES,
            );
          } catch (err) {
            const label = hostCallLabel(payload);
            const detail =
              err instanceof RangeError
                ? `Host result from ${label} exceeds the ${MAX_QUICKJS_HOST_RPC_BYTES}-byte serialized bridge limit.`
                : `Host result from ${label} could not be serialized: ${msg(err)}`;
            payloadJson = errorPayload(detail);
          }
        }
      } catch (err) {
        payloadJson = errorPayload(err);
      }
      if (!child.connected || slot.active !== active) return;
      const response = {
        type: "host-result",
        jobId: message.jobId,
        callId: message.callId,
        payloadJson,
      } satisfies ParentToChildMessage;
      try {
        stringifyBounded(response, "QuickJS host-result IPC envelope");
      } catch {
        response.payloadJson = errorPayload(
          `QuickJS host-result IPC envelope could not be serialized within the ${MAX_QUICKJS_IPC_BYTES}-byte IPC limit.`,
        );
      }
      const failedSend = (error: Error | null) => {
        if (!error || slot.active !== active) return;
        this.rejectActive(slot, error);
        this.recycle(slot);
      };
      try {
        stringifyBounded(response, "QuickJS host-result IPC envelope");
        child.send(response, failedSend);
      } catch (err) {
        failedSend(err instanceof Error ? err : new Error(msg(err)));
      }
    }).pipe(Effect.catchDefect(() => Effect.void));
  }

  private resolveActive(slot: ChildSlot, outcome: ExecuteResult): void {
    const active = slot.active;
    if (!active) return;
    const resolved = outcome.logs === undefined && active.logs.length > 0 ? { ...outcome, logs: active.logs } : outcome;
    this.clearActive(slot);
    Deferred.doneUnsafe(active.outcome, Exit.succeed(resolved));
  }

  private rejectActive(slot: ChildSlot, error: Error): void {
    const active = slot.active;
    if (!active) return;
    this.clearActive(slot);
    if (active.logs.length > 0) Object.assign(error, { logs: active.logs });
    Deferred.doneUnsafe(active.outcome, Exit.fail(error));
  }

  private clearActive(slot: ChildSlot): void {
    const active = slot.active;
    slot.active = undefined;
    clearTimeout(active?.watchdog);
    active?.providers.clear();
    if (active) void detach(Scope.close(active.hosts, Exit.void));
    slot.child?.process.unref();
    slot.child?.process.channel?.unref();
  }

  private recordCrash(slot: ChildSlot): void {
    slot.crashes.push(Date.now());
  }

  private failChildStartup(slot: ChildSlot, child: Child, error: Error): void {
    if (slot.child !== child || Deferred.isDoneUnsafe(child.ready)) return;
    this.recordCrash(slot);
    this.retire(slot, child, error);
  }

  private recycle(slot: ChildSlot): void {
    const child = slot.child;
    if (!child) return;
    this.retire(slot, child, new Error("QuickJS child was recycled before becoming ready."));
  }

  private stopSlot(slot: ChildSlot): void {
    const child = slot.child;
    if (!child) return;
    this.rejectActive(slot, new ExecutorExecutionError("executor_closed", "Executor is shutting down."));
    this.retire(slot, child, shuttingDown());
  }

  private retire(slot: ChildSlot, child: Child, readyError?: Error): void {
    if (slot.child === child) slot.child = undefined;
    if (!child.retired) {
      child.retired = true;
      const finished = Deferred.makeUnsafe<void>();
      this.retiring.add(finished);
      void detach(
        Scope.close(child.scope, Exit.void).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              this.retiring.delete(finished);
              Deferred.doneUnsafe(finished, Exit.void);
            }),
          ),
        ),
      );
    }
    if (readyError) Deferred.doneUnsafe(child.ready, Exit.fail(readyError));
  }
}

/**
 * Bounded Node QuickJS executor. Admission is acquired before connecta builds
 * providers; one lease maps to one child and carries execution, avoiding a
 * double-acquire deadlock at concurrency 1.
 */
export function quickJsExecutor(options: QuickJsExecutorOptions = {}): AdmittingExecutor {
  const pool = new QuickJsChildPool(options);
  providePoolProgram(pool);
  return brandExecutor(pool, "leased");
}
