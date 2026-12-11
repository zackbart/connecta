import { recordRecovery } from "../src/call-recovery.js";
import { refusalRequest } from "../src/provider-call-facts.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/connectors/api.js";
import { guardedFetch } from "../src/connectors/guarded-fetch.js";
import { CredentialVault } from "../src/credentials.js";
import { classifyCallError, ConnectorCallError, resendAdvice, type CallErrorDetails } from "../src/errors.js";
import { createExecuteTool } from "../src/execute.js";
import { createMetaTools } from "../src/meta-tools.js";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { renewedAfterUnauthorized, tracksEveryRequest } from "../src/provider-call.js";
import { machineLogin } from "./fixtures/machine-login.js";
import { stripe } from "../src/providers/stripe/index.js";
import { tithely } from "../src/providers/tithely/index.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { Connector } from "../src/types.js";
import { classifyWriteOutcome, unsentAfterUnauthorized } from "../src/write-outcome.js";
import { scriptedExecutor } from "./fixtures/misc.js";
import { makeRegistry, required, silentLogger, TEST_VAULT_KEY } from "./helpers.js";

const BASE = "https://connecta.test";
const SENTENCE =
  "The write was sent before Tickets rejected its credential, so whether it took effect is unknown: check the target before repeating it.";
const RECONCILE = "re-read the target of the write that failed to check whether it took effect before any fresh call";

beforeEach(() => {
  installOwnedTransport();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Evidence = Parameters<typeof guardedFetch>[0]["authBeforeExecution"];

function tickets(statuses: Record<string, number>, authBeforeExecution?: Evidence) {
  const sent: string[] = [];
  const send = guardedFetch({
    provider: "Tickets",
    baseUrl: "https://tickets.example",
    authenticate: () => ({ Authorization: "Bearer fixture-secret" }),
    maxResponseBytes: 1024,
    ...(authBeforeExecution ? { authBeforeExecution } : {}),
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      sent.push(`${init.method} ${path}`);
      const status = statuses[path] ?? 200;
      return Response.json(status === 401 ? { error: "invalid_token" } : { id: "t-1" }, {
        status,
        headers: status === 401 ? { "retry-after": "30", "www-authenticate": "Bearer" } : {},
      });
    },
  });
  const mapped =
    <T>(path: string, method: "GET" | "POST") =>
    (_: unknown, ctx: Parameters<typeof send>[1]) =>
      send({ method, path, body: method === "POST" ? { title: "Fixture" } : undefined }, ctx, async (response) => {
        if (response.status === 401)
          throw new ConnectorCallError("auth_required", "Tickets rejected the configured token.", {
            retryAfterMs: 30_000,
          });
        return (await response.json()) as T;
      });
  const connector = tracksEveryRequest(
    api("tickets", {
      credential: { label: "Tickets token" },
      tools: [
        {
          name: "create",
          description: "Create a ticket",
          annotations: { readOnlyHint: false },
          handler: mapped("/tickets", "POST"),
        },
        {
          name: "create_twice",
          description: "Create a ticket, then its follow-up",
          annotations: { readOnlyHint: false },
          handler: async (args, ctx) => {
            await mapped("/tickets", "POST")(args, ctx);
            return mapped("/follow-ups", "POST")(args, ctx);
          },
        },
        {
          name: "get",
          description: "Read a ticket",
          annotations: { readOnlyHint: true },
          handler: mapped("/tickets/t-1", "GET"),
        },
      ],
    }),
  );
  return { connector, sent, send };
}

async function registryFor(connector: Connector, values: Record<string, string> = { value: "fixture-secret" }) {
  const storage = memoryStorage();
  const vault = new CredentialVault(storage, TEST_VAULT_KEY);
  await vault.setAll(connector.id, values, "fixture");
  return makeRegistry([connector], { storage, credentialVault: vault });
}

async function call(
  connector: Connector,
  tool: string,
  write: boolean,
  args: Record<string, unknown> = {},
  values?: Record<string, string>,
) {
  const meta = createMetaTools(await registryFor(connector, values), BASE, {
    credentialHandoffUrl: `${BASE}/connections`,
  });
  const result = await (write ? meta.callDestructiveTool : meta.callTool)({
    address: `${connector.id}.${tool}`,
    args,
  });
  return (result.structuredContent as { error: CallErrorDetails }).error;
}

async function callDirect(
  connector: Connector,
  tool: string,
  args: Record<string, unknown>,
  values: Record<string, string>,
) {
  const registry = await registryFor(connector, values);
  const failure = await connector
    .callTool(tool, args, registry.contextFor(connector.id, BASE))
    .catch((e: unknown) => e);
  return classifyCallError(failure);
}

const retryingRefusal = (): never => {
  throw resendAdvice(
    new ConnectorCallError("auth_required", "Tickets rejected the configured token.", {
      retryable: true,
      retryAfterMs: 30_000,
    }),
    " Retry the write.",
  );
};

function ticketsAround(
  kind: "sole" | "composite" | "later" | "renewed" | "reused" | "unrelated",
  tracked = true,
  idempotencyKey?: string,
) {
  const sent: string[] = [];
  const send = guardedFetch({
    provider: "Tickets",
    baseUrl: "https://tickets.example",
    authenticate: () => ({ Authorization: "Bearer fixture-secret" }),
    maxResponseBytes: 1024,
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const read = `${init.method} ${path}` === "GET /tickets/t-1";
      const replay = read && sent.includes("GET /tickets/t-1");
      sent.push(`${init.method} ${path}`);
      if (path === "/accepted" || replay) return Response.json({ id: "t-1" });
      if (path === "/failing") return new Response(null, { status: 503 });
      return new Response(null, { status: 401 });
    },
  });
  const connector = api("tickets", {
    credential: { label: "Tickets token" },
    tools: [
      {
        name: "create",
        description: "Create a ticket",
        annotations: { readOnlyHint: false },
        handler: async (_args, ctx) => {
          if (kind === "renewed" && idempotencyKey) {
            recordRecovery(ctx, { idempotencyKey });
            const rejected = await send(
              { method: "POST", path: "/tickets", idempotencyKey },
              ctx,
              retryingRefusal,
            ).catch((error: unknown) => error);
            renewedAfterUnauthorized(refusalRequest(rejected), "token-1", "token-2");
            throw new ConnectorCallError("timeout", "Tickets did not confirm the ticket in time.");
          }
          if (kind === "renewed" || kind === "reused" || kind === "unrelated") {
            if (kind === "unrelated")
              await send({ method: "POST", path: "/tickets" }, ctx, retryingRefusal).catch(() => undefined);
            const rejected = await send({ method: "GET", path: "/tickets/t-1" }, ctx, () => {
              throw new ConnectorCallError("connector_call_failed", "Read request failed.");
            }).catch((error: unknown) => error);
            renewedAfterUnauthorized(refusalRequest(rejected), "token-1", kind === "reused" ? "token-1" : "token-2");
            await send({ method: "GET", path: "/tickets/t-1" }, ctx, (response) => response.json());
            return send({ method: "POST", path: "/failing" }, ctx, () => {
              throw new ConnectorCallError("unavailable", "Tickets is unavailable.", { retryAfterMs: 30_000 });
            });
          }
          if (kind === "composite") await send({ method: "POST", path: "/accepted" }, ctx, (r) => r.json());
          const write = send({ method: "POST", path: "/tickets" }, ctx, retryingRefusal);
          if (kind !== "later") return write;
          await write.catch(() => undefined);
          throw new ConnectorCallError("unavailable", "An auxiliary request failed.");
        },
      },
    ],
  });
  return { connector: tracked ? tracksEveryRequest(connector) : connector, sent };
}

const declared = (matches: Exclude<Evidence, undefined>["matches"]): Evidence => ({
  evidence: "https://tickets.example/docs/auth: requests are authenticated before any processing begins.",
  matches,
});

const UNKNOWN_WRITE_LINK = {
  url: expect.any(String),
  purpose: expect.stringContaining("re-read the write's target"),
};

describe("a write answered 401", () => {
  it("INV-9: keeps its auth code and outcome-aware handoff, with an unknown outcome and no retry or wait", async () => {
    const { connector, sent } = tickets({ "/tickets": 401 });
    const error = await call(connector, "create", true);
    expect(error).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      reconciliationRequired: true,
      recovery: "operator_config",
      nextAction: UNKNOWN_WRITE_LINK,
      message: `Tickets rejected the configured token. ${SENTENCE}`,
    });
    expect(error).not.toHaveProperty("retryAfterMs");
    expect(error.retry).not.toMatch(/^Retry /);
    expect(error.instructions).toContain(RECONCILE);
    expect(error.instructions).not.toContain("retry the original call");
    expect(classifyWriteOutcome({ ok: false, dispatched: true, answered: false, error })).toBe("unknown");
    expect(sent).toEqual(["POST /tickets"]);
  });

  it("INV-9: a read answered 401 is unchanged: a known refusal whose handoff says to retry", async () => {
    const { connector, sent } = tickets({ "/tickets/t-1": 401 });
    const error = await call(connector, "get", false);
    expect(error).toMatchObject({
      code: "auth_required",
      retryable: false,
      message: "Tickets rejected the configured token.",
      retry: "Retry tickets.get after the operator completes recovery.",
    });
    expect(error).not.toHaveProperty("writeOutcome");
    expect(error).not.toHaveProperty("reconciliationRequired");
    expect(error.instructions).toContain("retry only a failed read or a write proven unapplied");
    expect(sent).toEqual(["GET /tickets/t-1"]);
  });

  it.each([
    ["a matching predicate", declared(({ headers }) => headers.get("www-authenticate") === "Bearer"), "failed"],
    ["a predicate that does not match", declared(({ method }) => method === "GET"), "unknown"],
    [
      "a predicate that throws",
      declared(() => {
        throw new Error("predicate bug");
      }),
      "unknown",
    ],
  ] as const)("INV-9: reviewed authBeforeExecution evidence with %s", async (_name, evidence, state) => {
    const { connector, sent } = tickets({ "/tickets": 401 }, evidence);
    const error = await call(connector, "create", true);
    expect(error).toMatchObject({ code: "auth_required", retryable: false });
    expect(classifyWriteOutcome({ ok: false, dispatched: true, answered: state === "failed", error })).toBe(state);
    if (state === "failed") {
      expect(error).not.toHaveProperty("writeOutcome");
      expect(error.message).toBe("Tickets rejected the configured token.");
      expect(error.instructions).toContain("retry only a failed read or a write proven unapplied");
    } else {
      expect(error).toMatchObject({
        writeOutcome: "unknown",
        message: `Tickets rejected the configured token. ${SENTENCE}`,
      });
      expect(error.instructions).toContain(RECONCILE);
    }
    expect(sent).toEqual(["POST /tickets"]);
  });

  it("INV-9: declared evidence never makes a 401 a refusal once another write in the call may have run", async () => {
    const { connector, sent } = tickets(
      { "/follow-ups": 401 },
      declared(() => true),
    );
    const error = await call(connector, "create_twice", true);
    expect(error).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      reconciliationRequired: true,
      nextAction: UNKNOWN_WRITE_LINK,
    });
    expect(error.instructions).toContain(RECONCILE);
    expect(sent).toEqual(["POST /tickets", "POST /follow-ups"]);
  });

  it("INV-9: a direct guarded write outside a call ledger is unknown unless declared; a read is a refusal", async () => {
    const ctx = makeRegistry([]).contextFor("tickets", BASE);
    const refusal = (response: { status: number }) => {
      if (response.status === 401)
        throw new ConnectorCallError("auth_required", "Tickets rejected the configured token.");
    };
    const undeclared = tickets({ "/tickets": 401, "/tickets/t-1": 401 }).send;
    await expect(undeclared({ method: "POST", path: "/tickets" }, ctx, refusal)).rejects.toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      message: `Tickets rejected the configured token. ${SENTENCE}`,
    });
    const read = await undeclared({ method: "GET", path: "/tickets/t-1", classification: "read" }, ctx, refusal).catch(
      (e: unknown) => e,
    );
    expect(read).toMatchObject({ code: "auth_required", retryable: false, writeOutcome: undefined });
    const reviewed = tickets(
      { "/tickets": 401 },
      declared(() => true),
    ).send;
    const known = await reviewed({ method: "POST", path: "/tickets" }, ctx, refusal).catch((e: unknown) => e);
    expect(known).toMatchObject({ code: "auth_required", retryable: false, writeOutcome: undefined });
  });

  it.each([true, false])(
    "INV-9: a program whose write was answered 401 counts it unknown, keeping its handoff (caught: %s)",
    async (caught) => {
      const { connector, sent } = tickets({ "/tickets": 401 });
      const storage = memoryStorage();
      const vault = new CredentialVault(storage, TEST_VAULT_KEY);
      await vault.setAll("tickets", { value: "fixture-secret" }, "fixture");
      const registry = makeRegistry([connector], { storage, credentialVault: vault });
      const execute = createExecuteTool(
        registry,
        BASE,
        scriptedExecutor(async (fns) => {
          try {
            await required(fns.call)("tickets.create", {});
          } catch (error) {
            if (!caught) throw error;
          }
          return "done";
        }),
        silentLogger,
        undefined,
        { readOnly: false },
      );
      const result = (await execute({ code: "async () => null" })).structuredContent as Record<string, any>;
      expect(result.result).toBeUndefined();
      expect(result.error).toMatchObject({
        code: "auth_required",
        retryable: false,
        writeOutcome: "unknown",
        writes: { succeeded: 0, failed: 0, unknown: 1 },
        reconciliationRequired: true,
        nextAction: { tool: "authorize_connector", arguments: { connector: "tickets" } },
      });
      expect(sent).toEqual(["POST /tickets"]);
    },
  );
});

describe("a write answered 401 is decided before every other exception", () => {
  const STRIPE_SENTENCE =
    "The write was sent before Stripe rejected its credential, so whether it took effect is unknown: check the target before repeating it.";
  const stripeRefusal = (headers: Record<string, string>) => () =>
    Response.json(
      { error: { type: "invalid_request_error", message: "Invalid API Key provided." } },
      { status: 401, headers },
    );

  it("INV-9: a keyed direct guarded write outside a call ledger gets no wait, resend advice or key exception", async () => {
    const ctx = makeRegistry([]).contextFor("tickets", BASE);
    const { send } = tickets({ "/tickets": 401 });
    const failure = await send({ method: "POST", path: "/tickets", idempotencyKey: "fixed-key" }, ctx, retryingRefusal)
      .then(() => undefined)
      .catch((e: unknown) => e);
    const error = classifyCallError(failure);
    expect(error).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      message: `Tickets rejected the configured token. ${SENTENCE}`,
    });
    expect(error).not.toHaveProperty("retryAfterMs");
  });

  it("INV-9: a direct Stripe write answered 401 without Request-Id gets no key-reuse advice", async () => {
    const fetch = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => stripeRefusal({})());
    vi.stubGlobal("fetch", fetch);
    const connector = stripe("billing", { purpose: "Review", auth: { type: "apiKey" }, mode: "sandbox" });
    const args = { method: "POST", path: "/v1/refunds", body: { charge: "ch_1" } };
    const error = await callDirect(connector, "stripe_api_write", args, { value: "sk_test_fixture" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.results[0]?.value).toMatchObject({ status: 401 });
    const [input, init] = fetch.mock.calls[0]!;
    expect(String(input)).toBe("https://api.stripe.com/v1/refunds");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("idempotency-key")).toEqual(expect.any(String));
    expect(error).toMatchObject({ code: "auth_required", retryable: false, writeOutcome: "unknown" });
    expect(error.message).toContain(STRIPE_SENTENCE);
    expect(error.message).not.toContain("Reusing it");
    vi.stubGlobal("fetch", vi.fn(stripeRefusal({ "request-id": "req_1" })));
    const declared = await callDirect(connector, "stripe_api_write", args, { value: "sk_test_fixture" });
    expect(declared).toMatchObject({ code: "auth_required", retryable: false });
    expect(declared).not.toHaveProperty("writeOutcome");
    expect(declared.message).toContain("Reusing it with the exact original arguments");
  });

  it("INV-9: a Tithe.ly write answered 401 past its response ceiling keeps its auth handoff", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("denied", { status: 401, headers: { "content-length": "5000000" } })),
    );
    const connector = tithely("giving", { purpose: "Review", environment: "test" });
    const error = await call(
      connector,
      "tithely_api_write",
      true,
      { method: "POST", path: "/refunds/ch_1" },
      { publicKey: "pub_abc123", privateKey: "pri_def456" },
    );
    expect(error).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      reconciliationRequired: true,
      nextAction: UNKNOWN_WRITE_LINK,
      message:
        "Tithe.ly returned HTTP 401. Tithe.ly rejected the key pair. It may be revoked, mistyped, or issued for the " +
        "other environment — test keys work only on tithelydev.com, live keys only on tithe.ly. An operator must fix " +
        "the keys on this connection. The write was sent before Tithe.ly rejected its credential, so whether it took " +
        "effect is unknown: check the target before repeating it.",
    });
    expect(error.instructions).toContain(RECONCILE);
  });

  it("INV-9: a direct guarded write answered 401 past its response ceiling is an auth verdict too", async () => {
    const ctx = makeRegistry([]).contextFor("tickets", BASE);
    const send = guardedFetch({
      provider: "Tickets",
      baseUrl: "https://tickets.example",
      authenticate: () => ({}),
      maxResponseBytes: 1024,
      fetch: async () => new Response("denied", { status: 401, headers: { "content-length": "10000" } }),
    });
    const failure = await send({ method: "POST", path: "/tickets" }, ctx, retryingRefusal).catch((e: unknown) => e);
    expect(classifyCallError(failure)).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      message: `Tickets answered this write with HTTP 401. ${SENTENCE}`,
    });
  });

  it("INV-9: a direct api() call's transports only record a caught 401; the boundary settles it once the handler ends", async () => {
    const sent: string[] = [];
    const send = guardedFetch({
      provider: "Tickets",
      baseUrl: "https://tickets.example",
      authenticate: () => ({}),
      maxResponseBytes: 1024,
      fetch: async (url, init) => {
        const path = new URL(url).pathname;
        sent.push(`${init.method} ${path}`);
        return path === "/tickets" ? new Response(null, { status: 401 }) : Response.json({ ok: true });
      },
    });
    const connector = api("tickets", {
      tools: [
        {
          name: "create",
          description: "Create a ticket",
          annotations: { readOnlyHint: false },
          handler: async (_args, ctx) => {
            await send({ method: "POST", path: "/tickets" }, ctx, retryingRefusal).catch(() => undefined);
            await send({ method: "POST", path: "/notes" }, ctx, (response) => response.json());
            return send({ method: "GET", path: "/notes" }, ctx, (response) => response.json());
          },
        },
      ],
    });
    const error = await connector.callTool("create", {}, makeRegistry([connector]).contextFor("tickets", BASE)).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(classifyCallError(error)).toMatchObject({ code: "auth_required", writeOutcome: "unknown" });
    expect(sent).toEqual(["POST /tickets", "POST /notes", "GET /notes"]);
  });

  it("INV-9: a failed renewal tells the write only its class, never its words, which may say to try again", () => {
    const verdict = unsentAfterUnauthorized("Tickets", new Error("Please try again shortly."));
    expect(verdict.message).toContain("Renewing the credential failed (connector_call_failed)");
    expect(verdict.message).not.toContain("try again");
  });

  it("INV-9: an unavailable write made unknown drops the diagnostics of the code it replaced", async () => {
    const send = guardedFetch({
      provider: "Tickets",
      baseUrl: "https://tickets.example",
      authenticate: () => ({}),
      maxResponseBytes: 1024,
      fetch: async () => new Response(null, { status: 503 }),
    });
    const connector = tracksEveryRequest(
      api("tickets", {
        tools: [
          {
            name: "create",
            description: "Create a ticket",
            annotations: { readOnlyHint: false },
            handler: (_args, ctx) =>
              send({ method: "POST", path: "/tickets" }, ctx, () => {
                throw new ConnectorCallError("unavailable", "Busy.", { retryable: true, details: { code: "EPROTO" } });
              }),
          },
        ],
      }),
    );
    const error = await connector.callTool("create", {}, makeRegistry([connector]).contextFor("tickets", BASE)).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(classifyCallError(error)).toMatchObject({ code: "connector_call_failed", writeOutcome: "unknown" });
    expect(classifyCallError(error)).not.toHaveProperty("details");
  });

  it("INV-9: a 401 the handler caught keeps its own auth verdict after a later failure", async () => {
    const { connector, sent } = ticketsAround("later");
    const error = await call(connector, "create", true);
    expect(error).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      reconciliationRequired: true,
      nextAction: UNKNOWN_WRITE_LINK,
      message: `Tickets rejected the configured token. ${SENTENCE}`,
    });
    expect(error).not.toHaveProperty("retryAfterMs");
    expect(sent).toEqual(["POST /tickets"]);
  });

  it.each([
    ["after an accepted write", "composite", true, ["POST /accepted", "POST /tickets"]],
    ["in a handler the ledger cannot vouch for", "sole", false, ["POST /tickets"]],
  ] as const)(
    "INV-9: a write answered 401 %s drops the wait and resend advice",
    async (_name, kind, tracked, requests) => {
      const { connector, sent } = ticketsAround(kind, tracked);
      const error = await call(connector, "create", true);
      expect(error).toMatchObject({
        code: "auth_required",
        retryable: false,
        writeOutcome: "unknown",
        nextAction: UNKNOWN_WRITE_LINK,
        message: `Tickets rejected the configured token. ${SENTENCE}`,
      });
      expect(error).not.toHaveProperty("retryAfterMs");
      expect(sent).toEqual(requests);
    },
  );

  it("INV-9: a 401 whose credential a renewal replaced needs no handoff; the write stays unknown", async () => {
    const { connector, sent } = ticketsAround("renewed");
    const error = await call(connector, "create", true);
    expect(error).toMatchObject({ code: "connector_call_failed", retryable: false, writeOutcome: "unknown" });
    expect(error).not.toHaveProperty("nextAction");
    expect(sent).toEqual(["GET /tickets/t-1", "GET /tickets/t-1", "POST /failing"]);
  });

  it("INV-9: a renewed write's settled verdict gets no key-reuse advice, even from a key that protects the call", async () => {
    const { connector } = ticketsAround("renewed", true, "fixed-key");
    const error = await call(connector, "create", true);
    expect(error).toMatchObject({
      code: "connector_call_failed",
      retryable: false,
      writeOutcome: "unknown",
      uncertainCall: { recovery: { idempotencyKey: "fixed-key" } },
    });
    expect(error.retry).toContain("Check whether the write took effect first.");
    expect(error.retry).not.toContain("idempotencyKey");
  });

  it("INV-9: a renewal that hands back the token the request sent renews nothing; its 401 decides", async () => {
    const { connector, sent } = ticketsAround("reused");
    const error = await call(connector, "create", true);
    expect(error).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      nextAction: UNKNOWN_WRITE_LINK,
      message: `Tickets answered this write with HTTP 401. ${SENTENCE}`,
    });
    expect(error).not.toHaveProperty("retryAfterMs");
    expect(sent).toEqual(["GET /tickets/t-1", "GET /tickets/t-1", "POST /failing"]);
  });

  it("INV-9: renewing one request's credential never clears another request's 401", async () => {
    const { connector, sent } = ticketsAround("unrelated");
    const error = await call(connector, "create", true);
    expect(error).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      nextAction: UNKNOWN_WRITE_LINK,
      message: `Tickets rejected the configured token. ${SENTENCE}`,
    });
    expect(error).not.toHaveProperty("retryAfterMs");
    expect(sent).toEqual(["POST /tickets", "GET /tickets/t-1", "GET /tickets/t-1", "POST /failing"]);
  });
});

describe("Q8 across nested boundaries, the invocation's deadline and repeated recovery", () => {
  const STRIPE_SENTENCE =
    "The write was sent before Stripe rejected its credential, so whether it took effect is unknown: check the target before repeating it.";
  const REFUND = { method: "POST", path: "/v1/refunds", body: { charge: "ch_1" } };

  function inner(declaredProof: boolean) {
    const send = guardedFetch({
      provider: "Tickets",
      baseUrl: "https://tickets.example",
      maxResponseBytes: 1024,
      authenticate: () => ({}),
      ...(declaredProof ? { authBeforeExecution: declared(() => true)! } : {}),
      fetch: async () => new Response(null, { status: 401 }),
    });
    return tracksEveryRequest(
      api("inner", {
        tools: [
          {
            name: "create",
            description: "Create a ticket",
            annotations: { readOnlyHint: false },
            handler: (_args, ctx) => send({ method: "POST", path: "/tickets" }, ctx, retryingRefusal),
          },
        ],
      }),
    );
  }

  function outer(child: Connector, behavior: "propagate" | "later" | "network" | "success", tracked = false) {
    const connector = api("outer", {
      tools: [
        {
          name: "create",
          description: "Create a ticket through the inner connector",
          annotations: { readOnlyHint: false },
          handler: async (_args, ctx) => {
            if (behavior === "propagate") return child.callTool("create", {}, ctx);
            await child.callTool("create", {}, ctx).catch(() => undefined);
            if (behavior === "success") return { ok: true };
            if (behavior === "network")
              throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
            throw new ConnectorCallError("unavailable", "A later request failed.", { retryAfterMs: 30_000 });
          },
        },
      ],
    });
    return tracked ? tracksEveryRequest(connector) : connector;
  }

  it.each([
    [false, "propagate"],
    [false, "later"],
    [true, "propagate"],
    [true, "later"],
    [false, "network"],
  ] as const)(
    "INV-9: an inner api() write's 401 (declared: %s) decides the outer write that does %s",
    async (declaredProof, behavior) => {
      const error = await call(outer(inner(declaredProof), behavior), "create", true);
      expect(error).toMatchObject({
        code: "auth_required",
        retryable: false,
        writeOutcome: "unknown",
        reconciliationRequired: true,
        nextAction: {
          action: "contact_operator",
          purpose: expect.stringContaining("re-read the write's target"),
        },
        message: `Tickets rejected the configured token. ${SENTENCE}`,
      });
      expect(error).not.toHaveProperty("retryAfterMs");
    },
  );

  it("INV-9: an inner api() write's 401 decides a direct outer call, even one whose handler swallows it and returns", async () => {
    const ctx = (await registryFor(outer(inner(false), "later"))).contextFor("outer", BASE);
    const direct = classifyCallError(
      await outer(inner(false), "later")
        .callTool("create", {}, ctx)
        .catch((e: unknown) => e),
    );
    expect(direct).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      message: `Tickets rejected the configured token. ${SENTENCE}`,
    });
    expect(direct).not.toHaveProperty("retryAfterMs");
    const meta = createMetaTools(await registryFor(outer(inner(false), "success")), BASE);
    const served = (await meta.callDestructiveTool({ address: "outer.create" })).structuredContent as {
      error: CallErrorDetails;
    };
    expect(served.error).toMatchObject({
      code: "auth_required",
      writeOutcome: "unknown",
      nextAction: { tool: "authorize_connector" },
      message: `Tickets rejected the configured token. ${SENTENCE}`,
    });
    const swallowing = outer(inner(false), "success");
    const swallowed = await swallowing
      .callTool("create", {}, (await registryFor(swallowing)).contextFor("outer", BASE))
      .catch((e: unknown) => e);
    expect(classifyCallError(swallowed)).toMatchObject({ code: "auth_required", writeOutcome: "unknown" });
  });

  it("INV-9: a tracked outer whose nested api() sent a write is never a known failure on its own empty ledger", async () => {
    const connector = outer(inner(true), "propagate", true);
    const ctx = (await registryFor(connector)).contextFor("outer", BASE);
    const failure = await connector.callTool("create", {}, ctx).catch((e: unknown) => e);
    expect(classifyWriteOutcome({ ok: false, dispatched: true, error: failure as CallErrorDetails })).toBe("unknown");
    const error = classifyCallError(failure);
    expect(error).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      message: `Tickets rejected the configured token. ${SENTENCE}`,
    });
    expect(error).not.toHaveProperty("retryAfterMs");
  });

  function stalledStripe(headers: Record<string, string>) {
    const bodies = new Set<ReadableStreamDefaultController<Uint8Array>>();
    const answered = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        answered();
        let held!: ReadableStreamDefaultController<Uint8Array>;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(body) {
              held = body;
              bodies.add(body);
              body.enqueue(new TextEncoder().encode('{"error":'));
            },
            cancel() {
              bodies.delete(held);
            },
          }),
          { status: 401, headers },
        );
      }),
    );
    return {
      answered,
      release: () => {
        for (const body of bodies) body.close();
        bodies.clear();
      },
    };
  }

  const billing = () => stripe("billing", { purpose: "Review", auth: { type: "apiKey" }, mode: "sandbox" });

  it("INV-9: a served write the invocation's deadline cuts off after an undeclared 401 keeps Q8, with no key advice", async () => {
    const stalled = stalledStripe({});
    const connector = billing();
    const meta = createMetaTools(await registryFor(connector, { value: "sk_test_fixture" }), BASE, {
      credentialHandoffUrl: `${BASE}/connections`,
    });
    const result = await meta.callDestructiveTool({
      address: "billing.stripe_api_write",
      args: REFUND,
      timeoutMs: 100,
    });
    stalled.release();
    const error = (result.structuredContent as { error: CallErrorDetails }).error;
    expect(error).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      reconciliationRequired: true,
      nextAction: UNKNOWN_WRITE_LINK,
      message: `Stripe answered this write with HTTP 401. ${STRIPE_SENTENCE}`,
    });
    expect(error).not.toHaveProperty("retryAfterMs");
    expect(error.retry).not.toContain("idempotencyKey");
    expect(error.message).not.toContain("Reusing it");
    expect(error.instructions).toContain(RECONCILE);
    expect(stalled.answered).toHaveBeenCalledTimes(1);
  });

  it("INV-9: a declared Stripe 401 with a stalled body keeps its auth code and unknown outcome at the deadline", async () => {
    const stalled = stalledStripe({ "request-id": "req_1" });
    const meta = createMetaTools(await registryFor(billing(), { value: "sk_test_fixture" }), BASE);
    const result = await meta.callDestructiveTool({
      address: "billing.stripe_api_write",
      args: REFUND,
      timeoutMs: 100,
    });
    stalled.release();
    expect((result.structuredContent as { error: CallErrorDetails }).error).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
    });
    expect(stalled.answered).toHaveBeenCalledTimes(1);
  });

  it("INV-9: a served write its caller cancels after an undeclared 401 keeps Q8", async () => {
    const stalled = stalledStripe({});
    const caller = new AbortController();
    stalled.answered.mockImplementation(() => setTimeout(() => caller.abort(new Error("caller left")), 20));
    const meta = createMetaTools(await registryFor(billing(), { value: "sk_test_fixture" }), BASE, {
      credentialHandoffUrl: `${BASE}/connections`,
      requestSignal: caller.signal,
    });
    const result = await meta.callDestructiveTool({ address: "billing.stripe_api_write", args: REFUND });
    stalled.release();
    const error = (result.structuredContent as { error: CallErrorDetails }).error;
    expect(error).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      nextAction: UNKNOWN_WRITE_LINK,
      message: `Stripe answered this write with HTTP 401. ${STRIPE_SENTENCE}`,
    });
    expect(error.retry).not.toContain("idempotencyKey");
  });

  it("INV-9: Machine marks a write renewed only when a fresh login replaced the token it sent", async () => {
    let logins = 0;
    const sent: (string | null)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init: RequestInit = {}) => {
        if (String(input).endsWith("/login"))
          return Response.json({ accessToken: `token-${++logins}`, expiresIn: 3600 });
        sent.push(new Headers(init.headers).get("authorization"));
        return Response.json({ message: "rejected" }, { status: 401 });
      }),
    );
    const secrets = machineLogin("secrets");
    const values = { clientId: "id", clientSecret: "secret" };
    const ctx = {
      storage: memoryStorage(),
      logger: silentLogger,
      baseUrl: BASE,
      requestScope: {},
      credential: {
        get: async (field?: string) => (field ? values[field as keyof typeof values] : null),
        getAll: async () => values,
      },
    };
    const args = {};
    const write = async () =>
      classifyCallError(await secrets.callTool("create_item", args, ctx).catch((e: unknown) => e));
    expect(await write()).toMatchObject({ code: "connector_call_failed", retryable: false, writeOutcome: "unknown" });
    const second = await write();
    expect(second).toMatchObject({ code: "auth_required", retryable: false, writeOutcome: "unknown" });
    expect(second.message).toContain(
      "The write was sent before Machine rejected its credential, so whether it took effect is unknown",
    );
    expect(sent).toEqual(["Bearer token-1", "Bearer token-2"]);
    expect(logins).toBe(2);
  });
});

describe("authBeforeExecution construction", () => {
  it.each([
    ["empty evidence", { evidence: " ", matches: () => true }],
    ["no predicate", { evidence: "https://tickets.example/docs/auth" }],
  ])("INV-11: refuses a declaration with %s before any request", (_name, evidence) => {
    expect(() =>
      guardedFetch({
        provider: "Tickets",
        baseUrl: "https://tickets.example",
        authenticate: () => ({}),
        maxResponseBytes: 1024,
        authBeforeExecution: evidence as NonNullable<Evidence>,
      }),
    ).toThrow("Tickets authBeforeExecution needs nonempty evidence and a narrow matches predicate.");
  });
});
