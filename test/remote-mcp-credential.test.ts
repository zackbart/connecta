import { z } from "zod";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { claimConnectorScopeCleanup } from "../src/connector-scope.js";
import { CredentialVault, encryptedCredentialVault } from "../src/credentials.js";
import { ConnectorCallError } from "../src/errors.js";
import { createMetaTools } from "../src/meta-tools.js";
import { memoryStorage } from "../src/storage/memory.js";
import { buildUiData } from "../src/ui.js";
import { oauthFlowKeys, oauthGrantKeys } from "../src/storage/keys.js";
import type { ConnectorContext, InboundAuth } from "../src/types.js";
import { connectorContext, deferred, spyLogger } from "./fixtures/misc.js";
import { httpDownstream } from "./fixtures/downstream-mcp.js";
import {
  activitySink,
  createTestConnecta,
  fetchTestUiDetails,
  makeRegistry,
  required,
  silentLogger,
  TEST_VAULT_KEY,
} from "./helpers.js";

beforeEach(() => {
  installOwnedTransport();
});

const BASE = "https://connecta.test";
const URL_UNDER_TEST = "https://downstream.test/mcp";

interface Captured {
  headers: Headers;
  body: string;
}

function serveDownstream(): Captured[] {
  const captured: Captured[] = [];
  const downstream = httpDownstream(
    (server) => {
      server.registerTool(
        "echo",
        {
          description: "Echo text back",
          inputSchema: z.object({ text: z.string() }),
          annotations: { readOnlyHint: true },
        },
        async ({ text }) => ({ content: [{ type: "text", text }] }),
      );
    },
    {
      capture: async (request) => {
        captured.push({
          headers: new Headers(request.headers),
          body: request.method === "POST" ? await request.text() : "",
        });
      },
    },
  );
  vi.stubGlobal("fetch", downstream.fetch);
  return captured;
}

function sessionOpenAuthorizations(captured: Captured[]): (string | null)[] {
  return captured
    .filter(
      (entry) => entry.body.includes('"method":"server/discover"') || entry.body.includes('"method":"initialize"'),
    )
    .map((entry) => entry.headers.get("authorization"));
}

function failingTransport(error: Error) {
  return {
    start: async () => {
      throw error;
    },
    send: async () => {},
    close: async () => {},
  };
}

function exposed(value: unknown, seen = new Set<unknown>()): string {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return String(value);
  if (seen.has(value)) return "";
  seen.add(value);
  const parts = Object.entries(value).map(([key, field]) => `${key}: ${exposed(field, seen)}`);
  if (value instanceof Error) parts.push(value.name, value.message, value.stack ?? "", exposed(value.cause, seen));
  return parts.join("\n");
}

function credentialCtx(read: () => string | null): ConnectorContext {
  return {
    storage: memoryStorage(),
    logger: silentLogger,
    baseUrl: BASE,
    credential: {
      get: async () => read(),
      getAll: async () => {
        const value = read();
        return value === null ? null : { value };
      },
    },
  };
}

function vaultlessCtx(): ConnectorContext {
  return connectorContext();
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("remoteMcp() credential auth — the declared slot", () => {
  it("refuses named credential fields at construction", () => {
    expect(() =>
      remoteMcp("down", {
        url: URL_UNDER_TEST,
        auth: {
          type: "credential",
          credential: {
            label: "Service credentials",
            fields: [
              { name: "email", label: "Account email" },
              { name: "apiKey", label: "API key" },
            ],
          },
        },
      }),
    ).toThrow("reads the reserved `value` field only");
  });

  it.each(["X Api Key", "X-Api-Key:", "Api\u00e9Key"])(
    "INV-11: refuses the header name %j at construction",
    (header) => {
      expect(() => remoteMcp("down", { url: URL_UNDER_TEST, auth: { type: "credential", header } })).toThrow(
        "is not a valid HTTP field name",
      );
    },
  );
});

describe("remoteMcp() credential auth — header framing", () => {
  it.each([
    [undefined, "Bearer stored-secret"],
    [null, "stored-secret"],
    ["", "stored-secret"],
    ["  ", "stored-secret"],
    ["Token", "Token stored-secret"],
  ] as const)("scheme %j sends %s", async (scheme, expected) => {
    const captured = serveDownstream();
    const connector = remoteMcp("down", {
      url: URL_UNDER_TEST,
      auth: {
        type: "credential",
        ...(scheme === undefined ? {} : { scheme }),
      },
    });
    const ctx = credentialCtx(() => "stored-secret");

    await expect(connector.listTools(ctx)).resolves.toHaveLength(1);
    await connector.closeScope?.(ctx);

    expect(sessionOpenAuthorizations(captured)).toEqual([expected]);
  });

  it("encodes a nested Basic framing, for a generic hosted server", async () => {
    const captured = serveDownstream();
    const connector = remoteMcp("down", {
      url: URL_UNDER_TEST,
      auth: { type: "credential", scheme: "Bearer Basic" },
    });
    const ctx = credentialCtx(() => "user:secret");

    await expect(connector.listTools(ctx)).resolves.toHaveLength(1);
    await connector.closeScope?.(ctx);

    expect(sessionOpenAuthorizations(captured)).toEqual([`Bearer Basic ${btoa("user:secret")}`]);
  });

  it("sends the credential on a named header when one is declared", async () => {
    const captured = serveDownstream();
    const connector = remoteMcp("down", {
      url: URL_UNDER_TEST,
      auth: { type: "credential", header: "X-Api-Key", scheme: null },
    });
    const ctx = credentialCtx(() => "stored-secret");

    await expect(connector.listTools(ctx)).resolves.toHaveLength(1);
    await connector.closeScope?.(ctx);

    const first = required(captured[0]);
    expect(first.headers.get("x-api-key")).toBe("stored-secret");
    expect(first.headers.get("authorization")).toBeNull();
  });
});

describe("remoteMcp() credential auth — an empty slot", () => {
  it("fails calls with auth_required rather than reaching the downstream", async () => {
    const captured = serveDownstream();
    const connector = remoteMcp("down", {
      url: URL_UNDER_TEST,
      auth: { type: "credential" },
    });
    const ctx = credentialCtx(() => null);

    const err = await connector.callTool("echo", { text: "hi" }, ctx).then(
      () => null,
      (error: unknown) => error,
    );

    expect(err).toBeInstanceOf(ConnectorCallError);
    expect(err).toMatchObject({ code: "auth_required" });
    expect((err as Error).message).toContain("has no stored credential");
    expect((err as Error).message).toContain("authorize_connector");
    expect(captured).toHaveLength(0);
  });

  it("names the vault configuration when there is no vault at all", async () => {
    serveDownstream();
    const connector = remoteMcp("down", {
      url: URL_UNDER_TEST,
      auth: { type: "credential" },
    });

    const err = await connector.listTools(vaultlessCtx()).then(
      () => null,
      (error: unknown) => error,
    );

    expect(err).toMatchObject({ code: "auth_required" });
    expect((err as Error).message).toContain("Configure vault in deployment code");
  });
});

describe("remoteMcp() credential auth — rotation", () => {
  it("reconnects with the replacement without ending the request scope", async () => {
    const captured = serveDownstream();
    const connector = remoteMcp("down", {
      url: URL_UNDER_TEST,
      auth: { type: "credential" },
    });
    let stored = "first-secret";
    const ctx = credentialCtx(() => stored);

    await connector.listTools(ctx);
    expect(sessionOpenAuthorizations(captured)).toEqual(["Bearer first-secret"]);

    stored = "second-secret";
    await connector.listTools(ctx);
    await connector.closeScope?.(ctx);

    expect(sessionOpenAuthorizations(captured)).toEqual(["Bearer first-secret", "Bearer second-secret"]);
  });

  it("fails the next call after the value is wiped", async () => {
    serveDownstream();
    const connector = remoteMcp("down", {
      url: URL_UNDER_TEST,
      auth: { type: "credential" },
    });
    let stored: string | null = "stored-secret";
    const ctx = credentialCtx(() => stored);

    await expect(connector.listTools(ctx)).resolves.toHaveLength(1);

    stored = null;
    await expect(connector.callTool("echo", { text: "hi" }, ctx)).rejects.toMatchObject({ code: "auth_required" });
    await connector.closeScope?.(ctx);
  });

  it("INV-5: a stale credential read cannot replace a newer connected credential", async () => {
    const captured = serveDownstream();
    const connector = remoteMcp("down", { url: URL_UNDER_TEST, auth: { type: "credential" } });
    const ctx = credentialCtx(() => "second-secret");
    const release = deferred<string>();
    vi.spyOn(ctx.credential!, "get").mockImplementationOnce(() => release.promise);
    const first = connector.listTools(ctx);
    const rejected = expect(first).rejects.toMatchObject({ code: "connector_call_failed", retryable: true });
    await connector.listTools(ctx);
    release.resolve("first-secret");
    await rejected;
    await connector.closeScope?.(ctx);
    expect(sessionOpenAuthorizations(captured)).toEqual(["Bearer second-secret"]);
  });

  it("a connect a rotation abandoned settles without unpublishing its replacement, so a later call joins that one", async () => {
    const captured = serveDownstream();
    const downstreamFetch = globalThis.fetch;
    const held = [deferred<void>(), deferred<void>()];
    const arrived = [deferred<void>(), deferred<void>()];
    let handshakes = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (/"method":"(server\/discover|initialize)"/.test(String(init?.body))) {
        const n = handshakes++;
        if (n < held.length) {
          arrived[n]!.resolve();
          await held[n]!.promise;
        }
      }
      return downstreamFetch(input, init);
    });
    const connector = remoteMcp("down", { url: URL_UNDER_TEST, auth: { type: "credential" } });
    let stored = "first-secret";
    const ctx = credentialCtx(() => stored);
    const abandoned = connector.listTools(ctx).then(
      () => "listed",
      () => "refused",
    );
    await arrived[0]!.promise;
    stored = "second-secret";
    const replacement = connector.listTools(ctx).then(
      (tools) => tools.length,
      (error: unknown) => error,
    );
    expect(await Promise.race([arrived[1]!.promise.then(() => "connecting"), replacement])).toBe("connecting");
    held[0]!.resolve();
    expect(await abandoned).toBe("refused");
    const joined = connector.listTools(ctx);
    held[1]!.resolve();
    expect(await replacement).toBe(1);
    await expect(joined).resolves.toHaveLength(1);
    expect(handshakes).toBe(2);
    await connector.closeScope?.(ctx);
    expect(sessionOpenAuthorizations(captured).at(-1)).toBe("Bearer second-secret");
  });

  it.each(["credential", "request"] as const)(
    "INV-5: a delayed %s re-read cannot close a replacement connection",
    async (type) => {
      const captured = serveDownstream();
      let stored = "original-secret";
      let reads = 0;
      const entered = deferred<void>();
      const release = deferred<string>();
      const read = async () => {
        const value = stored;
        if (++reads === 3) {
          entered.resolve();
          return release.promise;
        }
        return value;
      };
      const connector = remoteMcp("down", {
        url: URL_UNDER_TEST,
        auth: type === "request" ? { type, token: read } : { type },
      });
      const ctx = credentialCtx(() => stored);
      ctx.credential!.get = read;
      await connector.listTools(ctx);
      stored = "older-secret";
      const older = connector.listTools(ctx);
      const rejected = expect(older).rejects.toMatchObject({ code: "connector_call_failed", retryable: true });
      await entered.promise;
      stored = "current-secret";
      await connector.listTools(ctx);
      release.resolve("older-secret");
      await rejected;
      await expect(connector.callTool("echo", { text: "still connected" }, ctx)).resolves.toBeDefined();
      await connector.closeScope?.(ctx);
      expect(sessionOpenAuthorizations(captured)).toEqual(["Bearer original-secret", "Bearer current-secret"]);
    },
  );
});

describe("remoteMcp() credential auth — a refused credential", () => {
  it("INV-8: a request scope whose call the downstream refused for authorization peeks no cached catalog", async () => {
    const downstream = httpDownstream(
      (server) => {
        server.registerTool(
          "echo",
          {
            description: "Echo text back",
            inputSchema: z.object({ text: z.string() }),
            annotations: { readOnlyHint: true },
          },
          async ({ text }) => ({ content: [{ type: "text", text }] }),
        );
      },
      { catalogTtlMs: 60_000 },
    );
    const answer = downstream.fetch;
    let refuse = false;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) =>
      refuse && typeof init?.body === "string" && init.body.includes('"method":"tools/call"')
        ? new Response(null, { status: 401 })
        : answer(input, init),
    );
    const storage = memoryStorage();
    const connector = remoteMcp("down", { url: URL_UNDER_TEST, auth: { type: "credential" } });
    const scoped = (): ConnectorContext => ({ ...credentialCtx(() => "stored-secret"), storage, requestScope: {} });
    const listed = scoped();
    await expect(connector.listTools(listed)).resolves.toHaveLength(1);
    await connector.closeScope?.(listed);
    const fresh = scoped();
    expect((await connector.peekCatalog!(fresh))?.tools.map((tool) => tool.name)).toEqual(["echo"]);
    await connector.closeScope?.(fresh);

    refuse = true;
    const refused = scoped();
    await expect(connector.callTool("echo", { text: "hi" }, refused)).rejects.toMatchObject({ code: "auth_required" });
    expect(await connector.peekCatalog!(refused)).toBeUndefined();
    await connector.closeScope?.(refused);
  });
});

describe("remoteMcp() credential auth — a value a header cannot carry", () => {
  const MALFORMED = "sk_live_TOPSECRET\nmore\r";

  function assertNoLeak(text: string): void {
    expect(text).not.toContain("TOPSECRET");
    expect(text).not.toContain("sk_live_");
    expect(text).not.toContain(MALFORMED.trim());
  }

  it("refuses it before framing, and says so without quoting it", async () => {
    const captured = serveDownstream();
    const connector = remoteMcp("down", {
      url: URL_UNDER_TEST,
      auth: { type: "credential" },
    });
    const ctx = credentialCtx(() => MALFORMED);

    const err = await connector.listTools(ctx).then(
      () => null,
      (error: unknown) => error,
    );

    expect(err).toMatchObject({ code: "auth_required" });
    expect((err as Error).message).toContain("re-enter it in this connection in the operator UI");
    expect((err as Error).message).toContain("authorize_connector");
    assertNoLeak((err as Error).message);
    expect(captured).toHaveLength(0);
  });

  it("replaces a transport error that quotes the secret with recovery guidance", async () => {
    const secret = "private-header-secret";
    const connector = remoteMcp("down", {
      url: URL_UNDER_TEST,
      auth: { type: "credential" },
      _transportFactory: () => ({
        start: async () => {
          throw new TypeError(`Cannot send Bearer ${secret}`);
        },
        send: async () => {},
        close: async () => {},
      }),
    });
    const ctx = credentialCtx(() => secret);
    try {
      const err = await connector.listTools(ctx).catch((error: unknown) => error);
      expect(err).toMatchObject({ code: "auth_required" });
      expect((err as Error).message).toContain("authorize_connector");
      expect((err as Error).message).toContain("re-enter it in this connection in the operator UI");
      expect((err as Error).message).not.toContain(secret);
    } finally {
      await connector.closeScope?.(ctx);
    }
  });

  const REENTER = {
    code: "auth_required",
    message: expect.stringContaining("re-enter it in this connection in the operator UI"),
  };
  it.each([
    [
      "a transport error's message",
      (secret: string) => ({
        _transportFactory: () => failingTransport(new TypeError(`Cannot send Bearer ${secret}`)),
      }),
      REENTER,
    ],
    [
      "a transport error's cause",
      (secret: string) => ({
        _transportFactory: () =>
          failingTransport(
            new Error("The transport could not start.", {
              cause: new TypeError(`Invalid header value: Bearer ${secret}`),
            }),
          ),
      }),
      REENTER,
    ],
    [
      "a handshake refusal's body",
      (secret: string) => {
        vi.stubGlobal(
          "fetch",
          async () => new Response(`credential Bearer ${secret} is not accepted`, { status: 403 }),
        );
        return {};
      },
      { code: "provider_permission_denied" },
    ],
    [
      "a transport that cannot be built",
      (secret: string) => ({
        _transportFactory: () => {
          throw new TypeError(`Invalid header value: Bearer ${secret}`);
        },
      }),
      REENTER,
    ],
  ])(
    "a connect failure that quotes the credential in %s keeps it out of the error and every log",
    async (_, failure, expected) => {
      const secret = "private-header-secret";
      const logged: unknown[][] = [];
      const record = (...args: unknown[]) => void logged.push(args);
      const logger = { debug: record, info: record, warn: record, error: record };
      const connector = remoteMcp("down", {
        url: URL_UNDER_TEST,
        auth: { type: "credential" },
        logger,
        ...failure(secret),
      });
      const ctx = { ...credentialCtx(() => secret), logger };
      try {
        const err = await connector.listTools(ctx).catch((error: unknown) => error);
        expect(err).toMatchObject(expected);
        expect(exposed(err)).not.toContain(secret);
        expect(exposed(logged)).not.toContain(secret);
      } finally {
        await connector.closeScope?.(ctx);
      }
    },
  );

  it.each([
    ["a transport error", () => failingTransport(new TypeError("Cannot send private-header-secret"))],
    [
      "a transport that cannot be built",
      () => {
        throw new TypeError("Invalid header value: private-header-secret");
      },
    ],
  ])(
    "a connect failure that quotes the bare credential in %s keeps it out of the error and every log",
    async (_, transport) => {
      const secret = "private-header-secret";
      const logged: unknown[][] = [];
      const record = (...args: unknown[]) => void logged.push(args);
      const logger = { debug: record, info: record, warn: record, error: record };
      const connector = remoteMcp("down", {
        url: URL_UNDER_TEST,
        auth: { type: "credential" },
        logger,
        _transportFactory: transport,
      });
      const ctx = { ...credentialCtx(() => secret), logger };
      try {
        const err = await connector.listTools(ctx).catch((error: unknown) => error);
        expect(err).toMatchObject(REENTER);
        expect(exposed(err)).not.toContain(secret);
        expect(exposed(logged)).not.toContain(secret);
      } finally {
        await connector.closeScope?.(ctx);
      }
    },
  );

  it("tells a call whose header the runtime refused, quoting it, to re-enter the credential", async () => {
    const secret = "private-header-secret";
    serveDownstream();
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (typeof init?.body === "string" && init.body.includes('"method":"tools/call"'))
        throw new TypeError(`Invalid header value: Bearer ${secret}`);
      return answer(input, init);
    });
    const connector = remoteMcp("down", { url: URL_UNDER_TEST, auth: { type: "credential" } });
    const ctx = credentialCtx(() => secret);
    try {
      await connector.listTools(ctx);
      const err = await connector.callTool("echo", { text: "hi" }, ctx).catch((error: unknown) => error);
      expect(err).toMatchObject({ code: "auth_required" });
      expect((err as Error).message).toContain("re-enter it in this connection in the operator UI");
      expect((err as Error).message).not.toContain(secret);
    } finally {
      await connector.closeScope?.(ctx);
    }
  });

  it("keeps it out of every surface an agent or operator can read", async () => {
    serveDownstream();
    const connector = remoteMcp("down", {
      url: URL_UNDER_TEST,
      auth: { type: "credential" },
    });
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    await vault.set("down", MALFORMED, "user_1");
    const registry = makeRegistry([connector], {
      storage,
      credentialVault: vault,
    });

    const activity = activitySink();
    const result = await createMetaTools(registry, BASE, {
      activity: activity.activity,
    }).callTool({
      address: "down.echo",
      args: { text: "hi" },
    });
    expect(result.isError).toBe(true);
    assertNoLeak(JSON.stringify(result));

    assertNoLeak(JSON.stringify(await registry.statusFor("down", BASE)));

    assertNoLeak(JSON.stringify(await connector.testCredential!(MALFORMED, registry.contextFor("down", BASE))));

    assertNoLeak(JSON.stringify(activity.events));

    const err = await connector.callTool("echo", { text: "hi" }, registry.contextFor("down", BASE)).then(
      () => null,
      (error: unknown) => error,
    );
    assertNoLeak(`${(err as Error).message}${(err as Error).stack ?? ""}`);
  });
});

describe("remoteMcp() credential auth — the Test action", () => {
  it("closes its own probe scope only when no route claimed the cleanup", async () => {
    serveDownstream();
    const connector = remoteMcp("down", { url: URL_UNDER_TEST, auth: { type: "credential" } });
    const close = connector.closeScope!.bind(connector);
    const closeScope = vi.fn(close);
    connector.closeScope = closeScope;
    const registry = makeRegistry([connector], {
      storage: memoryStorage(),
      credentialVault: new CredentialVault(memoryStorage(), TEST_VAULT_KEY),
    });
    expect(await connector.testCredential!("candidate-secret", registry.contextFor("down", BASE))).toMatchObject({
      ok: true,
    });
    expect(closeScope).toHaveBeenCalledTimes(1);
    const claimed = registry.contextFor("down", BASE);
    const release = claimConnectorScopeCleanup(claimed, "down");
    try {
      expect(await connector.testCredential!("candidate-secret", claimed)).toMatchObject({ ok: true });
      expect(closeScope).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await close(claimed);
    }
  });

  it.each([
    [true, "pending", false],
    [false, "rejected", false],
    [true, "resolved", true],
  ] as const)(
    "operator Test preserves ok=%s with one bounded %s cleanup, cloned context=%s",
    async (ok, cleanup, cloneContext) => {
      const captured = serveDownstream();
      if (!ok) vi.stubGlobal("fetch", async () => new Response("nope", { status: 500 }));
      const connector = remoteMcp("down", {
        url: URL_UNDER_TEST,
        auth: { type: "credential" },
      });
      const close = connector.closeScope!.bind(connector);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const closeScope = vi.fn(async (ctx: ConnectorContext) => {
        await close(ctx);
        if (cleanup === "rejected") throw new Error("cleanup failed");
        if (cleanup === "pending") await pending;
      });
      connector.closeScope = closeScope;
      if (cloneContext) {
        const testCredential = connector.testCredential!;
        connector.testCredential = (value, ctx) => testCredential(value, { ...ctx });
      }
      const storage = memoryStorage();
      const vault = new CredentialVault(storage, TEST_VAULT_KEY);
      await vault.set("down", "stored-secret", "operator");
      const connecta = createTestConnecta({
        connectors: [connector],
        storage,
        vault,
        publicUrl: BASE,
        logger: silentLogger,
        auth: {
          kind: "operator",
          interactiveOperator: true,
          activityActorNamespace: "test",
          authorize: () => ({ ok: true, userId: "operator" }),
        },
        maintainers: ["operator"],
      });
      const response = connecta.fetch(
        new Request(`${BASE}/ui/credentials/down/test`, {
          method: "POST",
          headers: { Origin: BASE },
        }),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          response,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), 1_000);
          }),
        ]);
        expect(result, "cleanup must finish within the route's bounded window").toBeDefined();
        expect(result!.status).toBe(200);
        expect(await result!.json()).toEqual(ok ? { ok } : { ok, failure: "failed" });
        expect(closeScope).toHaveBeenCalledTimes(1);
        if (ok) expect(sessionOpenAuthorizations(captured)).toEqual(["Bearer stored-secret"]);
        await expect(connector.listTools(closeScope.mock.calls[0]![0])).rejects.toThrow("scope ended");
      } finally {
        clearTimeout(timer);
        release();
        await response;
      }
    },
  );
});

describe("remoteMcp() credential auth — cleartext destination", () => {
  it("warns when an operator-managed credential would travel over http://", () => {
    const { logger, warn } = spyLogger();
    remoteMcp("down", { url: "http://downstream.test/mcp", auth: { type: "credential" }, logger });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("cleartext"));
  });
});

describe("remoteMcp() credential auth — through the deployment", () => {
  it("hands the vault through, so each request sends what is saved now", async () => {
    const captured = serveDownstream();
    const connector = remoteMcp("down", {
      url: URL_UNDER_TEST,
      auth: { type: "credential" },
    });
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    const registry = makeRegistry([connector], {
      storage,
      credentialVault: vault,
    });

    await expect(connector.listTools(registry.contextFor("down", BASE))).rejects.toMatchObject({
      code: "auth_required",
    });

    await vault.set("down", "first-secret", "user_1");
    await connector.listTools(registry.contextFor("down", BASE));

    await vault.set("down", "second-secret", "user_1");
    await connector.listTools(registry.contextFor("down", BASE));

    expect(sessionOpenAuthorizations(captured)).toEqual(["Bearer first-secret", "Bearer second-secret"]);
  });

  it("configured credentials proceed and missing credentials get operator UI recovery without an OAuth URL", async () => {
    serveDownstream();
    const connector = remoteMcp("down", {
      url: URL_UNDER_TEST,
      auth: {
        type: "credential",
        credential: {
          label: "API v2 secret key",
          description: "The key for this project.",
        },
      },
    });
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    await vault.set("down", "do-not-return-this-secret", "user_1");
    const mt = createMetaTools(makeRegistry([connector], { storage, credentialVault: vault }), BASE, {
      credentialHandoffUrl: new URL("/", BASE).toString(),
    });
    const ready = await mt.authorizeConnector({ connector: "down" });
    expect(JSON.parse(required(ready.content[0]).text)).toMatchObject({
      connector: "down",
      recovery: "ready",
      message: expect.stringContaining("otherwise proceed with the call"),
      operatorUrl: `${BASE}/`,
      instructions: expect.stringContaining("Have the appropriate person"),
    });
    expect(JSON.stringify(ready)).not.toContain("do-not-return-this-secret");
    await vault.delete("down");
    const result = await mt.authorizeConnector({ connector: "down" });

    expect(result.isError).toBeFalsy();
    const text = required(result.content[0]).text;
    expect(JSON.parse(text)).toMatchObject({
      connector: "down",
      recovery: "operator_config",
      credential: {
        label: "API v2 secret key",
        fields: [{ name: "value", guidance: "The key for this project." }],
      },
      operatorUrl: `${BASE}/`,
    });
    expect(text).not.toContain("do-not-return-this-secret");
  });
});

describe("remoteMcp() downstream OAuth — sealed at rest through the deployment", () => {
  const ISSUER = "https://auth.test";
  const RESOURCE_METADATA = "https://downstream.test/.well-known/oauth-protected-resource/mcp";
  const SECRETS = ["e2e-access-token", "e2e-refresh-token", "e2e-client-secret"];

  function serveOAuthDownstream(): { verifiers: string[] } {
    const verifiers: string[] = [];
    const downstream = httpDownstream((server) => {
      server.registerTool(
        "echo",
        {
          description: "Echo text back",
          inputSchema: z.object({ text: z.string() }),
          annotations: { readOnlyHint: true },
        },
        async ({ text }) => ({ content: [{ type: "text", text }] }),
      );
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.href.startsWith("https://downstream.test/.well-known/oauth-protected-resource")) {
        return Response.json({
          resource: URL_UNDER_TEST,
          authorization_servers: [ISSUER],
        });
      }
      if (url.href === `${ISSUER}/.well-known/oauth-authorization-server`) {
        return Response.json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          registration_endpoint: `${ISSUER}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        });
      }
      if (url.href === `${ISSUER}/register`) {
        return Response.json({
          client_id: "e2e-client",
          client_secret: "e2e-client-secret",
          redirect_uris: [`${BASE}/oauth/callback/svc`],
          token_endpoint_auth_method: "client_secret_post",
        });
      }
      if (url.href === `${ISSUER}/token`) {
        const form = new URLSearchParams(await request.text());
        expect(form.get("code")).toBe("e2e-code");
        verifiers.push(required(form.get("code_verifier") ?? undefined));
        return Response.json({
          access_token: "e2e-access-token",
          token_type: "Bearer",
          refresh_token: "e2e-refresh-token",
          expires_in: 3600,
        });
      }
      if (url.href !== URL_UNDER_TEST) {
        throw new Error(`Unexpected OAuth test request: ${url.href}`);
      }
      if (request.headers.get("authorization") !== "Bearer e2e-access-token") {
        return new Response(null, {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="${RESOURCE_METADATA}"`,
          },
        });
      }
      return downstream.fetch(input as string | URL, init);
    });
    return { verifiers };
  }

  it("leaves no plaintext token, client secret, or verifier in storage after the callback", async () => {
    const { verifiers } = serveOAuthDownstream();
    const storage = memoryStorage();
    const operator: InboundAuth = {
      kind: "clerk",
      interactiveOperator: true,
      activityActorNamespace: "https://clerk.example.com",
      uiAuth: {
        kind: "clerk",
        publishableKey: "pk_test_fake",
        frontendApiUrl: "https://clerk.example.com",
      },
      authorize: (request) =>
        request.headers.get("authorization") === "Bearer operator"
          ? { ok: true, userId: "user_1" }
          : { ok: false, response: new Response(null, { status: 401 }) },
    };
    const connecta = createTestConnecta({
      connectors: [remoteMcp("svc", { url: URL_UNDER_TEST, auth: { type: "oauth" } })],
      storage,
      vault: encryptedCredentialVault(storage, TEST_VAULT_KEY),
      auth: operator,
      maintainers: ["user_1"],
      publicUrl: BASE,
      logger: silentLogger,
    });
    const operatorRequest = (path: string, method = "GET") =>
      connecta.fetch(
        new Request(`${BASE}${path}`, {
          method,
          headers: { Authorization: "Bearer operator", Origin: BASE },
        }),
      );
    const stored = async () =>
      Promise.all(
        required(await storage.list?.("")).map(async (key) => ({
          key,
          value: required((await storage.get(key)) ?? undefined),
        })),
      );
    const sealedKinds = async () => {
      const kinds: string[] = [];
      for (const { key, value } of await stored()) {
        if (key.endsWith(`:${oauthGrantKeys.grant}`)) {
          const record = JSON.parse(value) as Record<string, unknown>;
          expect(record).not.toHaveProperty("body");
          expect(typeof record.sealed).toBe("string");
          kinds.push("grant");
        } else if (key.includes(`:${oauthFlowKeys.prefix}`)) {
          const record = JSON.parse(value) as Record<string, unknown>;
          if (record.consumed === true) {
            expect(Object.keys(record).sort()).toEqual(["at", "connectaOAuthFlow", "consumed", "epoch"]);
            continue;
          }
          expect(Object.keys(record).sort()).toEqual(["at", "connectaOAuthFlow", "epoch", "record"]);
          expect(typeof record.record).toBe("string");
          kinds.push("flow");
        }
      }
      return kinds.sort();
    };

    const started = await operatorRequest("/ui/oauth/svc", "POST");
    expect(started.status).toBe(200);
    const { authorizationUrl: link } = (await started.json()) as {
      authorizationUrl: string;
    };
    const begun = await connecta.fetch(new Request(link, { headers: { Authorization: "Bearer operator" } }));
    expect(begun.status).toBe(302);
    const authorizationUrl = begun.headers.get("Location")!;
    expect(await sealedKinds()).toEqual(["flow", "grant"]);

    const state = required(new URL(authorizationUrl).searchParams.get("state") ?? undefined);
    const callback = await connecta.fetch(
      new Request(`${BASE}/oauth/callback/svc?code=e2e-code&state=${encodeURIComponent(state)}`, {
        headers: { Authorization: "Bearer operator" },
      }),
    );
    expect(callback.status).toBe(200);
    expect(verifiers).toHaveLength(1);
    expect(await sealedKinds()).toEqual(["grant"]);

    for (const { value } of await stored()) {
      for (const secret of [...SECRETS, ...verifiers]) {
        expect(value).not.toContain(secret);
      }
    }

    const data = (await (
      await fetchTestUiDetails(
        connecta,
        new Request(`${BASE}/ui/data`, {
          headers: { Authorization: "Bearer operator" },
        }),
      )
    ).json()) as { connectors: Array<{ status: string; toolCount: number }> };
    expect(data.connectors[0]).toMatchObject({ status: "ok", toolCount: 1 });
  });
});

async function detailRow(registry: Parameters<typeof buildUiData>[0], id: string, vault?: CredentialVault) {
  const data = await buildUiData(registry, BASE, { name: "test", version: "0" }, vault);
  return data.connectors.find((connector) => connector.id === id)!;
}

describe("remoteMcp() credential auth — test then save", () => {
  const STORED = "stored-secret-value";
  const CANDIDATE = "candidate-secret-value";

  type Gate = "ok" | "rejected" | "scope" | "unreachable" | "timeout";
  function serveGated(initial: Gate): { captured: Captured[]; recover: () => void } {
    let mode = initial;
    const captured = serveDownstream();
    const downstream = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (mode === "ok" || headers.get("authorization") === `Bearer ${STORED}`) return downstream(input, init);
      if (mode === "rejected") return new Response("bad token " + CANDIDATE, { status: 401 });
      if (mode === "scope") return new Response("missing scope", { status: 403 });
      if (mode === "unreachable")
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return new Promise<Response>((_, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    });
    return { captured, recover: () => (mode = "ok") };
  }

  async function deployment(versionNegotiation: "legacy" | "auto") {
    const connector = remoteMcp("down", { url: URL_UNDER_TEST, auth: { type: "credential" }, versionNegotiation });
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    await vault.set("down", STORED, "operator");
    const logged: unknown[] = [];
    const logger = {
      debug: () => {},
      info: (...args: unknown[]) => logged.push(args),
      warn: (...args: unknown[]) => logged.push(args),
      error: (...args: unknown[]) => logged.push(args),
    };
    const connecta = createTestConnecta({
      connectors: [connector],
      storage,
      vault,
      publicUrl: BASE,
      logger,
      discovery: { probeTimeoutMs: 200 },
      auth: {
        kind: "operator",
        interactiveOperator: true,
        activityActorNamespace: "test",
        authorize: () => ({ ok: true, userId: "operator" }),
      },
      maintainers: ["operator"],
    });
    const put = (body: unknown) =>
      connecta.fetch(
        new Request(`${BASE}/ui/credentials/down`, {
          method: "PUT",
          headers: { Origin: BASE, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const everything = async () =>
      JSON.stringify([
        await Promise.all((await storage.list("")).map(async (key) => [key, await storage.get(key)])),
        logged,
      ]);
    return { connecta, storage, vault, put, everything };
  }

  it.each([
    ["legacy", "rejected"],
    ["legacy", "scope"],
    ["legacy", "unreachable"],
    ["legacy", "timeout"],
    ["auto", "rejected"],
    ["auto", "scope"],
    ["auto", "unreachable"],
    ["auto", "timeout"],
  ] as const)("%s: a %s candidate is never stored, and save anyway stores it unverified", async (negotiation, mode) => {
    const gate = serveGated(mode);
    const { connecta, vault, put, everything } = await deployment(negotiation);

    const tested = await put({ value: CANDIDATE, verify: "test" });
    expect(tested.status).toBe(200);
    const text = await tested.text();
    expect(JSON.parse(text)).toEqual({ saved: false, failure: mode });
    expect(text).not.toContain(CANDIDATE);
    await expect(vault.getAll("down")).resolves.toEqual({ value: STORED });
    expect(await everything()).not.toContain(CANDIDATE);
    expect((await detailRow(connecta.registry, "down", vault)).verification).toBeUndefined();

    gate.recover();
    const anyway = await put({ value: CANDIDATE, verify: "skip" });
    const saved = (await anyway.json()) as any;
    expect(saved).toMatchObject({ saved: true, verification: { outcome: "unverified" } });
    expect(JSON.stringify(saved)).not.toContain(CANDIDATE);
    await expect(vault.getAll("down")).resolves.toEqual({ value: CANDIDATE });
    expect((await detailRow(connecta.registry, "down", vault)).verification).toEqual({
      outcome: "unverified",
      observedAt: saved.verification.observedAt,
    });
  });

  it.each(["legacy", "auto"] as const)(
    "%s: a passing candidate is stored, verified, and sent by the next call",
    async (negotiation) => {
      const { captured } = serveGated("ok");
      const { connecta, vault, put } = await deployment(negotiation);
      const response = await put({ value: CANDIDATE, verify: "test" });
      const body = (await response.json()) as any;
      expect(body).toMatchObject({ saved: true, verification: { outcome: "ok" } });
      await expect(vault.getAll("down")).resolves.toEqual({ value: CANDIDATE });
      expect(sessionOpenAuthorizations(captured)).toEqual([`Bearer ${CANDIDATE}`]);
      expect(await detailRow(connecta.registry, "down", vault)).toMatchObject({
        status: "ok",
        verification: { outcome: "ok" },
      });

      await put({ value: "another-secret-value" });
      expect((await detailRow(connecta.registry, "down", vault)).verification).toMatchObject({ outcome: "unverified" });
    },
  );

  it("concurrent candidate tests do not share a connection or commit a failure", async () => {
    const GOOD = "good-candidate-value";
    const captured = serveDownstream();
    const downstream = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      return headers.get("authorization") === `Bearer ${CANDIDATE}`
        ? new Response("no", { status: 401 })
        : downstream(input, init);
    });
    const { vault, put } = await deployment("legacy");
    const [bad, good] = await Promise.all([
      put({ value: CANDIDATE, verify: "test" }).then((r) => r.json()),
      put({ value: GOOD, verify: "test" }).then((r) => r.json()),
    ]);
    expect(bad).toEqual({ saved: false, failure: "rejected" });
    expect(good).toMatchObject({ saved: true, verification: { outcome: "ok" } });
    await expect(vault.getAll("down")).resolves.toEqual({ value: GOOD });
    expect(sessionOpenAuthorizations(captured)).toEqual([`Bearer ${GOOD}`]);
  });

  it("Test of the stored value records its outcome for status", async () => {
    serveGated("rejected");
    const { connecta, vault } = await deployment("legacy");
    const test = () =>
      connecta
        .fetch(new Request(`${BASE}/ui/credentials/down/test`, { method: "POST", headers: { Origin: BASE } }))
        .then((r) => r.json());
    await expect(test()).resolves.toEqual({ ok: true });
    expect((await detailRow(connecta.registry, "down", vault)).verification).toMatchObject({ outcome: "ok" });

    await vault.set("down", CANDIDATE, "operator");
    expect((await detailRow(connecta.registry, "down", vault)).verification).toBeUndefined();
    await expect(test()).resolves.toEqual({ ok: false, failure: "rejected" });
    expect((await detailRow(connecta.registry, "down", vault)).verification).toMatchObject({ outcome: "rejected" });
  });
});
