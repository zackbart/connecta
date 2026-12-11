import { describe, expect, it } from "vitest";
import { CatalogService } from "../src/catalog-service.js";
import { api } from "../src/connectors/api.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { createMetaTools } from "../src/meta-tools.js";
import { memoryStorage } from "../src/storage/memory.js";
import { classifyTool, isWriteLike } from "../src/tool-safety.js";
import type { Connector } from "../src/types.js";
import { httpDownstream } from "./fixtures/downstream-mcp.js";
import { makeRegistry } from "./helpers.js";

const BASE = "https://connecta.test";

function connection(kind: "custom" | "api" | "mcp", readOnly?: boolean) {
  let dispatched = 0;
  const tools = [
    { name: "read", description: "Read a record", annotations: { readOnlyHint: true } },
    { name: "write", description: "Write a record", annotations: { readOnlyHint: false } },
    { name: "unknown", description: "An unclassified operation" },
    {
      name: "contradiction",
      description: "Contradictory behavior hints",
      annotations: { readOnlyHint: true, destructiveHint: true },
    },
  ];
  const call = () => {
    dispatched++;
    return { ok: true };
  };
  let connector: Connector;
  if (kind === "api") {
    connector = api("notes", {
      ...(readOnly !== undefined ? { readOnly } : {}),
      tools: tools
        .filter((tool) => tool.name !== "unknown")
        .map((tool) => ({ ...tool, annotations: tool.annotations!, handler: call })),
    });
  } else if (kind === "mcp") {
    const downstream = httpDownstream((server) => {
      for (const tool of tools)
        server.registerTool(
          tool.name,
          { description: tool.description, ...(tool.annotations ? { annotations: tool.annotations } : {}) },
          async () => {
            call();
            return { content: [{ type: "text", text: "ok" }] };
          },
        );
    });
    connector = remoteMcp("notes", {
      url: downstream.url,
      auth: { type: "headers", headers: {} },
      ...(readOnly !== undefined ? { readOnly } : {}),
      _transportFactory: downstream.transport,
    });
  } else {
    connector = {
      id: "notes",
      ...(readOnly !== undefined ? { readOnly } : {}),
      listTools: async () => tools,
      callTool: async () => call(),
    };
  }
  return { connector, dispatched: () => dispatched };
}

describe.each(["custom", "api", "mcp"] as const)("%s connector readOnly", (kind) => {
  it("INV-1 INV-2: lists non-read tools as not callable and refuses both direct call paths before dispatch", async () => {
    const state = connection(kind, true);
    const registry = makeRegistry([state.connector], { classification: { notes: { contradiction: "hidden" } } });
    const service = new CatalogService(registry, BASE);
    const meta = createMetaTools(registry, BASE, { readOnly: false });
    const writes = ["write", ...(kind === "api" ? [] : ["unknown"])];
    const page = await service.search({ connector: "notes", safety: "all" });
    expect(page.entries.map((entry) => [entry.tool.address, entry.tool.callable])).toEqual([
      ["notes.read", undefined],
      ...writes.map((name) => [`notes.${name}`, false]),
    ]);
    for (const name of writes) {
      const described = await service.describe({ address: `notes.${name}` });
      expect(described[0]).toMatchObject({ classification: "write", callable: false });
      expect(described[0]).not.toHaveProperty("error");
      for (const invoke of [meta.callTool, meta.callDestructiveTool]) {
        const result = await invoke({ address: `notes.${name}`, args: {} });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({ error: { code: "read_only_endpoint", retryable: false } });
        expect(result.structuredContent).toMatchObject({
          error: { message: expect.stringContaining("This connection refuses writes to this tool") },
        });
      }
    }
    expect(state.dispatched()).toBe(0);
    expect((await meta.callTool({ address: "notes.read" })).isError).not.toBe(true);
    expect(state.dispatched()).toBe(1);
    expect(await service.describe({ address: "notes.contradiction" })).toMatchObject([
      { errorDetails: { code: "unknown_tool" } },
    ]);
    for (const address of ["notes.contradiction", "notes.update_record"]) {
      const guessed = await meta.callTool({ address, args: {} });
      expect(guessed.structuredContent).toMatchObject({
        error: {
          code: "unknown_tool",
          message: expect.stringContaining("Writes refused here are listed by search with callable: false."),
        },
      });
    }
    expect(state.dispatched()).toBe(1);
  });

  it("INV-2: defaults writable and connector false cannot reopen a read-only endpoint", async () => {
    for (const readOnly of [undefined, false]) {
      const state = connection(kind, readOnly);
      const registry = makeRegistry([state.connector]);
      const writable = createMetaTools(registry, BASE, { readOnly: false });
      expect((await writable.callDestructiveTool({ address: "notes.write" })).isError).not.toBe(true);
      const restricted = new CatalogService(registry, BASE, { readOnly: true });
      expect(
        (await restricted.search({ connector: "notes", query: "" })).entries.map((entry) => [
          entry.tool.address,
          entry.tool.callable,
        ]),
      ).toEqual([
        ["notes.read", undefined],
        ...["write", ...(kind === "api" ? [] : ["unknown"]), "contradiction"].map((name) => [`notes.${name}`, false]),
      ]);
      const refused = await createMetaTools(registry, BASE, { readOnly: true }).callDestructiveTool({
        address: "notes.write",
      });
      expect(refused.structuredContent).toMatchObject({ error: { code: "read_only_endpoint" } });
      expect(state.dispatched()).toBe(1);
    }
  });
});

it("INV-2 INV-4: result paging rechecks connector readOnly after a policy change", async () => {
  const storage = memoryStorage();
  const connector = api("notes", {
    tools: [
      {
        name: "read",
        description: "Read a long record",
        annotations: { readOnlyHint: true },
        handler: () => "x".repeat(5000),
      },
      {
        name: "write",
        description: "Write a long record",
        annotations: { readOnlyHint: false },
        handler: () => "x".repeat(5000),
      },
    ],
  });
  const registry = () => makeRegistry([connector], { storage, maxResultBytes: 1000 });
  const before = createMetaTools(registry(), BASE, { readOnly: false });
  const handle = async (address: string) => {
    const result = await before.callDestructiveTool({ address });
    const notice = JSON.parse(result.content[0]!.text!.split("\n")[0]!);
    expect(notice.resultId).toEqual(expect.any(String));
    return notice.resultId as string;
  };
  const writeId = await handle("notes.write");
  const readId = await handle("notes.read");
  connector.readOnly = true;
  const after = createMetaTools(registry(), BASE, { readOnly: false });
  expect((await after.readResult({ id: writeId })).isError).toBe(true);
  expect((await after.readResult({ id: readId })).isError).not.toBe(true);
});

it("INV-2 INV-4: result paging refuses a write's result on a read-only endpoint that did not mint it", async () => {
  const storage = memoryStorage();
  const connector = api("notes", {
    tools: [
      {
        name: "read",
        description: "Read a long record",
        annotations: { readOnlyHint: true },
        handler: () => "x".repeat(5000),
      },
      {
        name: "write",
        description: "Write a long record",
        annotations: { readOnlyHint: false },
        handler: () => "x".repeat(5000),
      },
    ],
  });
  const registry = () => makeRegistry([connector], { storage, maxResultBytes: 1000 });
  const writable = createMetaTools(registry(), BASE, { readOnly: false });
  const handle = async (address: string) => {
    const result = await writable.callDestructiveTool({ address });
    const notice = JSON.parse(result.content[0]!.text!.split("\n")[0]!);
    expect(notice.resultId).toEqual(expect.any(String));
    return notice.resultId as string;
  };
  const writeId = await handle("notes.write");
  const readId = await handle("notes.read");
  const readOnly = createMetaTools(registry(), BASE, { readOnly: true });
  expect((await readOnly.readResult({ id: writeId })).isError).toBe(true);
  expect((await readOnly.readResult({ id: readId })).isError).not.toBe(true);
});

it("a malformed read hint is a declared write that a read override cannot make a read", () => {
  for (const readOnlyHint of ["true", 1, null]) {
    const tool = { name: "unclear", annotations: { readOnlyHint } } as never;
    expect(classifyTool(tool, "read"), String(readOnlyHint)).toBe("write");
  }
  expect(classifyTool({ name: "silent" }, "read")).toBe("read");
});

it("a served tool keeps its source's silence, so a read override never makes it replayable", async () => {
  const connector: Connector = { id: "notes", listTools: async () => [{ name: "sync" }], callTool: async () => null };
  const registry = makeRegistry([connector], { classification: { notes: { sync: "read" } } });
  const [served] = await registry.getTools("notes", "https://connecta.test");
  expect(served).toMatchObject({ classification: "read", annotations: { readOnlyHint: true } });
  expect(isWriteLike(served!)).toBe(true);
});
