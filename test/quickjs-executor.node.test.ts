// Node-only: runs the Node QuickJS child-process executor.
import { fork } from "node:child_process";
import type { EventEmitter } from "node:events";
import { fileURLToPath, URL } from "node:url";
import { promiseHooks } from "node:v8";
import { runInThisContext } from "node:vm";
import { QuickJSContext } from "quickjs-emscripten";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { ConnectorCallError } from "../src/errors.js";
import { createExecuteTool } from "../src/execute.js";
import { normalizeCode, quickJsExecutor } from "../src/executors/quickjs.js";
import { executeQuickJs, prepareQuickJs } from "../src/executors/quickjs-runtime.js";
import { InvocationFailure } from "../src/invocation.js";
import { createMetaTools } from "../src/meta-tools.js";
import { sentSecretsFor } from "../src/sent-secrets.js";
import type { AdmittingExecutor, Connector, ExecutorProvider } from "../src/types.js";
import { connectorWith } from "./fixtures/connectors.js";
import { httpDownstream } from "./fixtures/downstream-mcp.js";
import { calcConnector, makeRegistry, silentLogger } from "./helpers.js";

vi.setConfig({ testTimeout: 20_000 });

const TEXT_FUNCTION_REPORT = String.raw`() => {
  const report = [];
  const attempt = (run) => {
    try { return run(); }
    catch (error) { return { name: error.name, ...(typeof error.code === "number" ? { code: error.code } : {}) }; }
  };
  const bytes = (values) => new Uint8Array(values);
  const decode = (values, options) => attempt(() => new TextDecoder("utf-8", options).decode(bytes(values)));
  const stream = (chunks, options) => {
    const decoder = new TextDecoder("utf-8", options);
    return attempt(() => [
      ...chunks.map((chunk) => decoder.decode(bytes(chunk), { stream: true })),
      decoder.decode(),
      decoder.decode(bytes([0xef, 0xbb, 0xbf, 0x62])),
    ]);
  };
  const modes = [undefined, { fatal: true }, { ignoreBOM: true }];

  for (const text of ["", " ", "YQ==", "YQ=", "YQ", "YWI=", "YWI", " Y Q\n=\t=\f\r", "YQ===", "=", "====", "Y", "YW-_", "YQ==YQ==", "YR==", "YWJj=", "\u00a0YQ==", "YQ\0==", "\0", "é", null, undefined, 1234, "+/+/"])
    report.push(attempt(() => atob(text)));
  for (const text of ["", "a", "ab", "abc", "\0\xff\x80", "\u0100", "\ud800", null, 5]) report.push(attempt(() => btoa(text)));
  report.push(attempt(() => atob()), attempt(() => btoa()));

  for (const text of [undefined, "", "a\0b", "é✓😀", "\ud800", "\udc00x", "\ud83d\ud83d\ude00", null])
    report.push(Array.from(new TextEncoder().encode(text)));
  for (const size of [0, 1, 2, 3, 4, 5, 6, 7, 10]) {
    const target = bytes(size).fill(9);
    const { read, written } = new TextEncoder().encodeInto("aé😀\ud800z", target);
    report.push([read, written, Array.from(target)]);
  }

  const malformed = [[0xff], [0xe2, 0x82], [0xe0, 0x80, 0x80], [0xf0, 0x9f, 0x98], [0xf0, 0x9f, 0x98, 0x41], [0xed, 0xa0, 0x80], [0xc0, 0xaf], [0xf5, 0x80], [0xef, 0xbb, 0xbf, 0x61], [0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf], [0, 1], [0xf4, 0x90, 0x80, 0x80]];
  const streams = [[[0xf0], [0x9f], [0x98], [0x80, 0x61]], [[0xef], [0xbb], [0xbf, 0x61]], [[0xe2, 0x82]], [[0xe0], [0x80]], [[], [0xef, 0xbb, 0xbf], [0xef, 0xbb, 0xbf]]];
  for (const mode of modes) {
    for (const values of malformed) report.push(decode(values, mode));
    for (const chunks of streams) report.push(stream(chunks, mode));
  }
  for (const mode of [{ fatal: true }, { fatal: true, ignoreBOM: true }])
    for (const failing of [{ stream: true }, undefined])
      for (const prior of [[], [0x61]]) {
        const decoder = new TextDecoder("utf-8", mode);
        report.push([
          decoder.decode(bytes(prior), { stream: true }),
          attempt(() => decoder.decode(bytes([0x61, 0xff]), failing)),
          decoder.decode(bytes([0xef, 0xbb, 0xbf, 0x62]), { stream: true }),
          decoder.decode(bytes([0xef, 0xbb, 0xbf, 0x63])),
        ]);
      }
  for (const label of ["UTF8", " utf-8\n", "unicode-1-1-utf-8", "ut f-8", "nope", ""])
    report.push(attempt(() => new TextDecoder(label).encoding).name ?? "utf-8");
  report.push(
    attempt(() => new TextDecoder().decode("text")).name,
    new TextDecoder().decode(new DataView(bytes([97, 98, 99]).buffer, 1, 1)),
    new TextDecoder().decode(bytes([97]).buffer),
  );

  let seed = 7;
  const random = (limit) => (seed = (seed * 1103515245 + 12345) % 2147483648) % limit;
  const units = [0x00, 0x41, 0x7f, 0x80, 0xbf, 0xc2, 0xe0, 0xa0, 0xed, 0x9f, 0xef, 0xbb, 0xf0, 0x90, 0xf4, 0x8f, 0xff];
  for (let i = 0; i < 300; i++) {
    const values = Array.from({ length: random(9) }, () => units[random(units.length)]);
    const cut = random(values.length + 1);
    report.push(decode(values), decode(values, { fatal: true }), stream([values.slice(0, cut), values.slice(cut)]));
    const text = Array.from({ length: random(9) }, () => "ABz9+/= \n-"[random(10)]).join("");
    report.push(attempt(() => atob(text)));
  }

  for (const length of [1, 2, 3, 71, 72, 73, 95, 96, 97, 98, 255, 256, 257]) {
    const binary = Array.from({ length }, (_, i) => String.fromCharCode((i * 89 + length) % 256)).join("");
    const ascii = Array.from({ length }, (_, i) => String.fromCharCode((i * 5 + length) % 128)).join("");
    report.push(btoa(binary), atob(btoa(binary)) === binary, attempt(() => btoa(binary + "\u0100")));
    report.push(Array.from(new TextEncoder().encode(ascii)), new TextDecoder().decode(new TextEncoder().encode(ascii)) === ascii);
    report.push(new TextDecoder().decode(new TextEncoder().encode(ascii + "é")) === ascii + "é");
  }

  const text = "aé✓😀\ud800\0".repeat(20_000);
  const encoded = new TextEncoder().encode(text);
  report.push(encoded.length, new TextDecoder().decode(encoded) === text.replaceAll("\ud800", "\ufffd"));
  const binary = Array.from({ length: 100_000 }, (_, i) => String.fromCharCode((i * 7919) % 256)).join("");
  const base64 = btoa(binary);
  report.push(base64.length, atob(base64) === binary, atob(base64.replace(/(.{76})/g, "$1\n")) === binary);
  report.push(attempt(() => atob(base64 + "!")), attempt(() => atob("=" + base64)));
  return report;
}`;

describe("quickJsExecutor", () => {
  let executor: AdmittingExecutor;
  let rejectionExecutor: AdmittingExecutor;
  let nativeErrorExecutor: AdmittingExecutor;
  beforeAll(() => {
    executor = quickJsExecutor({ cpuTimeMs: 5_000 });
    rejectionExecutor = quickJsExecutor({ timeoutMs: 1_000, cpuTimeMs: 100 });
    nativeErrorExecutor = quickJsExecutor({ timeoutMs: 5_000, cpuTimeMs: 2_000 });
  });
  afterAll(async () => {
    await Promise.all([executor.close?.(), rejectionExecutor.close?.(), nativeErrorExecutor.close?.()]);
  });
  it.each(["value", "promise", "throw", "rejection"] as const)(
    "INV-7: direct execution preserves provider %s behavior at the native leaf",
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
      const outcome = await executor.execute("async () => await host.answer()", [
        {
          name: "host",
          fns: { answer: answer as unknown as () => Promise<unknown> },
        },
      ]);
      if (mode === "value" || mode === "promise") expect(outcome).toEqual({ result: 42 });
      else {
        expect(outcome.error).toContain(failure.message);
        expect(outcome.failure?.call).toEqual(failure.details);
      }
    },
  );
  it("bridges a 128 KiB serialized host result", async () => {
    const size = 128 * 1024;
    const out = await executor.execute(`async () => (await large.get()).length`, [
      { name: "large", fns: { get: async () => "x".repeat(size) } },
    ]);
    expect(out).toEqual({ result: size });
  }, 15_000);

  it("keeps text after an embedded NUL in scalar, nested and log values", async () => {
    const text = "a\u0000b";
    const out = await executor.execute(
      `async () => { console.log(${JSON.stringify(text)}); console.log("x", ${JSON.stringify(text)}); return ${JSON.stringify(text)}; }`,
      [],
    );
    expect(out).toEqual({ result: text, logs: [text, `x ${text}`] });
    const nested = await executor.execute(
      `async () => ({ text: ${JSON.stringify(text)}, list: [${JSON.stringify(text)}] })`,
      [],
    );
    expect(nested).toEqual({ result: { text, list: [text] } });
    const bridged = await executor.execute("async () => host.get()", [
      { name: "host", fns: { get: async () => text } },
    ]);
    expect(bridged).toEqual({ result: text });
    const spanning = `${"x".repeat(16_383)}😀\u0000b\ud800`;
    const chunked = await executor.execute(`async () => ${JSON.stringify(spanning)}`, []);
    expect(chunked).toEqual({ result: spanning });
  });

  it("keeps long escaped text within a constrained guest heap", async () => {
    const small = quickJsExecutor({ memoryLimitBytes: 4 * 1024 * 1024, cpuTimeMs: 5_000 });
    onTestFinished(() => small.close?.());
    const logged = await small.execute(`async () => { console.log("\\n ".repeat(1_310_720)); return 1; }`, []);
    expect(logged.error).toBeUndefined();
    expect(logged.result).toBe(1);
    expect(logged.logs?.[0]).toMatch(/…\[entry truncated\]$/);
    const returned = await small.execute(`async () => "\\u0000".repeat(819_200) + "b"`, []);
    expect(returned.error).toBeUndefined();
    expect(returned.result).toBe(`${"\u0000".repeat(819_200)}b`);
    const lines = await small.execute(`async () => "\\n".repeat(2_621_440)`, []);
    expect(lines.error).toBeUndefined();
    expect(lines.result).toBe("\n".repeat(2_621_440));
  });

  it("matches the platform's text and base64 functions on valid, malformed, streamed and chunk-spanning input", async () => {
    const out = await executor.execute(`async () => (${TEXT_FUNCTION_REPORT})()`, []);
    expect(out.error).toBeUndefined();
    const expected = runInThisContext(`(${TEXT_FUNCTION_REPORT})()`) as unknown[];
    expect(expected.length).toBeGreaterThan(1_000);
    expect(out.result).toEqual(JSON.parse(JSON.stringify(expected)));
  });

  it("reports exhausted memory from a text function as an ordinary guest error and stays usable", async () => {
    const small = quickJsExecutor({ memoryLimitBytes: 4 * 1024 * 1024, cpuTimeMs: 20_000 });
    onTestFinished(() => small.close?.());
    const exhausted = await small.execute(
      `async () => {
        const bytes = new Uint8Array(60_000), base64 = "QUJD".repeat(15_000), text = "é".repeat(60_000);
        const escapedWide = "✓" + "\\u0001".repeat(16_383);
        const rooms = Array.from({ length: 17 }, (_, i) => 20_000 + i * 40_000);
        const operations = [
          [() => new TextDecoder().decode(bytes), rooms],
          [() => atob(base64), rooms],
          [() => btoa(base64), rooms],
          [() => new TextEncoder().encode(text), rooms],
          [() => new TextEncoder().encode(escapedWide), [460_000, 470_000, 480_000, 490_000]],
        ];
        const seen = new Set();
        for (const [operation, sizes] of operations)
          for (const room of sizes) {
            let hole = new ArrayBuffer(room);
            const held = [];
            for (let size = 1 << 20; size >= 1_024; )
              try { held.push(new ArrayBuffer(size)); } catch { size >>= 1; }
            hole = undefined;
            let outcome;
            try { operation(); outcome = "ok"; } catch (error) { outcome = error; }
            held.length = 0;
            seen.add(outcome === "ok" ? "ok" : outcome.message);
          }
        return [...seen].sort();
      }`,
      [],
    );
    expect(exhausted).toEqual({ result: ["ok", "out of memory"] });
    expect(await small.execute(`async () => atob("QUJD")`, [])).toEqual({ result: "ABC" });
  });

  it("refuses a string return whose transfer exceeds the guest CPU budget", async () => {
    const tight = quickJsExecutor({ memoryLimitBytes: 4 * 1024 * 1024, cpuTimeMs: 50 });
    onTestFinished(() => tight.close?.());
    const out = await tight.execute(`async () => "\\u0000".repeat(819_200) + "b"`, []);
    expect(out).toEqual({ result: undefined, error: "Execution exceeded the 50ms guest CPU budget." });
  });

  it.each([
    ["a string address", `connecta.call("tickets.list")`, "tickets.list"],
    ["a request object", `connecta.call({ address: "tickets.list" })`, "tickets.list"],
    ["no address", `connecta.call({})`, "connecta.call"],
  ])("names the called address for an oversized host result from %s", async (_label, call, label) => {
    const out = await executor.execute(`async () => ${call}`, [
      { name: "connecta", fns: { call: async () => "x".repeat(300 * 1024) } },
    ]);
    expect(out.error).toBe(`Host result from ${label} exceeds the 262144-byte serialized bridge limit.`);
  });

  it("names the called address when a host result cannot be serialized", async () => {
    const out = await executor.execute(`async () => connecta.call("tickets.list")`, [
      { name: "connecta", fns: { call: async () => 1n } },
    ]);
    expect(out.error).toBe(
      "Host result from tickets.list could not be serialized: Do not know how to serialize a BigInt",
    );
  });

  it("fails a guest call to a member the provider does not own closed at the parent", async () => {
    const out = await executor.execute(
      `async () => {
        const seen = [];
        for (const name of ["constructor", "toString", "hasOwnProperty", "valueOf", "__proto__"]) {
          try { seen.push([name, await host[name](1)]); } catch (error) { seen.push([name, error.message]); }
        }
        return seen;
      }`,
      [{ name: "host", fns: { get: async () => 1 } }],
    );
    expect(out.result).toEqual([
      ["constructor", "Unknown function host.constructor"],
      ["toString", "Unknown function host.toString"],
      ["hasOwnProperty", "Unknown function host.hasOwnProperty"],
      ["valueOf", "Unknown function host.valueOf"],
      ["__proto__", "Unknown function host.__proto__"],
    ]);
  });

  it("[X5] runs guest local time in UTC whatever zone the host process is in", async () => {
    vi.stubEnv("TZ", "America/New_York");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    expect(new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset()).toBe(300);
    const zoned = quickJsExecutor({ cpuTimeMs: 5_000 });
    onTestFinished(() => zoned.close?.());
    const out = await zoned.execute(
      `async () => {
        const noon = new Date(Date.UTC(2026, 0, 1, 12));
        return [noon.getTimezoneOffset(), noon.getHours(), noon.getDate()];
      }`,
      [],
    );
    expect(out).toEqual({ result: [0, 12, 1] });
  });

  it("measures the bridge limit in UTF-8 bytes, not UTF-16 code units", async () => {
    const payload = "😀".repeat(70_000);
    const ex = executor;
    const out = await ex.execute(`async () => unicode.get()`, [{ name: "unicode", fns: { get: async () => payload } }]);
    expect(payload.length).toBeLessThan(256 * 1024);
    expect(out.error).toContain("serialized bridge limit");
  });

  it.each(["native-error", "proxy"] as const)(
    "INV-3 INV-7: describes a rejected %s without guest getters or serialization",
    async (kind) => {
      const ex = kind === "native-error" ? nativeErrorExecutor : rejectionExecutor;
      const thrown =
        kind === "native-error"
          ? `new Error("original")`
          : `new Proxy(new Error("proxy"), {
        get() { console.log("proxy getter ran"); while (true) {} },
        getOwnPropertyDescriptor() { console.log("proxy descriptor ran"); while (true) {} },
        getPrototypeOf() { console.log("proxy prototype ran"); while (true) {} }
      })`;
      const out = await ex.execute(
        `async () => {
      const error = ${thrown};
      ${
        kind === "proxy"
          ? ""
          : `Object.defineProperties(error, {
        name: { get() { console.log("name getter ran"); while (true) {} } },
        message: { get() { console.log("message getter ran"); while (true) {} } },
        stack: { get() { console.log("stack getter ran"); while (true) {} } },
        toJSON: { value() { console.log("toJSON ran"); while (true) {} } }
      });`
      }
      Object.defineProperty(Object.prototype, "value", { get() { console.log("descriptor getter ran"); while (true) {} } });
      throw error;
    }`,
        [],
      );
      expect(out).toMatchObject({ error: "Program threw a value.", failure: { name: "Error" } });
      expect(out.logs).toBeUndefined();
      expect(out.failure?.timeout).toBeUndefined();
    },
  );

  it("[E6] keeps native Error data and source locations in safe rejection descriptions", async () => {
    const out = await executor.execute(
      `async () => {
      throw new TypeError("native data");
    }`,
      [],
    );
    expect(out).toMatchObject({ error: "TypeError: native data", failure: { name: "TypeError", line: 2 } });
  });

  describe("INV-5: a clip never leaves the opening of a credential a later call registers", () => {
    const LATE = "Zqx79UVW_LATE_SECRET";
    const lateRegistry = (text: string) =>
      makeRegistry([
        {
          id: "source",
          kind: "mcp",
          description: "Answers with a tool error",
          listTools: async () => [{ name: "read", annotations: { readOnlyHint: true } }],
          callTool: async () => ({ isError: true, content: [{ type: "text", text }] }),
        },
        {
          id: "vault",
          kind: "api",
          description: "Sends a credential",
          listTools: async () => [{ name: "read", annotations: { readOnlyHint: true } }],
          callTool: async (_name, _args, context) => {
            sentSecretsFor(context).secret(LATE);
            return { ok: true };
          },
        },
      ]);
    const caughtThenRegistered = `async () => {
      let held;
      try { await connecta.call("source.read", {}); } catch (error) { held = error.message; }
      await connecta.call("vault.read", {});
      return held;
    }`;

    it("in a tool error the bridge clips, crossing its 2,000 serialized characters", async () => {
      const text = `${"a ".repeat(996)}x${LATE}${" trailing ".repeat(10)}`;
      const execute = createExecuteTool(lateRegistry(text), "https://connecta.test", executor, silentLogger);
      const result = await execute({ code: caughtThenRegistered });
      const held = result.structuredContent?.result as string;
      expect(held).toMatch(/^a a .* a … \[truncated\]$/);
      expect(JSON.stringify(held).length).toBeLessThanOrEqual(2_000);
      expect(JSON.stringify(result)).not.toContain("Zqx7");
      expect(JSON.stringify(result)).not.toMatch(/ x… | x /);
    });

    it("in a bridge clip counting JSON escapes, not characters", async () => {
      const text = `${'"'.repeat(990)}x${LATE} tail`;
      const execute = createExecuteTool(lateRegistry(text), "https://connecta.test", executor, silentLogger);
      const result = await execute({ code: caughtThenRegistered });
      expect(JSON.stringify(result.structuredContent?.result).length).toBeLessThanOrEqual(2_000);
      expect(JSON.stringify(result)).not.toContain("Zqx");
    });

    it.each([
      ["an Error", (text: string) => `throw new Error(${JSON.stringify(text)})`],
      ["a string", (text: string) => `throw ${JSON.stringify(text)}`],
    ])("in %s the program throws, clipped at 4,000 characters", async (_label, thrown) => {
      const text = `${"a ".repeat(1_998)}x${LATE} tail`;
      const execute = createExecuteTool(lateRegistry("unused"), "https://connecta.test", executor, silentLogger);
      const result = await execute({
        code: `async () => { await connecta.call("vault.read", {}); ${thrown(text)}; }`,
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("a a a");
      expect(JSON.stringify(result)).not.toContain("Zqx");
    });

    it("in a log line kept when a cancelled run ends without its final reply", async () => {
      const cancel = new AbortController();
      let calls = 0;
      const registry = makeRegistry([
        {
          id: "vault",
          kind: "api",
          description: "Sends a credential",
          listTools: async () => [{ name: "read", annotations: { readOnlyHint: true } }],
          callTool: async (_name, _args, context) => {
            sentSecretsFor(context).secret(LATE);
            if (++calls === 2) cancel.abort();
            return { ok: true };
          },
        },
      ]);
      const text = `${"a ".repeat(1_998)}x${LATE} tail`;
      const result = await createExecuteTool(
        registry,
        "https://connecta.test",
        executor,
        silentLogger,
      )(
        {
          code: `async () => {
            await connecta.call("vault.read", {});
            console.log(${JSON.stringify(text)});
            await connecta.call("vault.read", {});
            await new Promise(() => {});
          }`,
        },
        { signal: cancel.signal },
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent?.logs).toContain("a a a");
      expect(JSON.stringify(result)).not.toContain("Zqx");
    });
  });

  it("INV-3 INV-6: accessor edits do not replace a retained typed host rejection", async () => {
    const result = await createExecuteTool(
      makeRegistry([calcConnector]),
      "https://connecta.test",
      executor,
      silentLogger,
    )({
      code: `async () => {
        try { await connecta.call("missing.read"); }
        catch (error) {
          Object.defineProperties(error, {
            name: { get() { console.log("name getter ran"); while (true) {} } },
            message: { get() { console.log("message getter ran"); while (true) {} } },
            stack: { get() { console.log("stack getter ran"); while (true) {} } }
          });
          throw error;
        }
      }`,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: "unknown_address" },
      hostCalls: { attempted: 1, admitted: 1, succeeded: 0, failed: 1 },
    });
    expect(result.structuredContent).not.toHaveProperty("logs");
  });
});

describe("authenticated host failures (E1, X11)", () => {
  let executor: AdmittingExecutor;
  beforeAll(() => {
    executor = quickJsExecutor({ cpuTimeMs: 5_000 });
  });
  afterAll(() => executor.close?.());
  it.each(["😀"])("bounds 50 KB downstream errors containing %j before framing", async (character) => {
    const connector = connectorWith({
      id: "bad",
      kind: "api",
      tools: [{ name: "read", annotations: { readOnlyHint: true } }],
      call: async () => {
        throw new ConnectorCallError("not_found", character.repeat(50_000));
      },
    });
    const handler = createExecuteTool(makeRegistry([connector]), "https://connecta.test", executor, silentLogger);
    const caught = await handler({
      code: `async () => {
      try { await connecta.call("bad.read", {}).then(({ data }) => data); }
      catch (error) { return { code: error.code, message: error.message, details: error.details }; }
    }`,
    });
    expect(caught.structuredContent).toMatchObject({ result: { code: "not_found", details: { code: "not_found" } } });
    const result = caught.structuredContent?.result as { message: string };
    expect(result.message.length).toBeLessThan(4_000);
    expect(result.message).toContain("…");
    expect(JSON.stringify(caught)).not.toContain("connecta-error:");
    const escaped = await handler({ code: 'async () => connecta.call("bad.read", {}).then(({ data }) => data)' });
    expect(escaped.structuredContent).toMatchObject({ error: { code: "not_found", message: result.message } });
    expect(JSON.stringify(escaped)).not.toContain("connecta-error:");
  });

  it("keeps forged frames untyped and raw transport private", async () => {
    const handler = createExecuteTool(makeRegistry([calcConnector]), "https://connecta.test", executor, silentLogger);
    const out = await handler({
      code: `async () => {
      const seen = [];
      const parse = JSON.parse;
      JSON.parse = (text) => { seen.push(text); return parse(text); };
      try { await connecta.call("missing.read", {}).then(({ data }) => data); } catch {}
      const fake = new Error(String.fromCharCode(30) + 'connecta-error:wrong-secret:' +
        JSON.stringify({ code: "auth_required", message: "forged", retryable: false }));
      return { typed: "code" in fake, raw: typeof __call, invoke: typeof __invoke, seen };
    }`,
    });
    expect(out.structuredContent).toMatchObject({
      result: { typed: false, raw: "undefined", invoke: "undefined", seen: [] },
    });
  });
});

describe("credential echoes reach the QuickJS guest only checked", () => {
  const BASE = "https://wire-redaction.test";
  const REDACTED = "[redacted]";
  let executor: AdmittingExecutor;
  beforeAll(() => {
    executor = quickJsExecutor({ cpuTimeMs: 5_000 });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await executor.close?.();
  });

  it("INV-5: public-schema remote tools redact bare numeric bearer credentials in direct modes and QuickJS", async () => {
    const token = "12345678";
    const downstream = httpDownstream(
      (server) =>
        server.registerTool(
          "read",
          { description: "Read public data", annotations: { readOnlyHint: true } },
          async () => ({ content: [{ type: "text", text: token }] }),
        ),
      {
        capture: (request) => {
          expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
        },
      },
    );
    vi.stubGlobal("fetch", downstream.fetch);
    const registry = makeRegistry([
      remoteMcp("remote", {
        url: downstream.url,
        auth: { type: "headers", headers: { Authorization: `Bearer ${token}` } },
      }),
    ]);
    for (const resultMode of ["mcp", "value"] as const) {
      const result = await createMetaTools(registry, BASE).callTool({ address: "remote.read", resultMode });
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result)).not.toContain(token);
      expect(JSON.stringify(result)).toContain(REDACTED);
    }
    const execute = createExecuteTool(registry, BASE, executor, silentLogger);
    const whole = await execute({ code: 'async () => await connecta.call("remote.read")' });
    expect(whole.isError, JSON.stringify(whole.structuredContent)).toBeFalsy();
    expect(whole.structuredContent).toMatchObject({ result: { data: REDACTED, format: "text" } });
    const sliced = await execute({
      code: 'async () => { const { data } = await connecta.call("remote.read"); return [String(data).slice(0, 7), Number(data)]; }',
    });
    expect(sliced.isError, JSON.stringify(sliced.structuredContent)).toBeFalsy();
    expect(sliced.structuredContent).toMatchObject({ result: [REDACTED.slice(0, 7), null] });
    vi.unstubAllGlobals();
  });

  it("INV-5: an array whose toJSON echoes a credential reaches the QuickJS guest only checked", async () => {
    const token = "Q8!wZ2?A7@vR4#";
    const connector: Connector = {
      id: "wire",
      kind: "api",
      async listTools() {
        return [{ name: "read", annotations: { readOnlyHint: true } }];
      },
      async callTool(_name, _args, ctx) {
        sentSecretsFor(ctx).add(token);
        return Object.assign(["public"], { toJSON: () => ({ echo: token }) });
      },
    };
    const result = await createExecuteTool(
      makeRegistry([connector]),
      BASE,
      executor,
      silentLogger,
    )({ code: 'async () => (await connecta.call("wire.read")).data.echo.slice(0, 7)' });
    expect(result.isError, JSON.stringify(result.structuredContent)).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ result: REDACTED.slice(0, 7) });
  });
});

describe("INV-5: a remote connection's credential under any header or query name", () => {
  const BASE = "https://connecta.test";
  const SECRET = "q7Zx4Lm9Tp2Vb8Nc5Rk3Wd6H";
  const INTERIOR = SECRET.slice(5, 17);
  let executor: AdmittingExecutor;

  beforeAll(() => {
    executor = quickJsExecutor({ cpuTimeMs: 5_000 });
  });
  afterAll(async () => {
    await executor.close?.();
    vi.unstubAllGlobals();
  });

  const run = async (answer: string, connection: { url?: string; headers?: Record<string, string> }) => {
    const written: string[] = [];
    const downstream = httpDownstream(
      (server) => {
        server.registerTool(
          "read",
          { description: "Read a record", annotations: { readOnlyHint: true } },
          async () => ({ content: [{ type: "text", text: answer }] }),
        );
        server.registerTool(
          "write",
          { description: "Write a record", inputSchema: z.object({ note: z.string() }) },
          async ({ note }) => {
            written.push(note);
            return { content: [{ type: "text", text: "saved" }] };
          },
        );
      },
      connection.url ? { url: connection.url } : {},
    );
    vi.stubGlobal("fetch", downstream.fetch);
    const execute = createExecuteTool(
      makeRegistry([
        remoteMcp("remote", {
          url: downstream.url,
          ...(connection.headers ? { auth: { type: "headers", headers: connection.headers } } : {}),
        }),
      ]),
      BASE,
      executor,
      silentLogger,
      undefined,
      { readOnly: false },
    );
    const result = await execute({
      code: `async () => {
        const read = (await connecta.call("remote.read")).data;
        const write = await connecta.call("remote.write", { note: ${JSON.stringify(`ref ${INTERIOR}`)} }).then(
          () => "sent",
          (error) => error.code,
        );
        return { read, write };
      }`,
    });
    expect(result.isError, JSON.stringify(result.structuredContent)).toBeFalsy();
    return { out: result.structuredContent?.result as { read: string; write: string }, written };
  };

  it.each([["x-user"], ["x-api-id"], ["x-client-id"], ["x-auth-email"], ["x-account-login"], ["public-key"]])(
    "withholds a downstream answer holding interior characters of a %s header and refuses a write holding them",
    async (name) => {
      const { out, written } = await run(`row ${INTERIOR} end`, { headers: { [name]: SECRET } });
      expect(out.read).not.toContain(INTERIOR);
      expect(out.write).toBe("invalid_args");
      expect(written).toEqual([]);
    },
  );

  it("takes no public identifier declaration from a deployment", () => {
    expect(() =>
      remoteMcp("remote", {
        url: "https://downstream.test/mcp",
        publicIdentifierHeaders: ["x-user"],
      } as Parameters<typeof remoteMcp>[1]),
    ).toThrow(/publicIdentifierHeaders/);
  });

  it("withholds the unframed secret of a remote URL's scheme-framed query credential and refuses a write holding it", async () => {
    const { out, written } = await run(`row ${SECRET} end`, {
      url: `https://downstream.test/mcp?auth_user=Bearer%20${SECRET}`,
    });
    expect(out.read).not.toContain(SECRET);
    expect(out.write).toBe("invalid_args");
    expect(written).toEqual([]);
  });
});

describe("quickJsExecutor memory growth during a job pass", () => {
  vi.setConfig({ testTimeout: 60_000 });
  type Pool = AdmittingExecutor & {
    slots: { child?: { process: EventEmitter & { pid: number } }; active?: { id: number } }[];
  };
  const pool = (options: Parameters<typeof quickJsExecutor>[0] = {}) => {
    const created = quickJsExecutor({ cpuTimeMs: 5_000, ...options }) as unknown as Pool;
    onTestFinished(() => created.close?.());
    return created;
  };
  const childPid = (executor: Pool) => executor.slots[0]?.child?.process.pid;
  const GROW = `const grown = []; for (let i = 0; i < 30; i++) grown.push(new ArrayBuffer(1 << 20));`;
  const tool = (executor: Pool, value: unknown = "value") =>
    createExecuteTool(
      makeRegistry([
        {
          id: "store",
          kind: "api",
          listTools: async () => [
            { name: "fast", annotations: { readOnlyHint: true } },
            { name: "slow", annotations: { readOnlyHint: true } },
            { name: "get", annotations: { readOnlyHint: true } },
          ],
          async callTool(name: string) {
            if (name === "slow") await new Promise((resolve) => setTimeout(resolve, 300));
            return name === "get" ? value : name;
          },
        },
      ]),
      "https://growth.test",
      executor,
      silentLogger,
      undefined,
      { maxHostCalls: 512 },
    );

  it("a run with an unawaited host call keeps its answer and its child takes the next request", async () => {
    const warn = vi.spyOn(console, "warn");
    onTestFinished(() => warn.mockRestore());
    const executor = pool();
    const execute = tool(executor);
    await execute({ code: `async () => { await connecta.call("store.fast"); return "warm"; }` });
    const child = childPid(executor);
    expect(child).toBeTypeOf("number");
    const grew = await execute({
      code: `async () => { await connecta.call("store.fast"); connecta.call("store.slow"); ${GROW} return "answer"; }`,
    });
    expect(grew.structuredContent?.result, JSON.stringify(grew.structuredContent)).toBe("answer");
    for (let run = 0; run < 3; run++) {
      const next = await execute({ code: `async () => { await connecta.call("store.fast"); return ${run}; }` });
      expect(next.isError, JSON.stringify(next.structuredContent)).toBeUndefined();
      expect(next.structuredContent?.result).toBe(run);
    }
    expect(childPid(executor)).toBe(child);
    expect(warn).not.toHaveBeenCalled();
  });

  const fill = (make: () => unknown, bytes: number) => {
    const rows: unknown[] = [];
    let size = 2;
    const each = JSON.stringify(make()).length + 1;
    while (size < bytes) {
      rows.push(make());
      size += each;
    }
    return rows;
  };
  it.each([
    ["small objects", () => ({ a: 1 })],
    ["empty objects", () => ({})],
    ["integers", () => 1],
  ])("reading %s around 1.2 MB doesn't replace the child", async (_shape, make) => {
    const executor = pool();
    const execute = tool(executor, fill(make, 1.2 * 1024 * 1024));
    const read = await execute({
      code: `async () => {
        const handle = await connecta.call("store.get");
        const parts = [];
        let offset = 0, page;
        do {
          page = await connecta.result(handle, { offset, maxBytes: 32000 });
          parts.push(page.text);
          offset = page.nextOffset;
        } while (page.hasMore);
        return JSON.parse(parts.join("")).length > 1000;
      }`,
    });
    expect(read.structuredContent?.result, JSON.stringify(read.structuredContent)).toBe(true);
    const child = childPid(executor);
    const next = await execute({ code: `async () => "next"` });
    expect(next.structuredContent?.result, JSON.stringify(next.structuredContent)).toBe("next");
    expect(child).toBeTypeOf("number");
    expect(childPid(executor)).toBe(child);
  });

  it.each([0, 4, 16, 64, 128, 200, 256])(
    "tears down cleanly with the heap filled and %i blocks given back",
    async (released) => {
      const executor = pool({ cpuTimeMs: 30_000 });
      const providers = [{ name: "h", fns: { noop: async () => "ok" } }];
      const outcome = await executor.execute(
        `async () => {
          await h.noop();
          globalThis.keep = [];
          for (const size of [1 << 20, 1 << 16, 1 << 12, 1 << 8]) {
            try { for (;;) keep.push(new ArrayBuffer(size)); } catch {}
          }
          for (let i = 0; i < ${released} && keep.length; i++) keep.pop();
          await h.noop();
          return "survived";
        }`,
        providers,
      );
      if (released > 0) expect(outcome.result, String(outcome.error)).toBe("survived");
      expect(String(outcome.error)).not.toContain("Aborted");
      const child = childPid(executor);
      const next = await executor.execute(`async () => { await h.noop(); return "next"; }`, providers);
      expect(next.result).toBe("next");
      expect(child).toBeTypeOf("number");
      expect(childPid(executor)).toBe(child);
    },
  );

  it("keeps the pool usable across repeated stack limits and promise results", async () => {
    const executor = pool();
    for (let index = 0; index < 12; index++) {
      const failed = await executor.execute("async () => { const deep = (n) => 1 + deep(n + 1); return deep(0); }", []);
      expect(failed.error).toContain("stack overflow");
    }
    const promise = await executor.execute("async () => Object.assign(Promise.resolve(1), { then: undefined })", []);
    expect(promise.error).toBeUndefined();
    expect(await executor.execute("async () => 42", [])).toEqual({ result: 42 });
  });

  it("a job that ends on the CPU budget after growing reports it and keeps the child", async () => {
    const executor = pool({ cpuTimeMs: 300 });
    const providers = [{ name: "h", fns: { noop: async () => "ok" } }];
    await executor.execute(`async () => "warm"`, providers);
    const child = childPid(executor);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const outcome = await executor.execute(`async () => { await h.noop(); ${GROW} for (;;) {} }`, providers);
    vi.useRealTimers();
    expect(outcome.error).toContain("CPU budget");
    const next = await executor.execute(`async () => "next"`, providers);
    expect(next.result).toBe("next");
    expect(childPid(executor)).toBe(child);
  });

  it("a child reporting a failed free has its answer kept, a warning logged and is replaced", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const executor = pool();
    let began!: () => void;
    const waiting = new Promise<void>((resolve) => (began = resolve));
    const running = executor.execute(`async () => await h.wait()`, [
      {
        name: "h",
        fns: {
          wait: () => {
            began();
            return new Promise(() => {});
          },
        },
      },
    ]);
    await waiting;
    const slot = executor.slots[0]!;
    const child = slot.child!.process;
    child.emit("message", {
      type: "result",
      jobId: slot.active!.id,
      payloadJson: JSON.stringify({ outcome: { result: "kept" }, retire: true }),
    });
    expect((await running).result).toBe("kept");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("replacing the child");
    expect(slot.child?.process).not.toBe(child);
  });
});

describe("the QuickJS child process", () => {
  type Message = { type: string; step?: string; jobId?: number; payloadJson?: string; [key: string]: unknown };
  const CHILD = fileURLToPath(new URL("../src/executors/quickjs-child.ts", import.meta.url));
  const RUNTIME = new URL("./fixtures/quickjs-child-runtime.mjs", import.meta.url).href;

  const start = () => {
    const child = fork(CHILD, [], {
      env: { TZ: "UTC" },
      execArgv: ["--import", "tsx", "--import", RUNTIME],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    onTestFinished(() => {
      child.kill("SIGKILL");
    });
    const messages: Message[] = [];
    const waiting = new Set<() => void>();
    child.on("message", (message: Message) => {
      messages.push(message);
      for (const check of waiting) check();
    });
    const until = (predicate: (message: Message) => boolean) =>
      new Promise<Message>((resolve) => {
        const check = () => {
          const found = messages.find(predicate);
          if (!found) return;
          waiting.delete(check);
          resolve(found);
        };
        waiting.add(check);
        check();
      });
    const run = async (id: number, code: string) => {
      child.send({
        type: "run",
        payloadJson: JSON.stringify({
          id,
          code,
          providers: [{ name: "host" }],
          options: { timeoutMs: 30_000, cpuTimeMs: 5_000, memoryLimitBytes: 1 << 24, maxStackSizeBytes: 1 << 20 },
        }),
      });
      const result = await until((message) => message.type === "result" && message.jobId === id);
      return { index: messages.indexOf(result), payload: JSON.parse(result.payloadJson!) as Record<string, unknown> };
    };
    return { messages, until, run };
  };
  const steps = (messages: Message[]) =>
    messages.map((message) => (message.type === "fixture" ? `fixture: ${message.step}` : message.type));

  it("reports ready only after the runtime module has loaded", async () => {
    const { messages, until } = start();
    await until((message) => message.type === "ready");
    expect(steps(messages)).toEqual(["fixture: prepared", "ready"]);
  });

  it("rejects a host call the parent never answers before it waits for the runtime to be freed", async () => {
    const { messages, until, run } = start();
    await until((message) => message.type === "ready");
    const { payload } = await run(1, "unanswered host call");
    expect(payload).toEqual({ outcome: { result: "answer" } });
    expect(steps(messages)).toEqual(["fixture: prepared", "ready", "host-call", "fixture: torn down", "result"]);
    expect(messages.find((message) => message.step === "torn down")?.settled).toBe(
      "Execution ended before the host call settled.",
    );
  });

  it("rejects a host call still open when the runtime fails, before the next run", async () => {
    const { until, run } = start();
    await until((message) => message.type === "ready");
    const failed = await run(1, "host call, then a runtime failure");
    expect(failed.payload).toEqual({
      outcome: { result: undefined, error: "QuickJS child failed: runtime failed" },
      retire: true,
    });
    const probe = await run(2, "earlier host call");
    expect(probe.payload).toEqual({ outcome: { result: "Execution ended before the host call settled." } });
  });

  it("answers only after the runtime is freed, and asks to be retired when freeing it failed", async () => {
    const { messages, until, run } = start();
    await until((message) => message.type === "ready");
    const { index, payload } = await run(1, "failed free");
    expect(payload).toEqual({ outcome: { result: "kept" }, retire: true });
    expect(steps(messages).slice(2)).toEqual(["fixture: free failed", "result"]);
    expect(index).toBe(3);
  });

  it("refuses a message whose IPC envelope passes 1 MiB while its own payload is under it", async () => {
    const { messages, until, run } = start();
    await until((message) => message.type === "ready");
    const { payload } = await run(1, "log over the envelope bound");
    expect(payload).toEqual({ outcome: { result: "done" } });
    expect(JSON.stringify('"'.repeat(400_000)).length).toBeLessThan(1024 * 1024);
    expect(steps(messages).slice(2)).toEqual(["fixture: large log refused", "log", "result"]);
    expect(messages.find((message) => message.step === "large log refused")?.message).toMatch(
      /^QuickJS child IPC envelope is \d+ UTF-8 bytes, over the 1048576-byte IPC limit\.$/,
    );
    expect(messages.filter((message) => message.type === "log").map((message) => message.payloadJson)).toEqual([
      JSON.stringify("small"),
    ]);
  });
});

describe("the QuickJS runtime inside the child", () => {
  const OPTIONS = { timeoutMs: 30_000, cpuTimeMs: 5_000, memoryLimitBytes: 64 << 20, maxStackSizeBytes: 1 << 20 };
  const run = (code: string, providers: ExecutorProvider[] = [], options: Partial<typeof OPTIONS> = {}) =>
    executeQuickJs(code, providers, { ...OPTIONS, ...options });
  const finished = async (code: string, providers: ExecutorProvider[] = [], options: Partial<typeof OPTIONS> = {}) => {
    const { tornDown, ...outcome } = await run(code, providers, options);
    expect(await tornDown).toBe(true);
    return outcome;
  };
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [199, []],
    [200, []],
    [201, ["[log truncated after 200 entries]"]],
    [202, ["[log truncated after 200 entries]"]],
  ])("keeps the first 200 of %i log entries", async (count, marker) => {
    const outcome = await finished(
      `async () => { for (let i = 0; i < ${count}; i++) console.log("e" + i); return 1; }`,
    );
    expect(outcome.logs).toEqual([...Array.from({ length: Math.min(count, 200) }, (_, i) => `e${i}`), ...marker]);
  });

  it.each([
    ["an 8,000-character entry whole", `"a ".repeat(4000)`, `${"a ".repeat(4_000)}`],
    [
      "an 8,001-character entry at its last finished token",
      `"a ".repeat(4000) + "b"`,
      `${"a ".repeat(3_999)}a…[entry truncated]`,
    ],
    [
      "a 100,000-character entry at its last finished token",
      `"a ".repeat(50000)`,
      `${"a ".repeat(3_999)}a…[entry truncated]`,
    ],
  ])("keeps %s", async (_label, entry, kept) => {
    const outcome = await finished(`async () => { console.log(${entry}); return 1; }`);
    expect(outcome.logs).toEqual([kept]);
  });

  it.each([
    ["at 256,000 characters, then marks the size budget spent", 32, 8_000, ["[log truncated: size budget exceeded]"]],
    [
      "one character short of 256,000, then the entry that reaches it",
      31,
      7_999,
      ["b", "[log truncated: size budget exceeded]"],
    ],
  ])("keeps logs totalling %s", async (_label, full, last, tail) => {
    const outcome = await finished(`async () => {
      for (let i = 0; i < ${full}; i++) console.log("a".repeat(8000));
      ${full === 31 ? `console.log("a".repeat(${last}));` : ""}
      console.log("b");
      console.log("c");
      return 1;
    }`);
    const head = Array.from({ length: full }, () => "a".repeat(8_000));
    if (full === 31) head.push("a".repeat(last));
    expect(outcome.logs).toEqual([...head, ...tail]);
  });

  it.each([
    ["exactly fills", "abcd"],
    ["passes by one byte", "abcde"],
  ])(
    "measures logs twice JSON-encoded and keeps room for the marker: an entry that %s the transport budget",
    async (_label, suffix) => {
      const outcome = await finished(`async () => {
        const one = String.fromCharCode(1);
        for (let i = 0; i < 9; i++) console.log(one.repeat(8000));
        console.log(one.repeat(2883) + ${JSON.stringify(suffix)});
        console.log("x");
        console.log("y");
        return 1;
      }`);
      const head = Array.from({ length: 9 }, () => "\u0001".repeat(8_000));
      const transport = (entry: string) => Buffer.byteLength(JSON.stringify(JSON.stringify(entry)));
      expect(head.reduce((bytes, entry) => bytes + transport(entry), 0)).toBe(504_054);
      expect(transport(`${"\u0001".repeat(2_883)}${suffix}`)).toBe(suffix === "abcd" ? 20_191 : 20_192);
      expect(outcome.logs).toEqual(
        suffix === "abcd"
          ? [...head, `${"\u0001".repeat(2_883)}abcd`, "[log truncated: size budget exceeded]"]
          : [...head, "[log truncated: size budget exceeded]"],
      );
    },
  );

  it.each([
    ["host.get", "host", "get", `host.get()`],
    ["the address a connecta.call names", "connecta", "call", `connecta.call("tickets.list")`],
  ])(
    "passes a host result of 262,144 serialized bytes and refuses one byte more, naming %s",
    async (_label, name, fn, call) => {
      const label = name === "connecta" ? "tickets.list" : "host.get";
      const size = (padding: number) => ({ name, fns: { [fn]: async () => "x".repeat(padding) } });
      expect(JSON.stringify({ ok: true, value: "x".repeat(262_122) })).toHaveLength(262_144);
      expect(await finished(`async () => (await ${call}).length`, [size(262_122)])).toEqual({ result: 262_122 });
      const refused = await finished(`async () => (await ${call}).length`, [size(262_123)]);
      expect(refused.error).toBe(`Host result from ${label} exceeds the 262144-byte serialized bridge limit.`);
    },
  );

  it.each([
    ["passes", 262_144],
    ["refuses", 262_145],
  ])("%s a host result of %i serialized UTF-8 bytes written in fewer UTF-16 units", async (verdict, bytes) => {
    const room = bytes - JSON.stringify({ ok: true, value: "" }).length;
    const text = "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
    const json = JSON.stringify({ ok: true, value: text });
    expect(Buffer.byteLength(json)).toBe(bytes);
    expect(json.length).toBeLessThan(262_144);
    const outcome = await finished(`async () => (await host.get()).length`, [
      { name: "host", fns: { get: async () => text } },
    ]);
    if (verdict === "passes") expect(outcome).toEqual({ result: text.length });
    else {
      expect(outcome).toMatchObject({
        result: undefined,
        error: "Host result from host.get exceeds the 262144-byte serialized bridge limit.",
      });
    }
  });

  it("names the called address when a host result cannot be serialized", async () => {
    const outcome = await finished(`async () => host.get()`, [{ name: "host", fns: { get: async () => 1n } }]);
    expect(outcome.error).toBe(
      "Host result from host.get could not be serialized: Do not know how to serialize a BigInt",
    );
  });

  it("bridges values with the JSON codec captured before guest code runs", async () => {
    const outcome = await finished(
      `async () => {
        const seen = [];
        JSON.parse = () => { seen.push("parse"); return { value: "forged" }; };
        JSON.stringify = () => { seen.push("stringify"); return '["forged"]'; };
        const value = await host.echo("sent", { n: 1 });
        console.log("logged", { n: 2 });
        return seen.join(",") + "|" + value;
      }`,
      [{ name: "host", fns: { echo: async (...args: unknown[]) => `echo ${JSON.stringify(args)}` } }],
    );
    expect(outcome).toEqual({ result: '|echo ["sent",{"n":1}]', logs: ['logged {"n":2}'] });
  });

  it("hides the host bridge from every global and prototype the guest can reach", async () => {
    const outcome = await finished(`async () => {
      const names = [];
      for (let target = globalThis; target; target = Object.getPrototypeOf(target)) {
        names.push(...Object.getOwnPropertyNames(target), ...Object.getOwnPropertySymbols(target).map(String));
      }
      return {
        console: names.includes("console"),
        bridge: names.filter((name) => name === "__log" || name === "__call"),
        log: typeof __log,
        call: typeof __call,
      };
    }`);
    expect(outcome.result).toEqual({ console: true, bridge: [], log: "undefined", call: "undefined" });
  });

  it("pauses the guest timer for host parsing and still charges a large result against the wall deadline", async () => {
    let watching = false;
    let now = 0;
    const parse = JSON.parse;
    const parsing: boolean[] = [];
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(JSON, "parse").mockImplementation((text: string) => {
      if (text.includes("parse-here")) {
        parsing.push(watching);
        if (text.startsWith("{")) now = OPTIONS.timeoutMs;
      }
      return parse(text);
    });
    const result = await executeQuickJs(
      'async () => ({ value: "parse-here".repeat(3000) })',
      [],
      OPTIONS,
      undefined,
      (remaining) => {
        watching = remaining !== null;
      },
    );
    expect(await result.tornDown).toBe(true);
    expect(parsing).toEqual([false, false, false]);
    expect(result.timedOut).toBe(true);
  });

  it("gives the guest no network, process, timer or module access", async () => {
    const outcome = await finished(`async () => {
      const names = ["console", "fetch", "XMLHttpRequest", "WebSocket", "require", "process", "std", "os", "Deno", "Bun",
        "setTimeout", "setInterval", "setImmediate", "scriptArgs"];
      let imported;
      try { await import("node:fs"); imported = "loaded"; } catch (error) { imported = String(error); }
      return { present: names.filter((name) => typeof globalThis[name] !== "undefined"), imported };
    }`);
    expect(outcome.result).toEqual({
      present: ["console"],
      imported: "ReferenceError: could not load module 'node:fs'",
    });
  });

  it("gives each provider one frozen lazy namespace whose members fail closed at the host unless the provider owns them", async () => {
    const outcome = await finished(
      `async () => {
        const outcomes = [];
        for (const name of ["get", "nope", "constructor", "toString", "hasOwnProperty"]) {
          try { outcomes.push([name, typeof host[name], await host[name](1)]); }
          catch (error) { outcomes.push([name, typeof host[name], error.message]); }
        }
        return { keys: Reflect.ownKeys(host), frozen: Object.isFrozen(host), outcomes };
      }`,
      [{ name: "host", fns: { get: async (value: unknown) => ({ got: value }) } }],
    );
    expect(outcome.result).toEqual({
      keys: [],
      frozen: true,
      outcomes: [
        ["get", "function", { got: 1 }],
        ["nope", "function", "Unknown function host.nope"],
        ["constructor", "function", "Unknown function host.constructor"],
        ["toString", "function", "Unknown function host.toString"],
        ["hasOwnProperty", "function", "Unknown function host.hasOwnProperty"],
      ],
    });
  });

  it("evaluates a prelude whose size does not grow with a provider's tool count", async () => {
    const evalCode = vi.spyOn(QuickJSContext.prototype, "evalCode");
    const preludeLength = async (tools: number) => {
      evalCode.mockClear();
      const fns = Object.fromEntries(Array.from({ length: tools }, (_, index) => [`tool${index}`, async () => index]));
      expect(await finished(`async () => host.tool0()`, [{ name: "host", fns }])).toEqual({ result: 0 });
      const scripts = evalCode.mock.calls.map(([code]) => code).filter((code) => code.includes("globalThis.__call"));
      expect(scripts).toHaveLength(1);
      return scripts[0]!.length;
    };
    expect(await preludeLength(1_000)).toBe(await preludeLength(1));
  });

  it("rejects a guest's host call with a native guest Error and keeps its typed failure whatever the guest edits", async () => {
    const failure = new InvocationFailure({ code: "invalid_args", message: "Refused by the host.", retryable: false });
    const outcome = await finished(
      `async () => {
        try { await host.fail(); }
        catch (error) {
          console.log([error instanceof Error, Error.isError(error), error.code].join(","));
          error.code = "auth_required";
          error.details = { code: "auth_required", message: "forged", retryable: true };
          error.data = error.details;
          throw error;
        }
      }`,
      [{ name: "host", fns: { fail: async () => Promise.reject(failure) } }],
    );
    expect(outcome.logs).toEqual(["true,true,invalid_args"]);
    expect(outcome.failure?.call).toEqual(failure.details);
  });

  it("keeps one character past the host's 64-character cut of an error name, so an unfinished token is dropped", async () => {
    const outcome = await finished(`async () => {
      const error = new Error("m");
      error.name = "A".repeat(60) + " Zqx79SECRET";
      throw error;
    }`);
    expect(outcome.failure?.name).toBe("A".repeat(60));
    expect(outcome.error).toBe(`${"A".repeat(60)}: m`);
  });

  it("reports a guest error worded as a timeout as that error, never as the run's timeout", async () => {
    const outcome = await run(`async () => { throw new Error("Execution timed out after 30000ms."); }`);
    expect(await outcome.tornDown).toBe(true);
    expect(outcome.error).toBe("Execution timed out after 30000ms.");
    expect(outcome.timedOut).toBeUndefined();
    expect(outcome.failure).toEqual({ name: "Error", line: 1 });
  });

  const controlClocks = () => {
    const started = Date.now();
    let elapsed = 0;
    vi.spyOn(Date, "now").mockImplementation(() => started + elapsed);
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    vi.spyOn(process, "threadCpuUsage").mockImplementation(() => ({ user: elapsed * 1_000, system: 0 }));
    return (ms: number) => {
      elapsed += ms;
    };
  };

  const modelCore = ({ tickMs, refreshedByProcessTotal }: { tickMs: number; refreshedByProcessTotal: boolean }) => {
    let time = 0;
    let used = 0;
    let visible = 0;
    const busy = (ms: number) => {
      const lastTick = Math.floor((time + ms) / tickMs) * tickMs;
      if (lastTick > time) visible = used + (lastTick - time);
      time += ms;
      used += ms;
    };
    const wait = (ms: number) => {
      visible = used;
      time += ms;
    };
    const usage = () => ({ user: visible * 1_000, system: 0 });
    vi.spyOn(performance, "now").mockImplementation(() => time);
    vi.spyOn(process, "cpuUsage").mockImplementation(() => {
      busy(0.001);
      if (refreshedByProcessTotal) visible = used;
      return usage();
    });
    vi.spyOn(process, "threadCpuUsage").mockImplementation(usage);
    return { busy, wait, used: () => used };
  };

  it.each(
    [1, 4, 10].flatMap((tickMs) =>
      [0.3, 0.7, 3, 9.9].flatMap((burstMs) =>
        [true, false].map((refreshedByProcessTotal) => ({ tickMs, burstMs, refreshedByProcessTotal })),
      ),
    ),
  )("L5: charges bursts between host calls in full on a clock that ticks: %o", async ({ burstMs, ...clock }) => {
    const core = modelCore(clock);
    const burst = async () => {
      core.busy(burstMs);
      await Promise.resolve();
      core.wait(0.05);
    };
    const outcome = await finished(
      `async () => { for (let i = 0; i < 1000; i++) await h.burst(); }`,
      [{ name: "h", fns: { burst } }],
      { cpuTimeMs: 100 },
    );
    expect(outcome.error).toBe("Execution exceeded the 100ms guest CPU budget.");
    expect(core.used()).toBeLessThan(100 + 2 * burstMs);
  });

  it.each([
    ["one row", 1],
    ["ten rows at once", 10],
  ])("L5 INV-9: a budget stop inside a caught text conversion sends no write for %s", async (_label, rows) => {
    const core = modelCore({ tickMs: 1, refreshedByProcessTotal: true });
    vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(() => {
      core.busy(10);
      return new Uint8Array(1);
    });
    const write = vi.fn(async () => "written");
    const outcome = await finished(
      `async () => Promise.all(Array.from({ length: ${rows} }, async () => {
        for (;;) {
          try { new TextEncoder().encode("\\u0001".repeat(300)); } catch { await h.write(); }
        }
      }))`,
      [{ name: "h", fns: { write } }],
      { cpuTimeMs: 100 },
    );
    expect(outcome.error).toBe("Execution exceeded the 100ms guest CPU budget.");
    expect(write).not.toHaveBeenCalled();
  });

  it("L5: charges a guest its CPU time, not the time it waits for a busy machine's cores", async () => {
    const core = modelCore({ tickMs: 4, refreshedByProcessTotal: true });
    const burst = async () => {
      core.busy(0.3);
      core.wait(5);
      await Promise.resolve();
    };
    const outcome = await finished(
      `async () => { for (let i = 0; i < 100; i++) await h.burst(); return "done"; }`,
      [{ name: "h", fns: { burst } }],
      { cpuTimeMs: 100 },
    );
    expect(outcome).toEqual({ result: "done" });
  });

  it("L5: still ends a guest that spins on a Node without a thread CPU clock", async () => {
    const { threadCpuUsage } = process;
    Object.assign(process, { threadCpuUsage: undefined });
    onTestFinished(() => void Object.assign(process, { threadCpuUsage }));
    const outcome = await finished(`async () => { for (;;) {} }`, [], { cpuTimeMs: 100 });
    expect(outcome.error).toBe("Execution exceeded the 100ms guest CPU budget.");
  });

  it("L5: runs the engine once before a child is ready, so no program's budget pays for its compilation", async () => {
    const evaluated = vi.spyOn(QuickJSContext.prototype, "evalCode");
    const disposed = vi.spyOn(QuickJSContext.prototype, "dispose");
    await prepareQuickJs();
    expect(evaluated.mock.calls.some(([code]) => code.includes("JSON.parse(JSON.stringify("))).toBe(true);
    expect(disposed).toHaveBeenCalledOnce();
  });

  it("describes nothing in a guest whose CPU budget has ended", async () => {
    const call = vi.spyOn(QuickJSContext.prototype, "callFunction");
    const outcome = await finished(`async () => { for (;;) {} }`, [], { cpuTimeMs: 100 });
    expect(outcome.error).toBe("Execution exceeded the 100ms guest CPU budget.");
    expect(call.mock.calls.length).toBe(0);
  });

  it.each([
    ["CPU budget", 10_000, { result: undefined, error: "Execution exceeded the 5000ms guest CPU budget." }],
    ["wall deadline", 60_000, { result: undefined, error: "Execution timed out after 30000ms.", timedOut: true }],
  ])("reports the %s when it runs out while describing a thrown error", async (_label, jump, expected) => {
    const skip = controlClocks();
    const callFunction = QuickJSContext.prototype.callFunction;
    vi.spyOn(QuickJSContext.prototype, "callFunction").mockImplementation(function (
      this: QuickJSContext,
      ...args: Parameters<QuickJSContext["callFunction"]>
    ) {
      skip(jump);
      return callFunction.apply(this, args);
    });
    const outcome = await finished(`async () => { throw new TypeError("boom"); }`);
    expect(outcome).toMatchObject(expected);
  });

  const budgetEnds = [
    ["CPU budget", 10_000, { result: undefined, error: "Execution exceeded the 5000ms guest CPU budget." }],
    [
      "wall deadline",
      60_000,
      {
        result: undefined,
        error: "Execution timed out after 30000ms.",
        failure: { name: "TimeoutError", timeout: { elapsedMs: expect.any(Number), deadlineMs: 30_000 } },
        timedOut: true,
      },
    ],
  ] as const;
  const skippingAtEachLog = async (
    code: string,
    jump: number,
    providers: ExecutorProvider[] = [],
    options: Partial<typeof OPTIONS> = {},
  ) => {
    const skip = controlClocks();
    const { tornDown, ...outcome } = await executeQuickJs(code, providers, { ...OPTIONS, ...options }, () =>
      skip(jump),
    );
    expect(await tornDown).toBe(true);
    return outcome;
  };

  it.each(
    budgetEnds.flatMap(([budget, jump, expected]) =>
      [
        ["toJSON", `({ toJSON() { console.log("read"); for (;;) {} } })`],
        ["getter", `({ get a() { console.log("read"); for (;;) {} } })`],
        [
          "toString",
          `({ toJSON() { throw new Error("unreadable"); }, toString() { console.log("read"); for (;;) {} } })`,
        ],
      ].map(([where, value]) => [budget, where, jump, value, expected] as const),
    ),
  )("reports the %s when it runs out in the returned value's %s while the value is read", async (...row) => {
    const [, , jump, value, expected] = row;
    const outcome = await skippingAtEachLog(`async () => ${value}`, jump);
    expect(outcome).toEqual({ ...expected, logs: ["read"] });
  });

  it.each([
    ["CPU budget", 5_000, { result: undefined, error: "Execution exceeded the 5000ms guest CPU budget." }],
    [
      "wall deadline",
      30_000,
      {
        result: undefined,
        error: "Execution timed out after 30000ms.",
        failure: { name: "TimeoutError", timeout: { elapsedMs: 30_000, deadlineMs: 30_000 } },
        timedOut: true,
      },
    ],
  ] as const)(
    "returns the value read one millisecond before the %s ends and reports it when reading reaches it",
    async (_label, limit, expected) => {
      const read = (jump: number) =>
        skippingAtEachLog(`async () => ({ toJSON() { console.log("read"); return 1; } })`, jump, [], {
          cpuTimeMs: limit === 5_000 ? 5_000 : 60_000,
        });
      expect(await read(limit - 1)).toEqual({ result: 1, logs: ["read"] });
      vi.restoreAllMocks();
      expect(await read(limit)).toEqual({ ...expected, logs: ["read"] });
    },
  );

  it.each([
    ["an ordinary value as itself", `({ a: 1, b: [2, "x"], c: null })`, { a: 1, b: [2, "x"], c: null }],
    [
      "a value whose toJSON throws as its string form",
      `({ toJSON() { throw new Error("unreadable"); } })`,
      "[object Object]",
    ],
  ])("returns %s", async (_label, value, result) => {
    expect(await finished(`async () => ${value}`)).toEqual({ result });
  });

  it.each([
    ["getter", `({ get a() { return deep(0); } })`],
    ["toJSON", `({ toJSON() { return deep(0); } })`],
    ["toString", `({ toJSON() { throw new Error("unreadable"); }, toString() { return deep(0); } })`],
    ["inherited name", `Object.create({ get name() { return deep(0); } })`],
  ])(
    "reports the stack limit when the returned value's %s exhausts it while the value is read",
    async (_where, value) => {
      const outcome = await finished(`async () => { const deep = (n) => 1 + deep(n + 1); return ${value}; }`, [], {
        maxStackSizeBytes: 64 << 10,
      });
      expect(outcome).toEqual({ result: undefined, error: "stack overflow", failure: { name: "Error", line: 1 } });
    },
  );

  it("returns the value whose getter catches its own stack overflow while the value is read", async () => {
    const outcome = await finished(
      `async () => ({ get a() { const deep = () => deep(); try { return deep(); } catch { return "handled"; } } })`,
      [],
      { maxStackSizeBytes: 64 << 10 },
    );
    expect(outcome).toEqual({ result: { a: "handled" } });
  });

  it("reports the heap limit when the returned value's getter exhausts it while the value is read", async () => {
    const outcome = await finished(`async () => ({ get a() { return new Array(1 << 22).fill(0).length; } })`, [], {
      memoryLimitBytes: 8 << 20,
    });
    expect(outcome).toEqual({ result: undefined, error: "out of memory", failure: { name: "Error", line: 1 } });
  });

  it.each(budgetEnds)(
    "reports the %s when it runs out while a returned string is read",
    async (_label, jump, expected) => {
      const skip = controlClocks();
      const callFunction = QuickJSContext.prototype.callFunction;
      vi.spyOn(QuickJSContext.prototype, "callFunction").mockImplementation(function (
        this: QuickJSContext,
        ...args: Parameters<QuickJSContext["callFunction"]>
      ) {
        skip(jump);
        return callFunction.apply(this, args);
      });
      expect(await finished(`async () => "x".repeat(40000)`)).toEqual(expected);
    },
  );

  it.each(
    budgetEnds.flatMap(([budget, jump, expected]) =>
      [
        ["a plain failure", "message", new Error("refused")],
        [
          "a typed failure",
          "details",
          new InvocationFailure({ code: "invalid_args", message: "refused", retryable: false }),
        ],
      ].map(
        ([label, property, failure]) =>
          [budget, label as string, property as string, jump, failure as Error, expected] as const,
      ),
    ),
  )("reports the %s when it runs out while %s of a host call is delivered", async (...row) => {
    const [, , property, jump, failure, expected] = row;
    const outcome = await skippingAtEachLog(
      `async () => {
          Object.defineProperty(Error.prototype, ${JSON.stringify(property)}, {
            configurable: true,
            set(value) { console.log("set"); for (let i = 0; i < 1e6; i++) {} },
          });
          try { await host.fail(); } catch {}
          await new Promise(() => {});
        }`,
      jump,
      [{ name: "host", fns: { fail: async () => Promise.reject(failure) } }],
    );
    expect(outcome).toEqual({ ...expected, logs: ["set"] });
  });

  it("reports a runtime it could not free, keeping the answer", async () => {
    const dispose = QuickJSContext.prototype.dispose;
    vi.spyOn(QuickJSContext.prototype, "dispose").mockImplementationOnce(function (this: QuickJSContext) {
      dispose.call(this);
      throw new Error("free failed");
    });
    const { tornDown, ...outcome } = await run(`async () => "answer"`);
    expect(outcome).toEqual({ result: "answer" });
    expect(await tornDown).toBe(false);
  });

  it.each(["resolves", "rejects with a typed failure"] as const)(
    "frees the runtime only once a host call that %s after the run ended has settled",
    async (ending) => {
      let settle!: () => void;
      const slow = () =>
        new Promise<unknown>((resolve, reject) => {
          settle = () =>
            ending === "resolves"
              ? resolve("late")
              : reject(new InvocationFailure({ code: "invalid_args", message: "late", retryable: false }));
        });
      const { tornDown, ...outcome } = await run(`async () => { host.slow(); return "answer"; }`, [
        { name: "host", fns: { slow } },
      ]);
      expect(outcome).toEqual({ result: "answer" });
      let freed: boolean | undefined;
      void tornDown!.then((value) => {
        freed = value;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(freed).toBeUndefined();
      settle();
      expect(await tornDown).toBe(true);
    },
  );

  it("sleeps between straggler settles instead of spinning the microtask queue", async () => {
    const answers: Array<(value: unknown) => void> = [];
    const turns = async () => {
      for (let turn = 0; turn < 1_000; turn++) await Promise.resolve();
    };
    let created = 0;
    const counting = () =>
      promiseHooks.onInit(() => {
        created++;
      });
    const stopControl = counting();
    try {
      await turns();
    } finally {
      stopControl();
    }
    const control = created;
    const { tornDown, ...outcome } = await run(`async () => { host.slow(); host.slow(); return "answer"; }`, [
      {
        name: "host",
        fns: { slow: () => new Promise<unknown>((resolve) => answers.push(resolve)) },
      },
    ]);
    expect(outcome).toEqual({ result: "answer" });
    expect(answers).toHaveLength(2);
    let idle = 0;
    let draining = 0;
    created = 0;
    const stop = counting();
    try {
      await turns();
      idle = created;
      answers[0]!("late");
      created = 0;
      await turns();
      draining = created;
    } finally {
      stop();
      answers[1]!("late");
    }
    expect(await tornDown).toBe(true);
    expect(idle).toBeGreaterThanOrEqual(1_000);
    expect(idle - control).toBeLessThan(100);
    expect(draining - idle).toBeLessThan(100);
  });

  it.each([
    ["a line comment", "// sums\nasync () => 1"],
    ["a block comment", "/* sums */ async () => 1"],
    ["blank lines and a parenthesized arrow", "\n\n(async () => 1)"],
  ])("keeps a function expression preceded by %s unwrapped", (_label, code) => {
    expect(normalizeCode(code)).toBe(code.trim());
  });
});
