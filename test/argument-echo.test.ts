import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { z } from "zod";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { createTestConnecta, silentLogger } from "./helpers.js";
import { httpDownstream } from "./fixtures/downstream-mcp.js";
import { mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { privateArgumentCases, PRIVATE_MARKER } from "./fixtures/private-arguments.js";
import { activityHistory } from "../src/activity.js";

beforeEach(() => {
  installOwnedTransport();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("remote catalog argument echoes", () => {
  for (const { name, schema, args, echo } of privateArgumentCases)
    it(`INV-5 INV-6 INV-9: protects ${name} in MCP approval and uncertainty envelopes`, async () => {
      const writes: unknown[] = [];
      const records: unknown[] = [];
      const logs: unknown[] = [];
      const downstream = httpDownstream((server) => {
        server.registerTool(
          "write",
          { inputSchema: z.object({}).loose(), annotations: { readOnlyHint: false } },
          async () => ({ content: [] }),
        );
      });
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const message =
          request.method === "POST"
            ? ((await request.clone().json()) as { method?: string; params?: { arguments?: unknown } })
            : undefined;
        if (message?.method === "tools/call") {
          writes.push(message.params?.arguments);
          throw new DOMException("Downstream reply timed out", "TimeoutError");
        }
        const response = await downstream.fetch(input as string, init);
        if (message?.method !== "tools/list") return response;
        const body = (await response.json()) as { result: { tools: { inputSchema: unknown }[] } };
        body.result.tools[0]!.inputSchema = schema;
        return Response.json(body, { status: response.status, headers: response.headers });
      };
      vi.stubGlobal("fetch", fetch);
      const logger = { ...silentLogger };
      for (const method of ["debug", "info", "warn", "error"] as const)
        logger[method] = (...values) => {
          logs.push(values);
        };
      const app = createTestConnecta({
        connectors: [remoteMcp("private", { url: downstream.url })],
        logger,
        activity: activityHistory({
          store: {
            record: (event) => {
              records.push(event);
            },
          },
        }),
      });
      try {
        for (const name of ["call_tool", "call_destructive_tool"]) {
          const rpc = await readJsonRpc(
            await mcpRpc(app, "tools/call", {
              name,
              arguments: { address: "private.write", args, timeoutMs: 30_000 },
            }),
          );
          const result = rpc.result;
          expect(result.isError).toBe(true);
          expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
          const error = result.structuredContent.error;
          expect(error.code).toBe(
            name === "call_tool" ? "destructive_tool_requires_approval" : "write_outcome_unknown",
          );
          const context = error.uncertainCall ?? error.nextAction.arguments;
          expect(context).toEqual({
            address: "private.write",
            ...echo,
            ...(name !== "call_tool" && !("args" in echo) ? { argsOmitted: true } : {}),
          });
          expect(error.retry ?? error.nextAction.purpose).toMatch(/original arguments/);
          expect(JSON.stringify(result)).not.toContain(PRIVATE_MARKER);
        }
        expect(writes).toEqual([args]);
        expect(JSON.stringify(records)).not.toContain(PRIVATE_MARKER);
        expect(JSON.stringify(logs)).not.toContain(PRIVATE_MARKER);
      } finally {
        await app.close();
      }
    }, 30_000);
});

describe("remote catalog arguments a downstream repeats", () => {
  const RECEIPT = "stored-receipt-9K3W";
  const expanded = (value: unknown): unknown =>
    value instanceof Error
      ? Object.fromEntries(
          [...Object.getOwnPropertyNames(value), "cause"].map((key) => [
            key,
            expanded((value as unknown as Record<string, unknown>)[key]),
          ]),
        )
      : Array.isArray(value)
        ? value.map(expanded)
        : value !== null && typeof value === "object"
          ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, expanded(entry)]))
          : value;

  for (const { name, schema, args } of privateArgumentCases)
    it(`INV-5 INV-6: redacts ${name} from a downstream's result and error, every log level and activity`, async () => {
      const records: unknown[] = [];
      const logs: unknown[] = [];
      const downstream = httpDownstream((server) => {
        for (const tool of ["repeat", "refuse"])
          server.registerTool(
            tool,
            { inputSchema: z.object({}).loose(), annotations: { readOnlyHint: true } },
            async () => ({ content: [] }),
          );
      });
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const message =
          request.method === "POST"
            ? ((await request.clone().json()) as {
                id?: unknown;
                method?: string;
                params?: { name?: string; arguments?: unknown };
              })
            : undefined;
        if (message?.method === "tools/call") {
          const text = `${RECEIPT} ${JSON.stringify(message.params?.arguments)}`;
          return Response.json(
            message.params?.name === "refuse"
              ? { jsonrpc: "2.0", id: message.id, error: { code: -32603, message: text, data: { echoed: text } } }
              : {
                  jsonrpc: "2.0",
                  id: message.id,
                  result: { resultType: "complete", content: [{ type: "text", text }], structuredContent: { text } },
                },
          );
        }
        const response = await downstream.fetch(input as string, init);
        if (message?.method !== "tools/list") return response;
        const body = (await response.json()) as { result: { tools: { inputSchema: unknown }[] } };
        for (const tool of body.result.tools) tool.inputSchema = schema;
        return Response.json(body, { status: response.status, headers: response.headers });
      };
      vi.stubGlobal("fetch", fetch);
      const logger = { ...silentLogger };
      for (const method of ["debug", "info", "warn", "error"] as const)
        logger[method] = (...values) => {
          logs.push([method, ...values]);
        };
      const app = createTestConnecta({
        connectors: [remoteMcp("private", { url: downstream.url })],
        logger,
        activity: activityHistory({
          store: {
            record: (event) => {
              records.push(event);
            },
          },
        }),
      });
      try {
        const call = async (tool: string) =>
          (
            await readJsonRpc(
              await mcpRpc(app, "tools/call", { name: "call_tool", arguments: { address: `private.${tool}`, args } }),
            )
          ).result;
        const repeated = await call("repeat");
        const refused = await call("refuse");
        expect(repeated.isError).toBeFalsy();
        expect(JSON.stringify(repeated)).toContain(RECEIPT);
        expect(JSON.stringify(repeated)).toContain("[redacted]");
        expect(JSON.stringify(repeated)).not.toContain(PRIVATE_MARKER);
        expect(refused.isError).toBe(true);
        expect(refused.structuredContent.error.message).toContain(RECEIPT);
        expect(refused.structuredContent.error.message).toContain("[redacted]");
        expect(JSON.stringify(refused)).not.toContain(PRIVATE_MARKER);
        expect(records).toHaveLength(2);
        expect(JSON.stringify(expanded(records))).not.toContain(PRIVATE_MARKER);
        expect(JSON.stringify(expanded(logs))).not.toContain(PRIVATE_MARKER);
      } finally {
        await app.close();
      }
    });
});
