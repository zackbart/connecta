// Node-only: mocks Node child-process forks to script child lifecycles.

import { ConfigError } from "../src/config-schema.js";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { Deferred } from "effect";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const { forkMock } = vi.hoisted(() => ({ forkMock: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, fork: forkMock };
});

import { executorName } from "../src/executor-admission.js";
import { quickJsExecutor } from "../src/executors/quickjs.js";
import { InvocationFailure } from "../src/invocation-failure.js";
import type { AdmittingExecutor, ExecuteResult, ExecutorProvider } from "../src/types.js";

type Behaviour = "crash" | "succeed" | "hang";
type ExitEvent = "exit" | "close";

class ScriptedChild extends EventEmitter {
  connected = true;
  stderr = new PassThrough();
  channel = { ref: vi.fn(), unref: vi.fn() };
  ref = vi.fn();
  unref = vi.fn();
  readonly kills: Array<NodeJS.Signals | undefined> = [];
  runs = 0;
  readonly sent: unknown[] = [];
  private gone = false;

  constructor(
    private readonly behaviour: () => Behaviour,
    private readonly obeys: ReadonlySet<NodeJS.Signals> = new Set(["SIGTERM", "SIGKILL"]),
    private readonly exitEvents: ReadonlySet<ExitEvent> = new Set(["exit", "close"]),
    private readonly onKill: (child: ScriptedChild) => void = () => {},
  ) {
    super();
  }

  send(message: unknown, callback?: (error: Error | null) => void): boolean {
    this.sent.push(message);
    callback?.(null);
    const run = message as { type: string; payloadJson: string };
    if (run.type !== "run") return true;
    this.runs++;
    const { id } = JSON.parse(run.payloadJson) as { id: number };
    const behaviour = this.behaviour();
    queueMicrotask(() => {
      if (behaviour === "crash") this.exit(1, null);
      if (behaviour === "succeed") {
        this.emit("message", {
          type: "result",
          jobId: id,
          payloadJson: JSON.stringify({ outcome: { result: id } }),
        });
      }
    });
    return true;
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal);
    this.onKill(this);
    if (this.obeys.has(signal ?? "SIGTERM")) this.exit(null, signal ?? "SIGTERM");
    return true;
  }

  private exit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.gone) return;
    this.gone = true;
    this.connected = false;
    queueMicrotask(() => {
      if (this.exitEvents.has("exit")) this.emit("exit", code, signal);
      this.stderr.end();
      if (this.exitEvents.has("close")) this.emit("close", code, signal);
    });
  }
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 200; turn++) await Promise.resolve();
}

let behaviour: Behaviour;
let children: ScriptedChild[];
let forkedAt: number[];

function scriptChildren(
  options: {
    ready?: boolean;
    obeys?: ReadonlySet<NodeJS.Signals>;
    exitEvents?: ReadonlySet<ExitEvent>;
    onKill?: (child: ScriptedChild) => void;
  } = {},
): void {
  forkMock.mockImplementation(() => {
    const child = new ScriptedChild(() => behaviour, options.obeys, options.exitEvents, options.onKill);
    children.push(child);
    forkedAt.push(Date.now());
    if (options.ready !== false) {
      queueMicrotask(() => child.emit("message", { type: "ready" }));
    }
    return child;
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  behaviour = "succeed";
  children = [];
  forkedAt = [];
  forkMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

type ChildRecord = { process: ScriptedChild; ready: Deferred.Deferred<void, Error> };
type PoolInternals = { slots: Array<{ child?: ChildRecord; active?: { id: number } }> };
type Settled =
  | { settled: "resolved"; value: ExecuteResult }
  | { settled: "rejected"; error: Error & { logs?: string[]; code?: string } };

const internals = (executor: AdmittingExecutor) => executor as unknown as PoolInternals;

async function hangingRun(executor: AdmittingExecutor, providers: ExecutorProvider[] = [], signal?: AbortSignal) {
  const lease = await executor.acquire(signal ? { signal } : {});
  let outcome: Settled | undefined;
  const running = lease.execute("async () => 1", providers).then(
    (value): Settled => (outcome = { settled: "resolved", value }),
    (error: Error): Settled => (outcome = { settled: "rejected", error }),
  );
  await settle();
  const child = children.at(-1)!;
  const run = child.sent.filter((message) => (message as { type: string }).type === "run").at(-1) as {
    payloadJson: string;
  };
  const { id } = JSON.parse(run.payloadJson) as { id: number };
  return {
    lease,
    running,
    child,
    id,
    outcome: () => outcome,
    emit: (message: Record<string, unknown>) => child.emit("message", { jobId: id, ...message }),
  };
}

const hostCall = (functionName: string, args: unknown[] = []) =>
  JSON.stringify({ namespace: "host", functionName, args });

describe("QuickJS pool child process", () => {
  it("reports its sandbox as QuickJS to /health and doctor", async () => {
    const executor = quickJsExecutor();
    expect(executorName(executor)).toBe("QuickJS");
    await executor.close?.();
  });

  it("reports invalid child limits as configuration errors", () => {
    expect(() => quickJsExecutor({ concurrency: 0 })).toThrow(ConfigError);
    expect(() => quickJsExecutor({ maxQueueSize: -1 })).toThrow(ConfigError);
  });

  it("forks its child with TZ=UTC as the whole environment, its own exec arguments, and only stderr and IPC open", async () => {
    vi.stubEnv("TZ", "America/New_York");
    vi.stubEnv("CONNECTA_VAULT_KEY", "vault-key-from-the-deployment");
    vi.stubEnv("NODE_OPTIONS", "--require ./preload.cjs");
    process.execArgv.push("--max-old-space-size=4096", "--inspect=0", "--import", "./loader.mjs");
    onTestFinished(() => {
      process.execArgv.splice(-4);
    });
    scriptChildren();
    const executor = quickJsExecutor();
    await expect(executor.execute("async () => 1", [])).resolves.toMatchObject({ result: expect.any(Number) });
    expect(forkMock).toHaveBeenCalledOnce();
    const [, args, options] = forkMock.mock.calls[0]!;
    expect(args).toEqual([]);
    expect(options).toEqual({
      env: { TZ: "UTC" },
      execArgv: ["--import", "tsx", "--wasm-max-mem-pages=1280"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    await executor.close?.();
  });

  it("replaces a child that stops reporting guest progress and excludes waits for the host", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const pending = executor.execute("async () => 1", []);
    await settle();
    const child = children[0]!;
    const watch = (remainingMs: number | null) => child.emit("message", { type: "guest", jobId: 1, remainingMs });
    watch(250);
    watch(null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(child.kills).toEqual([]);
    watch(100);
    await vi.advanceTimersByTimeAsync(150);
    expect(await pending).toEqual({ result: undefined, error: "Execution exceeded the 250ms guest CPU budget." });
    expect(child.kills).toHaveLength(1);
    behaviour = "succeed";
    expect(await executor.execute("async () => 2", [])).toMatchObject({ result: 2 });
    expect(children).toHaveLength(2);
    await executor.close?.();
  });

  it("reads no field of a primitive message before refusing it", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const run = await hangingRun(executor);
    const reads: string[] = [];
    const prototypes = [Number.prototype, String.prototype, Boolean.prototype];
    for (const prototype of prototypes) {
      Object.defineProperty(prototype, "type", {
        configurable: true,
        get() {
          reads.push(typeof this);
          return "ready";
        },
      });
    }
    try {
      for (const message of [42, "result", true]) run.child.emit("message", message);
    } finally {
      for (const prototype of prototypes) Reflect.deleteProperty(prototype, "type");
    }
    expect(reads).toEqual([]);
    run.emit({ type: "result", payloadJson: JSON.stringify({ outcome: { result: "answer" } }) });
    expect(await run.running).toEqual({ settled: "resolved", value: { result: "answer" } });
    run.lease.release();
    await executor.close?.();
  });

  it.each([
    [
      "fills the 4,001-character prefix exactly, then drops the rest",
      ["a".repeat(2_000), "b".repeat(2_000), "c"],
      ["a".repeat(2_000), "b".repeat(2_000)],
    ],
    [
      "cuts an entry one character past the prefix at a token and marks the cut",
      ["a".repeat(2_000), `${"b ".repeat(1_000)}b`, "c"],
      ["a".repeat(2_000), `${"b ".repeat(999)}b…[entry truncated]`],
    ],
    [
      "marks the entry after a prefix one character short of full",
      ["a".repeat(2_000), "b".repeat(1_999), "c d", "e"],
      ["a".repeat(2_000), "b".repeat(1_999), "…[entry truncated]"],
    ],
  ])("streams logs into a bounded prefix: %s", async (_label, entries, kept) => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const run = await hangingRun(executor);
    for (const entry of entries) run.emit({ type: "log", payloadJson: JSON.stringify(entry) });
    run.lease.release();
    const settled = await run.running;
    expect(settled.settled).toBe("rejected");
    expect(settled.settled === "rejected" && settled.error.logs).toEqual(kept);
    await executor.close?.();
  });

  it("keeps no output from a malformed log message and goes on serving the run", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const run = await hangingRun(executor);
    for (const payloadJson of ["{", "42", JSON.stringify(["listed"]), JSON.stringify("kept")]) {
      run.emit({ type: "log", payloadJson });
    }
    run.emit({ type: "result", payloadJson: JSON.stringify({ outcome: { result: "answer" } }) });
    expect(await run.running).toEqual({ settled: "resolved", value: { result: "answer", logs: ["kept"] } });
    run.lease.release();
    await executor.close?.();
  });

  it("answers with the final reply's logs alone, and with the streamed logs only when the reply has none", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const replied = await hangingRun(executor);
    replied.emit({ type: "log", payloadJson: JSON.stringify("streamed") });
    replied.emit({ type: "result", payloadJson: JSON.stringify({ outcome: { result: 1, logs: ["streamed"] } }) });
    expect(await replied.running).toEqual({ settled: "resolved", value: { result: 1, logs: ["streamed"] } });
    replied.lease.release();
    const bare = await hangingRun(executor);
    expect(bare.child).toBe(replied.child);
    bare.emit({ type: "log", payloadJson: JSON.stringify("streamed") });
    bare.emit({ type: "result", payloadJson: JSON.stringify({ outcome: { result: 2 } }) });
    expect(await bare.running).toEqual({ settled: "resolved", value: { result: 2, logs: ["streamed"] } });
    bare.lease.release();
    await executor.close?.();
  });

  it("replaces a child on the runtime's timedOut flag and never on timeout wording", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const timeoutText = { result: undefined, error: "Execution timed out after 30000ms." };
    const worded = await hangingRun(executor);
    worded.emit({ type: "result", payloadJson: JSON.stringify({ outcome: timeoutText }) });
    expect(await worded.running).toMatchObject({ settled: "resolved", value: { error: timeoutText.error } });
    worded.lease.release();
    expect(worded.child.kills).toEqual([]);
    const flagged = await hangingRun(executor);
    expect(flagged.child).toBe(worded.child);
    flagged.emit({ type: "result", payloadJson: JSON.stringify({ outcome: timeoutText, timedOut: true }) });
    expect(flagged.child.kills).toEqual([undefined]);
    expect(await flagged.running).toMatchObject({ settled: "resolved", value: { error: timeoutText.error } });
    flagged.lease.release();
    const next = await hangingRun(executor);
    expect(next.child).not.toBe(worded.child);
    expect(children).toHaveLength(2);
    next.lease.release();
    await executor.close?.();
  });

  it.each([
    ["dispatches", 262_144, true],
    ["refuses, without parsing it,", 262_145, false],
  ])("%s a host call of %i UTF-8 bytes", async (_label, bytes, dispatched) => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const echo = vi.fn(async (text: unknown) => String(text).length);
    const run = await hangingRun(executor, [{ name: "host", fns: { echo } }]);
    const padding = bytes - hostCall("echo", [""]).length;
    const payloadJson = hostCall("echo", ["x".repeat(padding)]);
    expect(Buffer.byteLength(payloadJson)).toBe(bytes);
    const parse = vi.spyOn(JSON, "parse");
    onTestFinished(() => parse.mockRestore());
    run.emit({ type: "host-call", callId: 1, payloadJson });
    await settle();
    const parsed = parse.mock.calls.some(([text]) => text === payloadJson);
    parse.mockRestore();
    expect(parsed).toBe(dispatched);
    expect(echo).toHaveBeenCalledTimes(dispatched ? 1 : 0);
    expect(run.child.sent.at(-1)).toEqual({
      type: "host-result",
      jobId: run.id,
      callId: 1,
      payloadJson: JSON.stringify(
        dispatched ? { ok: true, value: padding } : { ok: false, error: "Host call arguments exceeded the IPC limit." },
      ),
    });
    run.lease.release();
    await executor.close?.();
  });

  it.each(["constructor", "toString", "hasOwnProperty", "valueOf", "__proto__"])(
    "fails a host call to %s closed at the parent, since the provider does not own it",
    async (name) => {
      scriptChildren();
      behaviour = "hang";
      const executor = quickJsExecutor();
      const get = vi.fn(async () => 1);
      const run = await hangingRun(executor, [{ name: "host", fns: { get } }]);
      run.emit({ type: "host-call", callId: 1, payloadJson: hostCall(name, [1]) });
      await settle();
      expect(get).not.toHaveBeenCalled();
      expect(run.child.sent.at(-1)).toEqual({
        type: "host-result",
        jobId: run.id,
        callId: 1,
        payloadJson: JSON.stringify({ ok: false, error: `Unknown function host.${name}` }),
      });
      run.lease.release();
      await executor.close?.();
    },
  );

  it.each([
    ["dispatches", 262_144, true],
    ["refuses", 262_145, false],
  ])("%s a host call of %i UTF-8 bytes written in fewer UTF-16 units", async (_label, bytes, dispatched) => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const echo = vi.fn(async (text: unknown) => String(text).length);
    const run = await hangingRun(executor, [{ name: "host", fns: { echo } }]);
    const room = bytes - hostCall("echo", [""]).length;
    const text = "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
    const payloadJson = hostCall("echo", [text]);
    expect(Buffer.byteLength(payloadJson)).toBe(bytes);
    expect(payloadJson.length).toBeLessThan(262_144);
    run.emit({ type: "host-call", callId: 1, payloadJson });
    await settle();
    expect(echo).toHaveBeenCalledTimes(dispatched ? 1 : 0);
    expect(run.child.sent.at(-1)).toEqual({
      type: "host-result",
      jobId: run.id,
      callId: 1,
      payloadJson: JSON.stringify(
        dispatched
          ? { ok: true, value: text.length }
          : { ok: false, error: "Host call arguments exceeded the IPC limit." },
      ),
    });
    run.lease.release();
    await executor.close?.();
  });

  it("settles a host call whose failure overflows the 1 MiB IPC envelope with a fixed refusal", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const fail = async () => {
      throw new InvocationFailure({ code: "invalid_args", message: "x".repeat(1_100_000), retryable: false });
    };
    const run = await hangingRun(executor, [{ name: "host", fns: { fail } }]);
    run.emit({ type: "host-call", callId: 7, payloadJson: hostCall("fail") });
    await settle();
    expect(run.child.sent.at(-1)).toEqual({
      type: "host-result",
      jobId: run.id,
      callId: 7,
      payloadJson: JSON.stringify({
        ok: false,
        error: "QuickJS host-result IPC envelope could not be serialized within the 1048576-byte IPC limit.",
      }),
    });
    expect(run.outcome()).toBeUndefined();
    expect(run.child.kills).toEqual([]);
    run.lease.release();
    await executor.close?.();
  });

  it("sends nothing for a host call that settles after its run ended, though the next run uses the same child", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    let answer!: (value: unknown) => void;
    const slow = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          answer = resolve;
        }),
    );
    const first = await hangingRun(executor, [{ name: "host", fns: { slow } }]);
    first.emit({ type: "host-call", callId: 1, payloadJson: hostCall("slow") });
    await settle();
    expect(slow).toHaveBeenCalledOnce();
    first.emit({ type: "result", payloadJson: JSON.stringify({ outcome: { result: "done" } }) });
    expect(await first.running).toEqual({ settled: "resolved", value: { result: "done" } });
    first.lease.release();
    const second = await hangingRun(executor, [{ name: "host", fns: { slow } }]);
    expect(second.child).toBe(first.child);
    const sent = second.child.sent.length;
    answer("late");
    await settle();
    expect(second.child.sent).toHaveLength(sent);
    second.lease.release();
    await executor.close?.();
  });

  it("stops a host call's work when its run ends, so a late value is never serialized", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    let answer!: (value: unknown) => void;
    const slow = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          answer = resolve;
        }),
    );
    const run = await hangingRun(executor, [{ name: "host", fns: { slow } }]);
    run.emit({ type: "host-call", callId: 1, payloadJson: hostCall("slow") });
    await settle();
    expect(slow).toHaveBeenCalledOnce();
    run.emit({ type: "result", payloadJson: JSON.stringify({ outcome: { result: "done" } }) });
    expect(await run.running).toEqual({ settled: "resolved", value: { result: "done" } });
    const toJSON = vi.fn(() => "late");
    answer({ toJSON });
    await settle();
    expect(toJSON).not.toHaveBeenCalled();
    run.lease.release();
    await executor.close?.();
  });

  it("sends nothing for a host call whose provider ends the run while its value is serialized", async () => {
    scriptChildren({ obeys: new Set(["SIGKILL"]) });
    behaviour = "hang";
    const executor = quickJsExecutor();
    let release!: () => void;
    const toJSON = vi.fn(() => {
      release();
      return "late";
    });
    const get = vi.fn(async () => ({ toJSON }));
    const run = await hangingRun(executor, [{ name: "host", fns: { get } }]);
    release = () => run.lease.release();
    run.emit({ type: "host-call", callId: 1, payloadJson: hostCall("get") });
    await settle();
    expect(toJSON).toHaveBeenCalledOnce();
    expect(run.outcome()).toMatchObject({ settled: "rejected" });
    expect(run.child.kills).toEqual([undefined]);
    expect(run.child.connected).toBe(true);
    expect(run.child.sent.filter((message) => (message as { type: string }).type === "host-result")).toEqual([]);
    const closing = executor.close?.();
    await vi.advanceTimersByTimeAsync(1_000);
    await closing;
  });

  it("takes nothing from a retired child, even messages naming the run that replaced it", async () => {
    scriptChildren({ obeys: new Set(["SIGKILL"]) });
    behaviour = "hang";
    const executor = quickJsExecutor();
    const get = vi.fn(async () => "host value");
    const first = await hangingRun(executor, [{ name: "host", fns: { get } }]);
    first.lease.release();
    await first.running;
    expect(first.child.kills).toEqual([undefined]);
    expect(first.child.connected).toBe(true);
    const second = await hangingRun(executor, [{ name: "host", fns: { get } }]);
    expect(second.child).not.toBe(first.child);
    const forged = (message: Record<string, unknown>) => first.child.emit("message", { jobId: second.id, ...message });
    forged({ type: "log", payloadJson: JSON.stringify("forged") });
    forged({ type: "host-call", callId: 1, payloadJson: hostCall("get") });
    forged({ type: "result", payloadJson: JSON.stringify({ outcome: { result: "forged" } }) });
    await settle();
    expect(get).not.toHaveBeenCalled();
    expect(second.outcome()).toBeUndefined();
    second.emit({ type: "result", payloadJson: JSON.stringify({ outcome: { result: "real" } }) });
    expect(await second.running).toEqual({ settled: "resolved", value: { result: "real" } });
    second.lease.release();
    const closing = executor.close?.();
    await vi.advanceTimersByTimeAsync(1_000);
    await closing;
  });

  it("drops a warm child's late messages that name its previous run", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const get = vi.fn(async () => "host value");
    const first = await hangingRun(executor, [{ name: "host", fns: { get } }]);
    first.emit({ type: "result", payloadJson: JSON.stringify({ outcome: { result: "first" } }) });
    await first.running;
    first.lease.release();
    const second = await hangingRun(executor, [{ name: "host", fns: { get } }]);
    expect(second.child).toBe(first.child);
    const stale = (message: Record<string, unknown>) => first.child.emit("message", { jobId: first.id, ...message });
    stale({ type: "log", payloadJson: JSON.stringify("stale") });
    stale({ type: "host-call", callId: 1, payloadJson: hostCall("get") });
    stale({ type: "result", payloadJson: JSON.stringify({ outcome: { result: "stale" } }) });
    await settle();
    expect(get).not.toHaveBeenCalled();
    expect(second.outcome()).toBeUndefined();
    second.emit({ type: "result", payloadJson: JSON.stringify({ outcome: { result: "second" } }) });
    expect(await second.running).toEqual({ settled: "resolved", value: { result: "second" } });
    second.lease.release();
    await executor.close?.();
  });

  it("keeps the child of a run whose result arrived just before its caller aborted", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const controller = new AbortController();
    const run = await hangingRun(executor, [], controller.signal);
    run.emit({ type: "result", payloadJson: JSON.stringify({ outcome: { result: "kept" } }) });
    controller.abort();
    expect(await run.running).toEqual({ settled: "resolved", value: { result: "kept" } });
    expect(run.child.kills).toEqual([]);
    run.lease.release();
    await executor.close?.();
  });

  it("ends a run its caller aborts and replaces its child", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const controller = new AbortController();
    const run = await hangingRun(executor, [], controller.signal);
    controller.abort();
    expect(run.child.kills).toEqual([undefined]);
    expect(await run.running).toMatchObject({
      settled: "rejected",
      error: { code: "executor_cancelled", message: "Execution was cancelled." },
    });
    run.lease.release();
    await executor.close?.();
  });

  it.each([
    ["the run's send reports a failure", "run-callback"],
    ["the run's send throws", "run-throw"],
    ["a host result's send reports a failure", "host-callback"],
  ] as const)("ends a run and replaces its child when %s", async (_label, failure) => {
    scriptChildren();
    const created = forkMock.getMockImplementation()!;
    forkMock.mockImplementation((...args: unknown[]) => {
      const child = created(...args) as ScriptedChild;
      const send = child.send.bind(child);
      child.send = (message: unknown, callback?: (error: Error | null) => void) => {
        const type = (message as { type: string }).type;
        if (failure === "run-throw" && type === "run") throw new Error("channel closed");
        if ((failure === "run-callback" && type === "run") || (failure === "host-callback" && type === "host-result")) {
          child.sent.push(message);
          queueMicrotask(() => callback?.(new Error("channel closed")));
          return false;
        }
        return send(message, callback);
      };
      return child;
    });
    behaviour = "hang";
    const executor = quickJsExecutor();
    const get = vi.fn(async () => 1);
    const lease = await executor.acquire();
    let outcome: unknown;
    void lease.execute("async () => 1", [{ name: "host", fns: { get } }]).then(
      (value) => (outcome = { value }),
      (error: Error) => (outcome = { error: error.message }),
    );
    await settle();
    const child = children[0]!;
    if (failure === "host-callback") {
      const run = child.sent.find((message) => (message as { type: string }).type === "run") as { payloadJson: string };
      const { id } = JSON.parse(run.payloadJson) as { id: number };
      child.emit("message", { type: "host-call", jobId: id, callId: 1, payloadJson: hostCall("get") });
      await settle();
    }
    expect(outcome).toEqual({ error: "channel closed" });
    expect(child.kills).toEqual([undefined]);
    lease.release();
    await executor.close?.();
  });

  it("lets a failed run send end only its own run", async () => {
    scriptChildren();
    const created = forkMock.getMockImplementation()!;
    const callbacks: Array<(error: Error | null) => void> = [];
    forkMock.mockImplementation((...args: unknown[]) => {
      const child = created(...args) as ScriptedChild;
      const send = child.send.bind(child);
      child.send = (message: unknown, callback?: (error: Error | null) => void) =>
        send(message, (error) => {
          if ((message as { type: string }).type === "run" && callback) callbacks.push(callback);
          else callback?.(error);
        });
      return child;
    });
    behaviour = "hang";
    const executor = quickJsExecutor();
    const first = await hangingRun(executor);
    first.emit({ type: "result", payloadJson: JSON.stringify({ outcome: { result: "first" } }) });
    await first.running;
    first.lease.release();
    const second = await hangingRun(executor);
    expect(second.child).toBe(first.child);
    expect(callbacks).toHaveLength(2);
    callbacks[0]!(new Error("channel closed"));
    await settle();
    expect(second.outcome()).toBeUndefined();
    expect(second.child.kills).toEqual([]);
    second.lease.release();
    await executor.close?.();
  });

  it("lets a failed host-result send end only the run it belonged to", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const get = vi.fn(async () => "host value");
    const first = await hangingRun(executor, [{ name: "host", fns: { get } }]);
    const callbacks: Array<(error: Error | null) => void> = [];
    const send = first.child.send.bind(first.child);
    first.child.send = (message: unknown, callback?: (error: Error | null) => void) => {
      if ((message as { type: string }).type !== "host-result") return send(message, callback);
      first.child.sent.push(message);
      if (callback) callbacks.push(callback);
      return true;
    };
    first.emit({ type: "host-call", callId: 1, payloadJson: hostCall("get") });
    await settle();
    expect(callbacks).toHaveLength(1);
    first.emit({ type: "result", payloadJson: JSON.stringify({ outcome: { result: "first" } }) });
    await first.running;
    first.lease.release();
    const second = await hangingRun(executor);
    expect(second.child).toBe(first.child);
    callbacks[0]!(new Error("channel closed"));
    await settle();
    expect(second.outcome()).toBeUndefined();
    expect(second.child.kills).toEqual([]);
    second.lease.release();
    await executor.close?.();
  });

  it("ends a run whose child reports an error after it became ready, and replaces the child", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const run = await hangingRun(executor);
    run.child.emit("error", new Error("ipc broke"));
    await settle();
    expect(run.outcome()).toMatchObject({ settled: "rejected", error: { message: "ipc broke" } });
    expect(run.child.kills).toEqual([undefined]);
    run.lease.release();
    await executor.close?.();
  });

  it("ends a run 250 ms past its deadline, not before, and replaces its child", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor({ timeoutMs: 1_000 });
    const run = await hangingRun(executor);
    await vi.advanceTimersByTimeAsync(1_249);
    expect(run.outcome()).toBeUndefined();
    expect(run.child.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.child.kills).toEqual([undefined]);
    expect(await run.running).toMatchObject({
      settled: "rejected",
      error: {
        code: "timeout",
        message:
          'Operation "execute_code" timed out during sandbox termination after 1250ms (effective deadline 1000ms).',
      },
    });
    run.lease.release();
    await executor.close?.();
  });

  it("reports stderr a crashed child flushed between its exit and its close", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    const run = await hangingRun(executor);
    const flushed = (text: string) =>
      new Promise<void>((resolve) => {
        run.child.stderr.once("data", () => resolve());
        run.child.stderr.write(text);
      });
    await flushed("before exit\n");
    run.child.connected = false;
    run.child.emit("exit", 1, null);
    await flushed("flushed at exit\n");
    run.child.stderr.end();
    run.child.emit("close", 1, null);
    await settle();
    expect(run.outcome()).toMatchObject({
      settled: "rejected",
      error: {
        message:
          "QuickJS child exited unexpectedly (code 1).\nRecent child stderr (last 28 bytes):\nbefore exit\nflushed at exit\n",
      },
    });
    run.lease.release();
    await executor.close?.();
  });
});

describe("QuickJS pool crash backoff", () => {
  it("INV-7: a lease released during backoff cannot dispatch its old run into the successor's slot", async () => {
    scriptChildren();
    const executor = quickJsExecutor();
    behaviour = "crash";
    await expect(executor.execute("async () => 1", [])).rejects.toThrow("exited unexpectedly");
    behaviour = "succeed";
    const lease = await executor.acquire();
    const old = lease.execute("async () => 'old'", []).then(
      (value) => ({ settled: "resolved", value }),
      (error: Error) => ({ settled: "rejected", message: error.message }),
    );
    await settle();
    expect(children).toHaveLength(1);
    lease.release();
    const next = executor.execute("async () => 'new'", []);
    await settle();
    await vi.advanceTimersByTimeAsync(100);
    await expect(next).resolves.toMatchObject({ result: expect.any(Number) });
    expect(await old).toMatchObject({ settled: "rejected", message: "Executor lease was released during execution." });
    expect(children.map((child) => child.runs)).toEqual([1, 1]);
    await executor.close?.();
  });

  it("INV-7: an abandoned run released during backoff never spawns a replacement on its own", async () => {
    scriptChildren();
    const executor = quickJsExecutor();
    behaviour = "crash";
    await expect(executor.execute("async () => 1", [])).rejects.toThrow("exited unexpectedly");
    behaviour = "succeed";
    const lease = await executor.acquire();
    const old = lease.execute("async () => 'old'", []).catch((error: Error) => error);
    await settle();
    lease.release();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await old).toMatchObject({ message: "Executor lease was released during execution." });
    expect(children.map((child) => child.runs)).toEqual([1]);
    await executor.close?.();
  });

  it("INV-7: cancels a caller waiting out the backoff without spawning", async () => {
    scriptChildren();
    const executor = quickJsExecutor();
    behaviour = "crash";
    await expect(executor.execute("async () => 1", [])).rejects.toThrow("exited unexpectedly");

    const controller = new AbortController();
    const lease = await executor.acquire({ signal: controller.signal });
    const pending = lease.execute("async () => 1", []);
    await settle();
    await vi.advanceTimersByTimeAsync(50);
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: "executor_cancelled",
      message: "Execution was cancelled while the sandbox was restarting.",
    });
    lease.release();
    expect(children).toHaveLength(1);

    behaviour = "succeed";
    const next = executor.execute("async () => 1", []);
    await settle();
    await vi.advanceTimersByTimeAsync(49);
    expect(children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toMatchObject({ result: expect.any(Number) });
    expect(children).toHaveLength(2);
    await executor.close?.();
  });

  it("waits 100 ms after the first crash, doubling after each further crash up to 5 s", async () => {
    scriptChildren();
    const executor = quickJsExecutor();
    behaviour = "crash";
    await expect(executor.execute("async () => 1", [])).rejects.toThrow("exited unexpectedly");
    for (const delay of [100, 200, 400, 800, 1_600, 3_200, 5_000, 5_000]) {
      const spawned = children.length;
      const next = executor.execute("async () => 1", []).catch((error: Error) => error);
      await settle();
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(children, `${delay} ms`).toHaveLength(spawned);
      await vi.advanceTimersByTimeAsync(1);
      expect(children, `${delay} ms`).toHaveLength(spawned + 1);
      expect(await next).toMatchObject({ message: expect.stringContaining("exited unexpectedly") });
    }
    await executor.close?.();
  });

  it("starts the backoff over at 100 ms once a child returns a result", async () => {
    scriptChildren();
    const executor = quickJsExecutor();
    behaviour = "crash";
    await expect(executor.execute("async () => 1", [])).rejects.toThrow("exited unexpectedly");
    const second = executor.execute("async () => 1", []).catch((error: Error) => error);
    await settle();
    await vi.advanceTimersByTimeAsync(100);
    expect(await second).toMatchObject({ message: expect.stringContaining("exited unexpectedly") });
    behaviour = "succeed";
    const recovered = executor.execute("async () => 1", []);
    await settle();
    await vi.advanceTimersByTimeAsync(200);
    await expect(recovered).resolves.toMatchObject({ result: expect.any(Number) });
    behaviour = "crash";
    await expect(executor.execute("async () => 1", [])).rejects.toThrow("exited unexpectedly");
    expect(children).toHaveLength(3);
    const next = executor.execute("async () => 1", []).catch((error: Error) => error);
    await settle();
    await vi.advanceTimersByTimeAsync(99);
    expect(children).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(4);
    await next;
    await executor.close?.();
  });

  it("charges a crash before failing readiness, so the caller queued behind it still backs off", async () => {
    scriptChildren({ ready: false });
    const executor = quickJsExecutor();
    const first = executor.execute("async () => 1", []).catch((error: Error) => error);
    await settle();
    const second = executor.execute("async () => 2", []);
    await settle();
    expect(children).toHaveLength(1);
    const crashed = children[0]!;
    crashed.connected = false;
    crashed.emit("exit", 1, null);
    crashed.emit("close", 1, null);
    expect(children).toHaveLength(1);
    expect(await first).toMatchObject({ message: "QuickJS child exited before becoming ready (code 1)." });
    await settle();
    expect(children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(2);
    children[1]!.emit("message", { type: "ready" });
    await expect(second).resolves.toMatchObject({ result: expect.any(Number) });
    await executor.close?.();
  });
  it("measures the crash backoff from the crash, not from the next request", async () => {
    scriptChildren();
    const executor = quickJsExecutor();
    behaviour = "crash";
    await expect(executor.execute("async () => 1", [])).rejects.toThrow("exited unexpectedly");
    await vi.advanceTimersByTimeAsync(60);
    behaviour = "succeed";
    const next = executor.execute("async () => 1", []);
    await settle();
    await vi.advanceTimersByTimeAsync(39);
    expect(children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(2);
    await expect(next).resolves.toMatchObject({ result: expect.any(Number) });
    await executor.close?.();
  });

  it("backs off after a child that never reported ready", async () => {
    scriptChildren({ ready: false });
    const executor = quickJsExecutor();
    const first = executor.execute("async () => 1", []).catch((error: Error) => error);
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await first).toMatchObject({ message: "QuickJS child did not become ready within 10000ms." });
    const next = executor.execute("async () => 2", []).catch((error: Error) => error);
    await settle();
    await vi.advanceTimersByTimeAsync(99);
    expect(children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(2);
    children[1]!.emit("message", { type: "ready" });
    await expect(next).resolves.toMatchObject({ result: expect.any(Number) });
    await executor.close?.();
  });
});

describe("QuickJS pool startup watchdog", () => {
  it("outlives a cancelled readiness wait and still retires a silent child", async () => {
    scriptChildren({ ready: false });
    const executor = quickJsExecutor();
    const controller = new AbortController();
    const lease = await executor.acquire({ signal: controller.signal });
    const pending = lease.execute("async () => 1", []);
    await settle();
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: "executor_cancelled",
      message: "Execution was cancelled while the sandbox was starting.",
    });
    lease.release();
    expect(children[0]!.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(children[0]!.kills).toEqual([undefined]);
    await executor.close?.();
  });

  it("fails a child still silent at 10,000 ms, and not at 9,999 ms", async () => {
    scriptChildren({ ready: false });
    const executor = quickJsExecutor();
    let outcome: unknown;
    void executor.execute("async () => 1", []).catch((error: unknown) => {
      outcome = error;
    });
    await settle();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(children[0]!.kills).toEqual([]);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(children[0]!.kills).toEqual([undefined]);
    await settle();
    expect(outcome).toMatchObject({ message: "QuickJS child did not become ready within 10000ms." });
    await executor.close?.();
  });

  it("leaves no timer behind once its child reports ready and its run ends", async () => {
    scriptChildren();
    const executor = quickJsExecutor();
    await expect(executor.execute("async () => 1", [])).resolves.toMatchObject({ result: expect.any(Number) });
    expect(vi.getTimerCount()).toBe(0);
    await executor.close?.();
  });

  it("stops with a child retired before it reported ready", async () => {
    scriptChildren({ ready: false });
    const executor = quickJsExecutor();
    const running = executor.execute("async () => 1", []).catch((error: unknown) => error);
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    await executor.close?.();
    expect(await running).toMatchObject({ message: "Executor is shutting down." });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops with a starting child retired because it disconnected, though its readiness never settles", async () => {
    scriptChildren({ ready: false, obeys: new Set() });
    const executor = quickJsExecutor();
    const controller = new AbortController();
    const lease = await executor.acquire({ signal: controller.signal });
    const cancelled = lease.execute("async () => 1", []).catch((error: unknown) => error);
    await settle();
    controller.abort();
    expect(await cancelled).toMatchObject({ code: "executor_cancelled" });
    lease.release();
    const silent = internals(executor).slots[0]!.child!;
    silent.process.connected = false;
    const next = executor.execute("async () => 2", []);
    await settle();
    expect(children).toHaveLength(2);
    expect(silent.process.kills).toEqual([undefined]);
    children[1]!.emit("message", { type: "ready" });
    await expect(next).resolves.toMatchObject({ result: expect.any(Number) });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(silent.process.kills).toEqual([undefined, "SIGKILL"]);
    expect(Deferred.isDoneUnsafe(silent.ready)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    const closing = executor.close?.();
    await vi.advanceTimersByTimeAsync(1_000);
    await closing;
  });
});

describe("QuickJS pool child retirement", () => {
  it("INV-7: release during readiness cannot dispatch the old run into a successor's slot", async () => {
    scriptChildren({ ready: false });
    const executor = quickJsExecutor();
    const lease = await executor.acquire();
    const running = lease.execute("async () => 1", []).catch((error: unknown) => error);
    await settle();
    lease.release();
    expect(await running).toMatchObject({ message: "Executor lease was released during execution." });
    const next = executor.execute("async () => 2", []);
    await settle();
    expect(children).toHaveLength(1);
    children[0]!.emit("message", { type: "ready" });
    await expect(next).resolves.toMatchObject({ result: expect.any(Number) });
    expect(children[0]!.runs).toBe(1);
    await executor.close?.();
  });

  it("INV-7: malformed IPC and late host failures cannot send into a successor run", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor();
    let reject!: (reason: unknown) => void;
    const host = vi.fn(
      () =>
        new Promise<never>((_resolve, fail) => {
          reject = fail;
        }),
    );
    const lease = await executor.acquire();
    const running = lease.execute("async () => 1", [{ name: "host", fns: { wait: host } }]).catch(() => {});
    await settle();
    const child = children[0]!;
    const run = child.sent[0] as { payloadJson: string };
    const { id } = JSON.parse(run.payloadJson);
    for (const message of [null, 42, "invalid", {}, { type: "host-call", jobId: id, payloadJson: null }]) {
      child.emit("message", message);
    }
    child.emit("message", {
      type: "host-call",
      jobId: id,
      callId: 1,
      payloadJson: JSON.stringify({ namespace: "host", functionName: "wait", args: [] }),
    });
    await settle();
    expect(host).toHaveBeenCalledOnce();
    lease.release();
    await running;
    behaviour = "succeed";
    await expect(executor.execute("async () => 2", [])).resolves.toMatchObject({ result: expect.any(Number) });
    reject(new Error("late host failure"));
    await settle();
    expect(child.sent).toHaveLength(1);
    expect(children[1]!.sent).toHaveLength(1);
    await executor.close?.();
  });

  it("recycles a running child when its lease is released, without backoff", async () => {
    scriptChildren();
    const executor = quickJsExecutor();
    behaviour = "hang";
    const lease = await executor.acquire();
    const running = lease.execute("async () => 1", []).catch((error: unknown) => error);
    await settle();
    expect(children[0]!.runs).toBe(1);

    lease.release();
    expect(children[0]!.kills).toEqual([undefined]);
    expect(await running).toMatchObject({
      message: "Executor lease was released during execution.",
    });

    behaviour = "succeed";
    const next = executor.execute("async () => 1", []);
    await settle();
    await expect(next).resolves.toMatchObject({ result: expect.any(Number) });
    expect(children).toHaveLength(2);
    expect(forkedAt[1]).toBe(forkedAt[0]);
    await executor.close?.();
  });

  it("escalates to SIGKILL and stops waiting when a child ignores SIGTERM", async () => {
    scriptChildren({ obeys: new Set() });
    const executor = quickJsExecutor();
    await expect(executor.execute("async () => 1", [])).resolves.toMatchObject({
      result: expect.any(Number),
    });
    let closed = false;
    const closing = Promise.resolve(executor.close?.()).then(() => {
      closed = true;
    });
    await settle();
    expect(children[0]!.kills).toEqual([undefined]);
    await vi.advanceTimersByTimeAsync(999);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(children[0]!.kills).toEqual([undefined, "SIGKILL"]);
  });

  it("makes close wait for children recycled before it", async () => {
    scriptChildren({ obeys: new Set(["SIGKILL"]) });
    const executor = quickJsExecutor();
    behaviour = "hang";
    const lease = await executor.acquire();
    const running = lease.execute("async () => 1", []).catch((error: unknown) => error);
    await settle();
    lease.release();
    await running;
    let closed = false;
    const closing = Promise.resolve(executor.close?.()).then(() => {
      closed = true;
    });
    await settle();
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await closing;
    expect(children[0]!.kills).toEqual([undefined, "SIGKILL"]);
  });

  it("stops waiting for a child that ignores SIGKILL too once the 1,000 ms grace ends", async () => {
    scriptChildren({ obeys: new Set() });
    const executor = quickJsExecutor();
    await expect(executor.execute("async () => 1", [])).resolves.toMatchObject({ result: expect.any(Number) });
    let closed = false;
    void Promise.resolve(executor.close?.()).then(() => {
      closed = true;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(children[0]!.kills).toEqual([undefined, "SIGKILL"]);
    expect(closed).toBe(true);
  });

  it.each([["exit"], ["close"]] as const)(
    "stops waiting, without SIGKILL, for a child that reports only %s after SIGTERM",
    async (event) => {
      scriptChildren({ exitEvents: new Set([event]) });
      const executor = quickJsExecutor();
      await expect(executor.execute("async () => 1", [])).resolves.toMatchObject({ result: expect.any(Number) });
      let closed = false;
      void Promise.resolve(executor.close?.()).then(() => {
        closed = true;
      });
      await settle();
      expect(closed).toBe(true);
      expect(children[0]!.kills).toEqual([undefined]);
    },
  );

  it("signals no child that has already exited", async () => {
    scriptChildren();
    const executor = quickJsExecutor();
    behaviour = "crash";
    await expect(executor.execute("async () => 1", [])).rejects.toThrow("exited unexpectedly");
    await executor.close?.();
    expect(children[0]!.kills).toEqual([]);
  });

  it("spawns a released run's replacement child at once, since a retired child's exit is no crash", async () => {
    scriptChildren();
    const executor = quickJsExecutor();
    behaviour = "hang";
    const run = await hangingRun(executor);
    run.lease.release();
    await run.running;
    behaviour = "succeed";
    const next = executor.execute("async () => 1", []);
    await settle();
    expect(children).toHaveLength(2);
    await expect(next).resolves.toMatchObject({ result: expect.any(Number) });
    await executor.close?.();
  });

  it("retires a disconnected child that has not closed before it spawns the next", async () => {
    scriptChildren();
    const executor = quickJsExecutor();
    await expect(executor.execute("async () => 1", [])).resolves.toMatchObject({ result: expect.any(Number) });
    children[0]!.connected = false;
    await expect(executor.execute("async () => 2", [])).resolves.toMatchObject({ result: expect.any(Number) });
    expect(children).toHaveLength(2);
    expect(children[0]!.kills).toEqual([undefined]);
    await executor.close?.();
  });

  it("retires a child that fails to start off its slot first, SIGTERMs it before returning, and fails its readiness last", async () => {
    const seen: Array<{ onSlot: boolean; readyFailed: boolean; timers: number }> = [];
    let record: ChildRecord | undefined;
    let pool: PoolInternals | undefined;
    scriptChildren({
      ready: false,
      onKill: () => {
        seen.push({
          onSlot: pool!.slots[0]!.child === record,
          readyFailed: Deferred.isDoneUnsafe(record!.ready),
          timers: vi.getTimerCount(),
        });
      },
    });
    const executor = quickJsExecutor();
    pool = internals(executor);
    const running = executor.execute("async () => 1", []).catch((error: unknown) => error);
    await settle();
    record = pool.slots[0]!.child;
    expect(record?.process).toBe(children[0]);
    expect(vi.getTimerCount()).toBe(1);
    children[0]!.emit("error", new Error("spawn failed"));
    expect(seen).toEqual([{ onSlot: false, readyFailed: false, timers: 1 }]);
    expect(Deferred.isDoneUnsafe(record!.ready)).toBe(true);
    expect(await running).toMatchObject({ message: "spawn failed" });
    expect(vi.getTimerCount()).toBe(0);
    await executor.close?.();
  });

  it("refuses a run whose caller aborted before it started, without spawning a child", async () => {
    scriptChildren();
    const executor = quickJsExecutor();
    const controller = new AbortController();
    const lease = await executor.acquire({ signal: controller.signal });
    controller.abort();
    await expect(lease.execute("async () => 1", [])).rejects.toMatchObject({
      code: "executor_cancelled",
      message: "Execution was cancelled before it started.",
    });
    expect(children).toHaveLength(0);
    lease.release();
    await executor.close?.();
  });

  it("refuses a run whose caller aborted before it started, without sending it to the warm child", async () => {
    scriptChildren();
    const executor = quickJsExecutor();
    await expect(executor.execute("async () => 1", [])).resolves.toMatchObject({ result: expect.any(Number) });
    const controller = new AbortController();
    const lease = await executor.acquire({ signal: controller.signal });
    controller.abort();
    await expect(lease.execute("async () => 2", [])).rejects.toMatchObject({
      code: "executor_cancelled",
      message: "Execution was cancelled before it started.",
    });
    expect(children).toHaveLength(1);
    expect(children[0]!.runs).toBe(1);
    expect(children[0]!.kills).toEqual([]);
    lease.release();
    await executor.close?.();
  });

  it("keeps the child of a settled run when its deadline passes and its caller aborts afterwards", async () => {
    scriptChildren();
    behaviour = "hang";
    const executor = quickJsExecutor({ timeoutMs: 1_000 });
    const controller = new AbortController();
    const run = await hangingRun(executor, [], controller.signal);
    run.emit({ type: "result", payloadJson: JSON.stringify({ outcome: { result: "kept" } }) });
    expect(await run.running).toEqual({ settled: "resolved", value: { result: "kept" } });
    await vi.advanceTimersByTimeAsync(1_250);
    controller.abort();
    await settle();
    expect(run.child.kills).toEqual([]);
    run.lease.release();
    const next = await hangingRun(executor);
    expect(next.child).toBe(run.child);
    next.lease.release();
    await executor.close?.();
  });
});
