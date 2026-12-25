import { routeNames } from "../../agent-routes.js";
import type { AgentRouteNames } from "../../types.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  googleHarness,
  type GoogleCall,
  type GoogleReply,
  type GoogleRoute,
} from "../../../test/fixtures/google-provider.js";
import { installOwnedTransport } from "../../../test/fixtures/owned-transport.js";
import { drive } from "./index.js";
import { driveIndex } from "./lib/hatch.js";
import { DRIVE_VALUE_SAFETY } from "./safety.js";
import { reviewProblems } from "../../../test/fixtures/value-safety.js";
import candidates from "./evidence/value-safety.json";
import source from "./evidence/openapi.json";
import { accessTokens } from "../../access-tokens.js";
import { issueAgentToken } from "../../../test/helpers/agent-tokens.js";
import { mcpRpc, readJsonRpc } from "../../../test/fixtures/http.js";
import { memoryStorage } from "../../storage/memory.js";
import { createTestConnecta, makeRegistry, silentLogger } from "../../../test/helpers.js";
import type { AuthenticatedIdentity, Connector } from "../../types.js";

const sizing = vi.hoisted(() => ({ oversized: undefined as ((value: unknown) => boolean) | undefined }));
vi.mock("../_shared/google/result-size.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../_shared/google/result-size.js")>();
  return {
    ...actual,
    jsonBytes: (value: unknown) => (sizing.oversized?.(value) ? 1_000_000_000 : actual.jsonBytes(value)),
  };
});

const ACCESS_TOKEN = "q7J4x9N2v6C8r3L5";
const harness = googleHarness(drive, {
  name: "files",
  purpose: "Church staff documents",
  subject: "pastor@church.example",
  accessToken: ACCESS_TOKEN,
});
const { calls, connection, context, call } = harness;
beforeEach(() => {
  sizing.oversized = undefined;
});

const GOOGLE_ERROR = (code: number, reason: string, message: string) => ({
  status: code,
  body: { error: { code, message, errors: [{ reason, message }] } },
});

const serialized = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

describe("reading content", () => {
  function metadata(file: Record<string, unknown>): GoogleRoute {
    return (request) =>
      request.url.searchParams.get("fields") ? { body: { id: "f1", name: "F", ...file } } : undefined;
  }

  it("words a byte-bound cut as each surface reaches the tool, in whole phrases", async () => {
    const meta = metadata({ mimeType: "text/plain", size: "300000" });
    harness.route = (request) => meta(request) ?? { payload: "é".repeat(150_000), contentType: "text/plain" };
    const raise = async (routes: AgentRouteNames) => {
      const result = await call(
        connection(),
        "get_file_content",
        { fileId: "f1", maxChars: 100_000 },
        {
          ...context(),
          routes,
        },
      );
      return /raise (maxBytes[^\]]*) to read more\]$/.exec(result.content)?.[1];
    };
    expect(await raise(routeNames("meta"))).toBe("maxBytes (up to 4194304, for a direct call_tool only)");
    for (const surface of ["native", "native-code"] as const)
      expect(await raise(routeNames(surface)), surface).toBe(
        "maxBytes (up to 4194304, when calling this tool directly)",
      );
  });

  it("INV-1 INV-5 INV-9: preserves Drive error facts, guarded decisions and reviewed metadata dispatch", async () => {
    installOwnedTransport();
    const meta = metadata({ mimeType: "application/vnd.google-apps.document", capabilities: { canDownload: true } });
    const message = "Request refused.";
    harness.route = (request) => meta(request) ?? GOOGLE_ERROR(403, "exportSizeLimitExceeded", message);
    const failure = await call(connection(), "get_file_content", { fileId: "f1" }).catch((error) => error);
    expect(failure).toMatchObject({
      code: "connector_call_failed",
      retryable: false,
      message:
        "Google Drive: Request refused. The item is larger than Google will export in this format. Download the original file instead, or export a smaller part.",
    });

    calls.length = 0;
    harness.route = (request) => meta(request) ?? GOOGLE_ERROR(403, "domainPolicy", message);
    const policy = await call(connection(), "get_file_content", { fileId: "f1" }).catch((error) => error);
    expect(policy).toMatchObject({ code: "provider_permission_denied", retryable: false });
    expect(policy.message).toContain("domain policy");
    expect(policy.message).not.toContain("export");

    for (const problems of Object.values(
      reviewProblems({ table: DRIVE_VALUE_SAFETY, index: driveIndex, source, candidates }),
    ))
      expect(problems).toEqual([]);
    const connector = connection();
    for (const [name, args, path] of [
      ["search_files", {}, "items[].name"],
      ["list_folder_items", { folderId: "root" }, "items[].name"],
      ["list_shared_drives", {}, "items[].name"],
      ["list_permissions", { fileId: "f1" }, "items[].displayName"],
      ["get_file", { fileId: "f1" }, "name"],
      ["get_file_content", { fileId: "f1", maxChars: 2 }, "content"],
    ] as const) {
      harness.route = (request) =>
        request.url.searchParams.get("alt") === "media"
          ? { payload: "abcdef", contentType: "text/plain" }
          : {
              body: {
                id: "f1",
                name: "N".repeat(40_000),
                mimeType: "text/plain",
                files: [{ id: "f1", name: "N".repeat(40_000) }],
                drives: [{ id: "d1", name: "N".repeat(40_000) }],
                permissions: [{ id: "p1", displayName: "N".repeat(40_000) }],
              },
            };
      const selected = await call(connector, name, { ...args, fields: ["id"] });
      expect(selected.truncated, name).toContain(path);
      if (selected.items) {
        expect(selected.items[0].truncated, name).toContain(path.replace("items[].", ""));
        expect(Object.keys(selected.items[0]).sort()).toEqual(["id", "truncated"]);
      } else expect(Object.keys(selected).sort()).toEqual(["id", "truncated"]);
    }
    for (const args of [
      { method: "DELETE", path: "/files/f1" },
      { method: "POST", path: "/files", body: { parents: ["old-[redacted]"] } },
      { method: "POST", path: "/files", body: { mimeType: "text/[redacted]" } },
      { method: "DELETE", path: "/files/trash" },
      { method: "POST", path: "/files/f1/watch", body: {} },
      { method: "POST", path: "/files/f1/download", body: {} },
      { method: "POST", path: "/files/f1/permissions", body: { type: "anyone", role: "reader" } },
      { method: "PATCH", path: "/files/f1/permissions/p1", body: { role: "owner" } },
      {
        method: "PATCH",
        path: "/files/f1/permissions/p1",
        query: { transferOwnership: true },
        body: { role: "writer" },
      },
      { method: "POST", path: "/files", query: { uploadType: "media" }, body: { name: "x" } },
    ]) {
      calls.length = 0;
      const before = harness.tokenCalls;
      const error = await call(connector, "drive_api_write", args).catch((e) => e);
      expect(error).toMatchObject({ code: "invalid_args" });
      if (args.path === "/files/f1/permissions") expect(error.message).toContain("share_file");
      if (args.query?.transferOwnership)
        expect(error.message).toContain(
          "transferOwnership is outside the Drive hatch: explicit ownership transfer and administrator authority are unavailable. Moving an item into a shared drive can still transfer its ownership to that drive.",
        );
      expect(calls).toEqual([]);
      expect(harness.tokenCalls).toBe(before);
    }
    for (const [tool, args] of [
      ["get_file", { fileId: "generateCseToken" }],
      ["drive_api_read", { path: "/files/generateCseToken" }],
      ["drive_api_read", { path: "/files/%67enerateCseToken" }],
      ["drive_api_read", { path: "/files/f1", query: { alt: "media" } }],
      ["get_file", { fileId: "f1", fields: ["madeUp"] }],
      ["search_files", { fields: ["madeUp"] }],
    ] as const) {
      calls.length = 0;
      await expect(call(connector, tool, args)).rejects.toMatchObject({ code: "invalid_args" });
      expect(calls).toEqual([]);
    }
    for (const reply of [
      GOOGLE_ERROR(500, "backendError", "Lookup failed"),
      { network: true },
      {
        stream: new ReadableStream({
          start(c) {
            c.error(new Error("broken"));
          },
        }),
      },
    ] as GoogleReply[]) {
      calls.length = 0;
      harness.route = () => reply;
      const error = await call(connector, "move_file", { fileId: "f1", folderId: "root" }).catch((e) => e);
      expect(error.message).not.toMatch(/outcome is unknown|may have been applied/);
      expect(error.writeOutcome).toBeUndefined();
      expect(
        calls.map((c) => c.method),
        JSON.stringify(error),
      ).toEqual(["GET"]);
    }
    calls.length = 0;
    harness.route = () => ({ body: { "pa[redacted]rents": ["old-1"] } });
    await expect(call(connector, "move_file", { fileId: "f1", folderId: "root" })).rejects.toMatchObject({
      code: "connector_call_failed",
    });
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    for (const parents of [[], ["old-1"], ["root"], undefined]) {
      calls.length = 0;
      harness.route = (r) =>
        r.method === "GET"
          ? { body: parents === undefined ? {} : { parents } }
          : GOOGLE_ERROR(500, "backendError", "Move failed");
      const error = await call(connector, "move_file", { fileId: "f1", folderId: "root" }).catch((e) => e);
      expect(error).toMatchObject({ code: "connector_call_failed", retryable: false, writeOutcome: "unknown" });
      expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
      expect(calls[1]!.url.searchParams.get("removeParents")).toBe(parents?.includes("old-1") ? "old-1" : null);
    }
    for (const parents of [["[redacted]"], [`old-${ACCESS_TOKEN}-parent`], "[redacted]", null]) {
      calls.length = 0;
      harness.route = () => ({ body: { parents } });
      const error = await call(connector, "move_file", { fileId: "f1", folderId: "root" }).catch((e) => e);
      expect(error).toMatchObject({ code: "connector_call_failed" });
      expect(error.writeOutcome).toBeUndefined();
      expect(
        calls.map((c) => c.method),
        JSON.stringify(error),
      ).toEqual(["GET"]);
    }
    for (const metadata of [
      { mimeType: `text/${ACCESS_TOKEN}` },
      { mimeType: "[redacted]" },
      { "mi[redacted]meType": "text/plain" },
      { mimeType: "application/vnd.google-apps.shortcut", shortcutDetails: { targetId: ACCESS_TOKEN } },
      {
        mimeType: "application/vnd.google-apps.shortcut",
        shortcutDetails: { targetId: "ok", targetMimeType: `text/${ACCESS_TOKEN}` },
      },
      { mimeType: "text/plain", capabilities: { canDownload: "[redacted]" } },
    ]) {
      calls.length = 0;
      harness.route = () => ({ body: metadata });
      await expect(call(connector, "get_file_content", { fileId: "f1" })).rejects.toMatchObject({
        code: "connector_call_failed",
      });
      expect(calls).toHaveLength(1);
    }
    calls.length = 0;
    harness.route = () => ({ body: { mimeType: "application/vnd.google-apps.folder", driveId: ACCESS_TOKEN } });
    await expect(call(connector, "list_folder_items", { folderId: "folder1" })).rejects.toMatchObject({
      code: "connector_call_failed",
    });
    expect(calls).toHaveLength(1);
    harness.route = () => ({
      body: {
        id: "f1",
        resourceKey: "private",
        webViewLink: "https://drive.google.com/file/d/f1/view?resourcekey=private",
        clientEncryptionDetails: { decryptionMetadata: { jwt: "private" } },
        description: "See https://drive.google.com/open?id=f1&%72esourcekey=private",
        thumbnailLink: "https://example.com/private",
        appProperties: { label: "ok" },
      },
    });
    const safe = await call(connector, "drive_api_read", { path: "/files/f1" });
    expect(JSON.stringify(safe)).not.toContain("private");
    expect(safe.data.appProperties.label).toBe("ok");
    harness.route = () => ({
      body: { drives: [{ id: "sd1", backgroundImageLink: "https://example.com/private-image" }] },
    });
    const sharedDrives = await call(connector, "drive_api_read", { path: "/drives" });
    expect(sharedDrives.data.drives).toEqual([{ id: "sd1", backgroundImageLink: "[redacted]" }]);
    harness.route = () => ({ body: { revisions: [], nextPageToken: "more" } });
    const first = await call(connector, "drive_api_read", {
      path: "/files/f1/revisions",
      query: { fields: "revisions(id)" },
      fields: ["revisions.id"],
    });
    expect(first.page.hasMore).toBe(true);
    expect(calls.at(-1)!.url.searchParams.get("fields")).toBe("revisions(id),nextPageToken");
    harness.route = () => ({ body: { revisions: [{ id: "v1", modifiedTime: "2026-01-01T00:00:00Z" }] } });
    const last = await call(connector, "drive_api_read", {
      path: "/files/f1/revisions",
      query: { fields: "revisions(id)" },
      fields: ["revisions.id"],
      cursor: first.page.nextCursor,
    });
    expect(last.page).toMatchObject({ hasMore: false });
    expect(last.data.revisions).toEqual([{ id: "v1" }]);
    expect(calls.at(-1)!.url.pathname).toBe("/drive/v3/files/f1/revisions");
    expect(calls.at(-1)!.url.searchParams.get("pageToken")).toBe("more");
    const storage = memoryStorage();
    const app = createTestConnecta({
      connectors: [connector],
      agents: ["assistant"],
      pools: {
        native: { tools: ["files"], members: ["agent:assistant"], surface: "native" },
        reads: { tools: ["files"], members: ["agent:assistant"], surface: "native", readOnly: true },
      },
      publicUrl: "https://connecta.example",
      logger: silentLogger,
      storage,
      accessTokens: accessTokens(storage),
    });
    const token = await issueAgentToken(storage, "assistant");
    const rpc = async (pool: string, method: string, params: Record<string, unknown>) =>
      readJsonRpc(
        await app.fetch(
          mcpRpc(method, params, {
            baseUrl: "https://connecta.example",
            agentPool: pool,
            token,
            id: 1,
            modern: true,
          }),
        ),
      );
    try {
      const catalog = await rpc("reads", "tools/list", {});
      expect(catalog.result.tools.some((t: any) => t.name === "files__drive_api_read")).toBe(true);
      expect(catalog.result.tools.some((t: any) => t.name === "files__WRITE__drive_api_write")).toBe(false);
      harness.route = () => ({ body: { id: "f1", name: "Review.pdf" } });
      calls.length = 0;
      const read = await rpc("native", "tools/call", {
        name: "files__drive_api_read",
        arguments: { path: "/files/f1", fields: ["id"] },
      });
      expect(read.result.isError).toBeFalsy();
      expect(calls.map((c) => c.method)).toEqual(["GET"]);
      calls.length = 0;
      const written = await rpc("native", "tools/call", {
        name: "files__WRITE__drive_api_write",
        arguments: { method: "PATCH", path: "/files/f1", body: { name: "Review.pdf" } },
      });
      expect(written.result.isError).toBeFalsy();
      expect(calls.map((c) => c.method)).toEqual(["PATCH"]);
      calls.length = 0;
      await rpc("reads", "tools/call", {
        name: "files__WRITE__drive_api_write",
        arguments: { method: "PATCH", path: "/files/f1", body: { name: "Denied.pdf" } },
      });
      expect(calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  function ranged(request: GoogleCall, body: Uint8Array): Uint8Array {
    const range = /^bytes=0-(\d+)$/.exec(request.headers.get("range") ?? "");
    return range ? body.subarray(0, Number(range[1]) + 1) : body;
  }

  function lazyBody(total: number, fill: number) {
    const CHUNK = 64 * 1024;
    const seen = { pulled: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (seen.pulled >= total) return controller.close();
          const size = Math.min(CHUNK, total - seen.pulled);
          seen.pulled += size;
          controller.enqueue(new Uint8Array(size).fill(fill));
        },
        cancel() {
          seen.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return { stream, seen, CHUNK };
  }

  it("reads a 17 MiB text body that ignored its range only to the cap, then cancels it", async () => {
    const total = 17 * 1024 * 1024;
    const { stream, seen, CHUNK } = lazyBody(total, 0x61);
    const meta = metadata({ mimeType: "text/plain", size: "5" });
    harness.route = (request) =>
      meta(request) ?? { stream, contentType: "text/plain", headers: { "Content-Length": String(total) } };
    const result = await call(connection(), "get_file_content", { fileId: "f1", maxChars: 10 });
    expect(result.content.startsWith("aaaaaaaaaa\n[… truncated: 10 characters")).toBe(true);
    expect(seen.cancelled).toBe(true);
    expect(seen.pulled).toBeLessThanOrEqual(45 + CHUNK);
  });

  it.each([
    ["honors", true],
    ["ignores", false],
  ])("holds a binary to the cap when metadata understated it and the server %s the range", async (_how, honors) => {
    const body = new Uint8Array(2 * 1024 * 1024).fill(7);
    const meta = metadata({ mimeType: "application/pdf", size: "1" });
    harness.route = (request) =>
      meta(request) ?? {
        status: honors ? 206 : 200,
        payload: honors ? ranged(request, body) : body,
        contentType: "application/pdf",
      };
    for (const [args, said] of [
      [{}, "does not fit"],
      [{ maxBytes: 4 * 1024 * 1024 }, "more than 1048576 bytes"],
    ] as const) {
      const result = await call(connection(), "get_file_content", { fileId: "f1", ...args });
      expect(result).toMatchObject({ format: "unavailable" });
      expect(result.content).toBeUndefined();
      expect(result.note).toContain(said);
    }
  });

  it("cuts text without leaving a fragment of a sent secret", async () => {
    const meta = metadata({ mimeType: "text/plain", size: "300" });
    harness.route = (request) =>
      meta(request) ?? { payload: `${"a".repeat(95)}${ACCESS_TOKEN}${"b".repeat(100)}`, contentType: "text/plain" };
    const result = await call(connection(), "get_file_content", { fileId: "f1", maxChars: 100 });
    expect(result.content).not.toContain(ACCESS_TOKEN.slice(0, 5));
  });

  it("fails a 416 that does not say the file is empty", async () => {
    const meta = metadata({ mimeType: "text/plain", size: "5" });
    harness.route = (request) =>
      meta(request) ?? {
        ...GOOGLE_ERROR(416, "requestedRangeNotSatisfiable", "Request range not satisfiable"),
        headers: { "Content-Range": "bytes */9" },
      };
    await expect(call(connection(), "get_file_content", { fileId: "f1" })).rejects.toMatchObject({
      code: "connector_call_failed",
    });
  });
});

describe("every default result crosses into execute_code", { timeout: 60_000 }, () => {
  const BUDGET = 196_608;
  const worst = (chars: number) => "\u{1F600}\u0001".repeat(Math.ceil(chars / 2)).slice(0, chars * 2);
  const longEmail = `${"a".repeat(64)}@${"b".repeat(250)}.example`;
  const worstFile = (index: number) => ({
    id: `f${index}`.padEnd(44, "x"),
    name: worst(32_767),
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    parents: ["p".repeat(44)],
    driveId: "d".repeat(44),
    size: "9007199254740991",
    modifiedTime: "2026-09-30T12:00:00.000Z",
    webViewLink: `https://drive.google.com/file/d/${"x".repeat(44)}/view?usp=drivesdk`,
    trashed: false,
    owners: [{ emailAddress: longEmail }],
    shortcutDetails: { targetId: "t".repeat(44), targetMimeType: "application/vnd.google-apps.spreadsheet" },
  });

  it("stops a page that would outgrow maxBytes, and resumes at the first row left out", async () => {
    const rows = Array.from({ length: 100 }, (_, index) => ({
      ...worstFile(index),
      id: `r${index}`,
      name: worst(1_000),
    }));
    harness.route = (request) =>
      request.url.searchParams.get("pageToken") === "second"
        ? { body: { files: [{ id: "last" }] } }
        : { body: { files: rows, nextPageToken: "second" } };
    for (const maxBytes of [undefined, 65_536, 100_000]) {
      calls.length = 0;
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 200; guard += 1) {
        const result = await call(connection(), "search_files", {
          limit: 100,
          ...(maxBytes ? { maxBytes } : {}),
          ...(cursor ? { cursor } : {}),
        });
        expect(serialized(result)).toBeLessThanOrEqual(maxBytes ?? BUDGET);
        expect(result.items.length).toBeGreaterThan(0);
        seen.push(...result.items.map((file: any) => file.id));
        if (!result.page.hasMore) break;
        cursor = result.page.nextCursor;
      }
      expect(seen).toEqual([...rows.map((row) => row.id), "last"]);
      expect(calls.every((entry) => entry.url.searchParams.get("pageSize") === "100")).toBe(true);
    }
    calls.length = 0;
    const whole = await call(connection(), "search_files", { limit: 100, maxBytes: 4 * 1024 * 1024 });
    expect(whole.items).toHaveLength(100);
    expect(whole.page.hasMore).toBe(true);
  });
});

describe("an empty name search for a file id", () => {
  const FILE_ID = "1Xk9bQ2vR7mT4pL0sW3yZ8cN5dF6gH1jK";
  const searchFiles = (query: string, files: unknown[] = [], nextPageToken?: string) => {
    harness.route = (request) =>
      request.url.pathname.endsWith("/files")
        ? { body: { files, ...(nextPageToken ? { nextPageToken } : {}) } }
        : undefined;
    return call(connection(), "search_files", { query });
  };

  it("points to get_file with one Drive request and no echoed value", async () => {
    for (const query of [
      `name = '${FILE_ID}'`,
      `name contains '${FILE_ID}' and mimeType = 'application/pdf'`,
      `not (mimeType = 'application/pdf') and (name = '${FILE_ID}')`,
    ]) {
      calls.length = 0;
      const result = await searchFiles(query);
      expect(result).toEqual({
        items: [],
        page: { hasMore: false },
        hint: { reason: "name_looks_like_file_id", tool: "get_file", message: expect.stringContaining("get_file") },
      });
      expect(JSON.stringify(result)).not.toContain(FILE_ID);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url.searchParams.get("q")).toBe(`(${query}) and trashed = false`);
    }
  });

  it("stays silent for names, matches, continued listings, parent queries and any negated or unclear name", async () => {
    for (const [query, files, token] of [
      ["name contains 'budget'", []],
      ["name = 'Quarterly budget 2026 final draft'", []],
      [`name = '${FILE_ID}'`, [{ id: FILE_ID, name: FILE_ID }]],
      [`name = '${FILE_ID}'`, [], "more"],
      [`'${FILE_ID}' in parents`, []],
      [`not name contains '${FILE_ID}'`, []],
      [`not (name contains '${FILE_ID}') and mimeType = 'application/pdf'`, []],
      [`mimeType = 'application/pdf' and not (starred = true and (name = '${FILE_ID}'))`, []],
      [`name = '${FILE_ID}' or not starred = true`, []],
      [`(name = '${FILE_ID}'`, []],
      [`fullText contains 'name = \\'${FILE_ID}\\''`, []],
    ] as [string, unknown[], string?][]) {
      expect((await searchFiles(query, files, token)).hint).toBeUndefined();
    }
  });
});

describe("Drive's request defaults", () => {
  beforeEach(() => {
    installOwnedTransport();
  });

  it("sends supportsAllDrives on file reads and writes, which Drive needs to reach shared drives", async () => {
    harness.route = () => ({ body: { id: "f1", name: "F", mimeType: "text/plain" } });
    await call(connection(), "get_file", { fileId: "f1" });
    await call(connection(), "trash_file", { fileId: "f1" });
    expect(calls.map((entry) => `${entry.method} ${entry.url.searchParams.get("supportsAllDrives")}`)).toEqual([
      "GET true",
      "PATCH true",
    ]);
  });

  it("shares with a person without Drive's default notification email unless asked", async () => {
    harness.route = () => ({ body: { id: "p1", type: "user", role: "reader", emailAddress: "alice@example.com" } });
    await call(connection(), "share_file", {
      fileId: "f1",
      type: "user",
      role: "reader",
      emailAddress: "alice@example.com",
    });
    expect(calls.at(-1)!.url.searchParams.get("sendNotificationEmail")).toBe("false");
  });
});

describe("a cursor resumes only the listing, and the page, it was issued for", () => {
  const ids = Array.from({ length: 100 }, (_, index) => `r${String(index).padStart(2, "0")}`);
  const rowsOf = (order: readonly string[]) => order.map((id) => ({ id, name: `${id}-${"n".repeat(1_900)}` }));
  const SMALL = { maxBytes: 65_536, limit: 100 };

  async function firstPage(connector: Connector, args: Record<string, unknown> = {}) {
    harness.route = () => ({ body: { files: rowsOf(ids), nextPageToken: "second" } });
    const first = await call(connector, "search_files", { ...SMALL, ...args });
    expect(first.items.length).toBeGreaterThan(0);
    expect(first.items.length).toBeLessThan(ids.length);
    return first;
  }

  it("carries no sent secret Google echoes in a page token inside the cursor", async () => {
    harness.route = () => ({ body: { files: [{ id: "r00", name: "r00" }], nextPageToken: `next-${ACCESS_TOKEN}` } });
    const listed = await call(connection(), "search_files", { limit: 1 });
    const decode = (text: string) =>
      new TextDecoder().decode(
        Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)),
      );
    const envelope = decode(String(listed.page.nextCursor));
    const [pageToken] = JSON.parse(decode(JSON.parse(envelope).c));
    expect(pageToken).toContain("[redacted]");
    for (const text of [envelope, pageToken]) expect(text).not.toContain(ACCESS_TOKEN.slice(0, 8));
  });

  it("refuses a row that fits no result rather than return an empty page that never advances", async () => {
    harness.route = () => ({ body: { files: rowsOf(ids), nextPageToken: "second" } });
    sizing.oversized = (value) =>
      Array.isArray((value as { items?: unknown[] })?.items) && (value as { items: unknown[] }).items.length > 0;
    await expect(call(connection(), "search_files", SMALL)).rejects.toMatchObject({
      code: "connector_call_failed",
      message: expect.stringContaining("does not fit"),
    });
  });

  it.each([
    ["reordered", (order: string[]) => [...order].reverse()],
    ["missing an id before the resume point", (order: string[]) => order.slice(1)],
  ])("fails conflict, returning nothing, when the page comes back %s", async (_how, change) => {
    const connector = connection();
    const first = await firstPage(connector);
    harness.route = () => ({ body: { files: rowsOf(change([...ids])), nextPageToken: "second" } });
    const failure = await call(connector, "search_files", { ...SMALL, cursor: first.page.nextCursor }).catch(
      (error) => error,
    );
    expect(failure).toMatchObject({ code: "conflict", retryable: false });
    expect(failure.message).toContain("start the listing again without cursor");
  });

  it("INV-3: refuses cursors from another tool, arguments or delegated caller before any request", async () => {
    const connector = connection();
    const mid = (await firstPage(connector, { query: "name contains 'r'" })).page.nextCursor;
    harness.route = () => ({ body: { files: rowsOf(ids.slice(0, 3)), nextPageToken: "second" } });
    const boundary = (await call(connector, "search_files", { limit: 3 })).page.nextCursor;
    calls.length = 0;
    for (const [name, args] of [
      ["search_files", { ...SMALL, query: "name contains 'q'", cursor: mid }],
      ["search_files", { ...SMALL, cursor: mid }],
      ["search_files", { ...SMALL, query: "name contains 'r'", orderBy: "name", cursor: mid }],
      ["search_files", { ...SMALL, query: "name contains 'r'", includeTrashed: true, cursor: mid }],
      ["search_files", { ...SMALL, query: "name contains 'r'", corpora: "allDrives", cursor: mid }],
      ["search_files", { limit: 4, cursor: boundary }],
      ["list_folder_items", { folderId: "root", limit: 3, cursor: boundary }],
      ["list_shared_drives", { limit: 3, cursor: boundary }],
      ["list_permissions", { fileId: "f1", limit: 3, cursor: boundary }],
    ] as const) {
      const failure = await call(connector, name, args).catch((error) => error);
      expect(failure, `${name} ${JSON.stringify(args).slice(0, 60)}`).toMatchObject({ code: "invalid_args" });
      expect(failure.message).toMatch(/different (call|listing)/);
    }
    expect(calls).toEqual([]);

    const delegated = connection({
      subject: (who: AuthenticatedIdentity) => `${who.principal?.id}@org.example`,
    });
    const registry = makeRegistry([delegated], { storage: harness.storage });
    const callerContext = (id: string) =>
      registry
        .scoped({
          connectorIds: "all",
          caller: {
            authenticated: true,
            identity: {
              actor: { kind: "test-users", id, namespace: "https://identity.test" },
              subject: { namespace: "https://identity.test", id },
              principal: { namespace: "https://identity.test", id },
              interactive: true,
            },
          },
        })
        .contextFor("files", "https://connecta.example");
    harness.route = (request) => {
      const continued = request.url.searchParams.has("pageToken");
      const id = continued ? "second" : "first";
      return {
        body: {
          files: [{ id }],
          drives: [{ id }],
          permissions: [{ id, role: "reader" }],
          ...(continued ? {} : { nextPageToken: "native-next" }),
        },
      };
    };
    for (const [name, args] of [
      ["search_files", { limit: 1 }],
      ["list_folder_items", { folderId: "root", limit: 1 }],
      ["list_shared_drives", { limit: 1 }],
      ["list_permissions", { fileId: "f1", limit: 1 }],
    ] as const) {
      const first = await call(delegated, name, { ...args, maxBytes: 131_072, fields: ["id"] }, callerContext("alice"));
      expect(first.items.map((item: any) => item.id)).toEqual(["first"]);
      expect(first.page.nextCursor).toBeTypeOf("string");
      const continuation = { ...args, cursor: first.page.nextCursor };
      const before = { tokens: harness.tokenCalls, requests: calls.length };
      await expect(call(delegated, name, continuation, callerContext("bob"))).rejects.toMatchObject({
        code: "invalid_args",
      });
      const unsigned = JSON.parse(atob(first.page.nextCursor.replace(/-/g, "+").replace(/_/g, "/"))).c;
      await expect(call(delegated, name, { ...args, cursor: unsigned }, callerContext("alice"))).rejects.toMatchObject({
        code: "invalid_args",
      });
      expect({ tokens: harness.tokenCalls, requests: calls.length }).toEqual(before);
      for (const presentation of [
        { maxBytes: 65_536, fields: ["id"] },
        { maxBytes: 131_072, fields: name === "list_permissions" ? ["id", "role"] : ["id", "name"] },
        {},
      ]) {
        const continued = await call(delegated, name, { ...continuation, ...presentation }, callerContext("alice"));
        expect(continued.items.map((item: any) => item.id)).toEqual(["second"]);
        expect(continued.page).toEqual({ hasMore: false });
      }
    }
  });
});

describe("nothing is lost silently, and nothing outgrows its result", () => {
  describe("the final-size guard", () => {
    it("refuses an oversized read rather than return it", async () => {
      sizing.oversized = (value) => (value as any)?.id === "huge";
      harness.route = () => ({ body: { id: "huge" } });
      const failure = await call(connection(), "get_file", { fileId: "huge" }).catch((error) => error);
      expect(failure).toMatchObject({ code: "connector_call_failed", retryable: false });
      expect(failure.message).toContain("nothing is returned");
      expect(failure.message).toContain("196608");
    });

    it("tells a write that applied to re-read, never to repeat", async () => {
      const restore = installOwnedTransport();
      try {
        sizing.oversized = (value) => (value as any)?.trashed === true;
        harness.route = () => ({ body: { id: "f1", trashed: true } });
        const failure = await call(connection(), "trash_file", { fileId: "f1" }).catch((error) => error);
        expect(failure).toMatchObject({ code: "connector_call_failed", retryable: false });
        expect(failure.message).toContain("trash_file applied");
        expect(failure.message).toContain("do not repeat the write");
        expect(calls.filter((entry) => entry.method === "PATCH")).toHaveLength(1);
      } finally {
        restore.restore();
      }
    });
  });

  describe("cursors", () => {
    it("fingerprints Drive's raw ids, so ids alike for 1,100 characters still differ", async () => {
      const prefix = "a".repeat(1_100);
      const page = (suffix: string) =>
        Array.from({ length: 100 }, (_, index) => ({ id: `${prefix}${suffix}${index}`, name: "n".repeat(1_900) }));
      harness.route = () => ({ body: { files: page("x"), nextPageToken: "more" } });
      const connector = connection();
      const first = await call(connector, "search_files", { limit: 100, maxBytes: 65_536 });
      expect(first.items[0].id).toBeUndefined();
      expect(first.items[0].truncated).toContain("id");
      harness.route = () => ({ body: { files: page("y"), nextPageToken: "more" } });
      await expect(
        call(connector, "search_files", { limit: 100, maxBytes: 65_536, cursor: first.page.nextCursor }),
      ).rejects.toMatchObject({ code: "conflict" });
    });
  });
});
