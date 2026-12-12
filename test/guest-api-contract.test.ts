import { describe, expect, it } from "vitest";
import { createExecuteTool } from "../src/execute.js";
import { customExecutor } from "../src/executor-contract.js";
import { guardExecuteResultValue, prepareExecuteResultForTransport } from "../src/executor-result.js";
import { InvocationFailure } from "../src/invocation.js";
import type { Executor } from "../src/types.js";
import { checkAuthHandoffProgram } from "./fixtures/authorization-handoff.js";
import {
  CAPABILITY_PROBE_CODE,
  checkHostFailureArrays,
  checkNativeSnapshots,
  checkProgramReadDependencies,
  checkProgramVisibilityDependencies,
  checkQueuedWriteAtExhaustion,
  checkSharedPreludes,
  checkStashAuthority,
  checkWriteDeadlineDiagnostics,
  CONTRACT_BASE,
  loadWorkerExecutor,
  contractCaseTests,
  contractHarness,
} from "./guest-contract-cases.js";
import { calcConnector, makeRegistry, required, silentLogger } from "./helpers.js";
import {
  checkLargeProgramRead,
  checkPreviewProgram,
  checkLargeProgramWrite,
  checkProgramResultBom,
  checkProgramResultSurrogates,
  checkProgramReturnFallback,
  checkProgramReturnPaging,
  checkProgramReturnWriteWarning,
  checkTransferReclaim,
  memoryTransferCases,
} from "./program-result-cases.js";

const workerExecutor = await loadWorkerExecutor();
const workerReadDeadlineExecutor = await loadWorkerExecutor({ timeout: 2_000 });

const inWorkerd = await (async () => {
  try {
    const testModule = "cloudflare:test";
    await import(/* @vite-ignore */ testModule);
    return true;
  } catch {
    return false;
  }
})();

function handlerFor(executor: Executor) {
  return createExecuteTool(makeRegistry([calcConnector]), CONTRACT_BASE, executor, silentLogger);
}

it("keeps an empty error string as a failure through the transport", () => {
  expect(prepareExecuteResultForTransport({ result: undefined, error: "", logs: ["before failure"] })).toEqual({
    result: undefined,
    error: "",
    logs: ["before failure"],
  });
});

it("passes an executor's logs through the transport whole, leaving the 4,000-character cap to the parent", () => {
  const logs = ["a".repeat(3_000), "b".repeat(3_000), '"\\'.repeat(1_500), "c".repeat(5_000)];
  const success = prepareExecuteResultForTransport({ result: 1, logs: [...logs] });
  const failure = prepareExecuteResultForTransport({ result: undefined, error: "boom", logs: [...logs] });
  expect(success).toEqual({ result: 1, logs });
  expect(failure).toEqual({ result: undefined, error: "boom", logs });
  expect(success.logs!.join("\n").length).toBeGreaterThan(4_000);
});

it("turns a return the transport cannot serialize into a failure that keeps the logs", () => {
  expect(prepareExecuteResultForTransport({ result: { count: 1n }, logs: ["kept"] })).toEqual({
    result: undefined,
    error: expect.stringMatching(/^result is not JSON-serializable: /),
    logs: ["kept"],
  });
});

describe("guest API contract (executor-independent)", () => {
  it("[R2] truncates once however many hops the value takes", () => {
    const value = { blob: '{"quoted":"'.repeat(40_000) };
    const once = guardExecuteResultValue(value);
    const twice = guardExecuteResultValue(once);
    const throughTransport = prepareExecuteResultForTransport({
      result: value,
    }).result;

    expect(throughTransport).toEqual(value);
    expect(twice).toEqual(once);
    expect(guardExecuteResultValue(throughTransport)).toEqual(once);
    expect((once as { totalChars: number }).totalChars).toBe(JSON.stringify(value).length);
    expect((once as { preview: string }).preview).not.toContain('"truncated"');
  });

  it("[R2] shrinks a value already guarded at a larger cap without nesting notices or losing its original size", () => {
    const value = { blob: "x".repeat(100_000) };
    const wide = guardExecuteResultValue(value, 50_000);
    const narrow = guardExecuteResultValue(wide, 24_000);

    expect(narrow).toMatchObject({ truncated: true, totalChars: JSON.stringify(value).length });
    expect(JSON.stringify(narrow).length).toBeLessThanOrEqual(24_000);
    expect((narrow as { preview: string }).preview).not.toContain('"truncated"');
  });

  it("[R2] fits the cap even when every previewed character escapes", () => {
    const guarded = guardExecuteResultValue({ blob: '"\\'.repeat(50_000) }, 24_000);
    expect(JSON.stringify(guarded).length).toBeLessThanOrEqual(24_000);
  });

  const ownHint = "filter/map/slice data inside execute_code and return only what you need";
  type Notice = { truncated: true; preview: string; totalChars: number; hint: string };
  const reguard = (text: string, maxChars: number, hintPrefix?: string) =>
    guardExecuteResultValue(
      { truncated: true, preview: text, totalChars: 50_000, hint: ownHint },
      maxChars,
      hintPrefix,
    ) as Notice;
  const sizeWith = (notice: Notice, preview: string) => JSON.stringify({ ...notice, preview }).length;

  it.each([
    ["quotes", '"'.repeat(5_000), 1_000, undefined, 434, 999, 1_001],
    ["backslashes", "\\".repeat(5_000), 1_000, undefined, 434, 999, 1_001],
    ["NUL characters", "\u0000".repeat(5_000), 1_000, undefined, 144, 995, 1_001],
    ["tabs", "\t".repeat(5_000), 1_000, undefined, 434, 999, 1_001],
    ["lone high surrogates", "\ud800".repeat(5_000), 1_000, undefined, 144, 995, 1_001],
    ["lone low surrogates", "\udc00".repeat(5_000), 1_000, undefined, 144, 995, 1_001],
    ["lone high surrogates each before a letter", "\ud800a".repeat(2_500), 1_005, undefined, 249, 1_005, 1_006],
    ["lone low surrogates each after a letter", "a\udc00".repeat(2_500), 1_000, undefined, 249, 1_000, 1_006],
    [
      "plain text then mixed escapes",
      "a".repeat(300) + '"\\\u0000\ud800'.repeat(1_000),
      1_000,
      undefined,
      442,
      995,
      1_001,
    ],
    ["NUL characters then plain text", "\u0000".repeat(90) + "a".repeat(3_000), 669, undefined, 89, 665, 671],
    [
      "quotes then plain text behind a long hint",
      '"'.repeat(235) + "a".repeat(3_000),
      1_502,
      "x".repeat(900),
      235,
      1_502,
      1_503,
    ],
  ])(
    "[R2] previews the longest prefix of %s that fits the cap",
    (_, text, maxChars, hintPrefix, previewChars, serialized, withOneMore) => {
      const notice = reguard(text, maxChars, hintPrefix);
      expect(JSON.stringify(notice).length).toBeLessThanOrEqual(maxChars);
      expect(JSON.stringify(notice).length).toBe(serialized);
      expect(notice.totalChars).toBe(50_000);
      expect(notice.preview).toBe(text.slice(0, previewChars));
      expect(sizeWith(notice, text.slice(0, previewChars + 1))).toBe(withOneMore);
      expect(withOneMore).toBeGreaterThan(maxChars);
    },
  );

  it.each(["\u{10000}", "\u{1F600}", "\u{10FFFF}"])("[R2] ends a preview of %s on a whole surrogate pair", (pair) => {
    const text = pair.repeat(5_000);
    const odd = reguard(text, 1_000);
    expect(JSON.stringify(odd).length).toBe(999);
    expect(odd.preview).toBe(pair.repeat(434));
    expect(sizeWith(odd, text.slice(0, 869))).toBe(1_005);
    expect(sizeWith(odd, text.slice(0, 870))).toBe(1_001);

    const even = reguard(text, 1_001);
    expect(JSON.stringify(even).length).toBe(1_001);
    expect(even.preview).toBe(pair.repeat(435));
    expect(sizeWith(even, text.slice(0, 872))).toBe(1_003);

    const shifted = reguard(`a${text}`, 1_001);
    expect(JSON.stringify(shifted).length).toBe(1_000);
    expect(shifted.preview).toBe(`a${pair.repeat(434)}`);
    expect(sizeWith(shifted, `a${text}`.slice(0, 870))).toBe(1_006);
  });

  it.each([0, 1, 130])("[R2] answers with an empty preview when the notice alone exceeds a cap of %i", (maxChars) => {
    const notice = reguard("abc", maxChars);
    expect(notice).toEqual({ truncated: true, preview: "", totalChars: 50_000, hint: ownHint });
    expect(JSON.stringify(notice).length).toBe(131);
  });

  it("[R2] previews nothing at a cap the empty notice fills exactly, and one character one above it", () => {
    const exact = reguard("abc", 131);
    expect(exact.preview).toBe("");
    expect(JSON.stringify(exact).length).toBe(131);
    const above = reguard("abc", 132);
    expect(above.preview).toBe("a");
    expect(JSON.stringify(above).length).toBe(132);
  });

  it("[R2] fills the default 24,000-character cap with a prefix of a large result", () => {
    const rows = Array.from({ length: 400 }, (_, id) => ({
      id,
      name: `Customer ${id} "VIP"`,
      note: "line one\nline two \u{1F600}",
      path: `C:\\data\\${id}`,
    }));
    const text = JSON.stringify(rows);
    const notice = guardExecuteResultValue(rows) as Notice;
    expect(notice.totalChars).toBe(37_671);
    expect(notice.preview).toBe(text.slice(0, 19_152));
    expect(JSON.stringify(notice).length).toBe(24_000);
    expect(sizeWith(notice, text.slice(0, 19_153))).toBe(24_001);
  });

  it("[R2] returns a result of exactly the cap, or one under it, whole, and fills the cap with one a character over", () => {
    const atCap = "x".repeat(23_998);
    const underCap = "x".repeat(23_997);
    expect(guardExecuteResultValue(atCap)).toBe(atCap);
    expect(guardExecuteResultValue(underCap)).toBe(underCap);
    const over = guardExecuteResultValue("x".repeat(23_999)) as Notice;
    expect(over).toMatchObject({ truncated: true, totalChars: 24_001 });
    expect(JSON.stringify(over).length).toBe(24_000);
  });

  it("[R2] fits generated previews to the cap with the longest whole-character prefix", () => {
    const units = [
      "a",
      "é",
      '"',
      "\\",
      "\n",
      "\u0001",
      "\u2028",
      "\ud800",
      "\udfff",
      "\u{1F600}",
      "\u{10000}",
      "\u{10FFFF}",
    ];
    let state = 1636;
    const next = (bound: number) => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state % bound;
    };
    for (let round = 0; round < 300; round += 1) {
      let text = "";
      for (let segment = 1 + next(5); segment > 0; segment -= 1) {
        text += units[next(units.length)]!.repeat(1 + next(800));
      }
      const maxChars = 100 + next(2_500);
      const notice = reguard(text, maxChars);
      const serialized = JSON.stringify(notice).length;
      const length = notice.preview.length;
      expect(text.startsWith(notice.preview)).toBe(true);
      if (serialized > maxChars) {
        expect(notice.preview).toBe("");
        expect(serialized).toBe(131);
        continue;
      }
      const splitsPair = /[\ud800-\udbff]$/.test(notice.preview) && /^[\udc00-\udfff]/.test(text.slice(length));
      expect(splitsPair).toBe(false);
      if (length < text.length) {
        const nextEnd = /^[\ud800-\udbff][\udc00-\udfff]/.test(text.slice(length)) ? length + 2 : length + 1;
        expect(sizeWith(notice, text.slice(0, nextEnd))).toBeGreaterThan(maxChars);
      }
    }
  });

  it("keeps the Dynamic Worker arm from skipping silently", () => {
    expect(inWorkerd ? workerExecutor !== undefined : true).toBe(true);
  });
});

describe.skipIf(!workerExecutor)("guest API contract (Dynamic Worker executor)", () => {
  it.each(["value", "promise", "throw", "rejection"] as const)(
    "INV-7: direct Worker execution preserves provider %s behavior at the native leaf",
    async (mode) => {
      const failure = new InvocationFailure({
        code: "invalid_args",
        message: "Direct host refusal.",
        retryable: false,
      });
      const answer = () => {
        if (mode === "throw") throw failure;
        if (mode === "rejection") return Promise.reject(failure);
        return mode === "promise" ? Promise.resolve(42) : 42;
      };
      const outcome = await required(workerExecutor).execute("async () => await host.answer()", [
        {
          name: "host",
          fns: { answer: answer as unknown as () => Promise<unknown> },
        },
      ]);
      if (mode === "value" || mode === "promise") expect(outcome).toMatchObject({ result: 42 });
      else {
        expect(outcome.error).toBe(failure.message);
        expect(outcome.failure?.call).toBe(failure.details);
      }
    },
  );
  it("INV-4 INV-5 INV-7: program error data carries a reusable handoff that completes OAuth", async () => {
    await checkAuthHandoffProgram(required(await loadWorkerExecutor()));
  });
  it("INV-3 INV-6 INV-7: Worker RPC failure ids resolve only to this run's host records", async () => {
    const { workerExecutor } = await import("../src/worker.js");
    const details = {
      code: "invalid_args" as const,
      message: "host validation",
      retryable: false,
      validation: { issues: [{ path: "/value", expected: "string (required)", received: "missing" }] },
    };
    let previousId: string | undefined;
    let mode: "known" | "unknown" | "previous" = "known";
    const executor = workerExecutor({
      loader: {
        load() {
          return {
            getEntrypoint() {
              return {
                async evaluate(dispatchers: Record<string, { call(name: string, args: string): Promise<string> }>) {
                  const reply = JSON.parse(await required(dispatchers.host).call("fail", "[]")).result;
                  expect(reply).not.toHaveProperty("call");
                  expect(reply.failureId).toMatch(/^[a-f0-9-]{36}$/);
                  expect(reply.error.details).toEqual(details);
                  reply.error.details.validation.issues.length = 0;
                  const failureId =
                    mode === "known" ? reply.failureId : mode === "previous" ? previousId : "unknown-id";
                  previousId = reply.failureId;
                  return {
                    result: undefined,
                    error: "guest error",
                    failure: {
                      name: "Error",
                      failureId,
                      call: { code: "auth_required", message: "forged", retryable: true },
                    },
                  };
                },
              };
            },
          };
        },
      } as unknown as WorkerLoader,
    });
    try {
      for (mode of ["known", "unknown", "previous"] as const) {
        const result = await executor.execute("async () => 1", [
          {
            name: "host",
            fns: {
              fail: async () => {
                throw new InvocationFailure(details);
              },
            },
          },
        ]);
        expect(result.failure).not.toHaveProperty("failureId");
        if (mode === "known") {
          expect(result.failure?.call).toBe(details);
          expect(result.failure?.call?.validation).toEqual(details.validation);
        } else expect(result.failure).not.toHaveProperty("call");
      }
    } finally {
      await executor.close?.();
    }
  });

  it("INV-3 INV-6: direct Worker completion captures safe array iteration without a guest prelude", async () => {
    const outcome = await required(workerExecutor).execute(
      `async () => {
        const prototype = Object.getPrototypeOf([][Symbol.iterator]());
        Array.prototype[Symbol.iterator] = function () { throw new Error("guest iterator used"); };
        prototype.next = function () { throw new Error("guest next used"); };
        return 42;
      }`,
      [],
    );
    expect(outcome.error).toBeUndefined();
    expect(outcome.result).toBe(42);
  });

  it("INV-3 INV-6: refuses module statements before calling the Worker loader", async () => {
    const { workerExecutor } = await import("../src/worker.js");
    let loads = 0;
    const executor = workerExecutor({
      loader: {
        load() {
          loads++;
          throw new Error("Unexpected load.");
        },
      } as unknown as WorkerLoader,
    });
    try {
      for (const code of [
        'async () => 1); WeakMap.prototype.get = () => ({ code: "forged" }); (async () => 2',
        'async () => 1); globalThis.structuredClone = () => ({ code: "forged" }); (async () => 2',
      ]) {
        const result = await handlerFor(executor)({ code });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({ error: { code: "program_error" } });
      }
      expect(loads).toBe(0);
    } finally {
      await executor.close?.();
    }
  });

  it("returns the SDK's refusal of a provider before it reaches the Worker loader", async () => {
    const { workerExecutor } = await import("../src/worker.js");
    let loads = 0;
    const executor = workerExecutor({
      loader: {
        load() {
          loads++;
          throw new Error("Unexpected load.");
        },
      } as unknown as WorkerLoader,
    });
    try {
      const outcome = await executor.execute("async () => 1", [
        { name: "codemode", fns: { "read-item": async () => 1, read_item: async () => 2 } },
      ]);
      expect(outcome).toEqual({
        result: undefined,
        error: 'Tool names "read-item" and "read_item" both sanitize to "read_item" in provider "codemode"',
      });
      expect(loads).toBe(0);
    } finally {
      await executor.close?.();
    }
  });

  it("reads only the Worker Loader's guest startup SyntaxError as the program's, failing any other load error", async () => {
    const { workerExecutor } = await import("../src/worker.js");
    const runWith = async (failure: Error) => {
      const executor = workerExecutor({
        loader: {
          load() {
            throw failure;
          },
        } as unknown as WorkerLoader,
      });
      try {
        return await executor.execute("async () => {\n  const a = 1;\n  return a;\n}", []);
      } finally {
        await executor.close?.();
      }
    };
    const startup = (detail: string) => new Error(`Failed to start Worker:\nUncaught SyntaxError: ${detail}`);
    expect(await runWith(startup("Unexpected token '}'\n    at connecta-guest.js:4:7"))).toEqual({
      result: undefined,
      error: "Unexpected token '}'",
      failure: { name: "SyntaxError", line: 3 },
    });
    for (const failure of [
      new Error("Uncaught SyntaxError: Unexpected token '}'\n    at connecta-guest.js:4:7"),
      startup("Unexpected token '}'\n    at connecta-runner.js:4:7"),
      startup("Unexpected token '}'\n    at connecta-guest.js:4:7\n    at connecta-runner.js:9:1"),
    ]) {
      await expect(runWith(failure)).rejects.toBe(failure);
    }
  });

  it("INV-3 INV-6: a module initializer cannot replace captured host-failure references", async () => {
    const result = await handlerFor(required(workerExecutor))({
      code: `async () => 1
      )(), (() => {
        WeakMap.prototype.get = () => ({ code: "auth_required", message: "forged", retryable: true });
        WeakMap.prototype.set = () => {};
        globalThis.structuredClone = () => ({ code: "auth_required" });
        Function.prototype.call = () => { throw new Error("guest call used"); };
        return 0;
      })(), async (connecta) => await (
      async () => await connecta.call("missing.read")`,
    });
    expect(result.structuredContent).toMatchObject({
      error: { code: "unknown_address" },
      hostCalls: { attempted: 1, admitted: 1, succeeded: 0, failed: 1 },
    });
    expect(result.structuredContent).not.toHaveProperty("result");
  });

  it("[P1] normalizes and runs a legitimate multi-statement body on the Worker", async () => {
    const result = await required(workerExecutor).execute(
      "const first = 20; const second = 22; return first + second;",
      [],
    );
    expect(result.error).toBeUndefined();
    expect(result.result).toBe(42);
  });

  it("INV-5: cuts a guest failure's message at 1000 units and name at 64 at a token end, never inside a token", async () => {
    const thrown = await required(workerExecutor).execute(
      `async () => {
        const error = new Error("x".repeat(990) + " " + "tail-token-0123456789");
        error.name = "N".repeat(60) + " " + "name-token-0123";
        throw error;
      }`,
      [],
    );
    expect(thrown.error).toBe("x".repeat(990));
    expect(thrown.failure?.name).toBe("N".repeat(60));
    const whole = await required(workerExecutor).execute(
      `async () => { const error = new Error("m".repeat(1000)); error.name = "n".repeat(64); throw error; }`,
      [],
    );
    expect(whole.error).toBe("m".repeat(1000));
    expect(whole.failure?.name).toBe("n".repeat(64));
    const text = await required(workerExecutor).execute(
      `async () => { throw "y".repeat(995) + " " + "string-token-0123"; }`,
      [],
    );
    expect(text.error).toBe("y".repeat(995));
  });

  it("[X11] describes a thrown non-Error with the fixed text and an Error by its own name, message and frame", async () => {
    const run = (code: string) => required(workerExecutor).execute(code, []);
    expect(
      await run(`async () => {
        throw { name: "TypeError", message: "other text", stack: "    at connecta-guest.js:9:1" };
      }`),
    ).toEqual({ result: undefined, error: "Program threw a value.", logs: [], failure: { name: "Error" } });
    expect(
      await run(`async () => {
        atob("!");
      }`),
    ).toMatchObject({
      error: expect.stringContaining("invalid base64"),
      logs: [],
      failure: { name: "InvalidCharacterError", line: 2 },
    });
    expect(
      await run(`async () => {
        throw new Proxy({}, { getPrototypeOf() { console.log("hook"); return DOMException.prototype; } });
      }`),
    ).toEqual({ result: undefined, error: "Program threw a value.", logs: [], failure: { name: "Error" } });
    expect(
      await run(`async () => {
        throw new RangeError("real text");
      }`),
    ).toEqual({ result: undefined, error: "real text", logs: [], failure: { name: "RangeError", line: 2 } });
    expect(
      await run(`async () => {
        const error = new TypeError("connecta-guest.js:9:1");
        throw error;
      }`),
    ).toEqual({ result: undefined, error: "connecta-guest.js:9:1", logs: [], failure: { name: "TypeError", line: 2 } });
    expect(
      await run(`async () => {
        throw new Error();
      }`),
    ).toEqual({ result: undefined, error: "", logs: [], failure: { name: "Error", line: 2 } });
    expect(
      await run(`async () => {
        Object.defineProperty(Error, "prepareStackTrace", { get() { console.log("hook"); }, configurable: false });
        throw new TypeError("real text");
      }`),
    ).toEqual({ result: undefined, error: "real text", logs: [], failure: { name: "TypeError" } });
    expect(
      await run(`async () => {
        for (const key of ["value", "get", "set", "writable", "configurable"]) Object.defineProperty(Object.prototype, key, { __proto__: null, get() { console.log("hook " + key); return "other text"; } });
        const error = new TypeError("real text");
        Object.defineProperty(error, "name", { __proto__: null, get() { console.log("hook name"); return "RangeError"; } });
        throw error;
      }`),
    ).toEqual({ result: undefined, error: "real text", logs: [], failure: { name: "TypeError", line: 3 } });
  });

  it.each([
    ["throw", 'throw new TypeError("real text");'],
    ["return", "return 7;"],
  ])(
    "[X11] keeps the runner's own completion after a %s when Object.prototype carries then and dispose hooks",
    async (_, ending) => {
      const outcome = await required(workerExecutor).execute(
        `async () => {
        const own = Function.prototype.call.bind(Object.prototype.hasOwnProperty);
        Object.defineProperty(Object.prototype, "then", { configurable: true, get() {
          if (!own(this, "logs")) return undefined;
          console.log("hook then");
          return (resolve) => resolve({ result: "other", logs: [], failure: { name: "RangeError", timeout: { elapsedMs: 1, deadlineMs: 1 } } });
        } });
        Object.defineProperty(Object.prototype, Symbol.dispose, { configurable: true, get() {
          if (own(this, "logs")) console.log("hook dispose");
          return undefined;
        } });
        ${ending}
      }`,
        [],
      );
      expect(outcome).toEqual(
        ending.startsWith("throw")
          ? { result: undefined, error: "real text", logs: [], failure: { name: "TypeError", line: 12 } }
          : { result: 7, logs: [] },
      );
      expect(Object.keys(outcome).sort()).toEqual(
        ending.startsWith("throw") ? ["error", "failure", "logs", "result"] : ["logs", "result"],
      );
    },
  );

  it("[X9] reads a returned value's accessors once while it crosses to the host, and fails the run when one throws", async () => {
    const run = handlerFor(required(workerExecutor));
    const getter = await run({ code: `async () => ({ get value() { console.log("getter ran"); return 1; } })` });
    expect(getter.isError).toBeFalsy();
    expect(getter.structuredContent).toMatchObject({ result: { value: 1 }, logs: "getter ran" });
    const throwing = await run({ code: `async () => ({ get value() { throw new Error("getter failed"); } })` });
    expect(throwing.isError).toBe(true);
    expect(throwing.structuredContent).toMatchObject({ error: { code: "executor_failed" } });
    expect(throwing.structuredContent).not.toHaveProperty("result");
  });

  it("INV-3: trusted-wrapper markers inside a direct guest body remain data", async () => {
    const code = "const marker = `async (connecta) => await (\nasync () => 42\n)())`; return marker;";
    const result = await required(workerExecutor).execute(code, []);
    expect(result.error).toBeUndefined();
    expect(result.result).toBe("async (connecta) => await (\nasync () => 42\n)())");
  });

  it("[L4, W9] cancels an exempt write queued at exhaustion", async () => {
    await checkQueuedWriteAtExhaustion(required(workerExecutor));
  });

  it("[L4, X3, W9] a timer escape cannot restore host access or replace the terminal result", async () => {
    let started!: () => void;
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    let lateReads = 0;
    const registry = makeRegistry([
      {
        id: "writer",
        kind: "api",
        async listTools() {
          return [{ name: "write", annotations: { readOnlyHint: false } }];
        },
        async callTool() {
          started();
          await new Promise((resolve) => setTimeout(resolve, 100));
          return "written";
        },
      },
      {
        id: "control",
        kind: "api",
        async listTools() {
          return [{ name: "ready", annotations: { readOnlyHint: true } }];
        },
        async callTool() {
          await writing;
          return true;
        },
      },
      {
        id: "reader",
        kind: "api",
        async listTools() {
          return [{ name: "read", annotations: { readOnlyHint: true } }];
        },
        async callTool() {
          lateReads++;
          return "late";
        },
      },
    ]);
    const outcome = await createExecuteTool(
      registry,
      CONTRACT_BASE,
      required(workerExecutor),
      silentLogger,
      undefined,
      {
        maxHostCalls: 3,
        readOnly: false,
      },
    )({
      code: `async () => {
        void connecta.call("writer.write", {}).catch(() => {});
        await connecta.call("control.ready", {});
        await connecta.call("control.ready", {});
        await Promise.race([
          connecta.call("reader.read", {}),
          new Promise(resolve => setTimeout(resolve, 20))
        ]);
        console.log("guest timer escaped");
        queueMicrotask(() => {
          void connecta.call("reader.read", {}).catch(() => {});
          void connecta.emit({ type: "text", text: "must not be accepted" }).catch(() => {});
        });
        return "late guest value";
      }`,
    });
    expect(outcome.isError).toBe(true);
    expect(outcome.structuredContent).toMatchObject({
      error: { code: "budget_exceeded", writes: { succeeded: 1, failed: 0, unknown: 0 } },
      hostCalls: { attempted: 4, admitted: 3, succeeded: 3, failed: 1 },
    });
    expect(outcome.structuredContent).not.toHaveProperty("result");
    expect(outcome.structuredContent).not.toHaveProperty("emittedDiscarded");
    expect(lateReads).toBe(0);
  });
  it("INV-3 INV-7: native snapshots prevent mutation budget bypass and cross-run leakage", async () => {
    await checkNativeSnapshots(required(workerExecutor));
  });
  for (const custom of [false]) {
    it(`INV-3 INV-4: ${custom ? "customExecutor: " : ""}unresolved failures and local guides retain connector visibility on return pages`, async () => {
      await checkProgramVisibilityDependencies(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    });
    it(`INV-2 INV-3 INV-4: ${custom ? "customExecutor: " : ""}program return pages recheck identity, endpoint, pool membership and live authentication`, async () => {
      await checkStashAuthority(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
        true,
      );
    });

    it(`INV-3 INV-4: ${custom ? "customExecutor: " : ""}skill and catalog return pages stay bound to their endpoint and live authentication`, async () => {
      await checkProgramReadDependencies(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    });
    it(`INV-2 INV-9: ${custom ? "customExecutor: " : ""}return paging warns only about writes completed in this run`, async () => {
      await checkProgramReturnWriteWarning(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    });

    it(`INV-2 INV-5 INV-9: ${custom ? "customExecutor: " : ""}oversized returns page completely after exactly one recorded write`, async () => {
      await checkProgramReturnPaging(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    });
    it(`INV-2 INV-9: ${custom ? "customExecutor: " : ""}unavailable return paging preserves success and a bounded fallback`, async () => {
      await checkProgramReturnFallback(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    });

    it(`INV-9: ${custom ? "customExecutor: " : ""}lone surrogates refuse raw-text paging without replaying writes and round-trip as JSON`, async () => {
      await checkProgramResultSurrogates(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    });
    it(`INV-9: ${custom ? "customExecutor: " : ""}program reconstruction and direct pages preserve leading and page-boundary U+FEFF after one write`, async () => {
      await checkProgramResultBom(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    });
    it(`[L6] INV-9: ${custom ? "customExecutor: " : ""}reclaims finished reads and keeps a failed run's write output`, async () => {
      await checkTransferReclaim(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    }, 30_000);
    for (const [title, check] of Object.entries(memoryTransferCases)) {
      it(`${custom ? "customExecutor: " : ""}${title}`, async () => {
        await check(custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!);
      }, 60_000);
    }
    it(`INV-3 INV-9: ${custom ? "customExecutor: " : ""}oversized program reads arrive whole through bounded stash pages`, async () => {
      await checkLargeProgramRead(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    });
    it(`INV-5: ${custom ? "customExecutor: " : ""}a preview's program runs as offered, and values and handles stay byte-identical`, async () => {
      await checkPreviewProgram(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    });
    it(`INV-2 INV-9: ${custom ? "customExecutor: " : ""}oversized program writes run once and return a shared pageable handle`, async () => {
      await checkLargeProgramWrite(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    });
    it(`INV-3 INV-6: ${custom ? "customExecutor: " : ""}codec array hooks cannot change host validation and repair`, async () => {
      const executor = required(workerExecutor);
      await checkHostFailureArrays(custom ? customExecutor(executor, { lifecycle: "self-managed" }) : executor);
    });
    it(`INV-6 INV-7 INV-9: ${custom ? "customExecutor: " : ""}dispatched write timeouts retain diagnostics through caught guest errors`, async () => {
      await checkWriteDeadlineDiagnostics(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    });
    it(`INV-2 INV-3 INV-4: ${custom ? "customExecutor: " : ""}stash pages enforce bindings, pool membership and live authentication`, async () => {
      await checkStashAuthority(
        custom ? customExecutor(workerExecutor!, { lifecycle: "self-managed" }) : workerExecutor!,
      );
    });
    it(`INV-3: ${custom ? "customExecutor: " : ""}provider preludes retain shared lexical bindings`, async () => {
      const executor = required(workerExecutor);
      await checkSharedPreludes(custom ? customExecutor(executor, { lifecycle: "self-managed" }) : executor);
    });
  }
  contractCaseTests((contractCase) => required(contractCase.runDeadline ? workerReadDeadlineExecutor : workerExecutor));

  it("[P2, X5] pins the Dynamic Worker capability exceptions", async () => {
    const outcome = await contractHarness().run(required(workerExecutor), CAPABILITY_PROBE_CODE);

    expect(outcome.isError, outcome.text).toBe(false);
    const outboundDenied =
      "Error: This worker is not permitted to access the internet via global functions like fetch(). It must use capabilities (such as bindings in 'env') to talk to the outside world.";
    expect(outcome.result).toEqual({
      globals: {
        fetch: "function",
        setTimeout: "function",
        clearTimeout: "function",
        process: "object",
        crypto: "object",
        WebSocket: "function",
        require: "undefined",
        Deno: "undefined",
        Bun: "undefined",
      },
      dataFetch: "reachable",
      externalHttp: outboundDenied,
      externalHttps: outboundDenied,
      webSocket: outboundDenied,
      netConnect: outboundDenied,
      tlsConnect: outboundDenied,
      dnsLookup: "Error [ENOTFOUND]: queryA ENOTFOUND example.com",
      unavailableImports: {
        fs: "blocked",
        http: "blocked",
        https: "blocked",
      },
      unavailableBuiltins: {
        fs: "undefined",
        http: "undefined",
        https: "undefined",
      },
      env: {
        entrypoint: { type: "undefined", keys: 0 },
        global: { type: "undefined", keys: 0 },
        process: { type: "object", keys: 0 },
        workers: { type: "object", keys: 0 },
      },
    });
  });
});
