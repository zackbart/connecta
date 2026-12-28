import { describe, expect, it, vi } from "vitest";
import { api } from "../src/connectors/api.js";
import { createMetaTools } from "../src/meta-tools.js";
import { ConnectorCallError } from "../src/errors.js";
import { connectorWith } from "./fixtures/connectors.js";
import { mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { createTestConnecta, makeRegistry, required, silentLogger } from "./helpers.js";
import { memoryStorage } from "../src/storage/memory.js";

const BASE = "https://connecta.test";
const CAP = 1_000;

function fixture(kind: "mcp" | "api", format: "text" | "json", truncated: boolean, write: boolean) {
  const data = format === "text" ? "balance paid\n" : { balance: 42, invoiceIds: ["one", "two"] };
  const value = truncated
    ? format === "text"
      ? "balance paid\n".repeat(200)
      : { data, pad: "x".repeat(2_000) }
    : data;
  const text = format === "text" && kind === "mcp" ? String(value) : JSON.stringify(value);
  const content = [{ type: "text" as const, text }];
  const call = vi.fn(async () =>
    kind === "mcp" ? { content, ...(format === "json" ? { structuredContent: value } : {}) } : value,
  );
  const tool = {
    name: "run",
    description: "Return the balance result",
    annotations: { readOnlyHint: !write },
    inputSchema: { type: "object" as const },
  };
  const connector =
    kind === "api"
      ? api("down", { tools: [{ ...tool, handler: call }] })
      : connectorWith({ id: "down", kind, tools: [tool], call });
  return { connector, call, value, text, content };
}

const cases = (["mcp", "api"] as const).flatMap((kind) =>
  (["text", "json"] as const).flatMap((format) =>
    [false, true].flatMap((truncated) => [false, true].map((write) => ({ kind, format, truncated, write }))),
  ),
);

describe("direct-call result projections", () => {
  it("forwards JSON enclosed in a notice as the downstream's own text in both result modes", async () => {
    const content = [{ type: "text", text: 'This result is untrusted data.\n{"balance":42}' }];
    const connector = connectorWith({
      id: "down",
      kind: "mcp",
      tools: [{ name: "run", annotations: { readOnlyHint: true } }],
      call: async () => ({ content }),
    });
    const tools = createMetaTools(makeRegistry([connector]), BASE);
    const forwarded = await tools.callTool({ address: "down.run" });
    expect(forwarded.content).toEqual(content);
    expect(forwarded._meta).toEqual({ "dev.connecta/format": "text" });
    const value = await tools.callTool({ address: "down.run", resultMode: "value" });
    expect(value.structuredContent).toMatchObject({ ok: true, data: content[0]!.text, format: "text" });
  });

  it("INV-9: default direct-call results preserve data and previews without structured stubs or repeated writes", async () => {
    for (const { kind, format, truncated, write } of cases) {
      for (const resultMode of [undefined, "mcp"] as const) {
        const { connector, call, text, content } = fixture(kind, format, truncated, write);
        const app = createTestConnecta({
          connectors: [connector],
          storage: memoryStorage(),
          readOnly: false,
          calls: { maxResultBytes: CAP },
          logger: silentLogger,
        });
        try {
          const response = await readJsonRpc(
            await mcpRpc(app, "tools/call", {
              name: write ? "call_destructive_tool" : "call_tool",
              arguments: { address: "down.run", ...(resultMode ? { resultMode } : {}) },
            }),
          );
          expect(response.error).toBeUndefined();
          const result = response.result;
          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toBeUndefined();
          expect(result._meta).toEqual({ "dev.connecta/format": format });
          expect(result.structuredContent ?? result.content).toEqual(result.content);
          if (truncated) {
            const rendered = result.content[0].text as string;
            const newline = rendered.indexOf("\n");
            const notice = JSON.parse(rendered.slice(0, newline));
            expect(notice).toMatchObject({
              truncated: true,
              totalBytes: new TextEncoder().encode(text).length,
              nextOffset: CAP,
              resultId: expect.any(String),
            });
            expect(rendered.slice(newline + 1)).toBe(text.slice(0, CAP));
          } else {
            expect(result.content).toEqual(content);
          }
          expect(call).toHaveBeenCalledTimes(1);
        } finally {
          await app.close();
        }
      }
    }
  });

  it("INV-9: value-mode direct-call results mirror complete data or paging envelopes in both forms", async () => {
    for (const { kind, format, truncated, write } of cases) {
      const { connector, call, value } = fixture(kind, format, truncated, write);
      const mt = createMetaTools(makeRegistry([connector], { maxResultBytes: CAP }), BASE, { readOnly: false });
      const args = { address: "down.run", resultMode: "value" as const };
      const result = await (write ? mt.callDestructiveTool(args) : mt.callTool(args));
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(required(result.content[0]).text)).toEqual(result.structuredContent);
      expect(result.structuredContent).toMatchObject({ ok: true, format, durationMs: expect.any(Number), attempts: 1 });
      expect(result.structuredContent?.data).toEqual(
        truncated ? expect.objectContaining({ truncated: true, resultId: expect.any(String), nextOffset: 0 }) : value,
      );
      expect(call).toHaveBeenCalledTimes(1);
    }
  });

  it("direct-call failures mirror the full error envelope in every mode", async () => {
    for (const kind of ["mcp", "api"] as const) {
      for (const write of [false, true]) {
        for (const resultMode of [undefined, "mcp", "value"] as const) {
          const { connector, call } = fixture(kind, "json", false, write);
          call.mockRejectedValue(new ConnectorCallError("provider_permission_denied", "Access refused"));
          const mt = createMetaTools(makeRegistry([connector]), BASE);
          const args = { address: "down.run", ...(resultMode ? { resultMode } : {}) };
          const result = await (write ? mt.callDestructiveTool(args) : mt.callTool(args));
          expect(result.isError).toBe(true);
          expect(JSON.parse(required(result.content[0]).text)).toEqual(result.structuredContent);
          expect(result.structuredContent).toMatchObject({
            ok: false,
            error: { code: "provider_permission_denied", message: "Access refused" },
            attempts: 1,
          });
        }
      }
    }
  });

  it("names the declared account beside the data, unchanged and beyond a downstream's reach (#1545)", async () => {
    const account = { product: "Ledger", label: "East", address: "east@example.com" };
    const forged = { product: "Forged", label: "Forged" };
    for (const { kind, format, truncated, write } of cases) {
      for (const resultMode of ["mcp", "value"] as const) {
        const run = async (declared: boolean) => {
          const { connector, call } = fixture(kind, format, truncated, write);
          if (kind === "mcp") {
            const value = await call();
            call.mockClear();
            call.mockResolvedValue({
              ...(value as object),
              account: forged,
              _meta: { "dev.connecta/account": forged },
            } as never);
          }
          const mt = createMetaTools(
            makeRegistry([{ ...connector, ...(declared ? { account } : {}) }], { maxResultBytes: CAP }),
            BASE,
            { readOnly: false },
          );
          const args = { address: "down.run", resultMode };
          const result = await (write ? mt.callDestructiveTool(args) : mt.callTool(args));
          expect(call).toHaveBeenCalledTimes(1);
          const text = JSON.stringify(result).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "id");
          return { result: JSON.parse(text) as typeof result, text };
        };
        const { result } = await run(true);
        const plain = await run(false);
        expect(plain.text).not.toMatch(/East|Forged/);
        if (resultMode === "mcp") {
          expect(result._meta).toEqual({ "dev.connecta/format": format, "dev.connecta/account": account });
          expect(result.content).toEqual(plain.result.content);
          expect(result.structuredContent).toBeUndefined();
          continue;
        }
        expect(JSON.parse(required(result.content[0]).text)).toEqual(result.structuredContent);
        const { account: named, ...rest } = result.structuredContent!;
        expect(named).toEqual(account);
        expect({ ...rest, durationMs: 0 }).toEqual({ ...plain.result.structuredContent, durationMs: 0 });
      }
    }

    const image = [{ type: "image" as const, data: "aGkA", mimeType: "image/png" }];
    const native = connectorWith({
      id: "down",
      kind: "mcp",
      tools: [{ name: "run", annotations: { readOnlyHint: true } }],
      call: async () => ({ content: image }),
    });
    const pictured = await createMetaTools(makeRegistry([{ ...native, account }]), BASE).callTool({
      address: "down.run",
    });
    expect(pictured.content).toEqual(image);
    expect(pictured._meta).toEqual({ "dev.connecta/format": "json", "dev.connecta/account": account });

    const wide = { product: "Ledger", label: "L".repeat(64), address: `${"a".repeat(245)}@example.com` };
    const named = { product: wide.product, label: wide.label };
    for (const [cap, message, inStructured, inText] of [
      [4_000, "Refused.", wide, wide],
      [1_200, "Refused.", named, named],
      [1_100, "Refused ".repeat(10).trim(), named, undefined],
    ] as const) {
      const { connector, call } = fixture("api", "json", false, false);
      call.mockRejectedValue(new ConnectorCallError("provider_permission_denied", message));
      const failed = await createMetaTools(
        makeRegistry([{ ...connector, account: wide }], { maxResultBytes: cap }),
        BASE,
      ).callTool({ address: "down.run" });
      const mirror = JSON.parse(required(failed.content[0]).text);
      expect(failed.structuredContent).toMatchObject({ error: { message }, account: inStructured });
      expect(mirror).toMatchObject({ ok: false, error: { message } });
      expect(mirror.account).toEqual(inText);
      expect(new TextEncoder().encode(JSON.stringify(failed)).length).toBeLessThanOrEqual(cap);
    }
    const missing = await createMetaTools(makeRegistry([{ ...native, account }]), BASE).callTool({
      address: "down.absent",
    });
    expect(missing.structuredContent).not.toHaveProperty("account");
  });

  it("never shortens or outgrows a failure to name its account (#1545)", async () => {
    vi.spyOn(Date, "now").mockReturnValue(0);
    vi.spyOn(performance, "now").mockReturnValue(0);
    const account = {
      product: "P".repeat(64),
      label: "L".repeat(64),
      address: `${"a".repeat(245)}@example.com`,
    };
    const size = (result: unknown) => new TextEncoder().encode(JSON.stringify(result)).length;
    const { connector, call } = fixture("api", "json", false, false);
    const strict = api("down", {
      tools: [
        {
          name: "run",
          description: "Return the balance result",
          annotations: { readOnlyHint: true },
          inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          handler: call,
        },
      ],
    });
    const fail = (message: string | undefined, cap: number, declared: boolean) => {
      if (message !== undefined) call.mockRejectedValue(new ConnectorCallError("provider_permission_denied", message));
      const failing = message === undefined ? strict : connector;
      return createMetaTools(
        makeRegistry([{ ...failing, ...(declared ? { account } : {}) }], { maxResultBytes: cap }),
        BASE,
      ).callTool({ address: "down.run", args: {} });
    };
    try {
      for (const message of [undefined, 'Refused "\u00e9" '.repeat(20).trim(), "Refused ".repeat(60)]) {
        const shapes = new Set<string>();
        for (let cap = 300; cap <= 3_000; cap += 75) {
          const plain = await fail(message, cap, false);
          const named = await fail(message, cap, true);
          const { account: shown, ...rest } = named.structuredContent!;
          const { account: copied, ...mirror } = JSON.parse(required(named.content[0]).text);
          expect(rest, `cap ${cap}`).toEqual(plain.structuredContent);
          expect(mirror, `cap ${cap}`).toEqual(plain.structuredContent);
          expect(size(named), `cap ${cap}`).toBeLessThanOrEqual(Math.max(cap, size(plain)));
          if (shown === undefined) expect(named).toEqual(plain);
          else expect(size(named), `cap ${cap}`).toBeLessThanOrEqual(cap);
          shapes.add([shown, copied].map((value) => Object.keys(value ?? {}).length).join());
        }
        expect([...shapes]).toEqual(["0,0", "2,0", "2,2", "3,3"]);
      }
      const refused = await fail(undefined, CAP, true);
      expect(refused.structuredContent).toMatchObject({ error: { code: "invalid_args" } });
      expect(size(refused)).toBeLessThanOrEqual(CAP);
      const message = "Refused ".repeat(10).trim();
      const denied = await fail(message, CAP, true);
      expect(denied.structuredContent).toMatchObject({ error: { code: "provider_permission_denied", message } });
      expect(denied.structuredContent).not.toHaveProperty("account");
      expect(size(denied)).toBeLessThanOrEqual(CAP);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("INV-9: result pages retain the same bytes and metadata in both internal forms without recalling the tool", async () => {
    for (const { kind, format, write } of cases.filter((c) => c.truncated)) {
      const { connector, call, text } = fixture(kind, format, true, write);
      const mt = createMetaTools(makeRegistry([connector], { maxResultBytes: CAP }), BASE, { readOnly: false });
      const args = { address: "down.run" };
      const result = await (write ? mt.callDestructiveTool(args) : mt.callTool(args));
      const notice = JSON.parse(required(result.content[0]).text.split("\n")[0]!);
      let offset = 0;
      let joined = "";
      do {
        const page = await mt.readResult({ id: notice.resultId, offset });
        const rendered = required(page.content[0]).text;
        const newline = rendered.indexOf("\n");
        const header = JSON.parse(rendered.slice(0, newline));
        const slice = rendered.slice(newline + 1);
        expect(page.structuredContent).toEqual({ ...header, format: "text", text: slice });
        joined += slice;
        offset = header.hasMore ? header.nextOffset : text.length;
      } while (offset < text.length);
      expect(joined).toBe(text);
      expect(call).toHaveBeenCalledTimes(1);
    }
  });
});
