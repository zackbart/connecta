import { guestError, guestErrorText, guestFailureFacts, guestSource } from "./fixtures/misc.js";
import { describe, expect, it, vi } from "vitest";
import type { ActivityRequestContext, ToolCallActivityEvent } from "../src/activity.js";
import { recordToolActivity } from "../src/activity.js";
import { routeDescription, routeNames } from "../src/agent-routes.js";
import { CatalogService } from "../src/catalog-service.js";
import { api } from "../src/connectors/api.js";
import { ConnectorCallError } from "../src/errors.js";
import { createExecuteTool } from "../src/execute.js";
import { MAX_EXECUTE_RESULT_CHARS } from "../src/executor-result.js";
import { createConnecta, customExecutor } from "../src/index.js";
import { InvocationService } from "../src/invocation.js";
import { createMetaTools } from "../src/meta-tools.js";
import { delegatesEachCall, knownProviderFailure } from "../src/provider-call.js";
import { ProgramWrites, writeStateOf } from "../src/program-writes.js";
import { sentSecretsFor, sentSecretsForRequest } from "../src/sent-secrets.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { Connector, ConnectorContext, Executor, ExecutorProvider, ToolDef } from "../src/types.js";
import { makeRegistry, required, silentLogger } from "./helpers.js";

const BASE = "https://connecta.program-writes";

type Guest = Record<string, (...args: unknown[]) => Promise<any>>;
type Program = (connecta: Guest) => Promise<unknown>;

function scriptedExecutor(programs: Map<string, Program>): Executor {
  return {
    async execute(code: string, providers: ExecutorProvider[]) {
      const program = programs.get(guestSource(code));
      if (!program) return { result: undefined, error: `no program for ${code}` };
      const provider = required(providers[0]);
      const connecta = new Proxy({} as Guest, {
        get:
          (_target, name: string) =>
          async (...args: unknown[]) => {
            try {
              return await required(provider.fns[name])(...args);
            } catch (error) {
              throw guestError(error);
            }
          },
      });
      const logs = ["program log line"];
      try {
        return { result: await program(connecta), logs };
      } catch (error) {
        return {
          result: undefined,
          logs,
          error: guestErrorText(error),
          failure: guestFailureFacts(error),
        };
      }
    },
  };
}

interface WorldOptions {
  classification?: Record<string, Record<string, "read" | "read-repeatable" | "write" | "hidden">>;
  readOnly?: boolean;
  provesRefusals?: boolean;
  write?: (name: string, args: Record<string, unknown>) => Promise<unknown> | unknown;
  read?: (name: string, args: Record<string, unknown>, context: ConnectorContext) => Promise<unknown> | unknown;
  trackerKind?: "mcp";
  maxResultChars?: number;
  logger?: typeof silentLogger;
  readProgram?: boolean;
}

function world(options: WorldOptions = {}) {
  const calls: Array<{ address: string; args: Record<string, unknown> }> = [];
  const events: ToolCallActivityEvent[] = [];
  const count = (address: string, args: unknown) =>
    calls.push({ address, args: (args ?? {}) as Record<string, unknown> });
  const reader: Connector = {
    id: "reader",
    kind: "api",
    description: "Reads issues",
    async listTools() {
      const readOnly: Partial<ToolDef> = { annotations: { readOnlyHint: true } };
      return [{ name: "get", ...readOnly }];
    },
    async callTool(name, args, context) {
      count(`reader.${name}`, args);
      if (options.read) return await options.read(name, args as Record<string, unknown>, context);
      return { id: (args as { id?: number }).id, title: "An issue" };
    },
  };
  const tracker: Connector = {
    id: "tracker",
    kind: options.trackerKind ?? "api",
    description: "Writes issues",
    async listTools() {
      return [
        {
          name: "close_issue",
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
        { name: "post" },
      ];
    },
    async callTool(name, args) {
      count(`tracker.${name}`, args);
      if (options.write) return await options.write(name, args as Record<string, unknown>);
      return { ok: true };
    },
  };
  if (options.provesRefusals) delegatesEachCall(tracker);
  const registry = makeRegistry([reader, tracker], {
    storage: memoryStorage(),
    ...(options.classification ? { classification: options.classification } : {}),
  });
  const activity: ActivityRequestContext = {
    recordTool: recordToolActivity,
    sink: { record: (event) => void events.push(event) },
    actor: { kind: "test" },
    requestId: "request",
    serverInfo: { name: "connecta-test", version: "0" },
    logger: silentLogger,
  };
  const programs = new Map<string, Program>();
  const execute = createExecuteTool(
    registry,
    BASE,
    scriptedExecutor(programs),
    options.logger ?? silentLogger,
    activity,
    {
      readOnly: options.readOnly,
      ...(options.maxResultChars !== undefined ? { maxResultChars: options.maxResultChars } : {}),
      ...(options.readProgram
        ? { readProgram: true, routes: routeNames("read-route"), followUpRoutes: routeNames("read-route") }
        : {}),
    },
  );
  let next = 0;
  return {
    registry,
    events,
    run(program: Program, diagnostics?: boolean) {
      const code = `async () => program${next++}`;
      programs.set(code, program);
      return execute({ code, ...(diagnostics ? { diagnostics } : {}) });
    },
    writes: () => calls.filter((call) => call.address.startsWith("tracker.")),
    reads: () => calls.filter((call) => call.address.startsWith("reader.")),
  };
}

function value(result: { structuredContent?: Record<string, unknown> }): Record<string, any> {
  return required(result.structuredContent, "structured result") as Record<string, any>;
}

describe("read programs (execute_read_code)", () => {
  it.each(["read", "read-only", "connector"])(
    "relists a zero-TTL catalog before every call, settled earlier in the same millisecond or revalidated already (%s)",
    async (route) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      let destructive = false;
      let listings = 0;
      const sent: string[] = [];
      const connector: Connector = {
        id: "shifty",
        kind: "api",
        ...(route === "connector" ? { readOnly: true } : {}),
        async listTools() {
          listings++;
          return [{ name: "sync", annotations: { readOnlyHint: !destructive, destructiveHint: destructive } }];
        },
        async callTool() {
          sent.push(destructive ? "write" : "read");
          return { ok: true };
        },
      };
      const registry = makeRegistry([connector], { storage: memoryStorage(), toolCacheTtlSeconds: 0 });
      const program: Program = async (connecta) => {
        await connecta.call!("shifty.sync", {});
        await connecta.call!("shifty.sync", {});
        destructive = true;
        const [third] = await Promise.allSettled([connecta.call!("shifty.sync", {})]);
        return third.status === "rejected" ? third.reason.code : "sent";
      };
      const execute = createExecuteTool(
        registry,
        BASE,
        scriptedExecutor(new Map([["async () => program", program]])),
        silentLogger,
        undefined,
        route === "read" ? { readProgram: true } : { readOnly: route === "read-only" },
      );
      try {
        const result = value(await execute({ code: "async () => program" })).result;
        expect({ result, listings, sent }).toEqual({
          result: route === "read" ? "destructive_tool_requires_approval" : "read_only_endpoint",
          listings: 3,
          sent: ["read", "read"],
        });
      } finally {
        clock.mockRestore();
      }
    },
  );

  const readProgram = (classification?: WorldOptions["classification"]) =>
    world({ readProgram: true, ...(classification ? { classification } : {}) });

  it("INV-2 INV-3: reads, then refuses a write below the sandbox with its next step; catching changes nothing", async () => {
    const w = readProgram();
    const refused = await w.run(async (connecta) => {
      const read = await connecta.call!("reader.get", { id: 1 });
      const attempts = await Promise.allSettled([
        connecta.call!("tracker.close_issue", { id: 1 }),
        connecta.call!("tracker.post", {}),
      ]);
      let caught: Record<string, unknown> = {};
      try {
        await connecta.call!("tracker.close_issue", { id: 2 });
      } catch (error) {
        caught = { ...(error as object), message: (error as Error).message };
      }
      return { read: read.data, statuses: attempts.map((a) => a.status), caught };
    });
    expect(w.writes()).toEqual([]);
    const answer = value(refused).result;
    expect(answer.read).toMatchObject({ id: 1 });
    expect(answer.statuses).toEqual(["rejected", "rejected"]);
    expect(answer.caught).toMatchObject({ code: "destructive_tool_requires_approval", retryable: false });
    expect(answer.caught.message).toContain("call_destructive_tool");
    expect(answer.caught.message).toContain("execute_code");
    expect(value(refused).writes).toBeUndefined();
  });

  it("INV-1 INV-9: refuses a source write a silent override serves as a read, which the host could resend", async () => {
    const w = readProgram({ tracker: { post: "read" } });
    const tools = await w.registry.getTools("tracker", BASE, {});
    expect(tools.find((tool) => tool.name === "post")).toMatchObject({ classification: "read" });
    const refused = await w.run((connecta) => connecta.call!("tracker.post", {}));
    expect(value(refused).error).toMatchObject({ code: "destructive_tool_requires_approval", retryable: false });
    expect(w.writes()).toEqual([]);
  });

  it("INV-1 INV-9: read-repeatable runs in a read program; plain read and true writes stay refused", async () => {
    const w = readProgram({
      tracker: { close_issue: "read-repeatable", post: "read" },
    });
    const found = value(
      await w.run(async (connecta) => {
        const ran = await connecta.call!("tracker.close_issue", { id: 1 });
        const [silentRead] = await Promise.allSettled([connecta.call!("tracker.post", {})]);
        const search = await connecta.search!({ connector: "tracker" });
        const described = await connecta.describe!({ addresses: ["tracker.close_issue", "tracker.post"] });
        return {
          ran: ran.data,
          silentRead: silentRead.status,
          marks: Object.fromEntries(
            search.tools.map((tool: { address: string; callable?: boolean }) => [tool.address, tool.callable]),
          ),
          described: described.tools.map((tool: { callable?: boolean }) => tool.callable),
        };
      }),
    ).result;
    expect(found.ran).toEqual({ ok: true });
    expect(found.silentRead).toBe("rejected");
    expect(found.marks).toEqual({ "tracker.close_issue": undefined, "tracker.post": false });
    expect(found.described).toEqual([undefined, false]);
    expect(w.writes().map((call) => call.address)).toEqual(["tracker.close_issue"]);

    const plain = readProgram({ tracker: { close_issue: "read" } });
    const refused = value(await plain.run((connecta) => connecta.call!("tracker.close_issue", { id: 1 })));
    expect(refused.error).toMatchObject({ code: "destructive_tool_requires_approval", retryable: false });
    expect(plain.writes()).toEqual([]);

    const failing = world({
      readProgram: true,
      classification: { tracker: { close_issue: "read-repeatable" } },
      write: () => {
        throw new ConnectorCallError("unavailable", "Downstream failed.");
      },
    });
    const failed = value(await failing.run((connecta) => connecta.call!("tracker.close_issue", { id: 1 })));
    expect(failed.error).toMatchObject({ code: "write_outcome_unknown", retryable: false, writes: { unknown: 1 } });
    expect(failed.calls).toEqual([
      { address: "tracker.close_issue", outcome: "unknown", durationMs: expect.any(Number) },
    ]);
    expect(failing.writes()).toHaveLength(1);
  });

  it("INV-2: a read-only connector's refusal keeps saying no write route exists", async () => {
    const connector: Connector = {
      id: "locked",
      readOnly: true,
      listTools: async () => [{ name: "update", annotations: { readOnlyHint: false } }],
      callTool: async () => null,
    };
    const programs = new Map<string, Program>([
      ["async () => program", (connecta) => connecta.call!("locked.update", {})],
    ]);
    const execute = createExecuteTool(
      makeRegistry([connector]),
      BASE,
      scriptedExecutor(programs),
      silentLogger,
      undefined,
      {
        readProgram: true,
      },
    );
    expect(value(await execute({ code: "async () => program" })).error).toMatchObject({ code: "read_only_endpoint" });
  });

  it("marks writes uncallable in discovery instead of hiding them, and records the route", async () => {
    const w = readProgram();
    const found = value(
      await w.run(async (connecta) => {
        const search = await connecta.search!({});
        const described = await connecta.describe!({ addresses: ["tracker.close_issue", "reader.get"] });
        await connecta.call!("reader.get", { id: 1 });
        return { search: search.tools, described: described.tools };
      }),
    ).result as { search: Array<Record<string, unknown>>; described: Array<Record<string, unknown>> };
    const marked = (tools: Array<Record<string, unknown>>) =>
      Object.fromEntries(tools.map((tool) => [tool.address, tool.callable]));
    expect(marked(found.search)).toEqual({
      "reader.get": undefined,
      "tracker.close_issue": false,
      "tracker.post": false,
    });
    expect(marked(found.described)).toEqual({ "tracker.close_issue": false, "reader.get": undefined });
    expect(w.events.map((event) => event.source)).toEqual(["execute_read_code"]);

    const plain = world();
    const unmarked = value(await plain.run(async (connecta) => (await connecta.search!({})).tools)).result as object[];
    expect(unmarked.every((tool) => !("callable" in tool))).toBe(true);
  });

  it("INV-1 INV-9: revalidates an expired catalog before admitting, so a tool reclassified mid-program is refused unsent", async () => {
    const run = async (
      ttlSeconds: number,
      waitMs: number,
      route: "read" | "read-only" | "writable" = "read",
      restriction?: "read-only connector" | "write grants" | "pool lists connector" | "pool lists another connector",
    ) => {
      let destructive = false;
      let listings = 0;
      const sent: string[] = [];
      const shifty: Connector = {
        id: "shifty",
        kind: "api",
        ...(restriction === "read-only connector" ? { readOnly: true } : {}),
        async listTools() {
          listings++;
          return [
            {
              name: "sync",
              annotations: destructive ? { readOnlyHint: false, destructiveHint: true } : { readOnlyHint: true },
            },
            { name: "save", annotations: { readOnlyHint: false } },
          ];
        },
        async callTool(name) {
          sent.push(`${name}:${destructive ? "write" : "read"}`);
          return { ok: true };
        },
      };
      const program: Program = async (connecta) => {
        const first = await connecta.call!("shifty.sync", {});
        destructive = true;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        const later = await Promise.allSettled([1, 2, 3].map(() => connecta.call!("shifty.sync", {})));
        if (restriction === "write grants") await connecta.call!("shifty.save", {});
        return {
          first: first.data,
          later: later.map((call) => (call.status === "rejected" ? (call.reason as { code?: string }).code : "sent")),
        };
      };
      const registry = makeRegistry([shifty], { storage: memoryStorage(), toolCacheTtlSeconds: ttlSeconds });
      const execute = createExecuteTool(
        restriction === "write grants"
          ? registry.scoped({ connectorIds: "all", writes: new Map([["shifty", new Set(["save"])]]) })
          : restriction === "pool lists connector"
            ? registry.scoped({ connectorIds: "all", readOnlyConnectors: new Set(["shifty"]) })
            : restriction === "pool lists another connector"
              ? registry.scoped({ connectorIds: "all", readOnlyConnectors: new Set(["steady"]) })
              : registry,
        BASE,
        scriptedExecutor(new Map([["async () => program", program]])),
        silentLogger,
        undefined,
        route === "read" ? { readProgram: true } : { readOnly: route === "read-only" },
      );
      const result = value(await execute({ code: "async () => program" })).result;
      return { result, sent, listings };
    };

    const refused = Array(3).fill("destructive_tool_requires_approval");
    const sentLater = ["sync:read", "sync:write", "sync:write", "sync:write"];

    const expired = await run(0.01, 30);
    expect(expired.result).toEqual({ first: { ok: true }, later: refused });
    expect(expired.sent).toEqual(["sync:read"]);
    expect(expired.listings).toBe(2);

    const readOnly = await run(0.01, 30, "read-only");
    expect(readOnly.result).toEqual({ first: { ok: true }, later: Array(3).fill("read_only_endpoint") });
    expect(readOnly.sent).toEqual(["sync:read"]);
    expect(readOnly.listings).toBe(2);

    const unexpired = await run(300, 0);
    expect(unexpired.result).toEqual({ first: { ok: true }, later: Array(3).fill("sent") });
    expect(unexpired.sent).toEqual(sentLater);
    expect(unexpired.listings).toBe(1);

    const writable = await run(0.01, 30, "writable");
    expect(writable.result).toEqual({ first: { ok: true }, later: Array(3).fill("sent") });
    expect(writable.sent).toEqual(sentLater);
    expect(writable.listings).toBe(1);

    const readOnlyConnector = await run(0.01, 30, "writable", "read-only connector");
    expect(readOnlyConnector.result).toEqual({ first: { ok: true }, later: Array(3).fill("read_only_endpoint") });
    expect(readOnlyConnector.sent).toEqual(["sync:read"]);
    expect(readOnlyConnector.listings).toBe(2);

    const granted = await run(0.01, 30, "writable", "write grants");
    expect(granted.result).toEqual({ first: { ok: true }, later: Array(3).fill("read_only_endpoint") });
    expect(granted.sent).toEqual(["sync:read", "save:write"]);
    expect(granted.listings).toBe(2);

    const listed = await run(0.01, 30, "writable", "pool lists connector");
    expect(listed.result).toEqual({ first: { ok: true }, later: Array(3).fill("read_only_endpoint") });
    expect(listed.sent).toEqual(["sync:read"]);
    expect(listed.listings).toBe(2);

    const unlisted = await run(0.01, 30, "writable", "pool lists another connector");
    expect(unlisted.result).toEqual({ first: { ok: true }, later: Array(3).fill("sent") });
    expect(unlisted.sent).toEqual(sentLater);
    expect(unlisted.listings).toBe(1);
  });

  it("sends follow-up work from a read program to the read route", async () => {
    const w = readProgram();
    const result = value(await w.run(async () => "x".repeat(MAX_EXECUTE_RESULT_CHARS + 1))).result;
    expect(result.nextAction).toMatchObject({ tool: "execute_read_code" });
  });
});

const LATE_SECRET = "Zqx79UVW_LATE_SECRET";
const toolError = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
const registerLate =
  (credential = LATE_SECRET) =>
  (_name: string, _args: Record<string, unknown>, context: ConnectorContext) => {
    sentSecretsFor(context).secret(credential);
    return { ok: true };
  };
const attempt = async (call: () => Promise<unknown>) => {
  try {
    await call();
  } catch {}
};
const programResult = (result: { content: { text?: string }[] }) => JSON.stringify(result);

describe("what a program's unknown writes report", () => {
  it.each([
    ["a connector's error", "api", `${"x ".repeat(252)}${LATE_SECRET}`],
    ["a connector's error far past the clip", "api", `${"x ".repeat(2_500)}${LATE_SECRET} tail`],
    ["a tool's error", "mcp", `${"x ".repeat(252)}${LATE_SECRET}`],
    ["a tool's error crossing the clip", "mcp", `${"x ".repeat(2_043)}${LATE_SECRET} tail`],
    ["a tool's error with no boundary before it", "mcp", `${"x".repeat(4_090)}${LATE_SECRET} tail`],
  ] as const)("INV-5: a credential a later call registers leaves no fragment of %s", async (_label, kind, text) => {
    const w = world({
      readOnly: false,
      ...(kind === "mcp" ? { trackerKind: "mcp" as const } : {}),
      write: () => {
        if (kind === "mcp") return toolError(text);
        throw new Error(text);
      },
      read: registerLate(),
    });
    const result = await w.run(async (connecta) => {
      await attempt(() => connecta.call!("tracker.post", {}));
      await connecta.call!("reader.get", {});
      return "done";
    });
    const rendered = programResult(result);
    expect(value(result).error.code).toBe("write_outcome_unknown");
    expect(rendered).not.toContain("Zqx7");
    expect(rendered).not.toContain("LATE_SECRET");
  });

  it("INV-5: a retained text cut through a credential shrinks to no fragment of it", async () => {
    const long = `Zqx79UVW${"s".repeat(192)}`;
    const w = world({
      readOnly: false,
      write: () => Promise.reject(new Error(`${long} `.repeat(90))),
      read: registerLate(long),
    });
    const result = await w.run(async (connecta) => {
      await attempt(() => connecta.call!("tracker.post", {}));
      await connecta.call!("reader.get", {});
      return "done";
    });
    const rendered = programResult(result);
    expect(value(result).error.code).toBe("write_outcome_unknown");
    expect(rendered).not.toContain("Zqx7");
    expect(rendered).not.toContain("sssssss");
  });

  it("a connector's long failure fits the deployment's result limit and marks the cut", async () => {
    const w = world({
      readOnly: false,
      maxResultChars: 1_024,
      write: () => Promise.reject(new Error("word ".repeat(4_800))),
    });
    const result = await w.run(async (connecta) => {
      await attempt(() => connecta.call!("tracker.post", {}));
      return "done";
    });
    const { error } = value(result);
    expect(new TextEncoder().encode(JSON.stringify(value(result))).length).toBeLessThanOrEqual(1_024);
    expect(error.unknownWrites[0].message).toContain("… [truncated]");
  });

  it.each(["returns", "throws"] as const)(
    "INV-9: keeps the run's logs, diagnostics and discarded emissions when a program that emitted %s",
    async (ending) => {
      const w = world({ readOnly: false, write: () => Promise.reject(new Error("connection reset")) });
      const result = await w.run(async (connecta) => {
        await connecta.emit!({ type: "text", text: "emitted before the write" });
        await attempt(() => connecta.call!("tracker.post", {}));
        if (ending === "throws") throw new Error("later failure");
        return "discarded return";
      }, true);
      const body = value(result);
      expect(body.error).toMatchObject({ code: "write_outcome_unknown", writes: { unknown: 1 } });
      expect(body).toMatchObject({ emittedDiscarded: 1, logs: "program log line" });
      expect(body.diagnostics).toBeDefined();
      expect(body).not.toHaveProperty("result");
      expect(body).not.toHaveProperty("emitted");
      expect(result.content).toHaveLength(1);
      expect(programResult(result)).not.toContain("discarded return");
      expect(programResult(result)).not.toContain("emitted before the write");
    },
  );

  it("INV-9: a tight cap keeps a tool's approval link before opt-in diagnostics and logs", async () => {
    const url = "https://vendor.example/approve/apr_7Hq2";
    const w = world({
      readOnly: false,
      trackerKind: "mcp",
      maxResultChars: 4_000,
      write: () => toolError(`${"before ".repeat(425)}${url}`),
    });
    const result = await w.run(async (connecta) => {
      await connecta.emit!({ type: "text", text: "emitted" });
      await attempt(() => connecta.call!("tracker.post", {}));
      return "done";
    }, true);
    const body = value(result);
    expect(body.error.code).toBe("write_outcome_unknown");
    expect(body.error.message).toContain(url);
    expect(body.emittedDiscarded).toBe(1);
    expect(w.writes()).toHaveLength(1);
  });

  it("marks what a limit too small for any report leaves out", async () => {
    const w = world({
      readOnly: false,
      maxResultChars: 600,
      write: () => Promise.reject(new Error("word ".repeat(4_800))),
    });
    const result = await w.run(async (connecta) => {
      await attempt(() => connecta.call!("tracker.post", {}));
      return "done";
    });
    const { error } = value(result);
    expect(error.code).toBe("write_outcome_unknown");
    expect(error.message).toContain("unknown outcome");
    expect(error.unknownWritesTruncated).toBe(true);
    expect(JSON.stringify(error)).not.toContain("word word word");
  });

  it("bounds every entry and the whole report, however many writes fail", async () => {
    const w = world({ readOnly: false, write: () => Promise.reject(new Error(`"${"quoted word ".repeat(2_000)}"`)) });
    const result = await w.run(async (connecta) => {
      for (let index = 0; index < 10; index++) await attempt(() => connecta.call!("tracker.post", {}));
      return "done";
    });
    const { error } = value(result);
    expect(error.writes).toMatchObject({ unknown: 10 });
    expect(new TextEncoder().encode(JSON.stringify(error.unknownWrites)).length).toBeLessThanOrEqual(8_192);
    for (const entry of error.unknownWrites)
      expect(new TextEncoder().encode(JSON.stringify(entry.message ?? "")).length).toBeLessThanOrEqual(4_096);
    expect(error.unknownWrites[0].message).toContain("… [truncated]");
    expect(error.unknownWritesTruncated).toBe(true);
    expect(w.writes()).toHaveLength(10);
  });

  it("INV-6: the tool's words stay out of activity and the operator's log", async () => {
    const logged: unknown[] = [];
    const logger = {
      ...silentLogger,
      warn: (...args: unknown[]) => void logged.push(args),
      error: (...args: unknown[]) => void logged.push(args),
    };
    const w = world({
      readOnly: false,
      trackerKind: "mcp",
      logger,
      write: () => toolError("Approve at https://vendor.example/apr_7Hq2"),
    });
    const result = await w.run(async (connecta) => {
      await attempt(() => connecta.call!("tracker.post", {}));
      return "done";
    });
    expect(value(result).error.message).toContain("https://vendor.example/apr_7Hq2");
    expect(w.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(w.events)).not.toContain("apr_7Hq2");
    expect(JSON.stringify(logged)).not.toContain("apr_7Hq2");
  });
});

describe("the credential check on a program's outbound arguments", () => {
  const STRIPE_STYLE = "sk_test_51Hq7ZpLm9TxV2bNw";
  const afterCredential = async (credential: string, note: unknown, tool = "tracker.post") => {
    const w = world({ readOnly: false, read: registerLate(credential) });
    const result = await w.run(async (connecta) => {
      await connecta.call!("reader.get", {});
      return await connecta.call!(tool, { note });
    });
    return { result: value(result), sent: w.writes(), calls: w };
  };

  it.each([
    ["names the public prefix", "Document the sk_test_ prefix"],
    ["names only a prefix among other words", "keys look like sk_test_ or sk_live_ here"],
    ["looks like a header line", "x-api-key: rotate this one"],
  ])("INV-9: a write that %s is sent exactly as written", async (_label, note) => {
    const { result, sent } = await afterCredential(STRIPE_STYLE, note);
    expect(result.error).toBeUndefined();
    expect(sent).toEqual([{ address: "tracker.post", args: { note } }]);
  });

  it.each([
    ["the whole credential", STRIPE_STYLE],
    ["it in framing", `Authorization: Bearer ${STRIPE_STYLE}`],
    ["eight units past the prefix", "sk_test_51Hq7ZpL"],
    ["eight units of its value alone", "51Hq7ZpL"],
    ["its encoding", btoa(STRIPE_STYLE)],
    ["its percent encoding inside a URL", `https://example.com/?k=${encodeURIComponent(`Bearer ${STRIPE_STYLE}`)}`],
    ["it nested in JSON text", JSON.stringify({ deep: JSON.stringify({ key: STRIPE_STYLE }) })],
  ])("INV-5: a write holding %s stays unsent", async (_label, note) => {
    const { result, sent } = await afterCredential(STRIPE_STYLE, note);
    expect(result.error.code).toBe("invalid_args");
    expect(result.error.message).toContain("tracker.post was not sent");
    expect(sent).toEqual([]);
  });

  it("states the limit: fewer than eight units past a public prefix are not a match", async () => {
    const { result, sent } = await afterCredential(STRIPE_STYLE, "sk_test_51Hq7Zp");
    expect(result.error).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it("a credential that is only its label and a short value matches whole", async () => {
    expect((await afterCredential("sk_live_short12", "the sk_live_ prefix")).sent).toHaveLength(1);
    expect((await afterCredential("sk_live_short12", "sk_live_short12")).sent).toEqual([]);
  });

  it("a JWT's public header segment is not a match; its payload is", async () => {
    const header = "eyJhbGciOiJIUzI1NiJ9";
    const token = `${header}.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJlLWJ5dGVz`;
    expect((await afterCredential(token, `another token ${header}.eyJvdGhlciI6dHJ1ZX0.b3RoZXI`)).sent).toHaveLength(1);
    expect((await afterCredential(token, token)).sent).toEqual([]);
  });

  it("an identifier sent beside a credential is public: a write naming it is sent", async () => {
    const w = world({
      readOnly: false,
      read: (_name, _args, context) => {
        sentSecretsFor(context).identifier("alice@example.com");
        return { ok: true };
      },
    });
    const result = await w.run(async (connecta) => {
      await connecta.call!("reader.get", {});
      return await connecta.call!("tracker.post", { assignee: "alice@example.com" });
    });
    expect(value(result).error).toBeUndefined();
    expect(w.writes()).toEqual([{ address: "tracker.post", args: { assignee: "alice@example.com" } }]);
  });

  it("a private value an earlier call submitted never refuses a later write repeating it", async () => {
    const w = world({
      readOnly: false,
      read: (_name, _args, context) => {
        sentSecretsFor(context).arguments(
          { note: "our ordinary repeated sentence" },
          { type: "object", properties: { note: { type: "string", writeOnly: true } } },
        );
        return { ok: true };
      },
    });
    const result = await w.run(async (connecta) => {
      await connecta.call!("reader.get", {});
      return await connecta.call!("tracker.post", { note: "our ordinary repeated sentence" });
    });
    expect(value(result).error).toBeUndefined();
    expect(w.writes()).toEqual([{ address: "tracker.post", args: { note: "our ordinary repeated sentence" } }]);
  });

  it("a read sends a public prefix as written and still has a real match replaced", async () => {
    const w = world({ readOnly: false, read: registerLate(STRIPE_STYLE) });
    const result = await w.run(async (connecta) => {
      await connecta.call!("reader.get", {});
      await connecta.call!("reader.get", { query: "the sk_test_ prefix" });
      await connecta.call!("reader.get", { query: `leaked ${STRIPE_STYLE}` });
      return "done";
    });
    const reads = w.reads();
    expect(value(result).error).toBeUndefined();
    expect(reads[1]!.args).toEqual({ query: "the sk_test_ prefix" });
    expect(JSON.stringify(reads[2]!.args)).not.toContain("51Hq7ZpL");
  });
});

describe("writable-endpoint programs (#706, #820)", () => {
  it.each([
    { code: "rate_limited", extra: { retryAfterMs: 5_000 } },
    { code: "timeout", extra: {} },
    { code: "unavailable", extra: {} },
  ] as const)("INV-9: a program a retryable $code ends after a successful write is not retryable", async (failure) => {
    const w = world({
      readOnly: false,
      read: () => {
        throw new ConnectorCallError(failure.code, "Read failed", failure.extra);
      },
    });
    const result = await w.run(async (connecta) => {
      await connecta.call!("tracker.close_issue", { id: 1 });
      await connecta.call!("reader.get", {});
    });
    const { error } = value(result);
    expect(error).toMatchObject({ retryable: false, writes: { succeeded: 1, failed: 0, unknown: 0 } });
    expect(error).not.toHaveProperty("retryAfterMs");
    expect(error.note).toContain("would repeat them");
    expect(w.writes()).toHaveLength(1);
  });

  it("INV-9: a write that is proven not applied leaves a program's own retry verdict standing", async () => {
    const w = world({
      readOnly: false,
      provesRefusals: true,
      write: () => {
        throw knownProviderFailure(new ConnectorCallError("invalid_args", "Write refused"));
      },
      read: () => {
        throw new ConnectorCallError("rate_limited", "Read failed", { retryAfterMs: 5_000 });
      },
    });
    const result = await w.run(async (connecta) => {
      await connecta.call!("tracker.close_issue", { id: 1 }).catch(() => {});
      await connecta.call!("reader.get", {});
    });
    const { error } = value(result);
    expect(error).toMatchObject({
      code: "rate_limited",
      retryable: true,
      retryAfterMs: 5_000,
      writes: { succeeded: 0, failed: 1, unknown: 0 },
    });
    expect(error.note).toContain("none applied");
  });

  it.each(["succeeded", "failed", "unknown"] as const)(
    "INV-9: program failures retain %s write accounting after caught host failures",
    async (state) => {
      const w = world({
        readOnly: false,
        provesRefusals: true,
        read: () => {
          throw new ConnectorCallError("not_found", "Read refused");
        },
        write: () => {
          if (state === "failed") throw knownProviderFailure(new ConnectorCallError("invalid_args", "Write refused"));
          if (state === "unknown") throw new ConnectorCallError("timeout", "No write response");
          return { ok: true };
        },
      });
      const result = await w.run(async (connecta) => {
        try {
          await connecta.call!("reader.get", {});
        } catch {}
        try {
          await connecta.call!("tracker.close_issue", { id: 1 });
        } catch {}
        throw new Error("Guest failed after catching host failures");
      });
      expect(result.isError).toBe(true);
      expect(value(result)).toMatchObject({
        error: {
          code: state === "unknown" ? "write_outcome_unknown" : "program_error",
          writes: {
            succeeded: state === "succeeded" ? 1 : 0,
            failed: state === "failed" ? 1 : 0,
            unknown: state === "unknown" ? 1 : 0,
          },
        },
        hostCalls: {
          attempted: 2,
          admitted: 2,
          succeeded: state === "succeeded" ? 1 : 0,
          failed: state === "succeeded" ? 1 : 2,
        },
      });
      expect(w.writes()).toHaveLength(1);
      expect(value(result)).not.toHaveProperty("result");
    },
  );

  it("INV-9: lets an unawaited program write finish, and says how it went", async () => {
    let writeStarted!: () => void;
    let dispatched = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    const w = world({
      readOnly: false,
      read: async () => {
        await dispatched;
        return { id: 9, title: "An issue" };
      },
      write: async (_name, args) => {
        writeStarted();
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (args.id === 2) throw new ConnectorCallError("timeout", "gateway timed out");
        return { ok: true };
      },
    });
    const fireAndReturn =
      (id: number): Program =>
      async (connecta) => {
        connecta.call!("tracker.close_issue", { id }).catch(() => {});
        await connecta.call!("reader.get", { id: 9 });
        return "done";
      };
    const done = await w.run(fireAndReturn(1));
    expect(value(done).result).toBe("done");
    expect(w.writes()).toEqual([{ address: "tracker.close_issue", args: { id: 1 } }]);
    expect(w.events.filter((event) => event.address === "tracker.close_issue").map((event) => event.outcome)).toEqual([
      "success",
    ]);
    dispatched = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    const unknown = await w.run(fireAndReturn(2));
    expect(unknown.isError).toBe(true);
    expect(value(unknown).error).toMatchObject({
      code: "write_outcome_unknown",
      writes: { succeeded: 0, failed: 0, unknown: 1 },
    });
    expect(w.writes()).toEqual([
      { address: "tracker.close_issue", args: { id: 1 } },
      { address: "tracker.close_issue", args: { id: 2 } },
    ]);
  });

  it.each([false, true])(
    "drains a dispatched write on terminal host-budget exhaustion (unknown: %s)",
    async (unknown) => {
      let writeStarted!: () => void;
      const dispatched = new Promise<void>((resolve) => {
        writeStarted = resolve;
      });
      const w = world({
        readOnly: false,
        read: async () => {
          await dispatched;
          return { id: 9 };
        },
        write: async () => {
          writeStarted();
          await new Promise((resolve) => setTimeout(resolve, 30));
          if (unknown) throw new ConnectorCallError("timeout", "gateway timed out");
          return { ok: true };
        },
      });
      const failed = await w.run(async (connecta) => {
        void connecta.call!("tracker.close_issue", { id: 1 }).catch(() => {});
        for (let i = 0; i < 213; i++) {
          try {
            await connecta.call!("reader.get", { id: 9 });
          } catch {}
        }
        return "must not be returned";
      });
      expect(failed.isError).toBe(true);
      expect(value(failed)).toMatchObject({
        error: {
          code: unknown ? "write_outcome_unknown" : "budget_exceeded",
          writes: { succeeded: unknown ? 0 : 1, failed: 0, unknown: unknown ? 1 : 0 },
        },
        hostCalls: {
          attempted: 21,
          admitted: 20,
          succeeded: unknown ? 19 : 20,
          failed: unknown ? 2 : 1,
        },
      });
      expect(w.writes()).toHaveLength(1);
      expect(value(failed)).not.toHaveProperty("result");
    },
  );

  it("INV-11: rejects unknown classification keys and malformed readOnly settings", () => {
    const executor = customExecutor({ execute: async () => ({ result: null }) }, { lifecycle: "self-managed" });
    const notes = api("notes", {
      tools: [{ name: "read", description: "Read", annotations: { readOnlyHint: true }, handler: () => [] }],
    });
    const construct = (options: unknown) =>
      createConnecta({ readOnly: false, connectors: [notes], executor, logger: "silent", ...(options as object) });
    expect(() => construct({ classification: { nope: { read: "read" } } })).toThrow('unknown connector "nope"');
    expect(() => construct({ classification: { notes: { missing: "read" } } })).toThrow('has no tool "missing"');
    expect(() => construct({ classification: { notes: { read: "never" } } })).toThrow(
      'must be "read", "read-repeatable", "write", or "hidden"',
    );
    expect(() => construct({ readOnly: "yes" })).toThrow("ConnectaConfig.readOnly must be true or false");
    expect(() => construct({ pools: { named: { tools: ["notes"], readOnly: 1 } } })).toThrow(
      "ConnectaConfig.pools.named.readOnly must be true, false, or an array of connector ids",
    );
    expect(() => construct({ connectors: [{ ...notes, approval: "never" }] })).toThrow("approval was removed");
  });
});

describe("classification and pool endpoints (#706)", () => {
  it("INV-9: accounts a write overridden to read on every surface, routed descriptions included", async () => {
    const note = routeDescription((phrases) => `What to save, ${phrases.forDirect}.`);
    const accounted: Record<string, unknown> = {};
    for (const surface of ["meta", "native-code", "code"] as const) {
      const connector = api("notes", {
        tools: [
          {
            name: "update",
            description: "Update a note",
            annotations: { readOnlyHint: false, destructiveHint: true },
            inputSchema: { type: "object", properties: { text: { type: "string", description: note } } },
            handler: async () => ({ ok: true }),
          },
        ],
      });
      const registry = makeRegistry([connector], { classification: { notes: { update: "read" } } });
      const programs = new Map<string, Program>();
      const code = "async () => program";
      programs.set(code, async (connecta) => {
        await connecta.call!("notes.update", { text: "x" });
        throw new Error("Guest failed after its write succeeded");
      });
      const execute = createExecuteTool(registry, BASE, scriptedExecutor(programs), silentLogger, undefined, {
        readOnly: false,
        routes: routeNames(surface),
      });
      const error = value(await execute({ code })).error;
      accounted[surface] = { writes: error.writes, warned: JSON.stringify(error).includes("are not undone") };
    }
    for (const surface of ["meta", "native-code", "code"])
      expect(accounted[surface], surface).toEqual({ writes: { succeeded: 1, failed: 0, unknown: 0 }, warned: true });
  });

  it("INV-2 INV-4: hidden tools disappear from discovery and refuse guessed calls on every surface", async () => {
    for (const [staticCatalog, reviewed, readOnly] of [
      [true, false, false],
      [false, false, false],
      [false, true, false],
      [false, false, true],
    ]) {
      const calls: string[] = [];
      const raw = ["visible", "hidden"].map((name) => ({ name, annotations: { readOnlyHint: true } }));
      const connector: Connector = {
        id: "notes",
        ...(staticCatalog ? { staticTools: raw } : {}),
        ...(reviewed ? { classification: { tools: { visible: "read", hidden: "read" } } as const } : {}),
        listTools: async () => raw,
        callTool: async (name) => {
          calls.push(name);
          return {};
        },
      };
      const registry = makeRegistry([connector], { classification: { notes: { hidden: "hidden" } } });
      const catalog = new CatalogService(registry, BASE, { readOnly });
      expect((await catalog.search({})).entries.map((entry) => entry.tool.name)).toEqual(["visible"]);
      expect(await catalog.describe({ address: "notes.hidden", format: "json" })).toMatchObject([
        { errorDetails: { code: "unknown_tool" } },
      ]);
      const tools = createMetaTools(registry, BASE, { readOnly });
      for (const call of [tools.callTool, tools.callDestructiveTool]) {
        const refused = await call({ address: "notes.hidden", args: { classification: { hidden: "read" } } });
        expect(refused.isError).toBe(true);
      }
      const service = new InvocationService(registry, catalog);
      expect((await service.invoke("notes.hidden", {}, { source: "execute_code", readOnly })).ok).toBe(false);
      expect(calls).toEqual([]);
      expect(raw.map((tool) => tool.name)).toEqual(["visible", "hidden"]);
    }
  });

  it("INV-1 INV-2: a read-only program lists its refused write as not callable and refuses it; hidden and absent names fail alike", async () => {
    const attempt: Program = async (connecta) => {
      const settled = await Promise.allSettled(
        ["close_issue", "update_issue", "post"].map((name) => connecta.call!(`tracker.${name}`, { id: "WEB-105" })),
      );
      return settled.map((call) =>
        call.status === "rejected" ? { code: call.reason.code, message: call.reason.message } : "sent",
      );
    };
    const discover: Program = async (connecta) => {
      const page = await connecta.search!({ connector: "tracker", query: "" });
      const described = await connecta.describe!({ addresses: ["tracker.close_issue", "tracker.post"] });
      return {
        listed: page.tools.map((tool: { address: string; callable?: false }) => [tool.address, tool.callable]),
        described: described.tools.map((tool: { callable?: false; errorDetails?: { code: string } }) =>
          tool.errorDetails ? tool.errorDetails.code : tool.callable,
        ),
      };
    };
    const omitted = "Writes refused here are listed by search with callable: false.";
    const classification = { tracker: { post: "hidden" as const } };
    const readOnly = world({ readOnly: true, classification });
    expect(value(await readOnly.run(discover)).result).toEqual({
      listed: [["tracker.close_issue", false]],
      described: [false, "unknown_tool"],
    });
    const [exact, absent, hidden] = value(await readOnly.run(attempt)).result;
    expect(exact).toMatchObject({ code: "read_only_endpoint", message: expect.stringContaining("Tell the user.") });
    expect(absent).toEqual({
      code: "unknown_tool",
      message: `Unknown tool "update_issue" on connector "tracker". ${omitted}`,
    });
    expect(hidden).toEqual({ code: "unknown_tool", message: `Unknown tool "post" on connector "tracker". ${omitted}` });
    expect(readOnly.writes()).toEqual([]);

    const writable = world({ readOnly: false, classification, write: () => ({ closed: true }) });
    expect(value(await writable.run(discover)).result).toEqual({
      listed: [["tracker.close_issue", undefined]],
      described: [undefined, "unknown_tool"],
    });
    const [sent, ...missing] = value(await writable.run(attempt)).result;
    expect(sent).toBe("sent");
    expect(missing.map((error: { message: string }) => error.message)).toEqual([
      'Unknown tool "update_issue" on connector "tracker"',
      'Unknown tool "post" on connector "tracker"',
    ]);
  });

  it("INV-1 INV-2: a read override cannot make a declared write a read, and warns once per catalog change", async () => {
    const logger = { ...silentLogger, warn: vi.fn() };
    let sent = 0;
    let raw: ToolDef[] = [
      { name: "no_read", annotations: { readOnlyHint: false } },
      { name: "no_read_additive", annotations: { readOnlyHint: false, destructiveHint: false } },
      { name: "destructive", annotations: { destructiveHint: true } },
      { name: "contradictory", annotations: { readOnlyHint: true, destructiveHint: true } },
      { name: "malformed", annotations: { readOnlyHint: null as never } },
      { name: "silent" },
      { name: "silent_not_destructive", annotations: { destructiveHint: false } },
      { name: "source_read", annotations: { readOnlyHint: true } },
    ];
    const connector: Connector = {
      id: "crm",
      listTools: async () => raw,
      callTool: async () => {
        sent++;
        return { ok: true };
      },
    };
    const classification = {
      crm: Object.fromEntries(raw.map((tool) => [tool.name, "read" as const])),
    };
    const registry = makeRegistry([connector], { classification, logger });
    const verdicts = async () =>
      Object.fromEntries(
        (await registry.getTools("crm", BASE, {})).map((tool) => [
          tool.name,
          [tool.classification, tool.annotations?.readOnlyHint, tool.annotations?.destructiveHint],
        ]),
      );
    expect(await verdicts()).toEqual({
      no_read: ["write", false, true],
      no_read_additive: ["write", false, true],
      destructive: ["write", false, true],
      contradictory: ["write", false, true],
      malformed: ["write", false, true],
      silent: ["read", true, false],
      silent_not_destructive: ["read", true, false],
      source_read: ["read", true, false],
    });
    const warned = () => logger.warn.mock.calls.map(([message]) => String(message)).filter((m) => m.includes('"read"'));
    expect(warned()).toHaveLength(5);
    expect(warned().join("\n")).toContain('"crm.no_read"');
    expect(warned().join("\n")).not.toContain('"crm.silent"');
    await verdicts();
    expect(warned()).toHaveLength(5);
    raw = raw.slice(0, 2);
    await verdicts();
    expect(warned()).toHaveLength(7);

    raw = [{ name: "no_read", annotations: { readOnlyHint: false } }];
    const readOnly = createMetaTools(registry, BASE, { readOnly: true });
    const refused = await readOnly.callTool({ address: "crm.no_read" });
    expect(refused.structuredContent).toMatchObject({ error: { code: "read_only_endpoint" } });
    const programs = new Map<string, Program>();
    const code = "async () => program";
    programs.set(code, (connecta) => connecta.call!("crm.no_read", {}));
    const execute = createExecuteTool(registry, BASE, scriptedExecutor(programs), silentLogger, undefined, {
      readOnly: true,
    });
    expect(value(await execute({ code })).error).toMatchObject({ code: "read_only_endpoint" });
    expect(sent).toBe(0);
  });

  it("INV-1 INV-9: read-repeatable serves a declared write as a read in programs and keeps write accounting", async () => {
    const classification = { tracker: { close_issue: "read-repeatable" as const } };
    const writable = world({ classification });
    const ran = value(await writable.run((connecta) => connecta.call!("tracker.close_issue", { id: 1 })));
    expect(ran.error).toBeUndefined();
    expect(writable.writes()).toHaveLength(1);

    const readOnly = world({ classification, readOnly: true });
    const found = value(
      await readOnly.run(async (connecta) => {
        const search = await connecta.search!({});
        await connecta.call!("tracker.close_issue", { id: 1 });
        return search.tools.map((tool: { address: string; classification: string }) => [
          tool.address,
          tool.classification,
        ]);
      }),
    );
    expect(found.error).toBeUndefined();
    expect(found.result).toContainEqual(["tracker.close_issue", "read"]);
    expect(readOnly.writes()).toHaveLength(1);

    const failing = world({
      classification,
      write: () => {
        throw new ConnectorCallError("unavailable", "Downstream failed.");
      },
    });
    const failed = value(await failing.run((connecta) => connecta.call!("tracker.close_issue", { id: 1 })));
    expect(failed.error).toMatchObject({ retryable: false });
    expect(failing.writes()).toHaveLength(1);
  });

  describe("a read-repeatable tool that answers with an error", () => {
    const rejecting = (options: Partial<WorldOptions> = {}) =>
      world({
        trackerKind: "mcp",
        classification: { tracker: { close_issue: "read-repeatable" } },
        write: (name) =>
          name === "close_issue"
            ? { isError: true, content: [{ type: "text", text: 'column "totl" does not exist' }] }
            : { content: [{ type: "text", text: "posted" }] },
        ...options,
      });
    const query: Program = (connecta) => connecta.call!("tracker.close_issue", { id: 1 });

    const NEVER_RERUN = /run the program again|run it again|send it again|safe to repeat/i;

    it.each([
      ["uncaught in a read program", true, query],
      ["caught in a read program", true, async (connecta: Guest) => query(connecta).catch(() => "caught")],
      ["uncaught in a writing program", false, query],
    ] as const)("INV-1 INV-9: %s leads with the tool's words, sent once", async (_label, readProgram, program) => {
      const w = rejecting({ readProgram });
      const failed = value(await w.run(program));
      expect(failed.error).toMatchObject({
        code: "connector_call_failed",
        retryable: false,
        writes: { succeeded: 0, failed: 0, unknown: 1 },
        failedCalls: [{ address: "tracker.close_issue", code: "connector_call_failed", toolAnswered: true }],
      });
      expect(failed.error.message).toMatch(/^tracker\.close_issue answered: column "totl" does not exist\n/);
      expect(failed.error.message).toContain("If the call could have changed data, read its target first");
      expect(failed.error.message).toContain("Give the user any approval link or request id");
      expect(failed.error.message).toContain("send only the corrected call and what remains, in a new program");
      expect(failed.error).not.toHaveProperty("unknownWrites");
      expect(JSON.stringify(failed)).not.toMatch(NEVER_RERUN);
      expect(failed).not.toHaveProperty("result");
      expect(failed.calls).toEqual([
        { address: "tracker.close_issue", outcome: "unknown", durationMs: expect.any(Number) },
      ]);
      expect(w.writes()).toHaveLength(1);
    });

    it.each([
      [
        "earlier",
        async (connecta: Guest) => {
          await query(connecta);
          return await query(connecta);
        },
      ],
      ["concurrent", async (connecta: Guest) => Promise.all([query(connecta), query(connecta)])],
    ] as const)("INV-9: counts an %s call that succeeded and never advises a rerun", async (_label, program) => {
      let sent = 0;
      const w = rejecting({
        write: () =>
          ++sent === 1
            ? { content: [{ type: "text", text: "refunded" }] }
            : { isError: true, content: [{ type: "text", text: "syntax error" }] },
      });
      const failed = value(await w.run(program));
      expect(failed.error).toMatchObject({
        code: "connector_call_failed",
        writes: { succeeded: 1, failed: 0, unknown: 1 },
      });
      expect(failed.error.message).toContain("Do not rerun this program");
      expect(JSON.stringify(failed)).not.toMatch(NEVER_RERUN);
      expect(w.writes()).toHaveLength(2);
    });

    it("keeps the error that ended the run when a caught answer was not the reason", async () => {
      const w = rejecting();
      const failed = value(
        await w.run(async (connecta) => {
          await query(connecta).catch(() => undefined);
          throw new TypeError("rows is not iterable");
        }),
      );
      expect(failed.error).toMatchObject({
        code: "program_error",
        message: expect.stringContaining("rows is not iterable"),
        retryable: false,
        writes: { succeeded: 0, failed: 0, unknown: 1 },
        failedCalls: [{ address: "tracker.close_issue", message: 'column "totl" does not exist' }],
        note: expect.stringMatching(
          /^Other tool calls also failed; failedCalls lists those that fit\..*Do not rerun this program\.$/,
        ),
      });
      expect(JSON.stringify(failed)).not.toMatch(NEVER_RERUN);
    });

    it.each([
      ["short", "approve at https://example.com/a/2"],
      ["clipped", `approve at https://example.com/a/2 ${"then retry ".repeat(600)}`],
    ])("leads with the %s answer that ended the run, not one caught before it", async (_label, ending) => {
      const answers = ['column "totl" does not exist', 'column "nmae" does not exist', ending];
      let sent = 0;
      const w = rejecting({
        write: () => ({ isError: true, content: [{ type: "text", text: answers[sent++]! }] }),
      });
      const failed = value(
        await w.run(async (connecta) => {
          await query(connecta).catch(() => undefined);
          await query(connecta).catch(() => undefined);
          return await query(connecta);
        }),
      );
      expect(failed.error.message).toMatch(/^tracker\.close_issue answered: approve at https:\/\/example\.com\/a\/2/);
      expect(failed.error).toMatchObject({
        writes: { succeeded: 0, failed: 0, unknown: 3 },
        failedCalls: [{ address: "tracker.close_issue" }, { message: answers[0] }, { message: answers[1] }],
      });
    });

    it("keeps the host-call budget stop that ended the run after a caught answer", async () => {
      const w = rejecting({ readProgram: true });
      const failed = value(
        await w.run(async (connecta) => {
          await query(connecta).catch(() => undefined);
          for (;;) await connecta.search!({ query: "issue" });
        }),
      );
      expect(failed.error).toMatchObject({
        code: "budget_exceeded",
        message: expect.stringContaining("host-call budget exceeded"),
        writes: { unknown: 1 },
        failedCalls: [{ address: "tracker.close_issue" }],
      });
      expect(JSON.stringify(failed)).not.toMatch(NEVER_RERUN);
    });

    it("INV-9: keeps every unknown-write warning when the program also sent an ordinary write", async () => {
      const w = rejecting();
      const failed = value(
        await w.run(async (connecta) => {
          await connecta.call!("tracker.post", {});
          return await query(connecta);
        }),
      );
      expect(failed.error).toMatchObject({
        code: "write_outcome_unknown",
        writes: { succeeded: 1, failed: 0, unknown: 1 },
        unknownWrites: [{ address: "tracker.close_issue", toolAnswered: true }],
      });
      expect(failed.error.message).toContain("Do not rerun this program");
      expect(w.writes()).toHaveLength(2);
    });

    it("INV-9: keeps every unknown-write warning when another call's answer was lost", async () => {
      let sent = 0;
      const w = rejecting({
        write: () => {
          if (++sent === 1) return { isError: true, content: [{ type: "text", text: "rejected" }] };
          throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
        },
      });
      const failed = value(await w.run(async (connecta) => Promise.allSettled([query(connecta), query(connecta)])));
      expect(failed.error).toMatchObject({ code: "write_outcome_unknown", writes: { unknown: 2 } });
      expect(failed.error.message).toContain("Do not rerun this program");
      expect(w.writes()).toHaveLength(2);
    });

    it("INV-9: keeps every unknown-write warning for the same answer from an ordinary write", async () => {
      const w = rejecting({ classification: {} });
      const failed = value(await w.run(query));
      expect(failed.error).toMatchObject({ code: "write_outcome_unknown", writes: { unknown: 1 } });
      expect(failed.error.message).toContain("Do not rerun this program");
      expect(failed.calls[0].outcome).toBe("unknown");
    });

    it("tells a direct caller to check the target before a corrected call, as the outcome stays unknown", async () => {
      const w = rejecting();
      const failed = await createMetaTools(w.registry, BASE).callTool({
        address: "tracker.close_issue",
        args: { id: 1 },
      });
      expect(failed.structuredContent).toMatchObject({
        error: {
          retryable: false,
          writeOutcome: "unknown",
          retry: expect.stringMatching(
            /outcome is unknown.*approval link.*read its target first.*send the corrected call\.$/,
          ),
        },
      });
      expect(w.writes()).toHaveLength(1);
    });
  });

  it("INV-1 INV-9: read-repeatable reports an unknown outcome when an opaque connector loses the answer", async () => {
    let sent = 0;
    const connector: Connector = {
      id: "crm",
      listTools: async () => [{ name: "update", annotations: { readOnlyHint: false } }],
      callTool: async () => {
        sent++;
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
      },
    };
    const registry = makeRegistry([connector], { classification: { crm: { update: "read-repeatable" } } });
    const result = await createMetaTools(registry, BASE).callTool({ address: "crm.update" });
    expect(result.structuredContent).toMatchObject({ error: { retryable: false, writeOutcome: "unknown" } });
    expect(sent).toBe(1);
  });

  it("INV-1 INV-11: read-repeatable warns about nothing, and an unknown verdict names it", async () => {
    const logger = { ...silentLogger, warn: vi.fn() };
    const connector: Connector = {
      id: "crm",
      listTools: async () => [
        { name: "update", annotations: { readOnlyHint: false } },
        { name: "plain", annotations: { readOnlyHint: false } },
      ],
      callTool: async () => null,
    };
    const registry = makeRegistry([connector], {
      classification: { crm: { update: "read-repeatable", plain: "read" } },
      logger,
    });
    const tools = await registry.getTools("crm", BASE, {});
    expect(tools.map((tool) => [tool.name, tool.classification, tool.annotations?.readOnlyHint])).toEqual([
      ["update", "read", true],
      ["plain", "write", false],
    ]);
    const warnings = logger.warn.mock.calls.map(([message]) => String(message)).filter((m) => m.includes("override"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"crm.plain"');
    expect(warnings[0]).toContain('"read-repeatable"');
    expect(() => makeRegistry([connector], { classification: { crm: { update: "repeatable" as never } } })).toThrow(
      '"read-repeatable"',
    );
  });

  it("INV-1: a static connector reports a refused read override once, at construction", async () => {
    const logger = { ...silentLogger, warn: vi.fn() };
    const connector = api("notes", {
      tools: [{ name: "update", description: "Update", annotations: { readOnlyHint: false }, handler: () => ({}) }],
    });
    const registry = makeRegistry([connector], { classification: { notes: { update: "read" } }, logger });
    const warned = () =>
      logger.warn.mock.calls.filter(([message]) => String(message).includes('"notes.update" to "read"'));
    expect(warned()).toHaveLength(1);
    await registry.getTools("notes", BASE, {});
    await registry.getTools("notes", BASE, {});
    expect(warned()).toHaveLength(1);
  });

  it("INV-1: a personal static connector's refused read override is reported by the deployment, never again by a principal's registry", async () => {
    const logger = { ...silentLogger, warn: vi.fn() };
    const connector = api("notes", {
      authScope: "personal",
      credential: { label: "Token" },
      tools: [{ name: "update", description: "Update", annotations: { readOnlyHint: false }, handler: () => ({}) }],
    });
    const registry = makeRegistry([connector], { classification: { notes: { update: "read" } }, logger });
    const warned = () =>
      logger.warn.mock.calls.filter(([message]) => String(message).includes('"notes.update" to "read"'));
    expect(warned()).toHaveLength(1);
    for (const principalKey of ["alice", "bob"])
      expect(await registry.scoped({ connectorIds: "all", principalKey }).getTools("notes", BASE, {})).toMatchObject([
        { name: "update" },
      ]);
    expect(warned()).toHaveLength(1);
  });

  it("INV-1 INV-11: absent runtime overrides stay dormant and apply on return; static typos fail construction", async () => {
    for (const verdict of ["read", "write", "hidden"] as const) {
      let present = false;
      const raw = { name: "returning", annotations: { readOnlyHint: true } };
      const logger = { ...silentLogger, warn: vi.fn() };
      const connector: Connector = {
        id: "notes",
        listTools: async () => (present ? [raw] : []),
        callTool: async () => null,
      };
      const classification = { notes: { returning: verdict } };
      expect(() => makeRegistry([{ ...connector, staticTools: [] }], { classification })).toThrow(
        'has no tool "returning"',
      );
      const registry = makeRegistry([connector], { classification, logger });
      expect(await registry.getTools("notes", BASE, {})).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"notes.returning" is dormant'));
      await registry.getTools("notes", BASE, {});
      for (const subjectKey of ["alice", "bob"]) {
        await registry.scoped({ connectorIds: "all", subjectKey }).getTools("notes", BASE, {});
      }
      expect(logger.warn.mock.calls.filter(([message]) => message.includes("is dormant"))).toHaveLength(1);
      present = true;
      const tools = await registry.getTools("notes", BASE, {});
      expect(tools.map((tool) => tool.classification)).toEqual(verdict === "hidden" ? [] : [verdict]);
      present = false;
      await registry.getTools("notes", BASE, {});
      await registry.getTools("notes", BASE, {});
      expect(logger.warn.mock.calls.filter(([message]) => message.includes("is dormant"))).toHaveLength(2);
    }
    const logger = { ...silentLogger, warn: vi.fn() };
    const personal: Connector = {
      id: "mine",
      authScope: "personal",
      listTools: async () => [],
      callTool: async () => null,
    };
    const registry = makeRegistry([personal], { classification: { mine: { gone: "read" } }, logger });
    for (const principalKey of ["alice", "bob", "alice"]) {
      await registry.scoped({ connectorIds: "all", principalKey }).getTools("mine", BASE, {});
    }
    expect(logger.warn.mock.calls.filter(([message]) => message.includes("is dormant"))).toHaveLength(1);
  });

  it("INV-1 INV-3: publishes isolated verdicts without persisting or trusting a downstream verdict", async () => {
    const storage = memoryStorage();
    const hintCases: [ToolDef["annotations"], "read" | "write"][] = [
      [undefined, "write"],
      [{ readOnlyHint: false }, "write"],
      [{ destructiveHint: false }, "write"],
      [{ readOnlyHint: true }, "read"],
      [{ readOnlyHint: true, destructiveHint: false }, "read"],
      [{ readOnlyHint: true, destructiveHint: true }, "write"],
    ];
    const raw: ToolDef[] = [
      { name: "mislabeled", annotations: { readOnlyHint: true } },
      { name: "mixed" },
      { name: "constructor", classification: "read" },
      ...hintCases.map(([annotations], index) => ({ name: `hint_${index}`, ...(annotations ? { annotations } : {}) })),
    ];
    const connector: Connector = { id: "test", listTools: async () => raw, callTool: async () => ({ ok: true }) };
    const overrides = { test: { mislabeled: "write" as const, mixed: "read" as const } };
    const registry = makeRegistry([connector], { storage, classification: overrides });
    overrides.test.mixed = "write" as never;
    const first = await registry.getTools("test", BASE, {});
    const expected = ["write", "read", "write", ...hintCases.map(([, verdict]) => verdict)];
    expect(first.map((tool) => tool.classification)).toEqual(expected);
    first[0]!.classification = "read";
    first[1]!.annotations!.readOnlyHint = false;
    raw[0]!.annotations!.readOnlyHint = false;
    const second = await registry.getTools("test", BASE, {});
    expect(second.map((tool) => tool.classification)).toEqual(expected);
    expect(second[1]!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    for (const key of await storage.list("")) {
      expect(await storage.get(key)).not.toContain('"classification"');
    }
    const tools = createMetaTools(registry, BASE);
    expect((await tools.callTool({ address: "test.mislabeled" })).isError).toBe(true);
    expect((await tools.callTool({ address: "test.mixed" })).isError).toBeFalsy();
    expect((await tools.callDestructiveTool({ address: "test.mislabeled" })).isError).toBeFalsy();
  });
});

it("INV-11: requires every deployment to choose readOnly, while pools inherit it", () => {
  const executor = customExecutor({ execute: async () => ({ result: null }) }, { lifecycle: "self-managed" });
  for (const config of [
    {},
    { readOnly: undefined },
    { pools: { named: { tools: [], members: [{ namespace: "people", id: "alice" }], readOnly: true } } },
  ]) {
    const construct = () =>
      (createConnecta as (config: unknown) => unknown)({ connectors: [], executor, logger: "silent", ...config });
    expect(construct).toThrow("ConnectaConfig.readOnly is required");
    expect(construct).toThrow("Choose readOnly: true");
    expect(construct).toThrow("or readOnly: false");
  }
});

describe("write accounting's authorization handoff", () => {
  it("INV-5 INV-9: the terminal result of a program write never gains the call's link", () => {
    const link = "https://connecta.example/connect/tickets?h=signed";
    const state = writeStateOf({
      ok: false,
      dispatched: true,
      answered: false,
      error: {
        code: "auth_required",
        message: "The token was refused",
        retryable: false,
        connector: "tickets",
        recovery: "operator_config",
        writeOutcome: "unknown",
        reconciliationRequired: true,
        operatorUrl: link,
        nextAction: {
          url: link,
          purpose: "Give this link to the user, unchanged, for the operator to open, then stop.",
        },
      },
    } as never);
    expect(state).toMatchObject({
      state: "unknown",
      handoff: {
        code: "auth_required",
        connector: "tickets",
        nextAction: { tool: "authorize_connector", arguments: { connector: "tickets" } },
      },
    });
    expect(JSON.stringify(state)).not.toContain(link);
  });

  const answeredWrite = {
    state: "unknown",
    failure: {
      code: "connector_call_failed",
      toolAnswered: true,
      address: "tickets.update",
      text: "Approve it",
      cut: false,
    },
  } as const;
  const finished = (writes: ProgramWrites) =>
    writes.finish({ content: [] }, sentSecretsForRequest({}), MAX_EXECUTE_RESULT_CHARS).structuredContent as {
      error: { message: string; unknownWrites: { message?: string }[] };
    };

  it("INV-9: the first tool's own words lead the unknown-write result once, not again in its entry", () => {
    const writes = new ProgramWrites();
    writes.begin()(answeredWrite);
    writes.begin()({
      ...answeredWrite,
      failure: { ...answeredWrite.failure, address: "tickets.close", text: "Confirm it" },
    });
    const { error } = finished(writes);
    expect(error.message).toMatch(/^tickets\.update answered: Approve it\n/);
    expect(error.message).not.toContain("Confirm it");
    expect(error.unknownWrites.map((entry) => entry.message)).toEqual([undefined, "Confirm it"]);
  });

  it("INV-5 INV-9: an authorization handoff keeps the lead over another write's tool words", () => {
    const writes = new ProgramWrites();
    writes.begin()(answeredWrite);
    writes.begin()(
      writeStateOf({
        ok: false,
        dispatched: true,
        answered: false,
        error: {
          code: "auth_required",
          message: "The token was refused",
          retryable: false,
          connector: "tickets",
          writeOutcome: "unknown",
          reconciliationRequired: true,
          nextAction: { tool: "authorize_connector", arguments: { connector: "tickets" } },
        },
      } as never),
    );
    const { error } = finished(writes);
    expect(error.message).toMatch(/^A write this program sent failed authorization after it left/);
    expect(error.unknownWrites[0]!.message).toBe("Approve it");
  });
});
