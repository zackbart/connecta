import { describe, expect, it, vi } from "vitest";
import {
  buildSandboxProviders,
  createExecuteTool,
  EmitCollector,
  EXECUTE_MAX_EMITTED_BLOCKS,
  EXECUTE_MAX_EMITTED_BYTES,
} from "../src/execute.js";
import { SentSecrets } from "../src/sent-secrets.js";
import type { Executor } from "../src/types.js";
import { scriptedExecutor } from "./fixtures/misc.js";
import { calcConnector, makeRegistry, required, silentLogger } from "./helpers.js";

const BASE = "https://connecta.test";

function emitHandler(executor: Executor, config: Parameters<typeof createExecuteTool>[5] = {}) {
  return createExecuteTool(makeRegistry([calcConnector]), BASE, executor, silentLogger, undefined, config);
}

describe("native presentation retention", () => {
  async function provider(
    raw: unknown,
    sink = new EmitCollector(EXECUTE_MAX_EMITTED_BYTES, EXECUTE_MAX_EMITTED_BLOCKS),
    sentSecrets?: SentSecrets,
  ) {
    const providers = await buildSandboxProviders(
      makeRegistry([
        {
          id: "native",
          kind: "mcp",
          async listTools() {
            return [{ name: "read", annotations: { readOnlyHint: true } }];
          },
          async callTool() {
            return raw;
          },
        },
      ]),
      BASE,
      silentLogger,
      undefined,
      { emitCollector: sink, ...(sentSecrets ? { sentSecrets } : {}) },
    );
    return required(providers.find((p) => p.name === "connecta")).fns;
  }

  it("INV-3 INV-7: oversized structured data pages without visiting or cloning a million metadata objects", async () => {
    const items = Array.from({ length: 1_000_000 }, () => ({}));
    let visits = 0;
    const raw = {
      content: [
        {
          type: "resource_link",
          uri: "asset://metadata",
          name: "metadata",
          get _meta() {
            visits++;
            return { items };
          },
        },
      ],
      structuredContent: { pad: "p".repeat(1_100_000) },
    };
    const fns = await provider(raw);
    const clone = vi.spyOn(globalThis, "structuredClone");
    try {
      const result = await required(fns.call)("native.read");
      expect(result).toMatchObject({ format: "paged", totalBytes: 1_100_010, resultId: expect.any(String) });
      expect(visits).toBe(0);
      expect(clone.mock.calls.some(([input]) => input === raw || input === raw.content || input === items)).toBe(false);
    } finally {
      clone.mockRestore();
    }
  });

  it.each([false, true])(
    "INV-3: cyclic custom-connector presentation is refused cleanly with structured data %s",
    async (structured) => {
      const meta: Record<string, unknown> = {};
      meta.self = meta;
      const sink = new EmitCollector(10_000, 10);
      const fns = await provider(
        {
          content: [{ type: "resource_link", uri: "asset://cycle", name: "cycle", _meta: meta }],
          ...(structured ? { structuredContent: { ok: true } } : {}),
        },
        sink,
      );
      const result = await required(fns.call)("native.read");
      if (structured)
        expect(result).toMatchObject({
          value: { data: { ok: true }, format: "json" },
          native: { value: { format: "paged", truncated: true } },
        });
      else expect(result).toMatchObject({ format: "paged", truncated: true });
      const notice = structured
        ? (result as { native: { value: Record<string, unknown> } }).native.value
        : (result as Record<string, unknown>);
      expect(notice).not.toHaveProperty("resultId");
      expect(notice.hint).toContain("acyclic JSON");
      expect(sink.blocks).toEqual([]);
      await expect(required(fns.emit)({ ref: "forged" })).rejects.toThrow();
    },
  );

  it("INV-3 INV-5: redacted native snapshots preserve metadata within retention and emission budgets", async () => {
    const secrets = new SentSecrets();
    const secret = "credential".repeat(100);
    secrets.add(secret);
    const sink = new EmitCollector(EXECUTE_MAX_EMITTED_BYTES, EXECUTE_MAX_EMITTED_BLOCKS);
    const fns = await provider(
      {
        content: [
          { type: "resource_link", uri: "asset://redacted", name: "redacted", _meta: { pad: secret.repeat(1100) } },
        ],
        structuredContent: { ok: true },
      },
      sink,
      secrets,
    );
    const result = (await required(fns.call)("native.read")) as {
      native: { ref: string; value: Record<string, unknown> };
    };
    expect(result).toMatchObject({ native: { ref: expect.any(String), value: { format: "json" } } });
    await required(fns.emit)({ ref: result.native.ref });
    expect(sink.blocks).toEqual([
      { type: "resource_link", uri: "asset://redacted", name: "redacted", _meta: { pad: "[redacted]" } },
    ]);
  });

  it.each(["nodes", "depth", "bytes", "escaped bytes"])(
    "INV-3: native %s bounds refuse presentation while preserving structured data",
    async (bound) => {
      let meta: unknown =
        bound === "nodes" ? Array.from({ length: 40_000 }, () => ({})) : "x".repeat(EXECUTE_MAX_EMITTED_BYTES + 1);
      if (bound === "escaped bytes") meta = "\u0000".repeat(700_000);
      if (bound === "depth") {
        meta = {};
        for (let i = 0; i < 65; i++) meta = { nested: meta };
      }
      const fns = await provider({
        content: [{ type: "resource_link", uri: "asset://bounded", name: "bounded", _meta: { meta } }],
        structuredContent: { ok: true },
      });
      expect(await required(fns.call)("native.read")).toMatchObject({
        value: { data: { ok: true }, format: "json" },
        native: { value: { format: "paged", truncated: true } },
      });
    },
  );
});

describe("EmitCollector validation (M1)", () => {
  const collector = () => new EmitCollector(10_000, 10);

  it("INV-3: rejects every invalid shape and accepts nothing", () => {
    const invalid: Array<[unknown, string]> = [
      ["bare", "content block"],
      [null, "content block"],
      [[{ type: "text", text: "x" }], "content block"],
      [{ type: "resource_link", uri: "https://x" }, '"text", "image", and "audio"'],
      [{ type: "resource", resource: {} }, '"text", "image", and "audio"'],
      [{ type: "text" }, '"text" must be a string'],
      [{ type: "image", data: "aGk=" }, '"mimeType" must be a string'],
      [{ type: "image", data: 7, mimeType: "image/png" }, '"data" must be a string'],
      [{ type: "text", text: "x", annotations: {} }, "annotations"],
      [{ type: "text", text: "x", _meta: {} }, "_meta"],
      [{ type: "audio", data: "aGk=", mimeType: "audio/wav", extra: 1 }, '"extra"'],
    ];
    for (const [block, fragment] of invalid) {
      const sink = collector();
      expect(() => sink.accept(block), JSON.stringify(block)).toThrowError(
        new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      );
      expect(sink.blocks).toHaveLength(0);
    }
  });

  it.each([
    "",
    "%%%invalid%%",
    "aGk",
    "aGk=\n",
    "a Gk=",
    "aGk===",
    "-_==",
    "AB==",
    "AAF=",
    "data:image/png;base64,aGk=",
  ])("INV-3: rejects malformed image base64 %j before collection", (data) => {
    const sink = collector();
    expect(() => sink.accept({ type: "image", data, mimeType: "image/png" })).toThrow(/strict base64/);
    expect(sink.blocks).toEqual([]);
    expect(sink.bytes).toBe(0);
  });

  it.each(["text/html", "image/svg+xml", "image/jpg", "IMAGE/PNG"])(
    "INV-3: refuses unsupported image MIME %s",
    (mimeType) => {
      const sink = collector();
      expect(() => sink.accept({ type: "image", data: "aGk=", mimeType })).toThrow(/image mimeType/);
      expect(sink.blocks).toEqual([]);
    },
  );

  it("accepts exactly the three block shapes", () => {
    const sink = collector();
    sink.accept({ type: "text", text: "t" });
    sink.accept({ type: "image", data: "aGk=", mimeType: "image/png" });
    sink.accept({ type: "audio", data: "aGk=", mimeType: "audio/wav" });
    expect(sink.blocks).toHaveLength(3);
    expect(sink.bytes).toBeGreaterThan(0);
  });
});

describe("EmitCollector budgets (M5)", () => {
  it("INV-3: native batches obey the block budget atomically", () => {
    const sink = new EmitCollector(10_000, 2);
    sink.accept({ type: "text", text: "prior" });
    const previousBytes = sink.bytes;
    expect(() =>
      sink.acceptNative([
        { type: "image", data: "aGk=", mimeType: "image/png" },
        { type: "resource_link", uri: "asset://badge", name: "badge" },
      ]),
    ).toThrow(/block-count budget exceeded/);
    expect(sink.blocks).toEqual([{ type: "text", text: "prior" }]);
    expect(sink.bytes).toBe(previousBytes);
  });
});

describe("createExecuteTool delivery (M2, M3, M4, M10)", () => {
  it("appends emitted blocks after the envelope, in order", async () => {
    const handler = emitHandler(
      scriptedExecutor(async (fns) => {
        await required(fns.emit)({ type: "text", text: "caption" });
        await required(fns.emit)({
          type: "image",
          data: "aGVsbG8=",
          mimeType: "image/png",
        });
        return { ok: true };
      }),
    );
    const out = await handler({ code: "ignored" });
    expect(out.isError).toBeUndefined();
    expect(out.content).toHaveLength(3);
    const envelope = JSON.parse(required(out.content[0]).text ?? "");
    expect(envelope).toEqual({
      result: { ok: true },
      emitted: 2,
      hostCalls: { attempted: 0, admitted: 0, succeeded: 0, failed: 0 },
    });
    expect(out.structuredContent).toEqual({
      result: { ok: true },
      emitted: 2,
      hostCalls: { attempted: 0, admitted: 0, succeeded: 0, failed: 0 },
    });
    expect(out.content[1]).toEqual({ type: "text", text: "caption" });
    expect(out.content[2]).toEqual({
      type: "image",
      data: "aGVsbG8=",
      mimeType: "image/png",
    });
  });

  it("counts emitted text against the return's share of the result limit", async () => {
    const returned = "r".repeat(3_000);
    const run = (emitting: boolean) =>
      emitHandler(
        scriptedExecutor(async (fns) => {
          if (emitting) await required(fns.emit)({ type: "text", text: "e".repeat(2_000) });
          return returned;
        }),
        { maxResultChars: 4_000 },
      )({ code: "ignored" });
    expect((await run(false)).structuredContent?.result).toBe(returned);
    const shared = await run(true);
    expect(shared.isError).toBeUndefined();
    expect(shared.structuredContent?.result).not.toBe(returned);
    expect(JSON.stringify(shared.structuredContent?.result)).not.toContain(returned);
  });

  it("adds emission figures to diagnostics only for a run that emitted", async () => {
    const run = (emitting: boolean) =>
      emitHandler(
        scriptedExecutor(async (fns) => {
          if (emitting) await required(fns.emit)({ type: "text", text: "caption" });
          return "done";
        }),
      )({ code: "ignored", diagnostics: true });
    expect(JSON.stringify((await run(false)).structuredContent)).not.toContain('"emitted"');
    expect(JSON.stringify((await run(true)).structuredContent?.diagnostics)).toContain('"emitted"');
  });

  it("never collects the emit its attempt cap refused", async () => {
    const run = (attempts: (emit: (block: unknown) => Promise<unknown>) => Promise<void>) =>
      emitHandler(
        scriptedExecutor(async (fns) => {
          const emit = required(fns.emit);
          await attempts(async (block) => Promise.resolve(emit(block)).catch(() => {}));
          return "must not be returned";
        }),
      )({ code: "ignored" }).then((out) => required(out.structuredContent));
    const valid = { type: "text", text: "a collected block" };
    const invalid = "not a block";

    const capped = await run(async (emit) => {
      for (let attempt = 0; attempt < 100_000; attempt++) await emit(invalid);
    });
    const cap = Number(/\((\d+) attempts maximum\)/.exec(String((capped.error as { message: string }).message))?.[1]);
    expect(cap).toBeGreaterThan(1);
    expect(capped).not.toHaveProperty("emittedDiscarded");

    const collectedFirst = await run(async (emit) => {
      await emit(valid);
      for (let attempt = 1; attempt <= cap; attempt++) await emit(invalid);
    });
    expect(collectedFirst).toMatchObject({ error: { code: "budget_exceeded" }, emittedDiscarded: 1 });

    const refusedLast = await run(async (emit) => {
      for (let attempt = 0; attempt < cap; attempt++) await emit(invalid);
      void emit(valid);
    });
    expect(refusedLast).toMatchObject({ error: { code: "budget_exceeded" } });
    expect(refusedLast).not.toHaveProperty("emittedDiscarded");
  });

  it("discards blocks on failure and says so, structured and plain", async () => {
    const failing = scriptedExecutor(async (fns) => {
      await required(fns.emit)({ type: "text", text: "doomed" });
      throw new Error("after emitting");
    });
    const plain = await emitHandler(failing)({ code: "ignored" });
    expect(plain.isError).toBe(true);
    expect(plain.content).toHaveLength(1);
    const plainText = required(plain.content[0]).text ?? "";
    expect(plainText).toContain("after emitting");
    expect(JSON.parse(plainText)).toMatchObject({ emittedDiscarded: 1 });
    expect(plainText).not.toContain("doomed");

    const structured = await emitHandler(failing)({
      code: "ignored",
      diagnostics: true,
    });
    expect(structured.isError).toBe(true);
    const envelope = JSON.parse(required(structured.content[0]).text ?? "");
    expect(envelope.emittedDiscarded).toBe(1);
    expect(envelope.error.code).toBe("program_error");
  });
});
